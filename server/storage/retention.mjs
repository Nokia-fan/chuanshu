import { gunzipSync, gzipSync } from 'node:zlib';

const ENVELOPE_KEY = '__cs20_gzip_v1';
const ENVELOPE_PREFIX = '{"' + ENVELOPE_KEY + '":"';
const HOT_TURNS = 20;
const MAX_BYTES = 128 * 1024 * 1024;

export function unpack(text) {
  if (typeof text !== 'string' || !text.startsWith(ENVELOPE_PREFIX)) return text;
  const envelope = JSON.parse(text);
  if (Object.keys(envelope).length !== 1 || typeof envelope[ENVELOPE_KEY] !== 'string') return text;
  return gunzipSync(Buffer.from(envelope[ENVELOPE_KEY], 'base64'), { maxOutputLength: MAX_BYTES }).toString('utf8');
}

export function compactBatch(db, { limit = 4 } = {}) {
  if (!Number.isSafeInteger(limit) || limit < 0) throw new RangeError('limit must be a nonnegative safe integer');
  const stats = { scanned: 0, changed: 0, before: 0, after: 0 };
  if (limit === 0) return stats;

  db.exec('SAVEPOINT compact_story_retention');
  try {
    db.exec(`
      CREATE INDEX IF NOT EXISTS retention_turn_window ON session_revisions
        (session_id,branch_id,revision DESC,id)
        WHERE kind IN ('turn_advance','turn_stay');
      CREATE INDEX IF NOT EXISTS retention_receipts ON turn_receipts
        (revision_id,session_id,job_id,owner_id) WHERE status='committed';
      CREATE INDEX IF NOT EXISTS retention_checkpoints ON checkpoints(revision_id);
      CREATE INDEX IF NOT EXISTS retention_navigation ON navigation_refs(revision_id);
      CREATE TABLE IF NOT EXISTS story_retention_scanned (
        kind TEXT NOT NULL,
        id TEXT NOT NULL,
        PRIMARY KEY(kind, id)
      ) WITHOUT ROWID
    `);
    const candidates = db.prepare(`
      WITH ranked_turns AS (
        SELECT id, session_id, branch_id, revision,
          row_number() OVER (PARTITION BY session_id, branch_id ORDER BY revision DESC) AS turn_rank
        FROM session_revisions
        WHERE kind IN ('turn_advance', 'turn_stay')
      ), cold_turns AS (
        SELECT r.*
        FROM ranked_turns r
        JOIN sessions s ON s.id = r.session_id
        WHERE r.turn_rank > ?
          AND r.id IS NOT s.current_revision_id
          AND NOT EXISTS (SELECT 1 FROM checkpoints c WHERE c.revision_id = r.id)
          AND NOT EXISTS (SELECT 1 FROM navigation_refs n WHERE n.revision_id = r.id)
      ), candidates AS (
        SELECT 'revision' AS kind, r.id, r.revision
        FROM cold_turns r
        WHERE NOT EXISTS (SELECT 1 FROM story_retention_scanned x WHERE x.kind = 'revision' AND x.id = r.id)
        UNION ALL
        SELECT 'job', j.id, r.revision
        FROM cold_turns r
        CROSS JOIN turn_receipts t INDEXED BY retention_receipts
          ON r.id = t.revision_id AND r.session_id = t.session_id
        CROSS JOIN jobs j ON j.id = t.job_id AND j.owner_id = t.owner_id
        WHERE t.status = 'committed' AND j.kind = 'story_turn' AND j.status = 'ready'
          AND NOT EXISTS (SELECT 1 FROM story_retention_scanned x WHERE x.kind = 'job' AND x.id = j.id)
      )
      SELECT DISTINCT kind, id, revision FROM candidates ORDER BY revision, id, kind LIMIT ?
    `).all(HOT_TURNS, limit);
    stats.scanned = candidates.length;
    const readRevision = db.prepare('SELECT state_json AS payload FROM session_revisions WHERE id = ?');
    const readJob = db.prepare('SELECT result_json AS payload FROM jobs WHERE id = ?');
    const updateRevision = db.prepare('UPDATE session_revisions SET state_json = ? WHERE id = ?');
    const updateJob = db.prepare('UPDATE jobs SET result_json = ? WHERE id = ?');
    const markScanned = db.prepare('INSERT OR IGNORE INTO story_retention_scanned(kind, id) VALUES (?, ?)');

    for (const { kind, id } of candidates) {
      const isRevision = kind === 'revision';
      const { payload } = (isRevision ? readRevision : readJob).get(id);
      if (typeof payload === 'string' && !payload.startsWith(ENVELOPE_PREFIX) && Buffer.byteLength(payload) <= MAX_BYTES) {
        const before = Buffer.byteLength(payload, 'utf8');
        const encoded = JSON.stringify({ [ENVELOPE_KEY]: gzipSync(payload).toString('base64') });
        const after = Buffer.byteLength(encoded, 'utf8');
        if (after < before) {
          if (unpack(encoded) !== payload) throw new Error('Retention round-trip mismatch');
          (isRevision ? updateRevision : updateJob).run(encoded, id);
          stats.changed += 1;
          stats.before += before;
          stats.after += after;
        }
      }
      markScanned.run(kind, id);
    }
    db.exec('RELEASE compact_story_retention');
    return stats;
  } catch (error) {
    db.exec('ROLLBACK TO compact_story_retention; RELEASE compact_story_retention');
    throw error;
  }
}

// Use only with writers stopped or automatic compaction disabled. Restore
// exact payloads in place, without replacing any intervening player data.
export function restoreBatch(db, { limit = 4 } = {}) {
  if (!Number.isSafeInteger(limit) || limit < 1) throw new RangeError('invalid restore limit');
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='story_retention_scanned'").get()) return 0;
  db.exec('SAVEPOINT restore_story_retention');
  try {
    const rows = db.prepare('SELECT kind,id FROM story_retention_scanned LIMIT ?').all(limit);
    for (const { kind, id } of rows) {
      const [table, field] = kind === 'revision' ? ['session_revisions', 'state_json'] : ['jobs', 'result_json'];
      const payload = db.prepare('SELECT ' + field + ' AS payload FROM ' + table + ' WHERE id=?').get(id)?.payload;
      const original = unpack(payload);
      if (original !== payload) db.prepare('UPDATE ' + table + ' SET ' + field + '=? WHERE id=?').run(original, id);
      db.prepare('DELETE FROM story_retention_scanned WHERE kind=? AND id=?').run(kind, id);
    }
    db.exec('RELEASE restore_story_retention');
    return rows.length;
  } catch (error) {
    db.exec('ROLLBACK TO restore_story_retention; RELEASE restore_story_retention');
    throw error;
  }
}
