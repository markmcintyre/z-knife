import test from 'node:test';
import assert from 'node:assert/strict';
import { createPracticalFacetSplitter } from '../src/geometry/practical-facet-splitter.js';
import { ResourceLedger } from '../src/geometry/resources.js';

function fixture({ points = [[0, -2], [0, 2]], clearance = 0, tolerance = 1e-5, locate = x => x < 0 ? 0 : x > 0 ? 1 : -1, bounds = { min: [-1e6, -1e6, -1], max: [1e6, 1e6, 1] } } = {}) {
  const ledger = new ResourceLedger();
  const spec = { constructionTolerance: 1e-9, tolerance, clearance, bounds, graph: { points, edges: [{ a: 0, b: 1, knife: true, buffer: clearance > 0 }] } };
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

test('uses the constrained sheet side for a fragment inside the region lookup tolerance', () => {
  const { splitter, ledger } = fixture({
    locate: x => Math.abs(x) <= 1e-9 ? -1 : x < 0 ? 0 : 1,
  });
  for (const [x, expected] of [[1.5e-9, 1], [-1.5e-9, 0]]) {
    const facet = Float64Array.from([0, 0, 0, 0, 1, 0, x, 0, 0]);
    const { fragments, seams } = splitter.split(facet, [0]);
    assert.equal(fragments.length, 1);
    assert.equal(fragments[0].region, expected);
    assert.equal(seams.length, 1);
    assert.equal(seams[0].region, expected);
    assert.deepEqual(new Set([seams[0].from.join(','), seams[0].to.join(',')]), new Set(['0,0,0', '0,1,0']));
  }
  splitter.dispose();
  assert.equal(ledger.live.size, 0);
});

test('does not use a sheet witness for a centroid outside the model bounds', () => {
  const { splitter, ledger } = fixture({
    bounds: { min: [0.5, -2, -1], max: [2, 2, 1] },
    locate: () => -1,
  });
  const facet = Float64Array.from([0, 0, 0, 0, 1, 0, 1.5e-9, 0, 0]);
  assert.throws(() => splitter.split(facet, [0]), error =>
    error.code === 'PARTITION_FAILED' && error.message === 'Cannot determine affected facet region');
  splitter.dispose();
  assert.equal(ledger.live.size, 0);
});

test('splits the scaled outer-wall facet at both clearance boundaries', () => {
  const x = Math.fround(-178.5999984741211);
  const bounds = { min: [x, -250, 0], max: [Math.fround(321.4000015258789), 450, 2.319999933242798] };
  const spec = {
    bounds, constructionTolerance: 7e-7, tolerance: 0.05, clearance: 0.1,
    graph: {
      points: [[x, -80.05], [-108.64999847412109, -80.05], [-108.64999847412108, -79.95], [x, -79.95]],
      edges: [{ a: 0, b: 1, buffer: true }, { a: 2, b: 3, buffer: true }],
    },
  };
  const index = {
    locate: (px, y) => px < bounds.min[0] || px > bounds.max[0] ? -1 : y < -80.05 ? 84 : y > -79.95 ? 91 : -2,
    gpuSnapshot: { clipSides: new Int32Array([-2, 84, -2, 91]) },
  };
  const splitter = createPracticalFacetSplitter({ spec, index });
  const facet = Float64Array.from([
    x, -79.89999389648438, 1.0399999618530273,
    x, -80.59999084472656, 0,
    x, -80.59999084472656, 1.0399999618530273,
  ]);
  const { fragments, seams } = splitter.split(facet, [0, 1]);
  assert.deepEqual(new Set(fragments.map(fragment => fragment.region)), new Set([84, 91]));
  assert.deepEqual(new Set(seams.map(seam => `${seam.sheetId}:${seam.region}`)), new Set(['0:84', '1:91']));
  for (const fragment of fragments) {
    const ys = [fragment.positions[1], fragment.positions[4], fragment.positions[7]];
    assert.ok(fragment.region === 84 ? ys.every(y => y <= Math.fround(-80.05)) : ys.every(y => y >= Math.fround(-79.95)));
  }
  for (const seam of seams) for (const point of [seam.from, seam.to]) assert.equal(point[0], x);
  splitter.dispose();
});

test('keeps a rounded diagonal seam continuous across the desktop mesh fan', () => {
  const points = [
    [321.3999938964844, 205.77070762636077], [250.6999969482422, 135.07071067811862],
    [250.77070762636083, 134.99999999999997], [321.3999938964844, 205.6292862701235],
  ];
  const spec = {
    constructionTolerance: 1e-9, tolerance: 0.05, clearance: 0.1,
    bounds: { min: [0, 0, 0], max: [400, 400, 1] },
    graph: { points, edges: [{ a: 0, b: 1, buffer: true }, { a: 2, b: 3, buffer: true }] },
  };
  const index = {
    locate: (x, y) => x - y < points[0][0] - points[0][1] ? 80 :
      x - y > points[2][0] - points[2][1] ? 79 : -2,
    gpuSnapshot: { clipSides: new Int32Array([-2, 80, -2, 79]) },
  };
  const splitter = createPracticalFacetSplitter({ spec, index });
  const apex = [283.6000061035156, 168.40000915527344, 0.23999999463558197];
  const fan = [134.1999969482422, 134, 133.8000030517578, 133.60000610351562]
    .map(y => [283.20001220703125, y, apex[2]]);
  const seams = [];
  for (let i = 0; i < fan.length - 1; i++) {
    const result = splitter.split(Float64Array.from([...apex, ...fan[i], ...fan[i + 1]]), [0, 1]);
    seams.push(...result.seams.filter(seam => seam.sheetId === 0 && seam.region === 80));
  }
  const junction = [283.594970703125, Math.fround(283.594970703125 - (points[0][0] - points[0][1])), apex[2]];
  const incoming = seams.filter(seam => seam.to.every((v, i) => v === junction[i]));
  const outgoing = seams.filter(seam => seam.from.every((v, i) => v === junction[i]));
  assert.equal(incoming.length, 1);
  assert.equal(outgoing.length, 1);
  assert.ok(seams.every(seam => seam.from.some((v, i) => v !== seam.to[i])));
  splitter.dispose();
});

test('shares a float32 junction between incident sheets on a source edge', () => {
  const points = [
    [70.78659948862062, 69.16542731880104],
    [160.6999969482422, 224.90000000000006],
    [250.61339440786378, 69.16542731880104],
  ];
  const spec = {
    constructionTolerance: 1e-9, tolerance: 0.05, clearance: 0.1,
    bounds: { min: [0, 0, 0], max: [300, 300, 1] },
    graph: { points, edges: [{ a: 0, b: 1, buffer: true }, { a: 1, b: 2, buffer: true }] },
  };
  const side = (a, b, x, y) => (b[0] - a[0]) * (y - a[1]) - (b[1] - a[1]) * (x - a[0]);
  const index = {
    locate: (x, y) => side(points[0], points[1], x, y) > 0 || side(points[1], points[2], x, y) > 0 ? -2 : 91,
    gpuSnapshot: { clipSides: new Int32Array([-2, 91, -2, 91]) },
  };
  const splitter = createPracticalFacetSplitter({ spec, index });
  const z = 0.7199999690055847;
  const vertices = [[160.60000610351562, 224.8000030517578, z], [160.8000030517578, 224.8000030517578, z],
    [160.8000030517578, 225, z], [160.60000610351562, 225, z]];
  const seams = [[0, 1, 2], [0, 2, 3]].flatMap(ids =>
    splitter.split(Float64Array.from(ids.flatMap(id => vertices[id])), [0, 1]).seams);
  const junction = [Math.fround(points[1][0]), Math.fround(points[1][1]), z];
  for (const sheetId of [0, 1]) {
    assert.ok(seams.some(seam => seam.sheetId === sheetId && seam.region === 91 &&
      [seam.from, seam.to].some(point => point.every((v, i) => v === junction[i]))));
  }
  splitter.dispose();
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

test('routes coincident junction seams on a scaled outer wall to their respective sheet regions', () => {
  const x = 321.3999938964844, y = 33.0127018922193;
  const spec = {
    constructionTolerance: 7e-7, tolerance: 0.05, clearance: 0.1,
    bounds: { min: [-178.60000610351562, -250, 0], max: [x, 450, 2.319999933242798] },
    graph: {
      points: [[321.38705294422925, 32.96440560090485], [x, y], [321.35169760516993, 32.99976093996417]],
      edges: [{ a: 0, b: 1, buffer: true }, { a: 1, b: 2, buffer: true }],
    },
  };
  const facet = Float64Array.from([
    x, 32.800010681152344, 1.1200000047683716,
    x, 33.5, 0,
    x, 33.5, 1.1200000047683716,
  ]);
  for (const candidates of [[0, 1], [1, 0]]) for (const ambiguousLookup of [false, true]) {
    const index = {
      locate: (px, py) => py < y ? (ambiguousLookup ? -1 : 0) : 1,
      gpuSnapshot: { clipSides: new Int32Array([-2, 0, -2, 1]) },
    };
    const splitter = createPracticalFacetSplitter({ spec, index });
    const { fragments, seams } = splitter.split(facet, candidates);
    assert.deepEqual(new Set(fragments.map(fragment => fragment.region)), new Set([0, 1]));
    assert.deepEqual(new Set(seams.map(seam => `${seam.sheetId}:${seam.region}`)), new Set(['0:0', '1:1']));
    assert.equal(seams.length, 2);
    const first = seams.find(seam => seam.sheetId === 0), second = seams.find(seam => seam.sheetId === 1);
    assert.deepEqual(first.from, second.to);
    assert.deepEqual(first.to, second.from);
    for (const point of [first.from, first.to]) assert.deepEqual(point.slice(0, 2), [x, Math.fround(y)]);
    for (const fragment of fragments) {
      const p = fragment.positions;
      const normalX = (p[4] - p[1]) * (p[8] - p[2]) - (p[5] - p[2]) * (p[7] - p[1]);
      assert.ok(normalX > 0);
    }
    splitter.dispose();
  }
});
