import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import { createEvidenceDirectory, startBrowserTestRuntime } from './fixtures/browser-runtime.mjs';

const waitFor = async (predicate, { timeoutMs = 12_000, intervalMs = 50, message = 'condition timed out' } = {}) => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await predicate();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  throw new Error(message);
};

test('Chromium reconnects the app job EventSource and replays events after Last-Event-ID', { timeout: 45_000 }, async () => {
  assert.equal(process.env.CHUANSHU_TEST_BROWSER, 'chromium', 'set CHUANSHU_TEST_BROWSER=chromium explicitly');
  const playwrightModulePath = process.env.CHUANSHU_TEST_PLAYWRIGHT_MODULE;
  assert.ok(playwrightModulePath && path.isAbsolute(playwrightModulePath), 'CHUANSHU_TEST_PLAYWRIGHT_MODULE must be an absolute module path');

  const evidenceDir = await createEvidenceDirectory();
  const runtimeContext = await startBrowserTestRuntime();
  const { runtime, baseUrl } = runtimeContext;
  const eventConnections = [];
  const browserMessages = [];
  const browserRequests = [];
  const browserErrors = [];
  const expectedDisconnectErrors = [];
  let browser;
  let context;
  let page;
  let cdp;
  let traceStarted = false;
  let passed = false;
  let browserVersion = '';
  let job = null;
  let queuedEvent = null;
  let finalJob = null;
  let testError = null;

  const captureEventConnection = (request, response) => {
    if (request.method !== 'GET' || new URL(request.url, baseUrl).pathname !== '/api/v1/events') return;
    eventConnections.push({ request, response, lastEventId: request.headers['last-event-id'] || '' });
  };

  try {
    runtime.server.on('request', captureEventConnection);

    job = await runtime.jobs.enqueue(runtime.ownerId, 'browser_sse_fixture', 'browser-sse', 'reconnect-replay', { synthetic: true });
    const initial = await runtime.jobs.getEvents(runtime.ownerId, 0);
    queuedEvent = initial.events.find((event) => event.job_id === job.id && event.event_type === 'queued');
    assert.ok(queuedEvent, 'the isolated queued job has a persisted initial event');

    runtime.queue.handlers.browser_sse_fixture = async () => ({ synthetic: true, result: 'browser-sse-reconnect' });

    const { chromium } = await import(pathToFileURL(playwrightModulePath).href);
    browser = await chromium.launch({
      headless: true,
      ...(process.env.CHUANSHU_TEST_CHROMIUM_EXECUTABLE ? { executablePath: process.env.CHUANSHU_TEST_CHROMIUM_EXECUTABLE } : {}),
    });
    browserVersion = browser.version();
    context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    await context.tracing.start({ screenshots: true, snapshots: true, sources: true });
    traceStarted = true;
    page = await context.newPage();
    page.on('pageerror', (error) => browserErrors.push(`pageerror: ${error.message}`));
    page.on('console', (message) => {
      if (message.type() !== 'error') return;
      if (message.text().includes('net::ERR_INCOMPLETE_CHUNKED_ENCODING')) expectedDisconnectErrors.push(message.text());
      else browserErrors.push(`console: ${message.text()}`);
    });
    page.on('requestfailed', (request) => {
      if (new URL(request.url()).pathname === '/api/v1/events') browserRequests.push({ failed: true, error: request.failure()?.errorText || '' });
    });
    page.on('request', async (request) => {
      if (new URL(request.url()).pathname === '/api/v1/events') {
        browserRequests.push({ failed: false, headers: await request.allHeaders() });
      }
    });

    cdp = await context.newCDPSession(page);
    await cdp.send('Network.enable');
    cdp.on('Network.eventSourceMessageReceived', (event) => {
      let data = null;
      try { data = JSON.parse(event.data); } catch {}
      browserMessages.push({ event: event.eventName, id: event.eventId, data });
    });

    await page.goto(baseUrl, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => document.querySelector('#connection-status')?.textContent?.includes('已连接'));
    await waitFor(
      () => browserMessages.find((event) => event.id === String(queuedEvent.event_id)),
      { message: 'Chromium did not receive the persisted queued event on initial subscription' },
    );
    assert.equal(eventConnections.length, 1, `expected one initial SSE connection, saw ${eventConnections.length}`);
    assert.equal(eventConnections[0].lastEventId, '', 'the initial connection starts without a replay cursor');

    const closePromise = new Promise((resolve) => eventConnections[0].response.once('close', resolve));
    eventConnections[0].response.destroy();
    await closePromise;
    await page.waitForFunction(() => document.querySelector('#connection-status')?.textContent?.includes('连接中断'));

    runtime.queue.wake();
    finalJob = await waitFor(async () => {
      const current = await runtime.jobs.get(runtime.ownerId, job.id);
      return current.status === 'ready' ? current : null;
    }, { timeoutMs: 5_000, message: 'the synthetic job did not reach ready during the browser disconnect' });
    const { started_at, finished_at, duration_ms, queue_duration_ms, ...restResult } = finalJob.result;
    assert.deepEqual(restResult, { synthetic: true, result: 'browser-sse-reconnect' });
    assert.ok(new Date(started_at).getTime() > 0, 'started_at is valid ISO');
    assert.ok(new Date(finished_at).getTime() >= new Date(started_at).getTime(), 'finished_at >= started_at');
    assert.ok(duration_ms >= 0, 'duration_ms >= 0');
    assert.equal(duration_ms, new Date(finished_at).getTime() - new Date(started_at).getTime(), 'duration_ms matches difference');
    assert.ok(queue_duration_ms >= 0, 'queue_duration_ms >= 0');

    await waitFor(
      () => eventConnections.length >= 2 && browserMessages.some((event) => event.event === 'ready' && event.data?.job_id === job.id),
      { timeoutMs: 12_000, message: 'Chromium did not reconnect and receive the replayed terminal job event' },
    );
    await page.waitForFunction(() => document.querySelector('#connection-status')?.textContent?.includes('已连接'));

    const replayRequest = eventConnections[1];
    assert.equal(replayRequest.lastEventId, String(queuedEvent.event_id), 'the reconnect sends the last event id observed before disconnect');
    const jobMessages = browserMessages.filter((event) => event.data?.job_id === job.id);
    assert.deepEqual(jobMessages.map((event) => event.event), ['queued', 'started', 'ready']);
    assert.deepEqual(jobMessages.map((event) => Number(event.id)), [
      Number(queuedEvent.event_id),
      Number(queuedEvent.event_id) + 1,
      Number(queuedEvent.event_id) + 2,
    ]);
    assert.equal(browserRequests.some((request) => request.failed), true, 'the browser observed the deliberate transport disconnect');
    const successfulBrowserRequests = browserRequests.filter((request) => !request.failed);
    assert.equal(successfulBrowserRequests[1]?.headers?.['last-event-id'], String(queuedEvent.event_id));
    assert.deepEqual(browserErrors, [], `unexpected browser errors: ${browserErrors.join('\n')}`);

    await page.screenshot({ path: path.join(evidenceDir, 'job-sse-reconnected.png'), fullPage: true });
    passed = true;
    console.log(JSON.stringify({
      case_id: 'T17.job-sse-reconnect-replay',
      browser: 'chromium', browser_version: browserVersion,
      job_id: job.id, job_status: finalJob.status,
      initial_event_id: queuedEvent.event_id,
      reconnect_last_event_id: replayRequest.lastEventId,
      replayed_events: jobMessages.map(({ event, id }) => ({ event, id })),
      intentional_disconnect_observed: browserRequests.some((request) => request.failed),
      evidence_dir: evidenceDir,
    }));
  } catch (error) {
    testError = error;
    throw error;
  } finally {
    if (eventConnections[0]?.response && !eventConnections[0].response.destroyed) eventConnections[0].response.destroy();
    runtime.server.off('request', captureEventConnection);
    if (context && traceStarted) await context.tracing.stop({ path: path.join(evidenceDir, 'playwright-trace.zip') }).catch(() => {});
    await cdp?.detach().catch(() => {});
    await browser?.close().catch(() => {});
    await runtimeContext.cleanup();
    await writeFile(path.join(evidenceDir, 'browser-result.json'), JSON.stringify({
      case_id: 'T17.job-sse-reconnect-replay',
      passed,
      browser_version: browserVersion,
      job_id: job?.id || null,
      final_job_status: finalJob?.status || null,
      initial_event_id: queuedEvent?.event_id || null,
      event_connections: eventConnections.map((connection) => ({ last_event_id: connection.lastEventId })),
      browser_messages: browserMessages,
      browser_requests: browserRequests,
      expected_disconnect_errors: expectedDisconnectErrors,
      browser_errors: browserErrors,
      failure: testError?.message || null,
    }, null, 2));
  }
});
