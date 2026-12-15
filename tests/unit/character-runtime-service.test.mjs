import test from 'node:test';
import assert from 'node:assert/strict';
import { CharacterRuntimeService } from '../../server/services/character-runtime-service.mjs';

function completeCard(id = 'character-1') {
  return {
    id,
    fixed: {
      name: '林遥', gender: '女', role: '旅人', description: '耐心谨慎，习惯先观察再行动。',
      background: '正在寻找约好会合的朋友。', age: '22岁', mbti: 'ISTJ',
      personalityKeywords: ['耐心', '谨慎'], identityKeywords: ['旅人'], hairColor: '黑色',
      appearance: '鹅蛋脸，眉眼清秀。', body: '身形修长，比例匀称。', firstMessage: '',
    },
    temporary: {
      behavior: '在城门口等候', expression: '平静', expressionKey: 'neutral', psychology: '耐心',
      pose: { upper: '双臂自然放松', lower: '站在城门旁' }, holdingItem: '空手',
      location: { path: ['旧城', '城门'] }, effects: [], scheduleExceptions: [],
    },
    variable: {
      hairStyle: '齐肩直发',
      socialIdentity: '旅人',
      clothing: {
        underwear: '中性内搭', underpants: '中性短裤', top: '浅色衬衫', bottom: '深色长裤',
        outerwear: '未穿戴', socks: '灰色短袜', shoes: '黑色布鞋', other: '未佩戴',
      },
      attitude: '愿意交谈', residentLocation: { path: ['旧城', '旅店'] },
      relationship: { affection: 0, trust: 0, familiarity: 0 },
      intimacy: { sexualStatus: '', totalCount: 0, partnerCounts: [] },
      effects: [], memories: [], development: [],
    },
  };
}

function makeStory({ characters = [], revision = 7, policy = '' } = {}) {
  return {
    id: 'story-1', revision, current_branch_id: 'branch-1',
    state: {
      world: { character_policy: policy, characters, location: { path: ['旧城'] }, player: {} },
      cursor: { active_window: { text: '当前原文窗口。' } },
    },
  };
}

function createHarness({ story = makeStory(), candidates = [] } = {}) {
  const calls = { jobs: [], edits: [], snapshots: [], fromSnapshots: 0, provider: [] };
  const stories = {
    async get() { return story; },
    async edit(...args) {
      calls.edits.push(args);
      return { ...story, revision: story.revision + 1 };
    },
  };
  const jobs = {
    async enqueue(...args) {
      calls.jobs.push(args);
      return { id: 'job-1', status: 'queued' };
    },
  };
  const connections = {
    async snapshot(...args) {
      calls.snapshots.push(args);
      return { snapshot_id: 'connection-snapshot' };
    },
    async fromSnapshot() {
      calls.fromSnapshots += 1;
      return { connection_id: 'resolved-connection' };
    },
  };
  const provider = {
    async request(request) {
      calls.provider.push(request);
      return { content: JSON.stringify({ candidates }) };
    },
  };
  return { service: new CharacterRuntimeService({ stories, jobs, connections, provider }), calls, story };
}

function executeJob({ characters, story = makeStory(), id = 'job-1' }) {
  return {
    id, owner_id: 'owner-1', request: {
      story_id: story.id, base_revision: story.revision, branch_id: story.current_branch_id,
      connection_snapshot: { snapshot_id: 'connection-snapshot' }, characters, source_text: '当前原文窗口。',
    },
  };
}

test('enqueue skips a complete runtime-v2 story without jobs, connection lookup, or model calls', async () => {
  const story = makeStory({ characters: [completeCard()], policy: 'rumu-runtime-v2' });
  const { service, calls } = createHarness({ story });

  const result = await service.enqueue('owner-1', story.id, { base_revision: story.revision });

  assert.equal(result.status, 'ready');
  assert.equal(result.job_id, null);
  assert.equal(calls.jobs.length, 0);
  assert.equal(calls.snapshots.length, 0);
  assert.equal(calls.provider.length, 0);
});

test('complete legacy profiles are reused without paid regeneration', async () => {
  const story = makeStory({ characters: [completeCard()], policy: '' });
  const { service, calls } = createHarness({ story });
  assert.equal((await service.enqueue('owner-1', story.id, { base_revision: story.revision })).status, 'ready');
  assert.equal(calls.jobs.length, 0);
  assert.equal(calls.snapshots.length, 0);
});

test('a missing nested field is filled without rewriting siblings, history, or complete fixed fields', async () => {
  const original = completeCard();
  delete original.variable.clothing.socks;
  original.variable.memories = [{ text: '已保存的经历' }];
  const generated = { id: original.id, fixed: { name: original.fixed.name, background: '不应覆盖的背景' }, variable: { clothing: { socks: '蓝色短袜', shoes: '不应覆盖的鞋' }, memories: [] } };
  const story = makeStory({ characters: [original] });
  const { service, calls } = createHarness({ story, candidates: [{ character: generated }] });
  await service.execute(executeJob({ characters: [original], story }));
  const saved = calls.edits[0][2].patch.characters[0];
  assert.equal(saved.variable.clothing.socks, '蓝色短袜');
  assert.equal(saved.variable.clothing.shoes, original.variable.clothing.shoes);
  assert.equal(saved.fixed.background, original.fixed.background);
  assert.deepEqual(saved.variable.memories, original.variable.memories);
  assert.deepEqual(JSON.parse(calls.provider[0].messages[1].content).missing[0].paths, ['variable.clothing.socks']);
  assert.equal(calls.provider[0].maxTokens, 0, 'default max_tokens is 0 indicating unlimited output cap');
  assert.equal(original.variable.clothing.socks, undefined);

  const positiveJob = executeJob({ characters: [original], story });
  positiveJob.request.parameters = { max_tokens: 3000 };
  const { service: positiveService, calls: positiveCalls } = createHarness({ story, candidates: [{ character: generated }] });
  await positiveService.execute(positiveJob);
  assert.equal(positiveCalls.provider[0].maxTokens, 3000, 'explicit positive max_tokens is honored');
});

test('truncated profile output is rejected before committing even if it contains parseable JSON', async () => {
  const original = { id: 'character-1', fixed: { name: '林遥' }, temporary: {}, variable: {} };
  const story = makeStory({ characters: [original] });
  const { service, calls } = createHarness({ story });
  service.provider.request = async () => ({ content: JSON.stringify({ candidates: [{ character: completeCard() }] }), finish_reason: 'length' });
  await assert.rejects(service.execute(executeJob({ characters: [original], story })), { code: 'character_profile_output_truncated' });
  assert.equal(calls.edits.length, 0);
});

test('enqueue rejects a stale base revision before creating a job', async () => {
  const story = makeStory({ characters: [completeCard()], policy: 'rumu-runtime-v2' });
  const { service, calls } = createHarness({ story });

  await assert.rejects(service.enqueue('owner-1', story.id, { base_revision: story.revision - 1 }), (error) => {
    assert.equal(error.status, 409);
    assert.equal(error.code, 'story_revision_conflict');
    return true;
  });
  assert.equal(calls.jobs.length, 0);
  assert.equal(calls.provider.length, 0);
});

test('enqueue uses the fixed runtime target and captures only a chat connection snapshot', async () => {
  const story = makeStory({ characters: [{ id: 'character-1', fixed: { name: '林遥' } }] });
  const { service, calls } = createHarness({ story });

  const result = await service.enqueue('owner-1', story.id, {
    base_revision: story.revision, request_id: 'request-1', connection_id: 'connection-1',
  });

  assert.equal(result.job_id, 'job-1');
  assert.deepEqual(calls.jobs[0].slice(1, 4), [
    'character_runtime', 'character_runtime:story-1', 'request-1',
  ]);
  assert.deepEqual(calls.snapshots, [['owner-1', 'connection-1', 'chat']]);
});

test('execute preserves existing relationship and intimacy counts and commits through the internal runtime target', async () => {
  const existing = {
    id: 'character-1', fixed: { name: '林遥' }, temporary: {},
    variable: {
      relationship: { affection: 23, trust: 41, familiarity: 12, customMetric: 8 },
      intimacy: {
        sexualStatus: '保持距离', totalCount: 9,
        partnerCounts: [{ name: '周衡', count: 6 }, { name: '顾青', count: 3 }],
      },
    },
  };
  const generated = completeCard();
  const story = makeStory({ characters: [existing] });
  const { service, calls } = createHarness({ story, candidates: [{ character: generated }] });

  const result = await service.execute(executeJob({ characters: [existing], story }));

  assert.deepEqual(result, {
    status: 'ready', story_id: 'story-1', story_revision: story.revision + 1, character_ids: ['character-1'],
  });
  assert.equal(calls.provider.length, 1);
  assert.equal(calls.provider[0].purpose, 'character_runtime');
  assert.equal(calls.provider[0].connection.connection_id, 'resolved-connection');
  assert.equal(calls.edits.length, 1);
  assert.equal(calls.edits[0][0], 'owner-1');
  assert.equal(calls.edits[0][1], 'story-1');
  assert.equal(calls.edits[0][2].base_revision, story.revision);
  assert.equal(calls.edits[0][2].target, 'character_runtime');
  assert.equal(calls.edits[0][2].patch.characters.length, 1);
  const saved = calls.edits[0][2].patch.characters[0];
  assert.equal(saved.id, existing.id);
  assert.deepEqual(saved.variable.relationship, existing.variable.relationship);
  assert.deepEqual(saved.variable.intimacy, existing.variable.intimacy);
  assert.deepEqual(calls.edits[0][3], { characterRuntime: true });
});

test('execute rejects a stale revision or branch before resolving a connection or calling the model', async () => {
  const story = makeStory();
  const { service, calls } = createHarness({ story });
  const job = executeJob({ characters: [{ id: 'character-1' }], story });
  job.request.base_revision -= 1;

  await assert.rejects(service.execute(job), (error) => {
    assert.equal(error.status, 409);
    assert.equal(error.code, 'story_revision_conflict');
    return true;
  });
  assert.equal(calls.fromSnapshots, 0);
  assert.equal(calls.provider.length, 0);
  assert.equal(calls.edits.length, 0);
});

test('execute rejects a prepared card without body and does not apply it', async () => {
  const original = { id: 'character-1', fixed: { name: '林遥' }, temporary: {}, variable: {} };
  const incomplete = completeCard();
  delete incomplete.fixed.body;
  const story = makeStory({ characters: [original] });
  const { service, calls } = createHarness({ story, candidates: [{ character: incomplete }] });

  await assert.rejects(service.execute(executeJob({ characters: [original], story })), (error) => {
    assert.equal(error.status, 422);
    assert.equal(error.code, 'character_profile_incomplete');
    assert.ok(error.details.missing.includes('fixed.body'));
    return true;
  });
  assert.equal(calls.edits.length, 0);
});

test('execute rejects changed IDs, duplicate IDs, and omitted characters without applying any card', async (t) => {
  const original = { id: 'character-1', fixed: { name: '林遥' }, temporary: {}, variable: {} };
  const changedId = completeCard('changed-id');
  const duplicate = completeCard();
  const cases = [
    { name: 'changed ID', candidates: [{ character: changedId }], code: 'character_identity_mismatch' },
    { name: 'duplicate ID', candidates: [{ character: duplicate }, { character: structuredClone(duplicate) }], code: 'character_duplicate' },
    { name: 'omitted character', candidates: [], code: 'character_profile_incomplete' },
  ];

  for (const item of cases) {
    await t.test(item.name, async () => {
      const story = makeStory({ characters: [original] });
      const { service, calls } = createHarness({ story, candidates: item.candidates });
      await assert.rejects(service.execute(executeJob({ characters: [original], story })), (error) => {
        assert.equal(error.status, 422);
        assert.equal(error.code, item.code);
        return true;
      });
      assert.equal(calls.edits.length, 0);
    });
  }
});

test('an existing character accepts four empty clothing slots, empty hands and no registered home in one response',async()=>{
  const original=completeCard();
  delete original.variable.clothing;
  delete original.temporary.holdingItem;
  delete original.variable.residentLocation;
  const reply=completeCard();
  for(const slot of ['underwear','underpants','socks','other']) reply.variable.clothing[slot]='';
  reply.temporary.holdingItem='';
  reply.variable.residentLocation={path:[]};
  const story=makeStory({characters:[original]});
  const {service,calls}=createHarness({story,candidates:[{character:reply}]});
  await service.execute(executeJob({characters:[original],story}));
  const card=calls.edits[0][2].patch.characters[0];
  assert.deepEqual(card.variable.clothing,reply.variable.clothing);
  assert.equal(card.temporary.holdingItem,'');
  assert.deepEqual(card.variable.residentLocation,{path:[]});
  assert.deepEqual(card.temporary.location,original.temporary.location);
  const next=createHarness({story:makeStory({characters:[card]})});
  assert.equal((await next.service.enqueue('owner-1',story.id,{base_revision:story.revision})).job_id,null);
  assert.equal(calls.provider.length,1);
  assert.equal(next.calls.snapshots.length,0);
});

test('runtime supplement requests only the remaining character and field, respecting authored fields and the first reply',async()=>{
  const first=completeCard('one'),second=completeCard('two');
  delete first.fixed.appearance;
  delete first.fixed.body;
  delete second.variable.hairStyle;
  first.fixed.description='';
  first.extra={chuanshu:{field_locks:{'fixed.description':{locked:true}}}};
  first.variable.clothing.socks='';
  const story=makeStory({characters:[first,second]});
  const {service,calls}=createHarness({story});
  const payloads=[];
  service.provider.request=async req=>{
    const payload=JSON.parse(req.messages.at(-1).content);
    payloads.push(payload);
    return {content:JSON.stringify({candidates:payloads.length===1?[
      {character:{id:'two',fixed:{name:'林遥'},variable:{hairStyle:'发梢微卷'}}},
      {character:{id:'one',fixed:{name:'林遥',appearance:'明眸',description:'不可覆盖'},variable:{clothing:{socks:'不应穿回'}}}}
    ]:[{character:{id:'one',fixed:{name:'林遥',body:'细长匀称',appearance:'不可覆盖'}}}]})};
  };
  await service.execute(executeJob({characters:[first,second],story}));
  assert.deepEqual(payloads[0].missing,[{id:'one',paths:['fixed.appearance','fixed.body']},{id:'two',paths:['variable.hairStyle']}]);
  assert.equal(payloads.length,2);
  assert.deepEqual(payloads[1].missing,[{id:'one',paths:['fixed.body']}]);
  assert.deepEqual(payloads[1].characters.map(c=>c.id),['one']);
  const cards=calls.edits[0][2].patch.characters;
  assert.equal(cards[0].fixed.appearance,'明眸');
  assert.equal(cards[0].fixed.description,'');
  assert.equal(cards[0].variable.clothing.socks,'');
  assert.equal(cards[0].fixed.body,'细长匀称');
  assert.equal(cards[1].variable.hairStyle,'发梢微卷');
  assert.equal(calls.edits.length,1);
});

test('a branch switch or an unknown provider result never starts an automatic supplement',async()=>{
  for (const kind of ['branch','unknown']) {
    const card=completeCard();delete card.fixed.body;
    const story=makeStory({characters:[card]});
    const {service,calls}=createHarness({story});
    let count=0;
    service.provider.request=async()=>{
      count++;
      if(kind==='unknown')throw Object.assign(new Error('unknown'),{code:'provider_result_unknown'});
      story.current_branch_id='new-branch';
      return {content:JSON.stringify({candidates:[{character:card}]})};
    };
    await assert.rejects(service.execute(executeJob({characters:[card],story})),{code:kind==='branch'?'story_revision_conflict':'provider_result_unknown'});
    assert.equal(count,1);
    assert.equal(calls.edits.length,0);
  }
});
