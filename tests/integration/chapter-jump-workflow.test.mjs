import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createRuntime } from '../../server.mjs';

test('jumping to a played chapter preserves the current story and does not queue provider work', async (t) => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'chuanshu-web-jump-'));
  const runtimeConfig = {
    host: '127.0.0.1', port: 0, dataDir,
    databasePath: path.join(dataDir, 'chuanshu.sqlite'),
    blobDir: path.join(dataDir, 'blobs'), tempDir: path.join(dataDir, 'tmp'),
    secretKeyPath: path.join(dataDir, 'secret.key'),
    publicOrigin: '', trustedProxy: false, secureCookies: false,
    maxJsonBytes: 4 * 1024 * 1024, maxDocumentBytes: 8 * 1024 * 1024,
    maxBundleBytes: 1024 * 1024, maxUrlRedirects: 2, urlTimeoutMs: 3000,
  };
  const runtime = await createRuntime(runtimeConfig);
  let activeRuntime = runtime;
  runtime.server.listen(0, '127.0.0.1');
  await new Promise((resolve, reject) => {
    runtime.server.once('listening', resolve);
    runtime.server.once('error', reject);
  });
  let base = `http://127.0.0.1:${runtime.server.address().port}`;
  t.after(async () => {
    await new Promise((resolve) => activeRuntime.server.close(() => resolve())).catch(() => {});
    await activeRuntime.db.checkpoint().catch(() => {});
    await activeRuntime.db.close().catch(() => {});
    await rm(dataDir, { recursive: true, force: true });
  });

  async function call(route, { method = 'GET', body } = {}) {
    const headers = { origin: base };
    if (body !== undefined) headers['content-type'] = 'application/json';
    const response = await fetch(`${base}${route}`, {
      method, headers, body: body === undefined ? undefined : JSON.stringify(body),
    });
    const payload = response.status === 204 ? null : await response.json().catch(() => null);
    return { response, payload };
  }

  const workspace = await runtime.library.createWorkspace(runtime.ownerId, { name: '章节跳转合成测试' });
  const imported = await runtime.documents.importText(runtime.ownerId, workspace.id, {
    title: '三章跳转测试', source: 'test-fixture',
    text: '第1章 起点\n阿青走进旧车站。\n\n第2章 途中\n阿青经过街角。\n\n第3章 终点\n阿青找到车票。',
  });
  const story = await runtime.stories.create(runtime.ownerId, {
    workspace_id: workspace.id,
    document_id: imported.document.id,
    start_chapter_index: 0,
    require_initial_preparation: true,
    world: { location: { path: ['故事起点'] }, background: '起点世界状态' },
    characters: [{
      id: 'companion-1',
      fixed: { name: '阿青', role: '同行者' },
      temporary: { behavior: '起点状态', location: { path: ['起点人物位置'] } },
      variable: { relationship: { affection: 0, trust: 0, familiarity: 0 } },
      location: { path: ['起点人物位置'] }, present: true,
    }],
  });
  const checkpoint = await runtime.stories.createCheckpoint(runtime.ownerId, story.id, {
    request_id: 'initial-checkpoint-create', base_revision: story.revision, name: '起点保存点',
  });
  assert.equal(checkpoint.origin,'manual');
  const checkpointReplay=await runtime.stories.createCheckpoint(runtime.ownerId,story.id,{
    request_id:'initial-checkpoint-create',base_revision:story.revision,name:'起点保存点'
  });
  assert.deepEqual([checkpointReplay.id,checkpointReplay.origin,checkpointReplay.replayed],[checkpoint.id,'manual',true]);
  const secondCheckpoint=await runtime.stories.createCheckpoint(runtime.ownerId,story.id,{
    request_id:'second-manual-checkpoint-create',base_revision:story.revision,name:'第二个手动保存点'
  });
  await runtime.db.run('INSERT INTO checkpoints(id,session_id,revision_id,name,created_at) VALUES(?,?,?,?,?)',[
    'legacy-checkpoint-without-provenance',story.id,story.current_revision_id,'来源未核实的旧点',new Date().toISOString()
  ]);
  await runtime.db.run("INSERT INTO checkpoint_provenance(checkpoint_id,session_id,origin) VALUES(?,?,'legacy_unknown')",[
    'legacy-checkpoint-without-provenance',story.id
  ]);
  const savedPoints=await runtime.stories.listCheckpoints(runtime.ownerId,story.id);
  assert.deepEqual(new Set(savedPoints.map((item)=>item.id)),new Set([secondCheckpoint.id,checkpoint.id]));
  assert.ok(savedPoints.every((item)=>item.origin==='manual'));
  assert.equal(savedPoints[0].metadata_version,1);
  await runtime.stories.deleteCheckpoint(runtime.ownerId,story.id,secondCheckpoint.id,{
    request_id:'delete-second-manual-checkpoint',base_revision:story.revision,expected_metadata_version:1
  });
  assert.deepEqual((await runtime.stories.listCheckpoints(runtime.ownerId,story.id)).map((item)=>item.id),[checkpoint.id]);
  const unknownCheckpointRoute=`/api/v1/stories/${encodeURIComponent(story.id)}/checkpoints/legacy-checkpoint-without-provenance`;
  const unknownRestore=await call(`${unknownCheckpointRoute}/restore`,{method:'POST',body:{request_id:'restore-unverified-checkpoint',base_revision:story.revision}});
  const unknownRename=await call(unknownCheckpointRoute,{method:'PATCH',body:{request_id:'rename-unverified-checkpoint',base_revision:story.revision,expected_metadata_version:1,name:'不应重命名'}});
  const unknownDelete=await call(unknownCheckpointRoute,{method:'DELETE',body:{request_id:'delete-unverified-checkpoint',base_revision:story.revision,expected_metadata_version:1}});
  assert.deepEqual([unknownRestore.response.status,unknownRename.response.status,unknownDelete.response.status],[404,404,404]);
  await assert.rejects(()=>runtime.stories.listCheckpoints('nonexistent-owner',story.id),error=>error.status===404);
  const otherStory=await runtime.stories.create(runtime.ownerId,{
    workspace_id:workspace.id,document_id:imported.document.id,start_chapter_index:0,
    world:{location:{path:['另一条故事线']}}
  });
  await assert.rejects(()=>runtime.stories.restoreCheckpoint(runtime.ownerId,otherStory.id,checkpoint.id,{
    request_id:'cross-story-checkpoint-restore',base_revision:otherStory.revision
  }),error=>error.status===404);

  const unknownAction = await call(`/api/v1/stories/${encodeURIComponent(story.id)}/navigation`, {
    method: 'POST', body: { action: 'restore_something', chapter_index: 1, base_revision: story.revision },
  });
  assert.equal(unknownAction.response.status, 400);
  assert.equal((await runtime.stories.get(runtime.ownerId, story.id)).revision, story.revision);

  await runtime.stories.navigate(runtime.ownerId, story.id, {
    base_revision: story.revision, chapter_index: 1,
  });
  let current = await runtime.stories.get(runtime.ownerId, story.id);
  current = await runtime.stories.edit(runtime.ownerId, story.id, {
    base_revision: current.revision, target: 'world',
    patch: { location: { path: ['当前现实地点'] }, background: '当前世界状态', time: '第三天', elapsed_minutes: 240 },
  });
  current = await runtime.stories.edit(runtime.ownerId, story.id, {
    base_revision: current.revision, target: 'player', patch: { background: '当前玩家状态' },
  });
  current = await runtime.stories.edit(runtime.ownerId, story.id, {
    base_revision: current.revision, target: 'character', character_id: 'companion-1',
    patch: { location: { path: ['当前人物位置'] }, temporary: { behavior: '当前人物状态' } },
  });
  const beforeJump = await runtime.stories.get(runtime.ownerId, story.id);
  assert.equal((await runtime.stories.listCheckpoints(runtime.ownerId,story.id)).length,1,'ordinary revisions and navigation do not appear as saved checkpoints');

  await runtime.connections.save(runtime.ownerId, {
    name: '本地跳转测试 stub', provider: 'test', base_url: 'http://127.0.0.1:9/v1',
    chat_model: 'synthetic', api_key: 'local-only-test-key',
  }).then((connection) => runtime.connections.setActive(runtime.ownerId, connection.id));
  const providerCalls = [];
  runtime.provider.request = async ({ purpose }) => {
    providerCalls.push(purpose);
    throw new Error('chapter jump unexpectedly requested a provider');
  };

  const jumped = await call(`/api/v1/stories/${encodeURIComponent(story.id)}/navigation`, {
    method: 'POST', body: {
      action: 'jump', chapter_index: 0, base_revision: beforeJump.revision,
    },
  });
  assert.equal(jumped.response.status, 200, JSON.stringify(jumped.payload));
  assert.equal(jumped.payload.roleplay_preparation, undefined);
  assert.equal(Object.hasOwn(jumped.payload.state.world, 'roleplayPreparation'), false);
  assert.equal(jumped.payload.revision, beforeJump.revision + 1);
  assert.notEqual(jumped.payload.current_branch_id, beforeJump.current_branch_id);
  assert.equal(jumped.payload.state.generation_epoch, beforeJump.state.generation_epoch + 1);
  assert.equal(jumped.payload.state.cursor.chapter_index, 0);
  assert.equal(jumped.payload.state.cursor.next_offset, 0);
  assert.equal(jumped.payload.state.cursor.chapter_end, false);
  assert.equal(jumped.payload.state.cursor.active_window.consumption_range.chapter_index, 0);
  assert.match(jumped.payload.state.cursor.active_window.text, /阿青走进旧车站/u);
  assert.deepEqual(jumped.payload.state.world.location, beforeJump.state.world.location);
  assert.deepEqual(jumped.payload.state.world.player.location, beforeJump.state.world.player.location);
  assert.equal(jumped.payload.state.world.background, beforeJump.state.world.background);
  assert.equal(jumped.payload.state.world.time, beforeJump.state.world.time);
  assert.deepEqual(jumped.payload.state.world.messages, beforeJump.state.world.messages);
  const jumpedCharacter = jumped.payload.state.world.characters.find((item) => item.id === 'companion-1');
  const currentCharacter = beforeJump.state.world.characters.find((item) => item.id === 'companion-1');
  assert.deepEqual(jumpedCharacter.location, currentCharacter.location);
  assert.deepEqual(jumpedCharacter.temporary.location, currentCharacter.temporary.location);
  assert.equal(jumpedCharacter.temporary.behavior, currentCharacter.temporary.behavior);
  assert.deepEqual(await runtime.db.all('SELECT id FROM jobs WHERE owner_id=?', [runtime.ownerId]), []);
  assert.deepEqual(providerCalls, []);

  const restoreBody={request_id:'checkpoint-restore-retry',base_revision:jumped.payload.revision};
  const restored = await call(`/api/v1/stories/${encodeURIComponent(story.id)}/checkpoints/${encodeURIComponent(checkpoint.id)}/restore`, {
    method: 'POST', body: restoreBody,
  });
  assert.equal(restored.response.status, 200, JSON.stringify(restored.payload));
  assert.equal(restored.payload.state.cursor.chapter_index, 0);
  assert.deepEqual(restored.payload.state.world.location, story.state.world.location);
  assert.equal(restored.payload.state.world.background, '起点世界状态');
  assert.notEqual(restored.payload.current_branch_id, jumped.payload.current_branch_id);
  assert.deepEqual(restored.payload.state.world.messages, story.state.world.messages);
    const restoredBusinessState = structuredClone(restored.payload.state);
  // Clone separately to preserve original
  const checkpointBusinessState = structuredClone(story.state);

  // Set the specific branch_id to match our expected recovery target
  checkpointBusinessState.segment_navigation.anchor.branch_id = restored.payload.current_branch_id;
  
  for (const state of [restoredBusinessState, checkpointBusinessState]) {
    delete state.revision;
    delete state.revision_id;
    delete state.branch_id;
    delete state.generation_epoch;
    delete state.state_hash;
  }
  
  assert.deepEqual(restoredBusinessState, checkpointBusinessState, 'restore returns the saved business state without appending story content');
  
  // Verify the branch recovery
  assert.equal(restored.payload.state.segment_navigation.anchor.branch_id, restored.payload.current_branch_id);
  assert.notEqual(restored.payload.state.segment_navigation.anchor.branch_id, jumped.payload.current_branch_id);
  assert.equal(restored.payload.state.segment_navigation.anchor.chapter_entry_elapsed, story.state.segment_navigation.anchor.chapter_entry_elapsed);
  assert.equal(restored.payload.state.segment_navigation.anchor.segment_entry_elapsed, story.state.segment_navigation.anchor.segment_entry_elapsed);
  assert.deepEqual(providerCalls, []);
  const revisionsAfterRestore=(await runtime.db.get('SELECT COUNT(*) AS count FROM session_revisions WHERE session_id=?',[story.id])).count;
  const restoreReplay=await call(`/api/v1/stories/${encodeURIComponent(story.id)}/checkpoints/${encodeURIComponent(checkpoint.id)}/restore`,{method:'POST',body:restoreBody});
  assert.equal(restoreReplay.response.status,200);
  assert.deepEqual(restoreReplay.payload,restored.payload);
  assert.equal((await runtime.db.get('SELECT COUNT(*) AS count FROM session_revisions WHERE session_id=?',[story.id])).count,revisionsAfterRestore);
  const laterEdit=await runtime.stories.edit(runtime.ownerId,story.id,{base_revision:restored.payload.revision,target:'world',patch:{background:'恢复后的独立编辑'}});
  const revisionsBeforeLateReplay=(await runtime.db.get('SELECT COUNT(*) AS count FROM session_revisions WHERE session_id=?',[story.id])).count;
  const lateRestoreReplay=await call(`/api/v1/stories/${encodeURIComponent(story.id)}/checkpoints/${encodeURIComponent(checkpoint.id)}/restore`,{method:'POST',body:restoreBody});
  assert.equal(lateRestoreReplay.response.status,200);
  assert.deepEqual(lateRestoreReplay.payload,restored.payload);
  assert.equal((await runtime.stories.get(runtime.ownerId,story.id)).current_revision_id,laterEdit.current_revision_id);
  assert.equal((await runtime.db.get('SELECT COUNT(*) AS count FROM session_revisions WHERE session_id=?',[story.id])).count,revisionsBeforeLateReplay);
  const restoreRequestConflict=await call(`/api/v1/stories/${encodeURIComponent(story.id)}/checkpoints/${encodeURIComponent(checkpoint.id)}/restore`,{method:'POST',body:{...restoreBody,base_revision:restored.payload.revision}});
  assert.equal(restoreRequestConflict.response.status,409);
  const checkpointsBeforeRestoreCreateConflict=(await runtime.stories.listCheckpoints(runtime.ownerId,story.id)).length;
  const restoreCreateConflict=await call(`/api/v1/stories/${encodeURIComponent(story.id)}/checkpoints`,{
    method:'POST',body:{request_id:restoreBody.request_id,base_revision:laterEdit.revision,name:'恢复请求不能创建保存点'}
  });
  assert.equal(restoreCreateConflict.response.status,409);
  assert.equal((await runtime.stories.listCheckpoints(runtime.ownerId,story.id)).length,checkpointsBeforeRestoreCreateConflict);

  const staleCreate = await call(`/api/v1/stories/${encodeURIComponent(story.id)}/checkpoints`, {
    method: 'POST', body: { request_id: 'stale-checkpoint-create', base_revision: story.revision, name: '过期保存点' },
  });
  assert.equal(staleCreate.response.status, 409);
  const latestStory = await runtime.stories.get(runtime.ownerId, story.id);
  let checkpointActionPreflights=0;
  let releaseCheckpointActionPreflights;
  const checkpointActionPreflightBarrier=new Promise((resolve)=>{releaseCheckpointActionPreflights=resolve;});
  const originalDbGetForCheckpointActionRace=runtime.db.get.bind(runtime.db);
  runtime.db.get=async(sql,params)=>{
    const row=await originalDbGetForCheckpointActionRace(sql,params);
    if(checkpointActionPreflights<2&&/SELECT 1 FROM checkpoint_(?:create|operation)_receipts/.test(sql)){
      checkpointActionPreflights++;
      if(checkpointActionPreflights===2)releaseCheckpointActionPreflights();
      await checkpointActionPreflightBarrier;
    }
    return row;
  };
  let checkpointActionRace;
  try {
    checkpointActionRace=await Promise.all([
      call(`/api/v1/stories/${encodeURIComponent(story.id)}/checkpoints`,{method:'POST',body:{request_id:'checkpoint-cross-action-race',base_revision:latestStory.revision,name:'并发创建保存点'}}),
      call(`/api/v1/stories/${encodeURIComponent(story.id)}/checkpoints/${encodeURIComponent(checkpoint.id)}`,{method:'PATCH',body:{request_id:'checkpoint-cross-action-race',base_revision:latestStory.revision,expected_metadata_version:1,name:'并发重命名'}})
    ]);
  } finally {
    releaseCheckpointActionPreflights();
    runtime.db.get=originalDbGetForCheckpointActionRace;
  }
  assert.equal(checkpointActionPreflights,2);
  const checkpointActionRaceStatuses=checkpointActionRace.map((item)=>item.response.status);
  assert.equal(checkpointActionRaceStatuses.filter((status)=>status===409).length,1);
  assert.equal(checkpointActionRaceStatuses.filter((status)=>status!==409).length,1);
  assert.ok(checkpointActionRaceStatuses.includes(200)||checkpointActionRaceStatuses.includes(201));
  assert.equal((await runtime.db.get('SELECT COUNT(*) AS count FROM checkpoint_create_receipts WHERE owner_id=? AND story_id=? AND request_id=?',[runtime.ownerId,story.id,'checkpoint-cross-action-race'])).count+
    (await runtime.db.get('SELECT COUNT(*) AS count FROM checkpoint_operation_receipts WHERE owner_id=? AND story_id=? AND request_id=?',[runtime.ownerId,story.id,'checkpoint-cross-action-race'])).count,1);
  const crossActionCreate=await call(`/api/v1/stories/${encodeURIComponent(story.id)}/checkpoints`,{
    method:'POST',body:{request_id:'checkpoint-cross-action-create',base_revision:latestStory.revision,name:'跨动作请求保存点'}
  });
  assert.equal(crossActionCreate.response.status,201);
  const crossActionRoute=`/api/v1/stories/${encodeURIComponent(story.id)}/checkpoints/${encodeURIComponent(crossActionCreate.payload.id)}`;
  const crossActionRename=await call(crossActionRoute,{method:'PATCH',body:{request_id:'checkpoint-cross-action-create',base_revision:latestStory.revision,expected_metadata_version:1,name:'不应重命名'}});
  assert.equal(crossActionRename.response.status,409);
  const crossActionDelete=await call(crossActionRoute,{method:'DELETE',body:{request_id:'checkpoint-cross-action-create',base_revision:latestStory.revision,expected_metadata_version:1}});
  assert.equal(crossActionDelete.response.status,409);
  const revisionsBeforeCrossActionRestore=(await runtime.db.get('SELECT COUNT(*) AS count FROM session_revisions WHERE session_id=?',[story.id])).count;
  const crossActionRestore=await call(`${crossActionRoute}/restore`,{method:'POST',body:{request_id:'checkpoint-cross-action-create',base_revision:latestStory.revision}});
  assert.equal(crossActionRestore.response.status,409);
  assert.equal((await runtime.db.get('SELECT COUNT(*) AS count FROM session_revisions WHERE session_id=?',[story.id])).count,revisionsBeforeCrossActionRestore);
  const crossActionCheckpoint=(await runtime.stories.listCheckpoints(runtime.ownerId,story.id)).find((item)=>item.id===crossActionCreate.payload.id);
  assert.equal(crossActionCheckpoint.name,'跨动作请求保存点');
  assert.equal(crossActionCheckpoint.metadata_version,1);
  const raceCheckpoint=await runtime.stories.createCheckpoint(runtime.ownerId,story.id,{
    request_id:'checkpoint-race-create',base_revision:latestStory.revision,name:'恢复删除竞态检查点'
  });
  const originalDbGet=runtime.db.get.bind(runtime.db);
  let checkpointReadReached;
  let resumeCheckpointRead;
  const checkpointRead=new Promise((resolve)=>{checkpointReadReached=resolve;});
  const resumeRead=new Promise((resolve)=>{resumeCheckpointRead=resolve;});
  runtime.db.get=async(sql,params)=>{
    const row=await originalDbGet(sql,params);
    if(sql.includes('SELECT c.*,r.state_json FROM checkpoints c')){
      checkpointReadReached();
      await resumeRead;
    }
    return row;
  };
  let restoreRacePromise;
  try {
    restoreRacePromise=call(`/api/v1/stories/${encodeURIComponent(story.id)}/checkpoints/${encodeURIComponent(raceCheckpoint.id)}/restore`,{
      method:'POST',body:{request_id:'checkpoint-race-restore',base_revision:latestStory.revision}
    });
    await checkpointRead;
    const revisionsBeforeRace=(await originalDbGet('SELECT COUNT(*) AS count FROM session_revisions WHERE session_id=?',[story.id])).count;
    const raceDelete=await call(`/api/v1/stories/${encodeURIComponent(story.id)}/checkpoints/${encodeURIComponent(raceCheckpoint.id)}`,{
      method:'DELETE',body:{request_id:'checkpoint-race-delete',base_revision:latestStory.revision,expected_metadata_version:1}
    });
    assert.equal(raceDelete.response.status,200);
    resumeCheckpointRead();
    const rejectedRestore=await restoreRacePromise;
    assert.equal(rejectedRestore.response.status,409,JSON.stringify(rejectedRestore.payload));
    assert.equal((await originalDbGet('SELECT COUNT(*) AS count FROM session_revisions WHERE session_id=?',[story.id])).count,revisionsBeforeRace);
    assert.equal((await originalDbGet('SELECT COUNT(*) AS count FROM checkpoint_operation_receipts WHERE owner_id=? AND story_id=? AND request_id=?',[runtime.ownerId,story.id,'checkpoint-race-restore'])).count,0);
  } finally {
    resumeCheckpointRead();
    runtime.db.get=originalDbGet;
  }
  const managed = await call(`/api/v1/stories/${encodeURIComponent(story.id)}/checkpoints`, {
    method: 'POST', body: { request_id: 'managed-checkpoint-create', base_revision: latestStory.revision, name: '可管理保存点' },
  });
  assert.equal(managed.response.status, 201);
  const initialMetadataVersion=(await runtime.stories.listCheckpoints(runtime.ownerId,story.id)).find((item)=>item.id===managed.payload.id).metadata_version;
  assert.equal(initialMetadataVersion,1);
  const renameRoute=`/api/v1/stories/${encodeURIComponent(story.id)}/checkpoints/${encodeURIComponent(managed.payload.id)}`;
  const concurrentRenameBodies=[
    {request_id:'checkpoint-rename-race-a',base_revision:latestStory.revision,expected_metadata_version:initialMetadataVersion,name:'重命名保存点 A'},
    {request_id:'checkpoint-rename-race-b',base_revision:latestStory.revision,expected_metadata_version:initialMetadataVersion,name:'重命名保存点 B'}
  ];
  const concurrentRenames=await Promise.all(concurrentRenameBodies.map((body)=>call(renameRoute,{method:'PATCH',body})));
  assert.deepEqual(concurrentRenames.map((item)=>item.response.status).sort(),[200,409]);
  const renamed=concurrentRenames.find((item)=>item.response.status===200);
  const renamedBody=concurrentRenameBodies.find((body)=>body.name===renamed.payload.name);
  assert.ok(renamed.payload.name==='重命名保存点 A'||renamed.payload.name==='重命名保存点 B');
  assert.equal(renamed.payload.metadata_version,2);
  const renameReplay=await call(renameRoute,{method:'PATCH',body:renamedBody});
  assert.equal(renameReplay.response.status,200);
  assert.deepEqual(renameReplay.payload,renamed.payload);
  const renameRequestConflict=await call(renameRoute,{method:'PATCH',body:{...renamedBody,name:'载荷冲突'}});
  assert.equal(renameRequestConflict.response.status,409);
  const staleRename = await call(renameRoute, {
    method: 'PATCH', body: { request_id:'stale-checkpoint-rename',base_revision: story.revision,expected_metadata_version:2,name: '不应覆盖' },
  });
  assert.equal(staleRename.response.status, 409);
  const staleDelete = await call(renameRoute, {
    method: 'DELETE', body: { request_id:'stale-checkpoint-delete',base_revision: story.revision,expected_metadata_version:2 },
  });
  assert.equal(staleDelete.response.status, 409);
  const deleteBody={request_id:'checkpoint-delete-retry',base_revision:latestStory.revision,expected_metadata_version:2};
  const deleted = await call(renameRoute, {
    method: 'DELETE', body: deleteBody,
  });
  assert.equal(deleted.response.status, 200);
  const deleteReplay=await call(renameRoute,{method:'DELETE',body:deleteBody});
  assert.deepEqual(deleteReplay.payload,deleted.payload);
  const deletedRequestConflict=await call(renameRoute,{method:'DELETE',body:{...deleteBody,expected_metadata_version:3}});
  assert.equal(deletedRequestConflict.response.status,409);
  assert.equal((await runtime.stories.listCheckpoints(runtime.ownerId, story.id)).some((item) => item.id === managed.payload.id), false);
  assert.equal((await runtime.db.get('SELECT COUNT(*) AS count FROM checkpoint_operation_receipts WHERE owner_id=? AND story_id=? AND request_id=?',[runtime.ownerId,story.id,deleteBody.request_id])).count,1);
  assert.deepEqual(await runtime.db.all('PRAGMA foreign_key_check'),[]);

  const retryBody = { request_id: 'checkpoint-create-retry', base_revision: latestStory.revision, name: '响应丢失重放点' };
  const created = await call(`/api/v1/stories/${encodeURIComponent(story.id)}/checkpoints`, { method: 'POST', body: retryBody });
  assert.equal(created.response.status, 201);
  assert.equal(created.payload.replayed, false);
  const replayed = await call(`/api/v1/stories/${encodeURIComponent(story.id)}/checkpoints`, { method: 'POST', body: retryBody });
  assert.equal(replayed.response.status, 200);
  assert.equal(replayed.payload.replayed, true);
  assert.equal(replayed.payload.id, created.payload.id);
  const reusedRequestId = await call(`/api/v1/stories/${encodeURIComponent(story.id)}/checkpoints`, {
    method: 'POST', body: { ...retryBody, name: '不同载荷' },
  });
  assert.equal(reusedRequestId.response.status, 409);
  assert.equal((await runtime.stories.listCheckpoints(runtime.ownerId, story.id)).filter((item) => item.name === retryBody.name).length, 1);

  runtime.server.closeAllConnections?.();
  await new Promise((resolve) => runtime.server.close(() => resolve()));
  await runtime.db.checkpoint();
  await runtime.db.close();
  const reopened = await createRuntime(runtimeConfig);
  activeRuntime = reopened;
  await new Promise((resolve, reject) => {
    reopened.server.once('listening', resolve);
    reopened.server.once('error', reject);
    reopened.server.listen(0, '127.0.0.1');
  });
  base = `http://127.0.0.1:${reopened.server.address().port}`;
  const replayedAfterRestart = await call(`/api/v1/stories/${encodeURIComponent(story.id)}/checkpoints`, { method: 'POST', body: retryBody });
  assert.equal(replayedAfterRestart.response.status, 200);
  assert.equal(replayedAfterRestart.payload.id, created.payload.id);
  assert.equal((await reopened.stories.listCheckpoints(reopened.ownerId, story.id)).filter((item) => item.name === retryBody.name).length, 1);
  const restoreReplayAfterRestart=await call(`/api/v1/stories/${encodeURIComponent(story.id)}/checkpoints/${encodeURIComponent(checkpoint.id)}/restore`,{method:'POST',body:restoreBody});
  assert.equal(restoreReplayAfterRestart.response.status,200);
  assert.deepEqual(restoreReplayAfterRestart.payload,restored.payload);
  const deleteReplayAfterRestart=await call(`/api/v1/stories/${encodeURIComponent(story.id)}/checkpoints/${encodeURIComponent(managed.payload.id)}`,{method:'DELETE',body:deleteBody});
  assert.equal(deleteReplayAfterRestart.response.status,200);
  assert.deepEqual(deleteReplayAfterRestart.payload,deleted.payload);
});
