import { CHARACTER_CLOTHING_LAYERS } from './character-state-schema.mjs';

const FIXED_PATHS = Object.freeze([
  'fixed.name', 'fixed.gender', 'fixed.role', 'fixed.description', 'fixed.background', 'fixed.age',
  'fixed.mbti', 'fixed.personalityKeywords', 'fixed.identityKeywords', 'fixed.hairColor',
  'fixed.appearance', 'fixed.body'
]);

const VARIABLE_PATHS = Object.freeze([
  'variable.hairStyle',
  'variable.socialIdentity',
  ...CHARACTER_CLOTHING_LAYERS.map((layer) => `variable.clothing.${layer}`),
  'variable.relationship.affection', 'variable.relationship.trust', 'variable.relationship.familiarity',
  'variable.intimacy.sexualStatus', 'variable.intimacy.totalCount', 'variable.intimacy.partnerCounts'
]);

const DYNAMIC_PATHS = Object.freeze([
  'temporary.behavior', 'temporary.expression', 'temporary.expressionKey', 'temporary.psychology',
  'temporary.pose.upper', 'temporary.pose.lower', 'temporary.holdingItem', 'variable.attitude',
  'variable.residentLocation', 'location.path'
]);

export const REQUIRED_PROFILE_PATHS = Object.freeze([
  ...FIXED_PATHS,
  ...VARIABLE_PATHS,
  ...DYNAMIC_PATHS
]);

const PLACEHOLDERS = new Set([
  '未设定', '未设定值', '未填写', '未提供', '未知', '不明', '不详', '未标明', '未说明', '未注明',
  '待补充', '待填写', '待确认', '待定', '无法判断', '不清楚', '不适用', '无', '暂无',
  'n/a', 'na', 'none', 'null', 'undefined', 'tbd',
  '原文未提供', '原作未提供', '原文中未提及', '原作中未提及', '原文未提及', '原作未提及',
  '暂无相关信息', '待后续补充',
  '书中没有说明', '书中未说明', '原文没有说明', '原作没有说明', '未提供相关信息', '未提供信息',
  '暂无描述', '没有描述', '需用户补充', '需要用户补充', '待用户补充', '根据后续剧情确定',
  '根据后续剧情补充', '根据后续发展确定', '根据后续发展补充', '后续剧情确定', '后续补充'
]);

const META_LANGUAGE_PATTERN = /推断|推测|推定/u;
const FIXED_CARD_TEXT_FIELDS = Object.freeze([
  'name', 'gender', 'role', 'description', 'background', 'age', 'mbti', 'personalityKeywords',
  'identityKeywords', 'hairColor', 'appearance', 'body', 'firstMessage'
]);

const COMPLETENESS_MODES = new Set(['new_complete', 'refresh_existing', 'legacy_read', 'manual_edit']);

const OPTIONAL_ARRAY_PATHS = Object.freeze([
  'temporary.effects', 'temporary.scheduleExceptions', 'variable.effects', 'variable.memories', 'variable.development'
]);

const OPTIONAL_ARRAY_STATE_KEYS = new Set([
  'id', 'status', 'state', 'kind', 'type', 'durationType', 'mode', 'certainty', 'origin', 'application_status', 'active', 'enabled',
  'known_from', 'effective_at', 'observed_revision_id', 'branch_id', 'evidence_refs'
]);

const ALLOWED_CREATIVE_INFERENCE_PATHS = new Set([
  'temporary.pose','variable.clothing',
  'fixed.gender', 'fixed.role', 'fixed.description', 'fixed.background', 'fixed.age', 'fixed.mbti',
  'fixed.personalityKeywords', 'fixed.identityKeywords', 'fixed.hairColor', 'fixed.appearance', 'fixed.body',
  'temporary.behavior', 'temporary.expression', 'temporary.expressionKey', 'temporary.psychology',
  'temporary.pose.upper', 'temporary.pose.lower', 'temporary.holdingItem',
  'variable.hairStyle', 'variable.attitude', 'variable.socialIdentity', 'variable.residentLocation',
  'variable.residentLocation.path', 'location', 'location.path', 'temporary.location', 'temporary.location.path',
  'variable.intimacy.sexualStatus', 'variable.intimacy.totalCount', 'variable.intimacy.partnerCounts'
]);

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function valueAt(root, path) {
  return path.split('.').reduce((value, key) => isRecord(value) ? value[key] : undefined, root);
}

function normalizedToken(value) {
  return value.normalize('NFKC').replace(/[\s\p{P}\p{S}]/gu, '').toLocaleLowerCase();
}

const NORMALIZED_PLACEHOLDERS = new Set([...PLACEHOLDERS].map((value) => normalizedToken(value)));

function isMeaningfulText(value) {
  if (typeof value !== 'string') return false;
  const token = normalizedToken(value);
  return token.length > 0 && !NORMALIZED_PLACEHOLDERS.has(token);
}

const AGE_DIGITS = Object.freeze({ 零: 0, 〇: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 });

function parseChineseAgeInteger(value) {
  if (!/^[零〇一二两三四五六七八九十百]+$/u.test(value)) return NaN;
  let total = 0;
  let section = 0;
  let digit = 0;
  for (const char of value) {
    if (Object.hasOwn(AGE_DIGITS, char)) digit = AGE_DIGITS[char];
    else if (char === '十') { section += (digit || 1) * 10; digit = 0; }
    else if (char === '百') { section += (digit || 1) * 100; digit = 0; }
  }
  return section + digit;
}

/** Normalize only a single, exact integer age; reject ranges and hedged descriptions. */
export function normalizeExactNumericAge(value) {
  if (typeof value === 'number') return Number.isInteger(value) && value >= 0 && value <= 999 ? `${value}岁` : null;
  if (typeof value !== 'string') return null;
  const match = value.trim().match(/^([0-9]{1,3}|[零〇一二两三四五六七八九十百]{1,4})\s*(?:周岁|岁)?$/u);
  if (!match) return null;
  const age = /^\d+$/u.test(match[1]) ? Number(match[1]) : parseChineseAgeInteger(match[1]);
  return Number.isInteger(age) && age >= 0 && age <= 999 ? `${age}岁` : null;
}

function hasPath(location) {
  if (!isRecord(location) || !Array.isArray(location.path) || !location.path.length) return false;
  return location.path.every(isMeaningfulText);
}

function hasResidentLocation(value) {
  if (hasPath(value) || isMeaningfulText(value)) return true;
  if (!isRecord(value)) return false;
  return ['locationId', 'id', 'label', 'name'].some((key) => isMeaningfulText(value[key]));
}

function hasKeywords(value) {
  return Array.isArray(value) && value.length > 0 && value.every(isMeaningfulText);
}

function hasRelationshipValue(card, path) {
  const value = valueAt(card, path);
  if (!Number.isInteger(value)) return false;
  if (path.endsWith('.affection')) return value >= -100 && value <= 100;
  return value >= 0 && value <= 100;
}

function hasIntimacyStatus(value, mode = 'refresh_existing') {
  return typeof value === 'string' && (mode !== 'new_complete' && value.trim() === '' || isMeaningfulText(value));
}

// English mood tags from older saves and model replies are not display text.
// These short fallbacks never replace an authored Chinese expression.
const expressionLabels=new Map([
  ['neutral','神色平静'],['calm','神色平静'],['normal','神色如常'],
  ['happy','眉眼带笑'],['joyful','喜上眉梢'],['smile','面带微笑'],['smiling','面带微笑'],
  ['worried','眉间透着担忧'],['worry','面露忧色'],['anxious','神色焦急'],['nervous','神情紧张'],
  ['sad','神色黯然'],['angry','面露怒色'],['surprised','面露惊讶'],['shocked','满脸震惊'],
  ['confused','一脸疑惑'],['scared','面露惧色'],['fearful','面露惧色'],['afraid','面露惧色'],
  ['shy','面露羞涩'],['embarrassed','神色尴尬'],['tired','面带倦色'],['relieved','神色放松下来'],
  ['serious','神情严肃'],['curious','目光好奇'],['excited','神情兴奋'],['annoyed','面露不耐'],
  ['varied','神色几经变化'],['hungry','面露饥色'],['sigh','轻轻叹了口气'],['sighing','轻轻叹气'],
  ['frown','眉头微皱'],['frowning','眉头微皱'],['smirk','嘴角微挑'],['grin','咧嘴一笑'],
  ['tearful','眼含泪光'],['crying','泪流满面'],['cold','神色冷淡'],['wary','神色警惕']
]);

export function describeExpression(temporary) {
  const {expression,expressionKey}=temporary||{};
  if(expression==='' || expression===null)return '';
  for(const raw of [expression,expressionKey]) {
    if(typeof raw!=='string' || !raw.trim())continue;
    const value=raw.trim();
    if(/\p{Script=Han}/u.test(value)) {
      // Some providers put the label and the description in opposite fields.
      return value.replace(/^(?:\[([a-z_-]+)\]|([a-z_-]+)\s*[:：])\s*/i,
        (prefix,a,b)=>expressionLabels.has((a||b).toLowerCase())?'':prefix);
    }
  }
  for(const raw of [expression,expressionKey]) {
    if(typeof raw!=='string' || !raw.trim())continue;
    const value=raw.trim();
    const tag=value.toLowerCase().replace(/^[\s*"'(\[<]+|[\s*\]"')>.!。！]+$/g,'');
    if(expressionLabels.has(tag))return expressionLabels.get(tag);
    if(raw===expression && !/^[a-z][a-z0-9_-]*(?: [a-z_-]+)?$/i.test(tag))return value;
  }
  return '';
}

// Keep edits and source records intact. The projection fills only the
// unexplained portion, never assigning it to a known person by association.
const unknownPartner = /^(?:未知|不详|无|未提及|不明|不清楚|未知对象|对象不详|unknown|none|null)$/iu;
export function partnerDescription(row) {
  for (const field of ['name','partnerName','partner_name','relation','relationship','role','label','description']) {
    const value = row?.[field];
    if (typeof value === 'string' && value.trim() && !unknownPartner.test(value.trim())) return value.trim();
  }
  return '对象不详';
}

export function describeIntimacyPartners(record) {
  if (!isRecord(record) || !Number.isSafeInteger(record.totalCount) || record.totalCount <= 0) return record;
  let remaining = record.totalCount;
  const rows = Array.isArray(record.partnerCounts) ? record.partnerCounts : [];
  const partnerCounts = rows.map(row => {
    if (!isRecord(row)) return row;
    const count = Number(row.count);
    if (Number.isSafeInteger(count) && count > 0) remaining -= count;
    const name = partnerDescription(row);
    return row.name === name ? row : { ...row, name };
  });
  if (remaining > 0) {
    const index = partnerCounts.findIndex(row => row?.name === '对象不详' &&
      Object.keys(row).every(key => key === 'name' || key === 'count') && Number.isSafeInteger(row.count) && row.count >= 0);
    if (index < 0) partnerCounts.push({ name:'对象不详', count:remaining });
    else partnerCounts[index] = { name:'对象不详', count:partnerCounts[index].count + remaining };
  }
  return { ...record, partnerCounts };
}

function hasPartnerCounts(value) {
  return Array.isArray(value) && value.every((partner) => isRecord(partner)
    && isMeaningfulText(partner.name)
    && Number.isInteger(partner.count)
    && partner.count >= 0);
}

function hasPresentValue(card, path, mode = 'refresh_existing') {
  // Empty hands, unworn layers and no permanent residence are valid on
  // either generation path. An absent key is still a missing field.
  if (mode === 'new_complete' || mode === 'refresh_existing') {
    const value = valueAt(card, path);
    if ((path.startsWith('variable.clothing.') || path === 'temporary.holdingItem') && value==='') return true;
    if (path==='variable.residentLocation' && Array.isArray(value?.path) && !value.path.length &&
        !['locationId','id','label','name'].some(key=>value[key])) return true;
  }
  if (path === 'fixed.age' && mode === 'new_complete') return normalizeExactNumericAge(valueAt(card, path)) !== null;
  if (path === 'fixed.personalityKeywords' || path === 'fixed.identityKeywords') {
    return hasKeywords(valueAt(card, path));
  }
  if (path.startsWith('variable.clothing.')) {
    return isMeaningfulText(valueAt(card, path));
  }
  if (path.startsWith('variable.relationship.')) return hasRelationshipValue(card, path);
  if (path === 'variable.intimacy.sexualStatus') return hasIntimacyStatus(valueAt(card, path), mode);
  if (path === 'variable.intimacy.totalCount') {
    const value = valueAt(card, path);
    return Number.isInteger(value) && value >= 0;
  }
  if (path === 'variable.intimacy.partnerCounts') return hasPartnerCounts(valueAt(card, path));
  if (path === 'variable.residentLocation') return hasResidentLocation(valueAt(card, path));
  if (path === 'location.path') return hasPath(card?.location) || hasPath(card?.temporary?.location);
  return isMeaningfulText(valueAt(card, path));
}

function excerptOf(value) {
  if (value === undefined || value === null) return '';
  let text;
  if (typeof value === 'string') text = value;
  else {
    try { text = JSON.stringify(value); }
    catch { text = String(value); }
  }
  return Array.from(text || '').slice(0, 120).join('');
}

function textProblem(value) {
  if (typeof value !== 'string') return null;
  const token = normalizedToken(value);
  if (!token) return { code: 'missing', excerpt: value };
  if (NORMALIZED_PLACEHOLDERS.has(token)) return { code: 'placeholder', excerpt: value };
  return null;
}

function optionalTextProblem(value) {
  if (typeof value !== 'string') return null;
  const token = normalizedToken(value);
  return token && NORMALIZED_PLACEHOLDERS.has(token) ? { code: 'placeholder', excerpt: value } : null;
}

function inspectOptionalArrayText(value, path, addIssue) {
  if (typeof value === 'string') {
    const problem = optionalTextProblem(value);
    if (problem) addIssue(path, problem);
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((item, index) => inspectOptionalArrayText(item, `${path}.${index}`, addIssue));
    return;
  }
  if (!isRecord(value)) return;
  for (const [key, item] of Object.entries(value)) {
    if (!OPTIONAL_ARRAY_STATE_KEYS.has(key)) inspectOptionalArrayText(item, `${path}.${key}`, addIssue);
  }
}

function firstArrayTextProblem(value) {
  if (!Array.isArray(value)) return null;
  for (const item of value) {
    if (typeof item !== 'string') return { code: 'invalid_type', excerpt: excerptOf(item) };
    const problem = textProblem(item);
    if (problem) return problem;
  }
  return null;
}

function locationPathValue(card) {
  return Array.isArray(card?.location?.path) ? card.location.path : card?.temporary?.location?.path;
}

function issueForPath(card, path, mode) {
  let value = valueAt(card, path);
  if (path === 'location.path') value = locationPathValue(card);

  if (path === 'variable.residentLocation') {
    if (hasPath(value)) return null;
    if (typeof value === 'string') {
      const problem = textProblem(value);
      return problem || { code: 'invalid_value', excerpt: excerptOf(value) };
    }
    if (isRecord(value)) {
      const pathProblem = firstArrayTextProblem(value.path);
      if (pathProblem) return pathProblem;
      for (const key of ['locationId', 'id', 'label', 'name']) {
        if (typeof value[key] === 'string' && isMeaningfulText(value[key])) return null;
      }
      const textValue = ['locationId', 'id', 'label', 'name'].map((key) => value[key]).find((item) => typeof item === 'string');
      const problem = textProblem(textValue);
      return problem || { code: 'missing', excerpt: excerptOf(value) };
    }
    return { code: value == null ? 'missing' : 'invalid_type', excerpt: excerptOf(value) };
  }

  if (path === 'fixed.personalityKeywords' || path === 'fixed.identityKeywords') {
    if (!Array.isArray(value)) return { code: value == null ? 'missing' : 'invalid_type', excerpt: excerptOf(value) };
    if (!value.length) return { code: 'missing', excerpt: excerptOf(value) };
    return firstArrayTextProblem(value) || { code: 'invalid_value', excerpt: excerptOf(value) };
  }

  if (path === 'variable.intimacy.sexualStatus') {
    if (typeof value !== 'string') return { code: value == null ? 'missing' : 'invalid_type', excerpt: excerptOf(value) };
    if (mode !== 'new_complete' && value.trim() === '') return null;
    return textProblem(value) || { code: 'invalid_value', excerpt: excerptOf(value) };
  }

  if (path === 'location.path') {
    if (!Array.isArray(value)) return { code: value == null ? 'missing' : 'invalid_type', excerpt: excerptOf(value) };
    if (!value.length) return { code: 'missing', excerpt: excerptOf(value) };
    return firstArrayTextProblem(value) || { code: 'invalid_value', excerpt: excerptOf(value) };
  }

  if (path.startsWith('variable.clothing.')) {
    if (typeof value !== 'string') return { code: value == null ? 'missing' : 'invalid_type', excerpt: excerptOf(value) };
    const problem = textProblem(value);
    return problem || { code: 'invalid_value', excerpt: excerptOf(value) };
  }
  if (typeof value === 'string') return textProblem(value) || { code: 'invalid_value', excerpt: excerptOf(value) };

  if (path === 'variable.relationship.affection' || path === 'variable.relationship.trust' || path === 'variable.relationship.familiarity') {
    return { code: value == null ? 'missing' : 'invalid_value', excerpt: excerptOf(value) };
  }
  if (path === 'variable.intimacy.totalCount') {
    return { code: value == null ? 'missing' : 'invalid_value', excerpt: excerptOf(value) };
  }
  if (path === 'variable.intimacy.partnerCounts') {
    return { code: value == null ? 'missing' : Array.isArray(value) ? 'invalid_value' : 'invalid_type', excerpt: excerptOf(value) };
  }
  return { code: value == null ? 'missing' : 'invalid_value', excerpt: excerptOf(value) };
}

/** Inspect a character profile and return stable, field-level completeness diagnostics. */
export function inspectProfileCompleteness(card, { mode = 'refresh_existing', dynamic = true } = {}) {
  if (!COMPLETENESS_MODES.has(mode)) throw new TypeError(`Unsupported profile completeness mode: ${mode}`);
  const baseRequiredPaths = dynamic
    ? REQUIRED_PROFILE_PATHS
    : REQUIRED_PROFILE_PATHS.filter((path) => !DYNAMIC_PATHS.includes(path));
  const requiredPaths = baseRequiredPaths;
  const issues = [];
  const seen = new Set();
  const addIssue = (path, issue) => {
    if (seen.has(path)) return;
    seen.add(path);
    issues.push({ path, code: issue.code, excerpt: excerptOf(issue.excerpt) });
  };

  for (const path of requiredPaths) {
    if (!hasPresentValue(card, path, mode)) addIssue(path, issueForPath(card, path, mode));
  }

  const firstMessage = valueAt(card, 'fixed.firstMessage');
  if (firstMessage !== undefined && typeof firstMessage !== 'string') addIssue('fixed.firstMessage', { code: 'invalid_type', excerpt: firstMessage });
  else {
    const problem = optionalTextProblem(firstMessage);
    if (problem) addIssue('fixed.firstMessage', problem);
  }
  for (const path of OPTIONAL_ARRAY_PATHS) {
    const value = valueAt(card, path);
    if (value !== undefined && !Array.isArray(value)) addIssue(path, { code: 'invalid_type', excerpt: value });
    else if (Array.isArray(value)) inspectOptionalArrayText(value, path, addIssue);
  }

  return { valid: issues.length === 0, issues };
}

/** Return profile paths that are incomplete or contain optional placeholder text. */
export function missingCharacterProfile(card, { dynamic = true } = {}) {
  return inspectProfileCompleteness(card, { mode: 'refresh_existing', dynamic }).issues.map((issue) => issue.path);
}


/** An existing story can have empty equipment slots and no assigned home.
 * Keep those states distinct from an omitted key, and never ask the model
 * to invent relationship history, unlock authored fields or rewrite memories.
 * New cards use the explicit-empty rules above and still require core details. */
export function missingRuntimeProfile(card, locks = card?.extra?.chuanshu?.field_locks) {
  return REQUIRED_PROFILE_PATHS.filter((path) => {
    if (path.startsWith('variable.relationship.') || path.startsWith('variable.intimacy.')) return false;
    if (locks?.[path]?.locked && path !== 'fixed.name') return false;
    const value = valueAt(card, path);
    if (path === 'temporary.holdingItem' || path.startsWith('variable.clothing.')) {
      if (value === null || (typeof value === 'string' && !value.trim())) return false;
    }
    if (path === 'variable.residentLocation') {
      if (value === null || (typeof value === 'string' && !value.trim())) return false;
      if (Array.isArray(value?.path) && !value.path.length) return false;
    }
    return !hasPresentValue(card, path);
  });
}

/** Whether a field may be filled by a creative, non-historical inference. */
export function isCreativeInferencePath(path) {
  if (typeof path !== 'string') return false;
  const normalized = path.trim();
  if (ALLOWED_CREATIVE_INFERENCE_PATHS.has(normalized)) return true;
  return CHARACTER_CLOTHING_LAYERS.some((layer) => normalized === `variable.clothing.${layer}`);
}

/** Validate a complete generated profile without supplying defaults or mutating it. */
export function validateCompleteProfile(card) {
  const missing = missingCharacterProfile(card);
  return { valid: missing.length === 0, missing };
}

/** Find source/provenance language that belongs in metadata, not fixed card values. */
export function inspectFixedCardMetaLanguage(card) {
  const issues = [];
  for (const field of FIXED_CARD_TEXT_FIELDS) {
    const value = card?.fixed?.[field];
    const values = Array.isArray(value) ? value.map((item, index) => [index, item]) : [[null, value]];
    for (const [index, item] of values) {
      if (typeof item !== 'string' || !META_LANGUAGE_PATTERN.test(item)) continue;
      issues.push({ path: `fixed.${field}${index == null ? '' : `.${index}`}`, code: 'source_meta_in_value', excerpt: excerptOf(item) });
    }
  }
  return { valid: issues.length === 0, issues };
}

/** Find provenance language in generated card values; provenance belongs in candidate metadata. */
export function inspectCharacterCardMetaLanguage(card) {
  const issues = [];
  const inspect = (value, path) => {
    if (typeof value === 'string') {
      if (META_LANGUAGE_PATTERN.test(value)) issues.push({ path, code: 'source_meta_in_value', excerpt: excerptOf(value) });
      return;
    }
    if (Array.isArray(value)) {
      value.forEach((item, index) => inspect(item, `${path}.${index}`));
      return;
    }
    if (isRecord(value)) {
      for (const [key, item] of Object.entries(value)) inspect(item, `${path}.${key}`);
    }
  };
  for (const group of ['fixed', 'temporary', 'variable']) inspect(card?.[group], group);
  return { valid: issues.length === 0, issues };
}

export function normalizeCharacterItemAbsence(input) {
  const card=structuredClone(input);
  const absent=/^(?:无|没有|无手持物|没有手持物|未持物品|无其他配饰|无配饰|无饰物|未穿|未戴|未穿戴|未佩戴|未穿着|不穿|不戴)$/u;
  if(card.temporary&&absent.test(String(card.temporary.holdingItem||'').trim()))card.temporary.holdingItem='空手';
  if(isRecord(card.variable?.clothing))for(const layer of CHARACTER_CLOTHING_LAYERS){const value=card.variable.clothing[layer];if(typeof value==='string'&&absent.test(value.trim()))card.variable.clothing[layer]=layer==='other'?'未佩戴':'未穿戴';}
  return card;
}
