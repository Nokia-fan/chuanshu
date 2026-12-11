import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { ChapterPreparationService } from '../fixtures/retired-chapter-preparation.mjs';

const sha = (text) => createHash('sha256').update(text).digest('hex');

class MemoryDb {
  constructor(jobs) {
    this.jobs = jobs;
    this.artifacts = new Map();
    this.aliases = new Map();
    this.batches = new Map();
    this.attempts = new Map();
    this.beforeBatch = null;
  }

  #batchKey(jobId, index) { return `${jobId}:${index}`; }
  #aliasKey(ownerId, documentId, logicalKey) { return `${ownerId}:${documentId}:${logicalKey}`; }

  async get(sql, params = []) {
    if (sql.includes('FROM artifact_aliases')) {
      const alias = this.aliases.get(this.#aliasKey(params[0], params[1], params[2]));
      return alias ? structuredClone(this.artifacts.get(alias.artifact_id) || null) : null;
    }
    if (sql.includes('FROM job_batches')) return structuredClone(this.batches.get(this.#batchKey(params[0], Number(params[1]))) || null);
    if (sql.includes('FROM provider_attempts')) return structuredClone(this.attempts.get(`${params[0]}:${params[1]}`) || null);
    throw new Error(`Unexpected get query: ${sql}`);
  }

  async all(sql, params = []) {
    if (sql.includes('FROM job_batches')) {
      return [...this.batches.values()].filter((row) => row.job_id === params[0]).sort((a, b) => a.batch_index - b.batch_index).map((row) => structuredClone(row));
    }
    throw new Error(`Unexpected all query: ${sql}`);
  }

  async run(sql, params = []) {
    if (sql.startsWith('INSERT INTO job_batches')) {
      const [id, jobId, batchIndex, requestJson, createdAt, updatedAt] = params;
      const key = this.#batchKey(jobId, batchIndex);
      this.batches.set(key, { id, job_id: jobId, batch_index: batchIndex, status: 'requesting', request_json: requestJson, result_json: null, error_json: null, created_at: createdAt, updated_at: updatedAt });
      return { changes: 1 };
    }
    if (sql.startsWith('INSERT OR IGNORE INTO job_batches')) {
      const [id, jobId, batchIndex, status, requestJson, resultJson, errorJson, createdAt, updatedAt] = params;
      const key = this.#batchKey(jobId, batchIndex);
      if (!this.batches.has(key)) this.batches.set(key, { id, job_id: jobId, batch_index: batchIndex, status, request_json: requestJson, result_json: resultJson, error_json: errorJson, created_at: createdAt, updated_at: updatedAt });
      return { changes: this.batches.has(key) ? 1 : 0 };
    }
    if (sql.startsWith("UPDATE job_batches SET status='response_saved'")) {
      const [resultJson, updatedAt, jobId, batchIndex] = params;
      return this.#updateBatch(jobId, batchIndex, { status: 'response_saved', result_json: resultJson, error_json: null, updated_at: updatedAt });
    }
    if (sql.startsWith("UPDATE job_batches SET status='result_saved'")) {
      const [resultJson, updatedAt, jobId, batchIndex] = params;
      return this.#updateBatch(jobId, batchIndex, { status: 'result_saved', result_json: resultJson, error_json: null, updated_at: updatedAt });
    }
    if (sql.startsWith('UPDATE job_batches SET status=?')) {
      const [status, errorJson, updatedAt, jobId, batchIndex] = params;
      return this.#updateBatch(jobId, batchIndex, { status, error_json: errorJson, updated_at: updatedAt });
    }
    throw new Error(`Unexpected run query: ${sql}`);
  }

  #updateBatch(jobId, batchIndex, values) {
    const row = this.batches.get(this.#batchKey(jobId, Number(batchIndex)));
    if (!row) return { changes: 0 };
    Object.assign(row, values);
    return { changes: 1 };
  }

  async batch(statements) {
    this.beforeBatch?.();
    const artifacts = new Map(this.artifacts);
    const aliases = new Map([...this.aliases].map(([key, value]) => [key, structuredClone(value)]));
    const jobs = new Map([...this.jobs].map(([key, value]) => [key, structuredClone(value)]));
    const results = [];
    for (const { sql, params, expectChanges } of statements) {
      let changes = 1;
      if (sql.startsWith('INSERT INTO artifacts')) {
        const [id, ownerId, documentId, logicalKey, fingerprint, revision, status, dataJson, createdAt] = params;
        artifacts.set(id, { id, owner_id: ownerId, document_id: documentId, logical_key: logicalKey, fingerprint, revision, status, data_json: dataJson, created_at: createdAt });
      } else if (sql.startsWith('UPDATE artifact_aliases')) {
        const [artifactId, updatedAt, ownerId, documentId, logicalKey, previousId] = params;
        const key = this.#aliasKey(ownerId, documentId, logicalKey);
        if (aliases.get(key)?.artifact_id !== previousId) changes = 0;
        else aliases.set(key, { owner_id: ownerId, document_id: documentId, logical_key: logicalKey, artifact_id: artifactId, updated_at: updatedAt });
      } else if (sql.startsWith('INSERT INTO artifact_aliases')) {
        const [ownerId, documentId, logicalKey, artifactId, updatedAt] = params;
        const key = this.#aliasKey(ownerId, documentId, logicalKey);
        if (aliases.has(key)) changes = 0;
        else aliases.set(key, { owner_id: ownerId, document_id: documentId, logical_key: logicalKey, artifact_id: artifactId, updated_at: updatedAt });
      } else if (sql.startsWith("UPDATE jobs SET status='committed'")) {
        const [resultJson, updatedAt, jobId, ownerId] = params;
        const row = jobs.get(jobId);
        if (!row || row.owner_id !== ownerId || row.status !== 'ready') changes = 0;
        else { row.status = 'committed'; row.result_json = resultJson; row.result = JSON.parse(resultJson); row.updated_at = updatedAt; }
      } else throw new Error(`Unexpected batch query: ${sql}`);
      if (expectChanges != null && changes !== expectChanges) {
        const error = new Error('optimistic change count mismatch');
        error.code = 'EXPECT_CHANGES';
        throw error;
      }
      results.push({ changes });
    }
    this.artifacts = artifacts;
    this.aliases = aliases;
    for (const [key, value] of jobs) this.jobs.set(key, value);
    return results;
  }
}

function rangeFor(text, { index = 0, chapterId = `chapter-${index + 1}`, title = `章节${index + 1}`, revision = 'source-r1', documentId = 'doc-1' } = {}) {
  const length = Array.from(text).length;
  return {
    document_id: documentId,
    document_revision: revision,
    chapter_id: chapterId,
    chapter_index: index,
    chapter_title: title,
    chapter_sha256: sha(text),
    normalizer_version: 'v1',
    start: 0,
    end: length,
    text,
    char_count: length
  };
}

function outputFor(messages, { invalidQuote = false, invalidSentenceQuote = false, index = 0 } = {}) {
  const payload = JSON.parse(messages.at(-1).content);
  const source = payload.source_ranges[0];
  const quote = invalidQuote ? '这段内容不在原文中' : Array.from(source.text).slice(0, Math.min(10, Array.from(source.text).length)).join('');
  const cite = [{ source_id: source.source_id, quote }];
  const sentenceCite = [{ source_id: source.source_id, quote: invalidSentenceQuote ? '句子卡引用不在原文中' : quote }];
  return JSON.stringify({
    synopsis: { text: `第 ${index + 1} 段梗概：${quote}`, citations: cite },
    route_beats: [{ phase: index === 0 ? '开端' : '推进', summary: `第 ${index + 1} 段的重要走向`, citations: cite }],
    scenes: [], events: [], facts: [],
    people: [{ name: '林遥', aliases: ['阿遥'], presence: 'present', citations: cite }],
    sentence_cards: [{ summary: `句子卡摘要 ${index + 1}`, citations: sentenceCite }],
    choice_points: [], rule_card_candidates: []
  });
}

function harness({ text = '前前前前前😀林遥在城门口等待朋友。' + '后'.repeat(100), revision = 'source-r1', providerResponses = [] } = {}) {
  const jobsState = new Map();
  const db = new MemoryDb(jobsState);
  const range = rangeFor(text, { revision });
  const document = { id: 'doc-1', source_revision: revision, normalizer_version: 'v1' };
  const calls = [];
  let responseIndex = 0;
  const library = {
    getDocument: async (_ownerId, documentId) => {
      if (documentId !== document.id) throw new Error('wrong document');
      return { ...document };
    },
    previewSourceScope: async (_ownerId, request) => {
      if (request.document_revision !== document.source_revision) {
        const error = new Error('source revision changed'); error.code = 'source_revision_changed'; error.status = 409; throw error;
      }
      const selected = request.selected_chapter_indices || [range.chapter_index];
      const ranges = selected.map((index) => ({ ...range, chapter_index: index, chapter_id: `chapter-${index + 1}`, chapter_title: `章节${index + 1}` }));
      return { document_id: document.id, document_revision: document.source_revision, selected_chapter_indices: selected, ranges, total_chars: ranges.reduce((sum, item) => sum + item.char_count, 0) };
    }
  };
  const connections = {
    snapshot: async (_ownerId, _id, purpose) => ({ id: 'conn-1', name: '合成连接', provider: 'mock', base_url: 'https://mock.invalid/v1', chat_model: 'mock-model', revision: 3, secret_ref: 'secret-ref', purpose, model: 'mock-model', options: { json: true } }),
    fromSnapshot: async (_ownerId, snapshot) => ({ ...snapshot, api_key: 'test-secret', model: snapshot.model || snapshot.chat_model })
  };
  const provider = {
    request: async (request) => {
      calls.push(request);
      const next = providerResponses[responseIndex++];
      if (next instanceof Error) throw next;
      if (typeof next === 'function') return next(request);
      return next || { content: outputFor(request.messages, { index: JSON.parse(request.messages.at(-1).content).batch_index }), model: 'mock-model', finish_reason: 'stop', attempt_id: `attempt-${calls.length}`, usage: { provider: 'mock', model: 'mock-model', input_tokens: 10, output_tokens: 20, total_tokens: 30, estimated: false } };
    }
  };
  const jobs = {
    enqueue: async (ownerId, kind, scope, key, request) => {
      const found = [...jobsState.values()].find((row) => row.owner_id === ownerId && row.idempotency_scope === scope && row.idempotency_key === key);
      if (found) return structuredClone(found);
      const row = { id: `job-${jobsState.size + 1}`, owner_id: ownerId, kind, status: 'queued', idempotency_scope: scope, idempotency_key: key, request, result: null, result_json: null };
      jobsState.set(row.id, row);
      return structuredClone(row);
    },
    get: async (ownerId, id) => {
      const row = jobsState.get(id);
      if (!row || row.owner_id !== ownerId) throw new Error('job not found');
      return structuredClone(row);
    },
    event: async () => {}
  };
  const service = new ChapterPreparationService({ db, library, connections, provider, jobs });
  return { service, db, jobsState, calls, jobs, library, connections, document, range };
}

async function enqueueAndExecute(h, { batchCharLimit = 3500, maxTokens, force = false, requestId = 'request-1', selectedChapterIndices = [0] } = {}) {
  const queued = await h.service.enqueue('owner-1', {
    document_id: 'doc-1',
    document_revision: h.document.source_revision,
    selected_chapter_indices: selectedChapterIndices,
    batch_char_limit: batchCharLimit,
    ...(maxTokens !== undefined ? { max_tokens: maxTokens } : {}),
    force,
    request_id: requestId
  });
  const job = h.jobsState.get(queued.job_id);
  const result = await h.service.execute(job);
  job.status = 'ready';
  job.result = result;
  job.result_json = JSON.stringify(result);
  return { queued, job, result };
}

test('uses an unlimited (0) default output budget while preserving an explicit value', async () => {
  const defaultBudget = harness();
  const defaultRun = await enqueueAndExecute(defaultBudget);
  assert.equal(defaultRun.job.request.parameters.max_tokens, 0);
  assert.equal(defaultBudget.calls[0].maxTokens, 0);

  const explicit = harness();
  const explicitRun = await enqueueAndExecute(explicit, { maxTokens: 4096 });
  assert.equal(explicitRun.job.request.parameters.max_tokens, 4096);
  assert.equal(explicit.calls[0].maxTokens, 4096);
});

test('prepares complete selected chapters with exact codepoint citations and atomically publishes immutable artifacts', async () => {
  const h = harness({ text: '前前前前前😀林遥在城门口等待朋友。' + '后'.repeat(2100) });
  const { job, result } = await enqueueAndExecute(h, { batchCharLimit: 2000 });

  assert.equal(result.status, 'ready');
  assert.equal(result.coverage.complete, true);
  assert.equal(result.coverage.chapters[0].covered_chars, Array.from(h.range.text).length);
  assert.equal(result.chapters[0].coverage.coverage_ratio, 1);
  assert.equal(result.chapters[0].events.length, 0);
  assert.equal(result.chapters[0].person_candidates[0].presence, 'present');
  assert.equal(result.chapters[0].route_beats.length, 2);
  assert.equal(result.chapters[0].synopsis.route_beats.length, 2);
  assert.ok(result.chapters[0].route_beats.length <= 5);
  assert.ok(result.chapters[0].route_beats.every((beat) => Array.from(beat.summary).length <= 40));
  assert.equal(result.chapters[0].synopsis.summary_kind, 'full_synopsis');
  assert.match(result.chapters[0].synopsis.text, /第 1 段梗概/u);
  assert.match(result.chapters[0].synopsis.text, /第 2 段梗概/u);
  assert.equal(result.quality.complete, true);
  assert.equal(result.chapters[0].sentence_cards.length, 2);
  assert.equal(result.chapters[0].sentence_cards[0].quote, Array.from(h.range.text).slice(0, 10).join(''));
  assert.deepEqual(result.chapters[0].sentence_cards[0].source_range, { start: 0, end: 10, offset_basis: 'source_normalized_v1' });
  assert.equal(result.chapters[0].sentence_cards[1].source_range.start, 2000);
  assert.equal(result.chapters[0].sentence_cards[1].citations[0].document_revision, 'source-r1');
  assert.equal(result.chapters[0].synopsis.segments.length, 2);
  assert.equal(result.chapters[0].synopsis.segments[0].citations[0].end, 10);
  assert.equal(result.usage.input_tokens, 20);
  assert.equal(h.calls.length, 2);

  const receipt = await h.service.apply('owner-1', job.id, { base_revisions: { 'chapter-1': 0 } });
  assert.equal(receipt.artifacts.length, 1);
  assert.equal(receipt.artifacts[0].revision, 1);
  const artifact = await h.service.getPrepared('owner-1', 'doc-1', 'chapter-1');
  assert.equal(artifact.id, receipt.artifacts[0].id);
  assert.equal(artifact.status, 'ready');
  assert.deepEqual(artifact.data.sentence_cards, result.chapters[0].sentence_cards);
  assert.equal(artifact.data.generation.generation_key, result.generation.generation_keys['chapter-1']);
  assert.equal(h.jobsState.get(job.id).status, 'committed');
});

test('preserves every long-chapter batch fact and ending independently of five route cards without duplicating source input', async () => {
  const batchSize = 500;
  const batchCount = 8;
  const facts = Array.from({ length: batchCount }, (_, index) => `关键事实${String(index + 1).padStart(2, '0')}`);
  const ending = '全章结局：林遥带着证据安全离开，真相公开。';
  const segments = facts.map((fact, index) => {
    const state = `段末状态${String(index + 1).padStart(2, '0')}`;
    const endingText = index === batchCount - 1 ? ending : '';
    const prefix = `${fact}：林遥确认关键线索；${state}：她继续核对证据。`;
    return `${prefix}${'经过'.repeat(batchSize)}${endingText}`.slice(0, batchSize - Array.from(endingText).length) + endingText;
  });
  const text = segments.join('');
  assert.equal(Array.from(text).length, batchSize * batchCount);
  assert.ok(segments.at(-1).endsWith(ending));

  const controlledResponse = (request) => {
    const payload = JSON.parse(request.messages.at(-1).content);
    const source = payload.source_ranges[0];
    const fact = source.text.match(/关键事实\d{2}/u)?.[0];
    const state = source.text.match(/段末状态\d{2}/u)?.[0];
    const endText = payload.chapter_batch.is_chapter_end ? source.text.match(/全章结局：[\s\S]+$/u)?.[0] : null;
    const citations = [fact, state, ...(endText ? [endText] : [])].map((quote) => ({ source_id: source.source_id, quote }));
    const response = JSON.parse(outputFor(request.messages, { index: payload.chapter_batch.index }));
    response.synopsis = {
      text: `保留${fact}与${state}${endText ? `；${endText}` : ''}`,
      citations
    };
    response.route_beats = [0, 1].map((offset) => ({
      phase: '推进',
      summary: `第${payload.chapter_batch.index + 1}段节点${offset + 1}`,
      citations: [{ source_id: source.source_id, quote: fact }]
    }));
    return { content: JSON.stringify(response), model: 'controlled-mock', finish_reason: 'stop' };
  };
  const h = harness({ text, providerResponses: Array.from({ length: batchCount }, () => controlledResponse) });
  const { result } = await enqueueAndExecute(h, { batchCharLimit: batchSize });

  assert.equal(result.status, 'ready');
  assert.equal(result.batch_count, batchCount);
  assert.equal(result.chapters[0].synopsis.segments.length, batchCount);
  assert.ok(result.chapters[0].route_beats.length <= 5);
  for (const fact of facts) assert.ok(result.chapters[0].synopsis.text.includes(fact), `missing ${fact}`);
  for (let index = 1; index <= batchCount; index += 1) assert.ok(result.chapters[0].synopsis.text.includes(`段末状态${String(index).padStart(2, '0')}`));
  assert.ok(result.chapters[0].synopsis.text.includes(ending));

  const sentRanges = [];
  for (const [index, request] of h.calls.entries()) {
    const payload = JSON.parse(request.messages.at(-1).content);
    const source = payload.source_ranges[0];
    const preparationPrompt = request.messages.find(({ prompt_key }) => prompt_key === 'preparation')?.content || '';
    const selectionPrompt = request.messages.find(({ prompt_key }) => prompt_key === 'preparation_selection')?.content || '';
    assert.equal(payload.source_ranges.length, 1);
    assert.equal(source.text, segments[index]);
    assert.equal(payload.chapter_batch.index, index);
    assert.equal(payload.chapter_batch.count, batchCount);
    assert.equal(payload.chapter_batch.is_chapter_start, index === 0);
    assert.equal(payload.chapter_batch.is_chapter_end, index === batchCount - 1);
    assert.match(preparationPrompt, /若是最后一批，应写明原文实际结局/u);
    assert.match(preparationPrompt, /不因路线节点数量或字数限制截断摘要/u);
    assert.match(selectionPrompt, /服务端会在全章汇总后最多保留 5 个/u);
    const requestText = request.messages.map(({ content }) => content).join('\n');
    assert.equal(requestText.split(source.text).length - 1, 1, 'each raw batch is sent once');
    sentRanges.push(source.text);
  }
  assert.equal(sentRanges.join(''), text, 'provider input partitions the chapter without overlap or omission');
});

test('generates cited overview fields only at chapter boundaries and preserves them through publish and readback', async () => {
  const batchSize = 500;
  const firstPrefix = '故事开始于旧站门口；开篇出现蓝色车票。';
  const secondPrefix = '终章里，林遥决定沿河离开；未解线索是信封背面的地址。';
  const first = `${firstPrefix}${'甲'.repeat(batchSize - Array.from(firstPrefix).length)}`;
  const second = `${secondPrefix}${'乙'.repeat(batchSize - Array.from(secondPrefix).length)}`;
  const text = first + second;
  assert.equal(Array.from(text).length, batchSize * 2);

  const controlledResponse = (request) => {
    const payload = JSON.parse(request.messages.at(-1).content);
    const source = payload.source_ranges[0];
    const index = payload.chapter_batch.index;
    const quote = (value) => ({ source_id: source.source_id, quote: value });
    const response = JSON.parse(outputFor(request.messages, { index }));
    response.opening = {
      location: index === 0 ? '旧站入口' : '批次二不应覆盖开篇',
      citations: [quote(index === 0 ? '故事开始于旧站门口' : '信封背面的地址')]
    };
    response.ending = {
      state: index === 1 ? '林遥决定沿河离开' : '批次一不应覆盖结局',
      citations: [quote(index === 1 ? '决定沿河离开' : '蓝色车票')]
    };
    response.unresolved_clues = [{
      text: index === 0 ? '蓝色车票上的旧站印记' : '信封背面的地址尚未解释',
      citations: [quote(index === 0 ? '蓝色车票' : '信封背面的地址')]
    }];
    response.events = [{
      order: index + 1,
      condition: index === 0 ? '她收到线索' : '林遥作出决定',
      event: index === 0 ? '出现蓝色车票' : '她决定沿河离开',
      citations: [quote(index === 0 ? '蓝色车票' : '决定沿河离开')]
    }];
    return { content: JSON.stringify(response), model: 'controlled-mock', finish_reason: 'stop' };
  };
  const h = harness({ text, providerResponses: [controlledResponse, controlledResponse] });
  const { job, result } = await enqueueAndExecute(h, { batchCharLimit: batchSize });

  assert.equal(result.status, 'ready');
  const prepared = result.chapters[0];
  assert.equal(prepared.overview.opening.location, '旧站入口');
  assert.equal(prepared.overview.ending.state, '林遥决定沿河离开');
  assert.deepEqual(prepared.overview.unresolved_clues.map(({ text: clue }) => clue), [
    '蓝色车票上的旧站印记', '信封背面的地址尚未解释'
  ]);
  assert.deepEqual(prepared.synopsis.events.map(({ event, source_order, source_end, citations }) => [
    event, source_order, source_end, citations[0].quote
  ]), [
    ['出现蓝色车票', first.indexOf('蓝色车票'), first.indexOf('蓝色车票') + Array.from('蓝色车票').length, '蓝色车票'],
    ['她决定沿河离开', batchSize + second.indexOf('决定沿河离开'), batchSize + second.indexOf('决定沿河离开') + Array.from('决定沿河离开').length, '决定沿河离开']
  ]);
  assert.equal(prepared.overview.opening.citations[0].document_revision, 'source-r1');
  assert.equal(prepared.overview.ending.citations[0].chapter_id, 'chapter-1');

  const receipt = await h.service.apply('owner-1', job.id, { base_revisions: { 'chapter-1': 0 } });
  const artifact = await h.service.getPrepared('owner-1', 'doc-1', 'chapter-1');
  assert.equal(receipt.artifacts[0].revision, 1);
  assert.deepEqual(artifact.data.overview, prepared.overview);
  assert.deepEqual(artifact.data.synopsis.events, prepared.synopsis.events);
});

test('derives compatibility routes from events without reinterpreting resolved citations', async () => {
  const batchSize = 3500;
  const prefixes = ['😀林遥在旧站等候朋友。', '😀林遥沿河前往书店。'];
  const text = prefixes.map((prefix) => prefix + '甲'.repeat(batchSize - Array.from(prefix).length)).join('');
  const respond = (request) => {
    const payload = JSON.parse(request.messages.at(-1).content);
    const index = payload.chapter_batch.index;
    const source = payload.source_ranges[0];
    const response = JSON.parse(outputFor(request.messages, { index }));
    delete response.route_beats;
    response.events = [{ event: `事件${index + 1}`, citations: [{ source_id: source.source_id, quote: prefixes[index].slice(2) }] }];
    return { content: JSON.stringify(response), model: 'mock-model', finish_reason: 'stop' };
  };
  const h = harness({ text, providerResponses: [respond, respond] });
  const { result } = await enqueueAndExecute(h, { batchCharLimit: batchSize });
  assert.equal(result.status, 'ready');
  assert.equal(result.coverage.complete, true);
  const routes = result.chapters[0].route_beats;
  assert.equal(routes.length, 2);
  assert.deepEqual(routes.map((route) => route.citations[0].start), [1, batchSize + 1]);
  for (const [index, route] of routes.entries()) {
    assert.equal(route.citations[0].quote, prefixes[index].slice(2));
    assert.equal(route.citations[0].chapter_id, 'chapter-1');
    assert.equal(route.citations[0].document_revision, 'source-r1');
  }
});

test('uses synopsis source citations when generated routes have uncited events', async () => {
  const respond = (request) => {
    const response = JSON.parse(outputFor(request.messages));
    delete response.route_beats;
    response.events = [{ event: '林遥等待朋友' }];
    return { content: JSON.stringify(response), model: 'mock-model', finish_reason: 'stop' };
  };
  const h = harness({ providerResponses: [respond] });
  const { result } = await enqueueAndExecute(h);
  assert.equal(result.status, 'ready');
  assert.deepEqual(result.chapters[0].route_beats[0].citations, result.chapters[0].synopsis.segments[0].citations);
});

test('rejects invalid citations in opening, ending, unresolved clues, and cited events', async () => {
  const source = '故事开始于旧站门口；林遥决定沿河离开。' + '后'.repeat(100);
  const invalidCitation = [{ source_id: 'S1', quote: '这段伪造的证据不在原文中' }];
  const invalidFields = ['opening', 'ending', 'unresolved_clues', 'events'];

  for (const field of invalidFields) {
    const response = JSON.parse(outputFor([{ content: JSON.stringify({ source_ranges: [{ source_id: 'S1', text: source }] }) }]));
    const value = {
      opening: { location: '伪造地点', citations: invalidCitation },
      ending: { state: '伪造结局', citations: invalidCitation },
      unresolved_clues: [{ text: '伪造线索', citations: invalidCitation }],
      events: [{ event: '伪造事件', citations: invalidCitation }]
    }[field];
    response[field] = value;
    const h = harness({ text: source, providerResponses: [{ content: JSON.stringify(response), model: 'controlled-mock', finish_reason: 'stop' }] });
    const { result } = await enqueueAndExecute(h, { requestId: `invalid-overview-${field}` });

    assert.equal(result.status, 'partial', `${field} should fail closed`);
    assert.equal(result.output_available, false, `${field} should not produce publishable output`);
    assert.equal(result.coverage.failed_batches[0].code, 'chapter_preparation_citation_out_of_scope', `${field} should identify the invalid citation`);
    assert.equal(h.db.artifacts.size, 0);
  }
});

test('keeps source choice points separate from archive rule cards', async () => {
  const source = '林遥在东门与西门之间犹豫，最终选择沿东门离开，放弃等待。' + '后'.repeat(100);
  const response = JSON.parse(outputFor([{ content: JSON.stringify({ source_ranges: [{ source_id: 'S1', text: source }] }) }]));
  response.choice_points = [{ title: '离开东门', description: '林遥决定沿东门离开。', content: '她放弃等待。', triggers: ['东门'], keywords: ['离开'], citations: [{ source_id: 'S1', quote: '林遥在东门与西门之间犹豫，最终选择沿东门离开' }] }];
  const h = harness({ text: source, providerResponses: [{ content: JSON.stringify(response), model: 'mock-model', finish_reason: 'stop' }] });
  const { result } = await enqueueAndExecute(h);
  assert.equal(result.status, 'ready');
  assert.equal(result.chapters[0].choice_points[0].title, '离开东门');
  assert.deepEqual(result.chapters[0].rule_card_candidates, []);

  response.rule_card_candidates = [{ id: 'rule-1', name: '伪装成规则卡' }];
  const invalid = harness({ text: source, providerResponses: [{ content: JSON.stringify(response), model: 'mock-model', finish_reason: 'stop' }] });
  const failed = await enqueueAndExecute(invalid);
  assert.equal(failed.result.status, 'partial');
  assert.equal(invalid.calls.length, 1);
});

test('rejects an invented choice point without explicit fork evidence in its frozen-source citation', async () => {
  const source = '林遥在旅店买了一封信，决定天亮后再拆。';
  const response = JSON.parse(outputFor([{ content: JSON.stringify({ source_ranges: [{ source_id: 'S1', text: source }] }) }], {}));
  response.choice_points = [{ title: '现在拆还是天亮后拆', description: '林遥需要决定何时拆信。', content: '现在拆开或等到天亮。', triggers: ['拆信'], keywords: ['信'], citations: [{ source_id: 'S1', quote: '林遥在旅店买了一封信' }] }];
  const h = harness({ text: source, providerResponses: [{ content: JSON.stringify(response), model: 'mock-model', finish_reason: 'stop' }] });

  const { job, result } = await enqueueAndExecute(h);
  assert.equal(result.status, 'partial');
  assert.equal(h.db.batches.get(`${job.id}:0`).status, 'failed');
  assert.equal(JSON.parse(h.db.batches.get(`${job.id}:0`).error_json).code, 'chapter_preparation_output_invalid');
});

test('freezes a revision instruction into the request identity and provider prompt', async () => {
  const h = harness({ text: '林遥在城门口等待朋友。' + '后'.repeat(100) });
  const queued = await h.service.enqueue('owner-1', {
    document_id: 'doc-1', document_revision: h.document.source_revision,
    selected_chapter_indices: [0], request_id: 'instruction-1',
    revision_instruction: '明确交代本批末尾林遥仍在等待。'
  });
  const job = h.jobsState.get(queued.job_id);
  assert.equal(job.request.revision_instruction, '明确交代本批末尾林遥仍在等待。');
  await h.service.execute(job);
  const payload = JSON.parse(h.calls[0].messages.at(-1).content);
  assert.equal(payload.revision_instruction, job.request.revision_instruction);
  const rejected = await h.service.enqueue('owner-1', {
    document_id: 'doc-1', document_revision: h.document.source_revision,
    selected_chapter_indices: [0], request_id: 'instruction-too-long', revision_instruction: 'x'.repeat(4001)
  }).then(() => null, (error) => error);
  assert.equal(rejected?.code, 'chapter_preparation_instruction_invalid');
  assert.equal(h.calls.length, 1, 'invalid review instructions are rejected before provider work');
});

test('an empty required synopsis cannot become a ready package or replace the existing artifact', async () => {
  const source = '林遥在城门口等待朋友。' + '后'.repeat(100);
  const response = JSON.parse(outputFor([{ content: JSON.stringify({ source_ranges: [{ source_id: 'S1', text: source }] }) }]));
  response.synopsis = { text: '   ', citations: [{ source_id: 'S1', quote: '林遥在城门口' }] };
  response.route_beats = [];
  const h = harness({ text: source, providerResponses: [{ content: JSON.stringify(response), model: 'mock-model', finish_reason: 'stop' }] });
  const previous = { id: 'old-artifact', owner_id: 'owner-1', document_id: 'doc-1', logical_key: 'chapter:chapter-1', fingerprint: 'old', revision: 3, status: 'ready', data_json: JSON.stringify({ generation: { generation_key: 'old-key' } }) };
  h.db.artifacts.set(previous.id, previous);
  h.db.aliases.set('owner-1:doc-1:chapter:chapter-1', { artifact_id: previous.id });
  const { job, result } = await enqueueAndExecute(h, { force: true });
  assert.equal(result.status, 'partial');
  assert.equal(result.quality.complete, false);
  assert.equal(h.db.aliases.get('owner-1:doc-1:chapter:chapter-1').artifact_id, previous.id);
  assert.equal(h.db.batches.get(`${job.id}:0`).status, 'failed');
});

test('a short choice-free chapter can be ready with a cited synopsis and no invented route or decision', async () => {
  const source = '林遥在旅店买了一封信，决定天亮后再拆。';
  const response = JSON.parse(outputFor([{ content: JSON.stringify({ source_ranges: [{ source_id: 'S1', text: source }] }) }], {}));
  response.synopsis = { text: '林遥在旅店买了一封信，决定天亮后再拆。', citations: [{ source_id: 'S1', quote: source }] };
  response.route_beats = [];
  response.choice_points = [];
  const h = harness({ text: source, providerResponses: [{ content: JSON.stringify(response), model: 'mock-model', finish_reason: 'stop' }] });

  const { result } = await enqueueAndExecute(h);
  assert.equal(result.status, 'ready');
  assert.equal(result.quality.complete, true);
  assert.equal(result.chapters[0].synopsis.text, source);
  assert.equal(result.chapters[0].route_beats.length, 0);
  assert.equal(result.chapters[0].choice_points.length, 0);
  assert.deepEqual(result.chapters[0].synopsis.citations.map(({ quote }) => quote), [source]);
});

test('roleplay auto-apply snapshots alias revisions and publishes a ready chapter package without a story lock', async () => {
  const h = harness({ text: '林遥在城门口等待朋友。' + '后'.repeat(100) });
  const queued = await h.service.enqueue('owner-1', {
    document_id: 'doc-1', document_revision: h.document.source_revision,
    selected_chapter_indices: [0], auto_apply: true, roleplay_dedupe_key: 'story-1:source-r1:0',
  });
  const job = h.jobsState.get(queued.job_id);
  assert.equal(job.request.auto_apply, true);
  assert.deepEqual(job.request.base_revisions, { 'chapter-1': 0 });
  assert.equal(Object.hasOwn(job.request, 'session_id'), false);
  const result = await h.service.execute(job);
  assert.equal(result.status, 'ready');
  assert.equal(result.application.artifacts[0].revision, 1);
  const artifact = await h.service.getPrepared('owner-1', 'doc-1', 'chapter-1');
  assert.equal(artifact.status, 'ready');
  assert.equal(artifact.data.generation.generation_key, result.generation.generation_keys['chapter-1']);
});

test('manual preparation jobs freeze alias base revisions and assistant bindings without enabling auto-apply', async () => {
  const h = harness();
  const assistantBinding = { version: 1, action_id: 'overview-action', story_id: 'story-1' };
  const queued = await h.service.enqueue('owner-1', {
    document_id: 'doc-1', document_revision: h.document.source_revision,
    selected_chapter_indices: [0], request_id: 'overview-action'
  }, { assistantBinding });
  const job = h.jobsState.get(queued.job_id);
  assert.deepEqual(job.request.base_revisions, { 'chapter-1': 0 });
  assert.equal(job.request.auto_apply, false);
  assert.deepEqual(job.request.assistant_overview_binding, assistantBinding);
});

test('chapter preparation keeps one short cited route and rejects noisy event and profile suggestions from the package', async () => {
  const source = '林遥在城门口等待朋友。' + '后'.repeat(100);
  const response = JSON.parse(outputFor([{ content: JSON.stringify({ source_ranges: [{ source_id: 'S1', text: source }] }) }], {}));
  response.route_beats = [{ phase: '开端', summary: '林遥在城门等待约定对象', citations: [{ source_id: 'S1', quote: '林遥在城门口' }] }];
  response.synopsis = { text: '林遥抵达城门，在等待约定对象的过程中观察周围动静。', citations: [{ source_id: 'S1', quote: '林遥在城门口等待朋友。' }] };
  response.events = [{ summary: '模型自行安排一场冲突', citations: [{ source_id: 'S1', quote: '林遥在城门口' }] }];
  response.people[0].profile_suggestions = [{ field: 'fixed.personalityKeywords', value: '无关标签' }];
  const h = harness({ text: source, providerResponses: [{ content: JSON.stringify(response), model: 'mock-model', finish_reason: 'stop', usage: { input_tokens: 5, output_tokens: 5, total_tokens: 10 } }] });
  const { result } = await enqueueAndExecute(h);
  assert.equal(result.chapters[0].route_beats.length, 1);
  assert.match(result.chapters[0].synopsis.text, /等待约定对象的过程中/u);
  assert.deepEqual(result.chapters[0].events, []);
  assert.deepEqual(result.chapters[0].person_candidates[0].profile_suggestions, []);
});

test('chapter preparation rejects overlong route nodes instead of publishing a verbose synopsis', async () => {
  const source = '林遥在城门口等待朋友。' + '后'.repeat(100);
  const response = JSON.parse(outputFor([{ content: JSON.stringify({ source_ranges: [{ source_id: 'S1', text: source }] }) }], {}));
  response.route_beats = [{ phase: '开端', summary: '林遥'.repeat(24), citations: [{ source_id: 'S1', quote: '林遥在城门口' }] }];
  const h = harness({ text: source, providerResponses: [{ content: JSON.stringify(response), model: 'mock-model', finish_reason: 'stop', usage: { input_tokens: 5, output_tokens: 5, total_tokens: 10 } }] });
  const { result } = await enqueueAndExecute(h);
  assert.equal(result.status, 'partial');
  assert.equal(result.coverage.complete, false);
  assert.equal(result.chapters, undefined);
  assert.equal(h.db.batches.get('job-1:0').status, 'failed');
});

test('rejects a quote outside the frozen chapter and leaves the existing ready alias untouched', async () => {
  const h = harness({ providerResponses: [null] });
  const previous = { id: 'old-artifact', owner_id: 'owner-1', document_id: 'doc-1', logical_key: 'chapter:chapter-1', fingerprint: 'old', revision: 4, status: 'ready', data_json: JSON.stringify({ generation: { generation_key: 'old-key' } }) };
  h.db.artifacts.set(previous.id, previous);
  h.db.aliases.set('owner-1:doc-1:chapter:chapter-1', { artifact_id: previous.id });
  let providerCalls = 0;
  const service = new ChapterPreparationService({
    db: h.db,
    library: h.library,
    connections: h.connections,
    provider: { request: async (request) => { providerCalls += 1; return { content: outputFor(request.messages, { invalidQuote: true }), model: 'mock-model', usage: null }; } },
    jobs: h.jobs
  });
  const queued = await service.enqueue('owner-1', { document_id: 'doc-1', selected_chapter_indices: [0], request_id: 'bad-quote' });
  const job = h.jobsState.get(queued.job_id);
  const result = await service.execute(job);
  job.status = 'ready'; job.result = result;

  assert.equal(result.status, 'partial');
  assert.equal(result.output_available, false);
  await assert.rejects(() => service.apply('owner-1', job.id, { base_revisions: { 'chapter-1': 4 } }), { code: 'chapter_preparation_incomplete' });
  assert.equal(h.db.aliases.get('owner-1:doc-1:chapter:chapter-1').artifact_id, previous.id);
  assert.equal(h.db.artifacts.size, 1);
  job.status = 'ready'; job.result = result;
  const retry = await service.retry('owner-1', job.id, { request_id: 'bad-quote-retry' });
  const retryJob = h.jobsState.get(retry.job_id);
  const retryResult = await service.execute(retryJob);
  assert.equal(retryResult.status, 'partial');
  assert.equal(providerCalls, 2);
});

test('rejects a sentence card quote outside its frozen batch and preserves the ready alias', async () => {
  const h = harness();
  const previous = { id: 'old-sentence-artifact', owner_id: 'owner-1', document_id: 'doc-1', logical_key: 'chapter:chapter-1', fingerprint: 'old', revision: 2, status: 'ready', data_json: JSON.stringify({ sentence_cards: [{ id: 'old-card' }] }) };
  h.db.artifacts.set(previous.id, previous);
  h.db.aliases.set('owner-1:doc-1:chapter:chapter-1', { artifact_id: previous.id });
  const service = new ChapterPreparationService({
    db: h.db,
    library: h.library,
    connections: h.connections,
    provider: { request: async (request) => ({ content: outputFor(request.messages, { invalidSentenceQuote: true }), model: 'mock-model', usage: null }) },
    jobs: h.jobs
  });
  const queued = await service.enqueue('owner-1', { document_id: 'doc-1', selected_chapter_indices: [0], request_id: 'bad-sentence-quote' });
  const job = h.jobsState.get(queued.job_id);
  const result = await service.execute(job);

  assert.equal(result.status, 'partial');
  assert.equal(result.output_available, false);
  assert.equal(h.db.aliases.get('owner-1:doc-1:chapter:chapter-1').artifact_id, previous.id);
  assert.equal(h.db.artifacts.size, 1);
});

test('partial preparation retries only missing batches and keeps the old pin until explicit apply', async () => {
  const failure = Object.assign(new Error('retryable provider failure'), { code: 'provider_retryable_error' });
  const h = harness({ text: '林遥在城门口。' + '后'.repeat(2100), providerResponses: [undefined, failure, undefined] });
  const previous = { id: 'pinned-v3', owner_id: 'owner-1', document_id: 'doc-1', logical_key: 'chapter:chapter-1', fingerprint: 'old', revision: 3, status: 'ready', data_json: JSON.stringify({ generation: { generation_key: 'old-key' } }) };
  h.db.artifacts.set(previous.id, previous);
  h.db.aliases.set('owner-1:doc-1:chapter:chapter-1', { artifact_id: previous.id });
  const first = await enqueueAndExecute(h, { batchCharLimit: 2000, force: true, requestId: 'forced-1' });
  assert.equal(first.result.status, 'partial');
  assert.equal(h.calls.length, 2);
  assert.equal((await h.service.getPrepared('owner-1', 'doc-1', 'chapter-1')).id, previous.id);

  const retry = await h.service.retry('owner-1', first.job.id, { request_id: 'retry-1' });
  const retryJob = h.jobsState.get(retry.job_id);
  const retryResult = await h.service.execute(retryJob);
  assert.equal(retryResult.status, 'ready');
  assert.equal(h.calls.length, 3);
  const retriedPayload = JSON.parse(h.calls.at(-1).messages.at(-1).content);
  assert.equal(retriedPayload.batch_index, 1);
  retryJob.status = 'ready'; retryJob.result = retryResult;

  const receipt = await h.service.apply('owner-1', retryJob.id, { base_revisions: { 'chapter-1': 3 } });
  assert.equal(receipt.artifacts[0].revision, 4);
  assert.notEqual((await h.service.getPrepared('owner-1', 'doc-1', 'chapter-1')).id, previous.id);
  assert.equal(h.db.artifacts.has(previous.id), true);
});

test('reports Unicode source coverage separately from segment validation and retries only a failed 524 batch', async () => {
  const text = '甲'.repeat(1999) + '😀' + '乙'.repeat(2201);
  const failure = Object.assign(new Error('upstream request timed out'), {
    code: 'provider_retryable_error', status: 524, retryable: true,
    details: { upstream_http_status: 524 }
  });
  const h = harness({ text, providerResponses: [undefined, failure] });
  const first = await enqueueAndExecute(h, {
    batchCharLimit: 2000,
    force: true,
    requestId: 'unicode-middle-524',
    selectedChapterIndices: [0, 1]
  });
  assert.equal(first.result.status, 'partial');
  assert.deepEqual(first.result.coverage.batch_input, { completed_batches: 1, total_batches: 6, complete: false });
  assert.deepEqual(first.result.coverage.segment_validation, { valid: 1, invalid: 0, not_checked: 5, complete: false });
  assert.equal(first.result.coverage.chapters[0].chapter_title, '章节1');
  assert.deepEqual(first.result.coverage.chapters[0].intervals, [{ start: 0, end: 2000 }]);
  assert.deepEqual(first.result.coverage.chapters[0].gaps, [{ start: 2000, end: 4201 }]);
  assert.equal(first.result.coverage.chapters[1].covered_chars, 0);
  assert.deepEqual(first.result.coverage.chapters[1].gaps, [{ start: 0, end: 4201 }]);
  assert.deepEqual(first.result.quality.missing_synopsis_chapters, [1]);
  assert.equal(first.result.coverage.batches[1].chapter_id, 'chapter-1');
  assert.equal(first.result.coverage.batches[1].chapter_title, '章节1');
  assert.deepEqual(first.result.coverage.batches[1].range, { start: 2000, end: 4000 });
  assert.equal(first.result.coverage.batches[1].failure_code, 'provider_retryable_error');
  assert.equal(first.result.coverage.batches[1].upstream_http_status, 524);
  assert.equal(first.result.coverage.batches[1].segment_validation, 'not_checked');
  assert.equal(first.result.coverage.batches[2].status, 'not_attempted');
  assert.equal(Array.from(JSON.parse(h.calls[0].messages.at(-1).content).source_ranges[0].text).at(-1), '😀', 'a supplementary-plane character stays intact at the codepoint boundary');
  assert.equal(h.calls.length, 2);

  const retry = await h.service.retry('owner-1', first.job.id, { request_id: 'unicode-middle-524-retry' });
  const retryJob = h.jobsState.get(retry.job_id);
  const retriedResult = await h.service.execute(retryJob);
  assert.equal(retriedResult.status, 'ready');
  assert.deepEqual(retriedResult.coverage.batch_input, { completed_batches: 6, total_batches: 6, complete: true });
  assert.deepEqual(retriedResult.coverage.segment_validation, { valid: 6, invalid: 0, not_checked: 0, complete: true });
  const ranges = h.calls.map((call) => {
    const payload = JSON.parse(call.messages.at(-1).content);
    const range = payload.source_ranges[0];
    return [range.chapter_id, range.start, range.end];
  });
  assert.deepEqual(ranges, [
    ['chapter-1', 0, 2000], ['chapter-1', 2000, 4000],
    ['chapter-1', 2000, 4000], ['chapter-1', 4000, 4201],
    ['chapter-2', 0, 2000], ['chapter-2', 2000, 4000], ['chapter-2', 4000, 4201]
  ]);
  assert.equal(h.calls.filter((call) => JSON.parse(call.messages.at(-1).content).source_ranges[0].chapter_id === 'chapter-1'
    && JSON.parse(call.messages.at(-1).content).source_ranges[0].start === 0).length, 1, 'a completed batch is not replayed');
});

test('revalidates a durably saved provider response after worker restart without replaying the provider call', async () => {
  const h = harness();
  const queued = await h.service.enqueue('owner-1', {
    document_id: 'doc-1',
    document_revision: h.document.source_revision,
    selected_chapter_indices: [0],
    request_id: 'saved-response-recovery'
  });
  const job = h.jobsState.get(queued.job_id);
  const original = await h.service.execute(job);
  assert.equal(original.status, 'ready');
  assert.equal(h.calls.length, 1);

  const batch = h.db.batches.get(`${job.id}:0`);
  const requestPayload = JSON.parse(h.calls[0].messages.at(-1).content);
  batch.status = 'response_saved';
  batch.result_json = JSON.stringify({
    content: outputFor(h.calls[0].messages, { index: requestPayload.batch_index }),
    model: 'mock-model',
    finish_reason: 'stop',
    usage: { provider: 'mock', model: 'mock-model', input_tokens: 10, output_tokens: 20, total_tokens: 30, estimated: false },
    attempt_id: 'attempt-1'
  });
  batch.error_json = null;
  job.status = 'running';
  job.result = null;
  job.result_json = null;

  const restartedService = new ChapterPreparationService({
    db: h.db,
    library: h.library,
    connections: h.connections,
    provider: { request: async () => { throw new Error('recovered responses must not be resent'); } },
    jobs: h.jobs
  });
  const recovered = await restartedService.execute(job);

  assert.equal(recovered.status, 'ready');
  assert.equal(recovered.coverage.complete, true);
  assert.equal(recovered.chapters[0].synopsis.text, original.chapters[0].synopsis.text);
  assert.equal(h.calls.length, 1);
  assert.equal(batch.status, 'result_saved');
});

test('unknown provider outcomes are not silently replayed and require explicit duplicate-charge acknowledgement', async () => {
  const unknown = Object.assign(new Error('provider result unknown'), { code: 'provider_result_unknown' });
  const h = harness({ providerResponses: [unknown, undefined] });
  const first = await enqueueAndExecute(h, { requestId: 'unknown-1' });
  assert.equal(first.result.status, 'partial');
  assert.equal(h.calls.length, 1);

  const sameJobResult = await h.service.execute(first.job);
  assert.equal(sameJobResult.status, 'partial');
  assert.equal(h.calls.length, 1);
  await assert.rejects(() => h.service.retry('owner-1', first.job.id), { code: 'duplicate_charge_ack_required' });

  const retry = await h.service.retry('owner-1', first.job.id, { acknowledge_duplicate_charge: true, request_id: 'unknown-retry' });
  const retryJob = h.jobsState.get(retry.job_id);
  const retryResult = await h.service.execute(retryJob);
  assert.equal(retryResult.status, 'ready');
  assert.equal(h.calls.length, 2);
});

test('forced regeneration preserves the previous revision on stale CAS and rolls back a racing alias update', async () => {
  const h = harness();
  const first = await enqueueAndExecute(h, { requestId: 'initial' });
  first.job.status = 'ready'; first.job.result = first.result;
  await h.service.apply('owner-1', first.job.id, { base_revisions: { 'chapter-1': 0 } });
  const previous = await h.service.getPrepared('owner-1', 'doc-1', 'chapter-1');

  const second = await enqueueAndExecute(h, { force: true, requestId: 'forced-2' });
  assert.equal((await h.service.getPrepared('owner-1', 'doc-1', 'chapter-1')).id, previous.id);
  await assert.rejects(() => h.service.apply('owner-1', second.job.id, { base_revisions: { 'chapter-1': 0 } }), { code: 'artifact_revision_conflict' });
  assert.equal((await h.service.getPrepared('owner-1', 'doc-1', 'chapter-1')).id, previous.id);

  second.job.status = 'ready'; second.job.result = second.result;
  h.db.beforeBatch = () => {
    h.db.beforeBatch = null;
    const key = 'owner-1:doc-1:chapter:chapter-1';
    h.db.aliases.set(key, { artifact_id: 'racing-artifact' });
  };
  const artifactCount = h.db.artifacts.size;
  await assert.rejects(() => h.service.apply('owner-1', second.job.id, { base_revisions: { 'chapter-1': 1 } }), { code: 'artifact_revision_conflict' });
  assert.equal(h.db.artifacts.size, artifactCount);
  assert.equal(h.db.aliases.get('owner-1:doc-1:chapter:chapter-1').artifact_id, 'racing-artifact');
});

test('ready aliases with the same source and generation identity are reused without another provider call', async () => {
  const h = harness();
  const first = await enqueueAndExecute(h, { requestId: 'cache-seed' });
  first.job.status = 'ready'; first.job.result = first.result;
  await h.service.apply('owner-1', first.job.id, { base_revisions: { 'chapter-1': 0 } });
  const callsBefore = h.calls.length;
  const cached = await h.service.enqueue('owner-1', { document_id: 'doc-1', selected_chapter_indices: [0], request_id: 'cache-hit' });
  assert.equal(cached.status, 'cached');
  assert.equal(cached.artifacts[0].revision, 1);
  assert.equal(h.calls.length, callsBefore);
});

test('freezes the source revision and connection snapshot before any provider call', async () => {
  const h = harness();
  const queued = await h.service.enqueue('owner-1', { document_id: 'doc-1', selected_chapter_indices: [0], request_id: 'freeze-1' });
  const job = h.jobsState.get(queued.job_id);
  assert.equal(job.request.source_revision, 'source-r1');
  assert.equal(job.request.connection_snapshot.revision, 3);
  assert.equal('api_key' in job.request.connection_snapshot, false);
  h.document.source_revision = 'source-r2';
  await assert.rejects(() => h.service.execute(job), { code: 'source_revision_changed' });
  assert.equal(h.calls.length, 0);
});

test('applies multiple selected chapter aliases in one immutable artifact batch', async () => {
  const h = harness();
  const queued = await h.service.enqueue('owner-1', {
    document_id: 'doc-1', selected_chapter_indices: [0, 1], request_id: 'multi-1'
  });
  const job = h.jobsState.get(queued.job_id);
  const result = await h.service.execute(job);
  assert.equal(result.status, 'ready');
  assert.equal(result.chapters.length, 2);
  job.status = 'ready'; job.result = result;
  const receipt = await h.service.apply('owner-1', job.id, { base_revisions: { 'chapter-1': 0, 'chapter-2': 0 } });
  assert.equal(receipt.artifacts.length, 2);
  assert.equal((await h.service.getPrepared('owner-1', 'doc-1', 'chapter-1')).revision, 1);
  assert.equal((await h.service.getPrepared('owner-1', 'doc-1', 'chapter-2')).revision, 1);
});
