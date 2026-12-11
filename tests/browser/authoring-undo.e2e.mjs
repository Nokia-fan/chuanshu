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

test('authoring receipt survives story reopen and its UI undo creates a new revision', { timeout: 45_000 }, async () => {
  assert.equal(process.env.CHUANSHU_TEST_BROWSER, 'chromium', 'set CHUANSHU_TEST_BROWSER=chromium explicitly');
  const playwrightModulePath = process.env.CHUANSHU_TEST_PLAYWRIGHT_MODULE;
  assert.ok(playwrightModulePath && path.isAbsolute(playwrightModulePath), 'CHUANSHU_TEST_PLAYWRIGHT_MODULE must be an absolute module path');

  const evidenceDir = await createEvidenceDirectory();
  const runtimeContext = await startBrowserTestRuntime();
  const { runtime, baseUrl } = runtimeContext;
  let browser;
  let context;
  let page;
  let passed = false;
  let browserVersion = '';
  let workspaceId = '';
  let storyId = '';
  let appliedRevision = null;
  let undoneRevision = null;
  let directAppliedRevision = null;
  let directUndoneRevision = null;
  let testError = null;
  const browserErrors = [];
  const api = async (route, body = undefined) => {
    const response = await fetch(`${baseUrl}${route}`, {
      method: body === undefined ? 'GET' : 'POST',
      ...(body === undefined ? {} : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
    });
    const payload = await response.json();
    assert.equal(response.ok, true, `${route} returned ${response.status}: ${JSON.stringify(payload)}`);
    return payload;
  };

  try {
    const workspace = await api('/api/v1/workspaces', { name: '合成撤销验收' });
    workspaceId = workspace.id;
    const imported = await api('/api/v1/documents/imports', {
      workspace_id: workspaceId, title: '撤销测试原文', source: 'synthetic-fixture', text: '第1章\n窗边放着一张旧车票。',
    });
    const story = await api('/api/v1/stories', {
      workspace_id: workspaceId, document_id: imported.document.id, start_chapter_index: 0, characters: [],
      world: { title: '作者修改撤销验收', roleplayPreparation: { source_revision: imported.document.source_revision, initial_chapter_indices: [0], bypassed: true }, decisionCards: [{ id: 'undo-rule', name: '旧规则名', instructions: '保留原有规则。', state: { verified: false }, enabled: true }] },
    });
    storyId = story.id;
    const commandBody = {
      request_id: 'browser-authoring-undo', base_revision: story.revision,
      commands: [{ id: 'rename-undo-rule', op: 'update', entity_type: 'decision_card', entity_id: 'undo-rule', patch: { name: '新规则名' } }],
    };
    const commandResponse = await fetch(`${baseUrl}/api/v1/stories/${encodeURIComponent(storyId)}/commands`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(commandBody),
    });
    const applied = await commandResponse.json();
    assert.equal(commandResponse.status, 200, JSON.stringify(applied));
    assert.equal(applied.receipt.undoable, true);
    appliedRevision = applied.story.revision;

    const { chromium } = await import(pathToFileURL(playwrightModulePath).href);
    browser = await chromium.launch({
      headless: true,
      ...(process.env.CHUANSHU_TEST_CHROMIUM_EXECUTABLE ? { executablePath: process.env.CHUANSHU_TEST_CHROMIUM_EXECUTABLE } : {}),
    });
    browserVersion = browser.version();
    context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    page = await context.newPage();
    page.on('pageerror', (error) => browserErrors.push(`pageerror: ${error.message}`));
    page.on('console', (message) => { if (message.type() === 'error') browserErrors.push(`console: ${message.text()}`); });
    await page.addInitScript(({ currentWorkspaceId, currentStoryId }) => {
      localStorage.setItem('cs-last-workspace', currentWorkspaceId);
      localStorage.setItem(`cs-last-story:${currentWorkspaceId}`, currentStoryId);
    }, { currentWorkspaceId: workspaceId, currentStoryId: storyId });
    await page.goto(baseUrl, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => document.querySelector('#connection-status')?.textContent?.includes('已连接'));
    await page.waitForFunction(() => document.querySelector('#story-title')?.textContent === '作者修改撤销验收');
    await page.waitForFunction(() => !document.querySelector('#story-roleplay-panel')?.classList.contains('hidden'));
    await page.locator('.right-panel-tabs [data-right-tab="settings"]').click();
    const authoringDetails = page.locator('#right-panel-content details.advanced-editor').filter({ hasText: '作者资料分区（JSON）' });
    await authoringDetails.locator(':scope > summary').click();
    const receipts = page.locator('#right-panel-content #authoring-receipts');
    await waitFor(async () => (await receipts.textContent()).includes('已应用 · 1 项'));
    const receiptText = await receipts.textContent();
    assert.match(receiptText, /旧规则名/u);
    assert.match(receiptText, /新规则名/u);
    await receipts.getByRole('button', { name: '撤销这项修改' }).click();
    await waitFor(async () => (await receipts.textContent()).includes('已撤销 · 1 项'));
    const readback = await runtime.stories.get(runtime.ownerId, storyId);
    undoneRevision = readback.revision;
    assert.equal(readback.revision, appliedRevision + 1);
    assert.equal(readback.state.world.decisionCards[0].name, '旧规则名');

    const directBase = await runtime.stories.get(runtime.ownerId, storyId);
    const directBefore = directBase.state.world.timeNote ?? null;
    await runtime.stories.appendAssistantMessages(runtime.ownerId, storyId, { base_revision: directBase.revision, messages: [{
      id: 'browser-direct-assistant-edit', role: 'assistant', type: 'assistant_response', content: '记录新的世界时间说明。', timestamp: new Date().toISOString(),
      metadata: { mode: 'archive_assistant', unified_story: true, story_id: storyId, story_revision: directBase.revision, apply_revision: directBase.revision + 1, actions_stale: false, actions: [{ type: 'edit_world', summary: '记录浏览器验收时间说明', patch: { timeNote: '浏览器直接助手状态修改' } }], applied_actions: [] },
    }] });
    await page.locator('#story-mode-switch [data-story-mode="assistant"]').click();
    const previewDirect = page.locator('#assistant-message-list .archive-action-card button').filter({ hasText: '预览并应用建议' });
    await previewDirect.waitFor({ state: 'visible' });
    await previewDirect.click();
    const confirmDirectPreview = page.locator('#assistant-message-list .archive-action-card button').filter({ hasText: '确认应用建议' });
    await confirmDirectPreview.waitFor({ state: 'visible' });
    await confirmDirectPreview.click();
    await page.locator('#app-dialog[open]').waitFor({ state: 'visible' });
    await page.locator('#app-dialog-confirm').click();
    const directAppliedButton = page.locator('#assistant-message-list .archive-action-card button').filter({ hasText: '已应用到故事' });
    await directAppliedButton.waitFor({ state: 'visible' });
    const directRequestId = `assistant:${storyId}:browser-direct-assistant-edit:0`;
    const directReceipt = await api(`/api/v1/stories/${encodeURIComponent(storyId)}/commands/${encodeURIComponent(directRequestId)}`);
    assert.equal(directReceipt.status, 'applied');
    assert.equal(directReceipt.changes[0].before, directBefore);
    assert.equal(directReceipt.changes[0].after, '浏览器直接助手状态修改');
    directAppliedRevision = (await runtime.stories.get(runtime.ownerId, storyId)).revision;
    await page.locator('#assistant-message-list .archive-action-card button').filter({ hasText: '撤销这项修改' }).click();
    await waitFor(async () => (await page.locator('#assistant-message-list .archive-action-card').textContent()).includes('已撤销'));
    const directReadback = await runtime.stories.get(runtime.ownerId, storyId);
    directUndoneRevision = directReadback.revision;
    assert.equal(directUndoneRevision, directAppliedRevision + 1);
    assert.equal(directReadback.state.world.timeNote ?? null, directBefore);
    assert.equal((await api(`/api/v1/stories/${encodeURIComponent(storyId)}/commands/${encodeURIComponent(directRequestId)}`)).status, 'undone');
    assert.deepEqual(browserErrors, [], `unexpected browser errors: ${browserErrors.join('\n')}`);
    await page.screenshot({ path: path.join(evidenceDir, 'authoring-undo.png'), fullPage: true });
    await page.screenshot({ path: path.join(evidenceDir, 'assistant-state-undo.png'), fullPage: true });
    passed = true;
    console.log(JSON.stringify({
      case_id: 'T39.authoring-and-direct-assistant-receipt-ui-undo', browser: 'chromium', browser_version: browserVersion,
      story_id: storyId, applied_revision: appliedRevision, undone_revision: undoneRevision,
      direct_applied_revision: directAppliedRevision, direct_undone_revision: directUndoneRevision,
      receipt_before_after_visible: true, receipt_status_after_undo: 'undone', browser_errors: browserErrors, evidence_dir: evidenceDir,
    }));
  } catch (error) {
    testError = error;
    throw error;
  } finally {
    await context?.close().catch(() => {});
    await browser?.close().catch(() => {});
    await runtimeContext.cleanup();
    await writeFile(path.join(evidenceDir, 'browser-result.json'), JSON.stringify({
      case_id: 'T39.authoring-and-direct-assistant-receipt-ui-undo', passed, browser_version: browserVersion,
      workspace_id: workspaceId || null, story_id: storyId || null, applied_revision: appliedRevision,
      undone_revision: undoneRevision, direct_applied_revision: directAppliedRevision, direct_undone_revision: directUndoneRevision,
      browser_errors: browserErrors, failure: testError?.message || null,
    }, null, 2));
  }
});
