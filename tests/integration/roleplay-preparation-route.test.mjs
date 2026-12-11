import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createRuntime } from '../../server.mjs';

test('retired roleplay preparation never contacts provider, raw prefetch is reusable and read-only', async (t) => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'chuanshu-roleplay-preparation-route-'));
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
  t.after(async () => {
    await new Promise((resolve) => runtime.server.close(() => resolve())).catch(() => {});
    await runtime.db.checkpoint().catch(() => {});
    await runtime.db.close().catch(() => {});
    await rm(dataDir, { recursive: true, force: true });
  });

  async function call(route, { method = 'GET', body } = {}) {
    const headers = { origin: base };
    if (body !== undefined) headers['content-type'] = 'application/json';
    const response = await fetch(`${base}${route}`, {
      method, headers, body: body === undefined ? undefined : JSON.stringify(body),
    });
    const payload = response.status === 204 ? null : await response.json().catch(() => null);
    return { response, payload };
  }

  async function waitForJob(jobId) {
    runtime.queue.wake();
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const job = (await call(`/api/v1/jobs/${encodeURIComponent(jobId)}`)).payload;
      if (['ready', 'partial', 'failed', 'cancelled'].includes(job.status)) return job;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    throw new Error(`roleplay preparation job did not reach a terminal state: ${jobId}`);
  }

  const workspace = await runtime.library.createWorkspace(runtime.ownerId, { name: '角色扮演预读HTTP测试' });
  const imported = await runtime.documents.importText(runtime.ownerId, workspace.id, {
    title: '两章预读测试', source: 'test-fixture',
    text: '第1章 起点\n阿青站在车窗边。\n\n第2章 途中\n车票背面写着返回地址。',
  });
  const chapterList = await call(`/api/v1/documents/${encodeURIComponent(imported.document.id)}/chapters`);
  assert.equal(chapterList.response.status, 200);
  const secondChapter = chapterList.payload.items.find((chapter) => Number(chapter.chapter_index) === 1);
  assert.ok(secondChapter);
  const story = await runtime.stories.create(runtime.ownerId, {
    workspace_id: workspace.id, document_id: imported.document.id, start_chapter_index: 1,
    require_initial_preparation: true,
  });
  assert.equal(story.state.world.roleplayPreparation,undefined);
  const connection = await runtime.connections.save(runtime.ownerId, {
    name: 'isolated synthetic preparation', provider: 'test',
    base_url: 'http://127.0.0.1:9/v1', chat_model: 'synthetic', api_key: 'local-only-test-key',
  });
  await runtime.connections.setActive(runtime.ownerId, connection.id);

  let providerCalls = 0;
  runtime.provider.request=async()=>{providerCalls++;throw Error('unexpected model call')};
  const queued = await call(`/api/v1/stories/${encodeURIComponent(story.id)}/roleplay-preparation`, {
    method: 'POST', body: { selected_chapter_indices: [1] },
  });
  assert.equal(queued.response.status,410);
  const url='/api/v1/stories/'+story.id+'/prefetch';
  const first=await call(url,{method:'POST',body:{}});
  const job=await waitForJob(first.payload.job_id);
  assert.equal(job.result.current_window.text,'车票背面写着返回地址。');
  assert.equal(job.result.current_window.state,'text_ready');
  assert.equal((await call(url,{method:'POST',body:{}})).payload.job_id,job.id);
  assert.equal((await runtime.stories.get(runtime.ownerId,story.id)).revision,story.revision);
  const duplicate = await call(`/api/v1/stories/${encodeURIComponent(story.id)}/roleplay-preparation`, {
    method: 'POST', body: { selected_chapter_indices: [1] },
  });
  assert.equal(duplicate.response.status,410);
  assert.equal(providerCalls,0);
  assert.equal((await runtime.db.get("select count(*) n from jobs where kind='chapter_preparation'")).n,0);
});
