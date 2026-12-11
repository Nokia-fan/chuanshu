import { createHash } from 'node:crypto';

const key = path => JSON.stringify(path || []);
const brief = text => typeof text === 'string' ? Array.from(text.replace(/\s+/g, ' ').trim()).slice(0, 120).join('') : '';
const ttl = n => Number.isInteger(n) && n >= 1 && n <= 999 ? n : 10;
const pathId = path => createHash('sha256').update(key(path)).digest('hex').slice(0, 24);

function visit(memory, location, turn, registry, description, fallback) {
  const path = location?.path;
  if (!Array.isArray(path) || !path.length) return;
  const anchor = registry.find(row => row.id === location.locationId || key(row.path) === key(path));
  let row = memory.entries.find(item => (anchor && item.locationId === anchor.id) || key(item.path) === key(path));
  if (!row) {
    row = { id: pathId(path), favorite: false };
    memory.entries.push(row);
  }
  Object.assign(row, { path: [...path], locationId: anchor?.id || '', awayTurns: 0, lastVisitedTurn: turn,
    description: brief(description) || brief(anchor?.description) || row.description || brief(fallback) || '' });
  return row;
}

// Only release anchors created by this feature. A manual edit or a live reference takes precedence.
function prune(world, memory, references) {
  const registry = world.locationRegistry || [];
  const auto = new Set(memory.autoIds);
  const keep = new Set(memory.entries.map(item => item.locationId));
  for (const row of [...registry].reverse()) {
    if (!auto.has(row.id) || keep.has(row.id) || row.source !== 'story' || row.detailStatus !== 'needs_review'
      || row.locked || row.lockedFields?.length || row.description || row.revision > 1 || row.residentCharacterIds?.length) continue;
    if (!references || references(world, row, registry).length) continue;
    registry.splice(registry.indexOf(row), 1);
    auto.delete(row.id);
  }
  memory.autoIds = registry.filter(row => auto.has(row.id) && row.source === 'story' && row.detailStatus === 'needs_review'
    && !row.locked && !row.lockedFields?.length && !row.description && !(row.revision > 1)).map(row => row.id);
}

export function rememberPlaces(world, { previous, advance = false, output, patch = {}, references } = {}) {
  const prior = world.placeMemory || {};
  const memory = world.placeMemory = {
    enabled: typeof patch.enabled === 'boolean' ? patch.enabled : prior.enabled !== false,
    retentionTurns: ttl(patch.retentionTurns ?? prior.retentionTurns),
    entries: Array.isArray(prior.entries) ? prior.entries : [],
    autoIds: Array.isArray(prior.autoIds) ? prior.autoIds : [],
  };
  const registry = world.locationRegistry || [];
  if (advance && previous) {
    const known = new Set((previous.locationRegistry || []).map(row => row.id));
    for (const row of registry) if (row.source === 'story' && !known.has(row.id)) memory.autoIds.push(row.id);
  }
  if (!memory.enabled) return true;
  if (previous && !previous.placeMemory && previous.location_initialized !== false)
    visit(memory, previous.location, previous.turn || 0, registry);
  for (const item of memory.entries) {
    const anchor = item.locationId && registry.find(row => row.id === item.locationId);
    if (anchor?.path?.length) item.path = [...anchor.path];
  }
  const moved = !previous || key(previous.location?.path) !== key(world.location?.path);
  const proposed = output?.world?.location;
  const description = proposed && Array.isArray(proposed.path) && key(proposed.path) !== key(world.location?.path)
    ? '' : brief(proposed?.description) || brief(output?.world?.locationDescription);
  const arrival = brief(output?.narrative).split(/(?<=[。！？])/u)[0];
  const current = world.location_initialized !== false && visit(memory, world.location, world.turn || 0, registry,
    description, moved && arrival ? '到达时 · ' + arrival : '');
  if (typeof patch.favorite === 'boolean') {
    const item = patch.id ? memory.entries.find(row => row.id === patch.id) : current;
    if (!item) return false;
    item.favorite = patch.favorite;
    item.awayTurns = 0;
  }
  if (advance) for (const item of memory.entries) {
    if (item !== current && !item.favorite) item.awayTurns = (item.awayTurns || 0) + 1;
  }
  memory.entries = memory.entries.filter(row => row.favorite || row === current || row.awayTurns < memory.retentionTurns);
  prune(world, memory, references);
  return true;
}

export function placeContext(world) {
  const memory = world.placeMemory;
  const auto = new Set(memory?.autoIds || []);
  const entries = memory?.enabled === false ? [] : memory?.entries || [];
  const visits = new Map(entries.filter(row => row.locationId).map(row => [row.locationId, row]));
  const result = [];
  for (const anchor of world.locationRegistry || []) {
    const row = visits.get(anchor.id);
    if (auto.has(anchor.id) && !row) continue;
    if (auto.has(anchor.id)) result.push({id:anchor.id, path:row.path, description:row.description});
    else result.push(row?.description && !anchor.description ? {...anchor, description:row.description} : anchor);
    visits.delete(anchor.id);
  }
  for (const row of entries) if (!row.locationId || visits.has(row.locationId))
    result.push({path:row.path, description:row.description});
  return result;
}
