import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtemp, rm } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SqliteClient } from '../../server/storage/sqlite-client.mjs';
import { WEB_SCHEMA_VERSION } from '../../shared/schema/versions.mjs';

const NOW = '2026-10-23T00:00:00.000Z';

test('migrates an older database by adding checkpoint metadata and provenance, operation receipts, and authoring undo receipts', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'chuanshu-schema-v5-'));
  const databasePath = path.join(root, 'app.sqlite');
  const legacySchema = readFileSync(new URL('../../server/storage/schema.sql', import.meta.url), 'utf8').replace('  metadata_version INTEGER NOT NULL DEFAULT 1,\n','').replace('  undo_data_json TEXT NOT NULL DEFAULT \'{}\',\n','').replace(/CREATE TABLE IF NOT EXISTS checkpoint_provenance \([\s\S]*?\n\);\n/,'').replace(
    /CREATE TABLE IF NOT EXISTS checkpoint_operation_receipts \([\s\S]*?\n\);\n/,
    ''
  ).replace(/CREATE TABLE IF NOT EXISTS story_turn_undo_receipts \([\s\S]*?\n\);\n/,'').replace(/CREATE INDEX IF NOT EXISTS story_turn_undo_target_idx[^\n]*\n/,'');
  const legacyDb = new DatabaseSync(databasePath);
  legacyDb.exec(legacySchema);
  legacyDb.exec('PRAGMA foreign_keys=OFF');
  legacyDb.prepare('INSERT INTO owners(id,password_salt,password_hash,created_at) VALUES(?,?,?,?)').run('owner-v5','salt','hash',NOW);
  legacyDb.prepare('INSERT INTO jobs(id,owner_id,kind,status,idempotency_scope,idempotency_key,request_hash,request_json,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?)').run('job-v5','owner-v5','query','completed','scope','key','hash','{}',NOW,NOW);
  legacyDb.prepare('INSERT INTO job_batches(id,job_id,batch_index,status,request_json,result_json,error_json,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?)').run('batch-v5','job-v5',0,'completed','{"request":"kept"}','{"result":"kept"}',null,NOW,NOW);
  const insertSession = legacyDb.prepare('INSERT INTO sessions(id,owner_id,workspace_id,document_id,source_version_id,current_branch_id,status,generation_epoch,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?)');
  insertSession.run('story-a','owner-v5','workspace-a','document-a','source-a','branch-a','active',0,NOW,NOW);
  insertSession.run('story-b','owner-v5','workspace-b','document-b','source-b','branch-b','active',0,NOW,NOW);
  const insertRevision = legacyDb.prepare('INSERT INTO session_revisions(id,session_id,branch_id,revision,kind,state_json,canonical_hash,created_at) VALUES(?,?,?,?,?,?,?,?)');
  insertRevision.run('revision-a','story-a','branch-a',0,'initial','{}','hash-a',NOW);
  insertRevision.run('revision-b','story-b','branch-b',0,'initial','{}','hash-b',NOW);
  const insertCheckpoint = legacyDb.prepare('INSERT INTO checkpoints(id,session_id,revision_id,name,created_at) VALUES(?,?,?,?,?)');
  insertCheckpoint.run('checkpoint-proven','story-a','revision-a','有创建回执',NOW);
  insertCheckpoint.run('checkpoint-unproven','story-a','revision-a','无创建回执',NOW);
  insertCheckpoint.run('checkpoint-wrong-story','story-b','revision-b','回执属于另一故事',NOW);
  const insertCheckpointReceipt = legacyDb.prepare('INSERT INTO checkpoint_create_receipts(owner_id,story_id,request_id,request_hash,receipt_json,created_at) VALUES(?,?,?,?,?,?)');
  insertCheckpointReceipt.run('owner-v5','story-a','request-proven','hash-proven',JSON.stringify({ id:'checkpoint-proven',session_id:'story-a' }),NOW);
  insertCheckpointReceipt.run('owner-v5','story-a','request-wrong-story','hash-wrong-story',JSON.stringify({ id:'checkpoint-wrong-story',session_id:'story-b' }),NOW);
  legacyDb.close();

  const db = new SqliteClient(databasePath);
  t.after(async () => {
    await db.close();
    await rm(root, { recursive: true, force: true });
  });
  await db.get('SELECT 1 AS ready');

  assert.equal(WEB_SCHEMA_VERSION, 10);
  assert.ok((await db.all('PRAGMA table_info(story_turn_undo_receipts)')).some((column) => column.name === 'target_turn_id'));
  const checkpointColumns = await db.all('PRAGMA table_info(checkpoints)');
  assert.equal(checkpointColumns.some((item) => item.name === 'origin'), false, 'checkpoint storage columns remain compatible with schema v8');
  const metadataVersion = checkpointColumns.find((item) => item.name === 'metadata_version');
  assert.ok(metadataVersion, 'metadata_version was added');
  assert.equal(metadataVersion.type, 'INTEGER');
  assert.equal(metadataVersion.notnull, 1);
  assert.equal(metadataVersion.dflt_value, '1');
  const provenanceTable = await db.all('PRAGMA table_info(checkpoint_provenance)');
  const checkpointOrigin = provenanceTable.find((item) => item.name === 'origin');
  assert.ok(checkpointOrigin, 'checkpoint provenance table was created');
  assert.equal(checkpointOrigin.type, 'TEXT');
  assert.equal(checkpointOrigin.notnull, 1);
  assert.equal(checkpointOrigin.dflt_value, "'legacy_unknown'");
  assert.deepEqual(await db.all('SELECT checkpoint_id AS id,origin FROM checkpoint_provenance ORDER BY checkpoint_id'), [
    { id:'checkpoint-proven',origin:'manual' },
    { id:'checkpoint-unproven',origin:'legacy_unknown' },
    { id:'checkpoint-wrong-story',origin:'legacy_unknown' }
  ]);
  await assert.rejects(() => db.run("UPDATE checkpoint_provenance SET origin='automatic' WHERE checkpoint_id='checkpoint-proven'"), /CHECK constraint failed/u);
  assert.ok(await db.get("SELECT name FROM sqlite_master WHERE type='table' AND name='checkpoint_operation_receipts'"));
  const receiptColumns = await db.all('PRAGMA table_info(authoring_command_receipts)');
  const undoData = receiptColumns.find((item) => item.name === 'undo_data_json');
  assert.ok(undoData, 'undo_data_json was added');
  assert.equal(undoData.type, 'TEXT');
  assert.equal(undoData.notnull, 1);
  assert.equal(undoData.dflt_value, "'{}'");
  const columns = await db.all('PRAGMA table_info(job_batches)');
  for (const name of ['repair_status','repair_request_json','repair_result_json','repair_error_json']) {
    const column = columns.find((item) => item.name === name);
    assert.ok(column, `${name} was added`);
    assert.equal(column.type, 'TEXT');
    assert.equal(column.notnull, 0);
  }
  assert.deepEqual(
    await db.get('SELECT status,request_json,result_json,error_json,repair_status,repair_request_json,repair_result_json,repair_error_json FROM job_batches WHERE id=?',['batch-v5']),
    { status:'completed',request_json:'{"request":"kept"}',result_json:'{"result":"kept"}',error_json:null,repair_status:null,repair_request_json:null,repair_result_json:null,repair_error_json:null }
  );
  assert.ok(await db.get('SELECT version FROM schema_migrations WHERE version=?',[WEB_SCHEMA_VERSION]));
});
