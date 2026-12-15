import { EventEmitter } from 'node:events';
import { randomUUID, createHash } from 'node:crypto';
import { HttpError } from '../http/errors.mjs';
import { mergeProviderUsage } from './token-usage.mjs';
import { computeDurationMs } from '../../shared/domain/request-duration.mjs';

const now = () => new Date().toISOString();
const requestHash = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

function durationMetadata(job, startedAt, finishedAt) {
  const hasStarted = startedAt != null && startedAt !== '';
  const queueEnd = hasStarted ? startedAt : finishedAt;
  return {
    started_at: hasStarted ? startedAt : null,
    finished_at: finishedAt ?? null,
    duration_ms: hasStarted && finishedAt != null ? computeDurationMs(startedAt, finishedAt) : null,
    queue_duration_ms: computeDurationMs(job?.created_at, queueEnd)
  };
}

function resultWithDuration(result, metadata) {
  if (result && typeof result === 'object' && !Array.isArray(result)) return { ...result, ...metadata };
  return { value: result, ...metadata };
}

export class JobService extends EventEmitter {
  constructor(db) { super(); this.db = db; }

  async enqueue(ownerId, kind, scope, key, request, relatedStatements = null) {
    const hash = requestHash(request);
    const id = randomUUID();
    const stamp = now();
    const insert = {sql:`INSERT OR IGNORE INTO jobs(id,owner_id,kind,status,idempotency_scope,idempotency_key,request_hash,request_json,created_at,updated_at)
      VALUES(?,?,?,'queued',?,?,?,?,?,?)`,params:[id,ownerId,kind,scope,key,hash,JSON.stringify(request),stamp,stamp]};
    await this.db.batch([insert,...(typeof relatedStatements==='function'?relatedStatements({id,hash,stamp}):[])]);
    const job = await this.db.get('SELECT * FROM jobs WHERE owner_id=? AND idempotency_scope=? AND idempotency_key=?', [ownerId,scope,key]);
    if (!job || job.request_hash !== hash) throw new HttpError(409, 'idempotency_conflict', '同一任务标识已用于不同请求。');
    if (job.id === id) await this.event(ownerId, id, 'queued', { status: 'queued' });
    return job;
  }

  async event(ownerId, jobId, type, payload) {
    const event = { event_id: 0, job_id: jobId, event_type: type, payload, created_at: now() };
    const result = await this.db.run('INSERT INTO job_events(owner_id,job_id,event_type,payload_json,created_at) VALUES(?,?,?,?,?)', [ownerId,jobId,type,JSON.stringify(payload),event.created_at]);
    event.event_id = result.lastInsertRowid;
    this.emit('event', { owner_id: ownerId, ...event });
    return event;
  }

  async get(ownerId, id) {
    const row = await this.db.get('SELECT * FROM jobs WHERE id=? AND owner_id=?', [id,ownerId]);
    if (!row) throw new HttpError(404, 'job_not_found', '任务不存在。');
    return { ...row, request: JSON.parse(row.request_json), result: row.result_json ? JSON.parse(row.result_json) : null, error: row.error_json ? JSON.parse(row.error_json) : null };
  }

  async getEvents(ownerId, after = 0, limit = 500) {
    const oldest = await this.db.get('SELECT MIN(event_id) AS id FROM job_events WHERE owner_id=?', [ownerId]);
    const first = oldest?.id == null ? null : Number(oldest.id);
    if (first != null && after > 0 && after < first - 1) return { reset: true, events: [] };
    const events = await this.db.all('SELECT event_id,job_id,event_type,payload_json,created_at FROM job_events WHERE owner_id=? AND event_id>? ORDER BY event_id LIMIT ?', [ownerId,after,Math.max(1,Math.min(1000,limit))]);
    return { reset: false, events: events.map((event) => ({ ...event, payload: JSON.parse(event.payload_json) })) };
  }

  async requestCancel(ownerId, id) {
    const job = await this.get(ownerId,id);
    if (['committed','ready','failed','cancelled','interrupted_unknown'].includes(job.status)) return job;
    if (job.status === 'queued') {
      const stamp=now();
      const cancellationError = {
        code: 'cancelled',
        message: '任务已取消。',
        ...durationMetadata(job, null, stamp)
      };
      await this.db.batch([
        {sql:"UPDATE jobs SET status='cancelled',cancel_requested=1,error_json=?,updated_at=? WHERE id=? AND owner_id=? AND status='queued'",params:[JSON.stringify(cancellationError),stamp,id,ownerId]},
        {sql:`UPDATE assistant_operations SET status='cancelled',receipt_json=?,error_json=?,updated_at=?
          WHERE job_id=? AND status IN ('queued','running')
          AND EXISTS (SELECT 1 FROM jobs WHERE id=? AND owner_id=? AND status='cancelled')`,
          params:[JSON.stringify({job_id:id,status:'cancelled'}),JSON.stringify({code:'cancelled',message:'任务已取消。'}),stamp,id,id,ownerId]},
        ...(job.kind === 'story_turn' && job.request.session_id && job.request.turn_id ? [{sql:`UPDATE turn_receipts SET status='cancelled',updated_at=?
          WHERE owner_id=? AND session_id=? AND turn_id=? AND status='queued'
          AND EXISTS (SELECT 1 FROM jobs WHERE id=? AND owner_id=? AND status='cancelled')`,
          params:[stamp,ownerId,job.request.session_id,job.request.turn_id,id,ownerId]}] : [])
      ]);
      await this.event(ownerId,id,'cancelled',{ status:'cancelled', error:cancellationError });
    } else {
      await this.db.run('UPDATE jobs SET cancel_requested=1,updated_at=? WHERE id=? AND owner_id=?', [now(),id,ownerId]);
      await this.event(ownerId,id,'cancellation_requested',{ status:job.status });
    }
    return this.get(ownerId,id);
  }

  async retry(ownerId, id, acknowledgeDuplicateCharge = false, options = {}) {
    const job = await this.get(ownerId,id);
    if (job.kind === 'chapter_preparation') throw new HttpError(410, 'chapter_preparation_retired', '旧章节任务不能重试。');
    const cancelled = options.allowCancelled && job.status === 'cancelled';
    const canRetry = ['failed','interrupted_unknown','unknown'].includes(job.status)
      || cancelled
      || (job.kind === 'generation' && job.status === 'ready' && job.result?.status === 'partial');
    if (!canRetry) throw new HttpError(409, 'job_not_retryable', '当前任务状态不能重试。');
    const attemptCount = cancelled
      ? Number((await this.db.get('SELECT COUNT(*) AS count FROM provider_attempts WHERE job_id=?', [id]))?.count || 0)
      : 0;
    const unknownAttempt = await this.db.get("SELECT id FROM provider_attempts WHERE job_id=? AND status IN ('running','unknown') LIMIT 1", [id]);
    const failedBatches = [
      ...(Array.isArray(job.result?.failed_batches) ? job.result.failed_batches : []),
      ...(Array.isArray(job.result?.coverage?.failed_batches) ? job.result.coverage.failed_batches : [])
    ];
    const unknownBatch = failedBatches.some((batch) => batch?.status === 'unknown' || batch?.code === 'provider_result_unknown')
      || ['provider_result_unknown','interrupted_unknown','unknown'].includes(job.error?.code);
    const duplicateChargeRisk = (cancelled && attemptCount > 0)
      || ['interrupted_unknown','unknown'].includes(job.status)
      || Boolean(unknownAttempt)
      || unknownBatch
      || job.error?.diagnostics?.some((item) => item.code === 'provider_result_unknown' || item.status === 'unknown');
    if (duplicateChargeRisk && !acknowledgeDuplicateCharge) throw new HttpError(409, 'duplicate_charge_ack_required', '上游请求可能已计费；重试可能再次计费，请先确认。');
    return this.enqueue(ownerId,job.kind,job.idempotency_scope,`${job.idempotency_key}:retry:${options.retryKey||randomUUID()}`,{ ...job.request, ...(options.requestPatch||{}), retry_of: job.id, explicit_retry: true },options.relatedStatements||null);
  }
}

export class JobQueue {
  constructor({ db, jobs, handlers, concurrency = 2 }) {
    this.db = db;
    this.jobs = jobs;
    this.handlers = handlers;
    this.concurrency = Math.max(1,Math.min(4,concurrency));
    this.running = new Set();
    this.storyLocks = new Set();
    this.autoRunningCount = 0;
    this.active = false;
    this.wakeRequested = false;
  }

  async recover() {
    const attempts = await this.db.all("SELECT id FROM provider_attempts WHERE status='running'");
    for (const attempt of attempts) await this.db.run("UPDATE provider_attempts SET status='unknown',finished_at=? WHERE id=?", [now(),attempt.id]);
    const running = await this.db.all("SELECT * FROM jobs WHERE status='running' OR status='validating'");
    for (const job of running) {
      let request={};
      try{request=JSON.parse(job.request_json||'{}');}catch{}
      const attempt = await this.db.get('SELECT id,status FROM provider_attempts WHERE job_id=? ORDER BY started_at DESC LIMIT 1', [job.id]);
      const isStoryAssistant=job.kind==='query'&&Boolean(request.story_id&&request.message_id);
      const unresolved = ['generation','story_turn'].includes(job.kind)
        ? await this.db.get("SELECT id FROM job_batches WHERE job_id=? AND (status IN ('requesting','unknown') OR repair_status IN ('requesting','unknown')) LIMIT 1", [job.id])
        : null;
      const savedBatch = ['story_turn','generation','chapter_preparation','story_memory_compression'].includes(job.kind)
        ? await this.db.get("SELECT id FROM job_batches WHERE job_id=? AND status IN ('response_saved','result_saved') AND result_json IS NOT NULL LIMIT 1",[job.id])
        : null;
      let savedAssistant = null;
      if (isStoryAssistant) {
        const responseScopes = [...new Set((Array.isArray(request.response_scopes) && request.response_scopes.length
          ? request.response_scopes
          : [request.assistant_turn_id || request.message_id])
          .map((scope) => String(scope || '').trim()).filter(Boolean))];
        const savedResponses = [];
        for (const scope of responseScopes) {
          const response = await this.db.get('SELECT response_id,provider_attempt_id,round,assistant_turn_id,created_at FROM assistant_responses WHERE owner_id=? AND session_id=? AND assistant_turn_id=? ORDER BY round DESC,created_at DESC LIMIT 1', [job.owner_id,request.story_id,scope]);
          if (response) savedResponses.push({ ...response, assistant_turn_id: response.assistant_turn_id || scope });
        }
        const scopeRank = (response) => responseScopes.indexOf(response.assistant_turn_id);
        savedResponses.sort((left, right) => {
          const leftMatchesAttempt = left.provider_attempt_id === attempt?.id ? 1 : 0;
          const rightMatchesAttempt = right.provider_attempt_id === attempt?.id ? 1 : 0;
          if (leftMatchesAttempt !== rightMatchesAttempt) return rightMatchesAttempt - leftMatchesAttempt;
          if (scopeRank(left) !== scopeRank(right)) return scopeRank(right) - scopeRank(left);
          if (Number(left.round) !== Number(right.round)) return Number(right.round) - Number(left.round);
          return String(right.created_at || '').localeCompare(String(left.created_at || ''));
        });
        savedAssistant = savedResponses[0] || null;
      }
      const saved=Boolean(savedBatch||savedAssistant);
      const unresolvedAttempt=['running','unknown'].includes(attempt?.status)&&!(savedAssistant?.provider_attempt_id&&savedAssistant.provider_attempt_id===attempt.id);
      const status = unresolved || unresolvedAttempt ? 'interrupted_unknown' : saved ? 'queued' : attempt ? 'interrupted_unknown' : 'queued';
      const stamp=now();
      const startedEvent = typeof this.db.get === 'function'
        ? await this.db.get("SELECT created_at FROM job_events WHERE job_id=? AND event_type='started' ORDER BY event_id LIMIT 1", [job.id])
        : null;
      const startedAt = job.status === 'running' ? job.updated_at : startedEvent?.created_at ?? null;
      const recoveryError = status === 'interrupted_unknown' ? {
        code: 'provider_result_unknown',
        message: '进程重启后无法确认上游任务是否完成。',
        retryable: false,
        diagnostics: [{ code: 'provider_result_unknown' }],
        ...durationMetadata(job, startedAt, stamp)
      } : null;
      const operationStatus=status==='interrupted_unknown'?'unknown':status;
      await this.db.batch([
        recoveryError
          ? {sql:'UPDATE jobs SET status=?,error_json=?,updated_at=? WHERE id=?',params:[status,JSON.stringify(recoveryError),stamp,job.id]}
          : {sql:'UPDATE jobs SET status=?,updated_at=? WHERE id=?',params:[status,stamp,job.id]},
        {sql:`UPDATE assistant_operations SET status=?,receipt_json=?,error_json=?,updated_at=?
          WHERE job_id=? AND tool_name='generate_character_cards' AND status IN ('queued','running')`,
          params:[operationStatus,status==='interrupted_unknown'?JSON.stringify({job_id:job.id,status}):null,status==='interrupted_unknown'?JSON.stringify({code:'provider_result_unknown',message:'进程重启后无法确认上游任务是否完成。'}):null,stamp,job.id]},
        ...(isStoryAssistant&&savedAssistant&&status==='queued'?[{sql:`UPDATE assistant_operations SET status='queued',receipt_json=NULL,error_json=NULL,updated_at=?
          WHERE job_id=? AND tool_name<>'generate_character_cards' AND status='running'`,params:[stamp,job.id]}]:[])
      ]);
      if (job.kind === 'story_turn' && request.turn_id && status === 'interrupted_unknown') {
        await this.db.run(`UPDATE turn_receipts SET status='interrupted_unknown',updated_at=?
          WHERE owner_id=? AND session_id=? AND turn_id=? AND status='queued'`, [stamp,job.owner_id,request.session_id,request.turn_id]);
      }
      await this.jobs.event(job.owner_id,job.id,status,{ status, reason:'process_restart', result_saved:saved, unresolved_provider_request:Boolean(unresolved||unresolvedAttempt) });
    }
    const terminalJobs = await this.db.all(`SELECT j.id,j.status FROM jobs j
      WHERE j.status IN ('ready','committed','failed','cancelled','interrupted_unknown','unknown')
        AND EXISTS (SELECT 1 FROM assistant_operations o WHERE o.job_id=j.id AND o.status IN ('queued','running'))`);
    for (const job of terminalJobs) {
      const status = job.status === 'cancelled' ? 'cancelled'
        : ['interrupted_unknown','unknown'].includes(job.status) ? 'unknown' : 'failed';
      const code = status === 'cancelled' ? 'cancelled'
        : status === 'unknown' ? 'provider_result_unknown'
        : ['ready','committed'].includes(job.status) ? 'assistant_operation_incomplete' : 'assistant_job_failed';
      const message = status === 'cancelled' ? '任务已取消，未完成的助手操作没有执行。'
        : status === 'unknown' ? '任务结果未知，未完成的助手操作需要先核对原任务。'
        : ['ready','committed'].includes(job.status) ? '任务已结束，但此助手操作没有完成回执。'
        : '所属任务已失败，未完成的助手操作没有执行。';
      const stamp = now();
      await this.db.run(`UPDATE assistant_operations SET status=?,receipt_json=?,error_json=?,updated_at=?
        WHERE job_id=? AND status IN ('queued','running')`, [
        status,
        JSON.stringify({ job_id: job.id, status }),
        JSON.stringify({ code, message }),
        stamp,
        job.id
      ]);
    }
    const pendingTurnReceipts = await this.db.all(`SELECT j.owner_id,j.status,t.session_id,t.turn_id FROM jobs j
      JOIN turn_receipts t ON t.job_id=j.id AND t.owner_id=j.owner_id
      WHERE j.kind='story_turn' AND j.status IN ('ready','committed','failed','cancelled','interrupted_unknown','unknown') AND t.status='queued'`);
    for (const receipt of pendingTurnReceipts) {
      const status = ['ready','committed'].includes(receipt.status) ? 'committed'
        : ['interrupted_unknown','unknown'].includes(receipt.status) ? 'interrupted_unknown'
        : receipt.status;
      await this.db.run(`UPDATE turn_receipts SET status=?,updated_at=?
        WHERE owner_id=? AND session_id=? AND turn_id=? AND status='queued'`, [status,now(),receipt.owner_id,receipt.session_id,receipt.turn_id]);
    }
    this.wake();
  }

  wake() {
    this.wakeRequested = true;
    if (this.active) return;
    this.active = true;
    queueMicrotask(async () => {
      try {
        do {
          this.wakeRequested = false;
          await this.#pump();
        } while (this.wakeRequested);
      } catch {}
      this.active = false;
      if (this.wakeRequested) this.wake();
    });
  }

  async #next({ backgroundAuto = null } = {}) {
    const queued = await this.db.all("SELECT * FROM jobs WHERE status='queued' ORDER BY created_at LIMIT 100");
    for (const job of queued) {
      const request = JSON.parse(job.request_json);
      const isAuto = Boolean(request.background_auto);
      if (backgroundAuto === false && isAuto || backgroundAuto === true && !isAuto) continue;
      if (isAuto && this.autoRunningCount >= 1) continue;
      const isQuery = job.kind === 'query';
      const isGeneration = job.kind === 'generation';
      const lock = isAuto ? `auto_compress:${request.session_id}`
        : isGeneration ? `generation:${request.session_id}`
        : ((request.session_id && !isQuery) ? `story:${request.session_id}` : '');
      if (lock && this.storyLocks.has(lock)) continue;
      const stamp=now();
      const results=await this.db.batch([
        {sql:"UPDATE jobs SET status='running',updated_at=? WHERE id=? AND status='queued'",params:[stamp,job.id]},
        {sql:`UPDATE assistant_operations SET status='running',updated_at=? WHERE job_id=? AND tool_name='generate_character_cards' AND status='queued'
          AND EXISTS (SELECT 1 FROM jobs WHERE id=? AND status='running')`,params:[stamp,job.id,job.id]}
      ]);
      if (!results[0].changes) continue;
      if (lock) this.storyLocks.add(lock);
      const startedEvent = typeof this.db.get === 'function'
        ? await this.db.get("SELECT created_at FROM job_events WHERE job_id=? AND event_type='started' ORDER BY event_id LIMIT 1", [job.id])
        : null;
      return { ...job, updated_at:stamp, started_at:startedEvent?.created_at || stamp, request, storyLock: lock };
    }
    return null;
  }

  async #pump() {
    while (this.running.size < this.concurrency + 1) {
      const normalRunningCount=this.running.size-this.autoRunningCount;
      let job=normalRunningCount<this.concurrency?await this.#next({backgroundAuto:false}):null;
      if(!job&&this.autoRunningCount<1)job=await this.#next({backgroundAuto:true});
      if (!job) return;
      if (job.request.background_auto) this.autoRunningCount++;
      const promise = this.#execute(job).finally(() => {
        if (job.request.background_auto) this.autoRunningCount = Math.max(0, this.autoRunningCount - 1);
        this.running.delete(promise);
        if (job.storyLock) this.storyLocks.delete(job.storyLock);
        this.wake();
      });
      this.running.add(promise);
    }
  }

  async #execute(job) {
    const startedAt = job.started_at ?? job.updated_at ?? null;
    try {
      if (job.cancel_requested) throw Object.assign(new Error('cancelled'), { code: 'cancelled' });
      await this.jobs.event(job.owner_id,job.id,'started',{
        status:'running',
        ...durationMetadata(job, startedAt, null)
      });
      const handler = this.handlers[job.kind];
      if (!handler) throw Object.assign(new Error('No task handler'), { code:'handler_unavailable' });
      const result = await handler(job, this.jobs);
      const current = await this.jobs.get(job.owner_id,job.id);
      if (current.cancel_requested) throw Object.assign(new Error('cancelled'), { code:'cancelled' });
      const stamp=now();
      const timing = durationMetadata(job, startedAt, stamp);
      const savedResult = resultWithDuration(result, timing);
      const applications=Array.isArray(result?.applications)?result.applications:[];
      const operationStatus=applications.length>0&&applications.every((application)=>application?.status==='applied')?'applied':'completed';
      const events=await this.db.batch([
        { sql: "UPDATE jobs SET status='ready',result_json=?,error_json=NULL,updated_at=? WHERE id=? AND owner_id=? AND cancel_requested=0", params:[JSON.stringify(savedResult),stamp,job.id,job.owner_id],expectChanges:1 },
        { sql: "INSERT INTO job_events(owner_id,job_id,event_type,payload_json,created_at) VALUES(?,?,'ready',?,?)", params:[job.owner_id,job.id,JSON.stringify({status:'ready',...timing}),stamp] },
        { sql:`UPDATE assistant_operations SET status=?,receipt_json=?,error_json=NULL,updated_at=?
          WHERE job_id=? AND tool_name='generate_character_cards' AND status IN ('queued','running')`,
          params:[operationStatus,JSON.stringify({job_id:job.id,status:operationStatus,result:savedResult}),stamp,job.id] }
      ]);
      this.jobs.emit('event',{owner_id:job.owner_id,job_id:job.id,event_id:events[1].lastInsertRowid,event_type:'ready',payload:{status:'ready'}});
    } catch (error) {
      const current = await this.jobs.get(job.owner_id,job.id).catch(() => null);
      const status = error.code === 'cancelled' || current?.cancel_requested
        ? 'cancelled'
        : error.code === 'provider_result_unknown' ? 'interrupted_unknown' : 'failed';
      const finishedAt=now();
      const timing = durationMetadata(job, startedAt, finishedAt);
      const safeError = {
        code:error.code || 'job_failed',
        message:error.code === 'provider_result_unknown'
          ? 'AI 请求超时，供应商是否已处理未知。请先查询原任务状态。'
          : (error.status && error.status < 500) || error.code === 'story_assistant_response_invalid' ? error.message : '任务未能完成。',
        retryable:Boolean(error.details?.retryable),
        ...(Number.isInteger(error.status) ? { http_status:error.status } : {}),
        ...(typeof error.details?.category === 'string' ? { category:error.details.category.slice(0,100) } : {}),
        ...(Number.isInteger(error.details?.upstream_http_status) ? { upstream_http_status:error.details.upstream_http_status } : {}),
        ...(job.kind==='generation' && error.details?.source_coverage ? {source_coverage:error.details.source_coverage}:{}),
        ...(Array.isArray(error.details?.diagnostics) ? { diagnostics: error.details.diagnostics } : {}),
        ...timing
      };
      const usageRows = await this.db.all('SELECT usage_json FROM usage_records WHERE job_id=? ORDER BY created_at', [job.id]);
      if (usageRows.length) safeError.usage = mergeProviderUsage(usageRows.map((row) => JSON.parse(row.usage_json)));
      const stamp=finishedAt;
      const operationStatus=status==='interrupted_unknown'?'unknown':status;
      await this.db.batch([
        { sql:'UPDATE jobs SET status=?,error_json=?,updated_at=? WHERE id=? AND owner_id=?',params:[status,JSON.stringify(safeError),stamp,job.id,job.owner_id] },
        { sql:'INSERT INTO job_events(owner_id,job_id,event_type,payload_json,created_at) VALUES(?,?,?,?,?)',params:[job.owner_id,job.id,status,JSON.stringify({status,error:safeError}),stamp] },
        { sql:`UPDATE assistant_operations SET status=?,receipt_json=?,error_json=?,updated_at=?
          WHERE job_id=? AND status IN ('queued','running')`,
          params:[operationStatus,JSON.stringify({job_id:job.id,status}),JSON.stringify(safeError),stamp,job.id] }
      ]);
      if(job.kind==='story_turn'&&job.request?.turn_id){
        await this.db.run('UPDATE turn_receipts SET status=?,updated_at=? WHERE owner_id=? AND session_id=? AND turn_id=?',[status,now(),job.owner_id,job.request.session_id,job.request.turn_id]);
      }
      this.jobs.emit('event',{owner_id:job.owner_id,job_id:job.id,event_type:status,payload:{status,error:safeError}});
    }
  }
}
