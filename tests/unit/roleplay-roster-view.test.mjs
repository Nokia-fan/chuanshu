import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const source = await readFile(new URL('../../public/roleplay-roster-view.mjs', import.meta.url), 'utf8');
const importMap = {
  './domain/story-location-state.mjs': new URL('../../shared/domain/story-location-state.mjs', import.meta.url).href,
  './domain/world-runtime.mjs': new URL('../../shared/domain/world-runtime.mjs', import.meta.url).href,
  './character-roster.mjs': new URL('../../public/character-roster.mjs', import.meta.url).href,
  './domain/character-state-schema.mjs': new URL('../../shared/domain/character-state-schema.mjs', import.meta.url).href,
  './domain/character-profile-contract.mjs': new URL('../../shared/domain/character-profile-contract.mjs', import.meta.url).href,
};
const executableSource = Object.entries(importMap).reduce(
  (current, [specifier, url]) => current.replaceAll(specifier, url),
  source,
);
const { renderRoleplayRoster } = await import('data:text/javascript;base64,' + Buffer.from(executableSource).toString('base64'));

class TestElement {
  constructor(tagName, ownerDocument = null) {
    this.tagName = tagName.toUpperCase();
    this.ownerDocument = ownerDocument;
    this.children = [];
    this.attributes = {};
    this.listeners = new Map();
    this.style = {};
    this.hidden = false;
    this.className = '';
    this.value = '';
    this.classList = { add: (...names) => { this.className = [this.className, ...names].filter(Boolean).join(' '); } };
    this._textContent = '';
  }

  set textContent(value) { this._textContent = String(value); }
  get textContent() { return this._textContent + this.children.map((child) => child.textContent).join(''); }

  append(...elements) {
    for (const element of elements) {
      element.parentNode?.removeChild(element);
      this.children.push(element);
      element.parentNode = this;
      element.parentElement = this;
    }
  }

  replaceChildren(...elements) {
    for (const child of [...this.children]) this.removeChild(child);
    this.append(...elements);
  }

  removeChild(element) {
    this.children = this.children.filter((child) => child !== element);
    element.parentNode = null;
    element.parentElement = null;
  }

  setAttribute(name, value) { this.attributes[name] = String(value); }
  getAttribute(name) { return this.attributes[name]; }
  addEventListener(type, listener) { this.listeners.set(type, listener); }
  focus() {}
  close() { this.open = false; }
  showModal() { this.open = true; }
}

function createDocument() {
  const document = { createElement: (tagName) => new TestElement(tagName, document) };
  return document;
}

function findByClass(root, className) {
  if (root.className === className) return root;
  for (const child of root.children) {
    const match = findByClass(child, className);
    if (match) return match;
  }
  return null;
}

function render(character) {
  const document = createDocument();
  const container = new TestElement('div', document);
  renderRoleplayRoster(container, { world: { characters: [character] }, selectedId: character.id });
  return container;
}

test('shows the clothing lock badge when all locked clothing values are empty', () => {
  const fieldLocks = { 'variable.clothing.top': { locked: true, origin: 'user' } };
  const character = {
    id: 'locked-empty-clothing',
    fixed: { name: '阿青' },
    variable: { clothing: {} },
    extra: { chuanshu: { field_locks: fieldLocks } },
  };
  const container = render(character);
  const fields = findByClass(container, 'roster-selected-fields');
  const field = fields.children.find(item=>item.textContent.includes('服饰'));

  assert.ok(field);
  assert.ok(fields.children.some(item=>item.textContent.includes('服从 0')));
  assert.match(field.textContent, /服饰/u);
  assert.match(field.textContent, /\[锁\]/u);
  assert.match(field.textContent, /暂无记录/u);
  assert.match(findByClass(field, 'roster-field-locked-tag').title, /模型无法自动更改/u);
  assert.deepEqual(character.extra.chuanshu.field_locks, fieldLocks);
});

test('does not add an empty clothing summary when no clothing field is locked', () => {
  const container = render({ id: 'unlocked-empty-clothing', fixed: { name: '阿青' }, variable: { clothing: {} } });
  const fields = findByClass(container, 'roster-selected-fields');
  assert.equal(fields.children.some((field) => field.textContent.includes('服饰')), false);
});

test('the original roster can display projected character memories with actions and state', () => {
  const document = createDocument();
  const container = new TestElement('div',document);
  const location = {path:['旧车站','候车厅']};
  const character = {
    id:'fixture',
    fixed:{name:'阿青',age:24,mbti:'INFJ',role:'乘务员',appearance:'眉眼柔和',description:'负责夜间检票',background:'负责夜间检票'},
    location,
    temporary:{behavior:'检票',expression:'微笑',psychology:'担心对方上错车',pose:{upper:'拿着车票',lower:'站立'}},
    variable:{clothing:{top:'衬衫',shoes:'布鞋'},relationship:{trust:3},memories:[{text:'不应直接显示的原始记忆'}]},
  };
  const removals=[];
  const remote = {id:'remote',fixed:{name:'陈伯'},location:{path:['旧车站','站台']}};
  renderRoleplayRoster(container,{
    world:{location,characters:[character,remote]},selectedId:character.id,
    onRemove:(role,button)=>removals.push([role.id,button.getAttribute('data-roster-delete')]),
    readMemories:()=>[{id:'first',text:'在雨夜送还过乘客的皮箱'},{id:'next',text:'留好乘客的车票'}],
  });
  const fields = findByClass(container,'roster-selected-fields');
  const memorySection = findByClass(container,'roster-character-memories');
  assert.equal(findByClass(container,'roster-section-links'),null);
  assert.match(fields.textContent,/上半身拿着车票下半身站立/u);
  assert.match(fields.textContent,/心理担心对方上错车/u);
  assert.match(fields.textContent,/上装衬衫鞋布鞋/u);
  assert.match(memorySection.textContent,/在雨夜送还过乘客的皮箱留好乘客的车票/u);
  assert.doesNotMatch(memorySection.textContent,/不应直接显示的原始记忆/u);
  assert.match(fields.textContent,/简介负责夜间检票/u);
  assert.doesNotMatch(fields.textContent,/背景负责夜间检票|所在地点|无特殊状态|未记录|不应直接显示的原始记忆/u);
  assert.match(fields.textContent,/关系信任 3/u);
  const toolbar = findByClass(container,'roster-divider-actions');
  const header=findByClass(container,'roster-selected-heading');
  assert.match(header.textContent,/阿青.*删除角色/u);
  findByClass(header,'quiet-button compact roster-delete').listeners.get('click')();
  assert.match(toolbar.textContent,/异地 1资料关注/u);
  assert.match(findByClass(container,'roster-present-scroll').textContent,/阿青INFJ/u);
  assert.equal(findByClass(container,'roster-selected-meta').textContent,'24岁 · INFJ');
  assert.equal(findByClass(container,'roster-selected-name').textContent,'阿青');
  assert.equal(toolbar.children[1].getAttribute('aria-label'),'完整角色资料');
  assert.equal(findByClass(container,'picker-dialog roster-other-dialog'),null);
  toolbar.children.find(button=>button.getAttribute('data-other-character-roster')!==undefined).listeners.get('click')();
  const other = findByClass(container,'picker-dialog roster-other-dialog');
  assert.equal(other.open,true);
  assert.match(other.textContent,/陈伯旧车站 \/ 站台/u);
  assert.match(other.textContent,/查看详情关注移动到当前场景去往当前场景删除角色/u);
  findByClass(other,'quiet-button compact roster-delete').listeners.get('click')();
  assert.deepEqual(removals,[['fixture','fixture'],['remote','remote']]);
});

test('roster distinguishes a cleared layer, shows only totals, and preserves the details for the editor',()=>{
  const card={id:'actor',fixed:{name:'小琴'},variable:{clothing:{socks:'',top:'无袖衫'},intimacy:{totalCount:5,partnerCounts:[{name:'丈夫',count:3}]}}};
  const text=render(card).textContent;
  assert.match(text,/无袖衫/u);
  assert.match(text,/无袜子/u);
  assert.doesNotMatch(text,/无鞋/u);
  assert.match(text,/亲密次数\s*5/u);
  assert.doesNotMatch(text,/丈夫|对象不详|对象/u);
  const empty=render({...card,variable:{intimacy:{totalCount:0}}});
  assert.match(empty.textContent,/亲密次数\s*0/u);
  assert.doesNotMatch(empty.textContent,/对象/u);
  assert.equal(card.variable.intimacy.partnerCounts.length,1);
});
