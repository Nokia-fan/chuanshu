import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createRuntime } from '../../server.mjs';

test('previously undocumented Web route branches match their OpenAPI contracts over HTTP', async (t) => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'chuanshu-route-reconcile-'));
  const runtimeConfig = {
    host: '127.0.0.1', port: 0, dataDir,
    databasePath: path.join(dataDir, 'chuanshu.sqlite'),
    blobDir: path.join(dataDir, 'blobs'), tempDir: path.join(dataDir, 'tmp'),
    secretKeyPath: path.join(dataDir, 'secret.key'),
    publicOrigin: '', trustedProxy: false, secureCookies: false,
    maxJsonBytes: 4 * 1024 * 1024, maxDocumentBytes: 8 * 1024 * 1024,
    maxBundleBytes: 1024 * 1024, maxUrlRedirects: 2, urlTimeoutMs: 3000,
  };
  const runtime = await createRuntime(runtimeConfig);
  runtime.server.listen(0, '127.0.0.1');
  await new Promise((resolve, reject) => {
    runtime.server.once('listening', resolve);
    runtime.server.once('error', reject);
  });
  const base = `http://127.0.0.1:${runtime.server.address().port}`;
  const providerCalls = { count: 0 };
  runtime.provider.request = async () => { providerCalls.count += 1; throw new Error('provider must not be called in this route fixture'); };
  t.after(async () => {
    await new Promise((resolve) => runtime.server.close(() => resolve())).catch(() => {});
    await runtime.db.checkpoint().catch(() => {});
    await runtime.db.close().catch(() => {});
    await rm(dataDir, { recursive: true, force: true });
  });

  async function call(route, { method = 'GET', body } = {}) {
    const headers = {};
    if (body !== undefined) headers['content-type'] = 'application/json';
    const response = await fetch(`${base}${route}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    const payload = response.status === 204 ? null : await response.json().catch(() => null);
    return { response, payload };
  }

  const workspace = await call('/api/v1/workspaces', { method: 'POST', body: { name: '路由契约夹具' } });
  assert.equal(workspace.response.status, 201, JSON.stringify(workspace.payload));
  const imported = await call('/api/v1/documents/imports', { method: 'POST', body: {
    workspace_id: workspace.payload.id,
    title: '两章节路由夹具',
    source: 'test-fixture',
    text: '第1章\n故事起点有一个选择。\n\n第2章\n故事继续。',
  } });
  assert.equal(imported.response.status, 201, JSON.stringify(imported.payload));
  const document = imported.payload.document;
  const created = await call('/api/v1/stories', { method: 'POST', body: {
    workspace_id: workspace.payload.id,
    document_id: document.id,
    start_chapter_index: 0,
    world: { title: '原始故事标题' },
    characters: [],
  } });
  assert.equal(created.response.status, 201, JSON.stringify(created.payload));
  const storyId = created.payload.id;

  const sourceMap = await call(`/api/v1/stories/${encodeURIComponent(storyId)}/source-map`);
  assert.equal(sourceMap.response.status, 200, JSON.stringify(sourceMap.payload));
  assert.equal(sourceMap.payload.story_id, storyId);
  assert.equal(sourceMap.payload.story_revision, created.payload.revision);

  const renamed = await call(`/api/v1/stories/${encodeURIComponent(storyId)}`, { method: 'PATCH', body: { request_id: 'route-story-rename', base_revision: created.payload.revision, title: '改名后的故事' } });
  assert.equal(renamed.response.status, 200, JSON.stringify(renamed.payload));
  assert.equal(renamed.payload.state.world.title, '改名后的故事');
  assert.equal(renamed.payload.receipt.already_applied, false);
  const timeline = await call(`/api/v1/stories/${encodeURIComponent(storyId)}/timeline`);
  assert.equal(timeline.response.status, 200, JSON.stringify(timeline.payload));
  assert.ok(timeline.payload.some((item) => item.revision === renamed.payload.revision && item.current_ancestry));

  const undoName = await call('/api/v1/stories/'+storyId+'/undo', {method:'POST',body:{base_revision:renamed.payload.revision}});
  assert.equal(undoName.response.status,200,JSON.stringify(undoName.payload.error));
  assert.equal(undoName.payload.state.world.title,'原始故事标题');
  assert.equal(undoName.payload.can_redo_turn,true);
  const redoName = await call('/api/v1/stories/'+storyId+'/redo', {method:'POST',body:{
    base_revision:undoName.payload.revision,branch_id:undoName.payload.current_branch_id,request_id:'redo-rename'
  }});
  assert.equal(redoName.response.status,200);
  const undone = await call('/api/v1/stories/'+storyId);
  assert.equal(undone.payload.state.world.title,'改名后的故事');
  assert.equal(undone.payload.revision,redoName.payload.revision);

  const prepared = await call(`/api/v1/stories/${encodeURIComponent(storyId)}/prepare-characters`, { method: 'POST', body: { base_revision: undone.payload.revision } });
  assert.equal(prepared.response.status, 202, JSON.stringify(prepared.payload));
  assert.equal(prepared.payload.status, 'ready');
  assert.equal(prepared.payload.job_id, null);
  const synced = await call(`/api/v1/stories/${encodeURIComponent(storyId)}/sync-generated-characters`, { method: 'POST', body: { base_revision: undone.payload.revision, candidate_ids: [] } });
  assert.equal(synced.response.status, 202, JSON.stringify(synced.payload));
  assert.deepEqual(synced.payload.applications, []);
  assert.equal(synced.payload.preparation.status, 'ready');

  const candidateId = 'route-delete-candidate';
  const stamp = new Date().toISOString();
  await runtime.db.run(`INSERT INTO generation_candidates(id,owner_id,document_id,source_revision,request_hash,status,data_json,created_at)
    VALUES(?,?,?,?,?,'ready',?,?)`, [candidateId, runtime.ownerId, document.id, document.source_revision, 'fixture-hash', JSON.stringify({ logical_key: 'fixture-card' }), stamp]);
  const candidate = await call(`/api/v1/candidates/${encodeURIComponent(candidateId)}`);
  assert.equal(candidate.response.status, 200, JSON.stringify(candidate.payload));
  const deletedCandidate = await call(`/api/v1/candidates/${encodeURIComponent(candidateId)}`, { method: 'DELETE' });
  assert.equal(deletedCandidate.response.status, 200, JSON.stringify(deletedCandidate.payload));
  assert.equal(deletedCandidate.payload.id, candidateId);
  const missingCandidate = await call(`/api/v1/candidates/${encodeURIComponent(candidateId)}`, { method: 'DELETE' });
  assert.equal(missingCandidate.response.status, 404);

  const secondCandidateId = 'route-clear-candidate';
  await runtime.db.run(`INSERT INTO generation_candidates(id,owner_id,document_id,source_revision,request_hash,status,data_json,created_at)
    VALUES(?,?,?,?,?,'ready',?,?)`, [secondCandidateId, runtime.ownerId, document.id, document.source_revision, 'fixture-hash-2', JSON.stringify({ logical_key: 'fixture-card-2' }), stamp]);
  const listedCandidates = await call(`/api/v1/generation-candidates?document_id=${encodeURIComponent(document.id)}`);
  assert.equal(listedCandidates.response.status, 200, JSON.stringify(listedCandidates.payload));
  assert.equal(listedCandidates.payload.candidates.length, 1);
  const clearedCandidates = await call(`/api/v1/generation-candidates?document_id=${encodeURIComponent(document.id)}`, { method: 'DELETE' });
  assert.equal(clearedCandidates.response.status, 200, JSON.stringify(clearedCandidates.payload));
  assert.equal(clearedCandidates.payload.success, true);
  assert.deepEqual((await call(`/api/v1/generation-candidates?document_id=${encodeURIComponent(document.id)}`)).payload.candidates, []);
  assert.equal(providerCalls.count, 0);
});
