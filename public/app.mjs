import { createTextStyleEditor } from './story-text-styles.mjs?v=20261214_start_place';
import {
  excerptKey, matchesExcerpt, readExcerpts, selectedPassage, selectExcerpt, updateExcerpts,
} from './reader-excerpts.mjs';
import { renderChapterSegments } from './chapter-segments-view.mjs';
import { handleStoryTurnSubmission, isStoryTurnResultUnknown, clearUnknownSubmissionMarker } from './story-turn-submission.mjs?v=20261211_source_01';
import { initPortraitSidebar } from './portrait-sidebar-layout.mjs';
import { MemoryNotificationScopes, SingleFlightPolls, StatusNotifications } from './status-notifications.mjs';
import { diagnoseMemoryCompressionScope, formatAutoMemoryTailThreshold } from './memory-compression-diagnostics.mjs';
import { renderStoryLocationBar } from './story-location-view.mjs?v=20261212_phone_story_03';
import { createStoryCalendarControls } from './story-calendar-controls.mjs';
import { storyMessageTimeLabel } from './domain/story-time.mjs';
import { locationLabel } from './domain/story-location-state.mjs';
import { createPromptEditor, decodePromptDocument, encodePromptDocument } from './prompt-editor.mjs';
import { sourceCursorSegments } from './domain/source-cursor-marks.mjs?v=20261212_source_window';
import { renderRoleplayRoster, isSameSceneCharacter } from './roleplay-roster-view.mjs?v=20261215_expression';
import { DEFAULT_MODEL_SOURCE_WINDOW_CHARS } from './domain/source-window.mjs?v=20261212_source_policy';
import { createIntimacyEditor } from './intimacy-editor.mjs';
import { describeExpression, describeIntimacyPartners, inspectFixedCardMetaLanguage, normalizeExactNumericAge } from './domain/character-profile-contract.mjs?v=20261215_expression';
import { toGroupedCard, validateCard } from './domain/card-adapter.mjs';
import { cursorPosition, eligibleEntries, memoryEntries, storyMemoryCursor } from './domain/story-memory-visibility.mjs';
import { projectCharacterAtSource } from './domain/character-visibility.mjs';
import { characterClothingSummary, characterParticipationLabel, matchStoryRosterCharacter, sortCharacterRoster } from './character-roster.mjs';
import { projectStoryTurns } from './domain/story-turn-projection.mjs';
import { DEFAULT_STORY_MESSAGE_PAGE_SIZE, expandStoryMessageWindow, followStoryMessageTurns, latestStoryMessageWindow, prependLoadedStoryMessagePage, reconcileStoryMessageWindow, visibleStoryMessageTurns } from './story-message-window.mjs';
import { sameScene } from './domain/world-runtime.mjs';
import { CHARACTER_CLOTHING_LAYERS, CHARACTER_CLOTHING_LAYER_LABELS, inspectCharacterClothing, PLAYER_FIELD_CHARACTER_PATHS, playerLockedFields } from './domain/character-state-schema.mjs?v=20261214_player_style';
import { buildAuthoringCommands, formatAuthoringPreview } from './archive-editor.mjs';
import { formatDurationSeconds } from './domain/request-duration.mjs';
import { submitWithRevisionRecovery } from './request-recovery.mjs';

import { installComposerViewport } from './composer-viewport.mjs?v=20261213_source_coverage';
const fitStoryAction = installComposerViewport();
const $ = (selector, root = document) => root.querySelector(selector);
const $$ = (selector, root = document) => [...root.querySelectorAll(selector)];
const storyMemoryManagementSection = $('#story-memory-management');
const portraitSidebar = initPortraitSidebar({layout:$('#workspace-layout'),button:$('#portrait-right-pin'),rightPanel:$('#right-panel'),storyView:$('#story-view')});
const isLoopbackOrigin = ['localhost', '127.0.0.1', '::1', '[::1]'].includes(location.hostname) || location.hostname.endsWith('.localhost');
const serviceLabel = isLoopbackOrigin ? '本机' : '云端';
$('#import-local-connections').hidden = !isLoopbackOrigin;
const AUTO_MEMORY_JOB_IDS_KEY = 'cs-auto-memory-job-ids';
const AUTO_MEMORY_RETRY_UNCERTAIN_KEY = 'cs-auto-memory-retry-uncertain';
const AUTO_MEMORY_SCOPES_KEY = 'cs-auto-memory-notification-scopes';
function readAutoMemoryJobIds() {
  try {
    const saved = JSON.parse(localStorage.getItem(AUTO_MEMORY_JOB_IDS_KEY) || '{}');
    return new Map(Object.entries(saved).filter(([, ids]) => Array.isArray(ids)).map(([storyId, ids]) => [storyId, ids.filter((id) => typeof id === 'string').slice(-8)]));
  } catch { return new Map(); }
}
function readAutoMemoryRetryUncertain() {
  try {
    const saved = JSON.parse(localStorage.getItem(AUTO_MEMORY_RETRY_UNCERTAIN_KEY) || '[]');
    return new Set(Array.isArray(saved) ? saved.filter((key) => typeof key === 'string').slice(-100) : []);
  } catch { return new Set(); }
}
function readAutoMemoryScopes() {
  try { return JSON.parse(localStorage.getItem(AUTO_MEMORY_SCOPES_KEY) || '{}'); } catch { return {}; }
}
function persistAutoMemoryScopes() {
  try { localStorage.setItem(AUTO_MEMORY_SCOPES_KEY, JSON.stringify(state.autoMemoryScopes.serialize())); } catch {}
}
function persistAutoMemoryRetryUncertain() {
  try { localStorage.setItem(AUTO_MEMORY_RETRY_UNCERTAIN_KEY, JSON.stringify([...state.autoMemoryRetryUncertain].slice(-100))); } catch {}
}
function persistAutoMemoryJobIds() {
  try { localStorage.setItem(AUTO_MEMORY_JOB_IDS_KEY, JSON.stringify(Object.fromEntries([...state.autoMemoryJobIds].slice(-100)))); } catch {}
}
function rememberAutoMemoryJob(storyId, jobId) {
  if (!storyId || !jobId) return;
  const ids = state.autoMemoryJobIds.get(String(storyId)) || [];
  state.autoMemoryJobIds.set(String(storyId), [...new Set([...ids, String(jobId)])].slice(-8));
  persistAutoMemoryJobIds();
}
const state = {
  workspaces: [], workspaceId: '', documents: [], document: null, allDocuments: [], documentLibraryScope: 'workspace',
  chapters: [], chapter: null, readerText: '', readerEnd: 0, readerLength: 0,
  stories: [], story: null, storyTimeline: [], storyMode: 'roleplay', selectedCharacterId: '', assistantLoadedStoryId: '', characterRosterSearch: '', characterRosterFilter: 'all',
  activeView: 'reader', rightTab: 'characters', storyPane: 'roleplay', storyReaderIndex: null, storyReaderText: '', storyReaderEnd: 0, storyReaderLength: 0, storyReaderLoaded: false, storyReaderRequest: 0, storyReaderFollowsStory: true, storyReaderLastFollowOffset: -1, storyReaderFollowInFlight: false, storyBookmarkRequest: 0, selectedChapterDialogIndex: null, chapterOperationSelection: [], generationTargetNames: [],
  sideChapterIndex: null, sideChapterText: '', sideChapterEnd: 0, sideChapterLength: 0, sideChapterLoaded: false, sideChapterRequest: 0,
  conversations: [], conversation: null, connections: [], artifacts: [], templates: [], cardEditorSource: 'form', inferenceCandidates: new Map(),
  eventSource: null, pendingJobs: new Map(), prefetchJobId: '', storyMessageWindow: null, storyMessageAnchor: null, storyMessageScrollRestoreGeneration: 0, storyMessageResizeObserver: null, storyTranscriptMessages: [], storyMessageCursor: null, storyMessageLoadedEarlier: false, storyFullMessages: null, storyAssistantMessages: null,  autoMemoryJobIds: readAutoMemoryJobIds(), autoMemoryRetryUncertain: readAutoMemoryRetryUncertain(), autoMemoryScopes: new MemoryNotificationScopes(readAutoMemoryScopes()), autoMemoryJobs: new Map(), autoMemoryPolls: new Map(), autoMemoryPollInFlight: new SingleFlightPolls(), autoMemoryPollStartedAt: new Map(), autoMemoryReads: new Set(), autoMemoryReadFailures: new Map(), autoMemoryPollFailures: new Map(), autoMemoryChecks: new Set(), pendingAuthoringRequest: null, deviceId: localStorage.getItem('cs-device-id') || crypto.randomUUID()
};
let selectedLocationDraftId = '';
let locationDraftDirty = false;
let locationEditorStoryId = '';
let pendingLocationPreview = null;
localStorage.setItem('cs-device-id', state.deviceId);


const statusLabels = { memory: '记忆', characters: '角色' };
let savedNotifications = {};
try { savedNotifications = JSON.parse(localStorage.getItem('cs-status-notifications') || '{}'); } catch {}
const statusNotifications = new StatusNotifications(savedNotifications);

function notificationScope(type) {
  if (type === 'memory') return memoryNotificationScope(state.story?.id || '');
  const documentId = state.document?.id || state.story?.document_id || '';
  return `${state.workspaceId}:${documentId}${type === 'characters' ? '' : `:${state.story?.id || ''}`}`;
}
function memoryNotificationScope(storyId) {
  const isCurrent = String(state.story?.id || '') === String(storyId || '');
  const story = isCurrent ? state.story : state.stories.find((item) => String(item.id) === String(storyId));
  const workspaceId = story?.workspace_id || (isCurrent ? state.workspaceId : '');
  const documentId = story?.document_id || (isCurrent ? state.document?.id : '');
  const scope = state.autoMemoryScopes.scope(storyId, { workspaceId, documentId });
  persistAutoMemoryScopes();
  return scope;
}
function renderStatusLights() {
  for (const [type, label] of Object.entries(statusLabels)) {
    const light = $(`#light-${type}`);
    if (!light) continue;
    const status = statusNotifications.state(notificationScope(type), type);
    const description = { idle: '空闲', running: `处理中${status.pending > 1 ? ` ${status.pending} 项` : ''}`, unread: '新结果', failed: '失败' }[status.phase];
    light.dataset.state = status.phase;
    light.dataset.active = String(status.phase === 'unread');
    light.classList.toggle('pulse', status.phase === 'running');
    light.querySelector('.status-indicator-label').textContent = `${label} · ${description}`;
    light.title = status.error || `${label}：${description}。闪动表示处理中，亮起表示有未查看结果；查看后熄灭。`;
    light.setAttribute('aria-label', `${label}：${description}${status.error ? `，${status.error}` : ''}`);
  }
  try { localStorage.setItem('cs-status-notifications', JSON.stringify(statusNotifications.serialize())); } catch {}
}
function acknowledgeNotification(type) {
  statusNotifications.acknowledge(notificationScope(type), type);
  renderStatusLights();
}
function openMemoryPanelFromNotification() {
  if (!state.story) { showToast('请先打开一个故事。'); return; }
  if (state.activeView !== 'story') showView('story');
  state.storyMode = 'roleplay';
  state.storyPane = 'roleplay';
  state.rightTab = 'memories';
  persistRecentStorySession();
  renderStory();
  renderRightPanel('memories');
  syncStoryModeLayout({ resetScroll: true });
}
function notificationType(kind) {
  return ({ generation: 'characters', 'memory-auto': 'memory' })[kind];
}
function trackPendingJob(jobId, pending) {
  const type = notificationType(pending.kind);
  if (type) {
    pending.notificationType = type;
    pending.notificationScope = notificationScope(type);
    statusNotifications.start(pending.notificationScope, type, jobId);
    renderStatusLights();
  }
  state.pendingJobs.set(jobId, pending);
}
function settleJobNotification(jobId, pending, status, error = '') {
  if (!pending?.notificationType) return;
  statusNotifications.finish(pending.notificationScope, pending.notificationType, jobId, { error: ['failed', 'unknown', 'interrupted_unknown'].includes(status) ? error || '任务未完成，请查看详情。' : '', cancelled: status === 'cancelled' });
  renderStatusLights();
}
$('#light-memory')?.addEventListener('click', () => openMemoryPanelFromNotification());
$('#light-characters')?.addEventListener('click', () => { openCandidateDepot(); });

function recentStoryModeKey(workspaceId, storyId) {
  return `cs-last-story-mode:${workspaceId}:${storyId}`;
}

function persistRecentStorySession() {
  if (!state.workspaceId || !state.story?.id) return;
  localStorage.removeItem('cs-reader-book:'+state.workspaceId);
  localStorage.setItem('cs-last-workspace', state.workspaceId);
  localStorage.setItem(`cs-last-story:${state.workspaceId}`, state.story.id);
  localStorage.setItem(recentStoryModeKey(state.workspaceId, state.story.id), state.storyMode);
}

const rightPanelComponentBin = $('#right-panel-component-bin');
for (const selector of ['#chapter-end-panel', '#story-prefetch-panel', '#story-jump-panel', '#story-checkpoint-panel', '#story-management-panel', '#character-inspector']) {
  const component = $(selector);
  if (component) rightPanelComponentBin.append(component);
}
// Unified document library uses #library-unified-documents
$('#character-generation-host').append($('#character-generation-panel'));
$('#character-generation-panel').insertBefore($('#generation-candidates'), $('#character-generation-panel').querySelector('summary').nextSibling);

function openLibraryPicker(tab = 'documents') {
  const dialog = $('#library-picker-dialog');
  for (const button of $$('.picker-tabs [data-library-tab]')) button.classList.toggle('active', button.dataset.libraryTab === tab);
  for (const panel of $$('.library-picker-panel')) panel.classList.toggle('hidden', panel.id !== `library-panel-${tab}`);
  if (tab === 'documents') {
    renderUnifiedDocuments(state.documentLibraryScope || 'all').catch((e) => showToast(e.message, 'error'));
  }
  if (!dialog.open) dialog.showModal();
}

let workspaceRequest = 0;
let workspacePickerRequest = 0;
$('#open-workspace-picker').addEventListener('click', async () => {
  const dialog = $('#workspace-picker-dialog');
  dialog.showModal();
  renderWorkspacePicker();
  const grid = $('#workspace-picker-grid');
  if (!state.workspaces.length) grid.replaceChildren(node('p','muted','正在读取工作区…'));
  const token = ++workspacePickerRequest;
  try {
    const rows = await request('/api/v1/workspaces');
    if (token !== workspacePickerRequest) return;
    state.workspaces = rows;
    const select = $('#workspace-select');
    select.replaceChildren(option('', '选择工作区'), ...rows.map(w => option(w.id,w.name)));
    select.value = state.workspaceId;
    renderWorkspacePicker();
  } catch (error) {
    if (token !== workspacePickerRequest) return;
    const retry = node('button','quiet-button','读取失败，重新加载');
    retry.onclick = () => { dialog.close(); $('#open-workspace-picker').click(); };
    grid.append(retry);
  }
});
$('#workspace-picker-grid').addEventListener('click', async (event) => {
  const button = event.target.closest('[data-workspace-id]');
  if (!button) return;
  $('#workspace-picker-dialog').close();
  $('#workspace-select').value = button.dataset.workspaceId;
  await selectWorkspace(button.dataset.workspaceId);
});
$('#open-library-picker').addEventListener('click', () => openLibraryPicker('documents'));
$('#open-stories-picker').addEventListener('click', () => openLibraryPicker('stories'));
$('#open-conversations-picker').addEventListener('click', () => openLibraryPicker('conversations'));
$$('.picker-tabs [data-library-tab]').forEach((button) => button.addEventListener('click', () => {
  for (const item of $$('.picker-tabs [data-library-tab]')) item.classList.toggle('active', item === button);
  for (const panel of $$('.library-picker-panel')) panel.classList.toggle('hidden', panel.id !== `library-panel-${button.dataset.libraryTab}`);
  if (button.dataset.libraryTab === 'documents') {
    renderUnifiedDocuments(state.documentLibraryScope || 'all').catch((e) => showToast(e.message, 'error'));
  }
}));
$('#sidebar-new-story').addEventListener('click', () => $('#new-story').click());
$('#sidebar-import-document').addEventListener('click', () => { openLibraryPicker('documents'); });
$('#library-import-document').addEventListener('click', () => $('#import-document').click());
$('#doc-scope-all')?.addEventListener('click', () => renderUnifiedDocuments('all'));
$('#doc-scope-workspace')?.addEventListener('click', () => renderUnifiedDocuments('workspace'));
$$('[data-close-dialog]').forEach((button) => button.addEventListener('click', () => $(`#${button.dataset.closeDialog}`).close()));
$('#prestory-open-character-generation').addEventListener('click', () => openStoryToolDialog('character-generation-dialog'));
$('#open-character-generation').addEventListener('click', () => openStoryToolDialog('character-generation-dialog'));
async function openStoryToolDialog(id, options = null) {
  if (id === 'character-generation-dialog' && state.story) {
    try { if (!await ensureBookDirectory()) return; }
    catch (error) { showToast(`加载章节目录失败，请重试。 ${error.message}`, 'error'); return; }
  }
  const dialog = $(`#${id}`);
  const panel = $('#character-generation-panel');
  if (id === 'character-generation-dialog') {
    const config = Array.isArray(options) ? { selectedChapterIndices: options } : options || {};
    invalidateGenerationScope();
    state.generationTargetNames = config.targetName ? [String(config.targetName)] : [];
    $('#generation-target-names').value = state.generationTargetNames.join('、');
    if (Array.isArray(config.selectedChapterIndices)) {
      resetGenerationBooks();
      if(state.document)generationBookEntry(state.document).selected=config.selectedChapterIndices.map(Number);
      fillGenerationChapters();
    }
    $('#generation-multi-pick').checked = false;
    updateGenerationPlan();
    const hint = $('#generation-target-hint');
    const clear = $('#generation-target-clear');
    if (state.generationTargetNames.length) {
      $('#generation-terms').value = escapeRegexLiteral(state.generationTargetNames[0]);
      $('#generation-left').value = '2000';
      $('#generation-right').value = '2000';
      $('#generation-candidate-limit').value = '1';
      hint.textContent = `本次指定生成：${state.generationTargetNames[0]}。可按需调整下方搜索范围。`;
      hint.classList.remove('hidden');
      clear.classList.remove('hidden');
    } else {
      hint.classList.add('hidden');
      clear.classList.add('hidden');
    }
  }
  panel.open = true;
  if (!dialog.open) dialog.showModal();
  panel.dispatchEvent(new Event('toggle'));
  if (id === 'character-generation-dialog') {
    $('#character-generation-host').scrollTop=0;
    restoreGenerationDialogCandidates();
  }
}
$('#assistant-reader-open').addEventListener('click', () => openStoryReader({ follow: true }));
$('#story-reader-directory').addEventListener('click', () => openStoryChapterPicker(state.storyReaderIndex));
$('#open-story-chapters').addEventListener('click', () => openStoryChapterPicker(state.story?.state?.cursor?.chapter_index));
$('#assistant-chapters-open').addEventListener('click', () => openStoryChapterPicker(state.storyReaderIndex ?? state.story?.state?.cursor?.chapter_index));
$('#story-reader-bookmarks').addEventListener('click', () => openStoryBookmarks());
$('#story-reader-bookmark-toggle').addEventListener('click', () => toggleStoryReaderBookmark().catch((error) => showToast(error.message, 'error')));
$('#assistant-chat-open').addEventListener('click', () => { state.storyPane = 'assistant'; renderStory(); });
$('#story-reader-return').addEventListener('click', () => { state.storyPane = state.storyMode === 'assistant' ? 'assistant' : 'roleplay'; renderStory(); });
$('#story-reader-follow').addEventListener('click', () => {
  state.storyReaderFollowsStory = !state.storyReaderFollowsStory;
  if (state.storyReaderFollowsStory) state.storyReaderLastFollowOffset = -1;
  $('#story-reader-follow').setAttribute('aria-pressed', String(state.storyReaderFollowsStory));
  $('#story-reader-follow').textContent = state.storyReaderFollowsStory ? '跟随扮演位置' : '手动阅读';
  if (state.storyReaderFollowsStory && state.story) openStoryReader({ follow: true });
});
$('#story-reader-retry').addEventListener('click', () => {
  if (state.storyReaderIndex != null) loadStoryReaderChapter(state.storyReaderIndex).catch((error) => setStoryReaderError(error));
});
$('#story-reader-more').addEventListener('click', () => {
  if (state.storyReaderIndex != null) loadStoryReaderChapter(state.storyReaderIndex, state.storyReaderEnd).catch((error) => setStoryReaderError(error));
});
$('#story-chapter-dialog').addEventListener('close', () => { $('#chapter-picker-search').value = ''; });
$('#chapter-picker-search').addEventListener('input', () => renderStoryChapterPickerList());
$('#story-reader-directory').setAttribute('aria-haspopup', 'dialog');
$('#open-story-chapters').setAttribute('aria-haspopup', 'dialog');
$('#assistant-chapters-open').setAttribute('aria-haspopup', 'dialog');
$('#story-reader-bookmarks').setAttribute('aria-haspopup', 'dialog');

function escapeText(value) { return String(value ?? ''); }
function formatUsageLabel(usage, durationMs = null) {
  if (!usage) return durationMs != null ? `用量：未结算 · ${formatDurationSeconds(durationMs)}` : '用量：未结算';
  const tokens = (value) => Number.isFinite(value) ? Number(value).toLocaleString() : '未知';
  const cacheKnown = Number(usage.cache_known_records) || (usage.cache_hit_available ? 1 : 0);
  const cacheUnknown = Number(usage.cache_unknown_records) || (usage.cache_hit_available ? 0 : 1);
  let cache = '缓存命中：未提供';
  if (usage.cache_rate_available && Number.isFinite(usage.cache_hit_rate)) cache = `缓存命中 ${tokens(usage.cached_tokens)} · ${(usage.cache_hit_rate * 100).toFixed(1)}%`;
  else if (usage.cache_hit_available && Number.isFinite(usage.cached_tokens)) cache = `缓存命中 ${tokens(usage.cached_tokens)} tokens`;
  else if (cacheKnown) cache = `缓存命中已知 ${tokens(usage.cached_tokens)} tokens${cacheUnknown ? ` · ${cacheUnknown} 次未提供` : ''}`;
  const reasoning = Number.isFinite(usage.reasoning_tokens) ? ` · 推理 ${tokens(usage.reasoning_tokens)} tokens` : '';
  const calls=usage.request_count>1?' · '+usage.request_count+' 次请求合计':'';
  const mismatch=usage.thinking_ignored || (usage.thinking_effort==='none' && usage.reasoning_tokens>0)
    ? (usage.reasoning_tokens>0?' · 已选关闭，接口仍计入推理':' · 已选关闭，接口仍返回推理内容') : '';
  const visibleOutput = Number.isFinite(usage.visible_output_chars) ? ` · 可见正文 ${tokens(usage.visible_output_chars)} 字符` : '';
  const actualDurationMs = durationMs ?? usage.duration_ms;
  const durationText = actualDurationMs != null && Number.isFinite(Number(actualDurationMs))
    ? ` · ${formatDurationSeconds(actualDurationMs)}`
    : '';
  return `输入 ${tokens(usage.input_tokens)} / 输出 ${tokens(usage.output_tokens)} / 合计 ${tokens(usage.total_tokens)} tokens · ${cache}${reasoning}${calls}${mismatch}${visibleOutput}${durationText}${usage.cache_conflict ? ' · 服务商字段冲突' : ''}${usage.estimated ? ' · 含估算' : ''}${usage.settlement_status === 'in_progress' ? ' · 进行中' : usage.settlement_status === 'unsettled' ? ' · 未结算' : ''}`;
}
function formatJobTiming(job = {}) {
  const result=job?.result&&typeof job.result==='object'?job.result:{};
  const error=job?.error&&typeof job.error==='object'?job.error:{};
  const duration=result.duration_ms??error.duration_ms??job.duration_ms;
  const queue=result.queue_duration_ms??error.queue_duration_ms??job.queue_duration_ms;
  const started=result.started_at??error.started_at??job.started_at;
  const finished=result.finished_at??error.finished_at??job.finished_at;
  const timestamp=(value)=>value?new Date(value).toLocaleString():'未记录';
  return `任务用时 ${formatDurationSeconds(duration,{prefix:'',fallback:'未记录'})} · 排队 ${formatDurationSeconds(queue,{prefix:'',fallback:'未记录'})} · 开始 ${timestamp(started)} · 结束 ${timestamp(finished)}`;
}
function formatJobFailure(job, fallback) {
  const coverage=generationCoverageText(job?.error?.source_coverage);
  const upstream = Number.isInteger(job.error?.upstream_http_status) ? `（上游 HTTP ${job.error.upstream_http_status}）` : '';
  const code = String(job.error?.code || '');
  const message = `${generationFailureHelp(code, job.error?.message || fallback || `任务状态：${job.status}`)}${upstream}`;
  const usage=job.error?.usage?` · 模型请求用量：${formatUsageLabel(job.error.usage)}`:'';
  return [message,coverage,usage,formatJobTiming(job)].filter(Boolean).join(' · ');
}
function generationFailureHelp(code, fallback = '') {
  const messages = {
    provider_account_rejected: '当前 AI 网关的上游账号请求被拒绝（HTTP 403），没有返回角色资料。请检查当前连接的账户状态或权限。',
    generation_json_invalid: '模型返回的内容不是有效 JSON。可减少候选数或缩小原文范围后重试。',
    generation_response_truncated: '模型输出被截断。可减少候选数或缩小原文范围；若连接支持更高输出上限，也可提高上限后重试。',
    generation_response_too_large: '模型返回内容超过角色候选处理上限。请减少候选数或缩小原文范围后重试。',
    generation_candidates_invalid: '模型返回的候选数量或结构不符合要求。请查看批次诊断后调整候选数或重试。',
    generation_candidate_limit: '本次角色候选数量超过上限。请减少候选数后重试。',
    generation_candidate_invalid: '模型返回的候选结构无效。请查看字段诊断并缩小原文范围后重试。',
    generation_inference_invalid: '角色卡中的推定字段缺少合法理由或原文依据。请查看字段诊断后重试。',
    generation_field_evidence_missing: '部分角色字段没有对应的原文引用。请查看字段诊断后扩大原文范围或重新生成。',
    generation_field_path_invalid: '角色卡字段路径不受支持。请查看字段诊断并重新生成。',
    generation_array_path_invalid: '角色卡包含无法安全保存的数组字段。请查看字段诊断并重新生成。',
    generation_conflict_reference_invalid: '冲突说明中的字段或原文引用无效。请重新生成并检查引用。',
    generation_clothing_invalid: '角色卡衣装字段格式无效。请确认使用八层服装字段后重试。',
    generation_targets_invalid: '指定角色姓名数量或长度无效。请检查姓名后重试。',
    source_revision_changed: '作品原文版本已变化，本次任务未能按旧版本完成。刷新作品后重新选择原文范围。',
    source_scope_empty: '所选章节和检索条件没有可用原文范围。请扩大章节范围或修改检索词。',
    generation_citation_out_of_scope: '候选引文无法在本次原文范围内逐字定位。请检查章节和原文范围后再生成。',
    generation_citation_ambiguous: '候选引文在本次原文中有多个位置，无法确定引用位置。请缩小章节或原文范围后重试。',
    generation_citations_invalid: '候选没有提供有效原文引用，因此不能通过校验。请重新生成并检查引用。',
    generation_citation_invalid: '候选引用编号或位置无效。请重新生成并检查原文引用。',
    generation_card_invalid: '角色卡结构无效。请查看批次诊断后缩小范围或重新生成。',
    generation_card_incomplete: '角色卡缺少必需资料。请查看批次诊断后缩小范围或重新生成。',
    generation_card_name_missing: '候选缺少有效姓名，无法保存。请确认目标姓名后重试。',
    generation_target_mismatch: '模型返回的人物不符合指定姓名。请检查原文命中和目标姓名。',
    generation_field_evidence_invalid: '角色卡字段缺少有效原文依据。请检查引文和字段诊断。',
    generation_failed: '本次没有生成可用的角色候选。请查看失败批次和校验原因。',
    provider_result_unknown: '上游请求结果未知。请先查询原任务；确认结果前不要直接重发，以免重复计费。',
    inference_response_truncated: '单字段推定响应被截断，候选不能应用。请缩短原文范围后重试。',
    provider_attempt_failed: 'AI 服务请求未完成。请查看连接状态和批次诊断后重试。',
    duplicate_charge_ack_required: '服务端要求先明确确认重复计费风险，再提交重试。',
    provider_retryable_error: 'AI 服务暂时未完成请求。请查看用量和批次诊断，再决定是否重试。',
    provider_unavailable: 'AI 服务当前不可用。请检查连接配置和服务状态后重试。',
    provider_request_rejected: 'AI 服务拒绝了请求。请检查连接配置、模型能力和输出参数。',
    job_wait_timeout: '任务仍在后台处理中，尚未确认失败。请刷新作品角色卡中的最近任务；不要重新提交同一任务。'
  };
  return messages[code] || fallback || '任务未能完成。请查看任务详情后重试。';
}
function generationOutcomeUnknown(error) {
  return isStoryTurnResultUnknown(error);
}
function generationSubmissionUnknown(error) {
  if (typeof error?.transportUnknown === 'boolean') return error.transportUnknown;
  return !Number.isInteger(error?.status) || error.status >= 500 || ['service_unreachable', 'invalid_api_response'].includes(error?.code);
}
function jobHasUnknownProviderResult(job) {
  const diagnostics = Array.isArray(job?.error?.diagnostics) ? job.error.diagnostics : job?.error?.details?.diagnostics || [];
  return ['interrupted_unknown', 'unknown'].includes(job?.status)
    || job?.error?.code === 'provider_result_unknown'
    || diagnostics.some((item) => item.code === 'provider_result_unknown' || item.status === 'unknown')
    || jobFailedBatches(job).some((item) => item.code === 'provider_result_unknown' || item.status === 'unknown');
}
function generationDiagnosticText(item = {}) {
  const batch = Number.isSafeInteger(Number(item.batch_index)) && Number(item.batch_index) >= 0 ? `批次 ${Number(item.batch_index) + 1}` : '任务';
  const candidate = Number.isSafeInteger(item.candidate_index) ? `，第 ${item.candidate_index + 1} 个候选` : '';
  const code = String(item.code || item.status || 'generation_batch_failed');
  const reason = generationFailureHelp(code, '此批次未通过角色卡校验。');
  const field = item.field_path ? `字段 ${item.field_path}：` : '';
  const detail = item.reason && !messagesMatch(reason, item.reason) ? `（${item.reason}）` : '';
  const issues = Array.isArray(item.issues) ? item.issues.slice(0, 8).map((issue) => {
    const path = typeof issue?.path === 'string' ? issue.path.slice(0, 160) : '';
    const issueCode = typeof issue?.code === 'string' ? issue.code.slice(0, 100) : '';
    return path ? `${path}${issueCode ? ` [${issueCode}]` : ''}` : '';
  }).filter(Boolean) : [];
  const issueText = issues.length ? `；问题字段：${issues.join('、')}` : '';
  return `${batch}${candidate}：${field}${reason}${detail}${issueText} [${code}]`;
}
function jobFailedBatches(job) {
  const result = job?.result || {};
  const direct = Array.isArray(result.failed_batches) ? result.failed_batches : [];
  const source = Array.isArray(result.source?.failed_batches) ? result.source.failed_batches : [];
  if (!source.length) return direct;
  if (!direct.length) return source;
  const seen = new Set(direct.map((item) => `${item.batch_index ?? ''}:${item.code || item.status || ''}:${item.reason || ''}`));
  return [...direct, ...source.filter((item) => !seen.has(`${item.batch_index ?? ''}:${item.code || item.status || ''}:${item.reason || ''}`))];
}
function messagesMatch(message, reason) {
  return String(message).toLocaleLowerCase().includes(String(reason).toLocaleLowerCase());
}
function makeJobError(jobError = {}, status = 'failed', fallback = '') {
  const code = String(jobError.code || (status === 'interrupted_unknown' ? 'provider_result_unknown' : 'job_failed'));
  const error = new Error(generationFailureHelp(code, jobError.message || fallback || `任务状态：${status}`));
  error.code = code;
  error.jobStatus = String(status || 'failed');
  error.sourceCoverage=jobError.source_coverage;
  error.httpStatus = Number.isInteger(jobError.http_status) ? jobError.http_status : null;
  error.transportUnknown = ['interrupted_unknown', 'unknown'].includes(error.jobStatus)
    || ['provider_result_unknown', 'job_wait_timeout'].includes(code);
  error.retryable = Boolean(jobError.retryable);
  error.usage = jobError.usage || null;
  error.duration_ms = jobError.duration_ms ?? null;
  error.queue_duration_ms = jobError.queue_duration_ms ?? null;
  error.started_at = jobError.started_at ?? null;
  error.finished_at = jobError.finished_at ?? null;
  error.upstream_http_status = jobError.upstream_http_status;
  error.source_message = jobError.message || '';
  error.details = { ...(jobError.details || {}) };
  if (jobError.category) error.details.category = String(jobError.category);
  if (Array.isArray(jobError.diagnostics)) error.details.diagnostics = jobError.diagnostics;
  return error;
}
function appendGenerationFailureDetails(container, source = {}) {
  const diagnostics = source.details?.diagnostics || source.diagnostics || [];
  const batches = source.result ? jobFailedBatches(source) : source.failed_batches || [];
  if (!diagnostics.length && !batches.length && !source.usage && !source.upstream_http_status && !source.code && !source.source_message && !source.message) return;
  const details = document.createElement('details');
  details.append(node('summary', '', '查看失败阶段、校验原因与用量'));
  if (source.code) details.append(node('p', 'muted tiny', `错误代码：${source.code}`));
  const serviceMessage = source.source_message || (!(source instanceof Error) ? source.message : '');
  if (serviceMessage) details.append(node('p', 'muted tiny', `服务端说明：${serviceMessage}`));
  if (diagnostics.length || batches.length) {
    const list = node('ul', 'generation-citations');
    for (const item of [...diagnostics, ...batches]) list.append(node('li', '', generationDiagnosticText(item)));
    details.append(list);
  }
  if (Number.isInteger(source.upstream_http_status)) details.append(node('p', 'muted tiny', `上游 HTTP ${source.upstream_http_status}`));
  if (source.usage) details.append(node('p', 'muted tiny', formatUsageLabel(source.usage)));
  container.append(details);
}
function generationCoverageText(coverage,compact=false) {
  if (!coverage?.total_chars) return '';
  const ratio=Math.min(1,coverage.covered_chars/coverage.total_chars);
  const percent=ratio===1?'100':String(Math.floor(ratio*1000)/10);
  const mode=coverage.mode==='extracted'? '分批提取 '+coverage.completed_source_batches+'/'+coverage.source_batches:'一次发送';
  const count=n=>Number(n).toLocaleString('zh-CN');
  return (compact?'覆盖 ':'原文覆盖率 ')+percent+'%'+(compact?'':' · '+count(coverage.covered_chars)+' / '+count(coverage.total_chars)+' 字')+' · '+mode;
}

function generationCoverageMeter(coverage) {
  const block=node('div','generation-source-coverage');
  const text=generationCoverageText(coverage);
  const meter=node('progress','');
  meter.max=coverage.total_chars;
  meter.value=coverage.covered_chars;
  meter.setAttribute('aria-label',text);
  block.append(node('span','',text),meter);
  return block;
}
function generationOutcomeMessage(job, candidates = []) {
  const ready = candidates.filter((candidate) => candidate.status === 'ready').length;
  const partial = candidates.filter((candidate) => candidate.status === 'partial').length;
  const applied = candidates.filter((candidate) => candidate.status === 'applied').length;
  const failedBatches = jobFailedBatches(job);
  const usage = job?.result?.usage || job?.usage || candidates.find((c) => c?.data?.usage)?.data?.usage;
  const usageSuffix = usage ? ' · 模型用量 '+formatUsageLabel(usage) : '';
  const coverage=generationCoverageText(job?.result?.source_coverage || candidates[0]?.data?.source?.source_coverage);
  const taskTiming=(!candidates.length && coverage?' · '+coverage:'')+' · '+formatJobTiming(job);
  if (!candidates.length && job?.result?.candidate_ids?.length && !failedBatches.length) return `已生成 ${job.result.candidate_ids.length} 张候选，已应用的卡可在角色资料中查看；可以重新生成。${usageSuffix}${taskTiming}`;
  if (!candidates.length) return failedBatches.length
    ? `任务完成但没有可审核候选；${failedBatches.map(generationDiagnosticText).join(' ')}${usageSuffix}${taskTiming} `
    : `任务完成，但没有生成可审核候选。请检查任务详情后调整原文范围。${usageSuffix}${taskTiming}`;
  const parts = [];
  if (coverage) parts.push(coverage);
  if (job?.result?.rounds?.length) parts.push('已完成 ' + job.result.rounds.length + ' 轮');
  if (applied) parts.push(`${applied} 张完整候选已应用`);
  if (ready) parts.push(`${ready} 张完整候选可以审核并应用`);
  if (partial) parts.push(`${partial} 张部分候选不可应用`);
  if (job?.result?.status === 'partial' || failedBatches.length) parts.push('本次任务部分完成，失败批次见任务详情');
  return `${parts.join('；')}。${usageSuffix}${taskTiming}`;
}
function generationApplicationOutcomeMessage(job, candidates = []) {
  const applications = Array.isArray(job?.result?.applications) ? job.result.applications : [];
  if (!applications.length) return candidates.length ? '完整候选已保存，需审核后应用。' : '';
  const applied = applications.filter((item) => item?.status === 'applied').length;
  const pendingItems = applications.filter((item) => item?.status !== 'applied');
  const pending = pendingItems.length;
  if (!pending) return `已将 ${applied} 张通过校验的完整候选原子写入作品卡和当前故事。`;
  const reasons = [...new Set(pendingItems.map((item) => String(item?.error?.code || '').trim()).filter(Boolean))];
  return `已原子应用 ${applied} 张；${pending} 张应用待处理，候选仍保留，作品卡和故事都未被该失败项改写。${reasons.length ? `原因：${reasons.join('、')}。` : ''}`;
}
function node(tag, className, value) {
  const item = document.createElement(tag);
  if (className) item.className = className;
  if (value != null) item.textContent = escapeText(value);
  return item;
}
function option(value, label) {
  const item = node('option', '', label);
  item.value = value;
  return item;
}
function isWholeDocumentChapter(chapter) {
  return Number(chapter?.chapter_index) === 0 && /^(?:全文|卷首说明)$/u.test(String(chapter?.title || '').trim());
}
function chapterOrdinal(chapter,hasWholeDocument=state.chapters.some(isWholeDocumentChapter)) {
  return Math.max(1, Number(chapter?.chapter_index) + 1 - (hasWholeDocument ? 1 : 0));
}
function chapterDisplayName(chapter,hasWholeDocument) {
  const title = String(chapter?.title || '未命名章节').trim();
  if (isWholeDocumentChapter(chapter) || /^(?:前传\s*[：:·—]|第[零〇一二三四五六七八九十百千万\d]+部\s)/u.test(title)) return title;
  if (/^(?:第\s*[零〇一二三四五六七八九十百千万\d]+\s*章|chapter\s+\d+|\d+\s*[.、])/iu.test(title)) return title;
  return `${chapterOrdinal(chapter,hasWholeDocument)}. ${title}`;
}
function chapterPositionLabel(chapter) {
  if (isWholeDocumentChapter(chapter)) return chapter.title;
  const hasWholeDocument = state.chapters.some((item) => isWholeDocumentChapter(item));
  const total = state.chapters.length - (hasWholeDocument ? 1 : 0);
  return `第 ${chapterOrdinal(chapter)} / ${total} 章`;
}
function effectiveChapters(rows, included=[], excluded=[]) {
  if (!excluded.length) return included;
  const skip=new Set(excluded);
  const scope=included.length ? included : rows.map(row=>Number(row.chapter_index));
  return scope.filter(index=>!skip.has(index));
}

function createChapterPicker({ selectedIndices = [], excludedIndices = [], maxSelections = Infinity, label = '选择章节', chapters } = {}) {
  const currentChapters = () => chapters || state.chapters;
  const hasWholeDocument=currentChapters().some(isWholeDocumentChapter);
  const valid=new Set(currentChapters().map(c=>Number(c.chapter_index)));
  let selected = new Set(selectedIndices.map(Number).filter(index=>valid.has(index)).slice(0,maxSelections));
  const excluded=new Set(excludedIndices.filter(index=>valid.has(index)));
  const root = node('div', 'chapter-picker');
  const toolbar = node('div', 'chapter-picker-toolbar');
  const search = document.createElement('input');
  search.type = 'search';
  search.className = 'chapter-picker-search-input';
  search.placeholder = '搜索章节标题或序号…';
  search.setAttribute('aria-label', `${label}：搜索`);

  const batchSelect = document.createElement('select');
  batchSelect.className = 'chapter-picker-batch-select';
  batchSelect.setAttribute('aria-label', `${label}：章节分段`);

  const totalChapters = currentChapters().length;
  const batchSize = 100;
  const optAll = document.createElement('option');
  optAll.value = 'all';
  optAll.textContent = `全部 / 搜索 (${totalChapters} 章)`;
  batchSelect.append(optAll);

  if (totalChapters > 0) {
    const batchCount = Math.ceil(totalChapters / batchSize);
    for (let i = 0; i < batchCount; i++) {
      const startIdx = i * batchSize + 1;
      const endIdx = Math.min((i + 1) * batchSize, totalChapters);
      const opt = document.createElement('option');
      opt.value = `${startIdx}-${endIdx}`;
      opt.textContent = `第 ${startIdx} - ${endIdx} 章`;
      batchSelect.append(opt);
    }
  }

  const rangeRow = node('div', 'chapter-picker-range-row');
  const rangeInput = document.createElement('input');
  rangeInput.type = 'text';
  rangeInput.className = 'chapter-picker-range-input';
  rangeInput.placeholder = '范围如 347-348';
  rangeInput.title = '输入章节范围，如 1-10 或 347-348';
  const applyRangeBtn = node('button', 'quiet-button compact', '按范围勾选');
  applyRangeBtn.type = 'button';

  const selectMatches = node('button', 'quiet-button compact', '全选当前');
  selectMatches.type = 'button';
  const clear = node('button', 'quiet-button compact', '清空选择');
  clear.type = 'button';


  toolbar.append(search, batchSelect, selectMatches, clear);
  const excludeRange=node('button','quiet-button compact chapter-exclude-range','× 排除范围');
  excludeRange.type='button';
  rangeRow.append(rangeInput, applyRangeBtn, excludeRange);
  const list = node('div', 'chapter-checkbox-list');
  list.setAttribute('role', 'group');
  list.setAttribute('aria-label', label);
  const paginationBar = node('div', 'chapter-picker-pagination');
  const prevBtn = node('button', 'quiet-button compact', '◀ 上一页');
  prevBtn.type = 'button';
  const pageInfo = node('span', 'page-info');
  const nextBtn = node('button', 'quiet-button compact', '下一页 ▶');
  nextBtn.type = 'button';
  const showAllBtn = node('button', 'quiet-button compact', '显示全部');
  showAllBtn.type = 'button';
  paginationBar.append(prevBtn, pageInfo, nextBtn, showAllBtn);

  const summary = node('p', 'chapter-picker-summary muted tiny');
  summary.setAttribute('aria-live', 'polite');
  root.append(toolbar, rangeRow, list, paginationBar, summary);

  let currentPage = 1;
  const pageSize = 100;
  let showAll = false;

  const getActiveBatchRange = () => {
    const val = batchSelect.value;
    if (!val || val === 'all') return null;
    const [start, end] = val.split('-').map(Number);
    return { start, end };
  };

  const matchingChapters = () => {
    const query = search.value.trim().toLocaleLowerCase();
    const batchRange = getActiveBatchRange();
    return currentChapters().filter((chapter) => {
      const ordinal = chapterOrdinal(chapter,hasWholeDocument);
      if (batchRange && (ordinal < batchRange.start || ordinal > batchRange.end)) return false;
      return !query
        || String(ordinal).includes(query)
        || chapterDisplayName(chapter,hasWholeDocument).toLocaleLowerCase().includes(query);
    });
  };
  const notifySelection = () => root.dispatchEvent(new CustomEvent('chapter-selection-change', { detail: [...selected] }));
  const render = () => {
    const matches = matchingChapters();
    const totalPages = Math.max(1, Math.ceil(matches.length / pageSize));
    if (currentPage > totalPages) currentPage = totalPages;
    if (currentPage < 1) currentPage = 1;
    const startIdx = (currentPage - 1) * pageSize;
    const endIdx = showAll ? matches.length : Math.min(startIdx + pageSize, matches.length);
    const shown = showAll ? matches : matches.slice(startIdx, endIdx);

    list.replaceChildren();
    for (const chapter of shown) {
      const index = Number(chapter.chapter_index);
      const item = node('label', 'chapter-checkbox-option');
      const checkbox = document.createElement('input');
      checkbox.type = 'checkbox';
      checkbox.value = String(index);
      const row = node('div','chapter-picker-entry');
      const omit = node('button','quiet-button compact chapter-exclude','×');
      omit.type='button';
      const sync=()=>{
        const off=excluded.has(index);
        checkbox.checked=selected.has(index) && !off;
        omit.setAttribute('aria-pressed', String(off));
        omit.title=(off?'取消排除':'排除')+chapterDisplayName(chapter,hasWholeDocument);
        omit.setAttribute('aria-label',omit.title);
        row.classList.toggle('excluded',off);
      };
      omit.onclick=()=>{
        if (excluded.has(index)) excluded.delete(index); else excluded.add(index);
        sync(); notifySelection(); renderSummary(matches.length,shown.length);
      };
      sync();
      checkbox.addEventListener('change', () => {
        if (checkbox.checked && !selected.has(index) && selected.size >= maxSelections) {
          checkbox.checked = false;
          showToast(`最多选择 ${maxSelections} 章。`, 'error');
          return;
        }
        excluded.delete(index);
        if (checkbox.checked) selected.add(index);
        else selected.delete(index);
        sync();
        notifySelection();
        renderSummary(matches.length, shown.length);
      });
      item.append(checkbox, node('span', '', chapterDisplayName(chapter,hasWholeDocument)));
      row.append(item,omit);
      list.append(row);
    }
    prevBtn.disabled = currentPage <= 1 || showAll;
    nextBtn.disabled = currentPage >= totalPages || showAll;
    pageInfo.textContent = showAll
      ? `已展开全部 ${matches.length} 章`
      : `第 ${currentPage} / ${totalPages} 页（${matches.length ? startIdx + 1 : 0} - ${endIdx}，共 ${matches.length} 章）`;
    showAllBtn.textContent = showAll ? '恢复分页显示' : '显示全部';
    renderSummary(matches.length, shown.length);
  };
  prevBtn.addEventListener('click', () => {
    if (currentPage > 1) {
      currentPage -= 1;
      render();
      list.scrollTop = 0;
    }
  });
  nextBtn.addEventListener('click', () => {
    currentPage += 1;
    render();
    list.scrollTop = 0;
  });
  showAllBtn.addEventListener('click', () => {
    showAll = !showAll;
    render();
  });
  const renderSummary = (matchCount = matchingChapters().length, shownCount = Math.min(matchCount, 200)) => {
    const selectedChapters = currentChapters().filter((chapter) => selected.has(Number(chapter.chapter_index)) && !excluded.has(Number(chapter.chapter_index)));
    if (excluded.size) {
      const count=effectiveChapters(currentChapters(),[...selected],[...excluded]).length;
      summary.textContent=(selected.size?'已勾选 '+selectedChapters.length+' 章':'全书')+' · 排除 '+excluded.size+' 章 · 实际 '+count+' 章。再点 × 取消排除。';
      return;
    }
    const names = selectedChapters.slice(0, 5).map(c=>chapterDisplayName(c,hasWholeDocument));
    const remainder = selectedChapters.length - names.length;
    const limit = Number.isFinite(maxSelections) ? `/${maxSelections}` : '';
    summary.textContent = `已选 ${selected.size}${limit} 章${names.length ? `：${names.join('、')}${remainder > 0 ? ` 等 ${remainder} 章` : ''}` : ''} · 当前展示 ${shownCount}/${matchCount}`;
  };
  search.addEventListener('input', () => { currentPage = 1; showAll = false; render(); });
  batchSelect.addEventListener('change', () => { currentPage = 1; showAll = false; render(); });
  function markRange(omit) {
    const raw = rangeInput.value.trim();
    if (!raw) return;
    const parts = raw.split(/[-~至到]/u).map((s) => parseInt(s.trim(), 10)).filter(Number.isSafeInteger);
    let start = 0;
    let end = 0;
    if (parts.length === 1) {
      start = end = parts[0];
    } else if (parts.length >= 2) {
      start = Math.min(parts[0], parts[1]);
      end = Math.max(parts[0], parts[1]);
    }
    if (start <= 0 || end <= 0) {
      showToast('请输入有效的章节序号范围，如 347-348', 'error');
      return;
    }
    let addedCount = 0;
    for (const chapter of currentChapters()) {
      const ordinal = chapterOrdinal(chapter,hasWholeDocument);
      if (ordinal >= start && ordinal <= end) {
        if (omit) {
          const index=Number(chapter.chapter_index);
          if (!excluded.has(index)) { excluded.add(index); addedCount++; }
        } else if (!selected.has(Number(chapter.chapter_index)) && selected.size < maxSelections) {
          selected.add(Number(chapter.chapter_index));
          addedCount += 1;
        }
      }
    }
    notifySelection();
    render();
    showToast((omit?'已排除 ':'已勾选范围，保留排除项。新增 ')+addedCount+' 章。');
  }
  applyRangeBtn.onclick=()=>markRange(false);
  excludeRange.onclick=()=>markRange(true);
  selectMatches.addEventListener('click', () => {
    let capped = false;
    for (const chapter of matchingChapters()) {
      const index = Number(chapter.chapter_index);
      if (!selected.has(index) && selected.size >= maxSelections) { capped = true; break; }
      selected.add(index);
    }
    if (capped) showToast(`已达到最多选择 ${maxSelections} 章。`, 'info');
    notifySelection();
    render();
  });
  clear.addEventListener('click', () => { selected.clear(); excluded.clear(); notifySelection(); render(); });
  render();
  return {
    element: root,
    getSelected: () => [...selected].sort((a, b) => a - b),
    getExcluded: () => [...excluded].sort((a,b)=>a-b),
    effective: () => effectiveChapters(currentChapters(),[...selected],[...excluded]).sort((a,b)=>a-b),
    setSelected(indices) {
      selected = new Set(indices.map(Number).filter((index) => Number.isSafeInteger(index)
        && currentChapters().some((chapter) => Number(chapter.chapter_index) === index)).slice(0, maxSelections));
      render();
    }
  };
}
function setHidden(element, hidden = true) { element?.classList.toggle('hidden', hidden); }
function showToast(message, type = 'info') {
  const toast = $('#toast');
  toast.textContent = message;
  toast.dataset.type = type;
  toast.classList.remove('hidden');
  clearTimeout(showToast.timer);
  showToast.timer = setTimeout(() => toast.classList.add('hidden'), 3600);
}
function showAppDialog({ title, message = '', mode = 'text', value = '', options = [], confirmLabel = '确定' }) {
  const dialog = $('#app-dialog');
  const input = $('#app-dialog-input');
  const textarea = $('#app-dialog-textarea');
  const select = $('#app-dialog-select');
  const form = $('#app-dialog-form');
  $('#app-dialog-title').textContent = title;
  $('#app-dialog-message').textContent = message;
  input.classList.toggle('hidden', mode !== 'text');
  textarea.classList.toggle('hidden', mode !== 'multiline');
  select.classList.toggle('hidden', mode !== 'choice');
  input.value = mode === 'text' ? value : '';
  textarea.value = mode === 'multiline' ? value : '';
  select.replaceChildren(...options.map((item) => option(item.value, item.label)));
  $('#app-dialog-cancel').classList.remove('hidden');
  $('#app-dialog-confirm').textContent = confirmLabel;
  dialog.returnValue = '';
  return new Promise((resolve) => {
    const onSubmit = (event) => {
      event.preventDefault();
      dialog.close('confirm');
    };
    const onCancel = () => dialog.close('cancel');
    const onClose = () => {
      form.removeEventListener('submit', onSubmit);
      $('#app-dialog-cancel').removeEventListener('click', onCancel);
      dialog.removeEventListener('close', onClose);
      if (dialog.returnValue !== 'confirm') resolve(mode === 'confirm' ? false : null);
      else if (mode === 'confirm') resolve(true);
      else if (mode === 'choice') resolve(select.value);
      else resolve(mode === 'multiline' ? textarea.value : input.value);
    };
    form.addEventListener('submit', onSubmit);
    $('#app-dialog-cancel').addEventListener('click', onCancel);
    dialog.addEventListener('close', onClose);
    dialog.showModal();
    (mode === 'text' ? input : mode === 'multiline' ? textarea : mode === 'choice' ? select : $('#app-dialog-confirm')).focus();
  });
}
function askText(title, { value = '', message = '', multiline = false, confirmLabel = '确定' } = {}) {
  return showAppDialog({ title, message, value, mode: multiline ? 'multiline' : 'text', confirmLabel });
}
function askChoice(title, message, options) {
  return showAppDialog({ title, message, options, mode: 'choice' });
}
function askConfirm(title, message, confirmLabel = '确认') {
  return showAppDialog({ title, message, mode: 'confirm', confirmLabel });
}
function setError(element, message = '') {
  element.textContent = message;
  element.classList.toggle('hidden', !message);
}
async function request(path, { method = 'GET', body, raw, headers = {} } = {}) {
  let response;
  try {
    response = await fetch(path, {
      method,
      credentials: 'same-origin',
      headers: {
        ...(body !== undefined && !raw ? { 'content-type': 'application/json' } : {}),
        ...headers
      },
      body: body === undefined ? undefined : raw ? body : JSON.stringify(body)
    });
  } catch (cause) {
    if (cause instanceof TypeError && cause.message && (cause.message.includes('Header') || cause.message.includes('ByteString') || cause.message.includes('invalid'))) {
      const error = new Error('文件名或上传参数格式无法处理，请修改后再试。');
      error.code = 'client_parameter_invalid';
      error.cause = cause;
      throw error;
    }
    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      const error = new Error(`网络已断开，无法连接到${serviceLabel}服务。故事行动草稿仅保存在本地。`);
      error.code = 'network_offline';
      error.cause = cause;
      throw error;
    }
    const error = new Error(`请求未完成或网络连接超时。若您正在导入文档，请稍后检查作品库核对是否已导入。`);
    error.code = 'service_unreachable';
    error.cause = cause;
    throw error;
  }
  if (response.redirected && response.url) {
    const responseUrl = new URL(response.url, location.href);
    if (responseUrl.origin === location.origin && responseUrl.pathname === '/login') {
      window.location.assign(responseUrl.href);
      const error = new Error('登录状态已失效，正在返回登录页。');
      error.code = 'authentication_required';
      error.status = 401;
      throw error;
    }
  }
  if (response.status === 204) return null;
  if (response.status === 413) {
    const error = new Error('文件超出当前上传大小限制（最大 256 MiB）。');
    error.code = 'document_too_large';
    error.status = 413;
    throw error;
  }
  if (response.status === 502 || response.status === 504) {
    const error = new Error(`服务暂时不可用或处理超时（HTTP ${response.status}），请稍后核对资料库是否已导入。`);
    error.code = 'service_temporarily_unavailable';
    error.status = response.status;
    throw error;
  }
  const contentType = response.headers.get('content-type') || '';
  const normalizedContentType = contentType.toLowerCase();
  if (!normalizedContentType.includes('application/json') && !normalizedContentType.includes('+json')) {
    const error = new Error(`服务端返回了非预期响应（HTTP ${response.status}）。请刷新页面或核对服务状态。`);
    error.code = 'invalid_api_response';
    error.status = response.status;
    throw error;
  }
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(payload?.error?.message || payload?.message || `请求失败（${response.status}）`);
    error.status = response.status;
    error.code = payload?.error?.code;
    error.details = payload?.error?.details;
    if (payload?.error?.category) error.category = payload.error.category;
    if (Array.isArray(payload?.error?.diagnostics)) error.diagnostics = payload.error.diagnostics;
    throw error;
  }
  return payload;
}

async function loadAuthoringReceipts() {
  const container = $('#authoring-receipts');
  const storyId = state.story?.id;
  if (!container) return;
  container.replaceChildren();
  if (!storyId) return;
  try {
    const result = await request(`/api/v1/stories/${encodeURIComponent(storyId)}/commands?limit=12`);
    if (state.story?.id !== storyId) return;
    if (!result.receipts?.length) {
      container.append(node('p', 'muted tiny', '还没有作者命令回执。'));
      return;
    }
    container.append(node('h4', '', '作者修改回执'));
    for (const receipt of result.receipts) {
      const row = node('section', 'authoring-receipt');
      const revision = receipt.revision_id ? receipt.revision_id.slice(0, 8) : '未知';
      row.append(node('strong', '', `${receipt.status === 'undone' ? '已撤销' : '已应用'} · ${receipt.command_ids.length} 项 · ${revision}`));
      const summary = (receipt.changes || []).map((change) => ({
        entity_type: change.entity_type,
        entity_id: change.entity_id,
        before: change.before,
        after: change.after,
      }));
      const detail = node('details', 'authoring-receipt-diff');
      detail.append(node('summary', '', '查看保存的前后值'));
      const values = node('pre', '', JSON.stringify(summary, null, 2));
      detail.append(values);
      row.append(detail);
      if (receipt.undoable) {
        const undo = node('button', 'secondary-button compact', '撤销这项修改');
        undo.type = 'button';
        undo.addEventListener('click', async () => {
          undo.disabled = true;
          try {
            const result = await request(`/api/v1/stories/${encodeURIComponent(storyId)}/commands/${encodeURIComponent(receipt.request_id)}/undo`, { method: 'POST' });
            if (state.story?.id === storyId) {
              state.story = result.story;
              renderStory();
              await loadStories();
              await loadAuthoringReceipts();
            }
            showToast(result.undo?.already_applied ? '这项修改之前已经撤销。' : '修改已撤销，并保存为新的故事修订。');
          } catch (error) {
            if (error.status === 409 && state.story?.id === storyId) {
              try {
                state.story = await request(`/api/v1/stories/${encodeURIComponent(storyId)}`);
                renderStory();
                await loadAuthoringReceipts();
              } catch (refreshError) {
                setError($('#story-error'), `${error.message}；刷新故事状态失败：${refreshError.message}`);
              }
            } else setError($('#story-error'), error.message);
          } finally {
            undo.disabled = false;
          }
        });
        row.append(undo);
      } else if (receipt.status === 'applied' && receipt.undo_reason) {
        const reason = ({
          multi_command_batch: '这是批量修改，需要逐项核对。',
          delete_requires_review: '这是删除操作，当前保留为可查看回执。',
          high_impact_entity: '这是高影响资料，撤销前需要人工检查。',
          legacy_card_requires_review: '这是旧版规则卡，请先人工核对。',
          receipt_too_large: '差异内容过大，未保存自动撤销数据。',
        })[receipt.undo_reason] || '当前修改需要先人工检查。';
        row.append(node('p', 'muted tiny', `暂不提供自动撤销：${reason}`));
      }
      container.append(row);
    }
  } catch (error) {
    if (state.story?.id === storyId) container.append(node('p', 'muted tiny', `读取作者回执失败：${error.message}`));
  }
}

async function connectService() {
  // /health runs SQLite quick_check over the entire archive. Keep it off the interactive path.
  const capability = await request('/api/v1/capabilities');
  if (!capability.local_mode || capability.authentication !== false) throw new Error(`${serviceLabel}服务配置不兼容，请联系维护者。`);
  $('#connection-status').textContent = `${serviceLabel} · ${capability.node}`;
  enterApp();
}

function enterApp() {
  openEvents();
  loadPreferences().catch((error) => showToast(error.message, 'error'));
  loadWorkspaces(localStorage.getItem('cs-last-workspace') || '', { resumeStory: true }).catch((error) => showToast(error.message, 'error'));
}

async function restoreStartupStory() {
  if (state.story || !state.workspaceId || !state.stories.length) return;
  const readerBook = localStorage.getItem('cs-reader-book:'+state.workspaceId);
  if (readerBook && state.documents.some((item) => item.id === readerBook)) return;
  const rememberedId = localStorage.getItem(`cs-last-story:${state.workspaceId}`) || '';
  const remembered = state.stories.find((story) => story.id === rememberedId);
  if (rememberedId && !remembered) localStorage.removeItem(`cs-last-story:${state.workspaceId}`);
  const onlyStory = !remembered && state.stories.length === 1 ? state.stories[0] : null;
  const story = remembered || onlyStory;
  if (!story) return;
  const workspaceId = state.workspaceId;
  const openGeneration = storyOpenGeneration + 1;
  const savedMode = localStorage.getItem(recentStoryModeKey(workspaceId, story.id));
  try {
    await openStory(story.id, { persistSession: false });
    if (state.workspaceId !== workspaceId || storyOpenGeneration !== openGeneration) return;
    if (state.story?.id !== story.id) throw new Error('故事没有成功载入。');
    if (savedMode === 'assistant' || savedMode === 'roleplay') {
      state.storyMode = savedMode;
      state.storyPane = savedMode;
      state.rightTab = savedMode === 'assistant' ? 'reader' : 'characters';
      renderStory();
      renderRightPanel(state.rightTab);
      syncStoryModeLayout({ resetScroll: true });
    }
    persistRecentStorySession();
  } catch (error) {
    if (state.workspaceId !== workspaceId || storyOpenGeneration !== openGeneration) return;
    state.story = null;
    state.storyMode = 'roleplay';
    state.storyPane = 'roleplay';
    state.rightTab = 'chapters';
    showView('reader');
    showToast(`上次打开的故事恢复失败，已回到作品阅读：${error.message}`, 'error');
  }
}

function openEvents() {
  state.eventSource?.close();
  const source = new EventSource('/api/v1/events');
  state.eventSource = source;
  source.addEventListener('delta', (event) => {
    const data = JSON.parse(event.data);
    const pending = state.pendingJobs.get(data.job_id);
    if (!pending || pending.kind !== 'query') return;
    pending.stream += data.text || '';
    pending.node.textContent = pending.stream;
    $('#chat-message-list').scrollTop = $('#chat-message-list').scrollHeight;
  });
  source.addEventListener('progress', (event) => {
    const data = JSON.parse(event.data);
    const pending = state.pendingJobs.get(data.job_id);
    if (!pending || !data.message) return;
    pending.progressText = String(data.message);
    if (!pending.stream && pending.node) pending.node.textContent = pending.progressText;
  });
  for (const kind of ['ready', 'partial', 'failed', 'cancelled', 'interrupted_unknown', 'unknown']) {
    source.addEventListener(kind, (event) => {
      const data = JSON.parse(event.data);
      const pending = state.pendingJobs.get(data.job_id);
      if (!pending) return;
      settleJobNotification(data.job_id, pending, kind, data.error?.message);
      state.pendingJobs.delete(data.job_id);
      if (kind === 'ready' || kind === 'partial') Promise.resolve(pending.onReady?.(data)).catch((error) => pending.onError?.(error));
      else {
        request(`/api/v1/jobs/${encodeURIComponent(data.job_id)}`).catch(() => ({ status: kind, error: data.error || {} })).then((job) => {
          const fallback = kind === 'cancelled' ? '任务已取消。' : '任务失败。';
          const jobError = job.error && Object.keys(job.error).length ? job.error : data.error || {};
          return pending.onError?.(makeJobError(jobError, job.status || kind, fallback));
        }).catch((error) => pending.onError?.(error));
      }
    });
  }
  source.addEventListener('reset', () => {
    for (const pending of state.pendingJobs.values()) pending.onReset?.();
    showToast('事件记录已轮换，正在刷新当前内容。');
  });
  source.onerror = () => { $('#connection-status').textContent = `${serviceLabel}连接中断 · 正在重连…`; };
  source.onopen = () => { $('#connection-status').textContent = `${serviceLabel}已连接`; };
}

async function loadWorkspaces(preferredId = '', { resumeStory = false } = {}) {
  const token = ++workspaceRequest;
  ++workspacePickerRequest;
  const rows = await request('/api/v1/workspaces');
  if (token !== workspaceRequest) return;
  state.workspaces = rows;
  const select = $('#workspace-select');
  select.replaceChildren(option('', '选择工作区'));
  for (const workspace of state.workspaces) select.append(option(workspace.id, workspace.name));
  const requestedId = preferredId || state.workspaceId || localStorage.getItem('cs-last-workspace') || '';
  const selected = state.workspaces.some((workspace) => workspace.id === requestedId) ? requestedId : state.workspaces[0]?.id || '';
  if(!selected)state.workspaceId='';
  select.value = selected;
  renderWorkspacePicker();
  if (selected) await selectWorkspace(selected, { resumeStory });
  else {
    $('#workspace-description').textContent = '';
    $('#document-list').replaceChildren(node('p', 'muted tiny', '创建工作区后导入作品。'));
    showView('reader');
  }
}

async function selectWorkspace(workspaceId, { resumeStory = false } = {}) {
  if (state.workspaceId !== workspaceId) { ++documentGeneration;++storyOpenGeneration;resetBookTools();state.templates=[];state.templatesWorkspace='';state.chapters=[];$('#candidate-depot-dialog')?.close();state.document = null; state.story = null; state.conversation = null;state.assistantLoadedStoryId='';state.storyMode='roleplay';state.selectedCharacterId=''; }
  state.workspaceId = workspaceId;
  renderWorkspacePicker();
  if (workspaceId) localStorage.setItem('cs-last-workspace', workspaceId);
  const workspace = state.workspaces.find((item) => item.id === workspaceId);
  $('#workspace-description').textContent = workspace?.description || '';
  $('#active-context').textContent = workspace?.name || '选择一个工作区开始';
  $('#workspace-current-name').textContent = workspace?.name || '选择工作区';
  const books = await request(`/api/v1/documents?workspace_id=${encodeURIComponent(workspaceId)}`);
  if(state.workspaceId!==workspaceId)return;
  state.documents=books;
  renderDocuments();
  renderDocumentScopes();
  if (resumeStory) {
    void loadConversations().catch((error) => showToast(error.message, 'error'));
    await loadStories();
    if (state.workspaceId !== workspaceId) return;
    await restoreStartupStory();
    if (state.workspaceId !== workspaceId || state.story) return;
  } else {
    await Promise.all([loadStories(), loadConversations()]);
    if (state.workspaceId !== workspaceId) return;
  }
  if (state.document && !state.documents.some((item) => item.id === state.document.id)) state.document = null;
  if (!state.document && state.documents.length) {
    const last=localStorage.getItem('cs-book:'+workspaceId);
    await openDocument(state.documents.find(doc=>doc.id===last)?.id || state.documents[0].id,{initial:true});
  }
  if (!state.document) showView('reader');
  renderStatusLights();
}

function renderWorkspacePicker() {
  const grid = $('#workspace-picker-grid');
  if (!grid) return;
  grid.replaceChildren();
  if (!state.workspaces.length) { grid.append(node('p', 'muted', '尚无工作区。点击左侧＋创建一个。')); return; }
  for (const workspace of state.workspaces) {
    const button = node('button', `workspace-picker-card${workspace.id === state.workspaceId ? ' selected' : ''}`);
    button.type = 'button'; button.dataset.workspaceId = workspace.id;
    button.append(node('strong', '', workspace.name), node('span', 'muted tiny', workspace.description || '作品、角色卡与故事存放位置'));
    if (workspace.id === state.workspaceId) button.append(node('span', 'workspace-current-badge', '当前工作区'));
    grid.append(button);
  }
}

$('#workspace-select').addEventListener('change', (event) => selectWorkspace(event.target.value).catch((error) => showToast(error.message, 'error')));
$('#new-workspace').addEventListener('click', async () => {
  const name = await askText('新建工作区', { message: '工作区用于整理作品、角色卡和故事。' });
  if (!name?.trim()) return;
  try {
    const workspace = await request('/api/v1/workspaces', { method: 'POST', body: { name: name.trim() } });
    await loadWorkspaces(workspace.id);
    showToast('工作区已创建。');
  } catch (error) { showToast(error.message, 'error'); }
});
$('#rename-workspace').addEventListener('click', async () => {
  const workspace = state.workspaces.find((item) => item.id === state.workspaceId);
  if (!workspace) { showToast('先选择一个工作区。', 'error'); return; }
  const name = await askText('重命名工作区', { value: workspace.name });
  if (!name?.trim()) return;
  try {
    await request(`/api/v1/workspaces/${encodeURIComponent(workspace.id)}`, { method: 'PATCH', body: { name: name.trim(), description: workspace.description, base_revision: workspace.revision } });
    await loadWorkspaces(workspace.id); showToast('工作区已重命名。');
  } catch (error) { showToast(error.message, 'error'); }
});
$('#delete-workspace').addEventListener('click', async () => {
  const workspace = state.workspaces.find((item) => item.id === state.workspaceId);
  if (!workspace) { showToast('先选择一个工作区。', 'error'); return; }
  try {
    const impact = await request(`/api/v1/workspaces/${encodeURIComponent(workspace.id)}?confirm=0`, { method: 'DELETE' });
    if (impact.impact.stories > 0) { showToast(`此工作区仍固定 ${impact.impact.stories} 个故事；先处理故事后再删除。`, 'error'); return; }
    const details = `对话 ${impact.impact.conversations} 个，作品引用 ${impact.impact.document_links} 个。作品本身不会因删除工作区而删除。`;
    if (!(await askConfirm(`删除工作区“${workspace.name}”？`, details, '删除工作区'))) return;
    await request(`/api/v1/workspaces/${encodeURIComponent(workspace.id)}?confirm=1`, { method: 'DELETE' });
    const next = state.workspaces.find((item) => item.id !== workspace.id)?.id || '';
    state.workspaceId = next;
    await loadWorkspaces(next);
    showToast('工作区已删除；作品和其他工作区引用保留。');
  } catch (error) { showToast(error.message, 'error'); }
});

function renderDocumentGroups(container, documents, makeRow) {
  const groups = new Map();
  for (const document of documents) {
    const key = document.content_hash ? JSON.stringify([document.title, document.content_hash]) : document.id;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(document);
  }
  for (const copies of groups.values()) {
    const ordered = copies.toSorted((a,b) => String(a.created_at).localeCompare(String(b.created_at)));
    const first = ordered.find(doc=>doc.id===state.document?.id)
      || ordered.find(doc=>doc.workspace_ids?.includes(state.workspaceId)) || ordered[0];
    container.append(makeRow(first));
    if (ordered.length < 2) continue;
    const other = node('details','document-copies');
    other.append(node('summary','muted tiny',`其他 ${ordered.length-1} 个副本`),
      ...ordered.filter(doc=>doc!==first).map(makeRow));
    container.append(other);
  }
  return groups.size;
}

function renderDocuments() {
  renderBookSwitches();
  const list = $('#document-list');
  list.replaceChildren();
  $('#current-document-label').textContent = state.document?.title || '未选择作品';
  if (!state.documents.length) { list.append(node('p', 'muted tiny', '还没有作品。')); }
  const count=renderDocumentGroups(list,state.documents,document=>{
      const row = node('div', `list-row${state.document?.id === document.id ? ' selected' : ''}`);
      const open = node('button', 'list-main', document.title);
      open.type = 'button';
      open.addEventListener('click', () => openDocument(document.id).catch((error) => showToast(error.message, 'error')));
      const menu = node('button', 'quiet-button compact', '⋯');
      menu.type = 'button'; menu.setAttribute('aria-label', `${document.title} 操作`);
      menu.addEventListener('click', () => documentActions(document).catch((error) => showToast(error.message, 'error')));
      row.append(open, menu);
      return row;
  });
  $('#document-count').textContent = String(count);
  if($('#library-picker-dialog')?.open)renderUnifiedDocuments(state.documentLibraryScope).catch(() => {});
}

async function renderUnifiedDocuments(scope = state.documentLibraryScope || 'all') {
  state.documentLibraryScope = scope;
  $('#doc-scope-all')?.classList.toggle('active', scope === 'all');
  $('#doc-scope-workspace')?.classList.toggle('active', scope === 'workspace');

  const container = $('#library-unified-documents');
  if (!container) return;
  container.replaceChildren();

  const requestedWorkspace=state.workspaceId;
  let docs = [];
  try {
    if (scope === 'all') {
      docs = await request('/api/v1/documents');
    } else {
      docs = state.workspaceId ? await request(`/api/v1/documents?workspace_id=${encodeURIComponent(state.workspaceId)}`) : [];
    }
  } catch (err) {
    container.append(node('p', 'muted tiny danger-text', `加载作品失败：${err.message}`));
    return;
  }

  if(scope!==state.documentLibraryScope || requestedWorkspace!==state.workspaceId)return;
  container.replaceChildren();
  if (!docs.length) {
    const emptyHint = scope === 'all'
      ? '作品库中暂无任何作品。点击右上角“＋ 导入作品”开始。'
      : '当前工作区尚未放入任何作品。可切换到“全部作品库”一键加入，或点击右上角“＋ 导入作品”。';
    container.append(node('p', 'muted tiny', emptyHint));
    return;
  }

  renderDocumentGroups(container,docs,doc=>{
    const inCurrentWs = Boolean(state.workspaceId && (
      (Array.isArray(doc.workspace_ids) && doc.workspace_ids.includes(state.workspaceId)) ||
      state.documents.some((d) => d.id === doc.id)
    ));

    const card = node('div', `story-card-item${state.document?.id === doc.id ? ' selected' : ''}`);

    const mainBtn = node('button', 'story-card-main');
    mainBtn.type = 'button';

    const titleEl = node('strong', 'story-card-title', `📖 ${doc.title}`);
    const wsCount = Number(doc.workspace_count ?? (Array.isArray(doc.workspace_ids) ? doc.workspace_ids.length : 1)) || 1;
    const badgeText = doc.id===state.document?.id?'当前作品':inCurrentWs ? '本工作区' : '未在此工作区';
    const metaParts = [
      badgeText,
      `关联 ${wsCount} 个工作区`,
      doc.updated_at ? new Date(doc.updated_at).toLocaleDateString('zh-CN') : ''
    ].filter(Boolean).join(' · ');

    const metaEl = node('span', 'story-card-meta muted tiny', metaParts);
    mainBtn.append(titleEl, metaEl);

    mainBtn.addEventListener('click', async () => {
      try {
        if (!inCurrentWs && state.workspaceId) {
          await request(`/api/v1/workspaces/${encodeURIComponent(state.workspaceId)}/documents`, {
            method: 'POST',
            body: { document_id: doc.id }
          });
          await selectWorkspace(state.workspaceId);
          showToast(`已将《${doc.title}》放入当前工作区。`);
        }
        await openDocument(doc.id);
        $('#library-picker-dialog')?.close();
      } catch (err) {
        showToast(err.message, 'error');
      }
    });

    const actions = node('div', 'story-card-actions');

    if (inCurrentWs) {
      const openBtn = node('button', 'secondary-button compact story-action-btn', '阅读');
      openBtn.type = 'button';
      openBtn.addEventListener('click', async (e) => {
        e.stopPropagation();
        await openDocument(doc.id);
        $('#library-picker-dialog')?.close();
      });
      actions.append(openBtn);

      const detachBtn = node('button', 'quiet-button compact story-action-btn', '移出工作区');
      detachBtn.type = 'button';
      detachBtn.title = '仅从当前工作区解除关联，不删除作品源文件与其他工作区';
      detachBtn.addEventListener('click', async (e) => {
        e.stopPropagation();
        if (!(await askConfirm(`从当前工作区移出《${doc.title}》？`, '移出后可在“全部作品库”随时重新加入，作品源文件、角色卡和故事均不受影响。', '确认移出'))) return;
        try {
          await request(`/api/v1/workspaces/${encodeURIComponent(state.workspaceId)}/documents`, {
            method: 'DELETE',
            body: { document_id: doc.id }
          });
          if (state.document?.id === doc.id) state.document = null;
          await selectWorkspace(state.workspaceId);
          await renderUnifiedDocuments(state.documentLibraryScope);
          showToast(`已将《${doc.title}》从当前工作区移出。`);
        } catch (err) {
          showToast(err.message, 'error');
        }
      });
      actions.append(detachBtn);
    } else {
      const attachBtn = node('button', 'primary-button compact story-action-btn', '＋ 放入工作区');
      attachBtn.type = 'button';
      attachBtn.title = '将此作品加入当前工作区，无需重复导入';
      attachBtn.addEventListener('click', async (e) => {
        e.stopPropagation();
        if (!state.workspaceId) { showToast('请先选择工作区。', 'error'); return; }
        try {
          await request(`/api/v1/workspaces/${encodeURIComponent(state.workspaceId)}/documents`, {
            method: 'POST',
            body: { document_id: doc.id }
          });
          await selectWorkspace(state.workspaceId);
          await renderUnifiedDocuments(state.documentLibraryScope);
          showToast(`已将《${doc.title}》加入当前工作区。`);
        } catch (err) {
          showToast(err.message, 'error');
        }
      });
      actions.append(attachBtn);
    }

    const moreBtn = node('button', 'quiet-button compact story-action-btn', '⋯');
    moreBtn.type = 'button';
    moreBtn.setAttribute('aria-label', `${doc.title} 更多操作`);
    moreBtn.addEventListener('click', async (e) => {
      e.stopPropagation();
      try {
        await documentActions(doc);
        if($('#library-picker-dialog').open)await renderUnifiedDocuments(state.documentLibraryScope);
      } catch(error) { showToast(error.message,'error'); }
    });
    actions.append(moreBtn);

    card.append(mainBtn, actions);
    return card;
  });
}

const pendingReslices=new Set();
async function resliceDocument(book) {
  if(pendingReslices.has(book.id))return;
  const workspace=state.workspaceId;
  const sameWorkspace=()=>workspace===state.workspaceId;
  const route='/api/v1/documents/'+encodeURIComponent(book.id)+'/reslice';
  const payload={workspace_id:workspace,source_revision:book.source_revision};
  const inReader=()=>state.document?.id===book.id && state.activeView==='reader';
  pendingReslices.add(book.id);
  try {
    showToast('正在核对原文件和目录…');
    const plan=await request(route,{method:'POST',body:{...payload,mode:'preview'}});
    if(!sameWorkspace())return;
    if(!plan.changed){showToast('目录已经是最新的，共 '+plan.chapter_count+' 项。');return;}
    const message='目录从 '+plan.old_count+' 项变为 '+plan.chapter_count+' 项，最长一章从 '+plan.old_max.toLocaleString()+' 字变为 '+plan.new_max.toLocaleString()+' 字。\n'
      +'新目录开头为 '+plan.titles.join('、')+'。\n'
      +'所有关联工作区一起更新。保留原文件，按原文重定位阅读进度和书签。已有故事仍用原目录。';
    if(!await askConfirm('重新分章 · '+book.title,message,'应用新目录') || !sameWorkspace())return;
    if(inReader()){
      clearTimeout(saveReaderProgress.timer);
      await saveReaderProgress();
    }
    if(!sameWorkspace())return;
    const result=await request(route,{method:'POST',body:{...payload,mode:'apply',plan_id:plan.plan_id}});
    if(!sameWorkspace())return;
    const latest={...book,source_revision:result.source_revision};
    state.documents=state.documents.map(doc=>doc.id===book.id?latest:doc);
    if(state.document?.id===book.id){
      state.document=latest;
      clearTimeout(saveReaderProgress.timer);
      ++chapterGeneration;
      ++documentGeneration;
      ++searchSequence;
      pendingReaderPosition=null;
      pendingStoryDirectory=undefined;
      state.chapter=null;
      state.chapterOperationSelection=[];
      resetGenerationBooks();
      $('#search-results').replaceChildren();
      setHidden($('#search-results'),true);
      if(inReader()){
        state.chapters=[];
        await openDocument(book.id,{initial:true});
      } else if(!state.story){
        await ensureBookDirectory();
      }
    }
    if(!sameWorkspace())return;
    renderDocuments();
    showToast('已更新目录，共 '+result.chapter_count+' 项。');
  } finally { pendingReslices.delete(book.id); }
}

async function documentActions(document) {
  const action = await askChoice(`作品：${document.title}`, '选择要执行的操作。', [
    { value: 'r', label: '重命名作品' },
    ...(document.mime_type==='text/plain' && document.workspace_ids?.includes(state.workspaceId)
      ? [{value:'reslice',label:'重新分章'}] : []),
    { value: 'a', label: '从当前工作区解绑' },
    { value: 'd', label: '删除作品及其引用' }
  ]);
  if(action==='reslice')return resliceDocument(document);
  if (action === 'r') {
    const title = await askText('重命名作品', { value: document.title });
    if (!title?.trim()) return;
    await request(`/api/v1/documents/${encodeURIComponent(document.id)}`, { method: 'PATCH', body: { title: title.trim() } });
  } else if (action === 'd') {
    const impact = await request(`/api/v1/documents/${encodeURIComponent(document.id)}?confirm=0`, { method: 'DELETE' });
    if (!(await askConfirm('确认删除作品？', `此操作影响：${JSON.stringify(impact.impact)}。`, '删除作品'))) return;
    await request(`/api/v1/documents/${encodeURIComponent(document.id)}?confirm=1`, { method: 'DELETE' });
    if (state.document?.id === document.id) state.document = null;
  } else if (action === 'a') {
    await request(`/api/v1/workspaces/${encodeURIComponent(state.workspaceId)}/documents`, { method: 'DELETE', body: { document_id: document.id } });
    if (state.document?.id === document.id) state.document = null;
  } else return;
  await selectWorkspace(state.workspaceId);
}

$('#import-document').addEventListener('click', () => $('#file-input').click());
$('#empty-import').addEventListener('click', () => $('#file-input').click());
$('#file-input').addEventListener('change', async (event) => {
  const file = event.target.files?.[0];
  if (!file) return;
  if (!state.workspaceId) { showToast('请先创建或选择工作区。', 'error'); event.target.value = ''; return; }
  if (file.size > 256 * 1024 * 1024) {
    showToast('文件超出 256 MiB 大小限制。', 'error');
    event.target.value = '';
    return;
  }
  const title = file.name.replace(/\.[^.]+$/u, '');
  const isAsciiName = /^[\x20-\x7E]*$/.test(file.name);
  const isAsciiTitle = /^[\x20-\x7E]*$/.test(title);
  try {
    showToast(`正在导入 ${file.name}…`);
    await request('/api/v1/documents/imports', {
      method: 'POST',
      body: file,
      raw: true,
      headers: {
        'content-type': file.type || 'application/octet-stream',
        'x-workspace-id': state.workspaceId,
        'x-upload-meta-version': '1',
        'x-file-name-encoded': encodeURIComponent(file.name),
        'x-title-encoded': encodeURIComponent(title),
        ...(isAsciiName ? { 'x-file-name': file.name } : {}),
        ...(isAsciiTitle ? { 'x-title': title } : {})
      }
    });
    await selectWorkspace(state.workspaceId);
    showToast('作品已导入。');
  } catch (error) { showToast(error.message, 'error'); }
  finally { event.target.value = ''; }
});

$('#paste-import-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  if (!state.workspaceId) { showToast('请先创建或选择工作区。', 'error'); return; }
  const url = $('#import-url').value.trim();
  const text = $('#import-text').value;
  if (!url && !text.trim()) { showToast('请填写网址或粘贴正文。', 'error'); return; }
  try {
    const payload = url ? { workspace_id: state.workspaceId, url, title: $('#paste-title').value } : {
      workspace_id: state.workspaceId, text, title: $('#paste-title').value, source: '用户粘贴'
    };
    await request('/api/v1/documents/imports', { method: 'POST', body: payload });
    $('#paste-import-form').reset();
    await selectWorkspace(state.workspaceId);
    showToast('作品已导入。');
  } catch (error) { showToast(error.message, 'error'); }
});

let documentGeneration=0;
let chapterGeneration=0;
function renderBookSwitches(){
  for(const select of $$('[data-book-switch]')){
    select.closest('label').hidden=state.documents.length<2;
    select.replaceChildren(...state.documents.map(doc=>option(doc.id,doc.title)));
    select.value=state.document?.id||'';
  }
}
for(const select of $$('[data-book-switch]')){
  select.onchange=async()=>{
    const next=select.value;
    try {await openDocument(next,{creating:select.dataset.bookSwitch==='create'});}
    catch(error){renderBookSwitches();showToast(error.message,'error');}
  };
}
function resetBookTools(){
  ++cardLibraryRead;
  cardRecovery = {};
  $('#story-card-picker-dialog').close();
  $('#character-card-editor').close();
  $('#story-initial-location').value='';
  $('#story-card-library').replaceChildren();
  clearTimeout(saveReaderProgress.timer);
  ++searchSequence;
  ++chapterGeneration;
  pendingReaderPosition=null;
  state.chapterOperationSelection=[];
  resetGenerationBooks();
  chosenWorkspaceRoles.clear();updateChosenRoles();
  state.generationTargetNames=[];
  $('#generation-target-names').value='';$('#generation-terms').value='';
  $('#character-json-editor').value='';delete $('#character-json-editor').dataset.artifactId;
  state.artifacts=[];
  state.chapter=null;
  state.readerText='';
  state.readerEnd=0;
  $('#reader-content').replaceChildren();
  $('#reader-bar').hidden = true;
  $('#excerpt-dialog').close();
  $('#chapter-picker-search').value='';
  $('#story-chapter-picker-batch')?.remove();
  $('#reader-search-input').value='';
  $('#search-results').replaceChildren();
  setHidden($('#search-results'),true);
  $('#generation-candidates').replaceChildren();
}
async function fetchChapterDirectory(documentId, isCurrent, storyId='') {
  const binding=storyId?'&story_id='+encodeURIComponent(storyId):'';
  const chapters = [];
  while (isCurrent()) {
    const page = await request(`/api/v1/documents/${encodeURIComponent(documentId)}/chapters?offset=${chapters.length}&limit=500${binding}`);
    if (!isCurrent()) return null;
    if(chapters.length && page.items.length && page.items[0].source_revision!==chapters[0].source_revision)
      throw new Error('加载期间目录已更新，请重新打开作品。');
    chapters.push(...page.items);
    if (!page.items.length || chapters.length >= page.total) return chapters;
  }
  return null;
}

function directoryMatches(revision){
  return Boolean(state.chapters.length && state.chapters[0].document_id===state.document?.id &&
    (!revision || state.chapters[0].source_revision===revision));
}
function storyDirectoryRevision(){
  return state.story?.state?.source_binding?.document_revision || state.document?.source_revision;
}
async function ensureBookDirectory(){
  const book=state.document;
  if(!book)return false;
  if(directoryMatches(book.source_revision))return true;
  const generation=documentGeneration;
  const current=()=>generation===documentGeneration && state.document===book;
  const chapters=await fetchChapterDirectory(book.id,current);
  if(!chapters || !current())return false;
  state.chapters=chapters;
  fillStoryChapters();
  fillGenerationChapters();
  return true;
}

let pendingStoryDirectory;
async function ensureStoryChapterDirectory() {
  const storyId = state.story?.id;
  const documentId = state.document?.id;
  if (!storyId || !documentId) return false;
  const revision=storyDirectoryRevision();
  if(directoryMatches(revision))return true;
  const generation = storyOpenGeneration;
  if (pendingStoryDirectory?.generation===generation && pendingStoryDirectory.revision===revision && pendingStoryDirectory.documentId===documentId) return pendingStoryDirectory.promise;
  const isCurrent = () => generation === storyOpenGeneration && state.story?.id === storyId && state.document?.id === documentId && storyDirectoryRevision()===revision;
  const pending = { generation, revision, documentId };
  pending.promise = (async () => {
    const chapters = await fetchChapterDirectory(documentId, isCurrent, storyId);
    if (!chapters || !isCurrent()) return false;
    state.chapters = chapters;
    fillStoryChapters();
    fillGenerationChapters();
    return true;
  })();
  pendingStoryDirectory = pending;
  try { return await pending.promise; }
  finally { if (pendingStoryDirectory === pending) pendingStoryDirectory = undefined; }
}

async function openDocument(documentId,{creating=false,storyOpening=false,initial=false}={}) {
  const generation=++documentGeneration;
  const readerGeneration=chapterGeneration;
  const workspace=state.workspaceId;
  const valid=()=>generation===documentGeneration && workspace===state.workspaceId;
  if(!storyOpening)++storyOpenGeneration;
  const changed=state.document?.id!==documentId;
  if(changed && state.chapter && state.activeView==='reader' && state.document){
    clearTimeout(saveReaderProgress.timer);
    await saveReaderProgress().catch(()=>{});
    if(!valid())return;
  }
  let doc=state.documents.find(item=>item.id===documentId);
  if(!doc)throw new Error('作品已移出工作区，请重新选择。');
  const pages = await fetchChapterDirectory(documentId, valid);
  if (!pages) return;
  const progress=await request('/api/v1/reader-progress?workspace_id='+encodeURIComponent(workspace)+'&document_id='+encodeURIComponent(documentId));
  if(!valid())return;
  const saved=progress.find(item=>item.device_id===state.deviceId)||progress[0];
  const first=pages.find(chapter=>chapter.chapter_index===saved?.chapter_index)||pages[0];
  const resume=first?.chapter_index===saved?.chapter_index
    ? Math.max(0,Math.min(Number(saved?.offset_codepoint ?? saved?.offset)||0,(Number(first.codepoint_length)||1)-1)) : 0;
  const start=readerLoadStart(resume);
  const text=first?await request('/api/v1/chapters/'+encodeURIComponent(first.id)+'/text?start='+start):null;
  if(!valid())return;
  // Keep the newer chapter selection if an earlier reopen finishes late.
  if(!changed && readerGeneration!==chapterGeneration && state.activeView==='reader'){
    closeAllDrawers();
    return;
  }
  if(first && first.source_revision!==doc.source_revision){
    doc={...doc,source_revision:first.source_revision};
    state.documents=state.documents.map(row=>row.id===doc.id?doc:row);
  }
  if(changed){
    resetBookTools();
    if(!storyOpening && state.story?.document_id!==documentId){
      state.story=null;
      state.selectedCharacterId='';
      state.assistantLoadedStoryId='';
      state.renderedStoryId='';
      state.storyMode='roleplay';
      state.storyPane='roleplay';
      state.storyReaderLoaded=false;
      state.storyReaderText='';
      state.storyReaderIndex=null;
      state.selectedChapterDialogIndex=null;
      $('#story-action').value='';
    }
  }
  state.document=doc;
  state.chapters=pages;
  localStorage.setItem('cs-book:'+workspace,documentId);
  if(!initial&&!storyOpening){
    localStorage.setItem('cs-reader-book:'+workspace,documentId);
    localStorage.removeItem('cs-last-story:'+workspace);
  }
  renderDocuments();
  $('#current-document-label').textContent=doc.title;
  $('#reader-title').textContent=doc.title;
  $('#reader-bar').hidden = false;
  $('#excerpt-chapter').textContent = doc.title;
  $('#library-picker-dialog')?.close();
  $('#bookmark-button').disabled=!first;
  $('#reader-search-toggle').disabled=!first;
  const selector=$('#chapter-select');
  selector.replaceChildren(...pages.map(chapter=>option(String(chapter.chapter_index),chapterDisplayName(chapter))));
  fillStoryChapters();
  fillGenerationChapters();
  if(first)await openChapter(first.chapter_index,resume,null,text);
  else $('#reader-content').textContent='没有可显示章节。';
  if(!valid())return;
  if(storyOpening) return;
  loadCardLibrary().catch(error=>showToast(error.message,'error'));
  showView(creating?'story':'reader');
}

// The main panel scrolls. The article expands with its paragraphs.
const readerPanel=$('#main-panel');
let pendingReaderPosition=null;
const readerLoadStart=offset=>Math.max(0,offset-5000);
async function openChapter(index, offset = 0, findRange = null, prefetched = null, excerpt = null) {
  const chapter = state.chapters.find((item) => item.chapter_index === Number(index));
  if (!chapter) return;
  const generation=++chapterGeneration;
  clearTimeout(saveReaderProgress.timer);
  const target=Math.max(0,Number(findRange?.start ?? offset)||0);
  const loadFrom=readerLoadStart(target);
  let result;
  try {
    result=prefetched || await request('/api/v1/chapters/'+encodeURIComponent(chapter.id)+'/text?start='+loadFrom);
  } catch(error) {
    if(generation!==chapterGeneration)return;
    $('#chapter-select').value=String(state.chapter?.chapter_index ?? '');
    throw error;
  }
  if(generation!==chapterGeneration)return;
  clearTimeout(saveReaderProgress.timer);
  state.chapter = chapter;
  $('#chapter-select').value = String(chapter.chapter_index);
  $('#chapter-position').textContent = chapterPositionLabel(chapter);
  $('#excerpt-chapter').textContent = chapterDisplayName(chapter);
  state.readerLength = Number(chapter.codepoint_length) || 0;
  state.readerStart=loadFrom;
  state.readerText = result.text;
  state.readerEnd = result.end;
  renderReaderText();
  $('#reader-progress-label').textContent = state.readerEnd.toLocaleString()+' / '+state.readerLength.toLocaleString()+' 字';
  setHidden($('#load-more-text'), state.readerEnd >= state.readerLength);
  setHidden($('#next-chapter-from-reader'), state.readerEnd < state.readerLength || chapter.chapter_index >= state.chapters.length - 1);
  pendingReaderPosition={generation,target:target-loadFrom};
  applyReaderPosition();
  if (excerpt) selectExcerpt(readerArticle, excerpt, loadFrom);
  await updateBookmarkButton().catch(() => {});
}
function applyReaderPosition() {
  const position=pendingReaderPosition;
  if (!position || position.generation!==chapterGeneration || state.activeView!=='reader' || !readerPanel.clientHeight) return;
  pendingReaderPosition=null;
  readerPanel.scrollTop=0;
  if(position.target>0)locateNovelText($('#reader-content'),position.target);
  saveReaderProgress().catch(()=>{});
}

const excerptDialog = $('#excerpt-dialog');
const excerptButton = $('#excerpt-open');
const readerArticle = $('#reader-content');
let excerptSession = 0;
let pressedRange;
function readerRange() {
  const selection = window.getSelection();
  return selection?.rangeCount ? selection.getRangeAt(0).cloneRange() : null;
}
// Touch and mouse focus may collapse the selection before click.
excerptButton.addEventListener('pointerdown', () => { pressedRange = readerRange(); });
excerptButton.addEventListener('click', event => {
  const range = event.detail && pressedRange ? pressedRange : readerRange();
  pressedRange = null;
  openExcerpts(range);
});
readerArticle.addEventListener('keydown', event => {
  if (event.altKey && event.key.toLowerCase() === 'x') {
    event.preventDefault();
    openExcerpts(readerRange());
  }
});

function openExcerpts(range) {
  if (state.activeView !== 'reader' || !state.workspaceId || !state.document || excerptDialog.open) return;
  const session = ++excerptSession;
  let pending = null;
  function cancelNavigation() {
    if (pending) pending.button.disabled = false;
    pending = null;
  }
  const key = excerptKey(state.workspaceId, state.document.id);
  const list = $('#excerpt-list');
  const status = $('#excerpt-status');
  const draft = $('#excerpt-draft');
  const save = $('#excerpt-save');
  const chapter = state.chapter;
  const generation = chapterGeneration;
  const current = () => session === excerptSession && excerptDialog.open && generation === chapterGeneration &&
    state.activeView === 'reader' && key === excerptKey(state.workspaceId, state.document?.id);
  status.textContent = '';
  draft.hidden = true;
  $('#excerpt-title').textContent = state.document.title + ' · 摘录';
  excerptDialog.onclose = () => {
    if (excerptDialog.open) return;
    list.replaceChildren();
    draft.querySelector('blockquote').textContent = '';
    save.onclick = null;
  };
  excerptDialog.showModal();

  function render() {
    list.replaceChildren();
    let items;
    try { items = readExcerpts(key); }
    catch (error) { status.textContent = error.message; return; }
    if (!items.length) list.append(node('p', 'muted', '还没有摘录。'));
    for (const item of items) {
      const target = state.chapters.find(c => c.id === item.chapterId && c.source_revision === item.revision);
      const row = node('article');
      const position = item.title + ' · 第 ' + (item.start + 1).toLocaleString() + ' 字';
      const open = node('button', 'secondary-button compact', target ? '回到原文' : '章节已变更或移除');
      open.disabled = !target;
      open.onclick = async () => {
        cancelNavigation();
        const navigation = { button: open };
        pending = navigation;
        open.disabled = true;
        status.textContent = '';
        try {
          const start = readerLoadStart(item.start);
          const page = await request('/api/v1/chapters/' + encodeURIComponent(target.id) + '/text?start=' + start);
          if (pending !== navigation || !current()) return;
          if (page.start !== start || !matchesExcerpt(item, page)) {
            status.textContent = '原文已变化，无法定位。摘录仍保留在本机。';
            return;
          }
          excerptDialog.close();
          await openChapter(target.chapter_index, item.start, null, page, item);
        } catch {
          if (pending === navigation && current()) status.textContent = '无法读取章节，请稍后重试。摘录仍保留在本机。';
        } finally {
          if (pending === navigation) cancelNavigation();
        }
      };
      const remove = node('button', 'quiet-button compact', '删除');
      remove.onclick = async () => {
        cancelNavigation();
        if (!await askConfirm('删除这条摘录？', position, '删除') || !current()) return;
        try {
          updateExcerpts(key, item, true);
          status.textContent = '已删除摘录。';
          render();
          excerptDialog.querySelector('.icon-button').focus();
        } catch (error) { status.textContent = error.message; }
      };
      const actions = node('div', 'inline-actions');
      actions.append(open, remove);
      row.append(node('div', 'muted tiny', position), node('blockquote', '', item.quote), actions);
      list.append(row);
    }
  }

  render();
  if (!chapter || chapter.document_id !== state.document.id) return;
  try {
    const passage = selectedPassage(readerArticle, range, state.readerText, state.readerStart);
    if (!passage) return;
    const item = {
      ...passage, chapterId: chapter.id, revision: chapter.source_revision, title: chapterDisplayName(chapter),
    };
    draft.querySelector('blockquote').textContent = item.quote;
    draft.hidden = false;
    save.focus();
    save.onclick = () => {
      if (!current()) return;
      cancelNavigation();
      try {
        const added = updateExcerpts(key, item);
        draft.hidden = true;
        status.textContent = added ? '已保存在此浏览器。' : '这段原文已摘录。';
        render();
        list.querySelector('button:enabled')?.focus({ preventScroll: true });
      } catch (error) { status.textContent = error.message; }
    };
  } catch (error) { status.textContent = error.message; }
}

async function documentBookmarks() {
  if (!state.workspaceId || !state.document) return [];
  return request(`/api/v1/bookmarks?workspace_id=${encodeURIComponent(state.workspaceId)}&document_id=${encodeURIComponent(state.document.id)}`);
}

async function updateBookmarkButton() {
  if (!state.chapter) return;
  const chapterBefore=state.chapter;
  const items = await documentBookmarks();
  if(chapterBefore!==state.chapter)return;
  const saved = items.some((item) => Number(item.chapter_index) === Number(state.chapter.chapter_index));
  $('#bookmark-button').textContent = saved ? '★ 已书签' : '☆ 书签';
}

// Offsets count original Unicode points, including whitespace hidden by layout.
function renderNovelText(article, raw, continued = false) {
  const fragment = document.createDocumentFragment();
  let start = 0;
  for (const match of raw.matchAll(/([^\r\n\u2028\u2029]*)(?:\r\n|[\r\n\u2028\u2029]|$)/gu)) {
    const line = match[1];
    const text = line.trim();
    if (text) {
      const p = node('p', 'novel-paragraph', text);
      p.dataset.offset = String(start + line.length - line.trimStart().length);
      if (continued && !start && line === line.trimStart()) p.classList.add('continued');
      if (/^(?:第[零〇一二三四五六七八九十百千万两0-9０-９]+[章节回卷]|序章|楔子|尾声)(?:\s|[：:、]|$)/u.test(text) && text.length < 60)
        p.classList.add('novel-heading');
      fragment.append(p);
    }
    start += Array.from(match[0]).length;
  }
  article.replaceChildren(fragment);
}

function locateNovelText(article, offset, fraction = 0) {
  let p = article.firstElementChild;
  if (!p) return;
  while (p.nextElementSibling && Number(p.nextElementSibling.dataset.offset) <= offset)
    p = p.nextElementSibling;
  const text = p.firstChild;
  const index = Math.max(0, offset - Number(p.dataset.offset));
  const range = document.createRange();
  range.setStart(text, Array.from(text.data).slice(0, index).join('').length);
  range.collapse(true);
  const panel=article.id==='reader-content'?readerPanel:article;
  const inset=panel===readerPanel ? readerTopInset() : panel.clientHeight*fraction;
  panel.scrollTop += (range.getBoundingClientRect().top || p.getBoundingClientRect().top) - panel.getBoundingClientRect().top - inset;
}

function renderReaderText() {
  renderNovelText($('#reader-content'), state.readerText, state.readerStart > 0);
}
function readerTopInset() {
  const bar=$('#reader-bar');
  const padding = parseFloat(getComputedStyle(readerPanel).paddingTop);
  return padding + (bar && !bar.hidden ? bar.offsetHeight + 10 : 4);
}
// Locate the first visible line in the original Unicode text. This also
// works for a whole chapter stored as one paragraph, or a partly loaded one.
function readerVisibleOffset() {
  const article=$('#reader-content');
  const top=readerPanel.getBoundingClientRect().top+readerTopInset();
  if(readerPanel.scrollTop<=1 || article.getBoundingClientRect().top>=top) return 0;
  const items=article.children;
  let low=0,high=items.length;
  while(low<high){
    const mid=(low+high)>>1;
    if(items[mid].getBoundingClientRect().bottom<=top) low=mid+1;
    else high=mid;
  }
  const p=items[Math.min(low,items.length-1)];
  if(!p?.firstChild)return 0;
  const offset=Number(p.dataset.offset)||0;
  if(p.getBoundingClientRect().top>=top)return offset;
  const range=document.createRange(), text=p.firstChild;
  const points=Array.from(text.data);
  low=0;high=points.length;
  while(low<high) {
    const mid=(low+high)>>1;
    const start=points.slice(0,mid).join('').length;
    range.setStart(text,start);
    range.setEnd(text,start+points[mid].length);
    if(range.getBoundingClientRect().bottom<=top)low=mid+1;
    else high=mid;
  }
  return offset+Math.min(low,Math.max(0,points.length-1));
}
let readerProgressWrite=Promise.resolve();
async function saveReaderProgress() {
  if (!state.document || !state.chapter || state.activeView!=='reader' || pendingReaderPosition) return;
  const offset=Math.max(0,Math.min(state.readerEnd-1,(state.readerStart||0)+readerVisibleOffset()));
  const body={workspace_id:state.workspaceId,document_id:state.document.id,device_id:state.deviceId,
    source_revision:state.chapter.source_revision,chapter_index:state.chapter.chapter_index,offset};
  readerProgressWrite=readerProgressWrite.catch(()=>{}).then(()=>request('/api/v1/reader-progress',{method:'PUT',body}));
  await readerProgressWrite;
}
$('#chapter-select').addEventListener('change', (event) => openChapter(Number(event.target.value)).catch((error) => showToast(error.message, 'error')));
$('#chapter-prev').addEventListener('click', () => openChapter(state.chapter?.chapter_index - 1).catch((error) => showToast(error.message, 'error')));
$('#chapter-next').addEventListener('click', () => openChapter(state.chapter?.chapter_index + 1).catch((error) => showToast(error.message, 'error')));
readerPanel.addEventListener('scroll', () => {
  if(state.activeView!=='reader')return;
  clearTimeout(saveReaderProgress.timer);
  const generation=chapterGeneration;
  saveReaderProgress.timer=setTimeout(()=>{
    if(generation===chapterGeneration)saveReaderProgress().catch(()=>{});
  },450);
},{passive:true});
$('#load-more-text').addEventListener('click', async () => {
  const generation=chapterGeneration;
  try {
    const result = await request(`/api/v1/chapters/${encodeURIComponent(state.chapter.id)}/text?start=${state.readerEnd}`);
    if (generation!==chapterGeneration)return;
    state.readerText += result.text;
    state.readerEnd = result.end;
    renderReaderText();
    $('#reader-progress-label').textContent = `${state.readerEnd.toLocaleString()} / ${state.readerLength.toLocaleString()} 字`;
    setHidden($('#load-more-text'), state.readerEnd >= state.readerLength);
    setHidden($('#next-chapter-from-reader'), state.readerEnd < state.readerLength || state.chapter.chapter_index >= state.chapters.length - 1);
  } catch (error) { showToast(error.message, 'error'); }
});
$('#next-chapter-from-reader').addEventListener('click', () => openChapter(state.chapter.chapter_index + 1).catch((error) => showToast(error.message, 'error')));

$('#bookmark-button').addEventListener('click', async () => {
  if (!state.document || !state.chapter) return;
  try {
    const items = await documentBookmarks();
    const current = items.find((item) => Number(item.chapter_index) === Number(state.chapter.chapter_index));
    if (current) {
      await request(`/api/v1/bookmarks?id=${encodeURIComponent(current.id)}`, { method: 'DELETE' });
      showToast('书签已移除。');
    } else {
      await request('/api/v1/bookmarks', { method: 'POST', body: {
        workspace_id: state.workspaceId, document_id: state.document.id,
        source_revision:state.chapter.source_revision,chapter_index: state.chapter.chapter_index, title: state.chapter.title
      } });
      showToast('已添加书签。');
    }
    await updateBookmarkButton();
    if ($('.right-panel-tabs button.active')?.dataset.rightTab === 'bookmarks') renderRightPanel('bookmarks');
  } catch (error) { showToast(error.message, 'error'); }
});
$('#reader-search-toggle').addEventListener('click', () => $('#reader-search').classList.toggle('hidden'));
$('#reader-search-button').addEventListener('click', () => searchDocument().catch((error) => showToast(error.message, 'error')));
$('#reader-search-input').addEventListener('keydown', (event) => { if (event.key === 'Enter') searchDocument().catch((error) => showToast(error.message, 'error')); });
let searchSequence=0;
async function searchDocument() {
  if (!state.document) return;
  const query = $('#reader-search-input').value.trim();
  if (!query) return;
  const seq=++searchSequence, documentId=state.document.id;
  const list=$('#search-results');
  setHidden(list,false);
  list.textContent='正在搜索全文…';
  let result;
  try {
    result = await request(`/api/v1/documents/${encodeURIComponent(state.document.id)}/search?q=${encodeURIComponent(query)}&limit=200`);
  } catch (error) {
    if(seq===searchSequence) list.textContent=error.message;
    return;
  }
  if (seq!==searchSequence || documentId!==state.document?.id) return;
  list.replaceChildren();
  setHidden(list, false);
  if (!result.hits.length) { list.append(node('p', 'muted tiny', '没有找到匹配内容。')); return; }
  for (const hit of result.hits) {
    const button = node('button', 'search-hit');
    const title = node('strong', '', chapterDisplayName(state.chapters.find((chapter) => Number(chapter.chapter_index) === Number(hit.chapter_index)) || { chapter_index: hit.chapter_index, title: hit.chapter_title }));
    const snippet = node('span', '', hit.snippet);
    button.append(title, snippet);
    button.addEventListener('click', async () => {
      await openChapter(hit.chapter_index, 0, hit);
      showView('reader');
    });
    list.append(button);
  }
}

function currentChapterForStory() {
  const index = Number(state.story?.state?.cursor?.chapter_index);
  return state.chapters.find((chapter) => chapter.chapter_index === index) || state.chapter || state.chapters[0] || null;
}

function linesFrom(value) {
  return String(value || '').split(/[\n,，]+/).map((item) => item.trim()).filter(Boolean);
}

const CHARACTER_EDIT_VARIABLE_FIELDS = new Set(['hairStyle','clothing','attitude','relationship','intimacy','socialIdentity','residentLocation','effects','memories','sceneActivity']);
const CHARACTER_EXTRA_RESERVED_KEYS = new Set(['chuanshu', 'legacy', '__proto__', 'constructor', 'prototype']);

function characterHasUsefulValue(value) {
  if (typeof value === 'string') return Boolean(value.trim());
  if (typeof value === 'number') return Number.isFinite(value) && value !== 0;
  if (Array.isArray(value)) return value.some(characterHasUsefulValue);
  return Boolean(value && typeof value === 'object' && Object.values(value).some(characterHasUsefulValue));
}

function customCharacterExtra(extra) {
  return Object.fromEntries(Object.entries(extra && typeof extra === 'object' && !Array.isArray(extra) ? extra : {})
    .filter(([key]) => !CHARACTER_EXTRA_RESERVED_KEYS.has(key)));
}

function characterAtCurrentSource(character) {
  const cursor = state.story?.state?.cursor || {};
  const activeEnd = Number(cursor.active_window?.consumption_range?.end ?? cursor.next_offset ?? 0);
  return projectCharacterAtSource(character, storyMemoryCursor(state.story, { chapter_index: Number(cursor.chapter_index || 0), active_end: activeEnd, document_revision: state.story?.state?.source_binding?.document_revision }), { audience: 'story_reader', sourceRevision: state.story?.state?.source_binding?.document_revision, branchId: state.story?.current_branch_id, requireKnown: false })
    || { id: character.id, fixed: { name: character.fixed?.name || character.name || '' }, temporary: {}, variable: {}, present: character.present !== false };
}

const CHARACTER_INFERENCE_CONTROLS = Object.freeze({
  'character-card-age': 'fixed.age', 'character-card-hair-color': 'fixed.hairColor',
  'character-card-appearance': 'fixed.appearance', 'character-card-body': 'fixed.body',
  'character-card-expression': 'temporary.expression', 'character-card-pose-upper': 'temporary.pose.upper',
  'character-card-pose-lower': 'temporary.pose.lower', 'character-card-hair-style': 'variable.hairStyle',
  'character-card-clothing-underwear': 'variable.clothing.underwear', 'character-card-clothing-underpants': 'variable.clothing.underpants',
  'character-card-clothing-top': 'variable.clothing.top', 'character-card-clothing-bottom': 'variable.clothing.bottom',
  'character-card-clothing-outerwear': 'variable.clothing.outerwear', 'character-card-clothing-socks': 'variable.clothing.socks',
  'character-card-clothing-shoes': 'variable.clothing.shoes', 'character-card-clothing-other': 'variable.clothing.other'
});

const CHARACTER_FIELD_LOCK_CONTROLS = Object.freeze({
  'character-card-name': 'fixed.name', 'character-card-role': 'fixed.role', 'character-card-gender': 'fixed.gender',
  'character-card-age': 'fixed.age', 'character-card-personality': 'fixed.personalityKeywords',
  'character-card-identity': 'fixed.identityKeywords', 'character-card-description': 'fixed.description',
  'character-card-background': 'fixed.background',
  'character-card-mbti': 'fixed.mbti', 'character-card-hair-color': 'fixed.hairColor',
  'character-card-appearance': 'fixed.appearance', 'character-card-body': 'fixed.body',
  'character-card-behavior': 'temporary.behavior', 'character-card-expression': 'temporary.expression',
  'character-card-psychology': 'temporary.psychology', 'character-card-pose-upper': 'temporary.pose.upper',
  'character-card-pose-lower': 'temporary.pose.lower', 'character-card-holding-item': 'temporary.holdingItem',
  'character-card-attitude': 'variable.attitude', 'character-card-hair-style': 'variable.hairStyle',
  'character-card-social-identity': 'variable.socialIdentity', 'character-card-affection': 'variable.relationship.affection',
  'character-card-trust': 'variable.relationship.trust', 'character-card-familiarity': 'variable.relationship.familiarity',
  'character-card-obedience': 'variable.relationship.obedience',
  'character-card-clothing-underwear': 'variable.clothing.underwear', 'character-card-clothing-underpants': 'variable.clothing.underpants',
  'character-card-clothing-top': 'variable.clothing.top', 'character-card-clothing-bottom': 'variable.clothing.bottom',
  'character-card-clothing-outerwear': 'variable.clothing.outerwear', 'character-card-clothing-socks': 'variable.clothing.socks',
  'character-card-clothing-shoes': 'variable.clothing.shoes', 'character-card-clothing-other': 'variable.clothing.other'
});

function configureCharacterFieldLockControls(character) {
  const locks = character.extra?.chuanshu?.field_locks || {};
  for (const [controlId, path] of Object.entries(CHARACTER_FIELD_LOCK_CONTROLS)) {
    const field = $(`#${controlId}`);
    const wrapper = field?.closest('label');
    if (!field || !wrapper) continue;
    let checkbox = wrapper.querySelector(`input[data-field-lock-path="${CSS.escape(path)}"]`);
    if (!checkbox) {
      const toggle = node('span', 'field-lock-toggle');
      checkbox = node('input');
      checkbox.type = 'checkbox';
      checkbox.dataset.fieldLockPath = path;
      toggle.append(checkbox, document.createTextNode(' 锁定此字段'));
      wrapper.append(toggle);
    }
    checkbox.checked = locks[path]?.locked === true;
    checkbox.dataset.initialValue = String(checkbox.checked);
  }
}

function valueAtPath(root, path) {
  return String(path).split('.').reduce((value, key) => value && typeof value === 'object' ? value[key] : undefined, root);
}

async function restoreCharacterInferenceCandidate(characterId) {
  const storyId = state.story?.id;
  if (!storyId) return;
  let candidate;
  try { candidate = await request(`/api/v1/stories/${encodeURIComponent(storyId)}/character-inferences?character_id=${encodeURIComponent(characterId)}`); }
  catch { return; }
  if (state.story?.id !== storyId || $('#character-card-form').dataset.characterId !== String(characterId)) return;
  if (!candidate?.id || candidate.status !== 'ready' || !candidate.request || !candidate.result) return;
  const normalized = { job_id: candidate.id, request: candidate.request, result: candidate.result };
  state.inferenceCandidates.set(candidate.id, normalized);
  renderCharacterInferenceCandidate(normalized);
}

function ensureCharacterInferenceButtons() {
  for (const [inputId, field] of Object.entries(CHARACTER_INFERENCE_CONTROLS)) {
    const input = $(`#${inputId}`);
    const label = input?.closest('label');
    if (!label || label.querySelector(`[data-inference-field="${field}"]`)) continue;
    const button = node('button', 'character-infer-button', '推定补全');
    button.type = 'button'; button.dataset.inferenceField = field;
    button.setAttribute('aria-label', `推定补全 ${field}`);
    button.addEventListener('click', () => startCharacterInference(field, button));
    label.append(button);
  }
}

function configureCharacterInferenceButtons(visible, clothingFormat) {
  const unavailable = new Map((visible.unavailable_paths || []).map((item) => [item.path, item.status]));
  for (const [inputId, field] of Object.entries(CHARACTER_INFERENCE_CONTROLS)) {
    const button = $(`[data-inference-field="${field}"]`);
    if (!button) continue;
    const current = valueAtPath(visible, field);
    const sourceUnavailable = [...unavailable].find(([path]) => path === field || field.startsWith(`${path}.`));
    const clothingBlocked = field.startsWith('variable.clothing.') && ['legacy', 'invalid'].includes(clothingFormat);
    const missing = current == null || (typeof current === 'string' && !current.trim());
    button.hidden = !missing && !sourceUnavailable;
    button.disabled = !missing || Boolean(sourceUnavailable) || clothingBlocked || !state.story;
    button.title = sourceUnavailable?.[1] === 'future' ? '字段有未来时点资料，当前不能补全' : sourceUnavailable ? '字段来源未核实，当前不能覆盖' : clothingBlocked ? '旧衣着文本未分层，不能猜测衣装层' : missing ? '只使用当前已解锁原文并先预览候选' : '已有值不会被推定覆盖';
    const input = $(`#${inputId}`);
    if (input.disabled && !sourceUnavailable) button.hidden = true;
  }
}

function renderCharacterInferenceCandidate(candidate) {
  const panel = $('#character-inference-panel');
  const diff = $('#character-inference-diff');
  const apply = $('#character-inference-apply');
  panel.classList.remove('hidden'); diff.replaceChildren();
  if (!candidate) {
    apply.disabled = true;
    return;
  }
  const requestData = candidate.request || {};
  const result = candidate.result || {};
  const character = state.story?.state?.world?.characters?.find((item) => String(item.id) === String(requestData.character_id));
  const currentValue = character ? valueAtPath(character, requestData.field) : undefined;
  const fieldAlreadyFilled = characterHasUsefulValue(currentValue);
  const currentRevision = state.story && state.story.id === requestData.story_id && Number(state.story.revision) === Number(requestData.story_revision);
  $('#character-inference-status').textContent = currentRevision
    ? fieldAlreadyFilled ? '该字段已有已保存资料，不能应用补全候选。' : '候选仅引用当前已解锁原文；确认应用后才会写入故事角色状态。'
    : '此候选对应的故事修订已变化，不能应用。可关闭后重新生成。';
  diff.append(node('p', 'tiny character-inference-row', `字段：${result.field || requestData.field}`));
  diff.append(node('p', 'tiny character-inference-row', `原值：${currentValue || '（空）'}`));
  diff.append(node('p', 'tiny character-inference-row', `候选值：${result.value || '（无）'}`));
  diff.append(node('p', 'tiny character-inference-row', `推定理由：${result.rationale || '（无）'}`));
  for (const citation of result.citations || []) {
    diff.append(node('p', 'tiny character-inference-row', `来源：第 ${Number(citation.chapter_index) + 1} 章 · 码点 ${citation.start}–${citation.end}`));
    diff.append(node('blockquote', 'character-inference-quote', citation.quote || ''));
  }
  if (result.model) diff.append(node('p', 'muted tiny character-inference-row', `模型：${result.model}${result.finish_reason ? ` · ${result.finish_reason}` : ''}`));
  diff.append(node('p', 'muted tiny character-inference-row', formatUsageLabel(result.usage)));
  apply.dataset.jobId = candidate.job_id;
  apply.disabled = !currentRevision || fieldAlreadyFilled || !result.value || !(result.citations || []).length;
}

async function startCharacterInference(field, button) {
  if (!state.story) return;
  const characterId = $('#character-card-form').dataset.characterId;
  const character = state.story.state.world?.characters?.find((item) => String(item.id) === String(characterId));
  if (characterHasUsefulValue(valueAtPath(character, field))) {
    $('#character-inference-status').textContent = '该字段已有已保存资料，不能请求补全。';
    button.disabled = true;
    return;
  }
  const panel = $('#character-inference-panel');
  panel.classList.remove('hidden');
  $('#character-inference-status').textContent = `正在为 ${field} 生成单字段候选；尚未修改故事。`;
  $('#character-inference-diff').replaceChildren();
  $('#character-inference-apply').disabled = true;
  button.disabled = true;
  try {
    if (!state.connections.length) await loadConnections();
    const storyId = state.story.id;
    const queued = await request(`/api/v1/stories/${encodeURIComponent(storyId)}/character-inferences`, { method: 'POST', body: {
      character_id: characterId, field, base_revision: state.story.revision, request_id: crypto.randomUUID()
    } });
    const pending = {
      kind: 'character-inference',
      onReady: async (eventOrJob) => {
        // The ready SSE event carries only {status:'ready'}; load the persisted
        // job before rendering the candidate. Polling responses already include
        // request/result, so keep those without an extra round trip.
        const job = eventOrJob?.request && eventOrJob?.result
          ? eventOrJob
          : await request(`/api/v1/jobs/${encodeURIComponent(eventOrJob?.job_id || queued.job_id)}`);
        if (job.status !== 'ready' || !job.request || !job.result) throw new Error('推定任务已完成，但候选数据暂不可用。请重新打开角色卡查询任务。');
        const candidate = { job_id: job.id, request: job.request, result: job.result };
        state.inferenceCandidates.set(job.id, candidate);
        if ($('#character-card-dialog').open && $('#character-card-form').dataset.characterId === characterId && state.story?.id === storyId) renderCharacterInferenceCandidate(candidate);
        button.disabled = false;
      },
      onError: (error) => {
        $('#character-inference-status').textContent = error.message;
        $('#character-inference-diff').replaceChildren();
        $('#character-inference-apply').disabled = true;
        button.disabled = false;
      }
    };
    trackPendingJob(queued.job_id, pending);
    waitForJob(queued.job_id, pending);
  } catch (error) {
    $('#character-inference-status').textContent = error.message;
    button.disabled = false;
  }
}

$('#character-inference-dismiss').addEventListener('click', () => $('#character-inference-panel').classList.add('hidden'));
$('#character-inference-apply').addEventListener('click', async (event) => {
  const button = event.currentTarget;
  const jobId = button.dataset.jobId;
  const candidate = state.inferenceCandidates.get(jobId);
  if (!candidate || !state.story || button.disabled) return;
  const form = $('#character-card-form');
  const hasUnsavedEdits = $$('[data-initial-value]', form).some((field) => field.type === 'checkbox'
    ? field.checked !== (field.dataset.initialValue === 'true')
    : String(field.value).trim() !== String(field.dataset.initialValue ?? '').trim());
  if (hasUnsavedEdits) {
    $('#character-inference-status').textContent = '表单还有未保存修改。请先保存或撤销修改，再重新生成候选，以免候选覆盖新修订。';
    return;
  }
  button.disabled = true;
  try {
    const result = await request(`/api/v1/stories/${encodeURIComponent(state.story.id)}/character-inferences/${encodeURIComponent(jobId)}/apply`, { method: 'POST', body: { base_revision: state.story.revision } });
    state.story = result.story;
    state.inferenceCandidates.delete(jobId);
    const characterId = form.dataset.characterId;
    $('#character-card-dialog').close();
    renderStory(); await loadStories();
    const updated = state.story.state.world?.characters?.find((item) => String(item.id) === characterId);
    if (updated) openCharacterCardEditor(updated);
    showToast(`已应用 ${result.application.field} 推定，保存为故事修订 r${result.application.revision}。`);
  } catch (error) {
    $('#character-inference-status').textContent = error.message;
    button.disabled = false;
  }
});

function createPossibilityEditor(host, entries = [], onChange = () => {}) {
  const rows = node('div', 'possibility-list');
  const add = node('button','secondary-button compact','＋ 新增可能性');
  add.type = 'button';
  const heading = node('div','section-heading');
  heading.append(node('h3','','可能性'), add);
  const hint = node('p','muted tiny','只写触发情境即可。AI 每轮判断是否还成立，情境结束时关闭。只有开启时才发送提示词。');
  const empty = node('p','muted tiny','暂无条件，可按人物在特定情境下的表现添加。');
  host.replaceChildren(heading, hint, rows, empty);
  function renderRow(entry) {
    const row = node('fieldset','possibility-row');
    row.dataset.possibilityId = entry.id || crypto.randomUUID();
    const condition = node('textarea'), prompt = node('textarea');
    condition.rows = 2; prompt.rows = 3;
    condition.value = entry.condition || ''; prompt.value = entry.prompt || '';
    condition.placeholder = '例如：被追问来访者身份';
    prompt.placeholder = '例如：先急切否认，再试图用让步换取对方停止追问。';
    const enabled = node('input'); enabled.type = 'checkbox'; enabled.checked = !!entry.enabled;
    const toggle = node('label','possibility-toggle');
    const status=node('span','',enabled.checked?'已开启':'已关闭');
    enabled.addEventListener('change',()=>{status.textContent=enabled.checked?'已开启':'已关闭';});
    toggle.append(enabled,status);
    const remove = node('button','quiet-button compact danger-text','删除本条');
    remove.type='button'; remove.onclick=()=>{row.remove();empty.hidden=!!rows.children.length;onChange();};
    const tools=node('div','inline-actions'); tools.append(toggle,remove);
    const left=node('label','','触发情境'),right=node('label','','开启时的提示词');
    left.append(condition);right.append(prompt);
    row.append(left,right,tools);rows.append(row);
    row.addEventListener('input',onChange);
    empty.hidden=true;
    return condition;
  }
  for (const entry of entries || []) renderRow(entry);
  add.onclick=()=>{renderRow({}).focus();onChange();};
  function read() {
    return [...rows.children].map(row=>{
      const [condition,prompt]=row.querySelectorAll('textarea');
      return {id:row.dataset.possibilityId,condition:condition.value.trim(),prompt:prompt.value.trim(),enabled:row.querySelector('input').checked};
    });
  }
  const initial=JSON.stringify(read());
  return {changed:()=>JSON.stringify(read())!==initial,read(){
    const result=read();
    if(result.some(p=>!p.condition||!p.prompt))throw new Error('请填完整每条可能性的条件和提示词，或删除空白条目。');
    if(new Set(result.map(p=>p.condition)).size!==result.length)throw new Error('同一角色的条件不能重复。');
    return result;
  }};
}

function memoryText(items) {
  return (items || []).map(item=>String(item?.text??item)).filter(Boolean).join('\n');
}
function parseMemoryLines(value, previous = []) {
  const rows = [...new Set(value.split(/\r?\n/).map(s=>s.trim()).filter(Boolean))];
  if(rows.some(text=>Array.from(text).length>240))throw new Error('每条记忆最多 240 字，请分行填写。');
  const exact = new Map(previous.map(item=>[String(item?.text??item),item]));
  return rows.map((text,i)=>{
    if(exact.has(text))return exact.get(text);
    const prior=previous[i];
    if(prior?.id && !rows.includes(prior.text))return {id:prior.id,text,source:'manual',...(prior.known_from?{known_from:prior.known_from}:{})};
    return {id:crypto.randomUUID(),text,source:'manual'};
  });
}

$('#character-card-form').addEventListener('input',event=>{event.currentTarget.dataset.unsaved='true';});
// A click acts on the instance and save the button was rendered for, even if
// a slow request finishes after the user opens a different save.
let deletingRosterMember = false;
async function deleteRosterMember(story, character, button) {
  if (!story || deletingRosterMember || !button) return;
  const id = String(character.id);
  const name = character.fixed?.name || character.name || '未命名角色';
  const world = story.state.world;
  const host = button.closest('dialog');
  const editor = host?.id === 'character-card-dialog';
  const stillCurrent = () => state.story?.id === story.id && state.story.revision === story.revision;
  const extra = [];
  if (String(world.player?.character_id || '') === id) extra.push('将解除玩家身份绑定。');
  if ((world.schedules || []).some(s => s?.targetCharacterIds?.some(value => String(value) === id))) {
    extra.push('关联日程将移除此人，没有其他对象的日程会停用。');
  }
  if (editor && $('#character-card-form').dataset.unsaved === 'true') extra.push('未保存的修改会丢失。');
  const title = '从本档删除「' + name + '」？';
  const message = ['只删除「' + (world.title || '当前存档') + '」里的角色实例，解除本档关联。保留历史对白、仓库卡片和其他存档。',
    ...extra, '删错可用「撤回修改」恢复。'].join('');
  deletingRosterMember = true;
  button.disabled = true;
  const parent = button.parentElement;
  parent?.querySelector('[data-removal-error]')?.remove();
  try {
    if (!await askConfirm(title, message, '确认删除')) return;
    if (!stillCurrent()) throw new Error('存档已更新，请重新选择要删除的角色。');
    const saved = await request('/api/v1/stories/' + encodeURIComponent(story.id) + '/edits', {
      method:'POST', body:{base_revision:story.revision, target:'remove_character', character_id:id, patch:{detach_references:true}}
    });
    if (state.story?.id !== story.id || state.story.revision > saved.revision) return;
    if (host?.open && (host.classList.contains('roster-other-dialog') ||
        (editor && $('#character-card-form').dataset.characterId === id))) host.close();
    state.story = saved;
    if (String(state.selectedCharacterId) === id) state.selectedCharacterId = '';
    renderStory();
    if ($('#candidate-depot-dialog').open) renderCandidateDepot();
    void loadStories().catch(()=>{});
    showToast('已从本档删除「' + name + '」。可用「撤回修改」恢复。');
  } catch (error) {
    if (state.story?.id !== story.id) return;
    if (host?.open && parent?.isConnected) {
      const note = node('span','tiny danger-text',error.message);
      note.dataset.removalError = '';
      note.setAttribute('role','alert');
      parent.append(note);
    } else showToast(error.message,'error');
  } finally {
    button.disabled = false;
    deletingRosterMember = false;
  }
}

function rosterDeleteButton(character, label = '删除角色') {
  const story = state.story;
  const button = node('button','quiet-button compact roster-delete', label);
  button.type = 'button';
  button.dataset.rosterDelete = character.id;
  button.onclick = () => deleteRosterMember(story, character, button);
  return button;
}

function openCharacterCardEditor(character) {
  const visible = characterAtCurrentSource(character);
  const editor=$('#character-card-form');
  editor.dataset.unsaved='false';
  const story=state.story;
  const actions=$('#character-ai-actions');
  actions.replaceChildren();
  for(const supplement of [false,true]){
    const button=node('button','quiet-button compact',supplement?'补充式生成':'修改式生成');
    button.type='button';
    button.onclick=()=>{
      if(editor.dataset.unsaved==='true'){showToast('请先保存手动改动，再生成预览。','info');return;}
      openCardRevision({target:'character',id:character.id,story_id:story.id,base_revision:story.revision},character.fixed?.name||'角色',async result=>{
        if(state.story?.id!==story.id)return;
        state.story=result.story;
        $('#character-card-dialog').close();
        renderStory();renderRightPanel(state.rightTab);
        const updated=state.story.state.world.characters.find(c=>c.id===character.id);
        if(updated)openCharacterCardEditor(updated);
        await loadStories();
      },supplement?character:null);
    };
    actions.append(button);
  }
  actions.append(rosterDeleteButton(character));
  state.storyPossibilities = createPossibilityEditor($('#story-possibilities'),character.variable?.possibilities);
  const intimacyContainer = $('#character-card-intimacy-editor');
  if (intimacyContainer) intimacyContainer.replaceChildren();
  state.intimacyStoryEditor=createIntimacyEditor(intimacyContainer,describeIntimacyPartners(character.variable?.intimacy)||{});
  const fixed = character.fixed || {};
  const temporary = character.temporary || {};
  const variable = character.variable || {};
  const relationship = variable.relationship || {};
  const clothing = inspectCharacterClothing(character.variable?.clothing);
  const clothingLayers = clothing.format === 'layered' ? clothing.layers : {};
  const values = {
    'character-card-name': fixed.name || '',
    'character-card-role': fixed.role || '',
    'character-card-gender': fixed.gender || '',
    'character-card-age': fixed.age || '',
    'character-card-personality': Array.isArray(fixed.personalityKeywords) ? fixed.personalityKeywords.join('\n') : String(fixed.personalityKeywords || ''),
    'character-card-identity': Array.isArray(fixed.identityKeywords) ? fixed.identityKeywords.join('\n') : String(fixed.identityKeywords || ''),
    'character-card-description': fixed.description || '',
    'character-card-background': fixed.background || '',
    'character-card-mbti': fixed.mbti || '',
    'character-card-hair-color': fixed.hairColor || '',
    'character-card-appearance': fixed.appearance || '',
    'character-card-body': fixed.body || '',
    'character-card-presence': String(character.present !== false),
    'character-card-participation': String(character.sceneParticipation?.mode || (character.sceneParticipation?.legacy ? 'local' : 'none')),
    'character-card-location': (character.location?.path || []).join('\n'),
    'character-card-behavior': temporary.behavior || '',
    'character-card-expression': describeExpression(temporary),
    'character-card-attitude': variable.attitude || '',
    'character-card-hair-style': variable.hairStyle || '',
    'character-card-social-identity': variable.socialIdentity || '',
    'character-card-clothing-underwear': clothingLayers.underwear || '',
    'character-card-clothing-underpants': clothingLayers.underpants || '',
    'character-card-clothing-top': clothingLayers.top || '',
    'character-card-clothing-bottom': clothingLayers.bottom || '',
    'character-card-clothing-outerwear': clothingLayers.outerwear || '',
    'character-card-clothing-socks': clothingLayers.socks || '',
    'character-card-clothing-shoes': clothingLayers.shoes || '',
    'character-card-clothing-other': clothingLayers.other || '',
    'character-card-psychology': temporary.psychology || '',
    'character-card-pose-upper': temporary.pose?.upper || '',
    'character-card-pose-lower': temporary.pose?.lower || '',
    'character-card-holding-item': temporary.holdingItem || '',
    'character-card-affection': relationship.affection ?? 0,
    'character-card-trust': relationship.trust ?? 0,
    'character-card-familiarity': relationship.familiarity ?? 0,
    'character-card-obedience': relationship.obedience ?? 0,
    'character-card-memories': memoryText(visible?.variable?.memories),
    'character-card-effects-json': JSON.stringify(temporary.effects || [], null, 2),
    'character-card-intimacy-json': JSON.stringify(variable.intimacy || {}, null, 2),
    'character-card-extra-json': JSON.stringify(customCharacterExtra(character.extra), null, 2)
  };
  for (const [id, value] of Object.entries(values)) {
    const field = $(`#${id}`);
    if (!field) continue;
    field.value = String(value);
    field.dataset.initialValue = String(value);
  }
  $('#character-card-development-summary').value = '';
  $('#character-card-development-kind').value = 'relationship';
  const legacyNote = $('#character-card-legacy-clothing-note');
  const conversionWrap = $('#character-card-clothing-confirm-wrap');
  const conversionConfirm = $('#character-card-confirm-clothing-conversion');
  conversionConfirm.checked = false;
  conversionWrap.classList.toggle('hidden', !['legacy', 'invalid'].includes(clothing.format));
  conversionConfirm.dataset.initialValue = 'false';
  if (clothing.format === 'legacy') {
    legacyNote.textContent = `旧版衣着描述（只读，未猜测分层）：${clothing.legacy_text || '（空）'}`;
    legacyNote.classList.remove('hidden');
  } else if (clothing.format === 'invalid') {
    legacyNote.textContent = `旧衣装值无效，原始数据会保留：${clothing.errors.map((item) => item.message).join('；')}`;
    legacyNote.classList.remove('hidden');
  } else legacyNote.classList.add('hidden');
  const rawClothing = character.variable?.clothing;
  const renderList = (selector, items, emptyText, format) => {
    const root = $(selector); root.replaceChildren();
    if (!Array.isArray(items) || !items.length) { root.append(node('p', 'muted tiny', emptyText)); return; }
    for (const item of items) root.append(node('p', 'tiny', format(item)));
  };
  if (!$('#character-card-effects-json')) renderList('#character-card-effects', [...(temporary.effects || []), ...(variable.effects || [])], '当前时点没有可见的特殊状态。', (item) => `${item.label || item.name || '状态'}${item.durationType === 'turns' ? ` · 剩余 ${item.remainingTurns ?? 0} 回合` : ''}${item.source ? ` · ${item.source}` : ''}`);
  renderList('#character-card-development', variable.development || [], '当前时点没有可见的持续成长记录。', (item) => `${item.kind || '成长'} · ${item.summary || ''}`);
  const provenanceRoot = $('#character-card-provenance'); provenanceRoot.replaceChildren();
  const provenanceItems = Object.entries(visible.provenance_by_path || {});
  const unavailableItems = visible.unavailable_paths || [];
  if (!provenanceItems.length && !unavailableItems.length) provenanceRoot.append(node('p', 'muted tiny', '当前没有可验证的字段来源记录；旧数据仍保留。'));
  const sourceEvidence = character.extra?.chuanshu?.source_evidence || {};
  for (const [path, source] of provenanceItems) {
    provenanceRoot.append(node('p', 'tiny', `${path} · ${source.certainty || '来源未核实'} · ${source.origin || '旧资料'}${source.rationale ? ` · ${source.rationale}` : ''}`));
    for (const reference of source.evidence_refs || []) {
      const evidence = sourceEvidence[reference];
      if (!evidence?.coordinate) continue;
      const coordinate = evidence.coordinate;
      provenanceRoot.append(node('p', 'muted tiny', `原文依据：第 ${Number(coordinate.chapter_index) + 1} 章 · 码点 ${coordinate.start}–${coordinate.end}`));
      if (evidence.quote) provenanceRoot.append(node('blockquote', 'character-inference-quote', evidence.quote));
    }
  }
  for (const item of unavailableItems) provenanceRoot.append(node('p', 'muted tiny', `${item.path} · ${item.status === 'future' ? '后文时点资料，尚未进入当前扮演上下文' : '旧来源未核实，当前不用于扮演'}`));
  $('#character-card-dialog-title').textContent = `编辑：${fixed.name || character.name || character.id}`;
  const cursor = state.story?.state?.cursor || {};
  const range = cursor.active_window?.consumption_range || cursor.last_consumed_window?.consumption_range || {};
  const chapterTitle = cursor.chapter_title || state.chapters.find((item) => item.chapter_index === Number(cursor.chapter_index || 0))?.title || '当前章节';
  $('#character-card-time-note').textContent = `当前：${chapterTitle}，原文窗口 0–${Number(range.end ?? cursor.next_offset ?? 0)}。角色实例已经存在；资料和动态随故事保存，玩家改变的事实优先于原作。`;
  $('#character-card-form').dataset.characterId = character.id;
  $('#character-card-form').dataset.clothingFormat = clothing.format;
  $('#character-card-form').dataset.rawClothingString = typeof rawClothing === 'string' ? rawClothing : '';
  configureCharacterFieldLockControls(character);
  ensureCharacterInferenceButtons();
  configureCharacterInferenceButtons(character, clothing.format);
  const availableCandidate = [...state.inferenceCandidates.values()].find((item) => item.request?.story_id === state.story?.id && item.request?.character_id === character.id);
  if (availableCandidate) renderCharacterInferenceCandidate(availableCandidate);
  else {
    $('#character-inference-panel').classList.add('hidden');
    $('#character-inference-diff').replaceChildren();
    $('#character-inference-status').textContent = '预览候选不会修改故事；确认应用后才会保存新故事修订。';
    $('#character-inference-apply').disabled = true;
  }
  $('#character-card-dialog').showModal();
  if (!availableCandidate) restoreCharacterInferenceCandidate(character.id).catch(() => {});
}

$('#character-card-close').addEventListener('click', () => $('#character-card-dialog').close());
$('#character-card-cancel').addEventListener('click', () => $('#character-card-dialog').close());
$('#character-card-dialog').addEventListener('click', (event) => {
  if (event.target === $('#character-card-dialog')) $('#character-card-dialog').close();
});
$('#character-card-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const characterId = event.currentTarget.dataset.characterId;
  const character = state.story?.state?.world?.characters?.find((item) => item.id === characterId);
  if (!state.story || !character || !event.currentTarget.reportValidity()) return;
  const rawValue = (id) => $(`#${id}`).value;
  const input = (id) => rawValue(id).trim();
  const dirty = (id) => rawValue(id).trim() !== String($(`#${id}`).dataset.initialValue ?? '').trim();
  const parseJsonControl = (id, label, expected) => {
    const field = $(`#${id}`);
    if (!field || !dirty(id)) return { changed: false };
    let value;
    try { value = JSON.parse(field.value); }
    catch { throw new Error(`${label}必须是有效 JSON。`); }
    const valid = expected === 'array' ? Array.isArray(value) : value !== null && typeof value === 'object' && !Array.isArray(value);
    if (!valid) throw new Error(`${label}必须是 JSON${expected === 'array' ? '数组' : '对象'}。`);
    return { changed: true, value };
  };
  const fixedValues = {
    name: input('character-card-name'), role: input('character-card-role'), gender: input('character-card-gender'), age: input('character-card-age'),
    personalityKeywords: linesFrom($('#character-card-personality').value), identityKeywords: linesFrom($('#character-card-identity').value),
    description: input('character-card-description'), background: input('character-card-background'),
    mbti: input('character-card-mbti'), hairColor: input('character-card-hair-color'), appearance: input('character-card-appearance'), body: input('character-card-body')
  };
  const fixed = {};
  const fixedInputIds = {
    name: 'character-card-name', role: 'character-card-role', gender: 'character-card-gender', age: 'character-card-age',
    personalityKeywords: 'character-card-personality', identityKeywords: 'character-card-identity', description: 'character-card-description',
    background: 'character-card-background', mbti: 'character-card-mbti',
    hairColor: 'character-card-hair-color', appearance: 'character-card-appearance', body: 'character-card-body'
  };
  for (const [key, value] of Object.entries(fixedValues)) {
    if (!dirty(fixedInputIds[key])) continue;
    fixed[key] = value;
  }
  const rawTemporary = character.temporary || {};
  const temporary = {};
  const temporaryValues = { behavior: ['character-card-behavior', input('character-card-behavior')], expression: ['character-card-expression', input('character-card-expression')], psychology: ['character-card-psychology', input('character-card-psychology')], holdingItem: ['character-card-holding-item', input('character-card-holding-item')] };
  for (const [key, [fieldId, value]] of Object.entries(temporaryValues)) {
    if (!dirty(fieldId)) continue;
    temporary[key] = value;
  }
  const rawPose = rawTemporary.pose || {};
  const posePatch = {};
  if (dirty('character-card-pose-upper')) posePatch.upper = input('character-card-pose-upper');
  if (dirty('character-card-pose-lower')) posePatch.lower = input('character-card-pose-lower');
  if (Object.keys(posePatch).length) temporary.pose = posePatch;
  const rawVariable = character.variable || {};
  const variable = {};
  if (dirty('character-card-attitude')) variable.attitude = input('character-card-attitude');
  for (const [key, fieldId] of [['hairStyle', 'character-card-hair-style'], ['socialIdentity', 'character-card-social-identity']]) {
    if (dirty(fieldId)) variable[key] = input(fieldId);
  }
  const relationshipPatch = {};
  if (dirty('character-card-affection')) relationshipPatch.affection = Number($('#character-card-affection').value);
  if (dirty('character-card-trust')) relationshipPatch.trust = Number($('#character-card-trust').value);
  if (dirty('character-card-familiarity')) relationshipPatch.familiarity = Number($('#character-card-familiarity').value);
  if (dirty('character-card-obedience')) relationshipPatch.obedience = Number($('#character-card-obedience').value);
  if (Object.keys(relationshipPatch).length) variable.relationship = relationshipPatch;
  let confirmLegacyClothing = false;
  const clothingFormat = event.currentTarget.dataset.clothingFormat;
  const clothingPatch = {};
  const layerValues = Object.fromEntries(CHARACTER_CLOTHING_LAYERS.map((layer) => [layer, input(`character-card-clothing-${layer}`)]));
  const clothingChanged = CHARACTER_CLOTHING_LAYERS.some((layer) => dirty(`character-card-clothing-${layer}`)) || $('#character-card-confirm-clothing-conversion').checked;
  if (clothingChanged) {
    if (['legacy', 'invalid'].includes(clothingFormat)) {
      if (!$('#character-card-confirm-clothing-conversion').checked) {
        setError($('#story-error'), '请先确认旧版衣着原文会作为历史保留，再按八层编辑。');
        return;
      }
      confirmLegacyClothing = true;
      Object.assign(clothingPatch, layerValues);
    } else {
      const current = inspectCharacterClothing(rawVariable.clothing);
      for (const layer of CHARACTER_CLOTHING_LAYERS) {
        if (!dirty(`character-card-clothing-${layer}`)) continue;
        const oldValue = current.format === 'layered' ? String(current.layers[layer] || '') : '';
        if (oldValue !== layerValues[layer]) clothingPatch[layer] = layerValues[layer];
      }
    }
    if (Object.keys(clothingPatch).length) variable.clothing = clothingPatch;
  }
  try {
    if(state.storyPossibilities?.changed())variable.possibilities=state.storyPossibilities.read();
    if(dirty('character-card-memories'))variable.memories=parseMemoryLines($('#character-card-memories').value,characterAtCurrentSource(character)?.variable?.memories||[]);
  } catch(error){showToast(error.message,'error');return;}
  let effectsJson, intimacyJson, extraJson;
  try {
    effectsJson = parseJsonControl('character-card-effects-json', '特殊状态', 'array');
    intimacyJson = state.intimacyStoryEditor?.changed()?{changed:true,value:state.intimacyStoryEditor.read()}:{changed:false};
    extraJson = parseJsonControl('character-card-extra-json', '扩展资料', 'object');
  } catch (error) { setError($('#story-error'), error.message); return; }
  if (effectsJson.changed) temporary.effects = effectsJson.value;
  if (intimacyJson.changed) variable.intimacy = intimacyJson.value;
  if (extraJson.changed) {
    if (Object.keys(extraJson.value).some((key) => CHARACTER_EXTRA_RESERVED_KEYS.has(key))) { setError($('#story-error'), 'chuanshu、legacy 和系统保留键不能通过自定义扩展资料编辑。'); return; }
    if (new TextEncoder().encode(JSON.stringify(extraJson.value)).byteLength > 65536) { setError($('#story-error'), '自定义扩展资料超过 64 KiB，请删减后保存。'); return; }
  }
  const developmentSummary = input('character-card-development-summary');
  const developmentAdditions = developmentSummary ? [{ kind: $('#character-card-development-kind').value, summary: developmentSummary }] : [];
  const path = linesFrom($('#character-card-location').value.replaceAll('/', '\n'));
  const locationChanged = dirty('character-card-location');
  const participationMode = rawValue('character-card-participation');
  let sceneParticipation;
  if (dirty('character-card-participation')) {
    sceneParticipation = { mode: participationMode };
    if (participationMode === 'remote') {
      if ($('#character-card-presence').value !== 'true') {
        setError($('#story-error'), '远程参与需要启用角色；请将角色启用状态改为“启用”后保存。');
        return;
      }
      const existingRemote = character.sceneParticipation?.mode === 'remote' ? character.sceneParticipation.remote : null;
      sceneParticipation.remote = existingRemote?.kind && existingRemote?.origin && existingRemote?.reference_id && existingRemote?.established_revision
        ? structuredClone(existingRemote)
        : { kind: 'other', origin: 'user', reference_id: `manual:${crypto.randomUUID()}`, established_revision: state.story.current_revision_id };
    }
  }
  const patch = {
    ...(Object.keys(fixed).length ? { fixed } : {}),
    ...(Object.keys(temporary).length ? { temporary } : {}),
    ...(Object.keys(variable).length ? { variable } : {}),
    ...(extraJson?.changed ? { extra: extraJson.value } : {}),
    ...(sceneParticipation ? { sceneParticipation } : {}),
    ...(dirty('character-card-presence') ? { present: $('#character-card-presence').value === 'true' } : {}),
    ...(locationChanged ? { location: path.length ? { path } : null } : {}),
    ...(developmentAdditions.length ? { developmentAdditions } : {}),
    ...($$('[data-field-lock-path]', event.currentTarget).some((checkbox) => checkbox.checked !== (checkbox.dataset.initialValue === 'true'))
      ? { field_locks: Object.fromEntries($$('[data-field-lock-path]', event.currentTarget).filter((checkbox) => checkbox.checked !== (checkbox.dataset.initialValue === 'true')).map((checkbox) => [checkbox.dataset.fieldLockPath, checkbox.checked])) }
      : {}),
    ...(confirmLegacyClothing ? { confirm_legacy_clothing_conversion: true } : {})
  };
  if (!Object.keys(patch).length) { $('#character-card-dialog').close(); showToast('没有字段更改。'); return; }
  try {
    state.story = await request(`/api/v1/stories/${encodeURIComponent(state.story.id)}/edits`, { method: 'POST', body: { base_revision: state.story.revision, target: 'character', character_id: character.id, patch } });
    $('#character-card-dialog').close();
    renderStory(); await loadStories(); showToast('故事内角色卡已保存为新修订。作品角色卡保持不变。');
  } catch (error) { setError($('#story-error'), error.message); }
});

async function toggleNpcPin(character) {
  const story=state.story;
  if(!story?.state.world.characters.includes(character))return;
  const op=character.temporaryNpc.pinned?'unpin':'pin';
  const saved=await request('/api/v1/stories/'+encodeURIComponent(story.id)+'/edits',{method:'POST',body:{
    base_revision:story.revision,target:'temporary_npc',character_id:character.id,patch:{op}
  }});
  if(state.story!==story)return;
  state.story=saved;
  renderStory();renderRightPanel(state.rightTab);
  showToast(op==='pin'?'已固定到本存档的名册。':'已取消固定。');
}


// Serialize applications so a fast second click uses the revision returned by the first.
let rosterQueue=Promise.resolve();
function onRosterClick(button, run) {
  button.addEventListener('click',()=>{
    const storyId=state.story?.id;
    button.disabled=true;
    rosterQueue=rosterQueue.then(async()=>{
      if(state.story?.id!==storyId){button.disabled=false;return;}
      await run();
    }).catch(error=>{button.disabled=false;showToast(error.message,'error');});
  });
}

const placesDialog=$('#place-memory-dialog');
const placeEditor=$('#place-editor');
function editPlace(item=null){
  placeEditor.hidden=false;
  placeEditor.dataset.id=item?.id||'';
  placeEditor.dataset.revision=String(state.story.revision);
  $('#places-status').textContent='';
  $('#place-parent').value=(item?.path||[]).slice(0,-1).join(' / ');
  $('#place-parent').readOnly=!!item;
  $('#place-parent-label').hidden=!!item&&item.path.length===1;
  $('#place-name').value=item?.path.at(-1)||'';
  $('#place-description').value=item?.description||'';
  $('#place-favorite').checked=item?.favorite??true;
  $('#place-name').focus();
}
$('#place-create').onclick=()=>editPlace();
$('#place-cancel').onclick=()=>{placeEditor.hidden=true;};
placeEditor.onsubmit=event=>{
  event.preventDefault();
  const id=placeEditor.dataset.id;
  if(String(state.story.revision)!==placeEditor.dataset.revision){
    $('#places-status').textContent='存档已更新，请重新打开地点再修改。';return;
  }
  savePlaces({op:id?'update':'create',id,name:$('#place-name').value,
    parent:$('#place-parent').value.split('/').map(part=>part.trim()).filter(Boolean),
    description:$('#place-description').value,favorite:$('#place-favorite').checked});
};
function openPlaces(){
  placeEditor.hidden=true;
  if(!state.story)return;
  placesDialog.dataset.story=state.story.id;
  $('#places-status').textContent='';
  renderPlaces();
  if(!placesDialog.open)placesDialog.showModal();
}
function renderPlaces(){
  if(placesDialog.dataset.story!==state.story?.id){placesDialog.close();return;}
  const world=state.story.state.world, memory=world.placeMemory||{}, enabled=memory.enabled!==false;
  const current=JSON.stringify(world.location?.path);
  const here=item=>JSON.stringify(item.path)===current;
  const limit=memory.retentionTurns||10;
  $('#places-toggle').checked=enabled;
  $('#places-ttl').value=limit;
  $('#places-limit').hidden=!enabled;
  $('#places-hint').textContent=enabled?'离开后按已完成的回合计时，重访重新计时。收藏的地点一直保留。':'已暂停记录和计时。现有记录保留，游玩时不会发送这些地点记忆。';
  const list=$('#places-list');
  list.replaceChildren();
  const items=[...(memory.entries||[])];
  if(enabled && world.location_initialized!==false && world.location?.path?.length && !items.some(here))
    items.push({id:'',path:world.location.path,awayTurns:0});
  items.sort((a,b)=>Number(here(b))-Number(here(a)) || Number(!!b.favorite)-Number(!!a.favorite) || b.lastVisitedTurn-a.lastVisitedTurn);
  if(!items.length)list.textContent='还没有地点记录。到达新场景后会显示在这里。';
  for(const item of items){
    const card=document.createElement('article'), info=document.createElement('div');
    const title=document.createElement('strong'), meta=document.createElement('small'), description=document.createElement('p');
    title.textContent=item.path.join(' 〉 ');
    meta.textContent=[here(item)?'当前位置':'',item.favorite?'已收藏':here(item)?'':'还剩 '+(limit-item.awayTurns)+' 回合'].filter(Boolean).join(' · ');
    info.append(meta,title);
    if(item.description){description.textContent=item.description;info.append(description);}
    card.append(info);
    const actions=node('div','place-actions');
    if(item.id){
      const edit=node('button','','编辑');
      edit.type='button';edit.onclick=()=>editPlace(item);actions.append(edit);
      if(!here(item)){
        const remove=node('button','','删除');remove.type='button';
        remove.onclick=()=>{
          if(remove.dataset.confirm) return savePlaces({op:'delete',id:item.id});
          remove.dataset.confirm='yes';remove.textContent='确认删除';
          remove.onblur=()=>{delete remove.dataset.confirm;remove.textContent='删除';};
        };
        actions.append(remove);
      }
    }
    card.append(actions);
    if(enabled){
      const pin=document.createElement('button');
      pin.type='button';pin.className='secondary';pin.textContent=item.favorite?'★ 取消收藏':'☆ 收藏';
      pin.setAttribute('aria-pressed',String(!!item.favorite));
      pin.addEventListener('click',()=>savePlaces({id:item.id,favorite:!item.favorite}));
      actions.prepend(pin);
    }
    list.append(card);
  }
}
async function savePlaces(patch){
  const story=state.story;
  if(!story || story.id!==placesDialog.dataset.story || placesDialog.dataset.busy)return;
  placesDialog.dataset.busy='true';
  $('#places-status').textContent='正在保存…';
  placesDialog.querySelectorAll('input,textarea,button:not(#places-close)').forEach(el=>el.disabled=true);
  try{
    const saved=await request('/api/v1/stories/'+encodeURIComponent(story.id)+'/edits',{method:'POST',body:{
      base_revision:story.revision,target:'place_memory',patch
    }});
    if(state.story!==story)return;
    state.story=saved;
    placeEditor.hidden=true;
    renderStory();
    $('#places-status').textContent='已保存';
  }catch(error){$('#places-status').textContent=error.message;}
  finally{
    delete placesDialog.dataset.busy;
    placesDialog.querySelectorAll('input,textarea,button').forEach(el=>el.disabled=false);
    if(placesDialog.open)renderPlaces();
  }
}
$('#open-places').addEventListener('click',openPlaces);
$('#manage-places').addEventListener('click',openPlaces);
$('#places-close').addEventListener('click',()=>placesDialog.close());
$('#places-toggle').addEventListener('change',event=>savePlaces({enabled:event.target.checked}));
$('#places-limit').addEventListener('submit',event=>{
  event.preventDefault();
  savePlaces({retentionTurns:$('#places-ttl').valueAsNumber});
});
function attachPlaceShortcut(){
  const label=$('#story-location-bar .story-location-current');
  if(label){
    const button=document.createElement('button');
    button.type='button';button.className='place-shortcut';
    button.title=label.textContent;
    button.setAttribute('aria-label','地点记忆 · '+label.textContent);
    label.replaceWith(button);button.append(label);
    button.addEventListener('click',openPlaces);
  }
  if(placesDialog.open)renderPlaces();
  syncMobileCharacterScene();
}

function syncMobileCharacterScene() {
  if ($('#mobile-character-scene').hidden) return;
  const time = $('#story-location-bar .story-location-time-compact');
  const place = $('#story-location-bar .story-location-current');
  $('#mobile-character-time').textContent = time?.textContent || '故事时间未记录';
  $('#mobile-character-time').title = time?.parentElement.title || '';
  const button = $('#mobile-character-place');
  button.textContent = place?.textContent || '地点未记录';
  button.title = button.textContent;
}

function syncSceneCastSelection() {
  const top=$('#workspace-layout').dataset.contextPlacement==='top';
  const selected=String(state.selectedCharacterId||'');
  $$('#scene-cast [data-cast-character-id]').forEach(button=>{
    button.setAttribute('aria-expanded',String(top&&button.dataset.castCharacterId===selected));
  });
}

function renderSceneCast(world) {
  const row=$('#scene-cast');
  const offset=row.scrollLeft;
  row.replaceChildren();
  for(const c of world.characters||[]){
    if(!isSameSceneCharacter(c,world)||String(c.id)===String(world.player?.character_id||'')||c.temporaryNpc&&c.temporaryNpc.status!=='active')continue;
    const button=node('button','scene-cast-chip');
    button.type='button';button.setAttribute('aria-controls','right-panel');
    button.dataset.castCharacterId=String(c.id);
    button.setAttribute('aria-expanded',String($('#workspace-layout').dataset.contextPlacement==='top' && String(state.selectedCharacterId)===String(c.id)));
    const name = c.fixed?.name || c.name || '临场人物';
    const age = String(c.fixed?.age ?? '').trim();
    const mbti = String(c.fixed?.mbti ?? '').trim().toUpperCase();
    const meta = /^[EI][NS][FT][JP]$/.test(mbti) ? mbti : (/^\d+$/.test(age) ? `${age}岁` : age);
    const header = node('span', 'scene-cast-heading');
    header.append(node('strong', 'scene-cast-name', name));
    if (meta) header.append(node('span', 'scene-cast-meta', meta));
    button.append(header);
    for (const [label, value] of [['行动', c.temporary?.behavior], ['表情', describeExpression(c.temporary)]]) {
      const detail = node('span', 'scene-cast-detail');
      detail.append(
        node('span', 'scene-cast-label', label),
        node('span', 'scene-cast-value', String(value ?? '').trim() || '—')
      );
      button.append(detail);
    }
    button.addEventListener('click',()=>{
      state.selectedCharacterId=c.id;
      setMobileContextOpen(true, { placement: mobileCharacterQuery.matches ? 'top' : 'side' });
      renderRightPanel('characters');
      const details=$('.roster-selected-scroll');
      if(details){details.tabIndex=-1;details.focus({preventScroll:true});}
    });
    row.append(button);
  }
  row.scrollLeft=offset;
}

const ferry=$('#transfer-dialog');
const ferrySource=$('#transfer-source'),ferryApply=$('#transfer-apply'),ferryList=$('#transfer-list'),ferryStatus=$('#transfer-status');
let ferryTarget=null, ferryVersion='', ferryRead=0;
function ferrySelection(){
  return [...ferryList.querySelectorAll('input:checked')].map(box=>({id:box.value,name:box.closest('article').querySelector('input[type=text]').value.trim()}));
}
function updateFerry(){
  const rows=ferrySelection();
  const names=new Set(ferryTarget.state.world.characters.map(c=>String(c.fixed?.name||c.name||'').trim().normalize('NFC').toLowerCase()));
  let invalid=false;
  for(const row of rows){
    const key=row.name.normalize('NFC').toLowerCase();
    if(!key||names.has(key))invalid=true;
    names.add(key);
  }
  ferryApply.disabled=!rows.length||invalid;
  ferryStatus.textContent=invalid?'同名或空名，请改一下新档中的名字。':('已选 '+rows.length+' 人');
}
async function readFerryCast(){
  const ticket=++ferryRead;
  ferryList.replaceChildren();ferryApply.disabled=true;ferryVersion='';
  if(!ferrySource.value){ferryStatus.textContent='请选择来源存档';return;}
  ferryStatus.textContent='正在读取名册…';
  try{
    const result=await request('/api/v1/stories/'+encodeURIComponent(ferrySource.value)+'/character-transfer');
    if(ticket!==ferryRead||!ferry.open)return;
    ferryVersion=result.source_revision_id;
    for(const c of result.characters){
      const card=node('article',''),label=node('label','');
      const check=node('input','');check.type='checkbox';check.value=c.id;
      const detail=node('span','');
      detail.append(node('strong','',c.name),node('small','muted',[c.kind,c.role,c.memory_count+' 条记忆',c.possibility_count+' 个可能性'].filter(Boolean).join(' · ')));
      label.append(check,detail);
      const rename=node('input','');rename.type='text';rename.maxLength=120;rename.value=c.name;
      rename.setAttribute('aria-label',c.name+'在新档中的名字');rename.hidden=true;
      check.onchange=()=>{rename.hidden=!check.checked;updateFerry();};
      rename.oninput=updateFerry;
      card.append(label,rename);ferryList.append(card);
    }
    ferryStatus.textContent=result.characters.length?'请选择角色，可修改新档中的名字。':'该存档暂无可引渡角色。';
  }catch(error){if(ticket===ferryRead)ferryStatus.textContent=error.message;}
}
ferrySource.onchange=readFerryCast;
$('#transfer-close').onclick=()=>ferry.close();
ferry.onclose=()=>{ferryRead++;ferryTarget=null;};
$('#transfer-open').onclick=async()=>{
  if(!state.story)return;
  ferryTarget=state.story;
  const ticket=++ferryRead;
  $('#transfer-destination').textContent='引渡至「'+(ferryTarget.state.world.title||'当前存档')+'」';
  ferryApply.disabled=true;ferrySource.disabled=true;ferryList.replaceChildren();
  ferrySource.replaceChildren(new Option('选择来源存档',''));
  ferryStatus.textContent='正在读取存档…';ferry.showModal();
  try{
    const stories=await request('/api/v1/stories?summary=1');
    if(ticket!==ferryRead||!ferry.open)return;
    for(const item of stories){
      if(item.id===ferryTarget.id)continue;
      const title=[item.state.world.title||'未命名',item.state.cursor.chapter_title,new Date(item.updated_at).toLocaleString('zh-CN'),item.id.slice(0,6)].filter(Boolean).join(' · ');
      ferrySource.add(new Option(title,item.id));
    }
    ferrySource.disabled=ferrySource.options.length<2;
    ferryStatus.textContent=ferrySource.disabled?'还没有其他存档。':'请选择来源存档';
  }catch(error){if(ticket===ferryRead)ferryStatus.textContent=error.message;}
};
ferryApply.onclick=async()=>{
  const target=ferryTarget,characters=ferrySelection();
  if(!target||!characters.length||ferryApply.disabled)return;
  if(state.story?.current_revision_id!==target.current_revision_id){ferryStatus.textContent='目标存档已变化，请重新打开引渡。';return;}
  const ticket=++ferryRead;
  ferryStatus.textContent='正在引渡…';
  for(const el of ferry.querySelectorAll('button,input,select'))el.disabled=true;
  try{
    const result=await request('/api/v1/stories/'+encodeURIComponent(target.id)+'/character-transfer',{method:'POST',body:{
      source_id:ferrySource.value,source_revision_id:ferryVersion,target_revision_id:target.current_revision_id,characters
    }});
    if(state.story?.id===target.id && state.story.revision<=result.story.revision){
      state.story=result.story;state.selectedCharacterId=result.imported[0].id;renderStory();
    }
    if(ticket===ferryRead)ferry.close();
    showToast('已引渡 '+result.imported.length+' 名角色，已从来源存档移出。');
    void loadStories().catch(()=>{});
  }catch(error){if(ticket===ferryRead)ferryStatus.textContent=error.message;}
  finally{for(const el of ferry.querySelectorAll('button,input,select'))el.disabled=false;}
};

function renderCharacterRoster(content, {showMemories = false} = {}) {
  if(!state.story)return;
  const rosterStory=state.story;
  const original=state.story.state.world;
  const world={...original,characters:original.characters.filter(c=>!c.temporaryNpc||c.temporaryNpc.pinned||(c.temporaryNpc.status==='active'&&isSameSceneCharacter(c,original)))};
  if(!world.characters.some((item)=>String(item.id)===String(state.selectedCharacterId)))state.selectedCharacterId=world.characters.find((item)=>sameScene(item.location||item.temporary?.location,world.location,world.useSceneIds!==false,world.locationRegistry))?.id||world.characters[0]?.id||'';
  const guarded=(callback)=>(...args)=>Promise.resolve(callback(...args)).catch((error)=>showToast(error.message,'error'));
  renderRoleplayRoster(content,{world,relationshipChanges:state.story.last_relationship_changes,selectedId:state.selectedCharacterId,
    ...(showMemories ? {readMemories: character=>characterAtCurrentSource(character)?.variable?.memories} : {}),
    onPinNpc:guarded(toggleNpcPin),
    onSelect:(id)=>{state.selectedCharacterId=id;renderRightPanel('characters');},
    onEdit:(character)=>openCharacterCardEditor(character),
    onFollow:guarded((id,followed)=>saveCharacterPreferences(id,{followed})),
    onRemove:(character,button)=>deleteRosterMember(rosterStory,character,button),
    onPatterns:guarded((id,context_patterns)=>saveCharacterPreferences(id,{context_patterns})),
    onRefreshInterval:guarded((refresh_interval)=>saveCharacterPreferences(null,{refresh_interval})),
    onBind:guarded((id)=>bindPlayerCharacter(id)),
    onPrepare:guarded((id)=>prepareStoryCharacters(id?[id]:[])),
    onMoveToCurrentScene:guarded(async(character)=>{
      const name = character?.fixed?.name || character?.name || character?.id || '该角色';
      state.story = await request(`/api/v1/stories/${encodeURIComponent(state.story.id)}/edits`, {
        method: 'POST',
        body: {
          base_revision: state.story.revision,
          target: 'character',
          character_id: character.id,
          patch: { location: state.story.state.world.location, present: true, sceneParticipation: { mode: 'local' } }
        }
      });
      state.selectedCharacterId = character.id;
      renderStory();
      renderRightPanel('characters');
      showToast(`已将「${name}」移动到当前场景。`);
    }),
    onGoToCharacterScene:guarded(async(character)=>{
      const name = character?.fixed?.name || character?.name || character?.id || '该角色';
      const loc = character.location || character.temporary?.location;
      if (!loc) throw new Error('该角色未设定具体位置。');
      state.story = await request(`/api/v1/stories/${encodeURIComponent(state.story.id)}/edits`, {
        method: 'POST',
        body: {
          base_revision: state.story.revision,
          target: 'world',
          patch: { location: loc }
        }
      });
      state.selectedCharacterId = character.id;
      renderStory();
      renderRightPanel('characters');
      showToast(`已前往「${name}」所在的场景。`);
    })
  });
}

async function saveCharacterPreferences(characterId,patch){
  state.story=await request(`/api/v1/stories/${encodeURIComponent(state.story.id)}/edits`,{method:'POST',body:{base_revision:state.story.revision,target:'character_preferences',...(characterId?{character_id:characterId}:{}),patch}});
  renderStory();
}

const preparingStories = new Set();
function syncCharacterPreparation() {
  const id=state.story?.id;
  const send=$('#send-story-action');
  const status=$('#character-runtime-status');
  if (send.dataset.preparing && !preparingStories.has(id)) {
    send.disabled=false;
    delete send.dataset.preparing;
  }
  if (status.dataset.storyId!==id) status.textContent='';
  if (!id || !preparingStories.has(id)) return;
  send.disabled=true;
  send.dataset.preparing=id;
  status.dataset.storyId=id;
  status.textContent='正在补充角色资料，可以继续输入…';
}

async function prepareStoryCharacters(characterIds=[], {force=false,resumeOnly=false}={}) {
  const story=state.story;
  if (!story || preparingStories.has(story.id)) return;
  const storyId=story.id;
  const storageKey='cs-character-preparation:'+storyId;
  const savedJobId=localStorage.getItem(storageKey);
  if (resumeOnly && !savedJobId) return;
  if ($('#send-story-action').disabled && !resumeOnly) return showToast('本轮结束后可以补充资料。');
  preparingStories.add(storyId);
  syncCharacterPreparation();
  let jobId=savedJobId;
  const finish=(message,failed=false,keepJob=false)=>{
    if (!keepJob && jobId && localStorage.getItem(storageKey)===jobId) localStorage.removeItem(storageKey);
    preparingStories.delete(storyId);
    if (state.story?.id!==storyId) return;
    syncCharacterPreparation();
    const status=$('#character-runtime-status');
    status.textContent=failed?'':message;
    if (failed && state.activeView==='story') showToast(message,'error');
    if (!failed) setTimeout(()=>{
      if (status.dataset.storyId===storyId && status.textContent===message) status.textContent='';
    },3200);
  };
  const done=async()=>{
    if (state.story?.id===storyId) {
      const refreshed=await request('/api/v1/stories/'+encodeURIComponent(storyId)+'?summary=1');
      if (state.story?.id===storyId && refreshed.revision>=state.story.revision) {
        state.story=refreshed;
        renderStory();
      }
    }
    finish('角色资料已保存');
  };
  const failed=error=>finish(error.message || '资料未补齐，稍后可以继续补充。',true);
  try {
    if (jobId) {
      const prior=await request('/api/v1/jobs/'+encodeURIComponent(jobId)).catch(error=>{
        if (error.status!==404) throw error;
        return null;
      });
      if (prior?.status==='ready') return await done();
      if (!['queued','running','validating'].includes(prior?.status)) {
        if (resumeOnly) return finish(prior?.error?.message || '上次补充已结束。',Boolean(prior?.error));
        localStorage.removeItem(storageKey);
        jobId=null;
      }
    }
    if (!jobId) {
      if (resumeOnly) return finish('');
      const queued=await request('/api/v1/stories/'+encodeURIComponent(storyId)+'/prepare-characters',{
        method:'POST',body:{base_revision:story.revision,character_ids:characterIds,force,request_id:crypto.randomUUID()}
      });
      if (!queued.job_id) return finish('当前资料已齐全');
      jobId=queued.job_id;
      localStorage.setItem(storageKey,jobId);
    }
    watchGenerationJob(jobId,{observerKey:'character-runtime:'+storyId,onReady:done,onError:failed,
      onTimeout:error=>finish(error.message,true,true),refreshLibrary:false});
  } catch (error) {
    finish(error.message,true,true);
  }
}

async function patchCharacter(character, patch, message) {
  if (!state.story || !character?.id) return;
  try {
    state.story = await request(`/api/v1/stories/${encodeURIComponent(state.story.id)}/edits`, { method: 'POST', body: {
      base_revision: state.story.revision,
      target: 'character',
      character_id: character.id,
      patch
    } });
    renderStory();
    renderRightPanel('characters');
    await loadStories();
    if (message) showToast(message);
  } catch (error) {
    if (error.status === 409) await openStory(state.story.id).catch(() => {});
    throw error;
  }
}

async function bindPlayerCharacter(characterId) {
  if (!state.story) return;
  const nextId = characterId == null || characterId === '' ? null : String(characterId);
  state.story = await request(`/api/v1/stories/${encodeURIComponent(state.story.id)}/edits`, { method: 'POST', body: { base_revision: state.story.revision, target: 'player_binding', patch: { character_id: nextId } } });
  renderStory(); renderRightPanel('characters'); await loadStories().catch(() => {});
  showToast(nextId ? '玩家身份已绑定到该角色。' : '已解绑，恢复独立玩家身份。');
}

async function dismissTemporaryCharacter(character) {
  state.story = await request(`/api/v1/stories/${encodeURIComponent(state.story.id)}/edits`, { method: 'POST', body: { base_revision: state.story.revision, target: 'temporary_npc', character_id: character.id, patch: { op: 'dismiss' } } });
  renderStory(); renderRightPanel('characters'); await loadStories().catch(() => {}); showToast('临时 NPC 已退场。');
}

function renderChapterList(content, assistantMode) {
  if (assistantMode) {
    content.append(node('p', 'muted tiny', '章节目录和书签从阅读器工具栏弹窗打开；本栏持续显示整章原文。'));
    return;
  }
  if (!state.chapters.length) { content.append(node('p', 'muted tiny', '选择作品后显示章节目录。')); return; }
  const selectedIndex = state.story && state.activeView === 'story'
    ? Number(state.story.state.cursor.chapter_index)
    : Number(state.chapter?.chapter_index ?? state.chapters[0].chapter_index);

  const toolbar = node('div', 'chapter-picker-toolbar');
  const search = document.createElement('input');
  search.type = 'search';
  search.className = 'chapter-picker-search-input';
  search.placeholder = '快速搜索章节…';
  search.setAttribute('aria-label', '章节搜索');

  const batchSelect = document.createElement('select');
  batchSelect.className = 'chapter-picker-batch-select';
  batchSelect.setAttribute('aria-label', '章节分段');

  const totalChapters = state.chapters.length;
  const batchSize = 100;
  const optAll = document.createElement('option');
  optAll.value = 'all';
  optAll.textContent = `全部 (${totalChapters} 章)`;
  batchSelect.append(optAll);

  let defaultBatchVal = 'all';
  if (totalChapters > 0) {
    const batchCount = Math.ceil(totalChapters / batchSize);
    for (let i = 0; i < batchCount; i++) {
      const startIdx = i * batchSize + 1;
      const endIdx = Math.min((i + 1) * batchSize, totalChapters);
      const opt = document.createElement('option');
      opt.value = `${startIdx}-${endIdx}`;
      opt.textContent = `第 ${startIdx} - ${endIdx} 章`;
      const currentOrdinal = selectedIndex + 1;
      if (currentOrdinal >= startIdx && currentOrdinal <= endIdx) {
        defaultBatchVal = opt.value;
      }
      batchSelect.append(opt);
    }
  }
  if (totalChapters > 100 && defaultBatchVal !== 'all') {
    batchSelect.value = defaultBatchVal;
  }

  toolbar.append(search, batchSelect);
  content.append(toolbar);

  const list = node('div', 'chapter-directory');
  list.setAttribute('aria-label', '章节目录');
  content.append(list);

  const updateList = () => {
    list.replaceChildren();
    const query = search.value.trim().toLocaleLowerCase();
    let batchRange = null;
    if (batchSelect.value && batchSelect.value !== 'all') {
      const [s, e] = batchSelect.value.split('-').map(Number);
      batchRange = { start: s, end: e };
    }
    const filtered = state.chapters.filter((ch) => {
      const ord = chapterOrdinal(ch);
      if (batchRange && (ord < batchRange.start || ord > batchRange.end)) return false;
      return !query || String(ord).includes(query) || chapterDisplayName(ch).toLocaleLowerCase().includes(query);
    });
    for (const chapter of filtered.slice(0, 300)) {
      const selected = chapter.chapter_index === selectedIndex;
      const row = node('button', `chapter-link chapter-directory-item${selected ? ' active' : ''}`);
      row.append(node('span', '', chapterDisplayName(chapter)));
      row.type = 'button';
      row.setAttribute('aria-current', selected ? 'true' : 'false');
      row.addEventListener('click', () => {
        if (state.story && state.activeView === 'story') openStoryChapterPicker(chapter.chapter_index);
        else openChapter(chapter.chapter_index).then(() => showView('reader')).catch((error) => showToast(error.message, 'error'));
      });
      list.append(row);
    }
    if (!filtered.length) list.append(node('p', 'muted tiny', '没有匹配章节。'));
  };

  search.addEventListener('input', updateList);
  batchSelect.addEventListener('change', updateList);
  updateList();
}

function renderSideReader(content, chapterIndex, assistantMode) {
  const chapter = state.chapters.find((item) => item.chapter_index === chapterIndex);
  if (!chapter) return;
  const reader = node('section', `side-reader${assistantMode ? ' assistant-reader' : ''}`);
  reader.setAttribute('aria-label', '章节阅读器');
  const heading = node('div', 'side-reader-heading');
  heading.append(node('div', '', chapterDisplayName(chapter)), node('h3', '', chapter.title));
  const tools = node('div', 'side-reader-tools');
  const prev = node('button', 'quiet-button compact', '上一章');
  prev.type = 'button'; prev.disabled = !state.chapters.some((item) => item.chapter_index === chapter.chapter_index - 1);
  prev.addEventListener('click', () => selectSideChapter(chapter.chapter_index - 1));
  const next = node('button', 'quiet-button compact', '下一章');
  next.type = 'button'; next.disabled = !state.chapters.some((item) => item.chapter_index === chapter.chapter_index + 1);
  next.addEventListener('click', () => selectSideChapter(chapter.chapter_index + 1));
  tools.append(prev, next);
  const bookmark = node('button', 'quiet-button compact', '☆ 书签');
  bookmark.type = 'button';
  documentBookmarks().then((items) => {
    if (items.some((item) => Number(item.chapter_index) === chapter.chapter_index)) bookmark.textContent = '★ 已书签';
  }).catch(() => {});
  bookmark.addEventListener('click', async () => {
    try {
      const items = await documentBookmarks();
      const current = items.find((item) => Number(item.chapter_index) === chapter.chapter_index);
      if (current) await request(`/api/v1/bookmarks?id=${encodeURIComponent(current.id)}`, { method: 'DELETE' });
      else await request('/api/v1/bookmarks', { method: 'POST', body: { workspace_id: state.workspaceId, document_id: state.document.id, source_revision:chapter.source_revision,chapter_index: chapter.chapter_index, title: chapter.title } });
      bookmark.textContent = current ? '☆ 书签' : '★ 已书签';
      if (state.rightTab === 'bookmarks') renderRightPanel('bookmarks');
    } catch (error) { showToast(error.message, 'error'); }
  });
  tools.append(bookmark);
  if (state.story && !assistantMode) {
    const jump = node('button', 'secondary-button compact', chapter.chapter_index === state.story.state.cursor.chapter_index ? '当前扮演位置' : '扮演跳转到本章');
    jump.type = 'button'; jump.disabled = chapter.chapter_index === state.story.state.cursor.chapter_index;
    jump.addEventListener('click', async () => {
      const confirmed = await askConfirm(`将故事跳转到“${chapterDisplayName(chapter)}”？`, '跳转会使用当前存档状态，只移动原文位置；不会恢复该章节的旧状态或生成过渡。', '确认跳转');
      if (!confirmed) return;
      try {
        state.story = await request(`/api/v1/stories/${encodeURIComponent(state.story.id)}/navigation`, { method: 'POST', body: { action: 'jump', chapter_index: chapter.chapter_index, base_revision: state.story.revision } });
        renderStory(); await loadStories(); showToast('故事位置已更新。');
      } catch (error) { setError($('#story-error'), error.message); }
    });
    tools.append(jump);
  }
  reader.append(heading, tools);
  const text = node('article', 'side-reader-text');
  const loading = state.sideChapterIndex !== chapter.chapter_index || !state.sideChapterLoaded;
  text.textContent = loading ? '正在加载本章原文…' : state.sideChapterText;
  text.setAttribute('tabindex', '0');
  reader.append(text);
  if (!loading && state.sideChapterEnd < state.sideChapterLength) {
    const loadMore = node('button', 'quiet-button compact side-reader-more', '继续读取本章');
    loadMore.type = 'button';
    loadMore.addEventListener('click', () => loadSideChapter(chapter.chapter_index, state.sideChapterEnd).catch((error) => showToast(error.message, 'error')));
    reader.append(loadMore);
  }
  if (!assistantMode && state.story) {
    content.append(reader);
    content.append($('#chapter-end-panel'), $('#story-prefetch-panel'), $('#story-jump-panel'), $('#story-checkpoint-panel'));
  } else content.append(reader);
  if (loading) loadSideChapter(chapter.chapter_index).catch((error) => showToast(error.message, 'error'));
}

function selectSideChapter(index) {
  state.sideChapterIndex = index;
  state.sideChapterText = '';
  state.sideChapterEnd = 0;
  state.sideChapterLoaded = false;
  renderRightPanel('chapters');
}

async function loadSideChapter(index, start = 0) {
  const chapter = state.chapters.find((item) => item.chapter_index === Number(index));
  if (!chapter) return;
  const requestId = ++state.sideChapterRequest;
  if (start === 0) {
    state.sideChapterIndex = chapter.chapter_index;
    state.sideChapterText = '';
    state.sideChapterEnd = 0;
    state.sideChapterLength = Number(chapter.codepoint_length) || 0;
    state.sideChapterLoaded = false;
  }
  const result = await request(`/api/v1/chapters/${encodeURIComponent(chapter.id)}/text?start=${Math.max(0, Number(start) || 0)}`);
  if (requestId !== state.sideChapterRequest || state.sideChapterIndex !== chapter.chapter_index) return;
  state.sideChapterText = start ? `${state.sideChapterText}${result.text}` : result.text;
  state.sideChapterEnd = result.end;
  state.sideChapterLength = result.codepoint_length ?? state.sideChapterLength;
  state.sideChapterLoaded = true;
  renderRightPanel('chapters');
}

function setStoryReaderError(error) {
  setError($('#story-reader-error'), error?.message || '章节读取失败。');
  setHidden($('#story-reader-retry'), false);
  $('#story-reader-progress').textContent = '读取未完成；原文没有推进故事位置。';
}

function storyReaderChapter() {
  return state.chapters.find((item) => Number(item.chapter_index) === Number(state.storyReaderIndex)) || null;
}

async function openStoryReader({ index, follow = false } = {}) {
  if (!state.story || !state.document) return;
  try { if (!await ensureStoryChapterDirectory()) return; }
  catch (error) { showToast(`加载章节目录失败，请重试。 ${error.message}`, 'error'); return; }
  const targetIndex = Number.isSafeInteger(Number(index)) ? Number(index) : Number(state.story.state.cursor.chapter_index);
  if (!state.chapters.some((item) => item.chapter_index === targetIndex)) return;
  state.storyPane = state.storyMode === 'assistant' ? 'assistant' : 'reader';
  state.storyReaderFollowsStory = Boolean(follow);
  $('#story-reader-follow').setAttribute('aria-pressed', String(state.storyReaderFollowsStory));
  $('#story-reader-follow').textContent = state.storyReaderFollowsStory ? '跟随扮演位置' : '手动阅读';
  const changed = state.storyReaderIndex !== targetIndex;
  state.storyReaderIndex = targetIndex;
  if (changed) {
    state.storyReaderLastFollowOffset = -1;
    state.storyReaderText = '';
    state.storyReaderEnd = 0;
    state.storyReaderLength = 0;
    state.storyReaderLoaded = false;
  }
  renderStory();
  if (state.storyMode === 'assistant') $('#right-panel-content').scrollTop = 0;
  if (!state.storyReaderLoaded) await loadStoryReaderChapter(targetIndex);
  else renderStoryReader();
  refreshStoryReaderBookmarkButton().catch(() => {});
  if (state.storyReaderFollowsStory) await followReaderToStoryCursor();
}

async function loadStoryReaderChapter(index, start = 0) {
  const chapter = state.chapters.find((item) => Number(item.chapter_index) === Number(index));
  if (!chapter) return;
  const requestId = ++state.storyReaderRequest;
  if (start === 0) {
    state.storyReaderIndex = chapter.chapter_index;
    state.storyReaderText = '';
    state.storyReaderEnd = 0;
    state.storyReaderLength = Number(chapter.codepoint_length) || 0;
    state.storyReaderLoaded = false;
    setError($('#story-reader-error'), '');
    setHidden($('#story-reader-retry'), true);
  }
  renderStoryReader();
  try {
    const result = await request(`/api/v1/chapters/${encodeURIComponent(chapter.id)}/text?start=${Math.max(0, Number(start) || 0)}`);
    if (requestId !== state.storyReaderRequest || state.storyReaderIndex !== chapter.chapter_index) return;
    state.storyReaderText = start ? `${state.storyReaderText}${result.text}` : result.text;
    state.storyReaderEnd = result.end;
    state.storyReaderLength = result.codepoint_length ?? state.storyReaderLength;
    state.storyReaderLoaded = true;
    renderStoryReader();
  } catch (error) {
    if (requestId === state.storyReaderRequest) { setStoryReaderError(error); renderStoryReader(); }
    throw error;
  }
}

function renderStoryReader() {
  const panel = $('#story-reader-panel');
  if (!panel || panel.classList.contains('hidden')) return;
  const chapter = storyReaderChapter();
  if (!chapter) return;
  $('#story-reader-heading').textContent = chapterDisplayName(chapter);
  const cursor = state.story?.state?.cursor;
  const follows = state.storyReaderFollowsStory && Number(cursor?.chapter_index) === chapter.chapter_index;
  $('#story-reader-meta').textContent = `${state.storyReaderFollowsStory ? (follows ? `跟随扮演进度 · 原文码点 ${cursor?.next_offset ?? 0}` : '等待扮演位置进入本章') : '手动阅读'} · ${state.storyReaderLength || chapter.codepoint_length || 0} 码点`;
  const content = $('#story-reader-content');
  const failed = !state.storyReaderLoaded && !$('#story-reader-error').classList.contains('hidden');
  if (state.storyReaderLoaded) renderNovelText(content, state.storyReaderText);
  else content.textContent = failed ? '本章读取失败，请重试。' : '正在读取本章原文…';
  if (!failed) $('#story-reader-progress').textContent = state.storyReaderLoaded ? `已读取 ${state.storyReaderEnd} / ${state.storyReaderLength} 码点` : `正在连接${serviceLabel}原文库…`;
  setHidden($('#story-reader-more'), !state.storyReaderLoaded || state.storyReaderEnd >= state.storyReaderLength);
  $('#story-reader-more').disabled = !state.storyReaderLoaded;
  const chapterIndex = chapter.chapter_index;
  $('#story-reader-prev').disabled = !state.chapters.some((item) => item.chapter_index === chapterIndex - 1);
  $('#story-reader-next').disabled = !state.chapters.some((item) => item.chapter_index === chapterIndex + 1);
  $('#story-reader-follow').setAttribute('aria-pressed', String(state.storyReaderFollowsStory));
  $('#story-reader-follow').textContent = state.storyReaderFollowsStory ? '跟随扮演位置' : '手动阅读';
}

async function followReaderToStoryCursor() {
  if (state.storyReaderFollowInFlight || !state.storyReaderLoaded) return;
  const cursor = state.story?.state?.cursor;
  if (!state.storyReaderFollowsStory || !cursor || Number(cursor.chapter_index) !== Number(state.storyReaderIndex)) return;
  const target = Math.max(0, Number(cursor.next_offset) || 0);
  if (state.storyReaderLastFollowOffset === target) return;
  state.storyReaderFollowInFlight = true;
  try {
    while (state.storyReaderEnd <= target && state.storyReaderEnd < state.storyReaderLength) {
      const previousEnd = state.storyReaderEnd;
      await loadStoryReaderChapter(state.storyReaderIndex, previousEnd);
      if (state.storyReaderEnd <= previousEnd) throw new Error('原文分页没有向前推进，请重试。');
    }
    const article = $('#story-reader-content');
    if (target > 0) locateNovelText(article, target, .35);
    else article.scrollTop = 0;
    state.storyReaderLastFollowOffset = target;
  } finally {
    state.storyReaderFollowInFlight = false;
  }
}

async function openStoryChapterPicker(index) {
  if (!state.story) return;
  try { if (!await ensureStoryChapterDirectory()) return; }
  catch (error) { showToast(`加载章节目录失败，请重试。 ${error.message}`, 'error'); return; }
  const preferred = Number.isInteger(Number(index)) ? Number(index) : Number(state.story.state.cursor.chapter_index);
  state.selectedChapterDialogIndex = state.chapters.some((chapter) => chapter.chapter_index === preferred) ? preferred : (state.chapters[0]?.chapter_index ?? null);
  $('#story-chapter-dialog').dataset.mode = state.storyMode === 'assistant' ? 'reader' : 'roleplay';
  renderStoryChapterPickerList();
  if (state.storyMode !== 'assistant') renderStoryChapterPickerDetail();
  $('#story-chapter-dialog').showModal();
}

function renderStoryChapterPickerList() {
  const list = $('#story-chapter-picker-list');
  if (!list) return;
  list.replaceChildren();

  const totalChapters = state.chapters.length;
  let batchSelect = $('#story-chapter-picker-batch');
  if (!batchSelect) {
    batchSelect = document.createElement('select');
    batchSelect.id = 'story-chapter-picker-batch';
    batchSelect.className = 'chapter-picker-batch-select';
    const optAll = document.createElement('option');
    optAll.value = 'all';
    optAll.textContent = `全部 / 搜索 (${totalChapters} 章)`;
    batchSelect.append(optAll);
    const batchSize = 100;
    const batchCount = Math.ceil(totalChapters / batchSize);
    for (let i = 0; i < batchCount; i++) {
      const startIdx = i * batchSize + 1;
      const endIdx = Math.min((i + 1) * batchSize, totalChapters);
      const opt = document.createElement('option');
      opt.value = `${startIdx}-${endIdx}`;
      opt.textContent = `第 ${startIdx} - ${endIdx} 章`;
      batchSelect.append(opt);
    }
    const searchLabel = $('#story-chapter-dialog .chapter-picker-search');
    if (searchLabel) searchLabel.after(batchSelect);
    batchSelect.addEventListener('change', () => renderStoryChapterPickerList());
  }

  const query = $('#chapter-picker-search').value.trim().toLocaleLowerCase();
  let batchRange = null;
  if (batchSelect.value && batchSelect.value !== 'all') {
    const [s, e] = batchSelect.value.split('-').map(Number);
    batchRange = { start: s, end: e };
  }
  const chapters = state.chapters.filter((chapter) => {
    const ord = chapterOrdinal(chapter);
    if (batchRange && (ord < batchRange.start || ord > batchRange.end)) return false;
    return !query || String(ord).includes(query) || chapterDisplayName(chapter).toLocaleLowerCase().includes(query);
  });
  for (const chapter of chapters.slice(0, 300)) {
    const button = node('button', `chapter-picker-row${chapter.chapter_index === state.selectedChapterDialogIndex ? ' selected' : ''}`);
    button.type = 'button';
    button.append(node('strong', '', chapterDisplayName(chapter)));
    if (chapter.chapter_index === Number(state.story?.state.cursor.chapter_index)) button.append(node('span', 'muted tiny', '扮演当前位置'));
    button.addEventListener('click', () => {
      state.selectedChapterDialogIndex = chapter.chapter_index;
      if (state.storyMode === 'assistant') {
        $('#story-chapter-dialog').close();
        openStoryReader({ index: chapter.chapter_index, follow: false }).catch((error) => setStoryReaderError(error));
        return;
      }
      renderStoryChapterPickerList();
      renderStoryChapterPickerDetail();
    });
    list.append(button);
  }
  if (!chapters.length) list.append(node('p', 'muted tiny', '没有匹配的章节。'));
}

function appendChapterSegments(container,data){
  const story=state.story;
  renderChapterSegments({container,data,story,request,
    onStory:async(saved)=>{if(state.story?.id!==story?.id)return;state.story=saved;renderStory();await loadStories();},
    onLocate:(segment)=>{const ref=segment.source_ref;appendSegmentCitation(ref);},
    onError:(error)=>showToast(error.message,'error')});
}
function appendSegmentCitation(ref){
  const dialog=node('dialog','card-editor');
  dialog.append(node('h3','',`原文 · 第 ${ref.line_start}–${ref.line_end} 行`));
  const content=node('blockquote','','正在读取固定版本原文…');
  const close=node('button','secondary-button','关闭');close.type='button';close.onclick=()=>{dialog.close();dialog.remove();};
  dialog.append(content,close);document.body.append(dialog);dialog.showModal();
  request(`/api/v1/chapters/${encodeURIComponent(ref.chapter_id)}/text?start=${ref.start}&end=${ref.end}`).then((result)=>{content.textContent=Array.from(result.text).slice(0,ref.end-ref.start).join('');}).catch((error)=>{content.textContent=error.message;});
}

function renderStoryChapterPickerDetail() {
  const panel = $('#story-chapter-picker-detail');
  const chapter = state.chapters.find((item) => item.chapter_index === state.selectedChapterDialogIndex);
  if (!chapter) { panel.replaceChildren(node('p', 'muted', '选择要跳转或生成角色的章节。')); return; }
  panel.replaceChildren(node('h3', '', chapterDisplayName(chapter)));
  panel.append(node('p','muted tiny', (chapter.codepoint_length || 0).toLocaleString() + ' 字' + (chapter.chapter_index === Number(state.story?.state.cursor.chapter_index) ? ' · 当前章节' : '')));
  const actions = node('div', 'chapter-picker-actions');
  const generate = node('button', 'secondary-button', '从本章生成角色');
  generate.type = 'button'; generate.onclick = () => {
    $('#story-chapter-dialog').close();
    openStoryToolDialog('character-generation-dialog', [chapter.chapter_index]);
  };
  const jump = node('button', 'primary-button', '跳转到本章');
  jump.type = 'button'; jump.disabled = chapter.chapter_index === Number(state.story?.state.cursor.chapter_index);
  jump.addEventListener('click', () => jumpStoryToChapter(chapter.chapter_index));
  actions.append(jump, generate);
  panel.append(actions);
  appendStoryTimeControls(panel, chapter);
  // Keep existing segment navigation editable without fetching or regenerating an overview.
  const prior = state.artifacts?.find(a => a.logical_key === 'chapter:' + chapter.id)?.data;
  if (prior?.chapter_segments?.length && prior.source?.document_revision === state.story?.state.source_binding.document_revision) {
    appendChapterSegments(panel,{chapter:prior.chapter,chapter_segments:prior.chapter_segments});
  }
}

function appendStoryTimeControls(panel, chapter) {
  panel.dataset.chapterIndex = String(chapter.chapter_index);
  panel.querySelector('.story-time-controls')?.remove();
  const section = node('section', 'story-time-controls');
  section.append(node('h4', '', '故事时间'));
  section.append(node('p', 'muted tiny', '改错时间可点「撤回修改」。要长期保留某一刻，可用「存档点」。'));
  const timeForm = node('div', 'story-time-form');
  const timeLabel = node('label', '', '当前故事时间');
  const timeInput = document.createElement('input');
  timeInput.type = 'text'; timeInput.maxLength = 120; timeInput.value = String(state.story.state.world?.time || ''); timeInput.placeholder = '例如：第 2 天，07:30';
  timeLabel.append(timeInput);
  const elapsedLabel = node('label', '', '从故事起点累计分钟');
  const elapsedInput = document.createElement('input');
  elapsedInput.type = 'number'; elapsedInput.min = '0'; elapsedInput.max = '1000000000'; elapsedInput.step = '1'; elapsedInput.value = String(Math.max(0, Number(state.story.state.world?.elapsed_minutes) || 0));
  elapsedLabel.append(elapsedInput);
  const saveTime = node('button', 'secondary-button compact', '保存故事时间');
  saveTime.type = 'button';
  saveTime.addEventListener('click', async () => {
    saveTime.disabled = true;
    try {
      state.story = await request(`/api/v1/stories/${encodeURIComponent(state.story.id)}/edits`, { method: 'POST', body: {
        base_revision: state.story.revision,
        target: 'world',
        patch: { time: timeInput.value.trim(), initialTime: String(state.story.state.world?.initialTime || timeInput.value.trim()), elapsed_minutes: Number(elapsedInput.value || 0) }
      } });
      renderStory(); await loadStories();
      showToast('故事时间已保存为新修订。');
      appendStoryTimeControls(panel, chapter);
    } catch (error) { showToast(error.message, 'error'); saveTime.disabled = false; }
  });
  timeForm.append(timeLabel, elapsedLabel, saveTime);
  section.append(timeForm);
  panel.append(section);
}

function storyMemoryCompressionScopes(story) {
  const world = story?.state?.world || {};
  const position = cursorPosition(storyMemoryCursor(story));
  const entriesFor = entries => eligibleEntries(entries, position);
  const textLength = (entries) => entries.reduce((total, entry) => {
    const value = typeof entry === 'string' ? entry : entry && (entry.text ?? entry.content ?? entry.summary);
    const text = typeof value === 'string' ? value : '';
    return total + Array.from(text).length;
  }, 0);
  const scopes = [];
  const worldEntries = entriesFor(world.memories);
  if (worldEntries.length) scopes.push({ key: 'world', entries: worldEntries, chars: textLength(worldEntries) });
  for (const character of Array.isArray(world.characters) ? world.characters : []) {
    if (!character?.id) continue;
    const entries = entriesFor(character.variable?.memories);
    if (entries.length) scopes.push({ key: `character:${character.id}`, entries, chars: textLength(entries) });
  }
  return scopes;
}

function memoryCompressionScopeLabel(key, story) {
  if (key === 'world') return '世界记忆';
  if (key.startsWith('character:')) {
    const id = key.slice('character:'.length);
    const character = (story?.state?.world?.characters || []).find((entry) => String(entry.id) === id);
    return `角色记忆 · ${character?.fixed?.name || character?.name || id}`;
  }
  return key;
}

function refreshStoryMemoryCompressionUI() {
  refreshAutoCompressUI();
  const story = state.story;
  const eligibility = $('#story-memory-compression-eligibility');
  if (!eligibility) return;
  eligibility.replaceChildren();
  if (!story) return;
  const world = story.state.world;
  const scopes = storyMemoryCompressionScopes(story);
  const worldCount = scopes.find(scope => scope.key === 'world')?.entries.length || 0;
  const personalCount = scopes.reduce((sum, scope) => sum + (scope.key === 'world' ? 0 : scope.entries.length), 0);
  const summaryScopes = scopes.filter(scope => world.memoryCompression?.scopes?.[scope.key]?.source_hash);
  const config = world.memoryConfig?.auto_compress || {};
  const refreshId = String(Number(eligibility.dataset.refreshId || 0) + 1);
  eligibility.dataset.refreshId = refreshId;
  const renderEligibility = (states = new Map()) => {
    eligibility.replaceChildren();
    if (!scopes.length) eligibility.append(node('p','muted tiny','还没有记忆。'));
    else eligibility.append(node('p','memory-source-counts muted tiny',
      '原始记录 · 世界记忆 ' + worldCount + ' 条 · 角色记忆 ' + personalCount + ' 条'));
    for (const scope of scopes) {
      const isWorld = scope.key === 'world';
      const settings = (isWorld ? config.world : config.personal ?? config.character) || {};
      const trigger = settings.trigger_chars || (isWorld ? 600 : 400);
      const target = settings.target_chars || (isWorld ? 250 : 150);
      const saved = world.memoryCompression?.scopes?.[scope.key];
      const check = states.get(scope.key);
      const info = diagnoseMemoryCompressionScope({entries:scope.entries,saved,check,config:settings});
      const used = info.tailChars + (info.coveredCount ? info.summaryChars : 0);
      const row = node('details','memory-usage-row');
      const line = node('summary','',memoryCompressionScopeLabel(scope.key,story)+' · '+(info.autoEnabled
        ? formatAutoMemoryTailThreshold(used,trigger,true)+' → '+target+' 字'
        : used+' 字 · 已暂停'));
      const items = info.coveredCount ? [...saved.summary,...scope.entries.slice(info.coveredCount)] : scope.entries;
      row.append(line,node('p','',items.map(item=>String(item.text ?? item.content ?? item.summary ?? item)).join('\n')));
      eligibility.append(row);
    }
  };
  if (!summaryScopes.length) {renderEligibility();return;}
  eligibility.textContent = '正在读取当前记忆…';
  {
    const canonicalJson = (value) => {
      const canonicalize = (item) => {
        if (item === null || typeof item === 'string' || typeof item === 'boolean') return item;
        if (typeof item === 'number') {
          if (!Number.isFinite(item)) throw new TypeError('记忆来源包含无效数字');
          return Object.is(item, -0) ? 0 : item;
        }
        if (Array.isArray(item)) return item.map(canonicalize);
        if (typeof item !== 'object') throw new TypeError('记忆来源不是有效 JSON');
        const result = {};
        for (const key of Object.keys(item).sort()) result[key] = canonicalize(item[key]);
        return result;
      };
      return JSON.stringify(canonicalize(value));
    };
    Promise.all(summaryScopes.map(async (scope) => {
      try {
        if (!crypto.subtle) throw new Error('当前浏览器不支持 Web Crypto');
        const saved = world.memoryCompression.scopes[scope.key];
        const sourceCount = Number(saved.source_count);
        if (!Number.isSafeInteger(sourceCount) || sourceCount <= 0 || sourceCount > scope.entries.length) return [scope.key, { prefixMatches: false, fullMatches: false }];
        const prefix = scope.entries.slice(0, sourceCount);
        const bytes = new TextEncoder().encode(canonicalJson(prefix));
        const digest = await crypto.subtle.digest('SHA-256', bytes);
        const fingerprint = Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
        const prefixMatches = saved.source_hash === fingerprint;
        return [scope.key, { prefixMatches, fullMatches: prefixMatches && sourceCount === scope.entries.length }];
      } catch {
        return [scope.key, null];
      }
    })).then((checks) => {
      if (eligibility.dataset.refreshId === refreshId && state.story === story) renderEligibility(new Map(checks));
    });
  }
}

function refreshAutoCompressUI() {
  const story = state.story;
  const config = story?.state?.world?.memoryConfig?.auto_compress || {};
  const worldCfg = config.world || {};
  const personalCfg = config.personal ?? config.character ?? {};

  const worldEnabled = $('#auto-compress-world-enabled');
  if (!worldEnabled) return;

  const worldTrigger = $('#auto-compress-world-trigger');
  const worldTarget = $('#auto-compress-world-target');
  const worldKeywords = $('#auto-compress-world-keywords');
  const worldPrompt = $('#auto-compress-world-prompt');

  const personalEnabled = $('#auto-compress-personal-enabled');
  const personalTrigger = $('#auto-compress-personal-trigger');
  const personalTarget = $('#auto-compress-personal-target');
  const personalKeywords = $('#auto-compress-personal-keywords');
  const personalPrompt = $('#auto-compress-personal-prompt');

  worldEnabled.checked = worldCfg.enabled ?? true;
  if (document.activeElement !== worldTrigger) worldTrigger.value = worldCfg.trigger_chars ?? 600;
  if (document.activeElement !== worldTarget) worldTarget.value = worldCfg.target_chars ?? 250;
  if (document.activeElement !== worldKeywords) {
    worldKeywords.value = Array.isArray(worldCfg.keywords) ? worldCfg.keywords.join('、') : (worldCfg.keywords || '');
  }
  if (document.activeElement !== worldPrompt) worldPrompt.value = worldCfg.prompt || '';

  personalEnabled.checked = personalCfg.enabled ?? true;
  if (document.activeElement !== personalTrigger) personalTrigger.value = personalCfg.trigger_chars ?? 400;
  if (document.activeElement !== personalTarget) personalTarget.value = personalCfg.target_chars ?? 150;
  if (document.activeElement !== personalKeywords) {
    personalKeywords.value = Array.isArray(personalCfg.keywords) ? personalCfg.keywords.join('、') : (personalCfg.keywords || '');
  }
  if (document.activeElement !== personalPrompt) personalPrompt.value = personalCfg.prompt || '';
}

$('#save-auto-compress-settings')?.addEventListener('click', async () => {
  if (!state.story) { showToast('当前未选择故事。', 'error'); return; }
  const statusEl = $('#auto-compress-status-msg');
  if (statusEl) statusEl.textContent = '正在保存…';

  const worldEnabled = $('#auto-compress-world-enabled')?.checked;
  const worldTrigger = Number($('#auto-compress-world-trigger')?.value || 600);
  const worldTarget = Number($('#auto-compress-world-target')?.value || 250);
  const worldKeywords = $('#auto-compress-world-keywords')?.value.trim() || '';
  const worldPrompt = $('#auto-compress-world-prompt')?.value.trim() || '';

  const personalEnabled = $('#auto-compress-personal-enabled')?.checked;
  const personalTrigger = Number($('#auto-compress-personal-trigger')?.value || 400);
  const personalTarget = Number($('#auto-compress-personal-target')?.value || 150);
  const personalKeywords = $('#auto-compress-personal-keywords')?.value.trim() || '';
  const personalPrompt = $('#auto-compress-personal-prompt')?.value.trim() || '';

  if (worldTrigger < 200 || worldTarget < 100 || worldTarget >= worldTrigger) {
    showToast('世界长期记忆压缩目标字数必须 >= 100 且严格小于触发字数（>= 200）。', 'error');
    if (statusEl) statusEl.textContent = '';
    return;
  }
  if (personalTrigger < 200 || personalTarget < 100 || personalTarget >= personalTrigger) {
    showToast('个人记忆压缩目标字数必须 >= 100 且严格小于触发字数（>= 200）。', 'error');
    if (statusEl) statusEl.textContent = '';
    return;
  }

  const autoConfig = {
    world: {
      enabled: Boolean(worldEnabled),
      trigger_chars: worldTrigger,
      target_chars: worldTarget,
      keywords: worldKeywords ? worldKeywords.split(/[,，、\n]/).map((k) => k.trim()).filter(Boolean) : [],
      prompt: worldPrompt
    },
    personal: {
      enabled: Boolean(personalEnabled),
      trigger_chars: personalTrigger,
      target_chars: personalTarget,
      keywords: personalKeywords ? personalKeywords.split(/[,，、\n]/).map((k) => k.trim()).filter(Boolean) : [],
      prompt: personalPrompt
    }
  };

  try {
    const currentMemoryConfig = state.story.state?.world?.memoryConfig || {};
    const updated = await request('/api/v1/stories/'+encodeURIComponent(state.story.id)+'/edits', {
      method: 'POST',
      body: {
        base_revision: state.story.revision,
        target: 'world',
        patch: {
          memoryConfig: {
            ...currentMemoryConfig,
            auto_compress: autoConfig
          }
        }
      }
    });
    if(state.story?.id!==updated.id || state.story.revision>updated.revision)return;
    state.story = updated;
    refreshStoryMemoryCompressionUI();
    void checkAutoMemoryCompression(updated.id, updated.revision);
    showToast('后台自动记忆压缩设置已保存并生效。');
    if (statusEl) {
      statusEl.textContent = '已保存';
      setTimeout(() => { if (statusEl.textContent === '已保存') statusEl.textContent = ''; }, 3000);
    }
  } catch (error) {
    showToast(error.message, 'error');
    if (statusEl) statusEl.textContent = '保存失败';
  }
});

function waitForJobResult(jobId, kind = 'generation') {
  return new Promise((resolve, reject) => {
    const pending = {
      kind,
      onReady: async () => resolve(await request(`/api/v1/jobs/${encodeURIComponent(jobId)}`)),
      onError: reject
    };
    trackPendingJob(jobId, pending);
    waitForJob(jobId, pending);
  });
}

async function jumpStoryToChapter(chapterIndex) {
  if (!state.story) return;
  const chapter = state.chapters.find((item) => Number(item.chapter_index) === Number(chapterIndex));
  const chapterName = chapter ? chapterDisplayName(chapter) : `原文位置 ${chapterIndex}`;
  const details = '跳转只改变原文位置，角色、玩家、地点和故事事实保持当前值。可以撤回这次跳转，也可以从「存档点」恢复以前的故事。';
  if (!(await askConfirm(`跳转到“${chapterName}”？`, details, '确认跳转'))) return;
  try {
    state.story = await request(`/api/v1/stories/${encodeURIComponent(state.story.id)}/navigation`, { method: 'POST', body: { action: 'jump', chapter_index: chapterIndex, base_revision: state.story.revision } });
    state.storyReaderFollowsStory = true;
    state.selectedChapterDialogIndex = chapterIndex;
    $('#story-chapter-dialog').close();
    renderStory(); await loadStories();
    if (state.storyMode === 'assistant' || state.storyPane === 'reader') await openStoryReader({ follow: true });
    showToast('故事位置已更新。');
  } catch (error) { setError($('#story-error'), error.message); }
}

$('#story-reader-prev').addEventListener('click', () => {
  const target = Number(state.storyReaderIndex) - 1;
  if (state.chapters.some((item) => item.chapter_index === target)) openStoryReader({ index: target, follow: false }).catch(setStoryReaderError);
});
$('#story-reader-next').addEventListener('click', () => {
  const target = Number(state.storyReaderIndex) + 1;
  if (state.chapters.some((item) => item.chapter_index === target)) openStoryReader({ index: target, follow: false }).catch(setStoryReaderError);
});

function renderBookmarks(content) {
  if (!state.document) { content.append(node('p', 'muted tiny', '先选择一部作品。')); return; }
  documentBookmarks().then((items) => {
    if (state.rightTab !== 'bookmarks') return;
    content.replaceChildren();
    if (!items.length) content.append(node('p', 'muted tiny', '还没有书签。'));
    for (const item of items) {
      const row = node('div', 'bookmark-row');
      const button = node('button', 'chapter-link', chapterDisplayName(state.chapters.find((chapter) => Number(chapter.chapter_index) === Number(item.chapter_index)) || { chapter_index: item.chapter_index, title: item.title }));
      button.addEventListener('click', () => {
        if (state.activeView === 'story' && state.storyMode === 'assistant' && state.story) openStoryReader({ index: Number(item.chapter_index), follow: false }).catch((error) => setStoryReaderError(error));
        else openChapter(item.chapter_index).catch((error) => showToast(error.message, 'error'));
      });
      const remove = node('button', 'quiet-button compact', '移除');
      remove.type = 'button'; remove.setAttribute('aria-label', `移除书签 ${item.title}`);
      remove.addEventListener('click', async () => {
        try { await request(`/api/v1/bookmarks?id=${encodeURIComponent(item.id)}`, { method: 'DELETE' }); renderRightPanel('bookmarks'); }
        catch (error) { showToast(error.message, 'error'); }
      });
      row.append(button, remove); content.append(row);
    }
  }).catch((error) => showToast(error.message, 'error'));
}

async function openStoryBookmarks() {
  const dialog = $('#story-bookmarks-dialog');
  if (!dialog.open) dialog.showModal();
  await renderStoryBookmarks();
}

async function renderStoryBookmarks() {
  const list = $('#story-bookmarks-list');
  const documentId = state.document?.id;
  const requestId = ++state.storyBookmarkRequest;
  list.replaceChildren(node('p', 'muted', documentId ? '加载书签…' : '先选择一部作品。'));
  if (!documentId) return;
  try {
    const items = await documentBookmarks();
    if (requestId !== state.storyBookmarkRequest || !$('#story-bookmarks-dialog').open || state.document?.id !== documentId) return;
    list.replaceChildren();
    if (!items.length) { list.append(node('p', 'muted', '还没有书签。可以从阅读器把当前章节加入书签。')); return; }
    for (const item of items) {
      const row = node('article', 'story-bookmark-row');
      const open = node('button', 'chapter-link', chapterDisplayName(state.chapters.find((chapter) => Number(chapter.chapter_index) === Number(item.chapter_index)) || { chapter_index: item.chapter_index, title: item.title }));
      open.type = 'button';
      open.addEventListener('click', () => {
        $('#story-bookmarks-dialog').close();
        if (state.activeView === 'story' && state.story) {
          openStoryReader({ index: Number(item.chapter_index), follow: false }).catch(setStoryReaderError);
        } else {
          openChapter(Number(item.chapter_index)).then(() => showView('reader')).catch((error) => showToast(error.message, 'error'));
        }
      });
      const remove = node('button', 'quiet-button compact', '移除');
      remove.type = 'button'; remove.setAttribute('aria-label', `移除书签 ${item.title}`);
      remove.addEventListener('click', async () => {
        remove.disabled = true;
        try { await request(`/api/v1/bookmarks?id=${encodeURIComponent(item.id)}`, { method: 'DELETE' }); await renderStoryBookmarks(); await refreshStoryReaderBookmarkButton(); }
        catch (error) { remove.disabled = false; showToast(error.message, 'error'); }
      });
      row.append(open, remove); list.append(row);
    }
  } catch (error) {
    if (requestId === state.storyBookmarkRequest) list.replaceChildren(node('p', 'notice error', `书签读取失败：${error.message}`));
  }
}

async function refreshStoryReaderBookmarkButton() {
  const button = $('#story-reader-bookmark-toggle');
  const chapter = storyReaderChapter();
  const requestId = ++state.storyBookmarkRequest;
  if (!button || !state.document || !chapter) { if (button) button.disabled = true; return; }
  button.disabled = true;
  try {
    const items = await documentBookmarks();
    if (requestId !== state.storyBookmarkRequest || chapter.chapter_index !== state.storyReaderIndex) return;
    const current = items.find((item) => Number(item.chapter_index) === chapter.chapter_index);
    button.dataset.bookmarkId = current?.id || '';
    button.textContent = current ? '★ 移除书签' : '☆ 加入书签';
    button.setAttribute('aria-pressed', String(Boolean(current)));
    button.disabled = false;
  } catch (error) {
    if (requestId === state.storyBookmarkRequest) { button.disabled = false; button.title = `书签状态读取失败：${error.message}`; }
  }
}

async function toggleStoryReaderBookmark() {
  const chapter = storyReaderChapter();
  if (!state.document || !chapter) return;
  const button = $('#story-reader-bookmark-toggle');
  button.disabled = true;
  try {
    const items = await documentBookmarks();
    const current = items.find((item) => Number(item.chapter_index) === chapter.chapter_index);
    if (current) {
      await request(`/api/v1/bookmarks?id=${encodeURIComponent(current.id)}`, { method: 'DELETE' });
      showToast('书签已移除。');
    } else {
      await request('/api/v1/bookmarks', { method: 'POST', body: {
        workspace_id: state.workspaceId, document_id: state.document.id,
        source_revision:chapter.source_revision,chapter_index: chapter.chapter_index, title: chapter.title
      } });
      showToast('已添加书签。');
    }
    await refreshStoryReaderBookmarkButton();
    if ($('#story-bookmarks-dialog').open) await renderStoryBookmarks();
  } finally { button.disabled = false; }
}

// Each panel rebuild replaces its scrollable children. Remember what was visible,
// not just the pixel count, because new text above the field can wrap to more lines.
function panelScrollPosition(box,selector){
  if(!box)return null;
  const top=box.scrollTop;
  const left=box.scrollLeft;
  if(top<1||!box.clientHeight)return {top,left};
  const bounds=box.getBoundingClientRect();
  const anchors=[];
  for(const row of box.querySelectorAll(selector)){
    const rect=row.getBoundingClientRect();
    if(rect.bottom<=bounds.top||rect.top>=bounds.bottom||rect.right<=bounds.left||rect.left>=bounds.right)continue;
    const key=row.dataset.readingKey;
    const center=Math.abs((rect.top+rect.bottom-bounds.top-bounds.bottom)/2);
    anchors.push({key,y:rect.top,offset:rect.top-bounds.top,center});
  }
  return {top,left,anchors:anchors.sort((a,b)=>a.center-b.center)};
}
function restorePanelScroll(box,position){
  if(!box||!position)return;
  box.scrollLeft=position.left;
  box.scrollTop=position.top;
  if(!position.anchors?.length||!box.clientHeight)return;
  const rows=new Map([...box.querySelectorAll('[data-reading-key]')].map(row=>[row.dataset.readingKey,row]));
  const anchor=position.anchors.find(item=>rows.has(item.key));
  if(!anchor)return;
  const rect=box.getBoundingClientRect();
  // Compensate for the height of the scene roster changing above the details.
  const y=anchor.y>=rect.top && anchor.y<rect.bottom ? anchor.y : rect.top+anchor.offset;
  box.scrollTop+=rows.get(anchor.key).getBoundingClientRect().top-y;
}

let mobileCharacterReading = null;
function renderRightPanel(tab = state.rightTab || 'chapters') {
  const content=$('#right-panel-content');
  const placement=$('#workspace-layout').dataset.contextPlacement || '';
  const storyId=state.story?.id||'';
  const samePanel=storyId && content.dataset.readingStory===storyId && content.dataset.readingTab===tab
    && (content.dataset.readingPlacement==='top')===(placement==='top');
  const previousCharacter=content.dataset.readingCharacter;
  const top=samePanel?content.scrollTop:0;
  const roster=samePanel && tab==='characters';
  const list=roster && panelScrollPosition(content.querySelector('.roster-present-scroll'),'[data-reading-key]');
  const detail=roster && panelScrollPosition(content.querySelector('.roster-selected-scroll'),'[data-reading-key]');
  if (placement==='top' && content.dataset.readingPlacement==='top' && content.dataset.readingTab==='characters' && content.dataset.readingStory===storyId && tab!=='characters') {
    mobileCharacterReading = { storyId, character:previousCharacter, position:panelScrollPosition(content.querySelector('.roster-selected-scroll'),'[data-reading-key]') };
  }
  drawRightPanel(tab);
  if(tab==='characters'&&placement==='top')syncSceneCastSelection();
  content.dataset.readingStory=storyId;
  content.dataset.readingTab=state.rightTab;
  content.dataset.readingCharacter=String(state.selectedCharacterId||'');
  content.dataset.readingPlacement=placement;
  if (!samePanel && placement==='top' && state.rightTab==='characters' && mobileCharacterReading?.storyId===storyId && mobileCharacterReading.character===content.dataset.readingCharacter) {
    restorePanelScroll(content.querySelector('.roster-selected-scroll'),mobileCharacterReading.position);
    mobileCharacterReading = null;
  }
  if(!samePanel||state.rightTab!==tab)return;
  content.scrollTop=top;
  if(roster){
    restorePanelScroll(content.querySelector('.roster-present-scroll'),list);
    if(previousCharacter===content.dataset.readingCharacter)
      restorePanelScroll(content.querySelector('.roster-selected-scroll'),detail);
  }
}

function drawRightPanel(tab) {
  for (const selector of ['#chapter-end-panel', '#story-prefetch-panel', '#story-jump-panel', '#story-checkpoint-panel', '#story-management-panel', '#character-inspector']) {
    const component = $(selector);
    if (component && component.parentElement !== rightPanelComponentBin) rightPanelComponentBin.append(component);
  }
  const inStory = Boolean(state.story && state.activeView === 'story');
  const assistantMode = Boolean(inStory && state.storyMode === 'assistant');
  const storyMode = Boolean(inStory && !assistantMode);
  const layout = $('#workspace-layout');
  const top = storyMode && layout.dataset.contextPlacement==='top';
  const readerPanel = $('#story-reader-panel');
  const readerHome = $('#story-reader-home');
  if (!assistantMode && readerPanel.parentElement !== readerHome) readerHome.append(readerPanel);
  const tabs = assistantMode
    ? []
    : storyMode
      ? [['characters', '角色'], ['source', '原文'], ['chapters', '章节'], ['memories', '记忆'], ['settings', '设置']]
      : state.activeView === 'story'
        ? [['chapters', '章节'], ['cards', '角色卡'], ['source', '原文'], ['bookmarks', '书签']]
        : [['chapters', '章节'], ['bookmarks', '书签']];
  if (!tabs.some(([id]) => id === tab)) tab = assistantMode ? 'reader' : storyMode ? 'characters' : 'chapters';
  state.rightTab = tab;
  if (tab === 'characters') state.hasCharacterNotification = false;
  const tabsElement = $('#right-panel-tabs');
  const transfer = $('#transfer-open');
  const actions = $('#mobile-context-actions');
  tabsElement.style.gridTemplateColumns = `repeat(${tabs.length}, minmax(0, 1fr))`;
  tabsElement.replaceChildren();
  actions.replaceChildren();
  setHidden(tabsElement, assistantMode);
  for (const [id,label] of tabs) {
    const button = node('button', id === tab ? 'active' : '', label);
    if (id === 'characters' && state.hasCharacterNotification) {
      button.append(node('span', 'notify-dot'));
    }
    button.type = 'button'; button.dataset.rightTab = id;
    if (id === tab) button.setAttribute('aria-current','true');
    button.addEventListener('click', () => {
      if (top) setMobileContextMenu(false);
      renderRightPanel(id);
      if (top) tabsElement.querySelector('button.active')?.focus({preventScroll:true});
    });
    tabsElement.append(button);
  }
  if (top) {
    const shortcut = (label,selector) => {
      const button=node('button','',label);
      button.type='button';
      button.addEventListener('click',()=>{
        setMobileContextMenu(false,{focus:true});
        $(selector)?.click();
      });
      return button;
    };
    actions.append(
      shortcut('章节跳转','#open-story-chapters'),
      shortcut('故事记录','#story-record-open'),shortcut('存档点','#story-checkpoints-open'),shortcut('生成角色','#open-character-generation'),
      shortcut('角色仓库','#open-story-candidate-depot'),transfer,
      shortcut('地点管理','#manage-places'),shortcut('时间日历','#roleplay-tool-actions [data-open-story-calendar]')
    );
  } else {
    $('#close-right-panel').before(transfer);
  }
  setHidden(transfer, !storyMode || (!top && tab!=='characters'));
  const content = $('#right-panel-content'); content.replaceChildren();
  layout.dataset.storyMode = assistantMode ? 'assistant' : storyMode ? 'roleplay' : '';
  layout.dataset.contextTab = tab;
  $('#right-panel-eyebrow').textContent = assistantMode ? 'ASSISTANT READER' : storyMode ? 'ROLEPLAY WORKSPACE' : 'WORKSPACE CONTEXT';
  const title = assistantMode ? '原文阅读' : tab === 'characters' ? '角色名册' : tab === 'cards' ? '作品角色卡' : tab === 'chapters' ? (storyMode ? '章节目录' : '章节阅读') : tab === 'settings' ? '故事设置' : tab==='source'?(storyMode ? '原文与预读' : '章节原文'):tab==='memories'?'长期记忆':'书签';
  $('#right-panel-title').textContent = title;
  updateMobileContextLabel();
  if (assistantMode) {
    content.append(readerPanel);
    renderStoryReader();
    return;
  }
  if (tab === 'characters') renderCharacterRoster(content,{showMemories: top});
  else if (tab === 'cards') renderDocumentCardsInRightPanel(content);
  else if (tab === 'source') {
    if (storyMode) renderSourceMap(content);
    else renderDocumentReaderInRightPanel(content);
  }
  else if (tab === 'memories') renderWorldMemories(content);
  else if (tab === 'chapters' && storyMode) {
    if (state.document && !directoryMatches(storyDirectoryRevision())) {
      const status = node('p', 'muted tiny', '正在加载章节目录…');
      content.append(status);
      ensureStoryChapterDirectory().then((loaded) => {
        if (!loaded || !status.isConnected || state.rightTab !== 'chapters') return;
        if (state.chapters.length) renderRightPanel('chapters');
        else status.textContent = '这部作品没有可显示的章节。';
      }).catch((error) => {
        if (!status.isConnected) return;
        const retry = node('button', 'quiet-button', '重试加载目录');
        retry.type = 'button';
        retry.onclick = () => renderRightPanel('chapters');
        status.textContent = error.message;
        status.after(retry);
      });
      return;
    }
    renderChapterList(content, false);
    content.append($('#story-prefetch-panel'));
  }
  else if (tab === 'chapters') renderChapterList(content, assistantMode);
  else if (tab === 'bookmarks') renderBookmarks(content);
  else if (tab === 'settings') {
    $('#story-management-panel').insertBefore(storyMemoryManagementSection, $('#story-management-panel > summary').nextSibling);
    $('#story-management-panel').open=true;
    textStyles.updateLabels();
    content.append($('#story-management-panel'), $('#character-inspector'), $('#story-jump-panel'), $('#story-checkpoint-panel'));
    ensureDecisionTemplates();
  }
}

function renderDocumentCardsInRightPanel(content) {
  content.replaceChildren();
  if (!state.document) {
    content.append(node('p', 'muted tiny', '先选择作品查看角色卡。'));
    return;
  }
  const characterArtifacts = (state.artifacts || []).filter((artifact) => {
    if (typeof artifact.logical_key === 'string' && artifact.logical_key.startsWith('chapter:')) return false;
    return Boolean(artifact.data?.fixed || artifact.data?.name || artifact.data?.role || artifact.data?.character);
  });
  const cards = characterArtifacts.map((artifact) => artifact.data);
  const heading = node('div', 'section-heading', [
    node('h3', '', `作品角色卡 · ${cards.length} 张`),
    node('button', 'secondary-button compact', '新建角色卡')
  ]);
  heading.querySelector('button')?.addEventListener('click', () => {
    $('#new-character-card')?.click();
  });
  content.append(heading);
  const list = node('div', 'character-state-list');
  if (!cards.length) {
    list.append(node('p', 'muted tiny', '暂无已准备角色卡。可点击“从原文生成角色”或“新建角色卡”。'));
  } else {
    for (const card of cards) {
      const item = node('div', 'character-state-card');
      const name = card.name || card.fixed?.name || card.id;
      const role = card.role || card.fixed?.role || '角色';
      item.append(
        node('strong', '', name),
        node('p', 'muted tiny', `${role} · ${card.fixed?.gender || ''} ${card.fixed?.age ? card.fixed.age + '岁' : ''}`.trim())
      );
      item.style.cursor = 'pointer';
      item.addEventListener('click', () => {
        const artifact = characterArtifacts.find(a => a.data === card);
        openLibraryCardEditor(artifact);
      });
      list.append(item);
    }
  }
  content.append(list);
}

function renderDocumentReaderInRightPanel(content) {
  content.replaceChildren();
  if (!state.chapter) {
    content.append(node('p', 'muted tiny', '先选择章节阅读原文。'));
    return;
  }
  const title = node('h3', '', state.chapter.title || '当前章节');
  const body = node('article', 'reader-content', state.chapter.text || '正文加载中…');
  if (state.chapter.text) renderNovelText(body, state.chapter.text);
  body.style.maxHeight = 'calc(100vh - 180px)';
  body.style.overflowY = 'auto';
  content.append(title, body);
}

$$('.right-panel-tabs button').forEach((button) => button.addEventListener('click', () => renderRightPanel(button.dataset.rightTab)));
function updateMobileContextLabel(open = $('#workspace-layout').dataset.contextOpen === 'true') {
  const assistantMode = state.activeView === 'story' && Boolean(state.story) && state.storyMode === 'assistant';
  const label = assistantMode ? (open ? '对话' : '原文') : usesMobileStoryContext() ? '角色' : state.rightTab === 'chapters' ? '章节' : state.rightTab === 'settings' ? '设置' : '角色';
  const button = $('#mobile-context-toggle');
  button.replaceChildren(label);
  if (!assistantMode && state.hasCharacterNotification) {
    button.append(node('span', 'notify-dot'));
  }
  button.setAttribute('aria-pressed', String(open));
}
function setSidebarOpen(open) {
  const isOpen = Boolean(open);
  const layout = $('#workspace-layout');
  layout.dataset.sidebarOpen = String(isOpen);
  $('#left-panel').classList.toggle('is-open', isOpen);
  $('#toggle-sidebar').setAttribute('aria-expanded', String(isOpen));
  if (isOpen) {
    setMobileContextOpen(false);
  }
}
function setMobileContextOpen(open, { placement = 'side' } = {}) {
  const isOpen = Boolean(open);
  const layout = $('#workspace-layout');
  const wasTop = layout.dataset.contextPlacement === 'top';
  layout.dataset.contextOpen = String(isOpen);
  layout.dataset.contextPlacement = isOpen ? placement : '';
  const top = isOpen && placement === 'top';
  if (!top) setMobileContextMenu(false);
  $('#app-shell > .topbar').inert = top;
  $('#mobile-nav').inert = top;
  $('#mobile-character-scene').hidden = !top;
  syncMobileCharacterScene();
  syncSceneCastSelection();
  $('#right-panel').classList.toggle('is-open', isOpen);
  $('#open-story-roster').setAttribute('aria-expanded',String(isOpen));
  updateMobileContextLabel(isOpen);
  if (isOpen) {
    layout.dataset.sidebarOpen = 'false';
    $('#left-panel').classList.remove('is-open');
    $('#toggle-sidebar').setAttribute('aria-expanded', 'false');
  }
  if (wasTop && !top) renderRightPanel(state.rightTab);
}
function closeAllDrawers() {
  const layout = $('#workspace-layout');
  layout.dataset.sidebarOpen = 'false';
  $('#left-panel').classList.remove('is-open');
  $('#toggle-sidebar').setAttribute('aria-expanded', 'false');
  setMobileContextOpen(false);
}
function syncStoryModeLayout({ resetScroll = false } = {}) {
  const mobile = window.matchMedia('(max-width: 860px), (any-pointer: coarse) and (orientation: portrait)').matches;
  const showAssistantReader = mobile && $('#workspace-layout').dataset.rightPinned !== 'true' && state.activeView === 'story' && Boolean(state.story) && state.storyMode === 'assistant';
  setMobileContextOpen(showAssistantReader);
  if (resetScroll) $('#main-panel').scrollTop = 0;
}
const mobileStoryModeQuery = window.matchMedia('(max-width: 860px), (any-pointer: coarse) and (orientation: portrait)');
const mobileCharacterQuery = window.matchMedia('(max-width: 600px) and (orientation: portrait)');
// Short landscape layouts hide the mobile nav and have no portrait cast strip.
const shortLandscapeQuery = window.matchMedia('(orientation: landscape) and (max-width: 860px) and (max-height: 560px)');
function syncLandscapeRosterButton() {
  $('#open-story-roster').classList.toggle('hidden', !shortLandscapeQuery.matches);
}
syncLandscapeRosterButton();
shortLandscapeQuery.addEventListener('change',syncLandscapeRosterButton);
$('#open-story-roster').addEventListener('click',()=>{
  setMobileContextOpen(true);
  renderRightPanel('characters');
  $('#close-right-panel').focus({preventScroll:true});
});
function usesMobileStoryContext() {
  return mobileCharacterQuery.matches && state.story && state.activeView==='story' && state.storyMode==='roleplay' && state.storyPane==='roleplay';
}
mobileCharacterQuery.addEventListener('change', () => {
  if ($('#workspace-layout').dataset.contextPlacement === 'top') setMobileContextOpen(false);
});
if (mobileStoryModeQuery.addEventListener) mobileStoryModeQuery.addEventListener('change', () => syncStoryModeLayout());
else mobileStoryModeQuery.addListener(() => syncStoryModeLayout());
$('#close-left-panel')?.addEventListener('click', () => {
  setSidebarOpen(false);
  $('#toggle-sidebar')?.focus();
});
$('#close-right-panel')?.addEventListener('click', () => {
  setMobileContextOpen(false);
  (shortLandscapeQuery.matches && state.storyMode==='roleplay' ? $('#open-story-roster') : $('#mobile-context-toggle'))?.focus();
});
function closeMobileCharacter() {
  setMobileContextOpen(false);
  const trigger = $$('#scene-cast [data-cast-character-id]').find(button => button.dataset.castCharacterId === String(state.selectedCharacterId));
  (trigger || $('#mobile-context-toggle')).focus({ preventScroll: true });
}
$('#close-mobile-character').addEventListener('click', closeMobileCharacter);
$('#mobile-character-place').addEventListener('click', openPlaces);
function setMobileContextMenu(open,{focus=false}={}) {
  $('#workspace-layout').dataset.contextMenu = open ? 'open' : '';
  $('#right-panel-content').inert = open;
  setHidden($('#mobile-context-actions'),!open);
  const button = $('#mobile-context-menu-button');
  button.setAttribute('aria-expanded',String(open));
  if (focus) button.focus({preventScroll:true});
}
$('#mobile-context-menu-button').addEventListener('click',event=>{
  setMobileContextMenu(event.currentTarget.getAttribute('aria-expanded')!=='true');
});
$('#transfer-open').addEventListener('click',()=>setMobileContextMenu(false));
document.addEventListener('pointerdown', event=>{
  if ($('#workspace-layout').dataset.contextMenu==='open' && !event.target.closest('#mobile-context-actions, #mobile-context-menu-button')) {
    setMobileContextMenu(false);
  }
});
$('#mobile-context-toggle').addEventListener('click', () => {
  const layout = $('#workspace-layout');
  const open = layout.dataset.contextOpen !== 'true';
  const top = Boolean(usesMobileStoryContext());
  setMobileContextOpen(open,{placement:top?'top':'side'});
  if (open) {
    renderRightPanel(top ? 'characters' : state.storyMode === 'assistant' && state.activeView === 'story' ? 'reader' : state.rightTab || 'characters');
    if (top) $('#mobile-context-menu-button').focus({preventScroll:true});
  }
});

function showView(view) {
  state.activeView = view;
  const viewIds = { reader: 'reader-view', story: 'story-view', chat: 'chat-view', settings: 'settings-view' };
  for (const [name, id] of Object.entries(viewIds)) {
    $(`#${id}`).classList.toggle('hidden', name !== view);
    $$(`[data-view="${name}"]`).forEach((button) => button.classList.toggle('active', name === view));
  }
  setHidden($('#empty-state'), Boolean(state.workspaceId && (state.document || state.story)));
  if (view === 'reader' && state.document) { setHidden($('#empty-state'), true); applyReaderPosition(); }
  if (view === 'story') { renderStory(); if (!state.story) fillStoryChapters(); }
  else renderRightPanel(view === 'reader' ? 'chapters' : state.rightTab);
  if (view === 'chat') renderChat();
  if (view === 'settings') { loadConnections().catch((error) => showToast(error.message, 'error')); loadUsage().catch((error) => showToast(error.message, 'error')); }
  closeAllDrawers();
  if (view === 'story') syncStoryModeLayout();
}
$$('button[data-view]').forEach((button) => button.addEventListener('click', () => {
  if (button.dataset.view === 'reader' && state.document && (state.chapter?.document_id!==state.document.id || state.chapter?.source_revision!==state.document.source_revision || !directoryMatches(state.document.source_revision))) {
    openDocument(state.document.id, { initial: true }).catch((error) => showToast(error.message, 'error'));
  } else showView(button.dataset.view);
}));
$('#toggle-sidebar').addEventListener('click', () => {
  const layout = $('#workspace-layout');
  const open = layout.dataset.sidebarOpen !== 'true';
  setSidebarOpen(open);
});

async function promptRenameStory(storyId, currentTitle) {
  const newTitle = await askText('修改故事存档名称', {
    value: currentTitle || '',
    message: '设置一个清晰的存档名称，以便在存档列表中识别。'
  });
  if (newTitle === null) return;
  const trimmed = newTitle.trim();
  if (!trimmed) { showToast('存档名称不能为空。', 'error'); return; }
  const requestKey = `cs-story-rename:${storyId}`;
  let pending = null;
  try { pending = JSON.parse(localStorage.getItem(requestKey) || 'null'); } catch { pending = null; }
  if (!pending?.request_id || pending.title !== trimmed || !Number.isInteger(pending.base_revision)) {
    try {
      const current = await request(`/api/v1/stories/${encodeURIComponent(storyId)}`);
      pending = { request_id: crypto.randomUUID(), base_revision: current.revision, title: trimmed };
      localStorage.setItem(requestKey, JSON.stringify(pending));
    } catch (error) {
      showToast(error.message, 'error');
      return;
    }
  }
  try {
    const response = await request(`/api/v1/stories/${encodeURIComponent(storyId)}`, {
      method: 'PATCH',
      body: pending
    });
    const { receipt: _receipt, ...updated } = response;
    clearPendingStoryRename(requestKey, pending.request_id);
    if (state.story && state.story.id === storyId) {
      state.story = updated;
      $('#story-title').textContent = updated.state?.world?.title || trimmed;
    }
    await loadStories();
    showToast('存档名称已更新。');
  } catch (err) {
    if (err.status >= 400 && err.status < 500) {
      clearPendingStoryRename(requestKey, pending.request_id);
    }
    showToast(err.message, 'error');
  }
}

function clearPendingStoryRename(key, requestId) {
  try {
    const pending = JSON.parse(localStorage.getItem(key) || 'null');
    if (pending?.request_id === requestId) localStorage.removeItem(key);
  } catch {
    localStorage.removeItem(key);
  }
}

async function promptDeleteStory(storyId, storyTitle, baseRevision) {
  const confirmed = await askConfirm(
    '删除故事存档？',
    `确定要删除存档「${storyTitle || '未命名故事'}」吗？删除后该故事的主线和历史进度将不可见。`,
    '确认删除'
  );
  if (!confirmed) return;
  try {
    await request(`/api/v1/stories/${encodeURIComponent(storyId)}`, { method: 'DELETE', body: { request_id: crypto.randomUUID(), ...(Number.isInteger(baseRevision) ? { base_revision: baseRevision } : {}) } });
    if (state.story && state.story.id === storyId) {
      state.story = null;
      showToast('当前故事存档已删除。');
      renderStory();
    } else {
      showToast('故事存档已删除。');
    }
    await loadStories();
    if ($('#story-trash-toggle')?.getAttribute('aria-expanded') === 'true') await loadStoryTrash();
  } catch (err) {
    showToast(err.message, 'error');
  }
}

$('#story-rename-button')?.addEventListener('click', () => {
  if (state.story?.id) {
    promptRenameStory(state.story.id, state.story.state?.world?.title || '');
  }
});
$('#story-delete-button')?.addEventListener('click', () => {
  if (state.story?.id) promptDeleteStory(state.story.id, state.story.state?.world?.title || '', state.story.revision);
});

async function loadStoryTrash() {
  if (!state.workspaceId) return;
  const list = $('#story-trash-list');
  list.replaceChildren();
  const stories = await request(`/api/v1/stories/trash?workspace_id=${encodeURIComponent(state.workspaceId)}`);
  if (!stories.length) { list.append(node('p', 'muted tiny', '回收站为空。')); return; }
  for (const story of stories) {
    const card = node('div', 'story-card-item');
    const main = node('div', 'story-card-main');
    const title = node('strong', 'story-card-title', story.state?.world?.title || '未命名故事');
    const meta = node('span', 'story-card-meta muted tiny', `删除于 ${story.deleted_at ? new Date(story.deleted_at).toLocaleString('zh-CN') : '未知时间'} · 修订 r${story.revision}`);
    main.append(title, meta);
    const actions = node('div', 'story-card-actions');
    const restore = node('button', 'quiet-button compact story-action-btn', '恢复');
    restore.type = 'button';
    restore.addEventListener('click', async () => {
      restore.disabled = true;
      try {
        await request(`/api/v1/stories/${encodeURIComponent(story.id)}/restore`, { method: 'POST', body: { request_id: crypto.randomUUID(), base_revision: story.revision } });
        await loadStories();
        await loadStoryTrash();
        showToast('故事存档已恢复。');
      } catch (error) {
        restore.disabled = false;
        showToast(error.message, 'error');
      }
    });
    actions.append(restore);
    card.append(main, actions);
    list.append(card);
  }
}

$('#story-trash-toggle')?.addEventListener('click', async (event) => {
  const button = event.currentTarget;
  const open = button.getAttribute('aria-expanded') !== 'true';
  button.setAttribute('aria-expanded', String(open));
  $('#story-trash-list').classList.toggle('hidden', !open);
  if (open) {
    try { await loadStoryTrash(); }
    catch (error) { showToast(error.message, 'error'); }
  }
});

async function loadStories() {
  if (!state.workspaceId) return;
  const workspaceId=state.workspaceId;
  const stories = await request('/api/v1/stories?workspace_id='+encodeURIComponent(workspaceId)+'&summary=1');
  if(state.workspaceId!==workspaceId) return;
  state.stories=stories;
  $('#story-count').textContent = String(state.stories.length);
  const list = $('#story-list'); list.replaceChildren();
  if (!state.stories.length) list.append(node('p', 'muted tiny', '还没有故事。'));
  for (const story of state.stories) {
    const card = node('div', `story-card-item${state.story?.id === story.id ? ' selected' : ''}`);
    const mainBtn = node('button', 'story-card-main');
    mainBtn.type = 'button';
    const titleText = story.state?.world?.title || '未命名故事';
    const chapterText = story.state?.cursor?.chapter_title ? `章节：${story.state.cursor.chapter_title}` : '未定位章节';
    const revText = story.revision ? `r${story.revision}` : '';
    const dateText = story.updated_at ? new Date(story.updated_at).toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : '';
    const bookTitle=state.documents.find(book=>book.id===story.document_id)?.title;
    const metaParts = [bookTitle,chapterText, revText, dateText].filter(Boolean).join(' · ');

    const titleEl = node('strong', 'story-card-title', titleText);
    const metaEl = node('span', 'story-card-meta muted tiny', metaParts);
    mainBtn.append(titleEl, metaEl);
    mainBtn.addEventListener('click', () => {
      $('#library-picker-dialog')?.close();
      openStory(story.id).catch((error) => showToast(error.message, 'error'));
    });

    const actions = node('div', 'story-card-actions');
    const renameBtn = node('button', 'quiet-button compact story-action-btn', '改名');
    renameBtn.type = 'button';
    renameBtn.title = '修改此存档名称';
    renameBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      promptRenameStory(story.id, story.state?.world?.title || '');
    });

    const deleteBtn = node('button', 'quiet-button compact story-action-btn danger-text', '删除');
    deleteBtn.type = 'button';
    deleteBtn.title = '删除此故事存档';
    deleteBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      promptDeleteStory(story.id, story.state?.world?.title || '', story.revision);
    });

    actions.append(renameBtn, deleteBtn);
    card.append(mainBtn, actions);
    list.append(card);
  }
}
let creatingStory=false;
function fillStoryChapters() {
  const select = $('#story-start-chapter'); select.replaceChildren();
  for (const chapter of state.chapters) select.append(option(String(chapter.chapter_index), chapterDisplayName(chapter)));
  $('#create-story-button').disabled = creatingStory || !state.document || !state.chapters.length;
}
const textStyles = createTextStyleEditor({
  request, askConfirm, showToast, story:()=>state.story,
  onStorySaved(saved) {
    if (state.story?.id !== saved.id || state.story.revision > saved.revision) return;
    state.story = saved;
    updateNavigationButtons();
    // Keep unsaved drafts in the other settings editors intact.
    $('#story-revision').textContent = '修订 ' + saved.revision;
    void loadStories().catch(() => {});
  }
});
$('#new-story').addEventListener('click', async () => {
  if (state.document) {
    try { if (!await ensureBookDirectory()) return; }
    catch (error) { showToast(error.message, 'error'); return; }
    void loadCardLibrary().catch((error) => showToast(error.message, 'error'));
  }
  $('#library-picker-dialog').close(); state.story = null; state.storyMode='roleplay';state.storyPane='roleplay';state.rightTab='characters';state.assistantLoadedStoryId='';state.selectedCharacterId='';state.characterRosterSearch='';state.characterRosterFilter='all';state.selectedChapterDialogIndex=null;$('#story-action').value='';$('#story-author-prompt-seed').value='';clearStorySeed(); state.renderedStoryId=''; showView('story'); fillStoryChapters(); renderStory(); });
$('#story-step-mode')?.addEventListener('change', () => {
  const mode = $('#story-step-mode').value;
  setHidden($('#story-step-chars-wrap'), mode !== 'chars');
  setHidden($('#story-step-paragraphs-wrap'), mode !== 'paragraphs');
});

function visibleSourceStep() {
  return ['auto','advance'].includes($('#story-advance-policy').value);
}

function syncSourceStepSettings() {
  const isParagraphs = $('#story-setting-step-mode').value === 'paragraphs';
  const showStep=visibleSourceStep();
  setHidden($('#story-setting-step-mode-wrap'),!showStep);
  setHidden($('#story-setting-step-chars-wrap'), !showStep||isParagraphs);
  setHidden($('#story-setting-step-paragraphs-wrap'), !showStep||!isParagraphs);
}

$('#story-setting-step-mode')?.addEventListener('change', syncSourceStepSettings);

async function saveSourceSettings(story, patch) {
  const policy=$('#story-advance-policy').value;
  if(['auto','codepoints'].includes(policy) && policy!==story.state.settings?.advance_mode) patch.advance_mode=policy;
  const result = await request('/api/v1/stories/' + encodeURIComponent(story.id) + '/edits', {
    method: 'POST', body: { base_revision: story.revision, target: 'settings', patch }
  });
  if (state.story?.id === story.id && state.story.current_revision_id === story.current_revision_id) {
    state.story = result;
    renderStory();
  }
}

$('#save-story-step-settings')?.addEventListener('click', async () => {
  if (!state.story) { showToast('当前未选择故事。', 'error'); return; }
  const windowInput=$('#story-setting-model-window');
  if(!windowInput.reportValidity())return;
  const patch={model_source_window_chars:Number(windowInput.value)};
  if(visibleSourceStep()){
    patch.step_mode=$('#story-setting-step-mode').value;
    const stepInput=$(patch.step_mode==='paragraphs'?'#story-setting-advance-paragraphs':'#story-setting-advance-chars');
    if(!stepInput.reportValidity())return;
    patch[patch.step_mode==='paragraphs'?'advance_paragraphs':'advance_chars']=Number(stepInput.value);
  }
  try {
    await saveSourceSettings(state.story,patch);
    showToast('原文窗口和推进设置已保存。');
  } catch (error) {
    showToast(error.message, 'error');
  }
});

function clearStorySeed() {
  textStyles.clearSeed();
  for (const choice of $$('.story-card-check:checked')) choice.checked = false;
  chosenWorkspaceRoles.clear();
  updateChosenRoles();
  $('#story-initial-location').value = '';
}

function applyInitialLocation(world) {
  const field = $('#story-initial-location');
  const value = field.value.trim();
  if (!value) return; // Preserve an advanced world seed or let the server choose the opening scene.
  const path = value.split(/[/／>＞›〉→]/u).map(part => part.trim()).filter(Boolean);
  if (!path.length || path.length > 16 || path.some(part => part.length > 150)) {
    field.focus();
    throw new Error(!path.length ? '请填写地点名称，或留空自动定位。' : '起始地点最多 16 层，每层最多 150 个字符。');
  }
  world.location = { path };
}

$('#create-story-button').addEventListener('click', async () => {
  if (creatingStory) return;
  if (!state.workspaceId || !state.document) { showToast('先选择工作区和作品。', 'error'); return; }
  const workspaceId=state.workspaceId, documentId=state.document.id, previousStory=state.story?.id;
  creatingStory=true;
  $('#create-story-button').disabled=true;
  try {
    let world = {};
    if ($('#world-seed-json').value.trim()) world = JSON.parse($('#world-seed-json').value);
    applyInitialLocation(world);
    const authorPrompt = $('#story-author-prompt-seed').value.trim();
    if (authorPrompt) world.prompt = authorPrompt;
    textStyles.applySeed(world);
    const stepMode = $('#story-step-mode')?.value || 'chars';
    const initialWindow = $('#story-initial-model-window');
    if (!initialWindow.reportValidity()) return;
    const stepInput = stepMode==='chars' ? $('#story-window-size') : stepMode==='paragraphs' ? $('#story-step-paragraphs') : null;
    if (stepInput && !stepInput.reportValidity()) return;
    const created = await request('/api/v1/stories', { method: 'POST', body: {
      workspace_id: workspaceId, document_id: documentId,
      start_chapter_index: Number($('#story-start-chapter').value || 0),
      thinking_effort: $('#story-initial-thinking-effort').value,
      advance_mode: stepMode==='codepoints' ? 'codepoints' : 'auto',
      model_source_window_chars: Number(initialWindow.value),
      ...(stepInput ? {step_mode:stepMode,[stepMode==='chars'?'advance_chars':'advance_paragraphs']:Number(stepInput.value)} : {}),
      player: { name: $('#player-name').value || '玩家', background: $('#player-background').value,
        ...($('#player-situation-seed').value.trim() ? {situation:$('#player-situation-seed').value.trim()} : {}) },
      artifact_ids: selectedArtifactIds(), workspace_roles:[...chosenWorkspaceRoles.values()].map(item=>item.ref), world: { ...world, ...(String($('#story-initial-time').value || '').trim() ? { time: String($('#story-initial-time').value).trim() } : {}) }
    } });
    if (state.workspaceId!==workspaceId || state.document?.id!==documentId || state.story?.id!==previousStory) return;
    state.story=created;
    clearStorySeed();
    state.rightTab = 'characters';
    persistRecentStorySession();
    state.sideChapterIndex = Number(created.state?.cursor?.chapter_index ?? 0);
    state.sideChapterLoaded = false;
    renderStory();
    // Dispatch against this story before a slow checkpoint lookup or navigation.
    void checkAutoMemoryCompression(created.id,created.revision);
    void queueAutomaticStoryPrefetch(created);
    showToast('故事已创建。');
    try { await Promise.all([loadStories(),loadStoryCheckpoints()]); }
    catch(error) {
      if (state.story?.id===created.id) showToast('故事已创建，列表刷新失败。'+error.message,'error');
    }
  } catch (error) { showToast(error.message, 'error'); }
  finally {
    creatingStory=false;
    $('#create-story-button').disabled=!state.document || !state.chapters.length;
  }
});

function selectedArtifactIds() { return $$('.story-card-check:checked').map((input) => input.value); }
function generationJobStatusLabel(job) {
  const labels = { queued: '排队中', running: '运行中', validating: '校验中', ready: '已完成', committed: '已应用', partial: '部分完成', failed: '失败', cancelled: '已取消', interrupted_unknown: '上游结果未知', unknown: '结果未知' };
  return labels[job.status] || job.status || '状态未知';
}
function appendGenerationBatchWarnings(container, batches = []) {
  if (!Array.isArray(batches) || !batches.length) return;
  container.append(node('p', 'notice warning', `有 ${batches.length} 项生成提示。已保存的候选仍可预览和使用，请核对缺少的人物或字段。`));
  const details = document.createElement('details');
  details.append(node('summary', '', '查看生成详情'));
  const list = node('ul', 'generation-citations');
  for (const item of batches) list.append(node('li', '', generationDiagnosticText(item)));
  details.append(list);
  container.append(details);
}
function generationCandidatesForJob(job, candidates) {
  const ids = new Set(job.result?.candidate_ids || []);
  return candidates.filter((candidate) => String(candidate.job_id || candidate.data?.job_id || '') === String(job.id)
    || ids.has(candidate.id));
}
function createGenerationRetryButton(job, statusNode, onQueued = null, watchOptions = null) {
  const retryable = ['failed', 'interrupted_unknown', 'unknown', 'partial'].includes(job.status) || (job.status === 'ready' && job.result?.status === 'partial');
  if (!retryable) return null;
  const unknownResult = jobHasUnknownProviderResult(job);
  const retry = node('button', 'quiet-button compact', unknownResult ? '确认结果风险并重试' : '重试失败批次');
  retry.type = 'button';
  retry.addEventListener('click', async () => {
    const acknowledge = unknownResult;
    if (acknowledge && !(await askConfirm('确认重试未知请求？', '上游可能已经处理该请求，重试可能再次计费。请先查询原任务；只有确认接受重复计费风险后才继续。', '仍要重试'))) return;
    retry.disabled = true;
    if (statusNode) statusNode.textContent = '正在提交显式重试…';
    let retryJobId = '';
    try {
      const result = await request(`/api/v1/jobs/${encodeURIComponent(job.id)}/retry`, { method: 'POST', body: { acknowledge_duplicate_charge: acknowledge } });
      retryJobId = String(result.id || result.job_id || '');
      if (!retryJobId) throw new Error('服务端未返回重试任务编号，请刷新最近任务确认状态。');
      if (statusNode) statusNode.textContent = `重试任务已排队（${retryJobId}）；原任务记录保留。`;
    } catch (error) {
      const submissionUnknown = !Number.isInteger(error.status) || error.status >= 500 || ['service_unreachable', 'invalid_api_response'].includes(error.code);
      retry.disabled = submissionUnknown;
      if (statusNode) statusNode.textContent = submissionUnknown
        ? `重试提交结果未知：${error.message} 请刷新最近任务核对；确认没有新任务后，才可明确再次重试。`
        : `重试未提交：${error.message}`;
      appendGenerationFailureDetails(statusNode?.parentElement || statusNode, error);
      return;
    }
    await onQueued?.(retryJobId);
    await loadCardLibrary().catch((error) => {
      if (statusNode) statusNode.textContent = `重试任务已排队（${retryJobId}），但刷新候选列表失败：${error.message}。稍后刷新作品角色卡可查看。`;
    });
    watchGenerationJob(retryJobId, watchOptions || {});
  });
  return retry;
}
function watchGenerationJob(jobId, { onReady = null, onError = null, onTimeout = null, statusNode = null, observerKey = '', refreshLibrary = true } = {}) {
  if (!jobId) return;
  const existing = state.pendingJobs.get(jobId);
  if (existing) {
    existing.generationObserverKeys ||= new Set();
    if (observerKey && existing.generationObserverKeys.has(observerKey)) return;
    if (observerKey) existing.generationObserverKeys.add(observerKey);
    for (const [key, observer] of [['onReady', onReady], ['onError', onError], ['onTimeout', onTimeout]]) {
      if (!observer) continue;
      const previous = existing[key];
      existing[key] = async (...args) => {
        try { await previous?.(...args); }
        finally { await observer(...args); }
      };
    }
    return;
  }
  const refresh = async () => {
    await onReady?.();
    if (refreshLibrary) await loadCardLibrary();
  };
  const pending = {
    kind: 'generation',
    onReady: refresh,
    onError: async (error) => {
      if (statusNode?.isConnected) {
        statusNode.textContent = `${error.message} · ${formatJobTiming(error)}；原任务记录保留，可查看诊断后决定是否重试。`;
        appendGenerationFailureDetails(statusNode.parentElement || statusNode, error);
      }
      if (refreshLibrary) await loadCardLibrary().catch(() => {});
      await onError?.(error);
    },
    onTimeout: (error) => {
      if (statusNode?.isConnected) statusNode.textContent = `${error.message} · ${formatJobTiming(error)} 任务编号：${jobId}`;
      onTimeout?.(error);
    }
  };
  if (observerKey) pending.generationObserverKeys = new Set([observerKey]);
  trackPendingJob(jobId, pending);
  waitForJob(jobId, pending);
}
function renderGenerationRecovery(container, payload) {
  const section = node('section', 'generation-recovery');

  if (payload.error) section.append(node('p', 'notice warning', `读取待审核角色失败：${payload.error.message}。刷新作品角色卡可重试读取。`));
  const candidates = Array.isArray(payload.candidates) ? payload.candidates : [];
  const jobs = Array.isArray(payload.jobs) ? payload.jobs : [];
  const candidateHost = node('div', 'generation-candidates');
  if (candidates.length) renderGenerationCandidates(candidates, candidateHost, true);
  else candidateHost.append(node('p', 'muted tiny', '当前没有待审核角色候选。'));
  section.append(candidateHost);
  const history = node('div', 'generation-task-history');
  history.append(node('h4', '', '最近生成任务'));
  if (!jobs.length) history.append(node('p', 'muted tiny', '暂无生成任务记录。'));
  for (const job of jobs) {
    const row = node('article', 'generation-candidate');
    const matchingCandidates = generationCandidatesForJob(job, candidates);
    const created = job.created_at ? new Date(job.created_at).toLocaleString() : '';
    row.append(node('strong', '', `${generationJobStatusLabel(job)}${created ? ` · ${created}` : ''}`));
    const status = node('p', 'muted tiny', ['ready', 'partial'].includes(job.status)
      ? generationOutcomeMessage(job, matchingCandidates)
      : job.status === 'failed' || job.status === 'interrupted_unknown' || job.status === 'unknown'
        ? formatJobFailure(job)
        : `任务 ${job.id} · ${generationJobStatusLabel(job)}`);
    row.append(status);
    appendGenerationFailureDetails(row, job.error || {});
    appendGenerationBatchWarnings(row, jobFailedBatches(job));
    const actions = node('div', 'inline-actions');
    if (matchingCandidates.length) {
      const view = node('button', 'secondary-button compact', `查看已有候选（${matchingCandidates.length}）`);
      view.type = 'button';
      view.addEventListener('click', () => {
        const first = matchingCandidates[0];
        const target = $$('[data-generation-candidate-id]', candidateHost).find((item) => item.dataset.generationCandidateId === String(first.id));
        target?.scrollIntoView({ behavior: 'smooth', block: 'center' });
        target?.classList.add('selected');
        setTimeout(() => target?.classList.remove('selected'), 1600);
      });
      actions.append(view);
    }
    const retry = createGenerationRetryButton(job, status, async () => {});
    if (retry) actions.append(retry);
    if (actions.childElementCount) row.append(actions);
    history.append(row);
    if (['queued', 'running', 'validating'].includes(job.status)) watchGenerationJob(job.id, { statusNode: status });
  }
  section.append(history);
  container.append(section);
}
let cardLibraryRead = 0;
let cardRecovery = {};

function filterStoryCards() {
  const query = $('#story-card-search').value.trim().toLocaleLowerCase();
  const rows = $$('#story-card-library .card-choice');
  let visible = 0;
  for (const row of rows) {
    const match = !query || row.querySelector('.story-card-choice').textContent.toLocaleLowerCase().includes(query);
    setHidden(row, !match);
    if (match) visible++;
  }
  setHidden($('#story-card-no-match'), !query || !rows.length || visible > 0);
  setHidden($('#story-card-library .seed-recovery'), Boolean(query));
}

$('#story-card-search').addEventListener('input', filterStoryCards);
$('#open-story-card-picker').addEventListener('click', () => {
  const dialog = $('#story-card-picker-dialog');
  $('#story-card-search').value = '';
  $('#story-card-notice').textContent = '';
  filterStoryCards();
  updateChosenRoles();
  dialog.showModal();
  dialog.querySelector('.seed-card-scroll').scrollTop = 0;
});

async function loadCardLibrary() {
  const read = ++cardLibraryRead;
  if (!state.document) { $('#story-card-library').replaceChildren(node('p','muted tiny','先选择作品。')); return; }
  const documentId = state.document.id;
  const [artifacts, recovery] = await Promise.all([
    request(`/api/v1/documents/${encodeURIComponent(documentId)}/artifacts`),
    request(`/api/v1/generation-candidates?workspace_id=${encodeURIComponent(state.workspaceId)}&document_id=${encodeURIComponent(documentId)}&limit=40`)
      .catch((error) => ({ candidates: [], jobs: [], error }))
  ]);
  if (read !== cardLibraryRead || state.document?.id !== documentId) return;
  cardRecovery = recovery || {};
  renderCardChoices(artifacts);
  await loadTemplates();
}

function renderCardChoices(artifacts, selected = new Set(selectedArtifactIds())) {
  const recovery = cardRecovery;
  state.artifacts = artifacts;
  const container = $('#story-card-library');
  const historyOpen = container.querySelector('.seed-recovery')?.open;
  container.replaceChildren();
  statusNotifications.observe(notificationScope('characters'), 'characters', (recovery?.candidates || []).map((item) => item.id));
  renderStatusLights();

  const characterArtifacts = (state.artifacts || []).filter((artifact) => {
    if (typeof artifact.logical_key === 'string' && artifact.logical_key.startsWith('chapter:')) return false;
    return Boolean(artifact.data?.fixed || artifact.data?.name || artifact.data?.role || artifact.data?.character);
  });
  if (!characterArtifacts.length) container.append(node('p','muted tiny','此作品还没有角色卡。'));
  for (const artifact of characterArtifacts) {
    const row = node('article','character-state-card card-choice');
    const checkbox = document.createElement('input'); checkbox.type = 'checkbox'; checkbox.className = 'story-card-check'; checkbox.value = artifact.id;
    checkbox.disabled = artifact.status === 'draft';
    checkbox.checked = !checkbox.disabled && selected.has(artifact.id);
    checkbox.onchange = () => {
      if (checkbox.checked) chosenWorkspaceRoles.delete('artifact:' + artifact.id);
      updateChosenRoles();
    };
    const choice = node('label', 'story-card-choice');
    const name = artifact.data.fixed?.name || artifact.data.name || artifact.logical_key;
    const identity = artifact.data.fixed?.role || artifact.data.role;
    const version = (checkbox.disabled ? '草稿 · r' : 'r') + artifact.revision;
    choice.append(checkbox, node('strong','',name), node('span','muted tiny',[identity,version].filter(Boolean).join(' · ')));
    row.append(choice);
    if (artifact.status === 'draft') row.append(node('p','notice warning tiny','模板实例资料尚未完整；编辑并补全后才能加入新故事名册。'));
    const enrichmentConflicts = artifact.data.extra?.legacy?.profile_enrichment_conflicts || [];
    if (enrichmentConflicts.length) row.append(node('span','notice warning tiny',`${enrichmentConflicts.length} 项后续固定资料冲突待复核`));
    const edit = node('button','quiet-button compact','编辑'); edit.type = 'button';
    edit.addEventListener('click', () => openLibraryCardEditor(artifact));
    const regenerate = node('button','quiet-button compact','从原文重生成候选'); regenerate.type = 'button';
    const regenerationStatus = node('p','muted tiny','');
    const regenerationResults = node('div','generation-regeneration-results');
    regenerate.addEventListener('click', () => regenerateCharacterCandidate({
      document_id: artifact.document_id || state.document.id,
      status: 'applied',
      data: { character: artifact.data, citations: [] }
    }, regenerate, regenerationStatus, regenerationResults));
    row.append(edit, regenerate, regenerationStatus, regenerationResults); container.append(row);
  }
  const history = node('details','seed-recovery');
  history.open = Boolean(historyOpen);
  history.append(node('summary','', '待审核角色与最近生成任务'));
  renderGenerationRecovery(history, recovery || {});
  container.append(history);
  filterStoryCards();
  updateChosenRoles();
}

function generationDialogIsRunning() {
  const status = $('#generation-status').textContent;
  return $('#start-character-generation').disabled && /正在准备来源范围|模型任务处理中|正在生成完整资料/u.test(status);
}

function generationTaskSubject(job, candidates) {
  const names = generationCandidatesForJob(job, candidates)
    .map((candidate) => String(candidate.data?.character?.fixed?.name || candidate.data?.character?.name || '').trim())
    .filter(Boolean);
  const requested = job.request?.target_names || job.result?.target_names;
  if (Array.isArray(requested)) names.push(...requested.map((name) => String(name).trim()).filter(Boolean));
  const uniqueNames = [...new Set(names)];
  return uniqueNames.length ? `“${uniqueNames.join('、')}”` : `任务 ${String(job.id || '').slice(0, 8)}`;
}

function createGenerationFreshRunButton(job, subject, statusNode, documentId) {
  if (!['ready', 'failed', 'partial'].includes(job.status)) return null;
  const button = node('button', 'secondary-button compact', `按原范围重新生成：${subject}`);
  button.type = 'button';
  button.addEventListener('click', async () => {
    button.disabled = true;
    statusNode.textContent = `正在读取 ${subject} 的原始生成范围…`;
    let enqueueAttempted = false;
    try {
      const original = await request(`/api/v1/jobs/${encodeURIComponent(job.id)}`);
      const requestData = original.request || {};
      const scope = requestData.scope;
      const parameters = requestData.parameters || {};
      const sourceRevision = requestData.source_revision || scope?.document_revision;
      if (original.kind !== 'generation' || !['ready', 'failed', 'partial'].includes(original.status)
        || requestData.document_id !== documentId || !scope || typeof scope !== 'object' || Array.isArray(scope) || !sourceRevision) {
        throw new Error('原任务没有可复用的角色生成范围，未提交新任务。');
      }
      const body = {
        ...scope,
        document_id: requestData.document_id,
        document_revision: sourceRevision,
        workspace_id: state.workspaceId,
        request_id: crypto.randomUUID(),
        candidate_limit: parameters.candidate_limit,
        profile_policy: 'complete',
        ...(state.story?.id?{story_id:state.story.id,replace_existing:true}:{}),
        max_tokens: parameters.max_tokens,
        temperature: parameters.temperature
      };
      enqueueAttempted = true;
      const queued = await request('/api/v1/generation-jobs', { method: 'POST', body });
      const jobId = String(queued.job_id || queued.id || '');
      if (!jobId) throw new Error('服务端未返回新任务编号；请刷新最近任务确认提交状态。');
      statusNode.textContent = `已为 ${subject} 按原范围创建新任务（${jobId}）；旧候选会保留。`;
      const watchOptions = {
        observerKey: `generation-dialog:${documentId}`,
        statusNode,
        onReady: () => restoreGenerationDialogCandidates(documentId),
        onError: () => restoreGenerationDialogCandidates(documentId),
        onTimeout: () => restoreGenerationDialogCandidates(documentId)
      };
      await loadCardLibrary().catch(() => {});
      watchGenerationJob(jobId, watchOptions);
    } catch (error) {
      const uncertain = enqueueAttempted && generationSubmissionUnknown(error);
      statusNode.textContent = uncertain
        ? `按原范围重新生成的提交结果未知：${error.message} 请刷新候选列表核对，不要直接再次提交。`
        : `按原范围重新生成未提交：${error.message}`;
      appendGenerationFailureDetails(statusNode.parentElement || statusNode, error);
      button.disabled = uncertain;
    }
  });
  return button;
}

async function restoreGenerationDialogCandidates(documentId = state.document?.id) {
  const host = $('#generation-candidates');
  const dialog = $('#character-generation-dialog');
  if (!documentId || !dialog.open) return;
  const showReadError = (error) => {
    if (state.document?.id !== documentId || !dialog.open || generationDialogIsRunning()) return;
    host.querySelector('[data-generation-recovery-error]')?.remove();
    const message = node('p', 'notice warning', `读取待审核角色失败：${error.message}。重新打开生成角色窗口可再次读取。`);
    message.dataset.generationRecoveryError = 'true';
    host.prepend(message);
  };
  if (!state.document || state.document.id !== documentId) return;
  if (generationDialogIsRunning()) return;
  let payload;
  try {
    payload = await request(`/api/v1/generation-candidates?workspace_id=${encodeURIComponent(state.workspaceId)}&document_id=${encodeURIComponent(documentId)}&limit=40`);
  } catch (error) {
    showReadError(error);
    return;
  }
  if (!dialog.open || state.document?.id !== documentId || generationDialogIsRunning()) return;

  const candidates = Array.isArray(payload?.candidates) ? payload.candidates : [];
  const jobs = Array.isArray(payload?.jobs) ? payload.jobs : [];
  const latest = jobs[0] || null;
  host.replaceChildren();
  if (latest?.result?.multi_pick) {
    const known = new Set(candidates.map(c => c.id));
    const missing = (latest.result.candidate_ids || []).filter(id => !known.has(id));
    candidates.push(...await loadGenerationCards(missing, true));
    if (!dialog.open || state.document?.id !== documentId || generationDialogIsRunning()) return;
  }
  if (candidates.length) renderGenerationCandidates(candidates, host, true);
  else if (latest && ['queued','running','validating'].includes(latest.status)) host.append(node('p', 'muted tiny', '任务仍在运行，完成后会自动显示候选。'));

  if (!latest) return;
  const matching = generationCandidatesForJob(latest, candidates);
  let subject = generationTaskSubject(latest, candidates);
  if (subject.startsWith('任务 ') && latest.id) {
    const fullJob = await request(`/api/v1/jobs/${encodeURIComponent(latest.id)}`).catch(() => null);
    if (!dialog.open || state.document?.id !== documentId || generationDialogIsRunning()) return;
    if (fullJob?.request) subject = generationTaskSubject({ ...latest, request: fullJob.request }, candidates);
  }
  if(['ready','partial'].includes(latest.status) && !generationDialogIsRunning()){
    $('#generation-status').textContent='';
    $('#start-character-generation').disabled=false;
  }
  const task = node('details', 'generation-recent');
  task.open = ['failed','partial','running','queued','interrupted_unknown','unknown'].includes(latest.status) || latest.result?.status === 'partial';
  task.append(node('summary', '', ['最近任务',generationJobStatusLabel(latest),subject,generationCoverageText(latest.result?.source_coverage || latest.error?.source_coverage,true)].filter(Boolean).join(' · ')));
  let message;
  if (['ready', 'partial'].includes(latest.status)) message = `${generationJobStatusLabel(latest)}：${generationOutcomeMessage(latest, matching)}`;
  else if (['failed', 'cancelled', 'interrupted_unknown', 'unknown'].includes(latest.status)) message = `${generationJobStatusLabel(latest)}：${formatJobFailure(latest)}`;
  else message = `任务 ${generationJobStatusLabel(latest)}；完成后会在上方显示候选。`;
  const status = node('p', 'muted tiny', message);
  task.append(status);
  const savedCoverage=latest.result?.source_coverage || latest.error?.source_coverage;
  if(savedCoverage)host.prepend(generationCoverageMeter(savedCoverage));
  appendGenerationFailureDetails(task, latest.error || {});
  appendGenerationBatchWarnings(task, jobFailedBatches(latest));
  const retry = createGenerationRetryButton(latest, status, async (retryJobId) => {
    $('#generation-status').textContent='正在重试未完成的任务…';
    status.textContent = `已为 ${subject} 排队重试（${retryJobId}）；完成后会自动显示新候选。`;
  }, {
    observerKey: `generation-dialog:${documentId}`,
    onReady: () => restoreGenerationDialogCandidates(documentId),
    onError: () => restoreGenerationDialogCandidates(documentId),
    onTimeout: () => restoreGenerationDialogCandidates(documentId)
  });
  if (retry) {
    retry.textContent = `${jobHasUnknownProviderResult(latest) ? '确认风险后重试' : '重试'}：${subject}`;
  }
  const actions = node('div', 'inline-actions');
  if (retry) actions.append(retry);
  if(retry && latest.error?.source_coverage?.mode==='extracted' && !jobHasUnknownProviderResult(latest))retry.textContent='重试未完成的提取';
  const freshRun = createGenerationFreshRunButton(latest, subject, status, documentId);
  if (freshRun) actions.append(freshRun);
  if (actions.childElementCount) task.append(actions);
  host.prepend(task);
  if (['queued', 'running', 'validating'].includes(latest.status)) {
    watchGenerationJob(latest.id, {
      statusNode: status,
      observerKey: `generation-dialog:${documentId}`,
      onReady: () => restoreGenerationDialogCandidates(documentId),
      onError: () => restoreGenerationDialogCandidates(documentId),
      onTimeout: () => restoreGenerationDialogCandidates(documentId)
    });
  }
}

const CARD_FORM_FIELDS = Object.freeze({
  'card-name': ['fixed','name'], 'card-role': ['fixed','role'], 'card-gender': ['fixed','gender'],
  'card-age': ['fixed','age'], 'card-mbti': ['fixed','mbti'], 'card-hair-color': ['fixed','hairColor'],
  'card-personality': ['fixed','personalityKeywords'],
  'card-description': ['fixed','description'], 'card-background': ['fixed','background'], 'card-body': ['fixed','body'],
  'card-identity': ['fixed','identityKeywords'], 'card-appearance': ['fixed','appearance'],
  'card-behavior': ['temporary','behavior'],
  'card-expression': ['temporary','expression'], 'card-psychology': ['temporary','psychology'],
  'card-holding-item': ['temporary','holdingItem'],
  'card-attitude': ['variable','attitude'], 'card-hair-style': ['variable','hairStyle'],
  'card-social-identity': ['variable','socialIdentity']
});
const CARD_NESTED_FORM_FIELDS = Object.freeze({
  'card-pose-upper': ['temporary','pose','upper'],
  'card-pose-lower': ['temporary','pose','lower']
});
const CARD_RELATIONSHIP_FIELDS = Object.freeze({ 'card-affection': 'affection', 'card-trust': 'trust', 'card-familiarity': 'familiarity', 'card-obedience': 'obedience' });
const CARD_KEYWORD_FIELDS = new Set(['card-personality', 'card-identity']);
const CHARACTER_FIELD_LABELS = Object.freeze({
  'fixed.name': '姓名', 'fixed.role': '身份', 'fixed.gender': '性别', 'fixed.age': '年龄', 'fixed.mbti': 'MBTI',
  'fixed.hairColor': '发色', 'fixed.personalityKeywords': '性格关键词', 'fixed.description': '角色描述',
  'fixed.background': '背景', 'fixed.identityKeywords': '身份关键词', 'fixed.appearance': '外貌',
  'fixed.body': '身材', 'temporary.location': '当前位置', 'temporary.behavior': '当前行为',
  'temporary.expression': '表情', 'temporary.psychology': '当前心理', 'temporary.pose.upper': '上身姿态',
  'temporary.pose.lower': '下身姿态', 'temporary.holdingItem': '手持物', 'temporary.effects': '特殊状态',
  'variable.attitude': '态度', 'variable.hairStyle': '发型', 'variable.socialIdentity': '当前社会身份',
  'variable.clothing.underwear': '内衣', 'variable.clothing.underpants': '内裤', 'variable.clothing.top': '上装',
  'variable.clothing.bottom': '下装', 'variable.clothing.outerwear': '外套', 'variable.clothing.socks': '袜子',
  'variable.clothing.shoes': '鞋', 'variable.clothing.other': '其他衣着', 'variable.relationship.affection': '好感',
  'variable.relationship.trust': '信任', 'variable.relationship.familiarity': '熟悉度', 'variable.relationship.obedience': '服从',
  'variable.residentLocation': '常住地点', 'variable.memories': '记忆', 'variable.possibilities': '可能性', 'variable.intimacy': '亲密关系记录'
});

function displayCardKeywords(value) {
  return Array.isArray(value) ? value.map((item) => String(item)).join('，') : typeof value === 'string' ? value : '';
}

function parseCardKeywords(value, label) {
  const trimmed = value.trim();
  if (!trimmed) return [];
  if (trimmed.startsWith('[')) {
    let parsed;
    try { parsed = JSON.parse(trimmed); } catch { throw new Error(`${label}请输入逗号分隔文字或合法 JSON 字符串数组。`); }
    if (!Array.isArray(parsed) || parsed.some((item) => typeof item !== 'string')) throw new Error(`${label}的 JSON 格式必须是字符串数组。`);
    return parsed.map((item) => item.trim()).filter(Boolean);
  }
  return trimmed.split(/[,，、;；\r\n]+/u).map((item) => item.trim()).filter(Boolean);
}

function omittedCharacterFieldLabels(fields) {
  if (!Array.isArray(fields)) return [];
  return [...new Set(fields.map((item) => {
    const rawPath = typeof item === 'string' ? item : item?.field_path || item?.field || item?.path;
    if (typeof rawPath !== 'string') return null;
    const path = rawPath.replace(/^(?:character|card)\./u, '');
    return CHARACTER_FIELD_LABELS[path] || '其他角色资料';
  }).filter(Boolean))];
}

function fillCharacterCardForm(payload) {
  const converted = toGroupedCard(payload);
  const card = converted.success ? converted.payload : (payload || {});
  $('#card-id').value = card.id || '';
  for (const [inputId, [group, key]] of Object.entries(CARD_FORM_FIELDS)) {
    const field = $(`#${inputId}`);
    if (field) {
      field.value = CARD_KEYWORD_FIELDS.has(inputId) ? displayCardKeywords(card[group]?.[key]) : String(card[group]?.[key] ?? '');
      field.dataset.initialValue = field.value;
    }
  }
  for (const [inputId, [group, objectKey, key]] of Object.entries(CARD_NESTED_FORM_FIELDS)) {
    const field = $(`#${inputId}`);
    if (field) {
      field.value = String(card[group]?.[objectKey]?.[key] ?? '');
      field.dataset.initialValue = field.value;
    }
  }
  const relationship = card.variable?.relationship || {};
  for (const [inputId, key] of Object.entries(CARD_RELATIONSHIP_FIELDS)) {
    const field = $(`#${inputId}`);
    if (field) { field.value = relationship[key] ?? ''; field.dataset.initialValue = field.value; }
  }
  state.cardPossibilities=createPossibilityEditor($('#card-possibilities'),card.variable?.possibilities,()=>{state.cardEditorSource='form';});
  const memories = Array.isArray(card.variable?.memories) ? card.variable.memories : [];
  const memoriesField = $('#card-memories');
  if (memoriesField) {
    memoriesField.value = memories.map((item) => typeof item === 'string' ? item : item?.text || '').filter(Boolean).join('\n');
    memoriesField.dataset.initialValue = memoriesField.value;
  }
  const effectsField = $('#card-effects-json');
  if (effectsField) { effectsField.value = JSON.stringify(card.temporary?.effects || [], null, 2); effectsField.dataset.initialValue = effectsField.value; }
  state.intimacyLibraryEditor=createIntimacyEditor($('#card-intimacy-editor'),describeIntimacyPartners(card.variable?.intimacy)||{});
  const intimacyField = $('#card-intimacy-json');
  if (intimacyField) { intimacyField.value = JSON.stringify(card.variable?.intimacy || {}, null, 2); intimacyField.dataset.initialValue = intimacyField.value; }
  const extraField = $('#card-extra-json');
  if (extraField) { extraField.value = JSON.stringify(customCharacterExtra(card.extra), null, 2); extraField.dataset.initialValue = extraField.value; }
  const clothing = inspectCharacterClothing(card.variable?.clothing);
  for (const layer of CHARACTER_CLOTHING_LAYERS) {
    const field = $(`#card-clothing-${layer}`);
    if (field) { field.value = clothing.format === 'layered' ? String(clothing.layers[layer] || '') : ''; field.dataset.initialValue = field.value; }
  }
  const clothingNote = $('#card-clothing-legacy-note');
  const clothingConfirmWrap = $('#card-clothing-confirm-wrap');
  const clothingConfirm = $('#card-clothing-confirm-conversion');
  if (clothingConfirm) { clothingConfirm.checked = false; clothingConfirm.dataset.initialValue = 'false'; }
  if (clothingConfirmWrap) clothingConfirmWrap.classList.toggle('hidden', !['legacy', 'invalid'].includes(clothing.format));
  if (clothingNote) {
    clothingNote.classList.toggle('hidden', !['legacy', 'invalid'].includes(clothing.format));
    clothingNote.textContent = clothing.format === 'legacy'
      ? `旧版衣着描述（只读，未猜测分层）：${clothing.legacy_text || '（空）'}`
      : clothing.format === 'invalid' ? `旧衣装值无效，原始资料会保留：${clothing.errors.map((item) => item.message).join('；')}` : '';
  }
}

function syncCharacterCardForm() {
  const editor = $('#character-json-editor');
  const existing = editor.value.trim() ? JSON.parse(editor.value) : null;
  const seed = existing || { cardVersion: 2, schemaVersion: 'rumu-parity-v1', fixed: {}, temporary: {}, variable: {}, extra: {} };
  let card = seed;
  if (existing) {
    const converted = toGroupedCard(existing);
    if (!converted.success) throw new Error(converted.diagnostics.map((item) => item.message).join('；'));
    card = converted.payload;
  }
  card.id = $('#card-id').value.trim() || card.id || crypto.randomUUID();
  card.fixed = card.fixed && typeof card.fixed === 'object' && !Array.isArray(card.fixed) ? card.fixed : {};
  card.temporary = card.temporary && typeof card.temporary === 'object' && !Array.isArray(card.temporary) ? card.temporary : {};
  card.variable = card.variable && typeof card.variable === 'object' && !Array.isArray(card.variable) ? card.variable : {};
  card.extra = card.extra && typeof card.extra === 'object' && !Array.isArray(card.extra) ? card.extra : {};
  for (const [inputId, [group, key]] of Object.entries(CARD_FORM_FIELDS)) {
    const field = $(`#${inputId}`);
    if (!field) continue;
    card[group][key] = CARD_KEYWORD_FIELDS.has(inputId)
      ? parseCardKeywords(field.value, inputId === 'card-personality' ? '性格关键词' : '身份关键词')
      : field.value;
  }
  const pose = card.temporary.pose && typeof card.temporary.pose === 'object' && !Array.isArray(card.temporary.pose)
    ? { ...card.temporary.pose } : {};
  let hasPoseField = false;
  for (const [inputId, [, , key]] of Object.entries(CARD_NESTED_FORM_FIELDS)) {
    const field = $(`#${inputId}`);
    if (!field) continue;
    pose[key] = field.value;
    hasPoseField = true;
  }
  if (hasPoseField) card.temporary.pose = pose;
  const clothingFormat = inspectCharacterClothing(card.variable.clothing).format;
  const layerControls = Object.fromEntries(CHARACTER_CLOTHING_LAYERS.map((layer) => [layer, $(`#card-clothing-${layer}`)]));
  const clothingChanged = Object.values(layerControls).some((field) => field && field.value.trim() !== String(field.dataset.initialValue ?? '').trim())
    || Boolean($('#card-clothing-confirm-conversion')?.checked);
  if (clothingChanged) {
    if (['legacy', 'invalid'].includes(clothingFormat) && !$('#card-clothing-confirm-conversion')?.checked) {
      throw new Error('旧版衣着尚未转换。请确认原文会保留在旧修订后，再按八层编辑。');
    }
    const clothingLayers = Object.fromEntries(CHARACTER_CLOTHING_LAYERS.map((layer) => [layer, layerControls[layer]?.value.trim() || '']));
    const original = card.variable.clothing;
    const preservedExtensions = clothingFormat === 'layered' && original && typeof original === 'object' && !Array.isArray(original)
      ? Object.fromEntries(Object.entries(original).filter(([key]) => !CHARACTER_CLOTHING_LAYERS.includes(key)))
      : {};
    card.variable.clothing = { ...preservedExtensions, ...clothingLayers };
  }
  const relationship = card.variable.relationship && typeof card.variable.relationship === 'object' && !Array.isArray(card.variable.relationship)
    ? { ...card.variable.relationship } : {};
  for (const [inputId, key] of Object.entries(CARD_RELATIONSHIP_FIELDS)) {
    const field = $(`#${inputId}`);
    if (!field) continue;
    const raw = field.value.trim();
    if (!raw) { delete relationship[key]; continue; }
    const number = Number(raw);
    if (!Number.isFinite(number)) throw new Error(`${key} 必须是有效数字。`);
    relationship[key] = number;
  }
  if (Object.keys(relationship).length) card.variable.relationship = relationship;
  else delete card.variable.relationship;
  const memoriesField = $('#card-memories');
  if (memoriesField && memoriesField.value !== memoriesField.dataset.initialValue) {
    card.variable.memories = parseMemoryLines(memoriesField.value,card.variable.memories);
  }
  if(state.cardPossibilities?.changed())card.variable.possibilities=state.cardPossibilities.read();
  const parseCardJson = (id, label, expected) => {
    const field = $(`#${id}`);
    if (!field || !field.value.trim()) return undefined;
    let value;
    try { value = JSON.parse(field.value); }
    catch { throw new Error(`${label}必须是有效 JSON。`); }
    const valid = expected === 'array' ? Array.isArray(value) : value !== null && typeof value === 'object' && !Array.isArray(value);
    if (!valid) throw new Error(`${label}必须是 JSON${expected === 'array' ? '数组' : '对象'}。`);
    return value;
  };
  const effects = parseCardJson('card-effects-json', '特殊状态', 'array');
  if (effects !== undefined) {
    if (effects.length) card.temporary.effects = effects;
    else delete card.temporary.effects;
  }
  const intimacy = state.intimacyLibraryEditor?.changed()?state.intimacyLibraryEditor.read():undefined;
  if (intimacy !== undefined) {
    if (Object.keys(intimacy).length) card.variable.intimacy = intimacy;
    else delete card.variable.intimacy;
  }
  const extra = parseCardJson('card-extra-json', '扩展资料', 'object');
  if (extra !== undefined) {
    if (Object.keys(extra).some((key) => CHARACTER_EXTRA_RESERVED_KEYS.has(key))) throw new Error('chuanshu、legacy 和系统保留键不能通过自定义扩展资料编辑。');
    const internal = Object.fromEntries(Object.entries(card.extra).filter(([key]) => ['chuanshu', 'legacy'].includes(key)));
    card.extra = { ...extra, ...internal };
  }
  editor.value = JSON.stringify(card, null, 2);
  state.cardEditorSource = 'json';
}

for (const input of $$('#character-card-editor input, #character-card-editor textarea')) {
  input.addEventListener('input', () => { if (input.id !== 'character-json-editor') state.cardEditorSource = 'form'; });
}
$('#character-json-editor').addEventListener('input', () => { state.cardEditorSource = 'json'; });
function cardFeedback(message, type = 'info') {
  const target = $('#character-card-editor').open ? $('#card-editor-notice')
    : $('#story-card-picker-dialog').open ? $('#story-card-notice') : null;
  if (!target) return showToast(message, type);
  target.textContent = message;
  target.classList.toggle('error-text', type === 'error');
}

function openLibraryCardEditor(artifact) {
  const dialog = $('#character-card-editor');
  const editor = $('#character-json-editor');
  const data = artifact?.data || {cardVersion:2, schemaVersion:'rumu-parity-v1', id:crypto.randomUUID(), fixed:{}, temporary:{}, variable:{}, extra:{}};
  editor.value = JSON.stringify(data, null, 2);
  if (artifact) editor.dataset.artifactId = artifact.id;
  else delete editor.dataset.artifactId;
  state.cardEditorSource = 'form';
  fillCharacterCardForm(data);
  $('#card-editor-title').textContent = artifact ? '编辑角色卡' : '手动添加角色卡';
  $('#save-character-card').textContent = artifact ? '保存修改' : !state.story ? '保存并选入' : '保存角色卡';
  $('#card-editor-notice').textContent = '';
  dialog.querySelector('.advanced-editor').open = false;
  $('#card-id').readOnly = Boolean(artifact);
  dialog.showModal();
  dialog.querySelector('.seed-card-scroll').scrollTop = 0;
}
$('#sync-character-card-form').addEventListener('click', () => {
  try { syncCharacterCardForm(); cardFeedback('表单已同步到完整角色卡数据。'); }
  catch (error) { cardFeedback(error instanceof SyntaxError ? '角色卡 JSON 格式无效。' : error.message, 'error'); }
});
$('#new-character-card').addEventListener('click', () => openLibraryCardEditor());
// Selecting a source book never opens it in the reader or moves a story.
// An explicit regex choice can override the corresponding chapter selection.
const generationBooks=new Map();
let generationDirectory='',generationDirectoryRead=0;
function resetGenerationBooks() {
  generationBooks.clear();
  generationDirectory='';
  ++generationDirectoryRead;
  $('#generation-book-scope').setAttribute('aria-expanded','false');
  setHidden($('#generation-scope-books'));
  invalidateGenerationScope();
}
function generationBookEntry(book) {
  let item=generationBooks.get(book.id);
  if(!item || item.revision!==book.source_revision) {
    item={revision:book.source_revision,selected:[],excluded:[],rows:null,regex:null};
    generationBooks.set(book.id,item);
  }
  return item;
}
function scopedGenerationBooks() {
  const list=state.documents.filter(doc=>doc.id!==state.document?.id && (!doc.status || doc.status==='ready'));
  return state.document?[state.document,...list]:[];
}
function hasGenerationChapters(item) { return Boolean(item.selected.length || item.excluded.length); }
function generationBookChoices() {
  return scopedGenerationBooks().map(book=>{
    const item=generationBookEntry(book);
    return {book,item,checked:item.regex ?? hasGenerationChapters(item)};
  });
}
function generationChapterIndices(item) {
  return effectiveChapters(item.rows||[],item.selected,item.excluded);
}
function updateGenerationBooks() {
  const choices=generationBookChoices();
  const checked=choices.filter(x=>x.checked);
  const chapters=choices.filter(x=>hasGenerationChapters(x.item));
  const scopeButton=$('#generation-book-scope');
  scopeButton.textContent='作品范围 · '+(checked.length?checked.length+' 部':'当前作品');
  const multi=choices.length>1;
  setHidden(scopeButton,!multi);
  setHidden($('#generation-book-bar'),!multi);
  if(!multi) {
    setHidden($('#generation-scope-books'));
    scopeButton.setAttribute('aria-expanded','false');
  }
  const count=chapters.reduce((n,x)=>n+generationChapterIndices(x.item).length,0);
  const skipped=chapters.reduce((n,x)=>n+x.item.excluded.length,0);
  $('#generation-range-label').textContent='章节范围 · '+(chapters.length ?
    (multi?chapters.length+' 部作品 · ':'')+(skipped?'使用 '+count+' 章 · 排除 '+skipped+' 章':'已选 '+count+' 章'):'未限章节');
  setHidden($('#generation-chapter-reset'),!chapters.length);
  const useRegex=Boolean($('#generation-terms').value.trim());
  const targets=useRegex ? (checked.length?checked:choices.slice(0,1)) : chapters;
  const titles=targets.map(({book})=>'《'+book.title+'》');
  const hint=$('#generation-books-hint');
  setHidden(hint,!multi);
  hint.textContent=targets.length
    ? (useRegex?'正则搜索 ':'合并选章 ')+titles.slice(0,3).join('、')+(titles.length>3?' 等 '+titles.length+' 部':'')
    : '不填正则时，只合并下方勾选的章节。';
  hint.title=titles.join('、');
  const checkboxes=$$('#generation-book-checks input');
  const options=$('#generation-chapter-book').options;
  choices.forEach(({book,item,checked},index)=>{
    if(checkboxes[index])checkboxes[index].checked=checked;
    const summary=hasGenerationChapters(item)?' · '+generationChapterIndices(item).length+' 章':'';
    if(options[index])options[index].textContent=book.title+(book.id===state.document.id?'（当前阅读）':'')+summary;
  });
}
function showGenerationDirectory(book,rows) {
  const item=generationBookEntry(book);
  item.rows=rows;
  const picker=createChapterPicker({chapters:rows,selectedIndices:item.selected,excludedIndices:item.excluded,label:'选择角色生成章节'});
  item.selected=picker.getSelected();
  item.excluded=picker.getExcluded();
  picker.element.addEventListener('chapter-selection-change',()=>{
    const had=hasGenerationChapters(item);
    item.selected=picker.getSelected();
    item.excluded=picker.getExcluded();
    if(!had && item.regex===false && hasGenerationChapters(item))item.regex=null;
    updateGenerationBooks();
    invalidateGenerationScope();
  });
  $('#generation-chapters').replaceChildren(picker.element);
  updateGenerationBooks();
}
async function loadGenerationDirectory(id) {
  const book=scopedGenerationBooks().find(doc=>doc.id===id);
  if(!book)return;
  generationDirectory=id;
  const read=++generationDirectoryRead;
  const current=()=>read===generationDirectoryRead && generationDirectory===id;
  const host=$('#generation-chapters');
  const item=generationBookEntry(book);
  if(id===state.document?.id && directoryMatches(book.source_revision))return showGenerationDirectory(book,state.chapters);
  if(item.rows)return showGenerationDirectory(book,item.rows);
  host.replaceChildren(node('p','hint','正在加载《'+book.title+'》的目录…'));
  try {
    const rows=await fetchChapterDirectory(book.id,current);
    if(!current() || !rows)return;
    if(rows.length && rows[0].source_revision!==book.source_revision)
      throw new Error('作品目录已更新，请刷新后重新选择。');
    showGenerationDirectory(book,rows);
  } catch(error) {
    if(!current())return;
    const retry=node('button','quiet-button compact','重新加载目录');
    retry.type='button';
    retry.onclick=()=>loadGenerationDirectory(id);
    host.replaceChildren(node('p','hint',error.message),retry);
  }
}
function fillGenerationChapters() {
  if(!state.document)return;
  const books=scopedGenerationBooks();
  const select=$('#generation-chapter-book');
  const checks=$('#generation-book-checks');
  select.replaceChildren();
  checks.replaceChildren();
  for(const book of books) {
    select.append(option(book.id,book.title));
    const row=node('label');
    const input=document.createElement('input');
    input.type='checkbox';
    input.value=book.id;
    input.addEventListener('change',()=>{
      generationBookEntry(book).regex=input.checked;
      updateGenerationBooks();
      invalidateGenerationScope();
    });
    row.append(input,node('span','',book.title));
    if(book.id===state.document.id)row.append(node('small','','当前阅读'));
    checks.append(row);
  }
  select.value=books.some(book=>book.id===generationDirectory)?generationDirectory:state.document.id;
  updateGenerationBooks();
  void loadGenerationDirectory(select.value);
}
$('#generation-chapter-book').addEventListener('change',event=>loadGenerationDirectory(event.target.value));
$('#generation-book-scope').addEventListener('click',event=>{
  const open=event.currentTarget.getAttribute('aria-expanded')!=='true';
  event.currentTarget.setAttribute('aria-expanded',String(open));
  setHidden($('#generation-scope-books'),!open);
});
for(const [button,checked] of [['generation-all-books',true],['generation-default-book',false]]) {
  $('#'+button).addEventListener('click',()=>{
    for(const {item} of generationBookChoices())item.regex=checked;
    updateGenerationBooks();
    invalidateGenerationScope();
  });
}
$('#generation-chapter-reset').addEventListener('click',()=>{
  for(const item of generationBooks.values()){item.selected=[];item.excluded=[];}
  invalidateGenerationScope();
  fillGenerationChapters();
});
$('#generation-terms').addEventListener('input',updateGenerationBooks);
function escapeRegexLiteral(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
}
function generationNames() {
  const names = $('#generation-target-names').value.split(/[\r\n,，、;；]+/u).map(s => s.trim()).filter(Boolean);
  return { names: [...new Set(names)], entered: names.length };
}
function updateGenerationPlan() {
  const { names, entered } = generationNames();
  const limit = $('#generation-candidate-limit');
  limit.readOnly = names.length > 0;
  if (names.length) limit.value = String(names.length);
  const retries = Number($('#generation-retry-count').value);
  const count = Number(limit.value);
  const pick = $('#generation-multi-pick').checked;
  const hint = $('#generation-plan-summary');
  const duplicate = (entered > names.length ? '同名已合并。' : '')+(count>1?'一次请求多人，漏人或缺项会单独补齐。':'');
  hint.textContent = duplicate + (pick
    ? '每轮 ' + count + ' 人，共 ' + (retries+1) + ' 轮，最多 ' + (count*(retries+1)) + ' 张。每轮都会调用模型并计费，最后选择版本。'
    : '凑齐 ' + count + ' 人即停。' + (retries ? '无新增时最多再试 ' + retries + ' 轮。' : '仅一轮，有新增时仍会补缺。'));
  hint.closest('.generation-plan').classList.toggle('picking', pick);
}
for (const id of ['target-names','candidate-limit','retry-count','multi-pick']) {
  $('#generation-' + id).addEventListener('input', updateGenerationPlan);
}
updateGenerationPlan();
function generationScope() {
  if (!state.document) throw new Error('先选择一部作品。');
  const targetNames=generationNames().names;
  const terms=$('#generation-terms').value.split(/[\r\n]+/u).map(term=>term.trim()).filter(Boolean);
  const choices=generationBookChoices();
  const sources=choices.filter(({checked,item})=>terms.length?checked:hasGenerationChapters(item));
  if(!sources.length) {
    if(!terms.length)throw new Error('请选择至少一章，或填写一个正则条件。');
    sources.push(choices[0]);
  }
  const books=sources.map(({book,item})=>{
    const selected=generationChapterIndices(item);
    if(item.excluded.length && !selected.length)throw new Error('《'+book.title+'》排除后没有可用章节，请取消部分排除。');
    return {document_id:book.id,document_revision:book.source_revision,selected_chapter_indices:selected};
  });
  const anchor=books.find(entry=>entry.document_id===state.document.id);
  return {
    document_id:state.document.id,
    document_revision:state.document.source_revision,
    workspace_id:state.workspaceId,
    mode:'combined',
    selected_chapter_indices:anchor?.selected_chapter_indices||[],
    ...(books.length>1 || !anchor ? {source_books:books}:{}),
    ...(targetNames.length ? { target_names: targetNames } : {}),
    keyword_spec: {
      patterns: terms,
      left_chars: Math.max(0, Math.min(20000, Number($('#generation-left')?.value ?? 500) || 0)),
      right_chars: Math.max(0, Math.min(20000, Number($('#generation-right')?.value ?? 500) || 0)),
      align_mode: terms.length ? 'exact' : 'chapter'
    },
    context_window: generationContextWindow()
  };
}
$('#character-generation-panel').addEventListener('toggle', () => {
  if ($('#character-generation-panel').open) {
    fillGenerationChapters();
    loadConnections().catch((error) => showToast(error.message, 'error'));
  }
});
let savingGenerationModel = false;
$('#generation-connection')?.addEventListener('change', async event => {
  const select = event.currentTarget;
  const id = select.value;
  ++connectionRead;
  savingGenerationModel = select.disabled = true;
  updateGenerationAiParamsPreview();
  try {
    await request('/api/v1/connections/generation/default',{method:'PATCH',body:{connection_id:id}});
    for (const row of state.connections) row.generation_custom = row.id === id;
    showToast(id ? '已保存角色专用连接。' : '角色生成已跟随实时对话。');
  } catch (error) {
    select.value = state.connections.find(c=>c.generation_custom)?.id || '';
    showToast(error.message,'error');
  } finally {
    savingGenerationModel = select.disabled = false;
    updateGenerationAiParamsPreview();
  }
});
$('#generation-target-clear').addEventListener('click', () => {
  invalidateGenerationScope();
  state.generationTargetNames = [];
  $('#generation-target-names').value = '';
  $('#generation-target-hint').classList.add('hidden');
  $('#generation-target-clear').classList.add('hidden');
  $('#generation-terms').value = '';
  const extraPromptInput = $('#generation-extra-prompt');
  if (extraPromptInput) extraPromptInput.value = '';
  $('#generation-candidate-limit').value = '1';
  updateGenerationPlan();
});
function updateGenerationAiParamsPreview() {
  const connSelect = $('#generation-connection');
  const activeConn = state.connections.find((c) => c.id === connSelect?.value) || state.connections.find((c) => c.story_default);
  const modelName = activeConn?.chat_model || '未配置可用连接';
  const modelInput = $('#generation-model-display');
  if (modelInput) modelInput.value = modelName;
}

let generationScopeVersion=0;
function invalidateGenerationScope(){
  generationScopeVersion++;
  $('#generation-scope-preview').classList.add('hidden');
  $('#generation-scope-text-content').replaceChildren();
  $('#generation-scope-summary-text').textContent='';
  $('#generation-book-results').replaceChildren();
}
for(const field of ['terms','left','right']) $('#generation-'+field).addEventListener('input',invalidateGenerationScope);
$('#preview-generation-scope').addEventListener('click', async () => {
  const button=$('#preview-generation-scope');
  if(button.disabled) return;
  const previous=button.textContent;
  button.disabled=true; button.textContent='正在拼接原文…';
  invalidateGenerationScope();
  const version=generationScopeVersion;
  try {
    const preview = await request('/api/v1/source-scopes/preview', { method: 'POST', body: {...generationScope(),compact_preview:true} });
    if (version!==generationScopeVersion) return;
    const message = [preview.unique_hit_count?preview.unique_hit_count+' 次命中':'',preview.merged_range_count+' 段原文',preview.total_chars.toLocaleString('zh-CN')+' 字','预览未调用模型'].filter(Boolean).join(' · ');
    const titles=new Map();
    const results=$('#generation-book-results');
    for(const book of preview.source_books||[]) {
      titles.set(book.document_id,book.title);
      const row=node('div');
      const counts=[preview.patterns?.length ? book.unique_hit_count+' 次命中' : '',
        book.merged_range_count+' 段',book.total_chars.toLocaleString('zh-CN')+' 字'].filter(Boolean);
      row.append(node('strong','','《'+book.title+'》'),node('span','muted',counts.join(' · ')));
      results.append(row);
    }
    const summaryP = $('#generation-scope-summary-text');
    if (summaryP) summaryP.textContent = (titles.size?titles.size+' 部作品 · ':'')+message;
    else $('#generation-scope-preview').textContent = message;

    const details = $('#generation-scope-text-details');
    const content = $('#generation-scope-text-content');
    const summaryBtn = $('#generation-scope-details-summary');
    if (details && content) {
      content.replaceChildren();
      const ranges = preview.ranges || [];
      if (ranges.length) {
        if (summaryBtn) summaryBtn.textContent = `点击展开/折叠查看所选范围原文整体内容（共 ${preview.merged_range_count} 段，${preview.total_chars} 字符）`;
        let offset=0;
        function renderNext() {
          const end=Math.min(offset+40,ranges.length);
          for (;offset<end;offset++) {
            const range=ranges[offset];
          const block = node('div', 'generation-scope-chapter-block');
          const header = node('div', 'generation-scope-chapter-title');
          if(titles.has(range.document_id))header.append(node('strong','','《'+titles.get(range.document_id)+'》'));
          header.append(node('strong', '', range.chapter_title || `第 ${range.chapter_index} 章`), node('span', 'tiny muted', `（范围：${range.start} - ${range.end}，${range.char_count} 字符）`));
          const textDiv = node('div', 'generation-scope-range-text', range.text || '');
          block.append(header, textDiv);
          content.append(block);
          }
          if (offset<ranges.length) {
            const more=node('button','secondary','继续查看后面的原文');
            more.type='button';
            more.onclick=()=>{more.remove();renderNext();};
            content.append(more);
          }
        }
        renderNext();
        details.open = true;
      } else {
        if (summaryBtn) summaryBtn.textContent = '暂无原文内容';
      }
    }
    $('#generation-scope-preview').classList.remove('hidden');
  } catch (error) {
    const summaryP = $('#generation-scope-summary-text');
    if(version!==generationScopeVersion)return;
    $('#generation-scope-text-details').open=false;
    $('#generation-scope-details-summary').textContent='暂无原文内容';
    if (summaryP) summaryP.textContent = error.message;
    else $('#generation-scope-preview').textContent = error.message;
    $('#generation-scope-preview').classList.remove('hidden');
  } finally { button.disabled=false; button.textContent=previous; }
});

let cachedPrompts = null;
let promptLoading;
const generationPrompt = $('#generation-system-prompt');
const promptNote = $('#generation-prompt-note');
const saveGenerationPrompt = $('#generation-save-prompt-btn');
let generationDraft = false;
function syncPrompts(data) {
  if (cachedPrompts && data.revision < cachedPrompts.revision) return cachedPrompts;
  const templates = data.templates || data.definitions || {};
  cachedPrompts = { ...data, definitions: templates, templates };
  if (!generationDraft && templates.character_generation) {
    generationPrompt.value = templates.character_generation.value;
    promptNote.textContent = '编辑仅用于下一次生成。保存为默认后，后续新任务都会使用。';
  }
  return cachedPrompts;
}
async function getPromptsSnapshot(reload = false) {
  if (!reload && cachedPrompts) return cachedPrompts;
  promptLoading ??= request('/api/v1/prompts').then(syncPrompts).finally(() => { promptLoading = null; });
  try { return await promptLoading; }
  catch { return cachedPrompts || { definitions: {}, templates: {} }; }
}
async function ensureGenerationPromptLoaded() {
  const data = await getPromptsSnapshot(!generationDraft);
  if (!data.templates.character_generation) promptNote.textContent = '未能读取默认提示词，请重新展开高级设置。';
}
function markGenerationDraft() {
  generationDraft = generationPrompt.value !== cachedPrompts?.templates.character_generation?.value;
  promptNote.textContent = !generationDraft ? '当前使用已保存的默认提示词。'
    : generationPrompt.value.trim() ? '仅下次生成使用。点击“保存为默认”可长期保留。' : '下次生成将不发送角色模板。清空不能保存为默认。';
}
generationPrompt.addEventListener('input', markGenerationDraft);
$('#generation-reset-prompt-btn').addEventListener('click', async () => {
  const item = (await getPromptsSnapshot()).templates.character_generation;
  if (!item) return showToast('无法读取内置提示词。', 'error');
  generationPrompt.value = item.default;
  markGenerationDraft();
});
saveGenerationPrompt.addEventListener('click', async () => {
  const value = generationPrompt.value;
  if (!value.trim()) return showToast('默认提示词不能为空。', 'error');
  saveGenerationPrompt.disabled = true;
  try {
    const current = await getPromptsSnapshot();
    const item = current.templates.character_generation;
    if (!item) throw new Error('请重新打开高级设置后再保存。');
    const saved = await request('/api/v1/prompts', {
      method:'PUT', body:{ base_revision:current.revision, templates:{ character_generation:value === item.default ? null : value } }
    });
    if (generationPrompt.value === value) generationDraft = false;
    syncPrompts(saved);
    if (!generationDraft) promptNote.textContent = '已保存为默认，后续新任务都会使用。';
    showToast('角色生成提示词已保存。');
  } catch (error) {
    showToast(error.message, 'error');
  } finally { saveGenerationPrompt.disabled = false; }
});

function taskThinking(enabled,effort,budget) {
  return enabled===true
    ? {enable_thinking:true,thinking_effort:effort||'auto',thinking_budget:Number(budget)||null}
    : {enable_thinking:false,thinking_effort:'none',thinking_budget:null};
}
function generationThinking() {
  return taskThinking($('#generation-enable-thinking').checked,$('#generation-thinking-effort').value,$('#generation-thinking-budget').value);
}
function syncGenerationThinking() {
  const off=!$('#generation-enable-thinking').checked;
  const effort=$('#generation-thinking-effort');
  effort.disabled=off || effort.options.length<2;
  $('#generation-thinking-budget').disabled=off;
}
$('#generation-enable-thinking').addEventListener('change',syncGenerationThinking);
syncGenerationThinking();

const contextHint=$('#generation-source-help').textContent;
function generationContextWindow() {
  const input=$('#generation-context-window'), raw=input.value.trim();
  const parts=/^([0-9]+)\s*([kKmM]?)$/.exec(raw);
  const tokens=parts ? Number(parts[1])*({k:1024,m:1048576}[parts[2].toLowerCase()]||1) : NaN;
  const invalid=raw && !Number.isSafeInteger(tokens);
  const tooSmall=raw && tokens<1024;
  input.setCustomValidity(invalid?'请填 8192、8K 这样的整数上限，或留空自动适配。':'');
  $('#generation-source-help').textContent=invalid ? input.validationMessage
    : tooSmall ? raw+' 小于 1024 tokens，将自动适配。若指千，请加 K，例如 4K。'
    : raw ? '本次上限 '+tokens.toLocaleString('zh-CN')+' tokens，包含提示词、原文和输出。' : contextHint;
  return !invalid && !tooSmall && raw ? tokens : undefined;
}
$('#generation-context-window').addEventListener('input',generationContextWindow);
$('#generation-ai-params-details')?.addEventListener('toggle', (e) => {
  if (e.target.open) ensureGenerationPromptLoaded();
});
$('#character-generation-panel')?.addEventListener('toggle', (e) => {
  if (e.target.open) ensureGenerationPromptLoaded();
});
$('#open-character-generation')?.addEventListener('click', () => {
  ensureGenerationPromptLoaded();
});

$('#start-character-generation').addEventListener('click', async () => {
  const button = $('#start-character-generation');
  updateGenerationPlan();
  const contextWindow=$('#generation-context-window');
  generationContextWindow();
  if(!contextWindow.checkValidity()) {
    $('#generation-ai-params-details').open=true;
    contextWindow.focus(); contextWindow.reportValidity(); return;
  }
  for (const id of ['retry-count','candidate-limit','left','right']) {
    const input = $('#generation-' + id);
    if (!input.reportValidity() || input.value === '' || !Number.isSafeInteger(Number(input.value))) {
      input.focus();
      showToast('请填写有效的整数。', 'error');
      return;
    }
  }
  const retries = Number($('#generation-retry-count').value);
  const multiPick = $('#generation-multi-pick').checked;
  button.disabled = true;
  $('#generation-candidates').replaceChildren();

  const submitGeneration = async () => {
    let enqueueAttempted = false;
    let enqueued = false;
    const retryPrefix = multiPick ? '多轮挑选 · 共 ' + (1+retries) + ' 轮 · ' : '';
    $('#generation-status').textContent = `${retryPrefix}正在准备来源范围…`;

    try {
      const scope = generationScope();
      const scopeVersion=generationScopeVersion;
      const storyId=state.story?.id;
      if (!state.connections.length) await loadConnections();
      if(scopeVersion!==generationScopeVersion || state.workspaceId!==scope.workspace_id ||
         state.document?.id!==scope.document_id || state.story?.id!==storyId)
        throw new Error('作品或生成范围已切换，请核对后再生成。');
      if (savingGenerationModel) throw new Error('正在保存模型设置，请稍后再生成。');
      const customPrompt = generationDraft ? generationPrompt.value : undefined;
      const extraPrompt = $('#generation-extra-prompt')?.value?.trim();
      const maxTok = Number($('#generation-max-tokens')?.value);
      enqueueAttempted = true;
      const queued = await request('/api/v1/generation-jobs', {
        method: 'POST',
        body: {
          ...scope,
          profile_policy: 'complete',
          retry_count: retries,
          multi_pick: multiPick,
          ...(typeof customPrompt === 'string' ? { custom_system_prompt: customPrompt } : {}),
          ...(extraPrompt ? { local_prompt: extraPrompt } : {}),
          ...(state.story?.document_id === state.document?.id ? { story_id: state.story.id } : {}),
          request_id: crypto.randomUUID(),
          candidate_limit: Number($('#generation-candidate-limit').value),
          temperature: Number($('#generation-temperature')?.value) || 0.7,
          top_p: Number($('#generation-top-p')?.value) || 0.95,
          max_tokens: maxTok === 0 ? 0 : (maxTok || 0),
          ...generationThinking()
        }
      });
      enqueued = true;
      if (customPrompt !== undefined && generationPrompt.value === customPrompt) {
        generationDraft = false;
        generationPrompt.value = cachedPrompts?.templates.character_generation?.value || '';
        promptNote.textContent = '本次修改已随任务提交，下次将使用默认提示词。';
      }
      $('#generation-status').textContent = `${retryPrefix}正在生成完整资料；候选生成后请在下方预览并确认应用。`;

      const pending = {
        kind: 'generation',
        node: $('#generation-status'),
        startedAt: Date.now(),
        progressText: retryPrefix + '正在生成完整资料',
        onReady: async () => {
          const job = await request(`/api/v1/jobs/${encodeURIComponent(queued.job_id)}`);
          if (state.workspaceId!==scope.workspace_id || state.document?.id !== scope.document_id || state.story?.id!==storyId) { button.disabled=false; return; }
          const ids = job.result?.candidate_ids || [];
          const candidates = await loadGenerationCards(ids);
          if (state.workspaceId!==scope.workspace_id || state.document?.id !== scope.document_id || state.story?.id!==storyId) { button.disabled=false; return; }
          state.hasCharacterNotification = true;
          updateMobileContextLabel();
          showToast('已生成 '+candidates.length+' 张候选，可预览、修改或选用。');
          renderGenerationCandidates(candidates);
          if($('#character-generation-dialog').open)$('#character-generation-host').scrollTop=0;
          $('#generation-status').textContent = [generationOutcomeMessage(job, candidates), generationApplicationOutcomeMessage(job, candidates)].filter(Boolean).join(' ');
          appendGenerationBatchWarnings($('#generation-candidates'), jobFailedBatches(job));
          button.disabled = false;
          await loadCardLibrary();
        },
        onError: async (error) => {
          const uncertain = generationOutcomeUnknown(error);
          $('#generation-status').textContent = uncertain
            ? `${error.message} 任务编号：${queued.job_id}。请从作品角色卡最近任务核对结果，再显式重试。`
            : error.message;
          if(error.sourceCoverage) $('#generation-status').textContent+=' · '+generationCoverageText(error.sourceCoverage);
          appendGenerationFailureDetails($('#generation-candidates'), error);
          button.disabled = uncertain;
          await Promise.all([loadCardLibrary().catch(()=>{}),restoreGenerationDialogCandidates(scope.document_id)]);
          if(state.document?.id===scope.document_id && $('#character-generation-dialog').open)$('#character-generation-host').scrollTop=0;
        },
        onTimeout: (error) => {
          $('#generation-status').textContent = `${error.message} 任务编号：${queued.job_id}`;
          if(error.sourceCoverage) $('#generation-status').textContent+=' · '+generationCoverageText(error.sourceCoverage);
          appendGenerationFailureDetails($('#generation-candidates'), error);
          button.disabled = false;
        }
      };
      trackPendingJob(queued.job_id, pending);
      await loadCardLibrary().catch(() => {});
      waitForJob(queued.job_id, pending);
    } catch (error) {
      const uncertain = enqueued ? generationOutcomeUnknown(error) : enqueueAttempted && generationSubmissionUnknown(error);
      $('#generation-status').textContent = uncertain
        ? `请求提交结果未知：${error.message} 请刷新作品角色卡最近任务核对，不要再次直接提交。`
        : error.message;
      button.disabled = uncertain;
      if (uncertain) await loadCardLibrary().catch(() => {});
    }
  };

  submitGeneration();
});
async function loadGenerationCards(ids, skipDeleted = false) {
  const result = [];
  for (let i = 0; i < ids.length; i += 8) {
    const rows = await Promise.all(ids.slice(i, i+8).map(async id => {
      try { return await request('/api/v1/candidates/' + encodeURIComponent(id)); }
      catch (error) { if (skipDeleted && error.status === 404) return null; throw error; }
    }));
    result.push(...rows.filter(Boolean));
  }
  return result;
}

function generationRoundLabel(candidate) {
  const source = candidate.data?.source;
  return source?.multi_pick ? ' · 第 ' + source.round + ' 轮' : '';
}

function renderRoundPicker(candidates, host, onSaved) {
  const groups = new Map();
  for (const c of candidates) {
    const name = c.data.character.fixed.name;
    if (!groups.has(name)) groups.set(name, []);
    groups.get(name).push(c);
  }
  const panel = node('section', 'generation-round-picker');
  const selected = new Map();
  const save = node('button', 'primary-button compact');
  save.type = 'button';
  const sync = () => {
    save.textContent = '保存所选到作品角色卡（' + selected.size + '）';
    save.disabled = selected.size === 0;
  };
  panel.append(node('strong', '', '按角色挑选版本'), node('p', 'hint', '每人可选一个版本，也可以跳过。其余版本保留在候选仓库。'));
  for (const [name, versions] of [...groups].sort(([a],[b]) => a.localeCompare(b, 'zh-CN', { numeric:true }))) {
    const row = node('fieldset', 'generation-versions');
    row.append(node('legend', '', name));
    for (const c of versions.sort((a,b) => a.data.source.round - b.data.source.round)) {
      const option = node('div', 'generation-version');
      const label = node('label', 'generation-pick-switch');
      const box = node('input');
      box.type = 'checkbox';
      box.disabled = c.status !== 'ready';
      box.setAttribute('aria-label', '选择' + name + generationRoundLabel(c));
      box.addEventListener('change', () => {
        const previous = selected.get(name);
        if (previous && previous.box !== box) previous.box.checked = false;
        if (box.checked) selected.set(name, { c, box });
        else selected.delete(name);
        sync();
      });
      const fixed = c.data.character.fixed;
      label.append(box, node('span', '', '第 ' + c.data.source.round + ' 轮' + (c.status === 'applied' ? ' · 已保存' : '')));
      const preview = node('button', 'quiet-button compact', '查看完整资料');
      preview.type = 'button';
      preview.onclick = () => showGenerationCandidateEvidence(c);
      option.append(label, node('p', 'tiny', fixed.description || fixed.background || fixed.role), preview);
      row.append(option);
    }
    panel.append(row);
  }
  sync();
  save.onclick = async () => {
    const choices = [...selected.entries()];
    if (!choices.length || save.disabled) return;
    const labels = choices.map(([name, {c}]) => name + generationRoundLabel(c)).join('、');
    if (!await askConfirm('保存所选版本？', labels + '。同名作品卡将保存为新修订，当前故事保持不变。', '确认保存')) return;
    save.disabled = true;
    const boxes = [...panel.querySelectorAll('input:enabled')];
    boxes.forEach(box => { box.disabled = true; });
    try {
      for (const [name, {c,box}] of choices) {
        if (state.document?.id !== c.document_id) throw new Error('作品已切换，剩余候选未保存。');
        const current = await request('/api/v1/candidates/' + encodeURIComponent(c.id));
        if (current.status !== 'ready' || current.data_hash !== c.data_hash) throw new Error(name + ' 的候选已变化，请重新预览。');
        const result = await applyCharacterCandidate(c);
        c.status = 'applied';
        c.data.application = result.application || { artifact_id: result.artifact_id };
        box.checked = false;
        box.closest('label').querySelector('span').textContent += ' · 已保存';
        selected.delete(name);
      }
      showToast('已保存 ' + choices.length + ' 张作品角色卡。');
      onSaved();
    } catch (error) {
      showToast('已保存 ' + (choices.length - selected.size) + ' 张。' + error.message, 'error');
    } finally {
      boxes.forEach(box => { if (!box.closest('label').textContent.includes('已保存')) box.disabled = false; });
      sync();
    }
  };
  panel.append(save);
  host.append(panel);
}

function renderGenerationCandidates(candidates, container = $('#generation-candidates'), history = false) {
  container.replaceChildren();
  if (!candidates.length) { container.append(node('p', 'muted tiny', '任务完成，但没有生成候选。')); return; }

  
  const picking = candidates.filter(c => c.data?.source?.multi_pick && c.data.character?.fixed?.name);
  const byJob = new Map();
  for (const candidate of picking) {
    const key = candidate.data.job_id;
    if (!byJob.has(key)) byJob.set(key, []);
    byJob.get(key).push(candidate);
  }
  for (const group of byJob.values()) {
    const section = node('details', 'generation-choice-group');
    section.open = !history && byJob.size === 1;
    const when = new Date(group[0].created_at).toLocaleString('zh-CN', {month:'numeric',day:'numeric',hour:'2-digit',minute:'2-digit'});
    section.append(node('summary', '', '挑选版本 · ' + group.length + ' 张 · ' + when));
    const renderPicker = () => {
      if (!section.querySelector('.generation-round-picker')) renderRoundPicker(group, section, () => renderGenerationCandidates(candidates,container,history));
    };
    section.ontoggle = () => { if (section.open) renderPicker(); };
    if (section.open) renderPicker();
    container.append(section);
  }
  if(!history && candidates[0]?.data?.source?.source_coverage) container.prepend(generationCoverageMeter(candidates[0].data.source.source_coverage));
  const toolbar = node('div', 'generation-candidates-toolbar');
  const countLabel = node('span', 'tiny font-medium', `角色候选 · ${candidates.length} 张`);
  const actionsGroup = node('div', 'generation-toolbar-actions');
  
  const cardsList = node('div', 'generation-candidates-list');
  // 按照用户明确要求：收起是指把它们都给完全不显示！默认保持收起不占屏幕
  cardsList.hidden = true;
  cardsList.style.display = 'none';

  const toggleAllDisplayBtn = node('button', 'secondary-button compact', `👁️ 展开候选 (${candidates.length})`);
  toggleAllDisplayBtn.type = 'button';
  toggleAllDisplayBtn.title = '展开查看候选卡片列表';
  toggleAllDisplayBtn.addEventListener('click', () => {
    if (cardsList.hidden) {
      cardsList.hidden = false;
      cardsList.style.display = 'grid';
      toggleAllDisplayBtn.textContent = '🙈 收起候选（不显示）';
    } else {
      cardsList.hidden = true;
      cardsList.style.display = 'none';
      toggleAllDisplayBtn.textContent = `👁️ 展开候选 (${candidates.length})`;
    }
  });

  const openDepotBtn = node('button', 'primary-button compact', '📦 打开候选仓库');
  openDepotBtn.type = 'button';
  openDepotBtn.title = '打开候选仓库独立窗口（支持全量搜索、筛选、删除、采纳）';
  openDepotBtn.addEventListener('click', openCandidateDepot);

  actionsGroup.append(toggleAllDisplayBtn, openDepotBtn);
  toolbar.append(countLabel, actionsGroup);
  container.append(toolbar, cardsList);
  for (const candidate of candidates) {
    const data = candidate.data || {};
    const card = node('article', 'generation-candidate');
    card.dataset.generationCandidateId = String(candidate.id || '');
    card.dataset.generationJobId = String(candidate.job_id || data.job_id || '');
    const name = data.character?.fixed?.name || data.character?.name || data.logical_key || '未命名角色';
    const candidateStoryId = state.story?.id;
    const belongsToStory = state.story?.document_id === candidate.document_id;
    const storyCharacterMatch = belongsToStory
      ? matchStoryRosterCharacter(state.story.state.world.characters || [], data.character)
      : { kind: 'none', count: 0 };
    const alreadyInStory = storyCharacterMatch.kind !== 'none';
    const status = candidate.status === 'ready' ? '完整候选' : candidate.status === 'partial' ? '部分候选（不可应用）' : candidate.status === 'applied' ? '已应用' : candidate.status;
    const candidateName = String(data.character?.fixed?.name || data.character?.name || '').trim().toLocaleLowerCase();
    const existingArtifact = (state.artifacts || []).some((artifact) => artifact.logical_key === data.logical_key
      || (candidateName && String(artifact.data?.fixed?.name || artifact.data?.name || '').trim().toLocaleLowerCase() === candidateName));
    const recordState = [candidate.status === 'applied' ? '已保存到作品角色卡' : existingArtifact ? '作品角色卡已有记录' : '', alreadyInStory ? '当前故事名册已有角色' : ''].filter(Boolean).join(' · ');
    
    const cardHeader = node('div', 'generation-candidate-header');
    cardHeader.append(node('h4', '', name + generationRoundLabel(candidate)), node('p', 'muted tiny', [status, recordState].filter(Boolean).join(' · ')));
    if(data.source?.source_coverage) cardHeader.append(node('p','muted tiny',generationCoverageText(data.source.source_coverage,true)));
    const headerBtns = node('div', 'candidate-header-btns');
    const toggleBtn = node('button', 'quiet-button compact candidate-toggle-btn', '收起');
    toggleBtn.type = 'button';
    toggleBtn.addEventListener('click', () => {
      card.classList.toggle('collapsed');
      toggleBtn.textContent = card.classList.contains('collapsed') ? '展开' : '收起';
    });
    const deleteCandidateBtn = node('button', 'quiet-button compact danger-text', '删除候选');
    deleteCandidateBtn.type = 'button';
    deleteCandidateBtn.title = '删除此生成候选卡';
    deleteCandidateBtn.addEventListener('click', async () => {
      try {
        await request(`/api/v1/candidates/${encodeURIComponent(candidate.id)}`, { method: 'DELETE' });
        chosenWorkspaceRoles.delete('candidate:'+candidate.id);updateChosenRoles();
        renderGenerationCandidates(candidates.filter(c=>c.id!==candidate.id),container,history);
        await loadCardLibrary().catch(()=>{});
        showToast(`已删除候选：${name}`);
      } catch (err) {
        showToast(err.message, 'error');
      }
    });
    const editCandidateBtn = node('button', 'quiet-button compact', '编辑候选');
    editCandidateBtn.type = 'button';
    editCandidateBtn.disabled = candidate.status === 'applied';
    editCandidateBtn.title = candidate.status === 'applied' ? '已应用的候选不可编辑' : '编辑此候选资料';
    editCandidateBtn.addEventListener('click', () => {
      openCandidateEditor(candidate, (updated) => {
        Object.assign(candidate, updated);
        chosenWorkspaceRoles.delete('candidate:'+candidate.id);updateChosenRoles();
        renderGenerationCandidates(candidates, container, history);
        container.querySelector('.generation-toolbar-actions button')?.click();
      });
    });
    headerBtns.append(toggleBtn, editCandidateBtn, deleteCandidateBtn);
    cardHeader.append(headerBtns);
    card.append(cardHeader);

    const omittedLabels = omittedCharacterFieldLabels(data.omitted_fields);
    if (omittedLabels.length) card.append(node('p', 'notice warning', `以下字段未有原文依据，已留空：${omittedLabels.join('、')}。`));
    appendCandidateCardPreview(card, data.character);
    const evidence = node('button', 'quiet-button compact', '查看原文依据与完整资料');
    evidence.type = 'button';
    evidence.addEventListener('click', () => showGenerationCandidateEvidence(candidate));
    card.append(evidence);
    let appliedArtifactId = data.application?.artifact_id || '';
    if (candidate.status === 'ready' || (candidate.status === 'applied' && appliedArtifactId && belongsToStory)) {
      const applyAndAdd = belongsToStory && !alreadyInStory;
      const targetPicker = node('select', '');
      targetPicker.setAttribute('aria-label', `选择要更新的${name}`);
      if (storyCharacterMatch.kind === 'ambiguous-name') {
        const placeholder = node('option', '', '选择要更新的同名角色'); placeholder.value = ''; targetPicker.append(placeholder);
        for (const character of state.story.state.world.characters.filter((item) => String(item.fixed?.name || item.name || '').trim().normalize('NFC').toLocaleLowerCase() === name.trim().normalize('NFC').toLocaleLowerCase())) {
          const option = node('option', '', `${name} · ${character.fixed?.role || '角色'} · ${character.id}`); option.value = character.id; targetPicker.append(option);
        }
        card.append(targetPicker);
      }
      const applyLabel = applyAndAdd ? '应用并加入当前名册' : belongsToStory ? `应用并更新${name}` : existingArtifact ? '应用并替换作品角色卡' : '应用为作品角色卡';
      const apply = node('button', belongsToStory ? 'primary-button' : 'secondary-button', applyLabel);
      apply.type = 'button';
      const alreadySynced = candidate.status === 'applied' && belongsToStory && alreadyInStory && Object.values(state.story.state.artifact_pins || {}).some((pin) => pin.artifact_id === appliedArtifactId);
      if (alreadySynced) { apply.textContent = '已同步到当前故事'; apply.disabled = true; }
      onRosterClick(apply, async () => {
          if (storyCharacterMatch.kind === 'ambiguous-name' && !targetPicker.value) { apply.disabled=false;showToast('请选择这张卡要更新的同名角色。', 'error'); return; }
          apply.disabled = true;
          try {
          // The click selects the current story revision. The server still checks the live head and card version.
          if (belongsToStory && state.story?.id !== candidateStoryId) throw new Error('当前存档已切换，请重新打开候选。');
          const allowStoryRebase = Boolean(belongsToStory && data.story_application_context);
          let storyApplied = false;
          if (!appliedArtifactId) {
            const atomicStoryTarget = belongsToStory && state.story?.id === candidateStoryId
              ? { story_id: state.story.id, story_base_revision: state.story.revision, allow_story_rebase: allowStoryRebase, target_character_id: alreadyInStory ? storyCharacterMatch.characterId || targetPicker.value : '', present: true }
              : null;
            const applied = await applyCharacterCandidate(candidate, atomicStoryTarget);
            appliedArtifactId = applied.artifact_id;
            candidate.status = 'applied';
            data.application = applied.application || { artifact_id: appliedArtifactId };
            if (applied.story) {
              if(state.story?.id!==candidateStoryId)return;
              state.story = applied.story;
              storyApplied = true;
              renderStory(); renderRightPanel('characters'); await loadStories().catch(() => {});
              showToast('完整角色卡与当前故事已在同一事务中保存。');
            }
          }
          if (belongsToStory && state.story?.id === candidateStoryId) {
            if (storyApplied) {
              apply.textContent = alreadyInStory ? '已更新当前故事角色' : '已加入名册 · 已启用';
              apply.disabled = true;
            } else {
              const updated = alreadyInStory
                ? await refreshArtifactCharacterInStory(appliedArtifactId, storyCharacterMatch.characterId || targetPicker.value)
                : await addArtifactCharacterToStory(appliedArtifactId, null, { present: true });
              apply.textContent = updated ? alreadyInStory ? '已更新当前故事角色' : '已加入名册 · 已启用' : '作品卡已保存 · 点击重试更新名册';
              apply.disabled = updated;
            }
          } else {
          apply.textContent = '已保存到作品角色卡';
          showToast('角色卡已保存为作品新修订；创建故事时可以选择。');
          }
          } catch (error) {
          apply.disabled = false;
          if (error.status === 409 && belongsToStory && candidateStoryId && state.story?.id === candidateStoryId) {
            state.story = await request(`/api/v1/stories/${encodeURIComponent(candidateStoryId)}`).catch(() => state.story);
            renderStory(); renderRightPanel('characters'); await loadStories().catch(() => {});
          } else if (error.status === 409) await loadCardLibrary().catch(() => {});
          showToast(error.message, 'error');
          }
      });
      card.append(apply);
    }
    if (['ready','partial'].includes(candidate.status)) appendCandidateRevisions(headerBtns,candidate,()=>{
      renderGenerationCandidates(candidates,container,history);
      container.querySelector('.generation-toolbar-actions button')?.click();
    });
    if (['ready', 'applied'].includes(candidate.status)) {
      const actionsRow = node('div', 'generation-candidate-actions');
      const regenerate = node('button', 'quiet-button compact', '重新生成这张卡');
      regenerate.type = 'button';
      const regenerationStatus = node('p', 'muted tiny', '');
      const regenerationResults = node('div', 'generation-regeneration-results');
      regenerationResults.classList.add('hidden');
      regenerate.addEventListener('click', () => regenerateCharacterCandidate(candidate, regenerate, regenerationStatus, regenerationResults));
      actionsRow.append(regenerate);
      card.append(actionsRow, regenerationStatus, regenerationResults);
    }
    cardsList.append(card);
  }
}

function appendCandidateCardPreview(container, character = {}) {
  const fixed = character.fixed || {};
  const variable = character.variable || {};
  const temporary = character.temporary || {};
  const inspectedClothing = inspectCharacterClothing(variable.clothing);
  const clothingSummary = characterClothingSummary(inspectedClothing).text || (inspectedClothing.format === 'invalid' ? '衣装资料需在详情中检查' : '');
  const personality = Array.isArray(fixed.personalityKeywords) ? fixed.personalityKeywords.join('、') : fixed.personalityKeywords;
  const identity = Array.isArray(fixed.identityKeywords) ? fixed.identityKeywords.join('、') : fixed.identityKeywords;
  const resident = variable.residentLocation?.path?.join(' 〉') || variable.residentLocation?.label || variable.residentLocation?.name || (typeof variable.residentLocation === 'string' ? variable.residentLocation : '');

  const values = [
    ['基本信息', [fixed.gender, fixed.age, fixed.role].filter(Boolean).join(' · ')],
    ['发色', fixed.hairColor], ['发型', variable.hairStyle],
    ['外貌', fixed.appearance], ['身材', fixed.body],
    ['性格特征', [fixed.mbti, personality].filter(Boolean).join(' · ')],
    ['身份标签', identity],
    ['常住地点', resident],
    ['当前着装', clothingSummary],
    ['当前状态', [temporary.behavior, describeExpression(temporary), temporary.holdingItem ? `手持: ${temporary.holdingItem}` : ''].filter(Boolean).join(' · ')],
    ['身份简介', fixed.description], ['背景与来历',fixed.background],
    ['事件记忆',(variable.memories||[]).map(m=>(m.known_from ? '目录第 '+(m.known_from.chapter_index+1)+' 项揭露 · ' : '')+(m.text??m)).join('\n')],
    ['可能性',(variable.possibilities||[]).map(p=>(p.enabled?'已开 · ':'已关 · ')+p.condition+' → '+p.prompt).join('\n')]
  ];
  const visible = values.filter(([, value]) => String(value || '').trim());
  if (!visible.length) return;
  const preview = node('dl', 'generation-card-preview');
  for (const [label, value] of visible) {
    const row = node('div', 'generation-card-preview-row');
    row.append(node('dt', '', label), node('dd', '', String(value)));
    preview.append(row);
  }
  container.append(preview);
}

async function openCandidateEditor(candidate, onSaved) {
  const editorStoryId=state.story?.document_id===candidate.document_id && (!candidate.data?.story_application_context?.story_id || candidate.data.story_application_context.story_id===state.story?.id) ? state.story?.id : undefined;
  try{candidate=await request(`/api/v1/candidates/${encodeURIComponent(candidate.id)}`);}catch(error){showToast(error.message,'error');return;}
  let dialog = $('#candidate-edit-dialog');
  if (!dialog) {
    dialog = node('dialog', 'candidate-edit-dialog card-editor');
    dialog.id = 'candidate-edit-dialog';
    const form = node('form', 'candidate-edit-form');
    form.id = 'candidate-edit-form';
    dialog.append(form);
    dialog.addEventListener('click', (e) => { if (e.target === dialog) dialog.close(); });
    document.body.append(dialog);
  }
  const form = $('#candidate-edit-form', dialog);
  form.replaceChildren();

  const data = candidate.data || {};
  const char = data.character || {};
  const fixed = char.fixed || {};

  const title = node('h3', '', `编辑候选角色：${fixed.name || '未命名'}`);
  const grid = node('div', 'form-grid');

  const nameLabel = node('label', '', '角色姓名');
  const nameInput = node('input');
  nameInput.value = fixed.name || '';
  nameLabel.append(nameInput);

  const ageLabel = node('label', '', '年龄');
  const ageInput = node('input');
  ageInput.value = fixed.age ?? '';
  ageLabel.append(ageInput);

  const mbtiLabel = node('label', '', 'MBTI');
  const mbtiInput = node('input');
  mbtiInput.value = fixed.mbti || '';
  mbtiLabel.append(mbtiInput);

  const roleLabel = node('label', '', '角色定位/社会身份');
  const roleInput = node('input');
  roleInput.value = fixed.role || '';
  roleLabel.append(roleInput);

  const kwLabel = node('label', 'span-two', '性格关键词（顿号或逗号分隔）');
  const kwInput = node('input');
  kwInput.value = displayCardKeywords(fixed.personalityKeywords);
  const identityLabel = node('label', 'span-two', '身份关键词（顿号或逗号分隔）');
  const identityInput = node('input');
  identityInput.value = displayCardKeywords(fixed.identityKeywords);
  identityLabel.append(identityInput);
  kwLabel.append(kwInput);

  const bgLabel = node('label', 'span-two', '背景与来历');
  const bgInput = node('textarea');
  bgInput.rows = 3;
  bgInput.value = fixed.background || '';
  bgLabel.append(bgInput);

  const descLabel = node('label', 'span-two', '简介（身份与他人印象）');
  const descInput = node('textarea');
  descInput.rows = 3;
  descInput.value = fixed.description || '';
  descLabel.append(descInput);

  const advancedDetails = node('details', 'span-two');
  const advancedSummary = node('summary', '', '高级 JSON 编辑（可展开）');
  const advancedText = node('textarea');
  advancedText.rows = 8;
  advancedText.style.fontFamily = 'monospace';
  advancedText.value = JSON.stringify(char, null, 2);
  advancedDetails.append(advancedSummary, advancedText);

  const details = {};
  for (const [key,label,value] of [['appearance','外貌',fixed.appearance],['body','身材',fixed.body],['memories','事件记忆（每行一条，可合并修改）',memoryText(char.variable?.memories)]]) {
    const wrap=node('label','span-two',label),input=node('textarea');input.rows=3;input.value=value||'';
    input.dataset.initialValue=input.value;wrap.append(input);details[key]={wrap,input};
  }
  const possibilitiesHost=node('div','span-two possibility-editor');
  const possibilities=createPossibilityEditor(possibilitiesHost,char.variable?.possibilities);
  grid.append(nameLabel, ageLabel, mbtiLabel, roleLabel, kwLabel, identityLabel, bgLabel, descLabel,...Object.values(details).map(x=>x.wrap),possibilitiesHost,advancedDetails);

  const btnRow = node('div', 'dialog-actions');
  const cancelBtn = node('button', 'secondary-button', '取消');
  cancelBtn.type = 'button';
  cancelBtn.addEventListener('click', () => dialog.close());

  const saveBtn = node('button', 'primary-button', '保存修改');
  saveBtn.type = 'submit';

  btnRow.append(cancelBtn, saveBtn);
  form.append(title, grid, btnRow);

  form.onsubmit = async (e) => {
    e.preventDefault();
    saveBtn.disabled = true;
    saveBtn.textContent = '正在保存…';
    try {
      let updatedChar = structuredClone(char);
      if (advancedDetails.open) {
        try {
          updatedChar = JSON.parse(advancedText.value);
        } catch {
          throw new Error('高级 JSON 格式无效，请检查语法。');
        }
      }
      for(const key of ['appearance','body']){
        const field=details[key].input;
        if(field.value!==field.dataset.initialValue)updatedChar.fixed[key]=field.value.trim();
      }
      const memories=details.memories.input;
      if(memories.value!==memories.dataset.initialValue)updatedChar.variable.memories=parseMemoryLines(memories.value,char.variable?.memories);
      if(possibilities.changed())updatedChar.variable.possibilities=possibilities.read();
      const kws = kwInput.value.split(/[,，、]/).map((s) => s.trim()).filter(Boolean);
      const payload = {
        base_data_hash: candidate.data_hash,
        story_id: editorStoryId || undefined,
        name: nameInput.value.trim(),
        age: ageInput.value.trim(),
        mbti: mbtiInput.value.trim(),
        role: roleInput.value.trim(),
        personalityKeywords: kws,
        identityKeywords: identityInput.value.split(/[,，、]/).map((item) => item.trim()).filter(Boolean),
        background: bgInput.value.trim(),
        description: descInput.value.trim(),
        character: updatedChar
      };
      if(advancedDetails.open){
        const originals={name:fixed.name??'',age:fixed.age??'',mbti:fixed.mbti??'',role:fixed.role??'',personalityKeywords:fixed.personalityKeywords||[],identityKeywords:fixed.identityKeywords||[],background:fixed.background??'',description:fixed.description??''};
        for(const [field,value] of Object.entries(originals))if(Array.isArray(value)?JSON.stringify(payload[field])===JSON.stringify(value):String(payload[field])===String(value))delete payload[field];
      }
      const updated = await request(`/api/v1/candidates/${encodeURIComponent(candidate.id)}`, {
        method: 'PATCH',
        body: payload
      });
      dialog.close();
      showToast(`已保存候选卡「${updated.data?.character?.fixed?.name || nameInput.value}」的修改。`);
      if (typeof onSaved === 'function') onSaved(updated);
    } catch (err) {
      showToast(err.message, 'error');
    } finally {
      saveBtn.disabled = false;
      saveBtn.textContent = '保存修改';
    }
  };

  dialog.showModal();
}

function ensureGenerationCandidateEvidenceDialog() {
  let dialog = $('#generation-candidate-evidence-dialog');
  if (dialog) return dialog;
  dialog = node('dialog', 'generation-evidence-dialog');
  dialog.id = 'generation-candidate-evidence-dialog';
  const header = node('header', 'generation-evidence-dialog-header');
  const title = node('h2', '', '原文依据与完整资料');
  title.id = 'generation-candidate-evidence-title';
  const close = node('button', 'quiet-button compact', '关闭');
  close.type = 'button';
  close.addEventListener('click', () => dialog.close());
  header.append(title, close);
  const content = node('div', 'generation-evidence-dialog-content');
  content.id = 'generation-candidate-evidence-content';
  dialog.append(header, content);
  dialog.addEventListener('click', (event) => { if (event.target === dialog) dialog.close(); });
  document.body.append(dialog);
  return dialog;
}

function candidateFieldText(path,value) {
  if(value==null)return '';
  if(path==='variable.possibilities' && Array.isArray(value)) return value.map(p=>[p.enabled?'已开启':'已关闭',p.condition,p.prompt].filter(Boolean).join(' · ')).join('\n');
  if(path==='variable.memories' && Array.isArray(value))return memoryText(value);
  if(path==='variable.intimacy' && typeof value==='object'){
    const rows=describeIntimacyPartners(value)?.partnerCounts;
    const partners=Array.isArray(rows)?rows.filter(row=>row?.name).map(row=>row.name+' '+row.count+' 次'):[];
    return [value.sexualStatus,value.totalCount!=null?'共 '+value.totalCount+' 次':'',...partners].filter(Boolean).join(' · ');
  }
  if(Array.isArray(value))return value.map(item=>candidateFieldText('',item)).filter(Boolean).join('、');
  if(typeof value==='object') {
    if(Array.isArray(value.path))return value.path.join(' 〉') || value.label || value.name || '';
    return value.text || value.description || value.label || value.name || Object.values(value).map(item=>candidateFieldText('',item)).filter(Boolean).join(' · ');
  }
  return String(value);
}

function showGenerationCandidateEvidence(candidate) {
  const data = candidate.data || {};
  const dialog = ensureGenerationCandidateEvidenceDialog();
  const content = $('#generation-candidate-evidence-content', dialog);
  content.replaceChildren();
  content.append(node('h3', '', data.character?.fixed?.name || data.character?.name || '未命名角色'));
  if(candidate.document_title)content.append(node('p','muted tiny',candidate.document_title));
  if(data.source?.source_coverage) content.append(generationCoverageMeter(data.source.source_coverage));
  const titles=new Map((data.source?.source_books||[]).map(book=>[book.document_id,book.title]));
  if(titles.size)content.append(node('p','muted tiny','原文作品 · '+data.source.source_books.map(book=>
    '《'+book.title+'》'+book.total_chars.toLocaleString('zh-CN')+' 字').join('、')));
  const details=node('details','generation-reference-details');
  if(!candidate.kind || candidate.kind==='candidate'){
  details.append(node('summary','','原文定位与生成详情'));
  const repairUsageLabel = data.repair_usage ? ` · 修复 ${formatUsageLabel(data.repair_usage)}` : '';
  const candidateRequestUsage=data.usage?`单次模型请求：${formatUsageLabel(data.usage,data.duration_ms)}`:data.duration_ms!=null?`单次模型请求 · ${formatDurationSeconds(data.duration_ms)}`:'单次模型请求用量：未结算';
  details.append(node('p', 'muted tiny', `${data.model || '模型未知'} · ${data.finish_reason || 'finish 未知'} · ${candidateRequestUsage}${repairUsageLabel}`));
  if(data.specified_name)details.append(node('p','notice','姓名来自本次指定的代号。原文引用用于交代背景。'));
  if(data.manual_edits?.length)details.append(node('p','notice',`人工编辑：${data.manual_edits.map((item)=>CHARACTER_FIELD_LABELS[item.field]||item.field).join('、')}。这些值由用户修改，原文引用仅用于定位人物。`));
  const omittedLabels = omittedCharacterFieldLabels(data.omitted_fields);
  if (omittedLabels.length) details.append(node('p', 'notice warning', `以下字段未有原文依据，已留空：${omittedLabels.join('、')}。`));
  details.append(node('h4', '', '原文引用'));
  if (Array.isArray(data.citations) && data.citations.length) {
    const citations = node('ul', 'generation-citations');
    for (const citation of data.citations) citations.append(node('li', '', (titles.has(citation.document_id)?'《'+titles.get(citation.document_id)+'》':'')+`${citation.chapter_title || `第${Number(citation.chapter_index) + 1}章`} · ${citation.start}–${citation.end}：${citation.quote}`));
    details.append(citations);
  } else details.append(node('p', 'muted tiny', '候选没有保存原文引用。'));
  if (Array.isArray(data.inferred_fields) && data.inferred_fields.length) {
    details.append(node('h4', '', '推定说明'));
    const inferred = node('ul', 'generation-citations');
    for (const item of data.inferred_fields) inferred.append(node('li', '', `推定 ${item.field}：${item.rationale}`));
    details.append(inferred);
  }
  if (Array.isArray(data.conflicts) && data.conflicts.length) {
    details.append(node('h4', '', '资料冲突'));
    const conflicts = node('ul', 'generation-citations');
    for (const item of data.conflicts) conflicts.append(node('li', '', typeof item === 'string' ? item : item.message || JSON.stringify(item)));
    details.append(conflicts);
  }
  const failedBatches = data.source?.failed_batches || [];
  if (failedBatches.length) {
    details.append(node('h4', '', '生成提示'));
    const failures = node('ul', 'generation-citations');
    for (const item of failedBatches) failures.append(node('li', '', generationDiagnosticText(item)));
    details.append(failures);
  }
  }
  const character = data.character || {};
  for (const [group, title] of [['fixed', '固定资料'], ['temporary', '当前状态'], ['variable', '关系、服装与记忆']]) {
    content.append(node('h4', '', title));
    const fields = node('dl', 'generation-card-preview');
    const missing = [];
    for (const [path, label] of Object.entries(CHARACTER_FIELD_LABELS).filter(([path]) => path.startsWith(`${group}.`))) {
      const value = path.split('.').reduce((part, key) => part?.[key], character);
      if (value === '' || value == null || (Array.isArray(value) && !value.length)) { missing.push(label); continue; }
      const text=candidateFieldText(path,value);
      if(!text) {missing.push(label);continue;}
      const row = node('div', 'generation-card-preview-row'); row.append(node('dt', '', label), node('dd', '', text)); fields.append(row);
    }
    content.append(fields);
    if(missing.length)content.append(node('p','muted tiny','未填写 · '+missing.join('、')));
  }
  if(details.childElementCount)content.append(details);
  if (!dialog.open) dialog.showModal();
  content.scrollTop=0;
  dialog.scrollTop=0;
}

async function regenerateCharacterCandidate(candidate, button, status, results) {
  if (!state.document || state.document.id !== candidate.document_id) {
    status.textContent = '请先打开生成这张卡的作品，再重新生成。';
    return;
  }
  const name = String(candidate.data?.character?.fixed?.name || candidate.data?.character?.name || '').trim();
  if (!name) { status.textContent = '候选没有有效姓名，无法按原文定位重生成。'; return; }
  button.disabled = true;
  let enqueueAttempted = false;
  let enqueued = false;
  let jobStatusKnown = false;
  const run = node('section', 'generation-regeneration-run');
  results.classList.remove('hidden');
  results.append(run);
  status.textContent = '正在按原生成范围重新读取这个角色…';
  try {
    // The server restores a candidate's frozen scope. Only older cards
    // without a source job need this literal-name fallback.
    const contextChars=side=>{
      const raw=$('#generation-'+side)?.value;
      return raw!=='' && Number.isFinite(Number(raw)) ? Number(raw) : 2000;
    };
    const leftChars = contextChars('left');
    const rightChars = contextChars('right');
    const selectedIndices = [...new Set((candidate.data?.citations || []).map((item) => Number(item.chapter_index)).filter(Number.isSafeInteger))];
    const chapterPattern = escapeRegexLiteral(name);
    if (savingGenerationModel) throw new Error('正在保存模型设置，请稍后再生成。');
    enqueueAttempted = true;
    const queued = await request('/api/v1/generation-jobs', { method: 'POST', body: {
      document_id: state.document.id,
      profile_policy: 'refresh_existing',
      workspace_id: state.workspaceId,
      ...(candidate.id && candidate.data_hash ? {regenerate_candidate_id:candidate.id,base_data_hash:candidate.data_hash}:{}),
      ...(state.story?.document_id === state.document.id ? { story_id: state.story.id, replace_existing: true } : {}),
      document_revision: state.document.source_revision,
      mode: 'combined',
      selected_chapter_indices: selectedIndices,
      target_names: [name],
      keyword_spec: { patterns: [chapterPattern], left_chars: leftChars, right_chars: rightChars, align_mode: 'exact' },
      context_window: generationContextWindow(),
      ...generationThinking(),
      max_tokens: 0,
      candidate_limit: 1,
      request_id: crypto.randomUUID()
    } });
    enqueued = true;
    const display = async () => {
      const job = await request(`/api/v1/jobs/${encodeURIComponent(queued.job_id)}`);
      jobStatusKnown = true;
      if (!['ready', 'partial'].includes(job.status)) throw new Error(job.error?.message || `任务状态：${job.status}`);
      const ids = job.result?.candidate_ids || [];
      const candidates = await Promise.all(ids.map((id) => request(`/api/v1/candidates/${encodeURIComponent(id)}`)));
      status.textContent = `${generationOutcomeMessage(job, candidates)} 原卡保持不变；完整候选需经你审核并应用后才会保存。`;
      renderGenerationCandidates(candidates, run);
      appendGenerationBatchWarnings(run, jobFailedBatches(job));
      button.disabled = false;
      if (!run.closest('#story-card-library')) await loadCardLibrary().catch(() => {});
    };
    const current = await request(`/api/v1/jobs/${encodeURIComponent(queued.job_id)}`);
    jobStatusKnown = true;
    if (['ready', 'partial'].includes(current.status)) { await display(); return; }
    if (['failed','cancelled','unknown','interrupted_unknown'].includes(current.status))
      throw makeJobError(current.error || {},current.status,formatJobFailure(current));
    status.textContent = '角色卡正在重生成；原卡保持可用。';
    const pending = {
      kind: 'generation',
      onReady: display,
      onError: async (error) => {
        const uncertain = generationOutcomeUnknown(error);
        status.textContent = uncertain
          ? `重生成结果未知：${error.message}。原卡保持不变；请刷新作品角色卡最近任务核对后再决定是否重试。`
          : `重生成失败：${error.message}。原卡保持不变。`;
        appendGenerationFailureDetails(run, error);
        button.disabled = uncertain;
        if (!run.closest('#story-card-library')) await loadCardLibrary().catch(() => {});
      },
      onTimeout: (error) => {
        status.textContent = `重生成任务仍在后台处理中：${error.message} 任务编号：${queued.job_id}。原卡保持不变。`;
        appendGenerationFailureDetails(run, error);
      }
    };
    trackPendingJob(queued.job_id, pending);
    if (!run.closest('#story-card-library')) await loadCardLibrary().catch(() => {});
    waitForJob(queued.job_id, pending);
  } catch (error) {
    const uncertain = enqueued
      ? !jobStatusKnown || generationOutcomeUnknown(error) || generationSubmissionUnknown(error)
      : enqueueAttempted && generationSubmissionUnknown(error);
    status.textContent = uncertain
      ? `重生成提交或查询结果未知：${error.message}。原卡保持不变；请刷新作品角色卡最近任务核对，不要直接重新提交。`
      : `重生成失败：${error.message}。原卡保持不变。`;
    appendGenerationFailureDetails(run, error);
    button.disabled = uncertain;
    if (!run.closest('#story-card-library')) await loadCardLibrary().catch(() => {});
  }
}

async function applyCharacterCandidate(candidate, storyTarget = null) {
  const data = candidate.data || {};
  const documentArtifacts = state.document?.id === candidate.document_id
    ? state.artifacts
    : await request(`/api/v1/documents/${encodeURIComponent(candidate.document_id)}/artifacts`);
  const candidateName = String(data.character?.fixed?.name || '').trim().toLocaleLowerCase();
  const sameKey = documentArtifacts.find((artifact) => artifact.logical_key === data.logical_key);
  const sameName = documentArtifacts.filter((artifact) => String(artifact.logical_key || '').startsWith('character:') && String(artifact.data?.fixed?.name || artifact.data?.name || '').trim().toLocaleLowerCase() === candidateName);
  const current = sameKey || (sameName.length === 1 ? sameName[0] : null);
  const result = await request(`/api/v1/candidates/${encodeURIComponent(candidate.id)}/apply`, { method: 'POST', body: {
    base_revision: current?.revision || 0,
    replace_existing: true,
    ...(storyTarget ? { ...storyTarget, ...(storyTarget.target_character_id ? {} : { target_character_id: undefined }) } : {})
  } });
  if (state.document?.id === candidate.document_id) await loadCardLibrary();
  return { artifact_id: result.artifact?.id || '', artifact: result.artifact, story: result.story || null, application: result.application || null, conflicts: result.artifact?.data?.extra?.legacy?.profile_enrichment_conflicts || [] };
}

async function refreshArtifactCharacterInStory(artifactId, characterId) {
  if (!state.story || !artifactId || !characterId) return false;
  try {
    state.story = await request(`/api/v1/stories/${encodeURIComponent(state.story.id)}/edits`, { method: 'POST', body: {
      base_revision: state.story.revision, target: 'refresh_character', character_id: characterId, patch: { artifact_id: artifactId }
    } });
    renderStory(); renderRightPanel('characters'); await loadStories().catch(() => {});
    showToast('当前故事角色资料已更新；扮演关系、位置和在场状态已保留。');
    return true;
  } catch (error) {
    if (error.status === 409) await openStory(state.story.id).catch(() => {});
    showToast(error.message, 'error');
    return false;
  }
}

async function addArtifactCharacterToStory(artifactId, button = null, { present = true } = {}) {
  if (!state.story || !artifactId) { showToast('先应用完整角色候选并打开故事。', 'error'); return false; }
  if (button) button.disabled = true;
  try {
    const artifact = state.artifacts.find((item) => String(item.id) === String(artifactId));
    const match = matchStoryRosterCharacter(state.story.state.world.characters || [], artifact?.data);
    if (match.kind !== 'none') {
      if (button) button.disabled = false;
      showToast('故事名册已有同 ID 或同名角色；未重复加入。', 'error');
      return false;
    }
    state.story = await request(`/api/v1/stories/${encodeURIComponent(state.story.id)}/edits`, { method: 'POST', body: {
      base_revision: state.story.revision,
      target: 'add_character',
      patch: { artifact_id: artifactId, present, sceneParticipation: { mode: present ? 'local' : 'remote' } }
    } });
    const added = state.story.state.world.characters.find((item) => item.id === state.artifacts.find((artifact) => artifact.id === artifactId)?.data?.id) || state.story.state.world.characters.at(-1);
    state.selectedCharacterId = added?.id || '';
    renderStory(); renderRightPanel('characters'); await loadStories().catch(() => {});
    if (button) button.textContent = present ? '已加入名册 · 已启用' : '已加入名册 · 已停用';
    showToast(present ? '角色已加入名册并启用。' : '角色已加入名册，暂时停用。');
    return true;
  } catch (error) {
    if (button) button.disabled = false;
    if (error.status === 409) await openStory(state.story.id).catch(() => {});
    showToast(error.message, 'error');
    return false;
  }
}


$('#refresh-cards').addEventListener('click', async event => {
  const button = event.currentTarget;
  button.disabled = true;
  try { await loadCardLibrary(); cardFeedback('角色卡已刷新。'); }
  catch (error) { cardFeedback(error.message, 'error'); }
  finally { button.disabled = false; }
});
$('#save-character-card').addEventListener('click', async event => {
  const button = event.currentTarget;
  const dialog = $('#character-card-editor');
  const editor = $('#character-json-editor');
  const documentId = state.document?.id;
  if (!documentId || button.disabled) return;
  button.disabled = true;
  try {
    if (state.cardEditorSource === 'form') syncCharacterCardForm();
    const input = JSON.parse(editor.value);
    const validity = validateCard(input);
    if (!validity.valid) throw new Error(validity.diagnostics.map(item => item.message).join('；'));
    const converted = toGroupedCard(input);
    if (!converted.success) throw new Error(converted.diagnostics.map(item => item.message).join('；'));
    const artifactId = editor.dataset.artifactId;
    const current = state.artifacts.find(item => item.id === artifactId);
    if (artifactId && !current) throw new Error('这张卡已在别处更新，请重新打开后编辑。');
    const data = converted.payload;
    const saved = await request('/api/v1/documents/' + encodeURIComponent(documentId) + '/artifacts', {method:'POST',body:{
      logical_key:current?.logical_key || 'character:' + data.id, data, base_revision:current?.revision ?? 0
    }});
    if (state.document?.id !== documentId) return;
    const selected = new Set(selectedArtifactIds());
    const selectSaved = !state.story && (!artifactId || selected.delete(artifactId));
    if (selectSaved && saved.status !== 'draft') selected.add(saved.id);
    ++cardLibraryRead;
    // A successful save replaces only this row. Keep other choices and pending candidate tasks.
    renderCardChoices([saved, ...state.artifacts.filter(row => row.logical_key !== saved.logical_key)], selected);
    if (dialog.open && editor.dataset.artifactId === artifactId) {
      editor.value = '';
      delete editor.dataset.artifactId;
      dialog.close();
    }
    if (state.rightTab === 'cards') renderRightPanel('cards');
    cardFeedback(selected.has(saved.id) ? '角色卡已保存并选入开局名单。' : '角色卡已保存。');
  } catch (error) {
    cardFeedback(error instanceof SyntaxError ? '角色卡 JSON 格式无效。' : error.message, 'error');
  } finally { button.disabled = false; }
});
$('#save-card-template').addEventListener('click',async()=>{
  const selected=$$('.story-card-check:checked');
  if(selected.length!==1){cardFeedback('请选择一张角色卡再保存模板。','error');return;}
  const artifact=state.artifacts.find((item)=>item.id===selected[0].value);
  if(!artifact)return;
  const name=await askText('保存角色模板',{value:artifact.data.fixed?.name || artifact.data.name || '新模板'});
  if(!name?.trim())return;
  try{await request('/api/v1/character-templates',{method:'POST',body:{workspace_id:state.workspaceId,name:name.trim(),kind:'character',data:artifact.data}});await loadTemplates();cardFeedback('独立角色模板已保存。');}
  catch(error){cardFeedback(error.message,'error');}
});
async function loadTemplates(){
  const workspace=state.workspaceId;
  if(!workspace)return;
  const rows=await request('/api/v1/character-templates?workspace_id='+encodeURIComponent(workspace));
  if(workspace!==state.workspaceId)return;
  state.templates=rows;
  state.templatesWorkspace=workspace;
  const select=$('#template-select');select.replaceChildren(option('','选择模板'));
  for(const template of state.templates.filter((item)=>item.kind==='character'))select.append(option(template.id,`${template.name} · r${template.current_revision}`));
  renderDecisionTemplateOptions();
}

let loadingDecisionTemplates;
function ensureDecisionTemplates(){
  const workspace=state.workspaceId;
  if(!workspace||state.templatesWorkspace===workspace||loadingDecisionTemplates===workspace)return;
  loadingDecisionTemplates=workspace;
  void loadTemplates().catch(error=>showToast(error.message,'error')).finally(()=>{
    if(loadingDecisionTemplates===workspace)loadingDecisionTemplates=undefined;
  });
}
$('#instantiate-template').addEventListener('click',async()=>{
  const id=$('#template-select').value;
  if(!id||!state.document)return;
  try{await request(`/api/v1/character-templates/${encodeURIComponent(id)}/instantiate`,{method:'POST',body:{workspace_id:state.workspaceId,document_id:state.document.id}});await loadCardLibrary();showToast('已复制为独立角色卡。');}
  catch(error){showToast(error.message,'error');}
});
function selectedTemplate() { return state.templates.find((item) => item.id === $('#template-select').value && item.kind === 'character') || null; }
$('#edit-template').addEventListener('click', async () => {
  const template = selectedTemplate();
  if (!template) { showToast('先选择一个模板。', 'error'); return; }
  const name = await askText('重命名模板', { value: template.name });
  if (!name?.trim()) return;
  const raw = await askText('编辑模板 JSON', { message: '只修改此模板版本，不影响已创建实例。', value: JSON.stringify(template.data, null, 2), multiline: true });
  if (raw == null) return;
  try {
    const data = JSON.parse(raw);
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('模板内容必须是 JSON 对象。');
    await request(`/api/v1/character-templates/${encodeURIComponent(template.id)}`, { method: 'PATCH', body: { name: name.trim(), kind: template.kind, data, base_revision: template.current_revision } });
    await loadTemplates(); showToast('模板已保存为新修订。');
  } catch (error) { showToast(error.message, 'error'); }
});
$('#delete-template').addEventListener('click', async () => {
  const template = selectedTemplate();
  if (!template) { showToast('先选择一个模板。', 'error'); return; }
  if (!(await askConfirm(`删除模板“${template.name}”？`, '已创建的角色实例会保留。', '删除模板'))) return;
  try { await request(`/api/v1/character-templates/${encodeURIComponent(template.id)}`, { method: 'DELETE' }); await loadTemplates(); showToast('模板已删除，已有实例保持不变。'); }
  catch (error) { showToast(error.message, 'error'); }
});
$('#export-template').addEventListener('click', () => {
  const template = selectedTemplate();
  if (!template) { showToast('先选择一个模板。', 'error'); return; }
  const payload = { format: 'chuanshu-character-template-v1', name: template.name, kind: template.kind, data: template.data };
  const url = URL.createObjectURL(new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' }));
  const anchor = document.createElement('a'); anchor.href = url; anchor.download = `${template.name.replace(/[^\p{L}\p{N}_-]+/gu, '_') || 'character-template'}.json`; anchor.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
});
$('#import-template').addEventListener('click', () => $('#template-import-file').click());
$('#template-import-file').addEventListener('change', async (event) => {
  const file = event.target.files?.[0];
  if (!file) return;
  try {
    const payload = JSON.parse(await file.text());
    if (!payload || typeof payload !== 'object' || Array.isArray(payload) || !payload.data || typeof payload.data !== 'object' || Array.isArray(payload.data)) throw new Error('文件必须包含模板 data JSON 对象。');
    const name = String(payload.name || file.name.replace(/\.json$/i, '')).trim();
    await request('/api/v1/character-templates', { method: 'POST', body: {workspace_id:state.workspaceId, name, kind: String(payload.kind || 'character'), data: payload.data } });
    await loadTemplates(); showToast('模板已导入为独立模板。');
  } catch (error) { showToast(error.message, 'error'); }
  finally { event.target.value = ''; }
});
function storyTranscriptTurnCount(messages) {
  return projectStoryTurns((Array.isArray(messages) ? messages : []).filter((item) => !['assistant_prompt','assistant_response'].includes(item.type)))
    .filter((turn) => turn.action || turn.narrative || turn.replies.length || turn.notices.length || turn.usage.length).length;
}
function storyMessageRowKey(message, fallbackIndex = 0) {
  if (Number.isSafeInteger(Number(message?.message_index))) return `index:${Number(message.message_index)}`;
  const id = String(message?.id || message?.message_id || message?.messageId || '').trim();
  if (id) return `id:${id}`;
  return `legacy:${message?.turn_id || message?.timestamp || ''}:${message?.type || ''}:${fallbackIndex}`;
}
function mergeStoryTranscriptRows(...collections) {
  const rows = new Map();
  let fallbackIndex = 0;
  for (const collection of collections) {
    for (const message of Array.isArray(collection) ? collection : []) rows.set(storyMessageRowKey(message,fallbackIndex++),message);
  }
  return [...rows.values()].sort((left,right) => {
    const leftIndex=Number(left?.message_index),rightIndex=Number(right?.message_index);
    if(Number.isSafeInteger(leftIndex)&&Number.isSafeInteger(rightIndex))return leftIndex-rightIndex;
    if(Number.isSafeInteger(leftIndex))return -1;
    if(Number.isSafeInteger(rightIndex))return 1;
    return 0;
  });
}
async function loadLatestStoryMessages(storyId,{includeSummary=false}={}) {
  return request(`/api/v1/stories/${encodeURIComponent(storyId)}/messages?limit=${DEFAULT_STORY_MESSAGE_PAGE_SIZE}${includeSummary?'&include_summary=1':''}`);
}
async function refreshStoryReadModel(storyId) {
  const page=await loadLatestStoryMessages(storyId,{includeSummary:true});
  if(state.story?.id!==storyId||page.story_id!==String(storyId))return state.story;
  if (page.story.revision < state.story.revision) return state.story;
  state.story=page.story;
  state.storyTranscriptMessages=page.messages||[];
  state.storyMessageCursor={storyId:String(storyId),hasOlder:Boolean(page.has_older),beforeCursor:page.before_cursor||''};
  state.storyMessageLoadedEarlier=false;
  state.storyFullMessages=null;
  state.storyMessageWindow=latestStoryMessageWindow(storyId,storyTranscriptTurnCount(state.storyTranscriptMessages));
  const list=$('#story-message-list');
  if(list)list.dataset.storyId='';
  renderStory({intent:'latest'});
  return state.story;
}
async function loadOlderStoryMessages() {
  if (!state.story) return;
  if (Number(state.storyMessageWindow?.start) > 0) { renderStory({ intent: 'older' }); return; }
  const storyId=String(state.story.id),cursor=state.storyMessageCursor;
  if(!cursor?.hasOlder||!cursor.beforeCursor||cursor.storyId!==storyId)return;
  try {
    const page=await request(`/api/v1/stories/${encodeURIComponent(storyId)}/messages?limit=${DEFAULT_STORY_MESSAGE_PAGE_SIZE}&before=${encodeURIComponent(cursor.beforeCursor)}`);
    if(state.story?.id!==storyId||page.story_id!==storyId)return;
    const anchor=captureStoryMessageAnchor($('#story-message-list'))||state.storyMessageAnchor;
    if(anchor)state.storyMessageAnchor=anchor;
    const previousCount=storyTranscriptTurnCount(state.storyTranscriptMessages);
    state.storyTranscriptMessages=mergeStoryTranscriptRows(page.messages,state.storyTranscriptMessages);
    const loadedCount=storyTranscriptTurnCount(state.storyTranscriptMessages);
    state.storyMessageWindow=prependLoadedStoryMessagePage(state.storyMessageWindow,storyId,Math.max(0,loadedCount-previousCount),loadedCount);
    state.storyMessageLoadedEarlier=true;
    state.storyMessageCursor={storyId,hasOlder:Boolean(page.has_older),beforeCursor:page.before_cursor||''};
    renderStory({intent:'prepend'});
  } catch(error) { setError($('#story-error'),`读取更早故事消息失败：${error.message}`); }
}
async function ensureStoryFullMessages(storyId) {
  if(state.storyFullMessages?.storyId===String(storyId)&&state.storyFullMessages.revision===state.story?.revision)return state.storyFullMessages.messages;
  if(state.story?.id===storyId&&state.story.message_count==null&&Array.isArray(state.story.state?.world?.messages)){
    const messages=state.story.state.world.messages;
    state.storyFullMessages={storyId:String(storyId),revision:state.story.revision,messages};
    return messages;
  }
  const fullStory=await request(`/api/v1/stories/${encodeURIComponent(storyId)}`);
  if(state.story?.id!==storyId)return [];
  const messages=Array.isArray(fullStory.state?.world?.messages)?fullStory.state.world.messages:[];
  state.storyFullMessages={storyId:String(storyId),revision:fullStory.revision,messages};
  return messages;
}
function syncStoryBook(){
  const book=state.documents.find(item=>item.id===state.story?.document_id);
  if(book?.id===state.document?.id){
    if(state.activeView==='story' && state.chapters.length && !directoryMatches(storyDirectoryRevision())){
      state.chapters=[];
      pendingStoryDirectory=undefined;
    }
    return;
  }
  ++documentGeneration;
  pendingStoryDirectory=undefined;
  resetBookTools();
  state.document=book||null;
  state.chapters=[];
  state.sideChapterIndex=Number(state.story?.state.cursor?.chapter_index??0);
  state.sideChapterLoaded=false;
  state.sideChapterText='';
  state.storyReaderIndex=null;
  state.storyReaderText='';
  state.storyReaderLoaded=false;
  state.selectedChapterDialogIndex=null;
  $('#story-reader-content').replaceChildren();
  $('#chapter-select').replaceChildren();
  $('#reader-title').textContent=book?.title || '选择一部作品';
  if(book)localStorage.setItem('cs-book:'+state.workspaceId,book.id);
  renderDocuments();
}

async function openStory(id, { persistSession = true } = {}) {
  const openGeneration=++storyOpenGeneration;
  ++documentGeneration;
  const changed=state.story?.id!==id;
  if(changed)$('#story-record-dialog')?.close();
  state.storyMessageWindow=null;state.storyMessageAnchor=null;state.storyMessageCursor=null;state.storyMessageLoadedEarlier=false;state.storyFullMessages=null;state.storyAssistantMessages=null;state.storyTranscriptMessages=[];state.storyMessageScrollRestoreGeneration+=1;
  state.assistantLoadedStoryId='';
  if(changed){assistantLoadGeneration+=1;assistantBindingEpoch+=1;setAssistantThreadId('main');$('#assistant-message-list')?.replaceChildren(node('p','muted tiny','正在读取新故事的助手对话…'));$('#assistant-thread-select')?.replaceChildren();}
  const messagePage=await loadLatestStoryMessages(id,{includeSummary:true});
  if(openGeneration!==storyOpenGeneration)return state.story;
  const openedStory=messagePage.story;
  state.story = openedStory;
  state.storyTranscriptMessages=messagePage.messages||[];
  state.storyMessageCursor={storyId:String(id),hasOlder:Boolean(messagePage.has_older),beforeCursor:messagePage.before_cursor||''};
  state.storyMessageWindow=latestStoryMessageWindow(id,storyTranscriptTurnCount(state.storyTranscriptMessages));
  state.storyMessagePendingLatest=String(id);
  const existingMessageList=$('#story-message-list');
  if(existingMessageList)existingMessageList.dataset.storyId='';
  if(changed){setAssistantThreadId(state.story.state.world?.assistant_settings?.active_thread_id||'main');const savedMode=localStorage.getItem(recentStoryModeKey(state.workspaceId,state.story.id));state.storyMode=savedMode==='assistant'?'assistant':'roleplay';state.storyPane=state.storyMode;state.rightTab=state.storyMode==='assistant'?'reader':'characters';state.assistantLoadedStoryId='';state.selectedCharacterId='';state.characterRosterSearch='';state.characterRosterFilter='all';state.storyReaderIndex=null;state.storyReaderText='';state.storyReaderLoaded=false;state.storyTimeline=[];state.storyAssistantPromptDraft=null;}
  state.sideChapterIndex = Number(state.story.state?.cursor?.chapter_index ?? 0);
  state.sideChapterLoaded = false;
  state.sideChapterText = '';
  syncStoryBook();
  if (changed) {
    checkpointsDialog.close();
    $('#story-jump-panel').open = false;
    $('#checkpoint-list').replaceChildren();
    $('#authoring-receipts').replaceChildren();
    $('#authoring-receipts').closest('details').open = false;
    $('#story-reader-heading').textContent = '原文阅读';
    $('#story-reader-meta').textContent = '';
    $('#story-reader-progress').textContent = '';
    $('#story-reader-content').textContent = '选择章节后显示原文。';
  }
  renderDocuments();
  $('#library-picker-dialog').close();
  showView('story');
  if (persistSession) persistRecentStorySession();
  if (state.storyMode === 'assistant') {
    void ensureStoryAssistantMessages({ force:true }).catch((error) => {
      if (state.story?.id === id) setError($('#assistant-error'), error.message);
    });
  }
  void prepareStoryCharacters([],{resumeOnly:true});
  void checkAutoMemoryCompression(state.story.id, state.story.revision);
}

const checkpointsDialog = $('#story-checkpoints-dialog');
let checkpointRead = 0;
let checkpointBusy = false;

function checkpointFeedback(message, error = false) {
  const feedback = $('#checkpoint-feedback');
  feedback.classList.toggle('danger-text', error);
  feedback.textContent = message;
}
function checkpointMode(busy) {
  checkpointBusy = busy;
  for (const button of checkpointsDialog.querySelectorAll('.checkpoints-body button, .checkpoints-body input')) {
    button.disabled = busy;
  }
}
function updateCheckpointHeading() {
  const s = state.story?.state;
  if (!s || checkpointsDialog.dataset.story !== String(state.story.id)) return;
  const turn = s.world.turn ? '第 ' + s.world.turn + ' 轮' : '故事开始';
  const place = s.world.location?.path?.at(-1);
  const chapter = s.cursor.chapter_title;
  const name = [turn,place || chapter].filter(Boolean).join(' · ');
  const field = $('#checkpoint-name');
  field.placeholder = name;
  field.dataset.fallback = name.slice(0,120);
  $('#checkpoint-current').textContent = [...new Set([s.world.title,chapter,turn].filter(Boolean))].join(' · ');
}
function drawCheckpoints(checkpoints, storyId) {
  const list = $('#checkpoint-list');
  list.replaceChildren();
  $('#checkpoint-count').textContent = String(checkpoints.length);
  if (!checkpoints.length) {
    list.append(node('li','muted checkpoint-empty','还没有存档点。保存后可以随时回到这一刻。'));
    return;
  }
  for (const point of checkpoints) {
    const row = node('li','checkpoint-row');
    const info = node('div','checkpoint-info');
    const stamp = new Date(point.created_at);
    const time = Number.isFinite(stamp.getTime())
      ? stamp.toLocaleString('zh-CN',{year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',hour12:false}) : '';
    const name = node('strong','',point.name);
    info.append(name,node('span','muted tiny',time));
    const actions = node('div','checkpoint-actions');
    for (const [action,label] of [['restore','恢复'],['rename','改名'],['delete','删除']]) {
      const button = node('button', 'quiet-button compact', label);
      button.dataset.checkpointAction = action;
      button.type = 'button';
      button.disabled = checkpointBusy;
      button.setAttribute('aria-label', label + '存档点「' + point.name + '」');
      button.addEventListener('click',()=>changeCheckpoint(action,point,storyId));
      actions.append(button);
    }
    row.append(info,actions);
    list.append(row);
  }
}
async function loadStoryCheckpoints() {
  if (!state.story) return;
  const storyId = state.story.id;
  const seq = ++checkpointRead;
  const checkpoints = await request('/api/v1/stories/'+encodeURIComponent(storyId)+'/checkpoints');
  if (seq !== checkpointRead || state.story?.id !== storyId || !checkpointsDialog.open ||
      checkpointsDialog.dataset.story !== String(storyId)) return;
  updateCheckpointHeading();
  drawCheckpoints(checkpoints,storyId);
}
async function refreshCheckpoints() {
  const storyId = state.story?.id;
  if (!storyId || checkpointBusy) return;
  checkpointFeedback('正在读取存档点…');
  const seq = checkpointRead + 1;
  try {
    await loadStoryCheckpoints();
    if (seq === checkpointRead) checkpointFeedback('');
  } catch (error) {
    if (seq === checkpointRead && storyId === state.story?.id) checkpointFeedback('读取失败，请刷新重试。' + error.message,true);
  }
}
function openStoryCheckpoints() {
  if (!state.story || checkpointsDialog.open) return;
  checkpointsDialog.dataset.story = String(state.story.id);
  $('#checkpoint-name').value = '';
  $('#checkpoint-count').textContent = '…';
  $('#checkpoint-list').replaceChildren();
  updateCheckpointHeading();
  checkpointsDialog.showModal();
  if (checkpointBusy) checkpointFeedback('正在处理上一次操作…');
  else void refreshCheckpoints();
}
$('#story-checkpoint-panel').addEventListener('click', openStoryCheckpoints);
$('#story-checkpoints-open').addEventListener('click', openStoryCheckpoints);
$('#checkpoint-refresh').addEventListener('click', refreshCheckpoints);
checkpointsDialog.addEventListener('close', () => { ++checkpointRead; });
$('#checkpoint-form').addEventListener('submit', event => {
  event.preventDefault();
  if (state.story) void changeCheckpoint('create',null,state.story.id);
});
$('#authoring-receipts').closest('details').addEventListener('toggle', (event) => {
  if (event.currentTarget.open) void loadAuthoringReceipts();
});
$('#story-jump-panel').addEventListener('toggle', async () => {
  if (!state.story || !$('#story-jump-panel').open) return;
  try {
    if (!await ensureStoryChapterDirectory()) return;
    fillStoryJumpChapters();
  } catch (error) { showToast(error.message, 'error'); }
});

function pendingCheckpointOperation(action,storyId,checkpointId,payload,intentName='') {
  const key=action === 'create' ? 'cs-checkpoint-create:'+storyId : 'cs-checkpoint-'+action+':'+storyId+':'+checkpointId;
  let pending=null;
  try { pending=JSON.parse(localStorage.getItem(key)||'null'); } catch { pending=null; }
  if (pending?.request_id && pending.base_revision === payload.base_revision &&
      pending.expected_metadata_version === payload.expected_metadata_version &&
      (!['create','rename'].includes(action) || pending.name === intentName)) return {key,payload:pending};
  const next={...payload,request_id:crypto.randomUUID()};
  localStorage.setItem(key,JSON.stringify(next));
  return {key,payload:next};
}

function clearPendingCheckpointOperation(key,requestId) {
  try {
    const pending=JSON.parse(localStorage.getItem(key)||'null');
    if(pending?.request_id===requestId)localStorage.removeItem(key);
  } catch { localStorage.removeItem(key); }
}

function characterEditDraft(character) {
  if (!character) return '';
  return JSON.stringify({
    temporary: character.temporary || {},
    variable: Object.fromEntries(Object.entries(character.variable || {}).filter(([key]) => CHARACTER_EDIT_VARIABLE_FIELDS.has(key))),
    location: character.location || null,
    present: character.present !== false,
    sceneParticipation: character.sceneParticipation || null
  }, null, 2);
}

function ensureStoryRecordDialog() {
  let dialog = $('#story-record-dialog');
  if (dialog) return dialog;
  dialog = node('dialog', 'story-record-dialog');
  dialog.id = 'story-record-dialog';
  dialog.setAttribute('aria-labelledby', 'story-record-title');
  const header = node('header', 'story-record-header');
  header.append(node('h2', '', '故事记录'));
  header.lastElementChild.id = 'story-record-title';
  const close = node('button', 'quiet-button', '关闭');
  close.type = 'button'; close.id = 'story-record-close'; close.addEventListener('click', () => dialog.close());
  header.append(close);
  const list = node('div', 'story-record-list');
  list.id = 'story-record-list';
  dialog.append(header, list);
  dialog.addEventListener('click', (event) => { if (event.target === dialog) dialog.close(); });
  document.body.append(dialog);
  return dialog;
}

function renderStoryRecordEntries(turns) {
  const dialog = ensureStoryRecordDialog();
  const list = $('#story-record-list', dialog);
  list.replaceChildren();
  let recordCount = 0;
  for (const [index, turn] of turns.entries()) {
    const group = node('section', 'story-record-turn');
    const label = turn.turn_id ? `故事回合 ${turn.turn_id}` : `旧记录 ${Number(turn.legacy_index ?? index) + 1}`;
    const entries = [];
    for (const entry of turn.audit_entries) {
      const original = entry.message || entry;
      const name = entry.type === 'navigation' ? '章节导航' : entry.type === 'assistant_action_receipt' ? '助手操作回执' : entry.type === 'edit' ? '手动编辑' : entry.type === 'duplicate_action' ? '重复行动记录' : entry.type === 'duplicate_narrative' ? '重复旁白记录' : '操作记录';
      entries.push({ name, content: entry.content || original.content || '', timestamp: entry.timestamp || original.timestamp, revision: entry.to_revision ?? entry.revision ?? original.to_revision ?? original.revision, fieldDiff: entry.field_diff_available ? entry.field_diff : original.field_diff_available ? original.field_diff : null });
    }
    for (const change of turn.state_changes) entries.push({ name: '状态变化', content: change.content || '', timestamp: change.timestamp, changes: Array.isArray(change.state_changes) ? change.state_changes : [] });
    for (const usage of turn.usage) entries.push({ name: '模型用量', content: formatUsageLabel(usage.usage), timestamp: usage.created_at, model: usage.model });
    if (!entries.length) continue;
    recordCount += entries.length;
    group.append(node('h3', '', label));
    for (const record of entries) {
      const item = node('article', 'story-record-entry');
      const heading = node('div', 'story-record-entry-heading');
      heading.append(node('strong', '', record.name));
      if (record.timestamp) heading.append(node('time', 'muted tiny', new Date(record.timestamp).toLocaleString()));
      if (record.revision != null) heading.append(node('span', 'muted tiny', `修订 ${record.revision}`));
      item.append(heading);
      if (record.content) item.append(node('p', 'story-record-content', record.content));
      if (record.model) item.append(node('p', 'muted tiny', `模型：${record.model}`));
      if (record.changes?.length) {
        const changes = node('ul', 'story-record-changes');
        for (const change of record.changes) changes.append(node('li', '', `${change.display_name || change.character_id || '角色'} · ${change.path || '状态'}${change.item_id ? ` · ${change.item_id}` : ''}`));
        item.append(changes);
      }
      if (Array.isArray(record.fieldDiff)) {
        const diffs = node('ul', 'story-record-changes');
        for (const diff of record.fieldDiff) diffs.append(node('li', '', `${diff.path || '字段'}：${JSON.stringify(diff.before ?? null)} → ${JSON.stringify(diff.after ?? null)}`));
        if (diffs.childElementCount) item.append(diffs);
      } else if (record.name === '手动编辑') item.append(node('p', 'muted tiny', '旧记录未保存字段差异。'));
      group.append(item);
    }
    list.append(group);
  }
  if (!recordCount) list.append(node('p', 'muted tiny', '当前故事还没有操作、状态变化或用量记录。'));
  return recordCount;
}

// A cue is scoped to this draft and branch. Only a committed turn consumes it.
let pendingSourceHint=null;
let shiftingSource=false;
function sourceHintActive(){
  return Boolean(pendingSourceHint && pendingSourceHint.story===state.story?.id && pendingSourceHint.branch===state.story?.current_branch_id);
}
function syncSourceHint(){
  const active=sourceHintActive();
  for(const button of $$('[data-source-hint]')){
    button.setAttribute('aria-pressed',String(active));
    button.textContent=active?'✓ 原文提点':'原文提点';
    button.title=active?'下一回合尽量贴近当前原文，再点取消':'仅下一回合尽量贴近当前原文，不强制推进';
  }
  for(const tip of $$('.source-step-tip'))tip.textContent=active?'已开启 · 仅下一回合贴近当前原文，再点取消。':'正数向后，负数向前。只移动原文，不改剧情。';
}
function toggleSourceHint(){
  if(!state.story)return;
  pendingSourceHint=sourceHintActive()?null:{story:state.story.id,branch:state.story.current_branch_id};
  syncSourceHint();
  if(!$('#active-source-dialog')?.open)showToast(pendingSourceHint?'下一回合将尽量贴近当前原文':'已取消原文提点');
}
$('#story-source-hint').addEventListener('click',toggleSourceHint);

function sourceTools(){
  const root=node('section','source-step-tools');
  function button(label,action){
    const b=node('button','quiet-button compact',label);
    b.type='button';b.onclick=action;return b;
  }
  const cue=button('原文提点',toggleSourceHint);cue.dataset.sourceHint='';
  const form=node('form','source-step-row');
  const amount=node('input','');amount.type='text';amount.value='1';amount.placeholder='如 -3';amount.setAttribute('aria-label','移动数量，负数后退');
  const unit=node('select','');unit.setAttribute('aria-label','移动单位');
  unit.add(new Option('段','paragraphs'));unit.add(new Option('码点','codepoints'));unit.add(new Option('轮（按步长）','rounds'));
  const apply=button('调整游标');apply.type='submit';
  form.append(amount,unit,apply);
  form.onsubmit=e=>{e.preventDefault();move(Number(amount.value.trim().replace(/^−/,'-')),unit.value);};
  const tip=node('p','source-step-tip muted tiny');tip.setAttribute('role','status');
  root.append(cue,form,tip);
  async function move(delta,mode){
    const story=state.story;
    if(!story||shiftingSource)return;
    if(!Number.isSafeInteger(delta)||!delta){tip.textContent='请输入非零整数，例如 3 或 -3。';amount.focus();return;}
    if($('#send-story-action').disabled){tip.textContent='本轮正在生成，请稍后移动。';return;}
    shiftingSource=true;
    const policy=$('#story-advance-policy').value;
    const send=$('#send-story-action');send.disabled=true;
    tip.textContent='正在调整原文位置…';
    try{
      const result=await request('/api/v1/stories/'+encodeURIComponent(story.id)+'/source-shift',{method:'POST',body:{
        branch_id:story.current_branch_id,base_revision:story.revision,unit:mode,delta
      }});
      if(state.story?.id!==story.id||state.story.revision!==story.revision)return;
      state.story=result.story;
      // A deliberate move should reveal the new mark, unlike an incoming message.
      clearSourceReadingPosition(story);
      $('#right-panel-content .side-source-text')?.remove();
      renderStory();
      $('#story-advance-policy').value=policy;
      for(const tools of $$('.source-step-tools')){
        tools.querySelector('select').value=unit.value;
        tools.querySelector('input').value=amount.value;
        if(result.limited)tools.querySelector('.source-step-tip').textContent=delta<0?'已到全书开头。':'已到全书末尾。';
      }
    }catch(error){tip.textContent=error.message;}
    finally{shiftingSource=false;send.disabled=false;}
  }
  return root;
}

function ensureActiveSourceDialog() {
  let dialog = $('#active-source-dialog');
  if (dialog) return dialog;
  dialog = node('dialog', 'active-source-dialog');
  dialog.id = 'active-source-dialog';
  dialog.setAttribute('aria-labelledby', 'active-source-dialog-title');
  const header = node('header', 'active-source-dialog-header');
  const title = node('h2', '', '原文窗口');
  title.id = 'active-source-dialog-title';
  const close = node('button', 'quiet-button', '关闭');
  close.type = 'button'; close.addEventListener('click', () => dialog.close());
  header.append(title, close);
  const meta = node('p', 'muted tiny', '');
  meta.id = 'active-source-dialog-meta';
  const content = node('div', 'active-source-dialog-content');
  content.id = 'active-source-dialog-content';
  dialog.append(header, meta, content);
  dialog.addEventListener('click', (event) => { if (event.target === dialog) dialog.close(); });
  document.body.append(dialog);
  return dialog;
}

function showActiveSourceDialog(metadata) {
  const dialog = ensureActiveSourceDialog();
  dialog.dataset.storyId = String(state.story?.id || '');
  $('#active-source-dialog-meta', dialog).textContent = metadata;
  const container = $('#active-source-dialog-content', dialog);
  const revision = `${state.story.id}:${state.story.revision}:${$('#story-advance-policy').value}`;
  if (dialog.open && container.dataset.storyRevision===revision) return;
  container.dataset.storyRevision=revision;
  container.replaceChildren();
  if (!dialog.open) dialog.showModal();
  renderSourceMap(container,{surface:'dialog'});
}

function decisionCardEntries(value) {
  if (Array.isArray(value)) return value.map((card, index) => [String(card?.id || index), card]);
  if (value && typeof value === 'object') return Object.entries(value);
  return [];
}

function renderDecisionCards(world) {
  const container = $('#story-decision-card-list');
  if (!container) return;
  container.replaceChildren();
  const entries = decisionCardEntries(world?.decisionCards);
  if (!entries.length) container.append(node('p', 'muted tiny', '当前存档还没有规则卡。'));
  for (const [key, card] of entries) {
    if (!card || typeof card !== 'object' || Array.isArray(card)) continue;
    const id = String(card.id || key);
    const canonical = typeof card.name === 'string' && typeof card.instructions === 'string' && card.state && typeof card.state === 'object' && !Array.isArray(card.state);
    const row = node('div', 'character-state-card');
    row.append(node('strong', '', card.name || card.title || id));
    row.append(node('p', 'muted tiny', card.instructions || card.content || card.description || '旧版规则卡'));
    const actions = node('div', 'inline-actions');
    const toggle = node('button', 'quiet-button compact', card.enabled === false ? '启用' : '停用');
    toggle.type = 'button';
    toggle.addEventListener('click', async () => {
      if (!state.story) return;
      try {
        state.story = await request(`/api/v1/stories/${encodeURIComponent(state.story.id)}/decision-cards/${encodeURIComponent(id)}`, {
          method: 'PATCH', body: { base_revision: state.story.revision, patch: { enabled: card.enabled === false } },
        });
        renderStory(); await loadStories(); showToast('规则卡状态已保存。');
      } catch (error) { setError($('#story-error'), error.message); }
    });
    actions.append(toggle);
    if (canonical) {
      const edit = node('button', 'quiet-button compact', '编辑');
      edit.type = 'button';
      edit.addEventListener('click', async () => {
        const name = await askText('编辑规则卡名称', { value: card.name });
        if (name == null) return;
        const instructions = await askText('编辑规则卡指令', { value: card.instructions, multiline: true });
        if (instructions == null) return;
        const rawState = await askText('编辑规则卡状态 JSON', { value: JSON.stringify(card.state, null, 2), multiline: true });
        if (rawState == null) return;
        try {
          const stateValue = JSON.parse(rawState);
          state.story = await request(`/api/v1/stories/${encodeURIComponent(state.story.id)}/decision-cards/${encodeURIComponent(id)}`, {
            method: 'PATCH', body: { base_revision: state.story.revision, patch: { name, instructions, state: stateValue } },
          });
          renderStory(); await loadStories(); showToast('规则卡已保存。');
        } catch (error) { setError($('#story-error'), error instanceof SyntaxError ? '规则卡状态 JSON 格式无效。' : error.message); }
      });
      const saveTemplate = node('button', 'quiet-button compact', '保存为模板');
      saveTemplate.type = 'button';
      saveTemplate.addEventListener('click', async () => {
        const name = await askText('保存规则卡模板', { value: card.name });
        if (!name?.trim()) return;
        try {
          await request('/api/v1/character-templates', { method: 'POST', body: {workspace_id:state.workspaceId, name: name.trim(), kind: 'decision', data: { name: card.name, instructions: card.instructions, state: card.state } } });
          await loadTemplates(); renderDecisionTemplateOptions(); showToast('规则卡模板已保存。');
        } catch (error) { setError($('#story-error'), error.message); }
      });
      const revise = node('button', 'quiet-button compact', '修改式生成');
      revise.type = 'button';
      revise.onclick = () => {
        const story = state.story;
        if (!story) return;
        openCardRevision({ target: 'decision_instance', id, story_id: story.id, base_revision: story.revision }, card.name, async result => {
          if (state.story?.id === story.id && state.story.revision === story.revision) {
            state.story = result.story;
            renderStory();
          }
          await loadStories();
        });
      };
      actions.append(edit, revise, saveTemplate);
    }
    const remove = node('button', 'quiet-button compact', '删除');
    remove.type = 'button';
    remove.addEventListener('click', async () => {
      if (!state.story || !(await askConfirm(`删除规则卡“${card.name || card.title || id}”？`, '此操作会写入新的故事修订。', '删除规则卡'))) return;
      try {
        state.story = await request(`/api/v1/stories/${encodeURIComponent(state.story.id)}/decision-cards/${encodeURIComponent(id)}`, {
          method: 'DELETE', body: { base_revision: state.story.revision },
        });
        renderStory(); await loadStories(); showToast('规则卡已删除。');
      } catch (error) { setError($('#story-error'), error.message); }
    });
    actions.append(remove); row.append(actions); container.append(row);
  }
  renderDecisionTemplateOptions();
}

function renderDecisionTemplateOptions() {
  const select = $('#decision-template-select');
  if (!select) return;
  const selected = select.value;
  select.replaceChildren(option('', '选择规则卡模板'));
  for (const template of (state.templates || []).filter((item) => item.kind === 'decision')) {
    select.append(option(template.id, `${template.name} · r${template.current_revision}`));
  }
  if ([...select.options].some((item) => item.value === selected)) select.value = selected;
}

function selectedDecisionTemplate() {
  return (state.templates || []).find((item) => item.id === $('#decision-template-select')?.value && item.kind === 'decision') || null;
}

const cardRevisionRequests = new Map();

// Reopening an in-flight preview must share its request and its watcher.
// Only a definitive failure or an explicit new preview gets a fresh ID.
async function requestCardPreview(payload, regenerate) {
  const key=JSON.stringify(payload);
  let entry=cardRevisionRequests.get(key);
  if (!entry || (regenerate && entry.done)) {
    if (cardRevisionRequests.size>=30) {
      const old=[...cardRevisionRequests].find(([,value])=>value.done);
      if (old) cardRevisionRequests.delete(old[0]);
    }
    entry={id:crypto.randomUUID()};
    cardRevisionRequests.set(key,entry);
  }
  if (!entry.pending) {
    entry.pending=(async()=>{
      if (!entry.jobId) {
        const queued=await request('/api/v1/card-revisions',{method:'POST',body:{...payload,request_id:entry.id}});
        entry.jobId=queued.job_id;
      }
      const job=await waitForJobResult(entry.jobId,'card-revision');
      entry.done=true;
      return {jobId:entry.jobId,result:job.result};
    })().catch(error=>{
      if (['failed','cancelled'].includes(error.jobStatus) && !error.transportUnknown && cardRevisionRequests.get(key)===entry)
        cardRevisionRequests.delete(key);
      entry.pending=null;
      throw error;
    });
  }
  return entry.pending;
}

function editablePreview(title, id) {
  const dialog = node('dialog', 'app-dialog authoring-preview-dialog');
  const form = node('form', 'app-dialog-form');
  const heading = node('h2', '', title);
  heading.id = id;
  dialog.setAttribute('aria-labelledby', id);
  const status = node('p', 'tiny muted');
  status.setAttribute('role', 'status');
  const cancel = node('button', 'quiet-button', '取消');
  cancel.type = 'button';
  cancel.onclick = () => dialog.close();
  const preview = node('button', 'primary-button', '预览');
  preview.type = 'submit';
  const apply = node('button', 'primary-button', '应用修改');
  apply.type = 'button';
  apply.hidden = true;
  const actions = node('div', 'app-dialog-actions');
  actions.append(cancel, preview, apply);
  form.append(heading);
  dialog.append(form);
  dialog.addEventListener('close', () => dialog.remove(), { once: true });
  return { dialog, form, status, cancel, preview, apply, actions };
}

function revisionDifferenceValue(value,path) {
  if (value===undefined) return '—';
  if (typeof value==='string') return value||'（空）';
  if (path==='variable.possibilities' && Array.isArray(value))
    return value.map((row,i)=>(i+1)+'. '+row.condition+' · '+(row.enabled?'已开启':'关闭')+'\n'+row.prompt).join('\n\n')||'（无）';
  if (Array.isArray(value) && value.every(item=>typeof item==='string')) return value.join('、')||'（空）';
  return JSON.stringify(value,null,2);
}

function revisionDifferences(before, after, patch, path = '') {
  return Object.entries(patch).flatMap(([field, value]) => {
    const name = path ? path + '.' + field : field;
    const oldValue = before?.[field];
    const newValue = after?.[field];
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      return revisionDifferences(oldValue, newValue, value, name);
    }
    return JSON.stringify(oldValue) === JSON.stringify(newValue) ? [] : [{ name, oldValue, newValue }];
  });
}

function openCardRevision(target, name, onApplied, supplement=null) {
  const { dialog, form, status, cancel, preview, apply, actions } = editablePreview((supplement?'补充式生成':'修改式生成')+' · ' + name, 'card-revision-title');
  const choices=[];
  if(supplement){
    const fields=node('fieldset','inline-actions');
    fields.append(node('legend','','仅补充勾选的空项'));
    for(const [path,title] of Object.entries(CHARACTER_FIELD_LABELS)){
      if(!/^(fixed\.(role|gender|age|mbti|hairColor|personalityKeywords|description|background|identityKeywords|appearance|body)|temporary\.(behavior|expression|psychology|holdingItem)|variable\.(hairStyle|attitude|socialIdentity))$/.test(path))continue;
      const [group,key]=path.split('.');
      const value=supplement[group]?.[key];
      if((Array.isArray(value)?value.length:String(value??'').trim())||supplement.extra?.chuanshu?.field_locks?.[path]?.locked)continue;
      const label=node('label','inline-actions');
      const box=node('input');box.type='checkbox';box.checked=true;box.value=path;
      box.style.cssText='width:1.1rem;min-height:0;height:1.1rem;padding:0';
      label.append(box,node('span','',title));fields.append(label);choices.push(box);
    }
    if(!choices.length){fields.append(node('p','muted','没有可补充的空项。要重写已有词条，请使用修改式生成。'));preview.disabled=true;}
    form.append(fields);
  }
  const label = node('label', 'authoring-field', supplement?'补充要求（可选）':'修改要求');
  const instructions = node('textarea');
  instructions.rows = 3;
  instructions.maxLength = 12000;
  instructions.required = !supplement;
  label.append(instructions);
  const results = node('div', 'authoring-preview-results');
  preview.textContent = '生成预览';
  form.append(label, results, status, actions);
  let jobId = '';
  form.addEventListener('input', () => {
    jobId = '';
    results.replaceChildren();
    status.textContent = '';
    apply.hidden = true;
    preview.textContent = '生成预览';
    preview.disabled = Boolean(supplement&&!choices.some(c=>c.checked));
  });
  form.onsubmit = async (event) => {
    event.preventDefault();
    const requirements = instructions.value.trim() || (supplement?'按已有资料简明补齐所选空项，不改其他内容。':'');
    if (!requirements || preview.disabled) return;
    const payload = { ...target, instructions: requirements };
    if(supplement)payload.supplement_fields=choices.filter(c=>c.checked).map(c=>c.value);
    const regenerate=Boolean(jobId);
    jobId='';
    results.replaceChildren();
    apply.hidden=true;
    instructions.disabled = preview.disabled = true;
    for(const box of choices)box.disabled=true;
    status.textContent = '正在生成修改建议…';
    try {
      const {jobId:previewId,result}=await requestCardPreview(payload,regenerate);
      if (!dialog.open) return;
      if (result.no_changes) {
        jobId=previewId;
        status.textContent='模型没有提出改动，原卡已保留。可以补充具体事实或指定词条后再试。';
        preview.textContent='重新生成预览';
        preview.disabled=false;
        return;
      }
      if (result.memory_additions?.length) {
        const entry=node('section','authoring-difference');
        entry.append(node('strong','','新增事件记忆 · 保留已有记忆'),
          node('pre','',result.memory_additions.map(text=>'＋ '+text).join('\n')));
        results.append(entry);
      }
      for (const change of revisionDifferences(result.before, result.after, result.patch)) {
        const display = value => revisionDifferenceValue(value,change.name);
        const entry = node('section', 'authoring-difference');
        entry.append(node('strong', '', CHARACTER_FIELD_LABELS[change.name] || change.name.replaceAll('.', ' · ')), node('pre', '', '原值  ' + display(change.oldValue)),
          node('pre', '', '新值  ' + display(change.newValue)));
        results.append(entry);
      }
      jobId = previewId;
      status.textContent = result.skipped_fields?.length
        ? '以下词条格式不完整，保留原值。'+result.skipped_fields.map(path=>CHARACTER_FIELD_LABELS[path]||path).join('、')
        : '';
      preview.textContent = '重新生成预览';
      preview.disabled = false;
      apply.hidden = false;
      apply.focus({preventScroll:true});
      dialog.scrollTop = 0;
    } catch (error) {
      status.textContent = error.message;
      preview.textContent = error.transportUnknown ? '查询原任务' : '重新生成预览';
      preview.disabled = false;
    } finally { instructions.disabled = false;for(const box of choices)box.disabled=false; }
  };
  apply.onclick = async () => {
    if (!jobId) return;
    cancel.disabled = instructions.disabled = preview.disabled = apply.disabled = true;
    for(const box of choices)box.disabled=true;
    status.textContent = '正在保存…';
    try {
      const result = await request('/api/v1/card-revisions/' + encodeURIComponent(jobId) + '/confirm', { method: 'POST', body: {} });
      dialog.close();
      await onApplied(result);
      showToast('修改已保存。');
    } catch (error) {
      if (!dialog.open) { showToast(error.message, 'error'); return; }
      status.textContent = error.message;
      cancel.disabled = instructions.disabled = preview.disabled = apply.disabled = false;
      for(const box of choices)box.disabled=false;
    }
  };
  dialog.addEventListener('cancel', event => { if (cancel.disabled) event.preventDefault(); });
  document.body.append(dialog);
  dialog.showModal();
  instructions.focus();
}

const LOCATION_LOCK_CONTROLS = ['name', 'path', 'parentId', 'aliases', 'description', 'openHours', 'dynamicStatus', 'kind', 'detailStatus'];

function locationDraftLocation(world) {
  return (world?.locationRegistry || []).find((entry) => String(entry.id) === selectedLocationDraftId) || null;
}

function invalidateLocationPreview(message = '草稿已更改，请重新预览。') {
  if (!pendingLocationPreview) return;
  pendingLocationPreview = null;
  $('#location-confirm-save').disabled = true;
  $('#location-authoring-status').textContent = message;
}

function fillLocationDraft(location, isNew = false) {
  $('#location-draft-name').value = location?.name || '';
  $('#location-draft-parent').value = location?.parentId || '';
  $('#location-draft-aliases').value = (location?.aliases || []).join('\n');
  $('#location-draft-kind').value = location?.kind || 'unknown';
  $('#location-draft-detail-status').value = location?.detailStatus || 'needs_review';
  $('#location-draft-description').value = location?.description || '';
  $('#location-draft-open-hours').value = location?.openHours || '';
  $('#location-draft-dynamic-status').value = location?.dynamicStatus || '';
  const locks = new Set(location?.lockedFields || []);
  for (const control of $$('[data-location-lock]')) control.checked = locks.has(control.dataset.locationLock);
  const pathLabel = $('#location-draft-path');
  pathLabel.textContent = location?.path?.length ? `完整路径：${location.path.join(' › ')}` : isNew ? '完整路径：预览后生成' : '完整路径：尚未设置';
  $('#location-preview-delete').disabled = isNew || !location;
  locationDraftDirty = false;
}

function updateLocationDraftPath() {
  const world = state.story?.state?.world || {};
  const selected = locationDraftLocation(world);
  const parentId = $('#location-draft-parent').value;
  const parentPath = (world.locationRegistry || []).find((entry) => String(entry.id) === parentId)?.path || [];
  const name = $('#location-draft-name').value.trim();
  const path = selected?.path?.length ? selected.path : [...parentPath, ...(name ? [name] : [])];
  $('#location-draft-path').textContent = path.length ? `完整路径：${path.join(' › ')}` : '完整路径：预览后生成';
}

function renderLocationAuthoring(story) {
  const panel = $('#story-location-authoring');
  if (!panel || !story) return;
  const world = story.state.world || {};
  const registry = Array.isArray(world.locationRegistry) ? world.locationRegistry : [];
  if (locationEditorStoryId !== String(story.id)) {
    locationEditorStoryId = String(story.id);
    selectedLocationDraftId = '';
    locationDraftDirty = false;
    pendingLocationPreview = null;
    $('#location-authoring-status').textContent = '尚未预览。';
    $('#location-authoring-preview').textContent = '';
    $('#location-confirm-save').disabled = true;
  }
  if (pendingLocationPreview && pendingLocationPreview.baseRevision !== story.revision) {
    invalidateLocationPreview('存档修订已变化，请重新预览。');
  }
  const select = $('#location-draft-select');
  const registrySignature = JSON.stringify(registry.map(({ id, name, path }) => [String(id), name, path]));
  if (select.dataset.registrySignature !== registrySignature) {
    const selected = selectedLocationDraftId || select.value;
    select.replaceChildren(option('', '选择地点'));
    for (const location of registry) select.append(option(String(location.id), `${location.path?.join(' › ') || location.name || location.id}${location.detailStatus === 'needs_review' ? ' · 需复核' : ''}`));
    select.append(option('__new__', '新建地点'));
    select.dataset.registrySignature = registrySignature;
    if ([...select.options].some((item) => item.value === selected)) select.value = selected;
  }
  if (selectedLocationDraftId && !registry.some((entry) => String(entry.id) === selectedLocationDraftId) && selectedLocationDraftId !== '__new__') selectedLocationDraftId = '';
  if (select.value !== selectedLocationDraftId) select.value = selectedLocationDraftId;

  const parent = $('#location-draft-parent');
  const previousParent = parent.value;
  parent.replaceChildren(option('', '无（顶层）'));
  for (const location of registry) {
    if (String(location.id) === selectedLocationDraftId) continue;
    parent.append(option(String(location.id), location.path?.join(' › ') || location.name || location.id));
  }
  if ([...parent.options].some((item) => item.value === previousParent)) parent.value = previousParent;
  else parent.value = locationDraftLocation(world)?.parentId || '';

  const focusedInsideEditor = panel.contains(document.activeElement);
  if (!locationDraftDirty && !focusedInsideEditor) {
    const current = locationDraftLocation(world);
    fillLocationDraft(current, selectedLocationDraftId === '__new__');
  }
  const selected = locationDraftLocation(world);
  $('#location-preview-delete').disabled = !selected || selectedLocationDraftId === '__new__';
  updateLocationDraftPath();
}

function locationDraftCommand(op) {
  const world = state.story?.state?.world || {};
  const current = locationDraftLocation(world);
  const creating = selectedLocationDraftId === '__new__';
  if (op === 'delete') {
    if (!current) throw new Error('请先选择要删除的地点。');
  } else if (!$('#location-draft-name').value.trim()) {
    throw new Error('地点名称不能为空。');
  }
  const entityId = creating ? `location_${crypto.randomUUID().replaceAll('-', '')}` : String(current.id);
  const commandId = `location-${crypto.randomUUID()}`;
  if (op === 'delete') return { id: commandId, op, entity_type: 'location', entity_id: entityId };
  const aliases = $('#location-draft-aliases').value.split(/\r?\n/u).map((item) => item.trim()).filter(Boolean);
  const desired = {
    name: $('#location-draft-name').value.trim(),
    parentId: $('#location-draft-parent').value || null,
    aliases,
    kind: $('#location-draft-kind').value,
    detailStatus: $('#location-draft-detail-status').value,
    description: $('#location-draft-description').value.trim(),
    openHours: $('#location-draft-open-hours').value.trim(),
    dynamicStatus: $('#location-draft-dynamic-status').value.trim(),
  };
  const visibleLocks = $$('[data-location-lock]').filter((control) => control.checked).map((control) => control.dataset.locationLock);
  const hiddenLocks = (current?.lockedFields || []).filter((field) => !LOCATION_LOCK_CONTROLS.includes(field));
  const desiredLocks = [...new Set([...hiddenLocks, ...visibleLocks])].sort();
  const patch = {};
  for (const [field, value] of Object.entries(desired)) {
    const previous = field === 'parentId' ? (current?.[field] || null) : (current?.[field] ?? (field === 'aliases' ? [] : ''));
    if (creating || JSON.stringify(previous) !== JSON.stringify(value)) patch[field] = value;
  }
  const currentLocks = [...(current?.lockedFields || [])].sort();
  if (creating || JSON.stringify(currentLocks) !== JSON.stringify(desiredLocks)) patch.lockedFields = desiredLocks;
  return { id: commandId, op: creating ? 'create' : 'update', entity_type: 'location', entity_id: entityId, patch };
}

async function previewLocationCommand(op) {
  if (!state.story) return;
  try {
    const command = locationDraftCommand(op);
    if (command.op === 'update' && !Object.keys(command.patch).length) throw new Error('草稿没有需要保存的变化。');
    const requestId = `location-draft-${crypto.randomUUID()}`;
    const payload = { request_id: requestId, base_revision: state.story.revision, commands: [command] };
    const result = await request(`/api/v1/stories/${encodeURIComponent(state.story.id)}/commands`, { method: 'POST', body: { ...payload, dry_run: true } });
    pendingLocationPreview = { storyId: state.story.id, baseRevision: state.story.revision, payload };
    locationDraftDirty = false;
    $('#location-authoring-preview').textContent = JSON.stringify({ changes: result.changes || [], references: result.references || [], warnings: result.warnings || [] }, null, 2);
    $('#location-authoring-status').textContent = '预览已完成；存档尚未改变。确认差异后点“确认保存”。';
    $('#location-confirm-save').textContent = command.op === 'delete' ? '确认删除' : '确认保存';
    $('#location-confirm-save').disabled = false;
  } catch (error) {
    pendingLocationPreview = null;
    $('#location-confirm-save').disabled = true;
    $('#location-authoring-status').textContent = `预览失败：${error.message}`;
  }
}

$('#location-draft-select').addEventListener('change', () => {
  invalidateLocationPreview('已切换地点，请重新预览。');
  selectedLocationDraftId = $('#location-draft-select').value;
  locationDraftDirty = false;
  renderLocationAuthoring(state.story);
  fillLocationDraft(locationDraftLocation(state.story?.state?.world), selectedLocationDraftId === '__new__');
  $('#location-authoring-status').textContent = selectedLocationDraftId ? '草稿尚未保存。' : '请选择地点或新建地点。';
});
$('#location-new-draft').addEventListener('click', () => {
  invalidateLocationPreview('新草稿尚未预览。');
  selectedLocationDraftId = '__new__';
  $('#location-draft-select').value = '__new__';
  renderLocationAuthoring(state.story);
  fillLocationDraft(null, true);
  $('#location-authoring-status').textContent = '新地点草稿尚未写入存档。';
});
for (const control of $$('#story-location-authoring input, #story-location-authoring select, #story-location-authoring textarea')) {
  if (control.id === 'location-draft-select') continue;
  control.addEventListener('input', () => {
    locationDraftDirty = true;
    invalidateLocationPreview();
    $('#location-confirm-save').textContent = '确认保存';
    updateLocationDraftPath();
  });
  control.addEventListener('change', () => {
    locationDraftDirty = true;
    invalidateLocationPreview();
    $('#location-confirm-save').textContent = '确认保存';
    updateLocationDraftPath();
  });
}
$('#location-preview-save').addEventListener('click', () => previewLocationCommand('update'));
$('#location-preview-delete').addEventListener('click', () => previewLocationCommand('delete'));
$('#location-confirm-save').addEventListener('click', async () => {
  const preview = pendingLocationPreview;
  if (!preview || preview.storyId !== state.story?.id) return;
  if (preview.baseRevision !== state.story.revision) {
    invalidateLocationPreview('存档修订已变化，请重新预览。');
    return;
  }
  const button = $('#location-confirm-save');
  button.disabled = true;
  try {
    const result = await request(`/api/v1/stories/${encodeURIComponent(preview.storyId)}/commands`, { method: 'POST', body: preview.payload });
    if (!result.story || !result.receipt) throw new Error('服务未返回已应用的故事修订与作者回执。');
    state.story = result.story;
    const command = preview.payload.commands[0];
    const deleting = command.op === 'delete';
    selectedLocationDraftId = deleting ? '' : command.entity_id;
    locationDraftDirty = false;
    pendingLocationPreview = null;
    let persisted;
    try {
      persisted = await request(`/api/v1/stories/${encodeURIComponent(preview.storyId)}`);
      if (persisted.revision !== result.story.revision) throw new Error(`回读修订 ${persisted.revision} 与提交修订 ${result.story.revision} 不一致。`);
      const storedLocation = (persisted.state.world.locationRegistry || []).find((entry) => String(entry.id) === command.entity_id);
      if ((!deleting && !storedLocation) || (deleting && storedLocation)) throw new Error('地点目录回读与提交结果不一致。');
      state.story = persisted;
      renderStory();
      fillLocationDraft(storedLocation, false);
      $('#location-authoring-status').textContent = deleting ? '地点已删除并完成持久化回读。' : '地点已保存并完成持久化回读。';
      $('#location-authoring-preview').textContent = JSON.stringify({ receipt: result.receipt, location: storedLocation || null, revision: persisted.revision }, null, 2);
      $('#location-confirm-save').textContent = '确认保存';
      showToast(deleting ? '地点已删除。' : '地点已保存。');
    } catch (readbackError) {
      $('#location-authoring-status').textContent = `写入已取得服务端回执，但持久化回读失败：${readbackError.message}`;
      $('#location-authoring-preview').textContent = JSON.stringify({ receipt: result.receipt, submitted_revision: result.story.revision }, null, 2);
    }
  } catch (error) {
    button.disabled = false;
    $('#location-authoring-status').textContent = `保存未完成：${error.message}`;
  }
});

async function saveStoryCalendar(patch) {
  if (!state.story) return;
  state.story = await request(`/api/v1/stories/${encodeURIComponent(state.story.id)}/edits`, { method: 'POST', body: { base_revision: state.story.revision, target: 'world', patch } });
  renderStory();
  await loadStories();
  showToast('时间日历已保存。');
}

function renderStoryCalendarSettings() {
  const panel = $('#story-management-panel');
  panel.querySelector('[data-story-calendar-settings]')?.remove();
  if (!state.story) return;
  const section = createStoryCalendarControls({ document, world: state.story.state.world, onSave: saveStoryCalendar });
  section.dataset.storyCalendarSettings = 'true';
  panel.insertBefore(section, panel.querySelector('summary').nextSibling);
}

function openStoryCalendar() {
  if (!state.story) return;
  $('#story-calendar-dialog')?.remove();
  const dialog = document.createElement('dialog');
  dialog.id = 'story-calendar-dialog';
  dialog.className = 'picker-dialog';
  dialog.setAttribute('aria-label', '时间日历');
  const close = node('button', 'quiet-button', '关闭时间日历');
  close.type = 'button';
  close.addEventListener('click', () => dialog.close());
  const section = createStoryCalendarControls({ document, world: state.story.state.world, onSave: async (patch) => { await saveStoryCalendar(patch); dialog.close(); } });
  dialog.append(close, section);
  dialog.addEventListener('close', () => dialog.remove(), { once: true });
  document.body.append(dialog);
  dialog.showModal();
}

function ensureStoryCalendarButtons() {
  for (const selector of ['#roleplay-tool-actions', '#assistant-tool-actions']) {
    const host = $(selector);
    if (!host || host.querySelector('[data-open-story-calendar]')) continue;
    const button = node('button', 'quiet-button', '时间日历');
    button.type = 'button';
    button.dataset.openStoryCalendar = 'true';
    button.addEventListener('click', openStoryCalendar);
    host.append(button);
  }
}

function captureStoryMessageAnchor(list) {
  if (!list?.clientHeight || !list.getClientRects().length) return null;
  const bounds = list.getBoundingClientRect();
  const message = [...list.querySelectorAll('[data-story-message-key]')]
    .find((item) => item.getBoundingClientRect().bottom > bounds.top + 1);
  if (!message) return null;
  return {
    storyId: String(list.dataset.storyId || ''),
    key: String(message.dataset.storyMessageKey || ''),
    offset: message.getBoundingClientRect().top - bounds.top
  };
}

function restoreStoryMessageAnchor(list, anchor) {
  if (!list || !anchor?.key || String(list.dataset.storyId || '') !== String(anchor.storyId || '')) return false;
  const message = [...list.querySelectorAll('[data-story-message-key]')]
    .find((item) => item.dataset.storyMessageKey === anchor.key);
  if (!message) return false;
  const bounds = list.getBoundingClientRect();
  list.scrollTop += message.getBoundingClientRect().top - bounds.top - Number(anchor.offset || 0);
  return true;
}

function rememberStoryMessageAnchor(list = $('#story-message-list')) {
  const anchor = captureStoryMessageAnchor(list);
  if (anchor) state.storyMessageAnchor = {...anchor, atEnd:list.scrollHeight-list.clientHeight-list.scrollTop<=3};
}

function ensureStoryMessageViewportObservers(list) {
  if (!list || list.dataset.viewportObserversReady === 'true') return;
  list.dataset.viewportObserversReady = 'true';
  list.addEventListener('scroll', () => rememberStoryMessageAnchor(list), { passive: true });
  const restoreSavedAnchor = () => {
    if (!state.storyMessageAnchor || state.storyMessageAnchor.storyId !== String(list.dataset.storyId || '')) return;
    requestAnimationFrame(() => requestAnimationFrame(() => {
      const anchor=state.storyMessageAnchor;
      if (!anchor || anchor.storyId!==String(list.dataset.storyId || '')) return;
      if (anchor.atEnd) list.scrollTop=list.scrollHeight;
      else restoreStoryMessageAnchor(list,anchor);
    }));
  };
  window.addEventListener('resize', restoreSavedAnchor, { passive: true });
  window.visualViewport?.addEventListener('resize', restoreSavedAnchor, { passive: true });
  if (typeof ResizeObserver === 'function') {
    state.storyMessageResizeObserver = new ResizeObserver(restoreSavedAnchor);
    state.storyMessageResizeObserver.observe(list);
  }
}

function storyTranscriptFollowsLatest() {
  const list = $('#story-message-list');
  const windowState = state.storyMessageWindow;
  if (!state.story || !windowState || windowState.storyId !== String(state.story.id)
    || windowState.unseenCount > 0 || windowState.end < windowState.loadedTurnCount) return false;
  if (!list || !list.getClientRects().length) return true;
  return list.scrollHeight - list.clientHeight - list.scrollTop <= 48;
}

function updateNavigationButtons() {
  setHidden($('#story-turn-redo'), !state.story?.can_redo_turn);
  const change = state.story?.undo_action === 'change';
  const transfer = state.story?.undo_action === 'transfer';
  const undo = $('#story-turn-undo');
  undo.textContent = transfer ? '撤回引渡' : change ? '撤回修改' : '撤回上一轮';
  undo.title = transfer ? '同时恢复引渡前两个存档的角色' : change ? '撤回最近一次存档修改，剧情先保留' : '撤回上一轮，时间、地点和角色状态一起恢复';
  setHidden($('#story-turn-whole'), !(change && state.story?.state.world.turn > 0));
}

function renderStory(options = {}) {
  if(state.story)syncStoryBook();
  syncCharacterPreparation();
  ensureStoryCalendarButtons();
  renderStatusLights();
  setHidden($('#story-create-card'), Boolean(state.story));
  setHidden($('#story-workspace'), !state.story);
  setHidden($('#story-mode-switch'), !state.story);
  updateNavigationButtons();
  if (!state.story) { state.storyMessageWindow=null; state.storyMessageAnchor=null; state.storyTranscriptMessages=[];state.storyMessageCursor=null;state.storyMessageLoadedEarlier=false;state.storyFullMessages=null;state.storyAssistantMessages=null;const list=$('#story-message-list'); list?.replaceChildren(); if(list)list.dataset.storyId=''; $('#story-record-dialog')?.close(); $('#active-source-dialog')?.close(); checkpointsDialog.close(); state.storyMode='roleplay';$('#story-title').textContent = '故事扮演'; $('#story-rename-button')?.classList.add('hidden'); $('#story-delete-button')?.classList.add('hidden'); $('#story-save-state').textContent = state.document ? '准备创建' : '先选择作品'; $('#story-action').value=''; state.renderedStoryId=''; refreshStoryMemoryCompressionUI(); renderRightPanel(state.rightTab || 'chapters'); return; }
  const story = state.story;
  const current = story.state;
  if(state.storyFullMessages?.storyId===String(story.id)&&state.storyFullMessages.revision!==story.revision)state.storyFullMessages=null;
  const readerPane = state.storyPane === 'reader' && state.storyMode === 'roleplay';
  if ((readerPane || state.storyMode!=='roleplay') && $('#workspace-layout').dataset.contextPlacement==='top') {
    setMobileContextOpen(false);
  }
  const readerInRight = state.storyMode === 'assistant';
  $$('#story-mode-switch [data-story-mode]').forEach((button)=>{
    const active=button.dataset.storyMode===state.storyMode;
    button.classList.toggle('active',active);
    button.setAttribute('aria-pressed',String(active));
  });
  setHidden($('#story-roleplay-panel'),state.storyMode!=='roleplay'||readerPane);
  setHidden($('#story-assistant-panel'),state.storyMode!=='assistant'||readerPane);
  setHidden($('#story-reader-home'),!readerPane);
  setHidden($('#story-reader-panel'),!(readerPane||readerInRight));
  setHidden($('#roleplay-tool-actions'),state.storyMode!=='roleplay'||readerPane);
  setHidden($('#assistant-tool-actions'),state.storyMode!=='assistant'||readerPane);
  setHidden($('#story-toolstrip'),readerPane);
  setHidden($('#assistant-chat-open'),true);
  setHidden($('#story-reader-return'),readerInRight);
  $('#workspace-layout').dataset.storyPane = readerPane ? 'reader' : state.storyMode === 'assistant' ? 'assistant' : 'roleplay';
  $('#assistant-story-context').textContent = `${current.cursor.chapter_title} · 修订 r${story.revision} · 原文与存档均按当前故事读取`;
  $('#story-title').textContent = current.world.title || '故事扮演';
  $('#story-rename-button')?.classList.remove('hidden');
  $('#story-delete-button')?.classList.remove('hidden');
  if (checkpointsDialog.open) updateCheckpointHeading();
  $('#story-save-state').textContent = `已保存 · r${story.revision}`;
  $('#story-chapter').textContent = chapterDisplayName(state.chapters.find((chapter) => Number(chapter.chapter_index) === Number(current.cursor.chapter_index)) || { chapter_index: current.cursor.chapter_index, title: current.cursor.chapter_title });
  $('#story-branch').textContent = `分支 ${story.current_branch_id}`;
  $('#story-revision').textContent = `修订 ${story.revision}`;
  $('#story-cursor').textContent = `原文 ${current.cursor.next_offset} / ${current.cursor.active_window?.consumption_range?.end ?? '章末'}`;
  $('#story-scene').textContent = current.world.scene?.title ? `场景：${current.world.scene.title}` : '';
  $('#roleplay-scene-title').textContent = current.world.scene?.title || current.cursor.active_window?.scene_label || current.cursor.chapter_title;

  $('#roleplay-scene-goal').textContent = current.world.scene?.goal ? `当前目标：${current.world.scene.goal}` : '';
  $('#roleplay-scene-tension').textContent = current.world.scene?.tension ? `当前张力：${current.world.scene.tension}` : '';
  $('#roleplay-scene-history').textContent = `已完成场景：${(current.world.roleplaySceneHistory || []).length}`;
  const lastProgression = current.world.last_source_progression;
  const progressionLabel = lastProgression?.reason === 'paragraphs'
    ? (lastProgression.paragraphs > 0 ? `推进 ${lastProgression.paragraphs} 段` : '原文停留')
    : lastProgression?.reason === 'codepoints'
    ? (lastProgression.codepoints > 0 ? `推进 ${lastProgression.codepoints} 码点` : '原文停留')
    : (lastProgression ? ({ plot_trigger: '情节触发后推进', objective_time: '客观时间节点触发并推进', manual: '手动强制推进', manual_stay: '本轮手动停留', unclear: '路线不明确，原文停留' }[lastProgression.reason] || '') : '');
  const sourceMetadata = `${current.cursor.chapter_title || ''}${progressionLabel?` · 上轮：${progressionLabel}`:''}`;
  $('#active-source-meta').textContent = [current.cursor.chapter_title, current.world.scene?.title].filter(Boolean).join(' · ');
  const policyKey = 'cs-source-advance:' + story.id;
  const storedMode=current.settings?.advance_mode==='codepoints'?'codepoints':'auto';
  const pendingMode=localStorage.getItem(policyKey);
  $('#story-advance-policy').value = ['auto','codepoints'].includes(pendingMode) ? pendingMode : storedMode;
  if (pendingMode === storedMode) localStorage.removeItem(policyKey);
  if (!$('#story-thinking-effort').disabled || savingEffortFor!==state.story.id)
    $('#story-thinking-effort').value=current.settings?.thinking_effort||'auto';
  const activeSourceDialog = $('#active-source-dialog');
  if (activeSourceDialog?.open && activeSourceDialog.dataset.storyId !== String(story.id)) activeSourceDialog.close();
  else if (activeSourceDialog?.open) showActiveSourceDialog(sourceMetadata);
  const sourceButton = $('#open-active-source');
  if (sourceButton) sourceButton.onclick = () => showActiveSourceDialog(sourceMetadata);
  $('#story-prefetch-depth').value = String(Math.max(0, Math.min(8, Number(current.settings.lookahead_rounds ?? 2))));
  $('#story-prefetch-status').textContent = '预读不会推进故事世界。';
  $('#story-prefetch-results').replaceChildren();
  state.prefetchJobId = '';
  $('#story-prefetch-start').disabled = false;
  setHidden($('#story-prefetch-cancel'), true);
  if(!sourceHintActive())pendingSourceHint=null;
  syncSourceHint();
  setHidden($('#chapter-end-panel'), !current.cursor.chapter_end);
  const raw = localStorage.getItem(`cs-draft:${story.id}`) || '';
  if (state.renderedStoryId !== story.id) {
    $('#story-action').value = raw;
    fitStoryAction();
    state.renderedStoryId = story.id;
  }
  $('#story-draft-status').textContent = '';
  renderPlayerStateLine();
  renderSceneCast(current.world);
  renderStoryLocationBar($('#story-location-bar'),{world:state.story.state.world});
  attachPlaceShortcut();
  renderLocationAuthoring(state.story);
  const list = $('#story-message-list');
  ensureStoryMessageViewportObservers(list);
  const previousScrollTop = list.scrollTop;
  const previousStoryId = list.dataset.storyId || '';
  const storyChanged = previousStoryId !== String(story.id);
  if (storyChanged || options.intent === 'latest') state.storyMessagePendingLatest=String(story.id);
  const pendingLatest = state.storyMessagePendingLatest===String(story.id);
  const listWasVisible = Boolean(list.getClientRects().length);
  const wasAtBottom = listWasVisible && list.scrollHeight - list.clientHeight - list.scrollTop <= 48;
  const previousAnchor = storyChanged ? null : captureStoryMessageAnchor(list) || state.storyMessageAnchor;
  const allMessages=current.world.messages||[];
  const assistantMessages=state.storyAssistantMessages?.storyId===String(story.id)
    ? state.storyAssistantMessages.messages
    : allMessages.filter((message)=>(message.type==='assistant_prompt'||message.type==='assistant_response')&&String(message.thread_id||message.metadata?.thread_id||'main')===currentAssistantThreadId);
  renderConversationMessages($('#assistant-message-list'),assistantMessages,true,true);
  const transcriptTurns=projectStoryTurns((state.storyTranscriptMessages||[]).filter((item)=>!['assistant_prompt','assistant_response'].includes(item.type)))
    .filter((turn)=>turn.action||turn.narrative||turn.replies.length||turn.notices.length||turn.usage.length);
  const pageSize = state.storyMessageWindow?.pageSize || DEFAULT_STORY_MESSAGE_PAGE_SIZE;
  let messageWindow = storyChanged
    ? latestStoryMessageWindow(story.id, transcriptTurns.length, pageSize)
    : reconcileStoryMessageWindow(state.storyMessageWindow, story.id, transcriptTurns.length, pageSize);
  const followBottom = pendingLatest
    || options.intent === 'new-turn' && Boolean(options.followBottom)
    || !['older', 'new-turn'].includes(options.intent) && wasAtBottom;
  if (options.intent === 'older') messageWindow = expandStoryMessageWindow(messageWindow, story.id, transcriptTurns.length, pageSize);
  if (options.intent === 'new-turn') messageWindow = followStoryMessageTurns(messageWindow, story.id, transcriptTurns.length, followBottom, pageSize);
  if (followBottom) messageWindow = followStoryMessageTurns(messageWindow, story.id, transcriptTurns.length, true, pageSize);
  state.storyMessageWindow = messageWindow;
  const visibleTurns = visibleStoryMessageTurns(transcriptTurns, messageWindow);
  const recordToolbar = node('div', 'story-record-toolbar');
  const recordButton = node('button', 'quiet-button compact', '故事记录');
  const recordHint = node('span','record-hint','（读取完整历史）');
  recordButton.append(recordHint);
  recordButton.title='读取完整历史';
  recordButton.type = 'button'; recordButton.id = 'story-record-open'; recordButton.setAttribute('aria-haspopup', 'dialog');
  recordButton.addEventListener('click', async () => {
    const storyId=String(story.id);
    recordButton.disabled=true;
    try {
      const messages=await ensureStoryFullMessages(storyId);
      if(state.story?.id!==storyId)return;
      const records=projectStoryTurns(messages.filter((item)=>!['assistant_prompt','assistant_response'].includes(item.type)));
      const recordCount=renderStoryRecordEntries(records);
      recordHint.textContent=`（${recordCount}）`;
      const dialog=ensureStoryRecordDialog();
      if(!dialog.open)dialog.showModal();
    } catch(error) { setError($('#story-error'),`读取完整故事记录失败：${error.message}`); }
    finally { recordButton.disabled=false; }
  });
  recordToolbar.append(recordButton);
  $('.source-grounding-meta').querySelector('.story-record-toolbar')?.remove();
  $('.source-grounding-meta').append(recordToolbar);
  const stream = node('div', 'story-conversation-stream');
  const characterNames = new Map((current.world.characters || []).map((character) => [
    String(character.id), String(character.fixed?.name || character.name || '').trim()
  ]).filter(([, name]) => name));
  const replySpeakerName = (reply) => {
    const snapshot = String(reply.display_name || '').trim();
    const speakerId = String(reply.speaker_id || '').trim();
    const characterId = String(reply.character_id || '').trim();
    const prefixedId = snapshot.startsWith('character:') ? snapshot.slice('character:'.length) : '';
    const snapshotIsId = snapshot && (snapshot === speakerId || snapshot === characterId || characterNames.has(snapshot) || Boolean(prefixedId));
    if (snapshot && !snapshotIsId) return snapshot;
    const resolved = [speakerId, characterId, snapshot, prefixedId].map((id) => characterNames.get(id)).find(Boolean);
    return resolved || '角色';
  };
  for (let visibleTurnIndex = 0; visibleTurnIndex < visibleTurns.length; visibleTurnIndex += 1) {
    const turn = visibleTurns[visibleTurnIndex];
    let messageOrdinal = 0;
    const appendMessage = (speaker, content, kind, timestamp = null, message = null) => {
      const text = String(content || '').trim();
      if (!text) return;
      const item = node('article', `story-message story-message-${kind}`);
      if (turn.turn_id) item.dataset.turnId = turn.turn_id;
      const messageId = String(message?.id || message?.message_id || message?.messageId || '').trim();
      const turnKey = turn.turn_id || `legacy-${turn.legacy_index ?? visibleTurnIndex}`;
      item.dataset.storyMessageKey = `${turnKey}:${kind}:${messageId || messageOrdinal++}`;
      const heading = node('div', 'story-message-heading');
      heading.append(node('strong', 'story-message-speaker', speaker));
      const storyTime = node('span', 'muted tiny', storyMessageTimeLabel(message || {}));
      storyTime.classList.add('story-message-time');
      if (timestamp) storyTime.title = `记录于 ${new Date(timestamp).toLocaleString()}`;
      heading.append(storyTime);
      item.append(heading, node('p', 'story-message-content', content));
      stream.append(item);
    };
    if (turn.action) appendMessage(turn.action.role === 'user' ? '你' : '行动', turn.action.content, 'user', turn.action.timestamp, turn.action);
    if (turn.narrative) appendMessage('旁白', turn.narrative.content, 'narration', turn.narrative.timestamp, turn.narrative);
    for (const reply of turn.replies) {
      appendMessage(replySpeakerName(reply), reply.content, 'character', reply.timestamp, reply);
    }
    for(const notice of turn.notices||[])appendMessage('提示',notice.content,'notice',notice.timestamp,notice);
    if(turn.usage.length)stream.append(node('small','story-turn-usage',turn.usage.map((item)=>formatUsageLabel(item.usage)).join(' · ')));
  }

  if (!stream.childElementCount) stream.append(node('p', 'story-conversation-empty muted tiny', '提交行动后，旁白与具名角色会在这里连续显示。操作和状态记录可从“故事记录”查看。'));
  const toolbar = node('div', 'story-message-window-toolbar');
  if (messageWindow.start > 0 || state.storyMessageCursor?.storyId===String(story.id)&&state.storyMessageCursor.hasOlder) {
    const olderButton = node('button', 'quiet-button compact', '载入更早消息');
    olderButton.type = 'button';
    olderButton.addEventListener('click', () => loadOlderStoryMessages());
    toolbar.append(olderButton);
  }
  if (messageWindow.unseenCount > 0) {
    const latestButton = node('button', 'quiet-button compact', `${messageWindow.unseenCount} 条新内容 · 转到最新`);
    latestButton.type = 'button';
    latestButton.addEventListener('click', () => renderStory({ intent: 'latest' }));
    toolbar.append(latestButton);
  }
  toolbar.classList.toggle('hidden', !toolbar.childElementCount);
  list.replaceChildren(toolbar, stream);
  list.dataset.storyId = story.id;
  const restoreGeneration = ++state.storyMessageScrollRestoreGeneration;
  requestAnimationFrame(() => requestAnimationFrame(() => {
    if (restoreGeneration !== state.storyMessageScrollRestoreGeneration || list.dataset.storyId !== String(story.id) || !list.clientHeight || !list.getClientRects().length) return;
    if (followBottom) {
      list.scrollTop = list.scrollHeight;
      if(state.storyMessagePendingLatest===String(story.id))state.storyMessagePendingLatest=null;
    }
    else if (!restoreStoryMessageAnchor(list, previousAnchor)) list.scrollTop = previousScrollTop;
    rememberStoryMessageAnchor(list);
  }));
  const characters = $('#character-state-list'); characters.replaceChildren();
  for (const character of current.world.characters || []) {
    const card = node('div', 'character-state-card');
    const relationship=character.variable?.relationship||{};
    const relationshipText=`好感 ${relationship.affection??0} · 信任 ${relationship.trust??0} · 熟悉 ${relationship.familiarity??0} · 服从 ${relationship.obedience??0}`;
    card.append(node('strong', '', character.fixed?.name || character.name || character.id));
    card.append(node('p', 'muted tiny', [character.fixed?.role,character.fixed?.description].filter(Boolean).join(' · ')||'角色资料')); 
    card.append(node('p', 'muted tiny', `行为：${character.temporary?.behavior || '未记录'}；表情：${describeExpression(character.temporary)||'未记录'}`));
    card.append(node('p', 'muted tiny', `关系：${relationshipText}${character.variable?.attitude?`；态度：${character.variable.attitude}`:''}`));
    characters.append(card);
  }
  const playerEditor = $('#player-edit-json');
  if (document.activeElement !== playerEditor) playerEditor.value = JSON.stringify({
    name: current.world.player?.name || '', role: current.world.player?.role || '',
    background: current.world.player?.background || '', behavior: current.world.player?.behavior || '',
    pose: current.world.player?.pose || {}, location: current.world.player?.location || current.world.location
  }, null, 2);
  const characterSelect = $('#edit-character-select');
  const previousCharacterId = characterSelect.value;
  characterSelect.replaceChildren(option('', '选择角色'));
  for (const character of current.world.characters || []) characterSelect.append(option(character.id, character.fixed?.name || character.name || character.id));
  if ((current.world.characters || []).some((character) => character.id === previousCharacterId)) characterSelect.value = previousCharacterId;
  else if (characterSelect.options.length > 1) characterSelect.selectedIndex = 1;
  const editCharacter = current.world.characters?.find((character) => character.id === characterSelect.value);
  if (document.activeElement !== $('#character-edit-json')) $('#character-edit-json').value = characterEditDraft(editCharacter);
  const worldEditor = $('#world-edit-json');
  if (document.activeElement !== worldEditor) {
    const world = current.world;
    worldEditor.value = JSON.stringify(Object.fromEntries(['background','prompt','generationStrategy','skills','worldbook','calendar','schedules','decisionCards','events','memoryConfig','memories','records','eventJumpState','eventStoryState','time','timeNote'].filter((key) => Object.hasOwn(world, key)).map((key) => [key, world[key]])), null, 2);
  }
  const authorPrompt = $('#roleplay-author-prompt');
  if (document.activeElement !== authorPrompt) authorPrompt.value = String(current.world.prompt || '');
  const storyAssistantPrompt = $('#story-assistant-local-prompt');
  if (document.activeElement !== storyAssistantPrompt && state.storyAssistantPromptDraft == null) storyAssistantPrompt.value = String(current.world.assistant_prompt || '');
  const strategy=current.world.generationStrategy||{};
  for(const [id,value] of [['strategy-fidelity',strategy.source_fidelity||'balanced'],['strategy-pacing',strategy.pacing||'balanced'],['strategy-npc-policy',strategy.npc_policy||'source_and_player'],['strategy-detail',strategy.response_detail||'standard']])if(document.activeElement!==$(`#${id}`))$(`#${id}`).value=value;
  if(document.activeElement!==$('#strategy-style'))$('#strategy-style').value=strategy.style||'';
  if ($('#story-setting-step-mode')) {
    const curStepMode = current.settings?.step_mode || 'chars';
    if (document.activeElement !== $('#story-setting-model-window')) $('#story-setting-model-window').value = current.settings?.model_source_window_chars || DEFAULT_MODEL_SOURCE_WINDOW_CHARS;
    if (document.activeElement !== $('#story-setting-step-mode')) $('#story-setting-step-mode').value = curStepMode;
    if (document.activeElement !== $('#story-setting-advance-chars')) $('#story-setting-advance-chars').value = current.settings?.advance_chars || 840;
    if (document.activeElement !== $('#story-setting-advance-paragraphs')) $('#story-setting-advance-paragraphs').value = current.settings?.advance_paragraphs || 1;
    syncSourceStepSettings();
  }
  const rules={};for(const key of ['background','prompt','time','timeNote','calendar','worldbook','skills','decisionCards','events','records','memories','schedules','messages','eventJumpState','eventStoryState','memoryConfig'])if(Object.hasOwn(current.world,key))rules[key]=current.world[key];
  const playerProfile=Object.fromEntries(['name','role','background','behavior','pose'].filter((key)=>Object.hasOwn(current.world.player||{},key)).map((key)=>[key,current.world.player[key]]));
  if(Object.keys(playerProfile).length)rules.playerProfile=playerProfile;
  if(document.activeElement!==$('#story-rules-json'))$('#story-rules-json').value=JSON.stringify(rules,null,2);
  renderDecisionCards(current.world);
  const npcList=$('#temporary-npc-list');npcList.replaceChildren();
  const npcs=(current.world.characters||[]).filter(c=>c.temporaryNpc && (c.temporaryNpc.pinned || c.temporaryNpc.status==='active'));
  if(!npcs.length)npcList.append(node('p','muted tiny','暂时没有临时 NPC。'));
  for(const character of npcs){
    const card=node('div','character-state-card');
    const remaining=Number(character.temporaryNpc.remainingTurns||0);
    const presence = character.temporaryNpc.pinned ? '已固定' : isSameSceneCharacter(character,current.world) ? '同场'
      : character.present!==false && character.sceneParticipation?.mode==='remote' ? '远程联系'
        : '离场，保留 ' + remaining + ' 回合';
    card.append(node('strong','',character.fixed?.name||'未命名 NPC'));
    card.append(node('p','muted tiny',`${character.fixed?.role||'临时人物'} · ${presence}`));
    const pin=node('button','secondary-button compact',character.temporaryNpc.pinned?'取消固定':'固定到名册');
    pin.type='button';pin.onclick=()=>toggleNpcPin(character).catch(error=>showToast(error.message,'error'));card.append(pin);
    if(!character.temporaryNpc.pinned){
      const dismiss=node('button','quiet-button compact','让 TA 退场');dismiss.type='button';
      dismiss.addEventListener('click',async()=>{
        try{state.story=await request(`/api/v1/stories/${encodeURIComponent(state.story.id)}/edits`,{method:'POST',body:{base_revision:state.story.revision,target:'temporary_npc',character_id:character.id,patch:{op:'dismiss'}}});renderStory();await loadStories();showToast('临时 NPC 已退场。');}
        catch(error){setError($('#story-error'),error.message);}
      });
      card.append(dismiss);
    }
    npcList.append(card);
  }
  $('#world-state-view').textContent = JSON.stringify({ player: current.world.player, location: current.world.location, time: current.world.time, turn: current.world.turn, cursor: current.cursor }, null, 2);
  if ($('#story-jump-panel').open) fillStoryJumpChapters();
  renderStoryCalendarSettings();
  renderRightPanel(state.storyMode === 'assistant' ? 'reader' : state.rightTab || 'characters');
  refreshStoryMemoryCompressionUI();
  if (state.storyReaderIndex != null && state.chapters.length && (readerPane || readerInRight) && state.storyReaderFollowsStory && state.storyReaderIndex !== Number(current.cursor.chapter_index)) {
    openStoryReader({ index: Number(current.cursor.chapter_index), follow: true }).catch((error) => setStoryReaderError(error));
  } else if (readerPane || readerInRight) {
    renderStoryReader();
    if (state.storyReaderFollowsStory && state.storyReaderLoaded) followReaderToStoryCursor().catch((error) => setStoryReaderError(error));
  }
}
function fillStoryJumpChapters() {
  const select = $('#jump-chapter-index');
  select.replaceChildren(...state.chapters.map((chapter) => option(String(chapter.chapter_index), chapterDisplayName(chapter))));
  select.value = String(state.story?.state.cursor.chapter_index ?? '');
}

let currentAssistantThreadId = 'main';
let assistantLoadGeneration=0;
let assistantBindingEpoch=0;
let storyOpenGeneration=0;
function setAssistantThreadId(threadId){
  const next=threadId||'main';
  if(currentAssistantThreadId!==next){currentAssistantThreadId=next;assistantBindingEpoch+=1;}
}
const assistantBindingMatches = (storyId, threadId, epoch = null) => state.story?.id === storyId && currentAssistantThreadId === threadId && (epoch===null||epoch===assistantBindingEpoch);
function showAssistantThreadLoading(threadId){
  const list=$('#assistant-message-list');
  if(list)list.replaceChildren(node('p','muted tiny',`正在读取“${threadId==='main'?'默认对话':threadId}”的消息…`));
}
async function ensureStoryAssistantMessages({force=false}={}){
  if(!state.story)return null;
  const storyId=state.story.id;
  const threadId=currentAssistantThreadId;
  const generation=++assistantLoadGeneration;
  if(!force&&state.assistantLoadedStoryId===`${storyId}:${threadId}`)return state.story;
  const result=await request(`/api/v1/stories/${encodeURIComponent(storyId)}/assistant-messages?limit=2000&thread_id=${encodeURIComponent(threadId)}`);
  if(assistantBindingMatches(storyId,threadId)){
    const generationReplies=result.messages.filter((message)=>message.type==='assistant_response'&&message.metadata?.actions?.some((action)=>action.type==='generate_character_cards'));
    await Promise.all(generationReplies.map(async(message)=>{
      let operationReceipts;
      try{operationReceipts=await request(`/api/v1/stories/${encodeURIComponent(storyId)}/assistant-messages/${encodeURIComponent(message.id)}/operations`);}
      catch{operationReceipts={operations:[]};}
      message.metadata.operation_receipts=operationReceipts;
    }));
    if(!assistantBindingMatches(storyId,threadId)||generation!==assistantLoadGeneration)return state.story;
    if(state.story.revision>result.story_revision)return ensureStoryAssistantMessages({force:true});
    if(result.story_revision>state.story.revision){
      const refreshed=await request(`/api/v1/stories/${encodeURIComponent(storyId)}?summary=1`);
      if(!assistantBindingMatches(storyId,threadId)||generation!==assistantLoadGeneration)return state.story;
      if(refreshed.revision>=state.story.revision)state.story=refreshed;
    }
    state.storyAssistantMessages={storyId:String(storyId),messages:result.messages};
    state.assistantLoadedStoryId=`${storyId}:${threadId}`;
    renderAssistantThreads(result.threads || [{ id: 'main', name: '默认对话' }], threadId);
    renderConversationMessages($('#assistant-message-list'), result.messages, true, true);
    for(const attempt of result.attempts||[])restoreAssistantAttempt(attempt,storyId,threadId);
  }
  return state.story;
}

function renderAssistantThreads(threads, activeId) {
  const select = $('#assistant-thread-select');
  if (!select) return;
  select.replaceChildren();
  setAssistantThreadId(activeId || 'main');
  for (const t of threads) {
    const opt = document.createElement('option');
    opt.value = t.id;
    opt.textContent = t.name || (t.id === 'main' ? '默认对话' : `对话 ${t.id.slice(0, 6)}`);
    if (t.id === currentAssistantThreadId) opt.selected = true;
    select.append(opt);
  }
}
async function setStoryMode(mode){
  if(!state.story)return;
  state.storyMode=mode==='assistant'?'assistant':'roleplay';
  state.storyPane = state.storyMode === 'assistant' ? 'assistant' : 'roleplay';
  state.rightTab=state.storyMode==='assistant'?'reader':'characters';
  persistRecentStorySession();
  renderStory();
  renderRightPanel(state.rightTab);
  syncStoryModeLayout({ resetScroll: true });
  if(state.storyMode==='assistant'){
    setError($('#assistant-error'),'');
    try{await ensureStoryAssistantMessages();}
    catch(error){setError($('#assistant-error'),error.message);}
  } else {
    queueAutomaticStoryPrefetch(state.story);
  }
}
for (const button of $$('#story-mode-switch [data-story-mode]')) {
  button.addEventListener('click', (event) => {
    event.preventDefault();
    setStoryMode(button.dataset.storyMode);
  });
}
let savingEffortFor=null;
async function saveStoryEffort(story,level) {
  const field=$('#story-thinking-effort');
  const send=$('#send-story-action');
  if (savingEffortFor || !story) return false;
  savingEffortFor=story.id;
  field.disabled=true;
  const disabled=send.disabled;
  send.disabled=true;
  try {
    const result=await request('/api/v1/stories/'+encodeURIComponent(story.id)+'/edits',{
      method:'POST',body:{base_revision:story.revision,target:'settings',patch:{thinking_effort:level}}
    });
    if(state.story?.id!==story.id || state.story.current_revision_id!==story.current_revision_id) return false;
    const policy=$('#story-advance-policy').value;
    state.story=result;
    renderStory();
    $('#story-advance-policy').value=policy;
    return true;
  } catch(error) {
    if(state.story?.id===story.id) {
      if(error.status===409 || error.code==='service_unreachable' || error.status>=500)
        await refreshStoryReadModel(story.id).catch(()=>{});
      showToast(error.message || '思考强度保存失败。','error');
    }
    return false;
  } finally {
    savingEffortFor=null;
    field.disabled=false;
    send.disabled=disabled;
    field.value=state.story?.state.settings?.thinking_effort||'auto';
  }
}
$('#story-thinking-effort').addEventListener('change',async event=>{
  const story=state.story;
  const level=event.target.value;
  if(!story || navigatingTurn || $('#send-story-action').disabled) {
    event.target.value=story?.state.settings?.thinking_effort||'auto';
    return showToast('请等当前回合完成。');
  }
  if(level!==(story.state.settings?.thinking_effort||'auto') && await saveStoryEffort(story,level))
    showToast('思考强度已保存，下一轮生效。');
});

$('#story-advance-policy').addEventListener('change', (event) => {
  if (!state.story) return;
  syncSourceStepSettings();
  const key = `cs-source-advance:${state.story.id}`;
  if (['codepoints','auto'].includes(event.target.value)) localStorage.setItem(key,event.target.value);
  if (state.rightTab==='source') renderRightPanel('source');
  if ($('#active-source-dialog')?.open) $('#open-active-source')?.click();
});

$('#story-action').addEventListener('input', () => {
  reeditDraft=null;
  if (!state.story) return;
  localStorage.setItem(`cs-draft:${state.story.id}`, $('#story-action').value);
  $('#story-draft-status').textContent = '';
});
$('#story-action').addEventListener('keydown', (event) => {
  if (event.key === 'Enter' && !event.shiftKey && !event.isComposing && event.keyCode !== 229) {
    event.preventDefault();
    $('#send-story-action').click();
  }
});
$('#send-story-action').addEventListener('click', async () => {
  if (navigatingTurn) return;
  if (!state.story) return;
  const submittedStoryId = state.story.id;
  const submittedRevision = state.story.revision;
  const submittedBranchId = state.story.current_branch_id;
  const submittedDraft = $('#story-action').value;
  const action = submittedDraft.trim();
  if (!action) return;
  const button = $('#send-story-action'); button.disabled = true;
  const turnId = crypto.randomUUID();
  const cue=sourceHintActive()?pendingSourceHint:null;
  const submission={action,...(cue?{source_hint:true}:{}),advance_policy:$('#story-advance-policy').value,base_revision:submittedRevision,branch_id:submittedBranchId};
  setError($('#story-error'),'');
  const subResult = await handleStoryTurnSubmission({
    storyId: submittedStoryId,
    turnId,
    storage: localStorage,
    askConfirm: async (message) => askConfirm('确认重复提交风险？', message, '我已核对并接受风险'),
    submission,
    lookupReceipt: async id=>{
      try{return await request('/api/v1/stories/'+encodeURIComponent(submittedStoryId)+'/turns/'+encodeURIComponent(id));}
      catch(error){if(error.status===404 && error.code==='turn_not_found')return null;throw error;}
    },
    refreshHead:()=>refreshStoryReadModel(submittedStoryId),
    doRequest: async (turnId) => {
      if(state.story?.id!==submittedStoryId || state.story.current_branch_id!==submittedBranchId || state.story.revision!==submission.base_revision)
        throw Object.assign(new Error('存档已切换，请核对当前进度。'),{status:409});
      const queued = await request(`/api/v1/stories/${encodeURIComponent(submittedStoryId)}/turns`, { method: 'POST', body: {
        turn_id: turnId, ...submission
      } });
      $('#story-save-state').textContent = '正在生成…';
      return queued;
    }
  });

  if (subResult.aborted) {
    button.disabled = false;
    return;
  }

  if (!subResult.ok) {
    const error = subResult.error;
    if (subResult.isUnknown) {
      setError($('#story-error'), '暂时无法确认发送结果，草稿已保留。再次发送会先核对上一轮。');
    } else {
      if (error?.code==='story_revision_conflict' && state.story?.id===submittedStoryId)
        await refreshStoryReadModel(submittedStoryId).catch(()=>{});
      setError($('#story-error'), error?.code==='story_revision_conflict'?'存档进度有变化，请核对最新一轮后发送。草稿已保留。':(error?.message || '发送失败，草稿已保留。'));
    }
    button.disabled = false;
    return;
  }

  const queued = subResult.result;
  if (subResult.resumed) $('#story-save-state').textContent='正在恢复上一轮…';
  let committed=false;
  const clearSubmission=()=>clearUnknownSubmissionMarker(localStorage,submittedStoryId,queued.turn_id);
  trackPendingJob(queued.job_id, { kind: 'story', onReady: async () => {
    committed=true;
    if(cue && cue===pendingSourceHint && !subResult.preserveDraft){pendingSourceHint=null;syncSourceHint();}
    const followBottom = state.story?.id === submittedStoryId && storyTranscriptFollowsLatest();
    const messagePage=await loadLatestStoryMessages(submittedStoryId,{includeSummary:true});
    const refreshedStory=messagePage.story;
    if (state.story?.id === submittedStoryId) {
      state.story = refreshedStory;
      state.storyTranscriptMessages=mergeStoryTranscriptRows(state.storyTranscriptMessages,messagePage.messages);
      state.storyFullMessages=null;
      if(!state.storyMessageLoadedEarlier)state.storyMessageCursor={storyId:String(submittedStoryId),hasOlder:Boolean(messagePage.has_older),beforeCursor:messagePage.before_cursor||''};
      state.storyMessageWindow=followStoryMessageTurns(state.storyMessageWindow,submittedStoryId,storyTranscriptTurnCount(state.storyTranscriptMessages),followBottom);
      renderStory({ intent: 'new-turn', followBottom });
    }
    clearSubmission();
    if(subResult.preserveDraft && state.story?.id===submittedStoryId)showToast('上一轮已完成，新消息保留在输入框中。');
    await Promise.allSettled([loadStories(), ...(checkpointsDialog.open ? [loadStoryCheckpoints()] : [])]);
    if (state.story?.id === submittedStoryId) void checkAutoMemoryCompression(submittedStoryId, refreshedStory.revision);
    const draftKey = `cs-draft:${submittedStoryId}`;
    if (!subResult.preserveDraft && state.story?.id === submittedStoryId && $('#story-action').value === submittedDraft && localStorage.getItem(draftKey) === submittedDraft) {
      $('#story-action').value = '';
      fitStoryAction();
      localStorage.removeItem(draftKey);
      $('#story-draft-status').textContent = '';
    }
    button.disabled = false;
    if (state.story?.id === submittedStoryId) queueAutomaticStoryPrefetch(state.story);
  }, onError: async (error) => {
    $('#story-save-state').textContent = '';
    if (committed) {
      setError($('#story-error'),'上轮已完成，读取新内容时连接中断。再次发送会先恢复进度。');
    } else if (isStoryTurnResultUnknown(error)) {
      setError($('#story-error'),'上轮结果仍未确认，草稿已保留。再次发送会先核对回执。');
    } else {
      clearSubmission();
      setError($('#story-error'), `本轮未写入故事（${error.message}）；行动草稿已保留。`);
    }
    button.disabled = false;
  }, onTimeout:()=>{
    button.disabled=false;
    if(state.story?.id===submittedStoryId)setError($('#story-error'),'后台仍在处理，再次发送会先检查任务进度。');
  }, onReset: () => refreshStoryJob(queued.job_id) });
  try {
    await waitForJob(queued.job_id, state.pendingJobs.get(queued.job_id));
  } catch (waitErr) {
    setError($('#story-error'), `已接收任务（job: ${queued.job_id}），但读取状态遇到异常：${waitErr.message || '网络连接中断'}。后台生成将继续，本页面不会自动重复提交，请查阅“最近后台任务”。`);
    button.disabled = false;
  }
});
function renderPrefetchResult(result) {
  const container = $('#story-prefetch-results');
  container.replaceChildren();
  const windows = [result?.current_window, ...(result?.future_windows || [])].filter((window) => window && window.window_id);
  $('#story-prefetch-status').textContent = '已缓存 ' + windows.length + ' 个原文窗口，故事进度未改变。' + (result?.warning || '');
  for (const [index, window] of windows.entries()) {
    const chapterIndex = Number(window.consumption_range?.chapter_index ?? window.source_ranges?.[0]?.chapter_index ?? 0);
    const chapter = state.chapters.find((item) => Number(item.chapter_index) === chapterIndex);
    const row = node('p', 'muted tiny prefetch-row', `${window.role === 'current' ? '当前' : `预读 ${index}`} · 第${chapterIndex + 1}章${chapter?.title ? ` ${chapter.title}` : ''} · ${'原文就绪'} · ${window.char_count || 0} 码点 · 约 ${window.paragraph_count || 1} 段`);
    container.append(row);
  }
}
async function queueAutomaticStoryPrefetch(story) {
  if (!story?.id) return;
  const storyId = story.id;
  try {
    const queued = await request(`/api/v1/stories/${encodeURIComponent(story.id)}/prefetch`, { method: 'POST', body: { lookahead_rounds: 2 } });
    if (state.story?.id !== storyId) return;
    state.prefetchJobId = queued.job_id;
    if (queued.status === 'ready') {
      const job = await request(`/api/v1/jobs/${encodeURIComponent(queued.job_id)}`);
      if (state.story?.id === storyId && Number(job.result?.base_revision) === Number(state.story.revision)) renderPrefetchResult(job.result || {});
    } else {
      $('#story-prefetch-status').textContent = `回合后预读已在后台排队 · ${queued.status}；不会锁定输入或推进游标。`;
      if (!state.pendingJobs.has(queued.job_id)) {
        const pending = {
          kind: 'prefetch',
          onReady: async () => {
            const job = await request(`/api/v1/jobs/${encodeURIComponent(queued.job_id)}`);
            if (state.story?.id === storyId && Number(job.result?.base_revision) === Number(state.story.revision)) renderPrefetchResult(job.result || {});
          },
          onError: (error) => { $('#story-prefetch-status').textContent = `后台预读失败：${error.message}`; },
          onReset: async () => {
            const job = await request(`/api/v1/jobs/${encodeURIComponent(queued.job_id)}`);
            if (job.status === 'ready' && state.story?.id === storyId && Number(job.result?.base_revision) === Number(state.story.revision)) renderPrefetchResult(job.result || {});
            else if (['failed', 'cancelled'].includes(job.status)) throw new Error(job.error?.message || `任务状态：${job.status}`);
          }
        };
        trackPendingJob(queued.job_id, pending);
        waitForJob(queued.job_id, pending);
      }
    }
  } catch (error) {
    $('#story-prefetch-status').textContent = `后台预读暂未排队：${error.message}`;
  }
}
$('#story-prefetch-start').addEventListener('click', async () => {
  if (!state.story) return;
  const button = $('#story-prefetch-start');
  button.disabled = true;
  $('#story-prefetch-status').textContent = '正在准备并缓存原文窗口…';
  try {
    const queued = await request(`/api/v1/stories/${encodeURIComponent(state.story.id)}/prefetch`, { method: 'POST', body: {
      lookahead_rounds: Math.max(0, Math.min(8, Number($('#story-prefetch-depth').value) || 0))
    } });
    state.prefetchJobId = queued.job_id;
    if (queued.status === 'ready') {
      const job = await request(`/api/v1/jobs/${encodeURIComponent(queued.job_id)}`);
      renderPrefetchResult(job.result || {});
      button.disabled = false;
      return;
    }
    $('#story-prefetch-status').textContent = `预读任务 ${queued.status}…`;
    setHidden($('#story-prefetch-cancel'), false);
    const pending = {
      kind: 'prefetch',
      onReady: async () => {
        const job = await request(`/api/v1/jobs/${encodeURIComponent(queued.job_id)}`);
        renderPrefetchResult(job.result || {});
        button.disabled = false;
        setHidden($('#story-prefetch-cancel'), true);
      },
      onError: (error) => {
        $('#story-prefetch-status').textContent = error.message;
        button.disabled = false;
        setHidden($('#story-prefetch-cancel'), true);
      },
      onReset: async () => {
        const job = await request(`/api/v1/jobs/${encodeURIComponent(queued.job_id)}`);
        if (job.status === 'ready') renderPrefetchResult(job.result || {});
        else if (['failed','cancelled'].includes(job.status)) throw new Error(job.error?.message || `任务状态：${job.status}`);
      }
    };
    trackPendingJob(queued.job_id, pending);
    await waitForJob(queued.job_id, pending);
  } catch (error) {
    $('#story-prefetch-status').textContent = error.message;
    button.disabled = false;
    setHidden($('#story-prefetch-cancel'), true);
  }
});
$('#story-prefetch-cancel').addEventListener('click', async () => {
  if (!state.prefetchJobId) return;
  const button = $('#story-prefetch-cancel');
  button.disabled = true;
  try {
    await request(`/api/v1/jobs/${encodeURIComponent(state.prefetchJobId)}/cancel`, { method: 'POST', body: {} });
    $('#story-prefetch-status').textContent = '已请求停止；已保存的窗口缓存会保留。';
  } catch (error) { $('#story-prefetch-status').textContent = error.message; }
  finally { button.disabled = false; }
});
async function refreshStoryJob(jobId) {
  const job = await request(`/api/v1/jobs/${encodeURIComponent(jobId)}`);
  if (job.status === 'ready') {
    state.story = await request(`/api/v1/stories/${encodeURIComponent(state.story.id)}`); renderStory(); await loadStories(); await loadStoryCheckpoints(); queueAutomaticStoryPrefetch(state.story);
  } else if (['failed', 'cancelled', 'interrupted_unknown'].includes(job.status)) setError($('#story-error'), formatJobFailure(job));
}
$('#next-story-chapter').addEventListener('click', async () => {
  try { state.story = await request(`/api/v1/stories/${encodeURIComponent(state.story.id)}/navigation`, { method: 'POST', body: { action: 'next_chapter', base_revision: state.story.revision } }); renderStory(); queueAutomaticStoryPrefetch(state.story); await loadStories(); }
  catch (error) { setError($('#story-error'), error.message); }
});
$('#jump-chapter-button').addEventListener('click', async () => {
  try {
    state.story = await request(`/api/v1/stories/${encodeURIComponent(state.story.id)}/navigation`, { method: 'POST', body: {
      action: 'jump', chapter_index: Number($('#jump-chapter-index').value), base_revision: state.story.revision
    } }); renderStory(); await loadStories(); showToast('故事位置已更新。');
  } catch (error) { setError($('#story-error'), error.message); }
});

async function changeCheckpoint(action, point, storyId) {
  const here = () => checkpointsDialog.open && checkpointsDialog.dataset.story === String(storyId) && state.story?.id === storyId;
  if (!here() || checkpointBusy) return;
  const base = state.story.revision;
  const input = $('#checkpoint-name');
  const creating = action === 'create';
  const restoring = action === 'restore';
  const route = '/api/v1/stories/'+encodeURIComponent(storyId)+'/checkpoints' +
    (point ? '/'+encodeURIComponent(point.id) : '') + (restoring ? '/restore' : '');
  let pending;
  let committed = false;
  checkpointMode(true);
  ++checkpointRead;
  try {
    let name = point?.name;
    if (creating) name = input.value.trim() || input.dataset.fallback;
    if (action === 'rename') {
      name = (await askText('存档点改名',{value:point.name,confirmLabel:'保存'}))?.trim();
      if (!name || name === point.name) return;
    }
    if (action === 'delete' && !await askConfirm('删除存档点？','仅删除「'+name+'」，当前故事进度会保留。','删除')) return;
    if (!here()) return;
    if (state.story.revision !== base) {
      updateCheckpointHeading();
      checkpointFeedback('故事进度已更新，请核对当前进度再操作。',true);
      return;
    }
    checkpointFeedback(restoring ? '正在恢复进度…' : '正在保存…');
    const changes = {base_revision:base};
    if (creating || action === 'rename') changes.name = name;
    if (point && !restoring) changes.expected_metadata_version = point.metadata_version;
    pending = pendingCheckpointOperation(action, storyId, point?.id, changes, name);
    const method = action==='rename' ? 'PATCH' : action==='delete' ? 'DELETE' : 'POST';
    await request(route,{method,body:pending.payload});
    committed = true;
    clearPendingCheckpointOperation(pending.key,pending.payload.request_id);
    if (state.story?.id !== storyId) return;
    if (restoring) {
      await refreshStoryReadModel(storyId);
      if (state.story?.id !== storyId) return;
      if (here()) checkpointsDialog.close();
      showToast('已恢复「'+name+'」。可用「撤回修改」返回恢复前。');
      void loadStories().catch(error => showToast(error.message,'error'));
      return;
    }
    if (!here()) return;
    if (creating) input.value = '';
    await loadStoryCheckpoints();
    if (here()) {
      checkpointFeedback(creating ? '已保存「'+name+'」' : action==='rename' ? '已改名为「'+name+'」' : '已删除存档点。');
      if (creating) $('#checkpoint-list').firstElementChild?.scrollIntoView({block:'nearest'});
    }
  } catch (error) {
    if (!committed && pending && error.status>=400 && error.status<500) {
      clearPendingCheckpointOperation(pending.key,pending.payload.request_id);
    }
    const message = (committed ? restoring ? '已恢复，请重新打开故事。' : '已保存更改，请刷新列表。' : '') + error.message;
    if (here()) checkpointFeedback(message,true);
    else if (state.story?.id === storyId) showToast(message,'error');
  } finally {
    checkpointMode(false);
    if (checkpointsDialog.open && !here()) void refreshCheckpoints();
  }
}

let navigatingTurn = false;
let reeditDraft = null;

async function navigateTurn(mode) {
  const story=state.story;
  const send=$('#send-story-action');
  if (!story || navigatingTurn) return;
  if (send.disabled) return showToast('请等当前操作完成。');
  const redo=mode==='redo';
  const regenerate=mode==='regenerate';
  const storyId=String(story.id);
  const input=$('#story-action');
  const draft=input.value;
  let action='';
  if (regenerate || mode==='resay') {
    const turns=projectStoryTurns((state.storyTranscriptMessages || []).filter(m=>!['assistant_prompt','assistant_response'].includes(m.type)));
    action=turns.filter(t=>t.action?.content).at(-1)?.action.content || '';
    if (!action) return showToast('暂无可重编的上一轮行动。','error');
    if (regenerate && !(await askConfirm('重新生成上一轮？','将撤回上一轮及其后的存档修改，并用原话重新生成\n\n“'+action.slice(0,80)+(action.length>80?'…':'')+'”','重新生成'))) return;
    if (state.story!==story || navigatingTurn || send.disabled) return;
  }
  const controls=$('#story-controls .composer-actions');
  const buttons=[...controls.querySelectorAll('button')];
  navigatingTurn=true;
  controls.setAttribute('aria-busy','true');
  for (const button of buttons) button.disabled=true;
  setError($('#story-error'),'');
  let submit=false;
  try {
    const response=await request('/api/v1/stories/'+encodeURIComponent(storyId)+'/'+(redo?'redo':'undo?compact=1'), {
      method:'POST', body:{request_id:crypto.randomUUID(), base_revision:story.revision, branch_id:story.current_branch_id,
        ...(redo ? {} : {scope:mode==='undo'?'step':'turn'})}
    });
    if (state.story?.id!==story.id) return;
    state.storyAssistantMessages=null;
    state.assistantLoadedStoryId='';
    const current=await refreshStoryReadModel(storyId);
    if (current?.id!==story.id || current.revision!==response.revision) return;
    void Promise.allSettled([loadStories(), ...(checkpointsDialog.open ? [loadStoryCheckpoints()] : [])]);
    if (redo) {
      if (reeditDraft?.storyId===storyId && reeditDraft.revision===story.revision && input.value===reeditDraft.action) {
        input.value=reeditDraft.draft;
        fitStoryAction();
      }
      reeditDraft=null;
      showToast('已恢复撤回前的进度。');
    } else if (action && input.value===draft) {
      const effort=story.state.settings?.thinking_effort||'auto';
      if(effort!==(current.state.settings?.thinking_effort||'auto') && !(await saveStoryEffort(current,effort))) return;
      if(state.story?.id!==story.id || input.value!==draft) return;
      reeditDraft={storyId,revision:state.story.revision,action,draft};
      input.value=action;
      fitStoryAction();
      if (regenerate) {
        submit=true;
      } else {
        input.focus({preventScroll:true});
        input.setSelectionRange(action.length,action.length);
        showToast('原话可编辑。提交前可点「取消撤回」。');
      }
    } else {
      const message = mode==='undo' && story.undo_action==='transfer' ? '两个存档的引渡已撤回。'
        : mode==='undo' && story.undo_action==='change' ? '已撤回最近一次修改。' : '已撤回上一轮。';
      showToast(message + '修改存档前可点「取消撤回」。');
    }
  } catch (error) {
    if (state.story?.id!==story.id) return;
    // A lost response can still mean the operation committed. Read the head
    // once to expose its actual controls without repeating the write.
    if (error.status===409 || error.code==='service_unreachable' || error.status>=500) {
      await refreshStoryReadModel(storyId).catch(()=>{});
    }
    if (state.story?.id===story.id) setError($('#story-error'),error.message);
  } finally {
    navigatingTurn=false;
    controls.removeAttribute('aria-busy');
    for (const button of buttons) button.disabled=false;
  }
  if (submit && state.story?.id===story.id && !send.disabled) {
    input.dispatchEvent(new Event('input'));
    send.click();
  }
}

for (const mode of ['undo','whole','redo','regenerate','resay']) {
  $('#story-turn-'+mode).addEventListener('click',()=>navigateTurn(mode));
}
$('#save-player-edit').addEventListener('click', async () => {
  if (!state.story) return;
  try {
    const patch = JSON.parse($('#player-edit-json').value);
    state.story = await request(`/api/v1/stories/${encodeURIComponent(state.story.id)}/edits`, { method: 'POST', body: { base_revision: state.story.revision, target: 'player', patch } });
    renderStory(); await loadStories(); showToast('玩家状态已保存。');
  } catch (error) { setError($('#story-error'), error instanceof SyntaxError ? '玩家状态 JSON 格式无效。' : error.message); }
});
$('#edit-character-select').addEventListener('change', () => {
  const character = state.story?.state.world.characters.find((item) => item.id === $('#edit-character-select').value);
  $('#character-edit-json').value = characterEditDraft(character);
});
$('#save-character-edit').addEventListener('click', async () => {
  if (!state.story || !$('#edit-character-select').value) return;
  try {
    const patch = JSON.parse($('#character-edit-json').value);
    state.story = await request(`/api/v1/stories/${encodeURIComponent(state.story.id)}/edits`, { method: 'POST', body: { base_revision: state.story.revision, target: 'character', character_id: $('#edit-character-select').value, patch } });
    renderStory(); await loadStories(); showToast('角色动态状态已保存。');
  } catch (error) { setError($('#story-error'), error instanceof SyntaxError ? '角色状态 JSON 格式无效。' : error.message); }
});
$('#save-world-edit').addEventListener('click', async () => {
  if (!state.story) return;
  try {
    const patch = JSON.parse($('#world-edit-json').value);
    state.story = await request(`/api/v1/stories/${encodeURIComponent(state.story.id)}/edits`, { method: 'POST', body: { base_revision: state.story.revision, target: 'world', patch } });
    renderStory(); await loadStories(); showToast('世界状态已保存。');
  } catch (error) { setError($('#story-error'), error instanceof SyntaxError ? '世界状态 JSON 格式无效。' : error.message); }
});

$('#save-author-prompt').addEventListener('click', async () => {
  if (!state.story) return;
  const button = $('#save-author-prompt');
  button.disabled = true;
  try {
    const prompt = $('#roleplay-author-prompt').value.trim();
    state.story = await request(`/api/v1/stories/${encodeURIComponent(state.story.id)}/edits`, { method: 'POST', body: { base_revision: state.story.revision, target: 'world', patch: { prompt } } });
    renderStory(); await loadStories(); showToast('当前故事提示词已保存，会随之后的扮演、角色生成与补全请求发送。');
  } catch (error) { setError($('#story-error'), error.message); }
  finally { button.disabled = false; }
});

$('#save-roleplay-strategy').addEventListener('click',async()=>{
  if(!state.story)return;
  try{
    const generationStrategy={...(state.story.state.world.generationStrategy||{}),source_fidelity:$('#strategy-fidelity').value,pacing:$('#strategy-pacing').value,npc_policy:$('#strategy-npc-policy').value,response_detail:$('#strategy-detail').value,style:$('#strategy-style').value.trim()};
    state.story=await request(`/api/v1/stories/${encodeURIComponent(state.story.id)}/edits`,{method:'POST',body:{base_revision:state.story.revision,target:'world',patch:{generationStrategy}}});
    renderStory();await loadStories();showToast('扮演策略已保存，并会用于后续回合。');
  }catch(error){setError($('#story-error'),error.message);}
});

$('#save-story-rules').addEventListener('click',async()=>{
  if(!state.story)return;
  try{
    const desired=JSON.parse($('#story-rules-json').value);
    if(!desired||typeof desired!=='object'||Array.isArray(desired))throw new Error('资料必须是 JSON 对象。');
    const commands=buildAuthoringCommands(state.story.state.world,desired);
    if(!commands.length){showToast('资料没有变化。');return;}
    const signature=JSON.stringify({story_id:state.story.id,base_revision:state.story.revision,desired});
    if(state.pendingAuthoringRequest?.signature!==signature){
      state.pendingAuthoringRequest={signature,story_id:state.story.id,request_id:crypto.randomUUID(),base_revision:state.story.revision,commands};
    }
    const pending=state.pendingAuthoringRequest;
    const path=`/api/v1/stories/${encodeURIComponent(state.story.id)}/commands`;
    const requestBody={request_id:pending.request_id,base_revision:pending.base_revision,commands:pending.commands};
    const preview=await request(path,{method:'POST',body:{...requestBody,dry_run:true}});
    const deletions=commands.filter((command)=>command.op==='delete');
    const formattedPreview=formatAuthoringPreview(preview.changes,{revision:preview.frozen.revision});
    if(!formattedPreview.complete){setError($('#story-error'),formattedPreview.text);return;}
    const previewMessage=formattedPreview.text;
    const approved=await askConfirm(
      deletions.length?'确认删除存档资料':'确认作者资料修改',
      previewMessage,
      deletions.length?'应用并删除':'应用修改',
    );
    if(!approved)return;
    const result=await request(path,{method:'POST',body:requestBody});
    state.pendingAuthoringRequest=null;state.story=result.story;
    renderStory();await loadStories();await loadAuthoringReceipts();showToast(`已保存 ${commands.length} 项作者资料；会按解锁与触发条件进入上下文。`);
  }catch(error){
    const references=Array.isArray(error.details?.references)?`\n引用：${error.details.references.map((item)=>item.path).join('、')}`:'';
    setError($('#story-error'),error instanceof SyntaxError?'扮演资料 JSON 格式无效。':`${error.message}${references}`);
  }
});

$('#create-decision-card').addEventListener('click', async () => {
  if (!state.story) return;
  try {
    const stateValue = JSON.parse($('#decision-card-state').value || '{}');
    const result = await request(`/api/v1/stories/${encodeURIComponent(state.story.id)}/decision-cards`, { method: 'POST', body: {
      base_revision: state.story.revision,
      card: { name: $('#decision-card-name').value, instructions: $('#decision-card-instructions').value, state: stateValue },
    } });
    state.story = result; $('#decision-card-name').value = ''; $('#decision-card-instructions').value = ''; $('#decision-card-state').value = '{}';
    renderStory(); await loadStories(); showToast('规则卡已创建。');
  } catch (error) { setError($('#story-error'), error instanceof SyntaxError ? '规则卡状态 JSON 格式无效。' : error.message); }
});

$('#instantiate-decision-template').addEventListener('click', async () => {
  const template = selectedDecisionTemplate();
  if (!state.story || !template) { showToast('先选择一个规则卡模板。', 'error'); return; }
  try {
    state.story = await request(`/api/v1/character-templates/${encodeURIComponent(template.id)}/instantiate`, { method: 'POST', body: {
      story_id: state.story.id, base_revision: state.story.revision, request_id: crypto.randomUUID(),
    } });
    renderStory(); await loadStories(); showToast('规则卡模板已复制为独立存档卡。');
  } catch (error) { setError($('#story-error'), error.message); }
});

$('#edit-decision-template').addEventListener('click', async () => {
  const template = selectedDecisionTemplate();
  if (!template) { showToast('先选择一个规则卡模板。', 'error'); return; }
  const name = await askText('重命名规则卡模板', { value: template.name });
  if (!name?.trim()) return;
  const raw = await askText('编辑规则卡模板 JSON', { message: '需要提供 name、instructions 和 state；此操作不改动已创建的存档卡。', value: JSON.stringify(template.data, null, 2), multiline: true });
  if (raw == null) return;
  try {
    const data = JSON.parse(raw);
    await request(`/api/v1/character-templates/${encodeURIComponent(template.id)}`, { method: 'PATCH', body: { name: name.trim(), kind: 'decision', data, base_revision: template.current_revision } });
    await loadTemplates(); renderDecisionTemplateOptions(); showToast('规则卡模板已保存为新修订。');
  } catch (error) { showToast(error instanceof SyntaxError ? '规则卡模板 JSON 格式无效。' : error.message, 'error'); }
});

$('#revise-decision-template').addEventListener('click', () => {
  const template = selectedDecisionTemplate();
  if (!template) { showToast('先选择一个规则卡模板。', 'error'); return; }
  openCardRevision({ target: 'decision_template', id: template.id, base_revision: template.current_revision }, template.name, async () => {
    await loadTemplates();
    renderDecisionTemplateOptions();
  });
});

$('#delete-decision-template').addEventListener('click', async () => {
  const template = selectedDecisionTemplate();
  if (!template) { showToast('先选择一个规则卡模板。', 'error'); return; }
  if (!(await askConfirm(`删除规则卡模板“${template.name}”？`, '已创建的存档卡会保留。', '删除模板'))) return;
  try { await request(`/api/v1/character-templates/${encodeURIComponent(template.id)}`, { method: 'DELETE' }); await loadTemplates(); renderDecisionTemplateOptions(); showToast('规则卡模板已删除，已有存档卡保持不变。'); }
  catch (error) { setError($('#story-error'), error.message); }
});

$('#export-decision-template').addEventListener('click', () => {
  const template = selectedDecisionTemplate();
  if (!template) { showToast('先选择一个规则卡模板。', 'error'); return; }
  const payload = { format: 'chuanshu-decision-template-v1', name: template.name, kind: 'decision', data: template.data };
  const url = URL.createObjectURL(new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' }));
  const anchor = document.createElement('a'); anchor.href = url; anchor.download = `${template.name.replace(/[^\p{L}\p{N}_-]+/gu, '_') || 'decision-template'}.json`; anchor.click(); URL.revokeObjectURL(url);
});

$('#import-decision-template').addEventListener('click', () => $('#decision-template-import-file').click());
$('#decision-template-import-file').addEventListener('change', async (event) => {
  const file = event.target.files?.[0]; event.target.value = ''; if (!file) return;
  try {
    const payload = JSON.parse(await file.text());
    if (payload?.kind !== 'decision' || !payload.data || typeof payload.data !== 'object' || Array.isArray(payload.data)) throw new Error('文件必须包含 kind=decision 和规则卡 data 对象。');
    await request('/api/v1/character-templates', { method: 'POST', body: {workspace_id:state.workspaceId, name: String(payload.name || payload.data.name || '').trim(), kind: 'decision', data: payload.data } });
    await loadTemplates(); renderDecisionTemplateOptions(); showToast('规则卡模板已导入。');
  } catch (error) { showToast(error instanceof SyntaxError ? '规则卡模板文件 JSON 格式无效。' : error.message, 'error'); }
});

$('#create-temporary-npc').addEventListener('click',async()=>{
  if(!state.story)return;
  try{
    const patch={op:'create',name:$('#npc-name').value.trim(),role:$('#npc-role').value.trim(),description:$('#npc-description').value.trim()};
    state.story=await request(`/api/v1/stories/${encodeURIComponent(state.story.id)}/edits`,{method:'POST',body:{base_revision:state.story.revision,target:'temporary_npc',patch}});
    $('#npc-name').value='';$('#npc-role').value='';$('#npc-description').value='';
    renderStory();await loadStories();showToast('临时 NPC 已加入当前故事。');
  }catch(error){setError($('#story-error'),error.message);}
});

async function loadConversations() {
  if (!state.workspaceId) return;
  state.conversations = await request(`/api/v1/conversations?workspace_id=${encodeURIComponent(state.workspaceId)}`);
  $('#conversation-count').textContent = String(state.conversations.length);
  const list = $('#conversation-list'); list.replaceChildren();
  if (!state.conversations.length) list.append(node('p', 'muted tiny', '还没有对话。'));
  for (const conversation of state.conversations) {
    const row = node('div', `list-row${state.conversation?.id === conversation.id ? ' selected' : ''}`);
    const button = node('button', 'list-main', `${conversation.archived ? '▣ ' : ''}${conversation.title}`);
    button.addEventListener('click', () => openConversation(conversation.id).catch((error) => showToast(error.message, 'error')));
    const menu = node('button', 'quiet-button compact', '⋯');
    menu.addEventListener('click', async () => {
      const action = await askChoice('对话操作', '选择对话操作。', [
        { value: 'r', label: '重命名对话' },
        { value: 'a', label: conversation.archived ? '取消归档' : '归档对话' }
      ]);
      try {
        if (action === 'r') {
          const title = await askText('重命名对话', { value: conversation.title });
          if (title?.trim()) await request(`/api/v1/conversations/${encodeURIComponent(conversation.id)}`, { method: 'PATCH', body: { title } });
        } else if (action === 'a') await request(`/api/v1/conversations/${encodeURIComponent(conversation.id)}`, { method: 'PATCH', body: { archived: !conversation.archived } });
        else return;
        await loadConversations();
      } catch (error) { showToast(error.message, 'error'); }
    });
    row.append(button, menu); list.append(row);
  }
  renderDocumentScopes();
}
function renderDocumentScopes() {
  const select = $('#chat-document-scope');
  const selected = select.value;
  select.replaceChildren(option('', '当前工作区所有作品'));
  for (const item of state.documents) select.append(option(item.id, item.title));
  select.value = selected;
}
$('#new-conversation').addEventListener('click', async () => {
  if (!state.workspaceId) return;
  try {
    const conversation = await request('/api/v1/conversations', { method: 'POST', body: { workspace_id: state.workspaceId, title: '新对话' } });
    await loadConversations(); await openConversation(conversation.id); showView('chat');
  } catch (error) { showToast(error.message, 'error'); }
});
async function openConversation(id) {
  state.conversation = state.conversations.find((item) => item.id === id) || { id };
  $('#conversation-title').textContent = state.conversation.title || '阅读问答';
  const messages = await request(`/api/v1/conversations/${encodeURIComponent(id)}/messages?limit=1000`);
  renderChat(messages);
  $('#library-picker-dialog').close();
  showView('chat');
}
function renderChat(messages = null) {
  $('#conversation-title').textContent = state.conversation?.title || '阅读问答';
  request(`/api/v1/connections`).then((connections) => {
    const active = connections.find((item) => item.active && item.hasKey);
    $('#chat-connection-label').textContent = active ? 'AI 已配置' : connections.some((item) => item.hasKey) ? '请设置当前 AI' : 'AI 未配置';
  }).catch(() => {});
  if (!state.conversation) {
    $('#chat-message-list').replaceChildren(node('p', 'muted empty-chat-hint', '直接输入问题并发送，系统会自动创建对话。'));
    setError($('#chat-error'), '');
    return;
  }
  if (!messages) {
    request(`/api/v1/conversations/${encodeURIComponent(state.conversation.id)}/messages?limit=1000`).then((items) => renderChat(items)).catch((error) => setError($('#chat-error'), error.message));
    return;
  }
  renderConversationMessages($('#chat-message-list'),messages,false);
}
function messageMetadata(message){
  const raw=message.metadata_json??message.metadata;
  if(typeof raw!=='string')return raw&&typeof raw==='object'?raw:{};
  try{return JSON.parse(raw||'{}');}catch{return {};}
}
function actionTypeLabel(action){
  if(action?.type==='edit_character'&&action.patch?.fixed)return '编辑角色卡资料';
  return ({edit_player:'修改玩家状态',edit_character:'修改角色状态',remove_character:'从当前存档移出角色',edit_world:'修改世界状态',set_numeric_value:'修改数值',create_temporary_npc:'新增临时 NPC',dismiss_temporary_npc:'让临时 NPC 退场',append_world_item:'新增故事资料',authoring_commands:'作者资料批量修改',generate_character_cards:'按原文范围生成角色卡',import_character_card:'导入已生成的角色卡',draft_character_card:'预览生成的角色候选'})[action.type]||'故事存档修改';
}
function assistantActionHasUndoContract(action,story){
  if(!action||!story?.state?.world)return false;
  const world=story.state.world;
  if(action.type==='remove_character')return Boolean(String(action.character_id||'').trim());
  if(action.type==='edit_player'){
    const patch=action.patch&&typeof action.patch==='object'&&!Array.isArray(action.patch)?action.patch:{};
    const keys=Object.keys(patch);
    const limits={name:120,role:240,background:8000,behavior:500};
    return keys.length===1&&Object.hasOwn(limits,keys[0])&&typeof patch[keys[0]]==='string'&&Boolean(patch[keys[0]].trim())&&patch[keys[0]].length<=limits[keys[0]]&&!(keys[0]==='behavior'&&Boolean(world.player?.character_id));
  }
  if(action.type==='edit_world'){
    const patch=action.patch&&typeof action.patch==='object'&&!Array.isArray(action.patch)?action.patch:{};
    return Object.keys(patch).length===1&&typeof patch.timeNote==='string'&&patch.timeNote.length<=120;
  }
  if(action.type==='append_world_item')return action.bucket==='decisionCards'&&Boolean(action.item&&typeof action.item==='object'&&!Array.isArray(action.item)&&String(action.item.id||'').trim());
  if(action.type==='set_numeric_value'){
    const path=Array.isArray(action.path)?action.path.map(String):[];
    const character=(world.characters||[]).find((item)=>String(item.id)===String(action.character_id||''));
    const metric=path[2];
    const current=character?.variable?.relationship?.[metric]??(metric==='obedience'?0:undefined);
    return Boolean(character&&action.scope==='character'&&path.length===3&&path[0]==='variable'&&path[1]==='relationship'&&['affection','trust','familiarity','obedience'].includes(metric)
      &&Number.isFinite(current)&&typeof action.value==='number'&&Number.isFinite(action.value));
  }
  if(action.type==='edit_character'){
    const character=(world.characters||[]).find((item)=>String(item.id)===String(action.character_id||''));
    const patch=action.patch&&typeof action.patch==='object'&&!Array.isArray(action.patch)?action.patch:{};
    const groups=Object.keys(patch);
    if(!character||groups.length!==1||!['fixed','temporary','variable'].includes(groups[0]))return false;
    const fields=patch[groups[0]];
    if(!fields||typeof fields!=='object'||Array.isArray(fields))return false;
    const keys=Object.keys(fields);
    if(groups[0]==='fixed'){
      const key=keys[0],value=fields[key];
      const allowed=['name','gender','role','description','background','firstMessage','age','mbti','personalityKeywords','identityKeywords','hairColor','appearance','body'];
      const isKeywords=['personalityKeywords','identityKeywords'].includes(key);
      const valid=isKeywords
        ? Array.isArray(value)&&value.length>=1&&value.every((item)=>typeof item==='string'&&Boolean(item.trim()))
        : typeof value==='string'&&Boolean(value.trim());
      return keys.length===1&&allowed.includes(key)&&valid
        &&inspectFixedCardMetaLanguage({fixed:fields}).valid;
    }
    if(groups[0]==='temporary')return keys.length===1&&['behavior','expression','psychology'].includes(keys[0])&&typeof fields[keys[0]]==='string'&&fields[keys[0]].length<=2400;
    const metricKeys=Object.keys(fields.relationship||{});
    const metric=metricKeys[0],value=fields.relationship?.[metric],bounds={affection:[-100,100],trust:[0,100],familiarity:[0,100],obedience:[-100,100]}[metric];
    return keys.length===1&&keys[0]==='relationship'&&metricKeys.length===1&&Boolean(bounds)&&Number.isInteger(value)&&value>=bounds[0]&&value<=bounds[1]
      &&typeof character.variable?.relationship?.[metric]==='number'&&Number.isFinite(character.variable.relationship[metric]);
  }
  return false;
}
function assistantToolLabel(name){
  return ({search_source:'原文搜索',locate_source_text:'原句定位',read_source_chapter:'章节读取',list_source_chapters:'章节目录查询',inspect_story_state:'存档状态查询',propose_archive_change:'存档修改建议',generate_character_cards:'角色卡生成预览'})[name]||'';
}
function currentStoryNumericValue(action){
  const world=state.story?.state?.world;
  let root;
  if(action.scope==='player')root=world?.player;
  else if(action.scope==='world')root=world;
  else if(action.scope==='character')root=world?.characters?.find((item)=>String(item.id)===String(action.character_id));
  for(const part of action.path||[]){
    if(!root||typeof root!=='object'||!Object.hasOwn(root,String(part)))return undefined;
    root=root[String(part)];
  }
  return typeof root==='number'?root:undefined;
}
function appendStoryAssistantPromptReceipts(item,message,metadata){
  const operationDetails=node('details','assistant-operation-receipts');
  const summary=node('summary','','本轮工具回执 · 展开查看');
  const receiptList=node('div','assistant-operation-receipt-list');
  operationDetails.append(summary,receiptList);
  let loaded=false;
  operationDetails.addEventListener('toggle',async()=>{
    if(!operationDetails.open||loaded)return;
    loaded=true;
    receiptList.replaceChildren(node('p','muted tiny','正在读取本轮工具回执……'));
    try{
      const storyId=metadata.story_id||state.story?.id;
      const result=await request(`/api/v1/stories/${encodeURIComponent(storyId)}/assistant-messages/${encodeURIComponent(message.id)}/operations`);
      const operations=result.operations||[];
      const completed=operations.filter((operation)=>['completed','applied'].includes(operation.status)).length;
      const failed=operations.filter((operation)=>operation.status==='failed').length;
      const unfinished=operations.length-completed-failed;
      summary.textContent=operations.length
        ?`本轮工具回执 ${operations.length} 项（${completed} 已完成，${failed} 失败${unfinished?`，${unfinished} 未完成`:''}）`
        :'本轮没有工具调用。';
      receiptList.replaceChildren();
      for(const [index,operation] of operations.entries()){
        const statusLabel={completed:'已完成',applied:'已应用',failed:'失败',queued:'排队中',running:'执行中',cancelled:'已取消',unknown:'结果未知'}[operation.status]||operation.status||'状态未知';
        const label=assistantToolLabel(operation.tool_name)||operation.tool_name||'查询工具';
        const entry=node('details','assistant-operation-receipt');
        entry.append(node('summary','',`${index+1}. ${label} · ${statusLabel}`));
        const resultView=node('pre','world-state-view',JSON.stringify({receipt:operation.receipt||null,error:operation.error||null},null,2));
        entry.append(resultView);
        receiptList.append(entry);
      }
    }catch(error){
      loaded=false;
      receiptList.replaceChildren(node('p','muted tiny',`读取失败：${error.message}`));
    }
  });
  item.append(operationDetails);
}
function assistantCharacterExport(card) {
  if (!card || typeof card !== 'object' || !card.fixed || !card.temporary || !card.variable) return null;
  const age = normalizeExactNumericAge(card.fixed.age);
  if (!age) return null;
  return {
    cardVersion: 2,
    schemaVersion: card.schemaVersion || 'rumu-parity-v1',
    ...(card.id ? { id: card.id } : {}),
    fixed: { ...structuredClone(card.fixed), age },
    temporary: structuredClone(card.temporary),
    variable: structuredClone(card.variable)
  };
}

function downloadAssistantCharacterJson(card, status) {
  const exportCard = assistantCharacterExport(card);
  if (!exportCard) {
    status.textContent = '这张角色卡没有明确的整数年龄，暂不能下载；请重新生成并补充精确年龄。';
    return false;
  }
  const blob = new Blob([JSON.stringify(exportCard, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  const safeName = String(exportCard.fixed.name || 'character').replace(/[\\/:*?"<>|]+/gu, '_');
  anchor.href = url;
  anchor.download = `${safeName}-角色卡.json`;
  document.body.append(anchor);
  anchor.click();
  setTimeout(() => { anchor.remove(); URL.revokeObjectURL(url); }, 1000);
  return true;
}

function appendInlineCharacterImport(container, message, actionIndex, action, metadata) {
  const storyId = state.story?.id;
  const route = `/api/v1/stories/${encodeURIComponent(storyId)}/assistant-messages/${encodeURIComponent(message.id)}/actions/${actionIndex}`;
  const details = node('details', 'archive-action-preview');
  details.open = true;
  const isDraft = action.type === 'draft_character_card';
  const readable = node('div', 'character-state-card');
  container.append(readable);
  const renderCard = (card) => {
    readable.replaceChildren();
    if (!card) return;
    readable.append(node('h4', '', card.fixed?.name || '角色预览'));
    const rows = [['基本资料', [card.fixed?.gender,card.fixed?.age,card.fixed?.role,card.fixed?.mbti].filter(Boolean).join(' · ')],['关键词',[...(card.fixed?.personalityKeywords||[]),...(card.fixed?.identityKeywords||[])].join('、')],['外貌',card.fixed?.appearance],['身材',card.fixed?.body],['人物描述',card.fixed?.description],['背景',card.fixed?.background],['当前状态',[card.temporary?.behavior,describeExpression(card.temporary)].filter(Boolean).join(' · ')],['衣装',typeof card.variable?.clothing==='string'?card.variable.clothing:Object.entries(card.variable?.clothing||{}).map(([key,value])=>`${({underwear:'内衣',underpants:'内裤',top:'上装',bottom:'下装',outerwear:'外套',socks:'袜子',shoes:'鞋',other:'其他'})[key]||key}：${value}`).join('；')]];
    for(const [label,value] of rows)if(value){const row=node('p','muted tiny');row.append(node('strong','',`${label}：`),document.createTextNode(String(value)));readable.append(row);}
  };
  details.open = false;
  details.append(node('summary', '', '高级：原始 JSON'));
  const jsonView = node('pre', '', '正在核对角色卡与初始状态…');
  details.append(jsonView);
  const status = node('p', 'muted tiny', '正在核对角色资料与来源…');
  const actionsRow = node('div', 'inline-actions');
  const button = node('button', 'primary-button compact', isDraft ? '确认加入名册' : '导入这张角色卡');
  button.type = 'button';
  button.disabled = true;
  const downloadButton = node('button', 'secondary-button compact', '下载 JSON');
  downloadButton.type = 'button';
  downloadButton.disabled = true;
  actionsRow.append(button, downloadButton);
  container.append(details, status, actionsRow);
  const knownWorldMessages=state.storyFullMessages?.storyId===String(storyId)?state.storyFullMessages.messages:state.story?.state?.world?.messages||[];
  if ((metadata.applied_actions || []).includes(actionIndex) || knownWorldMessages.some((entry) => entry.assistant_action_id === `assistant:${storyId}:${message.id}:${actionIndex}`)) {
    const imported = state.story?.state?.world?.characters?.find((character) => character.fixed?.name === action.character?.fixed?.name);
    renderCard(imported);
    const importedJson = assistantCharacterExport(imported || action.character);
    jsonView.textContent = importedJson ? JSON.stringify(importedJson, null, 2) : '已导入的角色当前不在名册中，可到作品角色卡查看。';
    button.textContent = '已导入';
    downloadButton.disabled = !importedJson;
    downloadButton.onclick = () => downloadAssistantCharacterJson(imported || action.character, status);
    status.textContent = '角色卡已加入当前故事；没有再次调用模型。';
    return;
  }
  let preview = null;
  const loadPreview = async () => {
    button.disabled = true;
    preview = await request(`${route}/preview`, { method: 'POST', body: {} });
    if (!container.isConnected || state.story?.id !== storyId) return;
    if (preview.character) {
      renderCard(preview.character);
      const exportCard = assistantCharacterExport(preview.character);
      jsonView.textContent = exportCard ? JSON.stringify(exportCard, null, 2) : '角色卡必须有明确的整数年龄才能导出。';
      downloadButton.disabled = !exportCard;
      downloadButton.onclick = () => downloadAssistantCharacterJson(preview.character, status);
    }
    if (isDraft && preview.candidate_id) {
      const inRoster=state.story?.state?.world?.characters?.some((character)=>String(character.id)===String(preview.character?.id));
      button.textContent=inRoster?'已加入名册':'确认加入名册';
      button.disabled=inRoster;
      status.textContent=inRoster?'角色已加入当前故事；可继续查看这份角色预览。':'已生成角色卡，点击直接加入当前故事名册。';
      return;
    }
    status.textContent = isDraft ? '资料已生成。点击直接加入当前故事名册，默认启用；不会再次排队。' : '资料已核对。点击直接导入，默认启用；不会再次排队生成。';
    const refs = preview.source_refs || [];
    if (refs.length) {
      const sources = node('details', 'evidence-list');
      sources.append(node('summary', '', `原文依据 ${refs.length} 处`));
      for (const ref of refs) sources.append(node('p', 'muted tiny', `${ref.chapter_title || ''}：${ref.quote || ''}`));
      container.append(sources);
    }
    button.disabled = false;
    downloadButton.disabled = !assistantCharacterExport(preview?.character);
  };
  button.addEventListener('click', async () => {
    if (!preview) return;
    button.disabled = true;
    status.textContent = isDraft ? '正在将角色卡加入当前故事名册…' : '正在导入已生成的角色卡…';
    try {
      const result = await request(route, { method: 'POST', body: { base_revision: preview.base_revision, preview_id: preview.preview_id } });
      if (state.story?.id !== storyId) return;
      if (isDraft && result?.candidate_id) {
        try {
          const applied = await request(`/api/v1/candidates/${encodeURIComponent(result.candidate_id)}/apply`, {
            method: 'POST',
            body: { base_revision: 0, story_id: storyId, story_base_revision: state.story.revision, allow_story_rebase: true, present: true }
          });
          if (applied?.story) state.story = applied.story;
        } catch (applyErr) {
          console.warn('Candidate saved, direct story apply fallback:', applyErr);
        }
      }
      state.story = result.story || await request(`/api/v1/stories/${encodeURIComponent(storyId)}`);
      await ensureStoryAssistantMessages({ force: true });
      renderStory();
      await loadCardLibrary();
      await loadStories();
      button.textContent = '已加入名册';
      status.textContent = '角色卡已加入当前故事；没有再次调用模型。';
      showToast(isDraft ? '角色卡已成功加入当前故事名册！' : '角色卡已导入；没有再次调用模型。');
    } catch (error) {
      status.textContent = error.message;
      if (error.status === 409) {
        preview = null;
        status.textContent = `${error.message} 请刷新当前故事后重新核对卡片。`;
      } else button.disabled = false;
    }
  });
  loadPreview().catch((error) => { status.textContent = `暂不能导入：${error.message}`; });
}

function cleanMessageContent(text) {
  let content = String(text || '').trim();
  if (!content) return content;
  if (/<\s*\/?\s*[｜|]*\s*DSML\b|<\/?tool_call\b|<\s*call:\s*\w+|<function_calls>|<\/function_calls>/i.test(content)) {
    // Strip enclosed tool call fragments if mixed with text
    content = content
      .replace(/<\s*[｜|]+\s*DSML\s*[｜|]+[\s\S]*?<\/\s*[｜|]+\s*DSML\s*[｜|]+[\s\S]*?>/gi, '')
      .replace(/<\s*[｜|]+\s*DSML[\s\S]*$/gi, '')
      .replace(/<\s*tool_call[\s\S]*?<\/tool_call>/gi, '')
      .replace(/<\s*tool_call[\s\S]*$/gi, '')
      .replace(/<function_calls>[\s\S]*?<\/function_calls>/gi, '')
      .replace(/<\s*\/?\s*[｜|]+\s*DSML[^>]*>/gi, '')
      .replace(/<\s*[｜|]+[\s\S]*?[｜|]+>/gi, '')
      .trim();
    if (!content) {
      return '这条历史回复未形成有效答案（工具协议异常）。已执行的查询可在下方工具回执中查看。';
    }
  }
  // 过滤正文中漏出的内部溯源标签 [E1], [T1], [C1] 以及原文码点坐标
  content = content
    .replace(/\[(?:E|T|C)\d+\]/g, '')
    .replace(/【(?:E|T|C)\d+】/g, '')
    .replace(/\s*·\s*\[\d+,\s*\d+\)\s*Unicode\s*码点/g, '')
    .replace(/\s*·\s*\[\d+,\s*\d+\)/g, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return content;
}

function renderConversationMessages(container,messages,archiveMode,storyBacked=false){
  container.replaceChildren();
  for(const message of messages){
    const item=node('article',`chat-message ${message.role}`);
    item.append(node('strong','message-label',message.role==='user'?'你':'助手'),node('p','message-content',message.role==='user'?message.content:cleanMessageContent(message.content)));
    const metadata=messageMetadata(message);
    if(storyBacked&&message.type==='assistant_prompt')appendStoryAssistantPromptReceipts(item,message,metadata);
    if (message.role === 'assistant') {
      const dur = metadata.duration_ms ?? metadata.usage?.duration_ms;
      if (metadata.usage) {
        const requestCount = new Set((metadata.attempt_ids || [metadata.attempt_id]).filter(Boolean)).size;
        item.append(node('small','message-usage',`${requestCount > 1 ? `${requestCount} 次模型请求合计（含工具查询） · ` : ''}${formatUsageLabel(metadata.usage, dur)}`));
      } else if (dur != null) {
        item.append(node('small','message-usage',formatDurationSeconds(dur)));
      }
    }
    const usedTools=[...new Set((metadata.tools_used||[]).filter((tool)=>tool?.ok).map((tool)=>assistantToolLabel(tool.name)).filter(Boolean))];
    if(usedTools.length)item.append(node('small','message-tool-trace',`已查阅：${usedTools.join(' · ')}`));
    const operationTools=(metadata.tools_used||[]).filter((tool)=>tool?.operation_id);
    if(operationTools.length){
      const operationDetails=node('details','assistant-operation-receipts');
      operationDetails.append(node('summary','',`操作回执 ${operationTools.length} 项 · 展开查看`));
      const receiptView=node('pre','world-state-view','展开后读取持久化回执。');
      operationDetails.append(receiptView);
      let loaded=false;
      operationDetails.addEventListener('toggle',async()=>{
        if(!operationDetails.open||loaded)return;
        loaded=true;receiptView.textContent='正在读取操作回执……';
        try{
          const storyId=metadata.story_id||state.story?.id;
          const result=await request(`/api/v1/stories/${encodeURIComponent(storyId)}/assistant-messages/${encodeURIComponent(message.id)}/operations`);
          receiptView.textContent=JSON.stringify(result.operations,null,2);
        }catch(error){loaded=false;receiptView.textContent=`读取失败：${error.message}`;}
      });
      item.append(operationDetails);
    }
    const evidenceItems=Array.isArray(metadata.evidence)?metadata.evidence:[];
    if(evidenceItems.length){
      const evidenceList=node('details','evidence-list');
      evidenceList.append(node('summary','',`检索原文 ${evidenceItems.length} 段 · 展开查看`));
      for(const evidence of evidenceItems){
        const citation=node('details','evidence-item');
        const citationId=evidence.citation_id||evidence.evidence_id||'原文';
        const range=Number.isFinite(evidence.start)&&Number.isFinite(evidence.end)?` · ${evidence.exact_quote?'原句':'检索片段'} · ${evidence.offset_basis==='unicode_codepoint'?'码点':'字符'} [${evidence.start}, ${evidence.end})`:'';
        citation.append(node('summary','',`[${citationId}] ${evidence.document_title||''} · ${evidence.chapter_title||''}${range}`),node('p','',evidence.text));
        evidenceList.append(citation);
      }
      item.append(evidenceList);
    }
    const unifiedStoryMessage=storyBacked||message.type==='assistant_response'||metadata.unified_story===true;
    if(archiveMode&&metadata.mode==='archive_assistant'&&Array.isArray(metadata.actions)&&metadata.actions.length){
      const actionList=node('div','archive-action-list');
      actionList.append(node('strong','',`助手建议 · ${metadata.actions.length}`));
      for(const [index,action] of metadata.actions.entries()){
        const card=node('section','archive-action-card');
        card.append(node('strong','',actionTypeLabel(action)),node('p','',action.summary||''));
        if(action.type==='prepare_chapter_overview') continue;
        if(['import_character_card','draft_character_card'].includes(action.type)){
          appendInlineCharacterImport(card,message,index,action,metadata);
          actionList.append(card);
          continue;
        }
        const generationOperationRef=action.type==='generate_character_cards'
          ? (metadata.action_operation_refs||[]).find((reference)=>Number(reference?.action_index)===index&&reference?.tool_name==='generate_character_cards')
          : null;
        const generationOperation=action.type==='generate_character_cards'
          ? metadata.operation_receipts?.operations?.find((operation)=>operation.tool_name==='generate_character_cards'&&(generationOperationRef?operation.operation_id===generationOperationRef.operation_id:Number(operation.action_ordinal)===index))
          : null;
        if(generationOperation?.job){
          const job=generationOperation.job;const result=job.result||{};
          const operationDetails=node('details','assistant-operation-receipts');operationDetails.open=['failed','partial','unknown','interrupted_unknown'].includes(job.status);
          operationDetails.append(node('summary','',`生成任务 ${job.status} · ${result.candidate_ids?.length||0} 个候选`));
          operationDetails.append(node('pre','world-state-view',JSON.stringify({job_id:job.id,status:job.status,candidate_ids:result.candidate_ids||[],applications:result.applications||[],error:job.error||null},null,2)));
          card.append(operationDetails);
        }
        if(action.type==='set_numeric_value'){
          const current=currentStoryNumericValue(action);
          const target=action.scope==='character'?(state.story?.state?.world?.characters||[]).find((entry)=>String(entry.id)===String(action.character_id))?.fixed?.name||action.character_id:action.scope;
          card.append(node('p','numeric-action-diff',`${target} · ${(action.path||[]).join(' › ')}：${current===undefined?'字段将复核':current} → ${action.value}`));
        }
        const preview=node('details','archive-action-preview');preview.open=true;
        preview.append(node('summary','','查看完整变更内容'));
        const pre=node('pre','',JSON.stringify(action,null,2));preview.append(pre);card.append(preview);
        const undone=(metadata.undone_actions||[]).includes(index);
        const refreshApplied=action.type==='generate_character_cards'&&action.intent==='refresh'&&generationOperation?.status==='applied';
        const knownWorldMessages=state.storyFullMessages?.storyId===String(state.story?.id)?state.storyFullMessages.messages:state.story?.state?.world?.messages||[];
        const applied=!undone&&(refreshApplied||(metadata.applied_actions||[]).includes(index)||knownWorldMessages.some((entry)=>entry.assistant_action_id===`assistant:${state.story?.id}:${message.id}:${index}`||metadata.legacy_conversation_id&&entry.assistant_action_id===`assistant:${metadata.legacy_conversation_id}:${metadata.legacy_message_id}:${index}`));
        const assistantAuthoringCommand=action.type==='authoring_commands'&&Array.isArray(action.commands)&&action.commands.length===1?action.commands[0]:null;
        const assistantSafeDeleteTypes=['worldbook','skill','record','memory','schedule','message','decision_card','location','spatial_link'];
        const assistantAuthoringSafeDelete=assistantAuthoringCommand?.op==='delete'&&assistantSafeDeleteTypes.includes(assistantAuthoringCommand.entity_type)&&(!assistantAuthoringCommand.patch||Object.keys(assistantAuthoringCommand.patch).length===0);
        const assistantAuthoringSafeSingleEdit=assistantAuthoringCommand&&['create','update','enable'].includes(assistantAuthoringCommand.op)&&!['event','world_profile','player_profile'].includes(assistantAuthoringCommand.entity_type);
        const assistantAuthoringCanApply=Boolean(assistantAuthoringSafeDelete||assistantAuthoringSafeSingleEdit);
        const assistantActionCanUndo=assistantActionHasUndoContract(action,state.story);
        const stale=Boolean(metadata.actions_stale||metadata.legacy_imported);
        const generationStatus=generationOperation?.job?.status||'';
        const generationDone=['ready','partial','failed','cancelled','unknown','interrupted_unknown'].includes(generationStatus);
        const refreshCandidateId=action.type==='generate_character_cards'&&action.intent==='refresh'&&generationStatus==='ready'&&generationOperation?.job?.result?.candidate_ids?.length===1?String(generationOperation.job.result.candidate_ids[0]):'';
        const refreshReviewAvailable=Boolean(refreshCandidateId&&!applied&&!stale);
        const refreshPreviewReceipt=generationOperation?.receipt?.stage==='refresh_preview'&&String(generationOperation.receipt.candidate_id||'')===refreshCandidateId?generationOperation.receipt:null;
        const generationProposalOnly=['generation_proposal','source_preview'].includes(generationOperation?.receipt?.stage)&&!generationOperation?.job;
        const generationDoneReady = action.type === 'generate_character_cards' && action.intent === 'add' && ['ready', 'partial'].includes(generationStatus) && Array.isArray(generationOperation?.job?.result?.candidate_ids) && generationOperation.job.result.candidate_ids.length > 0;
        const generationWaiting = Boolean(generationOperation?.job) && !refreshReviewAvailable && !generationDoneReady;
        const generationApplications = generationOperation?.job?.result?.applications || [];
        const generationLabel = generationStatus === 'ready' && Array.isArray(generationApplications) && generationApplications.length > 0 && generationApplications.every((entry) => entry.status === 'applied') ? '已生成并同步到故事'
          : generationStatus === 'ready' && !generationOperation?.job?.result?.candidate_ids?.length ? '生成结束 · 没有可用候选'
          : generationStatus === 'ready' || generationStatus === 'partial' ? '生成完成 · 请检查候选结果'
            : generationStatus === 'failed' ? '生成失败 · 查看任务结果'
              : ['unknown', 'interrupted_unknown'].includes(generationStatus) ? '任务结果未知 · 请先核对任务'
                : generationStatus === 'cancelled' ? '任务已取消' : '正在生成角色卡';
        const button = node('button', applied || undone || stale || (generationWaiting && !generationDoneReady) ? 'quiet-button' : 'secondary-button',
            undone ? '已撤销' :
            applied ? (action.intent === 'refresh' ? '已刷新并同步到故事' : '已应用到故事') :
            stale ? '建议已过期，请重新提问' :
            action.type === 'authoring_commands' ? '预览作者命令' :
            action.type === 'generate_character_cards' ?
                generationDoneReady ? '预览生成候选' :
                generationProposalOnly ? '预览原文范围' :
                generationOperation ? (refreshReviewAvailable ? (refreshPreviewReceipt ? '恢复刷新差异…' : '预览刷新差异') : generationLabel) :
                unifiedStoryMessage ? '预览原文范围' : '请在当前故事助手中重新提问' :
            assistantActionCanUndo ? '预览并应用建议' : '查看建议预览');
        button.type = 'button';
        button.disabled = applied || undone || stale || (generationWaiting && !generationDoneReady) || metadata.story_id !== state.story?.id || (action.type === 'generate_character_cards' && !unifiedStoryMessage && !generationDoneReady);
        button.addEventListener('click', async () => {
          if (metadata.story_id !== state.story?.id) return;
          if (generationDoneReady) {
            button.disabled = true;
            try {
              const ids = generationOperation.job.result.candidate_ids;
                if (!ids.length) return;
                openStoryToolDialog('character-generation-dialog');
                showToast('已打开角色生成窗口，候选已恢复供预览和应用。');
            } catch (err) {
                setError($('#assistant-error'), err.message);
            } finally {
                button.disabled = false;
            }
            return;
          }
          if(refreshReviewAvailable){
            button.disabled=true;
            try{
              const endpoint=`/api/v1/stories/${encodeURIComponent(state.story.id)}/assistant-messages/${encodeURIComponent(message.id)}/actions/${index}`;
              if(!card.dataset.refreshPreviewReady){
                const result=await request(`${endpoint}/preview`,{method:'POST',body:{candidate_id:refreshCandidateId}});
                const {preview_id,preview_hash,...display}=result;
                pre.textContent=JSON.stringify(display,null,2);preview.open=true;
                card.dataset.refreshPreviewReady='1';card.dataset.refreshPreviewId=preview_id;card.dataset.refreshBaseRevision=String(result.base_revision);
                button.textContent='确认刷新角色卡';
                showToast('已显示角色卡新旧字段差异；此时尚未写入故事。');
                return;
              }
              const confirmed=await askConfirm('应用角色卡刷新？',`${action.summary}。将只更新未锁定的固定资料，保留稳定角色 ID、手动锁定字段和当前动态状态，并生成新的故事修订。`,'应用刷新');
              if(!confirmed)return;
              const result=await request(endpoint,{method:'POST',body:{candidate_id:refreshCandidateId,preview_id:card.dataset.refreshPreviewId,base_revision:Number(card.dataset.refreshBaseRevision)}});
              state.story=result.story;renderStory();await loadStories();await ensureStoryAssistantMessages({force:true});
              showToast(result.already_applied?'该角色刷新之前已应用。':'角色卡刷新已写入新故事修订。');
            }catch(error){
              if(error.status===409&&state.story?.id){try{state.story=await request(`/api/v1/stories/${encodeURIComponent(state.story.id)}`);renderStory();await ensureStoryAssistantMessages({force:true});}catch{}}
              setError($('#assistant-error'),error.message);
            }finally{button.disabled=false;}
            return;
          }
          if(action.type==='generate_character_cards'&&!card.dataset.previewReady){
            button.disabled=true;
            try{
              const endpoint=`/api/v1/stories/${encodeURIComponent(state.story.id)}/assistant-messages/${encodeURIComponent(message.id)}/actions/${index}/preview`;
              const result=await request(endpoint,{method:'POST',body:{}});
                pre.textContent=JSON.stringify(result,null,2);preview.open=true;card.dataset.previewReady='1';card.dataset.sourcePreviewId=result.preview_id;card.dataset.sourcePreviewRevision=String(result.base_revision);button.textContent=action.intent==='refresh'?'确认生成刷新候选':'确认生成并更新故事';
              showToast(`范围预览完成：${result.unique_hit_count} 个命中、${result.range_count} 段原文、${result.total_chars} 字符；尚未调用生成模型。`);
            }catch(error){setError($('#assistant-error'),error.message);}
            finally{button.disabled=false;}
            return;
          }
          if(action.type==='authoring_commands'&&!card.dataset.previewReady){
            button.disabled=true;
            try{
              const actionRequestId=unifiedStoryMessage?`assistant:${state.story.id}:${message.id}:${index}`:`assistant:${state.conversation?.id||''}:${message.id}:${index}`;
              const result=await request(`/api/v1/stories/${encodeURIComponent(state.story.id)}/commands`,{method:'POST',body:{request_id:actionRequestId,base_revision:state.story.revision,commands:action.commands,dry_run:true}});
              pre.textContent=JSON.stringify({frozen:result.frozen,changes:result.changes,references:result.references,command_ids:result.command_ids},null,2);
              preview.open=true;card.dataset.previewReady='1';
              const previewChange=result.changes?.[0];
              const beforeCard=previewChange?.before;
              const legacyCard=assistantAuthoringCommand?.entity_type==='decision_card'&&assistantAuthoringCommand.op!=='create'
                &&(!beforeCard||typeof beforeCard!=='object'||Array.isArray(beforeCard)||!['name','instructions','state'].every((key)=>Object.hasOwn(beforeCard,key))||Object.keys(beforeCard).some((key)=>!['id','name','instructions','state','enabled','extra'].includes(key)));
              const oversizedReceipt=new TextEncoder().encode(JSON.stringify(result.changes||[])).byteLength>2*1024*1024;
              const previewOnlyReason=!assistantAuthoringCanApply?'批量、高影响或不支持撤销的建议只提供预览':legacyCard?'旧版规则卡需先人工核对升级':oversizedReceipt?'差异过大，无法安全保存撤销回执':'';
              if(previewOnlyReason){card.dataset.previewOnly='1';button.textContent='仅预览';showToast(`已显示前后差异；${previewOnlyReason}，不会写入故事。`);}
              else{button.textContent='确认应用建议';showToast('作者命令差异已生成；检查下方内容后再次点击确认应用。');}
            }catch(error){setError($('#assistant-error'),error.message);}
            finally{button.disabled=card.dataset.previewOnly==='1';}
            return;
          }
          if(action.type!=='authoring_commands'&&action.type!=='generate_character_cards'&&!card.dataset.previewReady){
            button.disabled=true;
            try{
              const endpoint=unifiedStoryMessage
                ? `/api/v1/stories/${encodeURIComponent(state.story.id)}/assistant-messages/${encodeURIComponent(message.id)}/actions/${index}/preview`
                : `/api/v1/conversations/${encodeURIComponent(state.conversation?.id||'')}/messages/${encodeURIComponent(message.id)}/actions/${index}/preview`;
              const result=await request(endpoint,{method:'POST',body:unifiedStoryMessage?{}:{story_id:state.story.id}});
              pre.textContent=JSON.stringify(result,null,2);preview.open=true;card.dataset.previewReady='1';
              if(result.can_apply===false){
                card.dataset.previewOnly='1';button.textContent='仅预览：存在存档引用';
                const paths=(result.blocking_references||[]).map((reference)=>reference.path).filter(Boolean);
                showToast(paths.length?`角色仍被存档内容引用，当前不能移出：${paths.join('、')}`:'角色仍被存档内容引用，当前不能移出。');
              }else{
                button.textContent=action.type==='remove_character'?'确认移出角色':'确认应用建议';
                showToast('已显示单项修改的前后差异；检查内容后再次点击确认应用。');
              }
            }catch(error){
              card.dataset.previewOnly='1';button.textContent='仅预览';setError($('#assistant-error'),error.message);
            }finally{button.disabled=card.dataset.previewOnly==='1';}
            return;
          }
          const generationConfirm=action.type==='generate_character_cards';
          const refreshGenerationConfirm=generationConfirm&&action.intent==='refresh';
          const removalConfirm=action.type==='remove_character';
          const confirmed=await askConfirm(refreshGenerationConfirm?'生成角色卡刷新候选？':generationConfirm?'开始生成完整角色卡？':removalConfirm?'从当前存档移出角色？':'应用这项故事修改？',generationConfirm
            ? refreshGenerationConfirm?`${action.summary}。系统将根据固定原文范围调用已配置的生成连接，可能产生模型费用。生成后会先展示新旧字段差异；你确认前不会修改现有角色卡。`
              : `${action.summary}。系统将根据固定原文范围调用已配置的生成连接，可能产生模型费用；仅完整候选会原子同步，新增角色默认启用，按所在地点参与互动。`
            : removalConfirm?`${action.summary}。这只会将角色移出当前存档，不会删除作品角色卡；若该角色绑定为玩家，会同时解除绑定。系统会保存故事修订和可撤销回执。`
            : `${actionTypeLabel(action)}：${action.summary}。系统会保存为一个新的故事修订。`,refreshGenerationConfirm?'生成候选':generationConfirm?'开始生成':'应用建议');
          if(!confirmed)return;
          button.disabled=true;
          try{
            const endpoint=unifiedStoryMessage
              ? `/api/v1/stories/${encodeURIComponent(state.story.id)}/assistant-messages/${encodeURIComponent(message.id)}/actions/${index}`
              : `/api/v1/conversations/${encodeURIComponent(state.conversation?.id||'')}/messages/${encodeURIComponent(message.id)}/actions/${index}`;
            const result=await request(endpoint,{method:'POST',body:generationConfirm
              ? {preview_id:card.dataset.sourcePreviewId,base_revision:Number(card.dataset.sourcePreviewRevision)}
              : unifiedStoryMessage?{}:{story_id:state.story.id}});
            state.story=result.story;renderStory();await loadStories();
            if(generationConfirm){
              if(!result.job_id)throw new Error('角色生成任务没有返回可跟踪的任务编号。');
              const storyId=state.story.id;
              showToast(refreshGenerationConfirm?'角色刷新候选已入队；完成后先预览新旧差异，确认前不会更改现有角色。':'完整角色卡生成任务已入队；候选通过校验后会原子同步到当前故事。');
              trackPendingJob(result.job_id,{kind:'generation',onReady:async()=>{if(state.story?.id===storyId){await ensureStoryAssistantMessages({force:true});await loadStories();}},onError:async(error)=>{setError($('#assistant-error'),error.message);if(state.story?.id===storyId)await ensureStoryAssistantMessages({force:true}).catch(()=>{});}});
              waitForJob(result.job_id,state.pendingJobs.get(result.job_id));
              await ensureStoryAssistantMessages({force:true});
              return;
            }
            if(unifiedStoryMessage)await ensureStoryAssistantMessages({force:true});
            if(result.receipt)await loadAuthoringReceipts();
            showToast(result.already_applied?'这项建议之前已经应用。':'修改已保存为新故事修订。');
          }catch(error){
            if(error.status===409&&state.story?.id){
              try{state.story=await request(`/api/v1/stories/${encodeURIComponent(state.story.id)}`);renderStory();await ensureStoryAssistantMessages({force:true});await loadStories();}
              catch(refreshError){setError($('#assistant-error'),`${error.message}；刷新故事状态失败：${refreshError.message}`);button.disabled=false;return;}
            }
            button.disabled=false;setError($('#assistant-error'),error.message);
          }
        });
        card.append(button);
        if(refreshReviewAvailable&&refreshPreviewReceipt){
          button.disabled=true;
          request(`/api/v1/stories/${encodeURIComponent(state.story.id)}/assistant-messages/${encodeURIComponent(message.id)}/actions/${index}/preview`,{method:'POST',body:{candidate_id:refreshCandidateId}}).then((result)=>{
            if(!card.isConnected)return;
            const {preview_id,preview_hash,...display}=result;
            pre.textContent=JSON.stringify(display,null,2);preview.open=true;
            card.dataset.refreshPreviewReady='1';card.dataset.refreshPreviewId=preview_id;card.dataset.refreshBaseRevision=String(result.base_revision);
            button.textContent='确认刷新角色卡';
          }).catch((error)=>{
            if(!card.isConnected)return;
            button.textContent='预览刷新差异';
            setError($('#assistant-error'),error.message);
          }).finally(()=>{if(card.isConnected)button.disabled=false;});
        }
        if(generationOperation&&['failed','cancelled','unknown','interrupted_unknown'].includes(generationStatus)){
          const retry=node('button','secondary-button compact','重试角色卡生成');retry.type='button';retry.disabled=stale||metadata.story_id!==state.story?.id;
          retry.addEventListener('click',async()=>{
            const unknown=['unknown','interrupted_unknown'].includes(generationStatus);
            const confirmed=await askConfirm('重试角色卡生成？',unknown
              ?'原任务的上游结果未知。系统会先保留原任务，再提交一个新任务；如果上游已经处理，可能再次计费。'
              :'系统会保留原任务记录，并按原定原文范围重新提交角色卡生成任务；可能产生模型费用。','确认重试');
            if(!confirmed)return;
            retry.disabled=true;
            try{
              const storyId=state.story.id;
              const result=await request(`/api/v1/stories/${encodeURIComponent(storyId)}/assistant-messages/${encodeURIComponent(message.id)}/actions/${index}/retry`,{method:'POST',body:{acknowledge_duplicate_charge:unknown}});
              if(!result.job_id)throw new Error('角色生成重试没有返回可跟踪的任务编号。');
              showToast('角色卡生成重试任务已入队。');
              trackPendingJob(result.job_id,{kind:'generation',onReady:async()=>{if(state.story?.id===storyId){await ensureStoryAssistantMessages({force:true});await loadStories();}},onError:async(error)=>{setError($('#assistant-error'),error.message);if(state.story?.id===storyId)await ensureStoryAssistantMessages({force:true}).catch(()=>{});}});
              waitForJob(result.job_id,state.pendingJobs.get(result.job_id));
              await ensureStoryAssistantMessages({force:true});
            }catch(error){
              if(error.status===409&&state.story?.id){try{state.story=await request(`/api/v1/stories/${encodeURIComponent(state.story.id)}`);renderStory();await ensureStoryAssistantMessages({force:true});}catch{}}
              setError($('#assistant-error'),error.message);
            }finally{retry.disabled=false;}
          });
          card.append(retry);
        }
        actionList.append(card);
        const undoRequestId=unifiedStoryMessage?`assistant:${state.story.id}:${message.id}:${index}`:`assistant:${metadata.legacy_conversation_id||state.conversation?.id||''}:${metadata.legacy_message_id||message.id}:${index}`;
        if((applied||undone)&&(assistantAuthoringCanApply||assistantActionCanUndo)){
          const undo=node('button',undone?'quiet-button compact':'secondary-button compact',undone?'已撤销':'撤销这项修改');undo.type='button';undo.disabled=undone;
          undo.addEventListener('click',async()=>{
            const storyId=state.story?.id;
            if(storyId!==metadata.story_id)return;
            undo.disabled=true;
            try{
              const result=await request(`/api/v1/stories/${encodeURIComponent(storyId)}/commands/${encodeURIComponent(undoRequestId)}/undo`,{method:'POST'});
              state.story=result.story;renderStory();await loadStories();await ensureStoryAssistantMessages({force:true});await loadAuthoringReceipts();
              showToast(result.undo?.already_applied?'这项修改之前已经撤销。':'修改已撤销，并保存为新的故事修订。');
            }catch(error){
              if(error.status===409&&state.story?.id===storyId){state.story=await request(`/api/v1/stories/${encodeURIComponent(storyId)}`);renderStory();await loadAuthoringReceipts();}
              setError($('#assistant-error'),error.message);
            }finally{undo.disabled=false;}
          });
          card.append(undo);
          request(`/api/v1/stories/${encodeURIComponent(state.story.id)}/commands/${encodeURIComponent(undoRequestId)}`).then((receipt)=>{
            if(receipt.status==='undone'){undo.textContent='已撤销';undo.disabled=true;}
            else if(!receipt.undoable){undo.textContent='撤销不可用';undo.disabled=true;}
          }).catch(()=>{undo.textContent='撤销不可用';undo.disabled=true;});
        }
      }
      item.append(actionList);
    }
    container.append(item);
  }
  container.scrollTop=container.scrollHeight;
}
$('#chat-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const content = $('#chat-input').value.trim();
  if (!content || !state.workspaceId) return;
  setError($('#chat-error'), '');
  try {
    if (!state.conversation) {
      const conversation = await request('/api/v1/conversations', { method: 'POST', body: { workspace_id: state.workspaceId, title: content.slice(0,40) } });
      state.conversation = conversation; await loadConversations();
    }
    const temp = node('article', 'chat-message assistant');
    temp.append(node('strong', 'message-label', '助手'), node('p', 'message-content', ''));
    $('#chat-message-list').append(temp);
    const conversationId=state.conversation.id;
    const result = await request(`/api/v1/conversations/${encodeURIComponent(conversationId)}/messages`, { method: 'POST', body: {
      content, request_id: crypto.randomUUID(), document_id: $('#chat-document-scope').value
    } });
    $('#chat-input').value = '';
    trackPendingJob(result.job_id, { kind: 'query', stream: '', node: $('.message-content', temp),
      onReady: async () => { const messages = await request(`/api/v1/conversations/${encodeURIComponent(conversationId)}/messages?limit=1000`);if(state.conversation?.id===conversationId)renderChat(messages);await loadConversations(); },
      onError: (error) => setError($('#chat-error'), error.message),
      onReset: () => refreshQueryJob(result.job_id,conversationId)
    });
    waitForJob(result.job_id, state.pendingJobs.get(result.job_id));
  } catch (error) { setError($('#chat-error'), error.message); }
});
$('#assistant-thread-select')?.addEventListener('change', async (e) => {
  assistantLoadGeneration+=1;
  setAssistantThreadId(e.target.value);
  const storyId=state.story?.id,threadId=currentAssistantThreadId,epoch=assistantBindingEpoch;
  showAssistantThreadLoading(threadId);
  try{await ensureStoryAssistantMessages({ force: true });}
  catch(error){if(assistantBindingMatches(storyId,threadId,epoch)){showAssistantThreadLoading(threadId);$('#assistant-message-list')?.append(node('p','notice error',`对话读取失败：${error.message}`));}}
});

$('#assistant-new-thread-btn')?.addEventListener('click', async () => {
  const name = prompt('输入新对话名称（例如：人物分析、剧情推演）：', '新对话');
  if (!name || !state.story) return;
  const storyId=state.story.id;
  const originalThreadId=currentAssistantThreadId;
  const originalBindingEpoch=assistantBindingEpoch;
  const newId = `thread_${crypto.randomUUID()}`;
  const currentThreads = Array.isArray(state.story.state.world?.assistant_threads)
    ? [...state.story.state.world.assistant_threads]
    : [{ id: 'main', name: '默认对话' }];
  currentThreads.push({ id: newId, name: name.trim(), created_at: new Date().toISOString() });
  try {
    const saved = await request(`/api/v1/stories/${encodeURIComponent(state.story.id)}/edits`, {
      method: 'POST',
      body: {
        base_revision: state.story.revision,
        target: 'world',
        patch: {
          assistant_threads: currentThreads,
          assistant_settings: { ...(state.story.state.world?.assistant_settings || {}), active_thread_id: newId }
        }
      }
    });
    if(!assistantBindingMatches(storyId,originalThreadId,originalBindingEpoch))return;
    if(state.story.revision>saved.revision){await ensureStoryAssistantMessages({force:true});return;}
    state.story=saved;
    assistantLoadGeneration+=1;
    setAssistantThreadId(newId);
    renderAssistantThreads(currentThreads,newId);
    showAssistantThreadLoading(newId);
    await ensureStoryAssistantMessages({ force: true });
    showToast(`已创建并切换到新对话：${name}`);
  } catch (err) {
    showToast(err.message, 'error');
  }
});

$('#assistant-clear-btn')?.addEventListener('click', async () => {
  if(!state.story)return;
  const storyId=state.story.id,threadId=currentAssistantThreadId;
  if(!confirm('确定要清空当前对话的历史消息吗？'))return;
  try{
    await request(`/api/v1/stories/${encodeURIComponent(storyId)}/assistant-messages?thread_id=${encodeURIComponent(threadId)}`,{method:'DELETE'});
    if(assistantBindingMatches(storyId,threadId))await ensureStoryAssistantMessages({force:true});
    showToast('已清空当前对话记录。');
  }catch(err){showToast(err.message,'error');}
});

$('#assistant-settings-open-btn')?.addEventListener('click', async () => {
  if (!state.story) return;
  const dialog = $('#assistant-settings-dialog');
  const settings = state.story.state.world?.assistant_settings || {};
  $('#assistant-temperature').value = settings.temperature ?? 0.2;
  $('#assistant-max-tokens').value = settings.max_tokens ?? 0;
  $('#assistant-top-p').value = settings.top_p ?? 0.95;
  $('#assistant-input-budget').value = settings.input_budget ?? 12000;
  $('#assistant-max-retries').value = settings.max_retries ?? 2;
  $('#assistant-enable-thinking').checked = Boolean(settings.enable_thinking);
  $('#assistant-thinking-effort').value = settings.thinking_effort || 'auto';
  $('#assistant-thinking-budget').value = settings.thinking_budget || '';
  if ($('#assistant-custom-prompt')) {
    $('#assistant-custom-prompt').value = settings.custom_prompt || state.story.state.world?.assistant_prompt || '';
  }

  const prompts = await getPromptsSnapshot();
  const defaultAssistantPrompt = prompts.definitions?.archive_assistant?.default || '';
  const currentAssistantPrompt = settings.system_prompt !== undefined
    ? settings.system_prompt
    : (prompts.definitions?.archive_assistant?.value || defaultAssistantPrompt);
  $('#assistant-system-prompt').value = currentAssistantPrompt;
  const resetBtn = $('#assistant-reset-prompt-btn');
  if (resetBtn) {
    resetBtn.onclick = () => {
      $('#assistant-system-prompt').value = defaultAssistantPrompt;
    };
  }

  setHidden($('#assistant-thinking-effort-wrap'), !settings.enable_thinking);
  setHidden($('#assistant-thinking-budget-wrap'), !settings.enable_thinking);
  dialog.showModal();
});

$('#assistant-enable-thinking')?.addEventListener('change', (e) => {
  setHidden($('#assistant-thinking-effort-wrap'), !e.target.checked);
  setHidden($('#assistant-thinking-budget-wrap'), !e.target.checked);
});

$('#assistant-settings-cancel')?.addEventListener('click', () => {
  $('#assistant-settings-dialog')?.close();
});

$('#assistant-settings-form')?.addEventListener('submit', async (e) => {
  e.preventDefault();
  if (!state.story) return;
  const maxTokens = Number($('#assistant-max-tokens').value);
  const inputBudget = Number($('#assistant-input-budget')?.value) >= 0 ? Number($('#assistant-input-budget').value) : 12000;
  const thinkingBudget = Number($('#assistant-thinking-budget')?.value) || null;
  const systemPrompt = $('#assistant-system-prompt')?.value ?? '';
  const patchSettings = {
    ...(state.story.state.world?.assistant_settings || {}),
    temperature: Number($('#assistant-temperature').value),
    max_tokens: maxTokens,
    top_p: Number($('#assistant-top-p').value),
    input_budget: inputBudget,
    enable_thinking: $('#assistant-enable-thinking').checked,
    thinking_effort: $('#assistant-thinking-effort').value,
    thinking_budget: thinkingBudget,
    max_retries: Number($('#assistant-max-retries').value),
    system_prompt: systemPrompt,
    custom_prompt: $('#assistant-custom-prompt')?.value?.trim() || ''
  };
  try {
    state.story = await request(`/api/v1/stories/${encodeURIComponent(state.story.id)}/edits`, {
      method: 'POST',
      body: {
        base_revision: state.story.revision,
        target: 'world',
        patch: {
          assistant_settings: patchSettings,
          assistant_prompt: patchSettings.custom_prompt
        }
      }
    });
    $('#assistant-settings-dialog')?.close();
    showToast('助手设置已保存。');
  } catch (err) {
    showToast(err.message, 'error');
  }
});

$('#story-assistant-input')?.addEventListener('keydown', (event) => {
  if (event.key === 'Enter' && !event.shiftKey && !event.isComposing && event.keyCode !== 229) {
    event.preventDefault();
    $('#send-assistant-message')?.click();
  }
});

function watchAssistantAttempt(jobId, storyId, payload, temporary) {
  const threadId=payload.thread_id||'main';
  trackPendingJob(jobId,{kind:'query',stream:'',node:$('.message-content',temporary),startedAt:Date.now(),progressText:'正在准备助手请求…',
    onReady:async()=>{if(assistantBindingMatches(storyId,threadId))await ensureStoryAssistantMessages({force:true});await loadStories();},
    onError:async(error)=>{
      if(!assistantBindingMatches(storyId,threadId))return;
      await ensureStoryAssistantMessages({force:true}).catch(()=>{});
      if(assistantBindingMatches(storyId,threadId))settleStoryAssistantFailure(temporary,error,{...payload,retry_job_id:jobId},storyId);
    },
    onReset:()=>refreshStoryAssistantJob(jobId,storyId,temporary,threadId)
  });
  waitForJob(jobId,state.pendingJobs.get(jobId));
}
function restoreAssistantAttempt(attempt,storyId,threadId){
  if(!assistantBindingMatches(storyId,threadId))return;
  if(!['queued','running','validating','failed','cancelled','interrupted_unknown','unknown'].includes(attempt.status))return;
  const temporary=node('article','chat-message assistant');
  temporary.dataset.jobId=attempt.id;
  temporary.append(node('strong','message-label','助手'),node('p','message-content',`尝试 ${attempt.attempt_count} · ${attempt.status==='queued'?'排队中':'处理中'}`));
  $('#assistant-message-list').append(temporary);
  const payload={...attempt.request,retry_job_id:attempt.id};
  if(['failed','cancelled','interrupted_unknown','unknown'].includes(attempt.status)){
    settleStoryAssistantFailure(temporary,{...attempt.error,code:attempt.error?.code||attempt.status},payload,storyId);
  }else watchAssistantAttempt(attempt.id,storyId,payload,temporary);
}
$('#story-assistant-form').addEventListener('submit',async(event)=>{
  event.preventDefault();
  const input=$('#story-assistant-input');
  const submittedText=input.value;
  const content=submittedText.trim();
  if(!content||!state.story)return;
  const storyId=state.story.id,threadId=currentAssistantThreadId;
  const bindingEpoch=assistantBindingEpoch;
  const button=$('#send-assistant-message');
  if(button.disabled)return;
  button.disabled=true;setError($('#assistant-error'),'');
  let postStarted=false;
  try{
    const fetchedStory=await request(`/api/v1/stories/${encodeURIComponent(storyId)}`);
    if(!assistantBindingMatches(storyId,threadId,bindingEpoch))return;
    const latestStory=Number(state.story?.revision)>Number(fetchedStory.revision)?state.story:fetchedStory;
    state.story=latestStory;
    renderStory();
    const settings=latestStory.state.world?.assistant_settings||{};
    const payload={content,request_id:crypto.randomUUID(),base_revision:latestStory.revision,thread_id:threadId,
      temperature:settings.temperature,...(settings.max_tokens!==undefined?{max_tokens:Number(settings.max_tokens)}:{}),
      input_budget:settings.input_budget??12000,top_p:settings.top_p,
      ...taskThinking(settings.enable_thinking,settings.thinking_effort,settings.thinking_budget),max_retries:settings.max_retries,max_tool_rounds:2,max_tool_calls:8};
    postStarted=true;
    const {result}=await submitWithRevisionRecovery({submit:(body)=>request(`/api/v1/stories/${encodeURIComponent(storyId)}/assistant-messages`,{method:'POST',body}),readCurrent:()=>request(`/api/v1/stories/${encodeURIComponent(storyId)}`),payload,originalStory:latestStory,isBound:()=>assistantBindingMatches(storyId,threadId,bindingEpoch)});
    if(!assistantBindingMatches(storyId,threadId,bindingEpoch))return;
    if(input.value===submittedText)input.value='';
    state.story=result.story;renderStory();
    const temporary=node('article','chat-message assistant');
    temporary.dataset.jobId=result.job_id;
    temporary.append(node('strong','message-label','助手'),node('p','message-content','排队中：正在读取当前故事修订和相关原文…'));
    $('#assistant-message-list').append(temporary);
    watchAssistantAttempt(result.job_id,storyId,{...payload,retry_job_id:result.job_id},temporary);
  }catch(error){
    if(!assistantBindingMatches(storyId,threadId,bindingEpoch))return;
    if(postStarted&&error.status===409){
      if(error.code==='story_revision_conflict'){
        try{
          const latest=await request(`/api/v1/stories/${encodeURIComponent(storyId)}`);
          if(!assistantBindingMatches(storyId,threadId,bindingEpoch))return;
          if(Number(latest.revision)>=Number(state.story?.revision))state.story=latest;
          renderStory();
          setError($('#assistant-error'),'故事正在被另一项操作修改，本次没有提交；输入已保留，稍后可再次发送。');
          return;
        }catch{}
      }
    }
    setError($('#assistant-error'),error.message);
  }
  finally{button.disabled=false;}
});
function settleStoryAssistantFailure(temporary,error,failedPayload=null,storyId=null){
  const threadId=failedPayload?.thread_id||'main';
  if(!assistantBindingMatches(storyId,threadId))return;
  temporary?.classList.add('failed');
  const label=temporary?$('.message-label',temporary):null;
  const content=temporary?$('.message-content',temporary):null;
  if(label)label.textContent='助手请求失败';
  const unknown=['provider_result_unknown','interrupted_unknown','unknown','cancelled'].includes(error?.code);
  const errorMsg=unknown?'上游结果与费用未知；重试可能再次计费。':error?.message||'本次助手请求未完成。';
  if(content)content.textContent=errorMsg;
  if(temporary&&failedPayload&&storyId&&!temporary.querySelector('.assistant-retry-btn')){
    const retryBtn=node('button','assistant-retry-btn',unknown?'确认费用风险后重试':'重试本次回答');
    retryBtn.type='button';
    let retryNonce=crypto.randomUUID();
    retryBtn.addEventListener('click',async()=>{
      const retryBindingEpoch=assistantBindingEpoch;
      if(!assistantBindingMatches(storyId,threadId,retryBindingEpoch))return;
      if(unknown&&!confirm('上游结果和费用未知，重试可能再次计费。确认发起新请求？'))return;
      retryBtn.disabled=true;
      try{
        const original=await request(`/api/v1/stories/${encodeURIComponent(storyId)}`);
        if(!assistantBindingMatches(storyId,threadId,retryBindingEpoch))return;
        const latestStory=Number(state.story?.revision)>Number(original.revision)?state.story:original;
        const retryPayload={...failedPayload,retry:true,retry_nonce:retryNonce,acknowledge_duplicate_charge:unknown,base_revision:latestStory.revision};
        const {result}=await submitWithRevisionRecovery({submit:(body)=>request(`/api/v1/stories/${encodeURIComponent(storyId)}/assistant-messages`,{method:'POST',body}),readCurrent:()=>request(`/api/v1/stories/${encodeURIComponent(storyId)}`),payload:retryPayload,originalStory:latestStory,isBound:()=>assistantBindingMatches(storyId,threadId,retryBindingEpoch)});
        if(!assistantBindingMatches(storyId,threadId,retryBindingEpoch))return;
        state.story=result.story;renderStory();
        retryBtn.remove();
        if(content)content.textContent='重试已排队…';
        temporary.classList.remove('failed');
        if(label)label.textContent='助手';
        watchAssistantAttempt(result.job_id,storyId,{...retryPayload,retry_job_id:result.job_id},temporary);
      }catch(err){
        retryBtn.disabled=false;
        if(!assistantBindingMatches(storyId,threadId,retryBindingEpoch))return;
        if(err.status===409){
          showToast('当前操作与最新故事不兼容，原任务和输入已保留：'+err.message,'error');
          return;
        }
        showToast(err.message,'error');
      }
    });
    temporary.append(retryBtn);
  }
  if(temporary&&!temporary.isConnected&&!$(`[data-job-id="${temporary.dataset.jobId}"]`,$('#assistant-message-list')))$('#assistant-message-list').append(temporary);
  setError($('#assistant-error'),errorMsg);
}
async function refreshStoryAssistantJob(jobId,storyId,temporary=null,threadId='main'){
  const job=await request(`/api/v1/jobs/${encodeURIComponent(jobId)}`);
  if(!assistantBindingMatches(storyId,threadId))return;
  if(job.status==='ready')await ensureStoryAssistantMessages({force:true});
  else if(['failed','cancelled','interrupted_unknown','unknown'].includes(job.status)){
    await ensureStoryAssistantMessages({force:true}).catch(()=>{});
    if(assistantBindingMatches(storyId,threadId))settleStoryAssistantFailure(temporary,job.error||{message:`任务状态：${job.status}`,code:job.status},{...job.request,retry_job_id:jobId},storyId);
  }
}
async function refreshQueryJob(jobId,conversationId=state.conversation?.id) {
  const job = await request(`/api/v1/jobs/${encodeURIComponent(jobId)}`);
  if (job.status === 'ready') {
    const messages = await request(`/api/v1/conversations/${encodeURIComponent(conversationId)}/messages?limit=1000`);
    if(state.conversation?.id===conversationId)renderChat(messages);
  } else if (['failed', 'cancelled', 'interrupted_unknown'].includes(job.status)) setError($('#chat-error'), formatJobFailure(job));
}

async function waitForJob(jobId, pending) {
  pending.monitorStartedAt ??= Date.now();
  const MAX_RECOVERY_WINDOW_MS = 30 * 60 * 1000;
  const terminal = new Set(['ready', 'partial', 'failed', 'cancelled', 'interrupted_unknown', 'unknown']);
  let consecutiveFailures = 0;

  for (let attempt = 0; attempt < 300; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, pending.pollDelayMs || 1000));
    if (!state.pendingJobs.has(jobId)) return;
    let job;
    try {
      job = await request(`/api/v1/jobs/${encodeURIComponent(jobId)}`);
      consecutiveFailures = 0;
    } catch {
      consecutiveFailures += 1;
      if (consecutiveFailures >= 3 && pending.node) {
        pending.node.textContent = '连接暂时中断，正在自动恢复任务状态；后台任务不会重新提交。';
      }
      continue;
    }
    if (state.pendingJobs.get(jobId)!==pending) return;
    if (!terminal.has(job.status)) {
      if (pending.startedAt && !pending.stream && pending.node) {
        pending.node.textContent = `${pending.progressText || '正在处理…'} · 已等待 ${Math.floor((Date.now()-pending.startedAt)/1000)} 秒`;
      }
      continue;
    }
    if (pending.recoveryTimer) {
      clearTimeout(pending.recoveryTimer);
      pending.recoveryTimer = null;
    }
    settleJobNotification(jobId, pending, job.status, job.error?.message);
    state.pendingJobs.delete(jobId);
    try {
      if (job.status === 'ready' || job.status === 'partial') await pending.onReady?.(job);
      else await pending.onError?.(makeJobError(job.error || {}, job.status, formatJobFailure(job)));
    } catch (error) { await pending.onError?.(error); }
    return;
  }

  if (Date.now() - pending.monitorStartedAt >= MAX_RECOVERY_WINDOW_MS) {
    if (pending.node && !pending.node.querySelector('.check-job-status-btn')) {
      const btn = node('button', 'check-job-status-btn', '检查任务状态');
      btn.type = 'button';
      btn.onclick = () => {
        btn.remove();
        pending.monitorStartedAt = Date.now();
        waitForJob(jobId, pending);
      };
      pending.node.append(btn);
    }
    const timeoutErr = new Error(generationFailureHelp('job_wait_timeout'));
    timeoutErr.code = 'job_wait_timeout';
    timeoutErr.details = { job_id: jobId };
    await pending.onTimeout?.(timeoutErr);
    return;
  }

  if (pending.node) {
    pending.node.textContent = '任务仍在后台处理，已转为低频状态检查；无需刷新或重复提交。';
  }
  pending.pollDelayMs = 5000;
  pending.recoveryTimer = setTimeout(() => {
    pending.recoveryTimer = null;
    if (state.pendingJobs.has(jobId)) waitForJob(jobId, pending);
  }, 5000);
}

let connectionRead = 0;
async function loadConnections() {
  const token = ++connectionRead;
  const workspace = state.workspaceId;
  const rows = await request('/api/v1/connections?workspace_id='+encodeURIComponent(workspace || ''));
  if (token !== connectionRead || state.workspaceId !== workspace || savingGenerationModel) return;
  state.connections = rows;
  const generationConnection = $('#generation-connection');
  const chat = rows.find(row=>row.story_default);
  generationConnection.replaceChildren(option('', '跟随实时对话 · '+(chat?.chat_model || '尚未配置')));
  for (const connection of rows) {
    const item = option(connection.id, connection.name+' · '+connection.chat_model);
    item.disabled = !connection.enabled || !connection.hasKey;
    generationConnection.append(item);
  }
  generationConnection.value = rows.find(row=>row.generation_custom)?.id || '';
  updateGenerationAiParamsPreview();
  const list = $('#connection-list'); list.replaceChildren();
  if (!state.connections.length) list.append(node('p', 'muted tiny', isLoopbackOrigin ? '暂无连接，可以导入旧版连接或手工添加。' : '暂无云端 AI 连接，请在下方手工添加。'));
  for (const connection of state.connections) {
    const card = node('article', 'connection-item');
    const heading = node('div', 'connection-heading');
    heading.append(node('strong', '', connection.name), node('span', 'status-pill', connection.hasKey ? '密钥已设置' : '缺少密钥'));
    const details = node('p', 'muted tiny', `${connection.provider} · ${connection.chat_model} · ${connection.base_url}`);
    const actions = node('div', 'inline-actions');
    const edit = node('button', 'quiet-button', '编辑');
    edit.addEventListener('click', () => fillConnectionForm(connection));
    const activate = node('button', connection.active ? 'secondary-button' : 'quiet-button', connection.active ? '当前连接' : '设为当前');
    activate.addEventListener('click', async () => { try { await request(`/api/v1/connections/${encodeURIComponent(connection.id)}`, { method: 'PATCH', body: { active: true } }); await loadConnections(); } catch (error) { showToast(error.message, 'error'); } });
    const test = node('button', 'secondary-button', '测试连接');
    test.disabled = !connection.hasKey;
    test.addEventListener('click', () => testConnection(connection.id));
    actions.append(edit, activate, test);
    card.append(heading, details, actions); list.append(card);
  }
}
function fillConnectionForm(connection) {
  $('#connection-id').value = connection.id;
  $('#connection-name').value = connection.name;
  $('#connection-provider').value = connection.provider === 'siliconflow' ? 'siliconflow' : 'openai-compatible';
  $('#connection-base-url').value = connection.base_url;
  $('#connection-chat-model').value = connection.chat_model;
  $('#connection-thinking-adapter').value = connection.options?.thinking_adapter || ''; 
  $('#connection-embedding-model').value = connection.embedding_model || '';
  $('#connection-api-key').value = '';
  $('#connection-api-key').placeholder = connection.hasKey ? '留空表示保留当前密钥' : '输入 API Key';
}
$('#connection-cancel').addEventListener('click', () => $('#connection-form').reset());
$('#connection-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const id = $('#connection-id').value;
  const existing = state.connections.find((item) => item.id === id);
  const body = {
    name: $('#connection-name').value, provider: $('#connection-provider').value,
    base_url: $('#connection-base-url').value, chat_model: $('#connection-chat-model').value,
    embedding_model: $('#connection-embedding-model').value, api_key: $('#connection-api-key').value,
    options: { ...(existing?.options || {}), thinking_adapter: $('#connection-thinking-adapter').value || null },
    ...(existing ? { base_revision: existing.revision } : {})
  };
  try {
    await request(id ? `/api/v1/connections/${encodeURIComponent(id)}` : '/api/v1/connections', { method: id ? 'PATCH' : 'POST', body });
    $('#connection-form').reset(); await loadConnections(); showToast('连接已保存。');
  } catch (error) { showToast(error.message, 'error'); }
});
$('#import-local-connections').addEventListener('click', async () => {
  try { const result = await request('/api/v1/connections/import-local', { method: 'POST', body: {} }); await loadConnections(); showToast(`已导入 ${result.imported} 个本机连接。`); }
  catch (error) { showToast(error.message, 'error'); }
});
async function testConnection(id) {
  try {
    const queued = await request(`/api/v1/connections/${encodeURIComponent(id)}/test`, { method: 'POST', body: { request_id: crypto.randomUUID() } });
    showToast('正在测试连接…');
    trackPendingJob(queued.job_id, { kind: 'connection', onReady: async () => {
      const job = await request(`/api/v1/jobs/${encodeURIComponent(queued.job_id)}`);
      showToast(`连接成功：${job.result?.configured_model || '模型已响应'}；可用模型 ${job.result?.models?.length ?? 0} 个。`);
    }, onError: (error) => showToast(error.message, 'error') });
    waitForJob(queued.job_id, state.pendingJobs.get(queued.job_id));
  } catch (error) { showToast(error.message, 'error'); }
}

const promptEditor = createPromptEditor($('#system-prompt-editor'), {request, onError:(error)=>showToast(error.message,'error'), onSaved:(data)=>{ syncPrompts(data); showToast('提示词已保存，下次新请求使用新版本。'); }});
$('#open-system-prompts').addEventListener('click',()=>{showView('settings');$('#prompt-settings-card').scrollIntoView({block:'start'});promptEditor.load().catch(()=>{});});
$('#clear-author-prompt').addEventListener('click',()=>{$('#roleplay-author-prompt').value='';$('#save-author-prompt').click();});

$('#story-assistant-local-prompt').addEventListener('input', (event) => {
  state.storyAssistantPromptDraft = event.target.value;
});

$('#save-story-assistant-prompt').addEventListener('click',async()=>{
  if(!state.story)return;
  const draftVal = $('#story-assistant-local-prompt').value.trim();
  try{
    state.story=await request(`/api/v1/stories/${encodeURIComponent(state.story.id)}/edits`,{method:'POST',body:{base_revision:state.story.revision,target:'world',patch:{assistant_prompt:draftVal}}});
    state.storyAssistantPromptDraft = null;
    $('#reload-story-assistant-prompt').classList.add('hidden');
    renderStory();await loadStories();showToast('当前故事助手提示词已保存。');
  }catch(error){
    if (error.status === 409 || error.code === 'story_revision_conflict') {
      state.storyAssistantPromptDraft = draftVal;
      $('#reload-story-assistant-prompt').classList.remove('hidden');
      setError($('#story-error'), '故事版本已发生变化，保存产生冲突。已保留你的编辑内容，请点击“同步最新故事修订并重试保存”。');
    } else {
      setError($('#story-error'),error.message);
    }
  }
});
$('#reload-story-assistant-prompt').addEventListener('click', async () => {
  if (!state.story) return;
  try {
    const draft = $('#story-assistant-local-prompt').value;
    state.storyAssistantPromptDraft = draft;
    state.story = await request(`/api/v1/stories/${encodeURIComponent(state.story.id)}`);
    $('#reload-story-assistant-prompt').classList.add('hidden');
    $('#story-assistant-local-prompt').value = draft;
    renderStory();
    await loadStories();
    showToast('已同步最新故事修订，你可以再次点击保存。');
  } catch (error) {
    setError($('#story-error'), error.message);
  }
});
$('#clear-story-assistant-prompt').addEventListener('click',()=>{
  state.storyAssistantPromptDraft = '';
  $('#story-assistant-local-prompt').value='';
  $('#save-story-assistant-prompt').click();
});

$('#export-story-assistant-prompt').addEventListener('click',()=>{
  const content=encodePromptDocument('story_assistant','archive_assistant_local',$('#story-assistant-local-prompt').value);
  const url=URL.createObjectURL(new Blob([content],{type:'application/json;charset=utf-8'}));
  const anchor=document.createElement('a');anchor.href=url;anchor.download='story-assistant-prompt.json';anchor.click();setTimeout(()=>URL.revokeObjectURL(url),1000);
});
$('#import-story-assistant-prompt').addEventListener('click',()=>$('#story-assistant-prompt-file').click());
$('#story-assistant-prompt-file').addEventListener('change',async(event)=>{
  const file=event.target.files?.[0];event.target.value='';if(!file)return;
  try{
    if(file.size>100000)throw new Error('导入文件不能超过 100 KB。');
    $('#story-assistant-local-prompt').value=decodePromptDocument(await file.text(),{scope:'story_assistant',key:'archive_assistant_local',maxLength:12000});
    showToast('局部提示词已作为编辑草稿载入；保存后才会生效。');
  }catch(error){setError($('#story-error'),error.message);}
});

$('#preview-story-assistant-request').addEventListener('click',async()=>{
  const button=$('#preview-story-assistant-request');
  if(!state.story)return;
  button.disabled=true;
  try{
    const preview=await request(`/api/v1/stories/${encodeURIComponent(state.story.id)}/assistant-request-preview`,{method:'POST',body:{content:$('#story-assistant-preview-input').value}});
    $('#story-assistant-request-preview-json').textContent=JSON.stringify(preview,null,2);
    $('#story-assistant-request-preview').open=true;
  }catch(error){setError($('#story-error'),error.message);}
  finally{button.disabled=false;}
});

async function loadPreferences() {
  const preferences = await request('/api/v1/preferences');
  const get = (key, fallback) => preferences[key]?.value ?? fallback;
  $('#theme-select').value = get('theme', 'system');
  $('#font-size-select').value = String(get('font_size', 16));
  $('#context-budget').value = get('context_budget_tokens', 24000);
  $('#history-turns').value = get('history_turns', 5);
  applyTheme();
  await promptEditor.load();
}
function applyTheme() {
  const theme = $('#theme-select').value;
  const dark = theme === 'dark' || (theme === 'system' && matchMedia('(prefers-color-scheme: dark)').matches);
  document.documentElement.dataset.theme = dark ? 'dark' : 'light';
  document.documentElement.style.setProperty('--reader-size', `${$('#font-size-select').value || 16}px`);
}
$('#theme-select').addEventListener('change', applyTheme);
$('#font-size-select').addEventListener('change', applyTheme);
$('#save-preferences').addEventListener('click', async () => {
  try {
    await request('/api/v1/preferences', { method: 'PATCH', body: {
      theme: $('#theme-select').value, font_size: Number($('#font-size-select').value),
      context_budget_tokens: Number($('#context-budget').value), history_turns: Number($('#history-turns').value)
    } });
    applyTheme(); showToast('偏好设置已保存。');
  } catch (error) { showToast(error.message, 'error'); }
});
let usageDisplayLimit = 25;
async function loadUsage() {
  const usage = await request('/api/v1/usage');
  const summary = usage.summary || {};
  const known = (value) => Number.isFinite(value) ? Number(value).toLocaleString() : '未知';
  const cacheLine = summary.cache_rate_available
    ? `缓存命中 ${known(summary.cached_tokens)} / ${known(summary.input_tokens)} · ${(summary.cache_hit_rate * 100).toFixed(1)}%`
    : summary.cache_known_records
      ? `缓存命中已知 ${known(summary.cached_tokens)} tokens · ${summary.cache_unknown_records || 0} 次未提供，命中率不完整`
      : '缓存命中：未提供';
  $('#usage-summary').textContent = summary.records
    ? [`最近 ${summary.records} 次推理`, `输入 ${known(summary.input_tokens)}${summary.input_complete ? '' : '（部分未知）'} · 输出 ${known(summary.output_tokens)}${summary.output_complete ? '' : '（部分未知）'} · 合计 ${known(summary.total_tokens)}${summary.total_complete ? '' : '（部分未知）'}`, cacheLine, `估算 ${summary.estimated_records || 0} 次 · 进行中 ${summary.in_progress_records || 0} 次 · 未结算 ${summary.unsettled_records || 0} 次`].join('\n')
    : '尚无 AI 推理记录。连接测试不生成模型内容，因此不计入 token 用量。';
  const list = $('#usage-record-list');
  list.replaceChildren();
  const allAttempts = usage.attempts || [];
  const visible = allAttempts.slice(0, usageDisplayLimit);
  for (const attempt of visible) {
    const row = node('article', 'usage-record');
    const time = attempt.started_at ? new Date(attempt.started_at).toLocaleString() : '时间未知';
    const purpose = attempt.purpose === 'connection_test' ? '连接测试（不生成内容）' : attempt.purpose;
    const stateLabel = attempt.diagnostics?.usage_state === 'not_applicable' ? '不适用' : attempt.status === 'succeeded' ? '已完成' : attempt.status === 'unknown' ? '未结算' : attempt.status === 'running' ? '进行中' : '失败';
    row.append(node('strong', '', `${purpose} · ${attempt.provider || '未知服务商'} / ${attempt.model || '未知模型'}`));
    row.append(node('span', 'muted tiny', `${time} · ${stateLabel}`));
    row.append(node('small', 'message-usage', attempt.diagnostics?.usage_state === 'not_applicable' ? 'token 用量不适用' : formatUsageLabel(attempt.usage)));
    list.append(row);
  }
  if (allAttempts.length > usageDisplayLimit) {
    const loadMoreBtn = node('button', 'secondary-button compact', `展开更多记录（已显示 ${visible.length} / 共 ${allAttempts.length} 条）`);
    loadMoreBtn.type = 'button';
    loadMoreBtn.style.marginTop = '.4rem';
    loadMoreBtn.addEventListener('click', () => {
      usageDisplayLimit += 25;
      loadUsage();
    });
    list.append(loadMoreBtn);
  }
}
$('#refresh-usage').addEventListener('click', () => loadUsage().catch((error) => showToast(error.message, 'error')));

$('#export-web-backup').addEventListener('click', async () => {
  const button = $('#export-web-backup');
  button.disabled = true;
  $('#backup-status').textContent = '正在创建一致性快照并校验原文与媒体 blob…';
  try {
    const response = await fetch('/api/v1/backups/export', { credentials: 'same-origin' });
    if (!response.ok) {
      const payload = await response.json().catch(() => ({}));
      throw new Error(payload?.error?.message || `备份导出失败（${response.status}）`);
    }
    const blob = await response.blob();
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement('a');
    anchor.href = url; anchor.download = 'chuanshu-web-backup.cswb'; anchor.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    $('#backup-status').textContent = `备份已生成：${(blob.size / 1024 / 1024).toFixed(2)} MiB。API 密钥未导出。`;
  } catch (error) { $('#backup-status').textContent = error.message; }
  finally { button.disabled = false; }
});

$('#import-web-backup').addEventListener('click', () => $('#backup-file-input').click());
$('#backup-file-input').addEventListener('change', async (event) => {
  const file = event.target.files?.[0];
  if (!file) return;
  const input = event.target;
  const importButton = $('#import-web-backup');
  importButton.disabled = true;
  $('#backup-status').textContent = '正在读取并校验备份；此步骤不会写入数据…';
  try {
    if (file.size > 1024 * 1024 * 1024 + 64 * 1024 * 1024 + 128) throw new Error('备份文件超过当前默认 1 GiB 内容上限。');
    const bytes = await file.arrayBuffer();
    const headers = { 'content-type': 'application/vnd.chuanshu.web-bundle' };
    const validation = await request('/api/v1/backups/imports/validate', { method: 'POST', body: bytes, raw: true, headers });
    const counts = Object.entries(validation.counts || {}).filter(([key]) => key !== 'blobs').map(([key, value]) => `${key} ${value}`).join('、');
    if (!validation.valid && !validation.duplicate) {
      $('#backup-status').textContent = `校验通过但存在冲突，未恢复：${(validation.conflicts || []).map((item) => `${item.table}（${item.key}）`).join('、') || '无法恢复的关联'}。现有数据未修改。`;
      return;
    }
    $('#backup-status').textContent = `校验通过：${counts}，blob ${validation.blobCount} 个。${validation.duplicate ? '检测到同一备份已恢复，重复执行将是无操作。' : '将以附加方式恢复，不覆盖冲突数据。'}`;
    if (!(await askConfirm(validation.duplicate ? '重复备份确认' : '确认恢复备份', `${validation.duplicate ? '该备份已经恢复；这次操作将是无操作检查。' : '此备份将以附加方式恢复，不覆盖冲突数据。'}\n${counts}\nAPI 密钥不会导入。`, '确认恢复'))) return;
    const restored = await request('/api/v1/backups/imports', { method: 'POST', body: bytes, raw: true, headers });
    $('#backup-status').textContent = restored.status === 'noop'
      ? '已识别相同备份；没有重复导入。'
      : `恢复完成：导入 ${Object.entries(restored.importedCounts || {}).filter(([key]) => key !== 'blobs').map(([key, value]) => `${key} ${value}`).join('、')}；${restored.interruptedJobs || 0} 个未完成任务已标记为未知/取消，需人工检查。请重新绑定 AI 密钥。`;
    if (restored.status === 'restored') { await loadWorkspaces(); await loadPreferences(); }
  } catch (error) { $('#backup-status').textContent = error.message; }
  finally { importButton.disabled = false; input.value = ''; }
});

window.addEventListener('online', () => { $('#connection-status').textContent = `${serviceLabel}网络已恢复 · 正在重连…`; });
window.addEventListener('offline', () => { $('#connection-status').textContent = `${serviceLabel}连接中断 · 故事行动草稿仅保存在此设备`; });
window.addEventListener('keydown', (event) => {
  if (event.key === 'Escape') {
    const layout = $('#workspace-layout');
    if (layout.dataset.contextPlacement === 'top') {
      if (document.querySelector('dialog[open]')) return;
      if (layout.dataset.contextMenu==='open') setMobileContextMenu(false,{focus:true});
      else closeMobileCharacter();
      return;
    }
    const sidebarOpen = layout?.dataset.sidebarOpen === 'true';
    const contextOpen = layout?.dataset.contextOpen === 'true';
    if (sidebarOpen || contextOpen) {
      closeAllDrawers();
      if (sidebarOpen) $('#toggle-sidebar')?.focus();
      else if (contextOpen) $('#mobile-context-toggle')?.focus();
    }
  }
});
$('#drawer-backdrop')?.addEventListener('click', () => {
  const layout = $('#workspace-layout');
  const sidebarOpen = layout?.dataset.sidebarOpen === 'true';
  const contextOpen = layout?.dataset.contextOpen === 'true';
  closeAllDrawers();
  if (sidebarOpen) $('#toggle-sidebar')?.focus();
  else if (contextOpen) $('#mobile-context-toggle')?.focus();
});

connectService().catch((error) => {
  $('#connection-status').textContent = '服务未连接';
  showToast(error.message || `请检查${serviceLabel}服务连接，然后刷新页面。`, 'error');
});

const sourceReadingPositions = new Map();
const sourceReadChunk = 2000;

function sourceReadingKey(story, surface) {
  return [story.id,story.document_id,story.current_branch_id,story.state.source_binding.document_revision,surface].join(':');
}

function clearSourceReadingPosition(story) {
  for (const surface of ['sidebar','dialog']) sourceReadingPositions.delete(sourceReadingKey(story,surface));
}

function sourceWindowSettings(story) {
  const settings = story.state.settings || {};
  const paragraphs = settings.step_mode === 'paragraphs';
  const showStep=visibleSourceStep();
  const modelWindow=settings.model_source_window_chars || DEFAULT_MODEL_SOURCE_WINDOW_CHARS;
  const stepKey=paragraphs?'advance_paragraphs':'advance_chars';
  const originalStep=settings[stepKey] || (paragraphs ? 1 : 1200);
  const form = node('form', 'source-window-settings');
  const modelLabel = node('label', 'source-window-field', '模型原文窗口（码点）');
  const modelSize = node('input');
  Object.assign(modelSize, { type:'number', min:'50', max:'20000', step:'1', inputMode:'numeric',
    required:true,value:String(modelWindow) });
  modelLabel.append(modelSize);
  form.append(modelLabel);
  const stepLabel = node('label', 'source-window-field',
    '每轮推进步长' + (paragraphs ? '（段）' : '（码点）'));
  const stepSize = node('input');
  Object.assign(stepSize, { type:'number', min:paragraphs?'1':'50', max:paragraphs?'50':'20000', step:'1',
    inputMode:'numeric', required:true, value:String(originalStep) });
  stepLabel.append(stepSize);
  if(showStep)form.append(stepLabel);
  const save = node('button', 'quiet-button compact', '保存');
  save.type = 'submit';
  const status = node('p', 'source-reading-status tiny muted');
  status.setAttribute('role','status');
  form.append(save,status);
  form.onsubmit = async event => {
    event.preventDefault();
    const model = Number(modelSize.value);
    if (state.story?.current_revision_id !== story.current_revision_id) {
      status.textContent = '存档已更新，请重新打开原文。';
      return;
    }
    if ($('#send-story-action').disabled) {
      status.textContent = '本轮完成后可保存设置。';
      return;
    }
    const step = Number(stepSize.value);
    const patch = {};
    if (model !== modelWindow) patch.model_source_window_chars = model;
    if (showStep && step !== originalStep) patch[stepKey] = step;
    if (!Object.keys(patch).length) return;
    save.disabled = true;
    try {
      await saveSourceSettings(story,patch);
      showToast(showStep?'已保存模型窗口和推进设置。':'已保存模型原文窗口。');
    } catch (error) { status.textContent = error.message; }
    finally { save.disabled = false; }
  };
  return form;
}

function openSourceIntegration(story) {
  const document = state.documents.find(item => item.id === story.document_id);
  if (!document) { showToast('工作区内未找到该作品。', 'error'); return; }
  const binding = {
    workspace_id: state.workspaceId, document_id: document.id, source_revision: document.source_revision
  };
  const { dialog, form, status, cancel, preview, apply, actions } = editablePreview('原文整合', 'source-integration-title');
  dialog.classList.add('integration-dialog');
  const source = node('p', 'muted tiny', document.title);
  if (binding.source_revision !== story.state.source_binding.document_revision) {
    source.textContent += ' · 使用作品当前版本';
  }
  const titleLabel = node('label', 'authoring-field', '整合标题');
  const title = node('input');
  title.maxLength = 240;
  title.value = document.title.slice(0, 235) + '（整合）';
  titleLabel.append(title);
  const patternLabel = node('label', 'authoring-field', '正则（可选）');
  const pattern = node('input');
  pattern.spellcheck = false;
  pattern.placeholder = '例如 图书馆|档案室';
  patternLabel.append(pattern);
  const context = node('div', 'integration-context');
  function contextField(label) {
    const field = node('label','authoring-field',label);
    const input = node('input');
    input.type = 'number'; input.min = '0'; input.max = '20000'; input.value = '300';
    field.append(input); context.append(field);
    return input;
  }
  const left = contextField('向前扩展（码点）');
  const right = contextField('向后扩展（码点）');
  context.append(node('small','muted','从命中词两侧精确扩展，填 0 只取命中词。预览逐条显示，整合时合并重叠范围。'));
  context.hidden = true;
  const chapters = node('details', 'integration-chapters');
  const chapterHeading = node('summary', '', '选择章节');
  const hint = node('p', 'tiny muted', '勾选章节可缩小匹配范围。只填正则会搜索全书。');
  chapters.append(chapterHeading, hint);
  const results = node('div', 'authoring-preview-results');
  apply.textContent = '生成整合作品';
  form.append(source, titleLabel, chapters, patternLabel, context, results, status, actions);
  let selection;
  let reviewed;
  let generated;
  const current = () => dialog.open && state.workspaceId === binding.workspace_id;
  const invalidate = () => {
    reviewed = null;
    results.replaceChildren();
    status.textContent = '';
    apply.hidden = true;
  };
  title.oninput = left.oninput = right.oninput = invalidate;
  pattern.oninput = () => {
    context.hidden = !pattern.value.trim();
    left.disabled = right.disabled = context.hidden;
    invalidate();
  };
  preview.disabled = true;
  chapters.addEventListener('toggle', () => { if (chapters.open && !selection) loadChapters(); });
  async function loadChapters() {
    try {
      const rows = await fetchChapterDirectory(document.id, current);
      if (!rows || selection) return;
      selection = createChapterPicker({ chapters: rows });
      selection.element.addEventListener('chapter-selection-change', () => {
        const used=selection.effective().length;
        chapterHeading.textContent = selection.getExcluded().length ? '使用 '+used+' 章 · 排除 '+selection.getExcluded().length+' 章' : used ? '已选 '+used+' 章' : '选择章节';
        invalidate();
      });
      chapters.append(selection.element);
    } catch (error) { status.textContent = error.message; }
  }
  const payload = () => ({ ...binding, title: title.value.trim(),
    context_mode:'exact', chapter_indices: selection?.effective() || [], pattern: pattern.value.trim(),
    left_chars: pattern.value.trim() ? Number(left.value) : 0,
    right_chars: pattern.value.trim() ? Number(right.value) : 0 });
  const busy = value => {
    title.disabled = pattern.disabled = preview.disabled = apply.disabled = value;
    left.disabled = right.disabled = value || context.hidden;
    selection?.element.querySelectorAll('button,input,select').forEach(control => { control.disabled = value; });
  };
  form.onsubmit = async (event) => {
    event.preventDefault();
    if (preview.disabled || !current()) return;
    const draft = payload();
    invalidate();
    if (selection?.getExcluded().length && !draft.chapter_indices.length) {
      status.textContent='排除后没有可用章节，请取消部分排除。';
      return;
    }
    if (!draft.chapter_indices.length && !draft.pattern) {
      status.textContent = '请选择章节或输入正则。';
      return;
    }
    preview.disabled = true;
    chapters.open = false;
    status.textContent = '正在提取原文…';
    try {
      const plan = await request('/api/v1/source-integrations/preview', { method: 'POST', body: draft });
      if (!current() || JSON.stringify(draft) !== JSON.stringify(payload())) return;
      reviewed = { ...draft, preview_id: plan.preview_id };
      results.append(node('strong', '', plan.title),
        node('p', 'muted tiny', plan.chapter_count + ' 章 · ' + plan.segment_count + ' 段 · ' + plan.codepoint_length + ' 码点'));
      if(plan.hit_count)results.append(node('p','tiny muted','共 '+plan.hit_count+' 处命中，预览前 '+plan.samples.length+' 处'));
      for (const sample of plan.samples) {
        const quote=node('blockquote','',sample.text);
        if(sample.match){
          quote.replaceChildren(sample.before,node('mark','',sample.match),sample.after);
          quote.style.cssText='max-height:32vh;overflow:auto;white-space:pre-wrap';
          requestAnimationFrame(()=>{const mark=quote.querySelector('mark');quote.scrollTop=mark.getBoundingClientRect().top-quote.getBoundingClientRect().top+quote.scrollTop-quote.clientHeight/2;});
        }
        results.append(node('p', 'tiny muted', sample.title+(sample.match?' · 命中 '+sample.hit_start+'–'+sample.hit_end+' · 范围 '+sample.start+'–'+sample.end:'')),quote);
      }
      status.textContent = '';
      apply.hidden = false;
      apply.focus({preventScroll:true});
    } catch (error) { status.textContent = error.message; }
    finally { preview.disabled = false; }
  };
  apply.onclick = async () => {
    if (cancel.disabled || !current() || (!reviewed && !generated)) return;
    cancel.disabled = true;
    if (generated) {
      try {
        await selectWorkspace(binding.workspace_id);
        if (!current()) return;
        await openDocument(generated.id, { creating: true });
        dialog.close();
      } catch (error) { status.textContent = error.message; }
      finally { cancel.disabled = false; }
      return;
    }
    busy(true);
    status.textContent = '正在生成整合作品…';
    try {
      const result = await request('/api/v1/source-integrations/apply', { method: 'POST', body: reviewed });
      if (!current()) return;
      generated = result.document;
      context.hidden = chapters.hidden = patternLabel.hidden = titleLabel.hidden = preview.hidden = true;
      results.replaceChildren(node('strong', '', generated.title));
      status.textContent = '已加入当前工作区。';
      apply.textContent = '用整合作品开档';
      cancel.textContent = '完成';
      apply.disabled = false;
      apply.focus({preventScroll:true});
      void request('/api/v1/documents?workspace_id=' + encodeURIComponent(binding.workspace_id)).then(items => {
        if (state.workspaceId !== binding.workspace_id) return;
        state.documents = items;
        renderDocuments();
        renderDocumentScopes();
      }).catch(() => {});
    } catch (error) {
      status.textContent = error.message;
      busy(false);
      if (selection) selection.setSelected(selection.getSelected());
    } finally { cancel.disabled = false; }
  };
  dialog.addEventListener('cancel', event => { if (cancel.disabled) event.preventDefault(); });
  window.document.body.append(dialog);
  dialog.showModal();
  preview.disabled = false;
}

function storyBookSwitcher(story) {
  const label=node('label','story-book-switch','原作');
  const select=node('select');
  select.dataset.storyBookSwitch='';
  select.setAttribute('aria-label','切换本档原作');
  select.title='保留本档角色、关系与经历。首次从章首开始，切回来时继续原进度。';
  for(const book of state.documents){
    const saved=story.state.source_positions?.[book.id];
    const suffix=saved?' · 上次第 '+(saved.chapter_index+1)+' 章':'';
    select.append(option(book.id,book.title+suffix));
  }
  select.value=story.document_id;
  select.onchange=async()=>{
    const id=select.value;
    select.value=story.document_id;
    if(!id || id===story.document_id || state.story?.id!==story.id)return;
    if(navigatingTurn || $('#send-story-action').disabled)return showToast('请等当前操作完成。');
    const here=()=>state.story?.id===story.id && state.workspaceId===story.workspace_id;
    navigatingTurn=true;
    select.disabled=true;
    let saved=false;
    try {
      await request('/api/v1/stories/'+encodeURIComponent(story.id)+'/edits',{method:'POST',
        body:{target:'source_book',patch:{document_id:id},base_revision:story.revision,compact:true}});
      saved=true;
      if(!here())return;
      clearSourceReadingPosition(story);
      pendingSourceHint=null;
      await refreshStoryReadModel(story.id);
      if(!here())return;
      persistRecentStorySession();
      showToast('已切换到《'+state.document.title+'》，角色与经历已保留。');
      loadStories().catch(error=>showToast(error.message,'error'));
    } catch(error) {
      if(!here())return;
      if(error.status===409 || saved || !error.status)await refreshStoryReadModel(story.id).catch(()=>{});
      if(here())showToast(state.story.document_id===id?'已切换原作。':saved?'已换书，请重新打开存档查看。':error.message,'error');
    } finally {
      navigatingTurn=false;
      select.disabled=false;
    }
  };
  label.append(select);
  return label;
}

function renderSourceMap(container,{surface='sidebar'}={}) {
  const story=state.story;
  if(!story)return;
  const key=sourceReadingKey(story,surface);
  const advanced=$('#story-advance-policy').value==='codepoints';
  const shell=node('section','side-source-reader');
  const legend=node('div','source-cursor-legend');
  if(state.documents.length>1)legend.append(storyBookSwitcher(story));
  if(advanced)legend.append(node('span','source-preview-label','模型原文窗口'));
  else legend.append(node('span','source-current-label','当前剧情窗口'),node('span','source-preview-label','作者预读窗口'));
  const body=node('div','side-source-text');body.tabIndex=0;
  body.setAttribute('aria-label','原文正文');
  const status=node('p','source-reading-status muted tiny');status.setAttribute('role','status');
  const footer=node('div','source-reading-footer');
  const actions=node('div','source-reading-actions');
  const locate=node('button','quiet-button compact','定位当前原文');locate.type='button';
  locate.onclick=()=>{
    sourceReadingPositions.delete(key);
    loadPage(null,'initial');
  };
  const retry=node('button','quiet-button compact hidden','重试读取');retry.type='button';
  actions.append(locate,retry);
  const integrate=node('button','quiet-button compact','原文整合');integrate.type='button';
  integrate.onclick=()=>openSourceIntegration(story);
  actions.append(integrate);
  if(surface==='sidebar'){
    const current=node('button','quiet-button compact','本轮原文');current.type='button';
    current.onclick=()=>$('#open-active-source')?.click();actions.append(current);
  }
  const cursorTools=node('details','source-cursor-controls');
  cursorTools.append(node('summary','','手动推进 / 后退'),sourceTools());
  actions.append(cursorTools);
  footer.append(sourceWindowSettings(story),actions,status);
  shell.append(legend,body,footer);container.append(shell);syncSourceHint();

  let previous=null;
  let next=null;
  let requestIndex=0;
  let busy=false;
  let retryPending=false;
  let initialized=false;
  let scrollFrame=0;

  function rememberReadingPosition(){
    if(!initialized||!body.isConnected||!body.clientHeight)return;
    const rect=body.getBoundingClientRect();
    const range=document.caretRangeFromPoint?.(rect.left+6,rect.top+10);
    const text=range?.startContainer;
    const caret=document.caretPositionFromPoint?.(rect.left+6,rect.top+10);
    const caretNode=text||caret?.offsetNode;
    const part=caretNode?.parentElement?.closest('[data-source-start]');
    if(part&&body.contains(part)){
      const offset=range?.startOffset??caret.offset;
      sourceReadingPositions.set(key,{
        chapter_index:Number(part.closest('[data-source-chapter]').dataset.sourceChapter),
        offset:Number(part.dataset.sourceStart)+Array.from(caretNode.textContent.slice(0,offset)).length
      });
      return;
    }
    const section=[...body.children].find(child=>child.getBoundingClientRect().bottom>rect.top+4);
    const first=section?.querySelector('[data-source-start]');
    if(first)sourceReadingPositions.set(key,{chapter_index:Number(section.dataset.sourceChapter),offset:Number(first.dataset.sourceStart)});
  }

  function renderChunk(chapters,prepend){
    const entries=prepend?[...chapters].reverse():chapters;
    for(const chapter of entries){
      const edge=prepend?body.firstElementChild:body.lastElementChild;
      const found=edge?.dataset.sourceChapter===String(chapter.chapter_index);
      const section=found?edge:node('section','source-reading-chapter');
      const article=found?section.lastElementChild:node('article','source-marked-chapter');
      // Display-only breaks retain one code point per original whitespace character.
      const laidOut=chapter.text.replace(/(?<=[。！？…」』”])[ \t　]+(?=[「『“\p{Script=Han}])/gu,spaces=>'\n'.repeat(spaces.length));
      const pieces=sourceCursorSegments(chapter.text,chapter.current_ranges,chapter.preview_ranges,chapter.model_ranges);
      const points=Array.from(chapter.text);
      const fragment=document.createDocumentFragment();
      renderNovelText(fragment,laidOut,chapter.start>0);
      let index=0;
      for(const paragraph of fragment.children){
        const start=Number(paragraph.dataset.offset);
        const end=start+Array.from(paragraph.textContent).length;
        paragraph.replaceChildren();
        while(index<pieces.length&&pieces[index].end<=start)index++;
        for(let i=index;i<pieces.length&&pieces[i].start<end;i++){
          const {kind,start:a,end:b}=pieces[i];
          const left=Math.max(a,start);
          const part=node(kind==='plain'?'span':'mark',kind==='plain'?'':'source-'+kind,points.slice(left,Math.min(b,end)).join(''));
          part.dataset.sourceStart=String(chapter.start+left);
          paragraph.append(part);
        }
      }
      const before=prepend?fragment.lastElementChild:article.lastElementChild;
      const after=prepend?article.firstElementChild:fragment.firstElementChild;
      const tail=prepend?laidOut.slice(-2):article.dataset.tail;
      const head=prepend?article.dataset.head:laidOut.slice(0,2);
      if(before&&after&&!/[\r\n\u2028\u2029]$/u.test(tail)&&!/^([\r\n\u2028\u2029])/u.test(head)){
        const joint=tail+head;
        if(!/[。！？…」』”][ \t　]+[「『“\p{Script=Han}]/u.test(joint)){
          if(/\s$/u.test(tail)||/^\s/u.test(head))before.append(' ');
          before.append(...after.childNodes);
          after.remove();
        }else after.classList.remove('continued');
      }else if(after&&found)after.classList.remove('continued');
      if(!found||prepend)article.dataset.head=laidOut.slice(0,2);
      if(!found||!prepend)article.dataset.tail=laidOut.slice(-2);
      if(prepend)article.prepend(fragment);
      else article.append(fragment);
      if(!found){
        section.dataset.sourceChapter=String(chapter.chapter_index);
        section.append(node('h3','',chapter.title),article);
        if(prepend)body.prepend(section);
        else body.append(section);
      }
    }
  }

  function maybeLoad(){
    if(!initialized||busy||retryPending||!body.isConnected||!body.clientHeight)return;
    if(previous&&body.scrollTop<100)loadPage(previous,'backward');
    else if(next&&body.scrollHeight-body.clientHeight-body.scrollTop<180)loadPage(next,'forward');
  }

  body.addEventListener('scroll',()=>{
    if(scrollFrame)return;
    scrollFrame=requestAnimationFrame(()=>{
      scrollFrame=0;
      rememberReadingPosition();
      maybeLoad();
    });
  },{passive:true});

  async function loadPage(position,direction){
    const initial=direction==='initial';
    const prepend=direction==='backward';
    const index=++requestIndex;
    const active=()=>shell.isConnected&&index===requestIndex&&state.story?.id===story.id&&state.story.revision===story.revision;
    const query=new URLSearchParams({display_size:String(sourceReadChunk)});
    if(advanced)query.set('advance_policy','codepoints');
    if(position){
      query.set('display_chapter',position.chapter_index);
      query.set('display_offset',position.offset);
      query.set('display_direction',prepend?'backward':'forward');
    }
    busy=true;
    retryPending=false;
    body.setAttribute('aria-busy','true');
    setHidden(retry,true);
    status.textContent='正在读取原文…';
    try{
      const map=await request(`/api/v1/stories/${encodeURIComponent(story.id)}/source-map?${query}`);
      if(!active())return;
      if(map.story_revision!==story.revision)throw new Error('故事已经更新，请重新打开原文。');
      const oldTop=body.scrollTop;
      const anchor=prepend?body.querySelector('[data-source-start]'):null;
      const anchorTop=anchor?.getBoundingClientRect().top;
      if(initial){
        body.replaceChildren();
        previous=map.display.previous;
        next=map.display.next;
      }else if(prepend)previous=map.display.previous;
      else next=map.display.next;
      renderChunk(map.chapters,prepend);
      if(initial){
        if(!map.chapters.length)body.textContent='这里没有可显示的原文。';
        body.scrollTop=0;
        initialized=true;
      }else if(anchor){
        body.scrollTop=oldTop+anchor.getBoundingClientRect().top-anchorTop;
      }
      status.textContent='';
    }catch(error){
      if(!active())return;
      retryPending=true;
      status.textContent=error.message;
      retry.onclick=()=>loadPage(position,direction);
      setHidden(retry,false);
    }finally{
      if(active()){
        busy=false;
        body.removeAttribute('aria-busy');
        requestAnimationFrame(maybeLoad);
      }
    }
  }
  loadPage(sourceReadingPositions.get(key)||null,'initial');
}

function memoryAutoStatusLabel(status) {
  return ({ queued: '排队中', running: '运行中', validating: '校验中', ready: '已完成', failed: '失败', cancelled: '已取消', interrupted_unknown: '上游结果未知', unknown: '结果未知' })[status] || status || '状态未知';
}

function memoryAutoRecordKey(storyId, jobId) { return `${storyId}:${jobId}`; }
function memoryAutoJobIsActive(job) { return ['queued', 'running', 'validating'].includes(job?.status); }

function scheduleMemoryAutoPoll(storyId, jobId) {
  const key = memoryAutoRecordKey(storyId, jobId);
  if (state.autoMemoryPolls.has(key) || state.autoMemoryPollInFlight.has(key)) return;
  const startedAt = state.autoMemoryPollStartedAt.get(key) || Date.now();
  state.autoMemoryPollStartedAt.set(key, startedAt);
  const poll = async () => {
    if (!state.autoMemoryPollInFlight.enter(key)) return;
    try {
    if (Date.now() - startedAt >= 10 * 60 * 1000) {
      state.autoMemoryPolls.delete(key);
      state.autoMemoryPollStartedAt.delete(key);
      const scope = memoryNotificationScope(storyId);
      statusNotifications.finish(scope, 'memory', jobId, { error: '任务已等待 10 分钟，服务端仍未返回终态；请手动刷新核对。不会自动重试。' });
      renderStatusLights();
      if (state.story?.id === storyId) renderAutoMemoryJobStatus(storyId);
      return;
    }
    const job = await readAutoMemoryJob(storyId, jobId, { notify: true });
    if (memoryAutoJobIsActive(job)) {
      state.autoMemoryPollFailures.delete(key);
      const timer = setTimeout(poll, 2200);
      state.autoMemoryPolls.set(key, timer);
      return;
    }
    if (job) {
      state.autoMemoryPolls.delete(key);
      state.autoMemoryPollFailures.delete(key);
      state.autoMemoryPollStartedAt.delete(key);
      return;
    }
    const failures = (state.autoMemoryPollFailures.get(key) || 0) + 1;
    state.autoMemoryPollFailures.set(key, failures);
    if (failures < 4) {
      const timer = setTimeout(poll, Math.min(5000, 1200 * failures));
      state.autoMemoryPolls.set(key, timer);
    } else {
      state.autoMemoryPolls.delete(key);
      state.autoMemoryPollStartedAt.delete(key);
      const scope = memoryNotificationScope(storyId);
      statusNotifications.finish(scope, 'memory', jobId, { error: '后台任务状态暂时无法核实；请手动刷新核对。不会自动重试。' });
      renderStatusLights();
      if (state.story?.id === storyId) renderAutoMemoryJobStatus(storyId);
    }
    } finally {
      state.autoMemoryPollInFlight.leave(key);
    }
  };
  const timer = setTimeout(poll, 1200);
  state.autoMemoryPolls.set(key, timer);
}

async function acceptAutoMemoryJob(storyId, job, { notify = false } = {}) {
  if (!job?.id || job.kind !== 'story_memory_compression' || job.request?.background_auto !== true || String(job.request?.session_id || '') !== String(storyId)) return null;
  rememberAutoMemoryJob(storyId, job.id);
  state.autoMemoryJobs.set(memoryAutoRecordKey(storyId, job.id), { storyId, job });
  const scope = memoryNotificationScope(storyId);
  if (['queued', 'running', 'validating'].includes(job.status)) {
    statusNotifications.start(scope, 'memory', job.id);
    renderStatusLights();
  } else if (['ready', 'failed', 'cancelled', 'interrupted_unknown', 'unknown'].includes(job.status)) {
    const error = ['failed', 'interrupted_unknown', 'unknown'].includes(job.status)
      ? formatJobFailure(job, job.error?.message || '后台自动记忆压缩未完成。')
      : '';
    const wasRunning = statusNotifications.isRunning(scope, 'memory', job.id);
    if (error || notify || wasRunning) {
      statusNotifications.finish(scope, 'memory', job.id, { error, cancelled: job.status === 'cancelled' });
      renderStatusLights();
    }
    if (job.status === 'ready' && state.story?.id === storyId) {
      try {
        const refreshed = await request(`/api/v1/stories/${encodeURIComponent(storyId)}`);
        state.autoMemoryReadFailures.delete(`story:${storyId}`);
        if (state.story?.id === storyId && Number(refreshed.revision) >= Number(state.story.revision)) {
          state.story = refreshed;
          renderStory();
          if (state.rightTab === 'memories' && state.activeView === 'story') renderRightPanel('memories');
        }
      } catch (refreshError) {
        state.autoMemoryReadFailures.set(`story:${storyId}`, `任务已完成，但故事记忆刷新失败：${refreshError.message}`);
      }
    }
  }
  if (state.story?.id === storyId) renderAutoMemoryJobStatus(storyId);
  return job;
}

async function readAutoMemoryJob(storyId, jobId, { notify = false } = {}) {
  const key = memoryAutoRecordKey(storyId, jobId);
  if (state.autoMemoryReads.has(key)) return state.autoMemoryJobs.get(key)?.job || null;
  state.autoMemoryReads.add(key);
  try {
    const job = await request(`/api/v1/jobs/${encodeURIComponent(jobId)}`);
    state.autoMemoryReadFailures.delete(key);
    state.autoMemoryPollFailures.delete(key);
    if (job?.status && !['failed', 'interrupted_unknown', 'unknown'].includes(job.status)) {
      statusNotifications.clearFailure(memoryNotificationScope(storyId), 'memory');
    }
    return await acceptAutoMemoryJob(storyId, job, { notify });
  } catch (error) {
    state.autoMemoryReadFailures.set(key, `任务状态暂时无法读取：${error.message}`);
    return null;
  } finally {
    state.autoMemoryReads.delete(key);
    if (state.story?.id === storyId) renderAutoMemoryJobStatus(storyId);
  }
}

async function checkAutoMemoryCompression(storyId, revision = null) {
  if (!storyId) return;
  const currentRevision = revision ?? (state.story?.id === storyId ? state.story.revision : '');
  const key = `${storyId}:${currentRevision}`;
  if (state.autoMemoryChecks.has(key)) return;
  state.autoMemoryChecks.add(key);
  try {
    const result = await request(`/api/v1/stories/${encodeURIComponent(storyId)}/auto-memory-compression`, { method: 'POST', body: {} });
    state.autoMemoryReadFailures.delete(`story:${storyId}`);
    if (result?.job_id) {
      rememberAutoMemoryJob(storyId, result.job_id);
      const scope = memoryNotificationScope(storyId);
      const isKnown = statusNotifications.isKnown(scope, 'memory', result.job_id);
      if (!isKnown) {
        statusNotifications.start(scope, 'memory', result.job_id);
        renderStatusLights();
      }
      const job = await readAutoMemoryJob(storyId, result.job_id, { notify: !isKnown });
      if (!job || memoryAutoJobIsActive(job)) {
        if (isKnown) {
          statusNotifications.start(scope, 'memory', result.job_id);
          renderStatusLights();
        }
        scheduleMemoryAutoPoll(storyId, result.job_id);
      }
    }
  } catch (error) {
    state.autoMemoryChecks.delete(key);
    state.autoMemoryReadFailures.set(`story:${storyId}`, `后台检查暂未完成：${error.message}`);
  }
  const ids = state.autoMemoryJobIds.get(storyId) || [];
  for (const id of ids) {
    if (!state.autoMemoryJobs.has(memoryAutoRecordKey(storyId, id))) {
      const job = await readAutoMemoryJob(storyId, id, { notify: false });
      if (!job || memoryAutoJobIsActive(job)) scheduleMemoryAutoPoll(storyId, id);
    }
  }
  if (state.story?.id === storyId) renderAutoMemoryJobStatus(storyId);
}

function createMemoryAutoRetryButton(storyId, job, status) {
  if (!['failed', 'interrupted_unknown', 'unknown'].includes(job.status)) return null;
  const retryKey = memoryAutoRecordKey(storyId, job.id);
  if (state.autoMemoryRetryUncertain.has(retryKey)) {
    const verify = node('button', 'quiet-button compact', '我已核对任务，再允许重试');
    verify.type = 'button';
    verify.addEventListener('click', async () => {
      const confirmed = await askConfirm('确认没有已提交的新任务？', '原任务的重试提交状态曾经未知。请先在最近后台任务中核对，确认没有创建新任务后再解锁重试。', '已核对，没有新任务');
      if (!confirmed) return;
      state.autoMemoryRetryUncertain.delete(retryKey);
      persistAutoMemoryRetryUncertain();
      renderAutoMemoryJobStatus(storyId);
    });
    return verify;
  }
  const unknown = ['interrupted_unknown', 'unknown'].includes(job.status) || job.error?.code === 'provider_result_unknown';
  const retry = node('button', 'quiet-button compact', unknown ? '确认风险并重试' : '明确重试');
  retry.type = 'button';
  retry.addEventListener('click', async () => {
    const confirmed = await askConfirm(
      unknown ? '确认承担重复计费风险？' : '确认再次调用模型？',
      unknown ? '上游可能已经处理原请求；只有在接受可能重复计费后才会创建新任务。原结果仍可查询。' : '原任务已失败。重试会创建新的模型任务，可能产生新费用；原任务记录保留。',
      unknown ? '接受风险并重试' : '确认重试'
    );
    if (!confirmed) return;
    retry.disabled = true;
    status.textContent = '正在提交明确重试…';
    try {
      const result = await request(`/api/v1/jobs/${encodeURIComponent(job.id)}/retry`, { method: 'POST', body: { acknowledge_duplicate_charge: unknown } });
      const retryJobId = String(result.id || result.job_id || '');
      if (!retryJobId) throw new Error('服务端未返回重试任务编号。');
      rememberAutoMemoryJob(storyId, retryJobId);
      statusNotifications.start(memoryNotificationScope(storyId), 'memory', retryJobId);
      renderStatusLights();
      status.textContent = `新任务已排队（${retryJobId}）；原任务保留。`;
      const retryJob = await readAutoMemoryJob(storyId, retryJobId, { notify: true });
      if (!retryJob || memoryAutoJobIsActive(retryJob)) scheduleMemoryAutoPoll(storyId, retryJobId);
    } catch (error) {
      const submissionUnknown = !Number.isInteger(error.status) || error.status >= 500 || ['service_unreachable', 'invalid_api_response'].includes(error.code);
      retry.disabled = submissionUnknown;
      if (submissionUnknown) {
        state.autoMemoryRetryUncertain.add(retryKey);
        persistAutoMemoryRetryUncertain();
      }
      status.textContent = submissionUnknown
        ? `重试提交结果未知：${error.message}。先核对最近后台任务；刷新不会再次提交。`
        : `重试未提交：${error.message}。原任务仍可稍后重试。`;
    }
  });
  return retry;
}

function renderAutoMemoryJobStatus(storyId) {
  const host = $('#auto-memory-job-status');
  if (!host || state.story?.id !== storyId) return;
  host.replaceChildren();
  const ids = (state.autoMemoryJobIds.get(storyId) || []).slice().reverse().slice(0, 4);
  if (!ids.length) host.append(node('p', 'muted tiny', '尚无后台任务；打开故事、提交回合或保存自动压缩设置时会检查是否达到触发量。'));
  for (const id of ids) {
    const record = state.autoMemoryJobs.get(memoryAutoRecordKey(storyId, id));
    const row = node('section', 'auto-memory-job-row');
    if (!record) {
      row.append(node('strong', '', state.autoMemoryReads.has(memoryAutoRecordKey(storyId, id)) ? '正在读取后台记忆任务…' : '后台记忆任务尚未读回'));
      const readError = state.autoMemoryReadFailures.get(memoryAutoRecordKey(storyId, id));
      if (readError) row.append(node('p', 'notice error', readError));
      const readButton = node('button', 'quiet-button compact', '刷新任务状态');
      readButton.type = 'button';
      readButton.disabled = state.autoMemoryReads.has(memoryAutoRecordKey(storyId, id));
      readButton.addEventListener('click', () => { void readAutoMemoryJob(storyId, id, { notify: false }); });
      row.append(readButton);
      host.append(row);
      continue;
    }
    const job = record.job;
    const scopes = (job.request?.planned_scopes || []).map((scope) => memoryCompressionScopeLabel(String(scope.key || ''), state.story));
    row.append(node('strong', '', `最近后台压缩 · ${memoryAutoStatusLabel(job.status)}${scopes.length ? ` · ${scopes.join('、')}` : ''}`));
    if (job.status === 'ready') {
      const result = job.result || {};
      row.append(node('p', 'muted tiny', `已压缩 · 原记忆 ${result.source_chars ?? 0} 字 → ${result.summary_chars ?? 0} 字 · ${formatJobTiming(job)}`));
    } else if (['failed', 'interrupted_unknown', 'unknown'].includes(job.status)) {
      row.append(node('p', 'notice warning', `${job.status === 'failed' ? '后台压缩失败' : '上游结果未知；尚未自动重试'}：${formatJobFailure(job, job.error?.message || '请先核对任务详情。')}`));
      const retry = createMemoryAutoRetryButton(storyId, job, row.querySelector('p'));
      if (retry) row.append(retry);
    } else if (job.status === 'cancelled') {
      row.append(node('p', 'muted tiny', '任务已取消；未自动重新提交。'));
    } else {
      row.append(node('p', 'muted tiny', `任务 ${job.id} 正在后台运行；可以继续对话。`));
    }
    const refresh = node('button', 'quiet-button compact', '刷新任务状态');
    refresh.type = 'button';
    refresh.disabled = state.autoMemoryReads.has(memoryAutoRecordKey(storyId, id)) || state.autoMemoryPolls.has(memoryAutoRecordKey(storyId, id));
    refresh.addEventListener('click', async () => {
      const refreshed = await readAutoMemoryJob(storyId, id, { notify: true });
      if (!refreshed || memoryAutoJobIsActive(refreshed)) scheduleMemoryAutoPoll(storyId, id);
    });
    row.append(refresh);
    host.append(row);
  }
  const globalReadError = state.autoMemoryReadFailures.get(`story:${storyId}`);
  if (globalReadError) host.append(node('p', 'notice error', globalReadError));
}

function renderWorldMemories(container){
  if(!state.story)return;
  const world=state.story.state.world;
  container.append(node('h3','','本故事长期记忆'),node('p','muted tiny','世界记忆记录影响后续的共同事实，角色记忆保留个人经历。展开可查看当前内容。'));
  acknowledgeNotification('memory');
  container.append(storyMemoryManagementSection);
  refreshStoryMemoryCompressionUI();
  renderAutoMemoryJobStatus(state.story.id);
  const records=memoryEntries(world.memories);
  const editor=document.createElement('textarea');editor.rows=14;editor.setAttribute('aria-label','世界长期记忆（每行一条）');editor.value=records.map((item)=>String(item.text??item)).join('\n');
  const save=node('button','secondary-button','保存长期记忆');save.type='button';
  save.onclick=async()=>{save.disabled=true;try{
    const prior=new Map(records.map((item)=>[String(item.text??item),item]));
    const cursor=state.story.state.cursor,range=cursor.active_window?.consumption_range||{};
    const point={chapter_index:range.chapter_index??cursor.chapter_index??0,offset:cursor.next_offset??range.start??0,
      document_revision:state.story.state.source_binding.document_revision,basis:'manual'};
    const memories=editor.value.split('\n').map((text)=>text.trim()).filter(Boolean).map((text)=>prior.get(text)||{id:crypto.randomUUID(),text,origin:'user',known_from:point});
    state.story=await request(`/api/v1/stories/${encodeURIComponent(state.story.id)}/edits`,{method:'POST',body:{base_revision:state.story.revision,target:'world',patch:{memories}}});renderStory();renderRightPanel('memories');void checkAutoMemoryCompression(state.story.id,state.story.revision);showToast('长期记忆已保存。');
  }catch(error){save.disabled=false;showToast(error.message,'error');}};
  const history=node('details','memory-history');
  history.append(node('summary','','查看或编辑原始世界记忆'),node('p','muted tiny','修改原始记录后会重新计算当前记忆。'),editor,save);
  container.append(history);
}

function renderPlayerStateLine(){
  if(!state.story)return;const world=state.story.state.world;
  const bound=world.characters.find((item)=>String(item.id)===String(world.player?.character_id||''));
  const temporary=(bound ? bound.temporary : world.player) || {};
  const behavior=temporary.behavior||'';const pose=temporary.pose||{};
  const line=$('#player-state-line');line.replaceChildren();
  const status=node('div','player-state-copy');
  const describe=(kind,label,value)=>{
    if(!value)return;
    const part=node('span',kind);
    part.append(node('b','player-state-label',label),document.createTextNode(value));
    status.append(part);
  };
  if(behavior || !world.player?.situation)describe('player-behavior',bound?bound.fixed.name:world.player?.name||'你',behavior||'等待行动');
  describe('player-pose player-upper','上身',pose.upper);
  describe('player-pose player-lower','下身',pose.lower);
  const effects=(bound?.temporary||world.player)?.effects;
  const conditions=(Array.isArray(effects)?effects:[]).filter(effect=>effect?.active&&effect.label).map(effect=>effect.label);
  if(conditions.length)describe('player-effect','状态',conditions.join('、'));
  if(world.player?.situation)describe('player-situation','情境',world.player.situation);
  status.setAttribute('role','group');
  status.setAttribute('aria-label','玩家行为与姿势');
  status.tabIndex=0;
  if(status.childElementCount===1 && !behavior && !world.player?.situation)status.classList.add('is-waiting');
  line.append(status);
  const edit=node('button','quiet-button compact','玩家状态');edit.type='button';edit.onclick=showPlayerStateEditor;line.append(edit);
}

function showPlayerStateEditor(){
  const story=state.story;
  if(!story)return;
  $('#player-state-editor-dialog')?.remove();
  const world=story.state.world;
  const bound=world.characters.find((item)=>String(item.id)===String(world.player?.character_id||''));
  const player=world.player||{};
  const lockedFields=new Set(playerLockedFields(player,bound));
  const dialog=node('dialog','picker-dialog player-state-editor');dialog.id='player-state-editor-dialog';dialog.setAttribute('aria-label','玩家状态');
  const form=node('form','form-grid');
  const fields=new Map();
  const add=(path,label,{multiline=false}={})=>{
    const value=bound && path!=='situation' ? valueAtPath(bound,PLAYER_FIELD_CHARACTER_PATHS[path]) : valueAtPath(player,path);
    const initial=String(value??'');
    const wrapper=node('div',multiline?'player-editor-field span-two':'player-editor-field');
    const fieldLabel=node('label','',label);
    const action=path==='behavior'||path.startsWith('pose.');
    const field=node(multiline||action?'textarea':'input');
    if(action){field.className='player-action-field';field.rows=2;}
    field.value=initial;
    field.name=path;
    if(multiline)field.rows=3;
    fieldLabel.append(field);
    const lockLabel=node('label','field-lock-toggle');
    const lock=node('input');
    lock.type='checkbox';
    lock.name=`lock-${path}`;
    lock.checked=lockedFields.has(path);
    lock.setAttribute('aria-label',`锁定${label}`);
    lockLabel.append(lock,document.createTextNode('锁定此字段'));
    wrapper.append(fieldLabel,lockLabel);
    fields.set(path,{field,lock,initial,exists:value!==undefined});
    form.append(wrapper);
  };
  form.append(node('h2','span-two',bound?`玩家状态 · ${bound.fixed.name}`:'玩家状态'),
    node('p','muted tiny span-two','勾选锁定后，剧情生成会保留该字段。你仍可手动修改或解锁。'));
  if(!bound){
    add('name','玩家姓名');
    add('role','玩家身份');
    add('background','玩家背景',{multiline:true});
  }
  add('situation','当前情境',{multiline:true});
  const situation=fields.get('situation').field;
  situation.maxLength=500;
  situation.rows=2;
  situation.placeholder='例如，张明独自一人拜访陈家。';
  const clear=node('button','quiet-button compact','清空情境');
  clear.type='button';
  clear.onclick=()=>{situation.value='';situation.focus();};
  const help=node('div','player-situation-help');
  help.append(node('span','muted tiny','谁同行、去哪里、做什么。情境会随行动更新，锁定后只由你改。'),clear);
  situation.closest('.player-editor-field').append(help);
  add('behavior','当前行为');add('pose.upper','上半身动作');add('pose.lower','下半身动作');
  for(const [key,label] of Object.entries(CHARACTER_CLOTHING_LAYER_LABELS))add(`clothing.${key}`,label);
  const actions=node('div','inline-actions span-two');const cancel=node('button','quiet-button','取消');cancel.type='button';cancel.onclick=()=>dialog.close();const save=node('button','primary-button','保存玩家状态');save.type='submit';actions.append(cancel,save);form.append(actions);
  const status=node('p','muted tiny span-two');status.setAttribute('role','status');status.hidden=true;form.append(status);
  form.onsubmit=async(event)=>{
    event.preventDefault();
    if(save.disabled)return;
    const patch={};
    for(const [path,{field,lock,initial,exists}] of fields){
      const changedLock=lock.checked!==lockedFields.has(path);
      if(changedLock)(patch.field_locks||={})[path]=lock.checked;
      if(field.value===initial&&!(changedLock&&lock.checked&&!exists))continue;
      const [group,leaf]=path.split('.');
      if(leaf)(patch[group]||={})[leaf]=field.value;
      else patch[group]=field.value;
    }
    if(!Object.keys(patch).length){dialog.close();return;}
    save.disabled=true;
    status.hidden=true;
    try {
      const saved=await request(`/api/v1/stories/${encodeURIComponent(story.id)}/edits`,{method:'POST',body:{base_revision:story.revision,target:'player',patch}});
      dialog.close();
      if(state.story?.id===story.id&&state.story.revision<=saved.revision){
        state.story=saved;
        renderStory();
        renderRightPanel(state.rightTab);
        showToast('玩家状态已保存。');
      }
    } catch(error) {
      save.disabled=false;
      status.hidden=false;
      status.textContent=error.message;
    }
  };
  dialog.addEventListener('close',()=>dialog.remove(),{once:true});
  dialog.append(form);document.body.append(dialog);dialog.showModal();
}


$('#character-card-export').addEventListener('click',()=>{
  const id=$('#character-card-form').dataset.characterId;const character=state.story?.state.world.characters.find((item)=>String(item.id)===String(id));if(!character)return;
  const data={cardVersion:2,id:character.id,fixed:structuredClone(character.fixed||{}),temporary:{...structuredClone(character.temporary||{}),location:structuredClone(character.location||character.temporary?.location||null),present:character.present!==false},variable:structuredClone(character.variable||{}),extra:structuredClone(character.extra||{})};
  const anchor=document.createElement('a');const url=URL.createObjectURL(new Blob([JSON.stringify(data,null,2)],{type:'application/json'}));anchor.href=url;anchor.download=`${character.fixed?.name||'角色'}-角色卡.json`;anchor.click();setTimeout(()=>URL.revokeObjectURL(url),1000);
});

let depotCandidatesCache = [];
let depotGeneration=0;
const chosenWorkspaceRoles=new Map();
const depotKey=c=>c.kind+':'+c.id;
const roleReference=c=>({kind:c.kind,id:c.id,revision:c.revision,data_hash:c.data_hash});
function updateChosenRoles() {
  const box = $('#chosen-workspace-roles');
  box.replaceChildren();
  const choices = $$('.story-card-check:checked');
  function add(name, onRemove) {
    const remove = node('button','quiet-button compact',name + ' ×');
    remove.type = 'button';
    remove.title = '从开局名单移除' + name;
    remove.setAttribute('aria-label', remove.title);
    remove.onclick = () => { onRemove(); updateChosenRoles(); };
    box.append(remove);
  }
  for (const choice of choices) {
    const name = choice.closest('label').querySelector('strong').textContent;
    add(name, () => { choice.checked = false; });
  }
  for (const [key,item] of chosenWorkspaceRoles) add(item.name, () => chosenWorkspaceRoles.delete(key));
  const count = choices.length + chosenWorkspaceRoles.size;
  $('#seed-role-count').textContent = count ? '已选 ' + count + ' 人' : '未选择';
  $('#story-card-selected-count').textContent = '已选 ' + choices.length + ' 张';
  $('#save-card-template').disabled = choices.length !== 1;
}
async function openCandidateDepot(event) {
  const dialog = $('#candidate-depot-dialog');
  const workspace=state.workspaceId;
  if(!workspace||!dialog)return;
  const run=++depotGeneration;
  const kindSelect=$('#depot-collection');
  if(!dialog.open){
    $('#depot-search-input').value='';
    $('#depot-filter-select').value='all';
    kindSelect.value=event?.currentTarget?.dataset?.collection || 'candidate';
    dialog.showModal();
  }
  const kind=kindSelect.value;
  $('#depot-dialog-title').textContent=(state.workspaces.find(w=>w.id===workspace)?.name||'工作区')+' · 角色仓库';
  $('#depot-clear-all').hidden=kind!=='candidate';
  $('#depot-count-badge').textContent='读取中';
  depotCandidatesCache=[];
  $('#depot-candidates-list').replaceChildren(node('p','muted tiny','正在读取工作区角色…'));
  const current=()=>run===depotGeneration && workspace===state.workspaceId && dialog.open;
  try {
    if(kind==='template'){
      const rows=await request('/api/v1/character-templates?workspace_id='+encodeURIComponent(workspace));
      if(!current())return;
      depotCandidatesCache=rows.filter(t=>t.kind==='character').map(t=>({
        kind,id:t.id,revision:t.current_revision,status:'ready',document_title:t.workspace_id?'工作区模板':'旧版通用模板',
        template_name:t.name,data:{character:t.data.character||t.data}
      }));
    } else {
      for(let offset=0;;){
        const page=await request('/api/v1/workspaces/'+encodeURIComponent(workspace)+'/characters?kind='+kind+'&limit=80&offset='+offset);
        if(!current())return;
        depotCandidatesCache.push(...page.items);
        if(!page.more||!page.items.length)break;
        offset+=page.items.length;
      }
    }
    if(kind==='candidate'){
      statusNotifications.observe(notificationScope('characters'),'characters',depotCandidatesCache.filter(c=>c.document_id===state.document?.id).map(c=>c.id));
      acknowledgeNotification('characters');
    }
    renderCandidateDepot();
  } catch (err) {
    if(current())$('#depot-candidates-list').replaceChildren(node('p','muted tiny danger-text','加载失败 · '+err.message));
  }
}
$('#depot-collection').addEventListener('change',openCandidateDepot);
$('#candidate-depot-dialog').addEventListener('close',()=>{
  ++depotGeneration;
  if($('#character-generation-dialog').open)void restoreGenerationDialogCandidates();
});

function appendCandidateRevisions(host,c,refresh) {
  for(const supplement of [false,true]){
    const revise = node('button', 'quiet-button compact', supplement?'补充式生成':'修改式生成');
    revise.type = 'button';
    revise.onclick = async () => {
      revise.disabled = true;
      try {
        const current = await request('/api/v1/candidates/' + encodeURIComponent(c.id));
        if(!revise.isConnected || revise.closest('dialog:not([open])'))return;
        const name=current.data.character?.fixed?.name || current.data.character?.name || '候选';
        openCardRevision({target:'candidate',id:c.id,base_data_hash:current.data_hash},name,result=>{
          Object.assign(c,result.candidate);
          chosenWorkspaceRoles.delete('candidate:'+c.id);
          updateChosenRoles();
          refresh();
        },supplement?current.data.character:null);
      } catch (error) {showToast(error.message,'error');}
      finally {revise.disabled=false;}
    };
    host.append(revise);
  }
}
function renderCandidateDepot() {
  const list = $('#depot-candidates-list');
  if (!list) return;
  list.replaceChildren();
  const searchVal = $('#depot-search-input')?.value.trim().toLocaleLowerCase() || '';
  const filterVal = $('#depot-filter-select')?.value || 'all';

  const storyCharacters = state.story?.state?.world?.characters || [];
  const joining=Boolean(state.story);
  // A workspace copy can have a different ID and may have been renamed.
  const matchInstance = (card, data) => {
    const fromCard = storyCharacters.filter(actor => {
      const source = actor.extra?.chuanshu?.workspace_origin;
      return source?.kind === card.kind && source.id === card.id;
    });
    if (fromCard.length === 1) return {kind:'origin', characterId:fromCard[0].id};
    if (fromCard.length > 1) return {kind:'ambiguous-name'};
    return matchStoryRosterCharacter(storyCharacters, data);
  };
  const filter=$('#depot-filter-select');
  filter.options[1].textContent=joining?'未加入故事':'未选入新故事';
  filter.options[2].textContent=joining?'已加入故事':'已选入新故事';

  const localCards = new Map($$('.story-card-check').map(el => [el.value,el]));
  const isSelected = c => chosenWorkspaceRoles.has(depotKey(c)) || (c.kind === 'artifact' && localCards.get(c.id)?.checked);
  const filtered = depotCandidatesCache.filter((c) => {
    const data = c.data || {};
    const char = data.character || {};
    const fixed = char.fixed || {};
    const name = fixed.name || char.name || data.logical_key || '';
    const role = fixed.role || '';
    const desc = [fixed.description,fixed.background,fixed.gender,fixed.mbti,fixed.hairColor,displayCardKeywords(fixed.personalityKeywords),displayCardKeywords(fixed.identityKeywords)].filter(Boolean).join(' ');
    const textAll = `${name} ${role} ${desc} ${fixed.appearance || ''} ${fixed.body || ''}`.toLocaleLowerCase();
    if (searchVal && ![textAll,c.document_title,c.template_name].join(' ').toLocaleLowerCase().includes(searchVal)) return false;

    const belongsToStory = state.story?.document_id === c.document_id;
    const match = matchInstance(c, char);
    const inStory = joining ? match.kind !== 'none' : isSelected(c);
    if (filterVal === 'applied' && !inStory) return false;
    if (filterVal === 'unapplied' && inStory) return false;

    return true;
  });

  const countBadge = $('#depot-count-badge');
  if (countBadge) countBadge.textContent = filtered.length===depotCandidatesCache.length?'共 '+filtered.length+' 张':filtered.length+' / '+depotCandidatesCache.length+' 张';

  if (!filtered.length) {
    list.append(node('p', 'muted tiny span-two', '未找到匹配的角色。'));
    return;
  }

  for (const c of filtered) {
    const data = c.data || {};
    const char = data.character || {};
    const fixed = char.fixed || {};
    const variable = char.variable || {};
    const name = fixed.name || char.name || data.logical_key || '未命名角色';
    const belongsToStory = state.story?.document_id === c.document_id;
    const match = matchInstance(c, char);
    const alreadyInStory = match.kind !== 'none';

    const card = node('article', 'depot-candidate-card');
    const header = node('div', 'depot-card-header');
    header.append(
      node('span', 'depot-card-name', name + generationRoundLabel(c)),
      node('span', 'depot-card-role', fixed.role || '角色候选')
    );

    const desc = node('p', 'depot-card-desc', fixed.description || fixed.background || '暂无描述');
    const meta = node('div', 'depot-card-meta');
    if (fixed.hairColor) meta.append(node('span', '', '发色：' + fixed.hairColor));
    if (variable.hairStyle) meta.append(node('span', '', '发型：' + variable.hairStyle));
    if (fixed.appearance) meta.append(node('span', '', '外貌：' + fixed.appearance));
    if(variable.memories?.length)meta.append(node('span','','记忆 · '+variable.memories.length+' 条'));
    if(variable.possibilities?.length)meta.append(node('span','','可能性 · '+variable.possibilities.length+' 条'));
    if (fixed.body) meta.append(node('span', '', `身材：${fixed.body}`));
    if (fixed.personalityKeywords) {
      const p = Array.isArray(fixed.personalityKeywords) ? fixed.personalityKeywords.join('、') : fixed.personalityKeywords;
      meta.append(node('span', '', `性格：${p}`));
    }

    const source=node('p','depot-source',[c.document_title,c.template_name,generationCoverageText(data.source?.source_coverage,true),c.status==='draft'?'草稿':c.status==='partial'?'待补全':''].filter(Boolean).join(' · '));
    const actions = node('div', 'depot-card-actions');
    const isCandidate=c.kind==='candidate';
    const frozenStory=data.story_application_context?.story_id||data.assistant_application_intent?.story_id;
    const sameSource=isCandidate && belongsToStory && (!frozenStory||frozenStory===state.story?.id);
    const previewBtn=node('button','quiet-button compact','预览完整资料');
    previewBtn.type='button';previewBtn.onclick=()=>showGenerationCandidateEvidence(c);actions.append(previewBtn);
    if(isCandidate && c.status!=='applied'){
      const editBtn=node('button','secondary-button compact','编辑候选');
      editBtn.type='button';editBtn.onclick=()=>openCandidateEditor(c,updated=>{
        Object.assign(c,updated);chosenWorkspaceRoles.delete(depotKey(c));updateChosenRoles();renderCandidateDepot();
      });
      actions.append(editBtn);
    }
    if(!state.story && c.status!=='draft' && c.status!=='partial'){
      const key=depotKey(c);
      const pick=node('button','secondary-button compact',isSelected(c)?'✓ 已选入新故事':'选入新故事');
      pick.type='button';
      pick.onclick=()=>{
        const local = c.kind === 'artifact' && localCards.get(c.id);
        if (local?.checked) local.checked = false;
        else if(chosenWorkspaceRoles.has(key))chosenWorkspaceRoles.delete(key);
        else chosenWorkspaceRoles.set(key,{name,ref:roleReference(c)});
        updateChosenRoles();renderCandidateDepot();
      };
      actions.append(pick);
    }
    if(state.story && c.status!=='draft' && c.status!=='partial'){
      if (alreadyInStory) {
        const instance=storyCharacters.find(item=>item.id===match.characterId);
        if (instance && (match.kind==='origin' || match.kind==='same-id')) {
          actions.append(node('span','tiny muted','✓ 已在名册中'),rosterDeleteButton(instance,'从本档移除'));
        } else if (instance) {
          const view=node('button','quiet-button compact','查看本档同名角色');
          view.type='button';
          view.onclick=()=>openCharacterCardEditor(instance);
          actions.append(view);
        } else actions.append(node('span','tiny muted','有多位同名角色，请在名册中选择。'));
      } else {
        const adoptBtn = node('button', 'primary-button compact', '加入当前故事');
        adoptBtn.type = 'button';
        onRosterClick(adoptBtn, async () => {
          const adoptingStoryId=state.story?.id;
          adoptBtn.disabled = true;
          try {
            if (!state.story) throw new Error('请先选择存档。');
            if (!sameSource) {
              const story=state.story;
              const updated=await request('/api/v1/stories/'+encodeURIComponent(story.id)+'/workspace-characters',{
                method:'POST',body:{base_revision:story.revision,workspace_id:state.workspaceId,role:roleReference(c)}
              });
              if(state.story?.id!==story.id)return;
              state.story=updated;
              state.selectedCharacterId=updated.state.world.characters.at(-1)?.id || '';
              renderStory();renderRightPanel('characters');await loadStories();
              void checkAutoMemoryCompression(updated.id,updated.revision);
            } else if (c.status === 'applied' && c.data?.application?.artifact_id) {
              await loadCardLibrary();
              if(state.story?.id!==adoptingStoryId)return;
              if (!await addArtifactCharacterToStory(c.data.application.artifact_id, null, { present: true })) throw new Error('角色未加入，请检查当前故事名册和提示。');
            } else {
              const result = await request(`/api/v1/candidates/${encodeURIComponent(c.id)}/apply`, { method: 'POST', body: { base_revision: 0, replace_existing: false, story_id: state.story.id, story_base_revision: state.story.revision, allow_story_rebase: true, present: true } });
              if (!result.story) throw new Error('角色尚未加入故事，请刷新核对。');
              if(state.story?.id===adoptingStoryId)state.story = result.story;
              c.status = 'applied'; c.data = { ...c.data, application: result.application || { artifact_id: result.artifact?.id } };
              renderStory(); await loadCardLibrary(); await loadStories();
            }
            renderCandidateDepot();
            acknowledgeNotification('characters');
            showToast(`角色“${name}”已加入当前故事。`);
          } catch (err) {
            adoptBtn.disabled = false;
            showToast(err.message, 'error');
          }
        });
        actions.append(adoptBtn);
      }
    }

    if(isCandidate && ['ready','partial'].includes(c.status)) appendCandidateRevisions(actions,c,renderCandidateDepot);

    const deleteBtn = node('button', 'quiet-button compact danger-text', '删除候选');
    deleteBtn.type = 'button';
    deleteBtn.title = '从候选仓库删除';
    deleteBtn.addEventListener('click', async () => {
      if (!confirm(`确定删除候选角色“${name}”吗？`)) return;
      try {
        await request(`/api/v1/generation-candidates/${encodeURIComponent(c.id)}`, { method: 'DELETE' });
        chosenWorkspaceRoles.delete(depotKey(c));updateChosenRoles();
        depotCandidatesCache = depotCandidatesCache.filter((item) => item.id !== c.id);
        renderCandidateDepot();
        showToast(`已删除候选“${name}”。`);
      } catch (err) {
        showToast(err.message, 'error');
      }
    });
    if(isCandidate)actions.append(deleteBtn);

    card.append(header, source, desc, meta, actions);
    list.append(card);
  }
}

$('#open-candidate-depot-btn')?.addEventListener('click', openCandidateDepot);
$('#open-story-candidate-depot')?.addEventListener('click', openCandidateDepot);
$('#prestory-open-candidate-depot')?.addEventListener('click', openCandidateDepot);
$('#depot-search-input')?.addEventListener('input', renderCandidateDepot);
$('#depot-filter-select')?.addEventListener('change', renderCandidateDepot);
$('#depot-clear-all')?.addEventListener('click', async () => {
  if (!confirm('确定要清空当前作品候选仓库中的所有候选吗？已加入故事名册的卡不受影响。')) return;
  try {
    const docId = state.document?.id || state.story?.document_id || '';
    if(!docId || !state.workspaceId)return;
    await request(`/api/v1/generation-candidates?workspace_id=${encodeURIComponent(state.workspaceId)}&document_id=${encodeURIComponent(docId)}`, { method: 'DELETE' });
    for(const c of depotCandidatesCache)if(c.document_id===docId)chosenWorkspaceRoles.delete(depotKey(c));
    updateChosenRoles();
    depotCandidatesCache = depotCandidatesCache.filter(c=>c.document_id!==docId);
    renderCandidateDepot();
    showToast('已清空本书候选。');
  } catch (err) {
    showToast(err.message, 'error');
  }
});
