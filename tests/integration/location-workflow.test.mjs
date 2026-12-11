import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createRuntime } from '../../server.mjs';

test('a story turn moves the player and selected companion while preserving stayers and remote characters', async (t) => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'chuanshu-web-location-'));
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
    const headers = { origin: base };
    if (body !== undefined) headers['content-type'] = 'application/json';
    const response = await fetch(`${base}${route}`, {
      method, headers, body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { response, payload: response.status === 204 ? null : await response.json().catch(() => null) };
  }

  const workspace = await call('/api/v1/workspaces', { method: 'POST', body: { name: '位置流程合成工作区' } });
  assert.equal(workspace.response.status, 201, JSON.stringify(workspace.payload));
  const imported = await call('/api/v1/documents/imports', {
    method: 'POST', body: {
      workspace_id: workspace.payload.id,
      title: '位置流程合成原文',
      source: 'synthetic-location-fixture',
      text: '第一章\n学校的教室与操场。\n\n第二章\n住宅的客厅。',
    },
  });
  assert.equal(imported.response.status, 201, JSON.stringify(imported.payload));

  const classroom = { path: ['学校', '教室'] };
  const oldPlayground = { path: ['学校', '旧操场'] };
  const livingRoom = { path: ['住宅', '客厅'] };
  const storyCreated = await call('/api/v1/stories', {
    method: 'POST', body: {
      workspace_id: workspace.payload.id,
      document_id: imported.payload.document.id,
      start_chapter_index: 0,
      characters: [
        { id: 'A', fixed: { name: '角色A' }, temporary: { location: oldPlayground }, variable: {}, location: classroom, present: true, sceneParticipation: { mode: 'local' } },
        { id: 'B', fixed: { name: '角色B' }, temporary: { location: classroom }, variable: {}, location: classroom, present: true, sceneParticipation: { mode: 'local' } },
        { id: 'C', fixed: { name: '角色C' }, temporary: { location: livingRoom }, variable: {}, location: livingRoom, present: true, sceneParticipation: { mode: 'none' } },
      ],
      world: {
        character_policy: 'rumu-runtime-v2', location: classroom,
        locationRegistry: [
          { id: 'location-school', name: '学校', kind: 'area' },
          { id: 'location-classroom', parentId: 'location-school', name: '教室', kind: 'room' },
          { id: 'location-old-playground', parentId: 'location-school', name: '旧操场', kind: 'room' },
          { id: 'location-residence', name: '住宅', kind: 'building' },
          { id: 'location-living-room', parentId: 'location-residence', name: '客厅', kind: 'room' },
        ],
      },
    },
  });
  assert.equal(storyCreated.response.status, 201, JSON.stringify(storyCreated.payload));
  assert.equal(storyCreated.payload.state.world.character_policy, 'rumu-runtime-v2');
  const storyId = storyCreated.payload.id;

  const connection = await runtime.connections.save(runtime.ownerId, {
    name: 'synthetic-location-stub', provider: 'test', base_url: 'http://127.0.0.1:9/v1', chat_model: 'synthetic', api_key: 'local-only-test-key',
  });
  await runtime.connections.setActive(runtime.ownerId, connection.id);

  const turnAction = '沿着走廊从教室走到操场，角色A跟我同行，角色B留在教室。';
  const dynamicState = (id, behavior, expression, expressionKey, psychology, upper, lower, attitude) => {
    const fields = {
      'temporary.behavior': behavior,
      'temporary.expression': expression,
      'temporary.expressionKey': expressionKey,
      'temporary.psychology': psychology,
      'temporary.pose.upper': upper,
      'temporary.pose.lower': lower,
      'variable.attitude': attitude,
    };
    return {
      id,
      temporary: { behavior, expression, expressionKey, psychology, pose: { upper, lower } },
      variable: { attitude },
      field_provenance: Object.keys(fields).map((field) => ({
        path: field,
        certainty: 'inferred',
        rationale: '根据本轮行动更新角色当前动态状态。',
        action_quote: turnAction,
      })),
    };
  };
  let providerCalls = 0;
  runtime.provider.request = async ({ purpose }) => {
    assert.equal(purpose, 'story_turn');
    providerCalls += 1;
    return {
      content: JSON.stringify({
        narrative: '玩家与角色A沿走廊到达操场，角色B留在教室。',
        elapsedMinutes: 1,
        sceneProgression: { action: 'continue', title: '学校操场', summary: '玩家与角色A来到操场。', goal: '继续行动', tension: '' },
        world: { location: { path: ['学校', '操场'] } },
        player: { behavior: '走向操场', pose: { upper: '自然摆臂', lower: '行走' } },
        characterChanges: [
          dynamicState('A', '在操场观察周围', '平静', 'neutral', '专注观察', '抬头环顾', '站立', '愿意同行'),
          dynamicState('B', '留在教室整理物品', '平静', 'neutral', '专注手头事务', '低头整理', '站立', '保持原计划'),
        ],
        replies: [],
        spatialChanges: [
          { character_id: 'A', action: 'move', location: { path: ['学校', '操场'] } },
          { character_id: 'B', action: 'stay' },
        ],
        eventChanges: [],
        sourceProgression: { advance_cursor: false, reason: 'side_action', event_ids: [] },
      }),
      model: 'synthetic-location-turn', finish_reason: 'stop',
      usage: { input_tokens: 10, output_tokens: 12, total_tokens: 22 },
      attempt_id: 'local-location-turn-stub',
    };
  };

  const turn = await call(`/api/v1/stories/${encodeURIComponent(storyId)}/turns`, {
    method: 'POST', body: {
      turn_id: 'location-workflow-turn-1', action: turnAction, advance: false,
      base_revision: storyCreated.payload.revision,
      branch_id: storyCreated.payload.current_branch_id,
    },
  });
  assert.equal(turn.response.status, 202, JSON.stringify(turn.payload));
  runtime.queue.wake();
  let turnJob;
  for (let attempt = 0; attempt < 80; attempt += 1) {
    turnJob = (await call(`/api/v1/jobs/${encodeURIComponent(turn.payload.job_id)}`)).payload;
    if (['ready', 'failed', 'cancelled'].includes(turnJob.status)) break;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.equal(turnJob.status, 'ready', JSON.stringify(turnJob.error));
  assert.equal(turnJob.result.receipt.status, 'committed');
  assert.equal(providerCalls, 1);

  let story = turnJob.result.story;
  const playground = ['学校', '操场'];
  const arrivalLocation = story.state.world.locationRegistry.find((entry) => JSON.stringify(entry.path) === JSON.stringify(playground));
  assert.ok(arrivalLocation, `a rule-generated location is persisted only when the turn arrives there: ${JSON.stringify({ policy: story.state.world.character_policy, registry: story.state.world.locationRegistry })}`);
  assert.equal(arrivalLocation.source, 'story');
  assert.equal(arrivalLocation.detailStatus, 'needs_review', 'rule fallback remains visibly incomplete until reviewed');
  let characters = story.state.world.characters;
  assert.deepEqual(story.state.world.location.path, playground);
  assert.deepEqual(story.state.world.player.location.path, playground);
  assert.deepEqual(characters.find((character) => character.id === 'A').location.path, playground);
  assert.deepEqual(characters.find((character) => character.id === 'A').temporary.location.path, playground);
  assert.deepEqual(characters.find((character) => character.id === 'B').location.path, classroom.path);
  assert.deepEqual(characters.find((character) => character.id === 'B').temporary.location.path, classroom.path);
  assert.deepEqual(characters.find((character) => character.id === 'C').location.path, livingRoom.path);
  assert.deepEqual(characters.find((character) => character.id === 'C').temporary.location.path, livingRoom.path);
  for (const id of ['A', 'B']) {
    const character = characters.find((item) => item.id === id);
    const observations = character.extra?.chuanshu?.character_state?.observations || [];
    const expectedFields = [
      'temporary.behavior', 'temporary.expression', 'temporary.expressionKey', 'temporary.psychology',
      'temporary.pose.upper', 'temporary.pose.lower', 'variable.attitude',
    ];
    for (const field of expectedFields) {
      assert.ok(observations.some((item) => item.field === field && item.certainty === 'inferred' && item.origin === 'turn' && item.rationale), `${id} missing inferred observation for ${field}`);
    }
  }
  assert.equal(story.revision, storyCreated.payload.revision + 1);

  const turnReadback = await call(`/api/v1/stories/${encodeURIComponent(storyId)}`);
  assert.equal(turnReadback.response.status, 200, JSON.stringify(turnReadback.payload));
  assert.equal(turnReadback.payload.revision, story.revision);
  assert.deepEqual(turnReadback.payload.state.world.location.path, playground);
  assert.deepEqual(turnReadback.payload.state.world.characters.find((character) => character.id === 'A').temporary.location.path, playground);

  const bound = await call(`/api/v1/stories/${encodeURIComponent(storyId)}/edits`, {
    method: 'POST', body: { base_revision: story.revision, target: 'player_binding', patch: { character_id: 'C' } },
  });
  assert.equal(bound.response.status, 200, JSON.stringify(bound.payload));
  story = bound.payload;
  let boundCharacter = story.state.world.characters.find((character) => character.id === 'C');
  assert.equal(story.state.world.player.character_id, 'C');
  assert.deepEqual(story.state.world.location.path, livingRoom.path);
  assert.deepEqual(story.state.world.player.location.path, livingRoom.path);
  assert.deepEqual(boundCharacter.location.path, livingRoom.path);
  assert.deepEqual(boundCharacter.temporary.location.path, livingRoom.path);
  assert.equal(story.state.world.characters.filter((character) => character.id === 'C').length, 1);
  assert.equal(story.revision, turnReadback.payload.revision + 1);

  const playerMoved = await call(`/api/v1/stories/${encodeURIComponent(storyId)}/edits`, {
    method: 'POST', body: {
      base_revision: story.revision,
      target: 'player',
      patch: { location: { path: playground } },
    },
  });
  assert.equal(playerMoved.response.status, 200, JSON.stringify(playerMoved.payload));
  story = playerMoved.payload;
  boundCharacter = story.state.world.characters.find((character) => character.id === 'C');
  assert.deepEqual(story.state.world.location.path, playground);
  assert.deepEqual(story.state.world.player.location.path, playground);
  assert.deepEqual(boundCharacter.location.path, playground);
  assert.deepEqual(boundCharacter.temporary.location.path, playground);
  assert.equal(story.revision, bound.payload.revision + 1);

  const boundCharacterMoved = await call(`/api/v1/stories/${encodeURIComponent(storyId)}/edits`, {
    method: 'POST', body: {
      base_revision: story.revision,
      target: 'character',
      character_id: 'C',
      patch: { location: classroom },
    },
  });
  assert.equal(boundCharacterMoved.response.status, 200, JSON.stringify(boundCharacterMoved.payload));
  story = boundCharacterMoved.payload;
  boundCharacter = story.state.world.characters.find((character) => character.id === 'C');
  assert.deepEqual(story.state.world.location.path, classroom.path);
  assert.deepEqual(story.state.world.player.location.path, classroom.path);
  assert.deepEqual(boundCharacter.location.path, classroom.path);
  assert.deepEqual(boundCharacter.temporary.location.path, classroom.path);
  assert.equal(story.revision, playerMoved.payload.revision + 1);

  const readback = await call(`/api/v1/stories/${encodeURIComponent(storyId)}`);
  assert.equal(readback.response.status, 200, JSON.stringify(readback.payload));
  assert.equal(readback.payload.revision, story.revision);
  assert.deepEqual(readback.payload.state.world.location.path, classroom.path);
  assert.deepEqual(readback.payload.state.world.player.location.path, classroom.path);
  assert.deepEqual(readback.payload.state.world.characters.find((character) => character.id === 'C').temporary.location.path, classroom.path);

  const referencedCharacters = await call(`/api/v1/stories/${encodeURIComponent(storyId)}/edits`, {
    method: 'POST', body: {
      base_revision: readback.payload.revision,
      target: 'world',
      patch: {
        schedules: [{ id: 'schedule-a', targetCharacterIds: ['A'] }],
        events: { 'event-a': { id: 'event-a', character_ids: ['A'] } },
      },
    },
  });
  assert.equal(referencedCharacters.response.status, 200, JSON.stringify(referencedCharacters.payload));
  const addMessageReference = await call(`/api/v1/stories/${encodeURIComponent(storyId)}/commands`, {
    method: 'POST', body: {
      request_id: 'character-message-reference',
      base_revision: referencedCharacters.payload.revision,
      commands: [{
        id: 'message-reference-create', op: 'create', entity_type: 'message', entity_id: 'message-reference',
        patch: { role: 'assistant', type: 'author_message', speaker_id: 'A', character_id: 'A', content: '角色A补充了一条作者记录。' },
      }],
    },
  });
  assert.equal(addMessageReference.response.status, 200, JSON.stringify(addMessageReference.payload));
  const messageReferenceIndex = addMessageReference.payload.story.state.world.messages.findIndex((message) => message.id === 'message-reference');
  assert.ok(messageReferenceIndex >= 0);
  const attemptedRemoval = await call(`/api/v1/stories/${encodeURIComponent(storyId)}/edits`, {
    method: 'POST', body: {
      base_revision: addMessageReference.payload.story.revision, patch: {},
      target: 'remove_character', character_id: 'A',
    },
  });
  assert.equal(attemptedRemoval.response.status, 409, JSON.stringify(attemptedRemoval.payload));
  assert.equal(attemptedRemoval.payload.error.code, 'character_referenced');
  assert.deepEqual(attemptedRemoval.payload.error.details.references.map((item) => item.path), [
    'world.schedules[0].targetCharacterIds', 'world.events.event-a.character_ids',
    `world.messages[${messageReferenceIndex}].speaker_id`, `world.messages[${messageReferenceIndex}].character_id`,
  ]);
  const unchanged = await call(`/api/v1/stories/${encodeURIComponent(storyId)}`);
  assert.equal(unchanged.payload.revision, addMessageReference.payload.story.revision);
  assert.ok(unchanged.payload.state.world.characters.some((character) => character.id === 'A'));

  const repairedReferences = await call(`/api/v1/stories/${encodeURIComponent(storyId)}/edits`, {
    method: 'POST', body: {
      base_revision: unchanged.payload.revision,
      target: 'world', patch: { schedules: [], events: {} },
    },
  });
  assert.equal(repairedReferences.response.status, 200, JSON.stringify(repairedReferences.payload));
  const removeMessageReference = await call(`/api/v1/stories/${encodeURIComponent(storyId)}/commands`, {
    method: 'POST', body: {
      request_id: 'character-message-reference-delete',
      base_revision: repairedReferences.payload.revision,
      commands: [{ id: 'message-reference-delete', op: 'delete', entity_type: 'message', entity_id: 'message-reference' }],
    },
  });
  assert.equal(removeMessageReference.response.status, 200, JSON.stringify(removeMessageReference.payload));
  const removed = await call(`/api/v1/stories/${encodeURIComponent(storyId)}/edits`, {
    method: 'POST', body: {
      base_revision: removeMessageReference.payload.story.revision, patch: {},
      target: 'remove_character', character_id: 'A',
    },
  });
  assert.equal(removed.response.status, 200, JSON.stringify(removed.payload));
  assert.ok(!removed.payload.state.world.characters.some((character) => character.id === 'A'));
  assert.ok(removed.payload.state.world.characters.some((character) => character.id === 'B'));
  const changePresence=async (revision,patch)=>{
    const updated=await call('/api/v1/stories/'+encodeURIComponent(storyId)+'/edits',{
      method:'POST',body:{base_revision:revision,target:'character',character_id:'B',patch}
    });
    assert.equal(updated.response.status,200,JSON.stringify(updated.payload));
    return updated.payload;
  };
  const absent=await changePresence(removed.payload.revision,{present:false,sceneParticipation:{mode:'none'}});
  const moved=await changePresence(absent.revision,{location:absent.state.world.location,present:true,sceneParticipation:{mode:'local'}});
  const reopened=await call('/api/v1/stories/'+encodeURIComponent(storyId));
  assert.equal(reopened.payload.revision,moved.revision);
  const participant=reopened.payload.state.world.characters.find(c=>c.id==='B');
  assert.equal(participant.present,true);
  assert.equal(participant.sceneParticipation.mode,'local');
  assert.deepEqual(participant.location.path,reopened.payload.state.world.location.path);
});
