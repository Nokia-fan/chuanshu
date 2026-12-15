import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { coverageFixture, groupNames, originalSizes, autoReply, candidate, sourceText } from '../browser/fixtures/coverage-runtime.mjs';
import { sourceContext } from '../../server/services/generation-source-plan.mjs';

async function fixture(t,options) {
  const ctx=await coverageFixture(options);
  t.after(ctx.cleanup);
  return ctx;
}
function onlyText(calls) {
  for(const {payload,wire} of calls){
    for(const row of payload.source_ranges||[]) assert.deepEqual(Object.keys(row),['text']);
    for(const item of wire.messages) {
      assert.deepEqual(Object.keys(item).sort(),['content','role']);
      assert.equal(/(\[E\d+\]|citation_ids|citations|field_evidence|source_offset|source_id|evidence_id|evidence_refs|chapter_id|chapter_index|chapter_sha256|document_revision|document_id|input_budget|hit_count|source_revision|search_terms|match_index|request_id|rationale|source_coverage)/.test(item.content),false,'no internal reference data');
    }
  }
}
const textOf=rows=>rows.map(r=>r.text).join('');
const isRead=({payload:p})=>p.task==='extract_character_evidence';
const getCards=async c=>(await c.api('generation-candidates?document_id='+c.document.id)).candidates;
function completeCoverage(job,mode,total) {
  assert.equal(job.status,'ready',JSON.stringify(job.error||job.result?.failed_batches));
  const stats=job.result.source_coverage;
  assert.equal(stats.mode,mode);
  assert.equal(stats.total_chars,total);
  assert.equal(stats.covered_chars,total);
  assert.equal(stats.coverage_ratio,1);
  assert.equal(stats.completed_source_batches,stats.source_batches);
  return stats;
}

test('source plan prefers explicit context, then the connection and recognized models',()=>{
  assert.equal(sourceContext({model:'deepseek-v4-flash',options:{context_window:16000}},8100).context_window,8100);
  assert.equal(sourceContext({model:'deepseek-v4-flash',options:{context_window:16000}}).context_window,16000);
  assert.equal(sourceContext({model:'deepseek-v4-flash'}).context_window,1048576);
  assert.equal(sourceContext({model:'private-model'}).origin,'estimate');
});
test('39,424 regex characters, 24 ranges, eight people and original final lines in a single HTTP request',async t=>{
  const c=await fixture(t,{story:true,respond:p=>({candidates:p.target_names.map(name=>candidate(name,name==='阿青'))})});
  assert.deepEqual(c.preview.ranges.map(r=>Array.from(r.text).length),originalSizes);
  const id=randomUUID();
  const opts={request_id:id,story_id:c.session.id,target_names:groupNames,candidate_limit:8,local_prompt:'留意各人的口头禅。'};
  const job=await c.generate(opts);
  const stats=completeCoverage(job,'direct',39424);
  assert.equal(stats.source_batches,1);
  assert.equal(job.result.candidate_ids.length,8);
  assert.equal(c.calls.length,1);
  const [{wire,payload}]=c.calls;
  assert.deepEqual(Object.keys(payload).sort(),['candidate_limit','location_reference','source_ranges','target_names','task']);
  assert.deepEqual(Object.keys(payload.location_reference).sort(),['guide','player_path']);
  assert.deepEqual(payload.location_reference.player_path,['车站']);
  assert.match(payload.location_reference.guide,/仅供对齐地名/);
  assert.deepEqual(payload.target_names,groupNames);
  assert.equal(payload.candidate_limit,8);
  assert.deepEqual(payload.source_ranges.map(r=>r.text),c.preview.ranges.map(r=>r.text));
  assert.ok(textOf(payload.source_ranges).endsWith('林溪在雨后敲响晚钟。'));
  assert.equal('max_tokens' in wire,false);
  for(const value of ['保留这句世界设定。','留意各人的口头禅。'])assert.equal(wire.messages.filter(m=>m.content.includes(value)).length,1);
  onlyText(c.calls);
  const card=(await getCards(c)).find(a=>a.data.character.fixed.name==='阿青').data;
  assert.deepEqual(card.source.source_coverage,stats);
  assert.equal(card.character.variable.memories[0].evidence[0].chapter_index,23);
  assert.equal(card.character.variable.possibilities[0].condition,'再见白鹭');
  const possible=card.field_evidence.find(f=>f.field==='variable.possibilities');
  assert.equal(card.citations.find(e=>e.id===possible.citation_ids[0]).chapter_index,23);
  assert.deepEqual((await c.api('jobs/'+job.id)).result.source_coverage,stats);
  assert.equal((await c.generate(opts)).id,job.id);
  assert.equal(c.calls.length,1);
});
test('repair fields once, preserve correct values and only top up still missing names even after a repeated name',async t=>{
  const names=groupNames.slice(0,4);
  const c=await fixture(t,{respond:(p,i)=>{
    if(i===1) {
      const first=candidate(names[0]),second=candidate(names[1]);
      first.character.fixed.description='车站新来的旅人';
      delete first.character.fixed.body;
      delete second.character.fixed.appearance;
      return {candidates:[first,second]};
    }
    if(p.task==='repair_missing_profile_fields') return {repairs:[
      {candidate_index:0,fields:{'fixed.body':'个子高挑，肩背挺直。'}},
      {candidate_index:1,fields:{'fixed.appearance':'眉眼清秀。'}}
    ]};
    if(i===3)return {candidates:[candidate(names[0]),candidate(names[2])]};
    return {candidates:[candidate(names[2]),candidate(names[3])]};
  }});
  const j=await c.generate({target_names:names,candidate_limit:4,retry_count:0,max_tokens:3000});
  completeCoverage(j,'direct',39424);
  assert.deepEqual(c.calls.map(r=>r.payload.target_names),[names,undefined,names.slice(2),names.slice(3)]);
  const repair=c.calls[1].payload;
  assert.equal(repair.task,'repair_missing_profile_fields');
  assert.deepEqual(repair.candidates.map(r=>r.missing_fields),[['fixed.body'],['fixed.appearance']]);
  for(const {wire} of c.calls)assert.equal(wire.max_tokens,3000);
  onlyText(c.calls);
  const cards=await getCards(c);
  assert.equal(cards.length,4);
  const first=cards.find(a=>a.data.character.fixed.name===names[0]).data.character.fixed;
  assert.equal(first.description,'车站新来的旅人');
  assert.equal(first.body,'个子高挑，肩背挺直。');
});
test('a requested count without names needs no discovery step and excludes completed people',async t=>{
  const c=await fixture(t,{respond:(p,i)=>i===1?{candidates:groupNames.slice(0,3).map(n=>candidate(n))}:autoReply(p)});
  const j=await c.generate({target_names:[],candidate_limit:5,retry_count:undefined});
  completeCoverage(j,'direct',39424);
  assert.deepEqual(c.calls.map(c=>c.payload.candidate_limit),[5,2]);
  assert.deepEqual(c.calls[1].payload.exclude_names,groupNames.slice(0,3));
  assert.equal(new Set((await getCards(c)).map(c=>c.data.character.fixed.name)).size,5);
  onlyText(c.calls);
});
test('a small context reads every source point exactly once across all pick rounds, including Unicode', async t=>{
  const c=await fixture(t,{text:sourceText().replace(/雨雨/g,'雨🌿'),options:{context_window:8192}});
  const job=await c.generate({candidate_limit:4,target_names:groupNames.slice(0,4),multi_pick:true,retry_count:2});
  const stats=completeCoverage(job,'extracted',39424);
  assert.equal(job.result.candidate_ids.length,12);
  const read=c.calls.filter(isRead),final=c.calls.filter(r=>!isRead(r));
  assert.ok(read.length>1);
  assert.equal(stats.source_batches,read.length);
  assert.equal(final.length,3);
  const joined=textOf(read.flatMap(r=>r.payload.source_ranges));
  assert.ok(joined===textOf(c.preview.ranges));
  for(const {payload} of final){
    assert.ok(payload.character_notes.some(r=>r.fact.includes('晨钟刚响')));
    assert.ok(payload.character_notes.some(r=>r.fact.includes('曾救过一只白鹭')));
  }
  onlyText(c.calls);
});
test('confirmed upstream context rejection reduces the window without replaying accepted source',async t=>{
  const c=await fixture(t,{respond:(p,i)=>i===1?{httpError:400,code:'context_length_exceeded',message:'maximum context length is 8192 tokens'}:autoReply(p)});
  const stats=completeCoverage(await c.generate(),'extracted',39424);
  assert.equal(c.calls[0].payload.task,'complete_character_instances');
  assert.ok(stats.source_batches>1);
  assert.equal(c.calls.length,stats.source_batches+2);
  assert.ok(textOf(c.calls.filter(isRead).flatMap(r=>r.payload.source_ranges))===textOf(c.preview.ranges));
  onlyText(c.calls);
});
test('a truncated extraction reports partial coverage and an explicit retry reuses earlier checkpoints',async t=>{
  const c=await fixture(t,{respond:(p,i)=>i===2?{finish_reason:'length',facts:[]}:autoReply(p)});
  const j=await c.generate({context_window:8192});
  assert.equal(j.status,'failed');
  assert.equal(j.error.code,'generation_source_extraction_truncated');
  assert.equal(j.error.source_coverage.completed_source_batches,1);
  assert.equal(j.error.source_coverage.covered_chars,Array.from(textOf(c.calls[0].payload.source_ranges)).length);
  assert.ok(j.error.source_coverage.coverage_ratio<1);
  assert.equal((await getCards(c)).length,0);
  assert.equal(c.calls.length,2);
  const retried=await c.api('jobs/'+j.id+'/retry',{},202);
  const stats=completeCoverage(await c.wait(retried.id),'extracted',39424);
  assert.equal(c.calls.length,stats.source_batches+2);
  assert.deepEqual(c.calls[2].payload,c.calls[1].payload);
  onlyText(c.calls);
});
test('other upstream rejections and impossible window budgets do not trigger paid retries',async t=>{
  const c=await fixture(t,{respond:()=>({httpError:403,code:'permission_denied',message:'unavailable'})});
  const invalid=await c.generate({context_window:1024,max_tokens:1024});
  assert.equal(invalid.error.code,'generation_context_too_small');
  assert.equal(c.calls.length,0);
  const j=await c.generate({retry_count:3});
  assert.equal(j.status,'failed');
  assert.equal(j.error.source_coverage.covered_chars,0);
  assert.equal(c.calls.length,1);
});

test('long single chapter with many unique facts needs intermediate merging, never a silent tail cut',async t=>{
  const c=await fixture(t,{text:sourceText([39991]),respond:(p,i)=>{
    if(p.task==='extract_character_evidence')return {facts:Array.from({length:20},(_,n)=>({
      name:'阿青',fact:'第'+i+'处第'+n+'条，'+('车站门前已经下了好几天雨。'.repeat(4))+(textOf(p.source_ranges).includes('白鹭')?'白鹭':'')
    }))};
    return autoReply(p);
  }});
  const j=await c.generate({context_window:8192,mode:'chapter',selected_chapter_indices:[0],keyword_spec:{}});
  const stats=completeCoverage(j,'extracted',39991);
  const reads=c.calls.filter(isRead);
  assert.equal(reads.length,stats.source_batches);
  assert.ok(textOf(reads.flatMap(r=>r.payload.source_ranges)).endsWith('林溪在雨后敲响晚钟。'));
  assert.ok(c.calls.some(r=>r.payload.task==='merge_character_evidence'));
  assert.ok(c.calls.at(-1).payload.character_notes.some(r=>r.fact.endsWith('白鹭')));
  onlyText(c.calls);
});
test('story creation persists AI codepoints, model window, both step modes and the original raw text',async t=>{
  const c=await fixture(t);
  const base={workspace_id:c.ws.id,document_id:c.document.id,start_chapter_index:0,player:{name:'雨生'},world:{title:'晨钟'}};
  for(const [mode,step] of [['codepoints','chars'],['auto','chars'],['auto','paragraphs']]){
    const made=await c.api('stories',{...base,advance_mode:mode,model_source_window_chars:1557,step_mode:step,advance_chars:815,advance_paragraphs:3},201);
    const story=await c.api('stories/'+made.id);
    assert.equal(story.state.settings.advance_mode,mode);
    assert.equal(story.state.settings.model_source_window_chars,1557);
    assert.equal(story.state.settings.step_mode,step);
    const old=story.state.cursor.active_window.consumption_range;
    if(mode==='codepoints') {
      const current=await c.runtime.stories.sourceContext(c.owner,story,mode);
      assert.equal(current.window.consumption_range.end,1326);
      const saved=await c.api('stories/'+story.id+'/edits',{base_revision:story.revision,target:'settings',patch:{advance_mode:'auto'}});
      assert.deepEqual(saved.state.cursor.active_window.consumption_range,old);
      assert.equal(saved.state.settings.advance_mode,'auto');
    }
  }
  const invalid=await c.api('stories',{...base,model_source_window_chars:-50},400);
  assert.equal(invalid.error.code,'model_source_window_size_invalid');
  assert.equal(c.calls.length,0);
});

test('explicitly empty hands, clothes and residence survive generation and candidate adoption without a repair',async t=>{
  const c=await fixture(t,{respond:p=>{
    const row=candidate('阿青',true);
    row.character.temporary.holdingItem='';
    row.character.variable.residentLocation={path:[]};
    Object.assign(row.character.variable.clothing,{other:'',socks:'',outerwear:''});
    row.character.variable.possibilities.push({condition:'迂回峡谷',prompt:'戈壁砾石落下。'});
    return {candidates:[row]};
  }});
  const j=await c.generate();
  completeCoverage(j,'direct',39424);
  const [draft]=await getCards(c);
  assert.equal(draft.data.character.variable.possibilities.length,1);
  assert.deepEqual(draft.data.omitted_fields,[]);
  const b=await c.api('stories',{workspace_id:c.ws.id,document_id:c.document.id,
    advance_mode:'codepoints',workspace_roles:[{kind:'candidate',id:draft.id,data_hash:draft.data_hash}]},201);
  const stored=(await c.api('stories/'+b.id)).state.world.characters[0];
  assert.equal(stored.temporary.holdingItem,'');
  assert.deepEqual(stored.variable.residentLocation,{path:[]});
  assert.equal(stored.variable.clothing.other,'');
  assert.equal(stored.variable.clothing.socks,'');
  assert.equal(stored.variable.memories[0].text,'小时候曾救过一只白鹭');
  assert.equal(c.calls.length,1);
});
test('default API profile with names but no explicit retry or candidate count also fills missing names',async t=>{
  const c=await fixture(t,{respond:(p,i)=>i===1?{candidates:[candidate('阿青')]}:autoReply(p)});
  const j=await c.generate({profile_policy:undefined,candidate_limit:undefined,retry_count:undefined,target_names:groupNames});
  completeCoverage(j,'direct',39424);
  assert.deepEqual(c.calls.map(r=>r.payload.target_names),[groupNames,groupNames.slice(1)]);
  assert.equal(j.result.candidate_ids.length,8);
});

test('new story restores each candidate’s home and starting scene separately, without copying story registry IDs',async t=>{
  const c=await fixture(t);
  const j=await c.generate();
  completeCoverage(j,'direct',39424);
  const [draft]=await getCards(c);
  const made=await c.api('stories',{workspace_id:c.ws.id,document_id:c.document.id,
    world:{title:'窗边的旧车票',location:{path:['车站']}},
    workspace_roles:[{kind:'candidate',id:draft.id,data_hash:draft.data_hash}]},201);
  const world=(await c.api('stories/'+made.id)).state.world;
  const [role]=world.characters;
  assert.deepEqual(world.location.path,['车站']);
  assert.deepEqual(role.variable.residentLocation,{path:['旧城','旅店']});
  assert.deepEqual(role.location.path,['旧城','窗边']);
  assert.deepEqual(role.temporary.location.path,role.location.path);
  assert.equal(role.sceneParticipation.mode,'none');
  assert.equal(role.present,true);
  assert.equal(c.calls.length,1);
});

test('tiny headcounts cannot exhaust a short generation, real provider and manual limits remain binding',async t=>{
  const c=await fixture(t,{text:'第一章 归来\n阿青站在渡口。她说：“我回来了。”\n第二章 新月\n阿青抬头看月亮。'});
  const model={model:'deepseek-flash',options:{context_window:4096}};
  for (const raw of [4,12,'4','12','',null]) {
    const source=sourceContext(model,raw);
    assert.equal(source.context_window,4096);
    assert.equal(source.origin,'connection');
  }
  assert.equal(sourceContext({options:{context_window:512}},12).context_window,512);
  assert.equal(sourceContext(model,'8K').context_window,8192);
  assert.equal(sourceContext(model,'12k').context_window,12288);
  assert.equal(sourceContext(model,2048).context_window,2048);
  for (const cap of [4,12,'4K']) {
    const before=c.calls.length;
    const job=await c.generate({context_window:cap,target_names:['阿青'],candidate_limit:1,
      enable_thinking:false,thinking_effort:'high',thinking_budget:8192,max_tokens:0});
    completeCoverage(job,'direct',25);
    assert.equal(c.calls.length,before+1);
    const {wire}=c.calls.at(-1);
    assert.equal(wire.thinking?.type,'disabled');
    assert.equal(wire.thinking_budget,undefined);
    assert.equal(wire.max_thinking_tokens,undefined);
    assert.notEqual(wire.reasoning_effort,'high');
    assert.equal(wire.max_tokens,undefined);
  }
  const before=c.calls.length;
  const refused=await c.generate({context_window:1024,max_tokens:1024});
  assert.equal(refused.error.code,'generation_context_too_small');
  assert.match(refused.error.message,/1024 tokens/);
  assert.equal(c.calls.length,before);
});
