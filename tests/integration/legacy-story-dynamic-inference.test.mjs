import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createRuntime } from '../../server.mjs';

test('legacy story turn persists dynamic inference through the job queue, receipt, and revision', { timeout: 30_000 }, async (t) => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'chuanshu-legacy-dynamic-inference-'));
  const turnId = 'legacy-dynamic-inference-turn';
  const dynamicPaths = [
    'temporary.behavior', 'temporary.expression', 'temporary.expressionKey', 'temporary.psychology',
    'temporary.pose.upper', 'temporary.pose.lower', 'variable.attitude',
  ];
  const modelOutput = {
    narrative: '周老师听见询问后停下手中的登记册，抬头看向服务台，耐心说明今晚的闭馆时间。她回答后将书籍放回书车，阅览区仍保持安静，学生点头表示明白。',
    elapsedMinutes: 1,
    sceneProgression: { action: 'continue', title: '阅览区问答', summary: '询问闭馆时间', goal: '了解闭馆安排', tension: '平静' },
    world: {},
    player: { behavior: '询问闭馆时间', pose: { upper: '面向周老师', lower: '站立' } },
    characterChanges: [{
      id: 'synthetic-zhou',
      temporary: {
        behavior: '回答后继续整理登记册', expression: '微笑', expressionKey: 'smile',
        psychology: '耐心回应读者', pose: { upper: '轻轻点头', lower: '站立' },
      },
      variable: { attitude: '耐心友好' },
    }],
    replies: [{ id: 'synthetic-zhou', name: '周老师', text: '今晚九点闭馆。' }],
    spatialChanges: [{ character_id: 'synthetic-zhou', action: 'stay' }],
    eventChanges: [],
  };
  const malformedModelOutput = '{"narrative":';
  const capturedRequests = [];
  const fixture = createServer((request, response) => {
    const chunks = [];
    request.on('data', (chunk) => chunks.push(chunk));
    request.on('end', () => {
      const payload = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      capturedRequests.push(payload);
      const lastMessage = payload.messages?.at(-1)?.content || '';
      const malformed = lastMessage.includes('合成诊断坏 JSON');
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({
        model: 'synthetic-legacy-turn',
        choices: [{ finish_reason: malformed ? 'length' : 'stop', message: { role: 'assistant', content: malformed ? malformedModelOutput : JSON.stringify(modelOutput) } }],
        usage: { prompt_tokens: 25, completion_tokens: 50, total_tokens: 75 },
      }));
    });
  });
  fixture.listen(0, '127.0.0.1');
  await new Promise((resolve, reject) => {
    fixture.once('listening', resolve);
    fixture.once('error', reject);
  });

  const runtime = await createRuntime({
    host: '127.0.0.1', port: 0, dataDir,
    databasePath: path.join(dataDir, 'chuanshu.sqlite'),
    blobDir: path.join(dataDir, 'blobs'), tempDir: path.join(dataDir, 'tmp'),
    secretKeyPath: path.join(dataDir, 'secret.key'),
    publicOrigin: '', trustedProxy: false, secureCookies: false,
    maxJsonBytes: 2 * 1024 * 1024, maxDocumentBytes: 2 * 1024 * 1024,
    maxBundleBytes: 2 * 1024 * 1024, maxUrlRedirects: 1, urlTimeoutMs: 10_000,
  });

  t.after(async () => {
    if (runtime.server.listening) await new Promise((resolve) => runtime.server.close(resolve));
    await runtime.db.checkpoint().catch(() => {});
    await runtime.db.close().catch(() => {});
    fixture.closeAllConnections();
    if (fixture.listening) await new Promise((resolve) => fixture.close(resolve));
    await rm(dataDir, { recursive: true, force: true });
  });

  const ownerId = runtime.ownerId;
  const workspace = await runtime.library.createWorkspace(ownerId, { name: '旧故事动态推定集成验收' });
  const imported = await runtime.documents.importText(ownerId, workspace.id, {
    title: '图书馆合成场景', source: 'synthetic-fixture',
    text: '第一章 图书馆\n周老师在阅览区整理登记册。学生询问今晚几点闭馆，周老师停下手里的工作准备回答。',
  });
  const location = { path: ['第一章 图书馆', '阅览区'] };
  const character = {
    id: 'synthetic-zhou',
    fixed: { name: '周老师', gender: '女', role: '大学图书馆工作人员', description: '耐心负责，表达清楚。', background: '在大学图书馆从事馆藏整理和读者服务。' },
    temporary: { behavior: '在阅览区整理登记册', expression: '平静', expressionKey: 'neutral', psychology: '专注工作', pose: { upper: '整理登记册', lower: '站立' }, location, present: true, effects: [] },
    variable: {
      attitude: '友好', relationship: { affection: 0, trust: 0, familiarity: 0 },
      clothing: { underwear: '未穿戴', underpants: '未穿戴', top: '浅色衬衫', bottom: '深色长裤', outerwear: '未穿戴', socks: '浅色袜子', shoes: '平底鞋', other: '未佩戴' },
      memories: [], development: [], effects: [], socialIdentity: '图书馆工作人员', residentLocation: { path: ['大学图书馆'] },
    },
    location,
  };
  const story = await runtime.stories.create(ownerId, {
    workspace_id: workspace.id, document_id: imported.document.id, start_chapter_index: 0,
    source_window_chars: 1000, characters: [character], world: { location, location_initialized: true },
  });
  assert.equal(Object.hasOwn(story.state.world, 'character_policy'), false, 'fixture remains on the legacy story policy');

  const connection = await runtime.connections.save(ownerId, {
    name: 'local-synthetic-legacy-turn', provider: 'openai-compatible',
    base_url: `http://127.0.0.1:${fixture.address().port}/v1`,
    chat_model: 'synthetic-legacy-turn', api_key: 'local-test-key',
  });
  await runtime.db.run('UPDATE workspace_ai_profiles SET chat_connection_id=? WHERE workspace_id=?', [connection.id, workspace.id]);

  const queued = await runtime.stories.queueTurn(ownerId, story.id, {
    base_revision: story.revision, branch_id: story.current_branch_id, turn_id: turnId,
    action: '我向周老师询问图书馆今晚几点闭馆，请她回答我。', advance_policy: 'stay',
  });
  runtime.queue.wake();
  const deadline = Date.now() + 20_000;
  let job;
  do {
    job = await runtime.jobs.get(ownerId, queued.job_id);
    if (['ready', 'failed', 'cancelled', 'interrupted_unknown'].includes(job.status)) break;
    await new Promise((resolve) => setTimeout(resolve, 25));
  } while (Date.now() < deadline);

  assert.equal(job.status, 'ready', job.error?.code || 'story turn did not become ready');
  const firstSystemPrompt = capturedRequests[0].messages.filter((message) => message.role === 'system').map((message) => message.content).join('\n');
  assert.ok(firstSystemPrompt.includes('characterChanges[].id 只能使用本轮允许写入的完整角色 ID 清单'));
  assert.ok(firstSystemPrompt.includes('本轮允许写入的完整角色 ID 清单（JSON）=["synthetic-zhou"]'));
  const receipt = await runtime.stories.turnReceipt(ownerId, story.id, turnId);
  assert.equal(receipt.status, 'committed');
  const persisted = await runtime.stories.get(ownerId, story.id);
  assert.equal(persisted.revision, 1);
  const observations = persisted.state.world.characters[0].extra.chuanshu.character_state.observations;
  for (const field of dynamicPaths) {
    const observation = observations.find((item) => item.field === field && item.observed_revision_id === persisted.current_revision_id);
    assert.ok(observation, `${field} observation is persisted`);
    assert.equal(observation.certainty, 'inferred');
    assert.equal(observation.origin, 'turn');
    assert.deepEqual(observation.evidence_refs, [`turn_event:${turnId}`]);
  }

  const malformedTurnId = 'legacy-malformed-turn-json';
  const malformedQueued = await runtime.stories.queueTurn(ownerId, story.id, {
    base_revision: persisted.revision, branch_id: persisted.current_branch_id, turn_id: malformedTurnId,
    action: '合成诊断坏 JSON', advance_policy: 'stay',
  });
  runtime.queue.wake();
  let malformedJob;
  do {
    malformedJob = await runtime.jobs.get(ownerId, malformedQueued.job_id);
    if (['ready', 'failed', 'cancelled', 'interrupted_unknown'].includes(malformedJob.status)) break;
    await new Promise((resolve) => setTimeout(resolve, 25));
  } while (Date.now() < deadline);

  assert.equal(malformedJob.status, 'failed');
  assert.equal(malformedJob.error.code, 'turn_json_invalid');
  assert.deepEqual(malformedJob.error.diagnostics[0], {
    code: 'turn_json_invalid', stage: 'response_parse', response_chars: Array.from(malformedModelOutput).length,
    fenced_json: false, starts_with_object: true, ends_with_object: false, finish_reason: 'length',
  });
  assert.equal(JSON.stringify(malformedJob.error).includes(malformedModelOutput), false, 'persisted diagnostics do not include model response content');
  assert.equal((await runtime.stories.get(ownerId, story.id)).revision, persisted.revision, 'invalid JSON cannot advance the story');
  assert.equal((await runtime.stories.turnReceipt(ownerId, story.id, malformedTurnId)).status, 'failed');
});
