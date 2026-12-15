import { characterLocation as actualCharacterLocation, locationLabel } from './domain/story-location-state.mjs';
import { sameScene } from './domain/world-runtime.mjs';
import { characterClothingSummary } from './character-roster.mjs';
import { CHARACTER_CLOTHING_LAYER_LABELS, inspectCharacterClothing } from './domain/character-state-schema.mjs';
import { describeExpression, missingRuntimeProfile } from './domain/character-profile-contract.mjs?v=20261215_expression';

const instances = new WeakMap();

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function characterName(character) {
  return String(character?.fixed?.name || character?.name || character?.id || '角色');
}

function displayValue(value) {
  if (typeof value === 'string') return value.trim() ? value : '';
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (Array.isArray(value)) return value.map(displayValue).filter(Boolean).join('、');
  return '';
}

function displayKeywords(value) {
  if (Array.isArray(value)) return value.map(displayValue).filter(Boolean).join('、');
  return displayValue(value);
}

function characterLocation(character) {
  return actualCharacterLocation(character);
}

function hasLocation(value) {
  if (typeof value === 'string') return Boolean(value.trim());
  if (Array.isArray(value)) return value.some((part) => typeof part === 'string' && part.trim());
  if (!isRecord(value)) return false;
  if (['locationId', 'id', 'sceneId', 'label', 'name', 'country', 'city', 'building', 'room']
    .some((key) => typeof value[key] === 'string' && value[key].trim())) return true;
  if (typeof value.path === 'string') return Boolean(value.path.trim());
  return Array.isArray(value.path) && value.path.some((part) => typeof part === 'string' && part.trim());
}

export function isSameSceneCharacter(character, world) {
  if (character?.present === false) return false;
  const characterPlace = characterLocation(character);
  if (!hasLocation(characterPlace) || !hasLocation(world?.location)) return false;
  return sameScene(
    characterPlace,
    world.location,
    world.useSceneIds !== false,
    Array.isArray(world.locationRegistry) ? world.locationRegistry : []
  );
}

function formatLocation(value) {
  if (typeof value === 'string') return displayValue(value);
  if (Array.isArray(value)) return value.map(displayValue).filter(Boolean).join(' / ');
  if (!isRecord(value)) return '';
  const path = Array.isArray(value.path)
    ? value.path.map(displayValue).filter(Boolean).join(' / ')
    : typeof value.path === 'string' ? displayValue(value.path) : '';
  if (path) return path;
  return displayValue(value.label || value.name || value.locationId || value.id || [value.country, value.city, value.building, value.room].filter(Boolean).join(' / '));
}

function identityText(character) {
  const role=displayValue(character?.fixed?.role);
  const identity=Array.isArray(character?.fixed?.identityKeywords)?character.fixed.identityKeywords.filter((word)=>!role.includes(String(word))):[];
  const social=displayValue(character?.variable?.socialIdentity);
  return [...new Set([role,...identity,social&&!role.includes(social)?social:''].filter(Boolean))].join(' · ');
}

function personalityText(character) {
  return displayKeywords(character?.fixed?.personalityKeywords);
}

function searchText(character, world) {
  return [
    characterName(character),
    identityText(character),
    personalityText(character),
    displayValue(character?.temporary?.behavior),
    displayValue(describeExpression(character?.temporary)),
    formatLocation(characterLocation(character))
  ].filter(Boolean).join(' ').toLocaleLowerCase();
}

function makeElement(document, tagName, className, text) {
  const element = document.createElement(tagName);
  if (className) element.className = className;
  if (text !== undefined) element.textContent = text;
  return element;
}

function instanceDeleteButton(document, character, onRemove) {
  const button = makeButton(document, '删除角色', 'quiet-button compact roster-delete');
  button.setAttribute('data-roster-delete', String(character.id));
  button.setAttribute('title', '从当前存档删除「' + characterName(character) + '」');
  button.addEventListener('click', () => invoke(onRemove, character, button));
  return button;
}

function makeButton(document, label, className = '') {
  const button = makeElement(document, 'button', className, label);
  button.type = 'button';
  return button;
}

function appendField(document, parent, label, value, { locked = false, onEdit = null, empty = '' } = {}) {
  const rendered = displayValue(value) || empty;
  if (!rendered) return false;
  const field = makeElement(document, 'div', 'roster-detail-field');
  field.setAttribute('data-reading-key',label);
  const labelEl = makeElement(document, 'span', 'roster-detail-label', label);
  if (locked) {
    const lockBadge = makeElement(document, 'span', 'roster-field-locked-tag', ' [锁]');
    lockBadge.title = '该字段已被锁定，模型无法自动更改。点击打开角色卡可解锁。';
    if (typeof onEdit === 'function') {
      lockBadge.style.cursor = 'pointer';
      lockBadge.addEventListener('click', onEdit);
    }
    labelEl.append(lockBadge);
  }
  field.append(
    labelEl,
    makeElement(document, 'span', 'roster-detail-value', rendered)
  );
  parent.append(field);
  return true;
}

function characterMemorySection(document, memories) {
  const memoryList=makeElement(document,'ol','roster-memory-list');
  for (const [index,memory] of (memories||[]).entries()) {
    const text=displayValue(memory?.text??memory);
    if (!text) continue;
    const row=makeElement(document,'li','roster-memory-entry');
    row.setAttribute('data-reading-key',`memory-${memory?.id||index}`);
    row.append(makeElement(document,'p','',text));
    if (memory?.time) row.append(makeElement(document,'time','',memory.time));
    memoryList.append(row);
  }
  if (!memoryList.children.length) return null;
  const section=makeElement(document,'section','roster-character-memories');
  section.append(makeElement(document,'h4','','角色记忆'),memoryList);
  return section;
}

function effectSummary(character, fallback = '无特殊状态') {
  return [character.variable?.effects, character.temporary?.effects].flatMap((effects) => Array.isArray(effects) ? effects : [])
    .filter((effect) => effect?.active)
    .map((effect) => displayValue(effect.label)).filter(Boolean).join('、') || fallback;
}

function invoke(callback, ...args) {
  if (typeof callback === 'function') return callback(...args);
  return undefined;
}

function removePriorInstance(container) {
  const previous = instances.get(container);
  if (!previous) return;
  if (previous.dialog?.open) previous.dialog.close();
  previous.root?.parentNode?.removeChild(previous.root);
  previous.dialog?.parentNode?.removeChild(previous.dialog);
  instances.delete(container);
}

export function renderRoleplayRoster(container, {
  world = {},
  relationshipChanges = [],
  selectedId = null,
  readMemories,
  onSelect,
  onEdit,
  onPinNpc,
  onFollow,
  onRemove,
  onBind,
  onPrepare,
  onPatterns,
  onRefreshInterval,
  onMoveToCurrentScene,
  onGoToCharacterScene
} = {}) {
  const document = container?.ownerDocument;
  if (!document || typeof container.append !== 'function') throw new Error('角色名册需要有效的页面容器。');

  removePriorInstance(container);

  const characters = Array.isArray(world.characters) ? world.characters.filter(c=>!c.temporaryNpc || c.temporaryNpc.pinned || (c.temporaryNpc.status==='active' && isSameSceneCharacter(c,world))) : [];
  const selected = characters.find((character) => String(character?.id) === String(selectedId)) || null;
  const presentCharacters = characters.filter((character) => isSameSceneCharacter(character, world));
  const otherCharacters = characters.filter((character) => !isSameSceneCharacter(character, world));

  const root = makeElement(document, 'div', 'roleplay-roster-view');
  if (readMemories) root.classList.add('roster-mobile');
  const presentScroll = makeElement(document, 'div', 'roster-present-scroll');
  presentScroll.setAttribute('aria-label', '当前场景角色');
  const followedOtherCharacters = otherCharacters.filter((character) => character?.extra?.chuanshu?.followed === true);
  if (presentCharacters.length || followedOtherCharacters.length) {
    for (const character of presentCharacters) {
      const id = String(character.id);
      const name = characterName(character);
      const button = makeButton(document, '', 'roster-present-entry');
      button.setAttribute('data-reading-key',id);
      button.setAttribute('aria-pressed', String(id === String(selectedId)));
      button.append(makeElement(document, 'strong', 'roster-present-name', name));
      const age = displayValue(character?.fixed?.age);
      const ageText = age && /^\d+(?:\.\d+)?$/.test(age) ? `${age}岁` : age;
      const mbti = displayValue(character?.fixed?.mbti).toUpperCase();
      const meta = readMemories ? (/^[EI][NS][FT][JP]$/.test(mbti) ? mbti : ageText) : [ageText, displayValue(character?.fixed?.mbti)].filter(Boolean).join(' · ');
      if (meta) button.append(makeElement(document, 'span', 'roster-present-meta', meta));
      button.addEventListener('click', () => invoke(onSelect, id));
      presentScroll.append(button);
      if (readMemories) continue;
      const keywords = [...new Set([
        ...(Array.isArray(character?.fixed?.personalityKeywords) ? character.fixed.personalityKeywords : []),
        ...(Array.isArray(character?.fixed?.identityKeywords) ? character.fixed.identityKeywords : [])
      ].map(displayValue).filter(Boolean))].join('、');
      if (keywords) button.append(makeElement(document, 'span', 'roster-present-keywords', keywords));
      const expression = displayValue(describeExpression(character?.temporary));
      const behavior = displayValue(character?.temporary?.behavior);
      button.append(makeElement(document, 'span', 'roster-present-expression', `表情：${expression || '暂无记录'}`));
      button.append(makeElement(document, 'span', 'roster-present-behavior', `行动：${behavior || '暂无记录'}`));
    }
    for (const character of followedOtherCharacters) {
      const id = String(character.id);
      const name = characterName(character);
      const button = makeButton(document, '', 'roster-present-entry roster-followed-other-entry');
      button.setAttribute('data-reading-key',id);
      button.setAttribute('aria-pressed', String(id === String(selectedId)));
      button.style.borderColor = 'var(--accent, #3b82f6)';
      button.style.background = 'rgba(59, 130, 246, 0.04)';
      button.addEventListener('click', () => invoke(onSelect, id));
      presentScroll.append(button);
      if (readMemories) {
        button.append(makeElement(document,'strong','roster-present-name',`★ ${name}`));
        button.setAttribute('aria-label',`${name} · 已关注 · 异地`);
        continue;
      }
      const titleRow = makeElement(document, 'div', 'roster-followed-title');
      titleRow.append(
        makeElement(document, 'strong', 'roster-present-name', `★ ${name}`),
        makeElement(document, 'span', 'muted tiny', ' [已关注·异地]')
      );
      button.append(titleRow);
      const place = formatLocation(characterLocation(character));
      if (place) button.append(makeElement(document, 'span', 'roster-present-place tiny', `📍 ${place}`));
      const behavior = displayValue(character?.temporary?.behavior);
      if (behavior) button.append(makeElement(document, 'span', 'roster-present-behavior tiny', `行动：${behavior}`));
      const psychology = displayValue(character?.temporary?.psychology);
      if (psychology) button.append(makeElement(document, 'span', 'roster-present-psychology tiny', `心理：${psychology}`));
    }
  } else {
    presentScroll.append(makeElement(document, 'p', 'roster-empty', '当前场景没有角色。'));
  }

  const divider = makeElement(document, 'div', 'roster-divider-actions');
  const otherLabel = `其他场景角色（${otherCharacters.length}）`;
  const otherButton = makeButton(document, readMemories ? `异地 ${otherCharacters.length}` : otherLabel);
  otherButton.setAttribute('aria-label',otherLabel);
  otherButton.setAttribute('aria-haspopup', 'dialog');
  otherButton.setAttribute('data-other-character-roster','');
  const mount = () => mountRoster(container,root,otherButton,otherCharacters,world,{onEdit,onFollow,onMoveToCurrentScene,onGoToCharacterScene,onRemove});
  const detailsButton = makeButton(document, readMemories ? '资料' : '完整角色资料');
  detailsButton.setAttribute('aria-label','完整角色资料');
  detailsButton.disabled = !selected;
  detailsButton.addEventListener('click', () => {
    if (selected) invoke(onEdit, selected);
  });
  divider.append(otherButton, detailsButton);

  const selectedScroll = makeElement(document, 'div', 'roster-selected-scroll');
  const management = makeElement(document, 'div', 'roster-management');
  management.setAttribute('data-reading-key','management');
  if (selected) {
    const selectedName = characterName(selected);
    const name = makeElement(document, 'h3', 'roster-selected-name', selectedName);
    const details = makeElement(document, 'div', 'roster-selected-fields');
    const heading = makeElement(document, 'div', 'roster-selected-summary');
    const age = displayValue(selected.fixed?.age);
    const ageText = age && /^\d+(?:\.\d+)?$/.test(age) ? `${age}岁` : age;
    const ageAndMbti = [ageText, displayValue(selected.fixed?.mbti)].filter(Boolean).join(' · ');
    heading.append(makeElement(document, 'p', 'roster-selected-role', selected.fixed?.role || ''));
    heading.append(makeElement(document, 'p', 'roster-selected-meta', ageAndMbti));
    if (!readMemories || !isSameSceneCharacter(selected,world))
      heading.append(makeElement(document, 'p', 'roster-selected-place', formatLocation(characterLocation(selected))));
    heading.append(makeElement(document, 'p', 'roster-selected-personality', personalityText(selected)));
    if(selected.temporaryNpc && onPinNpc){
      const pinned=selected.temporaryNpc.pinned===true;
      const pin=makeButton(document,pinned?'取消固定':'固定到名册','secondary-button compact npc-pin');
      pin.setAttribute('aria-pressed',String(pinned));
      pin.addEventListener('click',()=>invoke(onPinNpc,selected));
      heading.append(pin);
    }
    const header=makeElement(document,'div',readMemories?'roster-selected-heading':'roster-selected-title');
    header.append(name);
    if (readMemories) header.append(heading);
    header.append(instanceDeleteButton(document,selected,onRemove));
    selectedScroll.append(header);
    if (!readMemories) selectedScroll.append(heading);
    const locks = selected.extra?.chuanshu?.field_locks || {};
    const openEditor = () => invoke(onEdit, selected);
    const expression = ['表情', describeExpression(selected.temporary), 'temporary.expression'];
    const psychology = ['心理', selected.temporary?.psychology, 'temporary.psychology'];
    const heldItem = ['手持物', selected.temporary?.holdingItem, 'temporary.holdingItem'];
    const pose = [['上半身',selected.temporary?.pose?.upper,'temporary.pose.upper'],['下半身',selected.temporary?.pose?.lower,'temporary.pose.lower']];
    const behavior = [readMemories?'行动':'行为',selected.temporary?.behavior,'temporary.behavior'];
    const appendState = ([label,value,path])=>appendField(document,details,label,value,{locked:locks[path]?.locked,onEdit:openEditor});
    if (readMemories) {
      [behavior,expression,psychology,...pose,heldItem].forEach(appendState);
      appendField(document, details, '状态', effectSummary(selected,''));
      const role = displayValue(selected.fixed?.role);
      const description = displayValue(selected.fixed?.description);
      const background = displayValue(selected.fixed?.background);
      if (description!==role) appendField(document,details,'简介',description);
      if (background!==description&&background!==role) appendField(document,details,'背景',background);
    }
    const socialIdentity = displayValue(selected.variable?.socialIdentity);
    if (socialIdentity !== displayValue(selected.fixed?.role)) appendField(document, details, '社会身份', socialIdentity, { locked: locks['variable.socialIdentity']?.locked, onEdit: openEditor });
    appendField(document, details, '外貌', selected.fixed?.appearance, {onEdit:openEditor});
    appendField(document, details, '身材', selected.fixed?.body, {onEdit:openEditor});
    if(!readMemories)appendState(expression);
    appendField(document, details, '发色', selected.fixed?.hairColor, { locked: locks['fixed.hairColor']?.locked, onEdit: openEditor });
    appendField(document, details, '发型', selected.variable?.hairStyle, { locked: locks['variable.hairStyle']?.locked, onEdit: openEditor });
    if(!readMemories)[psychology,heldItem].forEach(appendState);
    const relationship = isRecord(selected.variable?.relationship) ? selected.variable.relationship : {};
    appendField(document, details, '关系', [
      ['好感', relationship.affection], ['信任', relationship.trust], ['熟悉', relationship.familiarity], ['服从', relationship.obedience??0]
    ].filter(([, value]) => typeof value === 'number').map(([label, value]) => `${label} ${value}`).join(' · '));
    const recent = Array.isArray(world.messages) ? world.messages : [];
    const lastTurn = recent.findLast(message=>message.type==='narrative')?.turn_id;
    const update = lastTurn && recent.findLast(message=>message.type==='state_changes' && message.turn_id===lastTurn)
      ?.state_changes?.find(item=>item.path==='variable.relationship' && item.character_id===String(selected.id));
    const delta=relationshipChanges.find(item=>item.character_id===String(selected.id))?.delta;
    if(update||delta){
      const changes=Object.entries({affection:'好感',trust:'信任',familiarity:'熟悉',obedience:'服从'}).flatMap(([key,label])=>{
        const diff=delta ? delta[key] : update.after?.[key]-(update.before?.[key]??0);
        return Number.isFinite(diff)&&diff ? [label+' '+(diff>0?'+':'')+diff] : [];
      });
      if(changes.length)appendField(document,details,'本轮关系变化',changes.join(' · '));
    }
    appendField(document, details, '亲密次数', selected.variable?.intimacy?.totalCount);
    appendField(document, details, '态度', selected.variable?.attitude, { locked: locks['variable.attitude']?.locked, onEdit: openEditor });
    if(!readMemories)[behavior,...pose].forEach(appendState);
    const clothingLocks = Object.entries(locks).filter(([k, v]) => k.startsWith('variable.clothing.') && v?.locked);
    const worn = selected.variable?.clothing;
    const clothing = inspectCharacterClothing(worn);
    const notedEmpty = key => clothing.format==='layered' && Object.hasOwn(worn,key) && !String(worn[key]??'').trim();
    if (readMemories) {
      if (typeof selected.temporary?.pose==='string') appendField(document,details,'姿态',selected.temporary.pose);
      for (const [layer,label] of Object.entries(CHARACTER_CLOTHING_LAYER_LABELS)) {
        const locked=locks[`variable.clothing.${layer}`]?.locked;
        appendField(document,details,label,clothing.layers?.[layer],{locked,onEdit:openEditor,empty:notedEmpty(layer)?'无':locked?'空白':''});
      }
      if (clothing.format==='legacy') appendField(document,details,'衣着',clothing.legacy_text);
      if (clothing.format==='invalid') appendField(document,details,'衣着','衣装资料需在角色卡中核对。');
    } else {
      const empty = Object.entries(CHARACTER_CLOTHING_LAYER_LABELS).filter(([key])=>notedEmpty(key)).map(([,label])=>label);
      const outfit = [characterClothingSummary(clothing).text, empty.length ? '无'+empty.join('、') : ''].filter(Boolean).join(' · ');
      appendField(document, details, '服饰', outfit || (clothingLocks.length ? '暂无记录' : ''), {
        locked: clothingLocks.length > 0,
        onEdit: openEditor
      });
    }
    if(!readMemories)appendField(document, details, '状态', effectSummary(selected));
    selectedScroll.append(details);
    if (readMemories) {
      const memories=characterMemorySection(document,readMemories(selected));
      if (memories) selectedScroll.append(memories);
    }

    const detailActions = makeElement(document, 'div', 'roster-selected-actions');
    const followed = selected.extra?.chuanshu?.followed === true;
    const followButton = makeButton(document, followed ? '取消关注' : '关注');
    followButton.setAttribute('aria-pressed', String(followed));
    followButton.addEventListener('click', () => invoke(onFollow, String(selected.id), !followed));
    (readMemories ? divider : detailActions).append(followButton);

    const bindLabel = makeElement(document, 'label', 'roster-bind-label', '玩家身份');
    const bindSelect = document.createElement('select');
    bindSelect.setAttribute('aria-label', '玩家身份绑定');
    const independentOption = document.createElement('option');
    independentOption.value = '';
    independentOption.textContent = '独立玩家';
    bindSelect.append(independentOption);
    for (const character of characters) {
      const option = document.createElement('option');
      option.value = String(character.id);
      option.textContent = characterName(character);
      bindSelect.append(option);
    }
    bindSelect.value = String(world.player?.character_id || '');
    bindSelect.addEventListener('change', () => invoke(onBind, bindSelect.value || null));
    bindLabel.append(bindSelect);
    detailActions.append(bindLabel);
    management.append(detailActions);

    const missing = missingRuntimeProfile(selected);
    if (missing.length) {
      const preparation = makeElement(document, 'div', 'roster-profile-preparation');
      preparation.append(makeElement(document, 'p', 'roster-profile-preparation-message', `有 ${missing.length} 项资料可补充，按需生成。`));
      const prepareButton = makeButton(document, '补充缺少资料');
      prepareButton.addEventListener('click', () => invoke(onPrepare, String(selected.id)));
      preparation.append(prepareButton);
      management.append(preparation);
    }


  }

  const intervalSection = makeElement(document, 'section', 'roster-refresh-interval');
  const intervalLabel = makeElement(document, 'label', 'roster-refresh-interval-label', '动态刷新间隔（回合）');
  const intervalInput = document.createElement('input');
  intervalInput.type = 'number';
  intervalInput.min = '1';
  intervalInput.max = '48';
  intervalInput.step = '1';
  const worldInterval = Number(world.character_refresh_interval);
  intervalInput.value = String(Number.isInteger(worldInterval) && worldInterval >= 1 && worldInterval <= 48 ? worldInterval : 12);
  intervalInput.setAttribute('aria-label', '动态刷新间隔，1 到 48 回合');
  intervalLabel.append(intervalInput);
  const saveIntervalButton = makeButton(document, '保存刷新间隔');
  saveIntervalButton.addEventListener('click', () => {
    const interval = Number(intervalInput.value);
    if (Number.isInteger(interval) && interval >= 1 && interval <= 48) invoke(onRefreshInterval, interval);
  });
  intervalSection.append(intervalLabel, saveIntervalButton);
  management.append(intervalSection);
  selectedScroll.append(management);

  if(readMemories){
    const toolbar=makeElement(document,'div','roster-mobile-toolbar');
    toolbar.append(presentScroll,divider);
    root.append(toolbar,selectedScroll);
  }else root.append(presentScroll, divider, selectedScroll);
  mount();
}

function mountRoster(container,root,otherButton,otherCharacters,world,actions) {
  const instance = { root };
  instances.set(container,instance);
  container.append(root);
  otherButton.addEventListener('click',()=>{
    if (!instance.dialog) {
      const other = makeOtherCharactersDialog(container.ownerDocument,otherCharacters,world,actions);
      instance.dialog = other.dialog;
      instance.openOther = other.open;
      container.append(other.dialog);
    }
    instance.openOther();
  });
}

function makeOtherCharactersDialog(document,otherCharacters,world,{onEdit,onFollow,onMoveToCurrentScene,onGoToCharacterScene,onRemove}) {
  const dialog = document.createElement('dialog');
  dialog.className = 'picker-dialog roster-other-dialog';
  dialog.setAttribute('aria-label', '其他场景角色');
  const dialogHeader = makeElement(document, 'div', 'roster-other-dialog-header');
  dialogHeader.append(makeElement(document, 'h2', '', '其他场景角色'));
  const closeButton = makeButton(document, '关闭');
  closeButton.addEventListener('click', () => dialog.close());
  dialogHeader.append(closeButton);
  dialog.addEventListener('click', (event) => {
    if (event.target === dialog) dialog.close();
  });
  const searchLabel = makeElement(document, 'label', 'roster-other-search-label', '搜索角色');
  const searchInput = document.createElement('input');
  searchInput.type = 'search';
  searchInput.autocomplete = 'off';
  searchInput.setAttribute('aria-label', '搜索其他场景角色');
  searchLabel.append(searchInput);
  const list = makeElement(document, 'div', 'roster-other-list');
  const empty = makeElement(document, 'p', 'roster-other-empty', '没有符合搜索条件的角色。');
  empty.hidden = true;
  const dialogContent = makeElement(document, 'div', 'roster-other-dialog-content');
  dialogContent.append(searchLabel, list, empty);
  dialog.append(dialogHeader, dialogContent);

  const dialogRows = [];
  for (const character of otherCharacters) {
    const id = String(character.id);
    const name = characterName(character);
    const entry = makeElement(document, 'article', 'roster-other-entry');
    const summary = makeElement(document, 'div', 'roster-other-entry-summary');
    summary.append(makeElement(document, 'strong', 'roster-other-entry-name', name));
    const identity = identityText(character);
    const personality = personalityText(character);
    const location = formatLocation(characterLocation(character));
    if (identity || location) summary.append(makeElement(document, 'span', 'roster-other-entry-identity', [identity, location].filter(Boolean).join(' · ')));
    if (personality) summary.append(makeElement(document, 'span', 'roster-other-entry-personality', personality));

    const actions = makeElement(document, 'div', 'inline-actions roster-other-entry-actions');
    const viewButton = makeButton(document, '查看详情');
    viewButton.addEventListener('click', () => {
      if (dialog.open) dialog.close();
      invoke(onEdit, character);
    });
    const followed = character.extra?.chuanshu?.followed === true;
    const followButton = makeButton(document, followed ? '取消关注' : '关注');
    followButton.setAttribute('aria-pressed', String(followed));
    followButton.addEventListener('click', () => invoke(onFollow, id, !followed));

    const moveToSceneButton = makeButton(document, '移动到当前场景');
    moveToSceneButton.title = '将该角色位置同步至当前玩家所在的场景';
    moveToSceneButton.addEventListener('click', () => {
      if (dialog.open) dialog.close();
      invoke(onMoveToCurrentScene, character);
    });

    const goToSceneButton = makeButton(document, '去往当前场景');
    goToSceneButton.title = '让玩家去往该角色所在的场景';
    goToSceneButton.addEventListener('click', () => {
      if (dialog.open) dialog.close();
      invoke(onGoToCharacterScene, character);
    });

    actions.append(viewButton, followButton, moveToSceneButton, goToSceneButton, instanceDeleteButton(document,character,onRemove));
    entry.append(summary, actions);
    list.append(entry);
    dialogRows.push({ element: entry, text: searchText(character, world) });
  }
  if (!dialogRows.length) {
    empty.textContent = '没有其他场景角色。';
    empty.hidden = false;
  }
  searchInput.addEventListener('input', () => {
    const query = searchInput.value.trim().toLocaleLowerCase();
    let visibleCount = 0;
    for (const row of dialogRows) {
      row.element.hidden = Boolean(query && !row.text.includes(query));
      if (!row.element.hidden) visibleCount += 1;
    }
    empty.hidden = visibleCount > 0;
  });
  function open() {
    searchInput.value = '';
    for (const row of dialogRows) row.element.hidden = false;
    empty.hidden = dialogRows.length > 0;
    if (typeof dialog.showModal === 'function') dialog.showModal();
    else dialog.setAttribute('open', '');
    searchInput.focus();
  }

  return {dialog,open};
}
