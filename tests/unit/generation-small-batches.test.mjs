import test from 'node:test';
import assert from 'node:assert/strict';
import { GenerationService } from '../../server/services/generation-service.mjs';

function sourceTextFor(names) {
  return names.map((name) => `女旅人${name}身着浅色上衣，耐心地站在城门口等待约好会合的朋友。她先穿着灰色外套，后来披上深蓝外套。`).join('\n');
}

function candidateFor(name) {
  const line = `女旅人${name}身着浅色上衣，耐心地站在城门口等待约好会合的朋友。她先穿着灰色外套，后来披上深蓝外套。`;
  return {
    logical_key: `character:${name}`,
    character: {
      cardVersion: 2,
      schemaVersion: 'rumu-parity-v1',
      fixed: {
        name, gender: '女', role: '旅人', description: `在城门口等待朋友的${name}。`,
        background: '与同行朋友约定在城门口会合。', firstMessage: '', age: '', mbti: '',
        personalityKeywords: ['耐心'], identityKeywords: ['旅人'], hairColor: '', appearance: '', body: ''
      },
      temporary: {
        location: null, present: true, behavior: '', expression: '', expressionKey: '', psychology: '',
        pose: { upper: '站立', lower: '' }, holdingItem: '', effects: [], scheduleExceptions: []
      },
      variable: {
        hairStyle: '', clothing: { underwear: '', underpants: '', top: '浅色上衣', bottom: '', outerwear: '灰色外套', socks: '', shoes: '', other: '' },
        attitude: '', relationship: { affection: 0, trust: 0, familiarity: 0 },
        intimacy: { sexualStatus: '', totalCount: 0, partnerCounts: [] }, memories: [], socialIdentity: '',
        residentLocation: null, effects: [], sceneActivity: '', development: []
      },
      extra: {}
    },
    citations: [
      { id: 'C1', quote: name, source_id: 'S1' },
      { id: 'C2', quote: '女旅人', source_id: 'S1' },
      { id: 'C3', quote: line, source_id: 'S1' },
      { id: 'C4', quote: '耐心地', source_id: 'S1' },
      { id: 'C5', quote: '旅人', source_id: 'S1' },
      { id: 'C6', quote: '浅色上衣', source_id: 'S1' },
      { id: 'C7', quote: '站在城门口等待', source_id: 'S1' },
      { id: 'C8', quote: '灰色外套', source_id: 'S1' }
    ],
    field_evidence: [
      { field: 'fixed.name', citation_ids: ['C1'] },
      { field: 'fixed.gender', citation_ids: ['C2'] },
      { field: 'fixed.role', citation_ids: ['C2'] },
      { field: 'fixed.description', citation_ids: ['C3'] },
      { field: 'fixed.background', citation_ids: ['C3'] },
      { field: 'fixed.personalityKeywords', citation_ids: ['C4'] },
      { field: 'fixed.identityKeywords', citation_ids: ['C5'] },
      { field: 'temporary.present', citation_ids: ['C3'] },
      { field: 'variable.clothing.top', citation_ids: ['C6'] },
      { field: 'variable.clothing.outerwear', citation_ids: ['C8'] }
    ],
    inferred_fields: [{ field: 'temporary.pose.upper', rationale: '原文说她站在城门口，可谨慎推定上身姿态为站立。', citation_ids: ['C7'] }],
    conflicts: []
  };
}

function responseFor(names, { duplicateFirst = false, partialOutput = false, finishReason = 'stop' } = {}) {
  const candidates = names.map(candidateFor);
  if (duplicateFirst && candidates.length) candidates.splice(1, 0, structuredClone(candidates[0]));
  return {
    content: JSON.stringify({ ...(partialOutput ? { partial_output: true } : {}), candidates }),
    model: 'mock-model', finish_reason: finishReason, usage: { input_tokens: 2, output_tokens: 3 }
  };
}

function discoveryResponse(names) {
  return { content: JSON.stringify({ names }), model: 'mock-discovery-model', finish_reason: 'stop', usage: { input_tokens: 1, output_tokens: 1 } };
}

class MemoryDb {
  constructor() {
    this.candidates = new Map();
    this.responseBatches = new Map();
  }

  async all(sql, params) {
    if (sql.includes('FROM generation_candidates')) {
      return [...this.candidates.values()].filter((row) => row.owner_id === params[0]
        && row.document_id === params[1] && row.request_hash === params[2]).map((row) => structuredClone(row));
    }
    if (sql.includes('FROM usage_records')) return [];
    throw new Error(`Unexpected all query: ${sql}`);
  }

  async get(sql, params) {
    if (sql.includes('FROM job_batches')) {
      const row = this.responseBatches.get(`${params[0]}:${params[1]}`);
      return row ? structuredClone(row) : null;
    }
    if (sql.includes('FROM generation_candidates')) {
      const row = this.candidates.get(params[0]);
      return row?.owner_id === params[1] ? structuredClone(row) : null;
    }
    throw new Error(`Unexpected get query: ${sql}`);
  }

  async run(sql, params) {
    if (sql.startsWith('INSERT INTO job_batches')) {
      if (sql.includes("'requesting'")) {
        const [id, job_id, batch_index, request_json, created_at, updated_at] = params;
        this.responseBatches.set(`${job_id}:${batch_index}`, {
          id, job_id, batch_index, status: 'requesting', request_json, result_json: null,
          repair_status: null, repair_request_json: null, repair_result_json: null,
          repair_error_json: null, created_at, updated_at
        });
      } else {
        const [id, job_id, batch_index, request_json, result_json, repair_status, repair_request_json, repair_result_json, repair_error_json, created_at, updated_at] = params;
        this.responseBatches.set(`${job_id}:${batch_index}`, {
          id, job_id, batch_index, status: 'result_saved', request_json, result_json,
          repair_status, repair_request_json, repair_result_json, repair_error_json, created_at, updated_at
        });
      }
      return { changes: 1 };
    }
    if (sql.startsWith("UPDATE job_batches SET status='unknown'")) {
      const [error_json, updated_at, job_id, batch_index] = params;
      const row = this.responseBatches.get(`${job_id}:${batch_index}`);
      if (!row) return { changes: 0 };
      Object.assign(row, { status: 'unknown', error_json, updated_at });
      return { changes: 1 };
    }
    throw new Error(`Unexpected run query: ${sql}`);
  }

  async batch(statements) {
    for (const { sql, params } of statements) {
      assert.ok(sql.startsWith('INSERT INTO generation_candidates'), `Unexpected batch query: ${sql}`);
      const [id, owner_id, document_id, source_revision, request_hash, status, data_json, created_at] = params;
      this.candidates.set(id, { id, owner_id, document_id, source_revision, request_hash, status, data_json, created_at });
    }
    return statements.map(() => ({ changes: 1 }));
  }
}

function makeHarness({ names, sourceNames = names, providerResponses = [] }) {
  const db = new MemoryDb();
  const calls = [];
  const jobsCreated = [];
  const sourceText = sourceTextFor(sourceNames);
  const sourceRange = {
    document_id: 'doc-1', document_revision: 'rev-1', chapter_id: 'chapter-1', chapter_index: 0,
    chapter_title: '城门', chapter_sha256: 'source-hash', normalizer_version: 'v1',
    start: 0, end: Array.from(sourceText).length, text: sourceText, char_count: Array.from(sourceText).length
  };
  let responseIndex = 0;
  const previewSourceScope = async () => ({
    document_id: 'doc-1', document_revision: 'rev-1', mode: 'chapter', selected_chapter_indices: [0],
    ranges: [sourceRange], batches: [{ ranges: [sourceRange], char_count: sourceRange.char_count }],
    raw_hit_count: 1, unique_hit_count: 1, total_chars: sourceRange.char_count
  });
  const library = {
    getDocument: async () => ({ id: 'doc-1', source_revision: 'rev-1', title: '测试原文' }),
    previewSourceScope
  };
  const connectionSnapshot = {
    id: 'conn-1', name: 'mock', provider: 'mock', base_url: 'https://example.invalid/v1',
    chat_model: 'mock-model', revision: 1, secret_ref: 'secret-ref-1', model: 'mock-model'
  };
  const connections = {
    snapshot: async () => connectionSnapshot,
    fromSnapshot: async (_ownerId, snapshot) => ({ ...snapshot, api_key: 'test-only-key' })
  };
  const provider = {
    request: async (request) => {
      calls.push(request);
      const next = providerResponses[responseIndex++] ?? responseFor(names);
      if (next instanceof Error) throw next;
      return next;
    }
  };
  const jobs = {
    enqueue: async (ownerId, kind, scope, key, request) => {
      jobsCreated.push({ ownerId, kind, scope, key, request });
      return { id: 'job-1', status: 'queued', request };
    }
  };
  const cards = { getArtifact: async () => null };
  const service = new GenerationService({ db, library, cards, connections, provider, jobs });
  return { service, db, calls, jobsCreated };
}

async function enqueueTargets(h, names, requestId) {
  await h.service.enqueue('owner-1', {
    document_id: 'doc-1', request_id: requestId, target_names: names, candidate_limit: names.length, profile_policy: 'legacy_read'
  });
  return h.jobsCreated.at(-1).request;
}

async function enqueueDiscovery(h, candidateLimit, requestId) {
  await h.service.enqueue('owner-1', {
    document_id: 'doc-1', request_id: requestId, candidate_limit: candidateLimit, profile_policy: 'legacy_read'
  });
  return h.jobsCreated.at(-1).request;
}

function readUserPayload(request) {
  const content = request.messages.find((item) => item.role === 'user').content;
  return JSON.parse(content);
}

function readRequestedBatch(request) {
  return readUserPayload(request);
}

function isDiscoveryCall(request) {
  return readUserPayload(request).task === 'discover_character_names';
}

function storedCandidates(db) {
  return [...db.candidates.values()].map((row) => ({ row, data: JSON.parse(row.data_json) }));
}

const fiveNames = ['林遥', '周宁', '许澄', '叶晚', '沈禾'];
const eightNames = [...fiveNames, '顾青', '唐月', '宋知'];

test('5 and 8 explicit character targets are chunked 3+2 and 3+3+2 with per-batch limits', async () => {
  for (const { names, groups, requestId } of [
    { names: fiveNames, groups: [fiveNames.slice(0, 3), fiveNames.slice(3)], requestId: 'small-batches-five' },
    { names: eightNames, groups: [eightNames.slice(0, 3), eightNames.slice(3, 6), eightNames.slice(6)], requestId: 'small-batches-eight' }
  ]) {
    const h = makeHarness({ names, providerResponses: groups.map((group) => responseFor(group)) });
    const request = await enqueueTargets(h, names, requestId);
    const result = await h.service.execute({ id: 'job-1', owner_id: 'owner-1', request });

    assert.equal(result.status, 'ready');
    assert.equal(h.calls.length, groups.length);
    assert.deepEqual(h.calls.map(readRequestedBatch).map((payload) => payload.target_names), groups);
    assert.deepEqual(h.calls.map(readRequestedBatch).map((payload) => payload.candidate_limit), groups.map((group) => group.length));
    const saved = storedCandidates(h.db);
    assert.equal(saved.length, names.length);
    assert.deepEqual(saved.map(({ data }) => data.character.fixed.name).sort(), [...names].sort());
    assert.ok(saved.every(({ data }) => data.source.coverage_ratio >= 0 && data.source.coverage_ratio <= 1));

    const confirmed = await h.service.execute({ id: 'job-1', owner_id: 'owner-1', request });
    assert.equal(confirmed.status, 'ready');
    assert.equal(h.calls.length, groups.length, 'confirmed/replayed batch must not call the model again');
  }
});

test('unknown later batch keeps earlier saved candidates and never resends that batch automatically', async () => {
  const names = fiveNames;
  const unknown = new Error('upstream outcome unknown');
  unknown.code = 'provider_result_unknown';
  const h = makeHarness({ names, providerResponses: [responseFor(names.slice(0, 3)), unknown] });
  const request = await enqueueTargets(h, names, 'small-batches-unknown');

  try {
    await h.service.execute({ id: 'job-1', owner_id: 'owner-1', request });
  } catch {}
  assert.equal(h.calls.length, 2);
  const saved = storedCandidates(h.db);
  assert.deepEqual(saved.map(({ data }) => data.character.fixed.name).sort(), names.slice(0, 3).sort());

  try {
    await h.service.execute({ id: 'job-1', owner_id: 'owner-1', request });
  } catch {}
  assert.equal(h.calls.length, 2, 'an unknown provider outcome must not be automatically retried');
  assert.equal(storedCandidates(h.db).length, 3);
});

test('short, duplicated, truncated batch output is partial and keeps source coverage bounded', async () => {
  const names = fiveNames;
  const first = responseFor([names[0]], { duplicateFirst: true, partialOutput: true, finishReason: 'length' });
  const second = responseFor([names[3]]);
  const h = makeHarness({ names, providerResponses: [first, second] });
  const request = await enqueueTargets(h, names, 'small-batches-short-output');
  const result = await h.service.execute({ id: 'job-1', owner_id: 'owner-1', request });

  assert.equal(result.status, 'partial');
  assert.equal(h.calls.length, 2);
  const actualNames = storedCandidates(h.db).map(({ data }) => data.character.fixed.name);
  assert.deepEqual(actualNames.sort(), [names[0], names[3]].sort(), 'duplicate output must not create another candidate');
  assert.ok(result.failed_batches.some((batch) => batch.code === 'generation_response_truncated'));
  assert.ok(result.failed_batches.some((batch) => batch.code === 'generation_count_shortfall'));
  assert.ok(storedCandidates(h.db).every(({ data }) => data.source.coverage_ratio >= 0 && data.source.coverage_ratio <= 1));
});

test('no-list discovery freezes 5 and 8 source names once and reuses the saved plan after interruption', async () => {
  for (const { names, groups, requestId } of [
    { names: fiveNames, groups: [fiveNames.slice(0, 3), fiveNames.slice(3)], requestId: 'discovery-reentry-five' },
    { names: eightNames, groups: [eightNames.slice(0, 3), eightNames.slice(3, 6), eightNames.slice(6)], requestId: 'discovery-reentry-eight' }
  ]) {
    const h = makeHarness({ names, providerResponses: [discoveryResponse(names), ...groups.map((group) => responseFor(group))] });
    const request = await enqueueDiscovery(h, names.length, requestId);
    const commitBatch = h.db.batch.bind(h.db);
    let interrupt = true;
    h.db.batch = async (statements) => {
      if (interrupt && statements.every((item) => item.sql.startsWith('INSERT INTO generation_candidates'))) {
        interrupt = false;
        throw new Error('simulated interruption before candidate persistence');
      }
      return commitBatch(statements);
    };

    await assert.rejects(() => h.service.execute({ id: 'job-1', owner_id: 'owner-1', request }), /simulated interruption/u);
    assert.deepEqual(JSON.parse(h.db.responseBatches.get('job-1:-1').result_json).names, names);
    assert.equal(storedCandidates(h.db).length, 0);

    const result = await h.service.execute({ id: 'job-1', owner_id: 'owner-1', request });
    assert.equal(result.status, 'ready');
    assert.deepEqual(h.calls.filter(isDiscoveryCall).map(readUserPayload).map((payload) => payload.task), ['discover_character_names']);
    assert.equal(h.calls.filter(isDiscoveryCall).length, 1, 'the saved frozen name plan must be reused');
    const generationCalls = h.calls.filter((call) => !isDiscoveryCall(call));
    assert.deepEqual(generationCalls.map(readRequestedBatch).map((payload) => payload.target_names), groups);
    assert.deepEqual(generationCalls.map(readRequestedBatch).map((payload) => payload.candidate_limit), groups.map((group) => group.length));
    assert.deepEqual(storedCandidates(h.db).map(({ data }) => data.character.fixed.name).sort(), [...names].sort());
  }
});

test('no-list discovery below candidate limit does not invent characters to fill the request', async () => {
  const names = fiveNames.slice(0, 2);
  const h = makeHarness({ names, providerResponses: [discoveryResponse(names), responseFor(names)] });
  const request = await enqueueDiscovery(h, 8, 'discovery-source-insufficient');
  const result = await h.service.execute({ id: 'job-1', owner_id: 'owner-1', request });

  assert.equal(result.status, 'partial');
  assert.equal(h.calls.length, 2, 'one discovery call and one generation call for the actual source names');
  assert.equal(h.calls.filter(isDiscoveryCall).length, 1);
  const generationPayload = readRequestedBatch(h.calls.find((call) => !isDiscoveryCall(call)));
  assert.deepEqual(generationPayload.target_names, names);
  assert.equal(generationPayload.candidate_limit, names.length);
  assert.deepEqual(storedCandidates(h.db).map(({ data }) => data.character.fixed.name).sort(), [...names].sort());
  assert.ok(result.failed_batches.some((batch) => batch.code === 'generation_source_names_insufficient'));
});

test('no-list discovery rejects a name that does not appear in the frozen source text', async () => {
  const h = makeHarness({ names: fiveNames, providerResponses: [discoveryResponse([fiveNames[0], '原文没有的人名'])] });
  const request = await enqueueDiscovery(h, 5, 'discovery-rejects-unbacked-name');

  await assert.rejects(
    () => h.service.execute({ id: 'job-1', owner_id: 'owner-1', request }),
    { code: 'generation_discovery_invalid' }
  );
  assert.equal(h.calls.length, 1);
  assert.equal(storedCandidates(h.db).length, 0);
  assert.equal(h.db.responseBatches.get('job-1:-1').result_json, null, 'an invalid list must not be frozen as a successful plan');
});

test('no-list unknown second group preserves completed names and re-entry reuses the plan without another provider call', async () => {
  const names = fiveNames;
  const unknown = new Error('upstream outcome unknown');
  unknown.code = 'provider_result_unknown';
  const h = makeHarness({ names, providerResponses: [discoveryResponse(names), responseFor(names.slice(0, 3)), unknown] });
  const request = await enqueueDiscovery(h, names.length, 'discovery-unknown-second-group');

  await h.service.execute({ id: 'job-1', owner_id: 'owner-1', request });
  assert.equal(h.calls.length, 3);
  assert.deepEqual(storedCandidates(h.db).map(({ data }) => data.character.fixed.name).sort(), names.slice(0, 3).sort());
  assert.equal(h.db.responseBatches.get('job-1:0').status, 'result_saved');
  assert.ok(['requesting', 'unknown'].includes(h.db.responseBatches.get('job-1:1').status), 'the persisted in-flight row remains a no-retry guard after its outcome becomes unknown');

  const replay = await h.service.execute({ id: 'job-1', owner_id: 'owner-1', request });
  assert.equal(replay.status, 'partial');
  assert.equal(h.calls.length, 3, 're-entry must reuse the frozen name plan and never resend the unknown group');
  assert.equal(h.calls.filter(isDiscoveryCall).length, 1);
  assert.deepEqual(storedCandidates(h.db).map(({ data }) => data.character.fixed.name).sort(), names.slice(0, 3).sort());
});
