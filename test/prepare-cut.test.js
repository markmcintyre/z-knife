import test from 'node:test';
import assert from 'node:assert/strict';
import { prepareCut } from '../src/geometry/prepare-cut.js';
import { ResourceLedger } from '../src/geometry/resources.js';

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
