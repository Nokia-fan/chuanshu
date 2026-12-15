import test from 'node:test';
import assert from 'node:assert/strict';
import { GenerationService } from '../../server/services/generation-service.mjs';
import { CHARACTER_GENERATION_PROMPT_VERSION, CHARACTER_TEXT_STATE_VERSION } from '../../shared/schema/versions.mjs';
import { resolveCharacterView } from '../../shared/domain/character-state-projection.mjs';
import { refreshStoryCharacter } from '../../shared/domain/character-card-refresh.mjs';

const sourceText = '大学毕业后，女旅人林遥身着浅色上衣，耐心地站在城门口等待约好会合的朋友。她先穿着灰色外套，后来披上深蓝外套。';
const nameOffset = Array.from(sourceText.slice(0, sourceText.indexOf('林遥'))).length;
const sourceRange = {
  document_id: 'doc-1', document_revision: 'rev-1', chapter_id: 'chapter-1', chapter_index: 0,
  chapter_title: '城门', chapter_sha256: 'source-hash', normalizer_version: 'v1',
  start: 20, end: 20 + Array.from(sourceText).length, text: sourceText, char_count: Array.from(sourceText).length
};

function candidateResponse({ quote, name = '林遥', outerwear = '灰色外套', outerwearCitationId = 'C8', clothing, development = [], present = true, conflictCitationIds, incomplete = false, placeholder = false, unbacked = false, removeEvidenceField, fieldEvidence, inferredFields } = {}) {
  const character = {
    cardVersion: 2,
    schemaVersion: 'rumu-parity-v1',
    fixed: {
      name, gender: '女', role: '旅人', description: '在城门口等待朋友并负责带路的人物。', background: '与同行朋友约定在城门口会合。', firstMessage: '',
      age: '', mbti: '', personalityKeywords: ['耐心'], identityKeywords: ['旅人'], hairColor: '', appearance: '', body: ''
    },
    temporary: {
      location: null, present, behavior: '', expression: '', expressionKey: '', psychology: '', pose: { upper: '站立', lower: '' },
      holdingItem: '', effects: [], scheduleExceptions: []
    },
    variable: {
      hairStyle: '', clothing: { underwear: '', underpants: '', top: '浅色上衣', bottom: '', outerwear, socks: '', shoes: '', other: '' },
      attitude: '', relationship: { affection: 0, trust: 0, familiarity: 0 },
      intimacy: { sexualStatus: '', totalCount: 0, partnerCounts: [] }, memories: [], socialIdentity: '', residentLocation: null,
      effects: [], sceneActivity: '', development
    },
    extra: {}
  };
  if (incomplete) delete character.temporary.behavior;
  if (placeholder) character.fixed.gender = '无';
  if (unbacked) character.fixed.hairColor = '黑色';
  if (clothing !== undefined) character.variable.clothing = clothing;
  const citations = [
    { id: 'C1', quote: quote || '林遥' },
    { id: 'C2', quote: '女旅人' },
    { id: 'C3', quote: '女旅人林遥身着浅色上衣，耐心地站在城门口等待约好会合的朋友。' },
    { id: 'C4', quote: '耐心地' },
    { id: 'C5', quote: '旅人' },
    { id: 'C6', quote: '浅色上衣' },
    { id: 'C7', quote: '站在城门口等待' },
    { id: 'C8', quote: '灰色外套' },
    { id: 'C9', quote: '后来披上深蓝外套' },
    { id: 'C10', quote: '大学毕业后' }
  ].map((item) => ({ ...item, source_id: 'S1' }));
  const defaultFieldEvidence = [
    { field: 'fixed.name', citation_ids: ['C1'] },
    { field: 'fixed.gender', citation_ids: ['C2'] },
    { field: 'fixed.role', citation_ids: ['C2'] },
    { field: 'fixed.description', citation_ids: ['C3'] },
    { field: 'fixed.background', citation_ids: ['C3'] },
    { field: 'fixed.personalityKeywords', citation_ids: ['C4'] },
    { field: 'fixed.identityKeywords', citation_ids: ['C5'] },
    { field: 'temporary.present', citation_ids: ['C3'] },
    { field: 'variable.clothing.top', citation_ids: ['C6'] },
    ...(outerwear ? [{ field: 'variable.clothing.outerwear', citation_ids: [outerwearCitationId] }] : []),
    ...(development.length ? [{ field: 'variable.development', citation_ids: ['C9'] }] : [])
  ];
  return JSON.stringify({ candidates: [{
    logical_key: 'character:lin-yao',
    character,
    citations,
    field_evidence: fieldEvidence ?? defaultFieldEvidence.filter((item) => item.field !== removeEvidenceField),
    inferred_fields: inferredFields ?? [{ field: 'temporary.pose.upper', rationale: '原文说她站在城门口，可谨慎推定上身姿态为站立。', citation_ids: ['C7'] }],
    conflicts: conflictCitationIds ? [{ field: 'fixed.role', description: '冲突记录', citation_ids: conflictCitationIds }] : []
  }] });
}

function completeCandidateResponse({ sexualStatus = '尚未建立相关记录', omitBody = false, omitFields = [], initialStatus = false, authorCompletion = true } = {}) {
  const raw = JSON.parse(candidateResponse());
  const card = raw.candidates[0].character;
  Object.assign(card.fixed, { age: '22岁', mbti: 'ISFJ', hairColor: '黑色', appearance: '眉眼清秀，神情温和。', body: '身形修长，肩背端正。' });
  Object.assign(card.temporary, { location: { path: ['旧城', '城门'] }, behavior: '等候朋友', expression: '平静', expressionKey: 'neutral', psychology: '盼望会面', pose: { upper: '双臂自然垂下', lower: '站立' }, holdingItem: '空手' });
  Object.assign(card.variable, {
    hairStyle: '齐肩直发', attitude: '愿意交谈', socialIdentity: '旅人', residentLocation: { path: ['旧城', '旅店'] },
    clothing: Object.fromEntries(['underwear', 'underpants', 'top', 'bottom', 'outerwear', 'socks', 'shoes', 'other'].map((key) => [key, '素色衣物'])),
    intimacy: { sexualStatus, totalCount: 0, partnerCounts: [] }
  });
  const fields = [
    'fixed.gender', 'fixed.role', 'fixed.description', 'fixed.background', 'fixed.age', 'fixed.mbti', 'fixed.personalityKeywords',
    'fixed.identityKeywords', 'fixed.hairColor', 'fixed.appearance', 'fixed.body', 'temporary.location', 'temporary.behavior',
    'temporary.expression', 'temporary.expressionKey', 'temporary.psychology', 'temporary.pose.upper', 'temporary.pose.lower',
    'temporary.holdingItem', 'variable.hairStyle', 'variable.attitude', 'variable.socialIdentity', 'variable.residentLocation',
    ...Object.keys(card.variable.clothing).map((key) => `variable.clothing.${key}`)
  ];
  const evidenceFields = new Set(raw.candidates[0].field_evidence.map((item) => item.field));
  raw.candidates[0].inferred_fields = fields
    .filter((field) => !['fixed.age', 'temporary.expressionKey', 'temporary.pose.upper', 'variable.residentLocation'].includes(field)
      && !evidenceFields.has(field))
    .map((field) => authorCompletion
        ? { field, rationale: '作者创作补全（非原作事实）；本字段不由原文引用支持。', citation_ids: [] }
        : { field, rationale: '根据首次出场原文谨慎推定。', citation_ids: ['C3'] });
  if (initialStatus) {
    raw.candidates[0].initial_fields = [
      { field: 'variable.intimacy.sexualStatus', rationale: '这是新实例的初始状态，不表示原作已发生或未发生亲密经历。' },
      { field: 'variable.intimacy.totalCount', rationale: '新实例从零次开始记录；这是初始计数，不表示原作经历。' },
      { field: 'variable.intimacy.partnerCounts', rationale: '新实例从空的关系计数开始记录；这是初始状态，不表示原作经历。' }
    ];
  } else if (sexualStatus) raw.candidates[0].field_evidence.push({ field: 'variable.intimacy.sexualStatus', citation_ids: ['C1'] });
  const removedFields = [...new Set([...(omitBody ? ['fixed.body'] : []), ...omitFields])];
  for (const path of removedFields) {
    const [group, ...parts] = path.split('.');
    let parent = card[group];
    for (const part of parts.slice(0, -1)) parent = parent?.[part];
    if (parent) delete parent[parts.at(-1)];
  }
  if (removedFields.length) raw.candidates[0].inferred_fields = raw.candidates[0].inferred_fields.filter((item) => !removedFields.includes(item.field));
  return JSON.stringify(raw);
}

function generationRepairResponse(rows, { finish_reason = 'stop' } = {}) {
  return {
    content: JSON.stringify({ repairs: rows.map(({ candidate_index, fields }) => ({ candidate_index, fields })) }),
    model: 'mock-repair-model', finish_reason, usage: { input_tokens: 3, output_tokens: 4 }
  };
}

class MemoryDb {
  constructor() { this.candidates = new Map(); this.responseBatches = new Map(); this.artifacts = new Map(); this.aliases = new Map(); this.batches = []; }

  async all(sql, params) {
    if (sql.includes('FROM generation_candidates')) return [...this.candidates.values()].filter((row) => row.owner_id === params[0] && row.document_id === params[1] && row.request_hash === params[2]);
    if (sql.includes('FROM artifact_aliases')) return [...this.artifacts.values()].filter((row) => row.owner_id === params[0] && row.document_id === params[1] && row.status === 'ready');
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
    if (sql.includes('FROM artifact_aliases')) {
      const key = `${params[0]}:${params[1]}:${params[2]}`;
      const alias = this.aliases.get(key);
      return alias ? structuredClone(this.artifacts.get(alias.artifact_id)) : null;
    }
    throw new Error(`Unexpected get query: ${sql}`);
  }

  async run(sql, params) {
    if (sql.startsWith('INSERT INTO job_batches') && sql.includes("'requesting'")) {
      const [id, job_id, batch_index, request_json, created_at, updated_at] = params;
      this.responseBatches.set(`${job_id}:${batch_index}`, { id, job_id, batch_index, status: 'requesting', request_json, result_json: null, repair_status: null, repair_request_json: null, repair_result_json: null, repair_error_json: null, created_at, updated_at });
      return { changes: 1 };
    }
    if (sql.startsWith('INSERT INTO job_batches')) {
      const [id, job_id, batch_index, request_json, result_json, repair_status, repair_request_json, repair_result_json, repair_error_json, created_at, updated_at] = params;
      this.responseBatches.set(`${job_id}:${batch_index}`, { id, job_id, batch_index, status: 'result_saved', request_json, result_json, repair_status, repair_request_json, repair_result_json, repair_error_json, created_at, updated_at });
      return { changes: 1 };
    }
    if (sql.startsWith("UPDATE job_batches SET repair_status='requesting'")) {
      const [repair_request_json, updated_at, job_id, batch_index] = params;
      const row = this.responseBatches.get(`${job_id}:${batch_index}`);
      if (!row || row.repair_status != null || row.repair_request_json != null || row.repair_result_json != null) return { changes: 0 };
      Object.assign(row, { repair_status: 'requesting', repair_request_json, repair_result_json: null, repair_error_json: null, updated_at });
      return { changes: 1 };
    }
    if (sql.startsWith('UPDATE job_batches SET repair_status=?')) {
      const [repair_status, repair_request_json, repair_result_json, repair_error_json, updated_at, job_id, batch_index] = params;
      const row = this.responseBatches.get(`${job_id}:${batch_index}`);
      if (!row) return { changes: 0 };
      Object.assign(row, {
        repair_status,
        ...(repair_request_json == null ? {} : { repair_request_json }),
        ...(repair_result_json == null ? {} : { repair_result_json }),
        repair_error_json,
        updated_at
      });
      return { changes: 1 };
    }
    if (sql.startsWith('INSERT INTO generation_candidates')) {
      const [id, owner_id, document_id, source_revision, request_hash, status, data_json, created_at] = params;
      this.candidates.set(id, { id, owner_id, document_id, source_revision, request_hash, status, data_json, created_at });
      return { changes: 1 };
    }
    throw new Error(`Unexpected run query: ${sql}`);
  }

  async batch(statements) {
    if (!statements.every((item) => item.sql.startsWith('INSERT INTO generation_candidates'))) this.batches.push(structuredClone(statements));
    const artifacts = new Map(this.artifacts);
    const aliases = new Map(this.aliases);
    const candidates = new Map([...this.candidates].map(([key, value]) => [key, structuredClone(value)]));
    const results = [];
    for (const { sql, params, expectChanges } of statements) {
      if (sql.startsWith('INSERT INTO generation_candidates')) {
        const [id,owner_id,document_id,source_revision,request_hash,status,data_json,created_at]=params;
        candidates.set(id,{id,owner_id,document_id,source_revision,request_hash,status,data_json,created_at}); results.push({changes:1}); continue;
      }
      let changes = 1;
      if (sql.startsWith('INSERT INTO artifacts')) {
        const [id, owner_id, document_id, logical_key, fingerprint, revision, status, data_json, created_at] = params;
        artifacts.set(id, { id, owner_id, document_id, logical_key, fingerprint, revision, status, data_json, created_at });
      } else if (sql.startsWith('UPDATE artifact_aliases')) {
        const [artifact_id, updated_at, owner_id, document_id, logical_key, previous_id] = params;
        const key = `${owner_id}:${document_id}:${logical_key}`;
        if (aliases.get(key)?.artifact_id !== previous_id) changes = 0;
        else aliases.set(key, { artifact_id, updated_at });
      } else if (sql.startsWith('INSERT INTO artifact_aliases')) {
        const [owner_id, document_id, logical_key, artifact_id, updated_at] = params;
        const key = `${owner_id}:${document_id}:${logical_key}`;
        if (aliases.has(key)) changes = 0;
        else aliases.set(key, { artifact_id, updated_at });
      } else if (sql.startsWith('UPDATE generation_candidates')) {
        const [data_json, id, owner_id] = params;
        const row = candidates.get(id);
        if (!row || row.owner_id !== owner_id || row.status !== 'ready') changes = 0;
        else { row.status = 'applied'; row.data_json = data_json; }
      } else throw new Error(`Unexpected batch query: ${sql}`);
      if (expectChanges && changes !== expectChanges) {
        const error = new Error('optimistic change count mismatch');
        error.code = 'EXPECT_CHANGES';
        throw error;
      }
      results.push({ changes });
    }
    this.artifacts = artifacts;
    this.aliases = aliases;
    this.candidates = candidates;
    return results;
  }
}

function makeHarness({ batchCount = 1, providerResponses = [], scopeRanges = null, connectionOptions } = {}) {
  const db = new MemoryDb();
  const calls = [];
  const jobsCreated = [];
  let currentRevision = 'rev-1';
  let responseIndex = 0;
  const document = { id: 'doc-1', source_revision: currentRevision, title: '测试原文' };
  const previewSourceScope = async (_ownerId, scope) => {
    if (scope.document_revision && scope.document_revision !== currentRevision) {
      const error = new Error('stale'); error.status = 409; error.code = 'source_revision_changed'; throw error;
    }
    const ranges = scopeRanges
      ? scopeRanges.map((range) => ({ ...range, document_revision: currentRevision }))
      : batchCount === 1
      ? [{ ...sourceRange, document_revision: currentRevision }]
      : Array.from({ length: batchCount }, (_, index) => ({ ...sourceRange, document_revision: currentRevision, chapter_id: `chapter-${index + 1}`, chapter_index: index, chapter_title: `章节${index + 1}` }));
    const batches = scopeRanges
      ? [{ ranges, char_count: ranges.reduce((total, range) => total + range.char_count, 0) }]
      : ranges.map((range) => ({ ranges: [range], char_count: range.char_count }));
    return { document_id: 'doc-1', document_revision: currentRevision, ranges, batches, raw_hit_count: 1 };
  };
  const library = {
    getDocument: async () => ({ ...document, source_revision: currentRevision }),
    previewSourceScope
  };
  const connectionSnapshot = { id: 'conn-1', name: 'mock', provider: 'mock', base_url: 'https://example.invalid/v1', chat_model: 'mock-model', revision: 7, secret_ref: 'secret-ref-1', model: 'mock-model', ...(connectionOptions === undefined ? {} : { options: connectionOptions }) };
  const connections = {
    snapshot: async () => connectionSnapshot,
    fromSnapshot: async (_ownerId, snapshot) => ({ ...snapshot, api_key: 'never-persist-this-key' })
  };
  const provider = {
    request: async (request) => {
      calls.push(request);
      const next = providerResponses[responseIndex++] ?? { content: candidateResponse(), model: 'mock-model', finish_reason: 'stop', usage: { input_tokens: 10, output_tokens: 20 } };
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
  const cards = {
    getArtifact: async (ownerId, id) => {
      const row = db.artifacts.get(id);
      return { ...row, owner_id: ownerId, data: JSON.parse(row.data_json) };
    }
  };
  const service = new GenerationService({ db, library, cards, connections, provider, jobs });
  return { service, db, calls, jobsCreated, setRevision(value) { currentRevision = value; } };
}

async function generateCandidate(h, requestId) {
  const { request } = await h.service.enqueue('owner-1', { document_id: 'doc-1', request_id: requestId, profile_policy: 'legacy_read' }).then(() => h.jobsCreated.at(-1));
  const result = await h.service.execute({ id: 'job-1', owner_id: 'owner-1', request });
  return result.candidate_ids[0];
}

async function enqueueLegacy(h, payload) {
  return h.service.enqueue('owner-1', { ...payload, profile_policy: 'legacy_read' });
}

test('enqueue freezes source, connection secret reference and request id without storing prompts or API keys', async () => {
  const h = makeHarness();
  const result = await h.service.enqueue('owner-1', {
    document_id: 'doc-1', request_id: 'request-1', mode: 'chapter',
    prompt: 'raw private prompt that must not be persisted', api_key: 'user-secret'
  });
  assert.deepEqual(result, { job_id: 'job-1', status: 'queued', request_id: 'request-1' });
  assert.equal(h.jobsCreated[0].kind, 'generation');
  assert.equal(h.jobsCreated[0].request.source_revision, 'rev-1');
  assert.equal(h.jobsCreated[0].request.connection_snapshot.secret_ref, 'secret-ref-1');
  assert.equal(h.jobsCreated[0].request.prompt_version, CHARACTER_GENERATION_PROMPT_VERSION);
  assert.equal(h.jobsCreated[0].request.text_state_version, CHARACTER_TEXT_STATE_VERSION);
  assert.equal(h.jobsCreated[0].request.parameters.profile_policy, 'complete');
  assert.equal(h.jobsCreated[0].request.parameters.max_tokens, 0, 'default max_tokens is 0 for unlimited output budget');
  const serialized = JSON.stringify(h.jobsCreated[0].request);
  assert.equal(serialized.includes('user-secret'), false);
  assert.equal(serialized.includes('never-persist-this-key'), false);
  assert.equal(serialized.includes('raw private prompt'), false);

  const hPositive = makeHarness();
  await hPositive.service.enqueue('owner-1', {
    document_id: 'doc-1', request_id: 'request-positive-tokens', mode: 'chapter', max_tokens: 8192
  });
  assert.equal(hPositive.jobsCreated[0].request.parameters.max_tokens, 8192, 'explicit positive max_tokens is preserved');
});

test('explicit output token limits are exact in the final provider request despite thinking budget', async () => {
  const h = makeHarness({ providerResponses: [{ content: candidateResponse() }] });
  await h.service.enqueue('owner-1', {
    document_id: 'doc-1', request_id: 'small-explicit-token-cap', profile_policy: 'legacy_read',
    max_tokens: 37, enable_thinking: true, thinking_budget: 8192
  });
  const request = h.jobsCreated[0].request;
  assert.equal(request.parameters.max_tokens, 37);
  assert.equal(request.parameters.thinking_budget, 8192);
  await h.service.execute({ id: 'job-1', owner_id: 'owner-1', request });
  assert.equal(h.calls[0].maxTokens, 37, 'provider request preserves the exact explicit cap');

  const invalid = makeHarness();
  await assert.rejects(() => invalid.service.enqueue('owner-1', {
    document_id: 'doc-1', request_id: 'fractional-token-cap', max_tokens: 37.5
  }), { code: 'generation_max_tokens_invalid' });
  assert.equal(invalid.jobsCreated.length, 0);
});

test('enqueue freezes connection options and execute uses the snapshotted thinking adapter', async () => {
  const options = { thinking_adapter: 'enable_thinking', temperature: 0.2, nested: { source: 'snapshot' } };
  const h = makeHarness({ connectionOptions: options });
  await h.service.enqueue('owner-1', { document_id: 'doc-1', request_id: 'frozen-thinking-options', profile_policy: 'legacy_read' });
  const { request } = h.jobsCreated[0];

  options.thinking_adapter = 'reasoning_effort';
  options.nested.source = 'live';
  assert.deepEqual(request.connection_snapshot.options, {
    thinking_adapter: 'enable_thinking', temperature: 0.2, nested: { source: 'snapshot' }
  });

  await h.service.execute({ id: 'job-1', owner_id: 'owner-1', request });
  assert.equal(h.calls[0].connection.options.thinking_adapter, 'enable_thinking');
});

test('execute remains compatible with queued generation tasks that lack connection options', async () => {
  const h = makeHarness();
  await h.service.enqueue('owner-1', { document_id: 'doc-1', request_id: 'legacy-connection-options', profile_policy: 'legacy_read' });
  const { request } = h.jobsCreated[0];
  delete request.connection_snapshot.options;

  const result = await h.service.execute({ id: 'job-1', owner_id: 'owner-1', request });
  assert.equal(result.status, 'ready');
  assert.equal(h.calls[0].connection.options, undefined);
});

test('enqueue rejects a zero-hit scope before creating a job', async () => {
  const h = makeHarness();
  h.service.library.previewSourceScope = async () => { const error = new Error('no hits'); error.code = 'source_scope_no_hits'; throw error; };
  await assert.rejects(() => h.service.enqueue('owner-1', { document_id: 'doc-1', mode: 'keyword', keyword_spec: { terms: ['不存在'] } }), { code: 'source_scope_no_hits' });
  assert.equal(h.jobsCreated.length, 0);
});

test('execute validates exact citations inside the frozen source and stores a ready candidate', async () => {
  const h = makeHarness();
  const { request } = await h.service.enqueue('owner-1', { document_id: 'doc-1', request_id: 'request-1' }).then(() => h.jobsCreated[0]);
  delete request.parameters.profile_policy;
  const result = await h.service.execute({ id: 'job-1', owner_id: 'owner-1', request });
  assert.equal(result.status, 'ready');
  assert.equal(h.calls.length, 1);
  assert.equal(h.calls[0].jsonOutput, true);
  assert.equal(JSON.stringify(h.calls[0].messages).includes(sourceText), true);
  assert.match(h.calls[0].messages[0].content, /完整三组角色卡/u);
  assert.match(h.calls[0].messages[0].content, /role.*description.*background/u);
  assert.doesNotMatch(h.calls[0].messages[0].content, /firstMessage/u);
  assert.match(h.calls[0].messages[0].content, /不能用“无”/u);
  assert.match(h.calls[0].messages[0].content, /无依据的事实字段省略/u);
  assert.doesNotMatch(h.calls[0].messages[0].content, /fixed\.description 至少 12 个 Unicode 码点/u);
  assert.match(h.calls[0].messages[0].content, /不要生成图片、头像、立绘/u);
  assert.match(h.calls[0].messages[0].content, /性格不得从单次行动猜测/u);
  assert.match(h.calls[0].messages[0].content, /作者创作补全（非原作事实）/u);
  assert.match(h.calls[0].messages[1].content, /\[E1\]/u);
  const generationPayload = JSON.parse(h.calls[0].messages[1].content);
  assert.equal(generationPayload.generation_contract.id, 'new_character_initial_state_v1');
  assert.match(generationPayload.generation_contract.instructions.join('\n'), /不是原文窗口末尾/u);
  assert.match(generationPayload.generation_contract.instructions.join('\n'), /死亡/u);
  const candidate = await h.service.getCandidate('owner-1', result.candidate_ids[0]);
  assert.equal(candidate.status, 'ready');
  assert.equal(candidate.data.citations[0].start, 20 + nameOffset);
  assert.equal(candidate.data.citations.find((item) => item.id === 'C1').end, 20 + nameOffset + Array.from('林遥').length);
  assert.ok(!candidate.data.inferred_fields.some((item) => item.field === 'temporary.pose.upper'));
  assert.ok(candidate.data.initial_fields.some((item) => item.field === 'temporary.pose.upper'));
  assert.deepEqual(candidate.data.field_evidence.find((item) => item.field === 'variable.clothing.top').citation_ids, ['C6']);
  const replay = await h.service.execute({ id: 'job-1', owner_id: 'owner-1', request });
  assert.deepEqual(replay.candidate_ids, result.candidate_ids);
  assert.equal(h.calls.length, 1);
});

test('an exact quote with a wrong source id is rebound only when it uniquely matches the frozen ranges', async () => {
  const response = JSON.parse(candidateResponse());
  response.candidates[0].citations[0].source_id = 'S99';
  const secondText = '后章提供了不同的原文内容。';
  const secondRange = {
    ...sourceRange, chapter_id: 'chapter-2', chapter_index: 1, chapter_title: '后章',
    start: 0, end: Array.from(secondText).length, text: secondText, char_count: Array.from(secondText).length
  };
  const h = makeHarness({ scopeRanges: [sourceRange, secondRange], providerResponses: [{ content: JSON.stringify(response) }] });
  const { request } = await enqueueLegacy(h, {
    document_id: 'doc-1', request_id: 'multi-range-citation', mode: 'combined', selected_chapter_indices: [0, 1],
    keyword_spec: { patterns: ['林遥', '城门'] }
  }).then(() => h.jobsCreated[0]);
  const result = await h.service.execute({ id: 'job-1', owner_id: 'owner-1', request });
  const candidate = await h.service.getCandidate('owner-1', result.candidate_ids[0]);
  assert.equal(candidate.data.citations[0].chapter_id, 'chapter-1');
  assert.equal(candidate.data.citations[0].chapter_index, 0);
  assert.equal(candidate.data.citations[0].start, sourceRange.start + nameOffset);
  assert.equal(candidate.data.citations[0].quote, '林遥');
});

test('a wrong source id with an exact quote repeated across frozen ranges is rejected as ambiguous', async () => {
  const response = JSON.parse(candidateResponse());
  response.candidates[0].citations[0].source_id = 'S99';
  const repeatedRange = { ...sourceRange, chapter_id: 'chapter-2', chapter_index: 1, chapter_title: '后章' };
  const h = makeHarness({ scopeRanges: [sourceRange, repeatedRange], providerResponses: [{ content: JSON.stringify(response) }] });
  const { request } = await enqueueLegacy(h, {
    document_id: 'doc-1', request_id: 'ambiguous-multi-range-citation', mode: 'combined', selected_chapter_indices: [0, 1],
    keyword_spec: { patterns: ['林遥', '城门'] }
  }).then(() => h.jobsCreated[0]);
  await assert.rejects(() => h.service.execute({ id: 'job-1', owner_id: 'owner-1', request }), (error) => {
    assert.equal(error.code, 'generation_failed');
    assert.deepEqual(error.details.diagnostics, [{ batch_index: 0, candidate_index: 0, code: 'generation_citation_ambiguous' }]);
    return true;
  });
  assert.equal(h.db.candidates.size, 0);
});

test('sparse output fills empty schema slots without inventing character facts', async () => {
  const h = makeHarness({ providerResponses: [{ content: candidateResponse({ incomplete: true }) }] });
  const id = await generateCandidate(h, 'sparse-fields');
  const candidate = await h.service.getCandidate('owner-1', id);
  assert.equal(candidate.data.character.temporary.behavior, '等待互动');
  assert.ok(candidate.data.initial_fields.some((item) => item.field === 'temporary.behavior'));
  assert.equal(candidate.status, 'ready');
});

test('generation failure records a safe reason code for placeholder values', async () => {
  const h = makeHarness({ providerResponses: [{ content: candidateResponse({ placeholder: true }) }] });
  await enqueueLegacy(h, { document_id: 'doc-1' });
  await assert.rejects(() => h.service.execute({ id: 'job-1', owner_id: 'owner-1', request: h.jobsCreated[0].request }), (error) => {
    assert.equal(error.code, 'generation_failed');
    assert.deepEqual(error.details.diagnostics, [{ batch_index: 0, candidate_index: 0, code: 'generation_card_incomplete', reason: 'placeholder_value' }]);
    return true;
  });
  assert.equal(h.db.candidates.size, 0);
});

test('generation failure preserves safe grouped-card field diagnostics without source text', async () => {
  const raw = JSON.parse(candidateResponse());
  raw.candidates[0].character.fixed = [];
  const h = makeHarness({ providerResponses: [{ content: JSON.stringify(raw) }] });
  const { request } = await enqueueLegacy(h, { document_id: 'doc-1', request_id: 'invalid-card-group' }).then(() => h.jobsCreated[0]);
  await assert.rejects(() => h.service.execute({ id: 'job-1', owner_id: 'owner-1', request }), (error) => {
    assert.equal(error.code, 'generation_failed');
    assert.deepEqual(error.details.diagnostics, [{
      batch_index: 0, candidate_index: 0, code: 'generation_card_invalid', field_path: 'fixed', reason: 'INVALID_GROUP',
      issues: [{ path: 'fixed', code: 'INVALID_GROUP' }]
    }]);
    assert.equal(JSON.stringify(error.details).includes('必须是对象'), false);
    return true;
  });
  assert.equal(h.db.candidates.size, 0);
});

test('complete card generation rejects source notes anywhere inside card field values', async () => {
  const cases = [
    ['card-meta-language-fixed', (card) => { card.fixed.background = '推测她来自旧城。'; }],
    ['card-meta-language-temporary', (card) => { card.temporary.holdingItem = '推断她正在等候。'; }],
    ['card-meta-language-variable', (card) => { card.variable.socialIdentity = '推定的旧城身份'; }],
  ];
  for (const [requestId, mutate] of cases) {
    const raw = JSON.parse(completeCandidateResponse({ initialStatus: true }));
    mutate(raw.candidates[0].character);
    const h = makeHarness({ providerResponses: [{ content: JSON.stringify(raw) }] });
    await h.service.enqueue('owner-1', { document_id: 'doc-1', request_id: requestId, profile_policy: 'complete' });
    await assert.rejects(() => h.service.execute({ id: 'job-1', owner_id: 'owner-1', request: h.jobsCreated[0].request }), (error) => {
      assert.equal(error.code, 'generation_failed');
      assert.equal(error.details.diagnostics[0].code, 'generation_card_meta_language_invalid');
      return true;
    });
    assert.equal(h.db.candidates.size, 0);
  }
});

test('generation failure identifies output-token truncation before JSON parsing', async () => {
  const h = makeHarness({ providerResponses: [{ content: '{"candidates":[', finish_reason: 'length' }] });
  await h.service.enqueue('owner-1', { document_id: 'doc-1' });
  await assert.rejects(() => h.service.execute({ id: 'job-1', owner_id: 'owner-1', request: h.jobsCreated[0].request }), (error) => {
    assert.equal(error.code, 'generation_failed');
    assert.deepEqual(error.details.diagnostics, [{ batch_index: 0, code: 'generation_response_truncated', reason: 'output_token_limit' }]);
    return true;
  });
  assert.equal(h.db.candidates.size, 0);
});

test('targeted character generation preserves requested names and rejects unrelated output', async () => {
  const multiResponse = JSON.stringify({
    candidates: [
      JSON.parse(candidateResponse({ name: '林遥' })).candidates[0],
      {
        ...JSON.parse(candidateResponse({ name: '周宁' })).candidates[0],
        logical_key: 'character:zhou-ning'
      }
    ]
  });
  const h = makeHarness({ providerResponses: [{ content: multiResponse }] });
  await enqueueLegacy(h, { document_id: 'doc-1', target_names: ['林遥', '周宁'] });
  const request = h.jobsCreated[0].request;
  assert.deepEqual(request.scope.target_names, ['林遥', '周宁']);
  const result = await h.service.execute({ id: 'job-1', owner_id: 'owner-1', request });
  assert.equal(result.status, 'ready');
  assert.equal(result.candidate_ids.length, 2);
  assert.match(h.calls[0].messages[0].content, /完整三组角色卡/u);
  assert.match(JSON.stringify(h.calls[0].messages), /target_names.*林遥/u);

  const mismatch = makeHarness({ providerResponses: [{ content: candidateResponse({ name: '无关人物' }) }] });
  await enqueueLegacy(mismatch, { document_id: 'doc-1', target_names: ['林遥'] });
  await assert.rejects(() => mismatch.service.execute({ id: 'job-1', owner_id: 'owner-1', request: mismatch.jobsCreated[0].request }), { code: 'generation_failed' });
  assert.equal(mismatch.db.candidates.size, 0);
});

test('new character presence is initialized without treating it as source evidence', async () => {
  const h = makeHarness({ providerResponses: [{ content: candidateResponse({ present: false }) }] });
  await enqueueLegacy(h, { document_id: 'doc-1', target_names: ['林遥'] });
  const result = await h.service.execute({ id: 'job-1', owner_id: 'owner-1', request: h.jobsCreated[0].request });
  const candidate = await h.service.getCandidate('owner-1', result.candidate_ids[0]);
  assert.equal(candidate.data.character.temporary.present, true);
  assert.equal(candidate.data.field_evidence.some((item) => item.field === 'temporary.present'), false);
  assert.ok(candidate.data.initial_fields.some((item) => item.field === 'temporary.present'));
});

test('empty inference entries are ignored while populated inferred values remain strictly validated', async () => {
  const h = makeHarness({ providerResponses: [{ content: candidateResponse({
    inferredFields: [
      { field: 'temporary.pose.upper', rationale: '原文说她站在城门口，可谨慎推定上身姿态为站立。', citation_ids: ['C7'] },
      { field: 'fixed.hairColor', rationale: '', citation_ids: [] }
    ]
  }) }] });
  await enqueueLegacy(h, { document_id: 'doc-1', target_names: ['林遥'] });
  const result = await h.service.execute({ id: 'job-1', owner_id: 'owner-1', request: h.jobsCreated[0].request });
  const candidate = await h.service.getCandidate('owner-1', result.candidate_ids[0]);
  assert.equal(candidate.data.inferred_fields.some((item) => item.field === 'fixed.hairColor'), false);
});

test('execute rejects a changed source revision before calling the provider', async () => {
  const h = makeHarness();
  const { request } = await h.service.enqueue('owner-1', { document_id: 'doc-1' }).then(() => h.jobsCreated[0]);
  h.setRevision('rev-2');
  await assert.rejects(() => h.service.execute({ id: 'job-1', owner_id: 'owner-1', request }), { code: 'source_revision_changed' });
  assert.equal(h.calls.length, 0);
});

test('out-of-scope quotations are rejected without creating applicable candidates', async () => {
  const h = makeHarness({ providerResponses: [{ content: candidateResponse({ quote: '另一章没有提供的内容' }) }] });
  const { request } = await h.service.enqueue('owner-1', { document_id: 'doc-1' }).then(() => h.jobsCreated[0]);
  await assert.rejects(() => h.service.execute({ id: 'job-1', owner_id: 'owner-1', request }), { code: 'generation_failed' });
  assert.equal(h.db.candidates.size, 0);
});

test('out-of-scope references in conflicts are rejected', async () => {
  const h = makeHarness({ providerResponses: [{ content: candidateResponse({ conflictCitationIds: ['unknown-citation'] }) }] });
  const { request } = await h.service.enqueue('owner-1', { document_id: 'doc-1' }).then(() => h.jobsCreated[0]);
  await assert.rejects(() => h.service.execute({ id: 'job-1', owner_id: 'owner-1', request }), { code: 'generation_failed' });
  assert.equal(h.db.candidates.size, 0);
});

test('generation rejects populated fields without evidence and inferred paths outside the shared whitelist', async () => {
  const unbacked = makeHarness({ providerResponses: [{ content: candidateResponse({ unbacked: true }) }] });
  const unbackedRequest = await enqueueLegacy(unbacked, { document_id: 'doc-1' }).then(() => unbacked.jobsCreated[0].request);
  const backedResult = await unbacked.service.execute({ id: 'job-1', owner_id: 'owner-1', request: unbackedRequest });
  const backed = await unbacked.service.getCandidate('owner-1', backedResult.candidate_ids[0]);
  assert.equal(backed.data.character.fixed.hairColor, '');
  assert.deepEqual(backed.data.omitted_fields, ['fixed.hairColor']);

  const illegalInference = makeHarness({ providerResponses: [{ content: candidateResponse({
    removeEvidenceField: 'fixed.role',
    inferredFields: [{ field: 'fixed.role', rationale: '不允许对身份字段推定。', citation_ids: ['C2'] }]
  }) }] });
  const inferenceRequest = await enqueueLegacy(illegalInference, { document_id: 'doc-1' }).then(() => illegalInference.jobsCreated[0].request);
  await assert.rejects(() => illegalInference.service.execute({ id: 'job-1', owner_id: 'owner-1', request: inferenceRequest }), { code: 'generation_failed' });
  assert.equal(illegalInference.db.candidates.size, 0);

  for (const response of [
    candidateResponse({ clothing: [] }),
    candidateResponse({ outerwear: '超'.repeat(401) }),
    candidateResponse({ clothing: { underwear: '', underpants: '', top: '浅色上衣', bottom: '', outerwear: '灰色外套', socks: '', shoes: '', other: '', hiddenLayer: '未知扩展' } })
  ]) {
    const invalidClothing = makeHarness({ providerResponses: [{ content: response }] });
    const request = await enqueueLegacy(invalidClothing, { document_id: 'doc-1' }).then(() => invalidClothing.jobsCreated[0].request);
    await assert.rejects(() => invalidClothing.service.execute({ id: 'job-1', owner_id: 'owner-1', request }), (error) => {
      assert.equal(error.code, 'generation_failed');
      assert.ok(error.details.diagnostics[0].field_path.startsWith('variable.clothing'));
      if (error.details.diagnostics[0].issues) {
        assert.ok(error.details.diagnostics[0].issues.every((issue) => issue.path.startsWith('variable.clothing') && issue.code));
      }
      assert.equal(JSON.stringify(error.details).includes('超'.repeat(50)), false);
      return true;
    });
    assert.equal(invalidClothing.db.candidates.size, 0);
  }
});

test('merges an explicit citation into an inferred field and diagnoses same-kind duplicate support', async () => {
  const crossType = JSON.parse(candidateResponse());
  crossType.candidates[0].character.variable.hairStyle = '齐肩直发';
  crossType.candidates[0].inferred_fields = [{ field: 'variable.hairStyle', rationale: '根据首次出场容貌谨慎补全发型。', citation_ids: ['C7'] }];
  crossType.candidates[0].field_evidence.push({ field: 'variable.hairStyle', citation_ids: ['C8'] });
  const h = makeHarness({ providerResponses: [{ content: JSON.stringify(crossType) }] });
  const { request } = await enqueueLegacy(h, { document_id: 'doc-1' }).then(() => h.jobsCreated[0]);
  const result = await h.service.execute({ id: 'job-1', owner_id: 'owner-1', request });
  const candidate = await h.service.getCandidate('owner-1', result.candidate_ids[0]);
  assert.deepEqual(candidate.data.inferred_fields.find((item) => item.field === 'variable.hairStyle').citation_ids.sort(), ['C7', 'C8']);
  assert.equal(candidate.data.field_evidence.some((item) => item.field === 'variable.hairStyle'), false);

  const duplicate = JSON.parse(candidateResponse());
  duplicate.candidates[0].field_evidence.push({ field: 'fixed.name', citation_ids: ['C1'] });
  const duplicateHarness = makeHarness({ providerResponses: [{ content: JSON.stringify(duplicate) }] });
  const duplicateRequest = await enqueueLegacy(duplicateHarness, { document_id: 'doc-1' }).then(() => duplicateHarness.jobsCreated[0].request);
  await assert.rejects(() => duplicateHarness.service.execute({ id: 'job-1', owner_id: 'owner-1', request: duplicateRequest }), (error) => {
    assert.equal(error.code, 'generation_failed');
    assert.equal(error.details.diagnostics[0].code, 'generation_field_evidence_invalid');
    assert.equal(error.details.diagnostics[0].field_path, 'fixed.name');
    assert.equal(error.details.diagnostics[0].reason, 'duplicate_field_support');
    return true;
  });
  assert.equal(duplicateHarness.db.candidates.size, 0);
});

test('partial batches preserve independently validated and applicable candidates', async () => {
  const providerError = new Error('provider failed'); providerError.code = 'provider_unavailable';
  const h = makeHarness({ batchCount: 2, providerResponses: [{ content: candidateResponse() }, providerError] });
  const { request } = await enqueueLegacy(h, { document_id: 'doc-1' }).then(() => h.jobsCreated[0]);
  const result = await h.service.execute({ id: 'job-1', owner_id: 'owner-1', request });
  assert.equal(result.status, 'partial');
  const candidate = await h.service.getCandidate('owner-1', result.candidate_ids[0]);
  assert.equal(candidate.status, 'ready');
  assert.equal(candidate.data.source.coverage_ratio, 0.5);
  await h.service.applyCandidate('owner-1', candidate.id, { base_revision: 0 });
  assert.equal(h.db.batches.length, 1);
});

test('apply writes immutable artifact, CAS alias and candidate state in one batch', async () => {
  const h = makeHarness({ providerResponses: [{ content: candidateResponse({ development: ['后来披上深蓝外套'] }) }] });
  const { request } = await enqueueLegacy(h, { document_id: 'doc-1' }).then(() => h.jobsCreated[0]);
  const generated = await h.service.execute({ id: 'job-1', owner_id: 'owner-1', request });
  const candidateId = generated.candidate_ids[0];
  const applied = await h.service.applyCandidate('owner-1', candidateId, { base_revision: 0 });
  assert.equal(applied.artifact.revision, 1);
  const initialPoseClaim = applied.artifact.data.extra.legacy.generation_claims.find((claim) => claim.field === 'temporary.pose.upper');
  assert.equal(initialPoseClaim.rationale, '新角色尚未进入本段剧情动作；这是中性上身姿态，不是原作事实。');
  assert.equal(initialPoseClaim.certainty, 'initial');
  const claims = applied.artifact.data.extra.legacy.generation_claims;
  assert.deepEqual(claims.find((claim) => claim.field === 'fixed.name').citations.map((citation) => citation.end), [20 + nameOffset + Array.from('林遥').length]);
  assert.equal(claims.some((claim) => claim.field === 'fixed.age'), false);
  assert.deepEqual(applied.artifact.data.variable.development, []);
  assert.equal(applied.artifact.data.extra.chuanshu.text_state_version, 2);
  assert.equal(applied.artifact.data.character_state, undefined);
  const observations = applied.artifact.data.extra.chuanshu.character_state.observations;
  assert.ok(observations.length >= 8);
  assert.ok(observations.every((observation) => observation.artifact_revision_id === applied.artifact.id));
  const sourceBackedObservations = observations.filter((observation) => observation.origin !== 'initial');
  const initialObservations = observations.filter((observation) => observation.origin === 'initial');
  assert.ok(sourceBackedObservations.every((observation) => observation.known_from?.document_revision === 'rev-1'));
  assert.ok(sourceBackedObservations.every((observation) => observation.evidence_refs.length > 0 && observation.evidence_refs.every((ref) => applied.artifact.data.extra.chuanshu.source_evidence[ref])));
  assert.ok(initialObservations.some((observation) => observation.field === 'variable.development' && observation.value.length === 0 && observation.known_from === null && observation.evidence_refs.length === 0));
  const beforeEvidence = resolveCharacterView(applied.artifact.data,
    { chapter_index: 0, active_end: 20, document_revision: 'rev-1' },
    { audience: 'story_reader', sourceRevision: 'rev-1' });
  assert.equal(beforeEvidence.fixed.description, undefined);
  const afterEvidence = resolveCharacterView(applied.artifact.data,
    { chapter_index: 0, active_end: sourceRange.end, document_revision: 'rev-1' },
    { audience: 'story_reader', sourceRevision: 'rev-1' });
  assert.equal(afterEvidence.fixed.description, applied.artifact.data.fixed.description);
  assert.equal(afterEvidence.provenance_by_path['fixed.description'].certainty, 'explicit');
  assert.equal(afterEvidence.provenance_by_path['fixed.description'].origin, 'generation');
  const legacyArtifact = structuredClone(applied.artifact.data);
  const legacyDescriptionObservation = legacyArtifact.extra.chuanshu.character_state.observations.find((item) => item.field === 'fixed.description');
  legacyArtifact.character_state = { observations: [legacyDescriptionObservation] };
  legacyArtifact.extra.chuanshu.character_state.observations = legacyArtifact.extra.chuanshu.character_state.observations
    .filter((item) => item.field !== 'fixed.description');
  assert.equal(resolveCharacterView(legacyArtifact,
    { chapter_index: 0, active_end: sourceRange.end, document_revision: 'rev-1' },
    { audience: 'story_reader', sourceRevision: 'rev-1' }).provenance_by_path['fixed.description'].origin, 'generation');
  assert.equal(JSON.stringify(applied.artifact.data).includes('[object Object]'), false);
  assert.equal(h.db.batches.length, 1);
  assert.equal(h.db.batches[0].length, 3);
  assert.match(h.db.batches[0][1].sql, /INSERT INTO artifact_aliases/);
  assert.match(h.db.batches[0][2].sql, /UPDATE generation_candidates/);
  assert.equal((await h.service.getCandidate('owner-1', candidateId)).status, 'applied');
  await assert.rejects(() => h.service.applyCandidate('owner-1', candidateId, { base_revision: 1 }), { code: 'candidate_not_applicable' });
});

test('same-revision later offsets in the same chapter update only the supported clothing layer', async () => {
  const h = makeHarness({ providerResponses: [
    { content: candidateResponse() },
    { content: candidateResponse({ outerwear: '深蓝外套', outerwearCitationId: 'C9' }) }
  ] });
  const firstId = await generateCandidate(h, 'first');
  await h.service.applyCandidate('owner-1', firstId, { base_revision: 0 });
  const secondId = await generateCandidate(h, 'second');
  const second = await h.service.applyCandidate('owner-1', secondId, { base_revision: 1 });
  assert.equal(second.artifact.data.variable.clothing.top, '浅色上衣');
  assert.equal(second.artifact.data.variable.clothing.outerwear, '深蓝外套');
  const clothingObservations = second.artifact.data.extra.chuanshu.character_state.observations.filter((observation) => observation.field === 'variable.clothing.outerwear');
  assert.equal(clothingObservations.at(-1).application_status, 'applied');
  assert.equal(clothingObservations.at(-1).supersedes, clothingObservations[0].id);
});

test('different source revisions stay incomparable and keep conflicting values with unknown extra data', async () => {
  const h = makeHarness({ providerResponses: [
    { content: candidateResponse() },
    { content: candidateResponse({ outerwear: '深蓝外套', outerwearCitationId: 'C9' }) }
  ] });
  const firstId = await generateCandidate(h, 'revision-one');
  const first = await h.service.applyCandidate('owner-1', firstId, { base_revision: 0 });
  const row = h.db.artifacts.get(first.artifact.id);
  const existing = JSON.parse(row.data_json);
  existing.extra.preserved_extension = { key: 'value' };
  existing.extra.chuanshu.preserved_extension = 'keep';
  existing.extra.legacy.generation_claims.push({ field: 'legacy.preserved', marker: 'keep' });
  existing.character_state = { ...(existing.character_state || {}), preserved_extension: { marker: 'keep' } };
  row.data_json = JSON.stringify(existing);
  h.setRevision('rev-2');
  const secondId = await generateCandidate(h, 'revision-two');
  const second = await h.service.applyCandidate('owner-1', secondId, { base_revision: 1 });
  assert.equal(second.artifact.data.variable.clothing.outerwear, '灰色外套');
  assert.ok(second.artifact.data.extra.legacy.profile_enrichment_conflicts.some((item) => item.field === 'variable.clothing.outerwear' && item.reason === 'source_revision_incomparable'));
  assert.deepEqual(second.artifact.data.extra.preserved_extension, { key: 'value' });
  assert.equal(second.artifact.data.extra.chuanshu.preserved_extension, 'keep');
  assert.ok(second.artifact.data.extra.legacy.generation_claims.some((claim) => claim.field === 'legacy.preserved'));
  assert.deepEqual(second.artifact.data.character_state.preserved_extension, { marker: 'keep' });
  const observations = second.artifact.data.extra.chuanshu.character_state.observations.filter((item) => item.field === 'variable.clothing.outerwear');
  assert.equal(observations.at(-1).application_status, 'conflict');
});

test('legacy clothing prose stays intact while a later layer patch is applied', async () => {
  const h = makeHarness({ providerResponses: [
    { content: candidateResponse() },
    { content: candidateResponse({ outerwear: '深蓝外套', outerwearCitationId: 'C9' }) }
  ] });
  const firstId = await generateCandidate(h, 'legacy-first');
  const first = await h.service.applyCandidate('owner-1', firstId, { base_revision: 0 });
  const row = h.db.artifacts.get(first.artifact.id);
  const existing = JSON.parse(row.data_json);
  const legacyClothing = '旧版衣装：暗色长衣与磨损外套';
  existing.variable.clothing = legacyClothing;
  row.data_json = JSON.stringify(existing);
  const secondId = await generateCandidate(h, 'legacy-second');
  const second = await h.service.applyCandidate('owner-1', secondId, { base_revision: 1 });
  assert.equal(second.artifact.data.variable.clothing.outerwear, '深蓝外套');
  assert.equal(second.artifact.data.extra.chuanshu.legacy_clothing_text, legacyClothing);
});

test('apply enforces the artifact alias base revision', async () => {
  const h = makeHarness();
  const { request } = await enqueueLegacy(h, { document_id: 'doc-1' }).then(() => h.jobsCreated[0]);
  const generated = await h.service.execute({ id: 'job-1', owner_id: 'owner-1', request });
  const id = generated.candidate_ids[0];
  await assert.rejects(() => h.service.applyCandidate('owner-1', id, { base_revision: 4 }), { code: 'artifact_revision_conflict' });
  assert.equal(h.db.batches.length, 0);
});

test('a raced alias CAS rolls back artifact insertion and candidate application together', async () => {
  const h = makeHarness();
  const { request } = await enqueueLegacy(h, { document_id: 'doc-1' }).then(() => h.jobsCreated[0]);
  const generated = await h.service.execute({ id: 'job-1', owner_id: 'owner-1', request });
  const candidateId = generated.candidate_ids[0];
  const candidateData = JSON.parse(h.db.candidates.get(candidateId).data_json);
  const previousArtifact = { id: 'artifact-old', owner_id: 'owner-1', document_id: 'doc-1', logical_key: 'character:lin-yao', revision: 1, status: 'ready', data_json: JSON.stringify(candidateData.character) };
  h.db.artifacts.set(previousArtifact.id, previousArtifact);
  h.db.aliases.set('owner-1:doc-1:character:lin-yao', { artifact_id: previousArtifact.id, updated_at: 'old' });
  const batch = h.db.batch.bind(h.db);
  h.db.batch = async (statements) => {
    h.db.aliases.set('owner-1:doc-1:character:lin-yao', { artifact_id: 'raced-artifact', updated_at: 'raced' });
    return batch(statements);
  };
  await assert.rejects(() => h.service.applyCandidate('owner-1', candidateId, { base_revision: 1 }), { code: 'artifact_revision_conflict' });
  assert.equal(h.db.artifacts.size, 1);
  assert.equal((await h.service.getCandidate('owner-1', candidateId)).status, 'ready');
});


test('one invalid character does not discard its valid sibling from the same response', async () => {
  const good = JSON.parse(candidateResponse()).candidates[0];
  const bad = structuredClone(good); bad.citations[0].quote = '不在原文的句子';
  const h = makeHarness({ providerResponses: [{ content: JSON.stringify({candidates:[good,bad]}), attempt_id: 'attempt-siblings' }] });
  await enqueueLegacy(h, {document_id:'doc-1',request_id:'siblings'});
  const result=await h.service.execute({id:'job-1',owner_id:'owner-1',request:h.jobsCreated[0].request});
  assert.equal(result.status,'partial'); assert.equal(result.candidate_ids.length,1);
  assert.equal((await h.service.getCandidate('owner-1',result.candidate_ids[0])).status,'ready');
  assert.equal(result.failed_batches[0].candidate_index,1);
});

test('saved provider response can be reprocessed after interrupted persistence without another paid request', async () => {
  const h=makeHarness(); await enqueueLegacy(h,{document_id:'doc-1',request_id:'saved-response'});
  const job={id:'job-1',owner_id:'owner-1',request:h.jobsCreated[0].request};
  await h.service.execute(job); h.db.candidates.clear();
  const recovered=await h.service.execute(job);
  assert.equal(recovered.candidate_ids.length,1); assert.equal(h.calls.length,1);
  assert.equal(h.db.responseBatches.size,1);
  assert.equal(JSON.stringify([...h.db.responseBatches.values()]).includes('never-persist-this-key'),false);
});

test('frozen v8 sparse responses replay as v8 while explicit retries isolate current v11 batches', async () => {
  const legacy = JSON.parse(candidateResponse());
  delete legacy.candidates[0].character.fixed.firstMessage;
  delete legacy.candidates[0].character.fixed.mbti;
  delete legacy.candidates[0].character.temporary.expressionKey;
  delete legacy.candidates[0].character.variable.residentLocation;
  const original = { content: JSON.stringify(legacy), model: 'mock-v8-model', finish_reason: 'stop' };
  const upgradedRetryResponse = { content: candidateResponse(), model: 'mock-v9-model', finish_reason: 'stop' };
  const h = makeHarness({ providerResponses: [original, upgradedRetryResponse] });
  await enqueueLegacy(h, { document_id: 'doc-1', request_id: 'frozen-v8-sparse' });
  const request = h.jobsCreated[0].request;
  request.prompt_version = 'character_generation_v8';
  const job = { id: 'job-v8', owner_id: 'owner-1', request };

  const first = await h.service.execute(job);
  assert.equal(first.status, 'ready');
  assert.match(h.calls[0].messages[0].content, /契约 character_generation_v8/u);
  const frozenBatch = h.db.responseBatches.get('job-v8:0');
  assert.equal(JSON.parse(frozenBatch.request_json).prompt_version, 'character_generation_v8');
  assert.equal(frozenBatch.result_json, JSON.stringify(original));
  const firstCandidate = await h.service.getCandidate('owner-1', first.candidate_ids[0]);
  assert.equal(firstCandidate.data.character.fixed.firstMessage, '');
  assert.equal(firstCandidate.data.character.fixed.mbti, '');
  assert.equal(Object.hasOwn(firstCandidate.data.character.temporary, 'expressionKey'), true);
  assert.deepEqual(firstCandidate.data.character.variable.residentLocation, null);

  h.db.candidates.clear();
  const replay = await h.service.execute(job);
  assert.equal(replay.status, 'ready');
  assert.equal(h.calls.length, 1, 'saved v8 reply is normalized with v8 compatibility and reused');

  h.db.candidates.clear();
  const retried = await h.service.execute({
    id: 'job-v8-retry', owner_id: 'owner-1', request: { ...request, retry_of: 'job-v8', explicit_retry: true }
  });
  assert.equal(retried.status, 'ready');
  assert.equal(h.calls.length, 2, 'explicit retry follows the existing current-prompt retry contract');
  assert.match(h.calls[1].messages[0].content, /契约 character_generation_v11/u);
  const retryBatch = h.db.responseBatches.get('job-v8-retry:0');
  assert.equal(JSON.parse(retryBatch.request_json).prompt_version, 'character_generation_v11');
  assert.notEqual(JSON.parse(retryBatch.request_json).batch_key, JSON.parse(frozenBatch.request_json).batch_key);
  assert.equal(JSON.parse(frozenBatch.result_json).model, 'mock-v8-model', 'the frozen v8 response remains attached to its original batch');
  assert.equal(JSON.parse(retryBatch.result_json).model, 'mock-v9-model', 'the v8 response is not mistaken for a v9 retry response');
});

test('enqueue with story_id freezes story_application_context without auto_apply_story_id and execute yields ready candidates without auto application', async () => {
  const h=makeHarness({providerResponses:[{content:completeCandidateResponse({initialStatus:true}),model:'mock-model',finish_reason:'stop'}]});
  const mockStory = {
    id: 'story-1', document_id: 'doc-1', revision: 2, revision_id: 'rev-2', current_branch_id: 'b-1',
    current_revision_id: 'rev-2',
    state: { generation_epoch: 1, world: { characters: [] }, artifact_pins: {} }
  };
  h.service.stories = { get: async () => mockStory };
  h.service.cards = { listArtifacts: async () => [] };
  await h.service.enqueue('owner-1',{document_id:'doc-1',request_id:'req-story-no-auto-apply',story_id:'story-1',profile_policy:'complete'});
  const request=h.jobsCreated.at(-1).request;
  assert.equal(request.parameters.auto_apply_story_id, undefined, 'auto_apply_story_id must not be set on new enqueue');
  assert.ok(request.parameters.story_application_context, 'story_application_context must be frozen');
  assert.equal(request.parameters.story_application_context.story_id, 'story-1');

  let autoApplyCalled = false;
  h.service.autoApplyCandidate = async () => { autoApplyCalled = true; };
  const job = { id: 'job-new-1', owner_id: 'owner-1', request };
  const result = await h.service.execute(job);
  assert.equal(result.status, 'ready');
  assert.deepEqual(result.applications, [], 'applications must be empty on execute without auto_apply_story_id');
  assert.equal(autoApplyCalled, false, 'autoApplyCandidate must not be called');
  const candidate = await h.service.getCandidate('owner-1', result.candidate_ids[0]);
  assert.equal(candidate.status, 'ready');
  assert.ok(candidate.data.story_application_context);
});

test('replaying a persisted auto-apply candidate resumes application without another provider request', async () => {
  const h=makeHarness({providerResponses:[{content:completeCandidateResponse({initialStatus:true}),model:'mock-model',finish_reason:'stop'}]});
  await h.service.enqueue('owner-1',{document_id:'doc-1',request_id:'auto-apply-recovery',profile_policy:'complete'});
  const request=h.jobsCreated.at(-1).request;
  const frozenContext={story_id:'story-1',revision:3,revision_id:'story-revision-3',branch_id:'branch-1',generation_epoch:2,characters:[],artifact_aliases:[]};
  request.parameters.auto_apply_story_id='story-1';
  request.parameters.story_application_context = frozenContext;
  h.service.stories={};
  const applicationAttempts=[];
  h.service.autoApplyCandidate=async (_ownerId,candidateId,storyId,options)=>{
    applicationAttempts.push({candidateId,storyId,options});
    if(applicationAttempts.length===1){const error=new Error('simulated interruption after candidate persistence');error.code='application_interrupted';throw error;}
    return {candidate_id:candidateId,status:'applied',story_revision:4,story_revision_id:'story-revision-4'};
  };
  const job={id:'job-1',owner_id:'owner-1',request};
  const interrupted=await h.service.execute(job);
  assert.equal(interrupted.status,'partial');
  assert.equal(interrupted.applications[0].status,'pending');
  const candidateId=interrupted.candidate_ids[0];
  const saved=await h.service.getCandidate('owner-1',candidateId);
  assert.equal(saved.status,'ready');
  assert.deepEqual(saved.data.story_application_context,frozenContext);

  const recovered=await h.service.execute(job);
  assert.equal(recovered.status,'ready');
  assert.deepEqual(recovered.candidate_ids,[candidateId]);
  assert.equal(recovered.applications[0].status,'applied');
  assert.equal(applicationAttempts.length,2);
  assert.deepEqual(applicationAttempts.map(({candidateId:id,storyId})=>({candidateId:id,storyId})),[
    {candidateId,storyId:'story-1'},
    {candidateId,storyId:'story-1'}
  ]);
  assert.equal(applicationAttempts.every(({options})=>!Object.hasOwn(options,'allow_story_rebase')),true);
  assert.equal(h.calls.length,1);
  assert.equal(h.db.responseBatches.size,1);
  assert.deepEqual((await h.service.getCandidate('owner-1',candidateId)).data.story_application_context,frozenContext);
});

test('evidence IDs create full cards while unsupported optional fields stay empty', async () => {
  const h=makeHarness({providerResponses:[{content:JSON.stringify({candidates:[{
    logical_key:'character:lin', character:{fixed:{name:'林遥',role:'旅人',gender:'女'}},
    citations:[{id:'C1',evidence_id:'E1'}],field_evidence:[{field:'fixed.name',citation_ids:['C1']},{field:'fixed.role',citation_ids:['C1']}]
  }]})}]});
  const id=await generateCandidate(h,'evidence-id'); const candidate=await h.service.getCandidate('owner-1',id);
  assert.equal(candidate.data.character.fixed.gender,''); assert.equal(candidate.data.character.fixed.role,'旅人');
  assert.equal(Object.keys(candidate.data.character.variable.clothing).length,8);
  assert.equal(candidate.data.citations[0].quote,sourceText);
  assert.equal(candidate.data.citations[0].start,sourceRange.start);
});

test('stale source revision is rejected before a generation request is queued', async () => {
  const h=makeHarness();
  await assert.rejects(()=>h.service.enqueue('owner-1',{document_id:'doc-1',document_revision:'old-revision'}),{code:'source_revision_changed'});
  assert.equal(h.jobsCreated.length,0);assert.equal(h.calls.length,0);
});

test('named third-party relationship does not discard an otherwise evidenced card', async () => {
  const h=makeHarness({providerResponses:[{content:JSON.stringify({candidates:[{
    logical_key:'character:lin',character:{fixed:{name:'林遥',role:'旅人'},variable:{relationship:{陈风:'同学'}}},
    citations:[{id:'C1',evidence_id:'E1'}],field_evidence:[{field:'fixed.name',citation_ids:['C1']},{field:'fixed.role',citation_ids:['C1']},{field:'variable.relationship.陈风',citation_ids:['C1']},{field:'variable.relationship',citation_ids:['C1']}]
  }]})}]});
  const id=await generateCandidate(h,'named-relationship');const candidate=await h.service.getCandidate('owner-1',id);
  assert.deepEqual(candidate.data.character.variable.relationship,{affection:0,trust:0,familiarity:0});
  assert.deepEqual(candidate.data.omitted_fields,['variable.relationship']);
});


test('explicit replacement applies regenerated values at the same source and retains immutable history and stable identity', async () => {
  const h = makeHarness({ providerResponses: [{ content: candidateResponse() }, { content: candidateResponse({ outerwear: '深蓝外套', outerwearCitationId: 'C8' }) }] });
  const firstId = await generateCandidate(h, 'replace-first');
  const first = await h.service.applyCandidate('owner-1', firstId, { base_revision: 0 });
  const secondId = await generateCandidate(h, 'replace-second');
  await assert.rejects(() => h.service.applyCandidate('owner-1', secondId, { base_revision: 0, replace_existing: true }), { code: 'artifact_revision_conflict' });
  await assert.rejects(() => h.service.applyCandidate('owner-1', secondId, { base_revision: 1, replace_existing: 'true' }), { code: 'replacement_mode_invalid' });
  const second = await h.service.applyCandidate('owner-1', secondId, { base_revision: 1, replace_existing: true });
  assert.equal(second.artifact.data.variable.clothing.outerwear, '深蓝外套');
  assert.equal(second.artifact.data.id, first.artifact.data.id);
  assert.equal(first.artifact.data.variable.clothing.outerwear, '灰色外套');
  assert.equal(second.artifact.revision, 2);
  const observations = second.artifact.data.extra.chuanshu.character_state.observations.filter((item) => item.field === 'variable.clothing.outerwear');
  assert.equal(observations.length, 1);
  assert.equal(observations[0].application_status, 'applied');
  assert.ok(observations[0].known_from);
});

test('new profile policies initialize an omitted sexualStatus as metadata', async () => {
  for (const [requestId, profilePolicy] of [['default-profile', undefined], ['explicit-complete', 'complete']]) {
    const h = makeHarness({ providerResponses: [{ content: completeCandidateResponse({ sexualStatus: '' }) }] });
    await h.service.enqueue('owner-1', {
      document_id: 'doc-1', request_id: requestId,
      ...(profilePolicy ? { profile_policy: profilePolicy } : {})
    });
    assert.equal(h.jobsCreated[0].request.parameters.profile_policy, 'complete');
    const result = await h.service.execute({ id: 'job-1', owner_id: 'owner-1', request: h.jobsCreated[0].request });
    const candidate = await h.service.getCandidate('owner-1', result.candidate_ids[0]);
    assert.equal(candidate.data.character.variable.intimacy.sexualStatus, '尚未建立相关记录');
    assert.ok(candidate.data.initial_fields.some((item) => item.field === 'variable.intimacy.sexualStatus'));
  }
});

test('refresh_existing accepts an explicitly empty sexualStatus and retains full-card validation', async () => {
  const h = makeHarness({ providerResponses: [{ content: completeCandidateResponse({ sexualStatus: '' }) }] });
  await h.service.enqueue('owner-1', { document_id: 'doc-1', request_id: 'refresh-empty-status', profile_policy: 'refresh_existing' });
  assert.equal(h.jobsCreated[0].request.parameters.profile_policy, 'refresh_existing');
  const result = await h.service.execute({ id: 'job-1', owner_id: 'owner-1', request: h.jobsCreated[0].request });
  const saved = await h.service.getCandidate('owner-1', result.candidate_ids[0]);
  assert.equal(saved.data.character.variable.intimacy.sexualStatus, '');
  assert.equal(saved.data.character.extra.chuanshu.instance_active, true);
  assert.match(h.calls[0].messages[0].content,/三组角色卡.*只输出/u);
});

test('new-card prompts include only the frozen current path and world instructions while refresh retains scene state and CAS stays private', async () => {
  const story = {
    id: 'story-context-test', document_id: 'doc-1', revision: 7, current_revision_id: 'story-revision-7', current_branch_id: 'branch-1',
    state: {
      generation_epoch: 3, source_binding: { document_revision: 'rev-1' },
      world: {
        prompt: '通用世界补充设定', location: { path: ['末章位置哨兵'] }, scene: 'LATE_SCENE_SENTINEL', time: 'LATE_TIME_SENTINEL',
        memories: ['LATE_MEMORY_SENTINEL'], player: { name: 'LATE_PLAYER_SENTINEL' }, characters: []
      }
    }
  };
  const configureStory = (h) => {
    h.service.stories = { get: async () => structuredClone(story) };
    h.service.cards.listArtifacts = async () => [{
      id: 'artifact-private-sentinel', logical_key: 'late-logical-sentinel', revision: 8, metadata_revision: 2,
      status: 'ready', data: { id: 'character-artifact-sentinel', fixed: { name: '存档角色' } }
    }];
    h.service.autoApplyCandidate = async (_ownerId, candidateId, storyId) => ({ candidate_id: candidateId, status: 'applied', story_revision: 8, story_revision_id: 'story-revision-8', story_id: storyId });
    return h;
  };

  const newHarness = configureStory(makeHarness({ providerResponses: [{ content: completeCandidateResponse({ initialStatus: true }) }] }));
  await newHarness.service.enqueue('owner-1', { document_id: 'doc-1', story_id: story.id, request_id: 'new-card-isolated-context', profile_policy: 'complete' });
  const newRequest = newHarness.jobsCreated.at(-1).request;
  assert.deepEqual(newRequest.parameters.instance_context, { prompt: '通用世界补充设定', initialization_mode: 'new_character_initial_state_v1' });
  assert.equal(newRequest.parameters.story_application_context.artifact_aliases[0].logical_key, 'late-logical-sentinel');
  await newHarness.service.execute({ id: 'new-card-context-job', owner_id: 'owner-1', request: newRequest });
  const newMessages = JSON.stringify(newHarness.calls[0].messages);
  for (const sentinel of ['LATE_SCENE_SENTINEL', 'LATE_TIME_SENTINEL', 'LATE_MEMORY_SENTINEL', 'LATE_PLAYER_SENTINEL', 'late-logical-sentinel', 'artifact-private-sentinel']) {
    assert.equal(newMessages.includes(sentinel), false, `new-card model prompt leaked ${sentinel}`);
  }
  assert.equal(newMessages.includes('story_application_context'), false);
  assert.deepEqual(newRequest.parameters.location_reference,{player_path:['末章位置哨兵']});
  assert.deepEqual(JSON.parse(newHarness.calls[0].messages.at(-1).content).location_reference.player_path,['末章位置哨兵']);
  assert.equal(newMessages.split('末章位置哨兵').length,2);
  assert.ok(newMessages.includes('通用世界补充设定'));
  assert.doesNotMatch(newMessages, /field_evidence|inferred_fields|initial_fields|citation_ids|\[E\d+\]/u);
  assert.equal(newMessages.split('通用世界补充设定').length,2);
  assert.equal(JSON.parse(newHarness.calls[0].messages.at(-1).content).source_ranges[0].text,sourceText);

  const refreshHarness = configureStory(makeHarness({ providerResponses: [{ content: completeCandidateResponse({ authorCompletion: false }) }] }));
  await refreshHarness.service.enqueue('owner-1', { document_id: 'doc-1', story_id: story.id, request_id: 'refresh-keeps-context', profile_policy: 'refresh_existing' });
  const refreshRequest = refreshHarness.jobsCreated.at(-1).request;
  assert.deepEqual(refreshRequest.parameters.instance_context, {
    prompt: '通用世界补充设定', location: { path: ['末章位置哨兵'] }, scene: 'LATE_SCENE_SENTINEL', time: 'LATE_TIME_SENTINEL',
    memories: ['LATE_MEMORY_SENTINEL'], player: { name: 'LATE_PLAYER_SENTINEL' }
  });
  await refreshHarness.service.execute({ id: 'refresh-context-job', owner_id: 'owner-1', request: refreshRequest });
  const refreshMessages = JSON.stringify(refreshHarness.calls[0].messages);
  for (const sentinel of ['LATE_SCENE_SENTINEL', 'LATE_TIME_SENTINEL', 'LATE_MEMORY_SENTINEL', 'LATE_PLAYER_SENTINEL']) assert.ok(refreshMessages.includes(sentinel));
  assert.equal(refreshMessages.includes('late-logical-sentinel'), false);
  assert.equal(refreshMessages.includes('story_application_context'), false);
  assert.equal(refreshMessages.split('末章位置哨兵').length,2);
});

test('complete generation keeps creative profile fields and repairs a missing body', async () => {
  const response = completeCandidateResponse({ initialStatus: true });
  const h = makeHarness({ providerResponses: [{ content: response }] });
  await h.service.enqueue('owner-1', { document_id: 'doc-1', request_id: 'complete-case', profile_policy: 'complete' });
  const result = await h.service.execute({ id: 'complete-job', owner_id: 'owner-1', request: h.jobsCreated.at(-1).request }).catch((error) => assert.fail(JSON.stringify(error.details)));
  assert.match(JSON.stringify(h.calls[0].messages),/年龄按用户点名设定、原文明确整数、合理估计的顺序取单个整数/u);
  const saved = await h.service.getCandidate('owner-1', result.candidate_ids[0]);
  assert.equal(saved.data.character.fixed.body, '身形修长，肩背端正。');
  assert.equal(saved.data.character.variable.socialIdentity, '旅人');
  assert.equal(saved.data.character.variable.intimacy.sexualStatus, '尚未建立相关记录');
  const initialFields = new Set(saved.data.initial_fields.map((item) => item.field));
  assert.equal(Object.hasOwn(saved.data.character.fixed,'firstMessage'),false);
  assert.equal(initialFields.has('fixed.firstMessage'),false);
  for (const field of [
    'temporary.present', 'temporary.behavior', 'temporary.expression', 'temporary.expressionKey',
    'temporary.psychology', 'temporary.pose.upper', 'temporary.pose.lower', 'temporary.effects', 'temporary.scheduleExceptions', 'variable.attitude',
    'variable.relationship.affection', 'variable.relationship.trust', 'variable.relationship.familiarity',
    'variable.intimacy.sexualStatus', 'variable.intimacy.totalCount', 'variable.intimacy.partnerCounts',
    'variable.memories', 'variable.effects', 'variable.sceneActivity', 'variable.development'
  ]) assert.ok(initialFields.has(field), `expected initial metadata for ${field}`);
  assert.equal(saved.data.character.extra.chuanshu.instance_active, true);
  assert.deepEqual(saved.data.omitted_fields, []);
  assert.deepEqual(saved.data.character.temporary.behavior, '等待互动');
  assert.equal(saved.data.character.temporary.expression, '平静');
  assert.equal(saved.data.character.temporary.expressionKey, 'neutral');
  assert.equal(saved.data.character.temporary.psychology, '平常');
  assert.deepEqual(saved.data.character.temporary.pose, { upper: '自然放松', lower: '自然站立' });
  assert.ok(!saved.data.inferred_fields.some((item) => [
    'temporary.behavior', 'temporary.expression', 'temporary.expressionKey', 'temporary.psychology',
    'temporary.pose.upper', 'temporary.pose.lower'
  ].includes(item.field)));
  assert.ok(saved.data.inferred_fields.some((item) => item.field === 'variable.residentLocation'));
  assert.equal(saved.data.character.fixed.age, '22岁');
  assert.equal(saved.data.inferred_fields.some((item) => item.field === 'fixed.age'), false, 'age is a clean scalar value, not a rationale-bearing card claim');
  assert.ok(saved.data.inferred_fields.some((item) => item.field === 'fixed.mbti'
    && item.rationale.startsWith('作者创作补全（非原作事实）') && item.citation_ids.length === 0));
  const applied = await h.service.applyCandidate('owner-1', result.candidate_ids[0], { base_revision: 0 });
  const statusObservation = applied.artifact.data.extra.chuanshu.character_state.observations.find((item) => item.field === 'variable.intimacy.sexualStatus');
  assert.equal(statusObservation.origin, 'initial');
  assert.equal(statusObservation.certainty, 'initial');
  assert.deepEqual(statusObservation.evidence_refs, []);
  assert.equal(statusObservation.known_from, null);
  const countObservation = applied.artifact.data.extra.chuanshu.character_state.observations.find((item) => item.field === 'variable.intimacy.totalCount');
  const partnerCountsObservation = applied.artifact.data.extra.chuanshu.character_state.observations.find((item) => item.field === 'variable.intimacy.partnerCounts');
  assert.equal(countObservation.value, 0);
  assert.equal(countObservation.certainty, 'initial');
  assert.deepEqual(partnerCountsObservation.value, []);
  assert.equal(partnerCountsObservation.certainty, 'initial');

  const original = { content: completeCandidateResponse({ omitBody: true }), model: 'mock-model', finish_reason: 'stop', usage: { input_tokens: 10, output_tokens: 20 } };
  const h2 = makeHarness({ providerResponses: [original, generationRepairResponse([{ candidate_index: 0, fields: {
    'fixed.body': { value: '身形修长，肩背端正。', rationale: '结合旅人身份与原文等待会合的场景作谨慎补全。', source_id: 'S1', quote: '女旅人林遥身着浅色上衣' }
  } }])] });
  await h2.service.enqueue('owner-1', { document_id: 'doc-1', request_id: 'complete-missing', profile_policy: 'complete' });
  const repairedResult = await h2.service.execute({ id: 'incomplete-job', owner_id: 'owner-1', request: h2.jobsCreated.at(-1).request });
  const repairedCandidate = await h2.service.getCandidate('owner-1', repairedResult.candidate_ids[0]);
  assert.equal(repairedCandidate.data.character.fixed.body, '身形修长，肩背端正。');
  assert.equal(h2.calls.length, 2);
});

test('complete generation corrects explicit first-appearance ages per character and persists the exact evidence', async () => {
  const text = '大学毕业后，林遥今年18岁，女旅人林遥身着浅色上衣，耐心地站在城门口等待约好会合的朋友。她先穿着灰色外套，后来披上深蓝外套。沈禾21岁，女旅人沈禾身着浅色上衣，耐心地站在城门口等待约好会合的朋友。她先穿着灰色外套，后来披上深蓝外套。';
  const candidates = ['林遥', '沈禾'].map((name, index) => {
    const item = JSON.parse(completeCandidateResponse({ initialStatus: true })).candidates[0];
    item.logical_key = `character:${index}`;
    item.character.fixed.name = name;
    item.character.fixed.age = index === 0 ? '35岁' : '18岁'; // deliberately swapped model ages
    item.citations.find((citation) => citation.id === 'C1').quote = name;
    item.citations.find((citation) => citation.id === 'C3').quote = `女旅人${name}身着浅色上衣，耐心地站在城门口等待约好会合的朋友。`;
    return item;
  });
  const range = { ...sourceRange, text, end: sourceRange.start + Array.from(text).length, char_count: Array.from(text).length };
  const h = makeHarness({ scopeRanges: [range], providerResponses: [{ content: JSON.stringify({ candidates }) }] });
  await h.service.enqueue('owner-1', { document_id: 'doc-1', request_id: 'two-explicit-ages', profile_policy: 'complete' });
  const result = await h.service.execute({ id: 'two-age-job', owner_id: 'owner-1', request: h.jobsCreated.at(-1).request });
  assert.equal(result.candidate_ids.length, 2);
  const saved = await Promise.all(result.candidate_ids.map((id) => h.service.getCandidate('owner-1', id)));
  const byName = new Map(saved.map((candidate) => [candidate.data.character.fixed.name, candidate.data]));
  assert.equal(byName.get('林遥').character.fixed.age, '18岁');
  assert.equal(byName.get('沈禾').character.fixed.age, '21岁');
  for (const [name, value] of [['林遥', '18岁'], ['沈禾', '21岁']]) {
    const data = byName.get(name);
    const ageClaim = data.field_evidence.find((claim) => claim.field === 'fixed.age');
    assert.ok(ageClaim);
    const ageCitation = data.citations.find((citation) => ageClaim.citation_ids.includes(citation.id));
    assert.ok(ageCitation.quote.includes(name));
    assert.ok(ageCitation.quote.includes(value.replace('岁', '')));
    assert.equal(ageCitation.end - ageCitation.start, Array.from(ageCitation.quote).length);
  }
});

test('a name-bound per-run age setting overrides the source age and stays outside evidence metadata', async () => {
  const text = '林遥今年18岁，女旅人林遥身着浅色上衣，耐心地站在城门口等待约好会合的朋友。她先穿着灰色外套。';
  const candidate = JSON.parse(completeCandidateResponse({ initialStatus: true })).candidates[0];
  candidate.character.fixed.age = '22岁';
  const range = { ...sourceRange, text, end: sourceRange.start + Array.from(text).length, char_count: Array.from(text).length };
  const h = makeHarness({ scopeRanges: [range], providerResponses: [{ content: JSON.stringify({ candidates: [candidate] }) }] });
  await h.service.enqueue('owner-1', {
    document_id: 'doc-1', request_id: 'name-bound-age-setting', profile_policy: 'complete',
    target_names: ['林遥'], local_prompt: '林遥年龄设为30岁。'
  });
  const request = h.jobsCreated.at(-1).request;
  const result = await h.service.execute({ id: 'name-bound-age-setting-job', owner_id: 'owner-1', request });
  const saved = await h.service.getCandidate('owner-1', result.candidate_ids[0]);
  assert.equal(saved.data.character.fixed.age, '30岁');
  assert.equal(saved.data.inferred_fields.some((item) => item.field === 'fixed.age'), false);
  assert.equal(saved.data.field_evidence.some((item) => item.field === 'fixed.age'), false, 'an author setting is not mislabeled as a source fact');
  assert.match(JSON.stringify(h.calls[0].messages), /林遥年龄设为30岁/u);
});

test('complete generation repairs vague ages to one exact integer without polluting card provenance', async () => {
  const candidate = JSON.parse(completeCandidateResponse({ initialStatus: true })).candidates[0];
  candidate.character.fixed.age = '中年';
  candidate.inferred_fields = candidate.inferred_fields.filter((item) => item.field !== 'fixed.age');
  candidate.field_evidence = candidate.field_evidence.filter((item) => item.field !== 'fixed.age');
  const original = { content: JSON.stringify({ candidates: [candidate] }), model: 'mock-model', finish_reason: 'stop' };
  const h = makeHarness({ providerResponses: [original, generationRepairResponse([{ candidate_index: 0, fields: {
    'fixed.age': { value: '28岁', rationale: '年龄推定说明不得进入角色资料或来源元数据。' }
  } }])] });
  await h.service.enqueue('owner-1', { document_id: 'doc-1', request_id: 'vague-age-repair', profile_policy: 'complete', local_prompt: '请让人物描述简洁，不要重复剧情。' });
  const request = h.jobsCreated.at(-1).request;
  assert.equal(request.parameters.local_prompt, '请让人物描述简洁，不要重复剧情。');
  const result = await h.service.execute({ id: 'vague-age-job', owner_id: 'owner-1', request });
  const saved = await h.service.getCandidate('owner-1', result.candidate_ids[0]);
  assert.equal(saved.data.character.fixed.age, '28岁');
  assert.equal(saved.data.inferred_fields.some((item) => item.field === 'fixed.age'), false);
  assert.equal(saved.data.field_evidence.some((item) => item.field === 'fixed.age'), false);
  assert.equal(h.calls.length, 2);
  assert.match(JSON.stringify(h.calls[0].messages), /请让人物描述简洁，不要重复剧情/u);
  assert.match(JSON.stringify(h.calls[1].messages), /请让人物描述简洁，不要重复剧情/u, 'repair receives the same frozen one-time requirement');
});

test('complete generation never persists a candidate when age repair is still vague', async () => {
  const candidate = JSON.parse(completeCandidateResponse({ initialStatus: true })).candidates[0];
  candidate.character.fixed.age = '';
  candidate.inferred_fields = candidate.inferred_fields.filter((item) => item.field !== 'fixed.age');
  candidate.field_evidence = candidate.field_evidence.filter((item) => item.field !== 'fixed.age');
  const original = { content: JSON.stringify({ candidates: [candidate] }), model: 'mock-model', finish_reason: 'stop' };
  const h = makeHarness({ providerResponses: [original, generationRepairResponse([{ candidate_index: 0, fields: {
    'fixed.age': { value: '约28岁', rationale: '不能保留模糊表达。' }
  } }])] });
  await h.service.enqueue('owner-1', { document_id: 'doc-1', request_id: 'still-vague-age', profile_policy: 'complete' });
  await assert.rejects(
    () => h.service.execute({ id: 'still-vague-age-job', owner_id: 'owner-1', request: h.jobsCreated.at(-1).request }),
    (error) => error.code === 'generation_failed'
      && error.details.diagnostics.some((item) => item.field_path === 'fixed.age' || item.issues?.some((issue) => issue.path === 'fixed.age'))
  );
  assert.equal(h.db.candidates.size, 0);
  assert.equal(h.calls.length, 2);
});

test('generation rejects oversized per-run supplemental requirements before enqueue', async () => {
  const h = makeHarness();
  await assert.rejects(
    () => h.service.enqueue('owner-1', { document_id: 'doc-1', request_id: 'oversized-local-prompt', local_prompt: '补'.repeat(4001) }),
    { code: 'generation_local_prompt_too_long' }
  );
  assert.equal(h.jobsCreated.length, 0);
  assert.equal(h.calls.length, 0);
});

test('new generation resets later intimacy increments while rejecting unsupported initial fields', async () => {
  for (const mutation of [
    (candidate) => { candidate.character.variable.intimacy.totalCount = 12; },
    (candidate) => { candidate.character.variable.intimacy.partnerCounts = [{ name: '阿青', count: 5 }]; }
  ]) {
    const response = JSON.parse(completeCandidateResponse({ initialStatus: true }));
    mutation(response.candidates[0]);
    const h = makeHarness({ providerResponses: [{ content: JSON.stringify(response) }] });
    await h.service.enqueue('owner-1', { document_id: 'doc-1', request_id: `initial-state-${h.jobsCreated.length}`, profile_policy: 'complete' });
    const result = await h.service.execute({ id: `initial-state-job-${h.jobsCreated.length}`, owner_id: 'owner-1', request: h.jobsCreated.at(-1).request });
    const saved = await h.service.getCandidate('owner-1', result.candidate_ids[0]);
    assert.equal(saved.data.character.variable.intimacy.totalCount, 0);
    assert.deepEqual(saved.data.character.variable.intimacy.partnerCounts, []);
    assert.ok(saved.data.initial_fields.some((item) => item.field === 'variable.intimacy.totalCount'));
    assert.ok(saved.data.initial_fields.some((item) => item.field === 'variable.intimacy.partnerCounts'));
  }

  const response = JSON.parse(completeCandidateResponse({ initialStatus: true }));
  response.candidates[0].initial_fields.push({ field: 'variable.intimacy.affection', rationale: '不支持的初始字段。' });
  const h = makeHarness({ providerResponses: [{ content: JSON.stringify(response) }] });
  await h.service.enqueue('owner-1', { document_id: 'doc-1', request_id: 'initial-state-invalid', profile_policy: 'complete' });
  await assert.rejects(
    h.service.execute({ id: 'initial-state-invalid-job', owner_id: 'owner-1', request: h.jobsCreated.at(-1).request }),
    (error) => error.status === 422 && error.details?.diagnostics?.some((item) => item.code === 'generation_initial_field_invalid')
  );
});

test('complete normalized initial metadata is accepted and idempotently reprocessed from the saved response', async () => {
  const controlledInitialFields = [
    'fixed.firstMessage', 'temporary.present', 'temporary.behavior', 'temporary.expression', 'temporary.expressionKey',
    'temporary.psychology', 'temporary.pose.upper', 'temporary.pose.lower', 'temporary.effects', 'temporary.scheduleExceptions',
    'variable.attitude', 'variable.relationship.affection', 'variable.relationship.trust', 'variable.relationship.familiarity',
    'variable.intimacy.sexualStatus', 'variable.intimacy.totalCount', 'variable.intimacy.partnerCounts',
    'variable.memories', 'variable.effects', 'variable.sceneActivity', 'variable.development'
  ];
  const fixture = JSON.parse(completeCandidateResponse({ initialStatus: true }));
  fixture.candidates[0].initial_fields = controlledInitialFields.map((field) => ({
    field, rationale: '这是新角色实例的受控初始字段，不表示原作事实。'
  }));
  const h = makeHarness({ providerResponses: [{ content: JSON.stringify(fixture) }] });
  await h.service.enqueue('owner-1', { document_id: 'doc-1', request_id: 'initial-fields-replay', profile_policy: 'complete' });
  const job = { id: 'initial-fields-replay-job', owner_id: 'owner-1', request: h.jobsCreated.at(-1).request };
  const firstResult = await h.service.execute(job);
  const first = await h.service.getCandidate('owner-1', firstResult.candidate_ids[0]);
  assert.deepEqual(first.data.initial_fields.map((item) => item.field), controlledInitialFields.filter(field=>field!=='fixed.firstMessage'));
  assert.equal(first.data.character.temporary.behavior, '等待互动');
  assert.equal(first.data.character.temporary.psychology, '平常');
  assert.equal(h.calls.length, 1);

  h.db.candidates.clear();
  const replay = await h.service.execute(job);
  const second = await h.service.getCandidate('owner-1', replay.candidate_ids[0]);
  assert.deepEqual(second.data.initial_fields, first.data.initial_fields);
  const firstCharacter = structuredClone(first.data.character);
  const secondCharacter = structuredClone(second.data.character);
  delete firstCharacter.id;
  delete secondCharacter.id;
  assert.deepEqual(secondCharacter, firstCharacter);
  assert.deepEqual(second.data.field_evidence, first.data.field_evidence);
  assert.equal(h.calls.length, 1, 'reprocessing uses the saved provider response rather than making another request');

  const oversized = JSON.parse(completeCandidateResponse({ initialStatus: true }));
  oversized.candidates[0].initial_fields = Array.from({ length: controlledInitialFields.length + 9 }, (_, index) => ({
    field: controlledInitialFields[index % controlledInitialFields.length], rationale: '超过有限上限的重复初始字段。'
  }));
  const oversizedHarness = makeHarness({ providerResponses: [{ content: JSON.stringify(oversized) }] });
  await oversizedHarness.service.enqueue('owner-1', { document_id: 'doc-1', request_id: 'initial-fields-over-limit', profile_policy: 'complete' });
  await assert.rejects(
    oversizedHarness.service.execute({ id: 'initial-fields-over-limit-job', owner_id: 'owner-1', request: oversizedHarness.jobsCreated.at(-1).request }),
    (error) => error.code === 'generation_failed'
      && error.details.diagnostics.some((item) => item.code === 'generation_initial_field_invalid')
  );
});

test('new cards start before later injury, death, romance and growth while refresh retains current story state and locks', async () => {
  const lateText = '后文林遥重伤昏迷，最终死亡。她与陆珩相恋并有亲密经历，累计12次；共同经历让她成长。临终时她倒地，露出怨恨神情并发誓复仇。';
  const lateRange = {
    ...sourceRange, chapter_id: 'chapter-2', chapter_index: 1, chapter_title: '后续结局', start: 0,
    end: Array.from(lateText).length, text: lateText, char_count: Array.from(lateText).length
  };
  const response = JSON.parse(completeCandidateResponse({ sexualStatus: '与陆珩发生过亲密关系' }));
  const raw = response.candidates[0];
  raw.citations.push(
    { id: 'C10', source_id: 'S2', quote: '林遥重伤昏迷' },
    { id: 'C11', source_id: 'S2', quote: '最终死亡' },
    { id: 'C12', source_id: 'S2', quote: '与陆珩相恋' },
    { id: 'C13', source_id: 'S2', quote: '有亲密经历，累计12次' },
    { id: 'C14', source_id: 'S2', quote: '共同经历让她成长' },
    { id: 'C15', source_id: 'S2', quote: '临终时她倒地' },
    { id: 'C16', source_id: 'S2', quote: '露出怨恨神情' },
    { id: 'C17', source_id: 'S2', quote: '发誓复仇' }
  );
  Object.assign(raw.character.temporary, {
    present: false, behavior: '临终倒地', expression: '怨恨', expressionKey: 'angry', psychology: '发誓复仇',
    pose: { upper: '倒在地上', lower: '蜷缩侧卧' }, effects: ['重伤'], scheduleExceptions: ['养伤休假']
  });
  raw.character.fixed.firstMessage = '我爱你';
  Object.assign(raw.character.variable, {
    attitude: '深爱陆珩', relationship: { affection: 95, trust: 100, familiarity: 100 },
    intimacy: { sexualStatus: '与陆珩发生过亲密关系', totalCount: 12, partnerCounts: [{ name: '陆珩', count: 12 }] },
    memories: [{ id: 'late-memory', text: '共同经历' }], effects: ['后续伤势'],
    sceneActivity: '留下遗言', development: [{ id: 'late-growth', text: '共同经历后成长' }]
  });
  const lateEvidence = [
    ['fixed.firstMessage', 'C12'], ['temporary.effects', 'C10'], ['temporary.scheduleExceptions', 'C10'],
    ['variable.attitude', 'C12'], ['variable.relationship.affection', 'C12'], ['variable.relationship.trust', 'C12'],
    ['variable.relationship.familiarity', 'C12'], ['variable.intimacy.sexualStatus', 'C13'],
    ['variable.intimacy.totalCount', 'C13'], ['variable.intimacy.partnerCounts', 'C13'],
    ['variable.memories', 'C14'], ['variable.effects', 'C10'], ['variable.sceneActivity', 'C11'],
    ['variable.development', 'C14'], ['temporary.behavior', 'C15'], ['temporary.expression', 'C16'],
    ['temporary.expressionKey', 'C16'], ['temporary.psychology', 'C17'], ['temporary.pose.upper', 'C15'],
    ['temporary.pose.lower', 'C15']
  ];
  for (const [field, citationId] of lateEvidence) {
    raw.field_evidence = raw.field_evidence.filter((claim) => claim.field !== field);
    raw.field_evidence.push({ field, citation_ids: [citationId] });
  }
  const providerResponse = { content: JSON.stringify(response) };
  const refreshResponse = structuredClone(response);
  for (const claim of refreshResponse.candidates[0].inferred_fields) {
    if (!claim.rationale.startsWith('作者创作补全（非原作事实）')) continue;
    claim.rationale = '根据首次出场原文谨慎推定。';
    claim.citation_ids = ['C3'];
  }

  const newHarness = makeHarness({ scopeRanges: [sourceRange, lateRange], providerResponses: [providerResponse] });
  await newHarness.service.enqueue('owner-1', { document_id: 'doc-1', request_id: 'new-initial-state', profile_policy: 'complete', mode: 'combined', selected_chapter_indices: [0, 1] });
  const newResult = await newHarness.service.execute({ id: 'new-initial-state-job', owner_id: 'owner-1', request: newHarness.jobsCreated.at(-1).request });
  const newCard = (await newHarness.service.getCandidate('owner-1', newResult.candidate_ids[0])).data.character;
  assert.equal(Object.hasOwn(newCard.fixed,'firstMessage'),false);
  assert.equal(newCard.temporary.present, true);
  assert.equal(newCard.temporary.behavior, '等待互动');
  assert.equal(newCard.temporary.expression, '平静');
  assert.equal(newCard.temporary.expressionKey, 'neutral');
  assert.equal(newCard.temporary.psychology, '平常');
  assert.deepEqual(newCard.temporary.pose, { upper: '自然放松', lower: '自然站立' });
  assert.deepEqual(newCard.temporary.effects, []);
  assert.deepEqual(newCard.temporary.scheduleExceptions, []);
  assert.equal(newCard.variable.attitude, '中立');
  assert.deepEqual(newCard.variable.relationship, { affection: 0, trust: 0, familiarity: 0 });
  assert.deepEqual(newCard.variable.intimacy, { sexualStatus: '与陆珩发生过亲密关系', totalCount: 12, partnerCounts: [{ name: '陆珩', count: 12 }] });
  assert.deepEqual(newCard.variable.memories, []);
  assert.deepEqual(newCard.variable.effects, []);
  assert.equal(newCard.variable.sceneActivity, '');
  assert.deepEqual(newCard.variable.development, []);

  const refreshHarness = makeHarness({ scopeRanges: [sourceRange, lateRange], providerResponses: [{ ...providerResponse, content: JSON.stringify(refreshResponse) }] });
  await refreshHarness.service.enqueue('owner-1', { document_id: 'doc-1', request_id: 'refresh-current-state', profile_policy: 'refresh_existing', mode: 'combined', selected_chapter_indices: [0, 1] });
  const refreshResult = await refreshHarness.service.execute({ id: 'refresh-current-state-job', owner_id: 'owner-1', request: refreshHarness.jobsCreated.at(-1).request }).catch((error) => assert.fail(JSON.stringify(error.details)));
  const refreshPayload = JSON.parse(refreshHarness.calls[0].messages[1].content);
  assert.equal(refreshPayload.generation_contract.id, 'existing_character_refresh_v1');
  const refreshCard = (await refreshHarness.service.getCandidate('owner-1', refreshResult.candidate_ids[0])).data.character;
  assert.equal(refreshCard.temporary.present, false);
  assert.equal(refreshCard.temporary.behavior, '临终倒地');
  assert.equal(refreshCard.temporary.expression, '怨恨');
  assert.equal(refreshCard.temporary.psychology, '发誓复仇');
  assert.deepEqual(refreshCard.temporary.pose, { upper: '倒在地上', lower: '蜷缩侧卧' });
  assert.deepEqual(refreshCard.variable.relationship, { affection: 95, trust: 100, familiarity: 100 });
  assert.deepEqual(refreshCard.variable.intimacy, { sexualStatus: '与陆珩发生过亲密关系', totalCount: 12, partnerCounts: [{ name: '陆珩', count: 12 }] });
  assert.deepEqual(refreshCard.variable.development, [{ id: 'late-growth', text: '共同经历后成长' }]);

  const currentBehavior = '现有故事中正在疗伤';
  const currentOuterwear = '当前保存的外套';
  const existing = {
    id: 'stable-lin-yao', fixed: { name: '林遥', role: '用户锁定身份' },
    temporary: { present: false, behavior: currentBehavior, effects: ['当前伤势'] },
    variable: {
      attitude: '对玩家的当前态度', relationship: { affection: 21, trust: 34, familiarity: 13 },
      intimacy: { sexualStatus: '故事存档状态', totalCount: 3, partnerCounts: [{ name: '玩家', count: 3 }] },
      clothing: { outerwear: currentOuterwear }, memories: [{ id: 'saved-memory', text: '存档记忆' }],
      development: [{ id: 'saved-development', text: '存档成长' }], sceneActivity: '存档中的活动'
    },
    extra: { chuanshu: {
      field_locks: { 'fixed.role': { locked: true, origin: 'user' } },
      character_state: { observations: [
        { id: 'runtime-behavior', field: 'temporary.behavior', value: currentBehavior, origin: 'turn' },
        { id: 'runtime-effects', field: 'temporary.effects', value: ['当前伤势'], origin: 'turn' },
        { id: 'runtime-outerwear', field: 'variable.clothing.outerwear', value: currentOuterwear, origin: 'turn' },
        { id: 'runtime-attitude', field: 'variable.attitude', value: '对玩家的当前态度', origin: 'turn' },
        { id: 'runtime-activity', field: 'variable.sceneActivity', value: '存档中的活动', origin: 'turn' }
      ] }
    } }
  };
  const refreshed = refreshStoryCharacter(existing, refreshCard, { branchId: 'branch-current' });
  assert.equal(refreshed.fixed.role, '用户锁定身份');
  assert.equal(refreshed.temporary.present, false);
  assert.equal(refreshed.temporary.behavior, currentBehavior);
  assert.deepEqual(refreshed.temporary.effects, ['当前伤势']);
  assert.deepEqual(refreshed.variable.relationship, existing.variable.relationship);
  assert.deepEqual(refreshed.variable.intimacy, existing.variable.intimacy);
  assert.equal(refreshed.variable.clothing.outerwear, currentOuterwear);
  assert.equal(refreshed.variable.attitude, existing.variable.attitude);
  assert.equal(refreshed.variable.sceneActivity, existing.variable.sceneActivity);
  assert.ok(refreshed.variable.memories.some((item) => item.id === 'saved-memory'));
  assert.ok(refreshed.variable.development.some((item) => item.id === 'saved-development'));
  assert.equal(refreshed.extra.chuanshu.field_locks['fixed.role'].locked, true);
});

test('complete generation batches exact missing fields into one repair and preserves the first provider response', async () => {
  const first = JSON.parse(completeCandidateResponse({ omitFields: ['fixed.body'], initialStatus: true })).candidates[0];
  first.citations.push({ id: 'R1_1', source_id: 'S1', quote: '女旅人林遥身着浅色上衣' });
  const second = JSON.parse(completeCandidateResponse({ omitFields: ['fixed.appearance'], initialStatus: true })).candidates[0];
  second.logical_key = 'character:chen-yin';
  second.character.fixed.name='陈音';
  second.citations.find((citation)=>citation.id==='C1').quote='陈音';
  const original = { content: JSON.stringify({ candidates: [first, second] }), model: 'mock-model', finish_reason: 'stop', attempt_id: 'base-attempt-1', usage: { input_tokens: 11, output_tokens: 22 } };
  const repair = generationRepairResponse([
    { candidate_index: 0, fields: { 'fixed.body': { value: '身形修长，肩背端正。', rationale: '结合身份与等候场景谨慎补全。', source_id: 'S1', quote: '女旅人林遥身着浅色上衣' } } },
    { candidate_index: 1, fields: { 'fixed.appearance': { value: '眉眼清秀，神情温和。', rationale: '结合身份与等候场景谨慎补全。', source_id: 'S1', quote: '女旅人林遥身着浅色上衣' } } }
  ]);
  repair.attempt_id = 'repair-attempt-1';
  const repairSourceText=sourceText+'陈音也在城门。';
  const h = makeHarness({ providerResponses: [original, repair],scopeRanges:[{...sourceRange,text:repairSourceText,end:sourceRange.start+Array.from(repairSourceText).length,char_count:Array.from(repairSourceText).length}] });
  await h.service.enqueue('owner-1', { document_id: 'doc-1', request_id: 'bounded-repair', profile_policy: 'complete' });
  const result = await h.service.execute({ id: 'job-1', owner_id: 'owner-1', request: h.jobsCreated.at(-1).request });

  assert.equal(result.status, 'ready');
  assert.equal(result.candidate_ids.length, 2);
  assert.equal(h.calls.length, 2);
  const repairPayload = JSON.parse(h.calls[1].messages[1].content);
  assert.deepEqual(repairPayload.candidates.map((item) => ({ candidate_index: item.candidate_index, missing_fields: item.missing_fields })), [
    { candidate_index: 0, missing_fields: ['fixed.body'] },
    { candidate_index: 1, missing_fields: ['fixed.appearance'] }
  ]);
  assert.deepEqual(Object.keys(repairPayload.candidates[0]).sort(), ['candidate_index', 'identity', 'missing_fields']);
  assert.deepEqual(Object.keys(repairPayload.candidates[0].identity).sort(), ['gender', 'name', 'role']);
  assert.equal(JSON.stringify(repairPayload.candidates).includes('field_evidence'), false);
  assert.equal(repairPayload.generation_contract.id, 'new_character_initial_state_v1');
  assert.equal(JSON.stringify(repairPayload).includes('never-persist-this-key'), false);

  const row = h.db.responseBatches.get('job-1:0');
  assert.equal(row.result_json, JSON.stringify(original));
  assert.deepEqual(JSON.parse(row.repair_request_json).messages[0].prompt_key, 'generation_repair');
  assert.equal(JSON.parse(row.repair_result_json).content, repair.content);
  assert.equal(row.repair_status, 'result_saved');
  const repaired = await h.service.getCandidate('owner-1', result.candidate_ids[0]);
  assert.equal(repaired.data.character.fixed.body, '身形修长，肩背端正。');
  const bodyInference = repaired.data.inferred_fields.find((item) => item.field === 'fixed.body');
  assert.ok(bodyInference?.rationale.includes('谨慎补全'));
  assert.deepEqual(bodyInference.citation_ids, ['R1_1_2']);
  assert.equal(new Set(repaired.data.citations.map((item) => item.id)).size, repaired.data.citations.length);
  assert.equal(repaired.data.attempt_id, 'base-attempt-1');
  assert.equal(repaired.data.repair_attempt_id, 'repair-attempt-1');
  assert.deepEqual(repaired.data.repair_usage, repair.usage);
});

test('complete repair accepts explicitly labeled non-age author completion without fabricated citations', async () => {
  const original = { content: completeCandidateResponse({ omitFields: ['fixed.mbti'], initialStatus: true }), model: 'mock-model', finish_reason: 'stop' };
  const repair = generationRepairResponse([{ candidate_index: 0, fields: {
    'fixed.mbti': { value: 'ISFJ', rationale: '作者创作补全（非原作事实）；用于形成可用的角色性格画像。' }
  } }]);
  const h = makeHarness({ providerResponses: [original, repair] });
  await h.service.enqueue('owner-1', { document_id: 'doc-1', request_id: 'repair-author-completion', profile_policy: 'complete' });
  const result = await h.service.execute({ id: 'repair-author-completion-job', owner_id: 'owner-1', request: h.jobsCreated.at(-1).request });
  const saved = await h.service.getCandidate('owner-1', result.candidate_ids[0]);
  const claim = saved.data.inferred_fields.find((item) => item.field === 'fixed.mbti');
  assert.equal(saved.data.character.fixed.mbti, 'ISFJ');
  assert.ok(claim?.rationale.includes('作者创作补全（非原作事实）'));
  assert.deepEqual(claim.citation_ids, []);
  assert.equal(h.calls.length, 2);
});

test('saved repair response is replayed locally after interruption before candidate persistence', async () => {
  const original = { content: completeCandidateResponse({ omitBody: true, initialStatus: true }), model: 'mock-model', finish_reason: 'stop', usage: { input_tokens: 10, output_tokens: 20 } };
  const repair = generationRepairResponse([{ candidate_index: 0, fields: {
    'fixed.body': { value: '身形修长，肩背端正。', rationale: '结合旅人身份谨慎补全。', source_id: 'S1', quote: '女旅人林遥身着浅色上衣' }
  } }]);
  const h = makeHarness({ providerResponses: [original, repair] });
  await h.service.enqueue('owner-1', { document_id: 'doc-1', request_id: 'repair-local-replay', profile_policy: 'complete' });
  const request = h.jobsCreated.at(-1).request;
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
  assert.equal(h.db.responseBatches.get('job-1:0').result_json, JSON.stringify(original));
  assert.equal(h.db.responseBatches.get('job-1:0').repair_result_json, JSON.stringify(repair));
  assert.equal(h.db.candidates.size, 0);

  const result = await h.service.execute({ id: 'job-1', owner_id: 'owner-1', request });
  assert.equal(result.status, 'ready');
  assert.equal(h.calls.length, 2);
  assert.equal(h.db.candidates.size, 1);
});

test('failed repair is not requested twice and its incomplete candidate is never stored', async () => {
  const original = { content: completeCandidateResponse({ omitBody: true, initialStatus: true }), model: 'mock-model', finish_reason: 'stop', usage: { input_tokens: 10, output_tokens: 20 } };
  const repair = generationRepairResponse([{ candidate_index: 0, fields: {
    'fixed.body': { value: '', rationale: '原文不足，仍给出空值。', source_id: 'S1', quote: '女旅人林遥身着浅色上衣' }
  } }]);
  const h = makeHarness({ providerResponses: [original, repair] });
  await h.service.enqueue('owner-1', { document_id: 'doc-1', request_id: 'repair-stays-incomplete', profile_policy: 'complete' });
  const request = h.jobsCreated.at(-1).request;
  const rejectIncomplete = () => h.service.execute({ id: 'job-1', owner_id: 'owner-1', request });
  await assert.rejects(rejectIncomplete, (error) => {
    assert.equal(error.code, 'generation_failed');
    assert.equal(error.details.diagnostics[0].code, 'generation_card_incomplete');
    assert.deepEqual(error.details.diagnostics[0].issues, [{ path: 'fixed.body', code: 'missing' }]);
    return true;
  });
  assert.equal(h.db.candidates.size, 0);
  assert.equal(h.db.responseBatches.get('job-1:0').result_json, JSON.stringify(original));
  assert.equal(h.db.responseBatches.get('job-1:0').repair_status, 'failed');
  await assert.rejects(rejectIncomplete, { code: 'generation_failed' });
  assert.equal(h.calls.length, 2);
  assert.equal(h.db.candidates.size, 0);
});

test('same-job unknown repair is not resent, while acknowledged retry starts one new repair from the saved original response', async () => {
  const original = { content: completeCandidateResponse({ omitBody: true, initialStatus: true }), model: 'mock-model', finish_reason: 'stop', usage: { input_tokens: 10, output_tokens: 20 } };
  const unknown = new Error('upstream outcome unknown'); unknown.code = 'provider_result_unknown';
  const retryRepair = generationRepairResponse([{ candidate_index: 0, fields: {
    'fixed.body': { value: '身形修长，肩背端正。', rationale: '结合旅人身份谨慎补全。', source_id: 'S1', quote: '女旅人林遥身着浅色上衣' }
  } }]);
  const h = makeHarness({ providerResponses: [original, unknown, retryRepair] });
  await h.service.enqueue('owner-1', { document_id: 'doc-1', request_id: 'unknown-repair', profile_policy: 'complete' });
  const request = h.jobsCreated.at(-1).request;
  await assert.rejects(() => h.service.execute({ id: 'job-1', owner_id: 'owner-1', request }), { code: 'provider_result_unknown' });
  assert.equal(h.db.responseBatches.get('job-1:0').status, 'result_saved');
  assert.equal(h.db.responseBatches.get('job-1:0').repair_status, 'requesting');
  assert.equal(h.db.responseBatches.get('job-1:0').result_json, JSON.stringify(original));
  await assert.rejects(() => h.service.execute({ id: 'job-1', owner_id: 'owner-1', request }), { code: 'provider_result_unknown' });
  assert.equal(h.calls.length, 2);

  const retryRequest = { ...request, retry_of: 'job-1', explicit_retry: true };
  const retried = await h.service.execute({ id: 'job-2', owner_id: 'owner-1', request: retryRequest });
  assert.equal(retried.status, 'ready');
  assert.equal(h.calls.length, 3);
  const retryRow = h.db.responseBatches.get('job-2:0');
  assert.equal(retryRow.result_json, JSON.stringify(original));
  assert.equal(retryRow.repair_status, 'result_saved');
  assert.equal(h.db.responseBatches.get('job-1:0').repair_status, 'requesting');
});

test('acknowledged retry clears a failed parent repair and gets one new repair without changing the original response', async () => {
  const original = { content: completeCandidateResponse({ omitBody: true, initialStatus: true }), model: 'mock-model', finish_reason: 'stop', usage: { input_tokens: 10, output_tokens: 20 } };
  const failedRepair = new Error('repair provider rejected request'); failedRepair.code = 'provider_request_failed';
  const retryRepair = generationRepairResponse([{ candidate_index: 0, fields: {
    'fixed.body': { value: '身形修长，肩背端正。', rationale: '结合旅人身份谨慎补全。', source_id: 'S1', quote: '女旅人林遥身着浅色上衣' }
  } }]);
  const h = makeHarness({ providerResponses: [original, failedRepair, retryRepair] });
  await h.service.enqueue('owner-1', { document_id: 'doc-1', request_id: 'failed-repair-retry', profile_policy: 'complete' });
  const request = h.jobsCreated.at(-1).request;
  await assert.rejects(() => h.service.execute({ id: 'job-1', owner_id: 'owner-1', request }), { code: 'provider_request_failed' });
  assert.equal(h.db.responseBatches.get('job-1:0').repair_status, 'failed');
  assert.equal(h.db.responseBatches.get('job-1:0').result_json, JSON.stringify(original));

  const retried = await h.service.execute({ id: 'job-2', owner_id: 'owner-1', request: { ...request, retry_of: 'job-1', explicit_retry: true } });
  assert.equal(retried.status, 'ready');
  assert.equal(h.calls.length, 3);
  const retryRow = h.db.responseBatches.get('job-2:0');
  assert.equal(retryRow.result_json, JSON.stringify(original));
  assert.equal(retryRow.repair_status, 'result_saved');
  assert.equal(h.db.responseBatches.get('job-1:0').repair_status, 'failed');
});

test('acknowledged retry replaces a saved but invalid repair response with one new repair', async () => {
  const original = { content: completeCandidateResponse({ omitBody: true, initialStatus: true }), model: 'mock-model', finish_reason: 'stop', usage: { input_tokens: 10, output_tokens: 20 } };
  const invalidRepair = generationRepairResponse([{ candidate_index: 0, fields: {
    'fixed.body': { value: '', rationale: '原文不足，仍给出空值。', source_id: 'S1', quote: '女旅人林遥身着浅色上衣' }
  } }]);
  const retryRepair = generationRepairResponse([{ candidate_index: 0, fields: {
    'fixed.body': { value: '身形修长，肩背端正。', rationale: '结合旅人身份谨慎补全。', source_id: 'S1', quote: '女旅人林遥身着浅色上衣' }
  } }]);
  const h = makeHarness({ providerResponses: [original, invalidRepair, retryRepair] });
  await h.service.enqueue('owner-1', { document_id: 'doc-1', request_id: 'invalid-repair-retry', profile_policy: 'complete' });
  const request = h.jobsCreated.at(-1).request;
  await assert.rejects(() => h.service.execute({ id: 'job-1', owner_id: 'owner-1', request }), { code: 'generation_failed' });
  assert.equal(h.db.responseBatches.get('job-1:0').repair_status, 'failed');
  assert.equal(h.db.responseBatches.get('job-1:0').repair_result_json, JSON.stringify(invalidRepair));

  const retried = await h.service.execute({ id: 'job-2', owner_id: 'owner-1', request: { ...request, retry_of: 'job-1', explicit_retry: true } });
  assert.equal(retried.status, 'ready');
  assert.equal(h.calls.length, 3);
  const retryRow = h.db.responseBatches.get('job-2:0');
  assert.equal(retryRow.result_json, JSON.stringify(original));
  assert.equal(retryRow.repair_result_json, JSON.stringify(retryRepair));
  assert.equal(h.db.responseBatches.get('job-1:0').repair_result_json, JSON.stringify(invalidRepair));
});

test('original generation request is saved as requesting before provider call and same job does not resend unknown work', async () => {
  const unknown = new Error('upstream outcome unknown'); unknown.code = 'provider_result_unknown';
  const h = makeHarness({ providerResponses: [unknown] });
  await h.service.enqueue('owner-1', { document_id: 'doc-1', request_id: 'unknown-original', profile_policy: 'complete' });
  const request = h.jobsCreated.at(-1).request;
  await assert.rejects(() => h.service.execute({ id: 'job-1', owner_id: 'owner-1', request }), { code: 'provider_result_unknown' });
  assert.equal(h.db.responseBatches.get('job-1:0').status, 'requesting');
  assert.equal(h.db.responseBatches.get('job-1:0').result_json, null);
  await assert.rejects(() => h.service.execute({ id: 'job-1', owner_id: 'owner-1', request }), { code: 'provider_result_unknown' });
  assert.equal(h.calls.length, 1);
});

test('generation enqueue and execute preserve prompt_snapshot and pass it to provider', async () => {
  const snapshot = {
    revision: 3,
    protocol_version: 'story_assistant_tools_v5',
    templates: {
      character_generation: { value: '测试快照模板：{{candidateLimit}}' }
    }
  };
  const h = makeHarness({ providerResponses: [{ content: completeCandidateResponse() }] });
  await h.service.enqueue('owner-1', {
    document_id: 'doc-1',
    request_id: 'snapshot-generation',
    profile_policy: 'complete',
    prompt_snapshot: snapshot
  });
  const request = h.jobsCreated.at(-1).request;
  assert.equal(request.prompt_snapshot.revision, 3);
  assert.equal(request.prompt_snapshot.templates.character_generation.value, '测试快照模板：{{candidateLimit}}');
  await h.service.execute({ id: 'job-1', owner_id: 'owner-1', request });
  assert.equal(h.calls[0].promptSnapshot.revision, 3);
});

test('complete candidate retains individually cited memories and multiple disabled possibilities on replay', async () => {
  const raw=JSON.parse(completeCandidateResponse({initialStatus:true}));
  const v=raw.candidates[0].character.variable;
  v.memories=[{text:'林遥曾在城门等候。',citation_ids:['C1','C3']}];
  v.possibilities=[{condition:'有人催促',prompt:'先抬眼确认',enabled:true,citation_ids:['C1']},{condition:'重逢',prompt:'停步',citation_ids:['C3']}];
  const h=makeHarness({providerResponses:[{content:JSON.stringify(raw)}]});
  await h.service.enqueue('owner-1',{document_id:'doc-1',request_id:'details-cited',profile_policy:'complete'});
  const job={id:'details-job',owner_id:'owner-1',request:h.jobsCreated.at(-1).request};
  const read=async()=>{const r=await h.service.execute(job); return (await h.service.getCandidate('owner-1',r.candidate_ids[0])).data};
  const data=await read(),saved=data.character.variable;
  assert.equal(saved.memories[0].text,v.memories[0].text);
  assert.equal(saved.memories[0].evidence.at(-1).end,Math.max(...data.citations.filter(c=>['C1','C3'].includes(c.id)).map(c=>c.end)));
  assert.deepEqual(saved.possibilities.map(p=>p.enabled),[false,false]);
  assert.ok(!data.initial_fields.some(x=>x.field==='variable.memories'));
  assert.ok(data.field_evidence.some(x=>x.field==='variable.possibilities'));
  h.db.candidates.clear();
  assert.deepEqual((await read()).character.variable,saved);
  assert.equal(h.calls.length,1);
});

test('compact cards repair only three missing paths and retain supported memories and original identity',async()=>{
  const missing=['fixed.description','fixed.appearance','fixed.body'];
  const {character}=JSON.parse(completeCandidateResponse({omitFields:missing,initialStatus:true})).candidates[0];
  const role=character.fixed.role;
  character.temporary={location:character.temporary.location,holdingItem:'空手'};
  delete character.variable.intimacy;
  delete character.variable.attitude;
  character.variable.memories=[{text:'林遥事先约好了和朋友会合。',citation_ids:['E1']}];
  const supplied={'fixed.description':'在旧城等候朋友的女旅人。','fixed.appearance':'平直的眉尾略向上挑，目光沉静。','fixed.body':'肩背端正，步幅轻而匀。'};
  const h=makeHarness({providerResponses:[
    {content:JSON.stringify({candidates:[{character,citations:['E1']}]})},
    {content:JSON.stringify({repairs:[{candidate_index:0,fields:{...supplied,'fixed.role':'擅改身份'}}]})}
  ]});
  await h.service.enqueue('owner-1',{document_id:'doc-1',request_id:'compact-three',profile_policy:'complete'});
  const job={id:'compact-three-job',owner_id:'owner-1',request:h.jobsCreated.at(-1).request};
  const result=await h.service.execute(job);
  assert.equal(h.calls.length,2);
  const repair=JSON.parse(h.calls[1].messages.at(-1).content);
  assert.deepEqual(repair.candidates[0].missing_fields.slice().sort(),missing.slice().sort());
  assert.ok(repair.source_ranges.length<=3);
  for (const range of repair.source_ranges) assert.deepEqual(Object.keys(range),['text']);
  const saved=await h.service.getCandidate('owner-1',result.candidate_ids[0]);
  assert.equal(saved.data.character.fixed.role,role);
  for(const path of missing){
    assert.equal(saved.data.character.fixed[path.split('.')[1]],supplied[path]);
    assert.ok(saved.data.inferred_fields.some(x=>x.field===path && !x.citation_ids.length));
  }
  assert.equal(saved.data.character.variable.memories[0].text,character.variable.memories[0].text);
  assert.equal(saved.data.character.variable.intimacy.totalCount,0);
  assert.deepEqual(saved.data.omitted_fields,[]);
});

function compactNamedResult(names) {
  return {content:JSON.stringify({candidates:names.map(name=>{
    const {character}=JSON.parse(completeCandidateResponse({initialStatus:true})).candidates[0];
    character.fixed.name=name;
    character.temporary={location:character.temporary.location,holdingItem:'空手'};
    delete character.variable.intimacy;
    delete character.variable.attitude;
    return {character,citations:['E1']};
  })}),finish_reason:'stop'};
}

async function namedRoundJob(h, names, options={}) {
  await h.service.enqueue('owner-1',{document_id:'doc-1',request_id:'choose-characters',profile_policy:'complete',
    target_names:names,candidate_limit:names.length,retry_count:2,...options});
  return {id:'choose-job',owner_id:'owner-1',request:h.jobsCreated.at(-1).request};
}

test('player labels need no literal quote, ordinary generation stops when all requested cards exist',async()=>{
  const names=['十一班女生A','十一班女生B','十一班女生C','十一班女生D'];
  const h=makeHarness({providerResponses:[compactNamedResult(names.slice(0,2)),compactNamedResult(names.slice(2))]});
  const job=await namedRoundJob(h,names);
  const result=await h.service.execute(job);
  assert.equal(result.status,'ready');
  assert.equal(result.candidate_ids.length,4);
  assert.equal(h.calls.length,2);
  for (const id of result.candidate_ids) {
    const {data}=await h.service.getCandidate('owner-1',id);
    assert.equal(data.specified_name,data.character.fixed.name);
    assert.ok(!data.field_evidence.some(x=>x.field==='fixed.name'));
    assert.equal(data.source.round,1);
  }
});

test('multi-pick requests everyone first, tops up the missing pair and replays without another request',async()=>{
  const names=['同学A','同学B','同学C','同学D'];
  const groups=[names.slice(0,2),names.slice(2)];
  const h=makeHarness({providerResponses:[...groups,...groups,...groups].map(compactNamedResult)});
  const job=await namedRoundJob(h,names,{multi_pick:true});
  const result=await h.service.execute(job);
  assert.equal(result.status,'ready');
  assert.deepEqual(result.rounds.map(x=>x.generated),[4,4,4]);
  assert.equal(new Set(result.candidate_ids).size,12);
  assert.equal(h.calls.length,6);
  assert.deepEqual(h.calls.map(c=>JSON.parse(c.messages.at(-1).content).target_names),[names,groups[1],names,groups[1],names,groups[1]]);
  assert.deepEqual((await h.service.execute(job)).candidate_ids,result.candidate_ids);
  assert.equal(h.calls.length,6);
});

test('ordinary retries only missing names and never accepts an unrelated model label',async()=>{
  const names=['同学A','同学B'];
  const h=makeHarness({providerResponses:[compactNamedResult(['同学A','不是指定的人']),compactNamedResult(['同学B'])]});
  const result=await h.service.execute(await namedRoundJob(h,names));
  assert.equal(result.status,'ready');
  assert.equal(result.candidate_ids.length,2);
  assert.equal(h.calls.length,2);
  assert.deepEqual(JSON.parse(h.calls[1].messages.at(-1).content).target_names,['同学B']);
});

test('multi-pick stops on unknown outcome, preserving prior candidates',async()=>{
  const names=['同学A'];
  const h=makeHarness({providerResponses:[compactNamedResult(names),Object.assign(new Error('unknown'),{code:'provider_result_unknown'})]});
  const result=await h.service.execute(await namedRoundJob(h,names,{multi_pick:true}));
  assert.equal(result.status,'partial');
  assert.equal(result.candidate_ids.length,1);
  assert.equal(h.calls.length,2);
  assert.equal(result.failed_batches.at(-1).code,'provider_result_unknown');
});

test('zero retries means one round, even in selection mode',async()=>{
  const names=['同学A'];
  const h=makeHarness({providerResponses:[compactNamedResult(names)]});
  const result=await h.service.execute(await namedRoundJob(h,names,{retry_count:0,multi_pick:true}));
  assert.equal(h.calls.length,1);
  assert.deepEqual(result.rounds,[{round:1,generated:1,missing:0}]);
});

test('an alias also survives field-only repair without a fabricated name citation',async()=>{
  const names=['同学A'];
  const input=JSON.parse(compactNamedResult(names).content);
  delete input.candidates[0].character.fixed.body;
  const h=makeHarness({providerResponses:[
    {content:JSON.stringify(input)},
    {content:JSON.stringify({repairs:[{candidate_index:0,fields:{'fixed.body':'步幅轻快，走路时背挺得很直。'}}]})}
  ]});
  const result=await h.service.execute(await namedRoundJob(h,names));
  assert.equal(h.calls.length,2);
  assert.deepEqual(JSON.parse(h.calls[1].messages.at(-1).content).candidates[0].missing_fields,['fixed.body']);
  assert.equal(result.candidate_ids.length,1);
  const {data}=await h.service.getCandidate('owner-1',result.candidate_ids[0]);
  assert.equal(data.specified_name,'同学A');
  assert.equal(data.source.round,1);
});

test('multi-pick never retries a permanent upstream rejection',async()=>{
  const h=makeHarness({providerResponses:[Object.assign(new Error('blocked'),{code:'provider_request_rejected'})]});
  const job=await namedRoundJob(h,['同学A'],{multi_pick:true});
  await assert.rejects(h.service.execute(job),{code:'provider_request_rejected'});
  assert.equal(h.calls.length,1);
});

test('generation uses a one-job system draft including deliberate empty text, without repeating default prose in the payload', async()=>{
  for(const draft of ['我的模板 {{candidateLimit}} 人','',undefined]){
    const h=makeHarness({providerResponses:[compactNamedResult(['同学A'])]});
    const job=await namedRoundJob(h,['同学A'],draft===undefined?{}:{custom_system_prompt:draft});
    assert.equal(job.request.parameters.custom_system_prompt,draft);
    const result=await h.service.execute(job);
    assert.equal(result.status,'ready');
    assert.equal(h.calls.length,1);
    const messages=h.calls[0].messages;
    const ranges=JSON.parse(messages.at(-1).content).source_ranges;
    assert.ok(ranges.length);
    for(const range of ranges) {
      assert.deepEqual(Object.keys(range),['text']);
      assert.equal(range.text,sourceText);
      assert.doesNotMatch(range.text,/\[E\d+\]/u);
    }
    const systems=messages.filter(m=>m.role==='system');
    if(draft===undefined) assert.match(systems[0].content,/4至12字/);
    else assert.deepEqual(systems.map(x=>x.content),draft?['我的模板 1 人']:[]);
    assert.doesNotMatch(messages.at(-1).content,/4至12字|颜值观感|8至20字/);
  }
});

test('pre-upgrade jobs retain frozen 2+2 slots and the original citation wire when replayed',async()=>{
  const names=['同学A','同学B','同学C','同学D'];
  const groups=[names.slice(0,2),names.slice(2)];
  const h=makeHarness({providerResponses:[...groups,...groups,...groups].map(compactNamedResult)});
  const job=await namedRoundJob(h,names,{multi_pick:true});
  delete job.request.source_context;
  const result=await h.service.execute(job);
  assert.deepEqual(result.rounds.map(x=>x.generated),[4,4,4]);
  assert.deepEqual(h.calls.map(c=>JSON.parse(c.messages.at(-1).content).target_names),[...groups,...groups,...groups]);
  assert.match(h.calls[0].messages.at(-1).content,/\[E1\]/u);
  assert.deepEqual((await h.service.execute(job)).candidate_ids,result.candidate_ids);
  assert.equal(h.calls.length,6);
});
