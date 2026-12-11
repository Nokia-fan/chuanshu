import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createRuntime } from '../../server.mjs';

test('SSE uses the same event names for persisted replay and live job events', async (t) => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'chuanshu-web-sse-'));
  const runtime = await createRuntime({
    host: '127.0.0.1', port: 0, dataDir,
    databasePath: path.join(dataDir, 'chuanshu.sqlite'),
    blobDir: path.join(dataDir, 'blobs'), tempDir: path.join(dataDir, 'tmp'),
    secretKeyPath: path.join(dataDir, 'secret.key'),
    publicOrigin: '', trustedProxy: false, secureCookies: false,
    maxJsonBytes: 1024 * 1024, maxDocumentBytes: 1024 * 1024,
    maxBundleBytes: 1024 * 1024, maxUrlRedirects: 1, urlTimeoutMs: 1000,
  });
  runtime.server.listen(0, '127.0.0.1');
  await new Promise((resolve, reject) => {
    runtime.server.once('listening', resolve);
    runtime.server.once('error', reject);
  });
  const base = `http://127.0.0.1:${runtime.server.address().port}`;
  t.after(async () => {
    await new Promise((resolve) => runtime.server.close(() => resolve())).catch(() => {});
    await runtime.db.checkpoint().catch(() => {});
    await runtime.db.close().catch(() => {});
    await rm(dataDir, { recursive: true, force: true });
  });

  const job = await runtime.jobs.enqueue(runtime.ownerId, 'fixture', 'sse-fixture', 'event-name-parity', { ok: true });
  const responseController = new AbortController();
  const response = await fetch(`${base}/api/v1/events`, {
    headers: { origin: base, accept: 'text/event-stream' },
    signal: responseController.signal,
  });
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type') || '', /^text\/event-stream/u);
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let streamText = '';

  async function waitForEvent(eventName) {
    let timer;
    try {
      await Promise.race([
        (async () => {
          while (!streamText.includes(`event: ${eventName}\n`)) {
            const { done, value } = await reader.read();
            if (done) throw new Error(`SSE closed before ${eventName}: ${streamText}`);
            streamText += decoder.decode(value, { stream: true });
          }
        })(),
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error(`Timed out waiting for SSE event ${eventName}`)), 3000);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  try {
    await waitForEvent('queued');
    assert.match(streamText, /data: \{"job_id":"[^"]+","status":"queued"\}/u);

    await runtime.jobs.event(runtime.ownerId, job.id, 'started', { status: 'running' });
    await waitForEvent('started');
    assert.match(streamText, /data: \{"job_id":"[^"]+","status":"running"\}/u);
    assert.doesNotMatch(streamText, /event: undefined/u);
    const persisted = await runtime.jobs.getEvents(runtime.ownerId, 0);
    assert.deepEqual(persisted.events.map((event) => event.event_type), ['queued', 'started']);
  } finally {
    responseController.abort();
    await reader.cancel().catch(() => {});
  }
});
