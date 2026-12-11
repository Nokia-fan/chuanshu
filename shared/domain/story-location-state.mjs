import { normalizeLocation, resolveRegisteredLocation, sameScene } from './world-runtime.mjs';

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
