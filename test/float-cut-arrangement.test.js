import test from 'node:test';
import assert from 'node:assert/strict';
import { buildFloatArrangement } from '../src/geometry/float-cut-arrangement.js';
import { ResourceLedger } from '../src/geometry/resources.js';

const bounds = { min: [0, 0, 0], max: [10, 10, 1] };
const segment = (from, to, id = 'path') => ({ from, to, knife: true, pathIds: [id] });
const polygon = (ring, id = 'path', buffer = false) => ring.map((from, i) => ({ from, to: ring[(i + 1) % ring.length], knife: !buffer, buffer, pathIds: [id] }));
const build = (segments, classifyRemoved) => buildFloatArrangement({ bounds, segments, constructionTolerance: 1e-9, classifyRemoved });
const ringArea = ring => ring.reduce((area, p, i) => { const q = ring[(i + 1) % ring.length]; return area + p[0] * q[1] - p[1] * q[0]; }, 0) / 2;

test('nodes crossings, T-junctions and overlaps with complete provenance', () => {
  const result = build([
    segment([0, 5], [10, 5], 'horizontal'),
    segment([5, 0], [5, 10], 'vertical'),
    segment([2, 5], [8, 5], 'overlap'),
    segment([3, 5], [3, 8], 'branch'),
  ]);
  assert.equal(result.regions.length, 4);
  const point = result.graph.points.findIndex(p => Math.abs(p[0] - 5) <= 1e-9 && Math.abs(p[1] - 5) <= 1e-9);
  assert.notEqual(point, -1);
  assert.equal(result.graph.edges.filter(e => e.a === point || e.b === point).length, 4);
  const shared = result.graph.edges.filter(e => e.pathIds.includes('overlap'));
  assert.ok(shared.length >= 2);
  assert.ok(shared.every(e => e.pathIds.includes('horizontal')));
  assert.ok(result.regions.every(r => r.retained && !r.removed && r.boundarySegments.length));
  assert.doesNotThrow(() => structuredClone(result));
});

test('keeps nested component holes and finite dangling edges in their containing cells', () => {
  const outer = [[1, 1], [9, 1], [9, 9], [1, 9]];
  const inner = [[3, 3], [7, 3], [7, 7], [3, 7]];
  const result = build([...polygon(outer), ...polygon(inner), segment([4, 4], [6, 4], 'finite')]);
  assert.equal(result.regions.length, 3);
  assert.deepEqual(result.regions.map(r => r.rings.length).sort((a, b) => a - b), [2, 2, 2]);
  const finite = result.graph.edges.findIndex(e => e.pathIds.includes('finite'));
  const occurrences = result.regions.flatMap(r => r.boundarySegments).filter(s => s.edge === finite);
  assert.equal(occurrences.length, 2);
  assert.equal(occurrences[0].from, occurrences[1].to);
  assert.equal(occurrences[0].to, occurrences[1].from);
});

test('traces the union of overlapping clearance primitives, not internal edges', () => {
  const a = [[2, 2], [6, 2], [6, 6], [2, 6]], b = [[4, 2], [8, 2], [8, 6], [4, 6]];
  const inside = ([x, y]) => y > 2 && y < 6 && (x > 2 && x < 6 || x > 4 && x < 8);
  const result = build([...polygon(a, 'a', true), ...polygon(b, 'b', true)], inside);
  assert.ok(result.regions.some(r => r.removed));
  assert.ok(result.regions.some(r => r.retained));
  assert.equal(result.bufferContours.length, 1);
  assert.ok(Math.abs(ringArea(result.bufferContours[0]) - 24) < 1e-8);
});

test('clips outside segments and rejects invalid inputs or exhausted budgets', () => {
  const result = build([segment([-5, 5], [15, 5]), segment([-2, -2], [-1, -1])]);
  assert.equal(result.regions.length, 2);
  assert.ok(result.graph.points.every(([x, y]) => x >= 0 && x <= 10 && y >= 0 && y <= 10));
  assert.throws(() => build([segment([0, NaN], [1, 1])]), { code: 'PARTITION_FAILED' });
  assert.throws(() => buildFloatArrangement({ bounds, segments: [], constructionTolerance: 1e-9, ledger: new ResourceLedger({ budget: 1 }) }), { code: 'RESOURCE_LIMIT' });
});
