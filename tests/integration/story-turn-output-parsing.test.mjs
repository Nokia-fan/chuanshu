import { tmpdir as testTempDir } from 'node:os';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import { createRuntime } from '../../server.mjs';
import { startBrowserTestRuntime } from '../browser/fixtures/browser-runtime.mjs';

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test('temporary NPC keeps its story identity through dialogue and expires five turns after leaving', async t=>{
  const {runtime,baseUrl,cleanup}=await startBrowserTestRuntime();
  t.after(cleanup);
  const owner=runtime.ownerId;
  const workspace=await runtime.library.createWorkspace(owner,{name:'临时角色期限验收'});
  const {document}=await runtime.documents.importText(owner,workspace.id,{title:'车站对话',text:'第一章 车站\n站务员留在候车厅，窗外是一条长廊。'});
  const connection=await runtime.connections.save(owner,{name:'模拟',provider:'test',base_url:'http://127.0.0.1:9/v1',chat_model:'test',api_key:'synthetic-only'});
  await runtime.connections.setActive(owner,connection.id);
  const hall={path:['车站','候车厅']};
  const corridor={path:['车站','长廊']};
  let story=await runtime.stories.create(owner,{workspace_id:workspace.id,document_id:document.id,world:{location:hall,location_initialized:true}});
  const path=baseUrl+'/api/v1/stories/'+story.id;
  const post=(route,body)=>fetch(path+route,{method:'POST',headers:{origin:baseUrl,'content-type':'application/json'},
    body:JSON.stringify({base_revision:story.revision,branch_id:story.current_branch_id,...body})});
  const edit=await post('/edits',{target:'temporary_npc',patch:{op:'create',name:'站务员'}});
  assert.equal(edit.status,200,await edit.clone().text());
  story=await edit.json();
  const id=story.state.world.characters.find(item=>item.fixed.name==='站务员').id;
  const actor=()=>story.state.world.characters.find(item=>item.id===id);
  let calls=0;
  runtime.provider.request=async({messages})=>{
    calls++;
    const action=messages.at(-1).content;
    const talking=action.includes('我接着问');
    const leaving=action.includes('我走向长廊');
    const context=messages.map(item=>item.content).join('\n');
    if(talking||leaving)assert.ok(context.includes('"id":"'+id+'"'),context);
    else assert.doesNotMatch(context,/"scene_npcs":\[/u);
    return {content:JSON.stringify({
      narrative:talking?'站务员继续说明乘车安排。':leaving?'你走进了长廊。':'长廊里很安静。',elapsedMinutes:1,
      ...(talking?{npcChanges:[{op:'dismiss',id}],spatialChanges:[{character_id:id,action:'none'}],replies:[{id,text:'列车还没到。'}]}:{}),
      ...(leaving?{world:{location:corridor}}:{})
    }),finish_reason:'stop',model:'test'};
  };
  async function turn(action){
    const turnId='npc-ttl-'+(calls+1);
    const response=await post('/turns',{action,turn_id:turnId,advance_policy:'stay'});
    assert.equal(response.status,202,await response.clone().text());
    const {job_id}=await response.json();
    for(let attempt=0;attempt<200;attempt++){
      const job=await runtime.jobs.get(owner,job_id);
      assert.notEqual(job.status,'failed',JSON.stringify(job.error));
      if(job.status==='ready'){
        story=await (await fetch(path)).json();
        return turnId;
      }
      await delay(25);
    }
    assert.fail('turn did not finish');
  }
  for(let round=0;round<7;round++){
    const turnId=await turn('我接着问还有多久发车。');
    assert.equal(actor().temporaryNpc.remainingTurns,5);
    assert.equal(actor().present,true);
    assert.ok(story.state.world.messages.some(m=>m.turn_id===turnId&&m.speaker_id===id));
  }
  await turn('我走向长廊。');
  assert.equal(actor().temporaryNpc.remainingTurns,5);
  assert.deepEqual(story.state.world.location.path,corridor.path);
  for(let remaining=4;remaining>0;remaining--){
    await turn('我查看长廊里的指示牌。');
    assert.equal(actor().temporaryNpc.remainingTurns,remaining);
  }
  await turn('我继续看指示牌。');
  assert.equal(actor(),undefined);
  assert.equal(story.state.world.messages.filter(m=>m.retired_speaker_id===id&&m.display_name==='站务员').length,7);
  assert.equal(calls,13);
});

test('health state survives a fresh story read and custom author rules still reach the provider', async t=>{
  const {runtime,baseUrl,cleanup}=await startBrowserTestRuntime();
  t.after(cleanup);
  const owner=runtime.ownerId;
  const workspace=await runtime.library.createWorkspace(owner,{name:'状态验收'});
  const {document}=await runtime.documents.importText(owner,workspace.id,{title:'雨后',text:'第一章 客栈\n客栈里的旅人推开门。'});
  const authorPrompt='保持单独的作者提示词结构。';
  const actor={id:'guest',fixed:{name:'旅人',role:'过路人'},temporary:{location:{path:['客栈']}},variable:{}};
  let story=await runtime.stories.create(owner,{workspace_id:workspace.id,document_id:document.id,characters:[actor],player:{name:'陆'},world:{location:{path:['客栈']},prompt:authorPrompt}});
  const connection=await runtime.connections.save(owner,{name:'状态模拟',provider:'test',base_url:'http://127.0.0.1:9/v1',chat_model:'test',api_key:'synthetic-only'});
  await runtime.connections.setActive(owner,connection.id);
  let calls=0;
  runtime.provider.request=async ({messages,localPrompt})=>{
    assert.equal(localPrompt,authorPrompt);
    assert.match(messages.map(message=>message.content).join('\n'),/conditionChanges/u);
    const entry=calls++===0
      ? {narrative:'旅人昏倒了。你被雨淋湿后得了感冒。',characterChanges:[{id:'guest',conditionChanges:{unconscious:true,injured:'手臂擦伤'}}],player:{conditionChanges:{ill:'感冒'}}}
      : {narrative:'旅人仍未恢复意识。',replies:[{id:'guest',text:'这句回复应被丢弃。'}]};
    return {content:JSON.stringify({...entry,elapsedMinutes:1}),finish_reason:'stop',model:'synthetic'};
  };
  const path=baseUrl+'/api/v1/stories/'+story.id;
  let previousTag;
  for (const turn of ['first','second']) {
    const res=await fetch(path+'/turns',{method:'POST',headers:{origin:baseUrl,'content-type':'application/json'},body:JSON.stringify({turn_id:'condition-'+turn,action:'我查看旅人的情况。',advance_policy:'stay',base_revision:story.revision,branch_id:story.current_branch_id})});
    assert.equal(res.status,202);
    const {job_id}=await res.json();
    let job;
    for(let i=0;i<120;i++){
      job=await runtime.jobs.get(owner,job_id);
      if(['ready','failed'].includes(job.status))break;
      await delay(30);
    }
    assert.equal(job.status,'ready',JSON.stringify(job.error));
    story=await fetch(path).then(response=>response.json());
    assert.equal(story.state.world.prompt,authorPrompt);
    assert.equal(story.state.world.player.effects[0].label,'生病（感冒）');
    assert.deepEqual(story.state.world.characters[0].temporary.effects.filter(effect=>effect.active).map(effect=>effect.label).sort(),['受伤（手臂擦伤）','失去意识'].sort());
    assert.equal(story.state.world.messages.some(message=>message.type==='reply'),false);
    const transcript=path+'/messages?limit=20&include_summary=1';
    const cachedPage=await fetch(transcript,{headers:previousTag?{'if-none-match':previousTag}:{}});
    assert.equal(cachedPage.status,200);
    const tag=cachedPage.headers.get('etag');
    assert.ok(tag&&tag!==previousTag);
    const unchanged=await fetch(transcript,{headers:{'if-none-match':tag}});
    assert.equal(unchanged.status,304);
    assert.equal(await unchanged.text(),'');
    previousTag=tag;
  }
  assert.equal(calls,2);
});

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
  let wardrobePrompt;
  runtime.provider.request = async ({messages}) => {
    wardrobePrompt = messages.map(message => message.content).join('\n');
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

  const beforeWardrobeSequence = providerCallCount;
  const coat = refreshedZhou.variable.clothing.outerwear;
  const counter = {path:['第一章 图书馆','服务台']};
  for (const [turn, action, narrative, delta, expected, held, destination] of [
    ['warm', '我打开暖气，递给周老师一本杂志。', '暖意渐浓，周老师身上只剩一件浅色针织衫和深色长裤。她接过杂志。', {variable:{clothing:{outerwear:null, shoes:null}},temporary:{holdingItem:'杂志'}}, '', '杂志'],
    ['walk', '我请大家去服务台核对借阅记录。', '三人一起走到服务台。', {}, '', '杂志', counter],
    ['wait', '我指了指阅览区的座位。', '大家回到阅览区，周老师问我是否要看新刊。', {}, '', '杂志', location],
    ['return', '我伸出手，示意该出发了。', '杂志到了我手里。周老师套好米色外套的两袖，扣上纽扣。', {variable:{clothing:{outerwear:coat}},temporary:{holdingItem:null}}, coat, '']
  ]) {
    const characterChanges = Object.keys(delta).length ? [{id:'synthetic-zhou',...delta}] : [];
    const movement = destination ? {world:{location:destination},spatialChanges:['synthetic-zhou','synthetic-lin'].map(character_id => ({character_id,action:'move',location:destination,withPlayer:true}))} : {};
    providerResults.push({content:JSON.stringify({narrative,elapsedMinutes:1,characterChanges,...movement}),finish_reason:'stop'});
    const job = await play('coat-' + turn, action);
    assert.equal(job.status,'ready',JSON.stringify(job.error));
    assert.match(wardrobePrompt,/"outerwear":"无"/u);
    assert.match(wardrobePrompt,/正式角色缺层即未穿，临时角色缺层未知/u);
    assert.match(wardrobePrompt,/衣物遮挡、姿势高差和距离/u);
    const rawWorld=wardrobePrompt.split('当前世界、已解锁规则、场景、地点与角色：').at(-1).split('\n')[0];
    const shown=JSON.parse(rawWorld).characters.find(row=>row.id==='synthetic-zhou');
    const outfit=shown.variable.clothing?.layers || shown.variable.clothing;
    assert.equal(outfit.outerwear,turn==='warm' ? coat : '无');
    assert.equal(outfit.shoes,'平底鞋');
    assert.match(wardrobePrompt,/省略去向；穿回写衣名/u);
    assert.match(wardrobePrompt,/temporary\.holdingItem/u);
    assert.match(wardrobePrompt,/离手填 null 或余下物品，仍持有则省略，换场也保留/u);
    const fresh = await runtime.stories.get(ownerId,story.id);
    const actor = fresh.state.world.characters.find(character => character.id === 'synthetic-zhou');
    assert.deepEqual(actor.variable.clothing,{...refreshedZhou.variable.clothing,outerwear:expected});
    assert.equal(actor.temporary.holdingItem,held);
    if (destination) assert.deepEqual(actor.location.path,destination.path);
    assert.equal(actor.extra.chuanshu.field_locks['variable.clothing.shoes'].locked,true);
  }
  assert.equal(providerCallCount,beforeWardrobeSequence + 4);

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

  async function editPlayer(patch) {
    story = await runtime.stories.edit(ownerId,story.id,{base_revision:story.revision,target:'player',patch});
  }
  await editPlayer({
    behavior:'手记已经写好',pose:{upper:'抱着登记册'},clothing:{top:'浅灰衬衫',shoes:'白鞋'},
    field_locks:{behavior:true,'pose.upper':true,'clothing.shoes':true}
  });
  let lastPrompt;
  runtime.provider.request=async({messages})=>{
    providerCallCount++;
    lastPrompt=messages.map(message=>message.content).join('\n');
    return {
      content:JSON.stringify({
        narrative:'阅览区仍然安静，桌面传来轻响。',elapsedMinutes:1,
        player:{behavior:'合上登记册',pose:{upper:'松开双手',lower:'坐下'},clothing:{top:'深色衬衫',shoes:'皮鞋'}},
        characterChanges:[{id:'synthetic-lin',temporary:{behavior:'另一条行为',pose:{upper:'伸手'}},variable:{clothing:{shoes:'凉鞋'}}}]
      }),
      model:'synthetic-player-locks',finish_reason:'stop',attempt_id:`player-lock-${providerCallCount}`
    };
  };
  assert.equal((await play('independent-player-locks','我留在阅览区。')).status,'ready');
  let player=story.state.world.player;
  assert.equal(player.behavior,'手记已经写好');
  assert.deepEqual(player.pose,{upper:'抱着登记册',lower:'坐下'});
  assert.deepEqual(player.clothing,{top:'深色衬衫',shoes:'白鞋'});
  assert.match(lastPrompt,/"locked_fields":\["behavior","pose.upper","clothing.shoes"\]/u);
  await editPlayer({field_locks:{'pose.upper':false},behavior:'手动改成站在门边'});
  assert.equal((await play('independent-player-unlock','我继续等候。')).status,'ready');
  assert.equal(story.state.world.player.behavior,'手动改成站在门边');
  assert.equal(story.state.world.player.pose.upper,'松开双手');

  story=await runtime.stories.edit(ownerId,story.id,{base_revision:story.revision,target:'player_binding',patch:{character_id:'synthetic-lin'}});
  await editPlayer({
    behavior:'守着书柜',pose:{upper:'抱住书册'},clothing:{shoes:'布鞋'},
    field_locks:{behavior:true,'pose.upper':true,'clothing.shoes':true}
  });
  assert.equal((await play('bound-player-locks','我在书柜旁等。')).status,'ready');
  let character=story.state.world.characters.find(item=>item.id==='synthetic-lin');
  assert.equal(character.temporary.behavior,'守着书柜');
  assert.deepEqual(character.temporary.pose,{upper:'抱住书册',lower:'坐下'});
  assert.equal(character.variable.clothing.shoes,'布鞋');
  assert.match(lastPrompt,/"locked_fields":\["behavior","pose.upper","clothing.shoes"\]/u);

  await editPlayer({field_locks:{behavior:false,'pose.upper':false,'clothing.shoes':false}});
  assert.equal((await play('bound-player-unlock','我环顾阅览区。')).status,'ready');
  character=story.state.world.characters.find(item=>item.id==='synthetic-lin');
  assert.notEqual(character.temporary.behavior,'守着书柜');
  assert.notEqual(character.temporary.pose.upper,'抱住书册');
  assert.notEqual(character.variable.clothing.shoes,'布鞋');
  player=(await runtime.stories.get(ownerId,story.id)).state.world.player;
  assert.deepEqual(player.field_locks,{behavior:true,'clothing.shoes':true});
});
