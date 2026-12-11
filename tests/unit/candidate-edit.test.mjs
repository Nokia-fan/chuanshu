import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { canonicalJson } from '../../shared/schema/canonical.mjs';
import { resolveCharacterView } from '../../shared/domain/character-state-projection.mjs';
import { GenerationService } from '../../server/services/generation-service.mjs';

const digest = (value) => createHash('sha256').update(value).digest('hex');
const citation = {
  id: 'C1', document_id: 'doc-1', document_revision: 'rev-1', chapter_id: 'chapter-1',
  chapter_index: 0, start: 0, end: 8, quote: '林遥，旅人'
};

function character({ age = '25', description = '等待朋友并负责带路的人物。', identityKeywords = ['旅人'], personalityKeywords = ['耐心'] } = {}) {
  return {
    cardVersion: 2,
    schemaVersion: 'rumu-parity-v1',
    id: 'character-1',
    fixed: {
      name: '林遥', gender: '女', role: '旅人', description, background: '与朋友约定在城门会合。',
      firstMessage: '', age, mbti: '', personalityKeywords, identityKeywords, hairColor: '黑色',
      appearance: '黑发，衣着整洁。', body: '身形匀称。'
    },
    temporary: {
      location: null, present: true, behavior: '等待互动', expression: '平静', expressionKey: 'neutral',
      psychology: '平常', pose: { upper: '自然放松', lower: '自然站立' }, holdingItem: '', effects: [], scheduleExceptions: []
    },
    variable: {
      hairStyle: '长发', clothing: { underwear: '', underpants: '', top: '浅色上衣', bottom: '', outerwear: '', socks: '', shoes: '', other: '' },
      attitude: '中立', relationship: { affection: 0, trust: 0, familiarity: 0 },
      intimacy: { sexualStatus: '尚未建立相关记录', totalCount: 0, partnerCounts: [] }, memories: [],
      socialIdentity: '', residentLocation: null, effects: [], sceneActivity: '', development: []
    },
    extra: { chuanshu: { instance_active: true, profile_prepared: true, context_patterns: ['林遥'] } }
  };
}

function candidateData(options = {}) {
  return {
    version: 1,
    status: 'ready',
    profile_policy: 'legacy_read',
    logical_key: 'character:lin-yao',
    character: character(options),
    citations: [structuredClone(citation)],
    field_evidence: [
      { field: 'fixed.age', citation_ids: ['C1'] },
      { field: 'fixed.description', citation_ids: ['C1'] },
      { field: 'fixed.identityKeywords', citation_ids: ['C1'] },
      { field: 'fixed.personalityKeywords', citation_ids: ['C1'] }
    ],
    inferred_fields: [{ field: 'fixed.description', rationale: '由首次出场行为推断。', citation_ids: ['C1'] }],
    initial_fields: [{ field: 'fixed.age', rationale: '初始占位值。' }],
    omitted_fields: [],
    conflicts: [],
    source: { document_id: 'doc-1', document_revision: 'rev-1' }
  };
}

function row(id = 'candidate-1', { ownerId = 'owner-1', status = 'ready', data = candidateData() } = {}) {
  return {
    id, owner_id: ownerId, document_id: 'doc-1', source_revision: 'rev-1',
    request_hash: `request:${id}`, status, data_json: canonicalJson(data), created_at: '2026-10-29T00:00:00.000Z'
  };
}

class CandidateDb {
  constructor(candidates = []) {
    this.candidates = new Map(candidates.map((item) => [item.id, structuredClone(item)]));
    this.artifacts = new Map();
    this.aliases = new Map();
    this.runs = [];
  }

  async all(sql, params) {
    if (sql.includes('FROM generation_candidates')) {
      return [...this.candidates.values()].filter((item) => item.owner_id === params[0] && item.document_id === params[1]);
    }
    if (sql.includes('FROM jobs')) return [];
    if (sql.includes('FROM artifact_aliases')) {
      return [...this.aliases.values()].flatMap((alias) => {
        const artifact = this.artifacts.get(alias.artifact_id);
        return artifact && artifact.owner_id === params[0] && artifact.document_id === params[1] && artifact.status === 'ready'
          ? [{ ...artifact, alias_deleted_at: alias.deleted_at, alias_metadata_revision: alias.metadata_revision }]
          : [];
      });
    }
    throw new Error(`Unexpected all query: ${sql}`);
  }

  async get(sql, params) {
    if (sql.includes('FROM generation_candidates')) {
      const item = this.candidates.get(params[0]);
      return item?.owner_id === params[1] ? structuredClone(item) : null;
    }
    if (sql.includes('FROM artifact_aliases')) {
      const alias = this.aliases.get(`${params[0]}:${params[1]}:${params[2]}`);
      if (!alias) return null;
      const artifact = this.artifacts.get(alias.artifact_id);
      return artifact ? { ...structuredClone(artifact), alias_deleted_at: alias.deleted_at, alias_metadata_revision: alias.metadata_revision } : null;
    }
    throw new Error(`Unexpected get query: ${sql}`);
  }

  async run(sql, params) {
    this.runs.push({ sql, params });
    if (sql.startsWith('UPDATE generation_candidates SET data_json=?')) {
      const [dataJson, id, ownerId, oldDataJson] = params;
      const current = this.candidates.get(id);
      if (!current || current.owner_id !== ownerId || !['ready', 'partial'].includes(current.status) || current.data_json !== oldDataJson) return { changes: 0 };
      current.data_json = dataJson;
      return { changes: 1 };
    }
    throw new Error(`Unexpected run query: ${sql}`);
  }

  async batch(statements) {
    const candidates = new Map([...this.candidates].map(([key, value]) => [key, structuredClone(value)]));
    const artifacts = new Map([...this.artifacts].map(([key, value]) => [key, structuredClone(value)]));
    const aliases = new Map([...this.aliases].map(([key, value]) => [key, structuredClone(value)]));
    const check = (statement, changes) => {
      if (statement.expectChanges != null && changes !== statement.expectChanges) {
        throw Object.assign(new Error('candidate or artifact changed'), { code: 'EXPECT_CHANGES' });
      }
    };
    for (const statement of statements) {
      if (statement.sql.startsWith('INSERT INTO artifacts')) {
        const [id, owner_id, document_id, logical_key, fingerprint, revision, status, data_json, created_at] = statement.params;
        artifacts.set(id, { id, owner_id, document_id, logical_key, fingerprint, revision, status, data_json, created_at });
        check(statement, 1);
      } else if (statement.sql.startsWith('INSERT INTO artifact_aliases')) {
        const [ownerId, documentId, logicalKey, artifactId, updatedAt] = statement.params;
        const key = `${ownerId}:${documentId}:${logicalKey}`;
        const changes = aliases.has(key) ? 0 : 1;
        if (changes) aliases.set(key, { owner_id: ownerId, document_id: documentId, logical_key: logicalKey, artifact_id: artifactId, updated_at: updatedAt, metadata_revision: 0, deleted_at: null });
        check(statement, changes);
      } else if (statement.sql.startsWith('UPDATE artifact_aliases SET artifact_id=')) {
        const [artifactId, updatedAt, ownerId, documentId, logicalKey, expectedArtifactId, metadataRevision] = statement.params;
        const key = `${ownerId}:${documentId}:${logicalKey}`;
        const alias = aliases.get(key);
        const changes = alias && alias.artifact_id === expectedArtifactId && alias.metadata_revision === metadataRevision && alias.deleted_at == null ? 1 : 0;
        if (changes) Object.assign(alias, { artifact_id: artifactId, updated_at: updatedAt, metadata_revision: alias.metadata_revision + 1 });
        check(statement, changes);
      } else if (statement.sql.startsWith("UPDATE generation_candidates SET status='applied'")) {
        const [dataJson, id, ownerId, expectedDataJson] = statement.params;
        const current = candidates.get(id);
        const changes = current && current.owner_id === ownerId && current.status === 'ready' && current.data_json === expectedDataJson ? 1 : 0;
        if (changes) Object.assign(current, { status: 'applied', data_json: dataJson });
        check(statement, changes);
      } else {
        throw new Error(`Unexpected batch statement: ${statement.sql}`);
      }
    }
    this.candidates = candidates;
    this.artifacts = artifacts;
    this.aliases = aliases;
  }
}

function makeHarness(candidates = []) {
  const db = new CandidateDb(candidates);
  const library = { async getDocument(ownerId, documentId) { assert.equal(ownerId, 'owner-1'); return { id: documentId, source_revision: 'rev-1' }; } };
  const cards = { async getArtifact(ownerId, id) {
    const artifact = db.artifacts.get(id);
    assert.equal(artifact.owner_id, ownerId);
    return { ...structuredClone(artifact), data: JSON.parse(artifact.data_json) };
  } };
  const service = new GenerationService({ db, library, cards });
  return { db, service };
}

test('candidate reads expose the exact current data hash and sequential manual edits retain field ownership', async () => {
  const seeded = row();
  const h = makeHarness([seeded]);
  const firstRead = await h.service.getCandidate('owner-1', seeded.id);
  assert.equal(firstRead.data_hash, digest(seeded.data_json));
  assert.equal((await h.service.listCandidates('owner-1', 'doc-1')).candidates[0].data_hash, firstRead.data_hash);

  const first = await h.service.editCandidate('owner-1', seeded.id, {
    base_data_hash: firstRead.data_hash, age: '28', personalityKeywords: ['沉着'], identityKeywords: ['旅人', '引路人']
  });
  assert.equal(first.data.character.fixed.age, '28');
  assert.deepEqual(first.data.character.fixed.personalityKeywords, ['沉着']);
  assert.deepEqual(first.data.character.fixed.identityKeywords, ['旅人', '引路人']);
  assert.deepEqual(first.receipt.changed_paths, ['fixed.age', 'fixed.identityKeywords', 'fixed.personalityKeywords']);
  assert.equal(first.data.edit_provenance.source, 'manual');
  assert.equal(first.data.field_evidence.some((item) => ['fixed.age', 'fixed.identityKeywords', 'fixed.personalityKeywords'].includes(item.field)), false);
  assert.equal(first.data.inferred_fields.some((item) => item.field === 'fixed.description'), true);
  assert.equal(first.data.initial_fields.some((item) => item.field === 'fixed.age'), false);
  assert.equal(first.data.citations.length, 1);

  const second = await h.service.editCandidate('owner-1', seeded.id, { base_data_hash: first.data_hash, description: '冷静而可靠，习惯先观察再行动。' });
  assert.equal(second.data.character.fixed.description, '冷静而可靠，习惯先观察再行动。');
  assert.deepEqual(second.receipt.changed_paths, ['fixed.description']);
  assert.equal(second.data.edit_provenance.source, 'manual');
  assert.deepEqual(second.data.edit_provenance.changed_paths, ['fixed.description']);
  assert.equal(second.data.inferred_fields.some((item) => item.field === 'fixed.description'), false);
  assert.deepEqual(second.data.manual_edits.map((item) => item.field).sort(), ['fixed.age', 'fixed.description', 'fixed.identityKeywords', 'fixed.personalityKeywords']);
  assert.equal((await h.service.getCandidate('owner-1', seeded.id)).data_hash, second.data_hash);
  assert.equal(h.db.runs.length, 2);
  assert.match(h.db.runs[0].sql, /status IN \('ready','partial'\).*data_json=\?/);
  assert.equal(h.db.runs[0].params[3], seeded.data_json);
});

test('candidate save requires the opened version and competing edits use compare-and-swap', async () => {
  const seeded = row();
  const h = makeHarness([seeded]);
  const version = (await h.service.getCandidate('owner-1', seeded.id)).data_hash;
  await assert.rejects(() => h.service.editCandidate('owner-1', seeded.id, { age: '28' }), { code: 'candidate_version_required' });
  await assert.rejects(() => h.service.editCandidate('owner-1', seeded.id, { base_data_hash: 'stale', age: '28' }), { code: 'candidate_version_conflict' });

  const writes = await Promise.allSettled([
    h.service.editCandidate('owner-1', seeded.id, { base_data_hash: version, age: '28' }),
    h.service.editCandidate('owner-1', seeded.id, { base_data_hash: version, age: '29' })
  ]);
  assert.equal(writes.filter((item) => item.status === 'fulfilled').length, 1);
  const rejected = writes.find((item) => item.status === 'rejected');
  assert.equal(rejected.reason.code, 'candidate_version_conflict');
  assert.ok(['28', '29'].includes((await h.service.getCandidate('owner-1', seeded.id)).data.character.fixed.age));
});

test('advanced JSON cannot change candidate, source, or internal character identity bindings', async () => {
  const seeded = row();
  const h = makeHarness([seeded]);
  const candidate = await h.service.getCandidate('owner-1', seeded.id);
  const tamperedId = structuredClone(candidate.data.character);
  tamperedId.id = 'other-character';
  await assert.rejects(() => h.service.editCandidate('owner-1', seeded.id, { base_data_hash: candidate.data_hash, character: tamperedId }), { code: 'candidate_identity_locked' });
  const tamperedSource = structuredClone(candidate.data.source);
  tamperedSource.document_revision = 'rev-2';
  await assert.rejects(() => h.service.editCandidate('owner-1', seeded.id, { base_data_hash: candidate.data_hash, source: tamperedSource }), { code: 'candidate_identity_locked' });
  await assert.rejects(() => h.service.editCandidate('owner-1', seeded.id, { base_data_hash: candidate.data_hash, application: { artifact_id: 'foreign-artifact' } }), { code: 'candidate_identity_locked' });
  await assert.rejects(() => h.service.editCandidate('owner-1', seeded.id, { base_data_hash: candidate.data_hash, owner_id: 'other-owner' }), { code: 'candidate_identity_locked' });
  await assert.rejects(() => h.service.editCandidate('other-owner', seeded.id, { base_data_hash: candidate.data_hash, age: '28' }), { code: 'candidate_not_found' });
  assert.equal(h.db.candidates.get(seeded.id).data_json, seeded.data_json);
});

test('manual field values survive artifact merge and read back with manual provenance', async () => {
  const original = row('candidate-original');
  const refreshed = row('candidate-edited');
  const h = makeHarness([original, refreshed]);
  await h.service.applyCandidate('owner-1', original.id, { base_revision: 0 });

  const version = (await h.service.getCandidate('owner-1', refreshed.id)).data_hash;
  const edited = await h.service.editCandidate('owner-1', refreshed.id, {
    base_data_hash: version, age: '31', description: '用户手动确认的角色描述。'
  });
  const applied = await h.service.applyCandidate('owner-1', refreshed.id, { base_revision: 1 });
  assert.equal(applied.artifact.data.fixed.age, '31');
  assert.equal(applied.artifact.data.fixed.description, '用户手动确认的角色描述。');

  const claims = applied.artifact.data.extra.legacy.generation_claims;
  for (const field of ['fixed.age', 'fixed.description']) {
    const claim = [...claims].reverse().find((item) => item.field === field);
    assert.equal(claim.certainty, 'user');
    assert.equal(claim.source, 'manual');
    assert.deepEqual(claim.citations, []);
    const observation = [...applied.artifact.data.extra.chuanshu.character_state.observations].reverse().find((item) => item.field === field);
    assert.equal(observation.origin, 'user');
    assert.equal(observation.certainty, 'user');
    assert.deepEqual(observation.evidence_refs, []);
  }
  const projected = resolveCharacterView(applied.artifact.data,
    { chapter_index: 0, active_end: 8, document_revision: 'rev-1' },
    { audience: 'story_reader', sourceRevision: 'rev-1' });
  assert.equal(projected.fixed.age, '31');
  assert.equal(projected.fixed.description, '用户手动确认的角色描述。');
  const stored = await h.service.getCandidate('owner-1', refreshed.id);
  assert.equal(stored.status, 'applied');
  assert.equal(stored.data.character.fixed.age, edited.data.character.fixed.age);
  assert.equal(stored.data.edit_provenance.source, 'manual');
  assert.equal(stored.data_hash, digest(stored.data_json));
});

test('a manually expanded candidate retains private memories and separate editable possibilities through confirmation',async()=>{
  const candidate=row('detail-candidate'), h=makeHarness([candidate]);
  const before=await h.service.getCandidate('owner-1',candidate.id);
  const updated=await h.service.editCandidate('owner-1',candidate.id,{
    base_data_hash:before.data_hash,variable:{memories:[{text:'她曾替人保管信件。'}],
      possibilities:[{condition:'被追问',prompt:'观察对方反应',enabled:false},{condition:'被信任',prompt:'放松下来',enabled:true}]}
  });
  const v=updated.data.character.variable;
  assert.equal(v.memories[0].source,'manual');assert.equal(v.memories[0].known_from,undefined);
  assert.deepEqual(v.possibilities.map(p=>p.enabled),[false,true]);
  const applied=await h.service.applyCandidate('owner-1',candidate.id,{base_revision:0});
  assert.deepEqual(applied.artifact.data.variable.memories,v.memories);
  assert.deepEqual(applied.artifact.data.variable.possibilities,v.possibilities);
});
