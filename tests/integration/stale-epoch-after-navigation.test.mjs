import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createRuntime } from '../../server.mjs';

const deferred = () => {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
};

function turnResponse(narrative) {
  return {
    content: JSON.stringify({
      narrative,
      elapsedMinutes: 1,
      sceneProgression: { action: 'continue', title: '当前章节', summary: '继续观察当前场景。', goal: '了解周围情况', tension: '' },
      world: {},
      player: { behavior: '观察周围', pose: { upper: '自然站立', lower: '站立' } },
      npcChanges: [],
      characterChanges: [],
      replies: [],
      spatialChanges: [],
      eventChanges: [],
      sourceProgression: { advance_cursor: false, reason: 'side_action', event_ids: [] },
    }),
    model: 'synthetic-stale-epoch',
    finish_reason: 'stop',
    usage: { input_tokens: 12, output_tokens: 18, total_tokens: 30 },
    attempt_id: 'isolated-stale-epoch-fixture',
  };
}

test('navigation rejects an in-flight old-epoch turn and the next turn commits without stale branch content', { timeout: 30_000 }, async (t) => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'chuanshu-stale-epoch-'));
  const runtime = await createRuntime({
    host: '127.0.0.1', port: 0, dataDir,
    databasePath: path.join(dataDir, 'chuanshu.sqlite'),
    blobDir: path.join(dataDir, 'blobs'), tempDir: path.join(dataDir, 'tmp'),
    secretKeyPath: path.join(dataDir, 'secret.key'),
    publicOrigin: '', trustedProxy: false, secureCookies: false,
    maxJsonBytes: 4 * 1024 * 1024, maxDocumentBytes: 8 * 1024 * 1024,
    maxBundleBytes: 1024 * 1024, maxUrlRedirects: 2, urlTimeoutMs: 3000,
  });
  const listening = new Promise((resolve, reject) => {
    runtime.server.once('listening', resolve);
    runtime.server.once('error', reject);
  });
  runtime.server.listen(0, '127.0.0.1');
  await listening;
  const base = `http://127.0.0.1:${runtime.server.address().port}`;
  const providerStarted = deferred();
  const firstProviderResponse = deferred();
  const capturedPrompts = [];
  let providerCalls = 0;
  let activeJobId = '';
  t.after(async () => {
    firstProviderResponse.resolve(turnResponse('STALE_BRANCH_SECRET 旧章节的迟到内容必须丢弃。'));
    if (activeJobId) {
      for (let attempt = 0; attempt < 200; attempt += 1) {
        const job = await runtime.jobs.get(runtime.ownerId, activeJobId).catch(() => null);
        if (!job || ['ready', 'partial', 'failed', 'cancelled', 'interrupted_unknown'].includes(job.status)) break;
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
    }
    runtime.server.closeAllConnections?.();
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
    for (let attempt = 0; attempt < 200; attempt += 1) {
      const result = await call(`/api/v1/jobs/${encodeURIComponent(jobId)}`);
      assert.equal(result.response.status, 200, JSON.stringify(result.payload));
      if (['ready', 'partial', 'failed', 'cancelled', 'interrupted_unknown'].includes(result.payload.status)) return result.payload;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    throw new Error(`job did not reach a terminal state: ${jobId}`);
  }

  runtime.provider.request = async ({ purpose, messages }) => {
    assert.equal(purpose, 'story_turn');
    providerCalls += 1;
    capturedPrompts.push(messages.map((message) => String(message.content || '')).join('\n'));
    if (providerCalls === 1) {
      providerStarted.resolve();
      return firstProviderResponse.promise;
    }
    return turnResponse('阿青来到街角后停下脚步，先看清周围的店铺和行人，再决定接下来要去哪里。');
  };

  const connection = await runtime.connections.save(runtime.ownerId, {
    name: 'isolated-stale-epoch-provider', provider: 'test', base_url: 'http://127.0.0.1:9/v1',
    chat_model: 'synthetic-stale-epoch', api_key: 'isolated-test-key',
  });
  await runtime.connections.setActive(runtime.ownerId, connection.id);
  const workspace = await runtime.library.createWorkspace(runtime.ownerId, { name: '旧代次回合隔离工作区' });
  const imported = await runtime.documents.importText(runtime.ownerId, workspace.id, {
    title: '跳转代次隔离原文', source: 'synthetic-stale-epoch-fixture',
    text: '第一章 起点\n阿青走进旧车站。\n\n第二章 途中\n阿青经过街角。',
  });
  const story = await runtime.stories.create(runtime.ownerId, {
    workspace_id: workspace.id, document_id: imported.document.id, start_chapter_index: 0,
    require_initial_preparation: false, world: { location: { path: ['旧车站'] } },
  });

  const oldTurn = await call(`/api/v1/stories/${encodeURIComponent(story.id)}/turns`, {
    method: 'POST', body: {
      turn_id: 'old-epoch-turn', action: '观察旧车站', advance_policy: 'stay',
      base_revision: story.revision, branch_id: story.current_branch_id,
    },
  });
  assert.equal(oldTurn.response.status, 202, JSON.stringify(oldTurn.payload));
  activeJobId = oldTurn.payload.job_id;
  runtime.queue.wake();
  let providerStartTimer;
  try {
    await Promise.race([
      providerStarted.promise,
      new Promise((_, reject) => {
        providerStartTimer = setTimeout(() => reject(new Error('first synthetic turn did not reach the provider')), 10_000);
      }),
    ]);
  } finally {
    clearTimeout(providerStartTimer);
  }

  const jumped = await call(`/api/v1/stories/${encodeURIComponent(story.id)}/navigation`, {
    method: 'POST', body: { action: 'jump', chapter_index: 1, base_revision: story.revision },
  });
  assert.equal(jumped.response.status, 200, JSON.stringify(jumped.payload));
  assert.equal(jumped.payload.state.cursor.chapter_index, 1);
  assert.equal(jumped.payload.state.generation_epoch, story.state.generation_epoch + 1);
  assert.notEqual(jumped.payload.current_branch_id, story.current_branch_id);

  firstProviderResponse.resolve(turnResponse('STALE_BRANCH_SECRET 旧章节的迟到内容必须丢弃，因为章节跳转已经改变了当前分支。'));
  const staleJob = await waitForJob(oldTurn.payload.job_id);
  assert.equal(staleJob.status, 'failed', JSON.stringify(staleJob.error));
  assert.equal(staleJob.error.code, 'story_revision_conflict');
  assert.equal((await runtime.stories.turnReceipt(runtime.ownerId, story.id, 'old-epoch-turn')).status, 'failed');
  const afterStale = await runtime.stories.get(runtime.ownerId, story.id);
  assert.equal(afterStale.revision, jumped.payload.revision, 'the stale response adds no story revision');
  assert.equal(afterStale.state.world.messages.some((message) => String(message.content || '').includes('STALE_BRANCH_SECRET')), false);

  const newTurn = await call(`/api/v1/stories/${encodeURIComponent(story.id)}/turns`, {
    method: 'POST', body: {
      turn_id: 'new-epoch-turn', action: '观察街角', advance_policy: 'stay',
      base_revision: afterStale.revision, branch_id: afterStale.current_branch_id,
    },
  });
  assert.equal(newTurn.response.status, 202, JSON.stringify(newTurn.payload));
  activeJobId = newTurn.payload.job_id;
  const newJob = await waitForJob(newTurn.payload.job_id);
  assert.equal(newJob.status, 'ready', JSON.stringify(newJob.error));
  assert.equal(newJob.result.receipt.status, 'committed');
  assert.equal(providerCalls, 2);
  assert.match(capturedPrompts[0], /阿青走进旧车站/u);
  assert.match(capturedPrompts[1], /阿青经过街角/u);
  assert.doesNotMatch(capturedPrompts[1], /STALE_BRANCH_SECRET/u, 'a rejected branch response is not fed to the next turn');

  const finalStory = await runtime.stories.get(runtime.ownerId, story.id);
  assert.equal(finalStory.current_branch_id, jumped.payload.current_branch_id);
  assert.equal(finalStory.revision, jumped.payload.revision + 1);
  assert.equal(finalStory.state.generation_epoch, jumped.payload.state.generation_epoch + 1);
  assert.equal(finalStory.state.world.turn, 1, 'only the post-jump turn advances the world turn');
  assert.ok(finalStory.state.world.messages.some((message) => String(message.content || '').includes('阿青来到街角后停下脚步')));
  assert.equal(finalStory.state.world.messages.some((message) => String(message.content || '').includes('STALE_BRANCH_SECRET')), false);
});
