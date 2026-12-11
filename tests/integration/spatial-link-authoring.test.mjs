import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createRuntime } from '../../server.mjs';

test('spatial-link authoring commands preview, apply, persist, undo, and reject invalid links', { timeout: 30_000 }, async (t) => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'chuanshu-assistant-spatial-link-authoring-'));
  const runtime = await createRuntime({
    host: '127.0.0.1', port: 0, dataDir,
    databasePath: path.join(dataDir, 'chuanshu.sqlite'),
    blobDir: path.join(dataDir, 'blobs'), tempDir: path.join(dataDir, 'tmp'),
    secretKeyPath: path.join(dataDir, 'secret.key'),
    publicOrigin: '', trustedProxy: false, secureCookies: false,
    maxJsonBytes: 2 * 1024 * 1024, maxDocumentBytes: 2 * 1024 * 1024,
    maxBundleBytes: 2 * 1024 * 1024, maxUrlRedirects: 1, urlTimeoutMs: 1500,
  });
  t.after(async () => {
    runtime.server.closeAllConnections();
    await new Promise((resolve) => runtime.server.close(() => resolve())).catch(() => {});
    await runtime.db.checkpoint().catch(() => {});
    await runtime.db.close().catch(() => {});
    await rm(dataDir, { recursive: true, force: true });
  });

  const workspace = await runtime.library.createWorkspace(runtime.ownerId, { name: '空间链接命令隔离工作区' });
  const imported = await runtime.documents.importText(runtime.ownerId, workspace.id, {
    title: '空间链接命令隔离原文', source: 'synthetic-fixture', text: '第一章\n角色走进房间。',
  });
  let story = await runtime.stories.create(runtime.ownerId, {
    workspace_id: workspace.id,
    document_id: imported.document.id,
    start_chapter_index: 0,
    world: {
      location: { locationId: 'room-a', path: ['房间甲'] },
      locationRegistry: [
        { id: 'room-a', name: '房间甲' },
        { id: 'room-b', name: '房间乙' },
      ],
      spatialLinks: [],
    },
  });

  const request = (requestId, command, baseRevision = story.revision, dryRun = false) => runtime.archiveCommands.applyCommands(
    runtime.ownerId,
    story.id,
    { request_id: requestId, base_revision: baseRevision, commands: [command], ...(dryRun ? { dry_run: true } : {}) },
  );
  const readback = async () => runtime.stories.get(runtime.ownerId, story.id);
  const linkId = 'room-a-to-room-b';
  const create = {
    id: 'create-room-link', op: 'create', entity_type: 'spatial_link', entity_id: linkId,
    patch: { aId: 'room-a', bId: 'room-b', travelMinutes: 3 },
  };

  const createPreview = await request('spatial-create-preview', create, story.revision, true);
  assert.equal(createPreview.dry_run, true);
  assert.equal(createPreview.changes[0].after.id, linkId);
  assert.equal(createPreview.changes[0].after.travelMinutes, 3);
  assert.equal((await readback()).revision, story.revision, 'dry-run leaves the revision unchanged');
  assert.deepEqual((await readback()).state.world.spatialLinks, []);

  const createApplied = await request('spatial-create-1', create);
  story = createApplied.story;
  assert.equal(createApplied.receipt.undoable, true);
  assert.equal(createApplied.receipt.changes[0].after.doorState, 'unknown');
  assert.equal(createApplied.receipt.changes[0].after.source, 'story');
  let stored = await readback();
  assert.equal(stored.revision, createApplied.story.revision);
  assert.deepEqual(stored.state.world.spatialLinks, [createApplied.receipt.changes[0].after]);
  const createReceipt = await runtime.archiveCommands.getCommandReceipt(runtime.ownerId, story.id, 'spatial-create-1');
  assert.equal(createReceipt.status, 'applied');
  assert.equal(createReceipt.undoable, true);

  const createUndo = await runtime.archiveCommands.undoCommands(runtime.ownerId, story.id, 'spatial-create-1');
  story = createUndo.story;
  assert.deepEqual((await readback()).state.world.spatialLinks, []);
  assert.equal((await runtime.archiveCommands.getCommandReceipt(runtime.ownerId, story.id, 'spatial-create-1')).status, 'undone');

  const createAgain = await request('spatial-create-2', create);
  story = createAgain.story;
  const beforeUpdateRevision = story.revision;
  const update = {
    id: 'update-room-link', op: 'update', entity_type: 'spatial_link', entity_id: linkId,
    patch: { doorState: 'closed', allowsSound: false },
  };
  const updatePreview = await request('spatial-update-1', update, story.revision, true);
  assert.equal(updatePreview.changes[0].before.doorState, 'unknown');
  assert.equal(updatePreview.changes[0].after.doorState, 'closed');
  assert.equal((await readback()).revision, beforeUpdateRevision, 'update preview leaves the revision unchanged');

  const updateApplied = await request('spatial-update-1', update);
  story = updateApplied.story;
  stored = await readback();
  assert.equal(stored.state.world.spatialLinks[0].doorState, 'closed');
  assert.equal(stored.revision, beforeUpdateRevision + 1);
  assert.equal(updateApplied.receipt.undoable, true);
  const updateReceipt = await runtime.archiveCommands.getCommandReceipt(runtime.ownerId, story.id, 'spatial-update-1');
  assert.equal(updateReceipt.status, 'applied');
  assert.equal(updateReceipt.undoable, true);
  await assert.rejects(
    request('spatial-stale-write', { ...update, id: 'stale-update', patch: { doorState: 'open' } }, beforeUpdateRevision),
    (error) => error.code === 'story_revision_conflict',
  );
  assert.equal((await readback()).state.world.spatialLinks[0].doorState, 'closed', 'a stale command does not overwrite the applied link');

  const updateUndo = await runtime.archiveCommands.undoCommands(runtime.ownerId, story.id, 'spatial-update-1');
  story = updateUndo.story;
  stored = await readback();
  assert.equal(stored.state.world.spatialLinks[0].doorState, 'unknown');
  assert.equal(stored.state.world.spatialLinks[0].travelMinutes, 3);
  assert.equal((await runtime.archiveCommands.getCommandReceipt(runtime.ownerId, story.id, 'spatial-update-1')).status, 'undone');

  const deleteCommand = { id: 'delete-room-link', op: 'delete', entity_type: 'spatial_link', entity_id: linkId };
  const deletePreview = await request('spatial-delete-1', deleteCommand, story.revision, true);
  assert.equal(deletePreview.changes[0].before.id, linkId);
  assert.equal(deletePreview.changes[0].after, null);
  assert.equal((await readback()).state.world.spatialLinks.length, 1, 'delete preview does not remove the link');
  const deleteApplied = await request('spatial-delete-1', deleteCommand);
  story = deleteApplied.story;
  assert.equal(deleteApplied.receipt.undoable, true);
  assert.deepEqual((await readback()).state.world.spatialLinks, []);
  const deleteReceipt = await runtime.archiveCommands.getCommandReceipt(runtime.ownerId, story.id, 'spatial-delete-1');
  assert.equal(deleteReceipt.status, 'applied');
  assert.equal(deleteReceipt.undoable, true);
  const deleteUndo = await runtime.archiveCommands.undoCommands(runtime.ownerId, story.id, 'spatial-delete-1');
  story = deleteUndo.story;
  assert.equal((await readback()).state.world.spatialLinks[0].id, linkId);
  assert.equal((await runtime.archiveCommands.getCommandReceipt(runtime.ownerId, story.id, 'spatial-delete-1')).status, 'undone');

  for (const [name, patch, diagnostic] of [
    ['unknown endpoint', { aId: 'room-a', bId: 'missing-room' }, 'UNKNOWN_LOCATION_ID'],
    ['self link', { aId: 'room-a', bId: 'room-a' }, 'SELF_SPATIAL_LINK'],
    ['duplicate endpoint pair', { aId: 'room-b', bId: 'room-a' }, 'DUPLICATE_SPATIAL_LINK'],
  ]) {
    await assert.rejects(
      request(`spatial-invalid-${name}`, {
        id: `invalid-${name}`, op: 'create', entity_type: 'spatial_link', entity_id: `invalid-${name}`, patch,
      }, story.revision, true),
      (error) => error.code === 'spatial_links_invalid'
        && error.details.diagnostics.some((item) => item.code === diagnostic),
      name,
    );
  }
  stored = await readback();
  assert.equal(stored.revision, story.revision, 'invalid dry-runs do not create revisions');
  assert.deepEqual(stored.state.world.spatialLinks.map((link) => link.id), [linkId]);

  const childId = 'room-a-annex';
  const createLocation = {
    id: 'create-room-a-annex', op: 'create', entity_type: 'location', entity_id: childId,
    patch: { parentId: 'room-a', name: '侧室', aliases: ['小书房'] },
  };
  const locationPreview = await request('location-create-preview', createLocation, story.revision, true);
  assert.equal(locationPreview.changes[0].after.id, childId);
  assert.deepEqual(locationPreview.changes[0].after.path, ['房间甲', '侧室']);
  assert.equal((await readback()).revision, story.revision, 'location preview does not write');
  const locationApplied = await request('location-create-1', createLocation);
  story = locationApplied.story;
  assert.equal(locationApplied.receipt.undoable, true);
  assert.ok((await readback()).state.world.locationRegistry.some((location) => location.id === childId));
  await assert.rejects(
    request('location-delete-parent-preview', { id: 'delete-room-a', op: 'delete', entity_type: 'location', entity_id: 'room-a' }, story.revision, true),
    (error) => error.code === 'location_referenced' && error.details.references.some((item) => item.kind === 'location_child'),
    'a parent location cannot be removed while its child remains',
  );

  const renameLocation = { id: 'rename-room-a', op: 'update', entity_type: 'location', entity_id: 'room-a', patch: { name: '改名后的房间甲' } };
  const renamePreview = await request('location-rename-preview', renameLocation, story.revision, true);
  assert.deepEqual(renamePreview.changes[0].after.path, ['改名后的房间甲']);
  assert.equal((await readback()).state.world.location.path[0], '房间甲', 'renaming a location is preview-only until confirmed');
  const renameApplied = await request('location-rename-1', renameLocation);
  story = renameApplied.story;
  assert.equal(renameApplied.receipt.undoable, true);
  stored = await readback();
  assert.equal(stored.state.world.location.path[0], '改名后的房间甲');
  assert.equal(stored.state.world.player.location.path[0], '改名后的房间甲');
  assert.deepEqual(stored.state.world.locationRegistry.find((location) => location.id === childId).path, ['改名后的房间甲', '侧室']);

  await runtime.archiveCommands.undoCommands(runtime.ownerId, story.id, 'location-rename-1');
  stored = await readback();
  assert.equal(stored.state.world.location.path[0], '房间甲', 'undo restores the location path and canonical references');
  assert.deepEqual(stored.state.world.locationRegistry.find((location) => location.id === childId).path, ['房间甲', '侧室']);

  const deleteLocation = { id: 'delete-room-a-annex', op: 'delete', entity_type: 'location', entity_id: childId };
  const deleteLocationPreview = await request('location-delete-preview', deleteLocation, stored.revision, true);
  assert.equal(deleteLocationPreview.changes[0].before.id, childId);
  assert.equal(deleteLocationPreview.changes[0].after, null);
  assert.equal((await readback()).state.world.locationRegistry.some((location) => location.id === childId), true);
  const deleteLocationApplied = await request('location-delete-1', deleteLocation, stored.revision);
  story = deleteLocationApplied.story;
  assert.equal(deleteLocationApplied.receipt.undoable, true);
  assert.equal((await readback()).state.world.locationRegistry.some((location) => location.id === childId), false);
  await runtime.archiveCommands.undoCommands(runtime.ownerId, story.id, 'location-delete-1');
  stored = await readback();
  story = stored;
  assert.equal(stored.state.world.locationRegistry.some((location) => location.id === childId), true);

  await assert.rejects(
    request('location-delete-current-preview', { id: 'delete-current-room', op: 'delete', entity_type: 'location', entity_id: 'room-a' }, stored.revision, true),
    (error) => error.code === 'location_referenced' && error.details.references.some((item) => item.path === 'world.location'),
    'a currently occupied location cannot be removed',
  );
  assert.equal((await readback()).revision, stored.revision, 'invalid location operations do not create revisions');

  const lockedRootId = 'locked-root';
  const lockedChildId = 'locked-child';
  const createLockedRoot = {
    id: 'create-locked-root', op: 'create', entity_type: 'location', entity_id: lockedRootId,
    patch: { name: '锁定区域', lockedFields: ['name'] },
  };
  const lockedRootApplied = await request('location-create-locked-root', createLockedRoot);
  story = lockedRootApplied.story;
  assert.deepEqual(lockedRootApplied.receipt.changes[0].after.lockedFields, ['name'], 'create stores a valid initial lock');

  const createLockedChild = {
    id: 'create-locked-child', op: 'create', entity_type: 'location', entity_id: lockedChildId,
    patch: { parentId: lockedRootId, name: '锁定子地点', lockedFields: ['path'] },
  };
  const lockedChildApplied = await request('location-create-locked-child', createLockedChild);
  story = lockedChildApplied.story;
  assert.deepEqual(lockedChildApplied.receipt.changes[0].after.path, ['锁定区域', '锁定子地点']);

  const directEditBase = await readback();
  const directUnlockAndRename = structuredClone(directEditBase.state.world.locationRegistry);
  const directLockedRoot = directUnlockAndRename.find((location) => location.id === lockedRootId);
  directLockedRoot.name = '通用编辑器绕过锁';
  directLockedRoot.lockedFields = [];
  await assert.rejects(
    runtime.stories.edit(runtime.ownerId, story.id, {
      base_revision: directEditBase.revision,
      target: 'world',
      patch: { locationRegistry: directUnlockAndRename },
    }),
    (error) => error.code === 'location_field_locked' && error.details.conflicts.some((item) => item.entity_id === lockedRootId && item.field === 'name'),
    'the generic world JSON edit cannot unlock and change a location field in one write',
  );
  const directEditAfter = await readback();
  assert.equal(directEditAfter.revision, directEditBase.revision);
  assert.deepEqual(directEditAfter.state.world.locationRegistry, directEditBase.state.world.locationRegistry);

  const updateUnprotectedLocationField = {
    id: 'update-locked-root-status', op: 'update', entity_type: 'location', entity_id: lockedRootId,
    patch: { dynamicStatus: '有灯光' },
  };
  const unprotectedUpdate = await request('location-update-unlocked-field', updateUnprotectedLocationField);
  story = unprotectedUpdate.story;
  let lockedReadback = await readback();
  const lockedRoot = lockedReadback.state.world.locationRegistry.find((location) => location.id === lockedRootId);
  assert.equal(lockedRoot.name, '锁定区域');
  assert.equal(lockedRoot.dynamicStatus, '有灯光');
  assert.deepEqual(lockedRoot.lockedFields, ['name'], 'an unrelated update preserves the existing lock');
  const unlockedFieldUndo = await runtime.archiveCommands.undoCommands(runtime.ownerId, story.id, 'location-update-unlocked-field');
  story = unlockedFieldUndo.story;
  lockedReadback = await readback();
  assert.deepEqual(lockedReadback.state.world.locationRegistry.find((location) => location.id === lockedRootId).lockedFields, ['name'], 'restore preserves unchanged locked fields');

  const assertRejectedWithoutWrite = async (requestId, command, code, checkDetails, dryRun = false) => {
    const before = await readback();
    await assert.rejects(
      request(requestId, command, before.revision, dryRun),
      (error) => error.code === code && (!checkDetails || checkDetails(error)),
      requestId,
    );
    const after = await readback();
    assert.equal(after.revision, before.revision, `${requestId} does not create a revision`);
    assert.deepEqual(after.state.world.locationRegistry, before.state.world.locationRegistry, `${requestId} does not write any location data`);
    return after;
  };

  await assertRejectedWithoutWrite('location-update-locked-name', {
    id: 'update-locked-name', op: 'update', entity_type: 'location', entity_id: lockedRootId,
    patch: { name: '被覆盖的名称' },
  }, 'location_field_locked', (error) => error.details.conflicts.some((item) => item.entity_id === lockedRootId && item.field === 'name'), true);

  await assertRejectedWithoutWrite('location-unlock-and-change-same-command', {
    id: 'unlock-and-change-name', op: 'update', entity_type: 'location', entity_id: lockedRootId,
    patch: { lockedFields: [], name: '同命令绕过锁' },
  }, 'location_field_locked', (error) => error.details.conflicts.some((item) => item.entity_id === lockedRootId && item.field === 'name'));

  const unlockRoot = await request('location-unlock-root-name', {
    id: 'unlock-root-name', op: 'update', entity_type: 'location', entity_id: lockedRootId,
    patch: { lockedFields: [] },
  });
  story = unlockRoot.story;
  const directParentRenameBase = await readback();
  const directParentRename = structuredClone(directParentRenameBase.state.world.locationRegistry);
  directParentRename.find((location) => location.id === lockedRootId).name = '通用编辑器改父地点';
  await assert.rejects(
    runtime.stories.edit(runtime.ownerId, story.id, {
      base_revision: story.revision,
      target: 'world',
      patch: { locationRegistry: directParentRename },
    }),
    (error) => error.code === 'location_field_locked' && error.details.conflicts.some((item) => item.entity_id === lockedChildId && item.field === 'path'),
    'the generic world JSON edit cannot bypass a descendant path lock after a parent rename',
  );
  const directParentRenameAfter = await readback();
  assert.equal(directParentRenameAfter.revision, story.revision);
  assert.deepEqual(directParentRenameAfter.state.world.locationRegistry, directParentRenameBase.state.world.locationRegistry);
  const renameParentWhileChildPathLocked = {
    id: 'rename-locked-root', op: 'update', entity_type: 'location', entity_id: lockedRootId,
    patch: { name: '新区域名' },
  };
  await assertRejectedWithoutWrite('location-rename-protected-descendant-path', renameParentWhileChildPathLocked, 'location_field_locked', (error) => (
    error.details.conflicts.some((item) => item.entity_id === lockedChildId && item.field === 'path')
  ));

  const unlockChildPath = await request('location-unlock-child-path', {
    id: 'unlock-child-path', op: 'update', entity_type: 'location', entity_id: lockedChildId,
    patch: { lockedFields: [] },
  });
  story = unlockChildPath.story;
  const renamedAfterUnlock = await request('location-rename-after-unlock', renameParentWhileChildPathLocked);
  story = renamedAfterUnlock.story;
  lockedReadback = await readback();
  assert.deepEqual(lockedReadback.state.world.locationRegistry.find((location) => location.id === lockedChildId).path, ['新区域名', '锁定子地点']);

  const undoRename = await runtime.archiveCommands.undoCommands(runtime.ownerId, story.id, 'location-rename-after-unlock');
  story = undoRename.story;
  lockedReadback = await readback();
  assert.deepEqual(lockedReadback.state.world.locationRegistry.find((location) => location.id === lockedChildId).path, ['锁定区域', '锁定子地点'], 'server-generated restore replays the exact prior hierarchy');

  await assertRejectedWithoutWrite('location-create-invalid-lock-path', {
    id: 'create-invalid-location-lock', op: 'create', entity_type: 'location', entity_id: 'invalid-lock-location',
    patch: { name: '无效锁路径', lockedFields: ['description.summary'] },
  }, 'location_locked_fields_invalid', (error) => error.details.invalid_fields.includes('description.summary'));

  const lockedDeleteTargetId = 'locked-delete-target';
  const lockedDeleteTarget = await request('location-create-delete-target', {
    id: 'create-delete-target', op: 'create', entity_type: 'location', entity_id: lockedDeleteTargetId,
    patch: { name: '不可删除的锁定地点', lockedFields: ['description'] },
  });
  story = lockedDeleteTarget.story;
  await assertRejectedWithoutWrite('location-delete-locked-fields', {
    id: 'delete-location-with-locks', op: 'delete', entity_type: 'location', entity_id: lockedDeleteTargetId,
  }, 'location_field_locked', (error) => error.details.conflicts.some((item) => item.entity_id === lockedDeleteTargetId && item.field === 'description'));
});
