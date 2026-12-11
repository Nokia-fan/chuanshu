import { normalizeCalendar } from './domain/world-runtime.mjs';

const WEEKDAYS = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];
const DEFAULT_WORKDAYS = [1, 2, 3, 4, 5];

function makeElement(document, tagName, className = '', text) {
  const element = document.createElement(tagName);
  if (className) element.className = className;
  if (text !== undefined) element.textContent = text;
  return element;
}

function makeInput(document, type, field, value) {
  const input = makeElement(document, 'input');
  input.type = type;
  input.dataset.field = field;
  if (value !== undefined) input.value = value;
  return input;
}

function makeTextField(document, parent, labelText, field, value, { maxLength, placeholder } = {}) {
  const label = makeElement(document, 'label');
  label.append(makeElement(document, 'span', '', labelText));
  const input = makeInput(document, 'text', field, value);
  if (maxLength !== undefined) input.maxLength = maxLength;
  if (placeholder) input.placeholder = placeholder;
  label.append(input);
  parent.append(label);
  return input;
}

function makeJsonField(document, parent, labelText, field, value) {
  const label = makeElement(document, 'label');
  label.append(makeElement(document, 'span', '', labelText));
  const textarea = makeElement(document, 'textarea');
  textarea.dataset.field = field;
  textarea.rows = 4;
  textarea.spellcheck = false;
  textarea.value = JSON.stringify(value, null, 2);
  label.append(textarea);
  parent.append(label);
  return textarea;
}

function calendarRecord(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}

function effectiveWorkdays(calendar) {
  const raw = Array.isArray(calendar.workdays) && calendar.workdays.length ? calendar.workdays : DEFAULT_WORKDAYS;
  const filtered = [...new Set(raw.map(Number).filter((day) => Number.isInteger(day) && day >= 0 && day <= 6))];
  return filtered.length ? filtered : DEFAULT_WORKDAYS;
}

function readJsonArray(input, label) {
  let value;
  try {
    value = JSON.parse(input.value);
  } catch {
    throw new Error(`${label}必须是有效的 JSON 数组。`);
  }
  if (!Array.isArray(value)) throw new Error(`${label}必须是 JSON 数组。`);
  return value;
}

function readElapsed(input) {
  const raw = String(input.value).trim();
  if (!/^\d+$/u.test(raw)) throw new Error('累计分钟必须是 0 到 1000000000 之间的整数。');
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value > 1_000_000_000) {
    throw new Error('累计分钟必须是 0 到 1000000000 之间的整数。');
  }
  return value;
}

export function createStoryCalendarControls({ document, world = {}, onSave } = {}) {
  if (!document || typeof document.createElement !== 'function') throw new Error('日历控件需要有效的 document。');
  if (typeof onSave !== 'function') throw new Error('日历控件需要 onSave 回调。');
  if (!world || typeof world !== 'object' || Array.isArray(world)) world = {};

  const calendar = calendarRecord(world.calendar);
  const section = makeElement(document, 'section', 'story-time-controls');
  section.append(makeElement(document, 'h4', '', '时间日历'));
  section.append(makeElement(document, 'p', 'muted tiny', '设置故事日期、工作日和每日时段，也可保留自定义时间。日期计算使用公历。'));

  const form = makeElement(document, 'div', 'story-time-form');
  const timeInput = makeTextField(document, form, '当前故事时间', 'time', String(world.time || world.timeNote || ''), {
    maxLength: 120,
    placeholder: '例如：2026-10-28T09:30:00Z 或 第 2 天，07:30',
  });
  const initialTimeInput = makeTextField(document, form, '故事起始时间', 'initialTime', String(world.initialTime ?? world.time ?? ''), {
    maxLength: 120,
    placeholder: '可使用 ISO 时间或自定义文本',
  });

  const elapsedLabel = makeElement(document, 'label');
  elapsedLabel.append(makeElement(document, 'span', '', '从故事起点累计分钟'));
  const elapsedInput = makeInput(document, 'number', 'elapsed_minutes', String(Math.max(0, Number(world.elapsed_minutes) || 0)));
  elapsedInput.min = '0';
  elapsedInput.max = '1000000000';
  elapsedInput.step = '1';
  elapsedLabel.append(elapsedInput);
  form.append(elapsedLabel);

  const enabledLabel = makeElement(document, 'label', 'field-lock-toggle');
  const enabledInput = makeInput(document, 'checkbox', 'calendar.enabled');
  enabledInput.checked = calendar.enabled !== false;
  enabledLabel.append(enabledInput, makeElement(document, 'span', '', '启用故事日历'));
  form.append(enabledLabel);

  const weekdays = makeElement(document, 'fieldset', 'story-time-workdays inline-actions');
  weekdays.append(makeElement(document, 'legend', '', '工作日（周名固定为周日到周六）'));
  const selectedDays = new Set(effectiveWorkdays(calendar));
  WEEKDAYS.forEach((name, day) => {
    const label = makeElement(document, 'label', 'field-lock-toggle');
    const input = makeInput(document, 'checkbox', `workdays.${day}`);
    input.checked = selectedDays.has(day);
    label.append(input, makeElement(document, 'span', '', name));
    weekdays.append(label);
  });
  form.append(weekdays);

  const advanced = makeElement(document, 'details');
  advanced.append(makeElement(document, 'summary', '', '节假日与每日时段（高级）'));
  const holidaysInput = makeJsonField(document, advanced, '节假日规则（JSON 数组）', 'holidays', Array.isArray(calendar.holidays) ? calendar.holidays : []);
  const makeupInput = makeJsonField(document, advanced, '补休日规则（JSON 数组）', 'makeupWorkdays', Array.isArray(calendar.makeupWorkdays) ? calendar.makeupWorkdays : []);
  const slotsInput = makeJsonField(document, advanced, '每日时段规则（JSON 数组）', 'scheduleSlots', Array.isArray(calendar.scheduleSlots) ? calendar.scheduleSlots : []);
  form.append(advanced);

  const saveButton = makeElement(document, 'button', 'secondary-button compact', '保存时间与日历');
  saveButton.type = 'button';
  saveButton.dataset.field = 'save';
  const status = makeElement(document, 'p', 'muted tiny', '');
  status.dataset.field = 'status';
  status.setAttribute('role', 'status');
  status.setAttribute('aria-live', 'polite');

  saveButton.addEventListener('click', async () => {
    let elapsedMinutes;
    try {
      elapsedMinutes = readElapsed(elapsedInput);
    } catch (error) {
      status.textContent = error.message;
      return;
    }
    const workdays = [...weekdays.querySelectorAll('input[data-field^="workdays."]')]
      .filter((input) => input.checked)
      .map((input) => Number(input.dataset.field.slice('workdays.'.length)));
    if (!workdays.length) {
      status.textContent = '至少选择一个工作日；现有日历规则不支持空工作日列表。';
      return;
    }

    let nextCalendar;
    try {
      nextCalendar = {
        ...calendar,
        enabled: enabledInput.checked,
        workdays,
        holidays: readJsonArray(holidaysInput, '节假日规则'),
        makeupWorkdays: readJsonArray(makeupInput, '补休日规则'),
        scheduleSlots: readJsonArray(slotsInput, '每日时段规则'),
      };
      normalizeCalendar(nextCalendar);
    } catch (error) {
      status.textContent = error.message || '日历规则无效。';
      return;
    }

    saveButton.disabled = true;
    try {
      await onSave({
        time: timeInput.value.trim(),
        initialTime: initialTimeInput.value.trim(),
        elapsed_minutes: elapsedMinutes,
        calendar: nextCalendar,
      });
      status.textContent = '故事时间与日历已保存。';
    } catch (error) {
      status.textContent = error?.message || '保存故事时间与日历失败。';
    } finally {
      saveButton.disabled = false;
    }
  });

  form.append(saveButton);
  section.append(form, status);
  return section;
}
