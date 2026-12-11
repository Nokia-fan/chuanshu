import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createRuntime } from '../../server.mjs';
import { canonicalJson } from '../../shared/schema/canonical.mjs';
import { WEB_SCHEMA_VERSION } from '../../shared/schema/versions.mjs';

const hash = (value) => createHash('sha256').update(value).digest('hex');

function runtimeConfig(dataDir) {
  return {
    host: '127.0.0.1', port: 0, dataDir,
    databasePath: path.join(dataDir, 'chuanshu.sqlite'),
    blobDir: path.join(dataDir, 'blobs'), tempDir: path.join(dataDir, 'tmp'),
    secretKeyPath: path.join(dataDir, 'secret.key'),
    publicOrigin: '', trustedProxy: false, secureCookies: false,
    maxJsonBytes: 4 * 1024 * 1024, maxDocumentBytes: 8 * 1024 * 1024,
    maxBundleBytes: 8 * 1024 * 1024, maxBundleManifestBytes: 1024 * 1024,
    maxUrlRedirects: 2, urlTimeoutMs: 3000,
  };
}

async function start(config) {
  const runtime = await createRuntime(config);
  const listening = new Promise((resolve, reject) => {
    runtime.server.once('listening', resolve);
    runtime.server.once('error', reject);
  });
  runtime.server.listen(0, '127.0.0.1');
  await listening;
  return { runtime, base: `http://127.0.0.1:${runtime.server.address().port}` };
}

async function stop(runtime) {
  if (!runtime) return;
  if (runtime.server.listening) {
    const closed = new Promise((resolve) => runtime.server.close(resolve));
    runtime.server.closeAllConnections?.();
    await closed;
  }
  await runtime.db.checkpoint().catch(() => {});
  await runtime.db.close().catch(() => {});
}

async function jsonCall(base, route, { method = 'GET', body } = {}) {
  const headers = { origin: base };
  if (body !== undefined) headers['content-type'] = 'application/json';
  const response = await fetch(`${base}${route}`, {
    method, headers, body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { response, payload: response.status === 204 ? null : await response.json().catch(() => null) };
}

async function binaryCall(base, route, bytes) {
  return fetch(`${base}${route}`, {
    method: 'POST',
    headers: { origin: base, 'content-type': 'application/vnd.chuanshu.web-bundle' },
    body: bytes,
  });
}

test('schema v9 portable backup restores synthetic business state after restart without replaying unfinished assistant work', async (t) => {
  const sourceDir = await mkdtemp(path.join(os.tmpdir(), 'chuanshu-backup-v8-source-'));
  const targetDir = await mkdtemp(path.join(os.tmpdir(), 'chuanshu-backup-v8-target-'));
  const sourceConfig = runtimeConfig(sourceDir);
  const targetConfig = runtimeConfig(targetDir);
  let sourceRuntime;
  let targetRuntime;
  let sourceBase = '';
  let targetBase = '';
  t.after(async () => {
    await stop(sourceRuntime);
    await stop(targetRuntime);
    await rm(sourceDir, { recursive: true, force: true });
    await rm(targetDir, { recursive: true, force: true });
  });

  ({ runtime: sourceRuntime, base: sourceBase } = await start(sourceConfig));
  ({ runtime: targetRuntime, base: targetBase } = await start(targetConfig));
  const sourceOwnerId = sourceRuntime.ownerId;
  const targetOwnerId = targetRuntime.ownerId;

  const workspace = await jsonCall(sourceBase, '/api/v1/workspaces', {
    method: 'POST', body: { name: 'P10 合成工作区' },
  });
  assert.equal(workspace.response.status, 201, JSON.stringify(workspace.payload));
  const sourceText = '第一章\n只用于隔离备份恢复验收的合成原文。😀\n第二段保留码点与 blob。';
  const imported = await jsonCall(sourceBase, '/api/v1/documents/imports', {
    method: 'POST', body: {
      workspace_id: workspace.payload.id, title: 'P10 合成原文',
      source: 'synthetic-backup-v8-fixture', text: sourceText,
    },
  });
  assert.equal(imported.response.status, 201, JSON.stringify(imported.payload));
  const documentId = imported.payload.document.id;

  const characterData = {
    id: 'backup-character-aqing',
    fixed: { name: '合成阿青', role: '原文观察者', description: '只用于备份测试。' },
    temporary: { behavior: '查看合成原文', location: { path: ['第一章'] } },
    variable: { relationship: { affection: 0, trust: 0, familiarity: 0 } },
    extra: { backup_extension: { marker: 'artifact-extension-retained' } },
  };
  const artifact = await jsonCall(sourceBase, `/api/v1/documents/${encodeURIComponent(documentId)}/artifacts`, {
    method: 'POST', body: { logical_key: 'character:backup-aqing', data: characterData },
  });
  assert.equal(artifact.response.status, 201, JSON.stringify(artifact.payload));

  const characterTemplate = await jsonCall(sourceBase, '/api/v1/character-templates', {
    method: 'POST', body: { name: 'P10 角色模板', kind: 'character', data: characterData },
  });
  assert.equal(characterTemplate.response.status, 201, JSON.stringify(characterTemplate.payload));
  const decisionTemplateData = {
    name: 'P10 决策模板', instructions: '保留合成决策模板资料。',
    state: { selected: false, extension: { value: 'decision-extension-retained' } },
  };
  const decisionTemplate = await jsonCall(sourceBase, '/api/v1/character-templates', {
    method: 'POST', body: { name: 'P10 决策模板', kind: 'decision', data: decisionTemplateData },
  });
  assert.equal(decisionTemplate.response.status, 201, JSON.stringify(decisionTemplate.payload));

  const extension = { future_schema: 91, nested: { keep: ['opaque', 7, true] } };
  const createdStory = await jsonCall(sourceBase, '/api/v1/stories', {
    method: 'POST', body: {
      workspace_id: workspace.payload.id, document_id: documentId,
      start_chapter_index: 0, artifact_ids: [artifact.payload.id],
      world: { title: 'P10 合成故事', future_extension_fixture: extension },
    },
  });
  assert.equal(createdStory.response.status, 201, JSON.stringify(createdStory.payload));
  const storyId = createdStory.payload.id;
  assert.equal(createdStory.payload.state.artifact_pins['character:backup-aqing'].artifact_id, artifact.payload.id);
  const sourceChapters = await jsonCall(sourceBase, `/api/v1/documents/${encodeURIComponent(documentId)}/chapters?offset=0&limit=20`);
  assert.equal(sourceChapters.response.status, 200);
  const sourceChapter = await jsonCall(sourceBase, `/api/v1/chapters/${encodeURIComponent(sourceChapters.payload.items[0].id)}/text?start=0`);
  assert.equal(sourceChapter.response.status, 200);

  const renamedStory = await jsonCall(sourceBase, `/api/v1/stories/${encodeURIComponent(storyId)}`, {
    method: 'PATCH', body: { title: 'P10 合成故事已改名', request_id: 'backup-v8-story-rename', base_revision: createdStory.payload.revision },
  });
  assert.equal(renamedStory.response.status, 200, JSON.stringify(renamedStory.payload));
  const checkpoint = await jsonCall(sourceBase, `/api/v1/stories/${encodeURIComponent(storyId)}/checkpoints`, {
    method: 'POST', body: { request_id: 'backup-v8-checkpoint-create', base_revision: renamedStory.payload.revision, name: 'P10 合成检查点' },
  });
  assert.equal(checkpoint.response.status, 201, JSON.stringify(checkpoint.payload));
  const renamedCheckpoint = await jsonCall(sourceBase, `/api/v1/stories/${encodeURIComponent(storyId)}/checkpoints/${encodeURIComponent(checkpoint.payload.id)}`, {
    method: 'PATCH', body: {
      request_id: 'backup-v8-checkpoint-rename', base_revision: renamedStory.payload.revision,
      expected_metadata_version: 1, name: 'P10 合成检查点已改名',
    },
  });
  assert.equal(renamedCheckpoint.response.status, 200, JSON.stringify(renamedCheckpoint.payload));

  const currentStory = await jsonCall(sourceBase, `/api/v1/stories/${encodeURIComponent(storyId)}`);
  assert.equal(currentStory.response.status, 200);
  const runningMessageId = 'backup-v8-running-message';
  const savedMessageId = 'backup-v8-saved-message';
  const state = structuredClone(currentStory.payload.state);
  state.world.messages.push(
    { id: runningMessageId, type: 'assistant_response', role: 'assistant', content: '合成在途助手结果', metadata: { assistant_turn_id: 'backup-v8-running-turn' } },
    { id: savedMessageId, type: 'assistant_response', role: 'assistant', content: '合成已保存助手结果', metadata: { assistant_turn_id: 'backup-v8-saved-turn' } },
  );
  await sourceRuntime.db.run('UPDATE session_revisions SET state_json=?,canonical_hash=? WHERE id=? AND session_id=?', [
    canonicalJson(state), hash(canonicalJson(state)), currentStory.payload.current_revision_id, storyId,
  ]);

  const runningJob = await sourceRuntime.jobs.enqueue(sourceOwnerId, 'query', `story-assistant:${storyId}`, 'backup-v8-running-job', {
    story_id: storyId, message_id: runningMessageId, assistant_turn_id: 'backup-v8-running-turn',
  });
  const savedJob = await sourceRuntime.jobs.enqueue(sourceOwnerId, 'query', `story-assistant:${storyId}`, 'backup-v8-saved-job', {
    story_id: storyId, message_id: savedMessageId, assistant_turn_id: 'backup-v8-saved-turn',
  });
  const operationFor = async ({ job, messageId, turnId, attemptId, status, receipt = null }) => {
    const persisted = await sourceRuntime.queries.assistantOperations.persistResponse({
      ownerId: sourceOwnerId, sessionId: storyId, messageId, assistantTurnId: turnId, round: 0,
      response: {
        content: '', tool_calls: [{ id: `call-${turnId}`, type: 'function', function: { name: 'inspect_story_state', arguments: '{"section":"overview"}' } }],
        model: 'synthetic-no-provider', finish_reason: 'tool_calls', attempt_id: attemptId,
      },
      usage: {}, contextRevisionId: currentStory.payload.current_revision_id,
      baseEpoch: currentStory.payload.generation_epoch, jobId: job.id,
    });
    const operation = persisted.operations[0];
    await sourceRuntime.queries.assistantOperations.recordOperation(sourceOwnerId, storyId, operation.operation_id, { status, receipt });
    return operation;
  };
  const runningAttemptId = 'backup-v8-running-attempt';
  const runningOperation = await operationFor({
    job: runningJob, messageId: runningMessageId, turnId: 'backup-v8-running-turn',
    attemptId: runningAttemptId, status: 'running',
  });
  const savedOperation = await operationFor({
    job: savedJob, messageId: savedMessageId, turnId: 'backup-v8-saved-turn',
    attemptId: 'backup-v8-saved-attempt', status: 'completed',
    receipt: { status: 'completed', synthetic: true },
  });
  const stamp = new Date().toISOString();
  await sourceRuntime.db.batch([
    { sql: "UPDATE jobs SET status='running',updated_at=? WHERE id=?", params: [stamp, runningJob.id] },
    { sql: "UPDATE jobs SET status='ready',result_json=?,updated_at=? WHERE id=?", params: [JSON.stringify({ status: 'ready', synthetic: true }), stamp, savedJob.id] },
    { sql: 'INSERT INTO provider_attempts(id,owner_id,job_id,purpose,provider,model,status,request_fingerprint,started_at,diagnostics_json) VALUES(?,?,?,?,?,?,?,?,?,?)', params: [runningAttemptId, sourceOwnerId, runningJob.id, 'story_assistant', 'synthetic', 'no-provider-called', 'running', 'synthetic-request-fingerprint', stamp, '{}'] },
  ]);
  await sourceRuntime.jobs.event(sourceOwnerId, runningJob.id, 'started', { status: 'running', synthetic: true });
  await sourceRuntime.jobs.event(sourceOwnerId, savedJob.id, 'ready', { status: 'ready', synthetic: true });

  const authoringUndo = await sourceRuntime.db.get('SELECT undo_data_json FROM authoring_command_receipts WHERE owner_id=? AND story_id=? AND request_id=?', [sourceOwnerId, storyId, 'backup-v8-story-rename']);
  assert.ok(authoringUndo, 'the v8 story rename writes an authoring undo receipt');
  assert.notDeepEqual(JSON.parse(authoringUndo.undo_data_json), {});
  assert.equal((await sourceRuntime.db.get('SELECT metadata_version FROM checkpoints WHERE id=?', [checkpoint.payload.id])).metadata_version, 2);

  const apiKeyMarker = 'synthetic-backup-secret-do-not-export';
  const savedConnection = await sourceRuntime.connections.save(sourceOwnerId, {
    name: 'P10 合成连接', provider: 'openai-compatible', base_url: 'https://example.invalid/v1',
    chat_model: 'synthetic-no-provider', api_key: apiKeyMarker,
  });
  assert.equal(savedConnection.hasKey, true);

  const exported = await fetch(`${sourceBase}/api/v1/backups/export`);
  assert.equal(exported.status, 200, await exported.clone().text());
  assert.equal(exported.headers.get('content-type'), 'application/vnd.chuanshu.web-bundle');
  const bundle = Buffer.from(await exported.arrayBuffer());
  assert.ok(bundle.length > 100);
  assert.equal(bundle.includes(Buffer.from(apiKeyMarker)), false, 'synthetic API key must not be in the bundle');
  const dryRun = await binaryCall(targetBase, '/api/v1/backups/imports/validate', bundle);
  assert.equal(dryRun.status, 200, await dryRun.clone().text());
  const validation = await dryRun.json();
  assert.equal(validation.valid, true, JSON.stringify(validation.conflicts));
  const capabilities = await jsonCall(targetBase, '/api/v1/capabilities');
  assert.equal(capabilities.response.status, 200);
  assert.equal(capabilities.payload.web_schema_version, WEB_SCHEMA_VERSION);
  assert.ok(validation.blobCount >= 1);
  assert.equal(validation.counts.authoring_command_receipts, 1);
  assert.equal(validation.counts.checkpoint_operation_receipts, 1);
  assert.equal(validation.counts.character_templates, 2);
  assert.equal(validation.counts.assistant_operations, 2);
  assert.equal(validation.counts.provider_attempts, 1);

  const restoredResponse = await binaryCall(targetBase, '/api/v1/backups/imports', bundle);
  assert.equal(restoredResponse.status, 200, await restoredResponse.clone().text());
  assert.equal((await restoredResponse.json()).status, 'restored');
  assert.equal((await targetRuntime.db.get('SELECT COUNT(*) AS count FROM connection_secrets WHERE owner_id=?', [targetOwnerId])).count, 0);

  await stop(targetRuntime);
  ({ runtime: targetRuntime, base: targetBase } = await start(targetConfig));

  const restoredStory = await jsonCall(targetBase, `/api/v1/stories/${encodeURIComponent(storyId)}`);
  assert.equal(restoredStory.response.status, 200, JSON.stringify(restoredStory.payload));
  assert.deepEqual(restoredStory.payload.state.world.future_extension_fixture, extension);
  assert.deepEqual(restoredStory.payload.state.artifact_pins['character:backup-aqing'], currentStory.payload.state.artifact_pins['character:backup-aqing']);

  const listedArtifacts = await jsonCall(targetBase, `/api/v1/documents/${encodeURIComponent(documentId)}/artifacts`);
  assert.equal(listedArtifacts.response.status, 200);
  assert.equal(listedArtifacts.payload[0].data.extra.backup_extension.marker, 'artifact-extension-retained');
  const listedTemplates = await jsonCall(targetBase, '/api/v1/character-templates');
  assert.equal(listedTemplates.response.status, 200);
  assert.deepEqual(new Set(listedTemplates.payload.map((item) => item.kind)), new Set(['character', 'decision']));
  assert.deepEqual(listedTemplates.payload.find((item) => item.kind === 'decision').data, decisionTemplateData);
  const checkpoints = await jsonCall(targetBase, `/api/v1/stories/${encodeURIComponent(storyId)}/checkpoints`);
  assert.equal(checkpoints.response.status, 200);
  assert.equal(checkpoints.payload.find((item) => item.id === checkpoint.payload.id).metadata_version, 2);
  assert.equal(checkpoints.payload.find((item) => item.id === checkpoint.payload.id).name, 'P10 合成检查点已改名');
  const restoredChapters = await jsonCall(targetBase, `/api/v1/documents/${encodeURIComponent(documentId)}/chapters?offset=0&limit=20`);
  assert.equal(restoredChapters.response.status, 200);
  const restoredChapter = await jsonCall(targetBase, `/api/v1/chapters/${encodeURIComponent(restoredChapters.payload.items[0].id)}/text?start=0`);
  assert.equal(restoredChapter.response.status, 200);
  assert.equal(restoredChapter.payload.text, sourceChapter.payload.text);

  const runningJobAfterRestart = await jsonCall(targetBase, `/api/v1/jobs/${encodeURIComponent(runningJob.id)}`);
  assert.equal(runningJobAfterRestart.response.status, 200);
  assert.equal(runningJobAfterRestart.payload.status, 'interrupted_unknown');
  assert.equal(runningJobAfterRestart.payload.cancel_requested, 1);
  const savedJobAfterRestart = await jsonCall(targetBase, `/api/v1/jobs/${encodeURIComponent(savedJob.id)}`);
  assert.equal(savedJobAfterRestart.response.status, 200);
  assert.equal(savedJobAfterRestart.payload.status, 'ready');
  assert.deepEqual(savedJobAfterRestart.payload.result, { status: 'ready', synthetic: true });
  const runningOperations = await jsonCall(targetBase, `/api/v1/stories/${encodeURIComponent(storyId)}/assistant-messages/${encodeURIComponent(runningMessageId)}/operations`);
  assert.equal(runningOperations.response.status, 200, JSON.stringify(runningOperations.payload));
  assert.equal(runningOperations.payload.operations[0].operation_id, runningOperation.operation_id);
  assert.equal(runningOperations.payload.operations[0].status, 'unknown');
  assert.equal(runningOperations.payload.operations[0].error.code, 'bundle_restore_no_replay');
  const savedOperations = await jsonCall(targetBase, `/api/v1/stories/${encodeURIComponent(storyId)}/assistant-messages/${encodeURIComponent(savedMessageId)}/operations`);
  assert.equal(savedOperations.response.status, 200);
  assert.equal(savedOperations.payload.operations[0].operation_id, savedOperation.operation_id);
  assert.equal(savedOperations.payload.operations[0].status, 'completed');
  assert.deepEqual(savedOperations.payload.operations[0].receipt, { status: 'completed', synthetic: true });
  assert.equal((await targetRuntime.db.get('SELECT job_id FROM assistant_operations WHERE operation_id=?', [runningOperation.operation_id])).job_id, runningJob.id);
  assert.equal((await targetRuntime.db.get('SELECT job_id FROM assistant_operations WHERE operation_id=?', [savedOperation.operation_id])).job_id, savedJob.id);
  assert.equal((await targetRuntime.db.get('SELECT status FROM provider_attempts WHERE id=?', [runningAttemptId])).status, 'unknown');
  assert.equal((await targetRuntime.db.get('SELECT COUNT(*) AS count FROM provider_attempts WHERE owner_id=?', [targetOwnerId])).count, 1, 'restart did not create or replay a provider attempt');
  assert.equal((await targetRuntime.db.get("SELECT COUNT(*) AS count FROM job_events WHERE owner_id=? AND job_id=? AND event_type='interrupted_unknown'", [targetOwnerId, runningJob.id])).count, 1);
  assert.equal((await targetRuntime.db.get('SELECT secret_ref FROM connections WHERE owner_id=? AND id=?', [targetOwnerId, savedConnection.id])).secret_ref, null);
  assert.equal((await targetRuntime.db.get('SELECT COUNT(*) AS count FROM connection_secrets WHERE owner_id=?', [targetOwnerId])).count, 0);
  assert.equal((await targetRuntime.db.get('SELECT undo_data_json FROM authoring_command_receipts WHERE owner_id=? AND story_id=? AND request_id=?', [targetOwnerId, storyId, 'backup-v8-story-rename'])).undo_data_json, authoringUndo.undo_data_json);
});
