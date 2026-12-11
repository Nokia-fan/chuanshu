import test from 'node:test';
import assert from 'node:assert/strict';
import { JobService } from '../../server/services/job-service.mjs';

function retryHarness({ status = 'queued', result = null, error = null, attempts = 0, unknownAttempt = false } = {}) {
  const stamp = '2026-10-29T10:00:00.000Z';
  const state = {
    jobs: [{
      id: 'source-job', owner_id: 'owner-1', kind: 'generation', status,
      idempotency_scope: 'generation:document-1', idempotency_key: 'source-key',
      request_hash: 'source-hash', request_json: JSON.stringify({ candidate_limit: 5 }),
      result_json: result == null ? null : JSON.stringify(result),
      error_json: error == null ? null : JSON.stringify(error),
      created_at: stamp, updated_at: stamp,
    }],
    attempts,
    unknownAttempt,
    events: [],
  };
  const db = {
    async get(sql, params = []) {
      if (sql.startsWith('SELECT * FROM jobs WHERE id=? AND owner_id=?')) {
        const row = state.jobs.find((job) => job.id === params[0] && job.owner_id === params[1]);
        return row ? structuredClone(row) : null;
      }
      if (sql.startsWith('SELECT COUNT(*) AS count FROM provider_attempts')) return { count: state.attempts };
      if (sql.includes("status IN ('running','unknown')")) return state.unknownAttempt ? { id: 'attempt-unknown' } : null;
      if (sql.startsWith('SELECT * FROM jobs WHERE owner_id=? AND idempotency_scope=? AND idempotency_key=?')) {
        const row = state.jobs.find((job) => job.owner_id === params[0] && job.idempotency_scope === params[1] && job.idempotency_key === params[2]);
        return row ? structuredClone(row) : null;
      }
      throw new Error(`Unexpected get query: ${sql}`);
    },
    async batch(statements) {
      const results = [];
      for (const { sql, params = [] } of statements) {
        if (sql.startsWith('INSERT OR IGNORE INTO jobs')) {
          const [id, owner_id, kind, idempotency_scope, idempotency_key, request_hash, request_json, created_at, updated_at] = params;
          if (!state.jobs.some((job) => job.owner_id === owner_id && job.idempotency_scope === idempotency_scope && job.idempotency_key === idempotency_key)) {
            state.jobs.push({ id, owner_id, kind, status: 'queued', idempotency_scope, idempotency_key, request_hash, request_json, result_json: null, error_json: null, created_at, updated_at });
          }
          results.push({ changes: 1 });
        } else throw new Error(`Unexpected batch query: ${sql}`);
      }
      return results;
    },
    async run(sql, params = []) {
      if (sql.startsWith('INSERT INTO job_events')) {
        state.events.push({ job_id: params[1], event_type: params[2], payload_json: params[3] });
        return { lastInsertRowid: state.events.length };
      }
      throw new Error(`Unexpected run query: ${sql}`);
    },
  };
  return { jobs: new JobService(db), state };
}

const retryError = (code) => (error) => error?.code === code;

test('queued jobs cannot be retried directly, even before any provider attempt', async () => {
  const h = retryHarness({ status: 'queued' });
  await assert.rejects(
    () => h.jobs.retry('owner-1', 'source-job', false, { allowCancelled: true }),
    retryError('job_not_retryable')
  );
  assert.equal(h.state.jobs.length, 1);
});

test('a queued cancellation with no provider attempt can be retried only through the cancelled-job path', async () => {
  const h = retryHarness({ status: 'cancelled' });
  await assert.rejects(h.jobs.retry('owner-1', 'source-job'), retryError('job_not_retryable'));
  const child = await h.jobs.retry('owner-1', 'source-job', false, { allowCancelled: true });
  assert.equal(child.status, 'queued');
  assert.equal(JSON.parse(child.request_json).retry_of, 'source-job');
  assert.equal(h.state.jobs.length, 2);
});

test('a cancelled job with any provider attempt requires duplicate-charge acknowledgement', async () => {
  const h = retryHarness({ status: 'cancelled', attempts: 1 });
  await assert.rejects(h.jobs.retry('owner-1', 'source-job', false, { allowCancelled: true }), retryError('duplicate_charge_ack_required'));
  assert.equal(h.state.jobs.length, 1);
  const child = await h.jobs.retry('owner-1', 'source-job', true, { allowCancelled: true });
  assert.equal(child.status, 'queued');
  assert.equal(h.state.jobs.length, 2);
});

for (const [label, result, error, unknownAttempt] of [
  ['result.failed_batches', { status: 'partial', failed_batches: [{ batch_index: 1, status: 'unknown', code: 'provider_result_unknown' }] }, null, false],
  ['result.coverage.failed_batches', { status: 'partial', coverage: { failed_batches: [{ batch_index: 1, status: 'unknown' }] } }, null, false],
  ['job.error.code', { status: 'partial' }, { code: 'provider_result_unknown' }, false],
  ['provider attempt status', { status: 'partial', failed_batches: [{ status: 'failed' }] }, null, true],
]) {
  test(`partial generation retry requires acknowledgement when unknown outcome is recorded in ${label}`, async () => {
    const h = retryHarness({ status: 'ready', result, error, unknownAttempt });
    await assert.rejects(h.jobs.retry('owner-1', 'source-job'), retryError('duplicate_charge_ack_required'));
    assert.equal(h.state.jobs.length, 1, 'rejection must not create a retry job or provider attempt');
    const child = await h.jobs.retry('owner-1', 'source-job', true);
    assert.equal(child.status, 'queued');
    assert.equal(h.state.jobs.length, 2);
  });
}
