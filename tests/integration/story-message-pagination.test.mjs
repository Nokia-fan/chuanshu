import { tmpdir as testTempDir } from 'node:os';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import { createRuntime } from '../../server.mjs';

test('story message pages are bounded, turn-complete, cursor-stable, and assistant reads omit duplicate story state', { timeout: 30_000 }, async (t) => {
  const scratchRoot=testTempDir();
  await mkdir(scratchRoot,{recursive:true});
  const dataDir=await mkdtemp(path.join(scratchRoot,'chuanshu-story-message-pages-'));
  const runtime=await createRuntime({
    host:'127.0.0.1',port:0,dataDir,databasePath:path.join(dataDir,'chuanshu.sqlite'),
    blobDir:path.join(dataDir,'blobs'),tempDir:path.join(dataDir,'tmp'),secretKeyPath:path.join(dataDir,'secret.key'),
    publicOrigin:'',trustedProxy:false,secureCookies:false,maxJsonBytes:4*1024*1024,maxDocumentBytes:2*1024*1024,
    maxBundleBytes:1024*1024,maxUrlRedirects:1,urlTimeoutMs:1000
  });
  runtime.server.listen(0,'127.0.0.1');
  await new Promise((resolve,reject)=>{runtime.server.once('listening',resolve);runtime.server.once('error',reject);});
  const base=`http://127.0.0.1:${runtime.server.address().port}`;
  t.after(async()=>{
    await new Promise((resolve)=>runtime.server.close(()=>resolve())).catch(()=>{});
    await runtime.db.checkpoint().catch(()=>{});
    await runtime.db.close().catch(()=>{});
    await rm(dataDir,{recursive:true,force:true});
  });
  async function call(route) {
    const response=await fetch(`${base}${route}`,{headers:{origin:base}});
    const payload=await response.json().catch(()=>null);
    return {response,payload,bytes:Buffer.byteLength(JSON.stringify(payload??null))};
  }

  const ownerId=runtime.ownerId;
  const workspace=await runtime.library.createWorkspace(ownerId,{name:'故事分页隔离验收'});
  const imported=await runtime.documents.importText(ownerId,workspace.id,{title:'分页隔离原文',source:'synthetic-fixture',text:'第一章\n林遥打开书页，房间保持安静。'});
  const story=await runtime.stories.create(ownerId,{workspace_id:workspace.id,document_id:imported.document.id,start_chapter_index:0,world:{assistant_threads:[{id:'alt',name:'备用线程'}]}});
  const fixtureMessages=Array.from({length:260},(_,index)=>{
    const turnId=`turn-${String(index).padStart(3,'0')}`;
    return [
      {id:`action-${index}`,role:'user',type:'action',turn_id:turnId,timestamp:new Date(Date.UTC(2026,0,1,0,index)).toISOString(),content:`行动 ${index} ${'A'.repeat(480)}`},
      {id:`narrative-${index}`,role:'assistant',type:'narrative',turn_id:turnId,timestamp:new Date(Date.UTC(2026,0,1,0,index)).toISOString(),content:`旁白 ${index} ${'B'.repeat(480)}`}
    ];
  }).flat();
  const state=structuredClone(story.state);
  state.world.messages=fixtureMessages;
  const seeded=await runtime.stories.commitPreparedRevision(ownerId,story,state,{kind:'synthetic_message_fixture'});

  const full=await call(`/api/v1/stories/${encodeURIComponent(story.id)}`);
  const first=await call(`/api/v1/stories/${encodeURIComponent(story.id)}/messages?limit=20&include_summary=1`);
  assert.equal(full.response.status,200);
  assert.equal(first.response.status,200,JSON.stringify(first.payload));
  assert.equal(first.payload.story.message_count,520);
  assert.deepEqual(first.payload.story.state.world.messages,[]);
  assert.equal(first.payload.story_revision,seeded.revision);
  assert.equal(first.payload.page_turn_count,20);
  assert.equal(first.payload.messages.length,40,'each page contains both messages from every selected turn');
  assert.deepEqual([...new Set(first.payload.messages.map((message)=>message.turn_id))],Array.from({length:20},(_,index)=>`turn-${String(index+240).padStart(3,'0')}`));
  assert.ok(first.bytes*4<full.bytes,`summary plus latest page ${first.bytes}B should be far smaller than full story ${full.bytes}B`);
  assert.ok(first.payload.before_cursor);

  const firstOlder=await call(`/api/v1/stories/${encodeURIComponent(story.id)}/messages?limit=20&before=${encodeURIComponent(first.payload.before_cursor)}`);
  assert.equal(firstOlder.response.status,200);
  assert.deepEqual([...new Set(firstOlder.payload.messages.map((message)=>message.turn_id))],Array.from({length:20},(_,index)=>`turn-${String(index+220).padStart(3,'0')}`));

  const afterPage=await runtime.stories.get(ownerId,story.id);
  const nextState=structuredClone(afterPage.state);
  nextState.world.messages.push(
    {id:'action-260',role:'user',type:'action',turn_id:'turn-260',timestamp:'2026-01-01T05:00:00.000Z',content:`行动 260 ${'C'.repeat(480)}`},
    {id:'narrative-260',role:'assistant',type:'narrative',turn_id:'turn-260',timestamp:'2026-01-01T05:00:00.000Z',content:`旁白 260 ${'D'.repeat(480)}`}
  );
  const appended=await runtime.stories.commitPreparedRevision(ownerId,afterPage,nextState,{kind:'synthetic_message_append'});
  await runtime.stories.appendAssistantMessages(ownerId,story.id,{base_revision:appended.revision,messages:[
    {id:'assistant-main',role:'assistant',type:'assistant_response',thread_id:'main',content:'主线程消息'},
    {id:'assistant-alt',role:'assistant',type:'assistant_response',thread_id:'alt',content:'备用线程消息'}
  ]});

  const olderAfterAppend=await call(`/api/v1/stories/${encodeURIComponent(story.id)}/messages?limit=20&before=${encodeURIComponent(first.payload.before_cursor)}`);
  assert.equal(olderAfterAppend.response.status,200,JSON.stringify(olderAfterAppend.payload));
  assert.deepEqual([...new Set(olderAfterAppend.payload.messages.map((message)=>message.turn_id))],[...new Set(firstOlder.payload.messages.map((message)=>message.turn_id))], 'an appended turn does not move an existing cursor boundary');
  const newest=await call(`/api/v1/stories/${encodeURIComponent(story.id)}/messages?limit=20`);
  assert.deepEqual([...new Set(newest.payload.messages.map((message)=>message.turn_id))],Array.from({length:20},(_,index)=>`turn-${String(index+241).padStart(3,'0')}`));
  assert.equal(newest.payload.story_revision,appended.revision+1);

  const assistantMain=await call(`/api/v1/stories/${encodeURIComponent(story.id)}/assistant-messages?limit=20&thread_id=main`);
  const assistantAlt=await call(`/api/v1/stories/${encodeURIComponent(story.id)}/assistant-messages?limit=20&thread_id=alt`);
  assert.equal(assistantMain.response.status,200);
  assert.deepEqual(assistantMain.payload.story.state.world.messages,[],'assistant reads retain a light compatibility summary without duplicating story messages');
  assert.equal(assistantMain.payload.story_revision,appended.revision+1);
  assert.deepEqual(assistantMain.payload.messages.map((message)=>message.id),['assistant-main']);
  assert.deepEqual(assistantAlt.payload.messages.map((message)=>message.id),['assistant-alt']);

  const invalidLimit=await call(`/api/v1/stories/${encodeURIComponent(story.id)}/messages?limit=51`);
  assert.equal(invalidLimit.response.status,400);
  const otherStory=await runtime.stories.create(ownerId,{workspace_id:workspace.id,document_id:imported.document.id,start_chapter_index:0});
  const wrongStoryCursor=await call(`/api/v1/stories/${encodeURIComponent(otherStory.id)}/messages?limit=20&before=${encodeURIComponent(first.payload.before_cursor)}`);
  assert.equal(wrongStoryCursor.response.status,400);
});
