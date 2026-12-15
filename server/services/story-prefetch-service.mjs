import { createHash, randomUUID } from 'node:crypto';
import { canonicalJson } from '../../shared/schema/canonical.mjs';
import { codepointLength } from '../../shared/domain/source-text.mjs';
import { buildSourceWindow, DEFAULT_SOURCE_WINDOW_CHARS } from '../../shared/domain/source-window.mjs';
import { HttpError } from '../http/errors.mjs';

const now = () => new Date().toISOString();
const digest = (value) => createHash('sha256').update(value).digest('hex');
const MAX_LOOKAHEAD = 8;
const DEFAULT_ADVANCE_CHARS = DEFAULT_SOURCE_WINDOW_CHARS;
const MIN_ADVANCE_CHARS = 10;
const MAX_ADVANCE_CHARS = 20_000;

function boundedInteger(value, fallback, min, max) {
  const number = Number(value);
  return Number.isFinite(number) ? Math.max(min, Math.min(max, Math.trunc(number))) : fallback;
}

function createWindow(chapter, document, start, advanceChars, role, stepMode = 'chars', advanceParagraphs = 1) {
  return buildSourceWindow({ chapter, document, start, stepMode, advanceChars, advanceParagraphs, role });
}

export const DEFAULT_PREVIEW_CHARS = 2000;
function fail(status, code, message, details) {
  throw new HttpError(status, code, message, details);
}

export function buildPrefetchQueue({ document, chapters, chapterIndex, sourceCursor = 0, lookaheadRounds = 2, stepMode = 'chars', advanceChars = DEFAULT_ADVANCE_CHARS, advanceParagraphs = 1, autoPrepareNextChapter = true }) {
  const lookahead = boundedInteger(lookaheadRounds, 2, 0, MAX_LOOKAHEAD);
  const advance = boundedInteger(advanceChars, DEFAULT_ADVANCE_CHARS, MIN_ADVANCE_CHARS, MAX_ADVANCE_CHARS);
  const paras = Math.max(1, Math.min(50, Math.trunc(Number(advanceParagraphs) || 1)));
  const currentIndex = Number(chapterIndex);
  const currentPosition = chapters.findIndex((chapter) => Number(chapter.chapter_index) === currentIndex);
  if (!Number.isSafeInteger(currentIndex) || currentIndex < 0 || currentPosition < 0) {
    return { current_window: {}, future_windows: [], warning: '章节索引无效' };
  }

  let current = {};
  const future = [];
  let warning = '';
  for (let position = currentPosition; position < Math.min(chapters.length, currentPosition + lookahead + 1); position += 1) {
    const chapter = chapters[position];
    const chapterNumber = Number(chapter.chapter_index);
    if (position !== currentPosition && (!autoPrepareNextChapter || chapterNumber !== Number(chapters[position - 1].chapter_index) + 1)) break;
    if (!chapter.text) { warning = '遇到空章，请选择有效章节'; break; }
    const start = chapterNumber === currentIndex ? sourceCursor : 0;
    const windows = [];
    let offset = start;
    while (offset < chapter.codepoint_length && windows.length < lookahead + 1) {
      const role = chapterNumber === currentIndex && windows.length === 0 && Object.keys(current).length === 0 ? 'current' : 'future';
      const window = createWindow(chapter, document, offset, advance, role, stepMode, paras);
      if (!window) break;
      windows.push(window);
      offset = window.consumption_range.end;
    }
    for (const window of windows) {
      if (window.role === 'current' && Object.keys(current).length === 0) current = window;
      else {
        window.role = 'future';
        future.push(window);
      }
      if (future.length >= lookahead) break;
    }
    if (future.length >= lookahead) break;
  }
  return { current_window: current, future_windows: future, warning };
}

export class StoryPrefetchService {
  constructor({ db, blobs, stories, jobs }) {
    Object.assign(this, { db, blobs, stories, jobs });
  }

  async enqueue(ownerId, payload) {
    const sessionId = String(payload.session_id || '').trim();
    if (!sessionId) fail(400, 'story_required', '请选择要预读的故事。');
    const story = await this.stories.get(ownerId, sessionId);
    const state = story.state;
    if (story.status !== 'active') fail(409, 'story_not_active', '只有活动故事可以预读。');

    const lookahead = boundedInteger(payload.lookahead_rounds ?? state.settings.lookahead_rounds, 2, 0, MAX_LOOKAHEAD);
    const advance = boundedInteger(state.settings.advance_chars, DEFAULT_ADVANCE_CHARS, MIN_ADVANCE_CHARS, MAX_ADVANCE_CHARS);
    if (payload.advance_chars != null && boundedInteger(payload.advance_chars, advance, MIN_ADVANCE_CHARS, MAX_ADVANCE_CHARS) !== advance) {
      fail(409, 'story_window_size_conflict', '预读必须沿用这个故事的每轮原文窗口长度。');
    }
    const clientRequestId = String(payload.request_id || '').trim();
    if (clientRequestId.length > 200) fail(400, 'request_id_invalid', '预读请求标识无效。');
    const range = state.cursor?.active_window?.consumption_range || {};
    const identity = {
      session_id: sessionId,
      base_revision: Number(story.revision),
      branch_id: story.current_branch_id,
      generation_epoch: Number(state.generation_epoch || 0),
      document_id: story.document_id,
      document_revision: state.source_binding.document_revision,
      source_version_id: state.source_binding.source_version_id,
      chapter_index: Number(state.cursor.chapter_index),
      source_cursor: Number(range.start ?? state.cursor.next_offset ?? 0),
      cache_format: 'raw-v2', lookahead_rounds: lookahead,
      advance_chars: advance,
      auto_prepare_next_chapter: payload.auto_prepare_next_chapter ?? state.settings.auto_prepare_next_chapter ?? true,
      settings_revision: Number(state.settings_revision || 1)
    };
    // Identical prefetches across tabs/devices share the same durable job and cache.
    const requestId = `prefetch_${digest(canonicalJson(identity)).slice(0, 48)}`;
    const request = { ...identity, request_id: requestId };
    const job = await this.jobs.enqueue(ownerId, 'story_prefetch', `story:${sessionId}:prefetch`, requestId, request);
    return { job_id: job.id, status: job.status, request_id: requestId, lookahead_rounds: lookahead };
  }

  async lookaheadForTurn(ownerId, story, currentWindow, lookaheadRounds = 2, {authorView = false, maxChars = DEFAULT_PREVIEW_CHARS} = {}) {
    const range = currentWindow?.consumption_range;
    if (!range?.chapter_id || !currentWindow?.text) return [];
    if (Number(lookaheadRounds) === 0) return [];
    // Author preview has its own budget. It never determines a turn boundary.
    let remaining = maxChars;
    const result = [];
    for (let index = Number(range.chapter_index); remaining > 0; index++) {
      const row = await this.db.get('SELECT * FROM chapters WHERE document_id=? AND source_revision=? AND chapter_index=?',
        [story.document_id, story.state.source_binding.document_revision, index]);
      if (!row) {
        if (index === Number(range.chapter_index)) fail(409, 'story_window_conflict', '找不到预读起点的绑定章节。');
        break;
      }
      const text = (await this.blobs.get(row.blob_hash)).toString('utf8');
      const points = Array.from(text);
      if (digest(text) !== row.text_hash || points.length !== row.codepoint_length)
        fail(409, 'chapter_source_integrity_failed', '后续预读原文与固定来源校验不一致。');
      const start = index === Number(range.chapter_index) ? Number(range.end) : 0;
      if (!Number.isSafeInteger(start) || start < 0 || start > points.length ||
          (index === Number(range.chapter_index) && (row.id !== range.chapter_id || row.text_hash !== range.chapter_sha256)))
        fail(409, 'story_window_conflict', '预读起点与绑定章节不一致。');
      const end = Math.min(start + remaining, points.length);
      if (end > start) result.push({window_id: digest([row.id,row.text_hash,start,end].join(':')), chapter_index:index,
        chapter_title:row.title, start, end, text:points.slice(start,end).join('')});
      remaining -= end - start;
      if (!authorView && story.state.settings?.auto_prepare_next_chapter === false) break;
    }
    return result;
  }

  async execute(job) {
    if (job.kind !== 'story_prefetch') fail(409, 'story_prefetch_job_required', '任务不是故事预读任务。');
    const request = job.request || JSON.parse(job.request_json || '{}');
    const story = await this.stories.get(job.owner_id, request.session_id);
    this.#assertSnapshot(request, story);
    const document = await this.db.get('SELECT * FROM documents WHERE id=? AND owner_id=?', [request.document_id, job.owner_id]);
    const sourceVersion = await this.db.get('SELECT * FROM source_versions WHERE id=? AND document_id=? AND revision=?', [request.source_version_id, request.document_id, request.document_revision]);
    if (!document || !sourceVersion) fail(409, 'source_revision_changed', '故事固定的原文版本不可用。');
    const rows = await this.db.all(`SELECT * FROM chapters
      WHERE document_id=? AND source_revision=? AND chapter_index>=? AND chapter_index<=?
      ORDER BY chapter_index`, [request.document_id, request.document_revision, request.chapter_index, request.chapter_index + request.lookahead_rounds]);
    const chapters = [];
    for (const row of rows) {
      const text = (await this.blobs.get(row.blob_hash)).toString('utf8');
      if (digest(text) !== row.text_hash || codepointLength(text) !== Number(row.codepoint_length)) {
        fail(409, 'chapter_source_integrity_failed', '固定章节正文与摘要或长度不一致。');
      }
      chapters.push({ ...row, text });
    }

    const queue = buildPrefetchQueue({
      document: { id: request.document_id, source_revision: request.document_revision, normalizer_version: sourceVersion.normalizer_version },
      chapters,
      chapterIndex: request.chapter_index,
      sourceCursor: request.source_cursor,
      lookaheadRounds: request.lookahead_rounds,
      stepMode: request.step_mode || story.state.settings?.step_mode || 'chars',
      advanceChars: request.advance_chars,
      advanceParagraphs: request.advance_paragraphs || story.state.settings?.advance_paragraphs || 1,
      autoPrepareNextChapter: request.auto_prepare_next_chapter,
    });
    const windows = [...(Object.keys(queue.current_window).length ? [queue.current_window] : []), ...queue.future_windows];
    const saved = [];
    for (let index = 0; index < windows.length; index += 1) {
      await this.#throwIfCancelled(job.owner_id, job.id);
      let window = windows[index];
      const identity = {
        window_id: window.window_id,
        document_revision: request.document_revision,
        chapter_sha256: window.consumption_range.chapter_sha256,
        start: window.consumption_range.start,
        end: window.consumption_range.end,
        artifact_id: window.artifact_id || ''
      };
      const checkpoint = await this.db.get('SELECT request_json,result_json,status FROM job_batches WHERE job_id=? AND batch_index=?', [job.id, index]);
      let checkpointMatches = false;
      if (checkpoint?.status === 'result_saved') {
        try {
          const savedWindow = JSON.parse(checkpoint.result_json);
          checkpointMatches = canonicalJson(JSON.parse(checkpoint.request_json)) === canonicalJson(identity)
            && savedWindow.window_id === identity.window_id;
          if (checkpointMatches && request.cache_format === 'raw-v2') window = savedWindow;
        } catch {}
      }
      const stamp = now();
      if (!checkpointMatches) {
        await this.db.run(`INSERT INTO job_batches(id,job_id,batch_index,status,request_json,result_json,error_json,created_at,updated_at)
          VALUES(?,?,?,'result_saved',?,?,NULL,?,?) ON CONFLICT(job_id,batch_index) DO UPDATE SET
          status='result_saved',request_json=excluded.request_json,result_json=excluded.result_json,error_json=NULL,updated_at=excluded.updated_at`,
        [randomUUID(), job.id, index, canonicalJson(identity), canonicalJson(window), stamp, stamp]);
      }
      saved.push(window);
      await this.jobs.event(job.owner_id, job.id, 'progress', { current: index + 1, total: windows.length, state: window.state, window_id: window.window_id });
    }
    await this.#throwIfCancelled(job.owner_id, job.id);
    const result = {
      status: 'ready',
      job_id: job.id,
      session_id: request.session_id,
      base_revision: request.base_revision,
      generation_epoch: request.generation_epoch,
      document_id: request.document_id,
      document_revision: request.document_revision,
      lookahead_rounds: request.lookahead_rounds,
      current_window: saved.find((window) => window.role === 'current') || {},
      future_windows: saved.filter((window) => window.role === 'future'),
      warning: queue.warning,
      cache: { windows_saved: saved.length, interpreted_windows: saved.filter((window) => window.state === 'interpreted_ready').length }
    };
    return result;
  }

  async nextPreparedWindow(ownerId, story, { chapterIndex, start, chapterHash, followingTurn = false }) {
    const state = story.state;
    const rows = await this.db.all(`SELECT request_json,result_json FROM jobs
      WHERE owner_id=? AND kind='story_prefetch' AND status='ready' AND idempotency_scope=?
      ORDER BY updated_at DESC LIMIT 25`, [ownerId, `story:${story.id}:prefetch`]);
    for (const row of rows) {
      let request;
      let result;
      try { request = JSON.parse(row.request_json); result = JSON.parse(row.result_json || '{}'); } catch { continue; }
      const sameBinding = request.cache_format === 'raw-v2' && request.session_id === story.id
        && request.branch_id === story.current_branch_id
        && request.document_id === story.document_id
        && request.document_revision === state.source_binding.document_revision
        && request.source_version_id === state.source_binding.source_version_id
        && Number(request.settings_revision || 1) === Number(state.settings_revision || 1);
      const exactSnapshot = Number(request.base_revision) === Number(story.revision)
        && Number(request.generation_epoch || 0) === Number(state.generation_epoch || 0);
      const oneTurnBridge = followingTurn
        && Boolean(state.cursor.chapter_end)
        && Number(request.base_revision) + 1 === Number(story.revision)
        && Number(request.generation_epoch || 0) + 1 === Number(state.generation_epoch || 0)
        && Number(request.chapter_index) === Number(state.cursor.chapter_index);
      if (!sameBinding || (!exactSnapshot && !oneTurnBridge) || result.status !== 'ready') continue;
      const candidates = [...(result.future_windows || []), result.current_window].filter(Boolean);
      const found = candidates.find((window) => {
        const range = window.consumption_range || {};
        return Number(range.chapter_index) === Number(chapterIndex)
          && Number(range.start) === Number(start)
          && range.chapter_sha256 === chapterHash
          && request.document_revision === range.document_revision
          && codepointLength(window.text || '') === Number(range.end) - Number(range.start);
      });
      if (found) return { ...structuredClone(found), role: 'current' };
    }
    return null;
  }

  #assertSnapshot(request, story) {
    const state = story.state;
    const currentRange = state.cursor?.active_window?.consumption_range || {};
    const cursor = Number(currentRange.start ?? state.cursor?.next_offset ?? 0);
    if (story.status !== 'active'
      || Number(story.revision) !== Number(request.base_revision)
      || story.current_branch_id !== request.branch_id
      || Number(state.generation_epoch || 0) !== Number(request.generation_epoch)
      || Number(state.settings_revision || 1) !== Number(request.settings_revision || 1)
      || story.document_id !== request.document_id
      || state.source_binding.document_revision !== request.document_revision
      || state.source_binding.source_version_id !== request.source_version_id
      || Number(state.cursor.chapter_index) !== Number(request.chapter_index)
      || cursor !== Number(request.source_cursor)) {
      fail(409, 'story_revision_conflict', '故事或原文游标已更新；本次预读结果已过期。');
    }
  }

  async #throwIfCancelled(ownerId, jobId) {
    const current = await this.jobs.get(ownerId, jobId);
    if (current.cancel_requested) fail(409, 'cancelled', '预读已停止。');
  }
}
