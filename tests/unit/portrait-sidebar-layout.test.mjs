import test from 'node:test';
import assert from 'node:assert/strict';
import {
  initPortraitSidebar,
  isPortraitSidebarEligible,
  PORTRAIT_RIGHT_PIN_QUERY,
  PORTRAIT_RIGHT_PIN_STORAGE_KEY,
  readPortraitSidebarPreference,
  writePortraitSidebarPreference,
} from '../../public/portrait-sidebar-layout.mjs';

test('portrait sidebar eligibility includes only the configured width, orientation and visible story', () => {
  assert.equal(isPortraitSidebarEligible({ width: 768, portrait: true, storyVisible: true }), true);
  assert.equal(isPortraitSidebarEligible({ width: 1100, portrait: true, storyVisible: true }), true);
  assert.equal(isPortraitSidebarEligible({ width: 767, portrait: true, storyVisible: true }), false);
  assert.equal(isPortraitSidebarEligible({ width: 1101, portrait: true, storyVisible: true }), false);
  assert.equal(isPortraitSidebarEligible({ width: 834, portrait: false, storyVisible: true }), false);
  assert.equal(isPortraitSidebarEligible({ width: 834, portrait: true, storyVisible: false }), false);
  assert.match(PORTRAIT_RIGHT_PIN_QUERY, /min-width:\s*768px/);
  assert.match(PORTRAIT_RIGHT_PIN_QUERY, /max-width:\s*1100px/);
  assert.match(PORTRAIT_RIGHT_PIN_QUERY, /orientation:\s*portrait/);
});

test('preference helpers default off, persist booleans and tolerate unavailable storage', () => {
  const values = new Map();
  const storage = {
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => values.set(key, value),
  };
  assert.equal(PORTRAIT_RIGHT_PIN_STORAGE_KEY, 'cs-right-pinned');
  assert.equal(readPortraitSidebarPreference(storage), false);
  assert.equal(writePortraitSidebarPreference(storage, true), true);
  assert.equal(values.get('cs-right-pinned'), 'true');
  assert.equal(readPortraitSidebarPreference(storage), true);
  assert.equal(writePortraitSidebarPreference(storage, false), true);
  assert.equal(readPortraitSidebarPreference(storage), false);
  assert.equal(readPortraitSidebarPreference({ getItem() { throw new Error('blocked'); } }), false);
  assert.equal(writePortraitSidebarPreference({ setItem() { throw new Error('blocked'); } }, true), false);
});

test('init preserves preference through rotation and changes only the pin state, not the drawer', () => {
  const attributes = new Map();
  const listeners = new Map();
  const layout = { dataset: { contextOpen: 'true', sidebarOpen: 'false' } };
  const button = {
    hidden: false,
    setAttribute: (key, value) => attributes.set(key, value),
    addEventListener: (key, handler) => listeners.set(key, handler),
    removeEventListener: (key) => listeners.delete(key),
  };
  const storyView = { classList: { contains: (name) => name === 'hidden' ? false : false } };
  const rightPanel = { classList: { contains: (name) => name === 'is-open' } };
  const mediaListeners = new Set();
  const query = {
    matches: true,
    addEventListener: (_type, handler) => mediaListeners.add(handler),
    removeEventListener: (_type, handler) => mediaListeners.delete(handler),
  };
  const values = new Map([[PORTRAIT_RIGHT_PIN_STORAGE_KEY, 'true']]);
  const storage = { getItem: (key) => values.get(key) ?? null, setItem: (key, value) => values.set(key, value) };
  const controller = initPortraitSidebar({ layout, button, rightPanel, storyView, storage, media: (input) => {
    assert.equal(input, PORTRAIT_RIGHT_PIN_QUERY);
    return query;
  } });

  assert.equal(layout.dataset.rightPinned, 'true');
  assert.equal(button.hidden, false);
  assert.equal(attributes.get('aria-pressed'), 'true');
  assert.equal(layout.dataset.contextOpen, 'true');
  assert.equal(layout.dataset.sidebarOpen, 'false');
  assert.equal(rightPanel.classList.contains('is-open'), true);

  query.matches = false;
  for (const handler of mediaListeners) handler();
  assert.equal(layout.dataset.rightPinned, 'false');
  assert.equal(button.hidden, true);
  assert.equal(values.get(PORTRAIT_RIGHT_PIN_STORAGE_KEY), 'true');
  query.matches = true;
  for (const handler of mediaListeners) handler();
  assert.equal(layout.dataset.rightPinned, 'true');

  listeners.get('click')();
  assert.equal(layout.dataset.rightPinned, 'false');
  assert.equal(values.get(PORTRAIT_RIGHT_PIN_STORAGE_KEY), 'false');
  assert.equal(layout.dataset.contextOpen, 'true');
  assert.equal(rightPanel.classList.contains('is-open'), true);

  controller.dispose();
  assert.equal(layout.dataset.rightPinned, 'false');
  assert.equal(button.hidden, true);
  assert.equal(mediaListeners.size, 0);
});

test('init remains usable for the session when storage is blocked and follows story visibility changes', () => {
  const attributes = new Map();
  const listeners = new Map();
  let hidden = false;
  let mutationCallback = null;
  const layout = { dataset: {} };
  const button = {
    hidden: false,
    setAttribute: (key, value) => attributes.set(key, value),
    addEventListener: (key, handler) => listeners.set(key, handler),
    removeEventListener: (key) => listeners.delete(key),
  };
  class FakeMutationObserver {
    constructor(callback) { mutationCallback = callback; }
    observe() {}
    disconnect() {}
  }
  const storyView = {
    classList: { contains: (name) => name === 'hidden' && hidden },
    ownerDocument: { defaultView: { MutationObserver: FakeMutationObserver } },
  };
  const query = { matches: true, addEventListener() {}, removeEventListener() {} };
  const controller = initPortraitSidebar({
    layout, button, rightPanel: {}, storyView,
    storage: { getItem() { throw new Error('blocked'); }, setItem() { throw new Error('blocked'); } },
    media: () => query,
  });

  listeners.get('click')();
  assert.equal(layout.dataset.rightPinned, 'true');
  assert.equal(attributes.get('aria-pressed'), 'true');
  hidden = true;
  mutationCallback();
  assert.equal(layout.dataset.rightPinned, 'false');
  assert.equal(button.hidden, true);
  hidden = false;
  mutationCallback();
  assert.equal(layout.dataset.rightPinned, 'true');
  assert.equal(button.hidden, false);

  controller.dispose();
});
