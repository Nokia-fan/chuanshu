import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { canonicalJson } from '../../shared/schema/canonical.mjs';
import { completeSyntheticCharacterCandidate, startBrowserTestRuntime } from '../browser/fixtures/browser-runtime.mjs';
import { buildStoryContext } from '../../server/services/story-context.mjs';
import {
  normalizeAutoCompressConfig,
  validateAutoCompressConfig,
  planAutoCompression,
  autoCompressConfigFingerprint
} from '../../server/services/story-memory-auto-compress.mjs';

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}

function makeMemories(prefix, count, charLength = 80) {
  return Array.from({ length: count }, (_, i) => ({
    id: `${prefix}-${i + 1}`,
    text: `【${prefix}】第${i + 1}条经历：${'记事详细记录内容。'.repeat(Math.max(1, Math.floor(charLength / 10)))}`,
    known_from: { chapter_index: 0, offset: 0 }
  }));
}

test('Auto-Compress Config: validates thresholds, targets, and enforces target < trigger', () => {
  const norm = normalizeAutoCompressConfig({});
  assert.equal(norm.world.enabled, true);
  assert.equal(norm.world.trigger_chars, 600);
  assert.equal(norm.world.target_chars, 250);
  assert.equal(norm.personal.enabled, true);
  assert.equal(norm.personal.trigger_chars, 400);
  assert.equal(norm.personal.target_chars, 150);

  // Invalid target >= trigger
  assert.throws(
    () => validateAutoCompressConfig({ world: { trigger_chars: 500, target_chars: 600 } }),
    (err) => err.code === 'memory_config_invalid'
  );
  assert.throws(
    () => validateAutoCompressConfig({ personal: { trigger_chars: 400, target_chars: 400 } }),
    (err) => err.code === 'memory_config_invalid'
  );
  assert.throws(
    () => validateAutoCompressConfig({ world: { trigger_chars: 50 } }),
    (err) => err.code === 'memory_config_invalid'
  );

  // Valid
  assert.doesNotThrow(() =>
    validateAutoCompressConfig({
      world: { trigger_chars: 1000, target_chars: 400 },
      personal: { trigger_chars: 600, target_chars: 300 }
    })
  );
});

test('missing scope settings use enabled defaults at the exact world and personal trigger thresholds', () => {
  const world = {
    memories: [{ id: 'world-a', text: '甲'.repeat(300) }, { id: 'world-b', text: '乙'.repeat(300) }],
    characters: [{
      id: 'default-personal',
      variable: { memories: [{ id: 'personal-a', text: '丙'.repeat(200) }, { id: 'personal-b', text: '丁'.repeat(200) }] },
    }],
  };
  const plan = planAutoCompression({ world, cursor: { chapter_index: 0, active_end: 0 } });
  assert.deepEqual(plan.plannedScopes.map((scope) => scope.key), ['world', 'character:default-personal']);
  assert.equal(plan.plannedScopes.find((scope) => scope.key === 'world').target_chars, 250);
  assert.equal(plan.plannedScopes.find((scope) => scope.key === 'character:default-personal').target_chars, 150);

  const worldDisabled = planAutoCompression({
    world,
    cursor: { chapter_index: 0, active_end: 0 },
    config: { world: { enabled: false } },
  });
  assert.deepEqual(worldDisabled.plannedScopes.map((scope) => scope.key), ['character:default-personal']);
  assert.equal(normalizeAutoCompressConfig({ world: { enabled: false }, personal: { enabled: false } }).world.enabled, false);
});

test('a valid manual world prefix uses the uncompressed tail threshold, not total raw memory size', () => {
  const prefix = Array.from({ length: 30 }, (_, index) => ({ id: `prefix-${index}`, text: '前缀'.repeat(8) }));
  const tail = Array.from({ length: 6 }, (_, index) => ({ id: `tail-${index}`, text: '尾部字符'.repeat(8) }));
  const all = [...prefix, ...tail];
  assert.ok(all.reduce((sum, entry) => sum + Array.from(entry.text).length, 0) > 600);
  assert.ok(tail.reduce((sum, entry) => sum + Array.from(entry.text).length, 0) < 600);

  const plan = planAutoCompression({
    world: {
      memories: all,
      memoryCompression: { scopes: { world: {
        source_count: prefix.length,
        source_hash: createHash('sha256').update(canonicalJson(prefix)).digest('hex'),
        summary: ['人工长期摘要'],
        derived: false,
      } } },
    },
    cursor: { chapter_index: 0, active_end: 0 },
  });
  assert.equal(plan, null, 'an under-threshold uncompressed tail does not cause another provider call');
});

test('auto-compress config fingerprint covers every scope setting', () => {
  const config = {
    world: { enabled: true, trigger_chars: 1000, target_chars: 400, prompt: '保留因果', keywords: ['信件'] },
    personal: { enabled: true, trigger_chars: 900, target_chars: 300, prompt: '保留关系', keywords: ['承诺'] }
  };
  const fingerprint = autoCompressConfigFingerprint(config, 'world');
  for (const [key, value] of Object.entries({
    enabled: false,
    trigger_chars: 1200,
    target_chars: 500,
    prompt: '改写摘要要求',
    keywords: ['新线索']
  })) {
    assert.notEqual(
      autoCompressConfigFingerprint({ ...config, world: { ...config.world, [key]: value } }, 'world'),
      fingerprint,
      `${key} must invalidate an in-flight result`
    );
  }
});

test('planAutoCompression: two partitions with different thresholds/targets and character isolation', () => {
  const worldMems = makeMemories('w', 15, 100); // 1500 chars
  const char1Mems = makeMemories('c1', 10, 90); // 900 chars
  const char2Mems = makeMemories('c2', 3, 50); // 150 chars (under personal trigger)

  const world = {
    memories: worldMems,
    characters: [
      { id: 'char_1', variable: { memories: char1Mems } },
      { id: 'char_2', variable: { memories: char2Mems } }
    ]
  };
  const cursor = { chapter_index: 0, active_end: 5000 };
  const config = {
    world: { enabled: true, trigger_chars: 1200, target_chars: 500, prompt: '提炼要点', keywords: ['线索A'] },
    personal: { enabled: true, trigger_chars: 800, target_chars: 350, prompt: '个人成长', keywords: ['关系B'] }
  };

  const plan = planAutoCompression({ world, cursor, config });
  assert.ok(plan);
  assert.equal(plan.plannedScopes.length, 2);
  const keys = plan.plannedScopes.map((s) => s.key);
  assert.ok(keys.includes('world'));
  assert.ok(keys.includes('character:char_1'));
  assert.ok(!keys.includes('character:char_2')); // char_2 under trigger

  const worldScope = plan.plannedScopes.find((s) => s.key === 'world');
  assert.equal(worldScope.target_chars, 500);
  assert.equal(worldScope.source_count, 15);

  const charScope = plan.plannedScopes.find((s) => s.key === 'character:char_1');
  assert.equal(charScope.target_chars, 350);
  assert.equal(charScope.character_id, 'char_1');
  assert.equal(charScope.source_count, 10);
  assert.match(worldScope.config_fingerprint, /^[a-f0-9]{64}$/u);
  assert.match(charScope.config_fingerprint, /^[a-f0-9]{64}$/u);
});

test('new stories persist enabled defaults and auto compression omits max_tokens in the final HTTP payload', async (t) => {
  const ctx = await startBrowserTestRuntime();
  t.after(() => ctx.cleanup());
  const captured = [];
  const providerServer = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    captured.push({ path: request.url, body });
    await delay(80);

    const userMessage = (body.messages || []).find((m) => m && m.role === 'user');
    const rawContent = typeof userMessage?.content === 'string' ? userMessage.content : '';
    const prefix = '压缩以下记忆，直接返回压缩后的事实：\n';
    const suffix = '\n\n【输出硬性契约规范】';
    const startIdx = rawContent.indexOf(prefix);
    const endIdx = rawContent.indexOf(suffix);
    if (startIdx === -1 || endIdx === -1 || startIdx + prefix.length > endIdx) {
      throw new Error(`Provider fixture failed to find valid payload between prefix and suffix. Content: ${rawContent}`);
    }
    const jsonSubstr = rawContent.slice(startIdx + prefix.length, endIdx);
    const parsed = JSON.parse(jsonSubstr);
    if (!Array.isArray(parsed?.scopes)) {
      throw new Error(`Provider fixture expected parsed.scopes to be an array, got: ${JSON.stringify(parsed)}`);
    }
    const scopes = parsed.scopes.map((s) => {
      if (s.key === 'world') {
        return { key: 'world', summary: ['世界约定与未解线索仍需记住。'] };
      }
      if (s.key === 'character:default-personal') {
        return { key: 'character:default-personal', summary: ['个人关系变化与承诺仍需记住。'] };
      }
      throw new Error(`Unknown scope key: ${s.key}`);
    });

    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify({
      model: 'local-memory-default-test',
      choices: [{
        index: 0,
        finish_reason: 'stop',
        message: { role: 'assistant', content: JSON.stringify({ scopes }) },
      }],
      usage: { prompt_tokens: 20, completion_tokens: 16, total_tokens: 36 },
    }));
  });
  await new Promise((resolve, reject) => {
    providerServer.once('error', reject);
    providerServer.listen(0, '127.0.0.1', resolve);
  });
  t.after(() => new Promise((resolve, reject) => providerServer.close((error) => error ? reject(error) : resolve())));

  const r = ctx.runtime, owner = r.ownerId;
  const workspace = await r.library.createWorkspace(owner, { name: '默认压缩审计' });
  const imported = await r.documents.importText(owner, workspace.id, { title: '测试章节', text: '合成章节正文。' });
  const connection = await r.connections.save(owner, {
    name: '仅本机合成 provider', provider: 'compatible',
    base_url: `http://127.0.0.1:${providerServer.address().port}/v1`,
    chat_model: 'local-memory-default-test', api_key: 'local-test-only',
  });
  await r.connections.setActive(owner, connection.id);

  const worldMemories = [{ id: 'world-a', text: '甲'.repeat(300) }, { id: 'world-b', text: '乙'.repeat(300) }];
  const personalMemories = [{ id: 'personal-a', text: '丙'.repeat(200) }, { id: 'personal-b', text: '丁'.repeat(200) }];
  const story = await r.stories.create(owner, {
    workspace_id: workspace.id,
    document_id: imported.document.id,
    start_chapter_index: 0,
    characters: [{ id: 'default-personal', fixed: { name: '合成角色' }, variable: { memories: personalMemories } }],
    world: { memories: worldMemories },
  });
  const config = story.state.world.memoryConfig.auto_compress;
  assert.equal(story.state.settings.max_output_tokens, 0, 'new stories persist an uncapped normal-turn output default');
  assert.equal(story.state.world.assistant_settings.max_tokens, 0, 'new stories persist an uncapped assistant output default');
  const persistedState = JSON.parse((await r.db.get('SELECT state_json FROM session_revisions WHERE session_id=? AND revision=0', [story.id])).state_json);
  assert.equal(persistedState.settings.max_output_tokens, 0);
  assert.equal(persistedState.world.assistant_settings.max_tokens, 0);
  assert.deepEqual(persistedState.world.memoryConfig.auto_compress, config);
  assert.deepEqual({ enabled: config.world.enabled, trigger_chars: config.world.trigger_chars, target_chars: config.world.target_chars }, { enabled: true, trigger_chars: 600, target_chars: 250 });
  assert.deepEqual({ enabled: config.personal.enabled, trigger_chars: config.personal.trigger_chars, target_chars: config.personal.target_chars }, { enabled: true, trigger_chars: 400, target_chars: 150 });

  const scheduled = await r.storyMemory.scheduleAutoCompress(owner, story.id);
  assert.ok(scheduled?.job_id);
  const activeRecheck = await r.storyMemory.scheduleAutoCompress(owner, story.id);
  assert.equal(activeRecheck?.job_id, scheduled.job_id);
  assert.ok(['queued', 'running'].includes(activeRecheck.status));
  const queued = await r.jobs.get(owner, scheduled.job_id);
  assert.deepEqual(queued.request.planned_scopes.map(({ key, target_chars }) => ({ key, target_chars })), [
    { key: 'world', target_chars: 250 },
    { key: 'character:default-personal', target_chars: 150 },
  ]);
  r.queue.wake();
  let completed = null;
  for (let attempt = 0; attempt < 100; attempt += 1) {
    completed = await r.jobs.get(owner, scheduled.job_id);
    if (['ready', 'failed', 'interrupted_unknown'].includes(completed.status)) break;
    await delay(20);
  }
  assert.equal(completed.status, 'ready', JSON.stringify(completed.error));
  assert.equal(captured.length, 1);
  assert.equal(captured[0].path, '/v1/chat/completions');
  assert.equal(Object.hasOwn(captured[0].body, 'max_tokens'), false, 'automatic memory compression leaves the output cap omitted on the HTTP request');

  const refreshed = await r.stories.get(owner, story.id);
  assert.equal(refreshed.revision, story.revision, 'background derived memory does not add a story revision');
  assert.deepEqual(refreshed.state.world.memories, worldMemories, 'raw world memories stay persisted');
  assert.deepEqual(refreshed.state.world.characters[0].variable.memories, personalMemories, 'raw personal memories stay persisted');
  assert.equal(refreshed.state.world.memoryCompression.scopes.world.summary[0], '世界约定与未解线索仍需记住。');
  assert.equal(refreshed.state.world.memoryCompression.scopes['character:default-personal'].summary[0], '个人关系变化与承诺仍需记住。');
  assert.equal(await r.db.get('SELECT COUNT(*) AS count FROM story_memory_derived_cache WHERE story_id=?', [story.id]).then((row) => row.count), 2);

  const configuredAssistantStory = await r.stories.create(owner, {
    workspace_id: workspace.id,
    document_id: imported.document.id,
    start_chapter_index: 0,
    characters: [],
    world: { assistant_settings: { max_tokens: 2048 } },
  });
  assert.equal(configuredAssistantStory.state.world.assistant_settings.max_tokens, 2048, 'an explicitly configured positive output limit is preserved');

  const samePlan = await r.storyMemory.scheduleAutoCompress(owner, story.id);
  assert.ok(samePlan !== null, 'existing ready job must be returned');
  assert.equal(samePlan.job_id, scheduled.job_id, 'it returns the existing job ID');
  assert.equal(captured.length, 1);

  // 1. Append low-threshold tail memories and advance revision.
  const currStory = await r.stories.get(owner, story.id);
  const worldCopy = JSON.parse(JSON.stringify(currStory.state.world));
  // Ensure memories array exists
  worldCopy.memories = worldCopy.memories || [];
  worldCopy.memories.push('低阈值新记忆，不足以触发新的压缩计划');
  await r.stories.edit(owner, story.id, {
    base_revision: currStory.revision,
    target: 'world',
    patch: { memories: worldCopy.memories }
  });
  const afterLowTail = await r.storyMemory.scheduleAutoCompress(owner, story.id);
  assert.ok(afterLowTail !== null, 'returns the same ready job ID when new tail is below threshold');
  assert.equal(afterLowTail.job_id, scheduled.job_id);
  assert.equal(captured.length, 1);
  const lowJobs = await r.db.all('SELECT id FROM jobs WHERE owner_id = ? AND idempotency_scope = ? AND kind = ?', [owner, `story_memory_auto:${story.id}`, 'story_memory_compression']);
  assert.equal(lowJobs.length, 1, 'job count remains 1 after low-tail append');

  // 2. Append high-threshold tail memories that exceed threshold.
  const currStory2 = await r.stories.get(owner, story.id);
  const worldCopy2 = JSON.parse(JSON.stringify(currStory2.state.world));
  worldCopy2.memories = worldCopy2.memories || [];
  for (let i = 0; i < 25; i++) {
    worldCopy2.memories.push(`超出阈值的新记忆内容条目 ${i}：测试用长文本记录，确保产生新计划，需要足够长以触发压缩`);
  }
  await r.stories.edit(owner, story.id, {
    base_revision: currStory2.revision,
    target: 'world',
    patch: { memories: worldCopy2.memories }
  });
  const storyBeforeSecondJob = await r.stories.get(owner, story.id);
  const afterHighTail = await r.storyMemory.scheduleAutoCompress(owner, story.id);
  assert.ok(afterHighTail !== null, 'a new auto compress job is planned');
  assert.notEqual(afterHighTail.job_id, scheduled.job_id, 'it produces a completely new job ID');

  let secondJob = null;
  for (let i = 0; i < 100; i++) {
    secondJob = await r.jobs.get(owner, afterHighTail.job_id);
    if (secondJob.status === 'ready' || secondJob.status === 'failed') break;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.equal(secondJob.status, 'ready', `second auto compression job completes successfully: ${JSON.stringify(secondJob.error)}`);
  // 检查 provider 总调用数是否为 2
  assert.equal(captured.length, 2, 'provider was called exactly twice in total');

  const allAutoJobs = await r.db.all('SELECT id FROM jobs WHERE owner_id = ? AND idempotency_scope = ? AND kind = ?', [owner, `story_memory_auto:${story.id}`, 'story_memory_compression']);
  assert.equal(allAutoJobs.length, 2, 'database has exactly 2 auto compression jobs for the story');

  const finalStory = await r.stories.get(owner, story.id);
  assert.deepEqual(finalStory.state.world.memories, storyBeforeSecondJob.state.world.memories, 'raw world memories are fully preserved');
  assert.deepEqual(finalStory.state.world.characters[0].variable.memories, storyBeforeSecondJob.state.world.characters[0].variable.memories, 'raw personal memories stay persisted');
  assert.equal(finalStory.revision, storyBeforeSecondJob.revision, 'cache 写入不增加 story revision');
});

test('disabled auto-compress does not trigger or call provider', async (t) => {
  const ctx = await startBrowserTestRuntime();
  t.after(() => ctx.cleanup());
  const r = ctx.runtime, owner = r.ownerId;
  const workspace = await r.library.createWorkspace(owner, { name: '禁用测试' });
  const imported = await r.documents.importText(owner, workspace.id, { title: '测试', text: '正文' });

  const worldMems = makeMemories('w', 20, 100);
  const story = await r.stories.create(owner, {
    workspace_id: workspace.id,
    document_id: imported.document.id,
    start_chapter_index: 0,
    characters: [],
    world: {
      memories: worldMems,
      memoryConfig: {
        auto_compress: {
          world: { enabled: false, trigger_chars: 1000, target_chars: 400 },
          personal: { enabled: false }
        }
      }
    }
  });

  let calls = 0;
  r.provider.request = async () => { calls++; return {}; };

  const scheduled = await r.storyMemory.scheduleAutoCompress(owner, story.id);
  assert.equal(scheduled, null);
  assert.equal(calls, 0);
});

test('auto-compress: prompt and keywords enter frozen job request, and duplicate input does not repeat', async (t) => {
  const ctx = await startBrowserTestRuntime();
  t.after(() => ctx.cleanup());
  const r = ctx.runtime, owner = r.ownerId;
  const workspace = await r.library.createWorkspace(owner, { name: '请求冻结测试' });
  const imported = await r.documents.importText(owner, workspace.id, { title: '测试', text: '正文' });
  const connection = await r.connections.save(owner, { name: '模拟', provider: 'test', base_url: 'http://127.0.0.1:9/v1', chat_model: 'synthetic', api_key: 'test' });
  await r.connections.setActive(owner, connection.id);

  const worldMems = makeMemories('w', 15, 100);
  const story = await r.stories.create(owner, {
    workspace_id: workspace.id,
    document_id: imported.document.id,
    start_chapter_index: 0,
    characters: [],
    world: {
      memories: worldMems,
      memoryConfig: {
        auto_compress: {
          world: {
            enabled: true,
            trigger_chars: 1000,
            target_chars: 400,
            prompt: '必须强调主线因果',
            keywords: ['关键密信', '青玉佩']
          }
        }
      }
    }
  });

  const scheduled1 = await r.storyMemory.scheduleAutoCompress(owner, story.id);
  assert.ok(scheduled1?.job_id);

  const job = await r.jobs.get(owner, scheduled1.job_id);
  assert.equal(job.request.background_auto, true);
  assert.equal(job.request.custom_prompt, '必须强调主线因果');
  assert.deepEqual(job.request.keywords, ['关键密信', '青玉佩']);

  // Duplicate identical input while running/queued returns the same visible job.
  const scheduled2 = await r.storyMemory.scheduleAutoCompress(owner, story.id);
  assert.equal(scheduled2?.job_id, scheduled1.job_id);
  assert.ok(['queued', 'running'].includes(scheduled2.status));
});

test('story turn submission succeeds concurrently while auto-compress is running', async (t) => {
  const ctx = await startBrowserTestRuntime();
  t.after(() => ctx.cleanup());
  const r = ctx.runtime, owner = r.ownerId;
  const workspace = await r.library.createWorkspace(owner, { name: '并发测试' });
  const imported = await r.documents.importText(owner, workspace.id, { title: '书店', text: '第一章\n书店开门了，阳光照进店内。' });
  const connection = await r.connections.save(owner, { name: '模拟', provider: 'test', base_url: 'http://127.0.0.1:9/v1', chat_model: 'synthetic', api_key: 'test' });
  await r.connections.setActive(owner, connection.id);

  const worldMems = makeMemories('w', 15, 100);
  let story = await r.stories.create(owner, {
    workspace_id: workspace.id,
    document_id: imported.document.id,
    start_chapter_index: 0,
    characters: [],
    world: {
      memories: worldMems,
      location: { path: ['书店'] },
      memoryConfig: {
        auto_compress: {
          world: { enabled: true, trigger_chars: 1000, target_chars: 400 }
        }
      }
    }
  });

  let resolveCompressJob;
  const compressGate = new Promise((res) => { resolveCompressJob = res; });

  r.provider.request = async ({ purpose }) => {
    if (purpose === 'story_memory_compression') {
      await compressGate;
      return {
        content: JSON.stringify({ scopes: [{ key: 'world', summary: ['世界记忆已提炼。'] }] }),
        finish_reason: 'stop',
        usage: { input_tokens: 10, output_tokens: 20 }
      };
    }
    if (purpose === 'story_turn') {
      return {
        content: JSON.stringify({
          narrative: '玩家走进了书店。',
          elapsedMinutes: 5,
          player: { behavior: '巡视书架', pose: { upper: '站立', lower: '站立' } },
          characterChanges: [],
          replies: [],
          spatialChanges: []
        }),
        finish_reason: 'stop',
        usage: { input_tokens: 10, output_tokens: 20 }
      };
    }
    return {};
  };

  // 1. Enqueue auto-compression
  const scheduled = await r.storyMemory.scheduleAutoCompress(owner, story.id);
  assert.ok(scheduled?.job_id);
  r.queue.wake();
  await delay(50);

  // Auto-compress job is now running, holding auto_compress lock
  const runningJob = await r.jobs.get(owner, scheduled.job_id);
  assert.equal(runningJob.status, 'running');

  // 2. Play a story turn in the meantime!
  const turnResult = await r.stories.queueTurn(owner, story.id, {
    base_revision: story.revision,
    branch_id: story.current_branch_id,
    action: '走进书店',
    turn_id: 'turn-concurrent-1'
  });
  r.queue.wake();

  let turnJob;
  for (let attempt = 0; attempt < 50; attempt++) {
    turnJob = await r.jobs.get(owner, turnResult.job_id);
    if (['committed', 'ready', 'failed'].includes(turnJob.status)) break;
    await delay(30);
  }
  assert.ok(['ready', 'committed'].includes(turnJob.status), `Story turn failed: ${JSON.stringify(turnJob.error)}`);

  // Verify story revision increased
  story = await r.stories.get(owner, story.id);
  assert.equal(story.revision, 1);

  // 3. Now let compress job finish
  resolveCompressJob();
  for (let attempt = 0; attempt < 50; attempt++) {
    const cJob = await r.jobs.get(owner, scheduled.job_id);
    if (['ready', 'failed'].includes(cJob.status)) break;
    await delay(30);
  }

  // 4. Check that compress applied to derived cache without bumping revision or corrupting story!
  story = await r.stories.get(owner, story.id);
  assert.equal(story.revision, 1, 'Story revision remains 1 (no CAS conflict)');
  const context = buildStoryContext({ world: story.state.world, cursor: { chapter_index: 0, active_end: 5000 } });
  assert.equal(context.context.world_memories[0].text, '世界记忆已提炼。');
});

test('auto-apply succeeds when tail memories appended; rejects when old prefix modified or branch changed', async (t) => {
  const ctx = await startBrowserTestRuntime();
  t.after(() => ctx.cleanup());
  const r = ctx.runtime, owner = r.ownerId;
  const workspace = await r.library.createWorkspace(owner, { name: '前缀一致性' });
  const imported = await r.documents.importText(owner, workspace.id, { title: '测试', text: '正文' });
  const connection = await r.connections.save(owner, { name: '模拟', provider: 'test', base_url: 'http://127.0.0.1:9/v1', chat_model: 'synthetic', api_key: 'test' });
  await r.connections.setActive(owner, connection.id);

  const worldMems = makeMemories('w', 15, 100);
  let story = await r.stories.create(owner, {
    workspace_id: workspace.id,
    document_id: imported.document.id,
    start_chapter_index: 0,
    characters: [],
    world: {
      memories: worldMems,
      memoryConfig: {
        auto_compress: {
          world: { enabled: true, trigger_chars: 1000, target_chars: 400 }
        }
      }
    }
  });

  r.provider.request = async () => ({
    content: JSON.stringify({ scopes: [{ key: 'world', summary: ['有效摘要。'] }] }),
    finish_reason: 'stop',
    usage: { input_tokens: 10, output_tokens: 20 }
  });

  const scheduled = await r.storyMemory.scheduleAutoCompress(owner, story.id);
  const job = await r.jobs.get(owner, scheduled.job_id);

  // Case A: Tail appended in the background
  story = await r.stories.edit(owner, story.id, {
    base_revision: story.revision,
    target: 'world',
    patch: { memories: [...worldMems, { id: 'w-tail', text: '新增的尾部记忆。' }] }
  });
  // Execute auto-compress job
  await r.storyMemory.execute(job);

  // Read back story and context: prefix summary is active, and tail is preserved!
  story = await r.stories.get(owner, story.id);
  const context = buildStoryContext({ world: story.state.world, cursor: { chapter_index: 0, active_end: 5000 } });
  assert.equal(context.context.world_memories.length, 2);
  assert.equal(context.context.world_memories[0].text, '有效摘要。');
  assert.equal(context.context.world_memories[1].text, '新增的尾部记忆。');

  // Case B: Old source prefix modified -> rejected on execute
  story = await r.stories.edit(owner, story.id, {
    base_revision: story.revision,
    target: 'world',
    patch: { memories: [{ id: 'w-1', text: '首条被篡改。' }, ...worldMems.slice(1)] }
  });
  await assert.rejects(
    () => r.storyMemory.execute(job),
    (err) => err.code === 'source_prefix_mismatch'
  );

  // Case C: Feature turned off -> rejected on execute
  story = await r.stories.edit(owner, story.id, {
    base_revision: story.revision,
    target: 'world',
    patch: { memoryConfig: { auto_compress: { world: { enabled: false } } } }
  });
  await assert.rejects(
    () => r.storyMemory.execute(job),
    (err) => err.code === 'auto_compress_disabled'
  );
});

test('overlong indivisible fact is rejected without losing original raw memories', async (t) => {
  const ctx = await startBrowserTestRuntime();
  t.after(() => ctx.cleanup());
  const r = ctx.runtime, owner = r.ownerId;
  const workspace = await r.library.createWorkspace(owner, { name: '超长拒绝' });
  const imported = await r.documents.importText(owner, workspace.id, { title: '测试', text: '正文' });
  const connection = await r.connections.save(owner, { name: '模拟', provider: 'test', base_url: 'http://127.0.0.1:9/v1', chat_model: 'synthetic', api_key: 'test' });
  await r.connections.setActive(owner, connection.id);

  const worldMems = makeMemories('w', 15, 100);
  const story = await r.stories.create(owner, {
    workspace_id: workspace.id,
    document_id: imported.document.id,
    start_chapter_index: 0,
    characters: [],
    world: {
      memories: worldMems,
      memoryConfig: {
        auto_compress: {
          world: { enabled: true, trigger_chars: 1000, target_chars: 400 }
        }
      }
    }
  });

  let providerCalls = 0;
  r.provider.request = async () => {
    providerCalls += 1;
    return ({
    // 无法保留任何完整事实时，不要用半句话覆盖原始记忆。
    content: JSON.stringify({ scopes: [{ key: 'world', summary: ['超'.repeat(500)] }] }),
    finish_reason: 'stop',
    usage: { input_tokens: 10, output_tokens: 20 }
    });
  };

  const scheduled = await r.storyMemory.scheduleAutoCompress(owner, story.id);
  let failedJob = null;
  for (let attempt = 0; attempt < 100; attempt += 1) {
    failedJob = await r.jobs.get(owner, scheduled.job_id);
    if (failedJob.status === 'failed') break;
    await delay(20);
  }
  assert.equal(failedJob.status, 'failed');
  assert.equal(failedJob.error.code, 'memory_compression_invalid');
  const observed = await r.storyMemory.scheduleAutoCompress(owner, story.id);
  assert.deepEqual(observed, { job_id: scheduled.job_id, status: 'failed' }, 'a failure remains discoverable during cooldown and is not resent');
  assert.equal(providerCalls, 1);

  // Raw memories remain intact
  const loaded = await r.stories.get(owner, story.id);
  assert.equal(loaded.state.world.memories.length, 15);
});

test('provider-wait changes invalidate auto-compression while a pure tail append remains eligible', async (t) => {
  const ctx = await startBrowserTestRuntime();
  t.after(() => ctx.cleanup());
  const r = ctx.runtime, owner = r.ownerId;
  const workspace = await r.library.createWorkspace(owner, { name: '模型等待期间变更' });
  const imported = await r.documents.importText(owner, workspace.id, { title: '测试', text: '第一章\n正文。' });
  const connection = await r.connections.save(owner, { name: '模拟', provider: 'test', base_url: 'http://127.0.0.1:9/v1', chat_model: 'synthetic', api_key: 'test' });
  await r.connections.setActive(owner, connection.id);
  r.storyMemory.queue = { wake() {} };

  const initialConfig = {
    world: { enabled: true, trigger_chars: 1000, target_chars: 400, prompt: '保留因果', keywords: ['旧线索'] },
    personal: { enabled: false }
  };
  const cases = [
    { name: 'prompt', change: (world) => ({ ...world, prompt: '强调人物关系' }), expected: 'memory_config_changed' },
    { name: 'keywords', change: (world) => ({ ...world, keywords: ['新线索'] }), expected: 'memory_config_changed' },
    { name: 'trigger', change: (world) => ({ ...world, trigger_chars: 1200 }), expected: 'memory_config_changed' },
    { name: 'target', change: (world) => ({ ...world, target_chars: 500 }), expected: 'memory_config_changed' },
    { name: 'prefix', expected: 'source_prefix_mismatch' },
    { name: 'disabled', change: (world) => ({ ...world, enabled: false }), expected: 'auto_compress_disabled' },
    { name: 'branch', expected: 'story_branch_changed' }
  ];

  for (const item of cases) {
    const memories = makeMemories(item.name, 15, 100);
    const story = await r.stories.create(owner, {
      workspace_id: workspace.id,
      document_id: imported.document.id,
      start_chapter_index: 0,
      characters: [],
      world: { memories, memoryConfig: { auto_compress: structuredClone(initialConfig) } }
    });
    const entered = deferred();
    const providerGate = deferred();
    r.provider.request = async () => {
      entered.resolve();
      await providerGate.promise;
      return {
        content: JSON.stringify({ scopes: [{ key: 'world', summary: ['有效摘要。'] }] }),
        finish_reason: 'stop',
        usage: { input_tokens: 10, output_tokens: 20 }
      };
    };

    const scheduled = await r.storyMemory.scheduleAutoCompress(owner, story.id);
    const job = await r.jobs.get(owner, scheduled.job_id);
    const execution = r.storyMemory.execute(job);
    await entered.promise;

    const latest = await r.stories.get(owner, story.id);
    if (item.name === 'prompt' || item.name === 'keywords' || item.name === 'trigger' || item.name === 'target' || item.name === 'disabled') {
      const worldConfig = item.change(initialConfig.world);
      await r.stories.edit(owner, story.id, {
        base_revision: latest.revision,
        target: 'world',
        patch: { memoryConfig: { auto_compress: { ...initialConfig, world: worldConfig } } }
      });
    } else if (item.name === 'prefix') {
      await r.stories.edit(owner, story.id, {
        base_revision: latest.revision,
        target: 'world',
        patch: { memories: [{ ...memories[0], text: '旧前缀已被修改。' }, ...memories.slice(1)] }
      });
    } else {
      await r.stories.navigate(owner, story.id, { base_revision: latest.revision, chapter_index: 0 });
    }

    providerGate.resolve();
    await assert.rejects(execution, (error) => error.code === item.expected, item.name);
    for (const table of ['story_memory_derived_cache', 'story_auto_memory_compressions']) {
      assert.equal(await r.db.get(`SELECT scope_key FROM ${table} WHERE story_id=?`, [story.id]), null, `${item.name}: no stale cache in ${table}`);
    }
  }

  const memories = makeMemories('tail-ok', 15, 100);
  const story = await r.stories.create(owner, {
    workspace_id: workspace.id,
    document_id: imported.document.id,
    start_chapter_index: 0,
    characters: [],
    world: { memories, memoryConfig: { auto_compress: structuredClone(initialConfig) } }
  });
  const entered = deferred();
  const providerGate = deferred();
  r.provider.request = async () => {
    entered.resolve();
    await providerGate.promise;
    return {
      content: JSON.stringify({ scopes: [{ key: 'world', summary: ['有效摘要。'] }] }),
      finish_reason: 'stop',
      usage: { input_tokens: 10, output_tokens: 20 }
    };
  };
  const scheduled = await r.storyMemory.scheduleAutoCompress(owner, story.id);
  const job = await r.jobs.get(owner, scheduled.job_id);
  const execution = r.storyMemory.execute(job);
  await entered.promise;
  const latest = await r.stories.get(owner, story.id);
  await r.stories.edit(owner, story.id, {
    base_revision: latest.revision,
    target: 'world',
    patch: { memories: [...memories, { id: 'tail-only', text: '单纯追加的尾部记忆。', known_from: { chapter_index: 0, offset: 0 } }] }
  });
  providerGate.resolve();
  await execution;
  const updated = await r.stories.get(owner, story.id);
  const context = buildStoryContext({ world: updated.state.world, cursor: { chapter_index: 0, active_end: 5000 } });
  assert.deepEqual(context.context.world_memories.map((entry) => entry.text), ['有效摘要。', '单纯追加的尾部记忆。']);
});

test('cache CAS retries after a concurrent tail append and writes both cache tables atomically', async (t) => {
  const ctx = await startBrowserTestRuntime();
  t.after(() => ctx.cleanup());
  const r = ctx.runtime, owner = r.ownerId;
  const workspace = await r.library.createWorkspace(owner, { name: '缓存写入 CAS' });
  const imported = await r.documents.importText(owner, workspace.id, { title: '测试', text: '第一章\n正文。' });
  const connection = await r.connections.save(owner, { name: '模拟', provider: 'test', base_url: 'http://127.0.0.1:9/v1', chat_model: 'synthetic', api_key: 'test' });
  await r.connections.setActive(owner, connection.id);
  r.storyMemory.queue = { wake() {} };
  const memories = makeMemories('cas-tail', 15, 100);
  const story = await r.stories.create(owner, {
    workspace_id: workspace.id,
    document_id: imported.document.id,
    start_chapter_index: 0,
    characters: [],
    world: {
      memories,
      memoryConfig: { auto_compress: { world: { enabled: true, trigger_chars: 1000, target_chars: 400 }, personal: { enabled: false } } }
    }
  });
  r.provider.request = async () => ({
    content: JSON.stringify({ scopes: [{ key: 'world', summary: ['有效摘要。'] }] }),
    finish_reason: 'stop',
    usage: { input_tokens: 10, output_tokens: 20 }
  });
  const scheduled = await r.storyMemory.scheduleAutoCompress(owner, story.id);
  const job = await r.jobs.get(owner, scheduled.job_id);
  const originalBatch = r.db.batch.bind(r.db);
  let injected = false;
  r.db.batch = async (statements) => {
    if (!injected && statements.some((statement) => statement.sql.includes('story_memory_derived_cache'))) {
      injected = true;
      const current = await r.stories.get(owner, story.id);
      await r.stories.edit(owner, story.id, {
        base_revision: current.revision,
        target: 'world',
        patch: { memories: [...memories, { id: 'tail-cas', text: 'CAS 检查间追加的尾部记忆。', known_from: { chapter_index: 0, offset: 0 } }] }
      });
    }
    return originalBatch(statements);
  };
  try {
    await r.storyMemory.execute(job);
  } finally {
    r.db.batch = originalBatch;
  }
  assert.equal(injected, true);
  assert.equal((await r.db.get('SELECT scope_key FROM story_memory_derived_cache WHERE story_id=?', [story.id])).scope_key, 'world');
  assert.equal((await r.db.get('SELECT scope_key FROM story_auto_memory_compressions WHERE story_id=?', [story.id])).scope_key, 'world');
  const updated = await r.stories.get(owner, story.id);
  const context = buildStoryContext({ world: updated.state.world, cursor: { chapter_index: 0, active_end: 5000 } });
  assert.deepEqual(context.context.world_memories.map((entry) => entry.text), ['有效摘要。', 'CAS 检查间追加的尾部记忆。']);
});

test('closing auto-compression restores raw world and personal memories in context', async (t) => {
  const ctx = await startBrowserTestRuntime();
  t.after(() => ctx.cleanup());
  const r = ctx.runtime, owner = r.ownerId;
  const workspace = await r.library.createWorkspace(owner, { name: '关闭后回退' });
  const imported = await r.documents.importText(owner, workspace.id, { title: '测试', text: '第一章\n正文。' });
  const connection = await r.connections.save(owner, { name: '模拟', provider: 'test', base_url: 'http://127.0.0.1:9/v1', chat_model: 'synthetic', api_key: 'test' });
  await r.connections.setActive(owner, connection.id);
  r.storyMemory.queue = { wake() {} };
  const worldMemories = makeMemories('world-close', 15, 100);
  const personalMemories = makeMemories('personal-close', 15, 100);
  const character = completeSyntheticCharacterCandidate().candidates[0].character;
  character.id = 'browser-aqing';
  character.variable.memories = personalMemories;
  const autoCompress = {
    world: { enabled: true, trigger_chars: 1000, target_chars: 400 },
    personal: { enabled: true, trigger_chars: 1000, target_chars: 400 }
  };
  const story = await r.stories.create(owner, {
    workspace_id: workspace.id,
    document_id: imported.document.id,
    start_chapter_index: 0,
    characters: [character],
    world: { memories: worldMemories, memoryConfig: { auto_compress: autoCompress } }
  });
  r.provider.request = async () => ({
    content: JSON.stringify({ scopes: [
      { key: 'world', summary: ['世界压缩摘要。'] },
      { key: 'character:browser-aqing', summary: ['个人压缩摘要。'] }
    ] }),
    finish_reason: 'stop',
    usage: { input_tokens: 10, output_tokens: 20 }
  });
  const scheduled = await r.storyMemory.scheduleAutoCompress(owner, story.id);
  const job = await r.jobs.get(owner, scheduled.job_id);
  await r.storyMemory.execute(job);
  let loaded = await r.stories.get(owner, story.id);
  let context = buildStoryContext({
    world: loaded.state.world,
    cursor: { chapter_index: 0, active_end: 5000 },
    visibleCharacters: loaded.state.world.characters
  });
  assert.equal(context.context.world_memories[0].text, '世界压缩摘要。');
  assert.equal(context.context.characters[0].variable.memories[0].text, '个人压缩摘要。');

  loaded = await r.stories.edit(owner, story.id, {
    base_revision: loaded.revision,
    target: 'world',
    patch: { memoryConfig: { auto_compress: { world: { ...autoCompress.world, enabled: false }, personal: { ...autoCompress.personal, enabled: false } } } }
  });
  context = buildStoryContext({
    world: loaded.state.world,
    cursor: { chapter_index: 0, active_end: 5000 },
    visibleCharacters: loaded.state.world.characters
  });
  assert.deepEqual(context.context.world_memories.map((entry) => entry.text), worldMemories.map((entry) => entry.text));
  assert.deepEqual(context.context.characters[0].variable.memories.map((entry) => entry.text), personalMemories.map((entry) => entry.text));
  assert.deepEqual(context.context.memory_compression.scopes, []);
});

test('completed derived summaries invalidate on world and personal config edits and replan from raw memories', async(t)=>{
  const ctx=await startBrowserTestRuntime();
  t.after(()=>ctx.cleanup());
  const r=ctx.runtime,owner=r.ownerId;
  const workspace=await r.library.createWorkspace(owner,{name:'记忆配置变更后重规划'});
  const imported=await r.documents.importText(owner,workspace.id,{title:'测试',text:'第一章\n正文。'});
  const connection=await r.connections.save(owner,{name:'模拟',provider:'test',base_url:'http://127.0.0.1:9/v1',chat_model:'synthetic',api_key:'test'});
  await r.connections.setActive(owner,connection.id);
  r.storyMemory.queue={wake(){}};
  const worldMemories=makeMemories('world-config-change',15,100);
  const personalMemories=makeMemories('personal-config-change',15,100);
  const character=completeSyntheticCharacterCandidate().candidates[0].character;
  character.id='config-change-character';
  character.variable.memories=personalMemories;
  const originalConfig={
    world:{enabled:true,trigger_chars:1000,target_chars:400,prompt:'保留世界因果',keywords:['旧世界线索']},
    personal:{enabled:true,trigger_chars:1000,target_chars:400,prompt:'保留个人关系',keywords:['旧个人线索']},
  };
  const story=await r.stories.create(owner,{
    workspace_id:workspace.id,document_id:imported.document.id,start_chapter_index:0,characters:[character],
    world:{memories:worldMemories,memoryConfig:{auto_compress:structuredClone(originalConfig)}},
  });
  let providerCalls=0;
  r.provider.request=async()=>{
    providerCalls+=1;
    return {content:JSON.stringify({scopes:[
      {key:'world',summary:['世界摘要。']},
      {key:'character:config-change-character',summary:['个人摘要。']},
    ]}),finish_reason:'stop',usage:{input_tokens:10,output_tokens:20}};
  };
  const scheduled=await r.storyMemory.scheduleAutoCompress(owner,story.id);
  const job=await r.jobs.get(owner,scheduled.job_id);
  await r.storyMemory.execute(job);
  await r.db.run("UPDATE jobs SET status='ready' WHERE id=? AND owner_id=?",[job.id,owner]);

  let loaded=await r.stories.get(owner,story.id);
  assert.equal(loaded.state.world.memoryCompression.scopes.world.config_fingerprint,autoCompressConfigFingerprint(originalConfig,'world'));
  assert.equal(loaded.state.world.memoryCompression.scopes['character:config-change-character'].config_fingerprint,autoCompressConfigFingerprint(originalConfig,'personal'));
  let context=buildStoryContext({world:loaded.state.world,cursor:{chapter_index:0,active_end:5000},visibleCharacters:loaded.state.world.characters});
  assert.equal(context.context.world_memories[0].text,'世界摘要。');
  assert.equal(context.context.characters[0].variable.memories[0].text,'个人摘要。');

  const changedConfig={
    world:{...originalConfig.world,trigger_chars:1100,prompt:'改为保留地点迁移',keywords:['新世界线索']},
    personal:{...originalConfig.personal,trigger_chars:1100,prompt:'改为保留关系变化',keywords:['新个人线索']},
  };
  loaded=await r.stories.edit(owner,story.id,{
    base_revision:loaded.revision,target:'world',patch:{memoryConfig:{auto_compress:changedConfig}},
  });
  const refreshed=await r.stories.get(owner,story.id);
  context=buildStoryContext({world:refreshed.state.world,cursor:{chapter_index:0,active_end:5000},visibleCharacters:refreshed.state.world.characters});
  assert.deepEqual(context.context.world_memories.map((entry)=>entry.text),worldMemories.map((entry)=>entry.text));
  assert.deepEqual(context.context.characters[0].variable.memories.map((entry)=>entry.text),personalMemories.map((entry)=>entry.text));
  assert.deepEqual(context.context.memory_compression.scopes,[]);

  let newJobRow=null;
  for(let attempt=0;attempt<100;attempt+=1){
    newJobRow=await r.db.get('SELECT id,request_json FROM jobs WHERE owner_id=? AND idempotency_scope=? ORDER BY created_at DESC,rowid DESC LIMIT 1',[owner,`story_memory_auto:${story.id}`]);
    if(newJobRow?.id!==job.id)break;
    await delay(10);
  }
  assert.ok(newJobRow&&newJobRow.id!==job.id,'the changed configuration creates a distinct auto-compression plan');
  const nextRequest=JSON.parse(newJobRow.request_json);
  assert.equal(nextRequest.planned_scopes.find((scope)=>scope.key==='world').config_fingerprint,autoCompressConfigFingerprint(changedConfig,'world'));
  assert.equal(nextRequest.planned_scopes.find((scope)=>scope.key==='character:config-change-character').config_fingerprint,autoCompressConfigFingerprint(changedConfig,'personal'));
  assert.deepEqual(nextRequest.sources.find((source)=>source.key==='world').entries,worldMemories,'world replan starts from raw entries, not the old summary');
  assert.deepEqual(nextRequest.sources.find((source)=>source.key==='character:config-change-character').entries,personalMemories,'personal replan starts from raw entries, not the old summary');
  assert.equal(providerCalls,1,'reading and replanning after configuration changes uses no additional model call');
});

test('restart recovery handles running memory compression jobs', async (t) => {
  const ctx = await startBrowserTestRuntime();
  t.after(() => ctx.cleanup());
  const r = ctx.runtime, owner = r.ownerId;
  const workspace = await r.library.createWorkspace(owner, { name: '恢复测试' });
  const imported = await r.documents.importText(owner, workspace.id, { title: '测试', text: '正文' });

  const worldMems = makeMemories('w', 15, 100);
  const story = await r.stories.create(owner, {
    workspace_id: workspace.id,
    document_id: imported.document.id,
    start_chapter_index: 0,
    characters: [],
    world: {
      memories: worldMems,
      memoryConfig: {
        auto_compress: {
          world: { enabled: true, trigger_chars: 1000, target_chars: 400 }
        }
      }
    }
  });

  // Insert a mock job marked as running without saved result
  const jobId = 'mock-job-restart-1';
  await r.db.run(
    "INSERT INTO jobs(id, owner_id, kind, status, idempotency_scope, idempotency_key, request_hash, request_json, created_at, updated_at) VALUES (?, ?, 'story_memory_compression', 'running', ?, 'key1', 'h1', '{}', datetime('now'), datetime('now'))",
    [jobId, owner, `story_memory_auto:${story.id}`]
  );

  await r.queue.recover();

  const recovered = await r.jobs.get(owner, jobId);
  // Without saved batch, marked queued or interrupted_unknown
  assert.ok(['queued', 'interrupted_unknown'].includes(recovered.status));
});

test('incremental compression of existing summary + new tail when memories exceed single batch budget', () => {
  const worldMems = makeMemories('w', 30, 200); // 6000 chars total
  const world = {
    memories: worldMems,
    characters: []
  };
  const cursor = { chapter_index: 0, active_end: 10000 };
  const config = {
    world: { enabled: true, trigger_chars: 1000, target_chars: 500 }
  };
  // Simulate an existing summary covering entries 0..15
  const derivedScopes = {
    world: {
      source_count: 15,
      source_hash: 'mock_hash',
      summary: ['旧摘要1', '旧摘要2']
    }
  };
  // Mock source_hash matching prefix 0..15
  const hash = createHash('sha256').update(canonicalJson(worldMems.slice(0, 15))).digest('hex');
  derivedScopes.world.source_hash = hash;

  const plan = planAutoCompression({
    world,
    cursor,
    config,
    derivedScopes,
    maxBatchChars: 2500 // budget smaller than total tail
  });

  assert.ok(plan);
  const scope = plan.plannedScopes[0];
  assert.equal(scope.key, 'world');
  // source_count covers existing 15 + batch of tail
  assert.ok(scope.source_count > 15);
  // Input entries sent to LLM has existing summary points + tail entries
  const inputEntries = plan.sources[0].entries;
  assert.ok(inputEntries.some((e) => e.text.includes('【既有长期世界记忆】')));
  assert.ok(inputEntries.some((e) => e.text.includes('【w】')));
});

test('single-entry threshold and second pass count the effective text, including Unicode',async t=>{
  const ctx=await startBrowserTestRuntime();
  t.after(()=>ctx.cleanup());
  const r=ctx.runtime, owner=r.ownerId;
  const workspace=await r.library.createWorkspace(owner,{name:'按字数压缩'});
  const imported=await r.documents.importText(owner,workspace.id,{title:'渡口',text:'第一章\n渡船靠岸。'});
  const connection=await r.connections.save(owner,{name:'模拟',provider:'test',base_url:'http://127.0.0.1:9/v1',chat_model:'synthetic',api_key:'test-only'});
  await r.connections.setActive(owner,connection.id);
  const config={world:{enabled:true,trigger_chars:200,target_chars:100},personal:{enabled:true,trigger_chars:200,target_chars:100}};
  const raw='甲'.repeat(199)+'🌲';
  const story=await r.stories.create(owner,{workspace_id:workspace.id,document_id:imported.document.id,start_chapter_index:0,characters:[],world:{memories:[raw],memoryConfig:{auto_compress:config}}});
  const calls=[];
  r.provider.request=async options=>{
    calls.push(options.messages.at(-1).content);
    return {content:JSON.stringify({scopes:[{key:'world',memories:['乙'.repeat(99)+'。','多出的次要信息。']}]}),finish_reason:'stop',usage:{input_tokens:1,output_tokens:1}};
  };
  const scheduled=await r.storyMemory.scheduleAutoCompress(owner,story.id);
  let job;
  for(let n=0;n<120;n++){
    job=await r.jobs.get(owner,scheduled.job_id);
    if(['failed','ready'].includes(job.status))break;
    await delay(20);
  }
  assert.equal(job.status,'ready',JSON.stringify(job.error));
  assert.equal(job.result.summary_chars,100);
  const fresh=await r.stories.get(owner,story.id);
  assert.equal(fresh.revision,story.revision);
  assert.deepEqual(fresh.state.world.memories,[raw]);
  const view=buildStoryContext({world:fresh.state.world,cursor:fresh.state.cursor});
  assert.equal(view.context.world_memories[0].text,'乙'.repeat(99)+'。');
  assert.ok(!view.serialized.includes(raw));
  assert.match(calls[0],/"target_chars":100/);
  const world=fresh.state.world;
  world.memories.push('丙'.repeat(99));
  assert.equal(planAutoCompression({world,config}),null);
  world.memories.push('🌲');
  const next=planAutoCompression({world,config});
  assert.equal(next.plannedScopes[0].source_count,3);
  assert.ok(!JSON.stringify(next.sources).includes(raw));
  const personal=planAutoCompression({world:{characters:[{id:'one',variable:{memories:[raw]}}]},config});
  assert.equal(personal.plannedScopes[0].key,'character:one');
  assert.equal(calls.length,1);
});
test('place editor persists new places, rename, description, duplicate handling and deletion',async t=>{
  const ctx=await startBrowserTestRuntime();
  t.after(()=>ctx.cleanup());
  const r=ctx.runtime, owner=r.ownerId;
  const workspace=await r.library.createWorkspace(owner,{name:'地点编辑'});
  const imported=await r.documents.importText(owner,workspace.id,{title:'车站',text:'第一章\n月台上有一盏灯。'});
  let story=await r.stories.create(owner,{workspace_id:workspace.id,document_id:imported.document.id,start_chapter_index:0,characters:[],world:{location:{path:['月台']},locationRegistry:[{id:'stop',name:'月台',source:'manual'}]}});
  const edit=async patch=>{
    story=await r.stories.edit(owner,story.id,{base_revision:story.revision,target:'place_memory',patch});
    story=await r.stories.get(owner,story.id);
    return story.state.world;
  };
  let world=await edit({op:'create',name:'候车厅',parent:['车站'],description:'窗外有银杏。'});
  const item=world.placeMemory.entries.find(row=>row.path.at(-1)==='候车厅');
  assert.ok(item.favorite);
  await assert.rejects(edit({op:'create',name:'候车厅',parent:['车站']}),e=>e.code==='duplicate_place');
  world=await edit({op:'update',id:item.id,name:'候车室',description:'朝南。'});
  assert.equal(world.placeMemory.entries.find(row=>row.id===item.id).description,'朝南。');
  const here=world.placeMemory.entries.find(row=>row.path.at(-1)==='月台');
  world=await edit({op:'update',id:here.id,name:'一号月台',description:'灯已熄灭。'});
  assert.deepEqual(world.location.path,['一号月台']);
  assert.deepEqual(world.player.location.path,world.location.path);
  assert.equal(world.locationRegistry[0].name,'一号月台');
  await assert.rejects(edit({op:'delete',id:here.id}),e=>e.code==='current_place');
  world=await edit({op:'delete',id:item.id});
  assert.ok(!world.placeMemory.entries.some(row=>row.id===item.id));
  assert.equal(world.placeMemory.entries[0].description,'灯已熄灭。');
});
