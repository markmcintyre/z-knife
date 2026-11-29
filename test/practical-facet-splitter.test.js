import test from 'node:test';
import assert from 'node:assert/strict';
import { createPracticalFacetSplitter } from '../src/geometry/practical-facet-splitter.js';
import { ResourceLedger } from '../src/geometry/resources.js';

function fixture({ points = [[0, -2], [0, 2]], clearance = 0, tolerance = 1e-5, locate = x => x < 0 ? 0 : x > 0 ? 1 : -1 } = {}) {
  const ledger = new ResourceLedger();
  const spec = { constructionTolerance: 1e-9, tolerance, clearance, graph: { points, edges: [{ a: 0, b: 1, knife: true, buffer: clearance > 0 }] } };
  const index = { locate, gpuSnapshot: { clipSides: new Int32Array([0, 1]) } };
  return { ledger, splitter: createPracticalFacetSplitter({ spec, index, ledger }) };
}

test('splits a facet into retained regions with oriented shared seam', () => {
  const { splitter, ledger } = fixture();
  const { fragments, seams } = splitter.split(Float64Array.from([-1, -1, 0, 1, -1, 0, 0, 1, 0]), [0]);
  assert.deepEqual(new Set(fragments.map(f => f.region)), new Set([0, 1]));
  assert.equal(seams.length, 2);
  assert.deepEqual(seams[0].from, seams[1].to);
  assert.deepEqual(seams[0].to, seams[1].from);
  for (const seam of seams) for (const value of [...seam.from, ...seam.to]) assert.equal(value, Math.fround(value));
  splitter.dispose();
  assert.equal(ledger.live.size, 0);
});

test('retains finite sheet endpoints rather than extending the constraint', () => {
  const { splitter } = fixture({ points: [[0, -0.5], [0, 0.25]], locate: () => 0 });
  const result = splitter.split(Float64Array.from([-2, -2, 0, 2, -2, 0, 0, 2, 0]), [0]);
  assert.ok(result.seams.length > 0);
  for (const seam of result.seams) for (const p of [seam.from, seam.to]) assert.ok(p[1] >= -0.5 && p[1] <= 0.25);
  splitter.dispose();
});

test('routes a coplanar source face to its material side', () => {
  const { splitter } = fixture();
  const result = splitter.split(Float64Array.from([0, -1, 0, 0, 1, 0, 0, 0, 1]), [0]);
  assert.equal(result.unchangedRegion, 0);
  assert.equal(result.seams.length, 3);
  assert.ok(result.seams.every(seam => seam.coplanar && seam.region === 0));
  splitter.dispose();
});

test('rejects generated coordinates whose float32 rounding exceeds tolerance', () => {
  const { splitter } = fixture({ points: [[0.123456789, -2], [0.123456789, 2]], tolerance: 1e-10 });
  assert.throws(() => splitter.split(Float64Array.from([-1, -1, 0, 1, -1, 0, 0, 1, 0]), [0]), { code: 'PRECISION_LIMIT' });
  splitter.dispose();
});

test('splits a vertically projected-degenerate facet', () => {
  const { splitter } = fixture();
  const result = splitter.split(Float64Array.from([-1, 0, 0, 1, 0, 0, -1, 0, 1]), [0]);
  assert.deepEqual(new Set(result.fragments.map(f => f.region)), new Set([0, 1]));
  assert.equal(result.seams.length, 2);
  splitter.dispose();
});

test('shares rounded source-edge intersections across incident facets', () => {
  const { splitter } = fixture({ points: [[0.2, -2], [0.2, 2]] });
  const first = splitter.split(Float64Array.from([-1, -1, 0, 1, -1, 0, -1, 1, 0]), [0]);
  const second = splitter.split(Float64Array.from([1, -1, 0, 1, 1, 0, -1, 1, 0]), [0]);
  const keys = result => new Set(result.seams.flatMap(s => [s.from.join(','), s.to.join(',')]));
  const a = keys(first), b = keys(second);
  assert.ok([...a].some(key => b.has(key)));
  splitter.dispose();
});

test('preserves distinct endpoints when a source edge lies on the sheet', () => {
  const { splitter } = fixture();
  const first = splitter.split(Float64Array.from([0,0,-1, 1,0,0, 0,0,1]), [0]);
  const second = splitter.split(Float64Array.from([0,0,1, -1,0,0, 0,0,-1]), [0]);
  for (const result of [first,second]) {
    assert.equal(result.seams.length, 1);
    assert.notDeepEqual(result.seams[0].from, result.seams[0].to);
  }
  splitter.dispose();
});

test('coalesces real-world intersections with the same float32 coordinates', () => {
  const y = 160.5551330566406;
  const { splitter } = fixture({
    points: [[-162, y], [-158, y]],
    tolerance: 0.05,
    locate: (x, value) => value <= y ? 0 : 1,
  });
  const facets = [
    [-160.7500007631723, 1.9739482584434713],
    [-160.7500030517578, 1.9739482645206439],
  ].map(([x, z]) => Float64Array.from([x, y - 1, z, x, y + 1, z, x + 1, y + 1, z]));
  for (const split of [
    facet => splitter.split(facet, [0]),
    facet => splitter.splitSimple(facet, 0, 0, true, [0, 1]),
  ]) {
    const results = facets.map(split);
    const keys = result => new Set(result.seams.flatMap(s => [s.from.join(','), s.to.join(',')]));
    assert.ok([...keys(results[0])].some(key => keys(results[1]).has(key)));
    for (const result of results) {
      assert.ok(result.fragments.length > 0);
      for (const seam of result.seams) {
        assert.notDeepEqual(seam.from, seam.to);
        for (const value of [...seam.from, ...seam.to]) assert.equal(value, Math.fround(value));
      }
    }
  }
  splitter.dispose();
});
test('retains a sheet that ends on a source wall despite endpoint roundoff', () => {
  const x = -0.049395751953125, y = -225.10000610351562;
  const { splitter } = fixture({
    points: [[x, y], [-0.04939575195308521, -160.84608154296876]],
    tolerance: 0.05,
    locate: value => value < x ? 0 : 1,
  });
  const facet = Float64Array.from([
    -0.1999969482421875, y, 0, 0, y, 0,
    -0.001312255859375, y, 1.9689083099365234,
  ]);
  const result = splitter.split(facet, [0]);
  assert.deepEqual(new Set(result.fragments.map(fragment => fragment.region)), new Set([0, 1]));
  assert.equal(result.seams.length, 2);
  assert.deepEqual(result.seams[0].from, result.seams[1].to);
  assert.deepEqual(result.seams[0].to, result.seams[1].from);
  splitter.dispose();
});


test('omits float32-collapsed facet contacts on both splitter paths', () => {
  const x = -160.750003;
  const { splitter } = fixture({
    points: [[x, -2], [x, 2]],
    tolerance: 0.05,
    locate: value => value <= x ? 0 : 1,
  });
  const facet = Float64Array.from([-160.75, -1, 0, -161, -1, 0, -161, 1, 0]);
  for (const result of [
    splitter.split(facet, [0]),
    splitter.splitSimple(facet, 0, 0, true, [0, 1]),
  ]) {
    assert.ok(result.fragments.length > 0);
    for (const fragment of result.fragments) {
      const p = fragment.positions;
      assert.notEqual((p[3] - p[0]) * (p[7] - p[1]) - (p[4] - p[1]) * (p[6] - p[0]), 0);
    }
    for (const seam of result.seams) assert.notDeepEqual(seam.from, seam.to);
  }
  splitter.dispose();
});

test('triangulates the rounded boundary of the HueForge microscopic fragment', () => {
  const xs = [-0.14939574897289276, -0.04939575120806694];
  const spec = {
    constructionTolerance: 1e-9, tolerance: 0.05, clearance: 0,
    graph: { points: xs.flatMap(x => [[x, -225], [x, -224]]),
      edges: xs.map((_, i) => ({ a: 2 * i, b: 2 * i + 1, knife: true })) },
  };
  const splitter = createPracticalFacetSplitter({ spec, index: { locate: () => 0 } });
  const facet = Float64Array.from([
    -0.2013092041015625, -224.70001220703125, 1.9689083099365234,
    -0.001312255859375, -224.70001220703125, 1.9689083099365234,
    -0.2013092041015625, -224.5, 1.9689083099365234,
  ]);
  const result = splitter.split(facet, [0, 1]);
  let area = 0;
  for (const { positions: p } of result.fragments) {
    const twice = (p[3] - p[0]) * (p[7] - p[1]) - (p[4] - p[1]) * (p[6] - p[0]);
    assert.ok(twice > 0, 'serialized fragments retain source winding');
    area += twice / 2;
    for (const value of p) assert.equal(value, Math.fround(value));
  }
  const expected = (facet[3] - facet[0]) * (facet[7] - facet[1]) / 2;
  assert.ok(Math.abs(area - expected) < 1e-5);
  assert.ok(result.seams.length >= 2);
  assert.ok(Object.values(splitter.stats()).every(Number.isInteger));
  splitter.dispose();
});

test('retriangulates collapsed simple-path output instead of emitting a folded fan', () => {
  const x = -160.750003;
  const { splitter } = fixture({ points: [[x, -2], [x, 2]], tolerance: 0.05, locate: value => value <= x ? 0 : 1 });
  const facet = Float64Array.from([-160.75, -1, 0, -161, -1, 0, -161, 1, 0]);
  const result = splitter.splitSimple(facet, 0, 0, true, [0, 1]);
  assert.ok(result.fragments.length);
  for (const { positions: p } of result.fragments) {
    assert.ok((p[3] - p[0]) * (p[7] - p[1]) - (p[4] - p[1]) * (p[6] - p[0]) < 0);
  }
  assert.ok(splitter.stats().mergedVertices > 0 || splitter.stats().snappedVertices > 0);
  splitter.dispose();
});
