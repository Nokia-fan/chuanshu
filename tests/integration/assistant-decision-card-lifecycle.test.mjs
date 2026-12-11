import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createRuntime } from '../../server.mjs';

test('story assistant archive lifecycle changes affect the next turn request', { timeout: 30_000 }, async (t) => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'chuanshu-assistant-decision-card-lifecycle-'));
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
  const turnPrompts = [];
  runtime.provider.request = async ({ purpose, messages = [] }) => {
    assert.equal(purpose, 'story_turn');
    turnPrompts.push(messages.filter((message) => message.role === 'system').map((message) => message.content || '').join('\n'));
    return {
      content: JSON.stringify({
        narrative: '林遥查看了当前线索。', elapsedMinutes: 0,
        sceneProgression: { action: 'continue' }, world: {},
        player: { behavior: '查看线索', pose: { upper: '阅读', lower: '坐着' } },
        npcChanges: [], characterChanges: [], replies: [], spatialChanges: [], eventChanges: [],
      }),
      model: 'synthetic-decision-card-lifecycle', finish_reason: 'stop',
      usage: { input_tokens: 12, output_tokens: 9, total_tokens: 21 }, attempt_id: `card-lifecycle-${turnPrompts.length}`,
    };
  };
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

  const workspace = await runtime.library.createWorkspace(runtime.ownerId, { name: '助手规则卡生命周期隔离验收' });
  const imported = await runtime.documents.importText(runtime.ownerId, workspace.id, {
    title: '规则卡生命周期原文', source: 'synthetic-fixture', text: '第一章\n林遥在档案室核对海棠线索。',
  });
  let story = await runtime.stories.create(runtime.ownerId, {
    workspace_id: workspace.id, document_id: imported.document.id, start_chapter_index: 0,
    world: { decisionCards: {} },
  });
  const connection = await runtime.connections.save(runtime.ownerId, {
    name: 'synthetic-decision-card-lifecycle', provider: 'test', base_url: 'http://127.0.0.1:9/v1',
    chat_model: 'synthetic-decision-card-lifecycle', api_key: 'local-only-test-key',
  });
  await runtime.connections.setActive(runtime.ownerId, connection.id);

  async function proposeAndApply(messageId, summary, command) {
    story = await runtime.stories.get(runtime.ownerId, story.id);
    story = await runtime.stories.appendAssistantMessages(runtime.ownerId, story.id, {
      base_revision: story.revision,
      messages: [{
        id: messageId, role: 'assistant', type: 'assistant_response', content: summary, timestamp: new Date().toISOString(),
        metadata: {
          mode: 'archive_assistant', unified_story: true, story_id: story.id,
          story_revision: story.revision, apply_revision: story.revision + 1,
          actions_stale: false, applied_actions: [],
          actions: [{ type: 'authoring_commands', summary, commands: [command] }],
        },
      }],
    });
    const actionId = `assistant:${story.id}:${messageId}:0`;
    const commandRoute = `/api/v1/stories/${encodeURIComponent(story.id)}/commands`;
    const preview = await call(commandRoute, { method: 'POST', body: {
      request_id: actionId, base_revision: story.revision, commands: [command], dry_run: true,
    } });
    assert.equal(preview.response.status, 200, JSON.stringify(preview.payload));
    assert.equal(preview.payload.dry_run, true);
    assert.equal(preview.payload.changes.length, 1);
    const actionRoute = `/api/v1/stories/${encodeURIComponent(story.id)}/assistant-messages/${encodeURIComponent(messageId)}/actions/0`;
    const applied = await call(actionRoute, { method: 'POST', body: {} });
    assert.equal(applied.response.status, 200, JSON.stringify(applied.payload));
    assert.equal(applied.payload.applied, true);
    assert.equal(applied.payload.receipt.undoable, true);
    story = applied.payload.story;
    const receipt = await call(`/api/v1/stories/${encodeURIComponent(story.id)}/commands/${encodeURIComponent(`assistant:${story.id}:${messageId}:0`)}`);
    assert.equal(receipt.response.status, 200, JSON.stringify(receipt.payload));
    assert.equal(receipt.payload.status, 'applied');
    assert.equal(receipt.payload.undoable, true);
    return story;
  }

  async function requestNextTurn(index, action = '查看当前存档规则') {
    story = await runtime.stories.get(runtime.ownerId, story.id);
    const queued = await call(`/api/v1/stories/${encodeURIComponent(story.id)}/turns`, {
      method: 'POST', body: {
        turn_id: `authoring-lifecycle-turn-${index}`, action,
        advance: false, base_revision: story.revision, branch_id: story.current_branch_id,
      },
    });
    assert.equal(queued.response.status, 202, JSON.stringify(queued.payload));
    runtime.queue.wake();
    let job;
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const current = await runtime.jobs.get(runtime.ownerId, queued.payload.job_id);
      if (['ready', 'failed', 'cancelled'].includes(current.status)) { job = current; break; }
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    assert.equal(job?.status, 'ready', JSON.stringify(job?.error));
    assert.equal(job.result.receipt.status, 'committed');
    assert.equal(turnPrompts.length, index);
    return turnPrompts[index - 1];
  }

  const cardId = 'assistant-generated-card';
  const cardName = '助手生成卡：核对海棠线索';
  const createdInstructions = '核对已经确认的海棠线索，再记录结论。';
  await proposeAndApply('assistant-card-create', '新增一张核对规则卡', {
    id: 'create-haitang-rule', op: 'create', entity_type: 'decision_card', entity_id: cardId,
    patch: { name: cardName, instructions: createdInstructions, state: { checked: false }, enabled: true },
  });
  let prompt = await requestNextTurn(1);
  assert.ok(prompt.includes(cardId) && prompt.includes(cardName) && prompt.includes(createdInstructions), `the next actual story-turn request includes the generated card; persisted=${JSON.stringify((await runtime.stories.get(runtime.ownerId, story.id)).state.world.decisionCards)}; prompt=${prompt.slice(0, 1800)}`);

  const updatedInstructions = '核对已确认海棠线索，并把结论与原始记录分开。';
  await proposeAndApply('assistant-card-update', '修改规则卡正文', {
    id: 'update-haitang-rule', op: 'update', entity_type: 'decision_card', entity_id: cardId,
    patch: { instructions: updatedInstructions, state: { checked: true } },
  });
  prompt = await requestNextTurn(2);
  assert.ok(prompt.includes(updatedInstructions) && prompt.includes('"checked":true'), 'the next actual story-turn request includes the edited text and state');
  assert.equal(prompt.includes(createdInstructions), false, 'the previous card text is no longer in the next request');

  await proposeAndApply('assistant-card-disable', '停用规则卡', {
    id: 'disable-haitang-rule', op: 'enable', entity_type: 'decision_card', entity_id: cardId,
    patch: { enabled: false },
  });
  prompt = await requestNextTurn(3);
  assert.equal(prompt.includes(cardId), false, 'disabled cards are omitted from the next turn context');

  await proposeAndApply('assistant-card-enable', '重新启用规则卡', {
    id: 'enable-haitang-rule', op: 'enable', entity_type: 'decision_card', entity_id: cardId,
    patch: { enabled: true },
  });
  prompt = await requestNextTurn(4);
  assert.ok(prompt.includes(cardId) && prompt.includes(updatedInstructions), 're-enabled cards return to the next turn context');

  await proposeAndApply('assistant-card-delete', '删除规则卡', {
    id: 'delete-haitang-rule', op: 'delete', entity_type: 'decision_card', entity_id: cardId,
  });
  assert.equal((await runtime.stories.get(runtime.ownerId, story.id)).state.world.decisionCards[cardId], undefined);
  prompt = await requestNextTurn(5);
  assert.equal(prompt.includes(cardId), false, 'deleted cards are absent from the next turn context');

  const worldbookId = 'assistant-generated-worldbook';
  const worldbookName = '海棠档案';
  const createdWorldbookText = '海棠档案中的公开登记：档案已完成核对。';
  await proposeAndApply('assistant-worldbook-create', '新增海棠世界书条目', {
    id: 'create-haitang-worldbook', op: 'create', entity_type: 'worldbook', entity_id: worldbookId,
    patch: { name: worldbookName, pattern: '海棠', content: createdWorldbookText, triggers: ['海棠'], enabled: true },
  });
  prompt = await requestNextTurn(6, '询问海棠档案');
  assert.ok(prompt.includes(worldbookId) && prompt.includes(worldbookName) && prompt.includes(createdWorldbookText), 'the next request includes the assistant-created matching worldbook entry');

  const updatedWorldbookText = '海棠档案中的公开登记：核对结果已更新。';
  await proposeAndApply('assistant-worldbook-update', '更新海棠世界书条目', {
    id: 'update-haitang-worldbook', op: 'update', entity_type: 'worldbook', entity_id: worldbookId,
    patch: { content: updatedWorldbookText },
  });
  prompt = await requestNextTurn(7, '询问海棠档案');
  assert.ok(prompt.includes(updatedWorldbookText), 'the next request includes the edited worldbook content');
  assert.equal(prompt.includes(createdWorldbookText), false, 'the old worldbook content no longer appears in the next request');

  await proposeAndApply('assistant-worldbook-disable', '停用海棠世界书条目', {
    id: 'disable-haitang-worldbook', op: 'enable', entity_type: 'worldbook', entity_id: worldbookId,
    patch: { enabled: false },
  });
  prompt = await requestNextTurn(8, '询问海棠档案');
  assert.equal(prompt.includes(worldbookId), false, 'disabled worldbook entries are omitted from matching turn context');

  await proposeAndApply('assistant-worldbook-enable', '重新启用海棠世界书条目', {
    id: 'enable-haitang-worldbook', op: 'enable', entity_type: 'worldbook', entity_id: worldbookId,
    patch: { enabled: true },
  });
  prompt = await requestNextTurn(9, '询问海棠档案');
  assert.ok(prompt.includes(worldbookId) && prompt.includes(updatedWorldbookText), 're-enabled worldbook entries return to matching turn context');

  await proposeAndApply('assistant-worldbook-delete', '删除海棠世界书条目', {
    id: 'delete-haitang-worldbook', op: 'delete', entity_type: 'worldbook', entity_id: worldbookId,
  });
  assert.ok(!(await runtime.stories.get(runtime.ownerId, story.id)).state.world.worldbook.some((item) => item.id === worldbookId));
  prompt = await requestNextTurn(10, '询问海棠档案');
  assert.equal(prompt.includes(worldbookId), false, 'deleted worldbook entries stay absent from matching turn context');

  const recordId = 'assistant-generated-record';
  const createdRecordText = '登记记录：海棠线索已完成核对。';
  await proposeAndApply('assistant-record-create', '新增海棠纪事', {
    id: 'create-haitang-record', op: 'create', entity_type: 'record', entity_id: recordId,
    patch: { title: '海棠核对纪事', content: createdRecordText, source: 'assistant-test', kind: 'record' },
  });
  prompt = await requestNextTurn(11, '查看当前存档记录');
  assert.ok(prompt.includes(recordId) && prompt.includes(createdRecordText), 'the next request includes the assistant-created archive record');

  const updatedRecordText = '登记记录：海棠线索已由另一位记录者复核。';
  await proposeAndApply('assistant-record-update', '修改海棠纪事', {
    id: 'update-haitang-record', op: 'update', entity_type: 'record', entity_id: recordId,
    patch: { content: updatedRecordText },
  });
  prompt = await requestNextTurn(12, '查看当前存档记录');
  assert.ok(prompt.includes(updatedRecordText), 'the next request includes the updated archive record');
  assert.equal(prompt.includes(createdRecordText), false, 'the previous record content no longer appears in the next request');

  await proposeAndApply('assistant-record-delete', '删除海棠纪事', {
    id: 'delete-haitang-record', op: 'delete', entity_type: 'record', entity_id: recordId,
  });
  assert.ok(!(await runtime.stories.get(runtime.ownerId, story.id)).state.world.records.some((item) => item.id === recordId));
  prompt = await requestNextTurn(13, '查看当前存档记录');
  assert.equal(prompt.includes(recordId), false, 'deleted archive records stay absent from the next request');

  const memoryId = 'assistant-generated-memory';
  const createdMemoryText = '长期记忆：海棠档案已经核对。';
  await proposeAndApply('assistant-memory-create', '新增海棠记忆', {
    id: 'create-haitang-memory', op: 'create', entity_type: 'memory', entity_id: memoryId,
    patch: { title: '海棠核对记忆', content: createdMemoryText, summary: '已核对海棠档案', importance: 5, source: 'assistant-test' },
  });
  prompt = await requestNextTurn(14, '回忆海棠档案');
  assert.ok(prompt.includes(memoryId) && prompt.includes(createdMemoryText), 'the next request includes the assistant-created archive memory');

  const updatedMemoryText = '长期记忆：海棠档案已经由第二位记录者复核。';
  await proposeAndApply('assistant-memory-update', '更新海棠记忆', {
    id: 'update-haitang-memory', op: 'update', entity_type: 'memory', entity_id: memoryId,
    patch: { content: updatedMemoryText, summary: '已由第二位记录者复核' },
  });
  prompt = await requestNextTurn(15, '回忆海棠档案');
  assert.ok(prompt.includes(updatedMemoryText), 'the next request includes the updated archive memory');
  assert.equal(prompt.includes(createdMemoryText), false, 'the previous memory content no longer appears in the next request');

  await proposeAndApply('assistant-memory-delete', '删除海棠记忆', {
    id: 'delete-haitang-memory', op: 'delete', entity_type: 'memory', entity_id: memoryId,
  });
  assert.ok(!(await runtime.stories.get(runtime.ownerId, story.id)).state.world.memories.some((item) => item.id === memoryId));
  prompt = await requestNextTurn(16, '回忆海棠档案');
  assert.equal(prompt.includes(memoryId), false, 'deleted archive memories stay absent from the next request');
});
