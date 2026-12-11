import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createRuntime } from '../../server.mjs';

const deferred=()=>{
  let resolve;
  const promise=new Promise((done)=>{resolve=done;});
  return {promise,resolve};
};

test('soft-deleting a story cancels an in-flight assistant character write and keeps its terminal operation readable', { timeout: 30_000 }, async (t) => {
  const dataDir=await mkdtemp(path.join(os.tmpdir(),'chuanshu-story-delete-assistant-'));
  const runtimeConfig={
    host:'127.0.0.1',port:0,dataDir,
    databasePath:path.join(dataDir,'chuanshu.sqlite'),blobDir:path.join(dataDir,'blobs'),tempDir:path.join(dataDir,'tmp'),
    secretKeyPath:path.join(dataDir,'secret.key'),publicOrigin:'',trustedProxy:false,secureCookies:false,
    maxJsonBytes:2*1024*1024,maxDocumentBytes:2*1024*1024,maxBundleBytes:2*1024*1024,maxUrlRedirects:1,urlTimeoutMs:1500
  };
  const runtime=await createRuntime(runtimeConfig);
  runtime.server.listen(0,'127.0.0.1');
  await new Promise((resolve,reject)=>{
    runtime.server.once('listening',resolve);
    runtime.server.once('error',reject);
  });
  const base=`http://127.0.0.1:${runtime.server.address().port}`;
  const generationGate=deferred();
  const generationStarted=deferred();
  let generationCalls=0;
  let activeGenerationJobId='';
  let releaseProvider=()=>generationGate.resolve(null);

  t.after(async()=>{
    releaseProvider();
    if(activeGenerationJobId){
      for(let attempt=0;attempt<200;attempt+=1){
        const job=await runtime.jobs.get(runtime.ownerId,activeGenerationJobId).catch(()=>null);
        if(!job||['ready','partial','failed','cancelled','interrupted_unknown'].includes(job.status))break;
        await new Promise((resolve)=>setTimeout(resolve,10));
      }
    }
    runtime.server.closeAllConnections();
    await new Promise((resolve)=>runtime.server.close(()=>resolve())).catch(()=>{});
    await runtime.db.checkpoint().catch(()=>{});
    await runtime.db.close().catch(()=>{});
    await rm(dataDir,{recursive:true,force:true});
  });

  async function call(route,{method='GET',body}={}){
    const headers={origin:base};
    if(body!==undefined)headers['content-type']='application/json';
    const response=await fetch(`${base}${route}`,{method,headers,body:body===undefined?undefined:JSON.stringify(body)});
    const payload=response.status===204?null:await response.json().catch(()=>null);
    return {response,payload};
  }

  async function waitForJob(jobId,terminalOnly=true){
    runtime.queue.wake();
    for(let attempt=0;attempt<200;attempt+=1){
      const result=await call(`/api/v1/jobs/${encodeURIComponent(jobId)}`);
      assert.equal(result.response.status,200,JSON.stringify(result.payload));
      if(terminalOnly&&['ready','partial','failed','cancelled','interrupted_unknown'].includes(result.payload.status))return result.payload;
      if(!terminalOnly)return result.payload;
      await new Promise((resolve)=>setTimeout(resolve,20));
    }
    throw new Error(`job did not reach a terminal state: ${jobId}`);
  }

  runtime.provider.request=async({purpose})=>{
    if(purpose==='chat')return {
      content:JSON.stringify({reply:'我会根据已预览的原文范围生成阿青角色卡候选。',actions:[{
        type:'generate_character_cards',summary:'根据第一章原文生成阿青的完整角色卡',intent:'add',target_names:['阿青'],selected_chapter_indices:[0]
      }]}),
      model:'synthetic-delete-race',finish_reason:'stop',usage:{input_tokens:12,output_tokens:14,total_tokens:26},attempt_id:'fake-assistant-delete-race'
    };
    if(purpose==='character_generation'){
      generationCalls+=1;
      generationStarted.resolve();
      return generationGate.promise;
    }
    throw new Error(`unexpected fake-provider purpose: ${purpose}`);
  };

  const connection=await call('/api/v1/connections',{method:'POST',body:{
    name:'isolated-blocking-provider',provider:'openai-compatible',base_url:'http://127.0.0.1:9/v1',chat_model:'synthetic-delete-race',api_key:'isolated-synthetic-key'
  }});
  assert.equal(connection.response.status,201,JSON.stringify(connection.payload));
  assert.equal((await call(`/api/v1/connections/${encodeURIComponent(connection.payload.id)}`,{method:'PATCH',body:{active:true}})).response.status,200);

  const workspace=await call('/api/v1/workspaces',{method:'POST',body:{name:'软删在途助手隔离工作区'}});
  assert.equal(workspace.response.status,201,JSON.stringify(workspace.payload));
  const sourceText='第一章\n23岁的阿青站在窗边，手里握着一张旧车票。她仔细检查票背面的字迹，想起故乡的旧车站。';
  const imported=await call('/api/v1/documents/imports',{method:'POST',body:{workspace_id:workspace.payload.id,title:'助手软删竞态原文',source:'isolated-fixture',text:sourceText}});
  assert.equal(imported.response.status,201,JSON.stringify(imported.payload));
  const document=imported.payload.document;
  const createdStory=await call('/api/v1/stories',{method:'POST',body:{workspace_id:workspace.payload.id,document_id:document.id,start_chapter_index:0,characters:[]}});
  assert.equal(createdStory.response.status,201,JSON.stringify(createdStory.payload));
  const story=createdStory.payload;

  const assistantTurn=await call(`/api/v1/stories/${encodeURIComponent(story.id)}/assistant-messages`,{method:'POST',body:{
    content:'请根据第一章原文为阿青生成完整角色卡。',request_id:'delete-race-assistant-turn',base_revision:story.revision
  }});
  assert.equal(assistantTurn.response.status,202,JSON.stringify(assistantTurn.payload));
  const assistantJob=await waitForJob(assistantTurn.payload.job_id);
  assert.equal(assistantJob.status,'ready',JSON.stringify(assistantJob.error));
  const messages=await call(`/api/v1/stories/${encodeURIComponent(story.id)}/assistant-messages?limit=20`);
  assert.equal(messages.response.status,200,JSON.stringify(messages.payload));
  const reply=messages.payload.messages.find((message)=>message.type==='assistant_response');
  assert.ok(reply,'the fake assistant response is persisted before the write action is confirmed');

  const preview=await call(`/api/v1/stories/${encodeURIComponent(story.id)}/assistant-messages/${encodeURIComponent(reply.id)}/actions/0/preview`,{method:'POST',body:{}});
  assert.equal(preview.response.status,200,JSON.stringify(preview.payload));
  assert.ok(preview.payload.range_count>0);
  assert.equal(generationCalls,0,'previewing the assistant action does not call the provider');
  const action=await call(`/api/v1/stories/${encodeURIComponent(story.id)}/assistant-messages/${encodeURIComponent(reply.id)}/actions/0`,{method:'POST',body:{preview_id:preview.payload.preview_id,base_revision:preview.payload.base_revision}});
  assert.equal(action.response.status,202,JSON.stringify(action.payload));
  assert.ok(action.payload.operation_id);
  assert.ok(action.payload.job_id);
  activeGenerationJobId=action.payload.job_id;
  let startTimeout;
  try{
    await Promise.race([
      generationStarted.promise,
      new Promise((_,reject)=>{startTimeout=setTimeout(()=>reject(new Error('fake generation provider was never entered')),10_000);})
    ]);
  }finally{
    clearTimeout(startTimeout);
  }
  assert.equal(generationCalls,1);

  const operationRoute=`/api/v1/stories/${encodeURIComponent(story.id)}/assistant-messages/${encodeURIComponent(reply.id)}/operations`;
  const beforeDeleteOperations=await call(operationRoute);
  assert.equal(beforeDeleteOperations.response.status,200,JSON.stringify(beforeDeleteOperations.payload));
  const operationBefore=beforeDeleteOperations.payload.operations.find((item)=>item.operation_id===action.payload.operation_id);
  assert.ok(operationBefore);
  assert.equal(operationBefore.status,'running');
  const runningJob=await waitForJob(action.payload.job_id,false);
  assert.equal(runningJob.status,'running');

  const revisionCountBeforeDelete=Number((await runtime.db.get('SELECT COUNT(*) AS count FROM session_revisions WHERE session_id=?',[story.id])).count);
  const revisionHeadBeforeDelete=await runtime.db.get('SELECT current_revision_id,generation_epoch FROM sessions WHERE id=? AND owner_id=?',[story.id,runtime.ownerId]);
  const artifactCountsBeforeDelete=await runtime.db.get('SELECT (SELECT COUNT(*) FROM artifacts WHERE owner_id=? AND document_id=?) AS artifacts,(SELECT COUNT(*) FROM artifact_aliases WHERE owner_id=? AND document_id=?) AS aliases,(SELECT COUNT(*) FROM authoring_command_receipts WHERE owner_id=? AND story_id=?) AS authoring_receipts',[runtime.ownerId,document.id,runtime.ownerId,document.id,runtime.ownerId,story.id]);

  const currentStory=await call(`/api/v1/stories/${encodeURIComponent(story.id)}`);
  assert.equal(currentStory.response.status,200,JSON.stringify(currentStory.payload));
  const deleted=await call(`/api/v1/stories/${encodeURIComponent(story.id)}`,{method:'DELETE',body:{request_id:'delete-race-soft-delete',base_revision:currentStory.payload.revision}});
  assert.equal(deleted.response.status,204,JSON.stringify(deleted.payload));
  const cancellationRequested=await waitForJob(action.payload.job_id,false);
  assert.equal(cancellationRequested.status,'running');
  assert.equal(cancellationRequested.cancel_requested,1);

  generationGate.resolve({
    content:JSON.stringify({candidates:[{
      logical_key:'character:assistant-late-aqing',
      character:{
        cardVersion:2,schemaVersion:'rumu-parity-v1',
        fixed:{name:'阿青',gender:'女',role:'持有旧车票的人物',description:'待人温和，遇到线索时会认真观察。',background:'她来到窗边查看手中的旧车票。',firstMessage:'',age:'23岁',mbti:'ISFJ',personalityKeywords:['细心'],identityKeywords:['持票人'],hairColor:'黑色',appearance:'眉眼清秀，神情专注。',body:'身形匀称，站姿端正。'},
        temporary:{location:{path:['旧城','窗边']},present:true,behavior:'查看旧车票',expression:'专注',expressionKey:'neutral',psychology:'寻找线索',pose:{upper:'手持车票',lower:'站立'},holdingItem:'旧车票',effects:[],scheduleExceptions:[]},
        variable:{hairStyle:'齐肩直发',clothing:{underwear:'未穿戴',underpants:'未穿戴',top:'素色上衣',bottom:'深色长裤',outerwear:'未穿戴',socks:'未穿戴',shoes:'布鞋',other:'未佩戴'},attitude:'愿意交流',relationship:{affection:0,trust:0,familiarity:0},intimacy:{sexualStatus:'尚未建立相关记录',totalCount:0,partnerCounts:[]},memories:[],socialIdentity:'旅人',residentLocation:{path:['旧城','旅店']},effects:[],sceneActivity:'',development:[]},
        extra:{}
      },
      citations:[{id:'C1',source_id:'S1',quote:'23岁的阿青'},{id:'C2',source_id:'S1',quote:'阿青站在窗边，手里握着一张旧车票。'}],
      field_evidence:[{field:'fixed.name',citation_ids:['C1']},{field:'fixed.age',citation_ids:['C1']},{field:'fixed.role',citation_ids:['C2']}],
      initial_fields:[
        {field:'variable.intimacy.sexualStatus',rationale:'新实例初始值，不代表原作经历。'},
        {field:'variable.intimacy.totalCount',rationale:'新实例从零次开始记录；这是初始计数，不代表原作经历。'},
        {field:'variable.intimacy.partnerCounts',rationale:'新实例从空的关系计数开始记录；这是初始状态，不代表原作经历。'}
      ],
      inferred_fields:[{field:'temporary.location',rationale:'根据当前原文场景补充实例地点。',citation_ids:['C1']},{field:'variable.residentLocation',rationale:'为新实例设置可信常住地点。',citation_ids:['C1']}],
      conflicts:[]
    }]}),
    model:'synthetic-late-generation',finish_reason:'stop',usage:{input_tokens:10,output_tokens:20,total_tokens:30},attempt_id:'fake-late-generation-result'
  });

  const terminalJob=await waitForJob(action.payload.job_id);
  assert.equal(terminalJob.status,'cancelled',JSON.stringify(terminalJob.error));
  const terminalOperations=await call(operationRoute);
  assert.equal(terminalOperations.response.status,200,JSON.stringify(terminalOperations.payload));
  const terminalOperation=terminalOperations.payload.operations.find((item)=>item.operation_id===action.payload.operation_id);
  assert.ok(terminalOperation);
  assert.equal(terminalOperation.status,'cancelled');
  assert.equal(terminalOperation.job.id,action.payload.job_id);
  assert.equal(terminalOperation.job.status,'cancelled');
  assert.equal((await runtime.db.get('SELECT status FROM assistant_operations WHERE operation_id=?',[action.payload.operation_id])).status,'cancelled');

  const revisionCountAfter=Number((await runtime.db.get('SELECT COUNT(*) AS count FROM session_revisions WHERE session_id=?',[story.id])).count);
  const revisionHeadAfter=await runtime.db.get('SELECT current_revision_id,generation_epoch,deleted_at FROM sessions WHERE id=? AND owner_id=?',[story.id,runtime.ownerId]);
  assert.equal(revisionCountAfter,revisionCountBeforeDelete,'late provider output adds no story revision');
  assert.equal(revisionHeadAfter.current_revision_id,revisionHeadBeforeDelete.current_revision_id,'the story revision head stays unchanged after deletion');
  assert.ok(revisionHeadAfter.deleted_at,'the story remains soft deleted after the provider completes');
  const headState=JSON.parse((await runtime.db.get('SELECT state_json FROM session_revisions WHERE id=? AND session_id=?',[revisionHeadAfter.current_revision_id,story.id])).state_json);
  assert.equal(headState.world.characters.length,0,'the late candidate does not enter the story roster');
  const artifactCountsAfter=await runtime.db.get('SELECT (SELECT COUNT(*) FROM artifacts WHERE owner_id=? AND document_id=?) AS artifacts,(SELECT COUNT(*) FROM artifact_aliases WHERE owner_id=? AND document_id=?) AS aliases,(SELECT COUNT(*) FROM authoring_command_receipts WHERE owner_id=? AND story_id=?) AS authoring_receipts',[runtime.ownerId,document.id,runtime.ownerId,document.id,runtime.ownerId,story.id]);
  assert.deepEqual(artifactCountsAfter,artifactCountsBeforeDelete,'the late result creates no artifact or authoring receipt');
  const savedCandidate=await runtime.db.get("SELECT data_json FROM generation_candidates WHERE owner_id=? AND document_id=? AND json_extract(data_json,'$.attempt_id')='fake-late-generation-result'",[runtime.ownerId,document.id]);
  assert.ok(savedCandidate,'the completed synthetic provider response was processed; its reviewable candidate may remain after cancellation');
  const savedCandidateData=JSON.parse(savedCandidate.data_json);
  assert.equal(savedCandidateData.character.fixed.age,'23岁','the complete synthetic candidate keeps its source-backed adult age');
  const savedAgeEvidence=savedCandidateData.field_evidence.find((item)=>item.field==='fixed.age');
  assert.ok(savedAgeEvidence?.citation_ids?.length,'the persisted age has field-level evidence');
  const savedAgeCitation=savedCandidateData.citations.find((item)=>savedAgeEvidence.citation_ids.includes(item.id));
  assert.ok(savedAgeCitation?.quote?.includes('23岁'),'the persisted age evidence resolves to the exact source citation');
  assert.equal(savedCandidateData.application,undefined,'the preserved candidate was not applied to the deleted story');
  assert.equal((await call(`/api/v1/stories/${encodeURIComponent(story.id)}`)).response.status,404,'the completed provider response does not revive the story');
  assert.ok((await runtime.db.get('SELECT deleted_at FROM sessions WHERE id=?',[story.id])).deleted_at);
  assert.equal(generationCalls,1,'the race was resolved with one provider response and no replay');
});
