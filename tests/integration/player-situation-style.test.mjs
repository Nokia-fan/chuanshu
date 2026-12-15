import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { startBrowserTestRuntime } from '../browser/fixtures/browser-runtime.mjs';
import { getStoryStyles, saveStoryStyle } from '../../server/services/story-style-service.mjs';

const scene = '张明独自一人拜访陈家。';
const link = {mode:'library',id:'close-detail'};
const original = '门铃响起。陈岚打开门，朝我点点头。📚我和同伴从客厅走出院门，恰好遇见接到通知的来客。林乔、老周刚刚走到门口。第二天清晨，旧街又恢复了热闹。';
const stubLocation = {path:['陈家','客厅']};

async function fixture(t) {
  const ctx=await startBrowserTestRuntime();
  const r=ctx.runtime, owner=r.ownerId;
  const calls=[], pending=[];
  const model=createServer(async(req,res)=>{
    let raw='';
    req.setEncoding('utf8');
    for await (const chunk of req) raw+=chunk;
    calls.push(JSON.parse(raw));
    const output=pending.shift() || {};
    const data={narrative:'门上的风铃轻轻响了一声，陈岚留在客厅里。',elapsedMinutes:1,sourceAdvanceCodepoints:0,...output};
    res.writeHead(200,{'content-type':'application/json'});
    res.end(JSON.stringify({model:'synthetic',choices:[{finish_reason:'stop',message:{role:'assistant',content:JSON.stringify(data)}}],
      usage:{prompt_tokens:60,completion_tokens:50,total_tokens:110}}));
  });
  await new Promise(resolve=>model.listen(0,'127.0.0.1',resolve));
  t.after(async()=>{model.closeAllConnections();await new Promise(resolve=>model.close(resolve));await ctx.cleanup();});
  const ws=await r.library.createWorkspace(owner,{name:'文本与玩家情境'});
  const {document}=await r.documents.importText(owner,ws.id,{title:'风铃',text:'第一章 家访\n'+original+'\n第二章 门外\n河边的路还铺着新雪。'});
  const connection=await r.connections.save(owner,{name:'独立模拟',provider:'test',base_url:'http://127.0.0.1:'+model.address().port+'/v1',chat_model:'synthetic',api_key:'synthetic-fixture'});
  await r.connections.setActive(owner,connection.id);
  async function api(route,body,method=body?'POST':'GET',expected=200) {
    const res=await fetch(ctx.baseUrl+'/api/v1/'+route,{method,headers:{origin:ctx.baseUrl,'content-type':'application/json'},body:body?JSON.stringify(body):undefined});
    const data=await res.json();
    assert.equal(res.status,expected,route+' '+(data.error?.message||res.status));
    return data;
  }
  const style=(change,code=200)=>api('story-styles',change,'PUT',code);
  const create=(textStyle,options={},expected=201)=>api('stories',{
    workspace_id:ws.id,document_id:document.id,start_chapter_index:0,
    player:{name:'张明',situation:scene},characters:[],
    world:{title:'拜访',location:stubLocation,prompt:'保留局部提示词-174',textStyle},...options
  },'POST',expected);
  const read=id=>api('stories/'+id);
  const edit=(story,target,patch,code=200)=>api('stories/'+story.id+'/edits',{base_revision:story.revision,target,patch},'POST',code);
  const send=(story,turn_id,action='我向她问好。')=>api('stories/'+story.id+'/turns',{turn_id,branch_id:story.current_branch_id,
    base_revision:story.revision,advance_policy:'codepoints',action},'POST',202);
  const wait=async id=>{
    for(let n=0;n<320;n++){
      const job=await r.jobs.get(owner,id);
      if(!['queued','running','validating'].includes(job.status)) {
        assert.equal(job.status,'ready',JSON.stringify(job.error));
        return job;
      }
      await delay(20);
    }
    throw Error('模拟回合超时');
  };
  async function play(story,result={},action,expectedCalls=1){
    const n=calls.length;
    pending.push(result);
    const {job_id}=await send(story,randomUUID(),action);
    await wait(job_id);
    assert.equal(calls.length,n+expectedCalls);
    return read(story.id);
  }
  const wire=()=>calls.at(-1).messages.map(m=>m.content).join('\n');
  return {r,owner,api,style,create,edit,read,send,wait,play,wire,calls};
}

test('an explicit starting place anchors the player, the first request and place history, leaving independent roles in place',async t=>{
  const {create,read,play,wire,calls}=await fixture(t);
  const here={path:['陈家','二楼','书房']};
  const characters=[{id:'chen',fixed:{name:'陈岚'},variable:{},location:stubLocation,temporary:{location:stubLocation,present:true},present:true}];
  const story=await create(link,{world:{location:here,time:'2026-12-14T10:30',textStyle:link},characters});
  const saved=await read(story.id);
  const checkLocation=({state:{world}})=>{
    assert.equal(world.location_initialized,true);
    assert.deepEqual(world.location.path,here.path);
    assert.deepEqual(world.player.location,world.location);
    assert.deepEqual(world.characters.find(c=>c.id==='chen').location.path,stubLocation.path);
    assert.ok(world.placeMemory.entries.some(e=>e.path.join('/')==='陈家/二楼/书房'));
  };
  checkLocation(saved);
  assert.equal(saved.state.world.initialTime,'2026-12-14T10:30');
  assert.deepEqual(saved.state.world.textStyle,link);
  assert.equal(calls.length,0);
  const next=await play(saved,{narrative:'你在书房里听到了脚步声。'},'我留在这里。');
  checkLocation(next);
  assert.ok(wire().includes('玩家当前结构化地点='+JSON.stringify(saved.state.world.location)));
  const automatic=await create(undefined,{world:{},characters});
  assert.deepEqual(automatic.state.world.location.path,stubLocation.path);
  const fallback=await create(undefined,{world:{}});
  assert.equal(fallback.state.world.location_initialized,false);
  assert.match(fallback.state.world.scene.title,/家访/);
  assert.deepEqual(fallback.state.world.location.path,[fallback.state.world.scene.title]);
  assert.equal(calls.length,1);
});

test('story style titles load without bodies and editing exposes only the chosen text',async t=>{
  const {api,style}=await fixture(t);
  const saved=await style({op:'create',name:'暮色',text:'只写余晖。',base_revision:0});
  const path='story-styles?view=titles';
  const titles=await api(path);
  assert.deepEqual(titles.items,saved.items.map(({id,name})=>({id,name})));
  const current=await api(path+'&edit='+saved.changed_id);
  assert.deepEqual(current.items[0],titles.items[0]);
  assert.equal(current.items[1].text,'只写余晖。');
  const updated=await api(path,{op:'update',id:saved.changed_id,name:'暮色',text:'斜阳。',base_revision:1},'PUT');
  assert.deepEqual(updated.items[0],titles.items[0]);
  assert.equal(updated.items[1].text,'斜阳。');
  const absent=await api(path+'&edit=not-found');
  assert.deepEqual(absent.items,titles.items);
  assert.equal((await api('story-styles')).items[0].text,saved.items[0].text);
});

test('text style library uses an owner revision, supports deletion to empty, and cannot alter global prompts',async t=>{
  const {api,style,r,owner,create}=await fixture(t);
  const originalPrompts=await api('prompts');
  const initial=await api('story-styles');
  assert.equal(initial.revision,0);
  assert.equal(initial.items[0].name,'近景白描');
  assert.equal(initial.items[0].id,link.id);
  for (const word of ['原文','人物口吻','玩家','动作','回应','细节']) {
    assert.ok(initial.items[0].text.includes(word),word);
  }
  const saved=await style({op:'create',base_revision:0,name:'白描',text:'不另加评语。'});
  assert.equal(saved.items.length,2);
  assert.equal(saved.revision,1);
  const id=saved.changed_id;
  await style({op:'delete',base_revision:0,id},409);
  await style({op:'create',base_revision:1,name:'白描',text:'冲突'},400);
  await style({op:'update',base_revision:1,name:'白描',text:'  ',id},400);
  await style({op:'update',base_revision:1,name:'白描',text:'字'.repeat(12001),id},400);
  const updates=await Promise.allSettled(['短句','长句'].map(text=>saveStoryStyle(r.db,owner,{op:'update',base_revision:1,id,name:'新名字',text})));
  assert.equal(updates.filter(v=>v.status==='fulfilled').length,1);
  assert.equal(updates.find(v=>v.status==='rejected').reason.code,'story_style_conflict');
  const current=await api('story-styles');
  assert.equal(current.items[1].name,'新名字');
  assert.equal(current.items[1].id,id);
  assert.deepEqual(await getStoryStyles(r.db,'different-owner'),initial);
  await assert.rejects(saveStoryStyle(r.db,'different-owner',{op:'delete',base_revision:0,id}),{code:'story_style_missing'});
  await style({op:'delete',id,base_revision:2});
  await create({mode:'library',id}, {},404);
  await create({mode:'custom',text:''},{},400);
  await style({op:'delete',id:link.id,base_revision:3});
  assert.deepEqual((await api('story-styles')).items,[]);
  assert.equal((await api('preferences')).story_text_styles_v1,undefined);
  assert.deepEqual(await api('prompts'),originalPrompts);
});

test('the personal sensory style changes narrative focus only after a deliberate attachment and leaves literal user styles alone',async t=>{
  const {api,create,play,wire,edit,style,calls}=await fixture(t);
  const factory=(await api('story-styles')).items[0];
  const world={location:stubLocation,prompt:'原有的局部措辞-508',generationStrategy:{source_fidelity:'strict'}};
  const action='我看向她的脸。';
  const inactive=await create(undefined,{world});
  await play(inactive,{},action);
  assert.ok(!wire().includes(factory.text));
  assert.match(wire(),/声音、触感、物件状态/);
  const active=await create(undefined,{world:{...world,textStyle:link}});
  const saved=await play(active,{},action);
  assert.equal(wire().split(factory.text).length,2);
  const final=calls.at(-1).messages.at(-1);
  assert.equal(final.role,'user');
  assert.ok(final.content.endsWith(factory.text));
  assert.ok(final.content.includes('【玩家行动】\n'+action));
  assert.ok(final.content.includes('【本轮结算】'));
  assert.ok(final.content.lastIndexOf('【本轮结算】')<final.content.indexOf('【本档文本提示词】'));
  assert.equal(saved.state.world.messages.findLast(m=>m.role==='user').content,action);
  assert.match(wire(),/原有的局部措辞-508/);
  assert.match(wire(),/玩家选择和 JSON/);
  assert.doesNotMatch(wire(),/声音、触感、物件状态|原作一笔带过的就收住/);
  assert.match(wire(),/禁止补充未提供的.*接触行为/);
  assert.equal(saved.state.world.generationStrategy.source_fidelity,'strict');
  assert.equal(saved.state.world.prompt,world.prompt);
  const replacement='只写景物，不加人物。';
  await style({op:'update',base_revision:0,id:factory.id,name:'我的文风',text:replacement});
  const updated=await play(saved,{},action);
  assert.equal(wire().split(replacement).length,2);
  assert.ok(!wire().includes(factory.text));
  const detached=await edit(updated,'world',{textStyle:null});
  await play(detached);
  assert.ok(!wire().includes(factory.text));
  assert.doesNotMatch(wire(),/本档文本提示词/);
  assert.match(wire(),/声音、触感、物件状态/);
  assert.match(wire(),/原作一笔带过的就收住/);
  assert.equal(calls.length,4);
});


test('a blank reply retries without dropping or duplicating the selected style or changing the player action',async t=>{
  const {api,create,play,wire,calls}=await fixture(t);
  const source=(await api('story-styles')).items[0].text;
  const draft=await create(link);
  const action='我跟她握手。';
  const next=await play(draft,{narrative:'   '},action,2);
  assert.equal(calls.length,2);
  for(const request of calls){
    const content=request.messages.map(m=>m.content).join('\n');
    assert.equal(content.split(source).length,2);
    assert.ok(request.messages.at(-1).content.endsWith(source));
  }
  assert.match(wire(),/上次回合格式错误/);
  assert.equal(next.revision,draft.revision+1);
  assert.equal(next.state.world.messages.filter(m=>m.role==='user'&&m.content===action).length,1);
});

test('final chat request uses exactly one linked or private style, while unlinked stories and global and local prompts stay intact',async t=>{
  const {api,style,create,play,wire,edit,r,owner}=await fixture(t);
  const p=(await api('story-styles')).items[0];
  let a=await create({...link,text:'untrusted raw copy'});
  assert.deepEqual(a.state.world.textStyle,link);
  let b=await create();
  b=await play(b);
  assert.ok(!wire().includes(p.text));
  a=await play(a);
  assert.equal(wire().split(p.text).length,2);
  assert.match(wire(),/保留局部提示词-174/);
  assert.doesNotMatch(wire(),/untrusted raw copy/);
  assert.equal(a.state.world.prompt,'保留局部提示词-174');
  const privateText='本档只描写听觉-328';
  b=await edit(b,'world',{textStyle:{mode:'custom',text:privateText}});
  await edit(b,'world',{textStyle:{mode:'library',id:'unknown'}},404);
  await style({op:'update',base_revision:0,id:p.id,name:'新的名字',text:'新挂载内容-654'});
  a=await play(a);
  assert.match(wire(),/新挂载内容-654/);
  assert.ok(!wire().includes(p.text));
  b=await play(b);
  assert.match(wire(),/本档只描写听觉-328/);
  assert.doesNotMatch(wire(),/新挂载内容-654/);
  const snapshot=await r.provider.snapshotPrompts(owner);
  assert.ok(!JSON.stringify(snapshot).includes(privateText));
  await style({op:'delete',base_revision:1,id:p.id});
  a=await play(a);
  assert.doesNotMatch(wire(),/新挂载内容-654|本档文本提示词/);
  assert.match(wire(),/保留局部提示词-174/);
  b=await play(b);
  assert.match(wire(),/本档只描写听觉-328/);
  b=await edit(b,'world',{textStyle:null});
  b=await play(b);
  assert.doesNotMatch(wire(),/本档只描写听觉-328|本档文本提示词/);
});

test('queued turns and replays keep the originally attached text without double billing',async t=>{
  const {r,owner,api,style,create,wait,send,wire,calls}=await fixture(t);
  const p=(await api('story-styles')).items[0];
  const st=await create(link);
  const turn_id=randomUUID();
  const frozen=await r.stories.queueTurn(owner,st.id,{turn_id,action:'我向她问好。',base_revision:st.revision,branch_id:st.current_branch_id,advance_policy:'codepoints'});
  await style({op:'update',base_revision:0,id:p.id,name:p.name,text:'后来的文字-967'});
  assert.equal((await r.jobs.get(owner,frozen.job_id)).request.style_prompt,p.text);
  r.queue.wake();
  await wait(frozen.job_id);
  assert.ok(wire().includes(p.text));
  assert.doesNotMatch(wire(),/后来的文字-967/);
  const again=await send(st,turn_id);
  assert.equal(again.job_id,frozen.job_id);
  assert.equal(calls.length,1);
});

for (const bound of [false,true]) test('player situation persists, respects locks, updates and clears independently of '+(bound?'bound character':'player pose'),async t=>{
  const {create,play,edit,wire,read}=await fixture(t);
  const actor={id:'lin',fixed:{name:'林舟',role:'记者'},temporary:{present:true,location:stubLocation},variable:{},present:true,location:stubLocation};
  let st=await create(undefined,{characters:bound?[actor]:[],player:{name:'张明'}});
  if(bound)st=await edit(st,'player_binding',{character_id:actor.id});
  const solo=bound?'林舟独自一人拜访陈家。':scene;
  st=await edit(st,'player',{situation:'  '+solo+' ',field_locks:{situation:true}});
  assert.equal(st.state.world.player.situation,solo);
  st=await play(st,{player:{situation:'其他人跟来了',behavior:'抬手敲门',pose:{upper:'举手',lower:'站立'}}});
  assert.match(wire(),/原作同行者从这次事件中排除/);
  assert.ok(wire().includes(solo));
  assert.match(wire(),/"locked_fields":\["situation"\]/);
  assert.match(wire(),/情境文字锁定/);
  assert.equal(st.state.world.player.situation,solo);
  assert.equal(st.state.world.player.behavior,'抬手敲门');
  assert.equal(st.state.world.player.pose.upper,'举手');
  if(bound)assert.ok(!JSON.stringify(st.state.world.characters).includes(solo));
  st=await edit(st,'player',{field_locks:{situation:false}});
  st=await play(st,{player:{behavior:'打招呼'}});
  assert.equal(st.state.world.player.situation,solo);
  st=await play(st,{player:{situation:'与陈岚一起在书店挑书。'}});
  assert.equal(st.state.world.player.situation,'与陈岚一起在书店挑书。');
  st=await play(st,{player:{situation:''}});
  assert.match(wire(),/与陈岚一起在书店挑书/);
  assert.equal((await read(st.id)).state.world.player.situation,'');
  st=await edit(st,'player',{situation:'去客厅喝茶'});
  st=await edit(st,'player',{situation:''});
  assert.equal((await read(st.id)).state.world.player.situation,'');
  await edit(st,'player',{situation:[]},400);
  await edit(st,'player',{situation:'字'.repeat(501)},400);
});

test('ordinary codepoint turns use a unique quoted endpoint without jumping over a later arrival',async t=>{
  const {create,play,wire}=await fixture(t);
  let st=await create();
  const quote='朝我点点头。📚';
  st=await play(st,{sourceAdvanceCodepoints:0,sourceAdvanceThrough:quote},'我只拿起电话，没有拨号。');
  assert.equal(st.state.cursor.next_offset,0);
  assert.match(wire(),/提议、威胁、准备、被打断不算做成/);
  assert.match(wire(),/sourceAdvanceThrough/);
  assert.doesNotMatch(wire(),/原文开头已出现的结果若尚未写入实况，必须/);
  const src=st.state.cursor.active_window.text;
  const end=Array.from(src.slice(0,src.indexOf(quote)+quote.length)).length;
  st=await play(st,{sourceAdvanceCodepoints:1200,sourceAdvanceThrough:quote},'我留在屋里向陈岚问好。');
  assert.equal(st.state.cursor.next_offset,end);
  assert.equal(st.state.cursor.chapter_index,0);
  assert.match(st.state.cursor.active_window.text,/走出院门/);
  st=await play(st,{sourceAdvanceCodepoints:2,sourceAdvanceThrough:'窗口里根本没有这句'},'我继续留在室内。');
  assert.equal(st.state.cursor.next_offset,end+2);
});

for (const runtime of [false,true]) test((runtime?'runtime':'classic')+' group movement expires an obsolete situation without an extra model call',async t=>{
  const {create,play,wire,edit,calls}=await fixture(t);
  const dining={path:['老街','饭店']}, outside={path:['老街','正门外']}, home={path:['张明家']};
  const actors=['林乔','老周'].map((name,i)=>({id:'c'+i,fixed:{name,role:'同事'},temporary:{present:true,location:dining},variable:{},present:true,location:dining,sceneParticipation:{mode:'local'}}));
  let st=await create(undefined,{characters:actors,player:{name:'张明',situation:'张明和林乔、老周在饭店吃饭。'},world:{location:dining,...(runtime?{character_policy:'rumu-runtime-v2'}:{})}});
  const move=(character_id,location,withPlayer=false)=>({character_id,location,action:'move',withPlayer});
  const place=()=>st.state.world.player.situation;
  st=await play(st,{playerSituation:'=',narrative:'林乔请店员再添一碗饭。'},'我们在商量等会儿要去哪里。');
  assert.match(place(),/吃饭/);
  assert.match(wire(),/回合末给根对象 playerSituation/);
  assert.match(wire(),/回合结束时的 player\.behavior 和 player\.pose.*写结束后的姿态/);
  st=await play(st,{world:{location:outside},spatialChanges:[move('c0',outside,true),move('c1',outside,true)],
    narrative:'吃过晚饭，三个人一起出门。',sourceAdvanceCodepoints:4},'我们吃完晚饭一起离开。');
  assert.match(place(),/林乔、老周同行/);
  assert.doesNotMatch(place(),/饭店|吃饭/);
  for(const c of st.state.world.characters){
    assert.deepEqual(c.location.path,outside.path);
    assert.deepEqual(c.temporary.location.path,outside.path);
  }
  st=await play(st,{playerSituation:'张明与林乔一同去车站。',spatialChanges:[move('c1',{path:['出租车']})]},'老周先走。');
  assert.equal(place(),'张明与林乔一同去车站。');
  assert.doesNotMatch(place(),/老周/);
  st=await play(st,{world:{location:home},spatialChanges:[move('c0',{path:['林乔家']})],playerSituation:'=',narrative:'张明和林乔道别，各自回家。'},'就此散场。');
  assert.equal(place(),'');
  st=await play(st,{playerSituation:'张明在书房读信。',sourceAdvanceCodepoints:3},'我开始读信。');
  assert.equal(place(),'张明在书房读信。');
  assert.equal(st.state.cursor.next_offset,7);
  st=await edit(st,'player',{field_locks:{situation:true}});
  st=await play(st,{playerSituation:'',world:{location:outside},sourceAdvanceCodepoints:5},'我走出家门。');
  assert.equal(place(),'张明在书房读信。');
  assert.deepEqual(st.state.world.player.location.path,outside.path);
  assert.equal(st.state.cursor.next_offset,12);
  st=await edit(st,'player',{field_locks:{situation:false}});
  st=await play(st,{playerSituation:''});
  assert.equal(place(),'');
  assert.equal(calls.length,7);
});

for (const compact of [false,true]) test((compact?'compact':'world')+' shared destination moves only participating companions, respects individual decisions, and skips old bystanders',async t=>{
  const {create,play,wire}=await fixture(t);
  const table={path:['饭店','临窗桌']},door={path:['门外']}, elsewhere={path:['图书馆']};
  const named=['林乔','老周','阿禾','顾客','季友'];
  const characters=named.map((name,i)=>{
    const location=i===2?elsewhere:table;
    return {id:'party-'+i,fixed:{name},temporary:{location,present:true},variable:{},present:true,location,sceneParticipation:{mode:i===2?'none':'local'}};
  });
  let st=await create(undefined,{characters,player:{name:'张明',situation:'张明与三名朋友在临窗桌吃饭。'},world:{location:table,character_policy:'rumu-runtime-v2'}});
  const withPlayer=['party-0','老周','party-2','季友','季友','无此人',null];
  const text='张明、林乔和季友一起走到了门外。';
  const movement=compact ? {playerSituation:{text,path:door.path,withPlayer}} : {playerSituation:text,world:{location:door,withPlayer}};
  st=await play(st,{...movement,
    spatialChanges:[{action:'stay',character_id:'party-1'}],player:{behavior:'走出饭店'}},'我和林乔、季友一起出门，老周暂时留在原地。');
  const w=st.state.world;
  assert.match(wire(),/playerSituation.path 与 withPlayer/);
  assert.deepEqual(w.player.location.path,door.path);
  assert.equal(w.player.situation,text);
  for(const [index,c] of w.characters.entries()){
    const expected=[door,table,elsewhere,table,door][index].path;
    assert.deepEqual(c.location.path,expected,named[index]);
    assert.deepEqual(c.temporary.location.path,expected,named[index]);
  }
  st=await play(st,{playerSituation:{text:'',path:['家'],withPlayer:[]}},'我们各自回家。');
  assert.deepEqual(st.state.world.player.location.path,['家']);
  assert.equal(st.state.world.player.situation,'');
  assert.deepEqual(st.state.world.characters[0].location.path,door.path);
});

test('a later period stays available for a requested time skip, without forcing it into a current action',async t=>{
  const {play,wire,create}=await fixture(t);
  let st=await create();
  st=await play(st,{playerSituation:{text:'='}},'我在门口等她回答。');
  assert.match(wire(),/「第二天清晨」另起时段/);
  assert.equal(st.state.cursor.next_offset,0);
  st=await play(st,{playerSituation:{text:'='},sourceAdvanceCodepoints:1},'继续');
  assert.match(wire(),/「第二天清晨」另起时段/);
  assert.match(wire(),/本轮开始前仍有前段情节待演.*刚刚走到门口。.*不计入进度/);
  assert.equal(st.state.cursor.next_offset,1);
  st=await play(st,{sourceAdvanceCodepoints:17,playerSituation:{text:''}},'时间来到第二天清晨。');
  assert.doesNotMatch(wire(),/「第二天清晨」另起时段/);
  assert.equal(st.state.cursor.next_offset,18);
  assert.equal(st.state.world.player.situation,'');
});

test('completed joint travel in the new situation repairs an omitted list without guessing from plans or dialogue',async t=>{
  const {create,play,wire,calls}=await fixture(t);
  const table={path:['老街','饭店']},street={path:['老街']}, ticket={path:['车站']};
  const names=['林乔','老周','店员','邻桌客人'];
  const people=names.map((name,i)=>({id:'d'+i,fixed:{name},temporary:{location:table,present:true},variable:{},location:table,present:true,sceneParticipation:{mode:'local'}}));
  const start=(text='张明与林乔、老周饭后说定一起出门。')=>create(undefined,{characters:people,
    player:{name:'张明',situation:text},world:{location:table,character_policy:'rumu-runtime-v2'}});
  const locations=st=>st.state.world.characters.map(c=>c.location.path);
  let st=await play(await start(),{playerSituation:{text:'与林乔、老周走出饭店大门，站在老街街边',path:street.path},
    narrative:'三人吃过饭，一起走了出去。',sourceAdvanceCodepoints:6},'继续');
  assert.match(wire(),/已说定的共同行动照常执行/);
  assert.match(wire(),/没有决定的去留不代选/);
  assert.deepEqual(locations(st),[street,street,table,table].map(l=>l.path));
  assert.equal(st.state.cursor.next_offset,6);
  st=await play(st,{playerSituation:{text:'张明与林乔同行到车站。',path:ticket.path},spatialChanges:[{character_id:'d1',action:'move',location:'none'}]},'老周先走。');
  assert.deepEqual(locations(st),[ticket,street,table,table].map(l=>l.path));
  assert.equal(st.state.world.characters[1].sceneParticipation.mode,'none');
  assert.ok(!(st.state.world.locationRegistry||[]).some(p=>p.path?.includes('none')));
  for(const situation of [
    {text:'张明与林乔、老周商定明天一起走出北门。'},
    {text:'与林乔、老周走出大门。',withPlayer:[]},
    {text:'张明独自出门，想起与林乔、老周一起走出饭店的情形。'},
    {text:'='}
  ]){
    const next=await play(await start(),{playerSituation:{...situation,path:street.path},
      narrative:'你一个人走出饭店。'},'我先走。');
    assert.deepEqual(locations(next),people.map(()=>table.path),situation.text);
  }
  const stayed=await play(await start(),{playerSituation:{text:'张明与林乔、老周一同走出大门。',path:street.path},
    spatialChanges:[{character_id:'d1',action:'stay'}]},'我和林乔先走。');
  assert.deepEqual(locations(stayed),[street,table,table,table].map(l=>l.path));
  assert.equal(calls.length,7);
});

test('empty situation asks for new continuing activity, tolerates missing details, and accepts individual actor references',async t=>{
  const {create,play,wire}=await fixture(t);
  const s=await create(undefined,{characters:['王和风','高然'].map((name,i)=>({id:'p'+i,fixed:{name},temporary:{location:stubLocation,present:true},variable:{},location:stubLocation,present:true,sceneParticipation:{mode:'local'}})),
    player:{name:'张明'},world:{location:stubLocation}});
  const travel={playerSituation:{text:'张明与王和风、高然在一起。',path:['门外'],withPlayer:[{id:'character:p0'},{name:'高然'}]}};
  const next=await play(s,travel,'我和王和风、高然一起出门。');
  assert.match(wire(),/当前参与角色 ID 清单.*p0.*p1/);
  assert.match(wire(),/当前情境为空/);
  assert.deepEqual(next.state.world.characters.map(c=>c.location.path),[['门外'],['门外']]);
  const again=await play(next,{narrative:'高然指了指门边的长椅。'},'问问怎么走。');
  assert.equal(again.state.world.player.situation,'张明与王和风、高然在一起。');
});

test('a shared end location is never inferred from a different venue or an unseen character ID',async t=>{
  const {create,play,wire}=await fixture(t);
  const roles=['林乔','老周','顾客'].map((name,i)=>({id:'group'+i,fixed:{name},temporary:{location:stubLocation,present:true},variable:{},location:stubLocation,present:true,sceneParticipation:{mode:'local'}}));
  const start=()=>create(undefined,{characters:roles,player:{name:'张明',situation:'一起去车站。'},world:{location:stubLocation}});
  for (const [situation,where] of [
    [{text:'我与林乔在车站站牌下道别。'},'车站站牌'],
    [{text:'我与林乔在饭店约定改天聚餐。'},'客厅'],
    [{text:'张明独自出门。',withPlayer:['group2']},'客厅']
  ]){
    const st=await play(await start(),{playerSituation:{...situation,path:['车站站牌']}},'继续');
    assert.deepEqual(st.state.world.player.location.path,['车站站牌']);
    const positions=st.state.world.characters.map(c=>c.location.path.at(-1));
    assert.deepEqual(positions,[where,'客厅','客厅']);
    assert.doesNotMatch(wire(),/当前参与角色 ID 清单（JSON）=\[.*group2/);
  }
});
