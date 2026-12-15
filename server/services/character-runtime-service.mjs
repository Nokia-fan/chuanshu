import { characterLocation } from '../../shared/domain/story-location-state.mjs';
import { effectiveCharacterFieldLocks } from '../../shared/domain/character-card-refresh.mjs';
import { promptMessage } from './prompt-service.mjs';
import { randomUUID, createHash } from 'node:crypto';
import { missingRuntimeProfile, normalizeCharacterItemAbsence, REQUIRED_PROFILE_PATHS } from '../../shared/domain/character-profile-contract.mjs';
import { parseGenerationOutput } from './generation-output.mjs';
import { HttpError } from '../http/errors.mjs';

const BATCH_SIZE = 4;
const OUTPUT_CONTRACT = '只返回 {"candidates":[{"character":{"id":"原ID","fixed":{"name":"原姓名"},"temporary":{},"variable":{}}}]}。每人只填 missing.paths，按分组嵌套，保留 ID、姓名和已有资料。衣装分层，空槽和空手写 ""，居所不明写 {"path":[]}，勿把当前位置当住址。MBTI 四字母，关键词用数组，动作区分上下身。';
const nameOf = card => String(card.fixed?.name || card.name || '');

function preparationPaths(character, force, locks) {
  if (!force) return missingRuntimeProfile(character, locks);
  return REQUIRED_PROFILE_PATHS.filter(path => path !== 'fixed.name' && !locks[path]?.locked &&
    !path.startsWith('variable.relationship.') && !path.startsWith('variable.intimacy.'));
}

function fieldValue(character, path) {
  if (path === 'location.path') return character.location?.path || character.temporary?.location?.path;
  return path.split('.').reduce((value, key) => value?.[key], character);
}

function mergePreparedFields(original, generated, paths) {
  const merged = structuredClone(original);
  for (const path of paths) {
    let value = fieldValue(generated, path);
    if (value === undefined) continue;
    if ((path === 'temporary.holdingItem' || path.startsWith('variable.clothing.')) &&
        (value === null || typeof value === 'string' && !value.trim())) value = '';
    if (path === 'variable.residentLocation' && (value === null || typeof value === 'string' && !value.trim() ||
        Array.isArray(value) && !value.length)) value = {path:[]};
    const keys = path.split('.');
    let target = merged;
    for (const key of keys.slice(0, -1)) {
      if (!target[key] || typeof target[key] !== 'object' || Array.isArray(target[key])) target[key] = {};
      target = target[key];
    }
    target[keys.at(-1)] = structuredClone(value);
    if (path === 'location.path') merged.temporary = { ...merged.temporary, location: { path: structuredClone(value) } };
  }
  return merged;
}

function initialRecords(character) {
  const result = structuredClone(character);
  result.variable ||= {};
  result.variable.relationship ||= { affection: 0, trust: 0, familiarity: 0 };
  result.variable.intimacy ||= { sexualStatus: '尚未建立相关记录', totalCount: 0, partnerCounts: [] };
  return result;
}

function pendingEntries(batch) {
  return batch.filter(row => row.paths.length);
}

// Check every identity before returning any changes. Recompute the gaps on the
// combined card, so a second response cannot rewrite fields from the first.
function acceptResponse(batch, result) {
  if (result.finish_reason === 'length') throw new HttpError(422, 'character_profile_output_truncated', '角色补全达到输出上限，未应用不完整资料。请减少本次角色数量。');
  const parsed = parseGenerationOutput(result.content);
  const received = new Map();
  for (const raw of parsed.candidates || []) {
    const card = normalizeCharacterItemAbsence(raw?.character || raw || {});
    const id = String(card?.id);
    const row = batch.find(item => String(item.card.id) === id);
    if (!row || !card?.fixed?.name || String(card.fixed.name) !== nameOf(row.card)) {
      throw new HttpError(422, 'character_identity_mismatch', '角色准备结果没有保持原角色身份。');
    }
    if (received.has(id)) throw new HttpError(422, 'character_duplicate', '角色准备结果重复。');
    received.set(id, card);
  }
  return batch.map(row => {
    const reply = received.get(String(row.card.id));
    if (!reply || !row.paths.length) return row;
    const card = mergePreparedFields(row.card, reply, row.paths);
    return {card, locks:row.locks, matched:true, paths:missingRuntimeProfile(card, row.locks)};
  });
}

// Some providers omit empty slots altogether, even when explicitly asked.
// Only after a targeted supplement, record those omissions as empty slots.
// Never fabricate an identity, a current location, or a missing core field.
function settleOmittedSlots(row) {
  if (!row.matched || !row.paths.length) return row;
  const empty = row.paths.filter(path => fieldValue(row.card,path) === undefined &&
    (path === 'temporary.holdingItem' || path === 'variable.residentLocation' || path.startsWith('variable.clothing.')));
  if (!empty.length) return row;
  const slots = Object.fromEntries(empty.filter(path=>path.startsWith('variable.clothing.')).map(path=>[path.split('.').at(-1),'']));
  const defaults = {temporary:{holdingItem:''},variable:{residentLocation:{path:[]},clothing:slots}};
  const card = mergePreparedFields(row.card,defaults,empty);
  return {...row,card,paths:missingRuntimeProfile(card,row.locks)};
}

function promptCard({card}) {
  const {variable, ...rest} = card;
  const {possibilities, memories, ...profile} = variable || {};
  return {...rest, variable:profile};
}

function revisionConflict() {
  return new HttpError(409, 'story_revision_conflict', '角色准备期间故事已更新，未覆盖现有状态。');
}

export class CharacterRuntimeService {
  constructor({ stories, jobs, connections, provider, db = null }) { Object.assign(this, { stories, jobs, connections, provider, db }); }

  async enqueue(ownerId, storyId, payload = {}) {
    const story = await this.stories.get(ownerId, storyId);
    if (Number(payload.base_revision) !== story.revision) throw new HttpError(409, 'story_revision_conflict', '故事已更新，请刷新后准备角色。');
    const ids = new Set(Array.isArray(payload.character_ids) ? payload.character_ids.map(String) : []);
    const characters = story.state.world.characters.filter(item => (!ids.size || ids.has(String(item.id))) &&
      preparationPaths(item, payload.force === true, effectiveCharacterFieldLocks(item,story.current_branch_id)).length);
    if (!characters.length) return { status: 'ready', job_id: null, story };
    if (characters.length > 100) throw new HttpError(400, 'character_limit', '每次最多准备100名角色。');
    const cleanCharacters = characters.map(item => {
      const location = characterLocation(item,story.state.world.locationRegistry || []);
      return {id:item.id, fixed:item.fixed, temporary:{...item.temporary,location}, variable:item.variable, location, present:item.present};
    });
    const connection = await this.connections.snapshot(ownerId, payload.connection_id || '', 'chat');
    const {world,cursor} = story.state;
    const request = {
      prompt_snapshot: await this.provider.snapshotPrompts?.(ownerId) || null,
      story_id:storyId, session_id:storyId, base_revision:story.revision, branch_id:story.current_branch_id,
      force:payload.force === true, characters:cleanCharacters,
      world:{prompt:world.prompt || '', location:world.location, scene:world.scene, time:world.time, player:world.player, memories:world.memories || []},
      source_text:cursor.active_window?.text || '', connection_snapshot:connection
    };
    request.input_fingerprint = createHash('sha256').update(JSON.stringify(request)).digest('hex');
    if (this.db) {
      const prior = await this.db.get(`SELECT id FROM jobs WHERE owner_id=? AND kind='character_runtime' AND status='failed'
        AND json_extract(request_json,'$.story_id')=? AND json_extract(request_json,'$.input_fingerprint')=?
        ORDER BY created_at DESC LIMIT 1`, [ownerId,storyId,request.input_fingerprint]);
      if (prior) request.reuse_job_id = prior.id;
    }
    const job = await this.jobs.enqueue(ownerId, 'character_runtime', `character_runtime:${storyId}`, String(payload.request_id || randomUUID()), request);
    return { job_id: job.id, status: job.status };
  }

  async #previous(job, offset, batch) {
    const {request} = job;
    const previous = request.retry_of || request.reuse_job_id;
    if (!this.db || !previous || !request.input_fingerprint) return null;
    const cache = await this.db.get(`SELECT b.result_json,b.repair_result_json FROM job_batches b JOIN jobs j ON j.id=b.job_id
      WHERE j.owner_id=? AND j.id=? AND j.kind='character_runtime' AND b.batch_index=? AND j.status='failed'
      AND json_extract(j.request_json,'$.story_id')=? AND json_extract(j.request_json,'$.input_fingerprint')=?`,
      [job.owner_id,previous,offset,request.story_id,request.input_fingerprint]);
    if (!cache?.result_json) return null;
    // Old jobs persisted raw replies before validation. A manual retry can
    // reuse matching partial values, never an invalid/truncated identity.
    let accepted = batch;
    for (const raw of [cache.result_json,cache.repair_result_json]) {
      if (!raw || !pendingEntries(accepted).length) break;
      try { accepted = acceptResponse(accepted, JSON.parse(raw)); }
      catch (error) {
        if (!(error instanceof SyntaxError || error instanceof HttpError)) throw error;
        break;
      }
    }
    if (accepted === batch) return null;
    // Persist a compact record of the validated fields on the new job.
    // It can be resumed without traversing old failures or copying history.
    const candidates = [];
    for (let i=0;i<batch.length;i++) {
      const {card,paths} = accepted[i];
      const filled = batch[i].paths.filter(path => !paths.includes(path));
      if (filled.length) candidates.push({character:mergePreparedFields({id:card.id,fixed:{name:nameOf(card)}},card,filled)});
    }
    return candidates.length ? {content:JSON.stringify({candidates}),finish_reason:'stop',reused:true} : null;
  }

  async #saveResponse(job, offset, result, repair = null) {
    if (!this.db) return;
    const stamp = new Date().toISOString();
    await this.db.run(`INSERT INTO job_batches(id,job_id,batch_index,status,request_json,result_json,repair_status,repair_result_json,created_at,updated_at)
      VALUES(?,?,?,'result_saved',?,?,?,?,?,?) ON CONFLICT(job_id,batch_index) DO UPDATE SET
      result_json=excluded.result_json,repair_status=excluded.repair_status,repair_result_json=excluded.repair_result_json,updated_at=excluded.updated_at`,
      [randomUUID(),job.id,offset,JSON.stringify({input_fingerprint:job.request.input_fingerprint}),JSON.stringify(result),
       repair ? 'result_saved' : null,repair ? JSON.stringify(repair) : null,stamp,stamp]);
  }

  async #checkCurrent(job) {
    if (this.db) {
      const row = await this.db.get(`SELECT j.cancel_requested,s.current_branch_id,r.revision FROM jobs j
        JOIN sessions s ON s.owner_id=j.owner_id AND s.id=? AND s.deleted_at IS NULL
        JOIN session_revisions r ON r.id=s.current_revision_id WHERE j.id=? AND j.owner_id=?`,
        [job.request.story_id, job.id, job.owner_id]);
      if (row?.cancel_requested) throw Object.assign(new Error('cancelled'),{code:'cancelled'});
      if (!row || row.current_branch_id !== job.request.branch_id || row.revision !== job.request.base_revision) throw revisionConflict();
    } else {
      const current = await this.stories.get(job.owner_id, job.request.story_id);
      if (current.revision !== job.request.base_revision || current.current_branch_id !== job.request.branch_id) throw revisionConflict();
    }
  }

  async #generate(job, connection, entries, supplemental) {
    const {request} = job;
    const limit = Number(request.parameters?.max_tokens);
    const payload = {
      world:request.world, current_source:request.source_text, characters:entries.map(promptCard),
      missing:entries.map(({card,paths}) => ({id:card.id,paths})),
      output_contract:(supplemental ? '上次已填的字段已保留。这次仅补剩余缺项，不重写其他值。' : '') + OUTPUT_CONTRACT
    };
    return this.provider.request({
      ownerId:job.owner_id, connection, purpose:'character_runtime', jobId:job.id,
      promptSnapshot:request.prompt_snapshot, localPrompt:request.world?.prompt || '',
      maxTokens:limit > 0 ? limit : 0, temperature:0.35, jsonOutput:true, enableThinking:false, timeoutMs:180000,
      messages:[promptMessage('character_runtime', {}), {role:'user',content:JSON.stringify(payload)}]
    });
  }

  async execute(job) {
    const {request} = job;
    const story = await this.stories.get(job.owner_id, request.story_id);
    if (story.revision !== request.base_revision || story.current_branch_id !== request.branch_id) throw revisionConflict();
    const profiles = new Map(story.state.world.characters.map(card => [String(card.id),card]));
    const all = [];
    let connection;
    for (let offset=0; offset<request.characters.length; offset+=BATCH_SIZE) {
      if (offset) await this.#checkCurrent(job);
      let batch = request.characters.slice(offset,offset+BATCH_SIZE).map(initialRecords).map(card => {
        const locks = effectiveCharacterFieldLocks(profiles.get(String(card.id)) || card,request.branch_id);
        return {card,locks,paths:preparationPaths(card,request.force,locks)};
      });
      const entries = pendingEntries(batch);
      if (entries.length) {
        await this.jobs.event?.(job.owner_id,job.id,'progress',{stage:'character_preparation',message:`正在补充角色缺项（第 ${offset/BATCH_SIZE+1} 批，共 ${Math.ceil(request.characters.length/BATCH_SIZE)} 批）…`});
        let result = await this.#previous(job,offset,batch);
        if (!result) {
          connection ||= await this.connections.fromSnapshot(job.owner_id,request.connection_snapshot);
          result = await this.#generate(job,connection,entries,false);
        }
        await this.#saveResponse(job,offset,result);
        batch = acceptResponse(batch,result);
        const remaining = pendingEntries(batch);
        if (remaining.length) {
          await this.#checkCurrent(job);
          await this.jobs.event?.(job.owner_id,job.id,'progress',{stage:'character_supplement',message:'正在补齐剩余资料…'});
          connection ||= await this.connections.fromSnapshot(job.owner_id,request.connection_snapshot);
          const repair = await this.#generate(job,connection,remaining,true);
          await this.#saveResponse(job,offset,result,repair);
          batch = acceptResponse(batch,repair).map(settleOmittedSlots);
          const incomplete = pendingEntries(batch)[0];
          if (incomplete) throw new HttpError(422,'character_profile_incomplete',
            `${nameOf(incomplete.card)} 还有 ${incomplete.paths.length} 项资料未补齐。再次补充可沿用已生成的内容。`,{missing:incomplete.paths});
        }
      }
      all.push(...batch.map(row => row.card));
    }
    await this.#checkCurrent(job);
    const saved = await this.stories.edit(job.owner_id,story.id,{base_revision:request.base_revision,target:'character_runtime',patch:{characters:all}},{characterRuntime:true});
    return {status:'ready',story_id:saved.id,story_revision:saved.revision,character_ids:all.map(card=>card.id)};
  }
}
