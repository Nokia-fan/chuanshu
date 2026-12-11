import test from 'node:test';
import assert from 'node:assert/strict';
import { validateTurnElapsedMinutes, applyClothingLayerUpdate } from '../../shared/domain/story-turn-policy.mjs';
import { fieldProvenanceFor } from '../../server/services/story-service.mjs';
import { validateCharacterClothingPatch } from '../../shared/domain/character-state-schema.mjs';

test('validateTurnElapsedMinutes accepts 0 to 1440 and floors decimals', () => {
  assert.equal(validateTurnElapsedMinutes(0), 0);
  assert.equal(validateTurnElapsedMinutes(15), 15);
  assert.equal(validateTurnElapsedMinutes(15.8), 15);
  assert.equal(validateTurnElapsedMinutes(1440), 1440);
  assert.equal(validateTurnElapsedMinutes(1440.0), 1440);
});

test('validateTurnElapsedMinutes rejects negative, >1440, and non-numeric values', () => {
  assert.throws(() => validateTurnElapsedMinutes(-1), (err) => err.code === 'turn_time_invalid');
  assert.throws(() => validateTurnElapsedMinutes(1441), (err) => err.code === 'turn_time_invalid');
  assert.throws(() => validateTurnElapsedMinutes(Infinity), (err) => err.code === 'turn_time_invalid');
  assert.throws(() => validateTurnElapsedMinutes('15'), (err) => err.code === 'turn_time_invalid');
  assert.throws(() => validateTurnElapsedMinutes(null), (err) => err.code === 'turn_time_invalid');
});

test('applyClothingLayerUpdate updates only un-locked changed layers and preserves untouched layers', () => {
  const current = {
    underwear: '白色吊带',
    underpants: '平角短裤',
    top: '蓝白相间校服短袖',
    bottom: '深蓝色校服百褶短裙',
    outerwear: '无',
    socks: '白色中筒棉袜',
    shoes: '黑色小皮鞋',
    other: '红色发带'
  };

  const patch = {
    top: '白色长袖衬衫',
    socks: '黑色过膝袜'
  };

  // 假设 socks 被玩家锁定
  const locked = ['variable.clothing.socks'];

  const { updatedClothing, changedLayers } = applyClothingLayerUpdate(current, patch, locked);

  // top 应该改变
  assert.equal(updatedClothing.top, '白色长袖衬衫');
  // socks 被锁定，保持原有值
  assert.equal(updatedClothing.socks, '白色中筒棉袜');
  // 未提及的层保持不变
  assert.equal(updatedClothing.bottom, '深蓝色校服百褶短裙');
  assert.equal(updatedClothing.shoes, '黑色小皮鞋');
  assert.deepEqual(changedLayers, ['top']);
});

test('fieldProvenanceFor: rumu-runtime-v2 auto-fills clothing provenance without failing turn', () => {
  const change = {
    variable: {
      clothing: {
        top: '日常针织开衫'
      }
    }
  };
  const intent = {
    character_policy: 'rumu-runtime-v2',
    turn_id: 'turn-101',
    window_id: 'win-1'
  };

  const provenance = fieldProvenanceFor(change, intent);
  assert.ok(provenance['variable.clothing.top']);
  assert.equal(provenance['variable.clothing.top'].certainty, 'inferred');
  assert.equal(provenance['variable.clothing.top'].origin, 'turn');
  assert.deepEqual(provenance['variable.clothing.top'].evidence_refs, ['turn_event:turn-101']);
});

test('fieldProvenanceFor: rumu-runtime-v2 tolerates model wrong or missing quotes for clothing without error', () => {
  const change = {
    variable: {
      clothing: {
        bottom: '格纹裙'
      }
    },
    field_provenance: [
      {
        path: 'variable.clothing.bottom',
        source_quote: '这一句在原文和行动中完全不存在',
        certainty: 'explicit'
      }
    ]
  };
  const intent = {
    character_policy: 'rumu-runtime-v2',
    turn_id: 'turn-102',
    window_id: 'win-2',
    source_text: '正文不包含引句',
    action: '普通行动'
  };

  const provenance = fieldProvenanceFor(change, intent);
  assert.ok(provenance['variable.clothing.bottom']);
  assert.equal(provenance['variable.clothing.bottom'].certainty, 'inferred');
  assert.deepEqual(provenance['variable.clothing.bottom'].evidence_refs, ['turn_event:turn-102']);
});

test('fieldProvenanceFor: legacy source-bound mode still strictly enforces clothing provenance', () => {
  const changeNoProv = {
    variable: {
      clothing: { top: '长袍' }
    }
  };
  const intentLegacy = {
    character_policy: 'source_bound',
    turn_id: 'turn-103',
    window_id: 'win-3'
  };

  assert.throws(() => fieldProvenanceFor(changeNoProv, intentLegacy), (err) => err.code === 'clothing_provenance_required');

  const changeBadQuote = {
    variable: {
      clothing: { top: '长袍' }
    },
    field_provenance: [
      {
        path: 'variable.clothing.top',
        source_quote: '不存在的长袍'
      }
    ]
  };
  assert.throws(() => fieldProvenanceFor(changeBadQuote, intentLegacy), (err) => err.code === 'field_provenance_out_of_scope');
});

test('fieldProvenanceFor: a counter update without quotes has only inferred turn evidence', () => {
  const changeIntimacy = {
    variable: {
      intimacy: { totalCount: 1 }
    }
  };
  const intent = {
    character_policy: 'rumu-runtime-v2',
    turn_id: 'turn-104',
    window_id: 'win-4'
  };
  const provenance=fieldProvenanceFor(changeIntimacy,intent)['variable.intimacy'];
  assert.equal(provenance.certainty,'inferred');
  assert.deepEqual(provenance.evidence_refs,['turn_event:turn-104']);
});

test('validateCharacterClothingPatch rejects invalid layer names and non-string types', () => {
  assert.equal(validateCharacterClothingPatch({ invalid_layer: '衣服' }).valid, false);
  assert.equal(validateCharacterClothingPatch({ top: 12345 }).valid, false);
  assert.equal(validateCharacterClothingPatch({ top: '合法的衣服' }).valid, true);
});
