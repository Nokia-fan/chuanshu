import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {startBrowserTestRuntime} from '../browser/fixtures/browser-runtime.mjs';
import {storyThinkingRequest} from '../../server/services/story-service.mjs';
import {buildThinkingOptions} from '../../server/services/provider-thinking-options.mjs';

test('扮演档位按存档保存，关闭和重试保持一致，回执保留完整用量',async t=>{
  const ctx=await startBrowserTestRuntime(),r=ctx.runtime,owner=r.ownerId;
  t.after(()=>ctx.cleanup());
  const ws=await r.library.createWorkspace(owner,{name:'强度试验'});
  const {document}=await r.documents.importText(owner,ws.id,{title:'车站',text:'第1章 车站\n'+'乘客站在站台上等车。\n'.repeat(120)+'\n第2章 上车\n'+'看车票。\n'.repeat(120)});
  const create=thinking_effort=>r.stories.create(owner,{workspace_id:ws.id,document_id:document.id,start_chapter_index:1,thinking_effort});
  const a=await create('low'),b=await create();
  assert.equal(b.state.settings.thinking_effort,'auto');
  assert.equal(a.state.settings.thinking_effort,'low');
  const edited=await r.stories.edit(owner,a.id,{base_revision:a.revision,target:'settings',patch:{thinking_effort:'none'}});
  assert.equal(edited.state.settings.thinking_effort,'none');
  const conn=await r.connections.save(owner,{name:'模拟',provider:'test',base_url:'http://127.0.0.1:9/v1',chat_model:'deepseek-flash',api_key:'fixture-only'});
  await r.connections.setActive(owner,conn.id);
  const calls=[];
  r.provider.request=async task=>{
    calls.push(buildThinkingOptions({...task,adapter:task.connection.options.thinking_adapter}));
    return {attempt_id:randomUUID(),content:calls.length===1?'{':JSON.stringify({narrative:'车进站了。',elapsedMinutes:1,sourceAdvance:false}),
      finish_reason:'stop',usage:{input_tokens:120,output_tokens:3000,total_tokens:3120,reasoning_tokens:2700}};
  };
  const {job_id}=await r.stories.queueTurn(owner,a.id,{base_revision:edited.revision,branch_id:edited.current_branch_id,turn_id:randomUUID(),action:'查看站牌。',advance_policy:'stay'});
  r.queue.wake();
  for(let i=0;i<320;i++) {
    const job=await r.jobs.get(owner,job_id);
    if(!['running','validating','queued'].includes(job.status)){assert.equal(job.status,'ready',job.error?.code);break;}
    await new Promise(resolve=>setTimeout(resolve,25));
  }
  assert.deepEqual(calls,[{thinking:{type:'disabled'}},{thinking:{type:'disabled'}}]);
  const usage=(await r.stories.get(owner,a.id)).state.world.messages.filter(m=>m.type==='narrative').at(-1).usage;
  assert.deepEqual([usage.thinking_effort,usage.request_count,usage.input_tokens,usage.output_tokens,usage.reasoning_tokens,usage.total_tokens],['none',2,240,6000,5400,6240]);
  assert.equal((await r.stories.get(owner,b.id)).state.settings.thinking_effort,'auto');
});
test('默认不改连接，DeepSeek 三档进入载荷，非法值拒绝',()=>{
  const connection={model:'deepseek-flash',options:{}};
  assert.deepEqual(storyThinkingRequest(connection,'auto'),{connection});
  for(const level of ['low','high','max']){
    const task=storyThinkingRequest(connection,level);
    assert.deepEqual(buildThinkingOptions({...task,adapter:task.connection.options.thinking_adapter}),{thinking:{type:'enabled'},reasoning_effort:level});
  }
  assert.deepEqual(connection.options,{});
  assert.throws(()=>storyThinkingRequest(connection,'invalid'),/思考强度/);
});
