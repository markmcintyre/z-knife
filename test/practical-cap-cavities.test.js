import test from 'node:test';
import assert from 'node:assert/strict';
import { ResourceLedger } from '../src/geometry/resources.js';
import { createPracticalCapCollector } from '../src/geometry/practical-cap-collector.js';
import { triangulateLocalRings } from '../src/geometry/local-seam-caps.js';

const spec = { constructionTolerance: 1e-8, tolerance: 0.05, graph: { points: [[0,0],[4,0]], edges: [{ a: 0, b: 1, knife: true, pathIds: ['cut'] }] } };
const ring = (collector, vertices) => collector.add(vertices.map((from, i) => ({ sheetId: 0, region: 0, from, to: vertices[(i+1)%vertices.length] })));
const area = positions => {
  let total = 0;
  for (let i = 0; i < positions.length; i += 9) total += Math.abs((positions[i+3]-positions[i])*(positions[i+8]-positions[i+2])-(positions[i+5]-positions[i+2])*(positions[i+6]-positions[i])) / 2;
  return total;
};

test('preserves a cavity in the actual sheet cross section', async () => {
  const collector = createPracticalCapCollector({ spec, ledger: new ResourceLedger() }), written = [];
  ring(collector, [[0,0,0],[4,0,0],[4,0,4],[0,0,4]]);
  ring(collector, [[1,0,1],[1,0,3],[3,0,3],[3,0,1]]);
  await collector.finish({ async writeTriangles(region, positions) { written.push({ region, positions }); } });
  assert.equal(written.length, 1);
  assert.equal(area(written[0].positions), 12);
  collector.dispose();
});

test('retains separate vertically stacked material intervals', async () => {
  const collector = createPracticalCapCollector({ spec, ledger: new ResourceLedger() }), written = [];
  ring(collector, [[0,0,0],[4,0,0],[4,0,1],[0,0,1]]);
  ring(collector, [[0,0,2],[4,0,2],[4,0,3],[0,0,3]]);
  await collector.finish({ async writeTriangles(region, positions) { written.push({ region, positions }); } });
  assert.equal(written.length, 1);
  assert.equal(area(written[0].positions), 8);
  collector.dispose();
});

test('rounds shared cavity seam endpoints before triangulating the hole', async () => {
  const collector = createPracticalCapCollector({ spec, ledger: new ResourceLedger() }), written = [];
  ring(collector, [[0,0,0],[4,0,0],[4,0,4],[0,0,4]]);
  const hole = [[1,0,1],[1,0,3],[3,0,3],[3,0,1]];
  collector.add(hole.map((from, i) => {
    const to = hole[(i+1)%hole.length];
    return { sheetId: 0, region: 0, from, to: [to[0] + 2 ** -26, to[1], to[2]] };
  }));
  await collector.finish({ async writeTriangles(region, positions) { written.push({ region, positions }); } });
  assert.equal(area(written[0].positions), 12);
  assert.equal(collector.stats().roundedSeamEndpoints, 4);
  assert.equal(collector.stats().removedDegenerateCapTriangles, 0);
  collector.dispose();
});

test('triangulates a small square at large coordinates', () => {
  const triangulate = origin => triangulateLocalRings({
    rings: [[[origin,origin],[origin+1,origin],[origin+1,origin+1],[origin,origin+1]]],
    ledger: new ResourceLedger(), constructionTolerance: 1e-8,
  });
  const total = triangles => triangles.reduce((sum, [a,b,c]) => {
    const twice = (b[0]-a[0])*(c[1]-a[1])-(b[1]-a[1])*(c[0]-a[0]);
    assert.ok(twice > 0);
    return sum + twice / 2;
  }, 0);
  const translated = triangulate(2 ** 30);
  assert.equal(translated.length, 2);
  assert.equal(total(translated), total(triangulate(0)));
  assert.equal(total(translated), 1);
});
