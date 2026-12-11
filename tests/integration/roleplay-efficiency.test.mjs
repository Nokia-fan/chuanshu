import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createRuntime } from '../../server.mjs';

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test('roleplay sends its default output budget, honors zero history, and persists provider output', { timeout: 30_000 }, async (t) => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'chuanshu-roleplay-efficiency-'));
  const runtime = await createRuntime({
    host: '127.0.0.1', port: 0, dataDir,
    databasePath: path.join(dataDir, 'chuanshu.sqlite'),
    blobDir: path.join(dataDir, 'blobs'), tempDir: path.join(dataDir, 'tmp'),
    secretKeyPath: path.join(dataDir, 'secret.key'),
    publicOrigin: '', trustedProxy: false, secureCookies: false,
    maxJsonBytes: 4 * 1024 * 1024, maxDocumentBytes: 8 * 1024 * 1024,
    maxBundleBytes: 1024 * 1024, maxUrlRedirects: 2, urlTimeoutMs: 3000,
  });
  const captured = [];
  let callNumber = 0;
  runtime.provider.request = async (request) => {
    captured.push(request);
    callNumber += 1;
    return {
      content: JSON.stringify({
        narrative: `这一轮的叙事内容足够完整，描述角色观察现场、回应玩家行动，并为下一步留下自然空间。合成回合编号 ${callNumber}。`,
        elapsedMinutes: 1,
        sceneProgression: { action: 'continue', title: '当前场景', summary: '人物继续在当前场景交流。', goal: '回应玩家', tension: '' },
        world: {},
        player: { behavior: '观察周围', pose: { upper: '自然站立', lower: '站立' } },
        npcChanges: [], characterChanges: [], replies: [], spatialChanges: [], eventChanges: [],
        sourceProgression: { advance_cursor: false, reason: 'side_action', event_ids: [] },
      }),
      model: 'synthetic-roleplay-efficiency', finish_reason: 'stop',
      usage: { input_tokens: 20, output_tokens: 30, total_tokens: 50 },
      attempt_id: `synthetic-roleplay-efficiency-${callNumber}`,
    };
  };
  t.after(async () => {
    runtime.queue.wake();
    await runtime.db.checkpoint().catch(() => {});
    await runtime.db.close().catch(() => {});
    runtime.server.closeAllConnections?.();
    await new Promise((resolve) => runtime.server.close(() => resolve())).catch(() => {});
    await rm(dataDir, { recursive: true, force: true });
  });

  const connection = await runtime.connections.save(runtime.ownerId, {
    name: 'synthetic-roleplay-efficiency', provider: 'test',
    base_url: 'http://127.0.0.1:9/v1', chat_model: 'synthetic-roleplay-efficiency', api_key: 'local-test-key',
  });
  await runtime.connections.setActive(runtime.ownerId, connection.id);
  const workspace = await runtime.library.createWorkspace(runtime.ownerId, { name: '扮演开销测试' });
  const imported = await runtime.documents.importText(runtime.ownerId, workspace.id, {
    title: '扮演开销测试原文', source: 'synthetic-roleplay-efficiency', text: '第一章\n屋内很安静，窗边放着一本旧书。',
  });
  let story = await runtime.stories.create(runtime.ownerId, {
    workspace_id: workspace.id, document_id: imported.document.id, start_chapter_index: 0,
    require_initial_preparation: false,
  });

  async function play(turnId, action) {
    const queued = await runtime.stories.queueTurn(runtime.ownerId, story.id, {
      turn_id: turnId, action, advance_policy: 'stay', base_revision: story.revision,
      branch_id: story.current_branch_id,
    });
    runtime.queue.wake();
    for (let attempt = 0; attempt < 200; attempt += 1) {
      const job = await runtime.jobs.get(runtime.ownerId, queued.job_id);
      if (['ready', 'failed', 'cancelled'].includes(job.status)) {
        assert.equal(job.status, 'ready', JSON.stringify(job.error));
        story = await runtime.stories.get(runtime.ownerId, story.id);
        return job;
      }
      await delay(20);
    }
    throw new Error(`story turn did not finish: ${turnId}`);
  }

  const first = await play('efficiency-first-turn', 'HISTORY_ZERO_SENTINEL_7f24e1 观察窗边的旧书。');
  assert.equal(captured[0].maxTokens, 0);
  assert.ok(captured[0].messages.some((message) => String(message.content).includes('屋内很安静')));

  story = await runtime.stories.edit(runtime.ownerId, story.id, {
    base_revision: story.revision, target: 'settings', patch: { history_turns: 0 },
  });
  assert.equal(story.state.settings.history_turns, 0);
  const second = await play('efficiency-second-turn', '继续查看书页上的字迹。');
  assert.equal(captured[1].maxTokens, 0);
  assert.ok(!captured[1].messages.some((message) => String(message.content).includes('HISTORY_ZERO_SENTINEL_7f24e1')));

  const batch = await runtime.db.get("SELECT status,result_json FROM job_batches WHERE job_id=? AND status='result_saved'", [second.id]);
  assert.equal(batch.status, 'result_saved');
  assert.equal(JSON.parse(batch.result_json).model, 'synthetic-roleplay-efficiency');
  const committed = await runtime.stories.get(runtime.ownerId, story.id);
  assert.ok(committed.state.world.messages.some((message) => message.turn_id === 'efficiency-second-turn' && message.type === 'narrative'));
  assert.equal((await runtime.jobs.get(runtime.ownerId, first.id)).status, 'ready');
});
