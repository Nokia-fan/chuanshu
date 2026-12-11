import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createRuntime } from '../../server.mjs';

test('story assistant edits one fixed character field with preview, CAS, durable receipt, and undo', { timeout: 30_000 }, async (t) => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'chuanshu-assistant-fixed-edit-'));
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

  const workspace = await runtime.library.createWorkspace(runtime.ownerId, { name: '固定角色助手编辑隔离夹具' });
  const imported = await runtime.documents.importText(runtime.ownerId, workspace.id, {
    title: '固定角色助手编辑原文', source: 'synthetic-fixture', text: '第一章\n阿青住在旧城，喜欢仔细检查线索。',
  });
  const seedStory = await runtime.stories.create(runtime.ownerId, {
    workspace_id: workspace.id, document_id: imported.document.id, start_chapter_index: 0,
    characters: [{
      id: 'character-aqing',
      fixed: { name: '阿青', gender: '女', role: '旅人', description: '细心观察线索。', background: '来自旧城。' },
      temporary: { behavior: '查看车票', expression: '专注', psychology: '寻找线索' },
      variable: { relationship: { affection: 0, trust: 0, familiarity: 0 } }, extra: {},
    }],
  });

  async function persistAction(messageId, field, value) {
    const story = await runtime.stories.get(runtime.ownerId, seedStory.id);
    return runtime.stories.appendAssistantMessages(runtime.ownerId, story.id, {
      base_revision: story.revision,
      messages: [{
        id: messageId, role: 'assistant', type: 'assistant_response',
        content: '我准备修改指定角色的一项固定资料。', timestamp: new Date().toISOString(),
        metadata: {
          mode: 'archive_assistant', unified_story: true, story_id: story.id,
          story_revision: story.revision, apply_revision: story.revision + 1,
          actions_stale: false, applied_actions: [],
          actions: [{
            type: 'edit_character', summary: `修改阿青的${field}`, character_id: 'character-aqing',
            patch: { fixed: { [field]: value } },
          }],
        },
      }],
    });
  }

  const longBackground = `通用来历与重要关系。${'稳定身份信息。'.repeat(2500)}`;
  const response = await persistAction('assistant-fixed-edit-response', 'background', longBackground);
  const actionId = `assistant:${seedStory.id}:assistant-fixed-edit-response:0`;
  const preview = await call(`/api/v1/stories/${encodeURIComponent(seedStory.id)}/assistant-messages/assistant-fixed-edit-response/actions/0/preview`, { method: 'POST', body: {} });
  assert.equal(preview.response.status, 200, JSON.stringify(preview.payload));
  assert.equal(preview.payload.base_revision, response.revision);
  assert.deepEqual(preview.payload.changes.map(({ path, before, after }) => ({ path, before, after })), [{
    path: 'fixed.background', before: '来自旧城。', after: longBackground,
  }]);
  assert.equal(await runtime.db.get('SELECT request_id FROM authoring_command_receipts WHERE owner_id=? AND story_id=? AND request_id=?', [runtime.ownerId, seedStory.id, actionId]), null, 'preview does not write a receipt');

  const [applied, replay] = await Promise.all([
    call(`/api/v1/stories/${encodeURIComponent(seedStory.id)}/assistant-messages/assistant-fixed-edit-response/actions/0`, { method: 'POST', body: {} }),
    call(`/api/v1/stories/${encodeURIComponent(seedStory.id)}/assistant-messages/assistant-fixed-edit-response/actions/0`, { method: 'POST', body: {} }),
  ]);
  assert.equal(applied.response.status, 200, JSON.stringify(applied.payload));
  assert.equal(replay.response.status, 200, JSON.stringify(replay.payload));
  const currentAfterConcurrentConfirmation = await runtime.stories.get(runtime.ownerId, seedStory.id);
  assert.equal(currentAfterConcurrentConfirmation.revision, response.revision + 1, `concurrent duplicate confirmation commits exactly one revision; current=${currentAfterConcurrentConfirmation.revision}, base=${response.revision}`);
  assert.equal(applied.payload.story.revision, currentAfterConcurrentConfirmation.revision, `first confirmation returns the committed revision; applied=${applied.payload.story.revision}, current=${currentAfterConcurrentConfirmation.revision}`);
  assert.equal(replay.payload.story.revision, currentAfterConcurrentConfirmation.revision, `duplicate confirmation returns the current committed snapshot; replay=${replay.payload.story.revision}, current=${currentAfterConcurrentConfirmation.revision}`);
  const edited = applied.payload.story.state.world.characters.find((character) => character.id === 'character-aqing');
  assert.equal(edited.fixed.background, longBackground);
  assert.equal(edited.extra.chuanshu.field_locks['fixed.background'].locked, true, 'assistant-confirmed fixed edits use StoryService user field locks');
  assert.ok(applied.payload.story.state.world.messages.some((message) => message.assistant_action_id === actionId));
  assert.equal((await runtime.db.get('SELECT COUNT(*) AS count FROM authoring_command_receipts WHERE owner_id=? AND story_id=? AND request_id=?', [runtime.ownerId, seedStory.id, actionId])).count, 1);

  const receipt = await call(`/api/v1/stories/${encodeURIComponent(seedStory.id)}/commands/${encodeURIComponent(actionId)}`);
  assert.equal(receipt.response.status, 200, JSON.stringify(receipt.payload));
  assert.equal(receipt.payload.status, 'applied');
  assert.equal(receipt.payload.undoable, true);
  const receiptFieldChange = receipt.payload.changes.find((change) => change.path.endsWith('fixed.background'));
  assert.deepEqual({ path: receiptFieldChange?.path, before: receiptFieldChange?.before, after: receiptFieldChange?.after }, {
    path: 'world.characters.[0].fixed.background', before: '来自旧城。', after: longBackground,
  });

  const undone = await call(`/api/v1/stories/${encodeURIComponent(seedStory.id)}/commands/${encodeURIComponent(actionId)}/undo`, { method: 'POST' });
  assert.equal(undone.response.status, 200, JSON.stringify(undone.payload));
  const restored = undone.payload.story.state.world.characters.find((character) => character.id === 'character-aqing');
  assert.equal(restored.fixed.background, '来自旧城。');
  assert.equal(restored.extra?.chuanshu?.field_locks?.['fixed.background'], undefined);
  assert.equal((await call(`/api/v1/stories/${encodeURIComponent(seedStory.id)}/commands/${encodeURIComponent(actionId)}`)).payload.status, 'undone');
  const afterUndoReplay = await call(`/api/v1/stories/${encodeURIComponent(seedStory.id)}/assistant-messages/assistant-fixed-edit-response/actions/0`, { method: 'POST', body: {} });
  assert.equal(afterUndoReplay.response.status, 200, JSON.stringify(afterUndoReplay.payload));
  assert.equal(afterUndoReplay.payload.applied, false, 'a durable undone proposal is not applied again');

  const staleMessage = await persistAction('assistant-fixed-edit-stale-response', 'description', '新的角色简介。');
  const staleActionId = `assistant:${seedStory.id}:assistant-fixed-edit-stale-response:0`;
  const concurrentEdit = await call(`/api/v1/stories/${encodeURIComponent(seedStory.id)}/edits`, {
    method: 'POST', body: { base_revision: staleMessage.revision, target: 'character', character_id: 'character-aqing', patch: { fixed: { role: '用户并发修改' } } },
  });
  assert.equal(concurrentEdit.response.status, 200, JSON.stringify(concurrentEdit.payload));
  const stalePreview = await call(`/api/v1/stories/${encodeURIComponent(seedStory.id)}/assistant-messages/assistant-fixed-edit-stale-response/actions/0/preview`, { method: 'POST', body: {} });
  assert.equal(stalePreview.response.status, 409);
  assert.equal(stalePreview.payload.error.code, 'archive_action_stale');
  const staleApply = await call(`/api/v1/stories/${encodeURIComponent(seedStory.id)}/assistant-messages/assistant-fixed-edit-stale-response/actions/0`, { method: 'POST', body: {} });
  assert.equal(staleApply.response.status, 409);
  assert.equal(staleApply.payload.error.code, 'archive_action_stale');
  assert.equal(await runtime.db.get('SELECT request_id FROM authoring_command_receipts WHERE owner_id=? AND story_id=? AND request_id=?', [runtime.ownerId, seedStory.id, staleActionId]), null, 'stale action leaves no mutation receipt');
  assert.equal((await runtime.stories.get(runtime.ownerId, seedStory.id)).state.world.characters[0].fixed.description, '细心观察线索。');
});
