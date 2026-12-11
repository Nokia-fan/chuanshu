import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { createRuntime } from '../../server.mjs';

test('restored branches clear navigation receipts and windows stay bound to the story source revision', async (t) => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'chuanshu-chapter-nav-branch-source-'));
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
  const workspace = await runtime.library.createWorkspace(ownerId, { name: '导航分支来源 fixture' });
  const imported = await runtime.documents.importText(ownerId, workspace.id, {
    title: '分支与来源绑定',
    text: `第一章 导航\n${'甲'.repeat(80)}\n\n${'乙'.repeat(80)}\n\n${'丙'.repeat(80)}\n\n第二章 另一章\n${'丁'.repeat(80)}`,
  });
  const chapter = await runtime.db.get(
    'SELECT * FROM chapters WHERE document_id=? AND source_revision=? AND chapter_index=0',
    [imported.document.id, imported.document.source_revision],
  );
  const chapterText = (await runtime.documents.blobs.get(chapter.blob_hash)).toString('utf8');
  const startOf = (text) => Array.from(chapterText.slice(0, chapterText.indexOf(text))).length;
  const boundaries = [0, startOf('乙'.repeat(80)), startOf('丙'.repeat(80)), Array.from(chapterText).length];
  const segments = boundaries.slice(0, -1).map((start, index) => ({
    title: `第 ${index + 1} 段`, location: '', summary: `事件 ${index + 1}`,
    start, end: boundaries[index + 1],
  }));
  const artifactId = randomUUID();
  const stamp = new Date().toISOString();
  await runtime.db.batch([
    { sql: 'INSERT INTO artifacts(id,owner_id,document_id,logical_key,fingerprint,revision,status,data_json,created_at) VALUES(?,?,?,?,?,?,?,?,?)',
      params: [artifactId, ownerId, imported.document.id, `chapter:${chapter.id}`, 'branch-source-fingerprint', 1, 'ready', JSON.stringify({ source: { document_revision: imported.document.source_revision }, chapter: { chapter_id: chapter.id, chapter_index: 0 }, chapter_segments: segments }), stamp] },
    { sql: 'INSERT INTO artifact_aliases(owner_id,document_id,logical_key,artifact_id,updated_at) VALUES(?,?,?,?,?)',
      params: [ownerId, imported.document.id, `chapter:${chapter.id}`, artifactId, stamp] },
  ]);
  let story = await runtime.stories.create(ownerId, {
    workspace_id: workspace.id, document_id: imported.document.id,
    start_chapter_index: 0, advance_chars: 50, step_mode: 'chars',
  });
  story = await runtime.stories.edit(ownerId, story.id, {
    base_revision: story.revision, target: 'world', patch: { elapsed_minutes: 13 },
  });

  const navigation = await runtime.stories.chapterNavigation(ownerId, story.id);
  const [target, laterTarget] = [navigation.segments[1], navigation.segments[2]];
  const configured = await runtime.stories.configureChapterNavigation(ownerId, story.id, {
    base_revision: story.revision,
    artifact_id: navigation.artifact_id,
    rules: [{
      id: 'once-on-this-branch', enabled: true,
      condition: { type: 'chapter_elapsed_gte', minutes: 13 },
      target_segment_id: target.id, mode: 'suggest', priority: 1, once: true,
    }],
  });
  const preview = await runtime.stories.previewSegmentNavigation(ownerId, story.id, {
    base_revision: configured.revision, artifact_id: navigation.artifact_id,
    target_segment_id: target.id, rule_id: 'once-on-this-branch',
  });
  const confirmed = await runtime.stories.confirmSegmentNavigation(ownerId, story.id, {
    base_revision: preview.base_revision, artifact_id: preview.artifact_id,
    target_segment_id: target.id, rule_id: 'once-on-this-branch', preview_id: preview.preview_id,
  });
  const checkpoint = await runtime.stories.createCheckpoint(ownerId, story.id, {
    request_id: 'navigation-branch-checkpoint', base_revision: confirmed.revision, name: '导航回执分支测试',
  });
  const restored = await runtime.stories.restoreCheckpoint(ownerId, story.id, checkpoint.id, {
    request_id: 'navigation-branch-restore', base_revision: confirmed.revision,
  });
  assert.notEqual(restored.current_branch_id, confirmed.current_branch_id);
  assert.equal(restored.state.segment_navigation.anchor.branch_id, restored.current_branch_id);
  assert.equal(restored.state.segment_navigation.anchor.chapter_entry_elapsed, 0);
  assert.equal(restored.state.segment_navigation.anchor.segment_entry_elapsed, 13);
  assert.deepEqual(restored.state.segment_navigation.triggered, []);
  assert.deepEqual(restored.state.segment_navigation.receipts, []);
  const afterRestore = await runtime.stories.chapterNavigation(ownerId, story.id);
  assert.deepEqual(afterRestore.receipts, []);
  assert.equal(afterRestore.options.find(({ rule }) => rule.id === 'once-on-this-branch').reason, '目标不在当前位置之后');

  await runtime.db.run('UPDATE documents SET source_revision=? WHERE id=?', ['later-source-revision', imported.document.id]);
  const oldSourcePreview = await runtime.stories.previewSegmentNavigation(ownerId, story.id, {
    base_revision: restored.revision, artifact_id: artifactId,
    target_segment_id: laterTarget.id,
  });
  assert.equal(oldSourcePreview.target_window.consumption_range.document_revision, story.state.source_binding.document_revision);
  assert.equal(oldSourcePreview.target_window.text, chapterText.slice(0, 0) + Array.from(chapterText).slice(laterTarget.source_ref.start, laterTarget.source_ref.start + oldSourcePreview.target_window.char_count).join(''));

  const wrongSourceArtifactId = randomUUID();
  const wrongSourceData = {
    source: { document_revision: 'later-source-revision' },
    chapter: { chapter_id: chapter.id, chapter_index: 0 },
    chapter_segments: segments,
  };
  const updatedAt = new Date().toISOString();
  await runtime.db.batch([
    { sql: 'INSERT INTO artifacts(id,owner_id,document_id,logical_key,fingerprint,revision,status,data_json,created_at) VALUES(?,?,?,?,?,?,?,?,?)',
      params: [wrongSourceArtifactId, ownerId, imported.document.id, `chapter:${chapter.id}`, 'wrong-source-fingerprint', 2, 'ready', JSON.stringify(wrongSourceData), updatedAt] },
    { sql: 'UPDATE artifact_aliases SET artifact_id=?,updated_at=? WHERE owner_id=? AND document_id=? AND logical_key=?',
      params: [wrongSourceArtifactId, updatedAt, ownerId, imported.document.id, `chapter:${chapter.id}`] },
  ]);
  await assert.rejects(runtime.stories.chapterNavigation(ownerId, story.id), (error) => error.code === 'chapter_navigation_source_changed');
});
