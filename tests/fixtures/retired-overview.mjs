import { createHash } from 'node:crypto';
import { adaptChapterOverview } from '../fixtures/retired-chapter-overview.mjs';
import { canonicalJson } from '../../shared/schema/canonical.mjs';
import { HttpError } from '../../server/http/errors.mjs';

const digest = (value) => createHash('sha256').update(value).digest('hex');

function fail(status, code, message) {
  throw new HttpError(status, code, message);
}

function storyId(story) {
  const value = typeof story === 'string' ? story : story?.id ?? story?.session_id;
  return typeof value === 'string' ? value.trim() : '';
}

function normalizeAction(action) {
  if (!action || typeof action !== 'object' || Array.isArray(action)) fail(400, 'assistant_overview_action_invalid', '章节梗概操作参数无效。');
  const allowed = new Set(['selected_chapter_indices', 'force', 'revision_instruction']);
  if (Object.keys(action).some((key) => !allowed.has(key))) fail(400, 'assistant_overview_action_invalid', '章节梗概操作包含不支持的参数。');
  const indices = action.selected_chapter_indices;
  if (!Array.isArray(indices) || indices.length < 1 || indices.length > 24
      || indices.some((index) => !Number.isSafeInteger(index) || index < 0)
      || new Set(indices).size !== indices.length) {
    fail(400, 'assistant_overview_selection_invalid', '请明确选择 1 到 24 个不同章节。');
  }
  if (action.force !== undefined && typeof action.force !== 'boolean') fail(400, 'assistant_overview_action_invalid', 'force 必须是布尔值。');
  if (action.revision_instruction !== undefined && typeof action.revision_instruction !== 'string') fail(400, 'assistant_overview_action_invalid', '梗概修改意见必须是文本。');
  const instruction = String(action.revision_instruction || '').trim();
  if (instruction.length > 4000) fail(400, 'assistant_overview_instruction_invalid', '梗概修改意见不能超过 4000 个字符。');
  return {
    selected_chapter_indices: [...indices].sort((left, right) => left - right),
    force: action.force === true,
    revision_instruction: instruction
  };
}

function requestJson(job) {
  try { return JSON.parse(job.request_json || '{}'); }
  catch { fail(500, 'assistant_overview_job_invalid', '章节梗概任务记录无法读取。'); }
}

function equal(left, right) {
  if (left === undefined || right === undefined) return left === right;
  try { return canonicalJson(left) === canonicalJson(right); }
  catch { return false; }
}

export class AssistantOverviewService {
  constructor({ db, library, preparations }) {
    Object.assign(this, { db, library, preparations });
  }

  async read(ownerId, story, { chapter_index } = {}) {
    const context = await this.#story(ownerId, story);
    const chapterIndex = chapter_index === undefined ? Number(context.state.cursor?.chapter_index) : chapter_index;
    if (!Number.isSafeInteger(chapterIndex) || chapterIndex < 0) fail(400, 'assistant_overview_chapter_invalid', '章节编号无效。');
    const chapter = await this.db.get(`SELECT id,chapter_index,title,codepoint_length FROM chapters
      WHERE document_id=? AND source_revision=? AND chapter_index=?`, [context.document_id, context.source_revision, chapterIndex]);
    if (!chapter) return {
      status: 'missing', story_id: context.story_id, document_id: context.document_id,
      source_revision: context.source_revision, chapter_index: chapterIndex
    };
    const artifact = await this.preparations.getPrepared(ownerId, context.document_id, chapter.id);
    if (!artifact || artifact.status !== 'ready') return {
      status: 'missing', story_id: context.story_id, document_id: context.document_id,
      source_revision: context.source_revision, chapter_index: chapterIndex,
      chapter_id: chapter.id, title: chapter.title
    };
    if (artifact.data?.source?.document_id !== context.document_id
        || artifact.data?.source?.document_revision !== context.source_revision
        || artifact.data?.chapter?.chapter_id !== chapter.id
        || artifact.data?.chapter?.chapter_index !== chapterIndex) return {
      status: 'missing', story_id: context.story_id, document_id: context.document_id,
      source_revision: context.source_revision, chapter_index: chapterIndex,
      chapter_id: chapter.id, title: chapter.title
    };
    return {
      status: 'available', story_id: context.story_id, document_id: context.document_id,
      source_revision: context.source_revision, chapter_index: chapterIndex,
      chapter_id: chapter.id, title: chapter.title,
      artifact_id: artifact.id, artifact_revision: Number(artifact.revision),
      overview: adaptChapterOverview(artifact.data, { perspective: 'author', chapterIndex })
    };
  }

  async preview(ownerId, story, action, actionId) {
    const normalized = normalizeAction(action);
    const id = this.#actionId(actionId);
    const snapshot = await this.#snapshot(ownerId, story, normalized);
    const previewId = this.#previewId(id, normalized, snapshot);
    return {
      preview_id: previewId,
      action_id: id,
      action: normalized,
      snapshot,
      confirmation_required: true,
      confirmation_text: `确认后将为 ${snapshot.chapters.length} 个章节提交梗概准备任务。`
    };
  }

  async enqueue(ownerId, story, action, actionId, payload = {}) {
    const normalized = normalizeAction(action);
    const id = this.#actionId(actionId);
    const existing = await this.#findExisting(ownerId, story, id);
    if (existing) {
      const { job, request, binding } = existing;
      if (!equal(binding.action, normalized)
          || payload.preview_id !== binding.preview_id
          || payload.base_revision !== binding.snapshot.story_revision
          || !equal(payload.base_revisions, request.base_revisions)) {
        fail(409, 'assistant_overview_action_conflict', '该操作标识已绑定到不同的章节梗概预览。');
      }
      return this.#jobReceipt(job, request, binding);
    }

    const preview = await this.preview(ownerId, story, normalized, id);
    if (payload.base_revision !== preview.snapshot.story_revision
        || payload.preview_id !== preview.preview_id
        || !equal(payload.base_revisions, preview.snapshot.base_revisions)) {
      fail(409, 'assistant_overview_preview_stale', '章节梗概预览或基础修订已变化，请重新预览后确认。');
    }
    const binding = {
      version: 1,
      action_id: id,
      story_id: preview.snapshot.story_id,
      story_revision: preview.snapshot.story_revision,
      branch_id: preview.snapshot.branch_id,
      current_revision_id: preview.snapshot.current_revision_id,
      document_id: preview.snapshot.document_id,
      source_revision: preview.snapshot.source_revision,
      action: normalized,
      action_hash: digest(canonicalJson(normalized)),
      preview_id: preview.preview_id,
      snapshot: preview.snapshot
    };
    const result = await this.preparations.enqueue(ownerId, {
      document_id: preview.snapshot.document_id,
      document_revision: preview.snapshot.source_revision,
      selected_chapter_indices: normalized.selected_chapter_indices,
      force: normalized.force,
      revision_instruction: normalized.revision_instruction,
      auto_apply: false,
      request_id: id
    }, { assistantBinding: binding });
    if (result.status === 'cached') return {
      status: 'cached', action_id: id, preview_id: preview.preview_id,
      base_revisions: preview.snapshot.base_revisions, artifacts: result.artifacts || []
    };
    const created = await this.#findExisting(ownerId, story, id);
    if (created) return this.#jobReceipt(created.job, created.request, created.binding);
    return {
      job_id: result.job_id, status: result.status, action_id: id,
      preview_id: preview.preview_id, base_revisions: preview.snapshot.base_revisions
    };
  }

  async getExisting(ownerId, story, actionId) {
    const id = this.#actionId(actionId);
    const existing = await this.#findExisting(ownerId, story, id);
    return existing ? this.#jobReceipt(existing.job, existing.request, existing.binding) : null;
  }

  #actionId(actionId) {
    const value = typeof actionId === 'string' ? actionId.trim() : '';
    if (!value || value.length > 200) fail(400, 'assistant_overview_action_id_invalid', '章节梗概操作标识无效。');
    return value;
  }

  #previewId(actionId, action, snapshot) {
    return digest(canonicalJson({ action_id: actionId, action, snapshot }));
  }

  async #story(ownerId, story) {
    const id = storyId(story);
    if (!id) fail(400, 'assistant_overview_story_required', '请选择一个故事。');
    const row = await this.db.get(`SELECT s.id,s.document_id,s.current_revision_id,s.current_branch_id,
        r.revision,r.state_json
      FROM sessions s JOIN session_revisions r ON r.id=s.current_revision_id AND r.session_id=s.id
      WHERE s.id=? AND s.owner_id=? AND s.deleted_at IS NULL`, [id, ownerId]);
    if (!row) fail(404, 'story_not_found', '故事不存在。');
    let state;
    try { state = JSON.parse(row.state_json); }
    catch { fail(409, 'assistant_overview_story_invalid', '故事当前修订无法读取。'); }
    const source = state.source_binding || {};
    if (source.document_id !== row.document_id || typeof source.document_revision !== 'string' || !source.document_revision) {
      fail(409, 'assistant_overview_story_invalid', '故事缺少有效的固定原文版本。');
    }
    return {
      story_id: row.id,
      document_id: row.document_id,
      source_revision: source.document_revision,
      story_revision: Number(row.revision),
      branch_id: row.current_branch_id,
      current_revision_id: row.current_revision_id,
      state
    };
  }

  async #snapshot(ownerId, story, action) {
    const context = await this.#story(ownerId, story);
    const document = await this.library.getDocument(ownerId, context.document_id);
    if (document.source_revision !== context.source_revision) {
      fail(409, 'assistant_overview_source_revision_changed', '故事固定的原文版本与作品当前版本不一致，请刷新后重试。');
    }
    const chapters = await this.db.all(`SELECT id,chapter_index,title,codepoint_length FROM chapters
      WHERE document_id=? AND source_revision=? ORDER BY chapter_index`, [context.document_id, context.source_revision]);
    const byIndex = new Map(chapters.map((chapter) => [Number(chapter.chapter_index), chapter]));
    const selected = action.selected_chapter_indices.map((index) => byIndex.get(index));
    if (selected.some((chapter) => !chapter)) fail(404, 'chapter_not_found', '所选章节中有不存在的章节。');
    const prepared = await Promise.all(selected.map((chapter) => this.preparations.getPrepared(ownerId, context.document_id, chapter.id)));
    const baseRevisions = Object.fromEntries(selected.map((chapter, index) => [chapter.id, prepared[index] ? Number(prepared[index].revision) : 0]));
    return {
      story_id: context.story_id,
      story_revision: context.story_revision,
      branch_id: context.branch_id,
      current_revision_id: context.current_revision_id,
      document_id: context.document_id,
      source_revision: context.source_revision,
      selected_chapter_indices: action.selected_chapter_indices,
      chapters: selected.map((chapter) => ({
        chapter_id: chapter.id,
        chapter_index: Number(chapter.chapter_index),
        title: chapter.title,
        char_count: Number(chapter.codepoint_length)
      })),
      base_revisions: baseRevisions
    };
  }

  async #findExisting(ownerId, story, actionId) {
    const context = await this.#story(ownerId, story);
    const rows = await this.db.all(`SELECT * FROM jobs
      WHERE owner_id=? AND kind='chapter_preparation' AND idempotency_key=? ORDER BY created_at`, [ownerId, actionId]);
    if (!rows.length) return null;
    if (rows.length !== 1) fail(409, 'assistant_overview_action_ambiguous', '该操作标识对应多个章节准备任务。');
    const job = rows[0];
    const request = requestJson(job);
    const binding = request.assistant_overview_binding;
    if (!binding || binding.version !== 1
        || binding.action_id !== actionId
        || job.idempotency_scope !== `document:${binding.document_id}`
        || request.request_id !== actionId
        || request.document_id !== binding.document_id
        || request.source_revision !== binding.source_revision
        || request.auto_apply !== false
        || context.story_id !== binding.story_id
        || context.document_id !== binding.document_id
        || context.source_revision !== binding.source_revision
        || !Array.isArray(binding.action?.selected_chapter_indices)
        || !equal(request.selected_chapter_indices, binding.action.selected_chapter_indices)
        || request.force !== binding.action.force
        || request.revision_instruction !== binding.action.revision_instruction
        || !equal(request.base_revisions, binding.snapshot?.base_revisions)
        || !binding.snapshot || typeof binding.snapshot !== 'object'
        || binding.action_hash !== digest(canonicalJson(binding.action))
        || binding.preview_id !== this.#previewId(actionId, binding.action, binding.snapshot)
        || binding.snapshot?.story_id !== binding.story_id
        || binding.snapshot?.story_revision !== binding.story_revision
        || binding.snapshot?.branch_id !== binding.branch_id
        || binding.snapshot?.current_revision_id !== binding.current_revision_id
        || binding.snapshot?.document_id !== binding.document_id
        || binding.snapshot?.source_revision !== binding.source_revision
        || !Array.isArray(binding.snapshot.chapters)
        || !equal(binding.snapshot.chapters.map(({ chapter_id, chapter_index, title, char_count }) => ({ chapter_id, chapter_index, title, char_count })), (request.chapters || []).map((chapter) => ({
          chapter_id: chapter.chapter_id,
          chapter_index: chapter.chapter_index,
          title: chapter.title,
          char_count: chapter.codepoint_length
        })))) {
      fail(409, 'assistant_overview_action_conflict', '该操作标识已绑定到不同的故事、原文版本或章节梗概请求。');
    }
    return { job, request, binding };
  }

  #jobReceipt(job, request, binding) {
    return {
      job_id: job.id,
      status: job.status,
      kind: job.kind,
      created_at: job.created_at,
      updated_at: job.updated_at,
      story_id: binding.story_id,
      story_revision: binding.snapshot.story_revision,
      branch_id: binding.snapshot.branch_id,
      current_revision_id: binding.snapshot.current_revision_id,
      document_id: binding.document_id,
      source_revision: binding.source_revision,
      preview_id: binding.preview_id,
      selected_chapter_indices: request.selected_chapter_indices,
      base_revisions: request.base_revisions
    };
  }
}
