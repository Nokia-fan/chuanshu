import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { ProviderClient } from '../../server/services/provider-client.mjs';

const connection = (baseUrl) => ({
  id: 'protocol-guard-connection', base_url: baseUrl, model: 'synthetic-protocol-model', provider: 'synthetic', api_key: 'local-only-test-key'
});

async function withSyntheticProvider(payload, run) {
  const writes = [];
  const server = createServer(async (request, response) => {
    for await (const _chunk of request) {}
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify(payload));
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  const client = new ProviderClient({ db: { run: async (...args) => { writes.push(args); } } });
  try {
    return await run({
      client,
      writes,
      request: () => client.request({
        ownerId: 'protocol-guard-owner',
        connection: connection(`http://127.0.0.1:${address.port}/v1`),
        purpose: 'chat',
        jobId: 'protocol-guard-job',
        messages: [{ role: 'user', content: 'synthetic protocol check' }]
      })
    });
  } finally {
    await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
}

test('provider recovers a complete DSML tool call and removes the protocol block', async () => {
  const dsml = '前文 <|DSML|calls><|DSML|invoke name="search_source"><|DSML|parameter name="query" string="true">旧车票</|DSML|parameter><|DSML|parameter name="max_results">2</|DSML|parameter></|DSML|invoke></|DSML|calls> 后文';
  await withSyntheticProvider({
    model: 'synthetic-protocol-model',
    choices: [{ finish_reason: 'tool_calls', message: { content: dsml } }],
    usage: { prompt_tokens: 12, completion_tokens: 8, total_tokens: 20 }
  }, async ({ request }) => {
    const result = await request();
    assert.equal(result.content, '前文  后文');
    assert.equal(result.tool_calls.length, 1);
    assert.equal(result.tool_calls[0].function.name, 'search_source');
    assert.deepEqual(JSON.parse(result.tool_calls[0].function.arguments), { query: '旧车票', max_results: 2 });
    assert.equal(result.usage.total_tokens, 20);
  });
});

test('provider preserves native calls and cleans a valid DSML block in the same response', async () => {
  await withSyntheticProvider({
    model: 'synthetic-protocol-model',
    choices: [{ finish_reason: 'tool_calls', message: {
      content: '说明 <|DSML|calls><|DSML|invoke name="duplicate_marker"><|DSML|parameter name="id">1</|DSML|parameter></|DSML|invoke></|DSML|calls>',
      tool_calls: [{ id: 'native-call', type: 'function', function: { name: 'inspect_story_state', arguments: '{"section":"overview"}' } }]
    } }],
    usage: { prompt_tokens: 9, completion_tokens: 5, total_tokens: 14 }
  }, async ({ request }) => {
    const result = await request();
    assert.equal(result.content, '说明');
    assert.deepEqual(result.tool_calls, [{ id: 'native-call', type: 'function', function: { name: 'inspect_story_state', arguments: '{"section":"overview"}' } }]);
  });
});

test('provider accepts the legacy JSON tool_call wrapper when it is complete', async () => {
  await withSyntheticProvider({
    choices: [{ finish_reason: 'tool_calls', message: { content: '已收到 <tool_call>{"name":"search_source","arguments":{"query":"旧车票"}}</tool_call>' } }],
    usage: { prompt_tokens: 4, completion_tokens: 3, total_tokens: 7 }
  }, async ({ request }) => {
    const result = await request();
    assert.equal(result.content, '已收到');
    assert.equal(result.tool_calls[0].function.name, 'search_source');
    assert.deepEqual(JSON.parse(result.tool_calls[0].function.arguments), { query: '旧车票' });
  });
});

test('provider rejects orphan protocol closers and retains HTTP 200 reported usage', async () => {
  await withSyntheticProvider({
    model: 'synthetic-protocol-model',
    choices: [{ finish_reason: 'stop', message: { content: '5</|DSML|parameter>' } }],
    usage: { prompt_tokens: 12, completion_tokens: 4, total_tokens: 16 }
  }, async ({ request, writes }) => {
    await assert.rejects(request, (error) => {
      assert.equal(error.code, 'provider_tool_protocol_invalid');
      assert.equal(error.details.retryable, false);
      return true;
    });
    const usageUpdate = writes.find(([sql]) => sql.startsWith('UPDATE usage_records'));
    assert.ok(usageUpdate);
    const usage = JSON.parse(usageUpdate[1][2]);
    assert.equal(usage.input_tokens, 12);
    assert.equal(usage.output_tokens, 4);
    assert.equal(usage.total_tokens, 16);
    assert.equal(usage.settlement_status, 'reported');
    const attemptUpdate = writes.find(([sql]) => sql.startsWith('UPDATE provider_attempts'));
    assert.equal(attemptUpdate[1][0], 'failed');
    const diagnostics = JSON.parse(attemptUpdate[1][2]);
    assert.equal(diagnostics.code, 'provider_tool_protocol_invalid');
    assert.equal(diagnostics.http_status, 200);
    assert.equal(diagnostics.usage_state, 'reported');
    assert.equal(writes.filter(([sql]) => sql.startsWith('UPDATE usage_records')).length, 1);
  });
});

test('provider rejects a truncated DSML tag prefix', async () => {
  await withSyntheticProvider({
    choices: [{ finish_reason: 'stop', message: { content: '数字 5<|DSML' } }],
    usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 }
  }, async ({ request }) => {
    await assert.rejects(request, (error) => error.code === 'provider_tool_protocol_invalid' && error.details.retryable === false);
  });
});

test('provider leaves ordinary plain-text responses unchanged', async () => {
  const plainText = '普通正文包含数字 5，也没有工具协议。';
  await withSyntheticProvider({
    choices: [{ finish_reason: 'stop', message: { content: plainText } }],
    usage: { prompt_tokens: 3, completion_tokens: 7, total_tokens: 10 }
  }, async ({ request }) => {
    const result = await request();
    assert.equal(result.content, plainText);
    assert.deepEqual(result.tool_calls, []);
  });
});

test('provider accepts ordinary explanatory text that mentions DSML', async () => {
  const plainText = '这里提到 DSML 只是协议名词，不包含任何工具标记。';
  await withSyntheticProvider({
    choices: [{ finish_reason: 'stop', message: { content: plainText } }],
    usage: { prompt_tokens: 3, completion_tokens: 9, total_tokens: 12 }
  }, async ({ request }) => {
    const result = await request();
    assert.equal(result.content, plainText);
    assert.deepEqual(result.tool_calls, []);
  });
});

test('testConnection successfully lists models without promptSnapshot ReferenceError', async () => {
  await withSyntheticProvider({
    data: [{ id: 'synthetic-model-1' }, { id: 'synthetic-model-2' }]
  }, async ({ client }) => {
    const conn = {
      id: 'conn-test',
      provider: 'openai-compatible',
      base_url: 'http://127.0.0.1:9', // will be overridden in call
      chat_model: 'synthetic-model-1',
      api_key: 'test-key'
    };
    // point to the synthetic provider server
    const server = createServer((req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ data: [{ id: 'synthetic-model-1' }, { id: 'synthetic-model-2' }] }));
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const port = server.address().port;
      conn.base_url = `http://127.0.0.1:${port}/v1`;
      const result = await client.testConnection({ ownerId: 'owner-1', connection: conn, jobId: 'job-1' });
      assert.equal(result.success, true);
      assert.deepEqual(result.models, ['synthetic-model-1', 'synthetic-model-2']);
      assert.equal(result.configured_model, 'synthetic-model-1');
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });
});

