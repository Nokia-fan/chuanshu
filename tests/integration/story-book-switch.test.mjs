import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { startBrowserTestRuntime } from '../browser/fixtures/browser-runtime.mjs';
import { storyMemoryCursor, cursorPosition, memoryEligible } from '../../shared/domain/story-memory-visibility.mjs';

async function books(t){
  const ctx=await startBrowserTestRuntime(), r=ctx.runtime, owner=r.ownerId;
  t.after(()=>ctx.cleanup());
  const ws=await r.library.createWorkspace(owner,{name:'两地一档'});
  async function book(name,workspace=ws) {
    return (await r.documents.importText(owner,workspace.id,{title:name,
      text:'第1章 车站\n'+('在'+name+'的站台上等车。\n').repeat(130)+'\n第2章 街道\n'+('沿着'+name+'大街散步。\n').repeat(145)})).document;
  }
  const a=await book('南城'), b=await book('北镇');
  const story=await r.stories.create(owner,{workspace_id:ws.id,document_id:a.id,start_chapter_index:1,advance_mode:'codepoints',
    world:{location:{path:['河畔']},background:'合同尚未签完'},
    characters:[{id:'companion',fixed:{name:'沈清',role:'同行者'},
      temporary:{behavior:'核对车票',location:{path:['河畔']}},
      variable:{relationship:{affection:46,trust:57,familiarity:51}},location:{path:['河畔']},present:true}]});
  const move=async(ref,delta)=>(await r.stories.shiftSource(owner,story.id,
    {unit:'codepoints',delta,base_revision:ref.revision,branch_id:ref.current_branch_id})).story;
  const change=(ref,doc,extra={})=>r.stories.edit(owner,story.id,{target:'source_book',base_revision:ref.revision,
    patch:{document_id:doc.id},...extra});
  const get=()=>r.stories.get(owner,story.id);
  const navigate=async(ref,redo=false)=>{
    await r.stories[redo?'redoTurn':'undoTurn'](owner,story.id,{request_id:randomUUID(),base_revision:ref.revision,
      branch_id:ref.current_branch_id,...(redo?{}:{scope:'step'})});
    return get();
  };
  return {r,owner,ws,story,a,b,move,change,book,get,navigate};
}

test('同档换书按作品恢复章和码点，刷新、撤回、重做、回溯同步原文绑定，未改角色与关系',async t=>{
  const {r,owner,story,a,b,move,change,get,navigate}=await books(t);
  const initial=await move(story,143);
  assert.equal(initial.state.cursor.next_offset,143);
  const checkpoint=await r.stories.createCheckpoint(owner,story.id,{name:'南城出发',request_id:randomUUID(),base_revision:initial.revision});
  const first=await change(initial,b);
  const verify=async (ref,book,index,offset)=>{
    assert.equal(ref.id,story.id);
    assert.equal(ref.document_id,book.id);
    assert.equal(ref.state.source_binding.document_id,book.id);
    assert.equal(ref.state.cursor.chapter_index,index);
    assert.equal(ref.state.cursor.next_offset,offset);
    assert.ok(ref.state.cursor.active_window.text.includes(book.title));
    assert.deepEqual(ref.state.world.characters,initial.state.world.characters);
    assert.deepEqual(ref.state.world.player,initial.state.world.player);
    const page=await r.stories.getMessagePage(owner,story.id,{includeSummary:true});
    assert.equal(page.story.document_id,book.id);
    assert.equal(page.story.state.cursor.next_offset,offset);
    const row=await r.db.get('SELECT document_id,source_version_id FROM sessions WHERE id=?',[story.id]);
    assert.equal(row.document_id,book.id);
    assert.equal(row.source_version_id,ref.state.source_binding.source_version_id);
  };
  await verify(first,b,0,0);
  assert.equal(first.undo_action,'change');
  assert.equal(first.state.source_positions[a.id].next_offset,143);
  assert.equal(JSON.stringify(first.state.source_positions).includes('沿着南城'),false);
  await assert.rejects(r.library.deleteDocument(owner,a.id,true),{code:'document_pinned_by_story'});
  const undone=await navigate(first);
  await verify(undone,a,1,143);
  const redone=await navigate(undone,true);
  await verify(redone,b,0,0);
  const north=await move(redone,75);
  const south=await change(north,a);
  await verify(south,a,1,143);
  const ack=await change(south,b,{compact:true});
  assert.deepEqual(Object.keys(ack).sort(),['document_id','id','revision']);
  await verify(await get(),b,0,75);
  const restored=await r.stories.restoreCheckpoint(owner,story.id,checkpoint.id,{request_id:randomUUID(),base_revision:ack.revision});
  await verify(restored,a,1,143);
});

test('换书只能在本工作区，旧修订、伪造坐标无效，同书不产生新修订',async t=>{
  const {r,owner,story,a,b,book,change,get}=await books(t);
  const outside=await book('海港',await r.library.createWorkspace(owner,{name:'另一个工作区'}));
  await assert.rejects(change(story,outside),{code:'document_not_attached'});
  await assert.rejects(change(story,{id:randomUUID()}),{code:'document_not_found'});
  await assert.rejects(change(story,b,{patch:{document_id:b.id,next_offset:8}}),{code:'story_book_invalid'});
  assert.equal((await change(story,a)).revision,story.revision);
  const changed=await change(story,b);
  await assert.rejects(change(story,a),{code:'story_revision_conflict'});
  assert.equal((await get()).revision,changed.revision);
  assert.equal((await get()).document_id,b.id);
});

test('旧书的往事使用其保存位置判断，不能由另一本书更晚的章节解锁',()=>{
  const story={state:{source_binding:{document_revision:'new'},cursor:{chapter_index:8,next_offset:509},
    source_positions:{one:{binding:{document_revision:'old'},chapter_index:2,active_end:120}}}};
  const pos=cursorPosition(storyMemoryCursor(story));
  const seen={known_from:{document_revision:'old',chapter_index:2,source_offset:119}};
  assert.equal(memoryEligible(seen,pos),true);
  assert.equal(memoryEligible({known_from:{...seen.known_from,source_offset:121}},pos),false);
  assert.equal(memoryEligible({known_from:{...seen.known_from,chapter_index:3}},pos),false);
  story.state.cursor.chapter_index=0;
  assert.equal(memoryEligible(seen,cursorPosition(storyMemoryCursor(story))),true);
});

test('换书后首轮只发送新书正文，推进留在该书，再换回后读到原书进度和新经历',async t=>{
  const {r,owner,story,a,b,move,change,get}=await books(t);
  const conn=await r.connections.save(owner,{name:'本机模拟',provider:'test',base_url:'http://127.0.0.1:9/v1',chat_model:'fake',api_key:'fixture-only'});
  await r.connections.setActive(owner,conn.id);
  const prompts=[];
  r.provider.request=async({messages})=>{
    prompts.push(messages.map(m=>m.content).join('\n'));
    return {content:JSON.stringify({narrative:'沈清核对了两张票，在票上写下了数字七。',elapsedMinutes:2,sourceAdvanceCodepoints:31}),
      finish_reason:'stop',usage:{input_tokens:42,output_tokens:16}};
  };
  const start=await move(story,143);
  const travel=await change(start,b);
  assert.equal(prompts.length,0);
  const {job_id}=await r.stories.queueTurn(owner,story.id,{base_revision:travel.revision,branch_id:travel.current_branch_id,
    turn_id:randomUUID(),action:'请沈清帮忙看看车票。',advance_policy:'codepoints'});
  r.queue.wake();
  for(let i=0;i<260;i++){
    const status=await r.jobs.get(owner,job_id);
    if(!['running','validating','queued'].includes(status.status)){
      assert.equal(status.status,'ready',status.error?.code);break;
    }
    await new Promise(resolve=>setTimeout(resolve,25));
  }
  assert.equal(prompts.length,1);
  assert.match(prompts[0],/北镇的站台/);
  assert.doesNotMatch(prompts[0],/南城大街散步/);
  assert.match(prompts[0],/沈清/);
  const after=await get();
  assert.equal(after.state.cursor.next_offset,31);
  const returned=await change(after,a);
  assert.equal(returned.state.cursor.next_offset,143);
  assert.equal(returned.state.world.turn,after.state.world.turn);
  assert.equal(returned.state.source_positions[b.id].next_offset,31);
  assert.ok(returned.state.world.messages.some(m=>m.content?.includes('票上写下了数字七')));
  assert.equal(prompts.length,1);
});
