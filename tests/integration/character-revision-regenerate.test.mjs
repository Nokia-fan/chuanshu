import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { coverageFixture, candidate, sourceText } from '../browser/fixtures/coverage-runtime.mjs';

async function fixture(t, respond) {
  const c=await coverageFixture({respond,text:sourceText([180,280,310]),story:true});
  t.after(c.cleanup);
  return c;
}
const ready=job=>assert.equal(job.status,'ready',JSON.stringify(job.error||job.result?.failed_batches));
async function getCard(c,job) {
  ready(job);
  assert.equal(job.result.candidate_ids.length,1);
  return c.api('candidates/'+job.result.candidate_ids[0]);
}
async function revision(c,target,instructions='年轻一点，换发型和衣服，丰富可能性') {
  const {job_id}=await c.api('card-revisions',{...target,request_id:randomUUID(),instructions},202);
  return c.wait(job_id);
}
const candidateTarget=card=>({target:'candidate',id:card.id,base_data_hash:card.data_hash});
const confirm=(c,job)=>c.api('card-revisions/'+job.id+'/confirm',{});
function incomplete() {
  const row=candidate('阿青',true);
  const {temporary,variable}=row.character;
  variable.clothing.outerwear=variable.clothing.other='';
  temporary.holdingItem='';
  for(const key of ['behavior','expression','expressionKey','psychology','pose']) delete temporary[key];
  delete variable.attitude;
  return row;
}
const repairs={
  'variable.clothing.outerwear':'不应补写的外套','variable.clothing.other':'不应补写的配饰',
  'temporary.behavior':'推开木窗','temporary.expression':'若有所思','temporary.expressionKey':'calm',
  'temporary.psychology':'等待雨停','temporary.pose.upper':'倚着窗台','temporary.pose.lower':'双脚并拢',
  'temporary.holdingItem':'不应补写的车票','variable.attitude':'很有耐心','fixed.name':'不会改名',
  'variable.intimacy.totalCount':99
};
test('重新生成接受按路径直接返回的缺项，保留明确空手、空层，不伪造原文依据',async t=>{
  const c=await fixture(t,p=>p.task==='repair_missing_profile_fields'
    ?{repairs:[{candidate_index:0,fields:repairs}]}:{candidates:[incomplete()]});
  const job=await c.generate({profile_policy:'refresh_existing',retry_count:0});
  const card=await getCard(c,job);
  assert.equal(c.calls.length,2);
  const {payload,wire}=c.calls[1];
  assert.deepEqual(payload.candidates[0].missing_fields.sort(),Object.keys(repairs).filter(k=>
    k.startsWith('temporary.') && k!=='temporary.holdingItem'||k==='variable.attitude').sort());
  assert.doesNotMatch(JSON.stringify(wire.messages),/source_id|rationale|evidence_id|chapter_index/);
  const {fixed,temporary,variable}=card.data.character;
  assert.equal(fixed.name,'阿青');
  assert.equal(temporary.behavior,'推开木窗');
  assert.equal(temporary.pose.lower,'双脚并拢');
  assert.equal(variable.attitude,'很有耐心');
  assert.equal(temporary.holdingItem,'');
  assert.equal(variable.clothing.outerwear,'');
  assert.equal(variable.clothing.other,'');
  assert.equal(variable.intimacy.totalCount,0);
  assert.ok(card.data.inferred_fields.some(e=>e.field==='temporary.pose.upper'&&e.citation_ids.length===0));
  assert.equal(card.data.field_evidence.some(e=>e.field==='temporary.pose.upper'),false);
});
test('重新生成继承原有正则、选章和零宽边界，指定别名不要求小说出现人工命名',async t=>{
  const c=await fixture(t,p=>({candidates:[candidate(p.target_names[0])]}));
  const base=await getCard(c,await c.generate({keyword_spec:{patterns:['阿青|林溪'],left_chars:0,right_chars:24,align_mode:'exact'},
    selected_chapter_indices:[0,2],target_names:['旅人甲','旅人乙'],candidate_limit:1,retry_count:0}));
  const input={profile_policy:'refresh_existing',target_names:['旅人甲'],regenerate_candidate_id:base.id,
    base_data_hash:base.data_hash,retry_count:0,selected_chapter_indices:[1],keyword_spec:{patterns:['旅人甲'],left_chars:500,right_chars:500}};
  const fresh=await getCard(c,await c.generate(input));
  assert.notEqual(fresh.id,base.id);
  assert.equal(fresh.data.character.fixed.name,'旅人甲');
  assert.equal(fresh.data.specified_name,'旅人甲');
  assert.deepEqual(c.calls[1].payload.source_ranges,c.calls[0].payload.source_ranges);
  assert.equal(c.calls.length,2);
  assert.deepEqual(fresh.data.source.ranges,base.data.source.ranges);
  assert.equal((await c.api('candidates/'+base.id)).data_hash,base.data_hash);
  await c.api('generation-jobs',{...c.scope,...input,base_data_hash:'stale',request_id:randomUUID()},409);
  await c.api('generation-jobs',{...c.scope,...input,target_names:['另一人'],request_id:randomUUID()},409);
  assert.equal(c.calls.length,2);
});
test('候选修改保留既有条件和记忆，新增默认关闭，支持点路径、分组及数字年龄，确认零调用',async t=>{
  const c=await fixture(t,p=>p.target?{patch:{
    'fixed.age':22,'fixed.name':'未授权','variable.hairStyle':'短发',
    variable:{clothing:{top:'格纹衬衣',extra:'不可写'},possibilities:[
      {condition:'再见白鹭',prompt:'先仔细看它的脚环',enabled:true,id:'provider'},
      {condition:'听见钟声',prompt:'数着钟声停下脚步',enabled:true,id:'new'}],memories:[]}
  }}:{candidates:[candidate('阿青',true)]});
  const card=await getCard(c,await c.generate());
  const {variable:prior}=card.data.character;
  assert.equal(prior.possibilities.length,1);
  const job=await revision(c,candidateTarget(card));
  ready(job);
  const {payload}=c.calls[1];
  assert.ok(payload.editable.variable.includes('possibilities'));
  assert.ok(payload.card.variable.possibilities[0].condition);
  assert.ok(payload.card.variable.possibilities[0].prompt);
  assert.doesNotMatch(JSON.stringify(payload.card),/citation|memories|enabled|last_turn_id|"id":/);
  assert.equal((await c.api('candidates/'+card.id)).data_hash,card.data_hash);
  const updated=(await confirm(c,job)).candidate;
  const {variable,fixed}=updated.data.character;
  assert.equal(fixed.name,'阿青');
  assert.equal(fixed.age,'22');
  assert.deepEqual(variable.memories,prior.memories);
  assert.equal(variable.hairStyle,'短发');
  assert.equal(variable.clothing.top,'格纹衬衣');
  assert.equal(variable.clothing.bottom,prior.clothing.bottom);
  assert.equal(variable.clothing.extra,undefined);
  assert.equal(variable.possibilities.length,2);
  assert.equal(variable.possibilities[0].id,prior.possibilities[0].id);
  assert.equal(variable.possibilities[0].prompt,'先仔细看它的脚环');
  assert.ok(variable.possibilities.every(p=>p.enabled===false && p.id!=='new'));
  assert.deepEqual(variable.possibilities,job.result.after.variable.possibilities);
  assert.deepEqual((await c.api('candidates/'+card.id)).data.character,updated.data.character);
  await c.api('card-revisions/'+job.id+'/confirm',{},409);
  assert.equal(c.calls.length,2);
});
test('实例修改保留可能性开关、手工锁与未请求项，模型无权启用和删除',async t=>{
  const c=await fixture(t,()=>({patch:{fields:{
    fixed:{role:'不准改'},variable:{clothing:{top:'锁定勿改',bottom:'长裤'},
      possibilities:[{index:1,condition:'下起大雨',prompt:'挪开书本',enabled:false},{condition:'门铃响',prompt:'走去开门'}]}
  }}}));
  const {character}=candidate('阿青');
  character.id='qa-actor';
  character.variable.possibilities=[{id:'p_old',condition:'雨天',prompt:'撑起伞',enabled:true},
    {id:'p_other',condition:'停电',prompt:'取出蜡烛',enabled:false}];
  character.extra={chuanshu:{field_locks:{'fixed.role':{locked:true},'variable.clothing.top':{locked:true}}}};
  const story=await c.runtime.stories.create(c.owner,{workspace_id:c.ws.id,document_id:c.document.id,characters:[character]});
  const job=await revision(c,{target:'character',id:character.id,story_id:story.id,base_revision:story.revision},'换裤子，改第一条并添加门铃条件');
  ready(job);
  const updated=(await confirm(c,job)).story;
  const {fixed,variable}=updated.state.world.characters[0];
  assert.equal(fixed.role,character.fixed.role);
  assert.equal(variable.clothing.top,character.variable.clothing.top);
  assert.equal(variable.clothing.bottom,'长裤');
  assert.deepEqual(variable.possibilities[0],{id:'p_old',condition:'下起大雨',prompt:'挪开书本',enabled:true});
  assert.deepEqual(variable.possibilities[1],character.variable.possibilities[1]);
  assert.equal(variable.possibilities[2].enabled,false);
  assert.equal(c.calls.length,1);
});

test('旧版本已付费的同一批次补写回执，经明确重试直接重验，不再次请求模型',async t=>{
  const c=await fixture(t,p=>p.task==='repair_missing_profile_fields'
    ?{repairs:[{candidate_index:0,fields:{}}]}:{candidates:[incomplete()]});
  const failed=await c.generate({profile_policy:'refresh_existing',retry_count:0});
  assert.equal(failed.status,'failed');
  assert.equal(c.calls.length,2);
  // Simulate a pre-upgrade job with a good response marked failed by the old validator.
  const db=c.runtime.db;
  const prior=await db.get('SELECT * FROM job_batches WHERE job_id=? AND batch_index=0',[failed.id]);
  assert.equal(prior.repair_status,'failed');
  const raw=JSON.parse(prior.repair_result_json);
  raw.content=JSON.stringify({repairs:[{candidate_index:0,fields:repairs}]});
  await db.run('UPDATE job_batches SET repair_result_json=? WHERE job_id=? AND batch_index=0',[JSON.stringify(raw),failed.id]);
  const next=await c.api('jobs/'+failed.id+'/retry',{acknowledge_duplicate_charge:false},202);
  const card=await getCard(c,await c.wait(next.id));
  assert.equal(card.data.character.temporary.behavior,'推开木窗');
  assert.equal(card.data.character.temporary.holdingItem,'');
  assert.equal(c.calls.length,2);
  const replay=await db.get('SELECT * FROM job_batches WHERE job_id=? AND batch_index=0',[next.id]);
  assert.equal(replay.repair_status,'result_saved');
  assert.equal(replay.result_json,prior.result_json);
  assert.equal(replay.repair_result_json,JSON.stringify(raw));
  assert.equal((await c.api('jobs/'+failed.id)).status,'failed');
});
test('补写收到伪造引用不能当作直接值，缺口仍在时显式重试只补一次',async t=>{
  const c=await fixture(t,(p,n)=>{
    if(p.task==='repair_missing_profile_fields') return {repairs:[{candidate_index:0,fields:{
      'fixed.appearance':n===2?{value:'五官清秀',rationale:'说得很清楚',quote:'不存在的句子',source_id:'fake'}:'五官清秀'
    }}]};
    const row=candidate('阿青');
    delete row.character.fixed.appearance;
    return {candidates:[row]};
  });
  const failed=await c.generate({profile_policy:'refresh_existing',retry_count:0});
  assert.equal(failed.status,'failed');
  assert.equal(c.calls.length,2);
  const next=await c.api('jobs/'+failed.id+'/retry',{acknowledge_duplicate_charge:false},202);
  const card=await getCard(c,await c.wait(next.id));
  assert.equal(card.data.character.fixed.appearance,'五官清秀');
  assert.equal(c.calls.length,3);
  assert.equal(c.calls[2].payload.task,'repair_missing_profile_fields');
});
test('修改建议不会拿到未来规则或改动隐藏条件，保留旧回合去重字段', async t=>{
  const c=await fixture(t,()=>({patch:{variable:{possibilities:[{condition:'下雨',prompt:'合上窗户'}]}}}));
  const {character}=candidate('阿青');
  character.id='old-actor';
  const story=await c.runtime.stories.create(c.owner,{workspace_id:c.ws.id,document_id:c.document.id,characters:[character]});
  const next=structuredClone(story.state);
  const known_from={chapter_index:2,end:310,document_revision:c.document.source_revision};
  next.world.characters[0].variable.possibilities=[
    {id:'p_1',enabled:true,condition:'下雨',prompt:'打开伞',last_turn_id:'turn-mock'},
    {id:'p_2',enabled:false,condition:'尚未公开的事',prompt:'未来提示词',known_from}
  ];
  const edited=await c.runtime.stories.commitPreparedRevision(c.owner,story,next);
  const job=await revision(c,{target:'character',id:character.id,story_id:story.id,base_revision:edited.revision},'修改下雨时的反应');
  ready(job);
  assert.doesNotMatch(JSON.stringify(c.calls[0].wire.messages),/尚未公开|未来提示词|turn-mock/);
  const result=await confirm(c,job);
  const rows=result.story.state.world.characters[0].variable.possibilities;
  assert.equal(rows[0].last_turn_id,'turn-mock');
  assert.equal(rows[0].prompt,'合上窗户');
  assert.deepEqual(rows[1],next.world.characters[0].variable.possibilities[1]);
});

test('可辨认的局部改动独立预览，错误类型仅保留原值并提示，受保护字段永不接受', async t=>{
  const c=await fixture(t,p=>p.target?{patch:{
    fixed:{name:'不可改',age:{value:22,source:'无效结构'},identityKeywords:'旅人、修表师'},
    'variable.hairStyle':'齐耳短发',variable:{memories:['不写'],possibilities:{condition:'钟表停摆',prompt:'对照怀表校准时间'}}
  }}:{candidates:[candidate('阿青',true)]});
  const base=await getCard(c,await c.generate());
  const job=await revision(c,candidateTarget(base));
  ready(job);
  assert.deepEqual(job.result.skipped_fields,['fixed.age']);
  const saved=(await confirm(c,job)).candidate.data.character;
  assert.equal(saved.fixed.name,'阿青');
  assert.equal(saved.fixed.age,base.data.character.fixed.age);
  assert.deepEqual(saved.variable.memories,base.data.character.variable.memories);
  assert.deepEqual(saved.fixed.identityKeywords,['旅人','修表师']);
  assert.equal(saved.variable.hairStyle,'齐耳短发');
  assert.equal(saved.variable.possibilities.length,2);
  assert.equal(c.calls.length,2);
});

test('候选遗漏事实只回看选择范围内的原文，新增记忆需确认，既有证据完整且只调用一次',async t=>{
  const text=['第一章 误会\n阿青声称外馆的内奸是另一个人。阿青小时候曾救过一只白鹭。',
    '第二章 误传\n无关章节不能送出。阿青也许听说了内奸。',
    '第三章 证实\n阿青自己才是那个内奸。她暗中转交了名册，故意转移嫌疑。'].join('\n');
  const c=await coverageFixture({text,respond:p=>p.target?{patch:{
    memory_additions:['作为内奸转交名册，曾故意转移嫌疑。',{id:'evil',text:'作为内奸转交名册，曾故意转移嫌疑。'},'小时候曾救过一只白鹭'],
    variable:{memories:[],clothing:{top:'蓝色衬衣'}}
  }}:{candidates:[candidate('阿青',true)]}});
  t.after(c.cleanup);
  const base=await getCard(c,await c.generate({selected_chapter_indices:[0,2]}));
  assert.equal(base.data.character.variable.memories.length,1);
  const job=await revision(c,candidateTarget(base),'没有作为内奸的信息');
  ready(job);
  const sent=c.calls[1].payload;
  const original=sent.source_ranges.map(x=>x.text).join('');
  assert.match(original,/阿青声称/);
  assert.match(original,/自己才是那个内奸/);
  assert.doesNotMatch(original,/无关章节/);
  assert.equal(sent.character_name,'阿青');
  assert.deepEqual(sent.known_events,['小时候曾救过一只白鹭']);
  assert.doesNotMatch(JSON.stringify(sent),/chapter_id|source_id|citation_ids|document_revision|evidence_id|field_evidence/);
  assert.deepEqual(job.result.memory_additions,['作为内奸转交名册，曾故意转移嫌疑。']);
  assert.equal(job.result.before.variable.memories,undefined);
  assert.equal((await c.api('candidates/'+base.id)).data_hash,base.data_hash);
  const saved=(await confirm(c,job)).candidate;
  const reread=await c.api('candidates/'+base.id);
  assert.equal(saved.data_hash,reread.data_hash);
  assert.deepEqual(reread.data.character.variable.memories[0],base.data.character.variable.memories[0]);
  assert.equal(reread.data.character.variable.memories.length,2);
  assert.equal(reread.data.character.variable.memories[1].source,'manual');
  assert.notEqual(reread.data.character.variable.memories[1].id,'evil');
  assert.equal(reread.data.character.variable.clothing.top,'蓝色衬衣');
  assert.deepEqual(reread.data.citations,base.data.citations);
  await c.api('card-revisions/'+job.id+'/confirm',{},409);
  assert.equal(c.calls.length,2);
});
test('只有补写记忆也可预览确认，空建议绝不展示为可保存的改动',async t=>{
  let attempt=0;
  const c=await fixture(t,p=>p.target?(++attempt===1?{patch:{}}:{patch:{memory_additions:['曾经受托保管旧站的钥匙。']}}):{candidates:[candidate('阿青',true)]});
  const base=await getCard(c,await c.generate());
  const empty=await revision(c,candidateTarget(base),'没有受托保管钥匙的经历');
  ready(empty);
  assert.equal(empty.result.no_changes,true);
  assert.equal(empty.result.patch,undefined);
  await c.api('card-revisions/'+empty.id+'/confirm',{},409);
  assert.equal((await c.api('candidates/'+base.id)).data_hash,base.data_hash);
  const changed=await revision(c,candidateTarget(base),'没有受托保管钥匙的经历');
  ready(changed);
  assert.deepEqual(changed.result.patch,{});
  const saved=(await confirm(c,changed)).candidate;
  assert.equal(saved.data.character.variable.memories.at(-1).text,'曾经受托保管旧站的钥匙。');
  assert.equal(c.calls.length,3);
});
test('外形编辑不带原文和记忆，禁止顺手写入未授权事件',async t=>{
  const c=await fixture(t,p=>p.target?{patch:{memory_additions:['不应添加的东西'],variable:{hairStyle:'低马尾'}}}:{candidates:[candidate('阿青',true)]});
  const base=await getCard(c,await c.generate());
  const edit=await revision(c,candidateTarget(base),'换成低马尾');
  ready(edit);
  assert.equal(c.calls[1].payload.source_ranges,undefined);
  assert.equal(c.calls[1].payload.known_events,undefined);
  assert.equal(edit.result.memory_additions,undefined);
  const saved=(await confirm(c,edit)).candidate;
  assert.deepEqual(saved.data.character.variable.memories,base.data.character.variable.memories);
});
test('实例只追加，未到场的后文与不可见记忆均不参与，只保留原有条目再追加',async t=>{
  const c=await fixture(t,()=>({patch:{memory_additions:['答应帮邻居找回车票。']}}));
  const {character}=candidate('阿青');
  character.id='memory-scope';
  const story=await c.runtime.stories.create(c.owner,{workspace_id:c.ws.id,document_id:c.document.id,characters:[character]});
  const next=structuredClone(story.state);
  const original=[{id:'m_old',text:'曾到过车站',source:'manual'},
    {id:'m_future',text:'这条仍然不可见',known_from:{document_revision:c.document.source_revision,chapter_index:2,offset:309}}];
  next.world.characters[0].variable.memories=original;
  const saved=await c.runtime.stories.commitPreparedRevision(c.owner,story,next);
  const job=await revision(c,{target:'character',id:character.id,story_id:saved.id,base_revision:saved.revision},'补充记忆，答应帮邻居找回车票');
  ready(job);
  assert.equal(c.calls[0].payload.source_ranges,undefined);
  assert.deepEqual(c.calls[0].payload.known_events,['曾到过车站']);
  assert.doesNotMatch(JSON.stringify(c.calls[0].wire.messages),/这条仍然不可见/);
  const after=(await confirm(c,job)).story;
  const rows=after.state.world.characters[0].variable.memories;
  assert.deepEqual(rows.slice(0,2),original);
  assert.equal(rows.length,3);
  assert.equal(rows[2].text,'答应帮邻居找回车票。');
  assert.equal(c.calls.length,1);
});
