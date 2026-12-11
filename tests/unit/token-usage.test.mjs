import test from 'node:test';
import assert from 'node:assert/strict';
import { mergeProviderUsage, normalizeProviderUsage, unsettledProviderUsage } from '../../server/services/token-usage.mjs';
import { QueryService } from '../../server/services/query-service.mjs';

test('normalizes common usage and preserves an explicitly reported cache miss', () => {
  const usage = normalizeProviderUsage({
    raw: { prompt_tokens: 100, completion_tokens: 12, total_tokens: 112, prompt_cache_hit_tokens: 0, prompt_tokens_details: { cached_tokens: 40 } },
    model: 'deepseek-v4.1-flash', provider: 'siliconflow', baseUrl: 'https://api.siliconflow.cn/v1',
    messages: [{ role: 'user', content: 'hello' }], completion: 'world'
  });
  assert.equal(usage.input_tokens, 100);
  assert.equal(usage.output_tokens, 12);
  assert.equal(usage.total_tokens, 112);
  assert.equal(usage.cached_tokens, 0);
  assert.equal(usage.cache_hit_available, true);
  assert.equal(usage.cache_rate_available, true);
  assert.equal(usage.cache_hit_rate, 0);
  assert.equal(usage.cache_conflict, true);
  assert.equal(usage.estimated, false);
});

test('keeps cache unknown when the provider omits cache fields and estimates missing token totals', () => {
  const usage = normalizeProviderUsage({
    raw: null, model: 'local-model', provider: 'compatible',
    messages: [{ role: 'user', content: '你好 hello' }], completion: '世界'
  });
  assert.ok(usage.input_tokens > 0);
  assert.ok(usage.output_tokens > 0);
  assert.equal(usage.total_tokens, usage.input_tokens + usage.output_tokens);
  assert.equal(usage.cache_hit_available, false);
  assert.equal(usage.cached_tokens, null);
  assert.equal(usage.cache_hit_rate, null);
  assert.equal(usage.estimated, true);
});

test('aggregates known and missing cache calls without inventing a complete hit rate', () => {
  const known = normalizeProviderUsage({ raw: { prompt_tokens: 100, completion_tokens: 10, prompt_tokens_details: { cached_tokens: 25 } }, model: 'm', provider: 'p' });
  const missing = normalizeProviderUsage({ raw: { prompt_tokens: 50, completion_tokens: 5 }, model: 'm', provider: 'p' });
  const usage = mergeProviderUsage([known, missing]);
  assert.equal(usage.input_tokens, 150);
  assert.equal(usage.output_tokens, 15);
  assert.equal(usage.cached_tokens, 25);
  assert.equal(usage.cache_known_records, 1);
  assert.equal(usage.cache_unknown_records, 1);
  assert.equal(usage.cache_hit_available, false);
  assert.equal(usage.cache_rate_available, false);
});

test('aggregates provider wall time across calls and reports the call count', () => {
  const usage = mergeProviderUsage([
    { input_tokens: 10, output_tokens: 2, total_tokens: 12, duration_ms: 120, provider: 'p', model: 'm' },
    { input_tokens: 20, output_tokens: 3, total_tokens: 23, provider_duration_ms: 35, provider: 'p', model: 'm' },
  ]);

  assert.equal(usage.provider_duration_ms, 155);
  assert.equal(usage.call_count, 2);
});

test('keeps provider duration unknown for legacy or incomplete timing records', () => {
  assert.deepEqual(
    [mergeProviderUsage([{ duration_ms: 0 }, {}]).provider_duration_ms, mergeProviderUsage([]).provider_duration_ms],
    [null, null],
  );
  assert.equal(mergeProviderUsage([null, { provider_duration_ms: 9, call_count: 2 }]).call_count, 3);
  assert.equal(mergeProviderUsage([{ duration_ms: -1, provider_duration_ms: 9 }]).provider_duration_ms, 9);
});

test('marks failed provider calls as unsettled and does not guess output tokens', () => {
  const usage = unsettledProviderUsage({ model: 'm', provider: 'p', messages: [{ role: 'user', content: 'request' }] });
  assert.ok(usage.input_tokens > 0);
  assert.equal(usage.output_tokens, null);
  assert.equal(usage.total_tokens, null);
  assert.equal(usage.settlement_status, 'unsettled');
  assert.equal(usage.cache_hit_available, false);
});

test('does not show a complete cache rate when the recent usage summary includes unknown cache data', async () => {
  const rows = [
    { purpose: 'chat', provider: 'p', model: 'm', usage_json: JSON.stringify({ input_tokens: 100, output_tokens: 10, total_tokens: 110, cached_tokens: 30, cache_hit_available: true, cache_known_records: 1, cache_unknown_records: 0 }) },
    { purpose: 'story_turn', provider: 'p', model: 'm', usage_json: JSON.stringify({ input_tokens: 50, output_tokens: null, total_tokens: null, cached_tokens: null, cache_hit_available: false, cache_known_records: 0, cache_unknown_records: 1, estimated: true, settlement_status: 'unsettled' }) }
  ];
  const query = new QueryService({ db: { all: async () => rows } });
  const summary = await query.summary('owner-test');
  assert.equal(summary.input_tokens, 150);
  assert.equal(summary.output_tokens, 10);
  assert.equal(summary.output_complete, false);
  assert.equal(summary.cached_tokens, 30);
  assert.equal(summary.cache_known_records, 1);
  assert.equal(summary.cache_unknown_records, 1);
  assert.equal(summary.cache_rate_available, false);
  assert.equal(summary.unsettled_records, 1);
});

test('keeps reported reasoning tokens separate from visible text and preserves unknown reasoning counts', () => {
  const usage = normalizeProviderUsage({ raw: { prompt_tokens: 20, completion_tokens: 3571, completion_tokens_details: { reasoning_tokens: 3000 } }, completion: '{"name":"沈青"}', model: 'm' });
  assert.equal(usage.output_tokens, 3571);
  assert.equal(usage.reasoning_tokens, 3000);
  assert.equal(usage.visible_output_chars, 13);
  const unknown = normalizeProviderUsage({ raw: { completion_tokens: 10 }, completion: '你好🙂' });
  assert.equal(unknown.reasoning_tokens, null);
  assert.equal(unknown.visible_output_chars, 3);
  assert.equal(mergeProviderUsage([usage, unknown]).reasoning_tokens, null);
});
