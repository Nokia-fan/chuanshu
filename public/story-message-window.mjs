export const DEFAULT_STORY_MESSAGE_PAGE_SIZE = 20;

function safeCount(value) {
  return Number.isSafeInteger(Number(value)) && Number(value) > 0 ? Number(value) : 0;
}

function safePageSize(value) {
  const pageSize = Number(value);
  return Number.isSafeInteger(pageSize) && pageSize > 0 ? Math.min(pageSize, 100) : DEFAULT_STORY_MESSAGE_PAGE_SIZE;
}

export function latestStoryMessageWindow(storyId, turnCount, pageSize = DEFAULT_STORY_MESSAGE_PAGE_SIZE, visibleCount = pageSize) {
  const count = safeCount(turnCount);
  const size = safePageSize(pageSize);
  const visible = Math.max(size, safeCount(visibleCount));
  return {
    storyId: String(storyId || ''),
    start: Math.max(0, count - visible),
    end: count,
    loadedTurnCount: count,
    pageSize: size,
    unseenCount: 0
  };
}

export function reconcileStoryMessageWindow(window, storyId, turnCount, pageSize = DEFAULT_STORY_MESSAGE_PAGE_SIZE) {
  const count = safeCount(turnCount);
  if (!window || String(window.storyId || '') !== String(storyId || '')) {
    return latestStoryMessageWindow(storyId, count, pageSize);
  }
  const size = safePageSize(window.pageSize || pageSize);
  const end = Math.min(count, Math.max(0, safeCount(window.end)));
  const start = Math.min(end, Math.max(0, safeCount(window.start)));
  return {
    storyId: String(storyId || ''),
    start,
    end,
    loadedTurnCount: count,
    pageSize: size,
    unseenCount: Math.max(0, count - end)
  };
}

export function followStoryMessageTurns(window, storyId, turnCount, followLatest, pageSize = DEFAULT_STORY_MESSAGE_PAGE_SIZE) {
  if (followLatest) {
    const current = reconcileStoryMessageWindow(window, storyId, turnCount, pageSize);
    return latestStoryMessageWindow(storyId, turnCount, current.pageSize, Math.max(current.pageSize, current.end - current.start));
  }
  return reconcileStoryMessageWindow(window, storyId, turnCount, pageSize);
}

export function expandStoryMessageWindow(window, storyId, turnCount, pageSize = DEFAULT_STORY_MESSAGE_PAGE_SIZE) {
  const current = reconcileStoryMessageWindow(window, storyId, turnCount, pageSize);
  return { ...current, start: Math.max(0, current.start - current.pageSize) };
}

/** Reposition an existing visible range after a page of older turns is prepended to loaded data. */
export function prependLoadedStoryMessagePage(window, storyId, addedTurnCount, loadedTurnCount, pageSize = DEFAULT_STORY_MESSAGE_PAGE_SIZE) {
  const added = safeCount(addedTurnCount);
  const total = safeCount(loadedTurnCount);
  const current = reconcileStoryMessageWindow(window, storyId, Math.max(0, total - added), pageSize);
  const end = Math.min(total, current.end + added);
  const shiftedStart = Math.min(end, current.start + added);
  const start = Math.max(0, shiftedStart - current.pageSize);
  return {
    ...current,
    start,
    end,
    loadedTurnCount: total,
    unseenCount: Math.max(0, total - end)
  };
}

export function visibleStoryMessageTurns(turns, window) {
  const rows = Array.isArray(turns) ? turns : [];
  const start = Math.min(rows.length, Math.max(0, safeCount(window?.start)));
  const end = Math.min(rows.length, Math.max(start, safeCount(window?.end)));
  return rows.slice(start, end);
}
