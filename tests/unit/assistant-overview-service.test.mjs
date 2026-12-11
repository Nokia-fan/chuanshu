import test from 'node:test';
import assert from 'node:assert/strict';
import { AssistantOverviewService } from '../fixtures/retired-overview.mjs';

function artifact(chapterIndex, { sourceRevision = 'source-r1', title = `章节${chapterIndex + 1}` } = {}) {
  const chapterId = `chapter-${chapterIndex + 1}`;
  return {
    schema_version: 'chapter-preparation-v5',
    source: { document_id: 'doc-1', document_revision: sourceRevision },
    chapter: { chapter_id: chapterId, chapter_index: chapterIndex, title, codepoint_length: 12, text_sha256: `hash-${chapterIndex}` },
    synopsis: { text: `${title}的梗概。`, citations: [] },
    route_beats: [], events: []
  };
}

function harness() {
  const state = {
    source_binding: { document_id: 'doc-1', document_revision: 'source-r1' },
    cursor: { chapter_index: 1 }
  };
  const storyRow = {
    id: 'story-1', document_id: 'doc-1', current_revision_id: 'revision-current-7', current_branch_id: 'branch-2',
    revision: 7, state_json: JSON.stringify(state)
  };
  const chapters = [0, 1, 2].map((chapterIndex) => ({
    id: `chapter-${chapterIndex + 1}`, document_id: 'doc-1', source_revision: 'source-r1',
    chapter_index: chapterIndex, title: `章节${chapterIndex + 1}`, codepoint_length: 12
  }));
  const artifacts = new Map();
  const jobs = [];
  let enqueueCount = 0;
  const db = {
    async get(sql, params) {
      if (sql.includes('FROM sessions s JOIN session_revisions')) {
        return params[0] === storyRow.id ? structuredClone(storyRow) : null;
      }
      if (sql.includes('FROM chapters')) {
        return structuredClone(chapters.find((chapter) => chapter.document_id === params[0]
          && chapter.source_revision === params[1] && chapter.chapter_index === params[2]) || null);
      }
      throw new Error(`Unexpected get query: ${sql}`);
    },
    async all(sql, params) {
      if (sql.includes('FROM chapters')) return structuredClone(chapters.filter((chapter) => chapter.document_id === params[0] && chapter.source_revision === params[1]));
      if (sql.includes('FROM jobs')) return structuredClone(jobs.filter((job) => job.owner_id === params[0] && job.idempotency_key === params[1]));
      throw new Error(`Unexpected all query: ${sql}`);
    }
  };
  const library = {
    document: { id: 'doc-1', source_revision: 'source-r1' },
    async getDocument(_ownerId, id) {
      if (id !== this.document.id) throw new Error('wrong document');
      return { ...this.document };
    }
  };
  const preparations = {
    async getPrepared(_ownerId, _documentId, chapterId) {
      return structuredClone(artifacts.get(chapterId) || null);
    },
    async enqueue(ownerId, payload, { assistantBinding } = {}) {
      enqueueCount += 1;
      const id = `job-${enqueueCount}`;
      const selectedChapters = payload.selected_chapter_indices.map((index) => chapters.find((chapter) => chapter.chapter_index === index));
      const request = {
        ...payload,
        source_revision: payload.document_revision,
        base_revisions: Object.fromEntries(selectedChapters.map((chapter) => [chapter.id, artifacts.get(chapter.id)?.revision || 0])),
        chapters: selectedChapters.map((chapter) => ({
          chapter_id: chapter.id, chapter_index: chapter.chapter_index,
          title: chapter.title, codepoint_length: chapter.codepoint_length
        })),
        assistant_overview_binding: assistantBinding
      };
      const job = {
        id, owner_id: ownerId, kind: 'chapter_preparation', status: 'queued',
        idempotency_scope: `document:${payload.document_id}`, idempotency_key: payload.request_id,
        request_json: JSON.stringify(request), created_at: '2026-10-28T00:00:00.000Z', updated_at: '2026-10-28T00:00:00.000Z'
      };
      jobs.push(job);
      return { job_id: id, status: job.status };
    }
  };
  const service = new AssistantOverviewService({ db, library, preparations });
  return { service, db, library, preparations, storyRow, chapters, artifacts, jobs, get enqueueCount() { return enqueueCount; } };
}

test('read uses the story cursor and pinned source revision and only adapts a matching ready artifact', async () => {
  const h = harness();
  const missing = await h.service.read('owner-1', 'story-1');
  assert.deepEqual(missing, {
    status: 'missing', story_id: 'story-1', document_id: 'doc-1', source_revision: 'source-r1',
    chapter_index: 1, chapter_id: 'chapter-2', title: '章节2'
  });
  assert.equal(h.enqueueCount, 0);

  h.artifacts.set('chapter-2', { id: 'artifact-2', revision: 4, status: 'ready', data: artifact(1) });
  const available = await h.service.read('owner-1', { id: 'story-1' });
  assert.equal(available.status, 'available');
  assert.equal(available.artifact_id, 'artifact-2');
  assert.equal(available.artifact_revision, 4);
  assert.equal(available.overview.synopsis.text, '章节2的梗概。');
  assert.equal(h.enqueueCount, 0);

  h.artifacts.set('chapter-2', { id: 'stale-artifact', revision: 5, status: 'ready', data: artifact(1, { sourceRevision: 'older-source' }) });
  assert.equal((await h.service.read('owner-1', 'story-1')).status, 'missing');
});

test('preview requires an explicit bounded selection and a matching current pinned source', async () => {
  const h = harness();
  const action = { selected_chapter_indices: [2, 0], revision_instruction: '保留原文线索' };
  const first = await h.service.preview('owner-1', 'story-1', action, 'action-1');
  const second = await h.service.preview('owner-1', 'story-1', action, 'action-1');
  assert.equal(first.preview_id, second.preview_id);
  assert.equal(first.confirmation_required, true);
  assert.deepEqual(first.snapshot, {
    story_id: 'story-1', story_revision: 7, branch_id: 'branch-2', current_revision_id: 'revision-current-7',
    document_id: 'doc-1', source_revision: 'source-r1', selected_chapter_indices: [0, 2],
    chapters: [
      { chapter_id: 'chapter-1', chapter_index: 0, title: '章节1', char_count: 12 },
      { chapter_id: 'chapter-3', chapter_index: 2, title: '章节3', char_count: 12 }
    ],
    base_revisions: { 'chapter-1': 0, 'chapter-3': 0 }
  });
  await assert.rejects(() => h.service.preview('owner-1', 'story-1', { selected_chapter_indices: [] }, 'empty'), { code: 'assistant_overview_selection_invalid' });
  h.library.document.source_revision = 'source-r2';
  await assert.rejects(() => h.service.preview('owner-1', 'story-1', action, 'action-2'), { code: 'assistant_overview_source_revision_changed' });
});

test('enqueue requires the exact preview and CAS bases, disables auto-apply, and reuses the bound job after refresh', async () => {
  const h = harness();
  h.artifacts.set('chapter-1', { id: 'artifact-1', revision: 3, status: 'ready', data: artifact(0) });
  const action = { selected_chapter_indices: [0], force: true };
  const preview = await h.service.preview('owner-1', 'story-1', action, 'action-confirmed');
  const payload = {
    preview_id: preview.preview_id,
    base_revision: preview.snapshot.story_revision,
    base_revisions: preview.snapshot.base_revisions
  };
  const receipt = await h.service.enqueue('owner-1', 'story-1', action, 'action-confirmed', payload);
  assert.equal(receipt.job_id, 'job-1');
  assert.equal(receipt.status, 'queued');
  assert.deepEqual(receipt.base_revisions, { 'chapter-1': 3 });
  assert.equal(h.enqueueCount, 1);
  const stored = JSON.parse(h.jobs[0].request_json);
  assert.equal(stored.auto_apply, false);
  assert.equal(stored.request_id, 'action-confirmed');
  assert.equal(stored.assistant_overview_binding.preview_id, preview.preview_id);

  const resumed = await h.service.getExisting('owner-1', 'story-1', 'action-confirmed');
  assert.equal(resumed.job_id, 'job-1');
  assert.deepEqual(resumed.base_revisions, { 'chapter-1': 3 });
  const replay = await h.service.enqueue('owner-1', 'story-1', action, 'action-confirmed', payload);
  assert.equal(replay.job_id, 'job-1');
  assert.equal(h.enqueueCount, 1);
  await assert.rejects(() => h.service.enqueue('owner-1', 'story-1', { selected_chapter_indices: [1], force: true }, 'action-confirmed', payload), { code: 'assistant_overview_action_conflict' });
  await assert.rejects(() => h.service.enqueue('owner-1', 'story-1', action, 'action-confirmed', { ...payload, base_revisions: { 'chapter-1': 0 } }), { code: 'assistant_overview_action_conflict' });
  assert.equal(h.enqueueCount, 1);
});

test('enqueue rejects changed story revision, stale artifact bases, and mismatched preview IDs', async () => {
  const h = harness();
  const action = { selected_chapter_indices: [0] };
  const preview = await h.service.preview('owner-1', 'story-1', action, 'action-stale');
  const basePayload = { preview_id: preview.preview_id, base_revision: 7, base_revisions: { 'chapter-1': 0 } };
  await assert.rejects(() => h.service.enqueue('owner-1', 'story-1', action, 'action-stale', { ...basePayload, base_revision: 6 }), { code: 'assistant_overview_preview_stale' });
  await assert.rejects(() => h.service.enqueue('owner-1', 'story-1', action, 'action-stale', { ...basePayload, base_revisions: { 'chapter-1': 2 } }), { code: 'assistant_overview_preview_stale' });
  await assert.rejects(() => h.service.enqueue('owner-1', 'story-1', action, 'action-stale', { ...basePayload, preview_id: 'wrong-preview' }), { code: 'assistant_overview_preview_stale' });
  assert.equal(h.enqueueCount, 0);
});
