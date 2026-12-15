// The library is account-scoped. A save holds only a link or a private copy.
export function createTextStyleEditor({ request, askConfirm, showToast, story, onStorySaved }) {
  const byId = id => document.getElementById(id);
  const el = key => byId('style-' + key);
  const dialog = byId('story-style-dialog');
  const select = el('select'), name = el('name'), text = el('text');
  const apply = el('apply'), save = el('save'), notice = el('notice');
  let seed, library, scope, openedStory, picked, original, busy = false;
  let readNumber = 0, editing = false;
  const titlesUrl = '/api/v1/story-styles?view=titles';
  const visible = (element, yes) => element.classList.toggle('hidden', !yes);
  const item = id => library?.items.find(entry => entry.id === id);
  const forSave = () => scope !== 'library';
  const bound = () => scope === 'seed' ? seed : openedStory?.state.world.textStyle;
  function label(link) {
    if (link?.mode === 'custom') return '仅本档使用';
    if (link?.mode !== 'library') return '未挂载';
    return library ? (item(link.id)?.name || '原提示词已删除，当前未生效') : '已挂载';
  }
  function renderLabels() {
    byId('seed-style-name').textContent = label(seed);
    byId('story-style-name').textContent = label(story()?.state.world.textStyle);
    el('current').textContent = forSave()
      ? (scope === 'seed' ? '新存档' : openedStory?.state.world.title || '当前存档') + ' · ' + label(bound())
      : '在同一账号的多个存档中复用。';
  }
  async function read(url = titlesUrl) {
    const id = ++readNumber;
    const value = await request(url);
    if (id === readNumber) { library = value; renderLabels(); }
  }
  function updateLabels() {
    renderLabels();
    if (story()?.state.world.textStyle?.mode === 'library' && !dialog.open && !busy) void read().catch(() => {});
  }
  const changed = () => editing && original && (name.value !== original.name || text.value !== original.text);
  const canLeave = async () => !changed() || await askConfirm('放弃未保存的文字？', '当前编辑还没有保存。', '放弃');
  function controls() {
    const custom = picked === 'custom', fresh = picked === 'new';
    visible(el('editor'), editing);
    visible(el('edit'), forSave() && !fresh && !(custom && !bound()?.text));
    el('edit').textContent = editing ? '收起' : '编辑';
    el('edit').setAttribute('aria-expanded', String(editing));
    visible(el('name-label'), !custom);
    visible(el('custom'), forSave());
    visible(el('copy'), forSave() && !custom);
    visible(el('delete'), !custom && !fresh);
    visible(save, !custom);
    visible(el('detach'), forSave() && Boolean(bound()));
    visible(apply, forSave());
    visible(dialog.querySelector('.style-footer'), forSave());
    save.textContent = fresh ? '保存到库' : '保存库中修改';
    apply.textContent = custom ? (editing ? '仅保存到本档' : '已挂载') : (fresh || changed() ? '保存到库并挂载' : '挂载到本档');
    el('count').textContent = text.value.length.toLocaleString() + ' / 12,000';
    el('help').textContent = custom ? '这段文字只随当前存档保存，不改提示词库。'
      : fresh ? '保存到提示词库后，可在其他存档中选用。'
      : '保存库中修改后，所有挂载它的存档从下一回合起使用新文本。' + (forSave() ? '想单独调整可复制到本档。' : '');
    for (const field of dialog.querySelectorAll('button,input,textarea,select')) field.disabled = busy;
    save.disabled = busy || !changed();
    apply.disabled = busy || (custom && !editing);
    el('custom').disabled = busy || (custom && editing);
    el('copy').disabled = busy || !text.value.trim();
  }
  function selectEntry(key, copied, edit = !forSave() || key === 'new' || copied !== undefined) {
    editing = edit;
    picked = key;
    const row = item(key);
    select.replaceChildren(...library.items.map(entry => new Option(entry.name, entry.id)));
    if (forSave()) select.add(new Option('本档单写', 'custom'));
    if (key === 'new') select.add(new Option('新建提示词', 'new'));
    select.value = key;
    name.value = row?.name || '';
    text.value = editing ? row?.text ?? (key === 'custom' ? bound()?.text || '' : '') : '';
    original = { name: name.value, text: text.value };
    if (copied !== undefined) text.value = copied;
    notice.textContent = '';
    notice.classList.remove('error-text');
    visible(el('reload'), false);
    controls();
  }
  function selectDefault() {
    const link = forSave() ? bound() : null;
    const key = link?.mode === 'custom' ? 'custom' : item(link?.id)?.id || library.items[0]?.id || (forSave() ? 'custom' : 'new');
    selectEntry(key, undefined, !forSave() || (key === 'custom' && !link?.text));
  }
  async function run(fn) {
    if (busy) return;
    busy = true;
    controls();
    notice.textContent = '';
    try { await fn(); }
    catch (error) {
      notice.textContent = error.message;
      notice.classList.add('error-text');
      visible(el('reload'), error.code === 'story_style_conflict' || error.code === 'story_style_missing');
      notice.scrollIntoView({block:'nearest'});
    } finally { busy = false; controls(); }
  }
  async function open(target) {
    if (busy || dialog.open) return;
    scope = target;
    openedStory = target === 'story' ? story() : null;
    if (target === 'story' && !openedStory) return;
    busy = true;
    try {
      await read(forSave() ? titlesUrl : '/api/v1/story-styles');
      if (openedStory && openedStory.id !== story()?.id) return;
      byId('story-style-title').textContent = forSave() ? '文本提示词' : '文本提示词库';
      selectDefault();
      dialog.showModal();
      dialog.scrollTop = 0;
    } catch (error) { showToast(error.message, 'error'); }
    finally { busy = false; controls(); if (dialog.open) select.focus({preventScroll:true}); }
  }
  async function persist(op) {
    const patch = { base_revision:library.revision, op, ...(op === 'create' ? {} : {id:picked}) };
    if (op !== 'delete') Object.assign(patch, {name:name.value, text:text.value});
    const updated = await request(forSave() ? titlesUrl : '/api/v1/story-styles', {method:'PUT',body:patch});
    ++readNumber;
    library = updated;
    renderLabels();
    if (op === 'delete') selectDefault();
    else selectEntry(updated.changed_id, undefined, true);
    notice.classList.remove('error-text');
    notice.textContent = op === 'delete' ? '已从提示词库删除。' : '已保存到提示词库。';
  }
  async function attach(link) {
    if (scope === 'seed') seed = link;
    else {
      const saved = await request('/api/v1/stories/' + encodeURIComponent(openedStory.id) + '/edits', {
        method:'POST', body:{base_revision:openedStory.revision, target:'world', patch:{textStyle:link}}
      });
      onStorySaved(saved);
    }
    dialog.close();
    renderLabels();
    showToast(link ? '文本提示词已选用。' : '已取消挂载。');
  }
  async function choose(key) {
    select.value = picked;
    if (!busy && key !== picked && await canLeave()) selectEntry(key, undefined, !forSave() || key === 'custom' || key === 'new');
  }
  for (const element of [name,text]) element.oninput = () => { notice.textContent = ''; controls(); };
  select.onchange = () => choose(select.value);
  el('new').onclick = async () => { await choose('new'); if (picked === 'new') name.focus(); };
  el('edit').onclick = async () => {
    if (editing) {
      if (await canLeave()) selectEntry(picked, undefined, false);
      return;
    }
    await run(async () => {
      if (picked !== 'custom') {
        await read(titlesUrl + '&edit=' + encodeURIComponent(picked));
        if (typeof item(picked)?.text !== 'string') {
          selectDefault();
          throw new Error('这份提示词已删除，请重新选择。');
        }
      }
      selectEntry(picked, undefined, true);
    });
  };
  el('custom').onclick = async () => {
    if (await canLeave()) { selectEntry('custom', undefined, true); text.focus(); }
  };
  el('copy').onclick = () => { selectEntry('custom', text.value); text.focus(); };
  el('reload').onclick = async () => { if (await canLeave()) void run(async () => { await read(forSave() ? titlesUrl : '/api/v1/story-styles'); selectDefault(); }); };
  el('close').onclick = async () => { if (!busy && await canLeave()) dialog.close(); };
  dialog.oncancel = event => { event.preventDefault(); el('close').click(); };
  save.onclick = () => run(() => persist(picked === 'new' ? 'create' : 'update'));
  el('delete').onclick = async () => {
    if (await askConfirm('删除「' + item(picked).name + '」？', '挂载它的存档将停止使用这段文字。本档单写的副本仍会保留。', '删除')) {
      void run(() => persist('delete'));
    }
  };
  el('detach').onclick = async () => { if (await canLeave()) void run(() => attach(null)); };
  apply.onclick = () => run(async () => {
    if (picked === 'custom') {
      if (!text.value.trim()) throw new Error('请填写本档的文本提示词，或使用取消挂载。');
      return attach({mode:'custom',text:text.value.trim()});
    }
    if (picked === 'new' || changed()) await persist(picked === 'new' ? 'create' : 'update');
    return attach({mode:'library',id:picked});
  });
  byId('style-library-open').onclick = () => open('library');
  byId('story-style-open').onclick = () => open('story');
  byId('seed-style-open').onclick = () => open('seed');
  return {
    updateLabels,
    applySeed(world) { if (seed !== undefined) world.textStyle = seed; },
    clearSeed() { seed = undefined; byId('player-situation-seed').value = ''; renderLabels(); }
  };
}
