import { parentPort, workerData } from 'node:worker_threads';
import { readFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

mkdirSync(dirname(workerData.path), { recursive: true, mode: 0o700 });
const db = new DatabaseSync(workerData.path);
db.exec('PRAGMA foreign_keys = ON; PRAGMA synchronous = FULL; PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL;');
db.exec(readFileSync(new URL('./schema.sql', import.meta.url), 'utf8'));
function ensureColumn(table, column, definition) {
  const columns = db.prepare(`PRAGMA table_info(${table})`).all();
  if (!columns.some((item) => item.name === column)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${definition}`);
}
ensureColumn('artifact_aliases', 'deleted_at', 'deleted_at TEXT');
ensureColumn('artifact_aliases', 'metadata_revision', 'metadata_revision INTEGER NOT NULL DEFAULT 1');
ensureColumn('character_templates', 'deleted_at', 'deleted_at TEXT');
ensureColumn('character_templates', 'metadata_revision', 'metadata_revision INTEGER NOT NULL DEFAULT 1');
ensureColumn('checkpoints', 'metadata_version', 'metadata_version INTEGER NOT NULL DEFAULT 1');
ensureColumn('authoring_command_receipts', 'undo_data_json', "undo_data_json TEXT NOT NULL DEFAULT '{}'");
ensureColumn('job_batches', 'repair_status', 'repair_status TEXT');
ensureColumn('job_batches', 'repair_request_json', 'repair_request_json TEXT');
ensureColumn('job_batches', 'repair_result_json', 'repair_result_json TEXT');
ensureColumn('job_batches', 'repair_error_json', 'repair_error_json TEXT');
db.exec("INSERT OR IGNORE INTO schema_migrations(version, applied_at) VALUES (3, datetime('now'));");
db.exec("INSERT OR IGNORE INTO schema_migrations(version, applied_at) VALUES (4, datetime('now'));");
db.exec("INSERT OR IGNORE INTO schema_migrations(version, applied_at) VALUES (5, datetime('now'));");
db.exec("INSERT OR IGNORE INTO schema_migrations(version, applied_at) VALUES (6, datetime('now'));");
db.exec("INSERT OR IGNORE INTO schema_migrations(version, applied_at) VALUES (7, datetime('now'));");
db.exec("INSERT OR IGNORE INTO schema_migrations(version, applied_at) VALUES (8, datetime('now'));");
db.exec("INSERT OR IGNORE INTO schema_migrations(version, applied_at) VALUES (9, datetime('now'));");
db.exec("INSERT OR IGNORE INTO schema_migrations(version, applied_at) VALUES (10, datetime('now'));");
db.exec(`INSERT OR IGNORE INTO checkpoint_provenance(checkpoint_id,session_id,origin)
  SELECT id,session_id,'legacy_unknown' FROM checkpoints`);
const checkpointCreationReceipts = db.prepare('SELECT story_id,receipt_json FROM checkpoint_create_receipts').all();
const markManualCheckpoint = db.prepare("UPDATE checkpoint_provenance SET origin='manual' WHERE checkpoint_id=? AND session_id=? AND origin='legacy_unknown'");
for (const receiptRow of checkpointCreationReceipts) {
  try {
    const receipt = JSON.parse(receiptRow.receipt_json);
    if (typeof receipt?.id === 'string' && receipt.id) markManualCheckpoint.run(receipt.id, receiptRow.story_id);
  } catch {}
}
parentPort.postMessage({ ready: true });

function execute(statement) {
  const prepared = db.prepare(statement.sql);
  const params = statement.params ?? [];
  if (statement.mode === 'get') return prepared.get(...params) ?? null;
  if (statement.mode === 'all') return prepared.all(...params);
  const result = prepared.run(...params);
  const changes = Number(result.changes);
  if (statement.expectChanges != null && changes !== statement.expectChanges) {
    throw Object.assign(new Error(`Expected ${statement.expectChanges} changed rows, received ${changes}`), { code: 'EXPECT_CHANGES' });
  }
  return { changes, lastInsertRowid: Number(result.lastInsertRowid) };
}

parentPort.on('message', (message) => {
  const { id, command } = message;
  try {
    let value;
    if (command.type === 'query') {
      value = execute(command.statement);
    } else if (command.type === 'batch') {
      db.exec('BEGIN IMMEDIATE');
      try {
        value = command.statements.map(execute);
        db.exec('COMMIT');
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    } else if (command.type === 'snapshot') {
      if ((command.statements ?? []).some((statement) => !['get','all'].includes(statement.mode))) {
        throw Object.assign(new Error('Snapshot commands accept read-only get/all statements.'), { code: 'INVALID_SNAPSHOT' });
      }
      db.exec('PRAGMA query_only = ON; BEGIN');
      try {
        value = command.statements.map(execute);
        db.exec('COMMIT');
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      } finally {
        db.exec('PRAGMA query_only = OFF');
      }
    } else if (command.type === 'atomicBatch') {
      db.exec('BEGIN IMMEDIATE');
      try {
        const guard = command.guard ? execute(command.guard) : null;
        if (guard) {
          db.exec('COMMIT');
          value = { skipped: true, guard };
        } else {
          for (const check of command.checks ?? []) {
            const result = execute(check);
            const rowCount = Array.isArray(result) ? result.length : result == null ? 0 : 1;
            if (check.expectRows != null && rowCount !== check.expectRows) {
              throw Object.assign(new Error(check.message ?? 'Atomic precondition failed.'), { code: check.code ?? 'ATOMIC_PRECONDITION_FAILED' });
            }
            if (check.expectRows == null && rowCount > 0) {
              throw Object.assign(new Error(check.message ?? 'Atomic precondition failed.'), { code: check.code ?? 'ATOMIC_PRECONDITION_FAILED' });
            }
          }
          const results = (command.statements ?? []).map(execute);
          db.exec('COMMIT');
          value = { skipped: false, results };
        }
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    } else if (command.type === 'checkpoint') {
      value = db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get();
    } else if (command.type === 'integrity') {
      value = db.prepare('PRAGMA integrity_check').all();
    } else if (command.type === 'close') {
      db.close();
      parentPort.postMessage({ id, ok: true, value: true });
      parentPort.close();
      return;
    } else {
      throw new Error('Unknown database command');
    }
    parentPort.postMessage({ id, ok: true, value });
  } catch (error) {
    parentPort.postMessage({
      id,
      ok: false,
      error: { code: error.code ?? 'SQLITE_ERROR', message: error.message }
    });
  }
});
