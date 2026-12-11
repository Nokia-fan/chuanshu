import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
const source = await readFile(new URL('../../public/story-calendar-controls.mjs', import.meta.url), 'utf8');
const { createStoryCalendarControls } = await import(`data:text/javascript;base64,${Buffer.from(source.replace('./domain/world-runtime.mjs', new URL('../../shared/domain/world-runtime.mjs', import.meta.url).href)).toString('base64')}`);

class TestElement {
  constructor(tagName) {
    this.tagName = tagName.toUpperCase();
    this.children = [];
    this.dataset = {};
    this.attributes = {};
    this.listeners = new Map();
    this.value = '';
    this.checked = false;
    this.disabled = false;
    this._textContent = '';
  }

  set textContent(value) { this._textContent = String(value); }
  get textContent() { return this._textContent + this.children.map((child) => child.textContent).join(''); }

  append(...elements) {
    for (const element of elements) {
      this.children.push(element);
      element.parentElement = this;
    }
  }

  setAttribute(name, value) { this.attributes[name] = String(value); }
  addEventListener(type, listener) { this.listeners.set(type, listener); }
  async click() { return this.listeners.get('click')?.(); }

  querySelectorAll(selector) {
    const matches = [];
    const wanted = selector.match(/^input\[data-field\^="([^"]+)"\]$/u)?.[1];
    const visit = (element) => {
      for (const child of element.children) {
        if (child.tagName === 'INPUT' && wanted && child.dataset.field?.startsWith(wanted)) matches.push(child);
        visit(child);
      }
    };
    visit(this);
    return matches;
  }
}

const document = { createElement: (tagName) => new TestElement(tagName) };

function findField(root, field) {
  if (root.dataset.field === field) return root;
  for (const child of root.children) {
    const match = findField(child, field);
    if (match) return match;
  }
  return null;
}

test('calendar controls preserve custom time text and unknown calendar fields in the save patch', async () => {
  let saved;
  const world = {
    time: '第 2 天，07:30',
    initialTime: '故事开场·清晨',
    elapsed_minutes: 45,
    calendar: {
      enabled: false,
      workdays: [0, 2, 6],
      holidays: ['2026-10-31 万圣节'],
      makeupWorkdays: [{ date: '2026-11-01', name: '补班' }],
      scheduleSlots: [{ name: '夜间', start: '21:00', end: '06:00', category: 'sleep', slotExtension: true }],
      calendarExtension: { kept: true },
    },
  };
  const section = createStoryCalendarControls({ document, world, onSave: async (patch) => { saved = patch; } });

  assert.equal(section.tagName, 'SECTION');
  assert.equal(section.className, 'story-time-controls');
  assert.equal(findField(section, 'time').value, world.time);
  assert.equal(findField(section, 'initialTime').value, world.initialTime);
  assert.equal(findField(section, 'elapsed_minutes').value, '45');
  assert.equal(findField(section, 'calendar.enabled').checked, false);
  assert.match(findField(section, 'time').parentElement.textContent, /当前故事时间/u);

  findField(section, 'time').value = '自定义节气·雨水后';
  findField(section, 'elapsed_minutes').value = '90';
  findField(section, 'calendar.enabled').checked = true;
  findField(section, 'workdays.2').checked = false;
  await findField(section, 'save').click();

  assert.equal(saved.time, '自定义节气·雨水后');
  assert.equal(saved.initialTime, world.initialTime);
  assert.equal(saved.elapsed_minutes, 90);
  assert.deepEqual(saved.calendar.workdays, [0, 6]);
  assert.equal(saved.calendar.enabled, true);
  assert.deepEqual(saved.calendar.holidays, world.calendar.holidays);
  assert.deepEqual(saved.calendar.makeupWorkdays, world.calendar.makeupWorkdays);
  assert.deepEqual(saved.calendar.scheduleSlots, world.calendar.scheduleSlots);
  assert.deepEqual(saved.calendar.calendarExtension, world.calendar.calendarExtension);
  assert.equal(findField(section, 'status').textContent, '故事时间与日历已保存。');
});

test('calendar controls use the formatter default workdays and reject invalid elapsed minutes or JSON', async () => {
  let calls = 0;
  const section = createStoryCalendarControls({ document, world: { calendar: { calendarExtension: true } }, onSave: async () => { calls += 1; } });
  assert.deepEqual(
    [...Array(7).keys()].filter((day) => findField(section, `workdays.${day}`).checked),
    [1, 2, 3, 4, 5],
  );

  const save = findField(section, 'save');
  findField(section, 'elapsed_minutes').value = '1.5';
  await save.click();
  assert.equal(calls, 0);
  assert.match(findField(section, 'status').textContent, /整数/u);

  findField(section, 'elapsed_minutes').value = '5';
  findField(section, 'scheduleSlots').value = '{bad json';
  await save.click();
  assert.equal(calls, 0);
  assert.match(findField(section, 'status').textContent, /每日时段规则.*JSON/u);

  findField(section, 'scheduleSlots').value = '[]';
  await save.click();
  assert.equal(calls, 1);
  assert.deepEqual(findField(section, 'status').textContent, '故事时间与日历已保存。');
  assert.equal(findField(section, 'calendar.enabled').checked, true);
});

test('calendar controls report onSave failures and allow retry', async () => {
  let calls = 0;
  const section = createStoryCalendarControls({
    document,
    world: { time: '2026-10-28T09:30:00Z', elapsed_minutes: 0 },
    onSave: async () => {
      calls += 1;
      if (calls === 1) throw new Error('保存冲突');
    },
  });

  await findField(section, 'save').click();
  assert.equal(findField(section, 'status').textContent, '保存冲突');
  assert.equal(findField(section, 'save').disabled, false);
  await findField(section, 'save').click();
  assert.equal(findField(section, 'status').textContent, '故事时间与日历已保存。');
  assert.equal(calls, 2);
});
