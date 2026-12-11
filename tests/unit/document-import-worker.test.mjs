import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Worker } from 'node:worker_threads';

async function parseBytes(t, bytes, filename = 'fixture.txt', contentType = 'text/plain') {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'chuanshu-import-'));
  const sourcePath = path.join(dir, filename);
  await writeFile(sourcePath, bytes);
  t.after(() => rm(dir, { recursive: true, force: true }));
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL('../../server/jobs/document-import-worker.mjs', import.meta.url), { workerData: { path: sourcePath, filename, contentType } });
    worker.once('message', (message) => { worker.terminate(); resolve(message); });
    worker.once('error', reject);
    worker.once('exit', (code) => { if (code !== 0) reject(new Error(`import worker exited with ${code}`)); });
  });
}

test('decodes UTF-8 BOM, normalizes line endings, and counts Unicode codepoints downstream', async (t) => {
  const parsed = await parseBytes(t, Buffer.from('\uFEFF第1章\r\n甲😀乙\r\n', 'utf8'));
  assert.equal(parsed.ok, true);
  assert.equal(parsed.encoding, 'utf-8-bom');
  assert.equal(parsed.chapters[0].text, '甲😀乙');
  assert.equal(Array.from(parsed.chapters[0].text).length, 3);
});

test('imports Chinese plain text without chapter headings and normalizes CRLF', async (t) => {
  const parsed = await parseBytes(t, Buffer.from('这是没有章节标题的中文正文。\r\n这是第二段内容。\r\n', 'utf8'));
  assert.equal(parsed.ok, true);
  assert.equal(parsed.chapters.length, 1);
  assert.equal(parsed.chapters[0].title, '全文');
  assert.match(parsed.chapters[0].text, /这是没有章节标题的中文正文。/u);
  assert.match(parsed.chapters[0].text, /这是第二段内容。/u);
  assert.equal(parsed.normalized.includes('\r'), false);
});

test('splits standalone 正文 chapter headings with ASCII or full-width spaces without misclassifying body text', async (t) => {
  const text = [
    '第1章 原有标题',
    '原章正文。',
    '正文 第001章 新标题',
    '新章正文。',
    '正文开头的普通叙述仍属于正文。',
    '正文 第001章后续叙述没有标题分隔符。',
    '正文 第001节 这不是章标题。',
    '正文\u3000第002章\u3000全角空格标题',
    '全角标题正文。',
  ].join('\n');
  const parsed = await parseBytes(t, Buffer.from(text, 'utf8'));

  assert.equal(parsed.ok, true);
  assert.deepEqual(parsed.chapters.map(({ title }) => title), [
    '第1章 原有标题',
    '正文 第001章 新标题',
    '正文\u3000第002章\u3000全角空格标题',
  ]);
  assert.match(parsed.chapters[0].text, /原章正文。/u);
  assert.match(parsed.chapters[1].text, /新章正文。/u);
  assert.match(parsed.chapters[1].text, /正文开头的普通叙述仍属于正文。/u);
  assert.match(parsed.chapters[1].text, /正文 第001章后续叙述没有标题分隔符。/u);
  assert.match(parsed.chapters[1].text, /正文 第001节 这不是章标题。/u);
  assert.equal(parsed.chapters[1].text.includes('全角标题正文。'), false);
  assert.match(parsed.chapters[2].text, /全角标题正文。/u);
});

test('decodes UTF-16LE and UTF-16BE BOM text', async (t) => {
  const text = '第1章\r\n中文正文😀';
  const le = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, 'utf16le')]);
  const bePayload = Buffer.from(text, 'utf16le');
  bePayload.swap16();
  const be = Buffer.concat([Buffer.from([0xfe, 0xff]), bePayload]);

  const parsedLe = await parseBytes(t, le, 'utf16le.txt');
  const parsedBe = await parseBytes(t, be, 'utf16be.txt');
  assert.equal(parsedLe.ok, true);
  assert.equal(parsedLe.encoding, 'utf-16le');
  assert.equal(parsedLe.chapters[0].text, '中文正文😀');
  assert.equal(parsedBe.ok, true);
  assert.equal(parsedBe.encoding, 'utf-16be');
  assert.equal(parsedBe.chapters[0].text, '中文正文😀');
});

test('decodes a valid GBK file when UTF-8 decoding fails', async (t) => {
  const parsed = await parseBytes(t, Buffer.from([0xd6, 0xd0, 0xce, 0xc4]));
  assert.equal(parsed.ok, true);
  assert.equal(parsed.encoding, 'gbk');
  assert.equal(parsed.chapters[0].text, '中文');
});

test('decodes a GB18030 four-byte character when the charset is declared', async (t) => {
  // U+20000 is encoded as 95 32 82 36 in GB18030.
  const parsed = await parseBytes(t, Buffer.from('95328236', 'hex'), 'gb18030.txt', 'text/plain; charset=gb18030');
  assert.equal(parsed.ok, true);
  assert.equal(parsed.encoding, 'gb18030');
  assert.equal(parsed.chapters[0].text, '𠀀');
});

test('rejects undecodable bytes instead of importing replacement characters', async (t) => {
  const parsed = await parseBytes(t, Buffer.from([0x81]));
  assert.equal(parsed.ok, false);
  assert.equal(parsed.error.code, 'invalid_encoding');
});

test('removes executable HTML blocks and extracts chapter headings', async (t) => {
  const parsed = await parseBytes(t, Buffer.from('<html><head><title>示例</title></head><body><script>secret()</script><h1>第1章 起点</h1><p>正文😀</p></body></html>'), 'fixture.html', 'text/html');
  assert.equal(parsed.ok, true);
  assert.equal(parsed.title, '示例');
  assert.equal(parsed.chapters[0].title, '第1章 起点');
  assert.equal(parsed.chapters[0].text.includes('secret'), false);
  assert.equal(parsed.chapters[0].text.includes('正文😀'), true);
});

test('imports several MiB of Chinese text without truncation', async (t) => {
  const text = '纯中文故事正文。'.repeat(300_000);
  const parsed = await parseBytes(t, Buffer.from(text, 'utf8'), '长篇中文.txt');
  assert.equal(Buffer.byteLength(text, 'utf8') > 3 * 1024 * 1024, true);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.chapters.length, 1);
  assert.equal(parsed.chapters[0].text.length, text.length);
  assert.equal(parsed.chapters[0].text.slice(0, 20), text.slice(0, 20));
  assert.equal(parsed.chapters[0].text.slice(-20), text.slice(-20));
});

test('accepts Chinese filenames through the worker file path', async (t) => {
  const parsed = await parseBytes(t, Buffer.from('中文文件名正文', 'utf8'), '书名与作者.txt');
  assert.equal(parsed.ok, true);
  assert.equal(parsed.chapters[0].text, '中文文件名正文');
});
