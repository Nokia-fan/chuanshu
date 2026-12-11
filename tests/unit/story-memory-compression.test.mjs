import test from 'node:test';
import assert from 'node:assert/strict';
import {
  collectMemorySources,
  parseMemoryCompression,
  projectMemoryCompression,
} from '../../server/services/story-memory-compression.mjs';
import { autoCompressConfigFingerprint } from '../../server/services/story-memory-auto-compress.mjs';

const cursor = { chapter_index: 0, active_end: 100 };

function memories(prefix, count = 8, length = 80, offsets = null) {
  return Array.from({ length: count }, (_, index) => ({
    id: `${prefix}-${index + 1}`,
    text: `${String(index + 1)}${'记'.repeat(length - 1)}`,
    known_from: { chapter_index: 0, offset: offsets?.[index] ?? (index + 1) * 10 },
  }));
}

function savedCompression(world, at = cursor, summaries = ['回顾已确认的记忆。']) {
  const sources = collectMemorySources(world, at);
  const content = JSON.stringify({ scopes: sources.map((source) => ({ key: source.key, summary: summaries })) });
  return parseMemoryCompression(content, sources);
}

function compressedWorld(entries) {
  const world = { memories: entries, characters: [] };
  world.memoryCompression = savedCompression(world);
  return world;
}

test('collects only compressible world and character memory scopes', () => {
  const worldEntries = memories('world');
  const characterEntries = memories('character');
  const world = {
    memories: worldEntries,
    characters: [
      { id: 'short', variable: { memories: memories('short', 7, 100) } },
      { id: 'c1', variable: { memories: characterEntries } },
    ],
    archive: { memories: memories('ignored') },
  };
  const before = structuredClone(world);
  const sources = collectMemorySources(world, cursor);
  assert.deepEqual(sources.map(({ key }) => key), ['world', 'character:c1']);
  assert.deepEqual(sources[0].entries, worldEntries);
  assert.deepEqual(sources[1].entries, characterEntries);
  assert.match(sources[0].fingerprint, /^[a-f0-9]{64}$/u);
  assert.deepEqual(world, before);
});

test('projects a valid compressed prefix and keeps appended raw memories', () => {
  const entries = memories('world');
  const world = compressedWorld(entries);
  world.memories.push(...memories('appended', 1));
  const before = structuredClone(world);
  const projected = projectMemoryCompression(world, cursor);
  assert.equal(projected.worldMemories.length, 2);
  assert.match(projected.worldMemories[0].id, /^compressed:[a-f0-9]{64}$/u);
  assert.equal(projected.worldMemories[0].text, '回顾已确认的记忆。');
  assert.deepEqual(projected.worldMemories[1], world.memories.at(-1));
  assert.deepEqual(projected.characterMemories, {});
  assert.deepEqual(projected.validScopes, ['world']);
  assert.deepEqual(world, before);
});

test('derived auto summaries require the current normalized configuration fingerprint',()=>{
  const entries=memories('world', 8, 150);
  const config={auto_compress:{world:{enabled:true,trigger_chars:1000,target_chars:400,prompt:'保留因果',keywords:['旧线索']},personal:{enabled:false}}};
  const world={memories:entries,characters:[],memoryConfig:config};
  const scope=savedCompression(world).scopes.world;
  world.memoryCompression={version:1,scopes:{world:{...scope,derived:true,config_fingerprint:autoCompressConfigFingerprint(config.auto_compress,'world')}}};
  assert.deepEqual(projectMemoryCompression(world,cursor).validScopes,['world']);

  world.memoryConfig={auto_compress:{...config.auto_compress,world:{...config.auto_compress.world,prompt:'改写摘要要求'}}};
  assert.deepEqual(projectMemoryCompression(world,cursor).worldMemories,entries,'prompt changes invalidate the cached projection even when target and source prefix stay the same');
  assert.deepEqual(projectMemoryCompression(world,cursor).validScopes,[]);

  world.memoryConfig=config;
  delete world.memoryCompression.scopes.world.config_fingerprint;
  assert.deepEqual(projectMemoryCompression(world,cursor).worldMemories,entries,'legacy derived cache metadata without a configuration fingerprint fails closed');
});

test('supports object memory collections and personal memory compression', () => {
  const worldEntries = Object.fromEntries(memories('world').map(({ id, text, known_from }) => [id, { content: text, known_from }]));
  const personalEntries = memories('personal').map(({ id, text, known_from }) => ({ id, summary: text, known_from }));
  const world = { memories: worldEntries, characters: [{ id: 'c1', variable: { memories: personalEntries } }] };
  const sources = collectMemorySources(world, cursor);
  assert.deepEqual(sources.map(({ key }) => key), ['world', 'character:c1']);
  assert.equal(sources[0].entries[0].id, 'world-1');
  assert.equal(sources[0].entries[0].content, worldEntries['world-1'].content);

  world.memoryCompression = parseMemoryCompression(JSON.stringify({ scopes: sources.map((source) => ({ key: source.key, summary: ['压缩后的记忆。'] })) }), sources);
  const projected = projectMemoryCompression(world, cursor);
  assert.deepEqual(projected.validScopes, ['world', 'character:c1']);
  assert.equal(projected.worldMemories[0].text, '压缩后的记忆。');
  assert.equal(projected.characterMemories.c1[0].text, '压缩后的记忆。');
});

test('invalidates summaries after edits, deletions, and cursor backtracking', () => {
  const original = memories('world');
  const edited = compressedWorld(structuredClone(original));
  edited.memories[2].text = '已修改的记忆。';
  assert.deepEqual(projectMemoryCompression(edited, cursor).worldMemories, edited.memories);

  const deleted = compressedWorld(structuredClone(original));
  deleted.memories.splice(2, 1);
  assert.deepEqual(projectMemoryCompression(deleted, cursor).worldMemories, deleted.memories);

  const located = memories('located', 8, 80, [10, 20, 30, 40, 60, 70, 80, 90]);
  const atEnd = { chapter_index: 0, active_end: 100 };
  const backtracked = compressedWorld(located);
  backtracked.memoryCompression = savedCompression(backtracked, atEnd);
  const projected = projectMemoryCompression(backtracked, { chapter_index: 0, active_end: 40 });
  assert.deepEqual(projected.worldMemories, located.slice(0, 4));
  assert.equal(projected.worldMemories.some((entry) => entry.id.startsWith('compressed:')), false);
});

test('filters future top-level, known-from, source-offset, and unlock coordinates', () => {
  const eligible = memories('eligible');
  const future = [
    { id: 'future-chapter', text: '後文'.repeat(40), chapter_index: 1 },
    { id: 'known-future-chapter', text: '後文'.repeat(40), known_from: { chapter_index: 2, offset: 1 } },
    { id: 'known-future-offset', text: '後文'.repeat(40), known_from: { chapter_index: 0, source_offset: 101 } },
    { id: 'unlock-future', text: '後文'.repeat(40), unlock_condition: { chapter_index: 0, source_offset: 101 } },
  ];
  const world = {
    memories: [...eligible, ...future],
    characters: [{ id: 'c1', variable: { memories: [...memories('personal'), future[2]] } }],
  };
  const sources = collectMemorySources(world, cursor);
  assert.deepEqual(sources.map((source) => source.key), ['world', 'character:c1']);
  assert.deepEqual(sources[0].entries, eligible);
  assert.deepEqual(sources[1].entries, memories('personal'));
  assert.deepEqual(
    collectMemorySources(world, { chapter_index: 0, next_offset: 0, active_window: { consumption_range: { end: 100 } } })[0].entries,
    eligible,
  );
});

test('does not stringify unsupported memory values as object text', () => {
  const unsupported = { id: 'untyped', content: { nested: true }, private_data: { token: 'kept-raw' } };
  const world = { memories: [...memories('world', 7, 100), unsupported], characters: [] };
  const sources = collectMemorySources(world, cursor);
  assert.equal(sources.length, 1);
  assert.deepEqual(sources[0].entries.at(-1), unsupported);
  assert.doesNotMatch(JSON.stringify(sources), /\[object Object\]/u);
});

test('rejects unknown, missing, repeated, empty, oversized, or non-shrinking scopes', () => {
  const world = { memories: memories('world'), characters: [] };
  const sources = collectMemorySources(world, cursor);
  const parse = (scopes) => parseMemoryCompression(JSON.stringify({ scopes }), sources);
  const good = { key: 'world', summary: ['压缩总结。'] };

  assert.throws(() => parse([{ key: 'unknown', summary: ['压缩总结。'] }]), /scope/u);
  assert.throws(() => parse([]), /scope/u);
  assert.throws(() => parse([good, good]), /scope/u);
  assert.throws(() => parse([{ key: 'world', summary: [] }]), /summary/u);
  assert.throws(() => parse([{ key: 'world', summary: ['😀'.repeat(401)] }]), /summary/u);
  assert.throws(() => parse([{ key: 'world', summary: ['字'.repeat(225), '字'.repeat(224)] }]), /summary/u);
  assert.throws(() => parse([{ ...good, extra: true }]), /scope/u);
  assert.throws(() => parseMemoryCompression('```json\n{}\n```', sources), /JSON/u);
});

test('returns a versioned snapshot tied to the exact source prefix', () => {
  const world = { memories: memories('world'), characters: [] };
  const sources = collectMemorySources(world, cursor);
  const compression = parseMemoryCompression(JSON.stringify({ scopes: [{ key: 'world', summary: ['压缩总结。'] }] }), sources);
  assert.deepEqual(compression, {
    version: 1,
    scopes: {
      world: {
        source_count: 8,
        source_hash: sources[0].fingerprint,
        summary: ['压缩总结。'],
      },
    },
  });
});
