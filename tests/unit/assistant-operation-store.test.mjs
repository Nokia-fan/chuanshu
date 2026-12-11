import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { SqliteClient } from '../../server/storage/sqlite-client.mjs';
import { AssistantOperationStore } from '../../server/services/assistant-operation-store.mjs';

test('assistant response and tool ledger persist atomically and keep stable identities on replay', async (t) => {
  const dataDir=await mkdtemp(path.join(os.tmpdir(),'assistant-operation-store-'));
  const db=new SqliteClient(path.join(dataDir,'test.sqlite'));
  t.after(async()=>{await db.close().catch(()=>{});await rm(dataDir,{recursive:true,force:true});});
  const stamp=new Date().toISOString();
  await db.batch([
    {sql:'INSERT INTO owners(id,password_salt,password_hash,created_at) VALUES(?,?,?,?)',params:['owner-1','salt','hash',stamp]},
    {sql:'INSERT INTO workspaces(id,owner_id,name,created_at,updated_at) VALUES(?,?,?,?,?)',params:['workspace-1','owner-1','test',stamp,stamp]},
    {sql:'INSERT INTO documents(id,owner_id,title,source,source_revision,byte_hash,content_hash,normalizer_version,mime_type,encoding,status,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)',params:['document-1','owner-1','test','upload','source-1','byte-hash','content-hash','normalizer-v1','text/plain','utf-8','ready',stamp,stamp]},
    {sql:'INSERT INTO source_versions(id,document_id,revision,original_blob_hash,original_codec,canonical_hash,normalizer_version,chapter_count,created_at) VALUES(?,?,?,?,?,?,?,?,?)',params:['source-version-1','document-1','source-1','blob-hash','utf-8','canonical-hash','normalizer-v1',0,stamp]},
    {sql:'INSERT INTO sessions(id,owner_id,workspace_id,document_id,source_version_id,current_branch_id,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?)',params:['story-1','owner-1','workspace-1','document-1','source-version-1','branch-1',stamp,stamp]},
    {sql:'INSERT INTO jobs(id,owner_id,kind,status,idempotency_scope,idempotency_key,request_hash,request_json,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?)',params:['job-1','owner-1','query','running','story-assistant:story-1','turn-1','request-hash','{}',stamp,stamp]}
  ]);

  const store=new AssistantOperationStore(db);
  const args={section:'overview'};
  const response={content:'',tool_calls:[{id:'wire-1',type:'function',function:{name:'inspect_story_state',arguments:JSON.stringify(args)}}],model:'synthetic',finish_reason:'tool_calls',attempt_id:'attempt-1'};
  const input={ownerId:'owner-1',sessionId:'story-1',messageId:'turn-1',assistantTurnId:'turn-1',round:0,response,usage:{input_tokens:5},contextRevisionId:'revision-1',baseEpoch:2,jobId:'job-1'};
  const first=await store.persistResponse(input);
  assert.equal(first.response_id,store.responseId('owner-1','story-1','turn-1',0));
  assert.equal(first.operations.length,1);
  assert.equal(first.operations[0].status,'queued');
  await store.recordOperation('owner-1','story-1',first.operations[0].operation_id,{status:'completed',receipt:{story_id:'story-1'}});

  const replay=await store.persistResponse(input);
  assert.equal(replay.response_id,first.response_id);
  assert.equal(replay.operations[0].operation_id,first.operations[0].operation_id);
  assert.equal(replay.operations[0].status,'completed');
  assert.deepEqual(JSON.parse(replay.operations[0].receipt_json),{story_id:'story-1'});
  assert.equal((await db.get('SELECT COUNT(*) AS count FROM assistant_responses WHERE session_id=?',['story-1'])).count,1);
  assert.equal((await db.get('SELECT COUNT(*) AS count FROM assistant_operations WHERE session_id=?',['story-1'])).count,1);

  await assert.rejects(store.persistResponse({...input,response:{...response,content:'different response'}}),(error)=>error.code==='assistant_response_conflict');
});
