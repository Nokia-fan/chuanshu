import test from 'node:test';
import assert from 'node:assert/strict';
import { diagnoseMemoryCompressionScope, formatAutoMemoryTailThreshold } from '../../public/memory-compression-diagnostics.mjs';

test('an existing automatic prefix is counted below the manual 8-entry/600-character threshold', () => {
  const entries = [{ text: '甲'.repeat(250) }, { text: '乙'.repeat(200) }];
  const result = diagnoseMemoryCompressionScope({
    entries,
    saved: { source_count: 1, source_hash: 'prefix-hash', summary: ['短摘要'] },
    check: { prefixMatches: true },
    config: { enabled: true, trigger_chars: 400 }
  });
  assert.deepEqual({ rawCount: result.rawCount, rawChars: result.rawChars }, { rawCount: 2, rawChars: 450 });
  assert.deepEqual({ coveredCount: result.coveredCount, coveredChars: result.coveredChars, tailCount: result.tailCount, tailChars: result.tailChars }, {
    coveredCount: 1, coveredChars: 250, tailCount: 1, tailChars: 200
  });
  assert.equal(result.summaryChars, 3);
  assert.equal(result.autoTrigger, 400);
  assert.equal(result.prefixState, 'matched');
});

test('unverified or invalid memory records are not reported as covered text', () => {
  const entries = [{ text: '有正文' }, { id: 'invalid-object-without-text' }];
  const changed = diagnoseMemoryCompressionScope({
    entries,
    saved: { source_count: 1, source_hash: 'saved-hash', summary: ['摘要'] },
    check: { prefixMatches: false },
    config: { enabled: true, trigger_chars: 600 }
  });
  assert.equal(changed.rawChars, 3);
  assert.equal(changed.coveredCount, 0);
  assert.equal(changed.coveredChars, 0);
  assert.equal(changed.tailCount, 2);
  assert.equal(changed.tailChars, 3);
});

test('the visible world-memory threshold label uses the configured 600-character trigger', () => {
  const result = diagnoseMemoryCompressionScope({ entries: [{ text: '甲'.repeat(580) }], config: { enabled: true, trigger_chars: 600 } });
  const label = formatAutoMemoryTailThreshold(result.tailChars, result.autoTrigger, result.autoEnabled);
  assert.equal(label, '580 / 600 字');
  assert.equal(label.includes('已达触发量'), false);
});
