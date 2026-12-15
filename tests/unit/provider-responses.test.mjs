import test from 'node:test';
import assert from 'node:assert/strict';
import { ProviderClient, buildChatCompletionPayload } from '../../server/services/provider-client.mjs';
import { mergeProviderUsage } from '../../server/services/token-usage.mjs';
import { useResponsesForOff } from '../../server/services/provider-responses.mjs';

const model='deepseek-flash';
const messages=[{role:'system',content:'输出 JSON'},{role:'user',content:'西湖在哪里？'}];
const args={ownerId:'a',jobId:'j',purpose:'generation',messages,
  connection:{model,id:'c',provider:'openai-compatible',base_url:'https://relay.example/v1/chat/completions',
    options:{thinking_adapter:'deepseek_responses',thinking_effort:'high'}},
  enableThinking:false,reasoningEffort:'high',thinkingBudget:4096,jsonOutput:true};
const reply={status:'completed',model,output:[{type:'message',role:'assistant',content:[{type:'output_text',text:'{"city":"杭州"}'}]}],
  usage:{input_tokens:257,output_tokens:6,total_tokens:263,input_tokens_details:{cached_tokens:125},output_tokens_details:{reasoning_tokens:0}}};
function harness(t,...replies) {
  const calls=[], events=[];
  const provider=new ProviderClient({db:{run:async(q,bindings)=>events.push([q,bindings])}});
  t.mock.method(globalThis,'fetch',async(url,init)=>{
    calls.push({url:url.href,body:JSON.parse(init.body)});
    const next=replies.shift();
    assert.ok(next,'unexpected duplicate call');
    return next instanceof Response ? next : Response.json(next);
  });
  return {calls,events,provider};
}

test('unchecked DeepSeek uses the native Chat switch by default, a specific compatible adapter may opt into Responses',async t=>{
  const {provider,calls}=harness(t,reply);
  for (const adapter of [undefined,'deepseek','none']) {
    const connection={...args.connection,options:{thinking_adapter:adapter}};
    const body=buildChatCompletionPayload({...args,connection});
    assert.deepEqual(body.thinking,{type:'disabled'});
    assert.equal(body.reasoning_effort,undefined);
    assert.equal(body.thinking_budget,undefined);
    assert.equal(body.max_thinking_tokens,undefined);
    assert.equal(useResponsesForOff(connection,new URL(connection.base_url),body,false),false);
  }
  const preview=await provider.previewRequest(args);
  assert.equal(calls.length,0);
  const answer=await provider.request(args);
  assert.equal(calls.length,1);
  const {body,url}=calls[0];
  assert.deepEqual(body,preview.body);
  assert.equal(url,preview.endpoint);
  const full=await provider.previewRequest({...args,connection:{...args.connection,base_url:url}});
  assert.equal(full.endpoint,url);
  assert.equal(url,'https://relay.example/v1/responses');
  assert.deepEqual(body.input,messages);
  assert.equal(body.model,model);
  assert.deepEqual(body.reasoning,{effort:'none'});
  assert.deepEqual(body.thinking,{type:'disabled'});
  assert.equal(body.store,false);
  assert.deepEqual(body.text,{format:{type:'json_object'}});
  for (const key of ['thinking_budget','reasoning_effort','max_thinking_tokens','enable_thinking','messages','max_output_tokens','max_tokens','stream_options']) assert.ok(!(key in body),key);
  assert.equal(answer.content,'{"city":"杭州"}');
  assert.equal(answer.usage.input_tokens,257);
  assert.equal(answer.usage.output_tokens,6);
  assert.equal(answer.usage.total_tokens,263);
  assert.equal(answer.usage.reasoning_tokens,0);
  assert.equal(answer.usage.cached_tokens,125);
  assert.equal(answer.usage.thinking_ignored,undefined);
  const active=await provider.previewRequest({...args,enableThinking:true});
  assert.equal(active.endpoint,'https://relay.example/v1/chat/completions');
  assert.equal(active.body.thinking.type,'enabled');assert.equal(active.body.reasoning_effort,'high');
});

test('function call, tool result, explicit output limit and incomplete status survive Responses translation',async t=>{
  const call={type:'function_call',name:'lookup',arguments:'{"q":"西湖"}',call_id:'call_1',id:'item_a'};
  const {provider,calls}=harness(t,{...reply,output:[call]},{...reply,status:'incomplete',incomplete_details:{reason:'max_output_tokens'}});
  const tools=[{type:'function',function:{name:'lookup',parameters:{type:'object'}}}];
  const opts={...args,maxTokens:321,topP:.8,tools,toolChoice:{type:'function',function:{name:'lookup'}}};
  const first=await provider.request(opts);
  assert.equal(first.finish_reason,'tool_calls');
  assert.equal(first.tool_calls[0].id,call.call_id);
  assert.equal(first.tool_calls[0].function.arguments,call.arguments);
  assert.equal(calls[0].body.tools[0].name,'lookup');
  assert.equal(calls[0].body.tool_choice.name,'lookup');
  assert.equal(calls[0].body.max_output_tokens,321);
  assert.equal(calls[0].body.top_p,.8);
  const continued=await provider.request({...opts,toolChoice:'auto',messages:[...messages,
    {role:'assistant',content:null,tool_calls:first.tool_calls},{role:'tool',name:'lookup',tool_call_id:'call_1',content:'杭州'}]});
  assert.deepEqual(calls[1].body.input.slice(-2),[
    {type:'function_call',name:'lookup',arguments:call.arguments,call_id:'call_1'},
    {type:'function_call_output',call_id:'call_1',output:'杭州'}]);
  assert.equal(continued.finish_reason,'length');
  assert.equal(calls.length,2);
});

test('Responses streams only visible output and preserves provider usage or failure without retry',async t=>{
  const stream=new Response([{type:'response.reasoning_text.delta',delta:'hidden'},
    {type:'response.output_text.delta',delta:'{"city":"杭州"}'},
    {type:'response.completed',response:reply}].map(e=>'data: '+JSON.stringify(e)+'\r\n\r\n').join(''));
  const {provider,calls,events}=harness(t,stream,new Response('data: {"type":"response.output_text.delta","delta":"n"}\n\n'),{...reply,status:'failed',output:[]},
    new Response('{}',{status:404}));
  const seen=[],opts={...args,onDelta:delta=>seen.push(delta)};
  const answer=await provider.request(opts);
  assert.deepEqual(seen,[answer.content]);
  assert.equal(answer.usage.thinking_ignored,true);assert.equal(answer.usage.reasoning_tokens,0);
  assert.ok(!JSON.stringify(events).includes('hidden'));
  await assert.rejects(provider.request(opts),{code:'provider_stream_incomplete'});
  await assert.rejects(provider.request(args),{code:'provider_invalid_response'});
  await assert.rejects(provider.request(args),{code:'provider_request_rejected'});
  assert.equal(calls.length,4);
});

test('evidence of ignored off is surfaced without changing the charged totals',async t=>{
  const {provider,events}=harness(t,{...reply,usage:{...reply.usage,output_tokens_details:{reasoning_tokens:4}}},
    {model,choices:[{message:{content:'{}',reasoning_content:'hidden'}}],usage:{prompt_tokens:5,completion_tokens:7,total_tokens:12}});
  const first=await provider.request(args);
  assert.equal(first.usage.reasoning_tokens,4);
  assert.equal(first.usage.output_tokens,6);
  const chat=await provider.request({...args,connection:{...args.connection,options:{}}});
  assert.equal(chat.usage.thinking_ignored,true);
  assert.equal(chat.usage.reasoning_tokens,null);
  assert.equal(mergeProviderUsage([first.usage,chat.usage]).thinking_ignored,true);
  assert.equal(mergeProviderUsage([first.usage,chat.usage]).output_tokens,13);
  assert.ok(!JSON.stringify(events).includes('hidden'));
});
