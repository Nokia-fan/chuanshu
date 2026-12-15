import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { startBrowserTestRuntime } from '../browser/fixtures/browser-runtime.mjs';
import { candidate, coverageFixture } from '../browser/fixtures/coverage-runtime.mjs';
import { projectCharacterAtSource } from '../../shared/domain/character-visibility.mjs';
import { storyMemoryCursor } from '../../shared/domain/story-memory-visibility.mjs';

const condition='刚讲完来历又要补充';
const consequence='银环收紧，话音中断。PRIVATE_OUTCOME';
const source='第一章 窗边\n阿青与沈青有过三次亲密关系，与林青有过四次。林溪没有过亲密经历。阿青说明来历后刚要补充，银环收紧，话音中断。';

async function isolated(t) {
  const ctx=await startBrowserTestRuntime(), r=ctx.runtime, owner=r.ownerId;
  const calls=[],answers=[];
  const http=createServer(async(req,res)=>{
    let body='';
    req.setEncoding('utf8');
    for await (const piece of req) body+=piece;
    calls.push(JSON.parse(body).messages);
    res.writeHead(200,{'content-type':'application/json'});
    res.end(JSON.stringify({model:'synthetic',choices:[{finish_reason:'stop',
      message:{role:'assistant',content:JSON.stringify(answers.shift()||{})}}],
      usage:{prompt_tokens:23,completion_tokens:21,total_tokens:44}}));
  });
  await new Promise(resolve=>http.listen(0,'127.0.0.1',resolve));
  t.after(async()=>{http.closeAllConnections();await new Promise(resolve=>http.close(resolve));await ctx.cleanup();});
  const connection=await r.connections.save(owner,{name:'模拟',provider:'test',base_url:'http://127.0.0.1:'+http.address().port+'/v1',chat_model:'synthetic',api_key:'synthetic'});
  await r.connections.setActive(owner,connection.id);
  const ws=await r.library.createWorkspace(owner,{name:'人物测试'});
  const {document}=await r.documents.importText(owner,ws.id,{title:'来历',text:source});
  async function issue(start,answer) {
    answers.push(answer);
    const n=calls.length;
    const {job_id}=await start();
    r.queue.wake();
    for (let i=0;i<360;i++) {
      const job=await r.jobs.get(owner,job_id);
      if (!['running','queued','validating'].includes(job.status)) {
        assert.equal(job.status,'ready',job.error?.code);
        assert.equal(calls.length,n+1);
        return job;
      }
      await delay(20);
    }
    throw Error('Local mock timeout');
  }
  async function generate(cards) {
    const job=await issue(()=>r.generations.enqueue(owner,{workspace_id:ws.id,document_id:document.id,
      document_revision:document.source_revision,request_id:randomUUID(),profile_policy:'complete',
      mode:'combined',keyword_spec:{patterns:['阿青'],left_chars:2000,right_chars:2000,align_mode:'exact'},
      target_names:cards.map(c=>c.character.fixed.name),candidate_limit:cards.length,retry_count:1,max_tokens:0}),{candidates:cards});
    assert.equal(job.result.source_coverage.coverage_ratio,1);
    return Promise.all(job.result.candidate_ids.map(id=>r.generations.getCandidate(owner,id)));
  }
  async function start(draft) {
    const {document:book}=await r.documents.importText(owner,ws.id,{title:'会面'+randomUUID(),text:'第一章 雨\n窗边的两人对坐交谈。\n'+'旧城的街道很安静。'.repeat(265)});
    const story=await r.stories.create(owner,{workspace_id:ws.id,document_id:book.id,advance_mode:'codepoints',
      model_source_window_chars:2000,world:{location:draft.data.character.temporary.location},player:{name:'许明'},
      workspace_roles:[{kind:'candidate',id:draft.id,data_hash:draft.data_hash}]});
    const read=()=>r.stories.get(owner,story.id);
    async function play(action,changes) {
      const head=await read();
      await issue(()=>r.stories.queueTurn(owner,story.id,{base_revision:head.revision,branch_id:head.current_branch_id,
        turn_id:randomUUID(),action,advance_policy:'codepoints'}),{narrative:'两人坐在窗边。',elapsedMinutes:1,sourceAdvanceCodepoints:0,...changes});
      return read();
    }
    return {read,play};
  }
  const sent=()=>calls.at(-1).map(m=>m.content).join('\n');
  return {calls,sent,start,generate,r,owner,ws,document,issue};
}

test('one text-only multi-card request preserves lifetime totals, named partners and explicit zero through reuse',async t=>{
  const f=await isolated(t);
  const a=candidate('阿青'),b=candidate('林溪');
  a.character.variable.intimacy={totalCount:'7',partnerCounts:[{name:'沈青',count:'3'},{name:'林青',count:4}]};
  b.character.variable.intimacy={totalCount:0,partnerCounts:[]};
  b.character.temporary.location={path:[]};
  b.character.variable.residentLocation={path:[]};
  const drafts=await f.generate([a,b]);
  const system=f.calls[0].slice(0,-1).map(m=>m.content).join('\n');
  assert.match(system,/只计开局前实际性交，接吻、抚摸、口交不计次数或对象/);
  assert.ok(system.includes('亲生与继养')&&system.includes('partnerCounts')&&system.includes('不可逆'));
  assert.ok(system.includes('实际相处情况') && !/十余年|百次|[每按][周月年]|[周月年]均|频率|周数|月数|年数|×/u.test(system));
  const payload=JSON.parse(f.calls[0].at(-1).content);
  assert.deepEqual(payload.source_ranges.map(range=>Object.keys(range)),[['text']]);
  assert.ok(!/citation_ids|field_evidence|evidence_refs/.test(f.sent()));
  const [first,second]=['阿青','林溪'].map(name=>drafts.find(d=>d.data.character.fixed.name===name));
  const record={totalCount:7,partnerCounts:[{name:'沈青',count:3},{name:'林青',count:4}],sexualStatus:'有过经历'};
  assert.deepEqual(first.data.character.variable.intimacy,record);
  assert.equal(first.data.initial_fields.some(f=>f.field.startsWith('variable.intimacy.')),false);
  const claim=first.data.inferred_fields.find(f=>f.field==='variable.intimacy.totalCount');
  assert.deepEqual(claim.citation_ids,[]);
  assert.match(claim.rationale,/非原作事实/);
  assert.deepEqual(second.data.character.temporary.location.path,['林溪所在处']);
  assert.deepEqual(second.data.character.variable.intimacy,{totalCount:0,partnerCounts:[],sexualStatus:'未经历'});
  for (const [draft,base] of [[first,7],[second,0]]) {
    const {read,play}=await f.start(draft);
    const initial=(await read()).state.world.characters[0];
    assert.deepEqual(initial.variable.intimacy,draft.data.character.variable.intimacy);
    await play('我与对方握手告别。',{});
    assert.ok(f.sent().includes('"totalCount":'+base));
    assert.ok(f.sent().includes('0 表示从未经历'));
    const speaker=JSON.stringify(initial.fixed.name);
    assert.ok(f.calls.at(-1).at(-1).content.includes(speaker+(base===0?'从未有过性经历':'有过性经历')));
    assert.equal((await read()).state.world.characters[0].variable.intimacy.totalCount,base);
    const contract=f.calls.at(-1)[0].content;
    assert.ok(contract.includes('仅本轮明确新发生的性交'));
    assert.ok(contract.includes('接吻、抚摸、口交') && contract.includes('不改次数、对象或经历状态'));
    assert.ok(contract.includes('同一次跨轮不重复') && contract.includes('不直接改写 variable.intimacy'));
    assert.match(f.calls.at(-1).at(-1).content,/性经历只指实际性交.*接吻、口交等不计/);
    for(const act of ['双方只接吻。','只有口交。','谈起过去，并没有发生新的事。']) {
      const same=await play(act,{});
      assert.deepEqual(same.state.world.characters[0].variable.intimacy,initial.variable.intimacy);
    }
    const after=await play('两名成年人本轮发生了一次新的性交。',{characterChanges:[{id:initial.id,intimacyDelta:1,intimacyPartnerId:'player'}]});
    const char=after.state.world.characters[0];
    assert.equal(char.variable.intimacy.totalCount,base+1);
    assert.equal(char.variable.intimacy.sexualStatus,'有过经历');
    assert.deepEqual(char.variable.intimacy.partnerCounts,[...initial.variable.intimacy.partnerCounts,{name:'许明',count:1}]);
    const ongoing=await play('沿用刚刚同一件事，未发生新的一次。',{});
    assert.deepEqual(ongoing.state.world.characters[0].variable.intimacy,char.variable.intimacy);
    const current=storyMemoryCursor(after);
    const projected=projectCharacterAtSource(char,{...current,active_end:current.active_window.consumption_range.end},{
      audience:'story_reader',branchId:after.current_branch_id,sourceRevision:after.state.source_binding.document_revision,requireKnown:false});
    assert.deepEqual(projected.variable.intimacy,char.variable.intimacy);
    await play('我向她提到上次的约定。',{});
    assert.ok(f.sent().includes('"totalCount":'+(base+1)));
    assert.ok(f.calls.at(-1).at(-1).content.includes(speaker+'有过性经历'));
    assert.ok(!f.calls.at(-1).at(-1).content.includes(speaker+'从未有过性经历'));
    assert.equal((await read()).state.world.characters[0].variable.intimacy.totalCount,base+1);
    assert.equal(draft.data.character.variable.intimacy.totalCount,base);
  }
  assert.equal(f.calls.length,1+2*7); // One creation plus seven distinct turns per character.
});

test('direct model patches resolve partner IDs without inventing a partner, changing manual names or changing totals',async t=>{
  const {r,owner,ws,document,issue,calls}=await isolated(t);
  const here={path:['茶室']};
  const person=(id,name,location=here)=>({
    id,fixed:{name,age:'32岁'},location,present:true,temporary:{location},
    variable:{intimacy:{totalCount:0,partnerCounts:[]}},extra:{chuanshu:{instance_active:true}}
  });
  for(const bound of [false,true]){
    const story=await r.stories.create(owner,{workspace_id:ws.id,document_id:document.id,
      player:{name:'许明',age:'32岁'},
      world:{location:here,character_policy:'rumu-runtime-v2'},
      characters:[person('a','夏晴'),person('b','温言'),person('c','方苹',{path:['车站']}),person('d','方明')]});
    if(bound)await r.stories.edit(owner,story.id,{base_revision:story.revision,target:'player_binding',patch:{character_id:'b'}});
    const head=await r.stories.get(owner,story.id);
    assert.equal(head.state.world.player.character_id==='b',bound);
    const rows=[{id:'player',count:1},{id:'d',count:2},{partnerId:'d',name:'原有称呼',count:3},
      {id:'c',count:1},{id:'missing',count:2},{id:'a',count:1},
      {partnerId:'player',count:2},{partner_id:'d',count:1},{character_id:'d',count:1},{characterId:'player',count:1}];
    await issue(()=>r.stories.queueTurn(owner,story.id,{base_revision:head.revision,branch_id:head.current_branch_id,
      turn_id:randomUUID(),action:'核对记录。',advance_policy:'stay'}),
      {narrative:'她看了看手里的册子。',replies:[{id:'d',text:'我在。'}],elapsedMinutes:1,
       characterChanges:[{id:'a',variable:{intimacy:{totalCount:15,partnerCounts:rows}}}]});
    const current=(await r.stories.get(owner,story.id)).state.world.characters.find(c=>c.id==='a').variable.intimacy;
    assert.equal(current.totalCount,15);
    assert.deepEqual(current.partnerCounts,rows.map((v,i)=>
      [0,6,9].includes(i)?{...v,name:bound?'温言':'许明'}:[1,7,8].includes(i)?{...v,name:'方明'}:i===2?v:{...v,name:'对象不详'}));
  }
  assert.equal(calls.length,2);
});

test('the outgoing dialogue grounds each present speaker in this save without disclosing off-scene histories',async t=>{
  const {r,owner,ws,document,issue,calls}=await isolated(t);
  const here={path:['茶室']};
  const person=(id,name,count,location=here)=>({
    id,fixed:{name,age:'32岁',background:count===0?'已婚，是继母。':'从未结婚。'},
    location,present:true,temporary:{location},
    variable:{intimacy:{totalCount:count,sexualStatus:'尚未建立相关记录',partnerCounts:[]}},
    extra:{chuanshu:{instance_active:true}}
  });
  const characters=[person('a','夏晴',0),person('b','温言',5),person('c','方苹',0,{path:['车站']})];
  const story=await r.stories.create(owner,{workspace_id:ws.id,document_id:document.id,
    player:{name:'许明',age:'32岁'},world:{location:here,character_policy:'rumu-runtime-v2'},characters});
  const head=await r.stories.get(owner,story.id);
  await issue(()=>r.stories.queueTurn(owner,story.id,{base_revision:head.revision,branch_id:head.current_branch_id,
    turn_id:randomUUID(),action:'我分别问夏晴和温言：“你们以前有过性经历吗？”',advance_policy:'stay'}),
    {narrative:'两人对视了一眼。',replies:[{id:'a',text:'没有。'},{id:'b',text:'有过。'}],elapsedMinutes:1});
  const last=calls.at(-1).at(-1).content;
  assert.ok(last.includes('"夏晴"从未有过性经历'));
  assert.ok(last.includes('"温言"有过性经历'));
  assert.ok(!last.includes('方苹'));
  assert.ok(!last.includes('尚未建立相关记录'));
  assert.equal((last.match(/【本档私事】/gu)||[]).length,1);
  const world=(await r.stories.get(owner,story.id)).state.world;
  assert.deepEqual(world.characters.map(c=>c.variable.intimacy.totalCount),[0,5,0]);
  assert.ok(world.messages.every(m=>!m.content?.includes('【本档私事】')));
  assert.equal(calls.length,1);
});

test('a numbered conditional consequence stays private until triggered and updates the same instance exactly once',async t=>{
  const f=await isolated(t);
  const row=candidate('阿青');
  row.character.variable.intimacy={totalCount:1,partnerCounts:[{name:'沈青',count:3},{name:' 沈青 ',count:'3'},{name:'林青',count:4},{name:'不详',count:17}]};
  row.character.variable.possibilities=[{condition,prompt:consequence}];
  const [draft]=await f.generate([row]);
  assert.equal(draft.data.character.variable.intimacy.totalCount,7);
  const {read,play}=await f.start(draft);
  const get=s=>s.state.world.characters[0];
  const character=get(await read());
  const p=character.variable.possibilities[0];
  assert.equal(p.enabled,false);
  assert.equal(p.prompt,consequence);
  const quiet=await play('我询问她住在哪里。',{});
  assert.equal(get(quiet).variable.possibilities[0].enabled,false);
  assert.ok(f.sent().includes(condition)&&f.sent().includes('"n":1'));
  assert.ok(!f.sent().includes('PRIVATE_OUTCOME')&&!f.sent().includes(p.id));
  const ready=await play('我安静地等她补充。',{narrative:'她说明了来历，接着又想起一件事。',possibilityToggles:[1,'1',0,-1,99]});
  assert.equal(get(ready).variable.possibilities[0].enabled,true);
  assert.ok(!f.sent().includes('PRIVATE_OUTCOME'));
  const done=await play('我听下去。',{narrative:'她突然失声。',characterChanges:[{id:character.id,conditionChanges:{失声:true}}],
    possibilityToggles:[{character_id:character.id,id:p.id}]});
  assert.ok(f.sent().includes('PRIVATE_OUTCOME'));
  assert.equal(get(done).variable.possibilities[0].enabled,false);
  assert.ok(get(done).temporary.effects.some(e=>e.active&&e.label==='失声'));
  await play('我等在窗边。',{});
  assert.ok(!f.sent().includes('PRIVATE_OUTCOME'));
  assert.equal(f.calls.length,5);
});

test('a candidate consequence revision uses the source without turning the outcome into past memory or changing the stored baseline',async t=>{
  const ctx=await coverageFixture({text:source,respond:p=>{
    if (!p.target) {
      const row=candidate('阿青');
      row.character.variable.intimacy={totalCount:7,partnerCounts:[{name:'沈青',count:3},{name:'林青',count:4}]};
      return {candidates:[row]};
    }
    return {patch:{variable:{possibilities:[{condition,prompt:consequence,enabled:true}],intimacy:{totalCount:0}},
      memory_additions:['这次失声已经发生过']}};
  }});
  t.after(ctx.cleanup);
  const job=await ctx.generate();
  assert.equal(job.status,'ready');
  const before=await ctx.api('candidates/'+job.result.candidate_ids[0]);
  const {job_id}=await ctx.api('card-revisions',{target:'candidate',id:before.id,request_id:randomUUID(),
    base_data_hash:before.data_hash,instructions:'只补可能性，注意遗漏的秘密和后果。'},202);
  const rev=await ctx.wait(job_id);
  assert.equal(rev.status,'ready',rev.error?.code);
  const {payload,wire}=ctx.calls[1];
  assert.ok(wire.messages.some(m=>m.content.includes('不可逆转折')));
  assert.ok(payload.source_ranges.some(s=>s.text.includes('银环收紧')));
  assert.deepEqual(payload.source_ranges.map(s=>Object.keys(s)),[['text']]);
  assert.equal(payload.known_events,undefined);
  assert.equal(rev.result.memory_additions,undefined);
  assert.equal((await ctx.api('candidates/'+before.id)).data_hash,before.data_hash);
  const after=(await ctx.api('card-revisions/'+rev.id+'/confirm',{})).candidate;
  const v=after.data.character.variable;
  assert.equal(v.possibilities[0].prompt,consequence);
  assert.equal(v.possibilities[0].enabled,false);
  assert.deepEqual(v.memories,before.data.character.variable.memories);
  assert.deepEqual(v.intimacy,before.data.character.variable.intimacy);
  assert.equal(ctx.calls.length,2);
});

test('the private instruction guard accepts either key order of a legitimate counter update',async()=>{
  const {readStoryInstructions,rejectInstructionEcho}=await import('../../server/services/story-instructions.mjs');
  const {text}=await readStoryInstructions();
  for(const patch of [{intimacyDelta:1,intimacyPartnerId:'player'},{intimacyPartnerId:'player',intimacyDelta:1}]) {
    assert.doesNotThrow(()=>rejectInstructionEcho(text,JSON.stringify({characterChanges:[patch]})));
  }
  assert.throws(()=>rejectInstructionEcho(text,text.split('\n').at(-1)),{code:'turn_instruction_echo'});
});

test('new compact cards retain role labels and allocate only the unaccounted count to unknown',async t=>{
  const f=await isolated(t);
  const generate=async (baseline,want)=>{
    const row=candidate('阿青');
    row.character.variable.intimacy=baseline;
    const [draft]=await f.generate([row]);
    const result=draft.data.character.variable.intimacy;
    assert.equal(result.totalCount,baseline.totalCount);
    assert.deepEqual(result.partnerCounts,want);
    assert.equal(result.partnerCounts.reduce((n,row)=>n+row.count,0),result.totalCount);
    assert.ok(f.sent().includes('非零须分对象列足次数'));
    return draft;
  };
  const card=await generate({totalCount:6,partnerCounts:[{role:'丈夫',count:'3'},{name:'朋友甲',count:1},{name:'未知',count:2}]},
      [{name:'丈夫',count:3},{name:'朋友甲',count:1},{name:'对象不详',count:2}]);
  const {read}=await f.start(card);
  assert.deepEqual((await read()).state.world.characters[0].variable.intimacy,card.data.character.variable.intimacy);
  await generate({totalCount:5,partnerCounts:[]},[{name:'对象不详',count:5}]);
  await generate({totalCount:4,partnerCounts:[{relation:'陌生人'}]},[{name:'陌生人',count:4}]);
  await generate({totalCount:4,partnerCounts:[{name:'前夫',count:1}]},[{name:'前夫',count:1},{name:'对象不详',count:3}]);
  await generate({totalCount:0,partnerCounts:[]},[]);
});
