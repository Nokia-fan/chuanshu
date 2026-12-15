import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { HttpError } from '../http/errors.mjs';
import { encryptSecret, decryptSecret } from '../security/secrets.mjs';

const now = () => new Date().toISOString();
const defaultSource = path.join(os.homedir(),'.local','share','godot','app_userdata','穿书','ai_connections.json');

function normalizeBaseUrl(value) {
  let parsed;
  try { parsed = new URL(value); } catch { throw new HttpError(400, 'invalid_base_url', 'API 地址无效。'); }
  if (!['https:', 'http:'].includes(parsed.protocol) || parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new HttpError(400, 'invalid_base_url', 'API 地址必须是无凭据的 HTTP 或 HTTPS 根路径。');
  }
  if (parsed.protocol === 'http:' && !['localhost','127.0.0.1','::1'].includes(parsed.hostname) && process.env.CHUANSHU_WEB_ALLOW_INSECURE_PROVIDER !== '1') {
    throw new HttpError(400, 'insecure_base_url', '远程 AI 连接必须使用 HTTPS。');
  }
  return parsed.href.replace(/\/$/, '').replace(/\/chat\/completions\/?$/i, '');
}

export class ConnectionService {
  constructor({ db, secretKey }) { this.db = db; this.secretKey = secretKey; }

  async list(ownerId) {
    const rows = await this.db.all('SELECT * FROM connections WHERE owner_id=? ORDER BY created_at', [ownerId]);
    return rows.map((row) => this.#public(row));
  }

  #public(row) {
    return {
      id: row.id, name: row.name, provider: row.provider, base_url: row.base_url,
      chat_model: row.chat_model, rewrite_model: row.rewrite_model, embedding_model: row.embedding_model,
      options: JSON.parse(row.options_json || '{}'), hasKey: Boolean(row.secret_ref), enabled: Boolean(row.enabled),
      revision: row.revision, created_at: row.created_at, updated_at: row.updated_at
    };
  }

  async get(ownerId, id) {
    const row = await this.db.get('SELECT * FROM connections WHERE id=? AND owner_id=?', [id,ownerId]);
    if (!row) throw new HttpError(404, 'connection_not_found', 'AI 连接不存在。');
    return row;
  }

  async save(ownerId, payload, id = randomUUID(), baseRevision = null) {
    const stamp = now();
    const current = baseRevision == null ? null : await this.get(ownerId, id);
    if (current && current.revision !== Number(baseRevision)) throw new HttpError(409, 'revision_conflict', 'AI 连接已在其他页面更新。');
    const name = String(payload.name || '').trim();
    const provider = String(payload.provider || 'openai-compatible').trim();
    const baseUrl = normalizeBaseUrl(payload.base_url || '');
    const chatModel = String(payload.chat_model || '').trim();
    if (!name || name.length > 120 || !chatModel || chatModel.length > 240) throw new HttpError(400, 'invalid_connection', '连接名称和聊天模型不能为空。');
    const options = JSON.stringify(payload.options && typeof payload.options === 'object' ? payload.options : {});
    let secretRef = current?.secret_ref || null;
    const apiKey = typeof payload.api_key === 'string' ? payload.api_key.trim() : '';
    const secretRows = [];
    if (apiKey) {
      const secret = encryptSecret(this.secretKey, apiKey);
      secretRef = secret.secret_ref;
      secretRows.push({ sql: 'INSERT INTO connection_secrets(secret_ref,owner_id,ciphertext,iv,auth_tag,updated_at) VALUES(?,?,?,?,?,?)', params: [secret.secret_ref,ownerId,secret.ciphertext,secret.iv,secret.auth_tag,stamp] });
    }
    const revision = current ? current.revision + 1 : 1;
    const statement = current
      ? { sql: 'UPDATE connections SET name=?,provider=?,base_url=?,chat_model=?,rewrite_model=?,embedding_model=?,options_json=?,secret_ref=?,enabled=?,revision=?,updated_at=? WHERE id=? AND owner_id=? AND revision=?', params: [name,provider,baseUrl,chatModel,String(payload.rewrite_model||''),String(payload.embedding_model||''),options,secretRef,payload.enabled === false ? 0 : 1,revision,stamp,id,ownerId,current.revision] }
      : { sql: 'INSERT INTO connections(id,owner_id,name,provider,base_url,chat_model,rewrite_model,embedding_model,options_json,secret_ref,enabled,revision,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)', params: [id,ownerId,name,provider,baseUrl,chatModel,String(payload.rewrite_model||''),String(payload.embedding_model||''),options,secretRef,payload.enabled === false ? 0 : 1,revision,stamp,stamp] };
    const results = await this.db.batch([...secretRows, statement]);
    if (current && results.at(-1).changes !== 1) throw new HttpError(409, 'revision_conflict', 'AI 连接已在其他页面更新。');
    const row = await this.get(ownerId, id);
    return this.#public(row);
  }

  async delete(ownerId, id) {
    const row = await this.get(ownerId, id);
    await this.db.batch([
      ...(row.secret_ref ? [{ sql: 'DELETE FROM connection_secrets WHERE secret_ref=? AND owner_id=?', params: [row.secret_ref,ownerId] }] : []),
      { sql: 'DELETE FROM connections WHERE id=? AND owner_id=?', params: [id,ownerId] },
      { sql: "DELETE FROM preferences WHERE owner_id=? AND key IN ('active_connection_id','generation_connection_id') AND value_json=?", params: [ownerId,JSON.stringify(id)] }
    ]);
  }

  async setActive(ownerId, id) {
    await this.get(ownerId, id);
    await this.db.run(`INSERT INTO preferences(owner_id,key,value_json,revision,updated_at) VALUES(?,'active_connection_id',?,1,?)
      ON CONFLICT(owner_id,key) DO UPDATE SET value_json=excluded.value_json,revision=preferences.revision+1,updated_at=excluded.updated_at`, [ownerId,JSON.stringify(id),now()]);
  }

  async active(ownerId, purpose = 'chat') {
    const preference = await this.db.get("SELECT value_json FROM preferences WHERE owner_id=? AND key='active_connection_id'", [ownerId]);
    let row = preference ? await this.db.get('SELECT * FROM connections WHERE id=? AND owner_id=? AND enabled=1', [JSON.parse(preference.value_json),ownerId]) : null;
    if (!row) row = await this.db.get('SELECT * FROM connections WHERE owner_id=? AND enabled=1 ORDER BY created_at LIMIT 1', [ownerId]);
    if (!row) throw new HttpError(422, 'connection_not_configured', '尚未设置可用 AI 连接。');
    const apiKey = await this.#secret(row, ownerId);
    return { ...this.#public(row), api_key: apiKey, model: purpose === 'rewrite' && row.rewrite_model ? row.rewrite_model : row.chat_model };
  }

  async forRequest(ownerId, id, purpose = 'chat') {
    const row = await this.get(ownerId, id);
    if (!row.enabled) throw new HttpError(422, 'connection_disabled', 'AI 连接已停用。');
    const apiKey = await this.#secret(row, ownerId);
    return { ...this.#public(row), api_key: apiKey, model: purpose === 'rewrite' && row.rewrite_model ? row.rewrite_model : row.chat_model };
  }

  async generationDefaults(ownerId, workspaceId) {
    const choice = await this.db.get("SELECT value_json FROM preferences WHERE owner_id=? AND key='generation_connection_id'",[ownerId]);
    const profile = workspaceId && await this.db.get('SELECT p.chat_connection_id FROM workspace_ai_profiles p JOIN workspaces w ON w.id=p.workspace_id WHERE w.owner_id=? AND p.workspace_id=?',[ownerId,workspaceId]);
    return {custom:choice ? JSON.parse(choice.value_json) : '', chat:profile?.chat_connection_id || ''};
  }

  async snapshot(ownerId, id = '', purpose = 'chat', generation = null) {
    if (!id && generation) {
      const defaults = await this.generationDefaults(ownerId,generation.workspaceId);
      id = defaults.custom || defaults.chat;
    }
    const selected = id ? await this.get(ownerId,id) : await this.#activeRow(ownerId);
    if (!selected.enabled) throw new HttpError(422,'connection_disabled','AI 连接已停用。');
    if (!selected.secret_ref) throw new HttpError(422,'connection_key_missing','AI 连接没有密钥。');
    return { ...this.#public(selected), secret_ref:selected.secret_ref, purpose, model:purpose==='rewrite'&&selected.rewrite_model?selected.rewrite_model:selected.chat_model };
  }

  async fromSnapshot(ownerId, snapshot) {
    const secret = await this.db.get('SELECT ciphertext,iv,auth_tag FROM connection_secrets WHERE secret_ref=? AND owner_id=?', [snapshot.secret_ref,ownerId]);
    if (!secret) throw new HttpError(503,'connection_secret_missing','冻结的 AI 连接密钥不可用。');
    return { ...snapshot, api_key:decryptSecret(this.secretKey,secret) };
  }

  async #activeRow(ownerId) {
    const preference = await this.db.get("SELECT value_json FROM preferences WHERE owner_id=? AND key='active_connection_id'", [ownerId]);
    let row = preference ? await this.db.get('SELECT * FROM connections WHERE id=? AND owner_id=? AND enabled=1', [JSON.parse(preference.value_json),ownerId]) : null;
    if (!row) row = await this.db.get('SELECT * FROM connections WHERE owner_id=? AND enabled=1 ORDER BY created_at LIMIT 1', [ownerId]);
    if (!row) throw new HttpError(422,'connection_not_configured','尚未设置可用 AI 连接。');
    return row;
  }

  async #secret(row, ownerId) {
    if (!row.secret_ref) throw new HttpError(422, 'connection_key_missing', 'AI 连接没有密钥。');
    const secret = await this.db.get('SELECT ciphertext,iv,auth_tag FROM connection_secrets WHERE secret_ref=? AND owner_id=?', [row.secret_ref,ownerId]);
    if (!secret) throw new HttpError(503, 'connection_secret_missing', 'AI 连接密钥不可用。');
    return decryptSecret(this.secretKey, secret);
  }

  async importGodotConnections(ownerId) {
    const filePath = process.env.CHUANSHU_GODOT_CONNECTIONS_PATH || defaultSource;
    let parsed;
    try { parsed = JSON.parse(await readFile(filePath, 'utf8')); }
    catch { throw new HttpError(404, 'legacy_connections_missing', '没有找到可导入的本机 AI 连接配置。'); }
    if (parsed?.schema_version !== 1 || !Array.isArray(parsed.connections)) throw new HttpError(422, 'legacy_connections_invalid', '本机 AI 连接文件格式不受支持。');
    const rows = [];
    for (const source of parsed.connections) {
      const name = String(source.name || '导入连接').slice(0,120);
      const id = `godot_${String(source.id || randomUUID()).replace(/[^a-zA-Z0-9_-]/g,'').slice(0,100)}`;
      const existing = await this.db.get('SELECT id FROM connections WHERE owner_id=? AND id=?', [ownerId,id]);
      const saved = await this.save(ownerId, {
        name, provider: source.provider || 'openai-compatible', base_url: source.base_url,
        chat_model: source.chat_model || '', rewrite_model: source.rewrite_model || '',
        embedding_model: source.embedding_model || '', enabled: source.enabled !== false,
        api_key: typeof source.api_key === 'string' ? source.api_key : ''
      }, id, existing ? Number((await this.get(ownerId,id)).revision) : null);
      rows.push(saved);
    }
    const activeSource = parsed.connections.find((row) => row.id === parsed.active_connection_id);
    const activeId = activeSource ? `godot_${String(activeSource.id).replace(/[^a-zA-Z0-9_-]/g,'').slice(0,100)}` : '';
    if (activeId && rows.some((row) => row.id === activeId)) await this.setActive(ownerId, activeId);
    return { imported: rows.length, active_connection_id: activeId, connections: rows };
  }
}
