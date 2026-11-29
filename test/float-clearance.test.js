import test from 'node:test';
import assert from 'node:assert/strict';
import { buildFloatClearance, classifyClearance } from '../src/geometry/float-clearance.js';
import { ResourceLedger } from '../src/geometry/resources.js';

const bounds = { min: [0, 0, 0], max: [10, 10, 1] };
const build = (paths, clearance = 2) => buildFloatClearance({ paths, bounds, clearance, constructionTolerance: 1e-8, ledger: new ResourceLedger() });
const path = (points, closed = false, id = 'p') => ({ id, points, closed });

test('finite strips use flat ends and clip to model bounds', () => {
  const { primitives, segments } = build([path([[-2, 5], [5, 5]])]);
  assert.equal(classifyClearance([0, 5], primitives), true);
  assert.equal(classifyClearance([5, 5], primitives), true);
  assert.equal(classifyClearance([5.01, 5], primitives), false);
  assert.equal(classifyClearance([3, 6.01], primitives), false);
  assert.ok(segments.every(s => s.buffer && !s.knife && s.pathIds[0] === 'p'));
  assert.ok(primitives.flat().every(p => p[0] >= 0 && p[0] <= 10 && p[1] >= 0 && p[1] <= 10));
  const clone = structuredClone(primitives);
  assert.equal(classifyClearance([3, 5], clone), true);
});

test('bends use bevel joins, closed paths join at their first vertex', () => {
  const { primitives } = build([path([[2, 2], [5, 2], [5, 5]])]);
  assert.equal(classifyClearance([5.3, 1.3], primitives), true);
  assert.equal(classifyClearance([5.8, 1.2], primitives), false);
  const closed = build([path([[2, 2], [5, 2], [5, 5], [2, 5]], true)]).primitives;
  assert.equal(classifyClearance([1.6, 1.6], closed), true);
  assert.equal(classifyClearance([3.5, 3.5], closed), false);
});

test('overlapping strips classify as a union and preserve each path identity', () => {
  const { primitives, segments } = build([path([[1, 5], [9, 5]], false, 'a'), path([[5, 1], [5, 9]], false, 'b')]);
  assert.equal(classifyClearance([5, 5], primitives), true);
  assert.equal(classifyClearance([2, 2], primitives), false);
  assert.deepEqual(new Set(segments.flatMap(s => s.pathIds)), new Set(['a', 'b']));
  assert.deepEqual(build([path([[1, 5], [9, 5]])], 0), { primitives: [], segments: [] });
});
