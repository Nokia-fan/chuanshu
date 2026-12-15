import { HttpError } from '../http/errors.mjs';

const TURN_KINDS = new Set(['turn_advance', 'turn_stay']);

// A receipt points to the snapshot the player is actually viewing. Follow it
// instead of walking through undone operations on the physical parent chain.
const PASSIVE = new Set(['assistant_messages','memory_compression','story_restore']);
const NAVIGATION = new Set(['undo_turn','redo_turn']);
const metadata = 'id,session_id,branch_id,parent_revision_id,kind,created_at';

export async function logicalUndoHead(db, ownerId, story, current) {
  let head = current;
  let id = current?.id || story.current_revision_id;
  const seen = new Set();
  while (id) {
    if (seen.has(id)) throw ambiguous();
    seen.add(id);
    if (head?.id !== id) head = await db.get(
      'SELECT '+metadata+' FROM session_revisions WHERE id=? AND session_id=?', [id,story.id]);
    if (!head || head.session_id !== story.id) throw ambiguous();
    if (NAVIGATION.has(head.kind)) {
      const link = await db.get(`SELECT restored_from_revision_id FROM story_turn_undo_receipts
        WHERE owner_id=? AND story_id=? AND branch_id=? AND after_head_revision_id=?`,
        [ownerId,story.id,head.branch_id,id]);
      if (!link?.restored_from_revision_id) throw ambiguous();
      id = link.restored_from_revision_id;
    } else if (PASSIVE.has(head.kind)) {
      id = head.parent_revision_id;
    } else return head;
  }
  return null;
}

export function undoAction(head) {
  if (!head?.parent_revision_id) return 'none';
  if (TURN_KINDS.has(head.kind)) return 'turn';
  if (head.kind === 'character_transfer') return 'transfer';
  return 'change';
}

export function transferConflict() {
  return new HttpError(409, 'undo_transfer_conflict', '引渡关联的另一个存档已有新进度，请先在那边撤回后续操作。两个存档都未改动。');
}

// New transfers pin their counterpart. Older moves have no tag on the outgoing
// revision, so verify the original incoming card's exact source revision and ID.
async function transferPeer(db, ownerId, row, baseRev) {
  if (row.kind !== 'character_transfer' && row.kind !== 'manual_edit') return null;
  const stored = row.state_json ? row : await db.get('SELECT state_json FROM session_revisions WHERE session_id=? AND id=?',[row.session_id,row.id]);
  const after = JSON.parse(stored.state_json);
  if (row.kind === 'character_transfer') {
    const peer = await db.get(`SELECT r.id,r.session_id FROM session_revisions r JOIN sessions s ON s.id=r.session_id
      WHERE r.id=? AND r.kind='character_transfer' AND s.owner_id=? AND s.id<>? AND s.deleted_at IS NULL
      AND json_extract(r.state_json,'$.transfer_peer_revision_id')=?`,
      [after.transfer_peer_revision_id,ownerId,row.session_id,row.id]);
    if (!peer) throw transferConflict();
    return peer;
  }
  const before = JSON.parse(baseRev.state_json);
  const from = new Set((before.world.characters || []).map(c=>c.id));
  const to = new Set((after.world.characters || []).map(c=>c.id));
  if (from.size === to.size) return null;
  if (from.size < to.size) {
    const incoming = after.world.characters.find(c=>!from.has(c.id) && c.extra?.chuanshu?.transfer);
    const link = incoming?.extra.chuanshu.transfer;
    if (!link) return null;
    const peer = await db.get(`SELECT r.id,r.session_id FROM session_revisions r JOIN sessions s ON s.id=r.session_id
      WHERE r.parent_revision_id=? AND r.session_id=? AND r.kind='manual_edit' AND s.owner_id=? AND s.id<>?
      AND s.deleted_at IS NULL AND NOT EXISTS (SELECT 1 FROM json_each(r.state_json,'$.world.characters') x
        WHERE json_extract(x.value,'$.id')=?)`,[link.revision_id,link.story_id,ownerId,row.session_id,link.character_id]);
    if (!peer) throw transferConflict();
    return peer;
  }
  const removed = [...from].filter(id=>!to.has(id));
  // The two rows used to be stamped back-to-back in a single SQLite batch.
  // Only inspect bodies in that time range, and only for old removals.
  const peer = await db.get(`SELECT r.id,r.session_id FROM session_revisions r JOIN sessions s ON s.id=r.session_id
    WHERE s.owner_id=? AND s.id<>? AND r.kind='manual_edit' AND r.created_at BETWEEN ? AND ?
    AND instr(r.state_json,?)>0 AND EXISTS (SELECT 1 FROM json_each(r.state_json,'$.world.characters') x
      WHERE json_extract(x.value,'$.extra.chuanshu.transfer.story_id')=?
      AND json_extract(x.value,'$.extra.chuanshu.transfer.revision_id')=?
      AND json_extract(x.value,'$.extra.chuanshu.transfer.character_id') IN (SELECT value FROM json_each(?)))
    ORDER BY r.created_at,r.revision LIMIT 1`,
    [ownerId,row.session_id,row.created_at,new Date(Date.parse(row.created_at)+60000).toISOString(),
      baseRev.id,row.session_id,baseRev.id,JSON.stringify(removed)]);
  return peer || null;
}

async function changeTarget(db, ownerId, row, baseRev) {
  if (!baseRev || baseRev.session_id !== row.session_id) throw ambiguous();
  const nav = JSON.parse(baseRev.state_json).turn_navigation;
  return {
    change: true, targetTurnId: 'change:'+row.id, targetRevisionId: row.id, baseRev,
    nextActiveTurnId: nav?.active_turn_id || null, nextActiveTurnRevisionId: nav?.active_turn_revision_id || null,
    peer: await transferPeer(db, ownerId, row, baseRev)
  };
}



function ambiguous() {
  return new HttpError(409, 'legacy_history_ambiguous', '这份存档的回合历史无法可靠定位，请使用检查点恢复。');
}

// Undo receipts already pin both heads. A redo restores the old head, which
// may itself be an undo. Follow that logical head, not a client-selected ID.
// Keep the lookup free of state_json so summary reads stay small.
export async function turnRedoTarget(db, ownerId, session, headKind) {
  if (headKind !== 'undo_turn' && headKind !== 'redo_turn') return null;
  const binding = [ownerId, session.id, session.current_branch_id];
  let undoId = session.current_revision_id;
  if (headKind === 'redo_turn') {
    const link = await db.get(`SELECT restored_from_revision_id FROM story_turn_undo_receipts
      WHERE owner_id=? AND story_id=? AND branch_id=? AND after_head_revision_id=?`, [...binding, undoId]);
    if (!link) return null;
    undoId = link.restored_from_revision_id;
  }
  return db.get(`SELECT u.target_turn_id, u.target_turn_revision_id, prior.id AS snapshot_id, target.kind AS target_kind,
      CASE WHEN prior.kind='redo_turn' THEN previous_link.restored_from_revision_id ELSE prior.id END AS logical_id
    FROM story_turn_undo_receipts u
    JOIN session_revisions target ON target.id=u.target_turn_revision_id AND target.session_id=u.story_id
    JOIN session_revisions undone ON undone.id=u.after_head_revision_id AND undone.kind='undo_turn'
      AND undone.session_id=u.story_id AND undone.branch_id=u.branch_id AND undone.parent_revision_id=u.before_head_revision_id
    JOIN session_revisions prior ON prior.id=u.before_head_revision_id AND prior.session_id=u.story_id AND prior.branch_id=u.branch_id
    LEFT JOIN story_turn_undo_receipts previous_link ON prior.kind='redo_turn' AND previous_link.owner_id=u.owner_id
      AND previous_link.story_id=u.story_id AND previous_link.branch_id=u.branch_id AND previous_link.after_head_revision_id=prior.id
    WHERE u.owner_id=? AND u.story_id=? AND u.branch_id=? AND u.after_head_revision_id=?`, [...binding, undoId]);
}

export async function resolveTurnUndoTarget(db, ownerId, story, scope = 'step') {
  const revisions = new Map();
  async function revision(id) {
    if (!id) return null;
    if (!revisions.has(id)) {
      const row = await db.get('SELECT * FROM session_revisions WHERE id=? AND session_id=?', [id, story.id]);
      if (!row) throw ambiguous();
      revisions.set(id, row);
    }
    return revisions.get(id);
  }

  async function findTurn(startId, { stopAt = null, softBarrier = false } = {}) {
    let id = startId;
    const visited = new Set();
    while (id) {
      if (visited.has(id)) throw ambiguous();
      visited.add(id);
      const row = await logicalUndoHead(db, ownerId, {...story,current_revision_id:id});
      if (!row?.parent_revision_id) return null;
      if (TURN_KINDS.has(row.kind)) {
        if (stopAt && row.id !== stopAt) throw ambiguous();
        return revision(row.id);
      }
      if (softBarrier) return null;
      // Full-turn retries can skip local edits, but never roll back one side
      // of a cross-story move or jump behind a restored branch by accident.
      if (row.kind === 'restore_checkpoint' || row.kind === 'jump_chapter')
        throw new HttpError(409,'undo_branch_boundary','请先撤回最近的跳章或读档操作，再重编之前的回合。');
      if ((row.kind === 'character_transfer' || row.kind === 'manual_edit') &&
          await transferPeer(db,ownerId,row,await revision(row.parent_revision_id)))
        throw new HttpError(409,'undo_requires_transfer','请先逐步撤回引渡，再重编之前的回合。');
      id = row.parent_revision_id;
    }
    return null;
  }

  async function turnIdentity(row) {
    const stored = await db.get("SELECT turn_id,receipt_json FROM turn_receipts WHERE owner_id=? AND session_id=? AND revision_id=? AND status='committed'", [ownerId, story.id, row.id]);
    if (stored) {
      let receipt;
      try { receipt = JSON.parse(stored.receipt_json); } catch { throw ambiguous(); }
      return { id: stored.turn_id, receipt };
    }
    const state = JSON.parse(row.state_json);
    const parent = await revision(row.parent_revision_id);
    if (!parent) throw ambiguous();
    const before = JSON.parse(parent.state_json);
    const priorIds = new Set((before.world?.messages || []).map((message) => message.id));
    const actions = (state.world?.messages || []).filter((message) => message.type === 'action' && message.role === 'user' && !priorIds.has(message.id));
    if (actions.length !== 1 || !actions[0].turn_id) throw ambiguous();
    return { id: actions[0].turn_id, receipt: {} };
  }

  const head = await logicalUndoHead(db,ownerId,story);
  if (!head?.parent_revision_id) throw new HttpError(400,'no_parent_turn','已经到达存档起点。');
  if (scope === 'step' && !TURN_KINDS.has(head.kind))
    return changeTarget(db,ownerId,head,await revision(head.parent_revision_id));
  const nav = story.state.turn_navigation;
  const expectedId = nav?.active_turn_id || null;
  const expectedRevision = nav?.active_turn_revision_id || null;
  if (Boolean(expectedId) !== Boolean(expectedRevision)) throw ambiguous();
  const target = await findTurn(head.id, { stopAt: expectedRevision });
  if (!target) throw new HttpError(400, 'no_parent_turn', '当前没有可撤回的剧情回合。');
  const identity = await turnIdentity(target);
  if (expectedId && identity.id !== expectedId) throw ambiguous();
  const baseRevisionId = identity.receipt.base_revision_id || target.parent_revision_id;
  if (!baseRevisionId || baseRevisionId !== target.parent_revision_id) throw ambiguous();
  const baseRev = await revision(baseRevisionId);
  let nextActiveTurnId = null;
  let nextActiveTurnRevisionId = null;
  if (Object.hasOwn(identity.receipt, 'previous_active_turn_id')) {
    nextActiveTurnId = identity.receipt.previous_active_turn_id || null;
    nextActiveTurnRevisionId = identity.receipt.previous_active_turn_revision_id || null;
    if (Boolean(nextActiveTurnId) !== Boolean(nextActiveTurnRevisionId)) throw ambiguous();
    if (nextActiveTurnId) {
      const previous = await revision(nextActiveTurnRevisionId);
      if (!TURN_KINDS.has(previous.kind) || (await turnIdentity(previous)).id !== nextActiveTurnId) throw ambiguous();
    }
  } else {
    const previous = await findTurn(baseRevisionId, { softBarrier: true });
    if (previous) {
      nextActiveTurnId = (await turnIdentity(previous)).id;
      nextActiveTurnRevisionId = previous.id;
    }
  }
  return { targetTurnId: identity.id, targetRevisionId: target.id, baseRev, nextActiveTurnId, nextActiveTurnRevisionId };
}
