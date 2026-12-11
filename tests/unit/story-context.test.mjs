import test from 'node:test';
import assert from 'node:assert/strict';
import { buildStoryContext, normalizeGenerationStrategy } from '../../server/services/story-context.mjs';

test('normalizes roleplay strategy to supported policy values while retaining style guidance', () => {
  assert.deepEqual(normalizeGenerationStrategy({ source_fidelity: 'strict', pacing: 'fast', npc_policy: 'source_only', response_detail: 'detailed', style: '克制、少内心独白' }), {
    source_fidelity: 'strict', pacing: 'fast', npc_policy: 'source_only', response_detail: 'detailed', style: '克制、少内心独白',
  });
  assert.deepEqual(normalizeGenerationStrategy({ source_fidelity: 'future', npc_policy: 'unrestricted' }), {
    source_fidelity: 'balanced', pacing: 'balanced', npc_policy: 'source_and_player', response_detail: 'standard',
  });
});

test('builds valid complete JSON context with rules, memories and trigger matches while filtering future material', () => {
  const result = buildStoryContext({
    cursor: { chapter_index: 0, active_end: 18, chapter_title: '第一章', active_window: {
      scene_id: 'source-1', scene_label: '第一章 · 原文场景 1–18',
      sentence_cards: [{ id: 'sentence-1', summary: '店员打开柜台', source_order: 4, citations: [{ start: 4, end: 10, quote: '店员打开了柜台。' }] }]
    } },
    action: '询问店员', sourceText: '店员打开了柜台。', budgetChars: 8000,
    world: {
      prompt: '语气自然，忠于原文。', generationStrategy: { source_fidelity: 'strict', npc_policy: 'source_and_player' },
      scene: { title: '柜台前', summary: '玩家正在询问店员。' },
      worldbook: [
        { id: 'always', text: '营业时间为早八晚九。' },
        { id: 'matched', text: '店员认得旧车票。', triggers: ['店员', '车票'] },
        { id: 'unmatched', text: '车站后台的秘密。', triggers: ['地下室'] },
        { id: 'future', text: '下一章才揭示的真相。', chapter_index: 2 },
      ],
      skills: [{ id: 'dialogue', name: '追问技巧', triggers: ['询问'] }],
      decisionCards: [
        { id: 'branch', title: '询问旧车票' },
        { id: 'canonical-rule', name: '先核对线索', instructions: '先核对已经确认的内容。', state: { checked: false }, enabled: true },
        { id: 'disabled-rule', name: '停用规则', instructions: '不应进入当前上下文。', state: {}, enabled: false },
      ],
      events: [{ id: 'e1', title: '查问营业时间' }], records: [{ text: '玩家在柜台发现旧车票。' }],
      memories: [{ text: '店员曾见过这张车票。' }], eventJumpState: { enabled: true }, eventStoryState: { current: '查问' },
      player: { name: '玩家', background: '来访者' }, location: { path: ['书店'] }, calendar: {},
      characters: [{ id: 'npc1', fixed: { name: '店员', role: '店员', description: '在柜台工作' }, temporary: {}, variable: {}, location: { path: ['书店'] } }],
    },
    recentHistory: [{ role: 'user', content: '我走到柜台前。' }],
    visibleCharacters: [{ id: 'npc1', fixed: { name: '店员', role: '店员', description: '在柜台工作' }, temporary: {}, variable: {}, location: { path: ['书店'] } }],
    visibleEvents: [{ id: 'e1', title: '查问营业时间' }],
  });
  const context = JSON.parse(result.serialized);
  assert.equal(context.author_prompt, '语气自然，忠于原文。');
  assert.equal(context.source_scene.id, 'source-1');
  assert.equal(context.source_sentence_cards,undefined);
  assert.doesNotMatch(result.serialized,/店员打开柜台|sentence-1/);
  assert.deepEqual(context.worldbook.map((item) => item.id), ['always', 'matched']);
  assert.equal(context.skills[0].id, 'dialogue');
  assert.equal(context.decision_cards[0].id, 'branch');
  assert.deepEqual(context.decision_cards.map((item) => item.id), ['branch', 'canonical-rule']);
  assert.deepEqual(context.decision_cards[1].state, { checked: false });
  assert.equal(context.decision_cards[1].instructions, '先核对已经确认的内容。');
  assert.equal(context.records.length, 1);
  assert.equal(context.world_memories.length, 1);
  assert.equal(context.event_jump_state.enabled, true);
  assert.equal(context.event_story_state.current, '查问');
  assert.equal(result.manifest.context_chars, result.serialized.length);
  assert.ok(result.serialized.length <= result.manifest.budget_chars);
  assert.deepEqual(result.manifest.omitted_fields, []);
});

test('keeps roleplay character traits while removing portrait and outfit assets from model context', () => {
  const result = buildStoryContext({
    cursor: { chapter_index: 0, active_end: 20 },
    world: { characters: [], player: { name: '玩家' } },
    visibleCharacters: [{
      id: 'guide',
      fixed: {
        name: '沈砚', gender: '男', personality: '谨慎、寡言，习惯先观察再行动。',
        background: '曾是边城的文书，熟悉旧档案。', identityKeywords: ['文书', '档案'],
        avatar: '/private/guide.png', portrait: { url: '/private/portrait.webp' }, outfit: '礼服', sprite: 'guide-atlas',
      },
      temporary: {}, variable: { clothing: '灰色外套' }, location: { path: ['档案室'] },
    }],
  });
  const [character] = JSON.parse(result.serialized).characters;
  assert.equal(character.fixed.personality, '谨慎、寡言，习惯先观察再行动。');
  assert.equal(character.fixed.background, '曾是边城的文书，熟悉旧档案。');
  assert.deepEqual(character.fixed.identityKeywords, ['文书', '档案']);
  assert.equal('avatar' in character.fixed, false);
  assert.equal('portrait' in character.fixed, false);
  assert.equal('outfit' in character.fixed, false);
  assert.equal('sprite' in character.fixed, false);
  assert.deepEqual(character.variable.clothing, { format: 'legacy', legacy_text: '灰色外套' });
});

test('over-budget contexts remain parseable JSON and report exactly which context fields were omitted', () => {
  const result = buildStoryContext({
    cursor: { chapter_index: 0, active_end: 10, chapter_title: '章' }, budgetChars: 4000,
    world: { prompt: '规则'.repeat(4000), background: '背景'.repeat(1000), worldbook: [{ text: '世界'.repeat(3000) }], player: { name: '玩家' }, characters: [] },
    visibleCharacters: [], recentHistory: [], visibleEvents: [],
  });
  assert.doesNotThrow(() => JSON.parse(result.serialized));
  assert.ok(result.manifest.omitted_fields.includes('worldbook'));
  assert.ok(result.serialized.length <= result.manifest.budget_chars);
});

test('runtime context sends complete same-scene cards and separate followed silhouettes without cutting fields',()=>{
  const description='完整描述'.repeat(2000);const location={path:['城','大厅']};
  const full={id:'a',fixed:{name:'甲',description,body:'高挑'},temporary:{behavior:'阅读',psychology:'平静'},variable:{intimacy:{totalCount:7,partnerCounts:[{name:'乙',count:7}]},clothing:{top:'白衬衫'}},location,context_mode:'full'};
  const away={id:'b',fixed:{name:'乙',description:'不应发送完整档案'},temporary:{behavior:'备课',psychology:'思考课程'},variable:{intimacy:{totalCount:5}},location:{path:['学校','办公室']},context_mode:'silhouette'};
  const result=buildStoryContext({world:{character_policy:'rumu-runtime-v2',player:{},location,memories:[{text:'甲已经被玩家救下，原作死亡没有发生。'}]},cursor:{chapter_index:0,active_end:100},visibleCharacters:[full,away],budgetChars:8000});
  assert.equal(result.context.characters.length,1);assert.equal(result.context.characters[0].fixed.description,description);
  assert.equal(result.context.characters[0].variable.intimacy.totalCount,7);
  assert.equal(result.context.character_silhouettes[0].psychology,'思考课程');assert.equal(result.context.character_silhouettes[0].fixed,undefined);
  assert.ok(result.context.world_memories[0].text.includes('被玩家救下'));assert.equal(result.manifest.omitted_fields.includes('character_details'),false);
});

test('keeps confirmed world memory summaries when new memories exceed the recent tail cap', async () => {
  const {collectMemorySources, parseMemoryCompression} = await import('../../server/services/story-memory-compression.mjs');
  const memories = Array.from({length:8},(_,i)=>({id:`original-${i}`,text:`${i}${'重要线索和未完成的承诺。'.repeat(8)}`}));
  const world = {memories,characters:[]};
  world.memoryCompression = parseMemoryCompression(JSON.stringify({scopes:[{key:'world',summary:['还需要核实旧书的归还记录，不能提前拆开纸箱。']}]}),collectMemorySources(world,{chapter_index:0}));
  world.memories.push(...Array.from({length:30},(_,i)=>({id:`new-${i}`,text:`新增记忆${i}`})));
  const built = buildStoryContext({world,cursor:{chapter_index:0,active_end:0}});
  assert.equal(built.context.world_memories.length,25);
  assert.match(built.context.world_memories[0].id,/^compressed:/);
  assert.equal(built.context.world_memories.at(-1).text,'新增记忆29');
  assert.equal(world.memories.length,38);
});
