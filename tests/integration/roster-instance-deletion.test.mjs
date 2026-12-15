import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { startBrowserTestRuntime, completeSyntheticCharacterCandidate } from '../browser/fixtures/browser-runtime.mjs';

async function setup(t) {
  const ctx=await startBrowserTestRuntime();
  t.after(()=>ctx.cleanup());
  const r=ctx.runtime, owner=r.ownerId;
  const ws=await r.library.createWorkspace(owner,{name:'旧站'});
  const {document}=await r.documents.importText(owner,ws.id,{title:'等车',text:'第一章 早班车\n雨停了，车站的钟走到九点。'});
  let calls=0;
  const conn=await r.connections.save(owner,{name:'模拟',provider:'test',base_url:'http://127.0.0.1:9/v1',chat_model:'synthetic',api_key:'test-only'});
  await r.connections.setActive(owner,conn.id);
  const requests=[];
  r.provider.request=async info=>{
    calls++;
    const prompt=info.messages.map(m=>m.content).join('\n');
    const context=JSON.parse(prompt.split('当前世界、已解锁规则、场景、地点与角色：').at(-1).split('\n')[0]);
    requests.push(context);
    const output=calls===1?{narrative:'她在站台招手。',elapsedMinutes:1,replies:[{id:'a',text:'我把车票留给你了。'}],
      characterChanges:[{id:'a',memoryAdditions:['替许青留了车票。']}]}:{narrative:'火车进站。',elapsedMinutes:1};
    return {content:JSON.stringify(output),model:'mock',finish_reason:'stop',usage:{input_tokens:5,output_tokens:8}};
  };
  async function call(path,body,expected=200) {
    const res=await fetch(ctx.baseUrl+'/api/v1/'+path,{method:body?'POST':'GET',
      headers:{Origin:ctx.baseUrl,'Content-Type':'application/json'},body:body&&JSON.stringify(body)});
    const data=await res.json();
    assert.equal(res.status,expected,path+' '+JSON.stringify(data.error));
    return data;
  }
  const create=opts=>r.stories.create(owner,{workspace_id:ws.id,document_id:document.id,player:{name:'许青'},...opts});
  const read=s=>call('stories/'+s.id);
  const navigation=(s,op)=>call('stories/'+s.id+'/'+op,{request_id:randomUUID(),branch_id:s.current_branch_id,base_revision:s.revision,...(op==='undo'?{scope:'step'}:{})});
  const edit=(s,body,status=200)=>call('stories/'+s.id+'/edits',{base_revision:s.revision,...body},status);
  const remove=(s,id,status=200)=>edit(s,{target:'remove_character',character_id:id,patch:{detach_references:true}},status);
  const play=async(s,action)=>{
    const {job_id}=await r.stories.queueTurn(owner,s.id,{base_revision:s.revision,branch_id:s.current_branch_id,turn_id:randomUUID(),action,advance_policy:'stay'});
    r.queue.wake();
    for(let i=0;i<300;i++){
      const job=await r.jobs.get(owner,job_id);
      if(job.status==='ready')return read(s);
      assert.ok(['queued','running','validating'].includes(job.status),job.error?.code);
      await delay(25);
    }
    throw Error('mock timeout');
  };
  return {r,owner,ws,document,create,read,navigation,call,edit,remove,play,requests};
}
const here={path:['站台']};
const actor=(id,name)=>({id,fixed:{name,age:'32岁',role:'旅人'},location:here,temporary:{location:here},present:true,
  variable:{relationship:{trust:27},memories:[],possibilities:[{id:'key',condition:'听到汽笛',prompt:'转头看向远方',enabled:true}]},
  extra:{chuanshu:{instance_active:true,followed:true}}});

test('a confirmed deletion unlinks a speaking instance, retaining the transcript, undoing and redoing only the edit',async t=>{
  const f=await setup(t);
  const source=await f.create({world:{location:here,locationRegistry:[{id:'station',name:'站台',path:['站台']}],character_policy:'rumu-runtime-v2'},characters:[actor('a','林澄'),actor('b','沈宁')]});
  const played=await f.play(source,'我向林澄问好。');
  const line=w=>w.messages.find(m=>m.type==='reply');
  assert.equal(line(played.state.world).display_name,'林澄');
  const renamed=await f.edit(played,{target:'character',character_id:'a',patch:{fixed:{name:'林清'}}});
  const bound=await f.edit(renamed,{target:'player_binding',patch:{character_id:'a'}});
  const withLinks=await f.edit(bound,{target:'world',patch:{
    schedules:[{id:'alone',targetCharacterIds:['a']},{id:'shared',targetCharacterIds:['a','b']},{id:'byRole',targetCharacterIds:['a'],targetRoles:['旅人']}],
    events:{train:{id:'train',character_id:'a',character_ids:['a','b'],targetCharacterIds:['b','a'],status:'available'}},
    locationRegistry:bound.state.world.locationRegistry.map(p=>({...p,residentCharacterIds:['a','b']}))
  }});
  const before=withLinks.state.world;
  assert.ok(before.locationRegistry.length);
  assert.equal(before.player.character_id,'a');
  const malformed=await f.edit(withLinks,{target:'remove_character',character_id:'a',patch:{detach_references:'false'}},400);
  assert.equal(malformed.error.code,'character_removal_patch_invalid');
  assert.equal((await f.remove(bound,'a',409)).error.code,'story_revision_conflict');
  assert.equal((await f.remove(withLinks,'missing',404)).error.code,'character_not_found');
  assert.equal((await f.read(withLinks)).revision,withLinks.revision);
  const deleted=await f.remove(withLinks,'a');
  assert.equal(deleted.revision,withLinks.revision+1);
  const head=await f.read(deleted),w=head.state.world;
  assert.deepEqual(w.characters.map(c=>c.id),['b']);
  assert.ok(!w.known_character_ids.includes('a'));
  assert.equal(w.player.character_id,null);
  assert.equal(w.turn,before.turn);
  assert.equal(w.time,before.time);
  assert.equal(line(w).content,line(before).content);
  assert.equal(line(w).display_name,'林澄');
  assert.equal(line(w).character_id,undefined);
  assert.equal(line(w).speaker_id,undefined);
  assert.equal(w.schedules[0].enabled,false);
  assert.deepEqual(w.schedules.map(i=>i.targetCharacterIds),[[],['b'],[]]);
  assert.notEqual(w.schedules[1].enabled,false);
  assert.notEqual(w.schedules[2].enabled,false);
  assert.equal(w.events.train.character_id,undefined);
  assert.deepEqual(w.events.train.character_ids,['b']);
  assert.deepEqual(w.events.train.targetCharacterIds,['b']);
  assert.equal(w.events.train.status,'available');
  assert.deepEqual(w.locationRegistry[0].residentCharacterIds,['b']);
  assert.equal((await f.remove(withLinks,'a',409)).error.code,'story_revision_conflict');
  await f.navigation(head,'undo');
  const back=await f.read(head);
  assert.deepEqual(back.state.world.characters,before.characters);
  assert.equal(back.state.world.player.character_id,'a');
  assert.deepEqual(back.state.world.schedules,before.schedules);
  assert.deepEqual(back.state.world.events,before.events);
  assert.deepEqual(line(back.state.world),line(before));
  await f.navigation(back,'redo');
  const redone=await f.read(back);
  assert.deepEqual(redone.state.world.characters,w.characters);
  assert.equal(f.requests.length,1);
  await f.play(redone,'我朝站台望去。');
  assert.equal(f.requests.length,2);
  const ctx=f.requests.at(-1);
  assert.ok(![...ctx.characters,...(ctx.character_silhouettes||[]),...ctx.possibilities].some(c=>c.id==='a'||c.character_id==='a'));
  assert.ok(ctx.recent_history.some(m=>m.speaker==='林澄'&&m.content==='我把车票留给你了。'));
});

test('deleting the last member permits reuse of a warehouse candidate and template while preserving another save',async t=>{
  const f=await setup(t);
  const raw=completeSyntheticCharacterCandidate().candidates[0];
  raw.workspace_id=f.ws.id;
  await f.r.db.run('INSERT INTO generation_candidates(id,owner_id,document_id,source_revision,request_hash,status,data_json,created_at) VALUES(?,?,?,?,?,?,?,?)',
    ['available',f.owner,f.document.id,f.document.source_revision,'fixture','ready',JSON.stringify(raw),new Date().toISOString()]);
  const list=()=>f.call('workspaces/'+f.ws.id+'/characters?kind=candidate');
  const [item]=(await list()).items;
  const template=await f.r.cards.saveTemplate(f.owner,{name:'旅人卡',workspace_id:f.ws.id,data:raw.character});
  for(const role of [{kind:'candidate',id:item.id,data_hash:item.data_hash},{kind:'template',id:template.id,revision:template.current_revision}]){
    const init=()=>f.create({workspace_roles:[role]});
    const first=await init(), other=await init();
    const old=first.state.world.characters[0].id;
    const removed=await f.remove(first,old);
    assert.deepEqual((await f.read(first)).state.world.characters,[]);
    assert.deepEqual((await f.read(other)).state.world.characters,other.state.world.characters);
    const added=await f.call('stories/'+first.id+'/workspace-characters',{workspace_id:f.ws.id,base_revision:removed.revision,role});
    assert.equal(added.state.world.characters.length,1);
    assert.notEqual(added.state.world.characters[0].id,old);
    assert.deepEqual(added.state.world.characters[0].fixed,first.state.world.characters[0].fixed);
    assert.equal((await list()).items[0].data_hash,item.data_hash);
    assert.deepEqual(await f.r.cards.getTemplate(f.owner,template.id),template);
  }
  assert.equal(f.requests.length,0);
});

test('a pinned NPC can be deleted without first unpinning it, and can be restored before the first turn',async t=>{
  const f=await setup(t);
  const s=await f.create({characters:[],world:{location:here}});
  const plus=await f.edit(s,{target:'temporary_npc',patch:{op:'create',name:'值班员'}});
  const id=plus.state.world.characters[0].id;
  const pinned=await f.edit(plus,{target:'temporary_npc',character_id:id,patch:{op:'pin'}});
  const deleted=await f.remove(pinned,id);
  assert.deepEqual(deleted.state.world.characters,[]);
  await f.navigation(deleted,'undo');
  const restored=await f.read(deleted);
  assert.equal(restored.state.world.characters[0].temporaryNpc.pinned,true);
  assert.equal(f.requests.length,0);
});
