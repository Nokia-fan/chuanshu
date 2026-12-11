import test from 'node:test';
import assert from 'node:assert/strict';
import { JobQueue, JobService } from '../../server/services/job-service.mjs';

function recoveryHarness({ request, attempts = [], assistantResponses = [], operations = [] }) {
  const state = {
    job: {
      id: 'query-retry', owner_id: 'owner-1', kind: 'query', status: 'running',
      request_json: JSON.stringify(request), created_at: '2026-10-29T09:00:00.000Z',
      updated_at: '2026-10-29T09:01:00.000Z', error_json: null
    },
    attempts: structuredClone(attempts),
    assistantResponses: structuredClone(assistantResponses),
    operations: structuredClone(operations),
    responseScopeQueries: [], events: []
  };
  const db = {
    async all(sql) {
      if (sql.includes("FROM provider_attempts WHERE status='running'")) return state.attempts.filter((item) => item.status === 'running').map(({ id }) => ({ id }));
      if (sql.includes("FROM jobs WHERE status='running' OR status='validating'")) return ['running', 'validating'].includes(state.job.status) ? [structuredClone(state.job)] : [];
      if (sql.includes('FROM jobs j') && sql.includes('assistant_operations o')) return [];
      if (sql.includes('JOIN turn_receipts t ON t.job_id=j.id')) return [];
      throw new Error(`Unexpected all query: ${sql}`);
    },
    async get(sql, params = []) {
      if (sql.includes("FROM job_events WHERE job_id=? AND event_type='started'")) return null;
      if (sql.includes('FROM provider_attempts WHERE job_id=')) {
        return state.attempts.filter((item) => item.job_id === params[0])
          .sort((a, b) => String(b.started_at).localeCompare(String(a.started_at)))[0] || null;
      }
      if (sql.includes('FROM job_batches')) return null;
      if (sql.includes('FROM assistant_responses')) {
        const wantedScopes = params.filter((value) => request.response_scopes?.includes(value)
          || value === request.assistant_turn_id || value === request.message_id);
        state.responseScopeQueries.push(...wantedScopes);
        const scopeOrder = request.response_scopes || [request.assistant_turn_id || request.message_id];
        return state.assistantResponses
          .filter((row) => row.owner_id === params[0] && row.session_id === params[1] && wantedScopes.includes(row.assistant_turn_id))
          .sort((a, b) => {
            const attemptA = a.provider_attempt_id === state.attempts.at(-1)?.id ? 1 : 0;
            const attemptB = b.provider_attempt_id === state.attempts.at(-1)?.id ? 1 : 0;
            if (attemptA !== attemptB) return attemptB - attemptA;
            const scopeA = scopeOrder.indexOf(a.assistant_turn_id);
            const scopeB = scopeOrder.indexOf(b.assistant_turn_id);
            if (scopeA !== scopeB) return scopeB - scopeA;
            return Number(b.round) - Number(a.round);
          })[0] || null;
      }
      throw new Error(`Unexpected get query: ${sql}`);
    },
    async run(sql, params) {
      if (sql.startsWith("UPDATE provider_attempts SET status='unknown'")) {
        const attempt = state.attempts.find((item) => item.id === params[1]);
        if (attempt) { attempt.status = 'unknown'; attempt.finished_at = params[0]; }
        return { changes: attempt ? 1 : 0 };
      }
      throw new Error(`Unexpected run query: ${sql}`);
    },
    async batch(statements) {
      const results = [];
      for (const { sql, params = [] } of statements) {
        if (sql.startsWith('UPDATE jobs SET status=?')) {
          state.job.status = params[0];
          if (sql.includes('error_json=?')) state.job.error_json = params[1];
          results.push({ changes: 1 });
        } else if (sql.startsWith('UPDATE assistant_operations')) {
          if (sql.includes("SET status='queued'")) {
            const updated = state.operations.filter((item) => item.job_id === params[1] && item.tool_name !== 'generate_character_cards' && item.status === 'running');
            for (const item of updated) { item.status = 'queued'; item.receipt_json = null; item.error_json = null; }
            results.push({ changes: updated.length });
          } else {
            results.push({ changes: 0 });
          }
        } else {
          throw new Error(`Unexpected batch query: ${sql}`);
        }
      }
      return results;
    }
  };
  const jobs = { event: async (_ownerId, _jobId, type, payload) => state.events.push({ type, payload }) };
  const queue = new JobQueue({ db, jobs, handlers: {} });
  let wakeCount = 0;
  queue.wake = () => { wakeCount += 1; };
  return { state, queue, wakeCount: () => wakeCount };
}

function retryHarness({ status, attempts = [], savedResponses = [] }) {
  const original = {
    id: 'retry-parent', owner_id: 'owner-1', kind: 'query', status,
    idempotency_scope: 'story-assistant:story-1:main', idempotency_key: 'message-1',
    request_hash: 'original-hash',
    request_json: JSON.stringify({ story_id: 'story-1', request_id: 'message-1', assistant_turn_id: 'message-1', response_scopes: ['message-1'] }),
    created_at: '2026-10-29T09:00:00.000Z', updated_at: '2026-10-29T09:01:00.000Z', error_json: JSON.stringify({ code: 'cancelled' })
  };
  const state = { jobs: new Map([[original.id, original]]), attempts: structuredClone(attempts), savedResponses: structuredClone(savedResponses) };
  const db = {
    async get(sql, params = []) {
      if (sql.includes('FROM jobs WHERE id=? AND owner_id=?')) {
        const row = state.jobs.get(params[0]);
        return row?.owner_id === params[1] ? structuredClone(row) : null;
      }
      if (sql.includes('FROM jobs WHERE owner_id=? AND idempotency_scope=? AND idempotency_key=?')) {
        return [...state.jobs.values()].find((row) => row.owner_id === params[0] && row.idempotency_scope === params[1] && row.idempotency_key === params[2]) || null;
      }
      if (sql.includes('FROM provider_attempts')) {
        const rows = state.attempts.filter((item) => item.job_id === params[0]);
        return sql.includes('COUNT(') ? { count: rows.length } : rows[0] || null;
      }
      throw new Error(`Unexpected get query: ${sql}`);
    },
    async all(sql, params = []) {
      if (sql.includes('FROM provider_attempts')) return state.attempts.filter((item) => item.job_id === params[0]).map((item) => structuredClone(item));
      if (sql.includes('FROM assistant_responses')) return state.savedResponses.map((item) => structuredClone(item));
      throw new Error(`Unexpected all query: ${sql}`);
    },
    async batch(statements) {
      const results = [];
      for (const { sql, params = [] } of statements) {
        if (sql.startsWith('INSERT OR IGNORE INTO jobs')) {
          const [id, owner_id, kind, idempotency_scope, idempotency_key, request_hash, request_json, created_at, updated_at] = params;
          const row = { id, owner_id, kind, status: 'queued', idempotency_scope, idempotency_key, request_hash, request_json, created_at, updated_at, result_json: null, error_json: null };
          if (![...state.jobs.values()].some((existing) => existing.owner_id === owner_id && existing.idempotency_scope === idempotency_scope && existing.idempotency_key === idempotency_key)) state.jobs.set(id, row);
          results.push({ changes: 1 });
        } else {
          throw new Error(`Unexpected batch query: ${sql}`);
        }
      }
      return results;
    },
    async run(sql) {
      if (sql.startsWith('INSERT INTO job_events')) return { lastInsertRowid: 1 };
      throw new Error(`Unexpected run query: ${sql}`);
    }
  };
  return { jobs: new JobService(db), state };
}

test('restart recovery finds the saved response in the retry scope and matches it to the latest provider attempt', async () => {
  const request = {
    story_id: 'story-1', message_id: 'message-1', assistant_turn_id: 'message-1',
    response_scopes: ['message-1', 'message-1:retry:nonce-123']
  };
  const h = recoveryHarness({
    request,
    attempts: [
      { id: 'attempt-original', job_id: 'query-retry', status: 'succeeded', started_at: '2026-10-29T09:00:00.000Z' },
      { id: 'attempt-retry', job_id: 'query-retry', status: 'running', started_at: '2026-10-29T09:01:00.000Z' }
    ],
    assistantResponses: [
      { owner_id: 'owner-1', session_id: 'story-1', assistant_turn_id: 'message-1', round: 0, response_id: 'response-original', provider_attempt_id: 'attempt-original' },
      { owner_id: 'owner-1', session_id: 'story-1', assistant_turn_id: 'message-1:retry:nonce-123', round: 0, response_id: 'response-retry', provider_attempt_id: 'attempt-retry' }
    ],
    operations: [{ job_id: 'query-retry', tool_name: 'inspect_story_state', status: 'running', receipt_json: null, error_json: null }]
  });

  await h.queue.recover();

  assert.ok(h.state.responseScopeQueries.includes('message-1:retry:nonce-123'), 'recovery must search the frozen retry scope');
  assert.ok(h.state.responseScopeQueries.includes('message-1'), 'recovery also checks the original scope before selecting the best saved response');
  assert.equal(h.state.job.status, 'queued', 'the saved response matching the latest attempt is safe for local replay');
  assert.equal(h.state.attempts.at(-1).status, 'unknown', 'recovery may mark a formerly running attempt unknown after finding its saved response');
  assert.equal(h.state.events[0].payload.result_saved, true);
  assert.equal(h.state.events[0].payload.unresolved_provider_request, false);
  assert.equal(h.state.operations[0].status, 'queued');
});

test('restart recovery prefers an exact provider-attempt match over a later scope with a stale response', async () => {
  const request = {
    story_id: 'story-1', message_id: 'message-1', assistant_turn_id: 'message-1',
    response_scopes: ['message-1', 'message-1:retry:nonce-123']
  };
  const h = recoveryHarness({
    request,
    attempts: [{ id: 'attempt-current', job_id: 'query-retry', status: 'running', started_at: '2026-10-29T09:01:00.000Z' }],
    assistantResponses: [
      { owner_id: 'owner-1', session_id: 'story-1', assistant_turn_id: 'message-1', round: 0, response_id: 'response-current', provider_attempt_id: 'attempt-current' },
      { owner_id: 'owner-1', session_id: 'story-1', assistant_turn_id: 'message-1:retry:nonce-123', round: 3, response_id: 'response-stale', provider_attempt_id: 'attempt-original' }
    ]
  });

  await h.queue.recover();

  assert.equal(h.state.job.status, 'queued', 'the response associated with the interrupted provider attempt can be replayed');
  assert.equal(h.state.events[0].payload.unresolved_provider_request, false);
});

test('cancelled no provider attempts retry', async () => {
  const status = 'cancelled';
  const h = retryHarness({ status });
  const retry = await h.jobs.retry('owner-1', 'retry-parent', false, {
    allowCancelled: true,
    retryKey: `nonce-${status}`,
    requestPatch: { response_scopes: ['message-1', `message-1:retry:nonce-${status}`] }
  });
  assert.equal(retry.status, 'queued');
  const request = JSON.parse(retry.request_json);
  assert.equal(request.retry_of, 'retry-parent');
  assert.equal(request.explicit_retry, true);
  assert.deepEqual(request.response_scopes, ['message-1', `message-1:retry:nonce-${status}`]);
  assert.equal(retry.idempotency_key, `message-1:retry:nonce-${status}`);
});

test('retry logic rejects queued jobs', async () => {
  const h = retryHarness({ status: 'queued' });
  await assert.rejects(
    () => h.jobs.retry('owner-1', 'retry-parent', false, { retryKey: 'nonce-queued' }),
    { code: 'job_not_retryable' }
  );
});

test('cancelled jobs with provider attempts require explicit duplicate-charge acknowledgement even when a response is saved', async () => {
  const h = retryHarness({
    status: 'cancelled',
    attempts: [{ id: 'attempt-1', job_id: 'retry-parent', status: 'succeeded', started_at: '2026-10-29T09:00:00.000Z' }],
    savedResponses: [{ assistant_turn_id: 'message-1', provider_attempt_id: 'attempt-1', response_json: '{"content":"already saved"}' }]
  });

  await assert.rejects(
    () => h.jobs.retry('owner-1', 'retry-parent', false, { allowCancelled: true, retryKey: 'nonce-saved-1' }),
    { code: 'duplicate_charge_ack_required' }
  );
  assert.equal(h.state.jobs.size, 1, 'rejection must not create a retry job');

  const retry = await h.jobs.retry('owner-1', 'retry-parent', true, {
    allowCancelled: true,
    retryKey: 'nonce-saved-1',
    requestPatch: { response_scopes: ['message-1', 'message-1:retry:nonce-saved-1'] }
  });
  assert.equal(retry.status, 'queued');
  const request = JSON.parse(retry.request_json);
  assert.equal(request.retry_of, 'retry-parent');
  assert.deepEqual(request.response_scopes, ['message-1', 'message-1:retry:nonce-saved-1']);
});
