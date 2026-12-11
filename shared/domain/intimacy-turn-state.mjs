const isRecord = (value) => Boolean(value && typeof value === 'object' && !Array.isArray(value));

export function applyIntimacyCount(intimacy, partnerName) {
  const previous = isRecord(intimacy) ? structuredClone(intimacy) : {};
  const totalCount = Number.isSafeInteger(previous.totalCount) && previous.totalCount >= 0 ? previous.totalCount : 0;
  const partnerCounts = Array.isArray(previous.partnerCounts) ? structuredClone(previous.partnerCounts) : [];
  const existing = partnerCounts.find((entry) => isRecord(entry) && entry.name === partnerName);
  if (existing) {
    const count = Number.isSafeInteger(existing.count) && existing.count >= 0 ? existing.count : 0;
    existing.count = count + 1;
  } else partnerCounts.push({ name: partnerName, count: 1 });
  return { ...previous, totalCount: totalCount + 1, partnerCounts };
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
