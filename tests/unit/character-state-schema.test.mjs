import test from 'node:test';
import assert from 'node:assert/strict';
import {
  CHARACTER_STATE_FIELDS,
  CHARACTER_CLOTHING_LAYERS,
  CHARACTER_CLOTHING_LAYER_LABELS,
  MAX_CHARACTER_CLOTHING_LAYER_CODEPOINTS,
  CHARACTER_STATE_ARRAY_PATHS,
  CHARACTER_INFERENCE_ALLOWED_PATHS,
  isControlledCharacterStatePath,
  isCharacterStateArrayPath,
  isCharacterInferenceAllowedPath,
  inspectCharacterClothing,
  validateCharacterClothingPatch
} from '../../shared/domain/character-state-schema.mjs';

test('declares the grouped state fields and the eight named clothing layers', () => {
  assert.ok(CHARACTER_STATE_FIELDS.fixed.includes('name'));
  assert.ok(CHARACTER_STATE_FIELDS.temporary.includes('behavior'));
  assert.ok(CHARACTER_STATE_FIELDS.variable.includes('development'));
  assert.deepEqual(CHARACTER_CLOTHING_LAYERS, [
    'underwear', 'underpants', 'top', 'bottom', 'outerwear', 'socks', 'shoes', 'other'
  ]);
  assert.equal(CHARACTER_CLOTHING_LAYER_LABELS.outerwear, '外套');
  assert.equal(MAX_CHARACTER_CLOTHING_LAYER_CODEPOINTS, 400);
});

test('only declared fields, nested leaves, and clothing layers are controlled paths', () => {
  assert.equal(isControlledCharacterStatePath('fixed.name'), true);
  assert.equal(isControlledCharacterStatePath('temporary.pose.upper'), true);
  assert.equal(isControlledCharacterStatePath('variable.relationship.trust'), true);
  assert.equal(isControlledCharacterStatePath('variable.clothing.top'), true);
  assert.equal(isControlledCharacterStatePath('variable.clothing.customLayer'), false);
  assert.equal(isControlledCharacterStatePath('variable.memories.0.text'), false);
  assert.equal(isControlledCharacterStatePath('variable.unknown'), false);
  assert.equal(isControlledCharacterStatePath('fixed.name.extra'), false);
  assert.equal(isControlledCharacterStatePath(['fixed', 'name']), false);
});

test('tracks only declared arrays and allows inference on a bounded set of neutral fields', () => {
  for (const path of ['variable.memories', 'temporary.effects', 'variable.effects', 'variable.development']) {
    assert.ok(CHARACTER_STATE_ARRAY_PATHS.includes(path));
    assert.equal(isCharacterStateArrayPath(path), true);
  }
  assert.equal(isCharacterStateArrayPath('variable.clothing'), false);
  assert.equal(isCharacterStateArrayPath('variable.memories.0'), false);

  assert.ok(CHARACTER_INFERENCE_ALLOWED_PATHS.includes('fixed.appearance'));
  assert.equal(isCharacterInferenceAllowedPath('fixed.age'), true);
  assert.equal(isCharacterInferenceAllowedPath('temporary.pose.upper'), true);
  assert.equal(isCharacterInferenceAllowedPath('variable.clothing.top'), true);
  assert.equal(isCharacterInferenceAllowedPath('variable.clothing.customLayer'), false);
  assert.equal(isCharacterInferenceAllowedPath('variable.clothing'), false);
  assert.equal(isCharacterInferenceAllowedPath('fixed.personalityKeywords'), false);
  assert.equal(isCharacterInferenceAllowedPath('temporary.holdingItem'), false);
});

test('keeps legacy clothing prose intact and does not split it into guessed layers', () => {
  const legacy = '外套/衬衫，长裤';
  const result = inspectCharacterClothing(legacy);

  assert.equal(result.valid, true);
  assert.equal(result.format, 'legacy');
  assert.equal(result.read_only, true);
  assert.equal(result.legacy_text, legacy);
  assert.deepEqual(result.layers, Object.fromEntries(CHARACTER_CLOTHING_LAYERS.map((layer) => [layer, ''])));
  assert.deepEqual(inspectCharacterClothing(undefined).layers, result.layers);
});

test('normalizes valid clothing objects and preserves unknown extensions', () => {
  const input = { top: '衬衫', outerwear: null, customLayer: { note: 'keep' } };
  const result = inspectCharacterClothing(input);

  assert.equal(result.valid, true);
  assert.equal(result.format, 'layered');
  assert.equal(result.layers.top, '衬衫');
  assert.equal(result.layers.outerwear, '');
  assert.equal(result.layers.bottom, '');
  assert.deepEqual(result.layers.customLayer, { note: 'keep' });
  assert.deepEqual(input, { top: '衬衫', outerwear: null, customLayer: { note: 'keep' } });
});

test('marks arrays, invalid layer values, and overlong values as invalid without stringifying objects', () => {
  assert.equal(inspectCharacterClothing([]).format, 'invalid');
  assert.equal(inspectCharacterClothing([]).errors[0].code, 'clothing_array_invalid');
  const invalidLayer = inspectCharacterClothing({ top: { description: 'object' } });
  assert.equal(invalidLayer.valid, false);
  assert.equal(invalidLayer.errors[0].code, 'clothing_layer_invalid');
  assert.notEqual(String(invalidLayer.layers), '[object Object]');

  const tooLong = inspectCharacterClothing({ shoes: '😀'.repeat(401) });
  assert.equal(tooLong.valid, false);
  assert.equal(tooLong.errors[0].code, 'clothing_layer_too_long');
});

test('validates partial layer patches by Unicode code point and distinguishes null from omission', () => {
  const exactlyAtLimit = validateCharacterClothingPatch({ top: '😀'.repeat(400), outerwear: null });
  assert.equal(exactlyAtLimit.valid, true);
  assert.equal(exactlyAtLimit.patch.top, '😀'.repeat(400));
  assert.equal(exactlyAtLimit.patch.outerwear, '');
  assert.equal(Object.hasOwn(exactlyAtLimit.patch, 'shoes'), false);

  const tooLong = validateCharacterClothingPatch({ top: '😀'.repeat(401) });
  assert.equal(tooLong.valid, false);
  assert.equal(tooLong.patch, null);
  assert.equal(tooLong.errors[0].code, 'clothing_layer_too_long');
  assert.equal(validateCharacterClothingPatch({ madeUp: 'x' }).errors[0].code, 'clothing_layer_unknown');
  assert.equal(validateCharacterClothingPatch({ top: {} }).errors[0].code, 'clothing_layer_invalid');
  assert.equal(validateCharacterClothingPatch([]).errors[0].code, 'clothing_patch_invalid');
});
