import { createHash } from 'node:crypto';
import { HttpError } from '../http/errors.mjs';
import { canonicalJson } from '../../shared/schema/canonical.mjs';

const now = () => new Date().toISOString();
const digest = (value) => createHash('sha256').update(value).digest('hex');
const stableId = (prefix, value) => `${prefix}_${digest(value).slice(0, 40)}`;
const isRecord = (value) => value && typeof value === 'object' && !Array.isArray(value);

function normalizedArguments(raw) {
  if (isRecord(raw)) return { value: raw, canonical: canonicalJson(raw) };
  if (typeof raw === 'string') {
    try {
      const value = JSON.parse(raw);
      if (isRecord(value)) return { value, canonical: canonicalJson(value) };
    } catch {}
  }
  return { value: null, canonical: typeof raw === 'string' ? raw : canonicalJson(raw ?? null) };
}

export class AssistantOperationStore {
  constructor(db) { this.db = db; }

  responseId(ownerId, sessionId, assistantTurnId, round) {
    return stableId('ares', canonicalJson([ownerId, sessionId, assistantTurnId, round]));
  }

  async getResponse(ownerId, sessionId, assistantTurnId, round) {
    return this.db.get('SELECT * FROM assistant_responses WHERE owner_id=? AND session_id=? AND assistant_turn_id=? AND round=?', [ownerId, sessionId, assistantTurnId, round]);
  }

  async listOperations(ownerId, responseId) {
    return this.db.all('SELECT * FROM assistant_operations WHERE owner_id=? AND response_id=? ORDER BY action_ordinal', [ownerId, responseId]);
  }

  async listTurnOperations(ownerId, sessionId, assistantTurnId) {
    return this.db.all('SELECT * FROM assistant_operations WHERE owner_id=? AND session_id=? AND assistant_turn_id=? ORDER BY created_at,response_id,action_ordinal', [ownerId, sessionId, assistantTurnId]);
  }

  async persistResponse({ ownerId, sessionId, messageId, assistantTurnId, round, response, usage, contextRevisionId, baseEpoch, jobId }) {
    const responseId = this.responseId(ownerId, sessionId, assistantTurnId, round);
    const calls = Array.isArray(response?.tool_calls) ? response.tool_calls : [];
    const normalized = {
      content: String(response?.content || ''),
      tool_calls: calls.map((call) => ({
        id: String(call?.id || ''),
        type: String(call?.type || 'function'),
        function: { name: String(call?.function?.name || ''), arguments: typeof call?.function?.arguments === 'string' ? call.function.arguments : canonicalJson(call?.function?.arguments ?? {}) }
      })),
      model: String(response?.model || ''),
      finish_reason: String(response?.finish_reason || 'unknown'),
      attempt_id: String(response?.attempt_id || '')
    };
    const responseJson = canonicalJson(normalized);
    const responseHash = digest(responseJson);
    const stamp = now();
    const statements = [{
      sql: 'INSERT OR IGNORE INTO assistant_responses(response_id,owner_id,session_id,assistant_turn_id,round,provider_attempt_id,response_json,response_hash,usage_json,created_at) VALUES(?,?,?,?,?,?,?,?,?,?)',
      params: [responseId, ownerId, sessionId, assistantTurnId, round, normalized.attempt_id || null, responseJson, responseHash, canonicalJson(usage || {}), stamp]
    }];
    const operationIds = [];
    for (const [ordinal, call] of calls.entries()) {
      const { canonical: argsCanonical } = normalizedArguments(call?.function?.arguments);
      const identity = canonicalJson([ownerId, sessionId, assistantTurnId, responseId, ordinal]);
      const operationId = stableId('aop', identity);
      operationIds.push(operationId);
      statements.push({
        sql: 'INSERT OR IGNORE INTO assistant_operations(operation_id,owner_id,session_id,message_id,assistant_turn_id,response_id,action_ordinal,wire_call_id,tool_name,args_json,args_hash,status,context_revision_id,base_epoch,job_id,receipt_json,error_json,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
        params: [operationId, ownerId, sessionId, messageId, assistantTurnId, responseId, ordinal, String(call?.id || ''), String(call?.function?.name || ''), normalizedArguments(call?.function?.arguments).value == null ? null : canonicalJson(normalizedArguments(call?.function?.arguments).value), digest(argsCanonical), 'queued', contextRevisionId || null, Math.max(0, Number(baseEpoch) || 0), jobId || null, null, null, stamp, stamp]
      });
    }
    await this.db.batch(statements);
    const stored = await this.db.get('SELECT response_hash FROM assistant_responses WHERE response_id=? AND owner_id=? AND session_id=?', [responseId, ownerId, sessionId]);
    if (!stored || stored.response_hash !== responseHash) throw new HttpError(409, 'assistant_response_conflict', '助手响应编号已关联不同的已保存响应。');
    const operations = await this.listOperations(ownerId, responseId);
    if (operations.length !== operationIds.length || operations.some((operation, index) => operation.operation_id !== operationIds[index])) {
      throw new HttpError(409, 'assistant_operation_conflict', '助手操作编号已关联不同的参数。');
    }
    for (const [ordinal, call] of calls.entries()) {
      const { canonical: argsCanonical } = normalizedArguments(call?.function?.arguments);
      if (operations[ordinal].args_hash !== digest(argsCanonical)) throw new HttpError(409, 'assistant_operation_conflict', '助手操作编号已关联不同的参数。');
    }
    return { response_id: responseId, response: normalized, operations };
  }

  async recordOperation(ownerId, sessionId, operationId, { status, receipt = null, error = null } = {}) {
    if (!['queued','running','completed','applied','failed','conflict','unknown','cancelled'].includes(status)) throw new TypeError('Invalid assistant operation status.');
    const existing = await this.db.get('SELECT status,receipt_json FROM assistant_operations WHERE operation_id=? AND owner_id=? AND session_id=?', [operationId, ownerId, sessionId]);
    if (!existing) throw new HttpError(404, 'assistant_operation_not_found', '助手操作记录不存在。');
    if (['completed','applied'].includes(existing.status)) return existing;
    const receiptJson = receipt == null ? null : canonicalJson(receipt);
    const errorJson = error == null ? null : canonicalJson(error);
    await this.db.run('UPDATE assistant_operations SET status=?,receipt_json=?,error_json=?,updated_at=? WHERE operation_id=? AND owner_id=? AND session_id=?', [status, receiptJson, errorJson, now(), operationId, ownerId, sessionId]);
    return { status, receipt_json: receiptJson };
  }
}
