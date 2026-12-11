import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createRuntime } from '../../server.mjs';

test('assistant reads original chapters, old overview actions cannot enqueue or publish', { timeout: 30000 }, async (t) => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'chuanshu-assistant-overview-workflow-'));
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
  const base = `http://127.0.0.1:${runtime.server.address().port}`;
  t.after(async () => {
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
      method, headers, body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { response, payload: response.status === 204 ? null : await response.json().catch(() => null) };
  }

  async function waitForJob(jobId) {
    runtime.queue.wake();
    let job;
    for (let attempt = 0; attempt < 120; attempt += 1) {
      job = (await call(`/api/v1/jobs/${encodeURIComponent(jobId)}`)).payload;
      if (['ready', 'failed', 'cancelled', 'interrupted_unknown'].includes(job?.status)) return job;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    throw new Error(`job did not settle: ${jobId}; status=${job?.status || 'missing'}`);
  }

  const assistantToolReads = [];
  let assistantCalls = 0;
  let preparationCalls = 0;
  runtime.provider.request = async ({ purpose, messages }) => {
    if (purpose === 'chapter_preparation') {
      preparationCalls += 1;
      const request = JSON.parse(messages.at(-1).content);
      const source = request.source_ranges[0];
      return {
        content: JSON.stringify({
          synopsis: { text: '阿青发现旧车票背面的返程地址，并决定查清寄件人。', citations: [{ source_id: source.source_id, quote: source.text }] },
          route_beats: [{ phase: '发现', summary: '阿青发现车票背面的返程地址。', citations: [{ source_id: source.source_id, quote: source.text }] }],
          people: [], scenes: [], events: [], facts: [], sentence_cards: [],
        }),
        model: 'synthetic-overview-fixture', finish_reason: 'stop',
        usage: { input_tokens: 12, output_tokens: 15, total_tokens: 27 }, attempt_id: `overview-preparation-${preparationCalls}`,
      };
    }
    assert.equal(purpose, 'chat');
    assistantCalls += 1;
    const toolResult = messages.filter((message) => message.role === 'tool').at(-1);
    if (toolResult) {
      assistantToolReads.push(JSON.parse(toolResult.content));
      return {
        content: JSON.stringify({ reply: '我已读取当前章节原文。', actions: [] }),
        model: 'synthetic-overview-assistant', finish_reason: 'stop',
        usage: { input_tokens: 9, output_tokens: 7, total_tokens: 16 }, attempt_id: `overview-assistant-${assistantCalls}`,
      };
    }
    return {
      content: null,
      tool_calls: [{ id: `read-overview-${assistantCalls}`, type: 'function', function: {
        name: 'read_source_chapter', arguments: JSON.stringify({ chapter_index: 0 }),
      } }],
      model: 'synthetic-overview-assistant', finish_reason: 'tool_calls',
      usage: { input_tokens: 8, output_tokens: 4, total_tokens: 12 }, attempt_id: `overview-assistant-${assistantCalls}`,
    };
  };

  const connection = await runtime.connections.save(runtime.ownerId, {
    name: 'isolated overview integration fixture', provider: 'test',
    base_url: 'http://127.0.0.1:9/v1', chat_model: 'synthetic-overview-assistant', api_key: 'local-only-fixture-key',
  });
  await runtime.connections.setActive(runtime.ownerId, connection.id);

  const workspace = await runtime.library.createWorkspace(runtime.ownerId, { name: '章节梗概 S7 隔离测试' });
  const imported = await runtime.documents.importText(runtime.ownerId, workspace.id, {
    title: '旧车票线索', source: 'synthetic-fixture',
    text: '第1章 车站\n阿青在旧车站捡到一张车票，背面写着一处陌生地址。',
  });
  let story = await runtime.stories.create(runtime.ownerId, {
    workspace_id: workspace.id, document_id: imported.document.id, start_chapter_index: 0,
  });
  const chapter = (await runtime.library.listChapters(runtime.ownerId, imported.document.id)).items[0];
  assert.ok(chapter);
  assert.equal(runtime.preparations,undefined);

  const firstRead = await call(`/api/v1/stories/${encodeURIComponent(story.id)}/assistant-messages`, {
    method: 'POST', body: { content: '读取当前章节原文。', base_revision: story.revision, request_id: 'overview-read-missing' },
  });
  assert.equal(firstRead.response.status, 202, JSON.stringify(firstRead.payload));
  const firstReadJob = await waitForJob(firstRead.payload.job_id);
  assert.equal(firstReadJob.status, 'ready', JSON.stringify(firstReadJob.error));
  assert.ok(JSON.stringify(assistantToolReads).includes('阿青在旧车站'));
  assert.equal(preparationCalls, 0, 'reading a missing overview does not call the chapter preparation provider');
  assert.equal((await runtime.db.get("SELECT COUNT(*) AS count FROM jobs WHERE owner_id=? AND kind='chapter_preparation'", [runtime.ownerId])).count, 0);

  story = await runtime.stories.get(runtime.ownerId, story.id);
  const actionMessage = await runtime.stories.appendAssistantMessages(runtime.ownerId, story.id, {
    base_revision: story.revision,
    messages: [{
      id: 'assistant-overview-proposal', role: 'assistant', type: 'assistant_response',
      content: '我可以为第一章准备一份梗概。', timestamp: new Date().toISOString(),
      metadata: {
        mode: 'archive_assistant', story_id: story.id, story_revision: story.revision,
        actions: [{ type: 'prepare_chapter_overview', summary: '准备第一章梗概', selected_chapter_indices: [0], force: false, revision_instruction: '' }],
      },
    }],
  });
  story = actionMessage;
  const actionRoute = `/api/v1/stories/${encodeURIComponent(story.id)}/assistant-messages/assistant-overview-proposal/actions/0`;
  const preview = await call(`${actionRoute}/preview`, { method: 'POST', body: {} });
  assert.equal(preview.response.status,410,JSON.stringify(preview.payload));
  const apply=await call(actionRoute,{method:'POST',body:{base_revision:story.revision}});
  assert.equal(apply.response.status,410);
  assert.equal(preparationCalls,0);
  assert.equal(assistantCalls,2);
  assert.equal((await runtime.db.get("SELECT COUNT(*) AS n FROM jobs WHERE kind='chapter_preparation'")).n,0);
  assert.equal((await runtime.stories.get(runtime.ownerId,story.id)).revision,story.revision);
});
