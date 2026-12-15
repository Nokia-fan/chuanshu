import { createHash } from 'node:crypto';
import { canonicalStoryLocation, characterLocation } from '../../shared/domain/story-location-state.mjs';

// Take the paths from this story head once. No character, history, registry or
// location descriptions are part of the new-card prompt.
export function generationLocations(world, requestId) {
  const registry = Array.isArray(world.locationRegistry) ? world.locationRegistry : [];
  const player = canonicalStoryLocation(world.location, registry).path;
  const seen = new Set([JSON.stringify(player)]);
  const pool = [];
  for (const c of world.characters || []) {
    if (!c || c.present === false || (c.id && c.id === world.player?.character_id)) continue;
    if (c.temporaryNpc?.status && c.temporaryNpc.status !== 'active') continue;
    const path = characterLocation(c, registry).path;
    if (!path.length || (path.length === 1 && /所在处(?: \d+)?$/u.test(path[0]))) continue;
    const key = JSON.stringify(path);
    if (seen.has(key)) continue;
    seen.add(key);
    // A fresh request samples distinct places, not people. Duplicating a
    // character at a busy place does not increase that place's weight.
    const rank = createHash('sha256').update(requestId).update('\0').update(key).digest('hex');
    pool.push({path, rank});
  }
  const occupied = [];
  let remaining = 480;
  for (const {path} of pool.sort((a,b)=>a.rank < b.rank ? -1 : a.rank > b.rank ? 1 : 0)) {
    const size = Array.from(path.join('/')).length;
    if (size > remaining) continue; // Never cut a path in half.
    occupied.push(path);
    remaining -= size;
    if (occupied.length === 4) break;
  }
  if (!player.length && !occupied.length) return null;
  return {
    ...(player.length ? {player_path: player} : {}),
    ...(occupied.length ? {occupied_paths: occupied} : {})
  };
}

export function locationFields(reference, currentLocation) {
  if (!reference) return {};
  const {player_path, occupied_paths} = reference;
  const alreadyPresent = currentLocation && JSON.stringify(currentLocation.path) === JSON.stringify(player_path);
  return {location_reference:{
    ...(player_path && !alreadyPresent ? {player_path} : {}),
    ...(occupied_paths ? {occupied_paths} : {}),
    guide: '本档玩家和其他角色的当前路径仅供对齐地名。同一地点沿用完整层级，同名异地勿混。按用户要求和原文定位置，不默认同场，不把当前位置当常住地。'
  }};
}
