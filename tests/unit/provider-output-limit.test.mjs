import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { ProviderClient } from '../../server/services/provider-client.mjs';

async function withLocalProvider(run) {
  const captured = [];
  const writes = [];
  const server = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    captured.push({ path: request.url, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) });
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify({
      model: 'local-output-limit-test-model',
      choices: [{ finish_reason: 'stop', message: { content: 'local response' } }],
      usage: { prompt_tokens: 2, completion_tokens: 2, total_tokens: 4 },
    }));
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const client = new ProviderClient({ db: { run: async (...args) => { writes.push(args); return {}; } } });
  const connection = (overrides = {}) => ({
    id: 'local-output-limit-connection',
    base_url: `http://127.0.0.1:${server.address().port}/v1`,
    model: 'local-output-limit-test-model',
    provider: 'compatible',
    api_key: 'local-only-test-key',
    options: {},
    ...overrides,
  });
  try {
    await run({ client, captured, writes, connection });
  } finally {
    await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
}

async function send(client, conn, maxTokens) {
  return client.request({
    ownerId: 'local-output-limit-owner',
    connection: conn,
    purpose: 'chat',
    jobId: 'local-output-limit-job',
    messages: [{ role: 'user', content: 'local fixture request' }],
    ...(maxTokens !== undefined ? { maxTokens } : {}),
  });
}

test('compatible HTTP payload omits max_tokens when omitted or zero', async () => {
  await withLocalProvider(async ({ client, captured, connection }) => {
    await send(client, connection());
    await send(client, connection(), 0);

    assert.equal(captured.length, 2);
    for (const request of captured) {
      assert.equal(request.path, '/v1/chat/completions');
      assert.equal(Object.hasOwn(request.body, 'max_tokens'), false);
    }
  });
});

test('compatible HTTP payload preserves an explicit positive max_tokens value', async () => {
  await withLocalProvider(async ({ client, captured, connection }) => {
    await send(client, connection(), 123_456);

    assert.equal(captured.length, 1);
    assert.equal(captured[0].body.max_tokens, 123_456);
  });
});

test('required max_tokens without an explicit or configured limit fails before database or HTTP activity', async () => {
  await withLocalProvider(async ({ client, captured, writes, connection }) => {
    for (const requiredConnection of [
      connection({ provider: 'anthropic' }),
      connection({ options: { requires_max_tokens: true } }),
    ]) {
      await assert.rejects(send(client, requiredConnection, 0), (error) => {
        assert.equal(error.status, 400);
        assert.equal(error.code, 'provider_output_limit_required');
        assert.match(error.message, /model_max_output_tokens/);
        return true;
      });
    }

    assert.equal(captured.length, 0);
    assert.equal(writes.length, 0);
  });
});

test('required protocols use an explicitly configured positive integer model limit', async () => {
  await withLocalProvider(async ({ client, captured, connection }) => {
    await send(client, connection({ provider: 'anthropic', options: { model_max_output_tokens: 4096 } }));
    await send(client, connection({ options: { requires_max_tokens: true, model_max_output_tokens: 8192 } }), 0);
    await send(client, connection({ options: { requires_max_tokens: true, model_max_output_tokens: 8192 } }), 2048);

    assert.deepEqual(captured.map(({ body }) => body.max_tokens), [4096, 8192, 2048]);
  });
});

test('required protocol rejects a non-integer configured model limit before HTTP', async () => {
  await withLocalProvider(async ({ client, captured, connection }) => {
    await assert.rejects(send(client, connection({
      options: { requires_max_tokens: true, model_max_output_tokens: '4096' },
    })), (error) => error.code === 'provider_output_limit_required');
    assert.equal(captured.length, 0);
  });
});
