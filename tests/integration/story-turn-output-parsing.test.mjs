import { tmpdir as testTempDir } from 'node:os';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import { createRuntime } from '../../server.mjs';

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test('story turn rejects narrative-only analysis as invalid JSON and accepts complete JSON with length finish reason', { timeout: 30_000 }, async (t) => {
  const scratchRoot = testTempDir();
  await mkdir(scratchRoot, { recursive: true });
  const dataDir = await mkdtemp(path.join(scratchRoot, 'chuanshu-turn-output-parsing-'));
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
  const workspace = await runtime.library.createWorkspace(ownerId, { name: '回合输出解析验收' });
  const imported = await runtime.documents.importText(ownerId, workspace.id, {
    title: '回合输出解析原文', source: 'synthetic-fixture',
    text: '第一章 图书馆\n周老师在阅览区整理登记册，林同学在一旁等候。',
  });
  const location = { path: ['第一章 图书馆', '阅览区'] };
  let story = await runtime.stories.create(ownerId, {
    workspace_id: workspace.id, document_id: imported.document.id, start_chapter_index: 0,
    source_window_chars: 1000,
    characters: [{
      id: 'synthetic-zhou',
      fixed: { name: '周老师', gender: '女', role: '大学图书馆工作人员', description: '耐心负责，表达清楚。', background: '在大学图书馆从事读者服务。' },
      temporary: { behavior: '在阅览区整理登记册', expression: '平静', expressionKey: 'neutral', psychology: '专注工作', pose: { upper: '整理登记册', lower: '站立' }, location, present: true, effects: [] },
      variable: {
        attitude: '友好', relationship: { affection: 0, trust: 0, familiarity: 0 },
        clothing: { underwear: '未穿戴', underpants: '未穿戴', top: '浅色衬衫', bottom: '深色长裤', outerwear: '未穿戴', socks: '浅色袜子', shoes: '平底鞋', other: '未佩戴' },
        memories: [], development: [], effects: [], socialIdentity: '图书馆工作人员', residentLocation: { path: ['大学图书馆'] },
      },
      extra: { chuanshu: { instance_active: true, profile_prepared: true, field_locks: { 'variable.clothing.shoes': { locked: true, origin: 'user' } } } },
      location,
    }, {
      id: 'synthetic-lin',
      fixed: { name: '林同学', gender: '女', role: '大学生', description: '认真礼貌，表达自然。', background: '在大学就读，常到图书馆自习。' },
      temporary: { behavior: '在阅览区等候', expression: '平静', expressionKey: 'neutral', psychology: '准备继续自习', pose: { upper: '站在书架旁', lower: '站立' }, location, present: true, effects: [] },
      variable: {
        attitude: '友好', relationship: { affection: 0, trust: 0, familiarity: 0 },
        clothing: { underwear: '浅色背心', underpants: '棉质短裤', top: '浅蓝色日常衬衫', bottom: '米色休闲长裤', outerwear: '未穿戴', socks: '浅色袜子', shoes: '运动鞋', other: '未佩戴' },
        memories: [], development: [], effects: [], socialIdentity: '大学生', residentLocation: { path: ['大学'] },
      },
      extra: { chuanshu: { instance_active: true, profile_prepared: true, field_locks: { 'variable.clothing.shoes': { locked: true, origin: 'user' } } } },
      location,
    }],
    world: { location, location_initialized: true, time: '2026-10-28T23:59:00.000Z', calendar: { enabled: true } },
  });

  const completeOutput = {
    narrative: '周老师听见询问后停下手中的登记册，抬头看向服务台，耐心说明今晚的闭馆时间。她回答后将书籍放回书车，阅览区仍保持安静，学生点头表示明白。',
    elapsedMinutes: 1,
    sceneProgression: { action: 'continue', title: '阅览区问答', summary: '询问闭馆时间', goal: '了解闭馆安排', tension: '平静' },
    world: {},
    player: { behavior: '询问闭馆时间', pose: { upper: '面向周老师', lower: '站立' } },
    characterChanges: [],
    replies: [{ id: 'synthetic-zhou', name: '周老师', text: '今晚九点闭馆。' }],
    spatialChanges: [
      { character_id: 'synthetic-zhou', action: 'stay' },
      { character_id: 'synthetic-lin', action: 'stay' },
    ],
    eventChanges: [],
  };
  const providerResults = [
    {
      content: '让我先分析玩家意图与场景安排。需要考虑角色关系、地点以及剧情风险，然后再决定如何回复。',
      finish_reason: 'stop',
    },
    { content: JSON.stringify(completeOutput), finish_reason: 'length' },
    { content: JSON.stringify(completeOutput), finish_reason: 'stop' },
  ];
  providerResults.unshift({...providerResults[0]}, {...providerResults[0]});
  let providerCallCount = 0;
  runtime.provider.request = async () => {
    providerCallCount += 1;
    return ({
    ...providerResults.shift(), model: 'synthetic-turn-output-parsing',
    usage: { input_tokens: 25, output_tokens: 50, total_tokens: 75 },
    attempt_id: `synthetic-turn-output-${providerResults.length}`,
    });
  };
  const connection = await runtime.connections.save(ownerId, {
    name: 'synthetic-turn-output-parsing', provider: 'test',
    base_url: 'http://127.0.0.1:9/v1', chat_model: 'synthetic-turn-output-parsing', api_key: 'local-test-key',
  });
  await runtime.connections.setActive(ownerId, connection.id);

  async function play(turnId, action, advancePolicy = 'stay') {
    const queued = await runtime.stories.queueTurn(ownerId, story.id, {
      turn_id: turnId, action, advance_policy: advancePolicy, base_revision: story.revision,
      branch_id: story.current_branch_id,
    });
    runtime.queue.wake();
    for (let attempt = 0; attempt < 200; attempt += 1) {
      const job = await runtime.jobs.get(ownerId, queued.job_id);
      if (['ready', 'failed', 'cancelled','interrupted_unknown'].includes(job.status)) {
        if (job.status === 'ready') story = await runtime.stories.get(ownerId, story.id);
        return job;
      }
      await delay(25);
    }
    throw new Error(`story turn did not finish: ${turnId}`);
  }

  const proseJob = await play('narrative-only-output', '我向周老师询问今晚几点闭馆。');
  assert.equal(proseJob.status, 'failed');
  assert.equal(providerCallCount,3);
  assert.equal(proseJob.error.code, 'turn_json_invalid');
  assert.equal(proseJob.error.diagnostics[0].code, 'turn_json_invalid');
  assert.equal(proseJob.error.diagnostics[0].finish_reason, 'stop');
  assert.equal((await runtime.stories.get(ownerId, story.id)).revision, 0, 'narrative-only output cannot create a turn');
  assert.equal((await runtime.stories.turnReceipt(ownerId, story.id, 'narrative-only-output')).status, 'failed');

  const completeJob = await play('complete-json-with-length', '请周老师说明闭馆时间。');
  assert.equal(completeJob.status, 'ready', JSON.stringify(completeJob.error));
  const receipt = await runtime.stories.turnReceipt(ownerId, story.id, 'complete-json-with-length');
  assert.equal(receipt.status, 'committed');
  assert.equal(receipt.receipt.finish_reason, 'length');
  assert.equal((await runtime.stories.get(ownerId, story.id)).revision, 1);
  const firstMessages = story.state.world.messages.filter((message) => message.turn_id === 'complete-json-with-length' && ['action', 'narrative', 'reply'].includes(message.type));
  assert.equal(firstMessages.length, 3);
  assert.equal(firstMessages[0].story_time.time, '2026-10-28T23:59:00.000Z');
  assert.equal(firstMessages[0].story_time.elapsed_minutes, 0);
  for (const message of firstMessages.slice(1)) {
    assert.equal(message.story_time.time, '2026-10-29T00:00:00.000Z');
    assert.equal(message.story_time.elapsed_minutes, 1);
    assert.match(message.story_time.label, /2026年10月29日/u);
  }
  const nextJob = await play('next-clock-snapshot', '我点头表示知道了。');
  assert.equal(nextJob.status, 'ready', JSON.stringify(nextJob.error));
  const persisted = await runtime.stories.get(ownerId, story.id);
  const previousNarrative = persisted.state.world.messages.find((message) => message.type === 'narrative' && message.turn_id === 'complete-json-with-length');
  const nextNarrative = persisted.state.world.messages.find((message) => message.type === 'narrative' && message.turn_id === 'next-clock-snapshot');
  assert.equal(previousNarrative.story_time.time, '2026-10-29T00:00:00.000Z');
  assert.equal(nextNarrative.story_time.time, '2026-10-29T00:01:00.000Z');

  const beforeSideAction = await runtime.stories.get(ownerId, story.id);
  const sideActionOutput = structuredClone(completeOutput);
  sideActionOutput.sourceProgression = { advance_cursor: false, reason: 'side_action', event_ids: [] };
  providerResults.push({ content: JSON.stringify(sideActionOutput), finish_reason: 'stop' });
  const sideActionJob = await play('auto-side-action', '我先继续询问闭馆安排。', 'auto');
  assert.equal(sideActionJob.status, 'ready', JSON.stringify(sideActionJob.error));
  const afterSideAction = await runtime.stories.get(ownerId, story.id);
  assert.equal(afterSideAction.state.cursor.next_offset, beforeSideAction.state.cursor.next_offset, 'a side action commits without consuming another source window');

  const beforeInvalidDecision = await runtime.stories.get(ownerId, story.id);
  const invalidDecisionOutput = structuredClone(completeOutput);
  invalidDecisionOutput.sourceProgression = { advance_cursor: false, reason: 'plot_trigger', event_ids: [] };
  providerResults.push({ content: JSON.stringify(invalidDecisionOutput), finish_reason: 'stop' });
  const invalidDecisionJob = await play('auto-invalid-decision', '我继续观察。', 'auto');
  assert.equal(invalidDecisionJob.status,'ready',JSON.stringify(invalidDecisionJob.error));
  const afterInvalidDecision = await runtime.stories.get(ownerId, story.id);
  assert.equal(afterInvalidDecision.revision,beforeInvalidDecision.revision+1);
  assert.equal(afterInvalidDecision.state.cursor.next_offset,beforeInvalidDecision.state.cursor.next_offset);
  assert.equal(afterInvalidDecision.state.world.messages.some((message) => message.turn_id === 'auto-invalid-decision'), true);

  const beforePlotTrigger = await runtime.stories.get(ownerId, story.id);
  const plotTriggerOutput = structuredClone(completeOutput);
  plotTriggerOutput.sourceProgression = { advance_cursor: true, reason: 'plot_trigger', event_ids: [] };
  providerResults.push({ content: JSON.stringify(plotTriggerOutput), finish_reason: 'stop' });
  const plotTriggerJob = await play('auto-plot-trigger', '情节转入闭馆时刻。', 'auto');
  assert.equal(plotTriggerJob.status, 'ready', JSON.stringify(plotTriggerJob.error));
  const afterPlotTrigger = await runtime.stories.get(ownerId, story.id);
  assert.ok(afterPlotTrigger.state.cursor.next_offset > beforePlotTrigger.state.cursor.next_offset, 'a plot trigger consumes the next source window');

  const firstWardrobeOutput = structuredClone(completeOutput);
  firstWardrobeOutput.characterChanges = [
    { id: 'synthetic-zhou', variable: { clothing: { outerwear: '深灰色普通外套' } } },
    { id: 'synthetic-lin', variable: { clothing: { top: '白色日常衬衫', bottom: '浅卡其色休闲裤' } } },
  ];
  providerResults.push({ content: JSON.stringify(firstWardrobeOutput), finish_reason: 'stop' });
  const beforeFirstWardrobeCall = providerCallCount;
  const firstWardrobeJob = await play('wardrobe-continuous-turn-1', '我继续和两位角色聊起图书馆的日常。');
  assert.equal(firstWardrobeJob.status, 'ready', JSON.stringify(firstWardrobeJob.error));
  assert.equal(providerCallCount, beforeFirstWardrobeCall + 1, 'one provider call serves the first wardrobe turn');

  const secondWardrobeOutput = structuredClone(completeOutput);
  secondWardrobeOutput.characterChanges = [
    { id: 'synthetic-zhou', variable: { clothing: { outerwear: '米色薄款普通外套', top: '浅色针织衫' } } },
    { id: 'synthetic-lin', variable: { clothing: { top: '浅蓝色日常上衣', bottom: '深色直筒长裤' } } },
  ];
  providerResults.push({ content: JSON.stringify(secondWardrobeOutput), finish_reason: 'stop' });
  const beforeSecondWardrobeCall = providerCallCount;
  const secondWardrobeJob = await play('wardrobe-continuous-turn-2', '我和她们接着讨论各自的穿搭。');
  assert.equal(secondWardrobeJob.status, 'ready', JSON.stringify(secondWardrobeJob.error));
  assert.equal(providerCallCount, beforeSecondWardrobeCall + 1, 'one provider call serves the second wardrobe turn');

  const refreshedWardrobeStory = await runtime.stories.get(ownerId, story.id);
  const refreshedZhou = refreshedWardrobeStory.state.world.characters.find((character) => character.id === 'synthetic-zhou');
  const refreshedLin = refreshedWardrobeStory.state.world.characters.find((character) => character.id === 'synthetic-lin');
  assert.equal(refreshedZhou.variable.clothing.outerwear, '米色薄款普通外套');
  assert.equal(refreshedZhou.variable.clothing.top, '浅色针织衫');
  assert.equal(refreshedLin.variable.clothing.top, '浅蓝色日常上衣');
  assert.equal(refreshedLin.variable.clothing.bottom, '深色直筒长裤');
  assert.equal(refreshedZhou.variable.clothing.shoes, '平底鞋');
  assert.equal(refreshedLin.variable.clothing.shoes, '运动鞋');
  assert.equal(refreshedZhou.extra.chuanshu.field_locks['variable.clothing.shoes'].locked, true);
  assert.equal(refreshedLin.extra.chuanshu.field_locks['variable.clothing.shoes'].locked, true);

  const beforeInvalidPatch = await runtime.stories.get(ownerId, story.id);
  const invalidPatchOutput = structuredClone(completeOutput);
  invalidPatchOutput.characterChanges = [{
    id: 'synthetic-zhou',
    variable: { unsupported_canary: 'SENSITIVE_CANARY',attitude:'愿意帮忙' },
    temporary:{extraKey:'SENSITIVE_CANARY',pose:{upper:'倚在桌旁'}},
  },{id:'no-such-person',temporary:{behavior:'SENSITIVE_CANARY'}},null
  ];
  invalidPatchOutput.spatialChanges=[{character_id:'missing',action:'move'}];
  invalidPatchOutput.replies=[{id:'synthetic-zhou',text:' '},null];
  invalidPatchOutput.eventChanges='no changes';
  invalidPatchOutput.world={timeNote:'天快亮了'};
  invalidPatchOutput.possibilityToggles=[{character_id:'absent',id:'invalid'}];
  providerResults.push({ content: JSON.stringify(invalidPatchOutput), finish_reason: 'stop' });
  const beforeInvalidPatchCall = providerCallCount;
  const invalidPatchJob = await play('unsupported-variable-diagnostic', '我问周老师现在几点了。');
  assert.equal(providerCallCount, beforeInvalidPatchCall + 1, 'the partially usable patch has one provider call and no automatic resend');
  assert.equal(invalidPatchJob.status,'ready',JSON.stringify(invalidPatchJob.error));
  const afterInvalidPatch = await runtime.stories.get(ownerId, story.id);
  assert.equal(afterInvalidPatch.revision,beforeInvalidPatch.revision+1);
  const updated=afterInvalidPatch.state.world.characters.find(c=>c.id==='synthetic-zhou');
  assert.equal(updated.variable.attitude,'愿意帮忙');
  assert.equal(updated.temporary.pose.upper,'倚在桌旁');
  assert.equal(afterInvalidPatch.state.world.timeNote,'天快亮了');
  assert.ok(!JSON.stringify(afterInvalidPatch).includes('SENSITIVE_CANARY'));
  assert.equal(afterInvalidPatch.state.cursor.next_offset,beforeInvalidPatch.state.cursor.next_offset);
  assert.equal(afterInvalidPatch.state.world.messages.some((message) => message.turn_id === 'unsupported-variable-diagnostic'), true);

  const beforePatch = await runtime.stories.get(ownerId,story.id);
  const calls = providerCallCount;
  providerResults.push(
    {content:'{"narrative":',finish_reason:'length'},
    {content:JSON.stringify({narrative:'阅览室的玻璃门缓慢地向走廊一侧打开。'.repeat(5),elapsedMinutes:88}),finish_reason:'stop'},
    {content:JSON.stringify({narrative:'她抬起手，示意等一等。',player:{pose:{upper:'抬手'}},
      characterChanges:[{id:'synthetic-zhou',temporary:{expression:'略显疑惑'}}]}),finish_reason:'stop'}
  );
  const repaired=await play('compact-retry','我抬手示意。','auto');
  assert.equal(repaired.status,'ready',JSON.stringify(repaired.error));
  assert.equal(providerCallCount,calls+3);
  const afterPatch=await runtime.stories.get(ownerId,story.id);
  const prev=beforePatch.state.world, next=afterPatch.state.world;
  assert.equal(afterPatch.revision,beforePatch.revision+1);
  assert.deepEqual(next.location,prev.location);
  assert.deepEqual(next.scene,prev.scene);
  assert.equal(next.time,prev.time);
  assert.equal(next.elapsed_minutes,prev.elapsed_minutes);
  assert.equal(next.player.pose.upper,'抬手');
  assert.equal(next.player.pose.lower,prev.player.pose.lower);
  assert.equal(next.characters.find(x=>x.id==='synthetic-zhou').temporary.expression,'略显疑惑');
  assert.deepEqual(next.characters.find(x=>x.id==='synthetic-zhou').variable.clothing,refreshedZhou.variable.clothing);
  assert.equal(afterPatch.state.cursor.next_offset,beforePatch.state.cursor.next_offset);
  const compactReceipt=(await runtime.stories.turnReceipt(ownerId,story.id,'compact-retry')).receipt;
  assert.equal(new Set(compactReceipt.call_info.attempt_ids).size,3);
  assert.equal(compactReceipt.usage.total_tokens,225);
  assert.equal(next.messages.filter(x=>x.turn_id==='compact-retry' && x.type==='narrative').length,1);
  const replay=await runtime.stories.queueTurn(ownerId,story.id,{turn_id:'compact-retry',action:'我抬手示意。',advance_policy:'auto',base_revision:beforePatch.revision,branch_id:beforePatch.current_branch_id});
  assert.equal(replay.job_id,repaired.id);
  assert.equal(providerCallCount,calls+3);

  runtime.provider.request=async()=>{providerCallCount++; throw Object.assign(new Error('synthetic timeout'),{name:'TimeoutError',code:'provider_result_unknown'});};
  assert.equal((await play('unknown-charge','我在原地等候。')).status,'interrupted_unknown');
  assert.equal(providerCallCount,calls+4);
  assert.equal((await runtime.stories.get(ownerId,story.id)).revision,afterPatch.revision);
});
