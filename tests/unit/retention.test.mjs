import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { JobService } from '../../server/services/job-service.mjs';
import { compactBatch, unpack, restoreBatch } from '../../server/storage/retention.mjs';
import { SqliteClient } from '../../server/storage/sqlite-client.mjs';

const schema = readFileSync(new URL('../../server/storage/schema.sql', import.meta.url), 'utf8');
const state = JSON.stringify({
  cursor: { chapter_index: 3, next_offset: 42 },
  source_positions: [{ chapter_index: 3 }],
  world: { memories: ['河畔旧事 🌿 '.repeat(200)] }
});
const result = JSON.stringify({ receipt: { status: 'committed' }, story: JSON.parse(state) });
const stateHash = createHash('sha256').update(state).digest('hex');

function makeFixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'chuanshu-retention-'));
  const path = join(dir, 'fixture.sqlite');
  const db = new DatabaseSync(path);
  t.after(() => {
    if (db.isOpen) db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  db.exec('PRAGMA foreign_keys = ON; BEGIN');
  db.exec(schema);
  db.exec(`
    INSERT INTO owners VALUES ('owner','fixture','fixture','0');
    INSERT INTO workspaces(id,owner_id,name,created_at,updated_at) VALUES ('ws','owner','Test','0','0');
    INSERT INTO documents(id,owner_id,title,source,source_revision,byte_hash,content_hash,normalizer_version,mime_type,encoding,status,created_at,updated_at)
      VALUES ('doc','owner','Test','fixture','1','bytes','content','1','text/plain','utf-8','ready','0','0');
    INSERT INTO source_versions(id,document_id,revision,original_blob_hash,original_codec,canonical_hash,normalizer_version,chapter_count,created_at)
      VALUES ('source','doc','1','blob','utf-8','hash','1',1,'0');
    INSERT INTO sessions(id,owner_id,workspace_id,document_id,source_version_id,current_revision_id,current_branch_id,created_at,updated_at)
      VALUES ('story','owner','ws','doc','source','main-25','main','0','0');
  `);

  const addRevision = db.prepare(`
    INSERT INTO session_revisions(id,session_id,branch_id,revision,parent_revision_id,kind,state_json,canonical_hash,created_at)
    VALUES (?,'story',?,?,?,?,?,?,?)
  `);
  const addJob = db.prepare(`
    INSERT INTO jobs(id,owner_id,kind,status,idempotency_scope,idempotency_key,request_hash,request_json,result_json,created_at,updated_at)
    VALUES (?,'owner','story_turn',?,'story:story',?,'request-hash','{}',?,?,'0')
  `);
  const addReceipt = db.prepare(`
    INSERT INTO turn_receipts(owner_id,session_id,turn_id,request_hash,status,job_id,revision_id,receipt_json,created_at,updated_at)
    VALUES ('owner','story',?,'request-hash','committed',?,?,?,'0','0')
  `);
  for (const branch of ['alt', 'main']) {
    for (let revision = 1; revision <= 25; revision += 1) {
      const id = branch + '-' + revision;
      const jobId = 'job-' + id;
      const parent = revision > 1 ? branch + '-' + (revision - 1) : null;
      const stamp = String(revision).padStart(2, '0');
      addRevision.run(id, branch, revision, parent, revision % 2 ? 'turn_stay' : 'turn_advance', state, stateHash, stamp);
      addJob.run(jobId, id === 'alt-2' ? 'running' : 'ready', id, result, stamp);
      addReceipt.run(id, jobId, id, '{"status":"committed"}');
    }
  }
  addRevision.run('manual', 'main', 0, null, 'manual_edit', state, stateHash, '00');
  addRevision.run('transfer', 'alt', 0, null, 'cross_app_character_transfer', state, stateHash, '00');
  db.exec(`
    INSERT INTO checkpoints(id,session_id,revision_id,name,created_at)
      VALUES ('manual-save','story','main-1','Manual save','0');
    INSERT INTO checkpoint_provenance VALUES ('manual-save','story','manual');
    INSERT INTO navigation_refs VALUES ('nav','story','main','main-2',3,42,'0');
    COMMIT;
  `);
  return { db, path };
}

test('persistent compaction preserves the recent turns and transparently reads cold JSON', async (t) => {
  const { db, path } = makeFixture(t);
  const totals = { changed: 0, before: 0, after: 0 };
  for (let i = 0; i < 20; i += 1) {
    const batch = compactBatch(db, { limit: 3 });
    assert.ok(batch.changed <= 3);
    if (batch.scanned === 0) break;
    assert.ok(batch.scanned <= 3);
    totals.changed += batch.changed;
    totals.before += batch.before;
    totals.after += batch.after;
  }
  assert.equal(compactBatch(db, { limit: 3 }).scanned, 0);
  assert.ok(totals.changed > 0);
  assert.ok(totals.after < totals.before);
  assert.equal(db.prepare('PRAGMA foreign_key_check').all().length, 0);
  const rawState = db.prepare('SELECT state_json FROM session_revisions WHERE id = ?');
  const rawJob = db.prepare('SELECT result_json FROM jobs WHERE id = ?');
  for (const id of ['manual', 'transfer', 'main-1', 'main-2']) {
    assert.equal(rawState.get(id).state_json, state, id);
  }
  for (const branch of ['alt', 'main']) {
    for (let revision = 6; revision <= 25; revision += 1) {
      const id = branch + '-' + revision;
      assert.equal(rawState.get(id).state_json, state, id);
      assert.equal(rawJob.get('job-' + id).result_json, result, id);
    }
  }
  assert.equal(rawJob.get('job-alt-2').result_json, result, 'running result remains unchanged');
  const coldState = rawState.get('alt-1').state_json;
  const coldJob = rawJob.get('job-alt-1').result_json;
  assert.deepEqual(Object.keys(JSON.parse(coldState)), ['__cs20_gzip_v1']);
  assert.deepEqual(Object.keys(JSON.parse(coldJob)), ['__cs20_gzip_v1']);
  assert.equal(unpack(coldState), state);
  assert.equal(unpack(coldJob), result);
  db.close();

  const client = new SqliteClient(path);
  try {
    const revision = await client.get('SELECT * FROM session_revisions WHERE id = ?', ['alt-1']);
    assert.equal(revision.state_json, state);
    assert.equal(revision.canonical_hash, stateHash);
    const selected = await client.get(`
      SELECT r.state_json AS snapshot, json_extract(r.state_json, '$.cursor.next_offset') AS offset
      FROM session_revisions AS r WHERE r.id = ?
    `, ['alt-1']);
    assert.equal(selected.snapshot, state);
    assert.equal(selected.offset, 42);
    const positions = await client.all(`
      SELECT json_extract(p.value, '$.chapter_index') AS chapter
      FROM session_revisions AS r, json_each(r.state_json, '$.source_positions') AS p
      WHERE r.id = ?
    `, ['alt-1']);
    assert.deepEqual(positions.map((row) => row.chapter), [3]);
    const jobProjection = await client.get(`
      SELECT j.result_json AS payload, json_extract(j.result_json, '$.receipt.status') AS status
      FROM jobs AS j WHERE j.id = ?
    `, ['job-alt-1']);
    assert.equal(jobProjection.payload, result);
    assert.equal(jobProjection.status, 'committed');
    const { result_json: jobResult, result: parsedResult } = await new JobService(client).get('owner', 'job-alt-1');
    assert.equal(jobResult, result);
    assert.deepEqual(parsedResult, JSON.parse(result));
  } finally {
    await client.close();
  }
  const reopened = new DatabaseSync(path);
  try {
    while (restoreBatch(reopened, { limit: 2 })) {}
    assert.equal(reopened.prepare('SELECT state_json FROM session_revisions WHERE id=?').get('alt-1').state_json, state);
    assert.equal(reopened.prepare('SELECT result_json FROM jobs WHERE id=?').get('job-alt-1').result_json, result);
    assert.equal(reopened.prepare('PRAGMA foreign_key_check').all().length, 0);
  } finally {
    reopened.close();
  }
});

test('a write failure rolls back the payloads and the batch can be retried', (t) => {
  const { db } = makeFixture(t);
  db.exec(`
    CREATE TRIGGER reject_job_compaction BEFORE UPDATE OF result_json ON jobs
    BEGIN SELECT RAISE(ABORT, 'forced compaction failure'); END;
  `);
  assert.throws(() => compactBatch(db, { limit: 100 }), /forced compaction failure/);
  assert.equal(db.prepare("SELECT state_json FROM session_revisions WHERE id = 'alt-1'").get().state_json, state);
  assert.equal(db.prepare("SELECT result_json FROM jobs WHERE id = 'job-alt-1'").get().result_json, result);
  db.exec('DROP TRIGGER reject_job_compaction');
  assert.ok(compactBatch(db, { limit: 100 }).changed > 0);
  assert.equal(compactBatch(db, { limit: 100 }).scanned, 0);
  assert.equal(db.prepare('PRAGMA foreign_key_check').all().length, 0);
});
