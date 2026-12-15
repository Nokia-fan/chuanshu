import { normalizeLocation, normalizeLocationRegistry, resolveRegisteredLocation, sameScene } from './world-runtime.mjs';

function inputLocation(value) {
  if (typeof value === 'string' || Array.isArray(value)) return {path:value};
  return value && typeof value === 'object' ? value : {};
}

export function canonicalStoryLocation(value, registry = []) {
  const location = normalizeLocation(inputLocation(value));
  const resolved = resolveRegisteredLocation(location, registry);
  const entry = resolved.known ? registry.find((item) => String(item.id || item.locationId) === resolved.id) : null;
  if (!entry) return location;
  const merged = { ...location, ...entry, locationId: entry.id || entry.locationId, path: entry.path };
  delete merged.id;
  return normalizeLocation(merged);
}

export function characterLocation(character, registry = []) {
  const root = canonicalStoryLocation(character?.location, registry);
  if (root.path.length || root.locationId || root.sceneId) return root;
  return canonicalStoryLocation(character?.temporary?.location, registry);
}

export function placeNewRosterCharacter(world, character) {
  const registry = world.locationRegistry || [];
  const own = characterLocation(character, registry);
  const home = canonicalStoryLocation(character.variable?.residentLocation, registry);
  let location = [own, home].find(place => place.path.length || place.locationId || place.sceneId);
  if (!location) {
    const name = String(character.fixed?.name || character.name || '角色').slice(0, 80);
    const occupied = new Set([world.location, ...registry, ...(world.characters || []).map(item => characterLocation(item, registry))]
      .map(place => canonicalStoryLocation(place, registry)).filter(place => place.path.length === 1).map(place => place.path[0]));
    const label = `${name}所在处`;
    let place = label;
    for (let suffix = 2; occupied.has(place); suffix += 1) place = `${label} ${suffix}`;
    const path = [place];
    if (registry.length) {
      const [entry] = normalizeLocationRegistry([{id:`roster_${character.id}`, name:place, path, source:'story'}]);
      registry.push(entry);
    }
    location = canonicalStoryLocation({path}, registry);
  }
  character.location = structuredClone(location);
  character.temporary ||= {};
  character.temporary.location = structuredClone(location);
  character.sceneParticipation = {
    mode: character.present !== false && sameScene(location, world.location, world.useSceneIds !== false, registry) ? 'local' : 'none'
  };
}

export function locationLabel(value, registry = [], separator = ' / ') {
  const location = canonicalStoryLocation(value, registry);
  return location.path.join(separator) || String(location.label || location.name || location.locationId || location.sceneId || '尚未定位');
}

export function locationBreadcrumb(value, registry = []) {
  return locationLabel(value, registry, ' 〉 ');
}


/** Mutates the next world snapshot only; callers commit it through their usual CAS. */
export function synchronizeStoryLocations(world, { bindToCharacter = false } = {}) {
  const registry = Array.isArray(world.locationRegistry) ? world.locationRegistry : [];
  world.location = canonicalStoryLocation(world.location, registry);
  world.player ||= {};
  const bound = (world.characters || []).find((item) => String(item.id) === String(world.player.character_id || ''));
  if (bound && bindToCharacter) {
    const location = characterLocation(bound, registry);
    if (location.path.length || location.locationId) world.location = location;
  }
  world.player.location = structuredClone(world.location);
  for (const character of world.characters || []) {
    const location = character === bound ? world.location : characterLocation(character, registry);
    if (!location.path.length && !location.locationId && !location.sceneId) continue;
    character.location = structuredClone(location);
    character.temporary ||= {};
    character.temporary.location = structuredClone(location);
    if (character === bound) character.present = true;
    if (world.character_policy === 'rumu-runtime-v2') character.sceneParticipation = {
      mode: character.present !== false && sameScene(location, world.location, world.useSceneIds !== false, registry) ? 'local' : 'none'
    };
  }
  return world;
}
