import test from 'node:test';
import assert from 'node:assert/strict';
import { JobQueue, JobService } from '../../server/services/job-service.mjs';
import { computeDurationMs } from '../../shared/domain/request-duration.mjs';

function recoveryHarness({ batches = [], attempts = [], assistantResponses = [], operations = [], terminalJobs = [], turnReceipts = [], jobKind = 'generation', request = {}, jobStatus = 'running', createdAt = '2026-10-29T09:59:00.000Z', updatedAt = '2026-10-29T10:00:00.000Z', startedAt = null } = {}) {
  const state = {
    job: { id: 'job-1', owner_id: 'owner-1', kind: jobKind, status: jobStatus, request_json: JSON.stringify(request), created_at: createdAt, updated_at: updatedAt, error_json: null },
    batches: structuredClone(batches),
    attempts: structuredClone(attempts),
    assistantResponses: structuredClone(assistantResponses),
    operations: structuredClone(operations),
    terminalJobs: structuredClone(terminalJobs),
    turnReceipts: structuredClone(turnReceipts),
    events: []
  };
  state.startedAt = startedAt;
  const db = {
    async all(sql) {
      if (sql.includes('FROM provider_attempts WHERE status=\'running\'')) return state.attempts.filter((item) => item.status === 'running').map(({ id }) => ({ id }));
      if (sql.includes('FROM jobs WHERE status=\'running\' OR status=\'validating\'')) return state.job.status === 'running' || state.job.status === 'validating' ? [structuredClone(state.job)] : [];
      if (sql.includes('FROM jobs j') && sql.includes('assistant_operations o')) return state.terminalJobs.filter((job) => state.operations.some((item) => item.job_id === job.id && ['queued','running'].includes(item.status))).map(({ id, status }) => ({ id, status }));
      if (sql.includes('JOIN turn_receipts t ON t.job_id=j.id')) return state.terminalJobs.flatMap((job) => state.turnReceipts.filter((item) => item.job_id === job.id && item.status === 'queued').map((item) => ({ owner_id: item.owner_id, status: job.status, session_id: item.session_id, turn_id: item.turn_id })));
      throw new Error(`Unexpected all query: ${sql}`);
    },
    async get(sql, params) {
      if (sql.includes("FROM job_events WHERE job_id=? AND event_type='started'")) return state.startedAt ? { created_at: state.startedAt } : null;
      if (sql.includes('FROM provider_attempts WHERE job_id=')) {
        return state.attempts.filter((item) => item.job_id === params[0]).sort((a, b) => String(b.started_at).localeCompare(String(a.started_at)))[0] || null;
      }
      if (sql.includes('FROM job_batches') && sql.includes("status IN ('requesting','unknown')")) {
        return state.batches.find((item) => item.job_id === params[0] && (['requesting','unknown'].includes(item.status) || ['requesting','unknown'].includes(item.repair_status))) || null;
      }
      if (sql.includes('FROM job_batches') && sql.includes("status IN ('response_saved','result_saved')")) {
        return state.batches.find((item) => item.job_id === params[0] && ['response_saved','result_saved'].includes(item.status) && item.result_json != null) || null;
      }
      if(sql.includes('FROM assistant_responses'))return state.assistantResponses.filter((item)=>item.owner_id===params[0]&&item.session_id===params[1]&&item.assistant_turn_id===params[2]).sort((a,b)=>Number(b.round)-Number(a.round))[0]||null;
      throw new Error(`Unexpected get query: ${sql}`);
    },
    async run(sql, params) {
      if (sql.startsWith("UPDATE provider_attempts SET status='unknown'")) {
        const attempt = state.attempts.find((item) => item.id === params[1]);
        if (attempt) { attempt.status = 'unknown'; attempt.finished_at = params[0]; }
        return { changes: attempt ? 1 : 0 };
      }
      if (sql.startsWith('UPDATE jobs SET status=?')) {
        state.job.status = params[0];
        return { changes: 1 };
      }
      if (sql.startsWith('UPDATE assistant_operations SET status=?')) {
        const [status, receiptJson, errorJson, updatedAt, jobId] = params;
        const operations = state.operations.filter((item) => item.job_id === jobId && ['queued','running'].includes(item.status));
        for (const item of operations) { item.status = status; item.receipt_json = receiptJson; item.error_json = errorJson; item.updated_at = updatedAt; }
        return { changes: operations.length };
      }
      if (sql.includes('UPDATE turn_receipts SET status=?')) {
        const [status, , ownerId, sessionId, turnId] = params;
        const receipt = state.turnReceipts.find((item) => item.owner_id === ownerId && item.session_id === sessionId && item.turn_id === turnId && (!sql.includes("status='queued'") || item.status === 'queued'));
        if (receipt) { receipt.status = status; receipt.updated_at = params[1]; }
        return { changes: receipt ? 1 : 0 };
      }
      if (sql.includes("UPDATE turn_receipts SET status='interrupted_unknown'")) {
        const [, ownerId, sessionId, turnId] = params;
        const receipt = state.turnReceipts.find((item) => item.owner_id === ownerId && item.session_id === sessionId && item.turn_id === turnId && item.status === 'queued');
        if (receipt) { receipt.status = 'interrupted_unknown'; receipt.updated_at = params[0]; }
        return { changes: receipt ? 1 : 0 };
      }
      throw new Error(`Unexpected run query: ${sql}`);
    },
    async batch(statements) {
      const results=[];
      for(const statement of statements){
        const {sql,params=[]}=statement;
        if(sql.startsWith('UPDATE jobs SET status=?')){
          state.job.status=params[0];
          if(sql.includes('error_json=?'))state.job.error_json=params[1];
          state.job.updated_at=sql.includes('error_json=?')?params[2]:params[1];
          results.push({changes:1});
        }else if(sql.startsWith("UPDATE jobs SET status='running'")){
          const job=state.jobs?.find((item)=>item.id===params[1])||null;
          if(job)job.status='running';results.push({changes:job?1:0});
        }else if(sql.startsWith("UPDATE jobs SET status='ready'")){
          const job=state.jobs?.find((item)=>item.id===params[2])||null;
          if(job){job.status='ready';job.result_json=params[0];}results.push({changes:job?1:0});
        }else if(sql.startsWith('INSERT INTO job_events')){
          results.push({lastInsertRowid:1});
        }else if(sql.startsWith('UPDATE assistant_operations')){
          if(sql.includes("SET status='queued'")){
            const updated=state.operations.filter((item)=>item.job_id===params[1]&&item.tool_name!=='generate_character_cards'&&item.status==='running');
            for(const item of updated){item.status='queued';item.receipt_json=null;item.error_json=null;item.updated_at=params[0];}
            results.push({changes:updated.length});
          }else{
            const updated=state.operations.filter((item)=>item.job_id===params[4]&&item.tool_name==='generate_character_cards'&&['queued','running'].includes(item.status));
            for(const item of updated){item.status=params[0];item.receipt_json=params[1];item.error_json=params[2];item.updated_at=params[3];}
            results.push({changes:updated.length});
          }
        }else{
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

function executionHarness({ handler, usage = [], createdAt = new Date(Date.now() - 60_000).toISOString() }) {
  const job = {
    id: 'timed-job', owner_id: 'owner-1', kind: 'fixture', status: 'queued',
    request_json: '{}', cancel_requested: 0, created_at: createdAt, updated_at: createdAt,
    result_json: null, error_json: null,
  };
  const state = { job, events: [], usage };
  const db = {
    async get(sql, params) {
      if (sql.includes("FROM job_events WHERE job_id=? AND event_type='started'")) {
        return state.events.find((event) => event.job_id === params[0] && event.event_type === 'started') || null;
      }
      if (sql.includes('FROM jobs WHERE id=? AND owner_id=?')) return structuredClone(state.job);
      throw new Error(`Unexpected get query: ${sql}`);
    },
    async all(sql) {
      if (sql.includes("FROM jobs WHERE status='queued'")) return state.job.status === 'queued' ? [structuredClone(state.job)] : [];
      if (sql.includes('FROM usage_records WHERE job_id=')) return state.usage.map((item) => ({ usage_json: JSON.stringify(item) }));
      throw new Error(`Unexpected all query: ${sql}`);
    },
    async run(sql, params) {
      if (sql.startsWith('INSERT INTO job_events')) {
        state.events.push({ job_id: params[1], event_type: params[2], payload: JSON.parse(params[3]), created_at: params[4] });
        return { lastInsertRowid: state.events.length };
      }
      throw new Error(`Unexpected run query: ${sql}`);
    },
    async batch(statements) {
      const results = [];
      for (const { sql, params = [] } of statements) {
        if (sql.startsWith("UPDATE jobs SET status='running'")) {
          if (state.job.status !== 'queued') results.push({ changes: 0 });
          else { state.job.status = 'running'; state.job.updated_at = params[0]; results.push({ changes: 1 }); }
        } else if (sql.startsWith("UPDATE jobs SET status='ready'")) {
          state.job.status = 'ready'; state.job.result_json = params[0]; state.job.error_json = null; state.job.updated_at = params[1]; results.push({ changes: 1 });
        } else if (sql.startsWith('UPDATE jobs SET status=?')) {
          state.job.status = params[0]; state.job.error_json = params[1]; state.job.updated_at = params[2]; results.push({ changes: 1 });
        } else if (sql.startsWith('INSERT INTO job_events')) {
          const hardcodedType = sql.includes("VALUES(?,?,'ready',?,?)");
          state.events.push({
            job_id: params[1],
            event_type: hardcodedType ? 'ready' : params[2],
            payload: JSON.parse(params[hardcodedType ? 2 : 3]),
            created_at: params[hardcodedType ? 3 : 4],
          });
          results.push({ lastInsertRowid: state.events.length });
        } else if (sql.startsWith('UPDATE assistant_operations')) results.push({ changes: 0 });
        else throw new Error(`Unexpected batch query: ${sql}`);
      }
      return results;
    },
  };
  const jobs = new JobService(db);
  const queue = new JobQueue({ db, jobs, handlers: { fixture: handler }, concurrency: 1 });
  return { db, jobs, queue, state };
}

test('recovery does not replay an earlier saved batch while a later provider request is unresolved', async () => {
  const h = recoveryHarness({
    batches: [
      { job_id: 'job-1', batch_index: 0, status: 'result_saved', result_json: '{"content":"saved"}' },
      { job_id: 'job-1', batch_index: 1, status: 'requesting', result_json: null }
    ],
    attempts: [{ id: 'attempt-2', job_id: 'job-1', status: 'running', started_at: '2026-10-23T10:00:00.000Z' }]
  });

  await h.queue.recover();

  assert.equal(h.state.job.status, 'interrupted_unknown');
  assert.equal(h.state.attempts[0].status, 'unknown');
  assert.equal(h.state.events[0].payload.unresolved_provider_request, true);
  assert.equal(h.wakeCount(), 1);
});

test('recovery treats an unresolved field repair as unknown even when the original response is saved', async () => {
  const h = recoveryHarness({
    batches: [{ job_id: 'job-1', batch_index: 0, status: 'result_saved', result_json: '{"content":"saved"}', repair_status: 'requesting' }],
    attempts: [{ id: 'repair-attempt', job_id: 'job-1', status: 'running', started_at: '2026-10-23T10:00:00.000Z' }]
  });

  await h.queue.recover();

  assert.equal(h.state.job.status, 'interrupted_unknown');
  assert.equal(h.state.events[0].payload.result_saved, true);
  assert.equal(h.state.events[0].payload.unresolved_provider_request, true);
});

test('recovery persists execution and queue durations when a provider result becomes unknown', async () => {
  const startedAt = '2026-10-29T10:00:00.000Z';
  const createdAt = '2026-10-29T09:59:00.000Z';
  const h = recoveryHarness({
    jobStatus: 'validating', createdAt, updatedAt: '2026-10-29T10:00:05.000Z', startedAt,
    batches: [{ job_id: 'job-1', batch_index: 0, status: 'requesting', result_json: null }],
    attempts: [{ id: 'attempt-unknown', job_id: 'job-1', status: 'running', started_at: startedAt }],
  });

  await h.queue.recover();

  assert.equal(h.state.job.status, 'interrupted_unknown');
  const error = JSON.parse(h.state.job.error_json);
  assert.equal(error.code, 'provider_result_unknown');
  assert.equal(error.started_at, startedAt);
  assert.equal(error.duration_ms, computeDurationMs(startedAt, error.finished_at));
  assert.equal(error.queue_duration_ms, computeDurationMs(createdAt, startedAt));
});

test('recovery queues saved provider responses for local replay when no request is unresolved', async () => {
  const h = recoveryHarness({
    batches: [{ job_id: 'job-1', batch_index: 0, status: 'response_saved', result_json: '{"content":"saved"}' }],
    attempts: [{ id: 'attempt-1', job_id: 'job-1', status: 'succeeded', started_at: '2026-10-23T10:00:00.000Z' }]
  });

  await h.queue.recover();

  assert.equal(h.state.job.status, 'queued');
  assert.equal(h.state.events[0].payload.unresolved_provider_request, false);
});

test('recovery queues a saved chapter-preparation response for local normalization', async () => {
  const h = recoveryHarness({
    jobKind: 'chapter_preparation',
    batches: [{ job_id: 'job-1', batch_index: 0, status: 'response_saved', result_json: '{"content":"saved"}' }],
    attempts: [{ id: 'preparation-attempt-1', job_id: 'job-1', status: 'succeeded', started_at: '2026-10-23T10:00:00.000Z' }]
  });

  await h.queue.recover();

  assert.equal(h.state.job.status, 'queued');
  assert.equal(h.state.events[0].payload.result_saved, true);
  assert.equal(h.state.events[0].payload.unresolved_provider_request, false);
});

test('recovery requeues a saved story-assistant response and resets only interrupted read operations', async () => {
  const h=recoveryHarness({
    jobKind:'query',
    request:{story_id:'story-1',message_id:'turn-1',assistant_turn_id:'turn-1'},
    attempts:[{id:'assistant-attempt-1',job_id:'job-1',status:'succeeded',started_at:'2026-10-23T10:00:00.000Z'}],
    assistantResponses:[{owner_id:'owner-1',session_id:'story-1',assistant_turn_id:'turn-1',round:0,response_id:'response-0',provider_attempt_id:'assistant-attempt-1'}],
    operations:[
      {job_id:'job-1',tool_name:'inspect_story_state',status:'running',receipt_json:null,error_json:null},
      {job_id:'job-1',tool_name:'read_source_chapter',status:'completed',receipt_json:'{"text":"saved"}',error_json:null}
    ]
  });

  await h.queue.recover();

  assert.equal(h.state.job.status,'queued');
  assert.equal(h.state.operations[0].status,'queued','a response with an interrupted read may safely resume with its stable operation identity');
  assert.equal(h.state.operations[0].receipt_json,null);
  assert.equal(h.state.operations[1].status,'completed','completed operation receipts remain durable');
  assert.equal(h.state.operations[1].receipt_json,'{"text":"saved"}');
  assert.equal(h.state.events[0].payload.result_saved,true);
  assert.equal(h.state.events[0].payload.unresolved_provider_request,false);
});

test('recovery settles queued assistant operations whose owning job already reached a terminal state', async () => {
  const h = recoveryHarness({
    jobKind: 'query',
    request: { story_id: 'story-1', message_id: 'turn-1', assistant_turn_id: 'turn-1' },
    terminalJobs: [
      { id: 'failed-job', status: 'failed' },
      { id: 'ready-job', status: 'ready' },
      { id: 'cancelled-job', status: 'cancelled' },
      { id: 'unknown-job', status: 'interrupted_unknown' },
    ],
    operations: [
      { job_id: 'failed-job', tool_name: 'read_source_chapter', status: 'queued' },
      { job_id: 'failed-job', tool_name: 'inspect_story_state', status: 'running' },
      { job_id: 'ready-job', tool_name: 'propose_archive_change', status: 'queued' },
      { job_id: 'cancelled-job', tool_name: 'inspect_story_state', status: 'running' },
      { job_id: 'unknown-job', tool_name: 'read_source_chapter', status: 'queued' },
      { job_id: 'ready-job', tool_name: 'read_source_chapter', status: 'completed', receipt_json: '{"text":"saved"}' },
    ],
  });

  await h.queue.recover();

  assert.deepEqual(h.state.operations.map(({ job_id, status, error_json }) => ({ job_id, status, code: error_json ? JSON.parse(error_json).code : null })), [
    { job_id: 'failed-job', status: 'failed', code: 'assistant_job_failed' },
    { job_id: 'failed-job', status: 'failed', code: 'assistant_job_failed' },
    { job_id: 'ready-job', status: 'failed', code: 'assistant_operation_incomplete' },
    { job_id: 'cancelled-job', status: 'cancelled', code: 'cancelled' },
    { job_id: 'unknown-job', status: 'unknown', code: 'provider_result_unknown' },
    { job_id: 'ready-job', status: 'completed', code: null },
  ]);
});

test('recovery settles queued story-turn receipts whose owning job already reached a terminal state', async () => {
  const h = recoveryHarness({
    terminalJobs: [
      { id: 'failed-turn', status: 'failed' },
      { id: 'unknown-turn', status: 'interrupted_unknown' },
      { id: 'ready-turn', status: 'ready' },
    ],
    turnReceipts: [
      { owner_id: 'owner-1', session_id: 'story-1', turn_id: 'turn-failed', job_id: 'failed-turn', status: 'queued' },
      { owner_id: 'owner-1', session_id: 'story-1', turn_id: 'turn-unknown', job_id: 'unknown-turn', status: 'queued' },
      { owner_id: 'owner-1', session_id: 'story-1', turn_id: 'turn-ready', job_id: 'ready-turn', status: 'queued' },
      { owner_id: 'owner-1', session_id: 'story-1', turn_id: 'turn-committed', job_id: 'failed-turn', status: 'committed' },
    ],
  });

  await h.queue.recover();

  assert.deepEqual(h.state.turnReceipts.map(({ turn_id, status }) => ({ turn_id, status })), [
    { turn_id: 'turn-failed', status: 'failed' },
    { turn_id: 'turn-unknown', status: 'interrupted_unknown' },
    { turn_id: 'turn-ready', status: 'committed' },
    { turn_id: 'turn-committed', status: 'committed' },
  ]);
});

test('a failed query job closes every unfinished assistant tool receipt', async () => {
  const state = {
    job: { id: 'query-job', owner_id: 'owner-1', kind: 'query', status: 'queued', request_json: '{}', cancel_requested: 0 },
    operations: [
      { job_id: 'query-job', tool_name: 'read_source_chapter', status: 'queued' },
      { job_id: 'query-job', tool_name: 'inspect_story_state', status: 'running' },
      { job_id: 'query-job', tool_name: 'search_source', status: 'completed', receipt_json: '{"matches":[]}' },
    ],
  };
  const db = {
    async all(sql) {
      if (sql.includes("FROM jobs WHERE status='queued'")) return state.job.status === 'queued' ? [structuredClone(state.job)] : [];
      if (sql.includes('FROM usage_records WHERE job_id=')) return [];
      throw new Error(`Unexpected all query: ${sql}`);
    },
    async batch(statements) {
      const results = [];
      for (const { sql, params = [] } of statements) {
        if (sql.startsWith("UPDATE jobs SET status='running'")) { state.job.status = 'running'; results.push({ changes: 1 }); }
        else if (sql.startsWith('UPDATE jobs SET status=?')) { state.job.status = params[0]; state.job.error_json = params[1]; results.push({ changes: 1 }); }
        else if (sql.startsWith('INSERT INTO job_events')) results.push({ lastInsertRowid: 1 });
        else if (sql.startsWith('UPDATE assistant_operations')) {
          const [status, receiptJson, errorJson, updatedAt, jobId] = params;
          const pending = state.operations.filter((item) => item.job_id === jobId && ['queued','running'].includes(item.status));
          for (const item of pending) { item.status = status; item.receipt_json = receiptJson; item.error_json = errorJson; item.updated_at = updatedAt; }
          results.push({ changes: pending.length });
        } else throw new Error(`Unexpected batch query: ${sql}`);
      }
      return results;
    },
  };
  const jobs = {
    async event() {},
    async get() { return structuredClone(state.job); },
    emit() {},
  };
  const failure = Object.assign(new Error('structured assistant response failed'), { code: 'story_assistant_response_invalid', status: 422 });
  const queue = new JobQueue({ db, jobs, handlers: { query: async () => { throw failure; } }, concurrency: 1 });
  queue.wake();
  for (let attempt = 0; attempt < 100 && state.job.status !== 'failed'; attempt += 1) await new Promise((resolve) => setTimeout(resolve, 5));

  assert.equal(state.job.status, 'failed');
  assert.deepEqual(state.operations.map(({ status }) => status), ['failed','failed','completed']);
  assert.ok(state.operations.slice(0, 2).every((item) => JSON.parse(item.error_json).code === 'story_assistant_response_invalid'));
});

test('jobs.get reads total wall time and queue time from a successful result', async () => {
  const createdAt = new Date(Date.now() - 60_000).toISOString();
  let handlerStartedAt;
  const h = executionHarness({ createdAt, handler: async (job) => { handlerStartedAt = job.updated_at; return { ok: true }; } });
  h.queue.wake();
  for (let attempt = 0; attempt < 100 && h.state.job.status !== 'ready'; attempt += 1) await new Promise((resolve) => setTimeout(resolve, 5));

  const job = await h.jobs.get('owner-1', 'timed-job');
  assert.equal(job.status, 'ready', JSON.stringify(job.error));
  assert.equal(job.result.ok, true);
  assert.equal(typeof job.result.started_at, 'string');
  assert.equal(job.result.finished_at, job.updated_at);
  assert.equal(job.result.started_at, handlerStartedAt);
  assert.equal(job.result.duration_ms, computeDurationMs(job.result.started_at, job.result.finished_at));
  assert.equal(job.result.queue_duration_ms, computeDurationMs(createdAt, job.result.started_at));
  assert.ok(job.result.queue_duration_ms > 20_000);
  assert.ok(job.result.duration_ms < job.result.queue_duration_ms);
});

test('jobs.get reads execution timing and aggregated provider calls from unknown failures', async () => {
  const failure = Object.assign(new Error('provider outcome is unknown'), {
    code: 'provider_result_unknown', details: { retryable: true },
  });
  const h = executionHarness({
    handler: async () => { throw failure; },
    usage: [
      { provider: 'p', model: 'm', input_tokens: 10, output_tokens: 2, total_tokens: 12, duration_ms: 17 },
      { provider: 'p', model: 'm', input_tokens: 20, output_tokens: 3, total_tokens: 23, provider_duration_ms: 29 },
    ],
  });
  h.queue.wake();
  for (let attempt = 0; attempt < 100 && h.state.job.status !== 'interrupted_unknown'; attempt += 1) await new Promise((resolve) => setTimeout(resolve, 5));

  const job = await h.jobs.get('owner-1', 'timed-job');
  assert.equal(job.status, 'interrupted_unknown');
  assert.equal(job.error.code, 'provider_result_unknown');
  assert.equal(typeof job.error.started_at, 'string');
  assert.equal(typeof job.error.finished_at, 'string');
  assert.equal(job.error.duration_ms, computeDurationMs(job.error.started_at, job.error.finished_at));
  assert.equal(job.error.usage.provider_duration_ms, 46);
  assert.equal(job.error.usage.call_count, 2);
  assert.notEqual(job.error.duration_ms, job.error.usage.provider_duration_ms);
});

test('jobs.get reads execution timing from failed and running-cancelled jobs', async () => {
  const failed = executionHarness({
    handler: async () => { throw Object.assign(new Error('fixture failure'), { code: 'fixture_failure' }); },
  });
  failed.queue.wake();
  for (let attempt = 0; attempt < 100 && failed.state.job.status !== 'failed'; attempt += 1) await new Promise((resolve) => setTimeout(resolve, 5));
  const failedJob = await failed.jobs.get('owner-1', 'timed-job');
  assert.equal(failedJob.status, 'failed');
  assert.equal(failedJob.error.code, 'fixture_failure');
  assert.equal(typeof failedJob.error.started_at, 'string');
  assert.equal(typeof failedJob.error.finished_at, 'string');
  assert.equal(failedJob.error.duration_ms, computeDurationMs(failedJob.error.started_at, failedJob.error.finished_at));

  let cancelled;
  cancelled = executionHarness({
    handler: async () => { cancelled.state.job.cancel_requested = 1; return { ok: true }; },
  });
  cancelled.queue.wake();
  for (let attempt = 0; attempt < 100 && cancelled.state.job.status !== 'cancelled'; attempt += 1) await new Promise((resolve) => setTimeout(resolve, 5));
  const cancelledJob = await cancelled.jobs.get('owner-1', 'timed-job');
  assert.equal(cancelledJob.status, 'cancelled');
  assert.equal(cancelledJob.error.code, 'cancelled');
  assert.equal(typeof cancelledJob.error.started_at, 'string');
  assert.equal(typeof cancelledJob.error.finished_at, 'string');
  assert.equal(cancelledJob.error.duration_ms, computeDurationMs(cancelledJob.error.started_at, cancelledJob.error.finished_at));
});

test('cancelling a queued query job marks all unfinished assistant operations cancelled', async () => {
  const state = {
    job: { id: 'query-cancel', owner_id: 'owner-1', kind: 'story_turn', status: 'queued', request_json: JSON.stringify({ session_id: 'story-1', turn_id: 'turn-1' }), cancel_requested: 0, created_at: new Date(Date.now() - 60_000).toISOString(), updated_at: new Date(Date.now() - 60_000).toISOString() },
    operations: [
      { job_id: 'query-cancel', tool_name: 'read_source_chapter', status: 'queued' },
      { job_id: 'query-cancel', tool_name: 'inspect_story_state', status: 'running' },
      { job_id: 'query-cancel', tool_name: 'search_source', status: 'completed' },
    ],
    turnReceipt: { owner_id: 'owner-1', session_id: 'story-1', turn_id: 'turn-1', status: 'queued' },
  };
  const db = {
    async get() { return structuredClone(state.job); },
    async batch(statements) {
      const results = [];
      for (const { sql, params = [] } of statements) {
        if (sql.startsWith("UPDATE jobs SET status='cancelled'")) { state.job.status = 'cancelled'; state.job.cancel_requested = 1; state.job.error_json = params[0]; state.job.updated_at = params[1]; results.push({ changes: 1 }); }
        else if (sql.startsWith("UPDATE assistant_operations SET status='cancelled'")) {
          const [receiptJson, errorJson] = params;
          const pending = state.operations.filter((item) => item.job_id === params[3] && ['queued','running'].includes(item.status));
          for (const item of pending) { item.status = 'cancelled'; item.receipt_json = receiptJson; item.error_json = errorJson; }
          results.push({ changes: pending.length });
        } else if (sql.startsWith("UPDATE turn_receipts SET status='cancelled'")) {
          state.turnReceipt.status = 'cancelled';
          results.push({ changes: 1 });
        } else throw new Error(`Unexpected batch query: ${sql}`);
      }
      return results;
    },
    async run() { return { lastInsertRowid: 1 }; },
  };
  const jobs = new JobService(db);
  const cancelled = await jobs.requestCancel('owner-1', 'query-cancel');

  assert.deepEqual(state.operations.map(({ status }) => status), ['cancelled','cancelled','completed']);
  assert.equal(state.turnReceipt.status, 'cancelled');
  assert.equal(cancelled.error.started_at, null);
  assert.equal(cancelled.error.finished_at, state.job.updated_at);
  assert.equal(cancelled.error.duration_ms, null);
  assert.equal(typeof cancelled.error.queue_duration_ms, 'number');
});

test('queue wake during an empty pump pass is remembered and starts newly queued work', async () => {
  let signalFirstSelect;
  let releaseFirstSelect;
  const firstSelectStarted = new Promise((resolve) => { signalFirstSelect = resolve; });
  const firstSelectGate = new Promise((resolve) => { releaseFirstSelect = resolve; });
  let firstSelect = true;
  const state = { jobs: [] };
  const db = {
    async all(sql) {
      if (!sql.includes("FROM jobs WHERE status='queued'")) throw new Error(`Unexpected all query: ${sql}`);
      if (firstSelect) {
        firstSelect = false;
        signalFirstSelect();
        await firstSelectGate;
        return [];
      }
      return state.jobs.filter((job) => job.status === 'queued').map((job) => structuredClone(job));
    },
    async run(sql, params) {
      if (!sql.startsWith("UPDATE jobs SET status='running'")) throw new Error(`Unexpected run query: ${sql}`);
      const job = state.jobs.find((item) => item.id === params[1]);
      if (!job || job.status !== 'queued') return { changes: 0 };
      job.status = 'running';
      return { changes: 1 };
    },
    async batch(statements) {
      const results=[];
      for(const statement of statements){
        const {sql,params=[]}=statement;
        if(sql.startsWith("UPDATE jobs SET status='running'")){
          const job=state.jobs.find((item)=>item.id===params[1]);
          if(job?.status==='queued')job.status='running';
          results.push({changes:job?.status==='running'?1:0});
        }else if(sql.startsWith("UPDATE jobs SET status='ready'")){
          const job=state.jobs.find((item)=>item.id===params[2]);
          if(job){job.status='ready';job.result_json=params[0];}
          results.push({changes:job?1:0});
        }else if(sql.startsWith('INSERT INTO job_events'))results.push({lastInsertRowid:1});
        else if(sql.startsWith('UPDATE assistant_operations'))results.push({changes:0});
        else throw new Error(`Unexpected batch query: ${sql}`);
      }
      return results;
    }
  };
  const jobs = {
    async event() {},
    async get(_ownerId, id) { return state.jobs.find((job) => job.id === id); },
    emit() {}
  };
  const queue = new JobQueue({ db, jobs, handlers: { fixture: async () => ({ ok: true }) }, concurrency: 1 });

  queue.wake();
  await firstSelectStarted;
  state.jobs.push({ id: 'job-queued-during-pump', owner_id: 'owner-1', kind: 'fixture', status: 'queued', request_json: '{}', cancel_requested: 0 });
  queue.wake();
  releaseFirstSelect();

  for (let attempt = 0; attempt < 100 && state.jobs[0].status !== 'ready'; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.equal(state.jobs[0].status, 'ready');
  const result = JSON.parse(state.jobs[0].result_json);
  assert.equal(result.ok, true);
  assert.equal(typeof result.started_at, 'string');
  assert.equal(typeof result.finished_at, 'string');
  assert.equal(typeof result.duration_ms, 'number');
});

test('background auto compression uses one extra slot without blocking normal story jobs', async () => {
  const rows=[
    {id:'auto-compress',owner_id:'owner-1',kind:'fixture',status:'queued',request_json:JSON.stringify({background_auto:true,session_id:'story-1'}),cancel_requested:0,created_at:'2026-10-29T10:00:00.000Z',updated_at:'2026-10-29T10:00:00.000Z'},
    {id:'story-normal-1',owner_id:'owner-1',kind:'fixture',status:'queued',request_json:JSON.stringify({session_id:'story-1'}),cancel_requested:0,created_at:'2026-10-29T10:00:01.000Z',updated_at:'2026-10-29T10:00:01.000Z'},
    {id:'story-normal-2',owner_id:'owner-1',kind:'fixture',status:'queued',request_json:JSON.stringify({session_id:'story-1'}),cancel_requested:0,created_at:'2026-10-29T10:00:02.000Z',updated_at:'2026-10-29T10:00:02.000Z'},
  ];
  const state={jobs:rows,events:[]};
  const db={
    async all(sql){
      if(sql.includes("FROM jobs WHERE status='queued'"))return state.jobs.filter((job)=>job.status==='queued').sort((a,b)=>a.created_at.localeCompare(b.created_at)).map((job)=>structuredClone(job));
      if(sql.includes('FROM usage_records WHERE job_id='))return [];
      throw new Error(`Unexpected all query: ${sql}`);
    },
    async get(sql){if(sql.includes("FROM job_events WHERE job_id=? AND event_type='started'"))return null;throw new Error(`Unexpected get query: ${sql}`);},
    async batch(statements){
      const results=[];
      for(const {sql,params=[]} of statements){
        if(sql.startsWith("UPDATE jobs SET status='running'")){
          const job=state.jobs.find((item)=>item.id===params[1]);
          if(job?.status==='queued'){job.status='running';job.updated_at=params[0];results.push({changes:1});}
          else results.push({changes:0});
        }else if(sql.startsWith("UPDATE jobs SET status='ready'")){
          const job=state.jobs.find((item)=>item.id===params[2]);
          if(job){job.status='ready';job.result_json=params[0];job.updated_at=params[1];}
          results.push({changes:job?1:0});
        }else if(sql.startsWith('INSERT INTO job_events'))results.push({lastInsertRowid:state.events.length+1});
        else if(sql.startsWith('UPDATE assistant_operations'))results.push({changes:0});
        else throw new Error(`Unexpected batch query: ${sql}`);
      }
      return results;
    }
  };
  const jobs={
    async event(_ownerId,jobId,type,payload){state.events.push({jobId,type,payload});},
    async get(_ownerId,id){return state.jobs.find((job)=>job.id===id);},
    emit(){}
  };
  const started=[];
  const gates=new Map(state.jobs.map((job)=>{
    let resolveStarted,release;
    const startedSignal=new Promise((resolve)=>{resolveStarted=resolve;});
    const gate=new Promise((resolve)=>{release=resolve;});
    return [job.id,{startedSignal,resolveStarted,gate,release}];
  }));
  const queue=new JobQueue({db,jobs,handlers:{fixture:async(job)=>{started.push(job.id);gates.get(job.id).resolveStarted();await gates.get(job.id).gate;return {id:job.id};}},concurrency:1});
  const waitFor=async(predicate)=>{
    for(let attempt=0;attempt<200;attempt+=1){if(predicate())return;await new Promise((resolve)=>setTimeout(resolve,5));}
    throw new Error(`scheduler did not reach expected state; started: ${started.join(',')}`);
  };

  queue.wake();
  await Promise.all([gates.get('auto-compress').startedSignal,gates.get('story-normal-1').startedSignal]);
  await new Promise((resolve)=>setTimeout(resolve,15));
  assert.deepEqual(new Set(started),new Set(['auto-compress','story-normal-1']));
  assert.equal(gates.get('story-normal-2').resolveStarted instanceof Function,true,'the second same-story normal job remains queued while the first holds the normal story lock');

  gates.get('story-normal-1').release();
  await gates.get('story-normal-2').startedSignal;
  assert.ok(started.includes('story-normal-2'),'a running background compression does not consume the only normal slot');
  gates.get('story-normal-2').release();
  gates.get('auto-compress').release();
  await waitFor(()=>state.jobs.every((job)=>job.status==='ready'));
  assert.equal(state.jobs.find((job)=>job.id==='auto-compress').status,'ready');
  assert.equal(state.jobs.find((job)=>job.id==='story-normal-1').status,'ready');
  assert.equal(state.jobs.find((job)=>job.id==='story-normal-2').status,'ready');
});
