import test from 'node:test';
import assert from 'node:assert/strict';
import { ResourceLedger } from '../src/geometry/resources.js';
import { monotoneDiagonals } from '../src/geometry/monotone-sweep.js';
import { triangulateMonotone } from '../src/geometry/monotone-triangulate.js';

const k = p => p.join(',');
const edge = (a,b) => [k(a),k(b)].sort().join('/');

test('triangulates a monotone boundary without losing collinear subdivisions', () => {
  const points = [[0,0],[1,0],[2,0],[2,1],[2,2],[0,2]], indices = points.map((_, i) => i);
  for (const order of [indices, indices.slice().reverse()]) {
    const triangles = triangulateMonotone({ points, indices: order, constructionTolerance: 1e-9 });
    const edges = new Map(); let area = 0;
    for (const [a,b,c] of triangles) {
      area += Math.abs((b[0]-a[0])*(c[1]-a[1])-(b[1]-a[1])*(c[0]-a[0])) / 2;
      for (const [p,q] of [[a,b],[b,c],[c,a]]) { const key = edge(p,q); edges.set(key, (edges.get(key) ?? 0) + 1); }
    }
    assert.equal(area, 4);
    for (let i = 0; i < points.length; i++) assert.equal(edges.get(edge(points[i], points[(i+1)%points.length])), 1);
  }
});

test('sweep bridges a rectangular hole using original vertices', () => {
  const points = [[0,0],[10,0],[10,10],[0,10],[3,3],[3,7],[7,7],[7,3]];
  const diagonals = monotoneDiagonals({ points, rings: [[0,1,2,3],[4,5,6,7]], ledger: new ResourceLedger(), constructionTolerance: 1e-9 });
  assert.ok(diagonals.some(([a,b]) => (a < 4) !== (b < 4)));
  for (const [a,b] of diagonals) assert.ok(Number.isInteger(a) && Number.isInteger(b) && a !== b && a >= 0 && b >= 0 && a < points.length && b < points.length);
});
