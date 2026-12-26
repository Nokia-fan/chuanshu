import test from 'node:test';
import assert from 'node:assert/strict';
import {
  excerptKey, matchesExcerpt, readExcerpts, selectedPassage, updateExcerpts,
} from '../../public/reader-excerpts.mjs';

const item = { chapterId: 'c1', title: '渡口', revision: 'r1', start: 12002, quote: '🌊海' };

test('excerpt selection maps UTF-16 boundaries across trimmed paragraphs to absolute source points', () => {
  const article = { contains: () => true };
  const text = (data, offset) => ({ nodeType: 3, data, parentNode: { parentNode: article, dataset: { offset } } });
  const range = {
    startContainer: text('🪶岸边', 2), startOffset: 2,
    endContainer: text('海🌊风', 10), endOffset: 3,
  };
  const raw = '　　🪶岸边\r\n\n　　海🌊风';
  assert.deepEqual(selectedPassage(article, range, raw, 12000), { start: 12003, quote: '岸边\r\n\n　　海🌊' });
  assert.equal(selectedPassage(article, { ...range, collapsed: true }, raw, 0), null);
  assert.equal(selectedPassage({ contains: () => false }, range, raw, 0), null);
  const long = text('舟'.repeat(501), 0);
  assert.throws(() => selectedPassage(article, {
    startContainer: long, startOffset: 0, endContainer: long, endOffset: 501,
  }, long.data, 0), /500/);
});

test('return checks the exact chapter, revision and original position even for duplicate phrases', () => {
  const page = { chapter_id: 'c1', source_revision: 'r1', start: 12000, text: '🪶岸🌊海 🌊海' };
  assert.ok(matchesExcerpt(item, page));
  assert.ok(!matchesExcerpt(item, { ...page, text: '🪶岸湖泊 🌊海' }));
  assert.ok(!matchesExcerpt(item, { ...page, chapter_id: 'c2' }));
  assert.ok(!matchesExcerpt(item, { ...page, source_revision: 'r2' }));
  assert.ok(!matchesExcerpt(item, { ...page, start: 13000 }));
});

test('local excerpts stay scoped and deduplicated, preserve damaged storage and report write failures', t => {
  const data = new Map();
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: {
    getItem: key => data.get(key), setItem: (key, value) => data.set(key, value), removeItem: key => data.delete(key),
  } });
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, 'localStorage', previous);
    else delete globalThis.localStorage;
  });
  const key = excerptKey('a:b', 'c');
  assert.ok(updateExcerpts(key, item));
  assert.ok(!updateExcerpts(key, item));
  assert.deepEqual(readExcerpts(key), [item]);
  assert.deepEqual(readExcerpts(excerptKey('a', 'b:c')), []);
  assert.deepEqual(readExcerpts(excerptKey('a:b', 'd')), []);
  assert.deepEqual(readExcerpts(excerptKey('x', 'c')), []);
  updateExcerpts(key, { ...item, start: 12005 });
  updateExcerpts(key, item, true);
  assert.deepEqual(readExcerpts(key), [{ ...item, start: 12005 }]);
  data.set(key, '[{}]');
  assert.throws(() => updateExcerpts(key, item), /读取/);
  assert.equal(data.get(key), '[{}]');
  data.clear();
  localStorage.setItem = () => { throw new Error('quota'); };
  assert.throws(() => updateExcerpts(key, item), /剩余空间/);
  assert.deepEqual(readExcerpts(key), []);
});
