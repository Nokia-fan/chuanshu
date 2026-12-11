import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createRuntime } from '../fixtures/legacy-runtime.mjs';

test('chapter preparation sends the customized prompt and records loopback provider failures without replacing the applied synopsis', async (t) => {
  let providerMode = 'success';
  const providerRequests = [];
  let lastSuccessfulContent = '';
  const fixtureServer = createServer((request, response) => {
    const pathname = new URL(request.url || '/', 'http://127.0.0.1').pathname;
    const chunks = [];
    request.on('data', (chunk) => chunks.push(chunk));
    request.on('end', () => {
      if (request.method !== 'POST' || pathname !== '/v1/chat/completions') {
        response.writeHead(404, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ error: { message: 'Fixture route not found.' } }));
        return;
      }
      providerRequests.push({ mode: providerMode, body: Buffer.concat(chunks).toString('utf8') });
      if (providerMode === 'timeout') return;
      if (providerMode !== 'success') {
        const status = Number(providerMode);
        const message = status === 403 ? 'HTTP 403 account request rejected by fixture.' : 'Controlled provider fixture failure.';
        response.writeHead(status, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ error: { message } }));
        return;
      }
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      const payload = JSON.parse(body.messages.at(-1).content);
      const source = payload.source_ranges[0];
      const citation = [{ source_id: source.source_id, quote: source.text }];
      const content = JSON.stringify({
        synopsis: { text: `已核对梗概：${source.text}`, citations: citation },
        route_beats: [], people: [], sentence_cards: [], choice_points: [],
        rule_card_candidates: [], scenes: [], events: [], facts: []
      });
      lastSuccessfulContent = content;
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({
        model: 'loopback-fixture',
        choices: [{ finish_reason: 'stop', message: { content } }],
        usage: { prompt_tokens: 12, completion_tokens: 18, total_tokens: 30 }
      }));
    });
  });

  fixtureServer.listen(0, '127.0.0.1');
  await new Promise((resolve, reject) => {
    fixtureServer.once('listening', resolve);
    fixtureServer.once('error', reject);
  });
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'chuanshu-preparation-recovery-'));
  const runtimeConfig = {
    host: '127.0.0.1', port: 0, dataDir,
    databasePath: path.join(dataDir, 'chuanshu.sqlite'),
    blobDir: path.join(dataDir, 'blobs'), tempDir: path.join(dataDir, 'tmp'),
    secretKeyPath: path.join(dataDir, 'secret.key'),
    publicOrigin: '', trustedProxy: false, secureCookies: false,
    maxJsonBytes: 4 * 1024 * 1024, maxDocumentBytes: 8 * 1024 * 1024,
    maxBundleBytes: 1024 * 1024, maxUrlRedirects: 2, urlTimeoutMs: 3000,
  };
  let runtime = await createRuntime(runtimeConfig);

  async function listenRuntime(instance) {
    instance.server.listen(0, '127.0.0.1');
    await new Promise((resolve, reject) => {
      instance.server.once('listening', resolve);
      instance.server.once('error', reject);
    });
  }

  async function closeRuntime(instance) {
    await new Promise((resolve) => instance.server.close(() => resolve())).catch(() => {});
    await instance.db.checkpoint().catch(() => {});
    await instance.db.close().catch(() => {});
  }

  await listenRuntime(runtime);

  t.after(async () => {
    fixtureServer.closeAllConnections();
    await new Promise((resolve) => fixtureServer.close(() => resolve())).catch(() => {});
    await closeRuntime(runtime);
    await rm(dataDir, { recursive: true, force: true });
  });

  const providerPort = fixtureServer.address().port;
  await runtime.connections.save(runtime.ownerId, {
    name: '章节恢复 loopback fixture', provider: 'openai-compatible',
    base_url: `http://127.0.0.1:${providerPort}/v1`, chat_model: 'loopback-fixture',
    api_key: 'synthetic-fixture-key'
  }).then((connection) => runtime.connections.setActive(runtime.ownerId, connection.id));
  const customPrompt = 'PREPARATION_TEMPLATE_WIRE_SENTINEL: 只依据冻结章节原文核对梗概。';
  const currentPrompts = await runtime.provider.snapshotPrompts(runtime.ownerId);
  await runtime.provider.prompts.save(runtime.ownerId, {
    base_revision: currentPrompts.revision,
    templates: { preparation: customPrompt }
  });

  const providerRequest = runtime.provider.request.bind(runtime.provider);
  runtime.provider.request = (options) => providerRequest({ ...options, timeoutMs: 1200 });

  const workspace = await runtime.library.createWorkspace(runtime.ownerId, { name: '章节恢复隔离夹具' });
  const imported = await runtime.documents.importText(runtime.ownerId, workspace.id, {
    title: '旧梗概保留测试', source: 'synthetic-fixture', text: '第1章 起点\n林遥在旧车站等候朋友。'
  });
  const original = await runtime.preparations.enqueue(runtime.ownerId, {
    document_id: imported.document.id,
    document_revision: imported.document.source_revision,
    selected_chapter_indices: [0], request_id: 'preparation-original-success'
  });
  runtime.queue.wake();

  async function waitForJob(jobId) {
    let latest = null;
    for (let attempt = 0; attempt < 100; attempt += 1) {
      latest = await runtime.jobs.get(runtime.ownerId, jobId);
      if (['ready', 'failed', 'cancelled', 'interrupted_unknown'].includes(latest.status)) return latest;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    throw new Error(`preparation job did not settle: ${jobId}; status=${latest?.status || 'missing'}`);
  }

  const originalJob = await waitForJob(original.job_id);
  assert.equal(originalJob.status, 'ready');
  assert.equal(originalJob.result.status, 'ready');
  const initialWireRequest = JSON.parse(providerRequests[0].body);
  assert(initialWireRequest.messages.some((message) => message.role === 'system' && message.content === customPrompt), 'custom preparation template must reach the provider request body');
  const chapterId = originalJob.result.chapters[0].chapter.chapter_id;
  const originalApply = await runtime.preparations.apply(runtime.ownerId, originalJob.id, { base_revisions: { [chapterId]: 0 } });
  assert.equal(originalApply.artifacts[0].revision, 1);
  const previous = await runtime.preparations.getPrepared(runtime.ownerId, imported.document.id, chapterId);
  const previousSynopsis = previous.data.synopsis.text;
  const originalAttempt = await runtime.db.get('SELECT id FROM provider_attempts WHERE job_id=? ORDER BY started_at DESC LIMIT 1', [originalJob.id]);
  const revisionInstruction = '修改意见：明确保留林遥仍在等待朋友这一章末状态。';

  const interrupted = await runtime.preparations.enqueue(runtime.ownerId, {
    document_id: imported.document.id,
    document_revision: imported.document.source_revision,
    selected_chapter_indices: [0], force: true,
    revision_instruction: revisionInstruction,
    request_id: 'preparation-response-saved-before-restart'
  });
  runtime.queue.wake();
  const interruptedJob = await waitForJob(interrupted.job_id);
  assert.equal(interruptedJob.result.status, 'ready');
  const regeneratedAttempt = await runtime.db.get('SELECT id FROM provider_attempts WHERE job_id=? ORDER BY started_at DESC LIMIT 1', [interruptedJob.id]);
  assert.notEqual(regeneratedAttempt.id, originalAttempt.id, 'forced regeneration must use a new provider attempt');
  const regeneratedWireRequest = JSON.parse(providerRequests.at(-1).body);
  assert(regeneratedWireRequest.messages.some((message) => message.role === 'system' && message.content === customPrompt));
  assert(regeneratedWireRequest.messages.some((message) => message.role === 'user' && JSON.parse(message.content).revision_instruction === revisionInstruction));
  const beforeRegenerationApply = await runtime.preparations.getPrepared(runtime.ownerId, imported.document.id, chapterId);
  assert.equal(beforeRegenerationApply.id, previous.id);
  assert.equal(beforeRegenerationApply.revision, previous.revision);
  assert.equal(beforeRegenerationApply.data.synopsis.text, previousSynopsis);
  const interruptedAttempt = await runtime.db.get('SELECT id FROM provider_attempts WHERE job_id=? ORDER BY started_at DESC LIMIT 1', [interruptedJob.id]);
  const interruptedUsage = await runtime.db.get('SELECT usage_json FROM usage_records WHERE attempt_id=?', [interruptedAttempt.id]);
  await runtime.db.run('UPDATE job_batches SET status=\'response_saved\',result_json=?,error_json=NULL,updated_at=? WHERE job_id=? AND batch_index=0', [JSON.stringify({
    content: lastSuccessfulContent,
    model: 'loopback-fixture',
    finish_reason: 'stop',
    usage: JSON.parse(interruptedUsage.usage_json),
    attempt_id: interruptedAttempt.id
  }), new Date().toISOString(), interruptedJob.id]);
  await runtime.db.run("UPDATE jobs SET status='running',result_json=NULL,error_json=NULL,updated_at=? WHERE id=?", [new Date().toISOString(), interruptedJob.id]);
  const requestsBeforeRestart = providerRequests.length;
  providerMode = '503';
  await closeRuntime(runtime);
  runtime = await createRuntime(runtimeConfig);
  await listenRuntime(runtime);
  const recoveredProviderRequest = runtime.provider.request.bind(runtime.provider);
  runtime.provider.request = (options) => recoveredProviderRequest({ ...options, timeoutMs: 1200 });

  const recoveredJob = await waitForJob(interruptedJob.id);
  assert.equal(recoveredJob.status, 'ready');
  assert.equal(recoveredJob.result.status, 'ready');
  assert.equal(providerRequests.length, requestsBeforeRestart, 'SQLite recovery must reuse the saved response without contacting the provider');
  assert.equal((await runtime.db.get('SELECT status FROM job_batches WHERE job_id=? AND batch_index=0', [interruptedJob.id])).status, 'result_saved');
  const afterRestart = await runtime.preparations.getPrepared(runtime.ownerId, imported.document.id, chapterId);
  assert.equal(afterRestart.id, previous.id);
  assert.equal(afterRestart.revision, previous.revision);
  assert.equal(afterRestart.data.synopsis.text, previousSynopsis);

  const cases = [
    { mode: '401', attemptStatus: 'failed', batchStatus: 'failed', code: 'provider_request_rejected', httpStatus: 401 },
    { mode: '403', attemptStatus: 'failed', batchStatus: 'failed', code: 'provider_account_rejected', httpStatus: 403 },
    { mode: '503', attemptStatus: 'failed', batchStatus: 'failed', code: 'provider_retryable_error', httpStatus: 503 },
    { mode: 'timeout', attemptStatus: 'unknown', batchStatus: 'unknown', code: 'provider_result_unknown', httpStatus: null },
  ];
  for (const scenario of cases) {
    const requestOffset = providerRequests.length;
    providerMode = scenario.mode;
    const queued = await runtime.preparations.enqueue(runtime.ownerId, {
      document_id: imported.document.id,
      document_revision: imported.document.source_revision,
      selected_chapter_indices: [0], force: true,
      request_id: `preparation-failure-${scenario.mode}`
    });
    runtime.queue.wake();
    const job = await waitForJob(queued.job_id);
    assert.equal(job.status, 'ready', `${scenario.mode}: ${JSON.stringify(job.error)}`);
    assert.equal(job.result.status, 'partial', scenario.mode);
    assert.equal(job.result.coverage.complete, false, scenario.mode);
    assert.equal(job.result.coverage.failed_batches[0].code, scenario.code, scenario.mode);

    const batch = await runtime.db.get('SELECT status,error_json FROM job_batches WHERE job_id=? AND batch_index=0', [job.id]);
    assert.equal(batch.status, scenario.batchStatus, scenario.mode);
    assert.equal(JSON.parse(batch.error_json).code, scenario.code, scenario.mode);
    const attempt = await runtime.db.get('SELECT status,diagnostics_json FROM provider_attempts WHERE job_id=? ORDER BY started_at DESC LIMIT 1', [job.id]);
    assert.equal(attempt.status, scenario.attemptStatus, scenario.mode);
    const diagnostics = JSON.parse(attempt.diagnostics_json);
    if (scenario.httpStatus) assert.equal(diagnostics.http_status, scenario.httpStatus, scenario.mode);
    else assert.equal(diagnostics.code, 'TimeoutError', scenario.mode);

    const current = await runtime.preparations.getPrepared(runtime.ownerId, imported.document.id, chapterId);
    assert.equal(current.id, previous.id, `${scenario.mode} must retain the previous artifact identity`);
    assert.equal(current.revision, previous.revision, `${scenario.mode} must retain the previous artifact revision`);
    assert.equal(current.data.synopsis.text, previousSynopsis, `${scenario.mode} must retain the previous synopsis`);
    assert.equal(providerRequests[requestOffset].mode, scenario.mode);
  }
  assert.equal(providerRequests.length, cases.length + requestsBeforeRestart);
});
