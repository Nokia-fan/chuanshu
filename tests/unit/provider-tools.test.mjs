import test from 'node:test';
import assert from 'node:assert/strict';
import { ProviderClient } from '../../server/services/provider-client.mjs';

test('OpenAI compatible provider sends callable tools and returns function calls', async () => {
  const originalFetch = globalThis.fetch;
  let payload;
  const writes = [];
  globalThis.fetch = async (_url, options) => {
    payload = JSON.parse(options.body);
    return new Response(JSON.stringify({
      model: 'synthetic-tools-model',
      choices: [{ finish_reason: 'tool_calls', message: { content: null, tool_calls: [{ id: 'call-1', type: 'function', function: { name: 'search_source', arguments: '{"query":"旧车票"}' } }] } }],
      usage: { prompt_tokens: 21, completion_tokens: 7, total_tokens: 28 },
    }), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  try {
    const client = new ProviderClient({ db: { run: async (...args) => { writes.push(args); } } });
    const result = await client.request({
      ownerId: 'owner-test', connection: { id: 'connection-test', base_url: 'https://api.example.test/v1', model: 'synthetic-tools-model', provider: 'test', api_key: 'test-only-secret' },
      purpose: 'chat', jobId: 'job-test', messages: [{ role: 'user', content: '找到旧车票' }],
      tools: [{
        type: 'function',
        function: {
          name: 'search_source',
          parameters: { type: 'object', properties: { query: { type: 'string' } } },
        },
      }],
      toolChoice: 'auto',
    });
    assert.equal(payload.tool_choice, 'auto');
    assert.equal(payload.tools[0].function.name, 'search_source');
    assert.equal(payload.messages[0].role, 'user');
    assert.equal(result.finish_reason, 'tool_calls');
    assert.deepEqual(result.tool_calls, [{ id: 'call-1', type: 'function', function: { name: 'search_source', arguments: '{"query":"旧车票"}' } }]);
    assert.equal(result.usage.total_tokens, 28);
    assert.equal(result.usage.cache_hit_available, false);
    assert.equal(result.usage.estimated, false);
    assert.equal(writes.length, 4);
    assert.ok(!JSON.stringify(writes).includes('test-only-secret'));
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('provider records estimated input/output and unknown cache when usage is omitted', async () => {
  const originalFetch = globalThis.fetch;
  const writes = [];
  globalThis.fetch = async () => new Response(JSON.stringify({
    model: 'synthetic-no-usage', choices: [{ finish_reason: 'stop', message: { content: '完成' } }]
  }), { status: 200, headers: { 'content-type': 'application/json' } });
  try {
    const client = new ProviderClient({ db: { run: async (...args) => { writes.push(args); } } });
    const result = await client.request({
      ownerId: 'owner-test', connection: { id: 'connection-test', base_url: 'https://api.example.test/v1', model: 'synthetic-no-usage', provider: 'test', api_key: 'test-only-secret' },
      purpose: 'chat', jobId: 'job-test', messages: [{ role: 'user', content: '请总结这段文字。' }]
    });
    assert.ok(result.usage.input_tokens > 0);
    assert.ok(result.usage.output_tokens > 0);
    assert.equal(result.usage.cache_hit_available, false);
    assert.equal(result.usage.settlement_status, 'estimated');
    assert.equal(writes.filter(([sql]) => sql.startsWith('INSERT INTO usage_records')).length, 1);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('provider creates an input estimate and unknown cache row before sending an inference request', async () => {
  const originalFetch = globalThis.fetch;
  const writes = [];
  let releaseFetch;
  globalThis.fetch = async () => new Promise((resolve) => { releaseFetch = resolve; });
  try {
    const client = new ProviderClient({ db: { run: async (...args) => { writes.push(args); } } });
    const pending = client.request({
      ownerId: 'owner-test', connection: { id: 'connection-test', base_url: 'https://api.example.test/v1', model: 'synthetic-pending', provider: 'test', api_key: 'test-only-secret' },
      purpose: 'story_turn', jobId: 'job-test', messages: [{ role: 'user', content: '请推进一小步。' }]
    });
    while (!releaseFetch) await new Promise((resolve) => setImmediate(resolve));
    const initialUsage = writes.find(([sql]) => sql.startsWith('INSERT INTO usage_records'));
    assert.ok(initialUsage);
    const usage = JSON.parse(initialUsage[1][7]);
    assert.ok(usage.input_tokens > 0);
    assert.equal(usage.output_tokens, null);
    assert.equal(usage.cache_hit_available, false);
    assert.equal(usage.settlement_status, 'in_progress');
    releaseFetch(new Response(JSON.stringify({ model: 'synthetic-pending', choices: [{ message: { content: '完成' }, finish_reason: 'stop' }], usage: { prompt_tokens: 8, completion_tokens: 3, total_tokens: 11 } }), { status: 200, headers: { 'content-type': 'application/json' } }));
    await pending;
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('provider stores an unsettled usage row after a failed inference request', async () => {
  const originalFetch = globalThis.fetch;
  const writes = [];
  globalThis.fetch = async () => { throw new TypeError('network details must not leak'); };
  try {
    const client = new ProviderClient({ db: { run: async (...args) => { writes.push(args); } } });
    await assert.rejects(() => client.request({
      ownerId: 'owner-test', connection: { id: 'connection-test', base_url: 'https://api.example.test/v1', model: 'synthetic-failed', provider: 'test', api_key: 'test-only-secret' },
      purpose: 'chat', jobId: 'job-test', messages: [{ role: 'user', content: 'test' }]
    }), (error) => error.code === 'provider_unavailable');
    const usageWrite = writes.find(([sql]) => sql.startsWith('UPDATE usage_records'));
    assert.ok(usageWrite);
    const usage = JSON.parse(usageWrite[1][0]);
    assert.equal(usage.output_tokens, null);
    assert.equal(usage.settlement_status, 'unsettled');
    assert.ok(!JSON.stringify(writes).includes('test-only-secret'));
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('provider records timeout outcomes as unknown with a readable diagnostic code', async () => {
  const originalFetch = globalThis.fetch;
  const writes = [];
  globalThis.fetch = async () => { throw Object.assign(new Error('request timed out'), { name: 'TimeoutError', code: 23 }); };
  try {
    const client = new ProviderClient({ db: { run: async (...args) => { writes.push(args); } } });
    await assert.rejects(() => client.request({
      ownerId: 'owner-test', connection: { id: 'connection-test', base_url: 'https://api.example.test/v1', model: 'synthetic-timeout', provider: 'test', api_key: 'test-only-secret' },
      purpose: 'story_turn', jobId: 'job-timeout', messages: [{ role: 'user', content: 'test' }]
    }), (error) => error.code === 'provider_result_unknown');
    const attemptWrite = writes.find(([sql]) => sql.startsWith('UPDATE provider_attempts'));
    const usageWrite = writes.find(([sql]) => sql.startsWith('UPDATE usage_records'));
    assert.equal(JSON.parse(attemptWrite[1][2]).code, 'TimeoutError');
    assert.equal(JSON.parse(usageWrite[1][0]).settlement_status, 'unsettled');
    assert.ok(!JSON.stringify(writes).includes('test-only-secret'));
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('gateway account rejection is actionable without exposing upstream payload or credentials', async () => {
  const originalFetch=globalThis.fetch;
  const writes=[];
  globalThis.fetch=async()=>new Response(JSON.stringify({error:{message:'HTTP 403 {"code":11140,"msg":"Your account has rejected request test-only-secret"}'}}),{status:400});
  try {
    const client=new ProviderClient({db:{run:async(...args)=>writes.push(args)}});
    await assert.rejects(()=>client.request({ownerId:'owner-test',connection:{id:'connection-test',base_url:'https://api.example.test/v1',model:'test',provider:'test',api_key:'test-only-secret'},purpose:'character_generation',jobId:'job-test',messages:[]}),error=>{
      assert.equal(error.code,'provider_account_rejected');
      assert.equal(error.details.nested_http_status,403);
      assert.ok(!JSON.stringify(error).includes('test-only-secret'));
      return true;
    });
    assert.ok(!JSON.stringify(writes).includes('test-only-secret'));
  } finally {globalThis.fetch=originalFetch;}
});
