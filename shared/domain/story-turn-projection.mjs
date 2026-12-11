const AUDIT_TYPES = new Set(['edit', 'navigation', 'assistant_action_receipt']);
const RECEIPT_TYPES = new Set(['turn_receipt', 'story_turn_receipt']);
const STATE_CHANGE_TYPES = new Set(['state_change', 'state_changes', 'state_change_receipt']);
const PROJECTED_TYPES = new Set(['action', 'narrative', 'reply', ...AUDIT_TYPES, ...RECEIPT_TYPES, ...STATE_CHANGE_TYPES]);
const PROJECTED_NOTICE_TYPES = new Set(['clothing_locked']);

function isProjectedMessage(message) {
  const type = String(message?.type || '');
  return PROJECTED_TYPES.has(type)
    || type === 'notice' && PROJECTED_NOTICE_TYPES.has(String(message.notice_type || ''));
}

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function cleanId(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : '';
}

function parseJson(value) {
  if (typeof value !== 'string') return value;
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
}

function turnIdOf(message) {
  return cleanId(message?.turn_id)
    || cleanId(message?.turnId)
    || cleanId(message?.turn_receipt?.turn_id)
    || cleanId(message?.receipt?.turn_id);
}

function messageIdsOf(message) {
  return [message?.id, message?.message_id, message?.messageId].map(cleanId).filter(Boolean);
}

function callInfoObjects(message) {
  return [
    message?.call_info,
    message?.turn_receipt?.call_info,
    message?.receipt?.call_info,
    message?.metadata?.call_info,
    message?.metadata?.turn_receipt?.call_info,
    message?.metadata?.receipt?.call_info,
  ].filter(isRecord);
}

function attemptIdsOf(message) {
  const ids = [message?.attempt_id, message?.attemptId, ...(Array.isArray(message?.attempt_ids) ? message.attempt_ids : [])];
  for (const callInfo of callInfoObjects(message)) {
    ids.push(callInfo.attempt_id, ...(Array.isArray(callInfo.attempt_ids) ? callInfo.attempt_ids : []));
  }
  return [...new Set(ids.map(cleanId).filter(Boolean))];
}

function createTurn(turnId = null, legacyIndex = null) {
  return {
    turn_id: turnId,
    action: null,
    narrative: null,
    replies: [],
    notices: [],
    state_changes: [],
    usage: [],
    audit_entries: [],
    legacy: turnId === null,
    ...(legacyIndex === null ? {} : { legacy_index: legacyIndex }),
  };
}

function projectAuditEntry(message) {
  const entry = {
    type: message.type,
    content: typeof message.content === 'string' ? message.content : '',
    timestamp: message.timestamp ?? null,
  };
  for (const key of [
    'id', 'turn_id', 'speaker_id', 'display_name', 'character_id', 'assistant_action_id',
    'action_id', 'action_index', 'status', 'revision', 'from_revision', 'to_revision',
    'checkpoint_id',
  ]) {
    if (message[key] !== undefined) entry[key] = structuredClone(message[key]);
  }
  const fieldDiff = message.field_diff ?? message.fieldDiff ?? message.diff;
  if (fieldDiff !== undefined) {
    entry.field_diff = structuredClone(fieldDiff);
    entry.field_diff_available = true;
  } else {
    entry.field_diff = null;
    entry.field_diff_available = false;
  }
  return entry;
}

function usagePayload(record) {
  if (Object.hasOwn(record, 'usage_json')) return parseJson(record.usage_json);
  if (Object.hasOwn(record, 'usage')) return structuredClone(record.usage);
  return structuredClone(record);
}

function projectUsageRecord(record, source = 'usage_record') {
  const usage = usagePayload(record);
  return {
    attempt_id: cleanId(record.attempt_id ?? record.attemptId ?? usage?.attempt_id ?? usage?.attemptId) || null,
    purpose: record.purpose ?? usage?.purpose ?? null,
    provider: record.provider ?? usage?.provider ?? null,
    model: record.model ?? usage?.model ?? null,
    created_at: record.created_at ?? record.timestamp ?? null,
    usage,
    source,
  };
}

function associationOf(record) {
  const payload = parseJson(record.usage_json);
  const nested = isRecord(payload) ? payload : {};
  const turnId = cleanId(record.turn_id ?? record.turnId ?? nested.turn_id ?? nested.turnId);
  const messageIds = [
    record.message_id, record.messageId, record.story_message_id, record.source_message_id,
    nested.message_id, nested.messageId, nested.story_message_id, nested.source_message_id,
    ...(Array.isArray(record.message_ids) ? record.message_ids : []),
    ...(Array.isArray(nested.message_ids) ? nested.message_ids : []),
  ].map(cleanId).filter(Boolean);
  return { turnId, messageIds };
}

function withoutInlineUsage(message) {
  const copy = structuredClone(message);
  delete copy.usage;
  delete copy.usage_json;
  return copy;
}

function usageMetricsMatch(left, right) {
  if (!isRecord(left) || !isRecord(right)) return false;
  const keys = ['input_tokens', 'output_tokens', 'total_tokens', 'cached_tokens'];
  const comparable = keys.filter((key) => left[key] !== undefined && left[key] !== null && right[key] !== undefined && right[key] !== null);
  return comparable.length > 0 && comparable.every((key) => left[key] === right[key]);
}

/**
 * Projects immutable story messages and provider usage rows into display-ready turn groups.
 *
 * Input messages are grouped only by an explicit `turn_id` (or a receipt's explicit turn id).
 * Every message without one gets its own legacy group, so adjacency, timestamps, speaker names,
 * and mutable character state never join unrelated historical messages. Action and narrative are
 * single message snapshots; replies and state changes remain ordered arrays. Audit entries are
 * compact snapshots for edit, navigation, and assistant action receipts. Old generic edit entries
 * explicitly report `field_diff: null` and `field_diff_available: false`.
 *
 * Usage rows are assigned only through an explicit turn/message association or a unique
 * `attempt_id` named by a turn receipt's `call_info.attempt_ids`. Usage is de-duplicated by
 * `attempt_id`. Legacy inline narrative usage is emitted once as a fallback, and omitted when an
 * associated usage row already represents the same attempt or token counters.
 *
 * @param {Array<object>} messages Story message snapshots. `speaker_id` and `display_name` are
 *   copied as stored; this function does not resolve names from current character data.
 * @param {Array<object>} [usageRecords=[]] Provider usage rows, including rows with `usage_json`.
 * @returns {Array<{turn_id: string|null, action: object|null, narrative: object|null,
 *   replies: object[], notices: object[], state_changes: object[], usage: Array<{attempt_id: string|null,
 *   purpose: string|null, provider: string|null, model: string|null, created_at: string|null,
 *   usage: unknown, source: string}>, audit_entries: object[], legacy: boolean,
 *   legacy_index?: number}>} Ordered groups in first-message order.
 */
export function projectStoryTurns(messages, usageRecords = []) {
  const sourceMessages = Array.isArray(messages) ? messages : [];
  const sourceUsageRecords = Array.isArray(usageRecords) ? usageRecords : [];
  const turns = [];
  const turnsById = new Map();
  const messageTurnById = new Map();
  const attemptsToTurn = new Map();
  const narrativeSources = [];

  for (let index = 0; index < sourceMessages.length; index += 1) {
    const message = sourceMessages[index];
    if (!isRecord(message)) continue;
    if (!isProjectedMessage(message)) continue;
    const turnId = turnIdOf(message);
    let turn;
    if (turnId) {
      turn = turnsById.get(turnId);
      if (!turn) {
        turn = createTurn(turnId);
        turnsById.set(turnId, turn);
        turns.push(turn);
      }
    } else {
      turn = createTurn(null, index);
      turns.push(turn);
    }

    for (const messageId of messageIdsOf(message)) messageTurnById.set(messageId, turn);
    if (turnId) {
      for (const attemptId of attemptIdsOf(message)) {
        if (!attemptsToTurn.has(attemptId)) attemptsToTurn.set(attemptId, turn);
      }
    }

    const type = String(message.type || '');
    if (type === 'action') {
      if (!turn.action) turn.action = structuredClone(message);
      else turn.audit_entries.push({ type: 'duplicate_action', message: structuredClone(message) });
    } else if (type === 'narrative') {
      if (!turn.narrative) turn.narrative = withoutInlineUsage(message);
      else turn.audit_entries.push({ type: 'duplicate_narrative', message: withoutInlineUsage(message) });
      if (Object.hasOwn(message, 'usage')) narrativeSources.push({ turn, message });
    } else if (type === 'reply') {
      turn.replies.push(structuredClone(message));
    } else if (type === 'notice') {
      turn.notices.push(structuredClone(message));
    } else if (STATE_CHANGE_TYPES.has(type)) {
      turn.state_changes.push(structuredClone(message));
    } else if (AUDIT_TYPES.has(type)) {
      turn.audit_entries.push(projectAuditEntry(message));
    } else if (RECEIPT_TYPES.has(type)) {
      // Receipts provide associations but are not conversational display entries.
    }
  }

  const usedAttempts = new Set();
  const explicitlyAssociatedMessageIds = new Set();
  for (const record of sourceUsageRecords) {
    if (!isRecord(record)) continue;
    const association = associationOf(record);
    let turn = association.turnId ? turnsById.get(association.turnId) : null;
    if (!turn) {
      for (const messageId of association.messageIds) {
        turn = messageTurnById.get(messageId);
        if (turn) {
          explicitlyAssociatedMessageIds.add(messageId);
          break;
        }
      }
    }
    const attemptId = cleanId(record.attempt_id ?? record.attemptId);
    if (!turn && attemptId) turn = attemptsToTurn.get(attemptId);
    if (!turn || attemptId && usedAttempts.has(attemptId)) continue;
    if (attemptId) usedAttempts.add(attemptId);
    turn.usage.push(projectUsageRecord(record));
  }

  for (const { turn, message } of narrativeSources) {
    const attemptId = cleanId(message.attempt_id ?? message.attemptId);
    if (attemptId && usedAttempts.has(attemptId)) continue;
    const inlineUsage = message.usage;
    const alreadyRepresented = turn.usage.some((entry) => usageMetricsMatch(entry.usage, inlineUsage));
    const linkedMessage = messageIdsOf(message).some((id) => explicitlyAssociatedMessageIds.has(id));
    if (alreadyRepresented || linkedMessage) continue;
    if (attemptId) usedAttempts.add(attemptId);
    turn.usage.push(projectUsageRecord({
      attempt_id: attemptId,
      model: message.model ?? inlineUsage?.model,
      provider: message.provider ?? inlineUsage?.provider,
      purpose: message.purpose ?? inlineUsage?.purpose,
      created_at: message.timestamp,
      usage: inlineUsage,
    }, 'legacy_narrative'));
  }

  return turns;
}
