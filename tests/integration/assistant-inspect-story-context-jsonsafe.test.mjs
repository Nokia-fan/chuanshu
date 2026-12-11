import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createRuntime } from '../../server.mjs';

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test('assistant characters and all inspections persist JSON-safe receipts and return replies', { timeout: 30_000 }, async (t) => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'chuanshu-assistant-inspect-jsonsafe-'));
  const runtime = await createRuntime({
    host: '127.0.0.1', port: 0, dataDir,
    databasePath: path.join(dataDir, 'chuanshu.sqlite'),
    blobDir: path.join(dataDir, 'blobs'), tempDir: path.join(dataDir, 'tmp'),
    secretKeyPath: path.join(dataDir, 'secret.key'),
    publicOrigin: '', trustedProxy: false, secureCookies: false,
    maxJsonBytes: 2 * 1024 * 1024, maxDocumentBytes: 2 * 1024 * 1024,
    maxBundleBytes: 2 * 1024 * 1024, maxUrlRedirects: 1, urlTimeoutMs: 10_000,
  });
  t.after(async () => {
    runtime.queue.wake();
    await runtime.db.checkpoint().catch(() => {});
    await runtime.db.close().catch(() => {});
    runtime.server.closeAllConnections?.();
    await new Promise((resolve) => runtime.server.close(() => resolve())).catch(() => {});
    await rm(dataDir, { recursive: true, force: true });
  });

  const ownerId = runtime.ownerId;
  const workspace = await runtime.library.createWorkspace(ownerId, { name: '只读助手存档净化验收' });
  const imported = await runtime.documents.importText(ownerId, workspace.id, {
    title: '只读助手存档原文', source: 'synthetic-fixture',
    text: '第一章\n阿青站在窗边，手里握着一张旧车票。',
  });
  const location = { path: ['旧城', '窗边'] };
  const story = await runtime.stories.create(ownerId, {
    workspace_id: workspace.id, document_id: imported.document.id, start_chapter_index: 0,
    characters: [{
      id: 'inspect-character',
      fixed: { name: '阿青', gender: '女', role: '书店经营者', description: '在旧城经营小书店。', background: '阿青长期生活在旧城。' },
      temporary: { behavior: '站在窗边', expression: '平静', expressionKey: 'neutral', psychology: '等待来信', pose: { upper: '手握车票', lower: '站立' }, location, present: true, effects: [] },
      variable: {
        attitude: '谨慎', relationship: { affection: 0, trust: 0, familiarity: 0 },
        clothing: { underwear: '未穿戴', underpants: '未穿戴', top: '浅色衬衫', bottom: '长裤', outerwear: '未穿戴', socks: '未穿戴', shoes: '布鞋', other: '未佩戴' },
        memories: [], development: [], effects: [], socialIdentity: '书店经营者', residentLocation: { path: ['旧城'] },
      },
      location,
    }],
    world: { location, location_initialized: true },
  });
  const connection = await runtime.connections.save(ownerId, {
    name: 'synthetic-assistant-inspect-jsonsafe', provider: 'test',
    base_url: 'http://127.0.0.1:9/v1', chat_model: 'synthetic-assistant-inspect-jsonsafe', api_key: 'local-test-key',
  });
  await runtime.connections.setActive(ownerId, connection.id);

  const sections = ['characters', 'all'];
  let sectionIndex = 0;
  let waitingForFinalReply = false;
  runtime.provider.request = async () => {
    const section = sections[sectionIndex];
    if (!waitingForFinalReply) {
      waitingForFinalReply = true;
      return {
        content: '',
        tool_calls: [{ id: `inspect-${section}`, type: 'function', function: { name: 'inspect_story_state', arguments: JSON.stringify({ section }) } }],
        model: 'synthetic-assistant-inspect-jsonsafe', finish_reason: 'tool_calls',
        usage: { input_tokens: 10, output_tokens: 4, total_tokens: 14 }, attempt_id: `inspect-${section}`,
      };
    }
    waitingForFinalReply = false;
    sectionIndex += 1;
    return {
      content: JSON.stringify({ reply: `已完成${section}分区只读查询。`, actions: [] }),
      model: 'synthetic-assistant-inspect-jsonsafe', finish_reason: 'stop',
      usage: { input_tokens: 12, output_tokens: 8, total_tokens: 20 }, attempt_id: `reply-${section}`,
    };
  };

  for (const section of sections) {
    const requestId = `inspect-jsonsafe-${section}`;
    const currentStory = await runtime.stories.get(ownerId, story.id);
    const queued = await runtime.queries.queueStoryAssistantMessage(ownerId, story.id, {
      content: `请读取存档的 ${section} 分区。`, base_revision: currentStory.revision, request_id: requestId,
    });
    runtime.queue.wake();
    let job;
    for (let attempt = 0; attempt < 200; attempt += 1) {
      job = await runtime.jobs.get(ownerId, queued.job_id);
      if (['ready', 'failed', 'cancelled', 'interrupted_unknown'].includes(job.status)) break;
      await delay(25);
    }
    assert.equal(job.status, 'ready', JSON.stringify(job.error));
    assert.equal(job.result.content, `已完成${section}分区只读查询。`);
    const reply = job.result.story.state.world.messages.find((message) => message.type === 'assistant_response' && message.metadata?.assistant_turn_id === requestId);
    assert.ok(reply, `${section} inspection saves a final assistant reply`);
    assert.equal(reply.content, `已完成${section}分区只读查询。`);

    const operations = (await runtime.queries.storyAssistantOperations(ownerId, story.id, requestId)).operations;
    assert.equal(operations.length, 1);
    const inspection = operations[0];
    assert.equal(inspection.tool_name, 'inspect_story_state');
    assert.equal(inspection.status, 'completed');
    const returnedCharacter = inspection.receipt.characters[0];
    assert.equal(returnedCharacter.id, 'inspect-character', 'valid character fields are retained');
    assert.equal(returnedCharacter.name, '阿青');
    assert.equal(Object.hasOwn(returnedCharacter, 'temporaryNpc'), false, 'missing optional fields are omitted');
  }
});
