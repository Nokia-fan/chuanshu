import test from 'node:test';
import assert from 'node:assert/strict';
import { buildChatCompletionPayload } from '../../server/services/provider-client.mjs';

function payload({ enableThinking = null, reasoningEffort = null, thinkingBudget = null, jsonOutput = true, thinkingAdapter } = {}) {
  return buildChatCompletionPayload({
    connection: { model: 'deepseek-v4.1-flash', options: thinkingAdapter ? { thinking_adapter: thinkingAdapter } : {} },
    messages: [],
    maxTokens: 8192,
    enableThinking,
    reasoningEffort,
    thinkingBudget,
    jsonOutput,
  });
}

test('explicit thinking off takes precedence over a stale high reasoning effort', () => {
  const body = payload({ enableThinking: false, reasoningEffort: 'high' });
  assert.equal(body.enable_thinking, false);
  assert.deepEqual(body.thinking, { type: 'disabled' });
  assert.equal(body.reasoning_effort, 'none');
  assert.equal(Object.hasOwn(body, 'max_thinking_tokens'), false);
});

test('explicit thinking on takes precedence and keeps the selected effort', () => {
  const body = payload({ enableThinking: true, reasoningEffort: 'high' });
  assert.equal(body.enable_thinking, true);
  assert.deepEqual(body.thinking, { type: 'enabled', budget_tokens: 4096 });
  assert.equal(body.reasoning_effort, 'high');
  assert.equal(body.max_thinking_tokens, 4096);
});

test('reasoning effort enables thinking only when enableThinking is unspecified', () => {
  const body = payload({ enableThinking: null, reasoningEffort: 'high' });
  assert.equal(body.enable_thinking, true);
  assert.equal(body.reasoning_effort, 'high');
  assert.deepEqual(body.thinking, { type: 'enabled', budget_tokens: 4096 });
});

test('explicit thinking off remains off with auto reasoning effort', () => {
  const body = payload({ enableThinking: false, reasoningEffort: 'auto' });
  assert.equal(body.enable_thinking, false);
  assert.deepEqual(body.thinking, { type: 'disabled' });
  assert.equal(body.reasoning_effort, 'none');
  assert.equal(Object.hasOwn(body, 'max_thinking_tokens'), false);
});

test('JSON output defaults to thinking off when no thinking option is supplied', () => {
  const body = payload({ enableThinking: null, reasoningEffort: null, jsonOutput: true });
  assert.equal(body.enable_thinking, false);
  assert.deepEqual(body.thinking, { type: 'disabled' });
  assert.equal(body.reasoning_effort, 'none');
});

test('thinking adapter sends only thinking.type and JSON defaults it off', () => {
  const body = payload({ thinkingAdapter: 'thinking' });
  assert.deepEqual(body.thinking, { type: 'disabled' });
  assert.equal(Object.hasOwn(body, 'enable_thinking'), false);
  assert.equal(Object.hasOwn(body, 'reasoning_effort'), false);
  assert.equal(Object.hasOwn(body, 'thinking_budget'), false);
});

test('DeepSeek adapter uses thinking.type and optional effort without budget fields', () => {
  const off = payload({ thinkingAdapter: 'deepseek', enableThinking: false, reasoningEffort: 'high', thinkingBudget: 4096 });
  assert.deepEqual(off.thinking, { type: 'disabled' });
  assert.equal(off.reasoning_effort, undefined);
  assert.equal(off.enable_thinking, undefined);
  assert.equal(off.max_thinking_tokens, undefined);
  assert.equal(off.thinking_budget, undefined);

  const on = payload({ thinkingAdapter: 'deepseek', enableThinking: true, reasoningEffort: 'high', thinkingBudget: 4096 });
  assert.deepEqual(on.thinking, { type: 'enabled' });
  assert.equal(on.reasoning_effort, 'high');
  assert.equal(on.enable_thinking, undefined);
  assert.equal(on.max_thinking_tokens, undefined);
  assert.equal(on.thinking_budget, undefined);
});

test('enable_thinking adapter emits only its switch and an enabled budget', () => {
  const off = payload({ thinkingAdapter: 'enable_thinking', enableThinking: false, reasoningEffort: 'high' });
  assert.equal(off.enable_thinking, false);
  assert.equal(off.thinking, undefined);
  assert.equal(off.reasoning_effort, undefined);
  assert.equal(off.thinking_budget, undefined);

  const on = payload({ thinkingAdapter: 'enable_thinking', enableThinking: true, reasoningEffort: 'high', thinkingBudget: 3072 });
  assert.equal(on.enable_thinking, true);
  assert.equal(on.thinking_budget, 3072);
  assert.equal(on.thinking, undefined);
  assert.equal(on.reasoning_effort, undefined);
  assert.equal(on.max_thinking_tokens, undefined);
});

test('reasoning_effort adapter sends only effort and explicit off beats stale high', () => {
  const off = payload({ thinkingAdapter: 'reasoning_effort', enableThinking: false, reasoningEffort: 'high' });
  assert.equal(off.reasoning_effort, 'none');
  assert.equal(off.enable_thinking, undefined);
  assert.equal(off.thinking, undefined);
  assert.equal(off.thinking_budget, undefined);

  const on = payload({ thinkingAdapter: 'reasoning_effort', enableThinking: true, reasoningEffort: 'medium' });
  assert.equal(on.reasoning_effort, 'medium');
  assert.equal(on.enable_thinking, undefined);
  assert.equal(on.thinking, undefined);
  assert.equal(on.thinking_budget, undefined);
});

test('none adapter emits no thinking controls even when JSON defaults thinking off', () => {
  const body = payload({ thinkingAdapter: 'none' });
  assert.equal(Object.hasOwn(body, 'enable_thinking'), false);
  assert.equal(Object.hasOwn(body, 'thinking'), false);
  assert.equal(Object.hasOwn(body, 'reasoning_effort'), false);
  assert.equal(Object.hasOwn(body, 'thinking_budget'), false);
  assert.equal(Object.hasOwn(body, 'max_thinking_tokens'), false);
});

test('configured adapters preserve the no-control default for non-JSON requests', () => {
  for (const thinkingAdapter of ['thinking', 'deepseek', 'enable_thinking', 'reasoning_effort']) {
    const body = payload({ thinkingAdapter, jsonOutput: false });
    assert.equal(Object.hasOwn(body, 'enable_thinking'), false, thinkingAdapter);
    assert.equal(Object.hasOwn(body, 'thinking'), false, thinkingAdapter);
    assert.equal(Object.hasOwn(body, 'reasoning_effort'), false, thinkingAdapter);
    assert.equal(Object.hasOwn(body, 'thinking_budget'), false, thinkingAdapter);
  }
});

test('unknown explicit thinking adapter is rejected', () => {
  assert.throws(() => payload({ thinkingAdapter: 'vendor_magic' }), /Unsupported thinking adapter/u);
});

test('JSON mode names the format on the wire even for an example-only or frozen prompt',()=>{
  const build=(messages,jsonOutput=true)=>buildChatCompletionPayload({connection:{model:'deepseek-flash'},messages,jsonOutput});
  const messages=[{role:'system',content:'只输出 {"candidates":[]}'},{role:'user',content:'{"task":"生成"}'}];
  const original=structuredClone(messages);
  const payload=build(messages);
  assert.equal(payload.response_format.type,'json_object');
  assert.match(payload.messages[0].content,/JSON/);
  assert.deepEqual(payload.messages[1],original[1]);
  assert.deepEqual(messages,original);
  assert.deepEqual(build(messages,false).messages,original);
  assert.equal(build([messages[1]]).messages[0].role,'system');
  const valid=[{role:'system',content:'只输出 JSON。'},messages[1]];
  assert.deepEqual(build(valid).messages,valid);
});
