// 有界故事请求恢复 helper
// 架构决策：
// 1. 助手提交冻结 story/thread/bindingEpoch/content/request_id；
// 2. 仅当 HTTP 409 且 error.code === 'story_revision_conflict'（服务端确认未入队/未执行），
//    且 binding 未变、branch/source/document 一致时，允许获取最新 story 后重 base 最多 1 次；
// 3. 保持 request_id、retry_nonce 和其他 payload 字段不变，仅更新 base_revision；
// 4. 其他错误（非 409，或 code 不是 story_revision_conflict，或上下文变更）直接原样抛出，禁止吞错。

export function isStoryRevisionConflict(error) {
  if (!error) return false;
  return error.status === 409 && error.code === 'story_revision_conflict';
}

export function isStoryScopeCompatible(originalStory, latestStory) {
  if (!originalStory || !latestStory) return false;
  if (originalStory.id !== latestStory.id) return false;
  if (originalStory.document_id !== latestStory.document_id) return false;
  if (originalStory.current_branch_id !== latestStory.current_branch_id) return false;

  const origDocRev = originalStory.state?.source_binding?.document_revision;
  const latestDocRev = latestStory.state?.source_binding?.document_revision;
  if (origDocRev !== latestDocRev) return false;

  return true;
}

export async function submitWithRevisionRecovery({
  submit,
  readCurrent,
  payload,
  originalStory,
  isBound
}) {
  if (typeof submit !== 'function') throw new TypeError('submit function is required');
  if (typeof readCurrent !== 'function') throw new TypeError('readCurrent function is required');

  const boundCheck = typeof isBound === 'function' ? isBound : () => true;

  try {
    const result = await submit(payload);
    return { result, story: originalStory, recovered: false };
  } catch (error) {
    if (!isStoryRevisionConflict(error)) {
      throw error;
    }

    if (!boundCheck()) {
      throw error;
    }

    let latestStory;
    try {
      latestStory = await readCurrent();
    } catch (readErr) {
      throw error;
    }

    if (!boundCheck()) {
      throw error;
    }

    if (!isStoryScopeCompatible(originalStory, latestStory)) {
      throw error;
    }

    const retryPayload = {
      ...payload,
      base_revision: latestStory.revision
    };

    const secondResult = await submit(retryPayload);
    return { result: secondResult, story: latestStory, recovered: true };
  }
}
