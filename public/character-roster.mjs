const CLOTHING_LABELS = Object.freeze({
  underwear: '内衣', underpants: '内裤', top: '上装', bottom: '下装',
  outerwear: '外套', socks: '袜子', shoes: '鞋', other: '其他'
});

export function sortCharacterRoster(characters = []) {
  return [...characters];
}

export function matchStoryRosterCharacter(characters = [], candidate = {}) {
  const candidateId = String(candidate?.id || '').trim();
  if (candidateId && characters.some((character) => String(character?.id || '').trim() === candidateId)) {
    return { kind: 'same-id', count: 1, characterId: characters.find((character) => String(character?.id || '').trim() === candidateId).id };
  }
  const candidateName = String(candidate?.fixed?.name || candidate?.name || '').trim().normalize('NFC').toLocaleLowerCase();
  if (!candidateName) return { kind: 'none', count: 0 };
  const count = characters.filter((character) => String(character?.fixed?.name || character?.name || '').trim().normalize('NFC').toLocaleLowerCase() === candidateName).length;
  const match = count === 1 ? characters.find((character) => String(character?.fixed?.name || character?.name || '').trim().normalize('NFC').toLocaleLowerCase() === candidateName) : null;
  return { kind: count === 0 ? 'none' : count === 1 ? 'same-name' : 'ambiguous-name', count, ...(match ? { characterId: match.id } : {}) };
}

export function characterParticipationLabel(character, { known = true, sameScene = false } = {}) {
  if (!known) return { key: 'future', label: '未到出场时点' };
  if (character?.present === false) return { key: 'disabled', label: '已停用' };
  const mode = String(character?.sceneParticipation?.mode || (character?.sceneParticipation?.legacy ? 'local' : 'none'));
  if (mode === 'remote') {
    const remote = character?.sceneParticipation?.remote;
    return ['call', 'message', 'other'].includes(String(remote?.kind || ''))
      && ['user', 'event'].includes(String(remote?.origin || ''))
      && remote?.reference_id && remote?.established_revision
      ? { key: 'remote', label: '远程参与' }
      : { key: 'unverified', label: '远程未核实' };
  }
  if (mode === 'none') return { key: 'not-participating', label: '未参与' };
  return sameScene ? { key: 'in-scene', label: '同场在场' } : { key: 'away', label: '异地' };
}

export function characterClothingSummary(clothing, provenanceByPath = {}) {
  if (clothing?.format === 'legacy') return { format: 'legacy', text: `旧版衣着描述：${clothing.legacy_text}` };
  if (clothing?.format === 'invalid') return { format: 'invalid', text: '衣装资料需在详情中检查' };
  if (clothing?.format !== 'layered') return { format: 'missing', text: '' };
  const items = Object.entries(CLOTHING_LABELS)
    .filter(([key]) => String(clothing.layers?.[key] || '').trim())
    .map(([key, label]) => `${label}：${clothing.layers[key]}${provenanceByPath[`variable.clothing.${key}`]?.certainty === 'inferred' ? '（推定）' : ''}`);
  return { format: 'layered', text: items.join(' · ') };
}
