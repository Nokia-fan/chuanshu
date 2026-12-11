import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createRuntime } from '../../server.mjs';

test('story rename uses durable authoring receipts and revision CAS across retries and restart', { timeout: 30_000 }, async (t) => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'chuanshu-story-rename-'));
  const runtimeConfig = {
    host: '127.0.0.1', port: 0, dataDir,
    databasePath: path.join(dataDir, 'chuanshu.sqlite'),
    blobDir: path.join(dataDir, 'blobs'), tempDir: path.join(dataDir, 'tmp'),
    secretKeyPath: path.join(dataDir, 'secret.key'),
    publicOrigin: '', trustedProxy: false, secureCookies: false,
    maxJsonBytes: 4 * 1024 * 1024, maxDocumentBytes: 8 * 1024 * 1024,
    maxBundleBytes: 1024 * 1024, maxUrlRedirects: 2, urlTimeoutMs: 3000,
  };
  let runtime;
  let baseUrl = '';
  let providerCalls = 0;

  async function startRuntime() {
    runtime = await createRuntime(runtimeConfig);
    runtime.provider.request = async () => { providerCalls += 1; throw new Error('rename must not call a provider'); };
    runtime.server.listen(0, '127.0.0.1');
    await new Promise((resolve, reject) => {
      runtime.server.once('listening', resolve);
      runtime.server.once('error', reject);
    });
    baseUrl = `http://127.0.0.1:${runtime.server.address().port}`;
  }

  async function stopRuntime() {
    if (!runtime) return;
    const current = runtime;
    runtime = null;
    await new Promise((resolve) => current.server.close(() => resolve())).catch(() => {});
    await current.db.checkpoint().catch(() => {});
    await current.db.close().catch(() => {});
  }

  async function call(route, { method = 'GET', body } = {}) {
    const response = await fetch(`${baseUrl}${route}`, {
      method,
      ...(body === undefined ? {} : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
    });
    const payload = response.status === 204 ? null : await response.json().catch(() => null);
    return { response, payload };
  }

  await startRuntime();
  t.after(async () => {
    await stopRuntime();
    await rm(dataDir, { recursive: true, force: true });
  });

  const workspace = await call('/api/v1/workspaces', { method: 'POST', body: { name: '改名幂等夹具' } });
  assert.equal(workspace.response.status, 201, JSON.stringify(workspace.payload));
  const imported = await call('/api/v1/documents/imports', { method: 'POST', body: {
    workspace_id: workspace.payload.id,
    title: '改名原文', source: 'synthetic-fixture', text: '第1章\n故事起点。',
  } });
  assert.equal(imported.response.status, 201, JSON.stringify(imported.payload));
  const created = await call('/api/v1/stories', { method: 'POST', body: {
    workspace_id: workspace.payload.id, document_id: imported.payload.document.id,
    start_chapter_index: 0, world: { title: '原始故事' }, characters: [],
  } });
  assert.equal(created.response.status, 201, JSON.stringify(created.payload));
  const storyId = created.payload.id;
  const route = `/api/v1/stories/${encodeURIComponent(storyId)}`;
  const renameRequest = { request_id: 'story-rename-replay-1', base_revision: created.payload.revision, title: '改名后的故事' };

  const first = await call(route, { method: 'PATCH', body: renameRequest });
  assert.equal(first.response.status, 200, JSON.stringify(first.payload));
  assert.equal(first.payload.state.world.title, renameRequest.title);
  assert.equal(first.payload.revision, created.payload.revision + 1);
  assert.equal(first.payload.receipt.already_applied, false);
  const committedRevisionId = first.payload.receipt.revision_id;
  const revisionsAfterFirstWrite = (await runtime.db.get('SELECT COUNT(*) AS count FROM session_revisions WHERE session_id=?', [storyId])).count;

  const replay = await call(route, { method: 'PATCH', body: renameRequest });
  assert.equal(replay.response.status, 200, JSON.stringify(replay.payload));
  assert.equal(replay.payload.revision, first.payload.revision);
  assert.equal(replay.payload.receipt.already_applied, true);
  assert.equal(replay.payload.receipt.revision_id, committedRevisionId);
  assert.deepEqual(replay.payload.receipt.command_ids, first.payload.receipt.command_ids);
  assert.equal((await runtime.db.get('SELECT COUNT(*) AS count FROM session_revisions WHERE session_id=?', [storyId])).count, revisionsAfterFirstWrite);

  const reusedRequestId = await call(route, { method: 'PATCH', body: { ...renameRequest, title: '另一个标题' } });
  assert.equal(reusedRequestId.response.status, 409);
  assert.equal(reusedRequestId.payload.error.code, 'authoring_request_id_conflict');

  const stale = await call(route, { method: 'PATCH', body: {
    request_id: 'story-rename-stale-1', base_revision: created.payload.revision, title: '过期标题',
  } });
  assert.equal(stale.response.status, 409);
  assert.equal(stale.payload.error.code, 'story_revision_conflict');
  assert.equal((await runtime.db.get('SELECT COUNT(*) AS count FROM session_revisions WHERE session_id=?', [storyId])).count, revisionsAfterFirstWrite);
  const current = await call(route);
  assert.equal(current.payload.revision, first.payload.revision);
  assert.equal(current.payload.state.world.title, renameRequest.title);

  await stopRuntime();
  await startRuntime();
  const readback = await call(route);
  assert.equal(readback.response.status, 200, JSON.stringify(readback.payload));
  assert.equal(readback.payload.revision, first.payload.revision);
  assert.equal(readback.payload.state.world.title, renameRequest.title);
  const receipt = await call(`${route}/commands/${encodeURIComponent(renameRequest.request_id)}`);
  assert.equal(receipt.response.status, 200, JSON.stringify(receipt.payload));
  assert.equal(receipt.payload.status, 'applied');
  assert.equal(receipt.payload.revision_id, committedRevisionId);

  const replayAfterRestart = await call(route, { method: 'PATCH', body: renameRequest });
  assert.equal(replayAfterRestart.response.status, 200, JSON.stringify(replayAfterRestart.payload));
  assert.equal(replayAfterRestart.payload.receipt.already_applied, true);
  assert.equal(replayAfterRestart.payload.receipt.revision_id, committedRevisionId);
  assert.equal((await runtime.db.get('SELECT COUNT(*) AS count FROM session_revisions WHERE session_id=?', [storyId])).count, revisionsAfterFirstWrite);
  assert.equal(providerCalls, 0);
});
