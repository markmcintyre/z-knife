import test from 'node:test';
import assert from 'node:assert/strict';
import { ResourceLedger } from '../src/geometry/resources.js';
import { createPracticalCapCollector } from '../src/geometry/practical-cap-collector.js';

const spec = { constructionTolerance: 1e-8, tolerance: 0.05, graph: {
  points: [[0,0],[1,0],[1,1]],
  edges: [{ a: 0, b: 1, knife: true, pathIds: ['cut'] }, { a: 1, b: 2, knife: true, pathIds: ['cut'] }],
} };
const edge = (sheetId, region, from, to) => ({ sheetId, region, from, to });
const collect = () => createPracticalCapCollector({ spec, ledger: new ResourceLedger() });
const sink = () => { const triangles = []; return { triangles, async writeTriangles(region, positions) { triangles.push({ region, positions }); } }; };

test('writes opposing caps from directed source boundaries', async () => {
  const collector = collect(), writer = sink();
  const ring = [[0,0,0],[1,0,0],[1,0,1],[0,0,1]];
  for (let i = 0; i < 4; i++) {
    collector.add([edge(0, 0, ring[i], ring[(i+1)%4]), edge(0, 1, ring[(i+1)%4], ring[i])]);
  }
  await collector.finish(writer);
  assert.deepEqual(writer.triangles.map(x => x.region), [0,1]);
  assert.equal(writer.triangles[0].positions.length, 18);
  assert.equal(writer.triangles[1].positions.length, 18);
  collector.dispose();
});

test('closes matching finite sheet junction material intervals', async () => {
  const collector = collect(), writer = sink();
  const a = [0,0,0], b = [1,0,0], c = [1,1,0], A = [0,0,1], B = [1,0,1], C = [1,1,1];
  collector.add([edge(0,0,a,b), edge(0,0,B,A), edge(0,0,A,a), edge(1,0,b,c), edge(1,0,c,C), edge(1,0,C,B)]);
  await collector.finish(writer);
  assert.equal(writer.triangles.length, 2);
  collector.dispose();
});

test('rejects an unmatched finite junction and an open source seam', async () => {
  const collector = collect();
  collector.add([edge(0,0,[0,0,0],[1,0,0]), edge(0,0,[1,0,1],[0,0,1]), edge(0,0,[0,0,1],[0,0,0])]);
  await assert.rejects(collector.finish(sink()), error => error.code === 'PARTITION_FAILED');
  collector.dispose();
  const other = collect();
  other.add([edge(0,0,[0.5,0,0],[1,0,0])]);
  await assert.rejects(other.finish(sink()), error => error.code === 'PARTITION_FAILED');
  other.dispose();
});

test('rejects unproven same-region finite slits instead of dropping them', async () => {
  const collector = collect(), a = [0,0,0], b = [1,0,0];
  collector.add([edge(0,0,a,b), edge(0,0,b,a)]);
  await assert.rejects(collector.finish(sink()), error => error.code === 'PARTITION_FAILED');
  collector.dispose();
});

test('canonicalizes coincident float32 seam endpoints and removes collapsed contacts', async () => {
  const collector = collect(), writer = sink();
  const near = 1 + 2 ** -26;
  collector.add([
    edge(0, 0, [0,0,0], [1,0,0]),
    edge(0, 0, [near,0,0], [1,0,1]),
    edge(0, 0, [1,0,1], [0,0,1]),
    edge(0, 0, [0,0,1], [0,0,0]),
    edge(0, 0, [1,0,0], [near,0,0]),
  ]);
  await collector.finish(writer);
  assert.equal(writer.triangles.length, 1);
  assert.equal(writer.triangles[0].positions.length, 18);
  assert.ok([...writer.triangles[0].positions].every(value => Math.fround(value) === value));
  assert.ok(collector.stats().roundedSeamEndpoints > 0);
  assert.equal(collector.stats().removedCollapsedSeamEdges, 1);
  collector.dispose();
});

test('collapsed contacts do not conceal an open seam', async () => {
  const collector = collect();
  collector.add([
    edge(0, 0, [0.5,0,0], [0.75,0,0]),
    edge(0, 0, [1,0,0], [1 + 2 ** -26,0,0]),
  ]);
  await assert.rejects(collector.finish(sink()), error => error.code === 'PARTITION_FAILED');
  collector.dispose();
});

test('preserves a float32 collinear seam chain despite normalized projection roundoff', async () => {
  const t = -0.7882376832098565;
  const diagonalSpec = { ...spec, graph: {
    points: [[t, 2*t], [t+3, 2*(t+3)]],
    edges: [{ a: 0, b: 1, knife: true, pathIds: ['diagonal'] }],
  } };
  const ring = [[0,0,0], [1,2,1], [2,4,2], [2,4,4], [0,0,2]];
  // The former normalized dot-product projection gives this exactly
  // collinear chain a nonzero 2D determinant.
  const [a,b] = diagonalSpec.graph.points;
  const dx = b[0]-a[0], dy = b[1]-a[1], length = Math.hypot(dx,dy);
  const u = p => (p[0]-a[0])*(dx/length) + (p[1]-a[1])*(dy/length);
  assert.notEqual(u(ring[0]) - 2*u(ring[1]) + u(ring[2]), 0);
  const collector = createPracticalCapCollector({ spec: diagonalSpec, ledger: new ResourceLedger() }), writer = sink();
  for (let i = 0; i < ring.length; i++) collector.add([edge(0, 0, ring[i], ring[(i+1)%ring.length])]);
  await collector.finish(writer);
  assert.equal(writer.triangles.length, 1);
  const positions = writer.triangles[0].positions, edges = new Map();
  const pointKey = p => p.join(',');
  for (let i = 0; i < positions.length; i += 9) {
    const p = Array.from(positions.slice(i, i+3)), q = Array.from(positions.slice(i+3, i+6)), r = Array.from(positions.slice(i+6, i+9));
    const ab = q.map((v,j) => v-p[j]), ac = r.map((v,j) => v-p[j]);
    assert.ok(Math.hypot(ab[1]*ac[2]-ab[2]*ac[1], ab[2]*ac[0]-ab[0]*ac[2], ab[0]*ac[1]-ab[1]*ac[0]) > 0);
    for (const [from,to] of [[p,q],[q,r],[r,p]]) {
      const id = [pointKey(from),pointKey(to)].sort().join('/');
      const item = edges.get(id) ?? [];
      item.push(`${pointKey(from)}/${pointKey(to)}`); edges.set(id, item);
    }
  }
  for (let i = 0; i < ring.length; i++) {
    const from = pointKey(ring[i]), to = pointKey(ring[(i+1)%ring.length]);
    const id = [from,to].sort().join('/');
    assert.deepEqual(edges.get(id), [`${to}/${from}`]);
    edges.delete(id);
  }
  for (const entries of edges.values()) {
    assert.equal(entries.length, 2);
    assert.equal(entries[0], entries[1].split('/').reverse().join('/'));
  }
  collector.dispose();
});

test('rejects distinct output seam vertices that collide in the sheet projection', async () => {
  const collector = collect(), writer = sink();
  const ring = [[0,0,0], [0.5,0,0], [0.5,2**-23,0], [1,0,1], [0,0,1]];
  for (let i = 0; i < ring.length; i++) collector.add([edge(0, 0, ring[i], ring[(i+1)%ring.length])]);
  await assert.rejects(collector.finish(writer), error => error.code === 'PRECISION_LIMIT');
  assert.equal(writer.triangles.length, 0);
  collector.dispose();
});

test('rejects a zero-area output seam instead of publishing a cap', async () => {
  const collector = collect(), writer = sink();
  const ring = [[0,0,0], [0.5,0,0.5], [1,0,1]];
  for (let i = 0; i < ring.length; i++) collector.add([edge(0, 0, ring[i], ring[(i+1)%ring.length])]);
  await assert.rejects(collector.finish(writer), error => error.code === 'PARTITION_FAILED');
  assert.equal(writer.triangles.length, 0);
  collector.dispose();
});
