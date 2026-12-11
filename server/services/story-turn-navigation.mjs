import { HttpError } from '../http/errors.mjs';

const TURN_KINDS = new Set(['turn_advance', 'turn_stay']);

function ambiguous() {
  return new HttpError(409, 'legacy_history_ambiguous', '这份存档的回合历史无法可靠定位，请使用检查点恢复。');
}

export async function resolveTurnUndoTarget(db, ownerId, story) {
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
      const row = await revision(id);
      if (stopAt && row.id === stopAt) {
        if (!TURN_KINDS.has(row.kind)) throw ambiguous();
        return row;
      }
      if (row.kind === 'undo_turn') {
        const undo = await db.get('SELECT restored_from_revision_id FROM story_turn_undo_receipts WHERE owner_id=? AND story_id=? AND after_head_revision_id=?', [ownerId, story.id, row.id]);
        if (!undo?.restored_from_revision_id) throw ambiguous();
        id = undo.restored_from_revision_id;
        continue;
      }
      if (TURN_KINDS.has(row.kind)) {
        if (stopAt) throw ambiguous();
        return row;
      }
      if (!row.parent_revision_id) return null;
      if (!['assistant_messages','memory_compression'].includes(row.kind)) {
        if (softBarrier) return null;
        throw new HttpError(409, 'undo_state_conflict', '这一轮之后还有手动修改或存档操作。为保留这些修改，请使用检查点恢复。');
      }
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

  const nav = story.state.turn_navigation;
  const expectedId = nav?.active_turn_id || null;
  const expectedRevision = nav?.active_turn_revision_id || null;
  if (Boolean(expectedId) !== Boolean(expectedRevision)) throw ambiguous();
  const target = await findTurn(story.current_revision_id, { stopAt: expectedRevision });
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
