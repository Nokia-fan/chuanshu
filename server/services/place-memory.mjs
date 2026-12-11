import { HttpError } from '../http/errors.mjs';
import { assertLocationLocksPreserved } from './location-registry-authoring.mjs';
import { randomUUID, createHash } from 'node:crypto';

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
    description: row.manualDescription ? row.description : brief(description) || brief(anchor?.description) || row.description || brief(fallback) || '' });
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

function editRememberedPlace(world, memory, patch, synchronize) {
  const registry = world.locationRegistry || [];
  const entries = memory.entries;
  const item = patch.id ? entries.find(row => row.id === patch.id) : null;
  if (patch.op !== 'create' && !item) throw new HttpError(409,'place_missing','地点已过期，请重新打开列表。');
  if (patch.op === 'delete') {
    if (key(item.path) === key(world.location?.path)) throw new HttpError(409,'current_place','请在离开当前地点后再删除。');
    entries.splice(entries.indexOf(item),1);
    return;
  }
  if (!['create','update'].includes(patch.op)) throw new HttpError(400,'place_op','未知的地点操作。');
  const name = typeof patch.name === 'string' ? patch.name.trim() : '';
  const description = typeof patch.description === 'string' ? patch.description.trim() : item?.description || '';
  if (!name || Array.from(name).length > 100 || Array.from(description).length > 4000)
    throw new HttpError(400,'place_name','请填写地点名称，名称最多 100 字，描述最多 4000 字。');
  const parent = item ? item.path.slice(0,-1) : patch.parent || [];
  if (!Array.isArray(parent) || parent.length > 15 || parent.some(value=>typeof value!=='string'||!value.trim()||value.length>100))
    throw new HttpError(400,'place_parent','请检查上级地点名称。');
  const path = [...parent.map(value=>value.trim()), name];
  const anchor = registry.find(row=>key(row.path)===key(item?.path || path) || (item?.locationId && row.id===item.locationId));
  if (entries.some(row=>row!==item && key(row.path)===key(path)) || registry.some(row=>row!==anchor && key(row.path)===key(path)))
    throw new HttpError(409,'duplicate_place','该路径下已有同名地点，请直接编辑。');
  if (item && key(item.path)!==key(path)) {
    const oldPath = item.path;
    const rename = value => oldPath.every((part,i)=>part===value?.[i]) ? [...path,...value.slice(oldPath.length)] : value;
    const nextRegistry = registry.map(row=>{
      const renamed = rename(row.path);
      return renamed===row.path ? row : {...row,path:renamed,rawPath:renamed,...(row===anchor?{name}:{})};
    });
    assertLocationLocksPreserved(registry,nextRegistry);
    const previous = [...registry], next = [...nextRegistry];
    for (const row of entries) {
      const renamed = rename(row.path);
      if (renamed===row.path) continue;
      if (!registry.some(place=>key(place.path)===key(row.path))) {
        previous.push({id:'place-'+row.id,path:row.path});
        next.push({id:'place-'+row.id,path:renamed});
      }
      row.path = renamed;
    }
    if (new Set(entries.map(row=>key(row.path))).size !== entries.length ||
        new Set(nextRegistry.map(row=>key(row.path))).size !== nextRegistry.length)
      throw new HttpError(409,'duplicate_place','重命名会产生同名的下级地点。');
    synchronize(world,previous,next);
    world.locationRegistry = nextRegistry;
  }
  if (anchor && anchor.description !== description && (anchor.locked || anchor.lockedFields?.includes('description')))
    throw new HttpError(409,'location_field_locked','地点说明已锁定。');
  if (anchor && !memory.autoIds.includes(anchor.id)) {
    const stored = world.locationRegistry.find(row=>row.id===anchor.id);
    stored.description = description;
  }
  const target = item || {id:randomUUID(),path,locationId:anchor?.id || '',lastVisitedTurn:0,favorite:true};
  Object.assign(target,{description,manualDescription:true,awayTurns:0});
  if (typeof patch.favorite==='boolean') target.favorite=patch.favorite;
  if (!item) entries.push(target);
}

export function rememberPlaces(world, { previous, advance = false, output, patch = {}, references, synchronize } = {}) {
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
  if (patch.op) {
    editRememberedPlace(world,memory,patch,synchronize);
    prune(world,memory,references);
    return true;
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
    else result.push(row?.manualDescription || (row?.description && !anchor.description) ? {...anchor, description:row.description} : anchor);
    visits.delete(anchor.id);
  }
  for (const row of entries) if (!row.locationId || visits.has(row.locationId))
    result.push({path:row.path, description:row.description});
  return result;
}
