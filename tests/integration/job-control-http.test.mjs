import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createRuntime } from '../../server.mjs';

function assertJobTiming(value) {
  assert.equal(typeof value.started_at, 'string');
  assert.ok(Number.isFinite(Date.parse(value.started_at)));
  assert.equal(typeof value.finished_at, 'string');
  assert.ok(Number.isFinite(Date.parse(value.finished_at)));
  assert.equal(value.duration_ms, Date.parse(value.finished_at) - Date.parse(value.started_at));
  assert.ok(Number.isFinite(value.queue_duration_ms) && value.queue_duration_ms >= 0);
}

function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}

test('job control HTTP routes cancel queued jobs and retry failed jobs with persisted receipts', { timeout: 30_000 }, async (t) => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'chuanshu-job-control-http-'));
  const runtime = await createRuntime({
    host: '127.0.0.1', port: 0, dataDir,
    databasePath: path.join(dataDir, 'chuanshu.sqlite'),
    blobDir: path.join(dataDir, 'blobs'), tempDir: path.join(dataDir, 'tmp'),
    secretKeyPath: path.join(dataDir, 'secret.key'),
    publicOrigin: '', trustedProxy: false, secureCookies: false,
    maxJsonBytes: 1024 * 1024, maxDocumentBytes: 1024 * 1024,
    maxBundleBytes: 1024 * 1024, maxUrlRedirects: 1, urlTimeoutMs: 1000,
  });
  runtime.server.listen(0, '127.0.0.1');
  await new Promise((resolve, reject) => {
    runtime.server.once('listening', resolve);
    runtime.server.once('error', reject);
  });
  const base = `http://127.0.0.1:${runtime.server.address().port}`;
  const retryGate = deferred();
  const retryStarted = deferred();
  const cleanupJobIds = [];

  t.after(async () => {
    retryGate.resolve({ fixture: 'released-during-cleanup' });
    runtime.queue.wake();
    for (let attempt = 0; attempt < 200; attempt += 1) {
      const pending = await Promise.all(cleanupJobIds.map((id) => runtime.jobs.get(runtime.ownerId, id).catch(() => null)));
      if (runtime.queue.running.size === 0 && pending.every((job) => !job || ['ready', 'partial', 'failed', 'cancelled', 'interrupted_unknown'].includes(job.status))) break;
      runtime.queue.wake();
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    runtime.server.closeAllConnections();
    await new Promise((resolve) => runtime.server.close(() => resolve())).catch(() => {});
    await runtime.db.checkpoint().catch(() => {});
    await runtime.db.close().catch(() => {});
    await rm(dataDir, { recursive: true, force: true });
  });

  async function call(route, { method = 'GET', body } = {}) {
    const headers = { origin: base };
    if (body !== undefined) headers['content-type'] = 'application/json';
    const response = await fetch(`${base}${route}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const payload = response.status === 204 ? null : await response.json().catch(() => null);
    return { response, payload };
  }

  async function waitForJob(jobId, expectedStatus) {
    for (let attempt = 0; attempt < 200; attempt += 1) {
      const job = await runtime.jobs.get(runtime.ownerId, jobId);
      if (job.status === expectedStatus) return job;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error(`job ${jobId} did not reach ${expectedStatus}`);
  }

  runtime.queue.handlers.http_job_control_fixture = async (job) => {
    if (!job.request.retry_of) throw Object.assign(new Error('synthetic failure'), { code: 'fixture_failed' });
    retryStarted.resolve();
    return retryGate.promise;
  };
  runtime.provider.request = async () => { throw new Error('provider requests are disabled in this isolated route test'); };
  runtime.provider.testConnection = async () => { throw new Error('provider connection tests are disabled in this isolated route test'); };
  runtime.queue.handlers.chapter_preparation = async (job) => ({ fixture: 'chapter-preparation-retry', retry_of: job.request.retry_of });
  runtime.queue.handlers.connection_test = async (job) => ({ fixture: 'connection-test', connection_id: job.request.connection_snapshot.id });
  runtime.queue.handlers.query = async (job) => ({ fixture: 'query', content: job.request.content });

  const health = await call('/api/v1/health');
  assert.equal(health.response.status, 200);
  assert.equal(health.payload.status, 'ok');
  const emptyWorkspaces = await call('/api/v1/workspaces');
  assert.equal(emptyWorkspaces.response.status, 200);
  assert.deepEqual(emptyWorkspaces.payload, []);
  const emptyDocuments = await call('/api/v1/documents');
  assert.equal(emptyDocuments.response.status, 200);
  assert.deepEqual(emptyDocuments.payload, []);
  const emptyConnections = await call('/api/v1/connections');
  assert.equal(emptyConnections.response.status, 200);
  assert.deepEqual(emptyConnections.payload, []);
  const initialPreferences = await call('/api/v1/preferences');
  assert.equal(initialPreferences.response.status, 200);
  assert.deepEqual(initialPreferences.payload, {});

  const workspace = await call('/api/v1/workspaces', { method: 'POST', body: { name: 'job-control HTTP routes' } });
  assert.equal(workspace.response.status, 201);
  const workspaceId = workspace.payload.id;
  const workspaceList = await call('/api/v1/workspaces');
  assert.equal(workspaceList.response.status, 200);
  assert.ok(workspaceList.payload.some((item) => item.id === workspaceId));
  const workspaceDetail = await call(`/api/v1/workspaces/${encodeURIComponent(workspaceId)}`);
  assert.equal(workspaceDetail.response.status, 200);
  assert.equal(workspaceDetail.payload.id, workspaceId);

  const source = await call('/api/v1/documents/imports', { method: 'POST', body: {
    workspace_id: workspaceId, title: 'Decision card route source', source: 'isolated-fixture', text: '第一章\n阿青检查旧车票，确认背面有一行地址。',
  } });
  assert.equal(source.response.status, 201);
  const storyDocumentId = source.payload.document.id;
  const deletableSource = await call('/api/v1/documents/imports', { method: 'POST', body: {
    workspace_id: workspaceId, title: 'Rename and delete route source', source: 'isolated-fixture', text: '第一章\n仅用于文档改名和删除路由。',
  } });
  assert.equal(deletableSource.response.status, 201);
  const deletableDocumentId = deletableSource.payload.document.id;

  const documentList = await call(`/api/v1/documents?workspace_id=${encodeURIComponent(workspaceId)}`);
  assert.equal(documentList.response.status, 200);
  assert.ok(documentList.payload.some((item) => item.id === storyDocumentId));
  const workspaceDocuments = await call(`/api/v1/workspaces/${encodeURIComponent(workspaceId)}/documents`);
  assert.equal(workspaceDocuments.response.status, 200);
  assert.ok(workspaceDocuments.payload.some((item) => item.id === storyDocumentId));
  const progressBeforeSave = await call(`/api/v1/reader-progress?workspace_id=${encodeURIComponent(workspaceId)}&document_id=${encodeURIComponent(storyDocumentId)}`);
  assert.equal(progressBeforeSave.response.status, 200);
  assert.deepEqual(progressBeforeSave.payload, []);
  const progressSave = await call('/api/v1/reader-progress', { method: 'PUT', body: {
    workspace_id: workspaceId, document_id: storyDocumentId, device_id: 'job-control-route-test', chapter_index: 0, offset: 12,
  } });
  assert.equal(progressSave.response.status, 200);
  const progressReadback = await call(`/api/v1/reader-progress?workspace_id=${encodeURIComponent(workspaceId)}&document_id=${encodeURIComponent(storyDocumentId)}`);
  assert.equal(progressReadback.response.status, 200);
  assert.equal(progressReadback.payload[0].device_id, 'job-control-route-test');
  assert.equal(progressReadback.payload[0].offset_codepoint, 12);

  const secondWorkspace = await call('/api/v1/workspaces', { method: 'POST', body: { name: 'detach route workspace' } });
  assert.equal(secondWorkspace.response.status, 201);
  const attach = await call(`/api/v1/workspaces/${encodeURIComponent(secondWorkspace.payload.id)}/documents`, {
    method: 'POST', body: { document_id: storyDocumentId },
  });
  assert.equal(attach.response.status, 201);
  const attachedList = await call(`/api/v1/workspaces/${encodeURIComponent(secondWorkspace.payload.id)}/documents`);
  assert.ok(attachedList.payload.some((item) => item.id === storyDocumentId));
  const detach = await call(`/api/v1/workspaces/${encodeURIComponent(secondWorkspace.payload.id)}/documents`, {
    method: 'DELETE', body: { document_id: storyDocumentId },
  });
  assert.equal(detach.response.status, 204);
  const detachedList = await call(`/api/v1/workspaces/${encodeURIComponent(secondWorkspace.payload.id)}/documents`);
  assert.deepEqual(detachedList.payload, []);

  const renamedDocument = await call(`/api/v1/documents/${encodeURIComponent(deletableDocumentId)}`, {
    method: 'PATCH', body: { title: 'Renamed route source' },
  });
  assert.equal(renamedDocument.response.status, 200);
  assert.equal(renamedDocument.payload.title, 'Renamed route source');
  const deletePreview = await call(`/api/v1/documents/${encodeURIComponent(deletableDocumentId)}?confirm=0`, { method: 'DELETE' });
  assert.equal(deletePreview.response.status, 200);
  assert.equal(deletePreview.payload.deleted, false);
  const detachDeletableDocument = await call(`/api/v1/workspaces/${encodeURIComponent(workspaceId)}/documents`, {
    method: 'DELETE', body: { document_id: deletableDocumentId },
  });
  assert.equal(detachDeletableDocument.response.status, 204);
  const deletedDocument = await call(`/api/v1/documents/${encodeURIComponent(deletableDocumentId)}?confirm=1`, { method: 'DELETE' });
  assert.equal(deletedDocument.response.status, 200);
  assert.equal(deletedDocument.payload.deleted, true);
  assert.equal((await call(`/api/v1/documents/${encodeURIComponent(deletableDocumentId)}`)).response.status, 404);

  const savedPreferences = await call('/api/v1/preferences', { method: 'PATCH', body: { theme: 'dark', font_size: 18 } });
  assert.equal(savedPreferences.response.status, 200);
  assert.deepEqual(savedPreferences.payload.saved, ['theme', 'font_size']);
  const preferencesReadback = await call('/api/v1/preferences');
  assert.equal(preferencesReadback.payload.theme.value, 'dark');
  assert.equal(preferencesReadback.payload.font_size.value, 18);

  const story = await call('/api/v1/stories', { method: 'POST', body: {
    workspace_id: workspaceId, document_id: storyDocumentId, start_chapter_index: 0, characters: [],
  } });
  assert.equal(story.response.status, 201);
  const decisionCard = await call(`/api/v1/stories/${encodeURIComponent(story.payload.id)}/decision-cards`, { method: 'POST', body: {
    base_revision: story.payload.revision, action_id: 'job-control-decision-card',
    card: { name: '核实车票线索', instructions: '只根据已确认线索推进。', state: { verified: false } },
  } });
  assert.equal(decisionCard.response.status, 201);
  assert.equal(decisionCard.payload.decision_card.name, '核实车票线索');

  const connection = await call('/api/v1/connections', { method: 'POST', body: {
    name: 'isolated synthetic connection', provider: 'openai-compatible', base_url: 'https://example.invalid/v1',
    chat_model: 'synthetic-only', api_key: 'isolated-test-key',
  } });
  assert.equal(connection.response.status, 201);
  const connectionList = await call('/api/v1/connections');
  assert.equal(connectionList.response.status, 200);
  assert.ok(connectionList.payload.some((item) => item.id === connection.payload.id));
  const connectionTest = await call(`/api/v1/connections/${encodeURIComponent(connection.payload.id)}/test`, {
    method: 'POST', body: { request_id: 'synthetic-connection-test' },
  });
  assert.equal(connectionTest.response.status, 202);
  cleanupJobIds.push(connectionTest.payload.job_id);
  assert.equal((await waitForJob(connectionTest.payload.job_id, 'ready')).result.fixture, 'connection-test');
  const deletedConnection = await call(`/api/v1/connections/${encodeURIComponent(connection.payload.id)}`, { method: 'DELETE' });
  assert.equal(deletedConnection.response.status, 204);
  assert.deepEqual((await call('/api/v1/connections')).payload, []);

  const failedPreparation = await runtime.jobs.enqueue(runtime.ownerId, 'chapter_preparation', 'job-control-preparation', 'retry-source', {
    document_id: storyDocumentId, source_revision: source.payload.document.source_revision,
    selected_chapter_indices: [0], parameters: { batch_char_limit: 12000, max_tokens: 4096, temperature: 0.2 },
    connection_snapshot: {},
  });
  await runtime.db.run("UPDATE jobs SET status='failed',error_json=? WHERE id=?", [JSON.stringify({ code: 'fixture_failed' }), failedPreparation.id]);
  const retriedPreparation = await call(`/api/v1/preparation-jobs/${encodeURIComponent(failedPreparation.id)}/retry`, {
    method: 'POST', body: { request_id: 'job-control-preparation-retry' },
  });
  assert.equal(retriedPreparation.response.status, 410);
  const genericRetry=await call('/api/v1/jobs/'+failedPreparation.id+'/retry',{method:'POST',body:{}});
  assert.equal(genericRetry.response.status,410);
  assert.equal((await runtime.jobs.get(runtime.ownerId,failedPreparation.id)).status,'failed');

  const query = await call('/api/v1/queries', { method: 'POST', body: {
    workspace_id: workspaceId, question: '仅用于验证快捷查询adapter', request_id: 'job-control-query-route',
  } });
  assert.equal(query.response.status, 202);
  cleanupJobIds.push(query.payload.job_id);
  const completedQuery = await waitForJob(query.payload.job_id, 'ready');
  assert.deepEqual({fixture:completedQuery.result.fixture,content:completedQuery.result.content},{fixture:'query',content:'仅用于验证快捷查询adapter'});
  assertJobTiming(completedQuery.result);

  const missingCancel = await call('/api/v1/jobs/missing-job/cancel', { method: 'POST', body: {} });
  assert.equal(missingCancel.response.status, 404);
  assert.equal(missingCancel.payload.error.code, 'job_not_found');
  const missingRetry = await call('/api/v1/jobs/missing-job/retry', { method: 'POST', body: {} });
  assert.equal(missingRetry.response.status, 404);
  assert.equal(missingRetry.payload.error.code, 'job_not_found');

  const queuedToCancel = await runtime.jobs.enqueue(runtime.ownerId, 'http_job_control_fixture', 'job-control', 'cancel-queued', { fixture: 'cancel' });
  const cancelledResponse = await call(`/api/v1/jobs/${encodeURIComponent(queuedToCancel.id)}/cancel`, { method: 'POST', body: {} });
  assert.equal(cancelledResponse.response.status, 202);
  assert.deepEqual(cancelledResponse.payload, { id: queuedToCancel.id, status: 'cancelled', cancel_requested: true });
  const cancelledReadback = await call(`/api/v1/jobs/${encodeURIComponent(queuedToCancel.id)}`);
  assert.equal(cancelledReadback.response.status, 200);
  assert.equal(cancelledReadback.payload.status, 'cancelled');
  assert.equal(cancelledReadback.payload.cancel_requested, 1);

  const nonRetryable = await call(`/api/v1/jobs/${encodeURIComponent(queuedToCancel.id)}/retry`, { method: 'POST', body: {} });
  assert.equal(nonRetryable.response.status, 409);
  assert.equal(nonRetryable.payload.error.code, 'job_not_retryable');

  const failedJob = await runtime.jobs.enqueue(runtime.ownerId, 'http_job_control_fixture', 'job-control', 'retry-failed', { fixture: 'retry' });
  runtime.queue.wake();
  await waitForJob(failedJob.id, 'failed');

  const retryResponse = await call(`/api/v1/jobs/${encodeURIComponent(failedJob.id)}/retry`, { method: 'POST', body: {} });
  assert.equal(retryResponse.response.status, 202);
  assert.equal(retryResponse.payload.status, 'queued');
  assert.ok(retryResponse.payload.id);
  cleanupJobIds.push(retryResponse.payload.id);
  await retryStarted.promise;
  const retryReadback = await call(`/api/v1/jobs/${encodeURIComponent(retryResponse.payload.id)}`);
  assert.equal(retryReadback.response.status, 200);
  assert.equal(retryReadback.payload.status, 'running');
  assert.equal(retryReadback.payload.request.retry_of, failedJob.id);
  assert.equal(retryReadback.payload.request.explicit_retry, true);

  retryGate.resolve({ fixture: 'retry-complete' });
  const completedRetry = await waitForJob(retryResponse.payload.id, 'ready');
  const {started_at:retryStartedAt,finished_at:retryFinishedAt,duration_ms:retryDurationMs,queue_duration_ms:retryQueueDurationMs,...completedRetryFixture}=completedRetry.result;
  assert.deepEqual(completedRetryFixture, { fixture: 'retry-complete' });
  assertJobTiming({started_at:retryStartedAt,finished_at:retryFinishedAt,duration_ms:retryDurationMs,queue_duration_ms:retryQueueDurationMs});
  const completedReadback = await call(`/api/v1/jobs/${encodeURIComponent(retryResponse.payload.id)}`);
  assert.equal(completedReadback.payload.status, 'ready');
  const {started_at:readbackStartedAt,finished_at:readbackFinishedAt,duration_ms:readbackDurationMs,queue_duration_ms:readbackQueueDurationMs,...readbackFixture}=completedReadback.payload.result;
  assert.deepEqual(readbackFixture, { fixture: 'retry-complete' });
  assertJobTiming({started_at:readbackStartedAt,finished_at:readbackFinishedAt,duration_ms:readbackDurationMs,queue_duration_ms:readbackQueueDurationMs});
});
