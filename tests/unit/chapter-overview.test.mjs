import test from 'node:test';
import assert from 'node:assert/strict';
import { adaptChapterOverview } from '../fixtures/retired-chapter-overview.mjs';

function preparedChapter(overrides = {}) {
  return {
    schema_version: 'chapter-preparation-v5',
    status: 'ready',
    source: { document_id: 'doc-1', document_revision: 'source-r1' },
    chapter: {
      chapter_id: 'chapter-1', chapter_index: 0, title: '雨夜', text_sha256: 'sha256:chapter',
      codepoint_length: 100, location: '中途地点'
    },
    synopsis: {
      text: '全章摘要：开场在旧站，后来转到仓库，末尾仍有未解线索。',
      location: '另一处中途地点',
      citations: [{ document_id: 'doc-1', document_revision: 'source-r1', chapter_id: 'chapter-1', chapter_index: 0, start: 0, end: 8, quote: '旧站到仓库' }],
      events: [
        { order: 1, condition: '先有争执', event: '人物离开车站', location: '车站' },
        { order: 1, condition: '之后', event: '人物进入仓库', location: '仓库' }
      ]
    },
    route_beats: [
      { id: 'beat-late', chapter_id: 'chapter-1', phase: '章末', summary: '仓库里发现账本', source_order: 80, source_end: 92, citations: [{ chapter_id: 'chapter-1', start: 80, end: 92, quote: '发现账本' }] },
      { id: 'beat-open', chapter_id: 'chapter-1', phase: '开端', summary: '两人在车站争执', source_order: 0, source_end: 12, citations: [{ chapter_id: 'chapter-1', start: 0, end: 12, quote: '车站争执' }] },
      { id: 'beat-crossing-offset', chapter_id: 'chapter-1', phase: '推进', summary: '偏移之后才完成的动作', source_order: 35, source_end: 45, citations: [{ chapter_id: 'chapter-1', start: 35, end: 45, quote: '跨过当前偏移' }] },
      { id: 'beat-middle', chapter_id: 'chapter-1', phase: '推进', summary: '人物离开车站', source_order: 40, source_end: 55, citations: [{ chapter_id: 'chapter-1', start: 40, end: 55, quote: '离开车站' }] },
      { id: 'future-other-chapter', chapter_id: 'chapter-2', phase: '推进', summary: '其他章节内容', source_order: 0, citations: [] }
    ],
    events: [],
    facts: [],
    ...overrides
  };
}

test('author projection adapts only explicit v5 content and orders positioned route beats', () => {
  const artifact = preparedChapter();
  const before = structuredClone(artifact);
  const overview = adaptChapterOverview(artifact);

  assert.deepEqual(overview.timeline.map(({ id, source_order }) => [id, source_order]), [
    ['beat-open', 0], ['beat-crossing-offset', 35], ['beat-middle', 40], ['beat-late', 80]
  ]);
  assert.equal(overview.synopsis.text, '全章摘要：开场在旧站，后来转到仓库，末尾仍有未解线索。');
  assert.deepEqual(overview.unpositioned_events.map(({ order, event, source_order }) => [order, event, source_order]), [
    [1, '人物离开车站', null], [1, '人物进入仓库', null]
  ]);
  assert.deepEqual(overview.opening, { status: 'not_provided', location: null });
  assert.deepEqual(overview.ending, { status: 'not_provided' });
  assert.deepEqual(overview.unresolved_clues, { status: 'not_provided', items: [] });
  assert.equal(JSON.stringify(overview).includes('中途地点'), false);
  assert.equal(overview.source.document_revision, 'source-r1');
  assert.equal(Object.hasOwn(overview.synopsis.citations[0], 'quote'), false);
  assert.deepEqual(artifact, before);
});

test('actor projection includes only positioned events from the requested chapter up to its source offset', () => {
  const overview = adaptChapterOverview(preparedChapter(), {
    perspective: 'actor', chapterIndex: 0, sourceOffset: 40
  });

  assert.deepEqual(overview.timeline.map(({ id }) => id), ['beat-open']);
  assert.equal(Object.hasOwn(overview, 'synopsis'), false);
  assert.equal(Object.hasOwn(overview, 'unpositioned_events'), false);
  assert.equal(JSON.stringify(overview).includes('发现账本'), false);
  assert.equal(JSON.stringify(overview).includes('偏移之后才完成的动作'), false);
  assert.equal(JSON.stringify(overview).includes('全章摘要'), false);
  assert.equal(overview.omitted.some((item) => item.field === 'synopsis'), true);
  assert.equal(overview.omitted.some((item) => item.field === 'unpositioned_events'), true);
});

test('author budget preserves synopsis first and explicitly reports trimmed content', () => {
  const overview = adaptChapterOverview(preparedChapter(), { maxChars: 10 });

  assert.equal(overview.synopsis.status, 'truncated');
  assert.equal(Array.from(overview.synopsis.text).length, 10);
  assert.equal(overview.timeline.length, 0);
  assert.equal(overview.budget.remaining_chars, 0);
  assert(overview.omitted.some((item) => item.field === 'synopsis.text' && item.reason === 'max_chars'));
  assert(overview.omitted.some((item) => item.field === 'timeline' && item.reason === 'max_chars'));
});

test('actor budget keeps the nearest eligible route beat and marks a shortened summary', () => {
  const overview = adaptChapterOverview(preparedChapter(), {
    perspective: 'actor', chapterIndex: 0, sourceOffset: 92, maxChars: 5
  });

  assert.deepEqual(overview.timeline.map(({ id, summary, truncated }) => [id, summary, truncated]), [
    ['beat-late', '仓库里发现', true]
  ]);
  assert(overview.omitted.some((item) => item.field === 'timeline[3].summary' && item.reason === 'max_chars'));
});

test('actor projection fails closed for a missing or out-of-range source offset', () => {
  for (const sourceOffset of [undefined, 101]) {
    const overview = adaptChapterOverview(preparedChapter(), { perspective: 'actor', sourceOffset });
    assert.deepEqual(overview.timeline, []);
    assert(overview.omitted.some((item) => item.reason === 'valid_chapter_source_offset_required'));
  }
});

test('actor projection fails closed for missing, mismatched, and future segment source refs', () => {
  const artifact = preparedChapter({
    chapter_segments: [
      { id: 'past', title: '已发生', summary: '到达书店', source_ref: { document_id: 'doc-1', source_revision: 'source-r1', chapter_id: 'chapter-1', chapter_index: 0, offset_basis: 'source_normalized_v1', start: 0, end: 12 } },
      { id: 'future', title: '未来段', summary: '发现账本', source_ref: { document_id: 'doc-1', source_revision: 'source-r1', chapter_id: 'chapter-1', chapter_index: 0, offset_basis: 'source_normalized_v1', start: 50, end: 60 } },
      { id: 'missing', title: '无坐标段', summary: '未定位内容' },
      { id: 'wrong-source', title: '错源段', summary: '另一个版本的内容', source_ref: { document_id: 'doc-1', source_revision: 'source-r2', chapter_id: 'chapter-1', chapter_index: 0, offset_basis: 'source_normalized_v1', start: 20, end: 30 } }
    ]
  });

  const actor = adaptChapterOverview(artifact, { perspective: 'actor', chapterIndex: 0, sourceOffset: 40 });

  assert.deepEqual(actor.chapter_segments.map(({ id }) => id), ['past']);
  assert.equal(JSON.stringify(actor).includes('发现账本'), false);
  assert.equal(JSON.stringify(actor).includes('未定位内容'), false);
  assert.equal(JSON.stringify(actor).includes('另一个版本的内容'), false);
  assert(actor.omitted.some((item) => item.field === 'chapter_segments' && item.reason === 'invalid_source_ref' && item.omitted_count === 2));
});

test('author projection retains cited opening, ending, clues, and positioned events while actor projection hides later facts', () => {
  const artifact = preparedChapter();
  const cite = (start, end, quote) => [{
    document_id: 'doc-1', document_revision: 'source-r1', chapter_id: 'chapter-1',
    chapter_index: 0, start, end, quote
  }];
  artifact.overview = {
    opening: { location: '旧车站入口', citations: cite(0, 5, '旧车站') },
    ending: { state: '她决定查明寄件人', citations: cite(80, 92, '决定查明寄件人') },
    unresolved_clues: [{ text: '车票地址的寄件人身份不明', citations: cite(10, 18, '陌生地址') }]
  };
  artifact.synopsis.events = [
    { order: 1, condition: '阿青发现线索', event: '车票背面写着陌生地址', source_order: 10, source_end: 18, citations: cite(10, 18, '陌生地址') },
    { order: 2, condition: '她作出决定', event: '决定查明寄件人', source_order: 80, source_end: 92, citations: cite(80, 92, '决定查明寄件人') }
  ];

  const author = adaptChapterOverview(artifact);
  assert.deepEqual(author.opening, { status: 'available', location: '旧车站入口', citations: [{
    document_id: 'doc-1', document_revision: 'source-r1', chapter_id: 'chapter-1', chapter_index: 0, start: 0, end: 5
  }] });
  assert.deepEqual(author.ending, { status: 'available', state: '她决定查明寄件人', citations: [{
    document_id: 'doc-1', document_revision: 'source-r1', chapter_id: 'chapter-1', chapter_index: 0, start: 80, end: 92
  }] });
  assert.equal(author.unresolved_clues.status, 'available');
  assert.equal(author.unresolved_clues.items[0].text, '车票地址的寄件人身份不明');
  assert.deepEqual(author.timeline.map(({ summary, source_order }) => [summary, source_order]), [
    ['阿青发现线索：车票背面写着陌生地址', 10],
    ['她作出决定：决定查明寄件人', 80]
  ]);
  assert.equal(Object.hasOwn(author.timeline[0].citations[0], 'quote'), false);

  const actor = adaptChapterOverview(artifact, { perspective: 'actor', chapterIndex: 0, sourceOffset: 20 });
  assert.deepEqual(actor.timeline.map(({ summary, source_order }) => [summary, source_order]), [
    ['阿青发现线索：车票背面写着陌生地址', 10]
  ]);
  assert.equal(JSON.stringify(actor).includes('决定查明寄件人'), false);
  assert.equal(JSON.stringify(actor).includes('旧车站入口'), false);
  assert.equal(JSON.stringify(actor).includes('寄件人身份不明'), false);
  assert.deepEqual(actor.opening, { status: 'not_provided', location: null });
  assert.deepEqual(actor.ending, { status: 'not_provided' });
  assert.deepEqual(actor.unresolved_clues, { status: 'not_provided', items: [] });
});

test('adapter rejects unsupported schemas and cross-chapter requests', () => {
  assert.throws(() => adaptChapterOverview(preparedChapter({ schema_version: 'chapter-preparation-v6' })), /仅支持 chapter-preparation-v5/u);
  assert.throws(() => adaptChapterOverview(preparedChapter(), { chapterIndex: 1 }), /章节不匹配/u);
});
