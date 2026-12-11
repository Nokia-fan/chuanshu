import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createRuntime } from '../fixtures/legacy-runtime.mjs';

test('long chapter segments aggregate, publish, and navigate across preparation batches', async (t) => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'chuanshu-chapter-preparation-navigation-'));
  const runtime = await createRuntime({
    host: '127.0.0.1', port: 0, dataDir,
    databasePath: path.join(dataDir, 'db.sqlite'),
    blobDir: path.join(dataDir, 'blobs'), tempDir: path.join(dataDir, 'tmp'),
    secretKeyPath: path.join(dataDir, 'secret.key'), publicOrigin: '',
    trustedProxy: false, secureCookies: false, maxJsonBytes: 4 * 1024 * 1024,
    maxDocumentBytes: 8 * 1024 * 1024, maxBundleBytes: 1024 * 1024,
    maxUrlRedirects: 1, urlTimeoutMs: 1000,
  });
  t.after(async () => {
    await runtime.db.close();
    await rm(dataDir, { recursive: true, force: true });
  });

  const ownerId = runtime.ownerId;
  const workspace = await runtime.library.createWorkspace(ownerId, { name: '长章导航端到端 fixture' });
  const imported = await runtime.documents.importText(ownerId, workspace.id, {
    title: '多批长章',
    text: `第一章 长章\n${'甲'.repeat(21_000)}`,
  });
  const chapter = await runtime.db.get(
    'SELECT * FROM chapters WHERE document_id=? AND source_revision=? AND chapter_index=0',
    [imported.document.id, imported.document.source_revision],
  );
  const connection = await runtime.connections.save(ownerId, {
    name: '章节准备合成 provider', provider: 'openai-compatible',
    base_url: 'http://127.0.0.1:9/v1', chat_model: 'synthetic-chapter-segments', api_key: 'local-test-only',
  });
  await runtime.connections.setActive(ownerId, connection.id);

  let providerCalls = 0;
  runtime.provider.request = async ({ messages }) => {
    providerCalls += 1;
    const payload = JSON.parse(messages.at(-1).content);
    const range = payload.source_ranges[0];
    const batchLength = Array.from(range.text).length;
    const segments = [];
    for (let start = 0; start < batchLength; start += 100) {
      const end = Math.min(batchLength, start + 100);
      const ordinal = segments.length + 1;
      segments.push({
        title: `合成场景 ${payload.batch_index + 1}-${ordinal}`,
        location: `地点 ${payload.batch_index + 1}`,
        summary: `合成事件 ${payload.batch_index + 1}-${ordinal}`,
        start: range.start + start,
        end: range.start + end,
      });
    }
    return {
      content: JSON.stringify({
        chapter_segments: segments,
        synopsis: { text: `测试批次 ${payload.batch_index + 1}`, citations: [{ source_id: 'S1', quote: range.text.slice(0, 20) }] },
        events: [], route_beats: [], people: [], sentence_cards: [], choice_points: [], rule_card_candidates: [], scenes: [], facts: [],
      }),
      model: 'synthetic-chapter-segments', finish_reason: 'stop',
      usage: { input_tokens: 10, output_tokens: 10, total_tokens: 20, settlement_status: 'reported' },
      attempt_id: '',
    };
  };

  const queued = await runtime.preparations.enqueue(ownerId, {
    document_id: imported.document.id,
    document_revision: imported.document.source_revision,
    selected_chapter_indices: [0],
    batch_char_limit: 3_500,
    request_id: 'long-chapter-navigation-preparation',
  });
  runtime.queue.wake();
  let job;
  for (let attempt = 0; attempt < 200; attempt += 1) {
    job = await runtime.jobs.get(ownerId, queued.job_id);
    if (['ready', 'failed', 'cancelled', 'interrupted_unknown'].includes(job.status)) break;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.equal(job.status, 'ready', JSON.stringify(job.error));
  assert.equal(job.result.status, 'ready');
  assert.equal(job.result.coverage.complete, true);
  assert.equal(providerCalls, 6);
  assert.equal(job.result.chapters[0].chapter_segments.length, 210);
  assert.equal(job.result.chapters[0].chapter_segments[0].source_ref.start, 0);
  assert.equal(job.result.chapters[0].chapter_segments.at(-1).source_ref.end, chapter.codepoint_length);

  const published = await runtime.preparations.apply(ownerId, job.id, { base_revisions: { [chapter.id]: 0 } });
  const artifact = await runtime.preparations.getPrepared(ownerId, imported.document.id, chapter.id);
  assert.equal(published.artifacts[0].id, artifact.id);
  assert.equal(artifact.data.chapter_segments.length, 210);

  const story = await runtime.stories.create(ownerId, {
    workspace_id: workspace.id, document_id: imported.document.id,
    start_chapter_index: 0, advance_chars: 50, step_mode: 'chars',
  });
  const navigation = await runtime.stories.chapterNavigation(ownerId, story.id);
  assert.equal(navigation.artifact_id, artifact.id);
  assert.equal(navigation.segments.length, 210);
  assert.equal(navigation.segments.at(-1).source_ref.end, chapter.codepoint_length);

  const target = navigation.segments[1];
  const preview = await runtime.stories.previewSegmentNavigation(ownerId, story.id, {
    base_revision: story.revision,
    artifact_id: artifact.id,
    target_segment_id: target.id,
  });
  assert.equal(preview.target_window.consumption_range.document_revision, story.state.source_binding.document_revision);
  const confirmed = await runtime.stories.confirmSegmentNavigation(ownerId, story.id, {
    base_revision: preview.base_revision,
    artifact_id: preview.artifact_id,
    target_segment_id: target.id,
    preview_id: preview.preview_id,
  });
  assert.equal(confirmed.state.cursor.active_window.consumption_range.start, target.source_ref.start);
});
