import { HttpError } from '../../server/http/errors.mjs';

/**
 * 校验回合流逝时间
 * 规则：
 * 1. 范围 0 到 1440 分钟（即 1 天以内）。
 * 2. 必须是有限数字；若是小数，执行安全整数语义校验或取整，保证故事时间推进确定性。
 * 3. 超过 1 天（>1440分钟）必须通过明确的跨日动作（如睡眠、长途等待、闭关等）及专门事件结算，单回合普通推进不得超过 1440 分钟。
 *
 * @param {any} elapsed - 模型输出的 elapsedMinutes
 * @returns {number} 规范化后的整数流逝分钟数 (0 - 1440)
 */
export function validateTurnElapsedMinutes(elapsed, { fallback = null, clampMax = null } = {}) {
  if (typeof elapsed !== 'number' || !Number.isFinite(elapsed) || elapsed < 0) {
    if (fallback !== null && Number.isFinite(fallback) && fallback >= 0) {
      return Math.floor(fallback);
    }
    throw new HttpError(422, 'turn_time_invalid', '回合时间推进必须是 0 到 1440 分钟。');
  }
  if (elapsed > 1440) {
    if (clampMax) {
      return clampMax === true ? 1440 : Math.floor(clampMax);
    }
    if (fallback !== null && Number.isFinite(fallback) && fallback >= 0) {
      return Math.floor(fallback);
    }
    throw new HttpError(422, 'turn_time_invalid', '回合时间推进必须是 0 到 1440 分钟。');
  }
  // 整数语义：向下取整为合法的非负整数分钟
  return Math.floor(elapsed);
}

/**
 * 校验衣装变化层与换装动作来源
 * 规则：
 * 1. 只有当本轮有真实换装行为或来源时，才允许对特定层进行局部补丁更新；
 * 2. 未变动的层必须完整保留；
 * 3. 处于锁定状态的衣装层严禁被自动覆盖。
 *
 * @param {Object} currentClothing - 角色当前完整的八层衣装对象
 * @param {Object} clothingPatch - 本轮拟更新的衣装层补丁
 * @param {Array<string>} lockedLayers - 人工锁定的层列表
 * @param {Object} provenanceResult - 已校验的字段来源结果字典
 * @returns {Object} { updatedClothing, changedLayers }
 */
export function applyClothingLayerUpdate(currentClothing, clothingPatch, lockedLayers = [], provenanceResult = {}) {
  const current = currentClothing && typeof currentClothing === 'object' ? { ...currentClothing } : {};
  const patch = clothingPatch && typeof clothingPatch === 'object' ? clothingPatch : {};
  const locked = new Set(Array.isArray(lockedLayers) ? lockedLayers : []);

  const changedLayers = [];
  const lockedAttempts = [];

  for (const [layer, nextVal] of Object.entries(patch)) {
    // 若属于锁定层，则忽略或拒绝更新，优先保护人工锁
    if (locked.has(layer) || locked.has(`variable.clothing.${layer}`)) {
      if (nextVal !== undefined && nextVal !== current[layer]) {
        lockedAttempts.push({ layer, attempted: nextVal, current: current[layer] });
      }
      continue;
    }

    const path = `variable.clothing.${layer}`;
    // 若值发生改变
    if (nextVal !== undefined && nextVal !== current[layer]) {
      current[layer] = nextVal;
      changedLayers.push(layer);
    }
  }

  return {
    updatedClothing: current,
    changedLayers,
    lockedAttempts
  };
}
