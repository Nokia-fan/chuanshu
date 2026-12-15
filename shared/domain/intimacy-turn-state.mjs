import { describeIntimacyPartners } from './character-profile-contract.mjs';
const isRecord = (value) => Boolean(value && typeof value === 'object' && !Array.isArray(value));

// The count is the roleplay baseline. Old cards often kept their initial
// label after a recorded event. Project a consistent view without editing
// saved details, evidence or a user's custom description.
const emptyStatus = /^(?:尚未建立相关记录|暂无记录|没有记录|未记录|未经历|无经历|从未经历|从未有过|未有过|未发生|无亲密经历|无性生活|未经人事|未发生过亲密关系|没有亲密经历|没有过亲密关系|处男|处女|无|未知|unknown|none|virgin)$/iu;
export function intimacyForPlay(record) {
  if (!isRecord(record) || !Number.isSafeInteger(record.totalCount) || record.totalCount < 0) return record;
  if (record.totalCount === 0) return { ...record, sexualStatus: '未经历', partnerCounts: [] };
  const status = String(record.sexualStatus ?? '').trim();
  return describeIntimacyPartners(!status || emptyStatus.test(status) ? { ...record, sexualStatus:'有过经历' } : record);
}

export function applyIntimacyCount(intimacy, partnerName) {
  const previous = isRecord(intimacy) ? structuredClone(intimacyForPlay(intimacy)) : {};
  const totalCount = Number.isSafeInteger(previous.totalCount) && previous.totalCount >= 0 ? previous.totalCount : 0;
  const partnerCounts = Array.isArray(previous.partnerCounts) ? structuredClone(previous.partnerCounts) : [];
  const existing = partnerCounts.find((entry) => isRecord(entry) && entry.name === partnerName);
  if (existing) {
    const count = Number.isSafeInteger(existing.count) && existing.count >= 0 ? existing.count : 0;
    existing.count = count + 1;
  } else partnerCounts.push({ name: partnerName, count: 1 });
  return intimacyForPlay({ ...previous, totalCount: totalCount + 1, partnerCounts });
}

export function hasIntimacyTurnReceipt(character, { turnId, evidenceRefs = [] } = {}) {
  const observations = character?.extra?.chuanshu?.character_state?.observations;
  if (!Array.isArray(observations)) return false;
  const reusableRefs = new Set(evidenceRefs.filter((ref) => String(ref).startsWith('event:') || String(ref).startsWith('intimacy_source:')));
  return observations.some((observation) => {
    if (observation?.field !== 'variable.intimacy') return false;
    const observedTurnId = String(observation.effective_at?.turn_id || observation.known_from?.turn_id || '');
    if (turnId && observedTurnId === String(turnId)) return true;
    return (observation.evidence_refs || []).some((ref) => reusableRefs.has(String(ref)));
  });
}
