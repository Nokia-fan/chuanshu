import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import os from 'node:os';
import path from 'node:path';
import { SqliteClient } from '../../server/storage/sqlite-client.mjs';
import { BlobStore } from '../../server/storage/blob-store.mjs';
import { BackupService, BackupServiceError } from '../../server/services/backup-service.mjs';
import { canonicalJson } from '../../shared/schema/canonical.mjs';
import { createBundleManifest } from '../../shared/domain/bundle-format.mjs';
import { WEB_SCHEMA_VERSION } from '../../shared/schema/versions.mjs';

const PREFIX = Buffer.from('CHUANSHU-WEB-BUNDLE\n','ascii');
const NOW = '2026-10-20T00:00:00.000Z';

function sha(bytes) { return createHash('sha256').update(bytes).digest('hex'); }

async function makeHarness() {
  const root = await mkdtemp(path.join(os.tmpdir(),'chuanshu-backup-'));
  const db = new SqliteClient(path.join(root,'db','app.sqlite'));
  await db.get('SELECT 1 AS ready');
  const blobs = new BlobStore(path.join(root,'blobs'),path.join(root,'tmp'));
  const service = new BackupService({ db, blobs, clock: () => NOW });
  await seedDatabase(db,blobs);
  return {
    root, db, blobs, service,
    async close() {
      await db.close();
      await rm(root,{recursive:true,force:true});
    }
  };
}

async function makeDestination(root) {
  const target = await mkdtemp(path.join(os.tmpdir(),'chuanshu-backup-destination-'));
  const db = new SqliteClient(path.join(target,'app.sqlite'));
  await db.get('SELECT 1 AS ready');
  const blobs = new BlobStore(path.join(root,'destination-blobs'),path.join(root,'destination-tmp'));
  await db.run('INSERT INTO owners(id,password_salt,password_hash,created_at) VALUES(?,?,?,?)',['owner-target','target-password-salt-secret','target-password-hash-secret',NOW]);
  return {
    db, blobs, service:new BackupService({ db, blobs, clock: () => NOW }),
    async close() { await db.close(); await rm(target,{recursive:true,force:true}); }
  };
}

async function seedDatabase(db,blobs) {
  const original = Buffer.from('合成原文：夜航列车到达海边。','utf8');
  const chapter = Buffer.from('合成章节：主角在灯塔下找到一封信。','utf8');
  const media = Buffer.from([0,1,2,3,255,128]);
  const originalBlob = await blobs.put(original);
  const chapterBlob = await blobs.put(chapter);
  const mediaBlob = await blobs.put(media);
  const documentBytesHash = sha(original);
  const chapterTextHash = sha(chapter);
  await db.batch([
    { sql:'INSERT INTO owners(id,password_salt,password_hash,created_at) VALUES(?,?,?,?)',params:['owner-source','source-password-salt-secret','source-password-hash-secret',NOW] },
    { sql:'INSERT INTO owners(id,password_salt,password_hash,created_at) VALUES(?,?,?,?)',params:['owner-target','target-password-salt-secret','target-password-hash-secret',NOW] },
    { sql:'INSERT INTO owners(id,password_salt,password_hash,created_at) VALUES(?,?,?,?)',params:['owner-other','other-password-salt-secret','other-password-hash-secret',NOW] },
    { sql:'INSERT INTO auth_sessions(id,owner_id,token_hash,csrf_token,created_at,expires_at) VALUES(?,?,?,?,?,?)',params:['auth-source','owner-source','session-token-hash-secret','csrf-secret',NOW,'2027-01-01T00:00:00.000Z'] },
    { sql:'INSERT INTO app_meta(key,value) VALUES(?,?)',params:['bootstrap_hash','bootstrap-token-hash-secret'] },
    { sql:'INSERT INTO workspaces(id,owner_id,name,description,revision,created_at,updated_at) VALUES(?,?,?,?,?,?,?)',params:['workspace-a','owner-source','合成工作区','仅测试数据',2,NOW,NOW] },
    { sql:'INSERT INTO workspaces(id,owner_id,name,description,revision,created_at,updated_at) VALUES(?,?,?,?,?,?,?)',params:['workspace-other','owner-other','其他账户工作区','不应导出',1,NOW,NOW] },
    { sql:'INSERT INTO documents(id,owner_id,title,source,source_revision,byte_hash,content_hash,normalizer_version,mime_type,encoding,status,revision,metadata_json,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',params:['document-a','owner-source','合成书籍','fixture','source-r1',documentBytesHash,documentBytesHash,'source_normalized_v1','text/plain','utf-8','ready',2,'{"category":"synthetic"}',NOW,NOW] },
    { sql:'INSERT INTO documents(id,owner_id,title,source,source_revision,byte_hash,content_hash,normalizer_version,mime_type,encoding,status,revision,metadata_json,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',params:['document-other','owner-other','其他账户书籍','fixture','other-r1',documentBytesHash,documentBytesHash,'source_normalized_v1','text/plain','utf-8','ready',1,'{}',NOW,NOW] },
    { sql:'INSERT INTO workspace_documents(workspace_id,document_id,created_at) VALUES(?,?,?)',params:['workspace-a','document-a',NOW] },
    { sql:'INSERT INTO chapters(id,document_id,source_revision,chapter_index,title,blob_hash,text_hash,codepoint_length) VALUES(?,?,?,?,?,?,?,?)',params:['chapter-a','document-a','source-r1',0,'合成章节',chapterBlob.hash,chapterTextHash,Array.from(chapter.toString('utf8')).length] },
    { sql:'INSERT INTO reader_progress(owner_id,workspace_id,document_id,device_id,chapter_index,offset_codepoint,updated_at) VALUES(?,?,?,?,?,?,?)',params:['owner-source','workspace-a','document-a','browser-a',0,8,NOW] },
    { sql:'INSERT INTO bookmarks(id,owner_id,workspace_id,document_id,chapter_index,title,created_at) VALUES(?,?,?,?,?,?,?)',params:['bookmark-a','owner-source','workspace-a','document-a',0,'合成书签',NOW] },
    { sql:'INSERT INTO conversations(id,owner_id,workspace_id,title,archived,source_conversation_id,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?)',params:['conversation-a','owner-source','workspace-a','合成对话',0,null,NOW,NOW] },
    { sql:'INSERT INTO chat_messages(id,owner_id,conversation_id,role,content,metadata_json,created_at) VALUES(?,?,?,?,?,?,?)',params:['message-a','owner-source','conversation-a','user','只用于单元测试的合成文本','{"api_key":"message-secret-marker","safe":"yes"}',NOW] },
    { sql:'INSERT INTO archives(id,owner_id,workspace_id,title,source_conversation_id,metadata_json,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?)',params:['archive-a','owner-source','workspace-a','合成归档','conversation-a','{}',NOW,NOW] },
    { sql:'INSERT INTO workspace_ai_profiles(workspace_id,chat_connection_id,rewrite_connection_id,embedding_connection_id,revision) VALUES(?,?,?,?,?)',params:['workspace-a','connection-a','connection-a','connection-a',3] },
    { sql:'INSERT INTO preferences(owner_id,key,value_json,revision,updated_at) VALUES(?,?,?,?,?)',params:['owner-source','active_connection_id','"connection-a"',1,NOW] },
    { sql:'INSERT INTO source_versions(id,document_id,revision,original_blob_hash,original_codec,legacy_hash,canonical_hash,normalizer_version,chapter_count,metadata_json,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)',params:['source-version-a','document-a','source-r1',originalBlob.hash,'utf8',null,documentBytesHash,'source_normalized_v1',1,'{"title":"synthetic source"}',NOW] },
    { sql:'INSERT INTO source_chapters(id,source_version_id,chapter_index,title,normalized_blob_hash,text_hash,codepoint_length) VALUES(?,?,?,?,?,?,?)',params:['source-chapter-a','source-version-a',0,'合成章节',chapterBlob.hash,chapterTextHash,Array.from(chapter.toString('utf8')).length] },
    { sql:'INSERT INTO artifacts(id,owner_id,document_id,logical_key,fingerprint,revision,status,data_json,created_at) VALUES(?,?,?,?,?,?,?,?,?)',params:['artifact-a','owner-source','document-a','character:test','fingerprint-a',1,'ready','{"name":"合成角色","private_key":"artifact-secret-marker"}',NOW] },
    { sql:'INSERT INTO artifact_aliases(owner_id,document_id,logical_key,artifact_id,updated_at) VALUES(?,?,?,?,?)',params:['owner-source','document-a','character:test','artifact-a',NOW] },
    { sql:'INSERT INTO character_templates(id,owner_id,name,kind,current_revision,created_at,updated_at) VALUES(?,?,?,?,?,?,?)',params:['template-a','owner-source','合成模板','character',1,NOW,NOW] },
    { sql:'INSERT INTO template_revisions(template_id,revision,data_json,content_hash,created_at) VALUES(?,?,?,?,?)',params:['template-a',1,'{"fixed":{"name":"合成模板角色"}}','template-hash',NOW] },
    { sql:'INSERT INTO generation_candidates(id,owner_id,document_id,source_revision,request_hash,status,data_json,created_at) VALUES(?,?,?,?,?,?,?,?)',params:['candidate-a','owner-source','document-a','source-r1','candidate-request-hash','ready','{"candidate":"synthetic"}',NOW] },
    { sql:'INSERT INTO sessions(id,owner_id,workspace_id,document_id,source_version_id,current_branch_id,status,generation_epoch,created_at,updated_at) VALUES(?,?,?,?,?,?,?, ?,?,?)',params:['session-a','owner-source','workspace-a','document-a','source-version-a','branch-a','active',0,NOW,NOW] },
    { sql:'INSERT INTO session_revisions(id,session_id,branch_id,revision,parent_revision_id,kind,state_json,canonical_hash,created_at) VALUES(?,?,?,?,?,?,?,?,?)',params:['revision-a','session-a','branch-a',0,null,'initial','{"messages":[{"text":"合成故事历史"}],"memories":["合成记忆"]}','state-hash-a',NOW] },
    { sql:'UPDATE sessions SET current_revision_id=? WHERE id=?',params:['revision-a','session-a'] },
    { sql:'INSERT INTO session_characters(session_id,revision_id,character_id,data_json) VALUES(?,?,?,?)',params:['session-a','revision-a','character-a','{"name":"合成角色"}'] },
    { sql:'INSERT INTO turn_receipts(owner_id,session_id,turn_id,request_hash,status,job_id,revision_id,receipt_json,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?)',params:['owner-source','session-a','turn-a','turn-request-hash','running','job-running','revision-a','{"status":"running"}',NOW,NOW] },
    { sql:'INSERT INTO checkpoints(id,session_id,revision_id,name,metadata_version,created_at) VALUES(?,?,?,?,?,?)',params:['checkpoint-a','session-a','revision-a','合成检查点',1,NOW] },
    { sql:'INSERT INTO checkpoints(id,session_id,revision_id,name,created_at) VALUES(?,?,?,?,?)',params:['checkpoint-unknown','session-a','revision-a','来源未知检查点',NOW] },
    { sql:'INSERT INTO checkpoint_provenance(checkpoint_id,session_id,origin) VALUES(?,?,?)',params:['checkpoint-a','session-a','manual'] },
    { sql:'INSERT INTO checkpoint_provenance(checkpoint_id,session_id) VALUES(?,?)',params:['checkpoint-unknown','session-a'] },
    { sql:'INSERT INTO checkpoint_create_receipts(owner_id,story_id,request_id,request_hash,receipt_json,created_at) VALUES(?,?,?,?,?,?)',params:['owner-source','session-a','checkpoint-create-receipt','checkpoint-create-hash','{"id":"checkpoint-a","session_id":"session-a","revision":0,"name":"合成检查点"}',NOW] },
    { sql:'INSERT INTO checkpoint_operation_receipts(owner_id,story_id,request_id,action,checkpoint_id,request_hash,receipt_json,created_at) VALUES(?,?,?,\'delete\',?,?,?,?)',params:['owner-source','session-a','checkpoint-delete-receipt','checkpoint-deleted-a','checkpoint-delete-hash','{"id":"checkpoint-deleted-a","deleted":true}',NOW] },
    { sql:'INSERT INTO navigation_refs(id,session_id,branch_id,revision_id,source_chapter_index,source_offset,created_at) VALUES(?,?,?,?,?,?,?)',params:['navigation-a','session-a','branch-a','revision-a',0,4,NOW] },
    { sql:'INSERT INTO jobs(id,owner_id,kind,status,idempotency_scope,idempotency_key,request_hash,request_json,result_json,error_json,cancel_requested,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)',params:['job-running','owner-source','story_turn','running','session-a','turn-a','job-request-hash','{"api_key":"job-secret-marker","session_id":"session-a","turn_id":"turn-a"}',null,null,0,NOW,NOW] },
    { sql:'INSERT INTO jobs(id,owner_id,kind,status,idempotency_scope,idempotency_key,request_hash,request_json,result_json,error_json,cancel_requested,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)',params:['job-queued','owner-source','query','queued','conversation-a','query-a','job-request-hash-2','{"query":"synthetic"}',null,null,0,NOW,NOW] },
    { sql:'INSERT INTO job_batches(id,job_id,batch_index,status,request_json,result_json,error_json,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?)',params:['batch-a','job-running',0,'running','{"batch":"synthetic"}',null,null,NOW,NOW] },
    { sql:'INSERT INTO job_events(owner_id,job_id,event_type,payload_json,created_at) VALUES(?,?,?,?,?)',params:['owner-source','job-running','started','{"token":"event-secret-marker","status":"running"}',NOW] },
    { sql:'INSERT INTO provider_attempts(id,owner_id,job_id,connection_id,purpose,provider,model,status,request_fingerprint,response_fingerprint,started_at,finished_at,diagnostics_json) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)',params:['attempt-a','owner-source','job-running','connection-a','story_turn','synthetic-provider','synthetic-model','running','request-fingerprint',null,NOW,null,'{"authorization":"attempt-secret-marker"}'] },
    { sql:'INSERT INTO usage_records(id,owner_id,workspace_id,job_id,attempt_id,purpose,provider,model,usage_json,created_at) VALUES(?,?,?,?,?,?,?,?,?,?)',params:['usage-a','owner-source','workspace-a','job-running','attempt-a','story_turn','synthetic-provider','synthetic-model','{"input_tokens":17}',NOW] },
    { sql:'INSERT INTO document_chunks(id,document_id,chapter_id,source_revision,chapter_index,chunk_index,text,offset_start,offset_end,offset_basis) VALUES(?,?,?,?,?,?,?,?,?,?)',params:['chunk-a','document-a','chapter-a','source-r1',0,0,chapter.toString('utf8'),0,Array.from(chapter.toString('utf8')).length,'source_normalized_v1'] },
    { sql:'INSERT INTO embedding_variants(id,owner_id,document_id,source_revision,model,endpoint_fingerprint,dimensions,content_fingerprint,status,legacy_keyspace,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)',params:['variant-a','owner-source','document-a','source-r1','synthetic-embed','endpoint-fingerprint',2,'content-fingerprint','ready',null,NOW] },
    { sql:'INSERT INTO embedding_vectors(variant_id,chunk_id,vector_json,dimensions) VALUES(?,?,?,?)',params:['variant-a','chunk-a','[0.125,0.875]',2] },
    { sql:'INSERT INTO index_checkpoints(variant_id,status,completed,total,error,updated_at) VALUES(?,?,?,?,?,?)',params:['variant-a','ready',1,1,null,NOW] },
    { sql:'INSERT INTO connections(id,owner_id,name,provider,base_url,chat_model,rewrite_model,embedding_model,options_json,secret_ref,enabled,revision,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)',params:['connection-a','owner-source','Synthetic API','synthetic-provider','https://example.invalid/v1','synthetic-chat','','synthetic-embed','{"api_key":"connection-options-secret-marker","temperature":0.2}','secret-ref-secret-marker',1,2,NOW,NOW] },
    { sql:'INSERT INTO connection_secrets(secret_ref,owner_id,ciphertext,iv,auth_tag,updated_at) VALUES(?,?,?,?,?,?)',params:['secret-ref-secret-marker','owner-source','ciphertext-secret-marker','iv-secret-marker','tag-secret-marker',NOW] },
    { sql:'INSERT INTO media_objects(id,owner_id,blob_hash,mime_type,size_bytes,filename,metadata_json,created_at) VALUES(?,?,?,?,?,?,?,?)',params:['media-a','owner-source',mediaBlob.hash,'application/octet-stream',media.length,'synthetic.bin','{"label":"synthetic"}',NOW] },
    { sql:'INSERT INTO media_legacy_refs(owner_id,legacy_path,media_id,diagnostic) VALUES(?,?,?,?)',params:['owner-source','legacy/synthetic.bin','media-a','synthetic migrated ref'] },
    { sql:'INSERT INTO migration_runs(id,owner_id,bundle_hash,status,report_json,receipt_json,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?)',params:['migration-a','owner-source','a'.repeat(64),'restored','{"objects":1}','{"status":"old receipt"}',NOW,NOW] },
    { sql:'INSERT INTO workspace_documents(workspace_id,document_id,created_at) VALUES(?,?,?)',params:['workspace-other','document-other',NOW] }
  ]);
}

function unpack(bytes) {
  assert.ok(bytes.subarray(0,PREFIX.length).equals(PREFIX));
  const length = bytes.readUInt32BE(PREFIX.length);
  const start = PREFIX.length + 4;
  const header = JSON.parse(bytes.subarray(start,start + length).toString('utf8'));
  let offset = start + length;
  const files = header.manifest.entries.map((entry) => {
    const file = { path: entry.path, bytes: bytes.subarray(offset,offset + entry.byteLength) };
    offset += entry.byteLength;
    return file;
  });
  return { header, files };
}

function repack(header, files, objectCounts = header.manifest.objectCounts) {
  const manifest = createBundleManifest({
    source: header.manifest.source,
    files,
    objectCounts,
    dependencies: header.manifest.dependencies,
    recoverability: header.manifest.recoverability,
    sensitiveFieldsExcluded: header.manifest.exclusions.sensitiveFields,
    createdAt: header.manifest.createdAt
  });
  const headerBytes = Buffer.from(canonicalJson({ container: header.container, manifest }),'utf8');
  const lengthBytes = Buffer.allocUnsafe(4);
  lengthBytes.writeUInt32BE(headerBytes.length);
  return Buffer.concat([PREFIX,lengthBytes,headerBytes,...files.map((file) => Buffer.from(file.bytes))]);
}

function rewriteData(bytes, mutate, objectCounts = undefined) {
  const { header, files } = unpack(bytes);
  const index = files.findIndex((file) => file.path === 'data/records.json');
  const data = JSON.parse(files[index].bytes.toString('utf8'));
  mutate(data);
  if (data.schemaVersion < 10) {
    delete data.tables.story_turn_undo_receipts;
    objectCounts = { ...(objectCounts || header.manifest.objectCounts) };
    delete objectCounts.story_turn_undo_receipts;
  }
  files[index] = { path: files[index].path, bytes: Buffer.from(canonicalJson(data),'utf8') };
  return repack(header,files,objectCounts);
}

function stripV7Fields(data) {
  delete data.tables.checkpoint_operation_receipts;
  delete data.tables.checkpoint_provenance;
  for (const row of data.tables.checkpoints) delete row.metadata_version;
}

function stripPreV6RepairFields(data) {
  for (const row of data.tables.job_batches) {
    delete row.repair_status;
    delete row.repair_request_json;
    delete row.repair_result_json;
    delete row.repair_error_json;
  }
}

test('exports the complete owner-scoped row set and referenced content blobs while excluding account and API secrets', async (t) => {
  const h = await makeHarness();
  t.after(() => h.close());
  const bundle = await h.service.exportBundle('owner-source');
  const text = bundle.bytes.toString('latin1');

  assert.equal(bundle.manifest.format,'chuanshu-web-bundle-v1');
  assert.equal(bundle.manifest.objectCounts.workspaces,1);
  assert.equal(bundle.manifest.objectCounts.documents,1);
  assert.equal(bundle.manifest.objectCounts.session_revisions,1);
  assert.equal(bundle.manifest.objectCounts.chat_messages,1);
  assert.equal(bundle.manifest.objectCounts.jobs,2);
  assert.equal(bundle.manifest.objectCounts.embedding_vectors,1);
  assert.equal(bundle.manifest.objectCounts.migration_runs,1);
  assert.equal(bundle.manifest.objectCounts.checkpoint_operation_receipts,1);
  assert.equal(bundle.manifest.objectCounts.blobs,3);
  assert.equal(bundle.manifest.recoverability.complete,false);
  assert.equal(text.includes('owner-source'),false);
  for (const marker of [
    'source-password-hash-secret','source-password-salt-secret','session-token-hash-secret',
    'csrf-secret','bootstrap-token-hash-secret','secret-ref-secret-marker',
    'ciphertext-secret-marker','iv-secret-marker','tag-secret-marker',
    'connection-options-secret-marker','job-secret-marker','event-secret-marker',
    'attempt-secret-marker','artifact-secret-marker','owner-other','document-other'
  ]) assert.equal(text.includes(marker),false,marker);
  assert.equal(bundle.bytes.includes(Buffer.from('合成故事历史','utf8')),true);
  assert.ok(bundle.manifest.entries.some((entry) => entry.path === 'data/records.json'));
  assert.equal(bundle.manifest.entries.filter((entry) => entry.path.startsWith('blobs/')).length,3);
  const destination = await makeDestination(h.root);
  t.after(() => destination.close());
  const preview = await destination.service.dryRunImport(bundle.bytes,{ ownerId:'owner-target' });
  assert.equal(preview.valid,true);
  assert.equal(preview.blobCount,3);
});

test('verifies exact member bytes and hashes before dry-run accepts a bundle', async (t) => {
  const h = await makeHarness();
  t.after(() => h.close());
  const bundle = await h.service.exportBundle('owner-source');
  const { header } = unpack(bundle.bytes);
  const offset = PREFIX.length + 4 + Buffer.byteLength(canonicalJson({ container: header.container, manifest: header.manifest }));
  const changed = Buffer.from(bundle.bytes);
  changed[offset + 16] ^= 0x01;
  await assert.rejects(
    h.service.dryRunImport(changed,{ ownerId:'owner-target' }),
    (error) => error.code === 'hash_mismatch'
  );
});

test('portable schema v9 exports and restores checkpoint provenance and authoring command receipts', async (t) => {
  const h = await makeHarness();
  t.after(() => h.close());
  const bundle = await h.service.exportBundle('owner-source');
  const data = JSON.parse(unpack(bundle.bytes).files.find((file) => file.path === 'data/records.json').bytes.toString('utf8'));
  assert.equal(data.schemaVersion, WEB_SCHEMA_VERSION);
  assert.equal(data.tables.checkpoints[0].metadata_version, 1);
  assert.equal(Object.hasOwn(data.tables.checkpoints.find((row) => row.id === 'checkpoint-a'), 'origin'), false);
  assert.equal(data.tables.checkpoint_provenance.find((row) => row.checkpoint_id === 'checkpoint-a').origin, 'manual');
  assert.equal(data.tables.checkpoint_provenance.find((row) => row.checkpoint_id === 'checkpoint-unknown').origin, 'legacy_unknown');
  assert.equal(data.tables.checkpoint_operation_receipts[0].checkpoint_id, 'checkpoint-deleted-a');
  const destination = await makeDestination(h.root);
  t.after(() => destination.close());
  assert.equal((await destination.service.dryRunImport(bundle.bytes,{ ownerId:'owner-target' })).valid,true);
  await destination.service.restoreBundle(bundle.bytes,{ ownerId:'owner-target' });
  assert.equal((await destination.db.get('SELECT metadata_version FROM checkpoints WHERE id=?',['checkpoint-a'])).metadata_version,1);
  assert.equal((await destination.db.get('SELECT origin FROM checkpoint_provenance WHERE checkpoint_id=?',['checkpoint-a'])).origin,'manual');
  assert.equal((await destination.db.get('SELECT origin FROM checkpoint_provenance WHERE checkpoint_id=?',['checkpoint-unknown'])).origin,'legacy_unknown');
  assert.deepEqual(
    await destination.db.get('SELECT checkpoint_id,action,request_hash,receipt_json FROM checkpoint_operation_receipts WHERE owner_id=? AND request_id=?',['owner-target','checkpoint-delete-receipt']),
    {checkpoint_id:'checkpoint-deleted-a',action:'delete',request_hash:'checkpoint-delete-hash',receipt_json:'{"deleted":true,"id":"checkpoint-deleted-a"}'}
  );
});

test('portable schema v8 only upgrades checkpoints with a matching creation receipt to manual', async (t) => {
  const h = await makeHarness();
  t.after(() => h.close());
  const bundle = await h.service.exportBundle('owner-source');
  const v8Counts = { ...bundle.manifest.objectCounts };
  delete v8Counts.checkpoint_provenance;
  const v8 = rewriteData(bundle.bytes, (data) => {
    data.schemaVersion = 8;
    delete data.tables.checkpoint_provenance;
  },v8Counts);
  const destination = await makeDestination(h.root);
  t.after(() => destination.close());
  assert.equal((await destination.service.dryRunImport(v8,{ ownerId:'owner-target' })).valid,true);
  await destination.service.restoreBundle(v8,{ ownerId:'owner-target' });
  assert.equal((await destination.db.get('SELECT origin FROM checkpoint_provenance WHERE checkpoint_id=?',['checkpoint-a'])).origin,'manual');
  assert.equal((await destination.db.get('SELECT origin FROM checkpoint_provenance WHERE checkpoint_id=?',['checkpoint-unknown'])).origin,'legacy_unknown');
});

test('portable schema v9 rejects manual checkpoint provenance without a matching creation receipt', async (t) => {
  const h = await makeHarness();
  t.after(() => h.close());
  const bundle = await h.service.exportBundle('owner-source');
  const unproven = rewriteData(bundle.bytes, (data) => {
    const receipt = data.tables.checkpoint_create_receipts.find((row) => row.request_id === 'checkpoint-create-receipt');
    receipt.receipt_json = '{"id":"different-checkpoint","session_id":"session-a"}';
  });
  await assert.rejects(
    () => h.service.dryRunImport(unproven,{ ownerId:'owner-target' }),
    (error) => error.code === 'checkpoint_origin_unproven'
  );
});

test('imports portable schema v7 authoring receipts with an empty undo-data default', async (t) => {
  const h = await makeHarness();
  t.after(() => h.close());
  await h.db.run('INSERT INTO authoring_command_receipts(owner_id,story_id,request_id,request_hash,command_ids_json,revision_id,undo_data_json,created_at) VALUES(?,?,?,?,?,?,?,?)',[
    'owner-source','session-a','authoring-v7','hash-v7','["command-v7"]','revision-a','{"version":1,"undoable":true}',NOW,
  ]);
  const bundle = await h.service.exportBundle('owner-source');
  const v7Counts = { ...bundle.manifest.objectCounts };
  delete v7Counts.checkpoint_provenance;
  const v7 = rewriteData(bundle.bytes, (data) => {
    data.schemaVersion = 7;
    delete data.tables.checkpoint_provenance;
    for (const row of data.tables.authoring_command_receipts) delete row.undo_data_json;
  },v7Counts);
  const destination = await makeDestination(h.root);
  t.after(() => destination.close());
  assert.equal((await destination.service.dryRunImport(v7,{ ownerId:'owner-target' })).valid,true);
  await destination.service.restoreBundle(v7,{ ownerId:'owner-target' });
  assert.equal((await destination.db.get('SELECT undo_data_json FROM authoring_command_receipts WHERE owner_id=? AND request_id=?',['owner-target','authoring-v7'])).undo_data_json,'{}');
});

test('portable schema v6 remains importable with checkpoint metadata defaults', async (t) => {
  const h = await makeHarness();
  t.after(() => h.close());
  const bundle = await h.service.exportBundle('owner-source');
  const v6Counts={...bundle.manifest.objectCounts};
  delete v6Counts.checkpoint_operation_receipts;
  delete v6Counts.checkpoint_provenance;
  const v6 = rewriteData(bundle.bytes,(data) => {
    data.schemaVersion = 6;
    stripV7Fields(data);
  },v6Counts);
  const destination = await makeDestination(h.root);
  t.after(() => destination.close());
  assert.equal((await destination.service.dryRunImport(v6,{ ownerId:'owner-target' })).valid,true);
  await destination.service.restoreBundle(v6,{ ownerId:'owner-target' });
  assert.equal((await destination.db.get('SELECT metadata_version FROM checkpoints WHERE id=?',['checkpoint-a'])).metadata_version,1);
  assert.equal((await destination.db.get('SELECT COUNT(*) AS count FROM checkpoint_operation_receipts WHERE owner_id=?',['owner-target'])).count,0);
});

test('portable schema v7 exports and restores repair fields separately from the original batch result', async (t) => {
  const h = await makeHarness();
  t.after(() => h.close());
  const originalResult = '{"original":"batch result"}';
  const repairRequest = '{"field":"summary","operation":"single-field-repair"}';
  const repairResult = '{"value":"repaired summary"}';
  const repairError = '{"code":"prior-repair-error"}';
  await h.db.batch([
    { sql:'UPDATE job_batches SET result_json=?,repair_status=?,repair_request_json=?,repair_result_json=?,repair_error_json=? WHERE id=?',params:[originalResult,'completed',repairRequest,repairResult,repairError,'batch-a'] },
    { sql:'INSERT INTO job_batches(id,job_id,batch_index,status,request_json,result_json,error_json,repair_status,repair_request_json,repair_result_json,repair_error_json,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)',params:['batch-requesting','job-running',1,'completed','{"batch":"synthetic"}','{"original":"stable"}',null,'requesting','{"field":"summary"}',null,null,NOW,NOW] }
  ]);
  const bundle = await h.service.exportBundle('owner-source');
  const data = JSON.parse(unpack(bundle.bytes).files.find((file) => file.path === 'data/records.json').bytes.toString('utf8'));
  assert.equal(data.schemaVersion, WEB_SCHEMA_VERSION);
  const exportedBatch = data.tables.job_batches.find((row) => row.id === 'batch-a');
  assert.equal(exportedBatch.result_json, originalResult);
  assert.equal(exportedBatch.repair_status, 'completed');
  assert.deepEqual(JSON.parse(exportedBatch.repair_request_json), JSON.parse(repairRequest));
  assert.deepEqual(JSON.parse(exportedBatch.repair_result_json), JSON.parse(repairResult));
  assert.deepEqual(JSON.parse(exportedBatch.repair_error_json), JSON.parse(repairError));
  const exportedRequestingBatch = data.tables.job_batches.find((row) => row.id === 'batch-requesting');
  assert.equal(exportedRequestingBatch.repair_status, 'requesting');
  assert.equal(exportedRequestingBatch.repair_result_json, null);
  assert.equal(exportedRequestingBatch.repair_error_json, null);

  const destination = await makeDestination(h.root);
  t.after(() => destination.close());
  assert.equal((await destination.service.dryRunImport(bundle.bytes,{ ownerId:'owner-target' })).valid,true);
  await destination.service.restoreBundle(bundle.bytes,{ ownerId:'owner-target' });
  const restoredBatch = await destination.db.get('SELECT status,result_json,repair_status,repair_request_json,repair_result_json,repair_error_json FROM job_batches WHERE id=?',['batch-a']);
  assert.equal(restoredBatch.result_json, originalResult);
  assert.equal(restoredBatch.repair_status, 'completed');
  assert.deepEqual(JSON.parse(restoredBatch.repair_request_json), JSON.parse(repairRequest));
  assert.deepEqual(JSON.parse(restoredBatch.repair_result_json), JSON.parse(repairResult));
  assert.deepEqual(JSON.parse(restoredBatch.repair_error_json), JSON.parse(repairError));
  const restoredRequestingBatch = await destination.db.get('SELECT status,result_json,repair_status,repair_request_json FROM job_batches WHERE id=?',['batch-requesting']);
  assert.equal(restoredRequestingBatch.result_json, '{"original":"stable"}');
  assert.equal(restoredRequestingBatch.repair_status, 'interrupted_unknown');
  assert.deepEqual(JSON.parse(restoredRequestingBatch.repair_request_json), { field:'summary' });
});

test('imports schema version 1 bundles with empty defaults for newer receipt tables', async (t) => {
  const h = await makeHarness();
  t.after(() => h.close());
  const bundle = await h.service.exportBundle('owner-source');
  const legacyCounts = { ...bundle.manifest.objectCounts };
  for (const table of ['authoring_command_receipts','story_lifecycle_receipts','artifact_alias_lifecycle_receipts','template_lifecycle_receipts','assistant_responses','assistant_operations','checkpoint_create_receipts','checkpoint_operation_receipts','checkpoint_provenance']) delete legacyCounts[table];
  const legacy = rewriteData(bundle.bytes,(data) => {
    data.schemaVersion = 1;
    stripV7Fields(data);
    stripPreV6RepairFields(data);
    for (const table of ['authoring_command_receipts','story_lifecycle_receipts','artifact_alias_lifecycle_receipts','template_lifecycle_receipts','assistant_responses','assistant_operations','checkpoint_create_receipts']) delete data.tables[table];
    for (const row of data.tables.artifact_aliases) { delete row.deleted_at; delete row.metadata_revision; }
    for (const row of data.tables.character_templates) { delete row.deleted_at; delete row.metadata_revision; }
  },legacyCounts);
  const destination = await makeDestination(h.root);
  t.after(() => destination.close());
  const preview = await destination.service.dryRunImport(legacy,{ ownerId:'owner-target' });
  assert.equal(preview.valid,true);
  await destination.service.restoreBundle(legacy,{ ownerId:'owner-target' });
  assert.equal((await destination.db.get('SELECT COUNT(*) AS count FROM authoring_command_receipts WHERE owner_id=?',['owner-target'])).count,0);
  assert.equal((await destination.db.get('SELECT COUNT(*) AS count FROM story_lifecycle_receipts WHERE owner_id=?',['owner-target'])).count,0);
  assert.equal((await destination.db.get('SELECT COUNT(*) AS count FROM assistant_responses WHERE owner_id=?',['owner-target'])).count,0);
  assert.equal((await destination.db.get('SELECT COUNT(*) AS count FROM checkpoint_create_receipts WHERE owner_id=?',['owner-target'])).count,0);
  assert.equal((await destination.db.get('SELECT origin FROM checkpoint_provenance WHERE checkpoint_id=?',['checkpoint-a'])).origin,'legacy_unknown');
});

test('imports schema version 2 bundles with defaults for new alias and template tombstone fields', async (t) => {
  const h = await makeHarness();
  t.after(() => h.close());
  const bundle = await h.service.exportBundle('owner-source');
  const v2Counts = { ...bundle.manifest.objectCounts };
  delete v2Counts.artifact_alias_lifecycle_receipts;
  delete v2Counts.template_lifecycle_receipts;
  delete v2Counts.assistant_responses;
  delete v2Counts.assistant_operations;
  delete v2Counts.checkpoint_create_receipts;
  delete v2Counts.checkpoint_operation_receipts;
  delete v2Counts.checkpoint_provenance;
  const v2 = rewriteData(bundle.bytes,(data) => {
    data.schemaVersion = 2;
    stripV7Fields(data);
    stripPreV6RepairFields(data);
    delete data.tables.artifact_alias_lifecycle_receipts;
    delete data.tables.template_lifecycle_receipts;
    delete data.tables.assistant_responses;
    delete data.tables.assistant_operations;
    delete data.tables.checkpoint_create_receipts;
    for (const row of data.tables.artifact_aliases) { delete row.deleted_at; delete row.metadata_revision; }
    for (const row of data.tables.character_templates) { delete row.deleted_at; delete row.metadata_revision; }
  },v2Counts);
  const destination = await makeDestination(h.root);
  t.after(() => destination.close());
  assert.equal((await destination.service.dryRunImport(v2,{ ownerId:'owner-target' })).valid,true);
  await destination.service.restoreBundle(v2,{ ownerId:'owner-target' });
  assert.deepEqual(await destination.db.get('SELECT deleted_at,metadata_revision FROM artifact_aliases WHERE document_id=? AND logical_key=?',['document-a','character:test']),{deleted_at:null,metadata_revision:1});
  assert.deepEqual(await destination.db.get('SELECT deleted_at,metadata_revision FROM character_templates WHERE id=?',['template-a']),{deleted_at:null,metadata_revision:1});
});

test('imports schema version 3 bundles with empty assistant and checkpoint request ledgers', async (t) => {
  const h = await makeHarness();
  t.after(() => h.close());
  const bundle = await h.service.exportBundle('owner-source');
  const v3Counts={...bundle.manifest.objectCounts};
  delete v3Counts.assistant_responses;
  delete v3Counts.assistant_operations;
  delete v3Counts.checkpoint_create_receipts;
  delete v3Counts.checkpoint_operation_receipts;
  delete v3Counts.checkpoint_provenance;
  const v3=rewriteData(bundle.bytes,(data)=>{
    data.schemaVersion=3;
    stripV7Fields(data);
    stripPreV6RepairFields(data);
    delete data.tables.assistant_responses;
    delete data.tables.assistant_operations;
    delete data.tables.checkpoint_create_receipts;
  },v3Counts);
  const destination=await makeDestination(h.root);
  t.after(()=>destination.close());
  assert.equal((await destination.service.dryRunImport(v3,{ownerId:'owner-target'})).valid,true);
  await destination.service.restoreBundle(v3,{ownerId:'owner-target'});
  assert.equal((await destination.db.get('SELECT COUNT(*) AS count FROM assistant_responses WHERE owner_id=?',['owner-target'])).count,0);
  assert.equal((await destination.db.get('SELECT COUNT(*) AS count FROM assistant_operations WHERE owner_id=?',['owner-target'])).count,0);
  assert.equal((await destination.db.get('SELECT COUNT(*) AS count FROM checkpoint_create_receipts WHERE owner_id=?',['owner-target'])).count,0);
});

test('imports schema version 4 bundles with an empty checkpoint creation receipt table', async (t) => {
  const h = await makeHarness();
  t.after(() => h.close());
  const bundle = await h.service.exportBundle('owner-source');
  const v4Counts={...bundle.manifest.objectCounts};
  delete v4Counts.checkpoint_create_receipts;
  delete v4Counts.checkpoint_operation_receipts;
  delete v4Counts.checkpoint_provenance;
  const v4=rewriteData(bundle.bytes,(data)=>{
    data.schemaVersion=4;
    stripV7Fields(data);
    stripPreV6RepairFields(data);
    delete data.tables.checkpoint_create_receipts;
  },v4Counts);
  const destination=await makeDestination(h.root);
  t.after(()=>destination.close());
  assert.equal((await destination.service.dryRunImport(v4,{ownerId:'owner-target'})).valid,true);
  await destination.service.restoreBundle(v4,{ownerId:'owner-target'});
  assert.equal((await destination.db.get('SELECT COUNT(*) AS count FROM assistant_responses WHERE owner_id=?',['owner-target'])).count,0);
  assert.equal((await destination.db.get('SELECT COUNT(*) AS count FROM checkpoint_create_receipts WHERE owner_id=?',['owner-target'])).count,0);
});

test('imports schema version 5 bundles with null defaults for single repair fields', async (t) => {
  const h = await makeHarness();
  t.after(() => h.close());
  const bundle = await h.service.exportBundle('owner-source');
  const v5Counts={...bundle.manifest.objectCounts};
  delete v5Counts.checkpoint_operation_receipts;
  delete v5Counts.checkpoint_provenance;
  const v5 = rewriteData(bundle.bytes,(data) => {
    data.schemaVersion = 5;
    stripV7Fields(data);
    stripPreV6RepairFields(data);
  },v5Counts);
  const destination = await makeDestination(h.root);
  t.after(() => destination.close());
  assert.equal((await destination.service.dryRunImport(v5,{ ownerId:'owner-target' })).valid,true);
  await destination.service.restoreBundle(v5,{ ownerId:'owner-target' });
  assert.equal((await destination.db.get('SELECT origin FROM checkpoint_provenance WHERE checkpoint_id=?',['checkpoint-a'])).origin,'manual');
  assert.deepEqual(
    await destination.db.get('SELECT repair_status,repair_request_json,repair_result_json,repair_error_json FROM job_batches WHERE id=?',['batch-a']),
    { repair_status:null,repair_request_json:null,repair_result_json:null,repair_error_json:null }
  );
});

test('dry-run rejects malformed and duplicate primary IDs', async (t) => {
  const h = await makeHarness();
  t.after(() => h.close());
  const bundle = await h.service.exportBundle('owner-source');
  const malformed = rewriteData(bundle.bytes,(data) => { data.tables.workspaces[0].id = { unexpected:'object' }; });
  await assert.rejects(
    h.service.dryRunImport(malformed,{ ownerId:'owner-target' }),
    (error) => error instanceof BackupServiceError && ['invalid_primary_key','missing_reference'].includes(error.code)
  );
  const duplicate = rewriteData(bundle.bytes,(data) => { data.tables.workspaces.push({ ...data.tables.workspaces[0] }); });
  await assert.rejects(
    h.service.dryRunImport(duplicate,{ ownerId:'owner-target' }),
    (error) => error instanceof BackupServiceError && error.code === 'duplicate_bundle_id'
  );
});

test('restore is additive, remaps owner rows, preserves target account credentials, and is idempotent for identical bytes', async (t) => {
  const h = await makeHarness();
  t.after(() => h.close());
  await h.db.batch([
    { sql:'INSERT INTO authoring_command_receipts(owner_id,story_id,request_id,request_hash,command_ids_json,revision_id,undo_data_json,created_at) VALUES(?,?,?,?,?,?,?,?)',params:['owner-source','session-a','authoring-request-a','request-hash-a','["command-a"]','revision-a','{"version":1,"undoable":true,"changes":[{"before":null,"after":{"name":"synthetic"}}]}',NOW] },
    { sql:'INSERT INTO story_lifecycle_receipts(owner_id,story_id,request_id,action,request_hash,created_at) VALUES(?,?,?,\'delete\',?,?)',params:['owner-source','session-a','delete-request-a','delete-hash-a',NOW] },
    { sql:'INSERT INTO artifact_alias_lifecycle_receipts(owner_id,document_id,logical_key,request_id,action,request_hash,metadata_revision,created_at) VALUES(?,?,?, ?,\'delete\',?,?,?)',params:['owner-source','document-a','character:test','alias-delete-a','alias-delete-hash-a',2,NOW] },
    { sql:'INSERT INTO template_lifecycle_receipts(owner_id,template_id,request_id,action,request_hash,metadata_revision,created_at) VALUES(?,?,?,\'restore\',?,?,?)',params:['owner-source','template-a','template-restore-a','template-restore-hash-a',3,NOW] },
  ]);
  const bundle = await h.service.exportBundle('owner-source');
  assert.equal(bundle.manifest.objectCounts.authoring_command_receipts,1);
  assert.equal(bundle.manifest.objectCounts.story_lifecycle_receipts,1);
  assert.equal(bundle.manifest.objectCounts.artifact_alias_lifecycle_receipts,1);
  assert.equal(bundle.manifest.objectCounts.template_lifecycle_receipts,1);
  const destination = await makeDestination(h.root);
  t.after(() => destination.close());
  const first = await destination.service.restoreBundle(bundle.bytes,{ ownerId:'owner-target' });
  assert.equal(first.status,'restored');
  assert.equal(first.targetOwnerId,'owner-target');
  assert.equal(first.importedCounts.documents,1);
  const targetWorkspace = await destination.db.get('SELECT * FROM workspaces WHERE id=?',['workspace-a']);
  assert.equal(targetWorkspace.owner_id,'owner-target');
  const targetMessage = await destination.db.get('SELECT * FROM chat_messages WHERE id=?',['message-a']);
  assert.equal(targetMessage.owner_id,'owner-target');
  assert.equal(targetMessage.content,'只用于单元测试的合成文本');
  const targetConnection = await destination.db.get('SELECT * FROM connections WHERE id=?',['connection-a']);
  assert.equal(targetConnection.owner_id,'owner-target');
  assert.equal(targetConnection.secret_ref,null);
  assert.equal(await destination.db.get('SELECT secret_ref FROM connection_secrets WHERE owner_id=?',['owner-target']),null);
  const targetOwner = await destination.db.get('SELECT password_salt,password_hash FROM owners WHERE id=?',['owner-target']);
  assert.equal(targetOwner.password_salt,'target-password-salt-secret');
  assert.equal(targetOwner.password_hash,'target-password-hash-secret');
  assert.equal((await destination.db.get('SELECT COUNT(*) AS count FROM session_revisions WHERE session_id=?',['session-a'])).count,1);
  assert.equal((await destination.db.get('SELECT COUNT(*) AS count FROM authoring_command_receipts WHERE owner_id=?',['owner-target'])).count,1);
  const restoredAuthoringReceipt = await destination.db.get('SELECT undo_data_json FROM authoring_command_receipts WHERE owner_id=? AND request_id=?',['owner-target','authoring-request-a']);
  assert.deepEqual(JSON.parse(restoredAuthoringReceipt.undo_data_json), { version:1,undoable:true,changes:[{before:null,after:{name:'synthetic'}}] });
  assert.equal((await destination.db.get('SELECT COUNT(*) AS count FROM story_lifecycle_receipts WHERE owner_id=?',['owner-target'])).count,1);
  assert.equal((await destination.db.get('SELECT COUNT(*) AS count FROM artifact_alias_lifecycle_receipts WHERE owner_id=?',['owner-target'])).count,1);
  assert.equal((await destination.db.get('SELECT COUNT(*) AS count FROM template_lifecycle_receipts WHERE owner_id=?',['owner-target'])).count,1);
  assert.equal((await destination.db.get('SELECT COUNT(*) AS count FROM usage_records WHERE owner_id=?',['owner-target'])).count,1);
  const second = await destination.service.restoreBundle(bundle.bytes,{ ownerId:'owner-target' });
  assert.equal(second.status,'noop');
  assert.equal((await destination.db.get('SELECT COUNT(*) AS count FROM workspaces WHERE owner_id=?',['owner-target'])).count,1);
  assert.equal((await destination.db.get('SELECT COUNT(*) AS count FROM migration_runs WHERE owner_id=? AND bundle_hash=?',['owner-target',bundle.bundleHash])).count,1);
});

test('rejects colliding IDs without partially inserting other rows', async (t) => {
  const h = await makeHarness();
  t.after(() => h.close());
  const bundle = await h.service.exportBundle('owner-source');
  const destination = await makeDestination(h.root);
  t.after(() => destination.close());
  await destination.db.run('INSERT INTO workspaces(id,owner_id,name,description,revision,created_at,updated_at) VALUES(?,?,?,?,?,?,?)',['workspace-a','owner-target','existing target value','',1,NOW,NOW]);
  const preview = await destination.service.dryRunImport(bundle.bytes,{ ownerId:'owner-target' });
  assert.equal(preview.valid,false);
  assert.ok(preview.conflicts.some((item) => item.table === 'workspaces'));
  await assert.rejects(
    destination.service.restoreBundle(bundle.bytes,{ ownerId:'owner-target' }),
    (error) => error instanceof BackupServiceError && error.code === 'restore_conflict'
  );
  assert.equal((await destination.db.get('SELECT COUNT(*) AS count FROM workspaces WHERE owner_id=?',['owner-target'])).count,1);
  assert.equal((await destination.db.get('SELECT COUNT(*) AS count FROM documents WHERE owner_id=?',['owner-target'])).count,0);
  assert.equal((await destination.db.get('SELECT COUNT(*) AS count FROM migration_runs WHERE owner_id=?',['owner-target'])).count,0);
});

test('dry-run checks large key sets without exceeding SQLite expression depth', async (t) => {
  const h = await makeHarness();
  t.after(() => h.close());
  const statements = Array.from({ length: 1100 }, (_, index) => ({
    sql:'INSERT INTO conversations(id,owner_id,workspace_id,title,archived,source_conversation_id,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?)',
    params:[`conversation-large-${index}`,'owner-source','workspace-a',`Synthetic ${index}`,0,null,NOW,NOW]
  }));
  await h.db.batch(statements);
  const bundle = await h.service.exportBundle('owner-source');
  const destination = await makeDestination(h.root);
  t.after(() => destination.close());
  const preview = await destination.service.dryRunImport(bundle.bytes,{ ownerId:'owner-target' });
  assert.equal(preview.valid,true);
  assert.equal(preview.counts.conversations,1101);
});

test('restore never queues or replays in-flight jobs and marks their attempts and receipts safely', async (t) => {
  const h = await makeHarness();
  t.after(() => h.close());
  const bundle = await h.service.exportBundle('owner-source');
  const destination = await makeDestination(h.root);
  t.after(() => destination.close());
  const restored = await destination.service.restoreBundle(bundle.bytes,{ ownerId:'owner-target' });
  assert.equal(restored.interruptedJobs.length,2);
  const running = await destination.db.get('SELECT status,cancel_requested FROM jobs WHERE id=?',['job-running']);
  const queued = await destination.db.get('SELECT status,cancel_requested FROM jobs WHERE id=?',['job-queued']);
  assert.equal(running.status,'interrupted_unknown');
  assert.equal(running.cancel_requested,1);
  assert.equal(queued.status,'cancelled');
  assert.equal(queued.cancel_requested,1);
  assert.equal((await destination.db.get('SELECT status FROM provider_attempts WHERE id=?',['attempt-a'])).status,'unknown');
  assert.equal((await destination.db.get('SELECT status FROM turn_receipts WHERE session_id=?',['session-a'])).status,'interrupted_unknown');
  assert.equal((await destination.db.get('SELECT COUNT(*) AS count FROM jobs WHERE owner_id=? AND status=\'queued\'',['owner-target'])).count,0);
  assert.equal((await destination.db.get('SELECT COUNT(*) AS count FROM job_events WHERE owner_id=? AND event_type=\'interrupted_unknown\'',['owner-target'])).count,1);
});

test('rejects explicit secret fields in an otherwise well-formed bundle', async (t) => {
  const h = await makeHarness();
  t.after(() => h.close());
  const bundle = await h.service.exportBundle('owner-source');
  const unsafe = rewriteData(bundle.bytes,(data) => { data.tables.connections[0].secret_ref = 'should-not-be-imported'; });
  await assert.rejects(
    h.service.dryRunImport(unsafe,{ ownerId:'owner-target' }),
    (error) => error instanceof BackupServiceError && ['secret_material_present','invalid_row_columns'].includes(error.code)
  );
});
