import { tmpdir as testTempDir } from 'node:os';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer as createPortProbe } from 'node:net';
import { spawn } from 'node:child_process';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const webRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const scratchRoot = testTempDir();
const STATIC_IMPORT = /\b(?:import|export)\s+(?:[^'"]*?\s+from\s*)?(['"])([^'"]+)\1/g;
const DYNAMIC_IMPORT = /\bimport\s*\(\s*(['"])([^'"]+)\1\s*\)/g;

function importedSpecifiers(source) {
  const specifiers = new Set();
  for (const match of source.matchAll(STATIC_IMPORT)) specifiers.add(match[2]);
  for (const match of source.matchAll(DYNAMIC_IMPORT)) specifiers.add(match[2]);
  return [...specifiers];
}

async function reservePort() {
  const probe = createPortProbe();
  await new Promise((resolve, reject) => {
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', resolve);
  });
  const port = probe.address().port;
  await new Promise((resolve) => probe.close(resolve));
  return port;
}

async function waitForHealth(base, child, getLogs) {
  let lastError;
  for (let attempt = 0; attempt < 60; attempt += 1) {
    if (child.exitCode !== null) {
      throw new Error('isolated server exited before health passed. ' + getLogs());
    }
    try {
      const response = await fetch(base + '/api/v1/health', { signal: AbortSignal.timeout(3000) });
      if (response.ok) {
        const health = await response.json();
        if (health.status === 'ok' && health.sqlite === 'ok' && String(health.runtime).startsWith('v24.')) return;
        lastError = new Error('health payload was not healthy: ' + JSON.stringify(health));
      } else {
        lastError = new Error('health HTTP status ' + response.status);
      }
    } catch (error) {
      lastError = error;
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error('isolated server health timed out: ' + String(lastError) + '. ' + getLogs());
}

test('homepage app ESM import closure is served over HTTP', { timeout: 45_000 }, async (t) => {
  await mkdir(scratchRoot, { recursive: true, mode: 0o700 });
  const dataDir = await mkdtemp(path.join(scratchRoot, 'module-http-closure-'));
  const port = await reservePort();
  const base = 'http://127.0.0.1:' + port;
  const child = spawn(process.execPath, ['server.mjs'], {
    cwd: webRoot,
    env: {
      ...process.env,
      CHUANSHU_WEB_DATA_DIR: dataDir,
      CHUANSHU_WEB_HOST: '127.0.0.1',
      CHUANSHU_WEB_PORT: String(port),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let logs = '';
  const collect = (chunk) => {
    logs = (logs + chunk.toString()).slice(-6000);
  };
  child.stdout.on('data', collect);
  child.stderr.on('data', collect);

  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      await new Promise((resolve) => {
        const timer = setTimeout(() => {
          child.kill('SIGKILL');
          resolve();
        }, 3000);
        child.once('exit', () => {
          clearTimeout(timer);
          resolve();
        });
        child.kill('SIGTERM');
      });
    }
    await rm(dataDir, { recursive: true, force: true });
  });

  await waitForHealth(base, child, () => logs);
  const pageResponse = await fetch(base + '/');
  assert.equal(pageResponse.status, 200, 'homepage must be served');
  const html = await pageResponse.text();
  const moduleScript = [...html.matchAll(/<script\b([^>]*)>/gi)]
    .map((match) => match[1])
    .find((attributes) => /\btype=["']module["']/i.test(attributes));
  assert.ok(moduleScript, 'homepage must include a module script');
  const entryMatch = moduleScript.match(/\bsrc=["']([^"']+)["']/i);
  assert.ok(entryMatch, 'homepage module script must have a source URL');
  const entryUrl = new URL(entryMatch[1], base);
  assert.equal(entryUrl.origin, base, 'homepage module must be served from this app');
  assert.equal(entryUrl.pathname, '/assets/app.mjs', 'homepage must start from /assets/app.mjs');

  const pending = [entryUrl];
  const visited = new Set();
  while (pending.length > 0) {
    const assetUrl = pending.pop();
    if (visited.has(assetUrl.pathname)) continue;
    visited.add(assetUrl.pathname);

    const response = await fetch(assetUrl);
    assert.equal(response.status, 200, assetUrl.pathname + ' must return HTTP 200');
    const contentType = response.headers.get('content-type') || '';
    assert.match(contentType, /(?:text|application)\/javascript/i, assetUrl.pathname + ' must have a JavaScript MIME type');
    const source = await response.text();

    for (const specifier of importedSpecifiers(source)) {
      assert.match(specifier, /^\.\.?\//, assetUrl.pathname + ' has a non-relative ESM dependency: ' + specifier);
      const dependency = new URL(specifier, assetUrl);
      assert.equal(dependency.origin, base, 'ESM dependency must stay on the local app server');
      assert.ok(dependency.pathname.startsWith('/assets/'), 'ESM dependency must resolve under /assets/: ' + dependency.pathname);
      assert.match(dependency.pathname, /\.mjs$/, 'ESM dependency must resolve to an .mjs asset: ' + dependency.pathname);
      pending.push(dependency);
    }
  }

  assert.ok(visited.has('/assets/story-turn-submission.mjs'), 'app dependency closure must include story-turn-submission.mjs');
  assert.ok(visited.size > 1, 'dependency check must traverse beyond the app entrypoint');
});
