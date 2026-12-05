import test from 'node:test';
import assert from 'node:assert/strict';
import { prepareCut } from '../src/geometry/prepare-cut.js';
import { ResourceLedger } from '../src/geometry/resources.js';
import { resolveSvgPaths } from '../src/svg/simple-svg.js';
import { fitPatternToBed, generatePatternSvg } from '../src/svg/patterns.js';
import { createPracticalSpatialIndex } from '../src/geometry/practical-spatial-index.js';
import { createPracticalFacetSplitter } from '../src/geometry/practical-facet-splitter.js';

const svg = body => `<svg xmlns="http://www.w3.org/2000/svg" viewBox="-50 -50 100 100">${body}</svg>`;
const bounds = { min: [-50,-50,-50], max: [50,50,50] };
const prepare = (body, options = {}) => prepareCut({ revision: 7, modelId: 'cube', bounds, svgText: svg(body), ...options });

test('nodes finite crossing paths and retains provenance in a cloneable snapshot', async () => {
  const spec = await prepare('<path id="a" d="M-60 0 L60 0"/><path id="b" d="M0 -60 L0 60"/>');
  assert.equal(spec.revision, 7); assert.equal(spec.modelId, 'cube');
  const center = spec.graph.points.findIndex(([x,y]) => Math.abs(x)<1e-10 && Math.abs(y)<1e-10);
  assert.ok(center >= 0);
  const incident = spec.graph.edges.filter(edge => edge.knife && (edge.a === center || edge.b === center));
  assert.equal(incident.length, 4);
  assert.deepEqual(new Set(incident.flatMap(edge => edge.pathIds)), new Set(spec.paths.map(path => path.id)));
  assert.equal(spec.regions.filter(region => region.retained).length, 4);
  assert.deepEqual(structuredClone(spec), spec);
});

test('clearance has flat butt ends and retains removed planar cells', async () => {
  const spec = await prepare('<path id="cut" d="M-10 0 L10 0"/>', { clearance: 0.2 });
  assert.ok(spec.bufferContours.length > 0);
  const points = spec.bufferContours.flat(), xs = points.map(p => p[0]), ys = points.map(p => p[1]);
  assert.ok(Math.abs(Math.min(...xs) + 10) < 1e-8 && Math.abs(Math.max(...xs) - 10) < 1e-8);
  assert.ok(Math.abs(Math.min(...ys) + .1) < 1e-8 && Math.abs(Math.max(...ys) - .1) < 1e-8);
  assert.ok(spec.regions.some(region => region.removed));
  assert.ok(spec.regions.some(region => region.retained));
});

test('outside paths remain reportable without a knife edge', async () => {
  const spec = await prepare('<path id="outside" d="M80 0 L90 0"/>');
  assert.equal(spec.paths.length, 1);
  assert.equal(spec.graph.edges.filter(edge => edge.knife).length, 0);
  assert.equal(spec.regions.filter(region => region.retained).length, 1);
});

test('enforces independent float64 construction precision and memory budget', async () => {
  await assert.rejects(prepare('<path d="M-1 0 L1 0"/>', { tolerance: 1e-12 }), { code: 'PRECISION_LIMIT' });
  await assert.rejects(prepare('<path d="M-1 0 L1 0"/>', { clearance: 1e-12 }), { code: 'PRECISION_LIMIT' });
  await assert.rejects(prepare('<path d="M-1 0 L1 0"/>', { ledger: new ResourceLedger({ budget: 1024 }) }), { code: 'RESOURCE_LIMIT' });
  await assert.rejects(prepare('<path d="M0 0 L0 0"/>'), { code: 'INVALID_SVG' });
});

test('transverse crossings and safe patterns need no precision adjustment', async () => {
  for (const body of ['<path d="M-60 0 L60 0"/>', '<path d="M-10 -10 L10 10"/>']) {
    for (const clearance of [0, 0.1]) {
      const spec = await prepare(body, { clearance });
      assert.deepEqual(spec.approximation, { offsetX: 0, offsetY: 0, distance: 0 });
      assert.deepEqual(spec.bounds, bounds);
    }
  }
});

test('moves boundary-collapsed sheets at every wall without moving model bounds', async () => {
  for (const clearance of [0, 0.1]) {
    const inset = clearance / 2 + 0.000001;
    const coordinate = 50 - inset;
    for (const body of [
      `<path d="M${coordinate} -20 L${coordinate} 20"/>`,
      `<path d="M${-coordinate} -20 L${-coordinate} 20"/>`,
      `<path d="M-20 ${coordinate} L20 ${coordinate}"/>`,
      `<path d="M-20 ${-coordinate} L20 ${-coordinate}"/>`,
    ]) {
      const original = resolveSvgPaths(svg(body), { modelBounds: bounds }).paths;
      const spec = await prepare(body, { clearance });
      const { offsetX, offsetY, distance } = spec.approximation;
      assert.ok(distance > 0 && distance <= 0.0125);
      assert.ok(Math.abs(distance - Math.hypot(offsetX, offsetY)) < 1e-12);
      assert.deepEqual(spec.bounds, bounds);
      for (const edge of spec.graph.edges.filter(edge => clearance > 0 ? edge.buffer : edge.knife)) {
        const a = spec.graph.points[edge.a], b = spec.graph.points[edge.b];
        for (const axis of [0, 1]) for (const wall of [bounds.min[axis], bounds.max[axis]]) {
          const collapsed = Math.fround(a[axis]) === Math.fround(wall) &&
            Math.fround(b[axis]) === Math.fround(wall) &&
            Math.abs(a[1 - axis] - b[1 - axis]) > spec.constructionTolerance;
          assert.equal(collapsed, false);
        }
      }
      for (let i = 0; i < original.length; i++) {
        assert.equal(spec.paths[i].id, original[i].id);
        assert.equal(spec.paths[i].closed, original[i].closed);
        for (let j = 0; j < original[i].points.length; j++) {
          assert.ok(Math.abs(spec.paths[i].points[j][0] - original[i].points[j][0] - offsetX) < 1e-12);
          assert.ok(Math.abs(spec.paths[i].points[j][1] - original[i].points[j][1] - offsetY) < 1e-12);
        }
      }
    }
  }
});

test('uniform correction preserves shared path junctions and does not accumulate in editable offsets', async () => {
  const body = '<path id="wall" d="M-49.999999 -20 L-49.999999 0 L-49.999999 20"/><path id="branch" d="M-49.999999 0 L0 0"/>';
  const first = await prepare(body);
  assert.ok(first.approximation.distance > 0);
  assert.deepEqual(first.paths[0].points[1], first.paths[1].points[0]);
  const junction = first.graph.points.findIndex(point => Math.hypot(
    point[0] - first.paths[1].points[0][0], point[1] - first.paths[1].points[0][1]) < first.constructionTolerance);
  assert.ok(junction >= 0);
  assert.ok(first.graph.edges.filter(edge => edge.knife && (edge.a === junction || edge.b === junction)).length >= 3);
  const transform = { scale: 1, offsetX: 1, offsetY: 2 };
  const changed = await prepare(body, { svgTransform: transform });
  const direct = resolveSvgPaths(svg(body), { modelBounds: bounds, svgTransform: transform }).paths;
  assert.deepEqual(changed.svgTransform, transform);
  for (let i = 0; i < direct.length; i++) for (let j = 0; j < direct[i].points.length; j++) {
    assert.ok(Math.abs(changed.paths[i].points[j][0] - direct[i].points[j][0] - changed.approximation.offsetX) < 1e-12);
    assert.ok(Math.abs(changed.paths[i].points[j][1] - direct[i].points[j][1] - changed.approximation.offsetY) < 1e-12);
  }
});

test('unrepresentable boundary precision fails without changing model bounds', async () => {
  const largeBounds = { min: [1e9, 1e9, 0], max: [1e9 + 100, 1e9 + 100, 1] };
  const before = structuredClone(largeBounds);
  const ledger = new ResourceLedger();
  await assert.rejects(prepareCut({
    revision: 1, modelId: 'large', bounds: largeBounds,
    svgText: svg('<path d="M49 -20 L49 20"/>'), tolerance: 0.05, ledger,
  }), { code: 'PRECISION_LIMIT' });
  assert.deepEqual(largeBounds, before);
  assert.equal(ledger.live.size, 0);
});

test('generated desktop hexagon deterministically corrects the captured facet', async () => {
  const modelBounds = { min: [-89.30000305175781, -125, 0], max: [410.70001220703125, 575, 1.9199999570846558] };
  const originalBounds = structuredClone(modelBounds);
  const { sideLength } = fitPatternToBed({ pattern: 'hexagon', bedWidth: 250, bedDepth: 250, rotation: 0 });
  const svgText = generatePatternSvg({ bounds: modelBounds, pattern: 'hexagon', sideLength, rotation: 0 });
  const options = { revision: 1, modelId: 'captured', bounds: modelBounds, svgText, clearance: 0.1 };
  const spec = await prepareCut(options);
  const again = await prepareCut(options);
  assert.ok(spec.approximation.distance > 0 && spec.approximation.distance <= 0.0125);
  assert.deepEqual(again.approximation, spec.approximation);
  assert.deepEqual(again.graph, spec.graph);
  assert.deepEqual(spec.bounds, originalBounds);
  assert.deepEqual(modelBounds, originalBounds);
  const originalPaths = resolveSvgPaths(svgText, { modelBounds }).paths;
  for (let i = 0; i < originalPaths.length; i++) for (let j = 0; j < originalPaths[i].points.length; j++) {
    assert.ok(Math.abs(spec.paths[i].points[j][0] - originalPaths[i].points[j][0] - spec.approximation.offsetX) < 1e-10);
    assert.ok(Math.abs(spec.paths[i].points[j][1] - originalPaths[i].points[j][1] - spec.approximation.offsetY) < 1e-10);
  }
  const facet = Float64Array.from([
    410.3888854980469, 8.466670989990234, 0.7999999523162842,
    410.70001220703125, 8.466670989990234, 0.9599999785423279,
    410.70001220703125, 8.777777671813965, 0.9599999785423279,
  ]);
  const ledger = new ResourceLedger();
  const index = createPracticalSpatialIndex({ spec, ledger });
  const splitter = createPracticalFacetSplitter({ spec, index, ledger });
  try {
    const edges = index.queryBounds(facet[0], facet[1], facet[3], facet[7]);
    assert.ok(edges.length > 0);
    const { fragments, seams } = splitter.split(facet, edges);
    assert.ok(fragments.length > 0);
    assert.ok(seams.length > 0);
    for (const { positions } of fragments) {
      assert.ok(Array.from(positions).every(Number.isFinite));
      const [ax, ay, az, bx, by, bz, cx, cy, cz] = positions;
      assert.ok(Math.hypot((by-ay)*(cz-az)-(bz-az)*(cy-ay), (bz-az)*(cx-ax)-(bx-ax)*(cz-az), (bx-ax)*(cy-ay)-(by-ay)*(cx-ax)) > 0);
    }
  } finally {
    splitter.dispose();
    index.dispose();
  }
  assert.equal(ledger.live.size, 0);
});
