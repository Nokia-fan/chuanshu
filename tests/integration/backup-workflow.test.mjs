import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createRuntime } from '../../server.mjs';

test('portable backup exports private Web data without credentials and restores additively and idempotently over HTTP', async (t) => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'chuanshu-web-backup-http-'));
  const restoreDataDir = await mkdtemp(path.join(os.tmpdir(), 'chuanshu-web-backup-restore-'));
  const runtimeConfig = {
    host: '127.0.0.1', port: 0, dataDir,
    databasePath: path.join(dataDir, 'chuanshu.sqlite'),
    blobDir: path.join(dataDir, 'blobs'), tempDir: path.join(dataDir, 'tmp'),
    secretKeyPath: path.join(dataDir, 'secret.key'),
    publicOrigin: '', trustedProxy: false, secureCookies: false,
    maxJsonBytes: 4 * 1024 * 1024, maxDocumentBytes: 8 * 1024 * 1024,
    maxBundleBytes: 4 * 1024 * 1024, maxBundleManifestBytes: 1024 * 1024,
    maxUrlRedirects: 2, urlTimeoutMs: 3000,
  };
  const runtime = await createRuntime(runtimeConfig);
  runtime.server.listen(0, '127.0.0.1');
  await new Promise((resolve, reject) => {
    runtime.server.once('listening', resolve);
    runtime.server.once('error', reject);
  });
  const base = `http://127.0.0.1:${runtime.server.address().port}`;
  const restoreConfig = {
    ...runtimeConfig,
    dataDir: restoreDataDir,
    databasePath: path.join(restoreDataDir, 'chuanshu.sqlite'),
    blobDir: path.join(restoreDataDir, 'blobs'),
    tempDir: path.join(restoreDataDir, 'tmp'),
    secretKeyPath: path.join(restoreDataDir, 'secret.key'),
  };
  const restoreRuntime = await createRuntime(restoreConfig);
  restoreRuntime.server.listen(0, '127.0.0.1');
  await new Promise((resolve, reject) => {
    restoreRuntime.server.once('listening', resolve);
    restoreRuntime.server.once('error', reject);
  });
  const restoreBase = `http://127.0.0.1:${restoreRuntime.server.address().port}`;
  t.after(async () => {
    await new Promise((resolve) => runtime.server.close(resolve));
    await new Promise((resolve) => restoreRuntime.server.close(resolve));
    await runtime.db.checkpoint().catch(() => {});
    await restoreRuntime.db.checkpoint().catch(() => {});
    await runtime.db.close().catch(() => {});
    await restoreRuntime.db.close().catch(() => {});
    await rm(dataDir, { recursive: true, force: true });
    await rm(restoreDataDir, { recursive: true, force: true });
  });

  async function jsonCall(route, { method = 'GET', body } = {}) {
    const headers = { origin: base };
    if (body !== undefined) headers['content-type'] = 'application/json';
    const response = await fetch(`${base}${route}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    return { response, payload: response.status === 204 ? null : await response.json().catch(() => null) };
  }

  async function binaryCall(route, bytes, targetBase = restoreBase) {
    return fetch(`${restoreBase}${route}`, {
      method: 'POST',
      headers: {
        origin: targetBase,
        'content-type': 'application/vnd.chuanshu.web-bundle'
      },
      body: bytes
    });
  }

  const workspace = await jsonCall('/api/v1/workspaces', { method: 'POST', body: { name: '备份验收合成工作区' } });
  assert.equal(workspace.response.status, 201);
  const document = await jsonCall('/api/v1/documents/imports', {
    method: 'POST',
    body: { workspace_id: workspace.payload.id, title: '备份验收合成原文', source: 'synthetic-backup-fixture', text: '第1章\n合成原文只用于备份往返。😀' }
  });
  assert.equal(document.response.status, 201);
  const story=await jsonCall('/api/v1/stories',{method:'POST',body:{workspace_id:workspace.payload.id,document_id:document.payload.document.id,start_chapter_index:0,characters:[]}});
  assert.equal(story.response.status,201,JSON.stringify(story.payload));
  const checkpoint=await jsonCall(`/api/v1/stories/${encodeURIComponent(story.payload.id)}/checkpoints`,{method:'POST',body:{request_id:'backup-checkpoint-create',base_revision:story.payload.revision,name:'合成保存点'}});
  assert.equal(checkpoint.response.status,201);
  const assistantJob=await runtime.jobs.enqueue(runtime.ownerId,'query',`story-assistant:${story.payload.id}`,'assistant-backup-job',{story_id:story.payload.id});
  await runtime.db.batch([
    {sql:'INSERT INTO assistant_responses(response_id,owner_id,session_id,assistant_turn_id,round,provider_attempt_id,response_json,response_hash,usage_json,created_at) VALUES(?,?,?,?,?,?,?,?,?,?)',params:['assistant-backup-response',runtime.ownerId,story.payload.id,'assistant-backup-turn',0,null,JSON.stringify({content:'',tool_calls:[{id:'backup-call',function:{name:'inspect_story_state',arguments:'{"section":"overview"}'}}]}),'assistant-backup-response-hash','{}',new Date().toISOString()]},
    {sql:'INSERT INTO assistant_responses(response_id,owner_id,session_id,assistant_turn_id,round,provider_attempt_id,response_json,response_hash,usage_json,created_at) VALUES(?,?,?,?,?,?,?,?,?,?)',params:['assistant-backup-response-running',runtime.ownerId,story.payload.id,'assistant-backup-turn-running',0,null,JSON.stringify({content:'',tool_calls:[{id:'backup-call-running',function:{name:'inspect_story_state',arguments:'{"section":"overview"}'}}]}),'assistant-backup-response-running-hash','{}',new Date().toISOString()]},
    {sql:'INSERT INTO assistant_operations(operation_id,owner_id,session_id,message_id,assistant_turn_id,response_id,action_ordinal,wire_call_id,tool_name,args_json,args_hash,status,context_revision_id,base_epoch,job_id,receipt_json,error_json,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',params:['assistant-backup-operation',runtime.ownerId,story.payload.id,'assistant-backup-turn','assistant-backup-turn','assistant-backup-response',0,'backup-call','inspect_story_state','{"section":"overview"}','assistant-backup-args-hash','completed',story.payload.current_revision_id,0,assistantJob.id,'{"story_id":"synthetic-story"}',null,new Date().toISOString(),new Date().toISOString()]},
    {sql:'INSERT INTO assistant_operations(operation_id,owner_id,session_id,message_id,assistant_turn_id,response_id,action_ordinal,wire_call_id,tool_name,args_json,args_hash,status,context_revision_id,base_epoch,job_id,receipt_json,error_json,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',params:['assistant-backup-operation-running',runtime.ownerId,story.payload.id,'assistant-backup-turn-running','assistant-backup-turn-running','assistant-backup-response-running',0,'backup-call-running','inspect_story_state','{"section":"overview"}','assistant-backup-running-args-hash','running',story.payload.current_revision_id,0,assistantJob.id,null,null,new Date().toISOString(),new Date().toISOString()]}
  ]);
  const apiKeyMarker = 'synthetic-api-key-never-export-this';
  const connection = await runtime.connections.save(runtime.ownerId, {
    name: '合成连接', provider: 'openai-compatible', base_url: 'https://example.invalid/v1', chat_model: 'synthetic-model', api_key: apiKeyMarker
  });
  assert.equal(connection.hasKey, true);

  const exported = await fetch(`${base}/api/v1/backups/export`);
  assert.equal(exported.status, 200, await exported.clone().text());
  assert.equal(exported.headers.get('content-type'), 'application/vnd.chuanshu.web-bundle');
  const bundle = Buffer.from(await exported.arrayBuffer());
  assert.ok(bundle.byteLength > 100);
  assert.equal(bundle.includes(Buffer.from(apiKeyMarker)), false);
  const targetOwnerId = restoreRuntime.ownerId;
  const dryRun = await binaryCall('/api/v1/backups/imports/validate', bundle);
  assert.equal(dryRun.status, 200);
  const validation = await dryRun.json();
  assert.equal(validation.valid, true, JSON.stringify(validation.conflicts));
  assert.equal(validation.duplicate, false);
  assert.equal(validation.counts.workspaces, 1);
  assert.equal(validation.counts.documents, 1);
  assert.equal(validation.counts.assistant_responses,2);
  assert.equal(validation.counts.assistant_operations,2);
  assert.equal(validation.counts.checkpoint_create_receipts,1);
  assert.ok(validation.blobCount >= 1);

  const restoredResponse = await binaryCall('/api/v1/backups/imports', bundle);
  assert.equal(restoredResponse.status, 200);
  const restored = await restoredResponse.json();
  assert.equal(restored.status, 'restored');
  assert.equal(restored.importedCounts.workspaces, 1);
  assert.equal(restored.importedCounts.documents, 1);
  assert.equal(restored.importedCounts.assistant_responses,2);
  assert.equal(restored.importedCounts.assistant_operations,2);
  assert.equal(restored.importedCounts.checkpoint_create_receipts,1);
  const restoredCheckpointReceipt=await restoreRuntime.db.get('SELECT request_hash,receipt_json FROM checkpoint_create_receipts WHERE owner_id=? AND story_id=? AND request_id=?',[targetOwnerId,story.payload.id,'backup-checkpoint-create']);
  assert.equal(restoredCheckpointReceipt.request_hash,checkpoint.payload.request_hash);
  assert.equal(JSON.parse(restoredCheckpointReceipt.receipt_json).id,checkpoint.payload.id);
  const restoredAssistantOperation=await restoreRuntime.db.get('SELECT status,receipt_json FROM assistant_operations WHERE owner_id=? AND operation_id=?',[targetOwnerId,'assistant-backup-operation']);
  assert.equal(restoredAssistantOperation.status,'completed');
  assert.deepEqual(JSON.parse(restoredAssistantOperation.receipt_json),{story_id:'synthetic-story'});
  const restoredPendingAssistantOperation=await restoreRuntime.db.get('SELECT status,error_json FROM assistant_operations WHERE owner_id=? AND operation_id=?',[targetOwnerId,'assistant-backup-operation-running']);
  assert.equal(restoredPendingAssistantOperation.status,'unknown','restore records an unfinished provider operation without replaying it');
  assert.equal(JSON.parse(restoredPendingAssistantOperation.error_json).code,'bundle_restore_no_replay');
  assert.equal((await restoreRuntime.db.get('SELECT COUNT(*) AS count FROM connections WHERE owner_id=? AND secret_ref IS NULL', [targetOwnerId])).count, 1);
  assert.equal((await restoreRuntime.db.get('SELECT COUNT(*) AS count FROM connection_secrets WHERE owner_id=?', [targetOwnerId])).count, 0);
  assert.equal((await restoreRuntime.db.get('SELECT COUNT(*) AS count FROM chapters WHERE document_id=?', [document.payload.document.id])).count, 1);
  const repeatedValidation = await binaryCall('/api/v1/backups/imports/validate', bundle);
  assert.equal(repeatedValidation.status, 200);
  assert.equal((await repeatedValidation.json()).duplicate, true);
  const repeatedRestore = await binaryCall('/api/v1/backups/imports', bundle);
  assert.equal(repeatedRestore.status, 200);
  assert.equal((await repeatedRestore.json()).status, 'noop');
});
