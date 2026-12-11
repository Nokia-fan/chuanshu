import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createRuntime } from '../../server.mjs';

test('story assistant persists named-thread prompts, isolates provider history, and replays one final message', { timeout: 30_000 }, async (t) => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'chuanshu-story-assistant-thread-efficiency-'));
  const providerRequests = [];
  const fixtureServer = createServer(async (request, response) => {
    let body = '';
    for await (const chunk of request) body += chunk;
    providerRequests.push(JSON.parse(body));
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify({
      model: 'synthetic-thread-isolation',
      choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: JSON.stringify({ reply: '我已核对当前线程证据。', actions: [] }) } }],
      usage: { prompt_tokens: 11, completion_tokens: 7, total_tokens: 18 },
    }));
  });
  fixtureServer.listen(0, '127.0.0.1');
  await new Promise((resolve, reject) => { fixtureServer.once('listening', resolve); fixtureServer.once('error', reject); });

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
  await new Promise((resolve, reject) => { runtime.server.once('listening', resolve); runtime.server.once('error', reject); });

  t.after(async () => {
    runtime.server.closeAllConnections();
    await new Promise((resolve) => runtime.server.close(() => resolve())).catch(() => {});
    await runtime.db.checkpoint().catch(() => {});
    await runtime.db.close().catch(() => {});
    fixtureServer.closeAllConnections();
    await new Promise((resolve) => fixtureServer.close(() => resolve())).catch(() => {});
    await rm(dataDir, { recursive: true, force: true });
  });

  const workspace = await runtime.library.createWorkspace(runtime.ownerId, { name: '故事助手线程隔离集成夹具' });
  const imported = await runtime.documents.importText(runtime.ownerId, workspace.id, {
    title: '线程隔离原文', source: 'synthetic-fixture', text: '第一章\n林遥在旧车站等候朋友。',
  });
  let story = await runtime.stories.create(runtime.ownerId, {
    workspace_id: workspace.id, document_id: imported.document.id, start_chapter_index: 0,
  });
  story = await runtime.stories.appendAssistantMessages(runtime.ownerId, story.id, {
    base_revision: story.revision,
    messages: [
      { id: 'thread-a-history', role: 'assistant', type: 'assistant_response', thread_id: 'thread-a', content: 'THREAD-A-CONTEXT' },
      { id: 'thread-b-history', role: 'assistant', type: 'assistant_response', thread_id: 'thread-b', content: 'THREAD-B-PRIVATE-CONTEXT' },
      { id: 'main-history', role: 'assistant', type: 'assistant_response', content: 'MAIN-PRIVATE-CONTEXT' },
    ],
  });
  const connection = await runtime.connections.save(runtime.ownerId, {
    name: 'synthetic-story-assistant-thread-provider', provider: 'openai-compatible',
    base_url: `http://127.0.0.1:${fixtureServer.address().port}/v1`,
    chat_model: 'synthetic-thread-isolation', api_key: 'local-only-test-key',
  });
  await runtime.connections.setActive(runtime.ownerId, connection.id);

  story=await runtime.stories.edit(runtime.ownerId,story.id,{base_revision:story.revision,target:'world',patch:{assistant_threads:[{id:'main'},{id:'thread-a'},{id:'thread-b'}]}});
  const requestId = 'thread-a-next-turn';
  const queued = await runtime.queries.queueStoryAssistantMessage(runtime.ownerId, story.id, {
    content: '继续核对当前线程线索。', thread_id: 'thread-a', request_id: requestId,
    base_revision: story.revision, max_tool_rounds: 0,
  });
  const promptReadback = await runtime.queries.storyAssistantMessages(runtime.ownerId, story.id, 100, 'thread-a');
  const savedPrompt = promptReadback.messages.find((message) => message.id === requestId);
  assert.ok(savedPrompt, 'queued prompt is readable from its named thread');
  assert.equal(savedPrompt.thread_id, 'thread-a');

  runtime.queue.wake();
  let job;
  for (let attempt = 0; attempt < 200; attempt += 1) {
    job = await runtime.jobs.get(runtime.ownerId, queued.job_id);
    if (['ready', 'failed', 'cancelled', 'interrupted_unknown'].includes(job.status)) break;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  assert.equal(job.status, 'ready', JSON.stringify(job.error));
  assert.equal(providerRequests.length, 1, 'the local fixture handled one assistant response');

  const sentContents = providerRequests[0].messages.map((message) => message.content || '').join('\n');
  assert.match(sentContents, /THREAD-A-CONTEXT/u, 'same-thread history reaches the next provider request');
  assert.match(sentContents, /继续核对当前线程线索/u, 'the queued current prompt remains in the provider request');
  assert.doesNotMatch(sentContents, /THREAD-B-PRIVATE-CONTEXT|MAIN-PRIVATE-CONTEXT/u, 'other threads do not leak into provider history');

  const firstReadback = await runtime.queries.storyAssistantMessages(runtime.ownerId, story.id, 100, 'thread-a');
  const firstReplies = firstReadback.messages.filter((message) => message.role === 'assistant' && message.metadata?.assistant_turn_id === requestId);
  assert.equal(firstReplies.length, 1);
  const firstReply = firstReplies[0];

  const replay = await runtime.queries.executeStoryAssistant(job);
  assert.equal(replay.message_id, firstReply.id, 'replaying the same job resolves to its stable final message');
  assert.equal(providerRequests.length, 1, 'a saved provider response prevents another provider request');
  const replayReadback = await runtime.queries.storyAssistantMessages(runtime.ownerId, story.id, 100, 'thread-a');
  assert.equal(replayReadback.messages.filter((message) => message.role === 'assistant' && message.metadata?.assistant_turn_id === requestId).length, 1, 'replay does not append a duplicate final message');
});
