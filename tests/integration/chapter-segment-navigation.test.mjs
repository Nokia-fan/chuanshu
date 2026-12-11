import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { createRuntime } from '../../server.mjs';

const paragraph = (character) => character.repeat(80);

async function fixture(t, { elapsedMinutes = 0 } = {}) {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'chuanshu-chapter-segment-navigation-'));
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
  const workspace = await runtime.library.createWorkspace(ownerId, { name: '章节分段导航 fixture' });
  const imported = await runtime.documents.importText(ownerId, workspace.id, {
    title: '分段导航原文',
    text: `第一章 导航\n${paragraph('甲')}\n\n${paragraph('乙')}\n\n${paragraph('丙')}\n\n第二章 另一章\n${paragraph('丁')}`,
  });
  const chapter = await runtime.db.get(
    'SELECT * FROM chapters WHERE document_id=? AND source_revision=? AND chapter_index=0',
    [imported.document.id, imported.document.source_revision],
  );
  const chapterText = (await runtime.documents.blobs.get(chapter.blob_hash)).toString('utf8');
  const points = Array.from(chapterText);
  const indexOfCodePoints = (needle) => Array.from(chapterText.slice(0, chapterText.indexOf(needle))).length;
  const boundaries = [0, indexOfCodePoints(paragraph('乙')), indexOfCodePoints(paragraph('丙')), points.length];
  const segments = boundaries.slice(0, -1).map((start, index) => ({
    title: `第 ${index + 1} 段`,
    location: `地点 ${index + 1}`,
    summary: `事件 ${index + 1}`,
    start,
    end: boundaries[index + 1],
  }));
  assert.ok(segments.every(({ start, end }) => end - start > 50));
  assert.ok(boundaries[1] > 50 && boundaries[2] > 50);
  const artifactId = randomUUID();
  const artifactData = {
    source: { document_revision: imported.document.source_revision },
    chapter: { chapter_id: chapter.id, chapter_index: 0 },
    chapter_segments: segments,
  };
  const stamp = new Date().toISOString();
  await runtime.db.batch([
    { sql: 'INSERT INTO artifacts(id,owner_id,document_id,logical_key,fingerprint,revision,status,data_json,created_at) VALUES(?,?,?,?,?,?,?,?,?)',
      params: [artifactId, ownerId, imported.document.id, `chapter:${chapter.id}`, 'fixture-fingerprint', 1, 'ready', JSON.stringify(artifactData), stamp] },
    { sql: 'INSERT INTO artifact_aliases(owner_id,document_id,logical_key,artifact_id,updated_at) VALUES(?,?,?,?,?)',
      params: [ownerId, imported.document.id, `chapter:${chapter.id}`, artifactId, stamp] },
  ]);
  let story = await runtime.stories.create(ownerId, {
    workspace_id: workspace.id,
    document_id: imported.document.id,
    start_chapter_index: 0,
    advance_chars: 50,
    step_mode: 'chars',
    world: { memories: [{ text: '既有记忆' }], events: [{ id: 'event-1', status: 'active' }] },
  });
  if (elapsedMinutes) story = await runtime.stories.edit(ownerId, story.id, {
    base_revision: story.revision,
    target: 'world',
    patch: { elapsed_minutes: elapsedMinutes },
  });
  return { runtime, ownerId, workspace, imported, chapter, chapterText, segments, story, artifactId };
}

function syntheticTurnOutput(elapsedMinutes) {
  return {
    narrative: '玩家在当前场景中观察了周围。',
    elapsedMinutes,
    sceneProgression: { action: 'continue' },
    world: { timeNote: '' },
    player: { behavior: '观察周围', pose: { upper: '自然放松', lower: '自然站立' } },
    npcChanges: [],
    characterChanges: [],
    replies: [],
    spatialChanges: [],
    eventChanges: [],
    sourceProgression: { advance_cursor: false, reason: 'side_action', event_ids: [] },
  };
}

async function executeSyntheticTurn(fixtureData, turnId, elapsedMinutes) {
  const { runtime, ownerId, story: initialStory } = fixtureData;
  const story = await runtime.stories.get(ownerId, initialStory.id);
  const queued = await runtime.stories.queueTurn(ownerId, story.id, {
    turn_id: turnId,
    base_revision: story.revision,
    branch_id: story.current_branch_id,
    action: '在当前场景中观察。',
    advance_policy: 'stay',
  });
  await runtime.db.run("UPDATE jobs SET status='running' WHERE id=? AND status='queued'",[queued.job_id]);
  const job = await runtime.jobs.get(ownerId, queued.job_id);
  return runtime.stories.executeTurn(job);
}

test('chapter navigation preview and confirmation move the active source window without generating story facts', async (t) => {
  const f = await fixture(t);
  const { runtime, ownerId, story } = f;
  let providerCalls = 0;
  runtime.provider.request = async () => { providerCalls += 1; throw new Error('navigation must not call a provider'); };

  const navigation = await runtime.stories.chapterNavigation(ownerId, story.id);
  assert.equal(navigation.base_revision, story.revision);
  assert.equal(navigation.segments.length, 3);
  assert.ok(navigation.segments[1].source_ref.start > 50);
  assert.ok(story.state.cursor.active_window.consumption_range.end < Array.from(f.chapterText).length);

  await assert.rejects(runtime.stories.configureChapterNavigation(ownerId, story.id, {
    base_revision: story.revision - 1,
    artifact_id: navigation.artifact_id,
    rules: [],
  }), (error) => error.code === 'story_revision_conflict');

  const rule = {
    id: 'after-fifteen',
    enabled: true,
    condition: { type: 'chapter_elapsed_gte', minutes: 15 },
    target_segment_id: navigation.segments[1].id,
    mode: 'suggest',
    priority: 1,
    once: true,
  };
  const configured = await runtime.stories.configureChapterNavigation(ownerId, story.id, {
    base_revision: story.revision,
    artifact_id: navigation.artifact_id,
    rules: [rule],
  });
  const revisionCount = await runtime.db.get('SELECT COUNT(*) AS count FROM session_revisions WHERE session_id=?', [story.id]);
  await assert.rejects(runtime.stories.previewSegmentNavigation(ownerId, story.id, {
    base_revision: configured.revision,
    artifact_id: navigation.artifact_id,
    target_segment_id: navigation.segments[1].id,
    rule_id: rule.id,
  }), (error) => error.code === 'chapter_navigation_condition_not_met');
  await assert.rejects(runtime.stories.previewSegmentNavigation(ownerId, story.id, {
    base_revision: configured.revision,
    artifact_id: navigation.artifact_id,
    target_segment_id: 'segment:another-chapter:80:160',
  }), (error) => error.code === 'chapter_navigation_target_invalid');

  const preview = await runtime.stories.previewSegmentNavigation(ownerId, story.id, {
    base_revision: configured.revision,
    artifact_id: navigation.artifact_id,
    target_segment_id: navigation.segments[1].id,
  });
  assert.equal(preview.skipped.start, story.state.cursor.active_window.consumption_range.start);
  assert.equal(preview.skipped.end, navigation.segments[1].source_ref.start);
  assert.equal((await runtime.stories.get(ownerId, story.id)).revision, configured.revision);
  assert.equal((await runtime.db.get('SELECT COUNT(*) AS count FROM session_revisions WHERE session_id=?', [story.id])).count, revisionCount.count);
  assert.equal(providerCalls, 0);

  const confirmation = {
    base_revision: preview.base_revision,
    artifact_id: preview.artifact_id,
    target_segment_id: preview.target.id,
    preview_id: preview.preview_id,
  };
  const stalePreview = { ...confirmation, base_revision: configured.revision - 1 };
  await assert.rejects(runtime.stories.confirmSegmentNavigation(ownerId, story.id, stalePreview), (error) => error.code === 'story_revision_conflict');
  const confirmed = await runtime.stories.confirmSegmentNavigation(ownerId, story.id, confirmation);
  assert.equal(confirmed.revision, configured.revision + 1);
  assert.equal(confirmed.state.cursor.active_window.consumption_range.start, navigation.segments[1].source_ref.start);
  assert.equal(confirmed.state.cursor.next_offset, navigation.segments[1].source_ref.start);
  assert.deepEqual(confirmed.state.world.memories, story.state.world.memories);
  assert.deepEqual(confirmed.state.world.events, story.state.world.events);
  assert.deepEqual(confirmed.state.world.records, story.state.world.records);
  assert.deepEqual(confirmed.state.world.characters, story.state.world.characters);
  assert.equal(confirmed.state.world.turn, story.state.world.turn);
  assert.equal(confirmed.state.world.messages.filter((message) => message.type === 'narrative').length, 0);
  const restored=await runtime.stories.undoSegmentNavigation(ownerId,story.id,{base_revision:confirmed.revision});
  assert.equal(restored.state.cursor.active_window.consumption_range.start,story.state.cursor.active_window.consumption_range.start);
  assert.deepEqual(restored.state.segment_navigation.receipts,[]);
  assert.deepEqual(restored.state.world.memories,story.state.world.memories);
  assert.equal(providerCalls, 0);
});

test('auto navigation fires at 15 elapsed minutes by priority and undo restores its cursor and trigger state', async (t) => {
  const f = await fixture(t, { elapsedMinutes: 13 });
  const { runtime, ownerId, story } = f;
  const connection = await runtime.connections.save(ownerId, {
    name: '章节导航合成 provider',
    provider: 'openai-compatible',
    base_url: 'http://127.0.0.1:9/v1',
    chat_model: 'synthetic-navigation-model',
    api_key: 'local-only-test-key',
  });
  await runtime.connections.setActive(ownerId, connection.id);
  let providerCalls = 0;
  runtime.provider.request = async () => {
    providerCalls += 1;
    return {
      content: JSON.stringify(syntheticTurnOutput(1)),
      model: 'synthetic-navigation-model',
      finish_reason: 'stop',
      usage: { input_tokens: 10, output_tokens: 8, total_tokens: 18, settlement_status: 'reported' },
      attempt_id: '',
      duration_ms: 1,
    };
  };

  const navigation = await runtime.stories.chapterNavigation(ownerId, story.id);
  const rules = [
    {
      id: 'higher-priority-later-target', enabled: true,
      condition: { type: 'chapter_elapsed_gte', minutes: 15 },
      target_segment_id: navigation.segments[2].id, mode: 'auto', priority: 20, once: true,
    },
    {
      id: 'lower-priority-earlier-target', enabled: true,
      condition: { type: 'chapter_elapsed_gte', minutes: 15 },
      target_segment_id: navigation.segments[1].id, mode: 'auto', priority: 10, once: true,
    },
  ];
  const configured = await runtime.stories.configureChapterNavigation(ownerId, story.id, {
    base_revision: story.revision,
    artifact_id: navigation.artifact_id,
    rules,
  });

  await executeSyntheticTurn(f, 'auto-boundary-before', 1);
  const beforeBoundary = await runtime.stories.get(ownerId, story.id);
  assert.equal(beforeBoundary.state.world.elapsed_minutes, 14);
  assert.equal(beforeBoundary.state.cursor.active_window.consumption_range.start, 0);
  assert.deepEqual(beforeBoundary.state.segment_navigation.triggered, []);

  await executeSyntheticTurn(f, 'auto-boundary-at', 1);
  const afterAuto = await runtime.stories.get(ownerId, story.id);
  const autoTarget = navigation.segments[2];
  assert.equal(afterAuto.state.world.elapsed_minutes, 15);
  assert.equal(afterAuto.state.cursor.active_window.consumption_range.start, autoTarget.source_ref.start);
  assert.equal(afterAuto.state.cursor.next_offset, autoTarget.source_ref.start);
  assert.deepEqual(afterAuto.state.segment_navigation.triggered, [`${f.chapter.id}:higher-priority-later-target`]);
  assert.deepEqual(afterAuto.state.segment_navigation.receipts.at(-1).target_segment_id, autoTarget.id);
  assert.deepEqual(afterAuto.state.world.memories, story.state.world.memories);
  assert.deepEqual(afterAuto.state.world.events, story.state.world.events);
  assert.deepEqual(afterAuto.state.world.records, story.state.world.records);
  assert.deepEqual(afterAuto.state.world.characters, story.state.world.characters);
  assert.equal(providerCalls, 2);

  const afterOptions = await runtime.stories.chapterNavigation(ownerId, story.id);
  const firedOption = afterOptions.options.find(({ rule }) => rule.id === 'higher-priority-later-target');
  assert.equal(firedOption.satisfied, false);
  assert.equal(firedOption.reason, '本分支已触发');

  const undone = await runtime.stories.undoTurn(ownerId, story.id, {
    base_revision: afterAuto.revision,
    request_id: 'undo-auto-navigation-turn',
  });
  assert.equal(undone.state.world.elapsed_minutes, 14);
  assert.equal(undone.state.cursor.active_window.consumption_range.start, 0);
  assert.equal(undone.state.cursor.next_offset, 0);
  assert.deepEqual(undone.state.segment_navigation.triggered, []);
  assert.deepEqual(undone.state.segment_navigation.receipts, beforeBoundary.state.segment_navigation.receipts);
  assert.equal(providerCalls, 2);
  assert.ok(configured.revision < afterAuto.revision);
});
