import test from 'node:test';
import assert from 'node:assert/strict';
import { startBrowserTestRuntime } from '../browser/fixtures/browser-runtime.mjs';
import { legacyCompilation } from '../browser/fixtures/legacy-compilation.mjs';

async function fixture(t){
  const ctx=await startBrowserTestRuntime();
  t.after(()=>ctx.cleanup());
  const {runtime:r,baseUrl}=ctx,owner=r.ownerId;
  const ws=await r.library.createWorkspace(owner,{name:'旧目录'});
  const sample=await legacyCompilation(r,owner,ws);
  const {book}=sample;
  const ref={workspace_id:ws.id,document_id:book.id,source_revision:book.source_revision};
  async function api(path,body,method=body?'POST':'GET',status=200){
    const response=await fetch(baseUrl+'/api/v1/'+path,{method,headers:{origin:baseUrl,'content-type':'application/json'},body:body?JSON.stringify(body):undefined});
    const value=await response.json();
    assert.equal(response.status,status,JSON.stringify(value).slice(0,260));
    return value;
  }
  const post=(values,status)=>api('documents/'+book.id+'/reslice',{...ref,...values},'POST',status);
  const versions=async()=> (await r.db.get('SELECT COUNT(*) n FROM source_versions WHERE document_id=?',[book.id])).n;
  return {r,owner,ws,...sample,api,post,ref,versions};
}

test('重新分章需预览确认，重定位多工作区进度、书签，旧故事和全文查找各用对应版本',async t=>{
  const {r,owner,ws,before,book,original,post,api,ref,versions}=await fixture(t);
  const second=await r.library.createWorkspace(owner,{name:'关联区'});
  await r.library.attachDocument(owner,second.id,book.id);
  const pos=Array.from(before.slice(0,before.indexOf('石阶上。'))).length;
  const progress={...ref,chapter_index:0,device_id:'pad',offset:pos};
  await api('reader-progress',progress,'PUT');
  await api('reader-progress',{...progress,chapter_index:1,offset:2,workspace_id:second.id,device_id:'pc'},'PUT');
  const marker={...ref,chapter_index:1,title:'归途后的晴天'};
  const stored=await api('bookmarks',marker,'POST',201);
  await api('bookmarks',{...ref,chapter_index:2},'POST',201);
  const oldStory=await r.stories.create(owner,{...ref,start_chapter_index:0,advance_mode:'codepoints'});
  const preview=await post({mode:'preview'});
  assert.deepEqual([preview.old_count,preview.chapter_count,preview.changed],[3,8,true]);
  assert.equal(await versions(),1);
  assert.equal((await post({mode:'apply'},400)).error.code,'chapter_plan_required');
  assert.equal((await post({mode:'apply',plan_id:'a'.repeat(64)},409)).error.code,'chapter_plan_changed');
  assert.equal((await post({mode:'preview',workspace_id:'wrong'},409)).error.code,'source_revision_changed');
  const confirmed={mode:'apply',plan_id:preview.plan_id};
  const applied=await post(confirmed);
  assert.equal(applied.reused,false);
  assert.equal(applied.chapter_count,8);
  assert.equal(await versions(),2);
  assert.notEqual(applied.source_revision,ref.source_revision);
  assert.equal((await post(confirmed,409)).error.code,'source_revision_changed');
  const bookNow=await r.library.getDocument(owner,book.id);
  assert.equal(bookNow.byte_hash,book.byte_hash);
  assert.equal(bookNow.content_hash,book.content_hash);
  assert.equal((await r.documents.blobs.get(bookNow.byte_hash)).toString('utf8'),original);
  const current=await api('documents/'+book.id+'/chapters');
  assert.equal(current.total,8);
  const pinned=await api('documents/'+book.id+'/chapters?story_id='+oldStory.id);
  assert.equal(pinned.total,3);
  assert.equal(pinned.items[0].title,'全文');
  assert.equal(pinned.items[0].source_revision,ref.source_revision);
  await api('documents/'+book.id+'/chapters?story_id=wrong',undefined,'GET',404);
  const resumed=await r.stories.get(owner,oldStory.id);
  assert.deepEqual(resumed.state.cursor,oldStory.state.cursor);
  const moved=await r.stories.shiftSource(owner,resumed.id,{base_revision:resumed.revision,branch_id:resumed.current_branch_id,delta:25,unit:'codepoints'});
  assert.equal(moved.story.state.source_binding.document_revision,ref.source_revision);
  assert.equal(moved.story.state.cursor.next_offset,25);
  const fresh=await r.stories.create(owner,{workspace_id:ws.id,document_id:book.id,start_chapter_index:5});
  assert.equal(fresh.state.source_binding.document_revision,applied.source_revision);
  assert.match(fresh.state.cursor.active_window.text,/石阶上/);
  const [a]=await r.library.getProgress(owner,ws.id,book.id);
  assert.equal(a.chapter_index,5);
  const text=(await r.documents.getChapterText(owner,current.items[a.chapter_index].id)).text;
  assert.ok(Array.from(text).slice(a.offset_codepoint).join('').startsWith('石阶上。'));
  const [b]=await r.library.getProgress(owner,second.id,book.id);
  assert.deepEqual([b.chapter_index,b.offset_codepoint],[6,2]);
  const marks=await r.library.listBookmarks(owner,ws.id,book.id);
  assert.deepEqual(marks.map(m=>[m.title,m.chapter_index]),[['归途后的晴天',6],['第四部 第二章 夕阳',7]]);
  assert.equal(marks[0].id,stored.id);
  for (const source_revision of [undefined,ref.source_revision]){
    await api('reader-progress',{...progress,source_revision},'PUT',409);
    await api('bookmarks',{...marker,source_revision},'POST',409);
  }
  await api('reader-progress',{...progress,chapter_index:6,offset:0,source_revision:applied.source_revision},'PUT');
  const noChange=await post({mode:'preview',source_revision:applied.source_revision});
  assert.equal(noChange.changed,false);
  assert.equal((await post({...confirmed,source_revision:applied.source_revision})).reused,true);
  assert.equal(await versions(),2);
  const result=await r.documents.importText(owner,ws.id,{text:original,title:book.title});
  assert.equal(result.document.id,book.id);
  assert.equal(result.reused,true);
  assert.equal(result.chapter_count,8);
});

test('重分章提交时另一端写入进度，原子取消并可从新进度重新计算',async t=>{
  const {r,owner,book,ws,post,ref,versions}=await fixture(t);
  const progress={...ref,chapter_index:1,device_id:'two',offset:0};
  await r.library.saveProgress(owner,progress);
  const plan=await post({mode:'preview'});
  const batch=r.db.batch.bind(r.db);
  let ran=false;
  r.db.batch=async stmts=>{
    if(!ran && stmts.some(s=>s.sql.startsWith('UPDATE reader_progress'))){
      ran=true;
      await r.library.saveProgress(owner,{...progress,offset:3});
    }
    return batch(stmts);
  };
  const apply={mode:'apply',plan_id:plan.plan_id};
  assert.equal((await post(apply,409)).error.code,'chapter_plan_stale');
  assert.equal(ran,true);
  assert.equal(await versions(),1);
  assert.equal((await r.library.getDocument(owner,book.id)).source_revision,ref.source_revision);
  assert.equal((await r.library.getProgress(owner,ws.id,book.id))[0].offset_codepoint,3);
  await post(apply);
  const [last]=await r.library.getProgress(owner,ws.id,book.id);
  assert.deepEqual([last.chapter_index,last.offset_codepoint],[6,3]);
});
