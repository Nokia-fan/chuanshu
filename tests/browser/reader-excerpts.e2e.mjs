import test from 'node:test';
import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';
import { startBrowserTestRuntime } from './fixtures/browser-runtime.mjs';

const { chromium } = await import(pathToFileURL(process.env.CHUANSHU_TEST_PLAYWRIGHT_MODULE).href);

test('only the latest active excerpt navigation may move the reader or claim focus', { timeout: 30000 }, async t => {
  const ctx = await startBrowserTestRuntime();
  const { runtime, baseUrl } = ctx;
  const owner = runtime.ownerId;
  const ws = await runtime.library.createWorkspace(owner, { name: '书房' });
  const add = async (title, text) => (await runtime.documents.importText(owner, ws.id, { title, text })).document;
  const book = await add('岸边', '第一章 旧港\n岸边风起。\n\n第二章 新城\n街上有灯。');
  const other = await add('远行', '第一章 山路\n山路弯弯。');
  const browser = await chromium.launch({
    headless: true, executablePath: process.env.CHUANSHU_TEST_CHROMIUM_EXECUTABLE,
  });
  t.after(async () => { await browser.close(); await ctx.cleanup(); });
  const page = await browser.newPage();
  page.setDefaultTimeout(7000);
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.route('**/*', route => route.request().url().startsWith(baseUrl + '/') ? route.continue() : route.abort());
  await page.addInitScript(({ ws, book }) => localStorage.setItem('cs-book:' + ws, book), { ws: ws.id, book: book.id });
  await page.goto(baseUrl);
  const at = selector => page.locator(selector);
  const show = () => at('#excerpt-open').click();
  const close = () => page.keyboard.press('Escape');
  const reader = at('#reader-content');
  for (const [index, text] of ['岸边风起。', '街上有灯。'].entries()) {
    if (index) await at('#chapter-next').click();
    await reader.locator('p').filter({ hasText: text }).evaluate(p => getSelection().selectAllChildren(p));
    await show();
    await at('#excerpt-save').click();
    await at('#excerpt-list blockquote').filter({ hasText: text }).waitFor();
    await close();
  }

  // Hold real chapter reads independently, and await each actual click handler after releasing its response.
  let nextId = 0;
  const start = async index => {
    const button = at('#excerpt-list .secondary-button').nth(index);
    await button.evaluate(el => {
      const handler = el.onclick;
      el.onclick = event => { (window.reads ??= []).push(handler(event)); };
    });
    const id = nextId++;
    const held = Promise.withResolvers();
    await page.route('**/chapters/*/text?*', route => held.resolve(route), { times: 1 });
    await button.click();
    const route = await held.promise;
    return async (fail = false) => {
      if (fail) await route.fulfill({ status: 404, json: { error: { message: 'missing' } } });
      else await route.continue();
      await page.evaluate(id => window.reads[id], id);
    };
  };
  const snapshot = () => page.evaluate(() => ({
    chapter: document.querySelector('#chapter-select').value,
    title: document.querySelector('#reader-title').textContent,
    focus: document.activeElement.outerHTML.slice(0, 80),
    dialog: document.querySelector('#excerpt-dialog').open,
    scroll: document.querySelector('#main-panel').scrollTop,
  }));
  await show();
  const a = await start(0);
  const b = await start(1);
  await a();
  assert.equal((await snapshot()).dialog, true);
  await b();
  assert.equal(await page.evaluate(() => getSelection().toString()), '岸边风起。');

  await show();
  const unavailable = await start(0);
  const active = await start(1);
  await unavailable(true);
  assert.equal(await at('#excerpt-status').textContent(), '');
  await active();
  assert.equal(await page.evaluate(() => getSelection().toString()), '岸边风起。');

  await show();
  const removed = await start(0);
  await at('#excerpt-list .quiet-button').first().click();
  await at('#app-dialog-confirm').click();
  await at('#excerpt-status').filter({ hasText: '已删除' }).waitFor();
  const afterDelete = await snapshot();
  await removed();
  assert.deepEqual(await snapshot(), afterDelete);
  assert.equal(await at('#excerpt-list article').count(), 1);

  const closed = await start(0);
  await close();
  await show();
  const reopened = await snapshot();
  await closed();
  assert.deepEqual(await snapshot(), reopened);

  const switched = await start(0);
  await close();
  await at('[data-book-switch=reader]').selectOption(other.id);
  await reader.filter({ hasText: '山路弯弯' }).waitFor();
  const afterSwitch = await snapshot();
  await switched();
  assert.deepEqual(await snapshot(), afterSwitch);
  assert.deepEqual(errors, []);
});
