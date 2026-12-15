import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { startBrowserTestRuntime } from '../browser/fixtures/browser-runtime.mjs';

test('an unnamed enabled roster member can arrive and respond on the same turn without a timetable',async t=>{
  const ctx=await startBrowserTestRuntime();
  t.after(()=>ctx.cleanup());
  const r=ctx.runtime, owner=r.ownerId;
  const ws=await r.library.createWorkspace(owner,{name:'到场测试'});
  const doc=(await r.documents.importText(owner,ws.id,{title:'校园',text:'第一章 晨间\n教学楼走廊的灯亮着。'})).document;
  const connection=await r.connections.save(owner,{name:'模拟',provider:'test',base_url:'http://127.0.0.1:9/v1',chat_model:'synthetic',api_key:'test-only'});
  await r.connections.setActive(owner,connection.id);
  const hangar={path:['校区','机库']},room={path:['校区','十一班教室']};
  function person(id,name,role,present=true){
    return {id,fixed:{name,role,identityKeywords:['航校'],background:'不发送这段完整档案'},
      temporary:{behavior:'整理工具',location:hangar},location:hangar,present,extra:{chuanshu:{instance_active:true}},
      variable:{memories:[{id:'secret',text:'尚未揭晓的往事',source:'manual'}]}};
  }
  const people=[person('a','方宁','十一班学生'),person('b','吴林','机务员'),person('c','顾林','学生',false),person('d','杨林','学生')];
  people[0].variable.memories.push({id:'previous',source:'manual',text:'昨天在机库做实训。'});
  people[3].temporary.scheduleExceptions=[{lock:true}];
  const story=await r.stories.create(owner,{workspace_id:ws.id,document_id:doc.id,start_chapter_index:0,location:{path:['校区','走廊']},
    characters:people,world:{character_policy:'rumu-runtime-v2',time:'2026-12-07T08:20:00Z'}});
  const requests=[];
  r.provider.request=async args=>{
    requests.push(args);
    const moves=['a','c','d'].map(character_id=>({character_id,action:'move',location:room}));
    return {content:JSON.stringify({narrative:'推门进了教室。',elapsedMinutes:1,world:{location:room},
      spatialChanges:moves,characterChanges:people.map(({id})=>({id,temporary:{behavior:'挥手'}})),
      replies:people.map(({id})=>({id,text:'早上好。'}))}),finish_reason:'stop',usage:{input_tokens:1,output_tokens:1}};
  };
  const task=await r.stories.queueTurn(owner,story.id,{turn_id:randomUUID(),base_revision:story.revision,branch_id:story.current_branch_id,action:'我走进十一班教室。',advance_policy:'stay'});
  await r.db.run("UPDATE jobs SET status='running' WHERE id=? AND status='queued'",[task.job_id]);
  await r.stories.executeTurn(await r.jobs.get(owner,task.job_id));
  assert.equal(requests.length,1);
  const prompt=requests[0].messages.map(m=>m.content).join('\n');
  assert.match(prompt,/周一/);
  assert.match(prompt,/character_silhouettes/);
  assert.doesNotMatch(prompt,/尚未揭晓的往事|不发送这段完整档案/);
  const context=JSON.parse(prompt.split('当前世界、已解锁规则、场景、地点与角色：').at(-1).split('\n')[0]);
  assert.equal(context.schedules.length,0);
  assert.equal(context.characters.length,0);
  assert.deepEqual(context.character_silhouettes.map(c=>c.id),['a','b','d']);
  assert.match(context.character_silhouettes[0].role,/十一班学生/);
  assert.equal(context.character_silhouettes[0].last_event,'昨天在机库做实训。');
  assert.ok(context.character_silhouettes[2].schedule_exception);
  const res=await fetch(ctx.baseUrl+'/api/v1/stories/'+story.id);
  assert.equal(res.status,200);
  const world=(await res.json()).state.world;
  assert.deepEqual(world.player.location.path,room.path);
  assert.deepEqual(world.characters.map(c=>c.location.path),[room.path,hangar.path,hangar.path,hangar.path]);
  assert.deepEqual(world.characters.map(c=>c.temporary.behavior),['挥手','整理工具','整理工具','整理工具']);
  assert.equal(world.characters[0].sceneParticipation.mode,'local');
  assert.deepEqual(world.messages.filter(m=>m.type==='reply').map(m=>m.speaker_id),['a']);
});
