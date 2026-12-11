import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import { createEvidenceDirectory, startBrowserTestRuntime } from './fixtures/browser-runtime.mjs';

async function jsonCall(baseUrl, route, { method = 'GET', body } = {}) {
  const response = await fetch(`${baseUrl}${route}`, {
    method,
    headers: { origin: baseUrl, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const payload = response.status === 204 ? null : await response.json().catch(() => null);
  assert.ok(response.ok, `${method} ${route} returned ${response.status}: ${JSON.stringify(payload)}`);
  return payload;
}

test('story list rename/delete/trash/restore and current-story delete are reachable and durable', { timeout: 90_000 }, async (t) => {
  assert.equal(process.env.CHUANSHU_TEST_BROWSER, 'chromium', 'set CHUANSHU_TEST_BROWSER=chromium explicitly');
  const playwrightModulePath = process.env.CHUANSHU_TEST_PLAYWRIGHT_MODULE;
  assert.ok(playwrightModulePath && path.isAbsolute(playwrightModulePath), 'CHUANSHU_TEST_PLAYWRIGHT_MODULE must be an absolute module path');

  const evidenceDir = await createEvidenceDirectory();
  const runtimeContext = await startBrowserTestRuntime();
  const { runtime, baseUrl } = runtimeContext;
  const browserErrors = [];
  const failedRequests = [];
  let browser;
  let context;
  let page;
  let traceStarted = false;
  let passed = false;
  let browserVersion = '';
  let workspaceId = '';
  let storyId = '';
  let failure = null;
  const result = {
    case: 'B18/T19 story list and current-story rename/delete/trash/restore',
    browser: 'chromium',
    baseUrl,
    providerCalls: 0,
    steps: [],
  };

  try {
    const workspace = await jsonCall(baseUrl, '/api/v1/workspaces', { method: 'POST', body: { name: '故事生命周期浏览器验收' } });
    workspaceId = workspace.id;
    const imported = await jsonCall(baseUrl, '/api/v1/documents/imports', {
      method: 'POST',
      body: { workspace_id: workspaceId, title: '故事生命周期原文', source: 'browser-e2e-fixture', text: '第1章\n阿青站在窗边，手里握着一张旧车票。\n\n第2章\n车票背面写着返回地址。' },
    });
    const seededStory = await jsonCall(baseUrl, '/api/v1/stories', {
      method: 'POST',
      body: {
        workspace_id: workspaceId,
        document_id: imported.document.id,
        start_chapter_index: 0,
        characters: [],
        world: {
          title: '故事生命周期初始名',
          roleplayPreparation: { source_revision: imported.document.source_revision, initial_chapter_indices: [0], bypassed: true },
          records: [{ id: 'lifecycle-record', title: '保留记录', content: '用于确认恢复后故事资料完整。' }],
        },
      },
    });
    storyId = seededStory.id;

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
    page.on('console', (message) => { if (message.type() === 'error') browserErrors.push(`console: ${message.text()}`); });
    const completedEmptyDeletes = [];
    const deletePath = '/api/v1/stories/' + encodeURIComponent(storyId);
    page.on('response', (response) => {
      const method = response.request().method();
      const pathname = new URL(response.url()).pathname;
      if (method === 'DELETE' && pathname === deletePath && response.status() === 204) {
        completedEmptyDeletes.push({ method, path: pathname, responseStatus: response.status() });
      }
    });
    page.on('requestfailed', (request) => failedRequests.push(request));
    await page.addInitScript(({ currentWorkspaceId, currentStoryId }) => {
      localStorage.setItem('cs-last-workspace', currentWorkspaceId);
      localStorage.setItem(`cs-last-story:${currentWorkspaceId}`, currentStoryId);
    }, { currentWorkspaceId: workspaceId, currentStoryId: storyId });
    await page.goto(baseUrl, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => document.querySelector('#connection-status')?.textContent?.includes('已连接'));
    await page.waitForFunction(() => document.querySelector('#story-title')?.textContent === '故事生命周期初始名');

    await page.locator('#open-stories-picker').click();
    const initialCard = page.locator('#story-list .story-card-item').filter({ hasText: '故事生命周期初始名' });
    await initialCard.waitFor({ state: 'visible' });
    await initialCard.getByRole('button', { name: '改名' }).click();
    await page.locator('#app-dialog[open]').waitFor({ state: 'visible' });
    await page.locator('#app-dialog-input').fill('列表改名后的存档');
    await page.locator('#app-dialog-confirm').click();
    await page.locator('#story-list .story-card-item').filter({ hasText: '列表改名后的存档' }).waitFor({ state: 'visible' });
    let saved = await jsonCall(baseUrl, `/api/v1/stories/${encodeURIComponent(storyId)}`);
    assert.equal(saved.state.world.title, '列表改名后的存档');
    result.steps.push({ name: 'list rename', revision: saved.revision, title: saved.state.world.title });

    const renamedCard = page.locator('#story-list .story-card-item').filter({ hasText: '列表改名后的存档' });
    await renamedCard.getByRole('button', { name: '删除' }).click();
    await page.locator('#app-dialog[open]').waitFor({ state: 'visible' });
    await page.locator('#app-dialog-confirm').click();
    await renamedCard.waitFor({ state: 'detached' });
    assert.equal((await jsonCall(baseUrl, `/api/v1/stories?workspace_id=${encodeURIComponent(workspaceId)}&summary=1`)).some((item) => item.id === storyId), false);
    await page.locator('#story-trash-toggle').click();
    const trashedCard = page.locator('#story-trash-list .story-card-item').filter({ hasText: '列表改名后的存档' });
    await trashedCard.waitFor({ state: 'visible' });
    await trashedCard.getByRole('button', { name: '恢复' }).click();
    await trashedCard.waitFor({ state: 'detached' });
    const restoredCard = page.locator('#story-list .story-card-item').filter({ hasText: '列表改名后的存档' });
    await restoredCard.waitFor({ state: 'visible' });
    saved = await jsonCall(baseUrl, `/api/v1/stories/${encodeURIComponent(storyId)}`);
    assert.equal(saved.state.world.records[0].id, 'lifecycle-record');
    result.steps.push({ name: 'list delete and trash restore', revision: saved.revision, recordId: saved.state.world.records[0].id });

    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => document.querySelector('#connection-status')?.textContent?.includes('已连接'));
    await page.locator('#open-stories-picker').click();
    await page.locator('#story-list .story-card-item').filter({ hasText: '列表改名后的存档' }).waitFor({ state: 'visible' });
    const trashVisible = await page.locator('#story-trash-toggle').getAttribute('aria-expanded');
    assert.equal(trashVisible, 'false');
    saved = await jsonCall(baseUrl, `/api/v1/stories/${encodeURIComponent(storyId)}`);
    assert.equal(saved.state.world.records[0].content, '用于确认恢复后故事资料完整。');
    result.steps.push({ name: 'restart readback', revision: saved.revision, deletedAt: saved.deleted_at ?? null });

    await page.locator('#story-list .story-card-item').filter({ hasText: '列表改名后的存档' }).locator('button.story-card-main').click();
    await page.locator('#story-title').filter({ hasText: '列表改名后的存档' }).waitFor({ state: 'visible' });
    await page.locator('#story-rename-button').click();
    await page.locator('#app-dialog[open]').waitFor({ state: 'visible' });
    await page.locator('#app-dialog-input').fill('当前存档入口改名');
    await page.locator('#app-dialog-confirm').click();
    await page.locator('#story-title').filter({ hasText: '当前存档入口改名' }).waitFor({ state: 'visible' });
    saved = await jsonCall(baseUrl, `/api/v1/stories/${encodeURIComponent(storyId)}`);
    assert.equal(saved.state.world.title, '当前存档入口改名');
    result.steps.push({ name: 'current story rename', revision: saved.revision, title: saved.state.world.title });

    await page.locator('#story-delete-button').click();
    await page.locator('#app-dialog[open]').waitFor({ state: 'visible' });
    await page.locator('#app-dialog-confirm').click();
    await page.locator('#story-title').filter({ hasText: '故事扮演' }).waitFor({ state: 'visible' });
    assert.equal(await page.locator('#story-delete-button').isVisible(), false, 'deleting the current story clears the current selection');
    await page.locator('#open-stories-picker').click();
    const currentTrashCard = page.locator('#story-list .story-card-item').filter({ hasText: '当前存档入口改名' });
    await currentTrashCard.waitFor({ state: 'detached' });
    await page.locator('#story-trash-toggle').click();
    const finalTrashCard = page.locator('#story-trash-list .story-card-item').filter({ hasText: '当前存档入口改名' });
    await finalTrashCard.waitFor({ state: 'visible' });
    const deleted = (await jsonCall(baseUrl, `/api/v1/stories/trash?workspace_id=${encodeURIComponent(workspaceId)}`)).find((item) => item.id === storyId);
    assert.ok(deleted, 'current story delete moves the story into the recovery list');
    assert.ok(deleted.deleted_at, 'soft delete persists a deletion timestamp');
    result.steps.push({ name: 'current story delete clears selection', revision: deleted.revision, deletedAt: deleted.deleted_at });


    for (const request of failedRequests) {
      const response = await request.response().catch(() => null);
      const responseStatus = response?.status() ?? null;
      const url = new URL(request.url());
        if (request.method() === 'DELETE' && url.pathname === deletePath && responseStatus === 204) {
          // Some browsers also emit requestfailed after an empty 204 response.
          continue;
        } else if (url.pathname === '/api/v1/events' && request.failure()?.errorText?.includes('net::ERR_ABORTED') && responseStatus === 200) {
          // SSE reconnect, ignore
        } else {
          browserErrors.push(`requestfailed: ${request.method()} ${request.url()} ${request.failure()?.errorText || ''} response=${responseStatus ?? 'none'}`);
        }
    }
    assert.deepEqual(browserErrors, [], browserErrors.join('\n'));
    assert.equal(completedEmptyDeletes.length, 2, 'both UI deletes returned HTTP 204 and were read back through the archive list/trash');
    passed = true;
    result.status = 'passed';
    result.browserVersion = browserVersion;
    result.workspaceId = workspaceId;
    result.storyId = storyId;
    result.browserErrors = browserErrors;
    result.completedEmptyDeletes = completedEmptyDeletes;
    await t.test('result object records every lifecycle step', () => assert.equal(result.steps.length, 5));
  } catch (error) {
    failure = { name: error?.name || 'Error', message: error?.message || String(error), stack: error?.stack || '' };
    result.status = 'failed';
    result.failure = failure;
    throw error;
  } finally {
    if (context && traceStarted) {
      try { await context.tracing.stop({ path: path.join(evidenceDir, 'story-lifecycle.trace.zip') }); }
      catch (error) { failure ||= { name: error?.name || 'Error', message: error?.message || String(error) }; }
    }
    if (page && passed) await page.screenshot({ path: path.join(evidenceDir, 'story-lifecycle-final.png'), fullPage: true }).catch(() => {});
    await writeFile(path.join(evidenceDir, 'story-lifecycle-result.json'), `${JSON.stringify({ ...result, failure, browserErrors, passed }, null, 2)}\n`, { mode: 0o600 });
    await context?.close().catch(() => {});
    await browser?.close().catch(() => {});
    await runtimeContext.cleanup();
  }
});
