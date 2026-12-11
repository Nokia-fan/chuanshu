import { characterLocation } from '../../shared/domain/story-location-state.mjs';
import { promptMessage } from './prompt-service.mjs';
import { randomUUID, createHash } from 'node:crypto';
import { missingCharacterProfile, normalizeCharacterItemAbsence, REQUIRED_PROFILE_PATHS } from '../../shared/domain/character-profile-contract.mjs';
import { parseGenerationOutput } from './generation-output.mjs';
import { HttpError } from '../http/errors.mjs';

function preparationPaths(character, force = false) {
  const missing = missingCharacterProfile(character);
  return force ? [...new Set([...missing, ...REQUIRED_PROFILE_PATHS.filter((path) => path !== 'fixed.name' && !path.startsWith('variable.relationship.') && !path.startsWith('variable.intimacy.'))])] : missing;
}

function fieldValue(character, path) {
  if (path === 'location.path') return character.location?.path || character.temporary?.location?.path;
  return path.split('.').reduce((value, key) => value?.[key], character);
}

function mergePreparedFields(original, generated, paths) {
  const merged = structuredClone(original);
  for (const path of paths) {
    const value = fieldValue(generated, path);
    if (value === undefined) continue;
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

export class CharacterRuntimeService {
  constructor({ stories, jobs, connections, provider, db = null }) { Object.assign(this, { stories, jobs, connections, provider, db }); }

  async enqueue(ownerId, storyId, payload = {}) {
    const story = await this.stories.get(ownerId, storyId);
    if (Number(payload.base_revision) !== story.revision) throw new HttpError(409, 'story_revision_conflict', '故事已更新，请刷新后准备角色。');
    const ids = new Set(Array.isArray(payload.character_ids) ? payload.character_ids.map(String) : []);
    const characters = story.state.world.characters.filter((item) => (!ids.size || ids.has(String(item.id))) && (payload.force === true || missingCharacterProfile(item).length));
    if (!characters.length) return { status: 'ready', job_id: null, story };
    if (characters.length > 100) throw new HttpError(400, 'character_limit', '每次最多准备100名角色。');
    const cleanCharacters=characters.map((item)=>({id:item.id,fixed:item.fixed,temporary:{...item.temporary,location:characterLocation(item,story.state.world.locationRegistry||[])},variable:item.variable,location:characterLocation(item,story.state.world.locationRegistry||[]),present:item.present}));
    const connection = await this.connections.snapshot(ownerId, payload.connection_id || '', 'chat');
    const request = { prompt_snapshot: await this.provider.snapshotPrompts?.(ownerId)||null, story_id: storyId, session_id: storyId, base_revision: story.revision, branch_id: story.current_branch_id, force:payload.force===true, characters:cleanCharacters, world: { prompt: story.state.world.prompt||'', location: story.state.world.location, scene: story.state.world.scene, time: story.state.world.time, player: story.state.world.player, memories: story.state.world.memories || [] }, source_text: story.state.cursor.active_window?.text || '', connection_snapshot: connection };
    request.input_fingerprint=createHash('sha256').update(JSON.stringify(request)).digest('hex');
    if(this.db){const old=await this.db.get("SELECT id,request_json FROM jobs WHERE owner_id=? AND kind='character_runtime' AND status='failed' AND json_extract(request_json,'$.story_id')=? ORDER BY created_at DESC LIMIT 1",[ownerId,storyId]);if(old){let source=old;for(let depth=0;depth<20;depth++){const previous=JSON.parse(source.request_json);if(previous.input_fingerprint!==request.input_fingerprint)break;request.reuse_job_id=source.id;if(!previous.reuse_job_id)break;const parent=await this.db.get("SELECT id,request_json FROM jobs WHERE id=? AND owner_id=? AND kind='character_runtime'",[previous.reuse_job_id,ownerId]);if(!parent)break;source=parent;}}}
    const job = await this.jobs.enqueue(ownerId, 'character_runtime', `character_runtime:${storyId}`, String(payload.request_id || randomUUID()), request);
    return { job_id: job.id, status: job.status };
  }

  async execute(job) {
    const request = job.request;
    let story = await this.stories.get(job.owner_id, request.story_id);
    if (story.revision !== request.base_revision || story.current_branch_id !== request.branch_id) throw new HttpError(409, 'story_revision_conflict', '角色准备期间故事已更新，未覆盖现有状态。');
    const connection = await this.connections.fromSnapshot(job.owner_id, request.connection_snapshot);
    const all = [];
    for (let offset = 0; offset < request.characters.length; offset += 4) {
      const batch = request.characters.slice(offset, offset + 4).map(initialRecords);
      const missingEntries = batch.map((character) => ({ id: character.id, paths: preparationPaths(character, request.force) }));
      if (missingEntries.every((item) => !item.paths.length)) { all.push(...batch.map((item) => structuredClone(item))); continue; }
      const cached=this.db?await this.db.get('SELECT result_json FROM job_batches WHERE job_id=? AND batch_index=?',[request.reuse_job_id||job.id,offset]):null;
      await this.jobs.event?.(job.owner_id,job.id,'progress',{stage:'character_preparation',message:`正在补充角色缺项（第 ${Math.floor(offset/4)+1} 批，共 ${Math.ceil(request.characters.length/4)} 批）…`});
      const configuredMaxTokens = request.parameters?.max_tokens !== undefined && Number(request.parameters.max_tokens) > 0 ? Number(request.parameters.max_tokens) : 0;
      const result = cached?JSON.parse(cached.result_json):await this.provider.request({ ownerId: job.owner_id, connection, purpose: 'character_runtime', jobId: job.id, promptSnapshot: request.prompt_snapshot, localPrompt: request.world?.prompt||'', maxTokens: configuredMaxTokens, temperature: 0.35, jsonOutput: true, timeoutMs: 180000, messages: [
        { ...promptMessage('character_runtime', {}) },
        { role: 'user', content: JSON.stringify({ world: request.world, current_source: request.source_text, characters: batch.map(({variable,...rest})=>{const {possibilities,memories,...profile}=variable || {};return {...rest,variable:profile};}), missing: missingEntries, output_contract:'只输出 {"candidates":[{"character":{"id":"原ID","fixed":{"name":"原姓名"},"temporary":{},"variable":{}}}]}。每名角色只补 missing.paths 指定的字段，按分组对象填写；已有值不重写，不重复角色全文，不返回解释、原文长引文或额外字段。保持类型；MBTI为四字母，residentLocation为{path:[]}，pose为{upper,lower}，服装按八层字段。每个文本字段只写必要信息，背景一两句、行为和心理各一句。' }) }
      ] });
      if(this.db&&(!cached||request.reuse_job_id)){const stamp=new Date().toISOString();await this.db.run("INSERT INTO job_batches(id,job_id,batch_index,status,request_json,result_json,created_at,updated_at) VALUES(?,?,?,'result_saved',?,?,?,?) ON CONFLICT(job_id,batch_index) DO UPDATE SET result_json=excluded.result_json,updated_at=excluded.updated_at",[randomUUID(),job.id,offset,JSON.stringify({input_fingerprint:request.input_fingerprint}),JSON.stringify(result),stamp,stamp]);}
      if(result.finish_reason==='length')throw new HttpError(422,'character_profile_output_truncated','角色补全达到输出上限，未应用不完整资料。请减少本次角色数量。');
      const parsed = parseGenerationOutput(result.content);
      for (const raw of parsed.candidates || []) {
        const card = normalizeCharacterItemAbsence(raw.character || raw);
        if(card.temporary&&/^(?:无|没有|无手持物|没有手持物|未持物品)$/.test(String(card.temporary.holdingItem||'').trim()))card.temporary.holdingItem='空手';
        const original = batch.find((item) => String(item.id) === String(card.id));
        if (!original || String(card.fixed?.name || '') !== String(original.fixed?.name || original.name || '')) throw new HttpError(422, 'character_identity_mismatch', '角色准备结果没有保持原角色身份。');
        if (all.some((item) => item.id === String(card.id))) throw new HttpError(422, 'character_duplicate', '角色准备结果重复。');
        const merged = mergePreparedFields(original, card, missingEntries.find((item)=>String(item.id)===String(card.id)).paths);
        const missing = missingCharacterProfile(merged);
        if (missing.length) throw new HttpError(422, 'character_profile_incomplete', `角色 ${card.fixed.name} 尚缺 ${missing.join('、')}；未应用不完整结果。`, { missing });
        all.push(merged);
      }
      if (all.length !== Math.min(offset + 4, request.characters.length)) throw new HttpError(422, 'character_profile_incomplete', '模型遗漏了要准备的角色，未应用。');
    }
    story = await this.stories.edit(job.owner_id, story.id, { base_revision: request.base_revision, target: 'character_runtime', patch: { characters: all } }, { characterRuntime: true });
    return { status: 'ready', story_id: story.id, story_revision: story.revision, character_ids: all.map((item) => item.id) };
  }
}
