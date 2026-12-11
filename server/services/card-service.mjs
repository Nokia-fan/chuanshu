import { normalizePossibilities } from './character-details.mjs';
import { createHash, randomUUID } from 'node:crypto';
import { canonicalJson } from '../../shared/schema/canonical.mjs';
import { HttpError } from '../http/errors.mjs';
import { toGroupedCard, validateCard } from '../../shared/domain/card-adapter.mjs';
import { validateDecisionTemplate } from '../../shared/domain/decision-card-contract.mjs';
import { inspectProfileCompleteness } from '../../shared/domain/character-profile-contract.mjs';

const now = () => new Date().toISOString();
const digest = (value) => createHash('sha256').update(value).digest('hex');
const MAX_CARD_BYTES = 2 * 1024 * 1024;

function objectJson(value, label) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new HttpError(400, 'card_invalid', `${label} 必须是 JSON 对象。`);
  const encoded = canonicalJson(value);
  if (Buffer.byteLength(encoded) > MAX_CARD_BYTES) throw new HttpError(413, 'card_too_large', '角色资料不能超过 2 MiB。');
  return encoded;
}

function unpackTemplate(row, revision) {
  const stored=JSON.parse(revision.data_json);
  if(stored?.format==='chuanshu.workspace-template.v1' && stored.workspace_id && stored.payload)
    return {...row,workspace_id:stored.workspace_id,data:stored.payload,content_hash:revision.content_hash};
  return {...row,data:stored,content_hash:revision.content_hash};
}

export class CardService {
  constructor({ db, library }) { Object.assign(this, { db, library }); }

  async listArtifacts(ownerId, documentId, { deleted = false } = {}) {
    await this.library.getDocument(ownerId, documentId);
    const rows = await this.db.all(`SELECT a.*,x.updated_at AS alias_updated_at,x.deleted_at AS alias_deleted_at,x.metadata_revision AS alias_metadata_revision FROM artifact_aliases x
      JOIN artifacts a ON a.id=x.artifact_id WHERE x.owner_id=? AND x.document_id=? AND ${deleted ? 'x.deleted_at IS NOT NULL' : 'x.deleted_at IS NULL'} ORDER BY x.logical_key`, [ownerId, documentId]);
    return rows.map((row) => ({ id: row.id, logical_key: row.logical_key, revision: row.revision, metadata_revision: Number(row.alias_metadata_revision), deleted_at: row.alias_deleted_at, status: row.status, fingerprint: row.fingerprint, updated_at: row.alias_updated_at, data: JSON.parse(row.data_json) }));
  }

  async getArtifact(ownerId, id) {
    const row = await this.db.get('SELECT * FROM artifacts WHERE id=? AND owner_id=?', [id, ownerId]);
    if (!row) throw new HttpError(404, 'artifact_not_found', '角色资料不存在。');
    return { ...row, data: JSON.parse(row.data_json) };
  }

  async saveArtifact(ownerId, documentId, payload) {
    await this.library.getDocument(ownerId, documentId);
    const logicalKey = String(payload.logical_key || '').trim();
    if (!logicalKey || logicalKey.length > 240) throw new HttpError(400, 'artifact_key_invalid', '角色资料逻辑键无效。');
    const current = await this.db.get(`SELECT a.*,x.deleted_at AS alias_deleted_at,x.metadata_revision AS alias_metadata_revision FROM artifact_aliases x JOIN artifacts a ON a.id=x.artifact_id
      WHERE x.owner_id=? AND x.document_id=? AND x.logical_key=?`, [ownerId, documentId, logicalKey]);
    if (current?.alias_deleted_at) throw new HttpError(409, 'artifact_deleted', '该作品卡 alias 已移入回收站；请显式恢复或使用新的 logical_key。');
    let currentData={};try{currentData=current?JSON.parse(current.data_json):{};}catch{}
    let data=payload.data;
    if(data?.variable?.possibilities !== undefined){
      data=structuredClone(data);
      data.variable.possibilities=normalizePossibilities(data.variable.possibilities);
    }
    if(currentData.extra?.web_origin_template?.id&&!data.extra?.web_origin_template?.id){
      data=structuredClone(data);
      data.extra={...(data.extra&&typeof data.extra==='object'?data.extra:{}),web_origin_template:structuredClone(currentData.extra.web_origin_template)};
    }
    const encoded = objectJson(data, '角色资料');
    const templateOrigin=Boolean(data.extra?.web_origin_template?.id);
    let artifactStatus=String(payload.status||current?.status||'ready');
    if(templateOrigin)artifactStatus=inspectProfileCompleteness(data,{mode:'new_complete'}).valid?'ready':'draft';
    if(!['ready','draft'].includes(artifactStatus))throw new HttpError(422,'artifact_status_invalid','角色资料状态只能是 ready 或 draft。');
    const baseRevision = payload.base_revision == null ? null : Number(payload.base_revision);
    if ((current && baseRevision !== current.revision) || (!current && baseRevision != null && baseRevision !== 0)) {
      throw new HttpError(409, 'artifact_revision_conflict', '角色资料已更新，请先刷新再保存。');
    }
    const revision = current ? current.revision + 1 : 1;
    const id = randomUUID();
    const stamp = now();
    const fingerprint = digest(encoded);
    await this.db.batch([
      { sql: 'INSERT INTO artifacts(id,owner_id,document_id,logical_key,fingerprint,revision,status,data_json,created_at) VALUES(?,?,?,?,?,?,?,?,?)', params: [id,ownerId,documentId,logicalKey,fingerprint,revision,artifactStatus,encoded,stamp] },
      current
        ? { sql: 'UPDATE artifact_aliases SET artifact_id=?,updated_at=?,metadata_revision=metadata_revision+1 WHERE owner_id=? AND document_id=? AND logical_key=? AND artifact_id=? AND metadata_revision=? AND deleted_at IS NULL', params: [id,stamp,ownerId,documentId,logicalKey,current.id,Number(current.alias_metadata_revision)], expectChanges: 1 }
        : { sql: 'INSERT INTO artifact_aliases(owner_id,document_id,logical_key,artifact_id,updated_at) SELECT ?,?,?,?,? WHERE NOT EXISTS (SELECT 1 FROM artifact_aliases WHERE owner_id=? AND document_id=? AND logical_key=?)', params: [ownerId,documentId,logicalKey,id,stamp,ownerId,documentId,logicalKey], expectChanges: 1 }
    ]);
    return this.getArtifact(ownerId, id);
  }

  async #artifactAliasImpact(ownerId, documentId, logicalKey, artifactId) {
    const rows=await this.db.all(`SELECT s.id,s.current_revision_id,r.state_json FROM sessions s
      JOIN session_revisions r ON r.id=s.current_revision_id WHERE s.owner_id=? AND s.document_id=? AND s.deleted_at IS NULL`,[ownerId,documentId]);
    const affected=[];
    for(const row of rows){
      const pins=JSON.parse(row.state_json).artifact_pins||{};
      const pin=pins[logicalKey];
      if(pin&&String(pin.artifact_id||'')===String(artifactId))affected.push({story_id:row.id,revision_id:row.current_revision_id,artifact_id:artifactId});
    }
    return affected;
  }

  #aliasReceiptHash(action,baseMetadataRevision) {
    return digest(canonicalJson({action,base_metadata_revision:baseMetadataRevision}));
  }

  async deleteArtifactAlias(ownerId,documentId,logicalKey,payload={}) {
    await this.library.getDocument(ownerId,documentId);
    const key=String(logicalKey||'');
    const requestId=String(payload.request_id||'').trim();
    const base=payload.base_metadata_revision;
    if(!key||key.length>240)throw new HttpError(400,'artifact_key_invalid','角色资料逻辑键无效。');
    if(!requestId||requestId.length>200)throw new HttpError(400,'artifact_alias_request_id_invalid','alias 回收必须提供 1 到 200 个字符的 request_id。');
    if(!Number.isInteger(base)||base<1)throw new HttpError(400,'artifact_alias_revision_invalid','base_metadata_revision 必须是正整数。');
    const requestHash=this.#aliasReceiptHash('delete',base);
    const readReceipt=()=>this.db.get('SELECT action,request_hash,metadata_revision FROM artifact_alias_lifecycle_receipts WHERE owner_id=? AND document_id=? AND logical_key=? AND request_id=?',[ownerId,documentId,key,requestId]);
    const prior=await readReceipt();
    if(prior){
      if(prior.action!=='delete'||prior.request_hash!==requestHash)throw new HttpError(409,'artifact_alias_request_conflict','该 request_id 已用于其他 alias 生命周期操作。');
      return {document_id:documentId,logical_key:key,deleted:true,metadata_revision:Number(prior.metadata_revision),already_applied:true,impact:[]};
    }
    const alias=await this.db.get(`SELECT x.*,a.id AS current_artifact_id,a.revision AS artifact_revision FROM artifact_aliases x
      JOIN artifacts a ON a.id=x.artifact_id WHERE x.owner_id=? AND x.document_id=? AND x.logical_key=?`,[ownerId,documentId,key]);
    if(!alias)throw new HttpError(404,'artifact_alias_not_found','作品卡 alias 不存在。');
    if(alias.deleted_at)throw new HttpError(409,'artifact_deleted','该 alias 已在回收站，请使用恢复接口。');
    if(base!==Number(alias.metadata_revision))throw new HttpError(409,'artifact_alias_revision_conflict','作品卡目录已变化，请刷新后再回收。');
    const impact=await this.#artifactAliasImpact(ownerId,documentId,key,alias.current_artifact_id);
    const stamp=now();
    const nextRevision=Number(alias.metadata_revision)+1;
    try {
      await this.db.batch([
        {sql:'UPDATE artifact_aliases SET deleted_at=?,updated_at=?,metadata_revision=? WHERE owner_id=? AND document_id=? AND logical_key=? AND deleted_at IS NULL AND metadata_revision=?',params:[stamp,stamp,nextRevision,ownerId,documentId,key,base],expectChanges:1},
        {sql:'INSERT INTO artifact_alias_lifecycle_receipts(owner_id,document_id,logical_key,request_id,action,request_hash,metadata_revision,created_at) VALUES(?,?,?, ?,\'delete\',?,?,?)',params:[ownerId,documentId,key,requestId,requestHash,nextRevision,stamp],expectChanges:1},
      ]);
    } catch(error) {
      const raced=await readReceipt();
      if(raced){if(raced.action!=='delete'||raced.request_hash!==requestHash)throw new HttpError(409,'artifact_alias_request_conflict','该 request_id 已用于其他 alias 生命周期操作。');return {document_id:documentId,logical_key:key,deleted:true,metadata_revision:Number(raced.metadata_revision),already_applied:true,impact:[]};}
      if(error.code==='EXPECT_CHANGES')throw new HttpError(409,'artifact_alias_revision_conflict','作品卡目录已变化，请刷新后再回收。');
      throw error;
    }
    return {document_id:documentId,logical_key:key,deleted:true,artifact_id:alias.current_artifact_id,artifact_revision:Number(alias.artifact_revision),metadata_revision:nextRevision,already_applied:false,impact};
  }

  async restoreArtifactAlias(ownerId,documentId,logicalKey,payload={}) {
    await this.library.getDocument(ownerId,documentId);
    const key=String(logicalKey||'');
    const requestId=String(payload.request_id||'').trim();
    const base=payload.base_metadata_revision;
    if(!key||key.length>240)throw new HttpError(400,'artifact_key_invalid','角色资料逻辑键无效。');
    if(!requestId||requestId.length>200)throw new HttpError(400,'artifact_alias_request_id_invalid','恢复 alias 必须提供 1 到 200 个字符的 request_id。');
    if(!Number.isInteger(base)||base<1)throw new HttpError(400,'artifact_alias_revision_invalid','base_metadata_revision 必须是正整数。');
    const requestHash=this.#aliasReceiptHash('restore',base);
    const readReceipt=()=>this.db.get('SELECT action,request_hash,metadata_revision FROM artifact_alias_lifecycle_receipts WHERE owner_id=? AND document_id=? AND logical_key=? AND request_id=?',[ownerId,documentId,key,requestId]);
    const prior=await readReceipt();
    if(prior){
      if(prior.action!=='restore'||prior.request_hash!==requestHash)throw new HttpError(409,'artifact_alias_request_conflict','该 request_id 已用于其他 alias 生命周期操作。');
      const current=await this.#readAlias(ownerId,documentId,key);
      return {document_id:documentId,logical_key:key,deleted:false,metadata_revision:Number(prior.metadata_revision),already_applied:true,artifact:await this.getArtifact(ownerId,current.artifact_id)};
    }
    const alias=await this.#readAlias(ownerId,documentId,key);
    if(!alias)throw new HttpError(404,'artifact_alias_not_found','回收站中不存在该作品卡 alias。');
    if(!alias.deleted_at)throw new HttpError(409,'artifact_alias_not_deleted','该 alias 当前未回收。');
    if(base!==Number(alias.metadata_revision))throw new HttpError(409,'artifact_alias_revision_conflict','回收站目录已变化，请刷新后恢复。');
    const stamp=now();
    const nextRevision=Number(alias.metadata_revision)+1;
    try {
      await this.db.batch([
        {sql:'UPDATE artifact_aliases SET deleted_at=NULL,updated_at=?,metadata_revision=? WHERE owner_id=? AND document_id=? AND logical_key=? AND deleted_at IS NOT NULL AND metadata_revision=?',params:[stamp,nextRevision,ownerId,documentId,key,base],expectChanges:1},
        {sql:'INSERT INTO artifact_alias_lifecycle_receipts(owner_id,document_id,logical_key,request_id,action,request_hash,metadata_revision,created_at) VALUES(?,?,?, ?,\'restore\',?,?,?)',params:[ownerId,documentId,key,requestId,requestHash,nextRevision,stamp],expectChanges:1},
      ]);
    } catch(error) {
      const raced=await readReceipt();
      if(raced){if(raced.action!=='restore'||raced.request_hash!==requestHash)throw new HttpError(409,'artifact_alias_request_conflict','该 request_id 已用于其他 alias 生命周期操作。');return {document_id:documentId,logical_key:key,deleted:false,metadata_revision:Number(raced.metadata_revision),already_applied:true,artifact:await this.getArtifact(ownerId,alias.artifact_id)};}
      if(error.code==='EXPECT_CHANGES')throw new HttpError(409,'artifact_alias_revision_conflict','回收站目录已变化，请刷新后恢复。');
      throw error;
    }
    return {document_id:documentId,logical_key:key,deleted:false,metadata_revision:nextRevision,already_applied:false,artifact:await this.getArtifact(ownerId,alias.artifact_id),impact:await this.#artifactAliasImpact(ownerId,documentId,key,alias.artifact_id)};
  }

  async #readAlias(ownerId,documentId,logicalKey) {
    return this.db.get('SELECT * FROM artifact_aliases WHERE owner_id=? AND document_id=? AND logical_key=?',[ownerId,documentId,logicalKey]);
  }

  async listWorkspaceCharacters(ownerId, workspaceId, {kind='candidate',offset=0,limit=80}={}) {
    await this.library.getWorkspace(ownerId, workspaceId);
    if (!['candidate','artifact'].includes(kind)) throw new HttpError(400,'depot_kind','请选择角色仓库类型。');
    const size=Math.min(100,Math.max(1,Math.trunc(Number(limit)||80)));
    const start=Math.max(0,Math.trunc(Number(offset)||0));
    const candidate=kind==='candidate';
    const rows=await this.db.all(candidate ?
      `SELECT c.id,c.status,c.document_id,c.source_revision,c.created_at,c.data_json,d.title AS document_title
       FROM generation_candidates c JOIN documents d ON d.id=c.document_id AND d.owner_id=c.owner_id
       JOIN workspace_documents wd ON wd.document_id=c.document_id
       WHERE c.owner_id=? AND wd.workspace_id=? AND c.status IN ('ready','partial','applied')
       AND COALESCE(json_extract(c.data_json,'$.workspace_id'),wd.workspace_id)=wd.workspace_id
       ORDER BY c.created_at DESC,c.id LIMIT ? OFFSET ?` :
      `SELECT a.id,a.status,a.document_id,a.revision,a.logical_key,a.data_json,d.title AS document_title
       FROM artifact_aliases x JOIN artifacts a ON a.id=x.artifact_id AND a.owner_id=x.owner_id AND a.document_id=x.document_id
       JOIN documents d ON d.id=a.document_id AND d.owner_id=a.owner_id
       JOIN workspace_documents wd ON wd.document_id=a.document_id
       WHERE a.owner_id=? AND wd.workspace_id=? AND x.deleted_at IS NULL AND x.logical_key NOT LIKE 'chapter:%'
       ORDER BY x.updated_at DESC,a.id LIMIT ? OFFSET ?`,
      [ownerId,workspaceId,size+1,start]);
    return {items:rows.slice(0,size).map(({data_json,...row})=>{
      const data=JSON.parse(data_json);
      return {...row,kind,data_hash:digest(data_json),data:candidate?data:{character:data}};
    }),more:rows.length>size};
  }

  // Read a specific version. The guard runs in the same transaction as story creation or the roster edit.
  async prepareWorkspaceRole(ownerId, workspaceId, targetId, ref) {
    if (!ref?.id || !['candidate','artifact','template'].includes(ref.kind)) throw new HttpError(400,'workspace_role_invalid','请选择工作区中的角色。');
    const conflict=()=>new HttpError(409,'workspace_role_changed','角色或工作区已变化，请重新打开仓库。');
    const params=[workspaceId,targetId,ownerId];
    let condition, card, documentId=null, version;
    if (ref.kind==='template') {
      const template=await this.getTemplate(ownerId,ref.id);
      if (template.kind!=='character'||(template.workspace_id && template.workspace_id!==workspaceId)||template.current_revision!==ref.revision) throw conflict();
      card=template.data.character||template.data;
      version=template.current_revision;
      condition='EXISTS(SELECT 1 FROM character_templates WHERE owner_id=? AND id=? AND current_revision=? AND deleted_at IS NULL)';
      params.push(ownerId,ref.id,version);
    } else {
      const candidate=ref.kind==='candidate';
      const row=await this.db.get(candidate ?
        "SELECT * FROM generation_candidates WHERE owner_id=? AND id=? AND status IN ('ready','applied')" :
        "SELECT * FROM artifacts WHERE owner_id=? AND id=? AND status='ready' AND logical_key NOT LIKE 'chapter:%'",[ownerId,ref.id]);
      if(!row || digest(row.data_json)!==ref.data_hash)throw conflict();
      const data=JSON.parse(row.data_json);
      if(candidate && data.workspace_id && data.workspace_id!==workspaceId)throw conflict();
      documentId=row.document_id;
      card=candidate?data.character:data;
      version=ref.data_hash;
      const attached=await this.db.get('SELECT d.source_revision FROM workspace_documents w JOIN documents d ON d.id=w.document_id WHERE w.workspace_id=? AND d.id=? AND d.owner_id=?',[workspaceId,documentId,ownerId]);
      if(!attached || (candidate && attached.source_revision!==row.source_revision))throw conflict();
      condition='EXISTS(SELECT 1 FROM workspace_documents WHERE workspace_id=? AND document_id=?) AND ';
      params.push(workspaceId,documentId);
      if(candidate){
        condition+='EXISTS(SELECT 1 FROM generation_candidates c JOIN documents d ON d.id=c.document_id AND d.owner_id=c.owner_id WHERE c.owner_id=? AND c.id=? AND c.document_id=? AND c.status=? AND c.data_json=? AND c.source_revision=d.source_revision)';
        params.push(ownerId,ref.id,documentId,row.status,row.data_json);
      } else {
        condition+='EXISTS(SELECT 1 FROM artifact_aliases WHERE owner_id=? AND document_id=? AND artifact_id=? AND deleted_at IS NULL)';
        params.push(ownerId,documentId,ref.id);
      }
    }
    const converted=card?.fixed?{...card,id:card.id||randomUUID()}:toGroupedCard(card || {},{idFactory:randomUUID}).payload;
    if(!converted?.fixed?.name || !validateCard(converted).valid)throw new HttpError(422,'workspace_card_invalid','该角色资料尚不完整，请先补全。');
    const guard={sql:'UPDATE workspace_documents SET created_at=created_at WHERE workspace_id=? AND document_id=? AND EXISTS(SELECT 1 FROM workspaces WHERE id=workspace_documents.workspace_id AND owner_id=?) AND '+condition,params,expectChanges:1};
    const origin={kind:ref.kind,id:ref.id,version,document_id:documentId,workspace_id:workspaceId};
    return {card:converted,guard,origin};
  }

  async listTemplates(ownerId, workspaceId='', trash=false) {
    if(workspaceId)await this.library.getWorkspace(ownerId,workspaceId);
    const rows=await this.db.all(`SELECT t.*,r.data_json,r.content_hash FROM character_templates t
      JOIN template_revisions r ON r.template_id=t.id AND r.revision=t.current_revision
      WHERE t.owner_id=? AND t.deleted_at IS ${trash?'NOT NULL':'NULL'} ORDER BY t.updated_at DESC`,[ownerId]);
    return rows.map(({data_json,content_hash,...row})=>unpackTemplate(row,{data_json,content_hash}))
      .filter(item=>!workspaceId||!item.workspace_id||item.workspace_id===workspaceId);
  }

  async listTemplateTrash(ownerId,workspaceId='') {
    return this.listTemplates(ownerId,workspaceId,true);
  }

  async getTemplate(ownerId, id) {
    const row = await this.db.get('SELECT * FROM character_templates WHERE owner_id=? AND id=? AND deleted_at IS NULL', [ownerId,id]);
    if (!row) throw new HttpError(404, 'template_not_found', '角色模板不存在。');
    const revision = await this.db.get('SELECT * FROM template_revisions WHERE template_id=? AND revision=?', [id,row.current_revision]);
    return unpackTemplate(row,revision);
  }

  async saveTemplate(ownerId, payload, id = randomUUID()) {
    const existing = await this.db.get('SELECT * FROM character_templates WHERE owner_id=? AND id=?', [ownerId,id]);
    if(existing?.deleted_at)throw new HttpError(409,'template_deleted','该模板已移入回收站；请显式恢复后再保存。');
    const baseRevision = payload.base_revision == null ? null : Number(payload.base_revision);
    if (existing && baseRevision !== existing.current_revision) throw new HttpError(409, 'template_revision_conflict', '模板已在其他页面更新。');
    if (!existing && baseRevision != null && baseRevision !== 0) throw new HttpError(409, 'template_revision_conflict', '模板版本不存在。');
    const name = String(payload.name || '').trim();
    if (!name || name.length > 120) throw new HttpError(400, 'template_name_invalid', '模板名称不能为空且不能超过 120 个字符。');
    const kind = String(payload.kind || 'character');
    if (!['character', 'decision'].includes(kind)) throw new HttpError(422, 'template_kind_unsupported', '模板类型不受支持。');
    let dataJson;
    if (kind === 'decision') {
      try { dataJson = objectJson(validateDecisionTemplate(payload.data), '规则卡模板'); }
      catch (error) {
        if (error instanceof HttpError) throw error;
        throw new HttpError(422, 'decision_template_invalid', error.message || '规则卡模板无效。');
      }
    } else dataJson = objectJson(payload.data, '模板资料');
    // Keep old unscoped templates readable without changing the portable backup schema.
    const prior=existing ? await this.getTemplate(ownerId,id) : null;
    const workspaceId=prior ? prior.workspace_id : payload.workspace_id;
    if(prior?.workspace_id && payload.workspace_id && prior.workspace_id!==payload.workspace_id)
      throw new HttpError(409,'template_workspace_mismatch','模板来自其他工作区。');
    if(workspaceId){
      await this.library.getWorkspace(ownerId,workspaceId);
      dataJson=objectJson({format:'chuanshu.workspace-template.v1',workspace_id:workspaceId,payload:JSON.parse(dataJson)},'工作区模板');
    }
    const hash = digest(dataJson);
    const revision = existing ? existing.current_revision + 1 : 1;
    const stamp = now();
    const statements = existing ? [
      { sql: 'INSERT INTO template_revisions(template_id,revision,data_json,content_hash,created_at) VALUES(?,?,?,?,?)', params: [id,revision,dataJson,hash,stamp] },
      { sql: 'UPDATE character_templates SET name=?,kind=?,current_revision=?,updated_at=? WHERE owner_id=? AND id=? AND current_revision=? AND deleted_at IS NULL', params: [name,kind,revision,stamp,ownerId,id,existing.current_revision], expectChanges: 1 }
    ] : [
      { sql: 'INSERT INTO character_templates(id,owner_id,name,kind,current_revision,created_at,updated_at) VALUES(?,?,?,?,1,?,?)', params: [id,ownerId,name,kind,stamp,stamp] },
      { sql: 'INSERT INTO template_revisions(template_id,revision,data_json,content_hash,created_at) VALUES(?,?,?,?,?)', params: [id,1,dataJson,hash,stamp] }
    ];
    try { await this.db.batch(statements); }
    catch (error) { if (error.code === 'EXPECT_CHANGES') throw new HttpError(409, 'template_revision_conflict', '模板已在其他页面更新。'); throw error; }
    return this.getTemplate(ownerId,id);
  }

  async instantiate(ownerId, templateId, documentId, payload = {}) {
    const template = await this.getTemplate(ownerId,templateId);
    if (template.kind !== 'character') throw new HttpError(422, 'template_instance_target_required', '规则卡模板必须实例化到指定故事，不能保存为作品角色资料。');
    if(template.workspace_id){
      const attached=await this.db.get('SELECT 1 AS ok FROM workspace_documents WHERE workspace_id=? AND document_id=?',[template.workspace_id,documentId]);
      if(!attached || template.workspace_id!==payload.workspace_id)throw new HttpError(409,'template_workspace_mismatch','请在模板所属的工作区使用。');
    }
    const character = structuredClone(template.data);
    const instanceId = randomUUID();
    if (character.kind === 'character' && character.character && typeof character.character === 'object') character.character.id = instanceId;
    else character.id = instanceId;
    const converted = toGroupedCard(character, { idFactory: () => instanceId });
    if (!converted.success || !validateCard(converted.payload).valid) throw new HttpError(422, 'template_card_invalid', '模板不是受支持的角色卡，无法实例化。');
    // Adapter metadata may carry optional undefined markers in memory; card
    // artifacts are JSON documents, so normalize through JSON before hashing.
    const instance = JSON.parse(JSON.stringify(converted.payload));
    instance.id = instanceId;
    instance.extra = { ...(instance.extra && typeof instance.extra === 'object' ? instance.extra : {}), web_origin_template: { id: template.id, revision: template.current_revision } };
    return this.saveArtifact(ownerId,documentId,{ logical_key: payload.logical_key || `character:${instanceId}`, data: instance, base_revision: 0 });
  }

  async deleteTemplate(ownerId, id, payload = {}) {
    if(!payload||typeof payload!=='object'||Array.isArray(payload)||Object.keys(payload).some((key)=>!['request_id','base_metadata_revision'].includes(key)))throw new HttpError(400,'template_lifecycle_request_invalid','模板删除请求包含无效字段。');
    const template=await this.db.get('SELECT * FROM character_templates WHERE owner_id=? AND id=?',[ownerId,id]);
    if(!template)throw new HttpError(404,'template_not_found','角色模板不存在。');
    if(payload.request_id&&(!Number.isInteger(payload.base_metadata_revision)||payload.base_metadata_revision<1))throw new HttpError(400,'template_metadata_revision_invalid','带 request_id 的删除请求必须提供正整数 base_metadata_revision。');
    const base=payload.base_metadata_revision==null?Number(template.metadata_revision):payload.base_metadata_revision;
    if(!Number.isInteger(base)||base<1)throw new HttpError(400,'template_metadata_revision_invalid','base_metadata_revision 必须是正整数。');
    const requestId=String(payload.request_id||randomUUID()).trim();
    if(!requestId||requestId.length>200)throw new HttpError(400,'template_request_id_invalid','request_id 必须为 1 到 200 个字符。');
    const requestHash=digest(canonicalJson({action:'delete',base_metadata_revision:base}));
    const readReceipt=()=>this.db.get('SELECT action,request_hash,metadata_revision FROM template_lifecycle_receipts WHERE owner_id=? AND template_id=? AND request_id=?',[ownerId,id,requestId]);
    const prior=await readReceipt();
    if(prior){if(prior.action!=='delete'||prior.request_hash!==requestHash)throw new HttpError(409,'template_request_conflict','该 request_id 已用于其他模板生命周期操作。');return {id,deleted:true,metadata_revision:Number(prior.metadata_revision),already_applied:true};}
    if(template.deleted_at)throw new HttpError(409,'template_deleted','该模板已在回收站。');
    if(base!==Number(template.metadata_revision))throw new HttpError(409,'template_metadata_revision_conflict','模板目录已变化，请刷新后再删除。');
    const stamp=now(),nextRevision=base+1;
    try {
      await this.db.batch([
        {sql:'UPDATE character_templates SET deleted_at=?,updated_at=?,metadata_revision=? WHERE owner_id=? AND id=? AND deleted_at IS NULL AND metadata_revision=?',params:[stamp,stamp,nextRevision,ownerId,id,base],expectChanges:1},
        {sql:'INSERT INTO template_lifecycle_receipts(owner_id,template_id,request_id,action,request_hash,metadata_revision,created_at) VALUES(?,?,?,\'delete\',?,?,?)',params:[ownerId,id,requestId,requestHash,nextRevision,stamp],expectChanges:1},
      ]);
    } catch(error) {
      const raced=await readReceipt();
      if(raced){if(raced.action!=='delete'||raced.request_hash!==requestHash)throw new HttpError(409,'template_request_conflict','该 request_id 已用于其他模板生命周期操作。');return {id,deleted:true,metadata_revision:Number(raced.metadata_revision),already_applied:true};}
      if(error.code==='EXPECT_CHANGES')throw new HttpError(409,'template_metadata_revision_conflict','模板目录已变化，请刷新后再删除。');
      throw error;
    }
    return {id,deleted:true,metadata_revision:nextRevision,already_applied:false};
  }

  async restoreTemplate(ownerId,id,payload={}) {
    if(!payload||typeof payload!=='object'||Array.isArray(payload)||Object.keys(payload).some((key)=>!['request_id','base_metadata_revision'].includes(key)))throw new HttpError(400,'template_lifecycle_request_invalid','模板恢复请求包含无效字段。');
    const requestId=String(payload.request_id||'').trim(),base=payload.base_metadata_revision;
    if(!requestId||requestId.length>200)throw new HttpError(400,'template_request_id_invalid','模板恢复必须提供 1 到 200 个字符的 request_id。');
    if(!Number.isInteger(base)||base<1)throw new HttpError(400,'template_metadata_revision_invalid','base_metadata_revision 必须是正整数。');
    const requestHash=digest(canonicalJson({action:'restore',base_metadata_revision:base}));
    const readReceipt=()=>this.db.get('SELECT action,request_hash FROM template_lifecycle_receipts WHERE owner_id=? AND template_id=? AND request_id=?',[ownerId,id,requestId]);
    const prior=await readReceipt();
    if(prior){if(prior.action!=='restore'||prior.request_hash!==requestHash)throw new HttpError(409,'template_request_conflict','该 request_id 已用于其他模板生命周期操作。');return this.getTemplate(ownerId,id);}
    const template=await this.db.get('SELECT * FROM character_templates WHERE owner_id=? AND id=? AND deleted_at IS NOT NULL',[ownerId,id]);
    if(!template)throw new HttpError(404,'template_trash_not_found','回收站中不存在该模板。');
    if(base!==Number(template.metadata_revision))throw new HttpError(409,'template_metadata_revision_conflict','回收站目录已变化，请刷新后恢复。');
    const stamp=now(),nextRevision=base+1;
    try {
      await this.db.batch([
        {sql:'UPDATE character_templates SET deleted_at=NULL,updated_at=?,metadata_revision=? WHERE owner_id=? AND id=? AND deleted_at IS NOT NULL AND metadata_revision=?',params:[stamp,nextRevision,ownerId,id,base],expectChanges:1},
        {sql:'INSERT INTO template_lifecycle_receipts(owner_id,template_id,request_id,action,request_hash,metadata_revision,created_at) VALUES(?,?,?,\'restore\',?,?,?)',params:[ownerId,id,requestId,requestHash,nextRevision,stamp],expectChanges:1},
      ]);
    } catch(error) {
      const raced=await readReceipt();
      if(raced){if(raced.action!=='restore'||raced.request_hash!==requestHash)throw new HttpError(409,'template_request_conflict','该 request_id 已用于其他模板生命周期操作。');return this.getTemplate(ownerId,id);}
      if(error.code==='EXPECT_CHANGES')throw new HttpError(409,'template_metadata_revision_conflict','回收站目录已变化，请刷新后恢复。');
      throw error;
    }
    return this.getTemplate(ownerId,id);
  }
}
