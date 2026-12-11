import test from 'node:test';
import assert from 'node:assert/strict';
import { startBrowserTestRuntime } from '../browser/fixtures/browser-runtime.mjs';
import { buildStoryContext } from '../../server/services/story-context.mjs';

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test('memory compression previews without writes, confirms once, preserves originals and rejects stale previews', async (t) => {
  const ctx = await startBrowserTestRuntime();
  t.after(() => ctx.cleanup());
  const r = ctx.runtime, owner = r.ownerId;
  const workspace = await r.library.createWorkspace(owner, { name: '记忆压缩隔离验收' });
  const imported = await r.documents.importText(owner, workspace.id, { title: '记忆测试', text: '第一章\n书店今天正常营业。' });
  const memories = Array.from({length: 8}, (_, i) => ({ id: `memory-${i}`, text: `第${i + 1}次到访。${'沈青核对寄存清单，确认旧书尚在库房，约定核对凭证后领取。'.repeat(4)}` }));
  let story = await r.stories.create(owner, { workspace_id: workspace.id, document_id: imported.document.id, start_chapter_index: 0, characters: [], world: { memories } });
  const connection = await r.connections.save(owner, { name: '隔离模拟', provider: 'test', base_url: 'http://127.0.0.1:9/v1', chat_model: 'synthetic', api_key: 'test-only' });
  await r.connections.setActive(owner, connection.id);
  let calls = 0;
  r.provider.request = async () => {
    calls++;
    return {content: JSON.stringify({ scopes: [{key: 'world', summary: ['沈青多次核对旧书寄存清单，旧书尚在库房；领取前需要核对凭证。']}] }), finish_reason: 'stop', usage: {input_tokens: 10, output_tokens: 20}};
  };
  const request = {base_revision: story.revision, request_id: 'memory-once'};
  const queued = await r.storyMemory.enqueue(owner, story.id, request);
  assert.equal((await r.storyMemory.enqueue(owner, story.id, request)).job_id, queued.job_id);
  r.queue.wake();
  let job;
  for (let attempt = 0; attempt < 100; attempt++) {
    job = await r.jobs.get(owner, queued.job_id);
    if (['ready','failed'].includes(job.status)) break;
    await delay(20);
  }
  assert.equal(job.status, 'ready', JSON.stringify(job.error));
  assert.equal(calls, 1);
  assert.equal((await r.stories.get(owner, story.id)).revision, story.revision, 'preview does not modify story');
  assert.ok(job.result.summary_chars < job.result.source_chars);
  const confirmation = {base_revision: story.revision, job_id: job.id};
  story = await r.storyMemory.apply(owner, story.id, confirmation);
  assert.equal(story.revision, 1);
  assert.deepEqual(story.state.world.memories, memories);
  assert.equal((await r.storyMemory.apply(owner, story.id, confirmation)).revision, 1);
  assert.equal(calls, 1, 'confirmation never calls provider');
  const context = buildStoryContext({world: story.state.world, cursor: {chapter_index: 0, active_end: 100}});
  assert.equal(context.context.world_memories.length, 1);
  assert.deepEqual(context.context.memory_compression.scopes, ['world']);
  assert.equal((await r.stories.get(owner, story.id)).state.world.memories.length, 8);
  await assert.rejects(r.storyMemory.enqueue(owner, story.id, {base_revision: story.revision, request_id: 'same-source'}), (error) => error.code === 'memory_compression_not_needed');
  story = await r.stories.edit(owner, story.id, {base_revision: story.revision, target: 'world', patch: {memories: [...memories, {id: 'new', text: '新到一箱书。'}]}});
  const withNew = buildStoryContext({world: story.state.world, cursor: {chapter_index: 0, active_end: 100}});
  assert.equal(withNew.context.world_memories.length, 2);
  assert.equal(withNew.context.world_memories[1].text, '新到一箱书。');
  const second = await r.storyMemory.enqueue(owner, story.id, {base_revision: story.revision, request_id: 'next-source'});
  const pending = await r.jobs.get(owner, second.job_id);
  const preview = await r.storyMemory.execute(pending);
  await r.db.run("UPDATE jobs SET status='ready',result_json=? WHERE id=?", [JSON.stringify(preview), pending.id]);
  story = await r.stories.edit(owner, story.id, {base_revision: story.revision, target: 'player', patch: {behavior: '核对新书'}});
  await assert.rejects(r.storyMemory.apply(owner, story.id, {base_revision: pending.request.base_revision, job_id: pending.id}), (error) => error.code === 'story_revision_conflict');
  assert.deepEqual(story.state.world.memories, [...memories, {id: 'new', text: '新到一箱书。'}]);
});
