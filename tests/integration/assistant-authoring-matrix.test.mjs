import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createRuntime } from '../../server.mjs';

test('assistant authoring matrix previews then explicitly applies reversible entries with persistent readback', { timeout: 30_000 }, async (t) => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'chuanshu-assistant-authoring-matrix-'));
  const providerRequests = [];
  const proposalByPrompt = new Map();
  const fixtureServer = createServer(async (request, response) => {
    let rawBody = '';
    for await (const chunk of request) rawBody += chunk;
    const requestBody = JSON.parse(rawBody);
    providerRequests.push(requestBody);
    const hasToolResult = requestBody.messages?.some((message) => message.role === 'tool');
    let responseBody;
    if (hasToolResult) {
      responseBody = {
        model: 'synthetic-assistant-authoring-matrix',
        choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: JSON.stringify({ reply: '我已完成本地校验并准备了差异，请查看预览后确认。', actions: [] }) } }],
        usage: { prompt_tokens: 12, completion_tokens: 12, total_tokens: 24 },
      };
    } else {
      const latestUser = [...(requestBody.messages || [])].reverse().find((message) => message.role === 'user');
      const item = proposalByPrompt.get(String(latestUser?.content || ''));
      if (!item) {
        response.writeHead(400, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ error: { message: 'Unknown synthetic assistant matrix prompt.' } }));
        return;
      }
      responseBody = {
        model: 'synthetic-assistant-authoring-matrix',
        choices: [{ finish_reason: 'tool_calls', message: { role: 'assistant', content: null, tool_calls: [{
          id: `matrix-tool-${item.messageId}`, type: 'function',
          function: { name: 'propose_archive_change', arguments: JSON.stringify({ summary: item.summary, command: item.command }) },
        }] } }],
        usage: { prompt_tokens: 8, completion_tokens: 5, total_tokens: 13 },
      };
    }
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify(responseBody));
  });
  fixtureServer.listen(0, '127.0.0.1');
  await new Promise((resolve, reject) => {
    fixtureServer.once('listening', resolve);
    fixtureServer.once('error', reject);
  });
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
    fixtureServer.closeAllConnections();
    await new Promise((resolve) => fixtureServer.close(() => resolve())).catch(() => {});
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

  const workspace = await runtime.library.createWorkspace(runtime.ownerId, { name: '助手作者矩阵隔离工作区' });
  const imported = await runtime.documents.importText(runtime.ownerId, workspace.id, {
    title: '助手作者矩阵合成原文', source: 'synthetic-fixture', text: '第一章\n林遥在两间相邻的房间之间查看档案。',
  });
  let story = await runtime.stories.create(runtime.ownerId, {
    workspace_id: workspace.id, document_id: imported.document.id, start_chapter_index: 0,
    world: {
      location: { locationId: 'room-a', path: ['房间甲'] },
      locationRegistry: [{ id: 'room-a', name: '房间甲' }, { id: 'room-b', name: '房间乙' }],
      spatialLinks: [], skills: [], schedules: [], messages: [], records: [], events: {},
      player: { behavior: '原有玩家状态' }, timeNote: '原有世界时间说明',
    },
  });

  const connection = await runtime.connections.save(runtime.ownerId, {
    name: 'assistant-authoring-matrix-local-fixture', provider: 'openai-compatible',
    base_url: `http://127.0.0.1:${fixtureServer.address().port}/v1`,
    chat_model: 'synthetic-assistant-authoring-matrix', api_key: 'local-only-test-key',
  });
  await runtime.connections.setActive(runtime.ownerId, connection.id);

  async function runAssistantProposal(item) {
    const content = `assistant-matrix:${item.messageId}`;
    proposalByPrompt.set(content, item);
    const priorRequestCount = providerRequests.length;
    const queued = await call(`/api/v1/stories/${encodeURIComponent(story.id)}/assistant-messages`, {
      method: 'POST', body: { content, base_revision: story.revision, request_id: `assistant-matrix-turn-${item.messageId}` },
    });
    assert.equal(queued.response.status, 202, JSON.stringify(queued.payload));
    runtime.queue.wake();
    let job;
    for (let attempt = 0; attempt < 160; attempt += 1) {
      job = await runtime.jobs.get(runtime.ownerId, queued.payload.job_id);
      if (['ready', 'failed', 'cancelled'].includes(job.status)) break;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    assert.equal(job?.status, 'ready', JSON.stringify(job?.error));
    assert.equal(providerRequests.length, priorRequestCount + 2, 'the local fixture sees one tool-call round and one final-reply round');
    assert.ok(providerRequests[priorRequestCount].tools?.some((tool) => tool.function?.name === 'propose_archive_change'));
    const toolResult = providerRequests[priorRequestCount + 1].messages.find((message) => message.role === 'tool');
    assert.match(toolResult?.content || '', /confirmation_required/);

    story = await runtime.stories.get(runtime.ownerId, story.id);
    const reply = story.state.world.messages.find((message) => message.type === 'assistant_response' && message.metadata?.assistant_turn_id === queued.payload.request_id);
    assert.ok(reply, 'the actual queued assistant execution persists its response');
    assert.equal(reply.metadata.protocol_version, 'story_assistant_tools_v5');
    assert.equal(reply.metadata.actions.length, 1);
    assert.equal(reply.metadata.actions[0].type, 'authoring_commands');
    assert.deepEqual(reply.metadata.actions[0].commands, [item.command]);
    assert.equal(job.result.message_id, reply.id);

    const operations = await call(`/api/v1/stories/${encodeURIComponent(story.id)}/assistant-messages/${encodeURIComponent(reply.id)}/operations`);
    assert.equal(operations.response.status, 200, JSON.stringify(operations.payload));
    assert.equal(operations.payload.operations.length, 1);
    assert.equal(operations.payload.operations[0].tool_name, 'propose_archive_change');
    assert.equal(operations.payload.operations[0].status, 'completed');
    assert.deepEqual(operations.payload.operations[0].receipt.proposed_action, reply.metadata.actions[0]);
    assert.equal(operations.payload.operations[0].receipt.preview.changes.length, 1);
    return { requestId: `assistant:${story.id}:${reply.id}:0`, reply };
  }

  async function preview({ requestId, command }) {
    const beforePreview = await runtime.stories.get(runtime.ownerId, story.id);
    const result = await call(`/api/v1/stories/${encodeURIComponent(story.id)}/commands`, {
      method: 'POST', body: {
        request_id: requestId, base_revision: beforePreview.revision, commands: [command], dry_run: true,
      },
    });
    assert.equal(result.response.status, 200, JSON.stringify(result.payload));
    assert.equal(result.payload.dry_run, true);
    assert.equal(result.payload.frozen.revision, beforePreview.revision);
    assert.equal(result.payload.changes.length, 1);
    return { ...result.payload, baseRevision: beforePreview.revision };
  }

  const writableCases = [
    {
      label: 'skill', messageId: 'matrix-skill', summary: '新增核对档案技能',
      command: { id: 'create-matrix-skill', op: 'create', entity_type: 'skill', entity_id: 'matrix-skill', patch: { name: '核对档案', description: '只记录已核实线索。', enabled: true } },
      assertPreview: (change) => assert.equal(change.after.name, '核对档案'),
      assertReadback: (world) => assert.equal(world.skills.find((item) => item.id === 'matrix-skill')?.description, '只记录已核实线索。'),
    },
    {
      label: 'schedule', messageId: 'matrix-schedule', summary: '新增午间查阅日程',
      command: { id: 'create-matrix-schedule', op: 'create', entity_type: 'schedule', entity_id: 'matrix-schedule', patch: { name: '午间查阅', enabled: true, days: [1], timeRange: { start: '12:00', end: '13:00' }, destination: { locationId: 'room-a' }, expectedBehavior: '查阅档案' } },
      assertPreview: (change) => assert.equal(change.after.destination.locationId, 'room-a'),
      assertReadback: (world) => assert.equal(world.schedules.find((item) => item.id === 'matrix-schedule')?.expectedBehavior, '查阅档案'),
    },
    {
      label: 'author message', messageId: 'matrix-message-proposal', summary: '新增档案室作者消息',
      command: { id: 'create-matrix-message', op: 'create', entity_type: 'message', entity_id: 'matrix-author-message', patch: { role: 'assistant', content: '档案室开放至傍晚。' } },
      assertPreview: (change) => assert.equal(change.after.content, '档案室开放至傍晚。'),
      assertReadback: (world) => assert.equal(world.messages.find((item) => item.id === 'matrix-author-message')?.type, 'author_message'),
    },
    {
      label: 'location', messageId: 'matrix-location', summary: '新增档案侧室地点',
      command: { id: 'create-matrix-location', op: 'create', entity_type: 'location', entity_id: 'matrix-location', patch: { parentId: 'room-a', name: '档案侧室', aliases: ['侧室'] } },
      assertPreview: (change) => assert.deepEqual(change.after.path, ['房间甲', '档案侧室']),
      assertReadback: (world) => assert.deepEqual(world.locationRegistry.find((item) => item.id === 'matrix-location')?.path, ['房间甲', '档案侧室']),
    },
    {
      label: 'spatial link', messageId: 'matrix-spatial-link', summary: '新增房间之间的空间链接',
      command: { id: 'create-matrix-spatial-link', op: 'create', entity_type: 'spatial_link', entity_id: 'matrix-spatial-link', patch: { aId: 'room-a', bId: 'room-b', travelMinutes: 4, allowsSight: false } },
      assertPreview: (change) => assert.equal(change.after.travelMinutes, 4),
      assertReadback: (world) => assert.equal(world.spatialLinks.find((item) => item.id === 'matrix-spatial-link')?.allowsSight, false),
    },
  ];

  for (const item of writableCases) {
    await t.test(`${item.label}: dry-run stays preview-only, explicit assistant apply persists a receipt`, async () => {
      const { requestId, reply } = await runAssistantProposal(item);
      const dryRun = await preview({ requestId, command: item.command });
      item.assertPreview(dryRun.changes[0]);
      const beforeApply = await runtime.stories.get(runtime.ownerId, story.id);
      assert.equal(beforeApply.revision, dryRun.baseRevision, `${item.label} dry-run leaves revision unchanged`);

      const applied = await call(`/api/v1/stories/${encodeURIComponent(story.id)}/assistant-messages/${encodeURIComponent(reply.id)}/actions/0`, { method: 'POST', body: {} });
      assert.equal(applied.response.status, 200, JSON.stringify(applied.payload));
      assert.equal(applied.payload.applied, true);
      assert.equal(applied.payload.receipt.undoable, true);
      assert.ok(applied.payload.receipt.revision_id);

      const readback = await runtime.stories.get(runtime.ownerId, story.id);
      assert.equal(readback.revision, applied.payload.story.revision);
      item.assertReadback(readback.state.world);
      assert.ok(readback.state.world.messages.some((message) => message.assistant_action_id === requestId), 'assistant apply marker is persisted with the story revision');
      story = readback;

      const receipt = await call(`/api/v1/stories/${encodeURIComponent(story.id)}/commands/${encodeURIComponent(requestId)}`);
      assert.equal(receipt.response.status, 200, JSON.stringify(receipt.payload));
      assert.equal(receipt.payload.status, 'applied');
      assert.equal(receipt.payload.undoable, true);
      assert.equal(receipt.payload.changes[0].entity_type, item.command.entity_type);
      assert.ok(await runtime.db.get('SELECT revision_id FROM authoring_command_receipts WHERE owner_id=? AND story_id=? AND request_id=?', [runtime.ownerId, story.id, requestId]), 'receipt is durable in the authoring receipt table');
    });
  }

  const highImpactCases = [
    {
      label: 'event', messageId: 'matrix-preview-event', summary: '提出新增重大事件',
      command: { id: 'create-preview-event', op: 'create', entity_type: 'event', entity_id: 'matrix-preview-event', patch: { title: '仅预览的重大事件' } },
      assertUnchanged: (world) => assert.equal(world.events['matrix-preview-event'], undefined),
    },
    {
      label: 'world profile', messageId: 'matrix-preview-world', summary: '提出修改世界资料',
      command: { id: 'update-preview-world', op: 'update', entity_type: 'world_profile', entity_id: 'world', patch: { timeNote: '不应自动写入的世界时间说明' } },
      assertUnchanged: (world, original) => assert.equal(world.timeNote, original.timeNote),
    },
    {
      label: 'player profile', messageId: 'matrix-preview-player', summary: '提出修改玩家资料',
      command: { id: 'update-preview-player', op: 'update', entity_type: 'player_profile', entity_id: 'player', patch: { behavior: '不应自动写入的玩家行为' } },
      assertUnchanged: (world, original) => assert.equal(world.player.behavior, original.player.behavior),
    },
  ];

  for (const item of highImpactCases) {
    await t.test(`${item.label}: assistant command remains preview-only`, async () => {
      const before = await runtime.stories.get(runtime.ownerId, story.id);
      const { requestId, reply } = await runAssistantProposal(item);
      const dryRun = await preview({ requestId, command: item.command });
      assert.equal(dryRun.changes[0].entity_type, item.command.entity_type);
      const previewReadback = await runtime.stories.get(runtime.ownerId, story.id);
      assert.equal(previewReadback.revision, dryRun.baseRevision);
      item.assertUnchanged(previewReadback.state.world, before.state.world);

      const apply = await call(`/api/v1/stories/${encodeURIComponent(story.id)}/assistant-messages/${encodeURIComponent(reply.id)}/actions/0`, { method: 'POST', body: {} });
      assert.equal(apply.response.status, 409, JSON.stringify(apply.payload));
      assert.equal(apply.payload.error.code, 'authoring_preview_only');
      const afterRejectedApply = await runtime.stories.get(runtime.ownerId, story.id);
      assert.equal(afterRejectedApply.revision, dryRun.baseRevision);
      item.assertUnchanged(afterRejectedApply.state.world, before.state.world);
      assert.equal(await runtime.db.get('SELECT request_id FROM authoring_command_receipts WHERE owner_id=? AND story_id=? AND request_id=?', [runtime.ownerId, story.id, requestId]), null, 'preview-only action creates no persistent apply receipt');
    });
  }
});
