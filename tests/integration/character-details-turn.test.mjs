import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createRuntime } from '../../server.mjs';

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

for (const runtimeMode of [false,true]) test('early confrontation sends only active prompts and toggles once, runtime='+runtimeMode, { timeout: 30_000 }, async (t) => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'chuanshu-roleplay-efficiency-'));
  const runtime = await createRuntime({
    host: '127.0.0.1', port: 0, dataDir,
    databasePath: path.join(dataDir, 'chuanshu.sqlite'),
    blobDir: path.join(dataDir, 'blobs'), tempDir: path.join(dataDir, 'tmp'),
    secretKeyPath: path.join(dataDir, 'secret.key'),
    publicOrigin: '', trustedProxy: false, secureCookies: false,
    maxJsonBytes: 4 * 1024 * 1024, maxDocumentBytes: 8 * 1024 * 1024,
    maxBundleBytes: 1024 * 1024, maxUrlRedirects: 2, urlTimeoutMs: 3000,
  });
  const captured = [];
  let callNumber = 0;
  runtime.provider.request = async (request) => {
    captured.push(request);
    callNumber += 1;
    return {
      content: JSON.stringify({
        narrative: `这一轮的叙事内容足够完整，描述角色观察现场、回应玩家行动，并为下一步留下自然空间。合成回合编号 ${callNumber}。`,
        elapsedMinutes: 1,
        sceneProgression: { action: 'continue', title: '当前场景', summary: '人物继续在当前场景交流。', goal: '回应玩家', tension: '' },
        world: {},
        player: { behavior: '观察周围', pose: { upper: '自然站立', lower: '站立' } },
        npcChanges: [], characterChanges: [], replies: callNumber===1?[{id:'qing',text:'那张票的事，你是从哪里听来的？'}]:[], spatialChanges: [{character_id:"qing",action:"stay"}], possibilityToggles:[1,3].includes(callNumber)?[{character_id:"qing",id:"fear"}]:[], eventChanges: [],
        sourceProgression: { advance_cursor: false, reason: 'side_action', event_ids: [] },
      }),
      model: 'synthetic-roleplay-efficiency', finish_reason: 'stop',
      usage: { input_tokens: 20, output_tokens: 30, total_tokens: 50 },
      attempt_id: `synthetic-roleplay-efficiency-${callNumber}`,
    };
  };
  t.after(async () => {
    runtime.queue.wake();
    await runtime.db.checkpoint().catch(() => {});
    await runtime.db.close().catch(() => {});
    runtime.server.closeAllConnections?.();
    await new Promise((resolve) => runtime.server.close(() => resolve())).catch(() => {});
    await rm(dataDir, { recursive: true, force: true });
  });

  const connection = await runtime.connections.save(runtime.ownerId, {
    name: 'synthetic-roleplay-efficiency', provider: 'test',
    base_url: 'http://127.0.0.1:9/v1', chat_model: 'synthetic-roleplay-efficiency', api_key: 'local-test-key',
  });
  await runtime.connections.setActive(runtime.ownerId, connection.id);
  const workspace = await runtime.library.createWorkspace(runtime.ownerId, { name: '扮演开销测试' });
  const imported = await runtime.documents.importText(runtime.ownerId, workspace.id, {
    title: '扮演开销测试原文', source: 'synthetic-roleplay-efficiency', text: '第一章\n车站里只有几名旅客。',
  });
  let story = await runtime.stories.create(runtime.ownerId, {
    workspace_id: workspace.id, document_id: imported.document.id, start_chapter_index: 0,
    world:{character_policy:runtimeMode?'rumu-runtime-v2':'source_bound',location:{path:['车站']}},
    characters:[{id:'qing',fixed:{name:'阿青',role:'站务员'},temporary:{behavior:'站立'},variable:{
      possibilities:[{id:'fear',condition:'面对追问',prompt:'FIRST_PRIVATE',enabled:false},{id:'friend',condition:'见到熟人',prompt:'SECOND_PRIVATE',enabled:false}],
      memories:[{id:'now',text:'PAST_MEMORY',source:'original',document_revision:imported.document.source_revision,evidence:[{chapter_index:23,start:16,end:36}]},{id:'late',text:'FUTURE_SECRET',known_from:{chapter_index:10,source_offset:1}}]},
      present:true,location:{path:['车站']},sceneParticipation:{mode:'local'}}],
  });

  async function play(turnId, action) {
    const queued = await runtime.stories.queueTurn(runtime.ownerId, story.id, {
      turn_id: turnId, action, advance_policy: 'stay', base_revision: story.revision,
      branch_id: story.current_branch_id,
    });
    runtime.queue.wake();
    for (let attempt = 0; attempt < 200; attempt += 1) {
      const job = await runtime.jobs.get(runtime.ownerId, queued.job_id);
      if (['ready', 'failed', 'cancelled'].includes(job.status)) {
        assert.equal(job.status, 'ready', JSON.stringify(job.error));
        story = await runtime.stories.get(runtime.ownerId, story.id);
        return job;
      }
      await delay(20);
    }
    throw new Error(`story turn did not finish: ${turnId}`);
  }


  const applied=()=>story.state.world.characters.find(c=>c.id==='qing').variable.possibilities;
  const before=story.revision;
  const first=await play('toggle-one','我当面质问阿青，追问车票的来历。');
  const payload=i=>captured[i].messages.map(m=>m.content).join('\n');
  assert.match(payload(0),/面对追问/);assert.match(payload(0),/见到熟人/);
  assert.doesNotMatch(payload(0),/FIRST_PRIVATE|SECOND_PRIVATE|FUTURE_SECRET/);
  assert.match(payload(0),/PAST_MEMORY/);assert.match(payload(0),/不得等待原书揭露章节/);
  assert.deepEqual(applied().map(p=>p.enabled),[true,false]);
  assert.ok(story.state.world.known_character_ids.includes('qing'));
  const replay=await runtime.stories.queueTurn(runtime.ownerId,story.id,{turn_id:'toggle-one',action:'我当面质问阿青，追问车票的来历。',advance_policy:'stay',base_revision:before,branch_id:story.current_branch_id});
  assert.equal(replay.job_id,first.id);
  assert.match(payload(0),/情境结束时关闭/);
  assert.match(payload(0),/短暂停顿时保持/);
  assert.match(payload(0),/本轮立即停止套用该反应/);
  await play('toggle-two','我继续追问这张票是从谁手里拿的。');
  assert.match(payload(1),/FIRST_PRIVATE/);
  assert.doesNotMatch(payload(1),/SECOND_PRIVATE|FUTURE_SECRET/);
  assert.deepEqual(applied().map(p=>p.enabled),[true,false]);
  await play('toggle-end','我不再问票的事，转而和阿青聊起天气。');
  assert.match(payload(2),/FIRST_PRIVATE/);
  assert.doesNotMatch(payload(2),/SECOND_PRIVATE|FUTURE_SECRET/);
  assert.deepEqual(applied().map(p=>p.enabled),[false,false]);
  await play('toggle-three','观察站台。');
  assert.doesNotMatch(payload(3),/FIRST_PRIVATE|SECOND_PRIVATE|FUTURE_SECRET/);
  assert.equal(captured.length,4);
  const readback=await runtime.stories.get(runtime.ownerId,story.id);
  assert.deepEqual(readback.state.world.characters[0].variable.possibilities,applied());
});
