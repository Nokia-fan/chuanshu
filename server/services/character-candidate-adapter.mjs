import { randomUUID } from 'node:crypto';
import { HttpError } from '../http/errors.mjs';

/**
 * 字段路径常量与辅助判断
 */
const isRecord = (val) => val !== null && typeof val === 'object' && !Array.isArray(val);

/**
 * 基础字段映射：
 * 扁平模型输出常见的字段名映射到 fixed / temporary / variable
 */
const FIXED_FIELD_KEYS = new Set([
  'name', 'gender', 'role', 'description', 'background', 'firstMessage',
  'age', 'mbti', 'personalityKeywords', 'identityKeywords', 'hairColor', 'appearance', 'body'
]);

const TEMPORARY_FIELD_KEYS = new Set([
  'location', 'present', 'behavior', 'expression', 'expressionKey', 'psychology',
  'pose', 'holdingItem', 'effects', 'scheduleExceptions'
]);

const VARIABLE_FIELD_KEYS = new Set([
  'hairStyle', 'clothing', 'attitude', 'relationship', 'intimacy', 'memories', 'possibilities',
  'socialIdentity', 'residentLocation', 'effects', 'sceneActivity', 'development'
]);

/**
 * 尝试将平铺的 instance 对象适配转换为标准 character card 结构：
 * {
 *   cardVersion: 2,
 *   schemaVersion: 'rumu-parity-v1',
 *   fixed: { ... },
 *   temporary: { ... },
 *   variable: { ... }
 * }
 * 
 * @param {Object} rawCandidate - 模型返回的原始候选对象（可能是直接卡片、或包含 character/card 的包装对象、或平铺的 instance）
 * @returns {Object} normalizedRawCandidate - 包装后包含标准 character 对象的候选
 */
export function adaptCandidateToStandardShape(rawCandidate) {
  if (!rawCandidate || typeof rawCandidate !== 'object' || Array.isArray(rawCandidate)) {
    throw new HttpError(422, 'generation_candidate_invalid', '模型返回了无效的角色候选。');
  }

  // 1. 如果已有 rawCandidate.character 或 rawCandidate.card 且是对象，进行内层适配
  let innerCard = rawCandidate.character ?? rawCandidate.card;

  // 2. 如果没有 character/card 包装，但 rawCandidate 本身包含了角色核心特征（如 name, fixed, 等）
  if (!innerCard || typeof innerCard !== 'object' || Array.isArray(innerCard)) {
    // 检查 rawCandidate 本身是否具备角色属性
    if (typeof rawCandidate.name === 'string' || isRecord(rawCandidate.fixed) || isRecord(rawCandidate.instances)) {
      innerCard = { ...rawCandidate };
      // 移除候选外层的元数据，避免污染卡片本身
      delete innerCard.citations;
      delete innerCard.field_evidence;
      delete innerCard.inferred_fields;
      delete innerCard.initial_fields;
      delete innerCard.logical_key;
      delete innerCard.character_id;
    } else {
      throw new HttpError(422, 'generation_card_invalid', '角色候选缺少有效的角色卡结构。', {
        field_path: 'character',
        reason: 'missing_card_structure'
      });
    }
  }

  // 3. 规范化 innerCard 结构：如果是扁平结构，拆解为 grouped
  const standardCard = normalizeInnerCard(innerCard);

  // 4. 返回标准封装的候选对象，保留原有 citations / evidence / inference
  const result = {
    ...rawCandidate,
    character: standardCard
  };
  delete result.card;

  return result;
}

/**
 * 将内层卡片对象统一规范化为 grouped 结构
 */
function normalizeInnerCard(card) {
  if (!isRecord(card)) {
    throw new HttpError(422, 'generation_card_invalid', '角色卡必须是对象。');
  }

  // 如果已经是 grouped 结构，直接保留原有组，避免将非对象组强制重置为空对象从而掩盖诊断
  const hasGroup = Object.hasOwn(card, 'fixed') || Object.hasOwn(card, 'temporary') || Object.hasOwn(card, 'variable');
  if (hasGroup) {
    return card;
  }

  const fixed = {};
  const temporary = {};
  const variable = {};

  // 处理从扁平字段向三组的合并
  for (const [key, val] of Object.entries(card)) {
    if (['fixed', 'temporary', 'variable', 'character', 'card', 'citations'].includes(key)) continue;

    if (FIXED_FIELD_KEYS.has(key)) {
      if (fixed[key] === undefined) fixed[key] = val;
    } else if (TEMPORARY_FIELD_KEYS.has(key)) {
      if (temporary[key] === undefined) temporary[key] = val;
    } else if (VARIABLE_FIELD_KEYS.has(key)) {
      if (variable[key] === undefined) variable[key] = val;
    } else if (key === 'personality' && fixed.description === undefined) {
      // 常见兼容：personality -> description
      fixed.description = typeof val === 'string' ? val : JSON.stringify(val);
    } else if (key === 'position' && temporary.location === undefined) {
      // position -> location
      temporary.location = typeof val === 'object' ? val : { path: [String(val)] };
    }
  }

  // 确保固定字段基本类型安全（字符串化等）
  if (typeof card.name === 'string' && !fixed.name) fixed.name = card.name;
  if (typeof card.gender === 'string' && !fixed.gender) fixed.gender = card.gender;
  if (typeof card.role === 'string' && !fixed.role) fixed.role = card.role;
  if (typeof card.background === 'string' && !fixed.background) fixed.background = card.background;

  // 构造标准 grouped card
  const standard = {
    cardVersion: 2,
    schemaVersion: 'rumu-parity-v1',
    id: typeof card.id === 'string' && card.id ? card.id : randomUUID(),
    fixed,
    temporary,
    variable,
    extra: isRecord(card.extra) ? { ...card.extra } : {}
  };

  return standard;
}
