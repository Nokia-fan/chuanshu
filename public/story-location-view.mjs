import { characterLocation, canonicalStoryLocation, locationLabel } from './domain/story-location-state.mjs';
import { getCalendarInfo, sameScene } from './domain/world-runtime.mjs';
import { snapshotStoryTime } from './domain/story-time.mjs';

const instances = new WeakMap();

function makeElement(document, tagName, className = '', text) {
  const element = document.createElement(tagName);
  if (className) element.className = className;
  if (text !== undefined) element.textContent = text;
  return element;
}

function formatStoryTime(value, calendar) {
  const info = calendar?.enabled === false ? { valid: false } : getCalendarInfo(value, calendar);
  if (info.valid) {
    const parts = [`${info.year}年${info.month}月${info.date}日`, info.dayName];
    if (info.clock) parts.push(info.clock);
    parts.push(info.slotName);
    if (info.holidayName) parts.push(`(${info.holidayName})`);
    return parts.join(' · ');
  }

  const text = typeof value === 'string' ? value.trim() : '';
  if (!text) return '';

  const iso = text.match(/^(\d{4})-(\d{1,2})-(\d{1,2})(?:[T ](\d{1,2}):(\d{2})(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?$/iu);
  if (iso) {
    const [, year, month, day, hour, minute] = iso;
    const date = `${year}-${month.padStart(2, '0')}-${day.padStart(2, '0')}`;
    if (Number(month) < 1 || Number(month) > 12 || Number(day) < 1 || Number(day) > 31) return text;
    if (hour === undefined) return date;
    if (Number(hour) > 23 || Number(minute) > 59) return text;
    return `${date} ${hour.padStart(2, '0')}:${minute}`;
  }

  const chinese = text.match(/^(\d{4})年(\d{1,2})月(\d{1,2})日(?:\s*(\d{1,2}):(\d{2}))?$/u);
  if (chinese) {
    const [, year, rawMonth, rawDay, hour, minute] = chinese;
    const month = Number(rawMonth);
    const day = Number(rawDay);
    if (month < 1 || month > 12 || day < 1 || day > 31) return text;
    const date = `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
    if (hour === undefined) return date;
    if (Number(hour) > 23 || Number(minute) > 59) return text;
    return `${date} ${String(Number(hour)).padStart(2, '0')}:${minute}`;
  }

  return text;
}

function isActive(character) {
  const temporaryStatus = String(character?.temporaryNpc?.status || 'active');
  return character?.enabled !== false && character?.present !== false && !['dismissed', 'expired'].includes(temporaryStatus);
}

function sameSceneCount(world, registry) {
  const characters = Array.isArray(world.characters) ? world.characters : [];
  return characters.filter((character) => {
    if (!isActive(character)) return false;
    const location = characterLocation(character, registry);
    return sameScene(location, world.location, world.useSceneIds !== false, registry);
  }).length;
}

function removePriorInstance(container, document) {
  const previous = instances.get(container);
  previous?.root?.remove();
  if (previous?.dialog?.open) previous.dialog.close();
  previous?.dialog?.remove();

  for (const child of [...container.children]) {
    if (child.classList.contains('story-location-bar')) child.remove();
  }
  for (const dialog of document.querySelectorAll('dialog.story-location-dialog')) {
    if (dialog.open) dialog.close();
    dialog.remove();
  }
  instances.delete(container);
}

export function renderStoryLocationBar(container, { world = {} } = {}) {
  const document = container?.ownerDocument;
  if (!document || typeof container.append !== 'function') throw new Error('位置栏需要有效的页面容器。');
  if (!world || typeof world !== 'object') world = {};
  removePriorInstance(container, document);

  const registry = Array.isArray(world.locationRegistry) ? world.locationRegistry : [];
  const time = snapshotStoryTime(world);
  const date = time.label.match(/^(\d{4})年(\d{1,2})月(\d{1,2})日/u)
    || time.time.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/u);
  const clock = time.label.match(/(?:^|\D)(\d{1,2}:\d{2})(?!\d)/u)?.[1];
  const compactTime = date ? [`${date[1]}/${Number(date[2])}/${Number(date[3])}`, clock].filter(Boolean).join(' ') : time.label;
  const count = sameSceneCount(world, registry);
  const root = makeElement(document, 'div', 'story-location-bar');
  root.setAttribute('aria-label', '故事时间与当前位置');

  const timeBlock = makeElement(document, 'div', 'story-location-time-block');
  timeBlock.title = time.label;
  timeBlock.setAttribute('aria-label', `故事时间：${time.label}`);
  timeBlock.append(
    makeElement(document, 'span', 'story-location-caption', '故事时间'),
    makeElement(document, 'strong', 'story-location-time-value', time.label),
    makeElement(document, 'strong', 'story-location-time-compact', compactTime)
  );

  const canonical = canonicalStoryLocation(world.location, registry);
  const placeBlock = makeElement(document, 'div', 'story-location-place-block');
  const placeCaption = makeElement(document, 'span', 'story-location-caption', '当前地点');
  const placeCurrent = makeElement(document, 'strong', 'story-location-current');
  if (canonical.path && canonical.path.length > 0) {
    canonical.path.forEach((segment, idx) => {
      if (idx > 0) {
        placeCurrent.append(makeElement(document, 'span', 'story-location-sep', ' 〉 '));
      }
      placeCurrent.append(makeElement(document, 'span', 'story-location-crumb', segment));
    });
  } else {
    placeCurrent.textContent = locationLabel(world.location, registry);
  }
  placeBlock.append(placeCaption, placeCurrent);

  const countBlock = makeElement(document, 'div', 'story-location-count-block');
  countBlock.append(
    makeElement(document, 'span', 'story-location-caption', '同场角色'),
    makeElement(document, 'span', 'story-location-count-pill', `${count} 人在场`)
  );

  root.append(timeBlock, placeBlock, countBlock);
  container.append(root);
  instances.set(container, { root });
  return root;
}
