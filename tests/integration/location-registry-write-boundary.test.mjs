import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createRuntime } from '../../server.mjs';

test('story creation and world edits persist canonical location trees and references atomically', async (t) => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'chuanshu-location-write-'));
  const runtime = await createRuntime({
    host: '127.0.0.1', port: 0, dataDir,
    databasePath: path.join(dataDir, 'chuanshu.sqlite'),
    blobDir: path.join(dataDir, 'blobs'), tempDir: path.join(dataDir, 'tmp'),
    secretKeyPath: path.join(dataDir, 'secret.key'),
    publicOrigin: '', trustedProxy: false, secureCookies: false,
    maxJsonBytes: 4 * 1024 * 1024, maxDocumentBytes: 8 * 1024 * 1024,
    maxBundleBytes: 1024 * 1024, maxUrlRedirects: 2, urlTimeoutMs: 3000,
  });
  runtime.server.listen(0, '127.0.0.1');
  await new Promise((resolve, reject) => {
    runtime.server.once('listening', resolve);
    runtime.server.once('error', reject);
  });
  const base = `http://127.0.0.1:${runtime.server.address().port}`;
  t.after(async () => {
    await new Promise((resolve) => runtime.server.close(() => resolve())).catch(() => {});
    await runtime.db.checkpoint().catch(() => {});
    await runtime.db.close().catch(() => {});
    await rm(dataDir, { recursive: true, force: true });
  });

  async function call(route, { method = 'GET', body } = {}) {
    const response = await fetch(`${base}${route}`, {
      method,
      headers: { origin: base, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { response, payload: await response.json().catch(() => null) };
  }

  const workspace = await call('/api/v1/workspaces', { method: 'POST', body: { name: '地点规范化隔离工作区' } });
  assert.equal(workspace.response.status, 201, JSON.stringify(workspace.payload));
  const imported = await call('/api/v1/documents/imports', {
    method: 'POST', body: {
      workspace_id: workspace.payload.id,
      title: '地点规范化合成原文',
      source: 'test-fixture',
      text: '第1章\n同伴走进藏书室。',
    },
  });
  assert.equal(imported.response.status, 201, JSON.stringify(imported.payload));

  const legacyText = '南院 / 图书馆、旧址';
  const created = await call('/api/v1/stories', {
    method: 'POST',
    body: {
      workspace_id: workspace.payload.id,
      document_id: imported.payload.document.id,
      start_chapter_index: 0,
      world: {
        location: { locationId: 'room', path: ['旧路径'] },
        locationRegistry: [
          { id: 'region', name: '云州', path: ['旧路径 / 保留原文'] },
          { id: 'school', parentId: 'region', name: '青山书院', path: ['错误', '层级'] },
          { id: 'floor', parentId: 'school', name: '东楼三层' },
          { id: 'room', parentId: 'floor', name: '藏书室' },
          legacyText,
        ],
      },
      characters: [{
        id: 'companion',
        fixed: { name: '同伴', role: '同行者' },
        temporary: { behavior: '安静阅读', location: { locationId: 'room', path: ['错误位置'] } },
        variable: {},
        location: { locationId: 'room', path: ['另一处错误位置'] },
      }],
    },
  });
  assert.equal(created.response.status, 201, JSON.stringify(created.payload));
  const storyId = created.payload.id;
  const roomPath = ['云州', '青山书院', '东楼三层', '藏书室'];
  assert.deepEqual(created.payload.state.world.locationRegistry.slice(0, 4).map((entry) => entry.path), [
    ['云州'],
    ['云州', '青山书院'],
    ['云州', '青山书院', '东楼三层'],
    roomPath,
  ]);
  assert.deepEqual(created.payload.state.world.location.path, roomPath);
  assert.equal(created.payload.state.world.location.locationId, 'room');
  assert.deepEqual(created.payload.state.world.player.location, created.payload.state.world.location);
  assert.deepEqual(created.payload.state.world.characters[0].location, created.payload.state.world.location);
  assert.deepEqual(created.payload.state.world.characters[0].temporary.location, created.payload.state.world.location);
  assert.deepEqual(created.payload.state.world.locationRegistry[4].path, [legacyText]);
  assert.equal(created.payload.state.world.locationRegistry[4].legacyText, legacyText);
  assert.equal(created.payload.state.world.locationRegistry[4].detailStatus, 'needs_review');

  const addPathReferences = await call(`/api/v1/stories/${encodeURIComponent(storyId)}/edits`, {
    method: 'POST',
    body: {
      base_revision: created.payload.revision,
      target: 'world',
      patch: {
        schedules: [{ id: 'visit-room', name: '访问藏书室', destination: { path: roomPath } }],
        events: { 'event-room': { id: 'event-room', location: { path: roomPath.join(' > ') } } },
      },
    },
  });
  assert.equal(addPathReferences.response.status, 200, JSON.stringify(addPathReferences.payload));

  const editedRegistry = [
    { id: 'region', name: '新云州', path: ['不采用的旧路径'] },
    { id: 'school', parentId: 'region', name: '青山书院', path: ['旧层级'] },
    { id: 'floor', parentId: 'school', name: '东楼三层' },
    { id: 'room', parentId: 'floor', name: '藏书室' },
    legacyText,
  ];
  const renamed = await call(`/api/v1/stories/${encodeURIComponent(storyId)}/edits`, {
    method: 'POST',
    body: { base_revision: addPathReferences.payload.revision, target: 'world', patch: { locationRegistry: editedRegistry } },
  });
  assert.equal(renamed.response.status, 200, JSON.stringify(renamed.payload));
  const renamedPath = ['新云州', '青山书院', '东楼三层', '藏书室'];
  assert.deepEqual(renamed.payload.state.world.locationRegistry[3].path, renamedPath);
  assert.deepEqual(renamed.payload.state.world.location.path, renamedPath);
  assert.deepEqual(renamed.payload.state.world.player.location, renamed.payload.state.world.location);
  assert.deepEqual(renamed.payload.state.world.characters[0].location, renamed.payload.state.world.location);
  assert.deepEqual(renamed.payload.state.world.characters[0].temporary.location, renamed.payload.state.world.location);
  assert.deepEqual(renamed.payload.state.world.schedules[0].destination.path, renamedPath);
  assert.equal(renamed.payload.state.world.events['event-room'].location.path, renamedPath.join(' > '));

  const samePathReplacement = editedRegistry.map((entry) => entry?.id === 'room' ? { ...entry, id: 'replacement-room' } : entry);
  const rejectedIdentityReplacement = await call(`/api/v1/stories/${encodeURIComponent(storyId)}/edits`, {
    method: 'POST',
    body: { base_revision: renamed.payload.revision, target: 'world', patch: { locationRegistry: samePathReplacement } },
  });
  assert.equal(rejectedIdentityReplacement.response.status, 409, JSON.stringify(rejectedIdentityReplacement.payload));
  assert.equal(rejectedIdentityReplacement.payload.error.code, 'location_referenced');
  assert.ok(rejectedIdentityReplacement.payload.error.details.references.length > 0);

  const selectedLegacy = await call(`/api/v1/stories/${encodeURIComponent(storyId)}/edits`, {
    method: 'POST',
    body: { base_revision: renamed.payload.revision, target: 'world', patch: { location: legacyText } },
  });
  assert.equal(selectedLegacy.response.status, 200, JSON.stringify(selectedLegacy.payload));
  const legacyLocation = selectedLegacy.payload.state.world.location;
  assert.equal(legacyLocation.locationId, selectedLegacy.payload.state.world.locationRegistry[4].id);
  assert.deepEqual(legacyLocation.path, [legacyText]);
  assert.deepEqual(selectedLegacy.payload.state.world.player.location, legacyLocation);
  assert.deepEqual(selectedLegacy.payload.state.world.characters[0].location.path, renamedPath);

  const invalidRegistries = [
    null,
    [{ id: 'duplicate', name: '甲' }, { id: 'duplicate', name: '乙' }],
    [{ id: 'orphan', parentId: 'missing', name: '孤儿' }],
    [{ id: 'cycle-a', parentId: 'cycle-b', name: '甲' }, { id: 'cycle-b', parentId: 'cycle-a', name: '乙' }],
    [{ id: 'self-cycle', parentId: 'self-cycle', name: '自环' }],
  ];
  for (const locationRegistry of invalidRegistries) {
    const rejected = await call(`/api/v1/stories/${encodeURIComponent(storyId)}/edits`, {
      method: 'POST',
      body: { base_revision: selectedLegacy.payload.revision, target: 'world', patch: { locationRegistry } },
    });
    assert.equal(rejected.response.status, 422, JSON.stringify(rejected.payload));
    assert.equal(rejected.payload.error.code, 'location_registry_invalid');
  }

  const duplicateSceneId = await call(`/api/v1/stories/${encodeURIComponent(storyId)}/edits`, {
    method: 'POST',
    body: {
      base_revision: selectedLegacy.payload.revision,
      target: 'world',
      patch: { locationRegistry: [
        { id: 'scene-a', name: '甲地', sceneId: 'shared-scene' },
        { id: 'scene-b', name: '乙地', sceneId: 'shared-scene' },
      ] },
    },
  });
  assert.equal(duplicateSceneId.response.status, 422, JSON.stringify(duplicateSceneId.payload));
  assert.equal(duplicateSceneId.payload.error.code, 'location_scene_id_duplicate');
  assert.equal(duplicateSceneId.payload.error.fieldPath, 'locationRegistry[1].sceneId');

  const duplicateCanonicalPath = await call(`/api/v1/stories/${encodeURIComponent(storyId)}/edits`, {
    method: 'POST',
    body: {
      base_revision: selectedLegacy.payload.revision,
      target: 'world',
      patch: { locationRegistry: [
        { id: 'same-school', name: '同一学校' },
        { id: 'same-room-a', parentId: 'same-school', name: '教室', path: ['旧路径A'] },
        { id: 'same-room-b', parentId: 'same-school', name: '教室', path: ['旧路径B'] },
      ] },
    },
  });
  assert.equal(duplicateCanonicalPath.response.status, 422, JSON.stringify(duplicateCanonicalPath.payload));
  assert.equal(duplicateCanonicalPath.payload.error.code, 'location_path_duplicate');
  assert.equal(duplicateCanonicalPath.payload.error.fieldPath, 'locationRegistry[2].path');

  const afterRejectedWrites = await call(`/api/v1/stories/${encodeURIComponent(storyId)}`);
  assert.equal(afterRejectedWrites.response.status, 200);
  assert.equal(afterRejectedWrites.payload.revision, selectedLegacy.payload.revision);
  assert.deepEqual(afterRejectedWrites.payload.state.world.locationRegistry, selectedLegacy.payload.state.world.locationRegistry);
  assert.deepEqual(afterRejectedWrites.payload.state.world.location, selectedLegacy.payload.state.world.location);

  const withoutRoom = selectedLegacy.payload.state.world.locationRegistry.filter((entry) => entry.id !== 'room');
  const blockedByCharacter = await call(`/api/v1/stories/${encodeURIComponent(storyId)}/edits`, {
    method: 'POST',
    body: { base_revision: afterRejectedWrites.payload.revision, target: 'world', patch: { locationRegistry: withoutRoom } },
  });
  assert.equal(blockedByCharacter.response.status, 409, JSON.stringify(blockedByCharacter.payload));
  assert.equal(blockedByCharacter.payload.error.code, 'location_referenced');
  assert.deepEqual(blockedByCharacter.payload.error.details.references.map((item) => item.path), [
    'world.characters[0].location', 'world.characters[0].temporary.location',
    'world.schedules[0].destination', 'world.events.event-room.location',
  ]);

  const movedCharacter = await call(`/api/v1/stories/${encodeURIComponent(storyId)}/edits`, {
    method: 'POST',
    body: {
      base_revision: afterRejectedWrites.payload.revision,
      target: 'character', character_id: 'companion', patch: { location: { path: [legacyText] } },
    },
  });
  assert.equal(movedCharacter.response.status, 200, JSON.stringify(movedCharacter.payload));
  const scheduleReference = await call(`/api/v1/stories/${encodeURIComponent(storyId)}/edits`, {
    method: 'POST',
    body: {
      base_revision: movedCharacter.payload.revision,
      target: 'world',
      patch: { schedules: [{ id: 'visit-room', name: '访问藏书室', destination: { locationId: 'room' } }] },
    },
  });
  assert.equal(scheduleReference.response.status, 200, JSON.stringify(scheduleReference.payload));
  const blockedBySchedule = await call(`/api/v1/stories/${encodeURIComponent(storyId)}/edits`, {
    method: 'POST',
    body: { base_revision: scheduleReference.payload.revision, target: 'world', patch: { locationRegistry: withoutRoom } },
  });
  assert.equal(blockedBySchedule.response.status, 409, JSON.stringify(blockedBySchedule.payload));
  assert.equal(blockedBySchedule.payload.error.code, 'location_referenced');
  assert.deepEqual(blockedBySchedule.payload.error.details.references.map((item) => item.path), [
    'world.schedules[0].destination', 'world.events.event-room.location',
  ]);
  const repairedAndRemoved = await call(`/api/v1/stories/${encodeURIComponent(storyId)}/edits`, {
    method: 'POST',
    body: {
      base_revision: scheduleReference.payload.revision,
      target: 'world', patch: { locationRegistry: withoutRoom, schedules: [], events: {} },
    },
  });
  assert.equal(repairedAndRemoved.response.status, 200, JSON.stringify(repairedAndRemoved.payload));
  assert.ok(!repairedAndRemoved.payload.state.world.locationRegistry.some((entry) => entry.id === 'room'));
  assert.deepEqual(repairedAndRemoved.payload.state.world.schedules, []);
  assert.deepEqual(repairedAndRemoved.payload.state.world.events, {});
});
