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

test('prequel and main chapters retain their own numbering, titles and source order', () => {
  const titles = ['前传 第一章 风起', '前传：第二章雨落', '前传·第三回 归途', '正文 第1章 新篇', '第２章 再会'];
  const bodies = ['甲。', '乙。', '丙。', '丁。', '戊。'];
  const text = titles.flatMap((title, index) => [title, bodies[index]]).join('\r\n');
  const chapters = sliceDocumentChapters(text);
  assert.deepEqual(chapters.map(c => c.title), titles);
  assert.deepEqual(chapters.map(c => c.text), bodies);
  assert.equal(isChapterHeading('前传第一章讲的是旧事'), false);
  assert.equal(isChapterHeading('前传第二章中写道'), false);
  assert.equal(isChapterHeading('读到前传 第三章 时，他停了下来。'), false);
  assert.equal(isChapterHeading('前传'), false);
});

test('joined titles corroborate each other across Chinese and full-width ordinals, not prose references', () => {
  const text = ['第一章风起', '甲', '第二章雨落', '乙', '第九章初见', '丙', '第十章重逢', '丁',
    '第十一章归途', '戊', '第１２章到家', '己', '第十三章讲的是当天的事', '前传第十四章的情节很短。'].join('\n');
  const chapters = sliceDocumentChapters(text);
  assert.deepEqual(chapters.map(c => c.title), ['第一章风起', '第二章雨落', '第九章初见', '第十章重逢', '第十一章归途', '第１２章到家']);
  assert.equal(chapters.at(-1).text, '己 第十三章讲的是当天的事 前传第十四章的情节很短。');
  assert.equal(sliceDocumentChapters('第一章风起\n甲\n第三章雨落\n乙')[0].title, '全文');
  assert.equal(isChapterHeading('第一章风起'), false);
});

test('full-width outer chapter numbers keep a quoted story in the chapter body', () => {
  const text = '第１００章 旧书\n翻开书页\n第５章 往事\n书中故事\n第１０１章 归途\n回家';
  const chapters = sliceDocumentChapters(text);
  assert.deepEqual(chapters.map(c => c.title), ['第１００章 旧书', '第１０１章 归途']);
  assert.equal(chapters[0].text, '翻开书页 第５章 往事 书中故事');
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
