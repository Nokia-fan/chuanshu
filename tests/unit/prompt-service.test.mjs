import { readStoryInstructions } from '../../server/services/story-instructions.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { PromptService, promptMessage, renderPrompt } from '../../server/services/prompt-service.mjs';
import { ProviderClient } from '../../server/services/provider-client.mjs';

function harness() {
  const rows = new Map();
  const db = {
    async get(sql, [owner]) { return rows.get(`${owner}:${sql.includes("key='system_prompt'") ? 'legacy' : 'templates'}`) || null; },
    async run(_sql, [owner, json, _time, revision]) {
      const key = `${owner}:templates`, row = rows.get(key);
      if (row && row.revision !== revision) return { changes: 0 };
      rows.set(key, { value_json: json, revision: (row?.revision || 0) + 1 }); return { changes: 1 };
    }
  };
  return { service: new PromptService(db), rows };
}

test('basic prompts expose defaults, preserve other templates, isolate owners, and restore one default', async () => {
  const { service } = harness();
  const initial = await service.get('a');
  assert.equal(initial.mode, 'basic');
  assert.ok(initial.templates.character_generation.value.includes('体态'));
  const saved = await service.save('a', { base_revision: 0, templates: { story: '全局 {{targetName}}', character_runtime: '完整动态 JSON' } });
  assert.equal(saved.revision, 1);
  assert.equal(saved.templates.story.value, '全局 {{targetName}}');
  assert.equal((await service.get('b')).revision, 0);
  await assert.rejects(service.save('a', { base_revision: 0, templates: { story: '旧页面' } }), { code: 'prompt_revision_conflict' });
  const restored = await service.save('a', { base_revision: 1, templates: { story: null } });
  assert.equal(restored.templates.story.customized, false);
  assert.equal(restored.templates.character_runtime.value, '完整动态 JSON');
});

test('character profile prompts gently prefer useful general details without sentence or prose caps', () => {
  const prompts = ['character_generation', 'character_generation_legacy', 'character_runtime', 'generation_repair']
    .map((key) => promptMessage(key).content);
  for (const prompt of prompts) {
    assert.match(prompt, /简洁/u);
    assert.match(prompt, /通用/u);
    assert.doesNotMatch(prompt, /description.{0,12}一句话|background.{0,12}一句话|固定资料.{0,30}(?:字数上限|长度上限|码点上限)/u);
  }
});

test('new character prompt keys distinguish the initial appearance from the source ending and preserve refresh state', () => {
  for (const key of ['character_generation', 'character_generation_legacy']) {
    const prompt = promptMessage(key).content;
    assert.match(prompt, /初始/u);
    assert.match(prompt, /原文末尾|最终状态/u);
    assert.match(prompt, /首次出场/u);
    for (const event of ['伤势', '死亡', '成长', '恋爱']) assert.ok(prompt.includes(event), `${key} must exclude later ${event}`);
    if(key==='character_generation_legacy')assert.match(prompt,/initial_fields/u);
    else {
      assert.doesNotMatch(prompt,/initial_fields|field_evidence|citation_ids|citations|\[E\d+\]/u);
      assert.match(prompt,/新卡省略中性默认值/u);
    }
    assert.match(prompt, /刷新已有角色时.*(?:不重置|不生成重置)/u);
  }
});

test('retired prompts are excluded from the live API and remain readable as historical fixtures', async () => {
  const live=await import('../../server/services/prompt-service.mjs');
  assert.equal(Object.keys(live.PROMPT_DEFINITIONS).some(k=>k.startsWith('preparation')),false);
  assert.throws(()=>live.promptMessage('preparation'));
  const {promptMessage}=await import('../fixtures/retired-prompts.mjs');
  const preparation = promptMessage('preparation').content;
  const retry = promptMessage('preparation_retry').content;
  const selection = promptMessage('preparation_selection').content;

  for (const prompt of [preparation, retry, selection]) {
    assert.match(prompt, /一段简洁连贯/u);
    assert.match(prompt, /sentence_cards 默认输出空数组 \[\]/u);
    assert.match(prompt, /逐字连续/u);
    assert.match(prompt, /最短/u);
  }
  assert.match(preparation, /因果/u);
  assert.match(preparation, /人物姓名/u);
  assert.match(preparation, /本批末尾/u);
  assert.match(preparation, /"sentence_cards":\[\]/u);
  assert.match(preparation, /人物.*最多 8 人/u);
  assert.match(preparation, /每批最多 3 条/u);
  assert.match(retry, /revision_instruction 明确要求句子卡/u);
  assert.match(selection, /revision_instruction 明确要求句子卡/u);
});

test('prompt validation is atomic and permits only documented variables', async () => {
  const { service } = harness();
  for (const templates of [{ story: '' }, { story: 'a'.repeat(32001) }, { story: '{{secret}}' }, { no_such: 'x' }]) {
    await assert.rejects(service.save('a', { base_revision: 0, templates }));
    assert.equal((await service.get('a')).revision, 0);
  }
  assert.equal(renderPrompt('{{targetName}}', { targetName: '{{expressionKeys}}' }), '{{expressionKeys}}');
});

test('global then local then program protocol and data are sent without internal prompt metadata', async () => {
  const { service } = harness();
  const snapshot = await service.save('a', { base_revision: 0, templates: { story: '自定义 {{targetName}}', character_generation: '生成 {{candidateLimit}} 人' } });
  const turn = service.apply([{ role: 'system', content: '程序协议 JSON' }, { role: 'user', content: '行动' }], { snapshot, purpose: 'story_turn', localPrompt: '当前故事局部', variables: { targetName: '林遥' } });
  assert.deepEqual(turn.map((x) => x.content), ['自定义 林遥', '【当前故事局部提示词】\n当前故事局部', '程序协议 JSON', '行动']);
  const generated = service.apply([promptMessage('character_generation', { candidateLimit: 3 })], { snapshot, purpose: 'character_generation' });
  assert.deepEqual(generated, [{ role: 'system', content: '生成 3 人' }]);
});

test('provider uses the queued prompt snapshot and accounts for the actual wire messages and output budget', async () => {
  const { service } = harness();
  const snapshot = await service.save('a', { base_revision: 0, templates: { story: '排队时 {{targetName}}' } });
  await service.save('a', { base_revision: 1, templates: { story: '后来修改' } });
  const fetchBefore = globalThis.fetch;
  let wire;
  globalThis.fetch = async (_url, init) => {
    wire = JSON.parse(init.body);
    return new Response(JSON.stringify({ choices: [{ message: { content: '{}' }, finish_reason: 'stop' }] }), { status: 200 });
  };
  try {
    const provider = new ProviderClient({ db: { run: async () => ({ changes: 1 }) }, prompts: service });
    const response = await provider.request({ ownerId: 'a', connection: { base_url: 'https://example.test/v1', model: 'm', id: 'c', api_key: 'synthetic' }, purpose: 'story_turn', jobId: 'j', maxTokens: 16000, messages: [promptMessage('character_runtime')], promptSnapshot: snapshot, localPrompt: '局部', promptVariables: { targetName: '林遥' } });
    const hidden=await readStoryInstructions();
    assert.ok(hidden.text && wire.messages[0].content===hidden.text && wire.messages[0].role==='system');
    assert.equal(wire.messages[1].content,'排队时 林遥');
    assert.equal(wire.messages[2].content, '【当前故事局部提示词】\n局部');
    assert.ok(wire.messages.every((x) => !Object.hasOwn(x, 'prompt_key')));
    assert.equal(wire.max_tokens, 16000);
    assert.equal(response.prompt_revision, 1);
    assert.ok(response.usage.input_tokens > 0);
  } finally { globalThis.fetch = fetchBefore; }
});

test('private story instructions stay out of preview, other requests, storage and echoed output',async()=>{
  const {text,version}=await readStoryInstructions();
  const writes=[], deliveries=[], wire=[];
  const provider=new ProviderClient({db:{run:async(...args)=>{writes.push(args);return {changes:1};}}});
  const params={ownerId:'synthetic',connection:{base_url:'https://example.test/v1',model:'m',id:'c',api_key:'synthetic'},purpose:'story_turn',jobId:'test',messages:[{role:'user',content:'test'}],instructionVersion:version};
  assert.deepEqual((await provider.previewRequest(params)).body.messages,params.messages);
  const original=globalThis.fetch;
  globalThis.fetch=async(_url,init)=>{
    wire.push(JSON.parse(init.body));
    const content=wire.length===1?'{}':JSON.stringify({narrative:text});
    return new Response(JSON.stringify({choices:[{message:{content},finish_reason:'stop'}]}),{status:200});
  };
  try {
    await provider.request({...params,purpose:'generation'});
    assert.deepEqual(wire[0].messages,params.messages);
    await assert.rejects(provider.request({...params,instructionVersion:'stale'}),{code:'story_instruction_changed'});
    await assert.rejects(provider.request({...params,onDelta:x=>deliveries.push(x)}),{code:'turn_instruction_echo'});
    assert.equal(wire.length,2);
    assert.deepEqual(deliveries,[]);
    assert.ok(!JSON.stringify(writes).includes(text.split('\n')[0]));
  } finally {globalThis.fetch=original;}
});

test('compact role guidance reaches generated messages, profile repair and story memory, and can be replaced or restored',async()=>{
  const {service,rows}=harness();
  const client=new ProviderClient({prompts:service});
  const preview=async()=> (await client.previewRequest({ownerId:'a',purpose:'character_generation',connection:{model:'test',base_url:'https://example.test/v1'},messages:[promptMessage('character_generation',{candidateLimit:2})]})).body.messages;
  const initial=await preview();
  assert.equal(initial.length,1);
  const content=initial[0].content;
  assert.match(content,/一次生成2张不同人物.*指定名单须逐人返回.*exclude_names/);
  assert.doesNotMatch(content,/citation_ids|citations|field_evidence/);
  assert.match(content,/condition.*4至12字.*不写开关词、解除条件.*prompt 仅开启时发送/);
  assert.match(content,/8至20字/);
  assert.match(promptMessage('story').content,/memoryAdditions.*8至20字/);
  for(const template of [content,promptMessage('generation_repair').content,promptMessage('character_runtime').content]){
    assert.match(template,/description.*background.*两栏合计尽量不超过30字.*不复述/);
    assert.match(template,/appearance.*颜值.*hairColor.*hairStyle/);
    assert.match(template,/body.*身材.*肩腰比例/);
  }
  await service.save('a',{base_revision:0,templates:{character_generation:'只按自定义模板生成 {{candidateLimit}} 人'}});
  const reloaded=new PromptService(service.db);
  assert.equal((await reloaded.get('a')).revision,1);
  assert.equal(rows.size,1);
  assert.deepEqual(await preview(),[{role:'system',content:'只按自定义模板生成 2 人'}]);
  await service.save('a',{base_revision:1,templates:{character_generation:null}});
  assert.deepEqual(await preview(),initial);
});
