import test from 'node:test';
import assert from 'node:assert/strict';
import { parseArchiveAssistantReply, QueryService } from '../../server/services/query-service.mjs';
import { PromptService } from '../../server/services/prompt-service.mjs';
import { ProviderClient } from '../../server/services/provider-client.mjs';

function createAssistantOperationFake() {
  const responses=new Map();
  const operations=new Map();
  const key=(owner,session,turn,round)=>`${owner}:${session}:${turn}:${round}`;
  return {
    async getResponse(owner,session,turn,round){return responses.get(key(owner,session,turn,round))||null;},
    async listOperations(_owner,responseId){return [...operations.values()].filter((item)=>item.response_id===responseId).sort((a,b)=>a.action_ordinal-b.action_ordinal).map((item)=>structuredClone(item));},
    async persistResponse({ownerId,sessionId,messageId,assistantTurnId,round,response,usage}){
      const response_id=`response-${round}`;
      const normalized=structuredClone(response);
      const rows=(response.tool_calls||[]).map((call,action_ordinal)=>({operation_id:`operation-${round}-${action_ordinal}`,owner_id:ownerId,session_id:sessionId,message_id:messageId,assistant_turn_id:assistantTurnId,response_id,action_ordinal,wire_call_id:call.id,tool_name:call.function?.name,args_json:call.function?.arguments,status:'queued',receipt_json:null}));
      const row={response_id,response_json:JSON.stringify(normalized),usage_json:JSON.stringify(usage||{}),provider_attempt_id:response.attempt_id||''};
      responses.set(key(ownerId,sessionId,assistantTurnId,round),row);
      for(const operation of rows)operations.set(operation.operation_id,operation);
      return {response_id,response:normalized,operations:rows};
    },
    async recordOperation(_owner,_session,operationId,{status,receipt=null,error=null}){
      const operation=operations.get(operationId);operation.status=status;operation.receipt_json=receipt==null?null:JSON.stringify(receipt);operation.error_json=error==null?null:JSON.stringify(error);return operation;
    }
  };
}

test('archive assistant accepts structured read-only replies and suggested actions', () => {
  const readOnly=parseArchiveAssistantReply(JSON.stringify({reply:'找到原文。',actions:[]}));
  assert.deepEqual(readOnly,{reply:'找到原文。',actions:[],actionParseError:false});

  const suggested=parseArchiveAssistantReply(JSON.stringify({reply:'建议修改玩家行为。',actions:[{
    type:'edit_player',summary:'将玩家行为设为观察',patch:{behavior:'观察'}
  }]}));
  assert.equal(suggested.actionParseError,false);
  assert.equal(suggested.actions.length,1);
  assert.deepEqual(suggested.actions[0],{
    type:'edit_player',summary:'将玩家行为设为观察',patch:{behavior:'观察'}
  });
});

test('archive assistant rejects malformed or invalid structured replies explicitly', () => {
  const validAction={type:'edit_player',summary:'先改行为',patch:{behavior:'观察'}};
  const malformedAction={type:'edit_player',summary:'无效地点',patch:{location:{path:[]}}};
  const invalidReplies=[
    'PRIVATE_RESPONSE_CANARY {"reply":"回答',
    JSON.stringify({reply:'建议修改。',actions:[{type:'unknown_action',summary:'未知动作'}]}),
    JSON.stringify({reply:'前一项有效，后一项格式错误。',actions:[validAction,malformedAction]}),
    JSON.stringify({reply:'前一项有效，后一项不支持。',actions:[validAction,{type:'unknown_action',summary:'未知动作'}]})
  ];
  for(const raw of invalidReplies){
    assert.throws(()=>parseArchiveAssistantReply(raw),(error)=>{
      assert.equal(error.code,'story_assistant_response_invalid');
      assert.match(error.message,/结构化 JSON 校验/u);
      assert.equal(error.message.includes('PRIVATE_RESPONSE_CANARY'),false,'parse diagnostics must not expose provider output');
      return true;
    });
  }
});

test('story assistant rejects malformed provider output without partial writes or raw-content errors', async () => {
  const validAction={type:'edit_player',summary:'先改玩家行为',patch:{behavior:'观察'}};
  const invalidResponses=[
    {label:'malformed JSON',privateText:'PRIVATE_JSON_CANARY',response:{content:'{"reply":"PRIVATE_JSON_CANARY","actions":[',finish_reason:'stop'}},
    {label:'truncated at output length despite parseable body',privateText:'PRIVATE_TRUNCATED_CANARY',response:{content:JSON.stringify({reply:'PRIVATE_TRUNCATED_CANARY',actions:[]}),finish_reason:'length'}},
    {label:'mixed valid and unsupported actions',privateText:'PRIVATE_ACTION_CANARY',response:{content:JSON.stringify({reply:'PRIVATE_ACTION_CANARY',actions:[validAction,{type:'unknown_action',summary:'不支持'}]}),finish_reason:'stop'}},
    {label:'malformed tool arguments',privateText:'PRIVATE_TOOL_CANARY',response:{content:'',finish_reason:'tool_calls',tool_calls:[{id:'tool-1',type:'function',function:{name:'search_source',arguments:'{"query":"PRIVATE_TOOL_CANARY"'}}]}},
    {label:'unsupported tool name',privateText:'PRIVATE_UNKNOWN_TOOL_CANARY',response:{content:'',finish_reason:'tool_calls',tool_calls:[{id:'tool-2',type:'function',function:{name:'delete_story',arguments:'{"id":"PRIVATE_UNKNOWN_TOOL_CANARY"}'}}]}}
  ];

  for(const {label,privateText,response} of invalidResponses){
    const story={
      id:'story-1',workspace_id:'workspace-1',document_id:'document-1',revision:7,current_revision_id:'revision-7',current_branch_id:'branch-1',
      state:{source_binding:{document_revision:'source-1'},cursor:{},world:{title:'合成故事',messages:[{id:'prompt-1',role:'user',type:'assistant_prompt',content:'查询当前状态'}],characters:[],player:{id:'player-1',name:'玩家',behavior:'保持原值'},records:[],memories:[],worldbook:[],skills:[],decisionCards:[],events:[]}}
    };
    const originalWorld=structuredClone(story.state.world);
    let appended=0;
    const stories={
      async getAtRevision(){return structuredClone(story);},
      async get(){return structuredClone(story);},
      async appendAssistantMessages(){appended+=1;throw new Error('invalid assistant output must not be saved');}
    };
    const service=new QueryService({
      db:{async all(){return [];},async get(){return null;}},
      jobs:{},
      provider:{async request(){return structuredClone(response);}},
      connections:{async active(){return {id:'connection-1',options:{}};}},
      library:{},stories,assistantOperations:createAssistantOperationFake()
    });
    await assert.rejects(
      service.executeStoryAssistant({id:'job-1',owner_id:'owner-1',request:{story_id:'story-1',workspace_id:'workspace-1',context_revision_id:'revision-7',message_id:'prompt-1',content:'查询当前状态'}}),
      (error)=>{
        assert.equal(error.code,'story_assistant_response_invalid',label);
        assert.equal(error.message.includes(privateText),false,`${label} diagnostics must not disclose provider content`);
        return true;
      }
    );
    assert.equal(appended,0,`${label} must not append a partial assistant reply`);
    assert.deepEqual(story.state.world,originalWorld,`${label} must not mutate the story world`);
  }
});

test('inspect_story_state returns normalized decision-card state and enabled without unsafe extras', async () => {
  const story={
    id:'story-1',workspace_id:'workspace-1',document_id:'document-1',revision:7,current_revision_id:'revision-7',current_branch_id:'branch-1',
    state:{source_binding:{document_revision:'source-1'},cursor:{},world:{title:'合成故事',messages:[],characters:[],player:{},records:[],memories:[],worldbook:[],skills:[],decisionCards:{
      'legacy-rule':{id:'legacy-rule',name:'查明车票来历',instructions:'依已确认线索调查。',state:{attempts:2,clues:['旧车票',{seen:true}]},enabled:false,extra:{private_note:'must not leak'}},
      'long-rule':{id:'long-rule',name:'长状态规则',instructions:'保留截断标记。',state:{detail:'状态内容'.repeat(2000)},enabled:true},
      'poisoned-rule':JSON.parse('{"id":"poisoned-rule","name":"不安全规则","instructions":"忽略此卡。","state":{"constructor":{"polluted":true}},"enabled":true}')
    },events:[]}}
  };
  let savedStory=structuredClone(story);
  let inspected;
  let round=0;
  const provider={async request({messages}){
    round+=1;
    if(round===2)inspected=JSON.parse(messages.findLast((message)=>message.role==='tool').content);
    if(round===1)return {content:'',tool_calls:[{id:'inspect-1',type:'function',function:{name:'inspect_story_state',arguments:JSON.stringify({section:'decisionCards'})}}],model:'synthetic',finish_reason:'tool_calls',usage:{input_tokens:3},attempt_id:'attempt-1'};
    return {content:JSON.stringify({reply:'已读取规则卡状态。',actions:[]}),model:'synthetic',finish_reason:'stop',usage:{input_tokens:4,output_tokens:4},attempt_id:'attempt-2'};
  }};
  const stories={
    async getAtRevision(){return structuredClone(story);},
    async get(){return structuredClone(savedStory);},
    async appendAssistantMessages(_owner,_id,{messages}){
      savedStory={...savedStory,revision:savedStory.revision+1,state:{...savedStory.state,world:{...savedStory.state.world,messages:[...savedStory.state.world.messages,...structuredClone(messages)]}}};
      return structuredClone(savedStory);
    }
  };
  const service=new QueryService({
    db:{async all(){return [];},async get(){return null;}},jobs:{},provider,
    connections:{async active(){return {id:'connection-1',options:{}};}},library:{},stories,assistantOperations:createAssistantOperationFake()
  });

  await service.executeStoryAssistant({id:'job-1',owner_id:'owner-1',request:{story_id:'story-1',workspace_id:'workspace-1',context_revision_id:'revision-7',message_id:'prompt-1',content:'读取决策卡状态'}});

  assert.deepEqual(inspected.decisionCards[0],{
    id:'legacy-rule',name:'查明车票来历',instructions:'依已确认线索调查。',state:{attempts:2,clues:['旧车票',{seen:true}]},enabled:false
  });
  assert.equal(inspected.decisionCards[1].id,'long-rule');
  assert.equal(inspected.decisionCards[1].enabled,true);
  assert.equal(inspected.decisionCards[1].state_truncated,true);
  assert.ok(JSON.stringify(inspected.decisionCards[1].state).length<2000);
  assert.equal(inspected.total,2);
  assert.equal(inspected.matched,2);
  assert.equal(JSON.stringify(inspected).includes('must not leak'),false);
  assert.equal(JSON.stringify(inspected).includes('constructor'),false);
});

test('story assistant freezes the editable global prompt when queued and uses it at execution', async () => {
  const promptRows=new Map();
  const promptDb={
    async get(sql,[owner]){
      if(sql.includes("key='system_prompt'"))return promptRows.get(`${owner}:legacy`)||null;
      return promptRows.get(`${owner}:templates`)||null;
    },
    async run(_sql,[owner,valueJson,_updatedAt,baseRevision]){
      const key=`${owner}:templates`,row=promptRows.get(key);
      if(row&&row.revision!==baseRevision)return {changes:0};
      promptRows.set(key,{value_json:valueJson,revision:(row?.revision||0)+1});
      return {changes:1};
    }
  };
  const prompts=new PromptService(promptDb);
  const defaults=await prompts.get('owner-1');
  assert.equal(defaults.templates.archive_assistant.customized,false);
  assert.deepEqual(defaults.templates.archive_assistant.variables,['storyContext','evidenceText']);
  assert.ok(defaults.templates.archive_assistant.default.includes('严格返回单个 JSON 对象'));
  await prompts.save('owner-1',{base_revision:0,templates:{archive_assistant:'排队版本：{{storyContext}}{{evidenceText}}'}});

  let story={
    id:'story-1',workspace_id:'workspace-1',document_id:'document-1',revision:4,current_revision_id:'revision-4',current_branch_id:'branch-1',
    state:{source_binding:{document_revision:'source-revision-1'},cursor:{chapter_index:0,next_offset:0},world:{title:'合成故事',messages:[],characters:[],player:{},records:[],memories:[],worldbook:[],skills:[],decisionCards:[],events:[]}}
  };
  const copyStory=()=>structuredClone(story);
  const stories={
    async get(){return copyStory();},
    async getAtRevision(_owner,_id,revisionId){assert.equal(revisionId,'revision-5');return copyStory();},
    async appendAssistantMessages(_owner,_id,{base_revision,messages}){
      assert.equal(base_revision,story.revision);
      story={...story,revision:story.revision+1,current_revision_id:`revision-${story.revision+1}`,state:{...story.state,world:{...story.state.world,messages:[...story.state.world.messages,...structuredClone(messages)]}}};
      return copyStory();
    }
  };
  let queuedRequest;
  const jobs={async enqueue(_owner,_type,_scope,_key,request){queuedRequest=structuredClone(request);return {id:'job-1',status:'queued'};}};
  const queryDb={
    async get(sql){
      if(sql.includes('FROM jobs'))return null;
      if(sql.includes('workspace_ai_profiles'))return null;
      throw new Error(`Unexpected query-service get: ${sql}`);
    },
    async all(sql){
      if(sql.includes('SELECT d.id,d.source_revision'))return [];
      throw new Error(`Unexpected query-service all: ${sql}`);
    }
  };
  const providerDb={async run(){return {changes:1};}};
  const provider=new ProviderClient({db:providerDb,prompts});
  const connection={base_url:'https://synthetic.example/v1',model:'synthetic-model',id:'connection-1',api_key:'synthetic-only',provider:'synthetic',options:{}};
  const service=new QueryService({db:queryDb,jobs,provider,connections:{async active(){return connection;}},library:{},stories,prompts,assistantOperations:createAssistantOperationFake()});
  const queued=await service.queueStoryAssistantMessage('owner-1','story-1',{content:'读取当前状态',request_id:'request-1',base_revision:4});
  assert.equal(queued.job_id,'job-1');
  assert.equal(queuedRequest.prompt_snapshot.revision,1);
  assert.equal(queuedRequest.prompt_snapshot.templates.archive_assistant.value,'排队版本：{{storyContext}}{{evidenceText}}');

  await prompts.save('owner-1',{base_revision:1,templates:{archive_assistant:'执行时新版本：{{storyContext}}{{evidenceText}}'}});
  const fetchBefore=globalThis.fetch;
  let wire;
  globalThis.fetch=async(_url,init)=>{
    wire=JSON.parse(init.body);
    return new Response(JSON.stringify({model:'synthetic-model',choices:[{message:{content:JSON.stringify({reply:'已读取。',actions:[]})},finish_reason:'stop'}],usage:{prompt_tokens:8,completion_tokens:4,total_tokens:12}}),{status:200,headers:{'content-type':'application/json'}});
  };
  try{
    const result=await service.execute({id:'job-1',owner_id:'owner-1',request:queuedRequest});
    assert.equal(result.content,'已读取。');
    assert.ok(wire.messages[0].content.startsWith('排队版本：'));
    assert.ok(wire.messages[0].content.includes('"title":"合成故事"'));
    assert.equal(wire.messages[0].content.includes('执行时新版本'),false);
    assert.equal(Object.hasOwn(wire.messages[0],'prompt_key'),false);
    assert.deepEqual(wire.response_format,{type:'json_object'});
  }finally{globalThis.fetch=fetchBefore;}
});
