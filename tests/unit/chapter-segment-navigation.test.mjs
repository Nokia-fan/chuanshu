import test from 'node:test';
import assert from 'node:assert/strict';
import {
  evaluateNavigationCondition,
  navigationAnchor,
  navigationOptions,
  normalizeChapterSegments,
  normalizeNavigationRules,
} from '../../shared/domain/chapter-segment-navigation.mjs';

function segmentsFor(text, ranges, chapterId = 'chapter-1') {
  return normalizeChapterSegments(ranges.map(([start, end], index) => ({
    title: `段 ${index + 1}`,
    summary: `事件 ${index + 1}`,
    start,
    end,
  })), {
    text,
    document_id: 'document-1',
    source_revision: 'revision-1',
    chapter_id: chapterId,
    chapter_index: 1,
  });
}

function makeRule(id, targetSegmentId, overrides = {}) {
  return {
    id,
    enabled: true,
    condition: { type: 'chapter_elapsed_gte', minutes: 0 },
    target_segment_id: targetSegmentId,
    ...overrides,
  };
}

test('chapter segments use Unicode code-point offsets and line hints', () => {
  const text = '😀中文\n后续一行';
  const chars = Array.from(text);
  const segments = segmentsFor(text, [[0, 4], [4, chars.length]]);

  assert.equal(segments[0].source_ref.start, 0);
  assert.equal(segments[0].source_ref.end, 4);
  assert.equal(segments[0].source_ref.offset_basis, 'source_normalized_v1');
  assert.equal(segments[0].source_ref.line_start, 1);
  assert.equal(segments[0].source_ref.line_end, 1);
  assert.equal(segments[1].source_ref.start, 4);
  assert.equal(segments[1].source_ref.line_start, 2);
  assert.equal(segments[1].source_ref.line_end, 2);
  assert.equal(segments[0].source_ref.document_id, 'document-1');
  assert.equal(segments[0].source_ref.chapter_id, 'chapter-1');
});

test('long single-line chapters can be fully segmented by code-point boundaries', () => {
  const text = '长'.repeat(20_000);
  const segments = segmentsFor(text, [[0, 10_000], [10_000, 20_000]]);

  assert.deepEqual(segments.map(({ source_ref }) => [source_ref.start, source_ref.end]), [[0, 10_000], [10_000, 20_000]]);
  assert.deepEqual(segments.map(({ source_ref }) => [source_ref.line_start, source_ref.line_end]), [[1, 1], [1, 1]]);
});

test('long chapters may contain more than 200 ordered segments', () => {
  const text = '甲'.repeat(201);
  const ranges = Array.from({ length: 201 }, (_, index) => [index, index + 1]);
  const segments = segmentsFor(text, ranges);

  assert.equal(segments.length, 201);
  assert.equal(segments[0].id, 'segment:chapter-1:0:1');
  assert.equal(segments.at(-1).source_ref.end, 201);
});

test('full chapter coverage permits whitespace-only gaps and trailing whitespace', () => {
  const text = '甲\n \n乙 \n';
  const segments = segmentsFor(text, [[0, 1], [4, 5]]);

  assert.equal(segments.length, 2);
  assert.equal(segments[0].source_ref.start, 0);
  assert.equal(segments[1].source_ref.end, 5);
  assert.equal(Array.from(text).slice(segments[1].source_ref.end).join('').trim(), '');
  assert.equal(segments[1].source_ref.line_start, 3);
});

test('chapter coverage rejects non-whitespace holes, overlap, empty ranges, and out-of-bounds ranges', () => {
  const text = '甲乙丙';
  assert.throws(() => segmentsFor(text, [[0, 1], [2, 3]]), /覆盖|漏掉/);
  assert.throws(() => segmentsFor(text, [[0, 2], [1, 3]]), /覆盖|重叠/);
  assert.throws(() => segmentsFor(text, [[0, 0], [0, 3]]), /覆盖|重叠/);
  assert.throws(() => segmentsFor(text, [[0, 4]]), /覆盖|越界/);
  assert.throws(() => segmentsFor(text, [[1, 3]]), /覆盖|漏掉/);
});

test('navigation rules accept only the finite condition AST and known same-chapter targets', () => {
  const segments = segmentsFor('甲乙丙丁', [[0, 2], [2, 4]]);
  const event = { id: 'event-1', status: 'resolved' };
  const [valid] = normalizeNavigationRules([
    makeRule('event-rule', segments[1].id, { condition: { type: 'event_status', event_id: 'event-1', status: 'resolved' } }),
  ], segments, [event]);
  assert.deepEqual(valid.condition, { type: 'event_status', event_id: 'event-1', status: 'resolved' });

  assert.throws(() => normalizeNavigationRules([
    makeRule('free-js', segments[1].id, { condition: { type: 'javascript', source: 'return true' } }),
  ], segments, [event]), /支持|条件/);
  assert.throws(() => normalizeNavigationRules([
    makeRule('extra-field', segments[1].id, { condition: { type: 'chapter_elapsed_gte', minutes: 1, expression: 'true' } }),
  ], segments, [event]), /支持|条件/);
  assert.throws(() => normalizeNavigationRules([
    makeRule('unknown-event', segments[1].id, { condition: { type: 'event_status', event_id: 'missing', status: 'resolved' } }),
  ], segments, [event]), /事件/);
  assert.throws(() => normalizeNavigationRules([
    makeRule('cross-chapter', 'segment:chapter-2:2:4'),
  ], segments, [event]), /目标/);
});

test('all and any conditions evaluate and enforce the maximum nesting depth', () => {
  const segments = segmentsFor('甲乙', [[0, 1], [1, 2]]);
  const [rule] = normalizeNavigationRules([
    makeRule('combined', segments[1].id, {
      condition: {
        type: 'all',
        conditions: [
          { type: 'chapter_elapsed_gte', minutes: 15 },
          { type: 'any', conditions: [{ type: 'event_status', event_id: 'event-1', status: 'done' }] },
        ],
      },
    }),
  ], segments, [{ id: 'event-1' }]);
  const world = { elapsed_minutes: 115, events: [{ id: 'event-1', status: 'done' }] };
  assert.equal(evaluateNavigationCondition(rule.condition, { world, anchor: { chapter_entry_elapsed: 100 } }), true);
  assert.equal(evaluateNavigationCondition({ type: 'any', conditions: [{ type: 'chapter_elapsed_gte', minutes: 16 }] }, { world, anchor: { chapter_entry_elapsed: 100 } }), false);

  const nested = (depth) => depth === 0
    ? { type: 'chapter_elapsed_gte', minutes: 0 }
    : { type: depth % 2 ? 'all' : 'any', conditions: [nested(depth - 1)] };
  assert.doesNotThrow(() => normalizeNavigationRules([
    makeRule('depth-four', segments[1].id, { condition: nested(4) }),
  ], segments));
  assert.throws(() => normalizeNavigationRules([
    makeRule('depth-five', segments[1].id, { condition: nested(5) }),
  ], segments), /过深|过大/);
});

test('15-minute condition becomes true exactly at the boundary and missing time stays false', () => {
  const condition = { type: 'chapter_elapsed_gte', minutes: 15 };
  const anchor = { chapter_entry_elapsed: 100 };
  assert.equal(evaluateNavigationCondition(condition, { world: { elapsed_minutes: 114 }, anchor }), false);
  assert.equal(evaluateNavigationCondition(condition, { world: { elapsed_minutes: 115 }, anchor }), true);
  assert.equal(evaluateNavigationCondition(condition, { world: { elapsed_minutes: 115 }, anchor: {} }), false);

  const deadline = { type: 'at_story_time', time: '2026-10-29T12:00:00.000Z' };
  assert.equal(evaluateNavigationCondition(deadline, { world: {} }), false);
  assert.equal(evaluateNavigationCondition(deadline, { world: { time: '2026-10-29T11:59:00.000Z' } }), false);
  assert.equal(evaluateNavigationCondition(deadline, { world: { time: '2026-10-29T12:00:00.000Z' } }), true);
});

test('options sort by priority, target position, then rule ID', () => {
  const segments = segmentsFor('   甲乙丙丁戊己', [[3, 5], [5, 7], [7, 9]]);
  const rules = normalizeNavigationRules([
    makeRule('low-priority', segments[0].id, { priority: 9 }),
    makeRule('z-rule', segments[1].id, { priority: 10 }),
    makeRule('a-rule', segments[1].id, { priority: 10 }),
    makeRule('early-target', segments[0].id, { priority: 10 }),
  ], segments);

  const options = navigationOptions({
    segments,
    rules,
    world: { elapsed_minutes: 1 },
    anchor: { chapter_entry_elapsed: 0 },
    offset: 0,
  });
  assert.deepEqual(options.map(({ rule }) => rule.id), ['early-target', 'a-rule', 'z-rule', 'low-priority']);
  assert.ok(options.every(({ satisfied }) => satisfied));
});

test('rules are once-only, forward-only, and explicit wait cost is retained', () => {
  const segments = segmentsFor('甲乙丙丁', [[0, 2], [2, 4]]);
  assert.throws(() => normalizeNavigationRules([
    makeRule('repeatable', segments[1].id, { once: false }),
  ], segments), /规则|启用/);
  const [rule] = normalizeNavigationRules([
    makeRule('wait-once', segments[1].id, { once: true, time_cost_minutes: 15 }),
  ], segments);
  assert.equal(rule.once, true);
  assert.equal(rule.time_cost_minutes, 15);

  const triggered = navigationOptions({ segments, rules: [rule], world: { elapsed_minutes: 30 }, anchor: { chapter_entry_elapsed: 0 }, offset: 0, triggered: ['wait-once'] })[0];
  assert.equal(triggered.satisfied, false);
  assert.equal(triggered.reason, '本分支已触发');
  const notForward = navigationOptions({ segments, rules: [rule], world: { elapsed_minutes: 30 }, anchor: { chapter_entry_elapsed: 0 }, offset: 2 })[0];
  assert.equal(notForward.satisfied, false);
  assert.equal(notForward.reason, '目标不在当前位置之后');
});

test('a new branch starts fresh chapter and segment time anchors', () => {
  const segments = segmentsFor('甲乙丙丁', [[0, 2], [2, 4]]);
  const previous = {
    chapter_id: 'chapter-1',
    source_revision: 'revision-1',
    branch_id: 'branch-a',
    chapter_entry_elapsed: 100,
    current_segment_id: segments[0].id,
    segment_entry_elapsed: 110,
  };
  const retained = navigationAnchor(previous, {
    chapter_id: 'chapter-1', source_revision: 'revision-1', segments, offset: 1, elapsed_minutes: 200, branch_id: 'branch-a',
  });
  assert.equal(retained.chapter_entry_elapsed, 100);
  assert.equal(retained.segment_entry_elapsed, 110);

  const newBranch = navigationAnchor(previous, {
    chapter_id: 'chapter-1', source_revision: 'revision-1', segments, offset: 2, elapsed_minutes: 200, branch_id: 'branch-b',
  });
  assert.equal(newBranch.chapter_entry_elapsed, 200);
  assert.equal(newBranch.segment_entry_elapsed, 200);
  assert.equal(newBranch.current_segment_id, segments[1].id);
});
