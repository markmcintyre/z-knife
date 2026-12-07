import test from 'node:test';
import assert from 'node:assert/strict';
import { createPracticalFacetSplitter } from '../src/geometry/practical-facet-splitter.js';
import { createPracticalCapCollector } from '../src/geometry/practical-cap-collector.js';
import { ResourceLedger } from '../src/geometry/resources.js';

function fixture({ points = [[0, -2], [0, 2]], clearance = 0, tolerance = 1e-5, locate = x => x < 0 ? 0 : x > 0 ? 1 : -1, bounds = { min: [-1e6, -1e6, -1], max: [1e6, 1e6, 1] } } = {}) {
  const ledger = new ResourceLedger();
  const spec = { constructionTolerance: 1e-9, tolerance, clearance, bounds, graph: { points, edges: [{ a: 0, b: 1, knife: true, buffer: clearance > 0 }] } };
  const index = { locate, gpuSnapshot: { clipSides: new Int32Array([0, 1]) } };
  return { ledger, splitter: createPracticalFacetSplitter({ spec, index, ledger }) };
}
test('connects adjacent seams when a sheet intersection rounds near a shared vertex', () => {
  const points = [[46.43226461291807,173.75623156433207],[23.15349347822735,86.8786749518985]];
  const spec = { constructionTolerance: 4.5e-7, tolerance: 0.05, clearance: 0.1,
    bounds: { min: [-161,-226,0], max: [161,225,2] },
    graph: { points, edges: [{ a: 0, b: 1, buffer: true }] } };
  const [a,b] = points;
  const index = { locate: (x,y) => (b[0]-a[0])*(y-a[1])-(b[1]-a[1])*(x-a[0]) > 0 ? -2 : 57,
    gpuSnapshot: { clipSides: [-2,57] } };
  const facets = [
    [39.198089599609375,147.3043212890625,1.9751156568527222,39.39808654785156,147.3043212890625,1.9751156568527222,39.39808654785156,147.50433349609375,1.9751156568527222],
    [39.39808654785156,147.50433349609375,1.9751156568527222,39.59808349609375,147.704345703125,1.9751156568527222,39.39808654785156,147.704345703125,1.9751156568527222],
  ];
  const splitter = createPracticalFacetSplitter({ spec, index });
  const seams = facets.flatMap(facet => splitter.split(Float64Array.from(facet), [0]).seams);
  assert.equal(seams.length, 2);
  assert.deepEqual(seams[0].to, seams[1].from);
  splitter.dispose();
});


test('preserves a sub-tolerance sheet crossing across adjacent skinny facets', () => {
  const a = [-0.07669622696614765, -0.1400245693734809], b = [111.25456897037036, 56.586088373082866];
  const spec = {
    constructionTolerance: 4.5000906372070315e-7, tolerance: 0.05, clearance: 0.1,
    bounds: { min: [-200, -300, -1], max: [200, 300, 1] },
    graph: { points: [a, b], edges: [{ a: 0, b: 1, buffer: true }] },
  };
  const index = {
    locate: (x, y) => (b[0] - a[0]) * (y - a[1]) - (b[1] - a[1]) * (x - a[0]) < 0 ? 0 : -2,
    gpuSnapshot: { clipSides: [-2, 0] },
  };
  const facets = [
    [0, -0.100006103515625, 0, 160.59999084472656, -225.10000610351562, 0, 160.40000915527344, -225.10000610351562, 0],
    [0, -0.100006103515625, 0, 160.59999084472656, -224.90000915527344, 0, 160.59999084472656, -225.10000610351562, 0],
  ];
  for (const order of [[0, 1], [1, 0]]) {
    const splitter = createPracticalFacetSplitter({ spec, index });
    const results = order.map(i => splitter.split(Float64Array.from(facets[i]), [0]));
    assert.deepEqual(results.map(result => result.seams.length), [1, 1]);
    const [first, second] = results.map(result => result.seams[0]);
    assert.deepEqual(order[0] === 0 ? first.to : first.from, order[0] === 0 ? second.from : second.to);
    assert.notDeepEqual(first.from, first.to);
    assert.notDeepEqual(second.from, second.to);
    for (const result of results) for (const { positions: p } of result.fragments) {
      assert.ok((p[3] - p[0]) * (p[7] - p[1]) - (p[4] - p[1]) * (p[6] - p[0]) < 0);
    }
    const shared = (order[0] === 0 ? first.to : first.from).join(',');
    const far = '160.59999084472656,-225.10000610351562,0', directions = [];
    for (const result of results) for (const { positions: p } of result.fragments) {
      const vertices = [0, 3, 6].map(i => Array.from(p.slice(i, i + 3)).join(','));
      for (let i = 0; i < 3; i++) {
        const from = vertices[i], to = vertices[(i + 1) % 3];
        if (from === shared && to === far) directions.push(1);
        if (from === far && to === shared) directions.push(-1);
      }
    }
    assert.deepEqual(directions.sort(), [-1, 1]);
    splitter.dispose();
  }
});

test('closes a one-ULP collapsed crossing at the shared source vertex', async () => {
  const points = [
    [86.8794680710976, -147.31261930496078], [62.283177022496155, -126.43084802251235],
    [62.21845731195195, -126.50708029302211], [86.8147483605534, -147.3888515754705],
  ];
  const spec = {
    constructionTolerance: 4.5000906372070315e-7, tolerance: 0.05, clearance: 0.1,
    bounds: { min: [-200, -300, -1], max: [200, 300, 3] },
    graph: { points, edges: [{ a: 0, b: 1, buffer: true }, { a: 2, b: 3, buffer: true }] },
  };
  const side = (a, b, x, y) => (b[0] - a[0]) * (y - a[1]) - (b[1] - a[1]) * (x - a[0]);
  const index = {
    locate: (x, y) => side(points[0], points[1], x, y) < 0 ? 572 : side(points[2], points[3], x, y) < 0 ? 508 : -2,
    gpuSnapshot: { clipSides: [-2, 572, -2, 508] },
  };
  const facets = [
    [79.79747009277344,-141.50013732910156,1.9689083099365234, 79.99746704101562,-141.50013732910156,1.9689083099365234, 79.79747009277344,-141.30014038085938,1.9689083099365234],
    [79.99746704101562,-141.30014038085938,1.9689083099365234, 79.79747009277344,-141.30014038085938,1.9689083099365234, 79.99746704101562,-141.50013732910156,1.9689083099365234],
    [79.59747314453125,-141.30014038085938,1.9689083099365234, 79.79747009277344,-141.30014038085938,1.9689083099365234, 79.59747314453125,-141.1001434326172,1.9689083099365234],
  ];
  const shared = facets[0].slice(6, 9);
  for (const order of [[0, 1, 2], [2, 1, 0]]) {
    const ledger = new ResourceLedger(), splitter = createPracticalFacetSplitter({ spec, index, ledger });
    const results = order.map(i => splitter.split(Float64Array.from(facets[i]), [0, 1]));
    const seams = results.flatMap(result => result.seams).filter(seam => seam.sheetId === 0 && seam.region === 572);
    assert.equal(seams.length, 2);
    const incoming = seams.find(seam => seam.to.every((v, i) => v === shared[i]));
    const outgoing = seams.find(seam => seam.from.every((v, i) => v === shared[i]));
    assert.ok(incoming && outgoing);
    const sourceEdges = new Set();
    for (const result of results) for (const fragment of result.fragments) if (fragment.region === 572) {
      const vertices = [0, 3, 6].map(offset => Array.from(fragment.positions.slice(offset, offset + 3)).join(','));
      for (let j = 0; j < 3; j++) sourceEdges.add(`${vertices[j]}/${vertices[(j + 1) % 3]}`);
    }
    for (const seam of seams) assert.ok(sourceEdges.has(`${seam.from.join(',')}/${seam.to.join(',')}`));
    const collector = createPracticalCapCollector({ spec, ledger }), triangles = [];
    const high = p => [p[0], p[1], p[2] + 1];
    collector.add([incoming, outgoing,
      { sheetId: 0, region: 572, from: outgoing.to, to: high(outgoing.to) },
      { sheetId: 0, region: 572, from: high(outgoing.to), to: high(incoming.from) },
      { sheetId: 0, region: 572, from: high(incoming.from), to: incoming.from }]);
    await collector.finish({ async writeTriangles(region, positions) { triangles.push({ region, positions }); } });
    const directed = new Set();
    for (const { positions } of triangles) for (let i = 0; i < positions.length; i += 9) {
      const vertices = [0, 3, 6].map(offset => Array.from(positions.slice(i + offset, i + offset + 3)).join(','));
      for (let j = 0; j < 3; j++) directed.add(`${vertices[j]}/${vertices[(j + 1) % 3]}`);
    }
    for (const seam of seams) assert.ok(directed.has(`${seam.to.join(',')}/${seam.from.join(',')}`));
    collector.dispose(); splitter.dispose();
    assert.equal(ledger.live.size, 0);
  }
});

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

test('classifies both sides of a rounded junction using the serialized constraints', () => {
  const points = [
    [-89.99695206986341, -19.560752678978],
    [-0.08884115368505197, -0.14434755342027075],
    [89.81926976249328, 19.272057572137424],
  ];
  const spec = {
    constructionTolerance: 4.5000906372070315e-7, tolerance: 0.05, clearance: 0.1,
    bounds: { min: [-160.8000030517578, -225.10000610351562, 0], max: [160.60121154785156, 224.9090576171875, 1.9813413619995117] },
    graph: { points, edges: [{ a: 0, b: 1, buffer: true }, { a: 1, b: 2, buffer: true }] },
  };
  const facet = Float64Array.from([
    0, -0.100006103515625, 0,
    -160.8000030517578, -80.5, 0,
    -160.8000030517578, -80.30000305175781, 0,
  ]);
  const dx = points[2][0] - points[0][0], dy = points[2][1] - points[0][1];
  const area = positions => Math.abs((positions[3] - positions[0]) * (positions[7] - positions[1]) -
    (positions[4] - positions[1]) * (positions[6] - positions[0])) / 2;
  for (const candidates of [[0, 1], [1, 0]]) {
    const results = [];
    for (const retainedSide of [0, 1]) {
      const sides = retainedSide === 0 ? [117, -2] : [-2, 117];
      const index = {
        locate: (x, y) => {
          const distance = (dx * (y - points[0][1]) - dy * (x - points[0][0])) / Math.hypot(dx, dy);
          return Math.abs(distance) <= spec.constructionTolerance ? -1 : sides[distance > 0 ? 0 : 1];
        },
        gpuSnapshot: { clipSides: new Int32Array([...sides, ...sides]) },
      };
      const splitter = createPracticalFacetSplitter({ spec, index });
      const result = splitter.split(facet, candidates);
      assert.ok(result.fragments.length > 0);
      assert.deepEqual(new Set(result.seams.map(seam => seam.sheetId)), new Set([0, 1]));
      assert.ok(result.fragments.every(fragment => fragment.region === 117));
      results.push(result);
      splitter.dispose();
    }
    const totalArea = results.flatMap(result => result.fragments).reduce((sum, fragment) => sum + area(fragment.positions), 0);
    assert.ok(Math.abs(totalArea - area(facet)) < 1e-6);
    const seamKey = seam => `${seam.sheetId}:${[seam.from.join(','), seam.to.join(',')].sort().join('/')}`;
    assert.deepEqual(new Set(results[0].seams.map(seamKey)), new Set(results[1].seams.map(seamKey)));
    const oppositeSeams = new Map(results[1].seams.map(seam => [seamKey(seam), seam]));
    for (const seam of results[0].seams) {
      const opposite = oppositeSeams.get(seamKey(seam));
      assert.deepEqual(seam.from, opposite.to);
      assert.deepEqual(seam.to, opposite.from);
    }
  }
  const inconsistent = {
    locate: (x, y) => {
      const distance = (dx * (y - points[0][1]) - dy * (x - points[0][0])) / Math.hypot(dx, dy);
      return Math.abs(distance) <= spec.constructionTolerance ? -1 : distance > 0 ? -2 : 117;
    },
    gpuSnapshot: { clipSides: new Int32Array([-2, 117, -2, 118]) },
  };
  const splitter = createPracticalFacetSplitter({ spec, index: inconsistent });
  assert.throws(() => splitter.split(facet, [0, 1]), error =>
    error.code === 'PARTITION_FAILED' && error.message === 'Conflicting affected facet region witnesses');
  splitter.dispose();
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

test('records matching source-boundary evidence for a rounded-away cut sliver', async () => {
  const points = [
    [-61.810245651047985, -114.72665732130476], [26.29610940358656, -88.3119758827131],
    [26.315285686638532, -88.20182929779865], [-61.79106936799604, -114.61651073639032],
  ];
  const spec = {
    constructionTolerance: 4.5000906372070315e-7, tolerance: 0.05, clearance: 0.1,
    bounds: { min: [-200, -200, 0], max: [200, 200, 3] },
    graph: { points, edges: [{ a: 0, b: 1, buffer: true }, { a: 2, b: 3, buffer: true }] },
  };
  const side = (id, x, y) => {
    const a = points[id * 2], b = points[id * 2 + 1];
    return (b[0] - a[0]) * (y - a[1]) - (b[1] - a[1]) * (x - a[0]);
  };
  const index = {
    locate: (x, y) => side(0, x, y) < 0 ? 103 : side(1, x, y) < 0 ? 107 : -2,
    gpuSnapshot: { clipSides: [-2, 103, -2, 107] },
  };
  const z = 1.9689083099365234;
  const v = [-55.40046691894531, -112.70057678222656, z];
  const q = [-55.40045928955078, -112.70057678222656, z];
  const left = [-55.6004638671875, v[1], z], down = [v[0], -112.90057373046875, z];
  const right = [-55.200469970703125, v[1], z], up = [v[0], -112.50057983398438, z];
  for (const order of [[0, 1, 2], [2, 1, 0]]) {
    const splitter = createPracticalFacetSplitter({ spec, index });
    const facets = [[v, left, down], [down, right, v], [v, right, up]];
    const results = [];
    for (const id of order) results[id] = splitter.split(facets[id].flat(), id === 2 ? [1] : [0, 1]);
    const contact = results[1].contacts.find(item => item.sheetId === 1 && item.region === 107);
    const boundary = results[2].boundaries.find(item => item.region === 107 &&
      item.from.every((value, i) => value === v[i]) && item.to.every((value, i) => value === q[i]));
    assert.ok(contact && boundary);
    assert.deepEqual(contact.from, v);
    assert.deepEqual(contact.to, q);
    assert.notEqual(contact.facet, boundary.facet);
    assert.ok(results[0].seams.some(seam => seam.sheetId === 1 && seam.region === 107 && seam.to.every((value, i) => value === v[i])));
    assert.ok(results[2].seams.some(seam => seam.sheetId === 1 && seam.region === 107 && seam.from.every((value, i) => value === q[i])));
    const collector = createPracticalCapCollector({ spec, ledger: new ResourceLedger() });
    for (const result of results) collector.add(result.seams.filter(seam => seam.sheetId === 1 && seam.region === 107), {
      contacts: result.contacts.filter(item => item.region === 107),
      boundaries: result.boundaries.filter(item => item.region === 107),
    });
    const start = results[0].seams.find(seam => seam.sheetId === 1 && seam.region === 107).from;
    const end = results[2].seams.find(seam => seam.sheetId === 1 && seam.region === 107).to;
    const topStart = [start[0], start[1], z + 1], topEnd = [end[0], end[1], z + 1];
    collector.add([
      { sheetId: 1, region: 107, from: end, to: topEnd },
      { sheetId: 1, region: 107, from: topEnd, to: topStart },
      { sheetId: 1, region: 107, from: topStart, to: start },
    ]);
    const caps = [];
    await collector.finish({ async writeTriangles(region, positions) { caps.push({ region, positions }); } });
    assert.equal(caps.length, 1);
    assert.equal(caps[0].region, 107);
    assert.ok([...caps[0].positions].includes(q[0]));
    const positions = caps[0].positions;
    let reversedBoundary = 0;
    for (let i = 0; i < positions.length; i += 9) {
      const triangle = [0, 3, 6].map(offset => Array.from(positions.slice(i + offset, i + offset + 3)));
      for (let j = 0; j < 3; j++) {
        if (triangle[j].every((value, k) => value === q[k]) &&
            triangle[(j + 1) % 3].every((value, k) => value === v[k])) reversedBoundary++;
      }
    }
    assert.equal(reversedBoundary, 1);
    const fast = splitter.splitSimple(facets[2].flat(), 1, 1, true, [-2, 107]);
    assert.ok(fast.boundaries.some(item => item.region === 107 &&
      item.from.every((value, i) => value === v[i]) && item.to.every((value, i) => value === q[i])));
    collector.dispose();
    splitter.dispose();
  }
});
