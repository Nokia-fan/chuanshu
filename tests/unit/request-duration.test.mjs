import test from 'node:test';
import assert from 'node:assert/strict';
import { computeDurationMs, formatDurationSeconds } from '../../shared/domain/request-duration.mjs';

test('computeDurationMs accepts the Unix epoch and preserves zero milliseconds', () => {
  assert.equal(computeDurationMs(0, 0), 0);
  assert.equal(computeDurationMs(0, 7), 7);
  assert.equal(formatDurationSeconds(computeDurationMs(0, 0)), '用时 0.0秒');
});

test('legacy records without timestamps remain unrecorded', () => {
  const legacy = { status: 'ready', result: { ok: true } };
  assert.equal(computeDurationMs(legacy.started_at, legacy.finished_at), null);
  assert.equal(formatDurationSeconds(legacy.duration_ms), '用时 未记录');
});
