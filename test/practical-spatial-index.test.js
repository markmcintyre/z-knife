import test from 'node:test';
import assert from 'node:assert/strict';
import { createPracticalSpatialIndex } from '../src/geometry/practical-spatial-index.js';
import { ResourceLedger } from '../src/geometry/resources.js';
import { prepareCut } from '../src/geometry/prepare-cut.js';

function snapshot() {
  const points = [[0, 0], [5, 0], [10, 0], [10, 10], [5, 10], [0, 10]];
  const pairs = [[0, 1], [1, 2], [2, 3], [3, 4], [4, 5], [5, 0], [1, 4]];
  const edges = pairs.map(([a, b], i) => ({ a, b, bounds: i < 6, knife: i === 6, buffer: false, pathIds: [] }));
  const boundary = (edge, from, to) => ({ edge, from, to });
  const regions = [
    { id: 0, retained: true, removed: false, rings: [[0, 1, 4, 5]], boundarySegments: [boundary(0, 0, 1), boundary(6, 1, 4), boundary(4, 4, 5), boundary(5, 5, 0)] },
    { id: 1, retained: true, removed: false, rings: [[1, 2, 3, 4]], boundarySegments: [boundary(1, 1, 2), boundary(2, 2, 3), boundary(3, 3, 4), boundary(6, 4, 1)] },
  ];
  return { bounds: { min: [0, 0, 0], max: [10, 10, 10] }, constructionTolerance: 1e-8, graph: { points, edges }, regions };
}

const triangle = (...xy) => xy.flatMap(([x, y]) => [x, y, 0]);

test('indexes regions, finite contacts, and bounds-only projected facets', () => {
  const ledger = new ResourceLedger();
  const index = createPracticalSpatialIndex({ spec: snapshot(), ledger });
  assert.equal(index.locate(2, 4), 0);
  assert.equal(index.locate(8, 4), 1);
  assert.equal(index.locate(5, 4), -1);
  assert.equal(index.locate(2, 0), 0);
  assert.equal(index.locate(5, 0), -1);
  assert.deepEqual(index.queryBounds(5, 4, 5, 4), [6]);
  assert.deepEqual(index.queryBounds(0, 0, 1, 1), []);
  const positions = new Float64Array([
    ...triangle([1, 1], [2, 1], [1, 2]),
    ...triangle([8, 1], [9, 1], [8, 2]),
    ...triangle([4, 1], [5, 1], [4, 2]),
    ...triangle([0, 2], [0, 3], [0, 4]),
    ...triangle([5, 2], [5, 3], [5, 4]),
  ]);
  assert.deepEqual([...index.classifyBatch(positions)], [0, 1, -1, 0, -1]);
  const gpu = index.gpuSnapshot;
  assert.ok(gpu.errorBound >= 32 * 2 ** -23 + 1e-9);
  const label = (x, y) => gpu.labels[Math.floor((y - gpu.originY) / gpu.scale * gpu.gridSize) * gpu.width + Math.floor((x - gpu.originX) / gpu.scale * gpu.gridSize)];
  assert.equal(label(2, 4), 0);
  assert.equal(label(8, 4), 1);
  assert.equal(label(5, 4), -1);
  index.dispose();
  assert.equal(ledger.live.size, 0);
});

test('removed regions retain conservative labels and queries never truncate', () => {
  const spec = snapshot();
  spec.regions[1].retained = false;
  spec.regions[1].removed = true;
  for (let i = 0; i < 200; i++) spec.graph.edges.push({ ...spec.graph.edges[6] });
  const index = createPracticalSpatialIndex({ spec });
  assert.equal(index.queryBounds(5, 1, 5, 2).length, 201);
  assert.equal(index.locate(8, 4), -2);
  assert.equal(index.classifyBatch(new Float64Array(triangle([8, 1], [9, 1], [8, 2])))[0], -2);
  index.dispose();
});

test('spatial index accounts and releases its reservation on errors', () => {
  const ledger = new ResourceLedger({ budget: 1024 });
  assert.throws(() => createPracticalSpatialIndex({ spec: snapshot(), ledger }), { code: 'RESOURCE_LIMIT' });
  assert.equal(ledger.live.size, 0);
});

test('keeps translated float64 construction tolerance separate from GPU ambiguity', () => {
  const spec = snapshot(), shift = 1e9;
  for (const point of spec.graph.points) { point[0] += shift; point[1] += shift; }
  for (const corner of [spec.bounds.min, spec.bounds.max]) { corner[0] += shift; corner[1] += shift; }
  spec.constructionTolerance = shift * 32 * Number.EPSILON;
  const original = spec.constructionTolerance, index = createPracticalSpatialIndex({ spec }), gpu = index.gpuSnapshot;
  assert.equal(spec.constructionTolerance, original);
  assert.ok(gpu.errorBound >= 32 * 2 ** -23 + original / gpu.scale);
  const x = shift + 5, y = shift + 4;
  const cell = Math.floor((y-gpu.originY)/gpu.scale*gpu.gridSize)*gpu.width + Math.floor((x-gpu.originX)/gpu.scale*gpu.gridSize);
  assert.equal(gpu.labels[cell], -1);
  index.dispose();
});

test('diagonal sheet bounds do not classify distant facets as contacts', async () => {
  const bounds={min:[-50,-50,-50],max:[50,50,50]};
  const spec=await prepareCut({revision:1,modelId:'cube',bounds,svgText:'<svg viewBox=\"-50 -50 100 100\"><path d=\"M-60 -60 L60 60\"/></svg>'});
  const index=createPracticalSpatialIndex({spec});
  assert.notEqual(index.locate(16,-50), -1);
  assert.deepEqual(index.queryBounds(15,-50,17,-49), []);
  assert.ok(index.queryBounds(49,-50,50,-49).length > 0);
  index.dispose();
});

test('clearance centerline is removed material, not a retained cut boundary', async () => {
  const bounds={min:[-50,-50,-50],max:[50,50,50]};
  const spec=await prepareCut({revision:1,modelId:'cube',bounds,clearance:.2,svgText:'<svg viewBox=\"-50 -50 100 100\"><path d=\"M0 -60 L0 60\"/></svg>'});
  const index=createPracticalSpatialIndex({spec});
  assert.equal(index.locate(0,-33), -2);
  assert.deepEqual(index.queryBounds(0,-34,0,-32), []);
  assert.deepEqual(index.queryBounds(-.05,-50,.05,-50), []);
  index.dispose();
});
