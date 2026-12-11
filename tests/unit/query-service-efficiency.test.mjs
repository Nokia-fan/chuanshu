import test from 'node:test';
import assert from 'node:assert/strict';
import { QueryService } from '../../server/services/query-service.mjs';

function createOperationStore() {
  const responses = new Map();
  const operations = new Map();
  const key = (owner, session, turn, round) => `${owner}:${session}:${turn}:${round}`;
  return {
    async getResponse(owner, session, turn, round) { return responses.get(key(owner, session, turn, round)) || null; },
    async listOperations(_owner, responseId) {
      return [...operations.values()].filter((item) => item.response_id === responseId).sort((a, b) => a.action_ordinal - b.action_ordinal).map((item) => structuredClone(item));
    },
    async persistResponse({ ownerId, sessionId, messageId, assistantTurnId, round, response, usage }) {
      const responseId = `response-${round}`;
      const normalized = structuredClone(response);
      const rows = (response.tool_calls || []).map((call, action_ordinal) => ({
        operation_id: `operation-${round}-${action_ordinal}`, owner_id: ownerId, session_id: sessionId,
        message_id: messageId, assistant_turn_id: assistantTurnId, response_id: responseId, action_ordinal,
        wire_call_id: call.id, tool_name: call.function?.name, args_json: call.function?.arguments,
        status: 'queued', receipt_json: null,
      }));
      const row = { response_id: responseId, response_json: JSON.stringify(normalized), usage_json: JSON.stringify(usage || {}), provider_attempt_id: response.attempt_id || '' };
      responses.set(key(ownerId, sessionId, assistantTurnId, round), row);
      for (const operation of rows) operations.set(operation.operation_id, operation);
      return { response_id: responseId, response: normalized, operations: rows };
    },
    async recordOperation(_owner, _session, operationId, { status, receipt = null, error = null }) {
      const operation = operations.get(operationId);
      operation.status = status;
      operation.receipt_json = receipt == null ? null : JSON.stringify(receipt);
      operation.error_json = error == null ? null : JSON.stringify(error);
      return operation;
    },
  };
}

function makeStory(messages = []) {
  return {
    id: 'story-1', workspace_id: 'workspace-1', document_id: 'document-1', revision: 7,
    current_revision_id: 'revision-7', current_branch_id: 'branch-1', created_at: '2026-10-27T00:00:00.000Z',
    state: {
      source_binding: { document_revision: 'source-1' }, cursor: {}, generation_epoch: 0,
      world: {
        title: '效率边界故事', messages, characters: [], player: {}, records: [], memories: [], worldbook: [],
        skills: [], decisionCards: [], events: [], assistant_settings: {},
      },
    },
  };
}

function makeExecutionHarness({ messages = [], requestOverrides = {}, providerRequest, connectionOptions = {}, retrieve } = {}) {
  let story = makeStory(messages);
  const captured = { calls: [], appended: [], events: [] };
  const assistantOperations=createOperationStore();
  const stories = {
    async getAtRevision() { return structuredClone(story); },
    async get() { return structuredClone(story); },
    async appendAssistantMessages(_owner, _storyId, { messages: appended }) {
      captured.appended.push(...structuredClone(appended));
      story = { ...story, revision: story.revision + 1, current_revision_id: `revision-${story.revision + 1}`, state: { ...story.state, world: { ...story.state.world, messages: [...story.state.world.messages, ...structuredClone(appended)] } } };
      return structuredClone(story);
    },
  };
  const service = new QueryService({
    db: { async all() { return []; }, async get() { return null; } },
    jobs: { async event(ownerId, jobId, eventType, payload) { captured.events.push({ ownerId, jobId, eventType, payload: structuredClone(payload) }); } },
    provider: { async request(options) { captured.calls.push(options); return providerRequest(options, captured.calls.length); } },
    connections: { async active() { return { id: 'connection-1', options: connectionOptions }; } },
    library: {}, stories, assistantOperations,
  });
  service.retrieve = retrieve||(async () => []);
  const request = {
    story_id: 'story-1', workspace_id: 'workspace-1', context_revision_id: 'revision-7',
    message_id: 'prompt-current', assistant_turn_id: 'turn-current', content: '请总结已经核对的线索。',
    ...requestOverrides,
  };
  return {
    service, stories, assistantOperations, story: () => structuredClone(story), captured,
    clearPrompt() {
      story={...story,revision:story.revision+1,state:{...story.state,world:{...story.state.world,messages:story.state.world.messages.filter((message)=>message.type!=='assistant_prompt')}}};
    },
    job: { id: 'job-1', owner_id: 'owner-1', request },
  };
}

const finalResponse = (reply = '根据当前证据可以回答。') => ({
  content: JSON.stringify({ reply, actions: [] }), tool_calls: [], model: 'synthetic', finish_reason: 'stop', usage: { input_tokens: 3, output_tokens: 4 },
});

function deferred(){
  let resolve;
  const promise=new Promise((done)=>{resolve=done;});
  return {promise,resolve};
}

test('story assistant isolates history by thread and applies input_budget to old history only', async () => {
  const messages = [
    { id: 'main-old', type: 'assistant_response', role: 'assistant', content: 'MAIN-PRIVATE-CONTEXT' },
    { id: 'thread-a-old', type: 'assistant_prompt', role: 'user', thread_id: 'thread-a', content: 'OLDER' },
    { id: 'thread-b-only', type: 'assistant_response', role: 'assistant', thread_id: 'thread-b', content: 'OTHER-THREAD-CONTEXT' },
    { id: 'thread-a-recent', type: 'assistant_response', role: 'assistant', metadata: { thread_id: 'thread-a' }, content: 'RECENT' },
    { id: 'prompt-current', type: 'assistant_prompt', role: 'user', thread_id: 'thread-a', content: 'CURRENT-SAVED-COPY' },
  ];
  const harness = makeExecutionHarness({
    messages,
    requestOverrides: { thread_id: 'thread-a', input_budget: 6 },
    providerRequest: () => finalResponse(),
  });

  await harness.service.executeStoryAssistant(harness.job);

  const modelMessages = harness.captured.calls[0].messages;
  const serialized = JSON.stringify(modelMessages);
  assert.match(serialized, /RECENT/u);
  assert.doesNotMatch(serialized, /OLDER|MAIN-PRIVATE-CONTEXT|OTHER-THREAD-CONTEXT|CURRENT-SAVED-COPY/u);
  assert.equal(modelMessages.at(-1).content, '请总结已经核对的线索。', 'the current user message stays whole and is outside the history budget');

  const mainHarness = makeExecutionHarness({
    messages,
    requestOverrides: { thread_id: 'main', input_budget: 100 },
    providerRequest: () => finalResponse(),
  });
  await mainHarness.service.executeStoryAssistant(mainHarness.job);
  const mainMessages = JSON.stringify(mainHarness.captured.calls[0].messages);
  assert.match(mainMessages, /MAIN-PRIVATE-CONTEXT/u, 'legacy messages without a thread ID belong to main');
  assert.doesNotMatch(mainMessages, /OLDER|RECENT|OTHER-THREAD-CONTEXT/u);
});

test('story assistant treats input_budget zero as unlimited while keeping the 40-message history limit', async () => {
  const longHistory = '长'.repeat(12001);
  const messages = Array.from({ length: 41 }, (_, index) => ({
    id: `history-${index}`, type: 'assistant_response', role: 'assistant',
    content: index === 40 ? longHistory : `old-${index}`,
  }));
  const harness = makeExecutionHarness({
    messages,
    requestOverrides: { input_budget: 0 },
    providerRequest: () => finalResponse(),
  });

  await harness.service.executeStoryAssistant(harness.job);

  const history = harness.captured.calls[0].messages.filter((message) => message.role !== 'system');
  assert.equal(history.some((message) => message.content === longHistory), true, 'zero does not trim long history by character count');
  assert.equal(history.some((message) => message.content === 'old-0'), false, 'the existing 40-message cap still applies');
  assert.equal(history.some((message) => message.content === 'old-1'), true);
});

test('story assistant defaults null or missing input_budget and honors the one-million-character ceiling', async () => {
  const longHistory = '长'.repeat(12001);
  for (const inputBudget of [null, undefined]) {
    const harness = makeExecutionHarness({
      messages: [{ id: 'old', type: 'assistant_response', role: 'assistant', content: longHistory }],
      requestOverrides: { input_budget: inputBudget },
      providerRequest: () => finalResponse(),
    });
    await harness.service.executeStoryAssistant(harness.job);
    assert.equal(harness.captured.calls[0].messages.some((message) => message.content === longHistory), false);
  }

  const withinUiLimit = '长'.repeat(500000);
  const withinLimitHarness = makeExecutionHarness({
    messages: [{ id: 'old', type: 'assistant_response', role: 'assistant', content: withinUiLimit }],
    requestOverrides: { input_budget: 1000000 },
    providerRequest: () => finalResponse(),
  });
  await withinLimitHarness.service.executeStoryAssistant(withinLimitHarness.job);
  assert.equal(withinLimitHarness.captured.calls[0].messages.some((message) => message.content === withinUiLimit), true);
});

test('story assistant request preview uses the same thread and history budget', async () => {
  const story = makeStory([
    { id: 'main', type: 'assistant_response', role: 'assistant', content: 'MAIN-ONLY' },
    { id: 'a-old', type: 'assistant_prompt', role: 'user', thread_id: 'thread-a', content: 'OLDER' },
    { id: 'b-only', type: 'assistant_response', role: 'assistant', thread_id: 'thread-b', content: 'OTHER-THREAD' },
    { id: 'a-new', type: 'assistant_response', role: 'assistant', thread_id: 'thread-a', content: 'RECENT' },
  ]);
  story.state.world.assistant_threads=[{id:'thread-a'},{id:'thread-b'}];
  let previewMessages;
  const service = new QueryService({
    db: { async get() { return null; } },
    jobs: {},
    provider: {
      async snapshotPrompts() { return { revision: 1, templates: { archive_assistant: { value: 'prompt' } } }; },
      async previewRequest({ messages }) { previewMessages = structuredClone(messages); return { body: {} }; },
    },
    connections: { async active() { return { id: 'connection-1', options: {} }; } },
    library: {}, stories: { async get() { return structuredClone(story); } },
  });
  service.retrieve = async () => [];

  await service.previewStoryAssistantRequest('owner-1', 'story-1', { content: '预览当前线索', thread_id: 'thread-a', input_budget: 6 });

  const serialized = JSON.stringify(previewMessages);
  assert.match(serialized, /RECENT/u);
  assert.doesNotMatch(serialized, /MAIN-ONLY|OLDER|OTHER-THREAD/u);
  assert.equal(previewMessages.at(-1).content, '预览当前线索');
});

test('story assistant caps execution at four tool rounds and forces a final text answer', async () => {
  const harness = makeExecutionHarness({
    requestOverrides: { max_tool_rounds: 10, max_tool_calls: 8, max_tokens: 0 },
    providerRequest: (_options, callNumber) => callNumber <= 4
      ? { content: '', tool_calls: [{ id: `tool-${callNumber}`, type: 'function', function: { name: 'inspect_story_state', arguments: JSON.stringify({ section: 'overview' }) } }], model: 'synthetic', finish_reason: 'tool_calls', usage: { input_tokens: 2, output_tokens: 1 } }
      : finalResponse(),
  });

  const result = await harness.service.executeStoryAssistant(harness.job);

  assert.equal(harness.captured.calls.length, 5, 'four tool rounds are followed by one final response round');
  assert.equal(harness.captured.calls.every((call) => call.maxTokens === 0), true, 'an explicit zero token limit is preserved');
  const finalCall = harness.captured.calls.at(-1);
  assert.equal(finalCall.tools.length > 0, true);
  assert.equal(finalCall.toolChoice, 'none');
  assert.equal(finalCall.messages.at(-1).role, 'system');
  assert.match(finalCall.messages.at(-1).content, /证据不足时明确说明/u);
  assert.match(finalCall.messages.at(-1).content, /不得猜测或编造/u);
  assert.equal(result.content, '根据当前证据可以回答。');
  assert.equal(harness.captured.events.filter((event) => event.payload.stage === 'model').length, 5);
  assert.equal(harness.captured.events.filter((event) => event.payload.stage === 'tool').length, 4);
  assert.equal(harness.captured.events.every((event) => event.eventType === 'progress' && !JSON.stringify(event.payload).includes('tool_calls')), true);
});

test('story assistant does not retry unknown or unmarked failures, but retries explicitly retryable errors', async () => {
  let unknownCalls = 0;
  const unknown = Object.assign(new Error('provider outcome is unknown'), { code: 'provider_result_unknown', details: { retryable: true } });
  const unknownHarness = makeExecutionHarness({
    requestOverrides: { max_tool_rounds: 0, max_retries: 2 },
    providerRequest: async () => { unknownCalls += 1; throw unknown; },
  });
  await assert.rejects(() => unknownHarness.service.executeStoryAssistant(unknownHarness.job), { code: 'provider_result_unknown' });
  assert.equal(unknownCalls, 1);
  assert.equal(unknownHarness.captured.appended.length, 0);

  let unmarkedCalls = 0;
  const unmarked = Object.assign(new Error('provider rejected the request'), { code: 'provider_request_rejected', details: { retryable: false } });
  const unmarkedHarness = makeExecutionHarness({
    requestOverrides: { max_tool_rounds: 0, max_retries: 2 },
    providerRequest: async () => { unmarkedCalls += 1; throw unmarked; },
  });
  await assert.rejects(() => unmarkedHarness.service.executeStoryAssistant(unmarkedHarness.job), { code: 'provider_request_rejected' });
  assert.equal(unmarkedCalls, 1);
  assert.equal(unmarkedHarness.captured.appended.length, 0);

  let retryableCalls = 0;
  const retryable = Object.assign(new Error('temporary provider failure'), { code: 'provider_retryable_error', details: { retryable: true } });
  const retryableHarness = makeExecutionHarness({
    requestOverrides: { max_tool_rounds: 0, max_retries: 1 },
    providerRequest: async () => {
      retryableCalls += 1;
      if (retryableCalls === 1) throw retryable;
      return finalResponse('重试后基于证据作答。');
    },
  });
  const result = await retryableHarness.service.executeStoryAssistant(retryableHarness.job);
  assert.equal(retryableCalls, 2);
  assert.equal(retryableHarness.captured.calls.every((call) => call.maxTokens === 0), true, 'the no-setting request uses the unlimited (0) output default');
  assert.equal(retryableHarness.captured.events.filter((event) => event.payload.stage === 'model').length, 2);
  assert.equal(result.content, '重试后基于证据作答。');
});

test('story assistant checks the original prompt again immediately before calling the provider', async()=>{
  const retrievalStarted=deferred();
  const finishRetrieval=deferred();
  const harness=makeExecutionHarness({
    messages:[{id:'prompt-current',request_id:'prompt-current',thread_id:'main',type:'assistant_prompt',role:'user',content:'请总结已经核对的线索。'}],
    requestOverrides:{request_id:'prompt-current',thread_id:'main'},
    retrieve:async()=>{retrievalStarted.resolve();await finishRetrieval.promise;return[];},
    providerRequest:()=>finalResponse(),
  });
  const execution=harness.service.executeStoryAssistant(harness.job);
  await retrievalStarted.promise;
  harness.clearPrompt();
  finishRetrieval.resolve();

  await assert.rejects(execution,{code:'assistant_thread_cleared'});
  assert.equal(harness.captured.calls.length,0,'clearing while local retrieval is pending prevents the provider request');
  assert.equal(harness.captured.appended.length,0);
});

test('story assistant does not cache or append a provider response after its prompt is cleared in flight', async()=>{
  const providerStarted=deferred();
  const finishProvider=deferred();
  const harness=makeExecutionHarness({
    messages:[{id:'prompt-current',request_id:'prompt-current',thread_id:'main',type:'assistant_prompt',role:'user',content:'请总结已经核对的线索。'}],
    requestOverrides:{request_id:'prompt-current',thread_id:'main'},
    providerRequest:async()=>{providerStarted.resolve();await finishProvider.promise;return finalResponse();},
  });
  const execution=harness.service.executeStoryAssistant(harness.job);
  await providerStarted.promise;
  harness.clearPrompt();
  finishProvider.resolve();

  await assert.rejects(execution,{code:'assistant_thread_cleared'});
  assert.equal(harness.captured.calls.length,1,'the already-started provider call cannot be undone');
  assert.equal(await harness.assistantOperations.getResponse('owner-1','story-1','turn-current',0),null,'a late response is not persisted after clear');
  assert.equal(harness.captured.appended.length,0,'a late assistant reply is not reattached');
});

test('story assistant duration includes all provider and tool rounds and keeps normalized zero provider duration', async()=>{
  const originalNow=Date.now;
  let clock=1000;
  Date.now=()=>clock;
  try{
    let retrievalCount=0;
    const harness=makeExecutionHarness({
      requestOverrides:{request_id:'',max_tool_rounds:1},
      retrieve:async()=>{retrievalCount+=1;if(retrievalCount===2)clock+=40;return[];},
      providerRequest:(_options,callNumber)=>{
        clock+=callNumber===1?100:200;
        return callNumber===1?{
          content:'',tool_calls:[{id:'search-call',type:'function',function:{name:'search_source',arguments:JSON.stringify({query:'线索'})}}],
          model:'synthetic',finish_reason:'tool_calls',duration_ms:80,usage:{input_tokens:2,output_tokens:1,duration_ms:999},
        }:{...finalResponse('两轮查询及工具调用后的答复。'),duration_ms:110,usage:{input_tokens:3,output_tokens:2,duration_ms:999}};
      },
    });
    const result=await harness.service.executeStoryAssistant(harness.job);
    assert.equal(result.duration_ms,340,'wall time includes both provider rounds and the intervening tool call');
    assert.equal(harness.captured.appended[0].metadata.duration_ms,340);
    assert.equal(result.usage.provider_duration_ms,190,'normalized provider durations are summed for all rounds');
    assert.equal(harness.captured.appended[0].metadata.provider_duration_ms,190);
    for(const [round,duration] of [[0,80],[1,110]]){
      const stored=await harness.assistantOperations.getResponse('owner-1','story-1','turn-current',round);
      const storedUsage=JSON.parse(stored.usage_json);
      assert.equal(storedUsage.provider_duration_ms,duration,'normalized provider duration is persisted with the cached response');
      assert.equal(storedUsage.duration_ms,duration);
    }
    const replay=await harness.service.executeStoryAssistant(harness.job);
    assert.equal(harness.captured.calls.length,2,'recovery reuses both cached provider rounds');
    assert.equal(replay.usage.provider_duration_ms,190,'replayed rounds retain their normalized provider durations');
  }finally{Date.now=originalNow;}

  const originalNowForZero=Date.now;
  Date.now=()=>1000;
  try{
    const harness=makeExecutionHarness({
      requestOverrides:{request_id:'',max_tool_rounds:0},
      providerRequest:()=>({...finalResponse(),duration_ms:0,usage:{input_tokens:3,output_tokens:4,duration_ms:99}}),
    });
    const result=await harness.service.executeStoryAssistant(harness.job);
    assert.equal(result.duration_ms,0);
    assert.equal(result.usage.provider_duration_ms,0,'a normalized zero duration is not replaced by an older usage field');
    assert.equal(harness.captured.appended[0].metadata.provider_duration_ms,0);
  }finally{Date.now=originalNowForZero;}
});

test('queue stores bounded tool controls and preserves an explicit zero-round request', async () => {
  let story = makeStory([]);
  let queuedRequest;
  const stories = {
    async get() { return structuredClone(story); },
    async appendAssistantMessages(_owner, _storyId, { messages }) {
      story = { ...story, revision: story.revision + 1, current_revision_id: `revision-${story.revision + 1}`, state: { ...story.state, world: { ...story.state.world, messages: [...story.state.world.messages, ...structuredClone(messages)] } } };
      return structuredClone(story);
    },
  };
  const service = new QueryService({
    db: { async get() { return null; } }, jobs: { async enqueue(_owner, _kind, _scope, _key, request) { queuedRequest = structuredClone(request); return { id: 'job-queued', status: 'queued' }; } },
    provider: {}, connections: {}, library: {}, stories,
  });

  await service.queueStoryAssistantMessage('owner-1', 'story-1', { content: '继续查询', request_id: 'queue-1', base_revision: 7, max_tool_rounds: 0, max_tool_calls: 1 });

  assert.equal(queuedRequest.max_tool_rounds, 0);
  assert.equal(queuedRequest.max_tool_calls, 1);
  assert.equal(queuedRequest.input_budget, 12000);
  await assert.rejects(() => service.queueStoryAssistantMessage('owner-1', 'story-1', { content: '范围错误', request_id: 'queue-2', base_revision: story.revision, max_tool_rounds: 5 }), { code: 'assistant_limit_invalid' });
  await assert.rejects(() => service.queueStoryAssistantMessage('owner-1', 'story-1', { content: '调用数错误', request_id: 'queue-3', base_revision: story.revision, max_tool_calls: 0 }), { code: 'assistant_limit_invalid' });
});
