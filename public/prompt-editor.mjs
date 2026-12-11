/**
 * Mounts a standalone prompt editor. The caller owns the container and passes
 * its request function; drafts stay in this instance's memory until saved.
 */
export function encodePromptDocument(scope, key, value) {
  if (!['global','story_assistant'].includes(scope) || typeof key !== 'string' || !key || typeof value !== 'string') throw new TypeError('提示词导出字段无效。');
  return JSON.stringify({ format: 'chuanshu-prompt-document-v1', scope, key, value }, null, 2);
}

export function decodePromptDocument(source, { scope, key, maxLength = 32000 } = {}) {
  let document;
  try { document = JSON.parse(String(source)); }
  catch { throw new Error('导入文件不是有效 JSON。'); }
  if (!document || document.format !== 'chuanshu-prompt-document-v1' || document.scope !== scope || document.key !== key) throw new Error('导入文件的提示词类型或作用范围不匹配。');
  if (typeof document.value !== 'string' || !document.value.trim() || document.value.length > maxLength) throw new Error(`提示词正文需为 1–${maxLength} 字符。`);
  return document.value;
}

export function computeTextDiff(defaultText, currentText) {
  const a = String(defaultText || '').split('\n');
  const b = String(currentText || '').split('\n');
  if (a.length === b.length && a.every((val, idx) => val === b[idx])) {
    return '当前内容与系统默认值一致，无差异。';
  }
  const dp = Array.from({ length: a.length + 1 }, () => new Array(b.length + 1).fill(0));
  for (let i = 0; i < a.length; i++) {
    for (let j = 0; j < b.length; j++) {
      if (a[i] === b[j]) dp[i + 1][j + 1] = dp[i][j] + 1;
      else dp[i + 1][j + 1] = Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }
  const lines = [];
  let i = a.length, j = b.length;
  while (i > 0 || j > 0) {
    if (i > 0 && j > 0 && a[i - 1] === b[j - 1]) {
      lines.unshift(`  ${a[i - 1]}`);
      i--; j--;
    } else if (j > 0 && (i === 0 || dp[i][j - 1] >= dp[i - 1][j])) {
      lines.unshift(`+ ${b[j - 1]}`);
      j--;
    } else {
      lines.unshift(`- ${a[i - 1]}`);
      i--;
    }
  }
  return `--- 系统默认值\n+++ 当前自定义覆盖\n${lines.join('\n')}`;
}

export function createPromptEditor(container, { request, onError, onSaved } = {}) {
  const document = container?.ownerDocument;
  if (!document || typeof container.append !== 'function') {
    throw new Error('提示词编辑器需要有效的页面容器。');
  }
  if (typeof request !== 'function') {
    throw new Error('提示词编辑器需要 request 函数。');
  }

  const root = document.createElement('section');
  root.className = 'prompt-editor';

  const heading = document.createElement('h2');
  heading.textContent = '系统提示词';

  const form = document.createElement('div');
  form.className = 'form-grid';

  const typeLabel = document.createElement('label');
  typeLabel.textContent = '提示词类型';
  const typeSelect = document.createElement('select');
  typeLabel.append(typeSelect);

  const variablesHint = document.createElement('p');
  variablesHint.className = 'hint span-two';
  variablesHint.id = `prompt-editor-variables-${Math.random().toString(36).slice(2)}`;

  const editorLabel = document.createElement('label');
  editorLabel.className = 'span-two';
  editorLabel.textContent = '提示词全文';
  const textarea = document.createElement('textarea');
  textarea.rows = 18;
  textarea.maxLength = 32000;
  textarea.spellcheck = true;
  textarea.setAttribute('aria-describedby', variablesHint.id);
  editorLabel.append(textarea);

  const actions = document.createElement('div');
  actions.className = 'inline-actions span-two';

  const saveButton = document.createElement('button');
  saveButton.className = 'secondary-button';
  saveButton.type = 'button';
  saveButton.textContent = '保存';

  const restoreButton = document.createElement('button');
  restoreButton.className = 'quiet-button';
  restoreButton.type = 'button';
  restoreButton.textContent = '恢复默认';

  const defaultButton = document.createElement('button');
  defaultButton.className = 'quiet-button';
  defaultButton.type = 'button';
  defaultButton.textContent = '查看系统默认值';

  const diffButton = document.createElement('button');
  diffButton.className = 'quiet-button';
  diffButton.type = 'button';
  diffButton.textContent = '对比系统默认差异';

  const exportButton = document.createElement('button');
  exportButton.className = 'quiet-button';
  exportButton.type = 'button';
  exportButton.textContent = '导出当前模板';

  const importButton = document.createElement('button');
  importButton.className = 'quiet-button';
  importButton.type = 'button';
  importButton.textContent = '导入模板草稿';

  const importFile = document.createElement('input');
  importFile.type = 'file';
  importFile.accept = 'application/json,.json';
  importFile.hidden = true;

  const reloadButton = document.createElement('button');
  reloadButton.className = 'quiet-button hidden';
  reloadButton.type = 'button';
  reloadButton.textContent = '重新读取版本';

  const status = document.createElement('p');
  status.className = 'hint span-two';
  status.setAttribute('role', 'status');
  status.setAttribute('aria-live', 'polite');

  const diffDetails = document.createElement('details');
  diffDetails.className = 'prompt-diff-details span-two hidden';
  const diffSummary = document.createElement('summary');
  diffSummary.textContent = '当前覆盖与系统默认差异对比';
  const diffView = document.createElement('pre');
  diffView.className = 'world-state-view prompt-diff-view';
  diffDetails.append(diffSummary, diffView);

  actions.append(saveButton, restoreButton, defaultButton, diffButton, exportButton, importButton, importFile, reloadButton);
  form.append(typeLabel, variablesHint, editorLabel, actions, diffDetails, status);
  root.append(heading, form);
  container.append(root);

  const templates = new Map();
  const drafts = new Map();
  let revision = null;
  let currentKey = '';
  let previewingDefault = false;
  let busy = false;
  let notice = '';

  function selectedTemplate() {
    return templates.get(currentKey) || null;
  }

  function updateStatus() {
    if (notice) {
      status.textContent = notice;
      return;
    }
    const template = selectedTemplate();
    if (!template) {
      status.textContent = '读取提示词后即可编辑。';
    } else if (previewingDefault) {
      status.textContent = '正在查看系统默认值；此处内容不会保存。';
    } else if (drafts.has(currentKey)) {
      status.textContent = '有未保存的本地草稿。';
    } else if (template.customized) {
      status.textContent = '当前使用自定义提示词。';
    } else {
      status.textContent = '当前使用系统默认提示词。';
    }
  }

  function renderCurrent() {
    const template = selectedTemplate();
    const hasTemplate = Boolean(template);
    const draft = drafts.get(currentKey);
    textarea.value = !hasTemplate
      ? ''
      : previewingDefault
        ? template.default
        : drafts.has(currentKey)
          ? draft
          : template.value;
    textarea.readOnly = previewingDefault || busy;
    typeSelect.disabled = busy;

    const variables = template?.variables || [];
    variablesHint.textContent = variables.length
      ? `可用变量：${variables.map((name) => `{{${name}}}`).join('、')}。保留变量写法，系统会在提示词生效时替换对应内容。`
      : '此提示词没有可替换变量。';

    saveButton.disabled = busy || !hasTemplate || revision === null || previewingDefault;
    restoreButton.disabled = busy || !hasTemplate || revision === null;
    defaultButton.disabled = busy || !hasTemplate;
    diffButton.disabled = busy || !hasTemplate;
    exportButton.disabled = busy || !hasTemplate;
    importButton.disabled = busy || !hasTemplate;
    defaultButton.textContent = previewingDefault ? '返回编辑内容' : '查看系统默认值';
    reloadButton.disabled = busy;
    if (hasTemplate && !diffDetails.classList.contains('hidden')) {
      const activeText = previewingDefault
        ? template.default
        : drafts.has(currentKey)
          ? draft
          : template.value;
      diffView.textContent = computeTextDiff(template.default, activeText);
    }
    updateStatus();
  }

  function setNotice(message, { conflict = false } = {}) {
    notice = message;
    reloadButton.classList.toggle('hidden', !conflict);
    updateStatus();
  }

  function showError(error) {
    const conflict = error?.status === 409 || error?.code === 'prompt_revision_conflict';
    setNotice(
      conflict
        ? '保存冲突：提示词已在别处更新。草稿已保留；重新读取版本后可以再次保存。'
        : `操作失败：${error?.message || String(error)}`,
      { conflict }
    );
    if (typeof onError === 'function') {
      try {
        onError(error);
      } catch {
        // A host callback must not interrupt local draft preservation.
      }
    }
  }

  function acceptServerData(data) {
    if (!data || data.mode !== 'basic' || !Number.isInteger(data.revision) || !data.templates || typeof data.templates !== 'object' || Array.isArray(data.templates)) {
      throw new Error('提示词接口返回的数据格式无效。');
    }

    templates.clear();
    const entries = Object.entries(data.templates).sort(([a], [b]) => {
      if (a === 'story') return -1;
      if (b === 'story') return 1;
      return 0;
    });
    for (const [key, source] of entries) {
      if (!source || typeof source !== 'object') continue;
      const defaultValue = typeof source.default === 'string' ? source.default : String(source.value ?? '');
      templates.set(key, {
        label: String(source.label || key),
        variables: Array.isArray(source.variables) ? source.variables.filter((item) => typeof item === 'string') : [],
        default: defaultValue,
        value: typeof source.value === 'string' ? source.value : defaultValue,
        customized: Boolean(source.customized)
      });
    }
    revision = data.revision;

    const priorKey = currentKey;
    typeSelect.replaceChildren();
    for (const [key, template] of templates) {
      const option = document.createElement('option');
      option.value = key;
      option.textContent = template.label;
      typeSelect.append(option);
    }
    currentKey = templates.has(priorKey)
      ? priorKey
      : templates.has('story')
        ? 'story'
        : templates.keys().next().value || '';
    typeSelect.value = currentKey;
    if (!currentKey) previewingDefault = false;
    renderCurrent();
  }

  async function load() {
    const hadDrafts = drafts.size > 0;
    setNotice('正在读取提示词……');
    try {
      const data = await request('/api/v1/prompts', { method: 'GET' });
      acceptServerData(data);
      reloadButton.classList.add('hidden');
      setNotice(hadDrafts ? '已读取最新版本；未保存草稿已保留。' : '提示词已读取。');
      return data;
    } catch (error) {
      showError(error);
      throw error;
    }
  }

  async function writeCurrent(value, restoringDefault) {
    const key = currentKey;
    if (busy || !templates.has(key) || revision === null) return;
    if (!restoringDefault && !String(value).trim()) {
      setNotice('提示词不能为空。');
      return;
    }

    const savedText = restoringDefault ? '' : String(value);
    const baseRevision = revision;
    busy = true;
    setNotice(restoringDefault ? '正在恢复系统默认值……' : '正在保存提示词……');
    renderCurrent();
    try {
      const data = await request('/api/v1/prompts', {
        method: 'PUT',
        body: { base_revision: baseRevision, templates: { [key]: restoringDefault ? null : savedText } }
      });
      acceptServerData(data);
      if (restoringDefault) {
        drafts.delete(key);
        previewingDefault = false;
      } else if (drafts.get(key) === savedText) {
        drafts.delete(key);
      }
      setNotice(restoringDefault ? '已恢复系统默认值。' : '提示词已保存。');
      if (typeof onSaved === 'function') {
        try {
          await onSaved(data);
        } catch (error) {
          showError(error);
        }
      }
    } catch (error) {
      showError(error);
    } finally {
      busy = false;
      renderCurrent();
    }
  }

  textarea.addEventListener('input', () => {
    if (!currentKey || previewingDefault) return;
    const value = textarea.value;
    if (selectedTemplate()?.value === value) drafts.delete(currentKey);
    else drafts.set(currentKey, value);
    notice = '';
    updateStatus();
  });

  typeSelect.addEventListener('change', () => {
    currentKey = typeSelect.value;
    previewingDefault = false;
    notice = '';
    reloadButton.classList.add('hidden');
    renderCurrent();
  });

  saveButton.addEventListener('click', () => {
    if (previewingDefault) return;
    const value = textarea.value;
    if (selectedTemplate()?.value === value) drafts.delete(currentKey);
    else drafts.set(currentKey, value);
    writeCurrent(value, false);
  });

  restoreButton.addEventListener('click', () => writeCurrent(null, true));

  defaultButton.addEventListener('click', () => {
    if (!selectedTemplate()) return;
    previewingDefault = !previewingDefault;
    notice = '';
    renderCurrent();
  });

  diffButton.addEventListener('click', () => {
    if (!selectedTemplate()) return;
    const isHidden = diffDetails.classList.contains('hidden');
    diffDetails.classList.toggle('hidden', !isHidden);
    diffDetails.open = isHidden;
    if (isHidden) {
      const template = selectedTemplate();
      const draft = drafts.get(currentKey);
      const activeText = previewingDefault
        ? template.default
        : drafts.has(currentKey)
          ? draft
          : template.value;
      diffView.textContent = computeTextDiff(template.default, activeText);
    }
  });

  reloadButton.addEventListener('click', () => { void load().catch(() => {}); });

  exportButton.addEventListener('click', () => {
    if (!selectedTemplate()) return;
    const contents = encodePromptDocument('global', currentKey, textarea.value);
    const url = URL.createObjectURL(new Blob([contents], { type: 'application/json;charset=utf-8' }));
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = `prompt-${currentKey}.json`;
    anchor.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    setNotice('已导出当前模板正文。');
  });

  importButton.addEventListener('click', () => importFile.click());
  importFile.addEventListener('change', async () => {
    const file = importFile.files?.[0];
    importFile.value = '';
    if (!file) return;
    try {
      if (file.size > 100000) throw new Error('导入文件不能超过 100 KB。');
      const value = decodePromptDocument(await file.text(), { scope: 'global', key: currentKey, maxLength: 32000 });
      previewingDefault = false;
      drafts.set(currentKey, value);
      textarea.value = value;
      setNotice('已导入为本地草稿；保存后才会用于新请求。');
      renderCurrent();
    } catch (error) {
      setNotice(`导入失败：${error.message}`);
    }
  });

  renderCurrent();
  return { load };
}
