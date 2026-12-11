import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createRuntime } from '../../server.mjs';

test('story assistant previews referenced-character removal, applies it with a receipt, and restores it on undo', { timeout: 30_000 }, async (t) => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'chuanshu-assistant-remove-character-'));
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

  const workspace = await runtime.library.createWorkspace(runtime.ownerId, { name: '角色移出演收档' });
  const imported = await runtime.documents.importText(runtime.ownerId, workspace.id, {
    title: '角色移出演原文', source: 'synthetic-fixture', text: '第一章\n阿青是旧城的旅人。',
  });
  const created = await runtime.stories.create(runtime.ownerId, {
    workspace_id: workspace.id, document_id: imported.document.id, start_chapter_index: 0,
    characters: [{
      id: 'character-aqing',
      fixed: { name: '阿青', gender: '女', role: '旅人', description: '细心观察。', background: '来自旧城。' },
      temporary: {}, variable: { relationship: { affection: 0, trust: 0, familiarity: 0 } }, extra: {},
    }],
  });
  const bound = await runtime.stories.edit(runtime.ownerId, created.id, {
    base_revision: created.revision, target: 'player_binding', patch: { character_id: 'character-aqing' },
  });
  const referenced = await runtime.stories.edit(runtime.ownerId, created.id, {
    base_revision: bound.revision, target: 'world',
    patch: { schedules: [{ id: 'aqing-routine', name: '阿青日程', enabled: true, targetCharacterIds: ['character-aqing'] }] },
  });

  async function proposeRemoval(messageId) {
    const story = await runtime.stories.get(runtime.ownerId, created.id);
    return runtime.stories.appendAssistantMessages(runtime.ownerId, story.id, {
      base_revision: story.revision,
      messages: [{
        id: messageId, role: 'assistant', type: 'assistant_response',
        content: '我会检查引用并准备移出当前存档。', timestamp: new Date().toISOString(),
        metadata: {
          mode: 'archive_assistant', unified_story: true, story_id: story.id,
          story_revision: story.revision, apply_revision: story.revision + 1,
          actions_stale: false, applied_actions: [],
          actions: [{ type: 'remove_character', summary: '从当前存档移出阿青', character_id: 'character-aqing' }],
        },
      }],
    });
  }

  await proposeRemoval('assistant-remove-referenced');
  const blockedPreview = await call(`/api/v1/stories/${encodeURIComponent(created.id)}/assistant-messages/assistant-remove-referenced/actions/0/preview`, { method: 'POST', body: {} });
  assert.equal(blockedPreview.response.status, 200, JSON.stringify(blockedPreview.payload));
  assert.equal(blockedPreview.payload.can_apply, false);
  assert.deepEqual(blockedPreview.payload.blocking_references.map((item) => item.path), ['world.schedules[0].targetCharacterIds']);
  assert.ok(blockedPreview.payload.changes.some((item) => item.path === 'world.player.character_id' && item.before === 'character-aqing' && item.after === null));
  const blockedApply = await call(`/api/v1/stories/${encodeURIComponent(created.id)}/assistant-messages/assistant-remove-referenced/actions/0`, { method: 'POST', body: {} });
  assert.equal(blockedApply.response.status, 409);
  assert.equal(blockedApply.payload.error.code, 'character_referenced');
  assert.equal(await runtime.db.get('SELECT request_id FROM authoring_command_receipts WHERE owner_id=? AND story_id=? AND request_id=?', [runtime.ownerId, created.id, `assistant:${created.id}:assistant-remove-referenced:0`]), null);
  const stillPresent = await runtime.stories.get(runtime.ownerId, created.id);
  assert.ok(stillPresent.state.world.characters.some((character) => character.id === 'character-aqing'));
  assert.equal(stillPresent.state.world.player.character_id, 'character-aqing');

  const repaired = await runtime.stories.edit(runtime.ownerId, created.id, {
    base_revision: stillPresent.revision, target: 'world', patch: { schedules: [] },
  });
  await proposeRemoval('assistant-remove-safe');
  const preview = await call(`/api/v1/stories/${encodeURIComponent(created.id)}/assistant-messages/assistant-remove-safe/actions/0/preview`, { method: 'POST', body: {} });
  assert.equal(preview.response.status, 200, JSON.stringify(preview.payload));
  assert.equal(preview.payload.base_revision, repaired.revision + 1);
  assert.equal(preview.payload.can_apply, true);
  assert.deepEqual(preview.payload.blocking_references, []);

  const applied = await call(`/api/v1/stories/${encodeURIComponent(created.id)}/assistant-messages/assistant-remove-safe/actions/0`, { method: 'POST', body: {} });
  assert.equal(applied.response.status, 200, JSON.stringify(applied.payload));
  assert.equal(applied.payload.applied, true);
  assert.ok(!applied.payload.story.state.world.characters.some((character) => character.id === 'character-aqing'));
  assert.equal(applied.payload.story.state.world.player.character_id, null);
  assert.ok(applied.payload.story.state.world.messages.some((message) => message.assistant_action_id === `assistant:${created.id}:assistant-remove-safe:0`));
  const receipt = await call(`/api/v1/stories/${encodeURIComponent(created.id)}/commands/${encodeURIComponent(`assistant:${created.id}:assistant-remove-safe:0`)}`);
  assert.equal(receipt.response.status, 200, JSON.stringify(receipt.payload));
  assert.equal(receipt.payload.status, 'applied');
  assert.equal(receipt.payload.undoable, true);
  assert.ok(receipt.payload.changes.some((change) => change.path === 'world.characters' && change.before?.some((character) => character.id === 'character-aqing') && Array.isArray(change.after) && change.after.length === 0));

  const undone = await call(`/api/v1/stories/${encodeURIComponent(created.id)}/commands/${encodeURIComponent(`assistant:${created.id}:assistant-remove-safe:0`)}/undo`, { method: 'POST' });
  assert.equal(undone.response.status, 200, JSON.stringify(undone.payload));
  const restored = undone.payload.story.state.world.characters.find((character) => character.id === 'character-aqing');
  assert.equal(restored.fixed.name, '阿青');
  assert.equal(undone.payload.story.state.world.player.character_id, 'character-aqing');
  assert.equal((await call(`/api/v1/stories/${encodeURIComponent(created.id)}/commands/${encodeURIComponent(`assistant:${created.id}:assistant-remove-safe:0`)}`)).payload.status, 'undone');
});
