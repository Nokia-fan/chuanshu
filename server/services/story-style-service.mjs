import { randomUUID } from 'node:crypto';
import { HttpError } from '../http/errors.mjs';

export const STYLE_KEY = 'story_text_styles_v1';
const preset = {
  id: 'close-detail',
  name: '近景白描',
  text: '沿用原文的人称、节奏和人物口吻。选一两个玩家能看见或听见的细节，把动作写具体。譬如信使攥着信封，拇指反复擦过封口的蜡印。让人物先回应眼前的问题，留给玩家决定下一步。'
};

function line(value, max, label) {
  if (typeof value !== 'string' || !value.trim() || value.length > max) {
    throw new HttpError(400, 'story_style_invalid', label + '不能为空，最多 ' + max + ' 字符。');
  }
  return value.trim();
}

export async function getStoryStyles(db, ownerId) {
  const row = await db.get('SELECT value_json,revision FROM preferences WHERE owner_id=? AND key=?', [ownerId, STYLE_KEY]);
  return row ? { revision: row.revision, items: JSON.parse(row.value_json) }
    : { revision: 0, items: [{ ...preset }] };
}

function conflict() {
  throw new HttpError(409, 'story_style_conflict', '文本提示词已在别处更新，请重新载入后再保存。');
}

export async function saveStoryStyle(db, ownerId, change) {
  const { revision, items } = await getStoryStyles(db, ownerId);
  if (change?.base_revision !== revision) conflict();
  const { op, id } = change;
  if (!['create', 'update', 'delete'].includes(op)) throw new HttpError(400, 'story_style_op_invalid', '请选择新建、修改或删除。');
  const index = items.findIndex(item => item.id === id);
  if (op !== 'create' && index < 0) throw new HttpError(404, 'story_style_missing', '该文本提示词已不存在。');
  let changedId = id;
  if (op === 'delete') items.splice(index, 1);
  else {
    const name = line(change.name, 60, '名称');
    const text = line(change.text, 12000, '文本提示词');
    if (items.some(item => item.name === name && (op === 'create' || item.id !== id))) {
      throw new HttpError(400, 'story_style_duplicate', '已有同名提示词，请换一个名称。');
    }
    if (op === 'create') {
      changedId = randomUUID();
      items.push({ id: changedId, name, text });
    } else items[index] = { id, name, text };
  }
  const result = await db.run(`INSERT INTO preferences(owner_id,key,value_json,revision,updated_at)
    VALUES(?,?,?,1,?) ON CONFLICT(owner_id,key) DO UPDATE SET
    value_json=excluded.value_json,revision=preferences.revision+1,updated_at=excluded.updated_at
    WHERE preferences.revision=?`, [ownerId, STYLE_KEY, JSON.stringify(items), new Date().toISOString(), revision]);
  if (!result.changes) conflict();
  return { revision: revision + 1, items, changed_id: changedId };
}

// Keep a reference for linked saves. A deleted reference stops contributing on the next turn.
export async function normalizeStoryStyle(db, ownerId, value) {
  if (value === null) return null;
  if (value?.mode === 'custom') return { mode: 'custom', text: line(value.text, 12000, '本档提示词') };
  if (value?.mode !== 'library' || typeof value.id !== 'string') {
    throw new HttpError(400, 'story_style_invalid', '请选择库中的文本提示词，或仅为本档编写。');
  }
  const { items } = await getStoryStyles(db, ownerId);
  if (!items.some(item => item.id === value.id)) throw new HttpError(404, 'story_style_missing', '该文本提示词已不存在，请重新选择。');
  return { mode: 'library', id: value.id };
}

export async function freezeStoryStyle(db, ownerId, value) {
  if (value?.mode === 'custom') return typeof value.text === 'string' ? value.text : '';
  if (value?.mode !== 'library') return '';
  const { items } = await getStoryStyles(db, ownerId);
  return items.find(item => item.id === value.id)?.text || '';
}
