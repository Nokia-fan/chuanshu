import test from 'node:test';
import assert from 'node:assert/strict';
import { canonicalStoryLocation, characterLocation, synchronizeStoryLocations, locationLabel } from '../../shared/domain/story-location-state.mjs';
import { sameScene } from '../../shared/domain/world-runtime.mjs';

test('canonical locations resolve a registered path or ID to the same identity', () => {
  const registry = [{id:'class',path:['学校','教室'],sceneId:'class-scene',kind:'room'}];
  const byPath=canonicalStoryLocation({path:['学校','教室']},registry);
  const byId=canonicalStoryLocation({locationId:'class'},registry);
  assert.equal(byPath.locationId,'class');assert.deepEqual(byPath.path,byId.path);
  assert.equal(sameScene(byPath,byId,true,registry),true);
  assert.equal(locationLabel(byId),'学校 / 教室');
  assert.deepEqual(canonicalStoryLocation('学校 / 操场').path,['学校 / 操场']);
  assert.equal(sameScene({path:['学校','教室'],sceneId:'class-scene'},{path:['学校','教室']},true),true);
  assert.equal(sameScene({path:['学校','教室'],sceneId:'one'},{path:['学校','教室'],sceneId:'two'},true),false);
});

test('unique location aliases and scene IDs canonicalize while ambiguous aliases stay unresolved', () => {
  const registry = [
    { id: 'class', path: ['学校', '教室'], sceneId: 'class-scene', aliases: ['旧教室名', '重复别名'] },
    { id: 'annex-class', path: ['分校', '教室'], sceneId: 'annex-scene', aliases: ['重复别名'] },
  ];
  const byAlias = canonicalStoryLocation({ path: ['旧教室名'] }, registry);
  const byScene = canonicalStoryLocation({ sceneId: 'class-scene' }, registry);
  assert.equal(byAlias.locationId, 'class');
  assert.deepEqual(byAlias.path, ['学校', '教室']);
  assert.equal(byScene.locationId, 'class');
  assert.equal(sameScene(byAlias, { locationId: 'class' }, true, registry), true);

  const ambiguous = canonicalStoryLocation({ path: ['重复别名'] }, registry);
  assert.equal(ambiguous.locationId, undefined);
  assert.equal(sameScene(ambiguous, { locationId: 'class' }, true, registry), false);
});

test('one physical location synchronizes runtime card slots without moving unrelated people', () => {
  const world={character_policy:'rumu-runtime-v2',location:{path:['学校','教室']},player:{},characters:[
    {id:'a',location:{path:['学校','教室']},temporary:{location:'操场'}},
    {id:'b',temporary:{location:'住宅 / 客厅'}},
  ]};
  synchronizeStoryLocations(world);
  assert.deepEqual(world.player.location,world.location);
  assert.deepEqual(world.characters[0].temporary.location,world.characters[0].location);
  assert.equal(world.characters[0].sceneParticipation.mode,'local');
  assert.equal(world.characters[1].sceneParticipation.mode,'none');
  assert.deepEqual(characterLocation(world.characters[1]).path,['住宅 / 客厅']);
  world.location={path:['学校','操场']};synchronizeStoryLocations(world);
  assert.deepEqual(world.characters[0].location.path,['学校','教室']);
  assert.equal(world.characters[0].sceneParticipation.mode,'none');
});

test('binding adopts the character position and subsequent player movement updates the same instance', () => {
  const world={character_policy:'rumu-runtime-v2',location:{path:['学校']},player:{character_id:'a'},characters:[{id:'a',location:{path:['住宅','客厅']},temporary:{location:'旧位置'},present:false}]};
  synchronizeStoryLocations(world,{bindToCharacter:true});
  assert.deepEqual(world.location.path,['住宅','客厅']);assert.equal(world.characters[0].present,true);
  world.location={path:['住宅','门外']};synchronizeStoryLocations(world);
  assert.deepEqual(world.characters[0].location,world.location);
  assert.deepEqual(world.characters[0].temporary.location,world.player.location);
});
