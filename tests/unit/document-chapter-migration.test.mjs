import test from 'node:test';
import assert from 'node:assert/strict';
import { isChapterHeading, sliceDocumentChapters, previewChapterReslicing, mapChapterCoordinate } from '../../server/services/document-chapter-migration.mjs';

test('isChapterHeading recognizes standard, zhengwen prefixed, and xuzhang headings', () => {
  assert.equal(isChapterHeading('正文 第001章 风火镇'), true);
  assert.equal(isChapterHeading('第1章 死亡降临'), true);
  assert.equal(isChapterHeading('序章 开始'), true);
  assert.equal(isChapterHeading('Chapter 1 The Beginning'), true);
  assert.equal(isChapterHeading('正文中的一句话 第1章 并不是标题'), false);
  assert.equal(isChapterHeading('普通段落'), false);
});

test('sliceDocumentChapters detects prefix duplicate chapters without dropping content', () => {
  const text = [
    '第1章 死亡降临',
    '一股刺痛突然涌向我的后背。女生长得娇小可爱。',
    '第1章 死亡降临',
    '一股刺痛突然涌向我的后背。女生长得娇小可爱。男生目光横扫了一圈说道。接下来发生了更多事情。',
    '第2章 难逃厄运',
    '第二天到了。'
  ].join('\n\n');

  const sliced = sliceDocumentChapters(text);
  assert.equal(sliced.length, 2);
  assert.equal(sliced[0].title, '第1章 死亡降临');
  assert.equal(sliced[0].anomaly, 'prefix_duplicate_merged');
  assert.equal(sliced[1].title, '第2章 难逃厄运');
});

test('mapChapterCoordinate maps coordinate deterministically by unique quote', () => {
  const oldChapters = [
    { title: '全文', text: '巨型文本中包含花季的美丽这一句话。' }
  ];
  const newChapters = [
    { title: '正文 第001章', text: '普通段落。' },
    { title: '正文 第038章', text: '在这一章里，出现了花季的美丽，十分动人。' }
  ];

  const coordinate = {
    chapter_index: 0,
    start: 10,
    end: 15,
    quote: '花季的美丽'
  };

  const mapped = mapChapterCoordinate(oldChapters, newChapters, coordinate);
  assert.equal(mapped.status, 'mapped');
  assert.equal(mapped.newCoordinate.chapter_index, 1);
  assert.equal(mapped.newCoordinate.start, 9);
});

test('mapChapterCoordinate marks conflict when quote matches multiple chapters', () => {
  const oldChapters = [
    { title: '全文', text: '两处重复。' }
  ];
  const newChapters = [
    { title: '第1章', text: '出现两处重复。' },
    { title: '第2章', text: '也出现两处重复。' }
  ];

  const coordinate = {
    chapter_index: 0,
    start: 0,
    end: 4,
    quote: '两处重复'
  };

  const mapped = mapChapterCoordinate(oldChapters, newChapters, coordinate);
  assert.equal(mapped.status, 'conflict');
  assert.equal(mapped.reason, 'ambiguous_quote_matches');
});
