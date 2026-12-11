import test from 'node:test';
import assert from 'node:assert/strict';
import { StoryPrefetchService, buildPrefetchQueue } from '../../server/services/story-prefetch-service.mjs';
import { codepointLength } from '../../shared/domain/source-text.mjs';
import { CHAPTER_PREPARATION_SCHEMA_VERSION } from '../fixtures/retired-preparation-schema.mjs';
import { createHash } from 'node:crypto';

const sha = (text) => createHash('sha256').update(text).digest('hex');

function harness({ text = '甲😀乙。'.repeat(100), artifactRows = [], cursor = 0 } = {}) {
  const chapter = {
    id: 'chapter-1', document_id: 'doc-1', source_revision: 'source-r1', chapter_index: 0,
    title: '第一章', blob_hash: 'blob-1', text_hash: sha(text), codepoint_length: codepointLength(text)
  };
  const state = {
    revision: 3,
    session_id: 'story-1',
    source_binding: { document_id: 'doc-1', source_version_id: 'source-v1', document_revision: 'source-r1' },
    generation_epoch: 4,
    settings_revision: 2,
    settings: { lookahead_rounds: 2, advance_chars: 20 },
    cursor: {
      chapter_index: 0,
      next_offset: cursor,
      active_window: { consumption_range: { start: cursor, end: Math.min(codepointLength(text), cursor + 20) } }
    }
  };
  const story = { id: 'story-1', status: 'active', revision: 3, current_branch_id: 'main', document_id: 'doc-1', state };
  const batchRows = new Map();
  const events = [];
  const currentJob = { id: 'prefetch-1', owner_id: 'owner-1', status: 'running', cancel_requested: 0 };
  const db = {
    async get(sql, params = []) {
      if (sql.includes('FROM documents')) return { id: 'doc-1', owner_id: 'owner-1', source_revision: 'source-r1' };
      if (sql.includes('FROM source_versions')) return { id: 'source-v1', document_id: 'doc-1', revision: 'source-r1', normalizer_version: 'v1' };
      if (sql.includes('FROM job_batches')) {
        const row = batchRows.get(`${params[0]}:${params[1]}`);
        return row ? { request_json: row.request_json, result_json: row.result_json, status: row.status } : null;
      }
      throw new Error(`Unexpected get query: ${sql}`);
    },
    async all(sql, params = []) {
      if (sql.includes('FROM chapters')) return [{ ...chapter }];
      if (sql.includes('FROM artifacts')) return artifactRows.filter((row) => row.owner_id === params[0] && row.document_id === params[1] && row.logical_key === params[2]);
      if (sql.includes('FROM job_batches')) return [...batchRows.values()].filter((row) => row.job_id === params[0]);
      throw new Error(`Unexpected all query: ${sql}`);
    },
    async run(sql, params = []) {
      if (sql.includes('INSERT INTO job_batches')) {
        const [id, jobId, batchIndex, requestJson, resultJson, createdAt, updatedAt] = params;
        batchRows.set(`${jobId}:${batchIndex}`, { id, job_id: jobId, batch_index: batchIndex, status: 'result_saved', request_json: requestJson, result_json: resultJson, created_at: createdAt, updated_at: updatedAt });
        return { changes: 1 };
      }
      throw new Error(`Unexpected run query: ${sql}`);
    }
  };
  const jobs = {
    async enqueue(ownerId, kind, scope, key, request) {
      return { id: currentJob.id, owner_id: ownerId, kind, status: 'queued', request, request_id: key, idempotency_scope: scope };
    },
    async get() { return { ...currentJob }; },
    async event(ownerId, jobId, type, payload) {
      events.push({ owner_id: ownerId, job_id: jobId, type, payload });
      if (type === 'progress' && payload.current === 1 && currentJob.cancel_after_first_window) currentJob.cancel_requested = 1;
    }
  };
  const stories = { async get() { return structuredClone(story); } };
  const blobs = { async get() { return Buffer.from(text, 'utf8'); } };
  const service = new StoryPrefetchService({ db, blobs, stories, jobs });
  return { service, story, state, chapter, currentJob, batchRows, events, db };
}

test('R=0 produces only the current text window and persists it without changing the story snapshot', async () => {
  const h = harness({ cursor: 2 });
  const before = structuredClone(h.story.state);
  const queued = await h.service.enqueue('owner-1', { session_id: 'story-1', lookahead_rounds: 0, advance_chars: 20, request_id: 'prefetch-r0' });
  assert.equal(queued.status, 'queued');
  const result = await h.service.execute({ id: queued.job_id, owner_id: 'owner-1', kind: 'story_prefetch', request: {
    session_id: 'story-1', base_revision: 3, branch_id: 'main', generation_epoch: 4, settings_revision: 2,
    document_id: 'doc-1', document_revision: 'source-r1', source_version_id: 'source-v1', chapter_index: 0, source_cursor: 2,
    lookahead_rounds: 0, advance_chars: 20, auto_prepare_next_chapter: true
  } });
  assert.equal(result.current_window.state, 'text_ready');
  assert.equal(result.future_windows.length, 0);
  assert.equal(result.current_window.consumption_range.start, 2);
  assert.equal(codepointLength(result.current_window.text), result.current_window.char_count);
  assert.equal(h.batchRows.size, 1);
  assert.deepEqual(h.story.state, before);
});

test('prefetch refuses a window size that differs from the size frozen into the story', async () => {
  const h = harness();
  await assert.rejects(
    () => h.service.enqueue('owner-1', { session_id: 'story-1', lookahead_rounds: 0, advance_chars: 10 }),
    { code: 'story_window_size_conflict' }
  );
});

test('R is clamped to 8 and yields no more than eight future windows', () => {
  const text = '字'.repeat(1000);
  const chapter = { id: 'chapter-1', chapter_index: 0, text, text_hash: sha(text), codepoint_length: codepointLength(text) };
  const queue = buildPrefetchQueue({
    document: { id: 'doc-1', source_revision: 'r1', normalizer_version: 'v1' },
    chapters: [chapter], chapterIndex: 0, sourceCursor: 0, lookaheadRounds: 100, advanceChars: 50
  });
  assert.equal(queue.future_windows.length, 8);
  assert.equal(queue.current_window.role, 'current');
  assert.ok(queue.future_windows.every((window) => window.role === 'future'));
  assert.equal(queue.current_window.consumption_range.start, 0);
  for (let index = 1; index < queue.future_windows.length; index += 1) {
    assert.equal(queue.future_windows[index - 1].consumption_range.end, queue.future_windows[index].consumption_range.start);
  }
});

test('queue builder accepts a bounded chapter page whose first index is not zero', () => {
  const make = (index) => {
    const text = `第${index + 1}章正文。`;
    return { id: `chapter-${index}`, chapter_index: index, text, text_hash: sha(text), codepoint_length: codepointLength(text) };
  };
  const queue = buildPrefetchQueue({
    document: { id: 'doc-1', source_revision: 'r1', normalizer_version: 'v1' },
    chapters: [make(5), make(6), make(7)], chapterIndex: 5, sourceCursor: 0, lookaheadRounds: 2, advanceChars: 50
  });
  assert.equal(queue.current_window.consumption_range.chapter_index, 5);
  assert.equal(queue.future_windows[0].consumption_range.chapter_index, 6);
  assert.equal(queue.future_windows[1].consumption_range.chapter_index, 7);
});

test('raw cache ignores even a matching legacy synopsis and does not expose its facts', async () => {
  const text = '甲乙丙丁戊己庚辛壬癸'.repeat(40);
  const h = harness({ text });
  const data = {
    schema_version: CHAPTER_PREPARATION_SCHEMA_VERSION,
    status: 'ready',
    source: { document_id: 'doc-1', document_revision: 'source-r1', chapters: [{ chapter_id: 'chapter-1', text_sha256: sha(text) }] },
    chapter: { chapter_id: 'chapter-1', text_sha256: sha(text) },
    coverage: { complete: true },
    generation: { generation_key: 'fixture-key' },
    facts: [{ id: 'fact-before', reveal_at: { chapter_index: 0, source_offset: 5 } }, { id: 'fact-after', reveal_at: { chapter_index: 0, source_offset: 25 } }],
    events: [{ id: 'event-before', source_order: 3 }, { id: 'event-after', source_order: 30 }],
    sentence_cards: [{ id: 'sentence-before', source_order: 4, citations: [{ start: 4, end: 8, quote: '前段引文' }] }, { id: 'sentence-after', source_order: 21, citations: [{ start: 20, end: 24, quote: '后段引文' }] }],
    person_candidates: [{ id: 'person-before', source_order: 4 }, { id: 'person-after', source_order: 40 }]
  };
  const mismatched = { id: 'wrong-source', owner_id: 'owner-1', document_id: 'doc-1', logical_key: 'chapter:chapter-1', revision: 9, status: 'ready', data_json: JSON.stringify({ ...data, source: { ...data.source, document_revision: 'source-old' } }) };
  const matching = { id: 'artifact-1', owner_id: 'owner-1', document_id: 'doc-1', logical_key: 'chapter:chapter-1', revision: 4, status: 'ready', data_json: JSON.stringify(data) };
  h.db.all = async (sql, params = []) => {
    if (sql.includes('FROM chapters')) return [{ ...h.chapter, text }];
    if (sql.includes('FROM artifacts')) return [mismatched, matching].filter((row) => row.owner_id === params[0] && row.document_id === params[1] && row.logical_key === params[2]);
    if (sql.includes('FROM job_batches')) return [...h.batchRows.values()].filter((row) => row.job_id === params[0]);
    throw new Error(`Unexpected all query: ${sql}`);
  };
  const result = await h.service.execute({ id: 'prefetch-1', owner_id: 'owner-1', kind: 'story_prefetch', request: {
    session_id: 'story-1', base_revision: 3, branch_id: 'main', generation_epoch: 4, settings_revision: 2,
    document_id: 'doc-1', document_revision: 'source-r1', source_version_id: 'source-v1', chapter_index: 0, source_cursor: 0,
    lookahead_rounds: 2, advance_chars: 20, auto_prepare_next_chapter: true
  } });
  for(const window of [result.current_window,...result.future_windows]){
    assert.equal(window.state,'text_ready');assert.equal(window.artifact_id,'');
    for(const key of ['facts','events','sentence_cards','character_candidates'])assert.deepEqual(window[key],[]);
    assert.equal(window.author_overview,undefined);
  }
  assert.equal(result.cache.interpreted_windows,0);
});

test('cancellation leaves completed window checkpoints for a later idempotent resume', async () => {
  const h = harness({ text: '字'.repeat(200) });
  h.currentJob.cancel_after_first_window = true;
  const request = {
    session_id: 'story-1', base_revision: 3, branch_id: 'main', generation_epoch: 4, settings_revision: 2,
    document_id: 'doc-1', document_revision: 'source-r1', source_version_id: 'source-v1', chapter_index: 0, source_cursor: 0,
    lookahead_rounds: 3, advance_chars: 20, auto_prepare_next_chapter: true
  };
  await assert.rejects(() => h.service.execute({ id: 'prefetch-1', owner_id: 'owner-1', kind: 'story_prefetch', request }), { code: 'cancelled' });
  assert.equal(h.batchRows.size, 1);
  const firstCheckpointId = h.batchRows.get('prefetch-1:0').id;
  h.currentJob.cancel_requested = 0;
  h.currentJob.cancel_after_first_window = false;
  const resumed = await h.service.execute({ id: 'prefetch-1', owner_id: 'owner-1', kind: 'story_prefetch', request });
  assert.equal(resumed.future_windows.length, 3);
  assert.equal(h.batchRows.size, 4);
  assert.equal(h.batchRows.get('prefetch-1:0').id, firstCheckpointId);
  assert.equal(h.events.filter((event) => event.type === 'progress').length, 5);
});

test('ready windows are reusable only for the current frozen revision or the immediate chapter-end transition', async () => {
  const range = { chapter_index: 1, chapter_sha256: 'chapter-hash-2', document_revision: 'source-r1', start: 0, end: 4 };
  const window = { window_id: 'window-2', role: 'future', state: 'text_ready', text: '第二章。', char_count: 4, consumption_range: range };
  const job = {
    request_json: JSON.stringify({ cache_format:'raw-v2', session_id: 'story-1', base_revision: 3, branch_id: 'main', generation_epoch: 4, settings_revision: 2, document_id: 'doc-1', document_revision: 'source-r1', source_version_id: 'source-v1', chapter_index: 0 }),
    result_json: JSON.stringify({ status: 'ready', future_windows: [window], current_window: {} })
  };
  const db = { async all() { return [job]; } };
  const service = new StoryPrefetchService({ db, blobs: {}, stories: {}, jobs: {} });
  const beforeTurn = {
    id: 'story-1', revision: 3, current_branch_id: 'main', document_id: 'doc-1',
    state: { generation_epoch: 4, settings_revision: 2, source_binding: { document_revision: 'source-r1', source_version_id: 'source-v1' }, cursor: { chapter_index: 0, chapter_end: false } }
  };
  const preparedBeforeTurn = await service.nextPreparedWindow('owner-1', beforeTurn, { chapterIndex: 1, start: 0, chapterHash: 'chapter-hash-2' });
  assert.equal(preparedBeforeTurn.role, 'current');
  assert.equal(preparedBeforeTurn.window_id, window.window_id);

  const afterFinalTurn = structuredClone(beforeTurn);
  afterFinalTurn.revision = 4;
  afterFinalTurn.state.generation_epoch = 5;
  afterFinalTurn.state.cursor.chapter_end = true;
  const preparedAtChapterEnd = await service.nextPreparedWindow('owner-1', afterFinalTurn, { chapterIndex: 1, start: 0, chapterHash: 'chapter-hash-2', followingTurn: true });
  assert.equal(preparedAtChapterEnd.window_id, window.window_id);
  assert.equal(await service.nextPreparedWindow('owner-1', afterFinalTurn, { chapterIndex: 1, start: 0, chapterHash: 'chapter-hash-2' }), null, 'stale cache cannot cross arbitrary edits or navigation');
});
