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
      this.children.push(element);
      element.parentNode = this;
      element.parentElement = this;
    }
  }

  removeChild(element) {
    this.children = this.children.filter((child) => child !== element);
    element.parentNode = null;
    element.parentElement = null;
  }

  setAttribute(name, value) { this.attributes[name] = String(value); }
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
  const field = findByClass(container, 'roster-detail-field');

  assert.ok(field);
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
