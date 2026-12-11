import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createRuntime } from '../../server.mjs';

test('story assistant tool limits fail visibly and close unexecuted operation receipts', { timeout: 30_000 }, async (t) => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'chuanshu-story-assistant-tool-limit-'));
  const runtime = await createRuntime({
    host: '127.0.0.1', port: 0, dataDir,
    databasePath: path.join(dataDir, 'chuanshu.sqlite'),
    blobDir: path.join(dataDir, 'blobs'), tempDir: path.join(dataDir, 'tmp'),
    secretKeyPath: path.join(dataDir, 'secret.key'),
    publicOrigin: '', trustedProxy: false, secureCookies: false,
    maxJsonBytes: 2 * 1024 * 1024, maxDocumentBytes: 2 * 1024 * 1024,
    maxBundleBytes: 2 * 1024 * 1024, maxUrlRedirects: 1, urlTimeoutMs: 1500,
  });
  runtime.server.listen(0, '127.0.0.1');
  await new Promise((resolve, reject) => {
    runtime.server.once('listening', resolve);
    runtime.server.once('error', reject);
  });
  t.after(async () => {
    runtime.server.closeAllConnections();
    await new Promise((resolve) => runtime.server.close(() => resolve())).catch(() => {});
    await runtime.db.checkpoint().catch(() => {});
    await runtime.db.close().catch(() => {});
    await rm(dataDir, { recursive: true, force: true });
  });

  const workspace = await runtime.library.createWorkspace(runtime.ownerId, { name: '助手工具上限隔离验收' });
  const imported = await runtime.documents.importText(runtime.ownerId, workspace.id, {
    title: '助手工具上限原文', source: 'synthetic-fixture', text: '第一章\n林遥在旧车站等候朋友。',
  });
  const story = await runtime.stories.create(runtime.ownerId, {
    workspace_id: workspace.id, document_id: imported.document.id, start_chapter_index: 0,
    world: { records: [{ id: 'tool-limit-record', title: '验收记录', content: '供只读查询使用。' }] },
  });
  const connection = await runtime.connections.save(runtime.ownerId, {
    name: 'synthetic-tool-limit-provider', provider: 'test', base_url: 'http://127.0.0.1:9/v1',
    chat_model: 'synthetic-tool-limit', api_key: 'local-only-test-key',
  });
  await runtime.connections.setActive(runtime.ownerId, connection.id);

  let providerCalls = 0;
  runtime.provider.request = async ({ purpose }) => {
    assert.equal(purpose, 'chat');
    providerCalls += 1;
    const callCount = providerCalls === 5 ? 1 : 2;
    return {
      content: '',
      tool_calls: Array.from({ length: callCount }, (_, ordinal) => ({
        id: `tool-limit-${providerCalls}-${ordinal + 1}`,
        type: 'function',
        function: { name: 'inspect_story_state', arguments: JSON.stringify({ section: 'overview' }) },
      })),
      model: 'synthetic-tool-limit', finish_reason: 'tool_calls',
      usage: { input_tokens: 5, output_tokens: 2, total_tokens: 7 }, attempt_id: `tool-limit-attempt-${providerCalls}`,
    };
  };

  const requestId = 'assistant-tool-limit-turn';
  const queued = await runtime.queries.queueStoryAssistantMessage(runtime.ownerId, story.id, {
    content: '请查询当前存档概况。', base_revision: story.revision, request_id: requestId,
  });
  runtime.queue.wake();

  let job;
  for (let attempt = 0; attempt < 200; attempt += 1) {
    job = await runtime.jobs.get(runtime.ownerId, queued.job_id);
    if (['ready', 'failed', 'cancelled', 'interrupted_unknown'].includes(job.status)) break;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }

  assert.equal(job.status, 'failed', JSON.stringify(job.error));
  assert.equal(job.error.code, 'story_assistant_tool_limit');
  assert.match(job.error.message, /已达上限/u);
  assert.equal(providerCalls, 5, 'the assistant cannot start a sixth provider round');
  const operations = (await runtime.queries.storyAssistantOperations(runtime.ownerId, story.id, requestId)).operations;
  assert.equal(operations.length, 9, 'the fifth response is durably recorded for diagnosis');
  assert.equal(operations.filter((operation) => operation.status === 'completed').length, 8);
  const rejected = operations.filter((operation) => operation.status === 'failed');
  assert.equal(rejected.length, 1, 'the over-limit call is not left queued or executed');
  assert.equal(rejected[0].error.code, 'story_assistant_tool_limit');
  assert.equal((await runtime.db.get('SELECT COUNT(*) AS count FROM assistant_responses WHERE session_id=? AND assistant_turn_id=?', [story.id, requestId])).count, 5);
  const currentStory = await runtime.stories.get(runtime.ownerId, story.id);
  assert.deepEqual(currentStory.state.world.records, story.state.world.records, 'read-only tool exhaustion must not write archive data');
  assert.equal(currentStory.state.world.messages.some((message) => message.type === 'assistant_response' && message.metadata?.assistant_turn_id === requestId), false);
});
