const preservedPartnerRow = Symbol('preservedPartnerRow');

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function cloneJsonValue(value) {
  if (Array.isArray(value)) return value.map(cloneJsonValue);
  if (!isRecord(value)) return value;

  const clone = {};
  for (const key of Object.keys(value)) {
    Object.defineProperty(clone, key, {
      value: cloneJsonValue(value[key]),
      enumerable: true,
      configurable: true,
      writable: true
    });
  }
  return clone;
}

function parseIntimacyValue(value) {
  let parsed = value;
  if (typeof value === 'string') {
    try {
      parsed = JSON.parse(value);
    } catch {
      throw new Error('亲密记录必须是有效 JSON。');
    }
  }
  if (parsed === undefined) parsed = {};
  if (!isRecord(parsed)) throw new Error('亲密记录必须是 JSON 对象。');
  return parsed;
}

function requireCount(value, label) {
  if (!Number.isInteger(value) || value < 0) {
    throw new Error(`${label}必须是非负整数。`);
  }
  return value;
}

function requirePartnerName(value) {
  if (typeof value !== 'string' || !value.trim()) {
    throw new Error('对象名称不能为空。');
  }
  return value;
}

export function mergeIntimacyEdit(initial, edits) {
  const source = parseIntimacyValue(initial);
  if (!isRecord(edits)) throw new Error('亲密记录编辑内容必须是 JSON 对象。');
  if (typeof edits.sexualStatus !== 'string') throw new Error('亲密经历状态必须是文字。');
  const totalCount = requireCount(edits.totalCount, '总次数');
  if (!Array.isArray(edits.partnerCounts)) throw new Error('对象次数必须是数组。');

  const sourceRows = Array.isArray(source.partnerCounts) ? source.partnerCounts : [];
  const partnerCounts = edits.partnerCounts.map((row, index) => {
    if (!isRecord(row)) throw new Error(`第 ${index + 1} 个对象记录必须是 JSON 对象。`);
    const name = requirePartnerName(row.name);
    const count = requireCount(row.count, `第 ${index + 1} 个对象次数`);
    const base = row[preservedPartnerRow] === true || !isRecord(sourceRows[index])
      ? {}
      : sourceRows[index];
    return { ...cloneJsonValue(base), ...cloneJsonValue(row), name, count };
  });

  return {
    ...cloneJsonValue(source),
    sexualStatus: edits.sexualStatus,
    totalCount,
    partnerCounts
  };
}

function displayedText(value) {
  return typeof value === 'string' ? value : value == null ? '' : String(value);
}

function displayedCount(value) {
  return value === undefined ? '0' : String(value);
}

export function createIntimacyEditor(container, initialValue) {
  const document = container?.ownerDocument;
  if (!document || typeof container.append !== 'function') {
    throw new Error('亲密记录编辑器需要有效的页面容器。');
  }

  let initial;
  let initialError;
  try {
    initial = parseIntimacyValue(initialValue);
  } catch (error) {
    initialError = error;
    initial = {};
  }

  const root = document.createElement('div');
  root.className = 'form-grid intimacy-editor';

  const makeLabel = (caption, className = '') => {
    const label = document.createElement('label');
    if (className) label.className = className;
    label.textContent = caption;
    return label;
  };

  const statusLabel = makeLabel('亲密经历状态', 'span-two');
  const statusInput = document.createElement('input');
  statusInput.type = 'text';
  statusInput.value = displayedText(initial.sexualStatus);
  statusLabel.append(statusInput);

  const totalLabel = makeLabel('总次数');
  const totalInput = document.createElement('input');
  totalInput.type = 'number';
  totalInput.min = '0';
  totalInput.step = '1';
  totalInput.value = displayedCount(initial.totalCount);
  totalLabel.append(totalInput);

  const partnersHeading = document.createElement('div');
  partnersHeading.className = 'span-two';
  partnersHeading.textContent = '各对象次数';
  const rowsContainer = document.createElement('div');
  rowsContainer.className = 'span-two';
  const rows = [];

  const addPartnerRow = (sourceRow = {}, sourceIndex = null) => {
    const base = isRecord(sourceRow) ? cloneJsonValue(sourceRow) : {};
    const rowElement = document.createElement('div');
    rowElement.className = 'form-grid intimacy-editor-partner';

    const nameLabel = makeLabel('对方名字');
    const nameInput = document.createElement('input');
    nameInput.type = 'text';
    nameInput.value = displayedText(base.name);
    nameLabel.append(nameInput);

    const countLabel = makeLabel('次数');
    const countInput = document.createElement('input');
    countInput.type = 'number';
    countInput.min = '0';
    countInput.step = '1';
    countInput.value = displayedCount(base.count);
    countLabel.append(countInput);

    const actions = document.createElement('div');
    actions.className = 'span-two inline-actions';
    const removeButton = document.createElement('button');
    removeButton.type = 'button';
    removeButton.textContent = '删除对象';
    removeButton.setAttribute('aria-label', '删除对象次数记录');
    const row = { rowElement, base, nameInput, countInput, sourceIndex };
    removeButton.addEventListener('click', () => {
      const index = rows.indexOf(row);
      if (index >= 0) rows.splice(index, 1);
      rowsContainer.removeChild(rowElement);
    });
    actions.append(removeButton);
    rowElement.append(nameLabel, countLabel, actions);
    rows.push(row);
    rowsContainer.append(rowElement);
    return row;
  };

  if (Array.isArray(initial.partnerCounts)) {
    initial.partnerCounts.forEach((row, index) => {
      if (isRecord(row)) addPartnerRow(row, index);
    });
  }

  const partnerActions = document.createElement('div');
  partnerActions.className = 'span-two inline-actions';
  const addButton = document.createElement('button');
  addButton.type = 'button';
  addButton.textContent = '添加对象';
  addButton.addEventListener('click', () => addPartnerRow());
  partnerActions.append(addButton);

  root.append(statusLabel, totalLabel, partnersHeading, rowsContainer, partnerActions);
  container.append(root);

  const snapshot = () => JSON.stringify({
    sexualStatus: statusInput.value,
    totalCount: totalInput.value,
    partnerCounts: rows.map((row) => ({
      base: row.base,
      name: row.nameInput.value,
      count: row.countInput.value,
      sourceIndex: row.sourceIndex
    }))
  });
  const initialSnapshot = snapshot();

  return {
    read() {
      if (initialError) throw initialError;
      if (snapshot() === initialSnapshot) return cloneJsonValue(initial);

      const readCountInput = (input, label) => {
        const raw = input.value.trim();
        if (!/^\d+$/u.test(raw)) throw new Error(`${label}必须是非负整数。`);
        const value = Number(raw);
        return requireCount(value, label);
      };
      const partnerCounts = rows.map((row, index) => {
        const name = requirePartnerName(row.nameInput.value);
        const count = readCountInput(row.countInput, `第 ${index + 1} 个对象次数`);
        const editRow = { ...cloneJsonValue(row.base), name, count };
        Object.defineProperty(editRow, preservedPartnerRow, { value: true });
        return editRow;
      });

      return mergeIntimacyEdit(initial, {
        sexualStatus: statusInput.value,
        totalCount: readCountInput(totalInput, '总次数'),
        partnerCounts
      });
    },
    changed() {
      return snapshot() !== initialSnapshot;
    }
  };
}
