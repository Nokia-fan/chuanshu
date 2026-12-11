import test from 'node:test';
import assert from 'node:assert/strict';
import { selectCharacterContext } from '../../shared/domain/character-context-policy.mjs';

function character(id, overrides = {}) {
  return { id, present: true, fixed: { name: id }, ...overrides };
}

test('same-scene enabled characters are full without depending on source timing', () => {
  const result = selectCharacterContext({
    location: { path: ['主城', '茶馆'] },
    characters: [
      character('top-location', { location: { path: ['主城', '茶馆'] } }),
      character('temporary-location', { temporary: { location: { path: ['主城', '茶馆'] } } }),
      character('disabled-local', { present: false, location: { path: ['主城', '茶馆'] } }),
    ],
  }, { sourceText: '与这几名角色无关的原文。' });

  assert.deepEqual(result, {
    fullIds: ['top-location', 'temporary-location'],
    silhouetteIds: [],
    omittedIds: ['disabled-local'],
    matchedIds: [],
  });
});

test('a missing world location never makes a character local through sameScene', () => {
  const result = selectCharacterContext({
    location: null,
    characters: [character('unknown-place', { location: null, temporary: { location: null } })],
  });

  assert.deepEqual(result, {
    fullIds: [], silhouetteIds: [], omittedIds: ['unknown-place'], matchedIds: [],
  });
});

test('configured patterns match action, source text, and recent text for remote characters', () => {
  const result = selectCharacterContext({
    location: { path: ['主城', '茶馆'] },
    characters: [
      character('action-hit', { location: { path: ['城外'] }, extra: { chuanshu: { context_patterns: ['红伞'] } } }),
      character('source-hit', { location: { path: ['城外'] }, extra: { chuanshu: { context_patterns: ['旧信'] } } }),
      character('recent-hit', { location: { path: ['城外'] }, extra: { chuanshu: { context_patterns: ['白鹭'] } } }),
    ],
  }, { action: '寻找红伞', sourceText: '桌上放着旧信。', recentText: '提到白鹭渡口。' });

  assert.deepEqual(result, {
    fullIds: ['action-hit', 'source-hit', 'recent-hit'],
    silhouetteIds: [],
    omittedIds: [],
    matchedIds: ['action-hit', 'source-hit', 'recent-hit'],
  });
});

test('followed remote characters use silhouettes unless a pattern promotes them to full', () => {
  const result = selectCharacterContext({
    location: { path: ['主城', '茶馆'] },
    characters: [
      character('followed', { location: { path: ['城外'] }, extra: { chuanshu: { followed: true } } }),
      character('promoted', { location: { path: ['城外'] }, extra: { chuanshu: { followed: true, context_patterns: ['渡口'] } } }),
      character('remote', { location: { path: ['城外'] } }),
    ],
  }, { sourceText: '渡口传来消息。' });

  assert.deepEqual(result, {
    fullIds: ['promoted'],
    silhouetteIds: ['followed'],
    omittedIds: ['remote'],
    matchedIds: ['promoted'],
  });
});

test('names are regex matched in context to ensure mentioned characters are included', () => {
  const result = selectCharacterContext({
    location: { path: ['茶馆'] },
    characters: [character('remote-name', {
      fixed: { name: '林遥' }, location: { path: ['城外'] },
    })],
  }, { action: '寻找林遥', sourceText: '林遥在城外。' });

  assert.deepEqual(result, {
    fullIds: ['remote-name'], silhouetteIds: [], omittedIds: [], matchedIds: ['remote-name'],
  });
});

test('invalid, nested-quantifier, and backreference patterns are ignored', () => {
  const result = selectCharacterContext({
    location: { path: ['茶馆'] },
    characters: [character('unsafe-patterns', {
      location: { path: ['城外'] },
      extra: { chuanshu: { context_patterns: ['[', '(a+)+$', '(a)\\1'] } },
    })],
  }, { sourceText: 'aaaaa' });

  assert.deepEqual(result, {
    fullIds: [], silhouetteIds: [], omittedIds: ['unsafe-patterns'], matchedIds: [],
  });
});

test('pattern count, pattern length, and searchable input are capped', () => {
  const result = selectCharacterContext({
    location: { path: ['茶馆'] },
    characters: [character('bounded-patterns', {
      location: { path: ['城外'] },
      extra: { chuanshu: { context_patterns: [
        'missing-1', 'missing-2', 'missing-3', 'missing-4', 'missing-5', 'missing-6', 'missing-7', 'missing-8', 'needle',
      ] } },
    }), character('long-pattern', {
      location: { path: ['城外'] },
      extra: { chuanshu: { context_patterns: ['x'.repeat(121)] } },
    }), character('truncated-input', {
      location: { path: ['城外'] },
      extra: { chuanshu: { context_patterns: ['needle'] } },
    })],
  }, { action: '甲'.repeat(12000), sourceText: 'needle', recentText: 'x'.repeat(121) });

  assert.deepEqual(result, {
    fullIds: [], silhouetteIds: [],
    omittedIds: ['bounded-patterns', 'long-pattern', 'truncated-input'], matchedIds: [],
  });
});

test('the bound player remains full even when disabled and has no current location', () => {
  const result = selectCharacterContext({
    player: { character_id: 'player-character' },
    location: null,
    characters: [
      character('player-character', { present: false }),
      character('disabled', { present: false, extra: { chuanshu: { followed: true, context_patterns: ['提及'] } } }),
    ],
  }, { sourceText: '提及这个角色。' });

  assert.deepEqual(result, {
    fullIds: ['player-character'], silhouetteIds: [], omittedIds: ['disabled'], matchedIds: ['disabled'],
  });
});

test('selection leaves the input world untouched', () => {
  const world = {
    player: { character_id: 'local' }, location: { path: ['茶馆'] },
    characters: [
      character('local', { location: { path: ['茶馆'] } }),
      character('remote', { location: { path: ['城外'] }, extra: { chuanshu: { followed: true, context_patterns: ['驿站'] } } }),
    ],
  };
  const before = structuredClone(world);

  selectCharacterContext(world, { action: '询问驿站消息' });

  assert.deepEqual(world, before);
});
