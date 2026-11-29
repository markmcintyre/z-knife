import test from 'node:test';
import assert from 'node:assert/strict';
import { stitchLocalSeams, validateLocalCap } from '../src/geometry/local-seams.js';
import { ResourceLedger } from '../src/geometry/resources.js';

const edges = rings => rings.flatMap(ring => ring.map((from, i) => ({ from, to: ring[(i + 1) % ring.length] })));
const stitch = items => stitchLocalSeams({ edges: items, ledger: new ResourceLedger({ budget: 512 * 1024 * 1024 }), constructionTolerance: 1e-9, tolerance: 0.05 });
const area = triangles => triangles.reduce((sum, [a,b,c]) => sum + Math.abs((b[0]-a[0])*(c[1]-a[1])-(b[1]-a[1])*(c[0]-a[0])) / 2, 0);

test('closes a seam with a hole and preserves its boundary', () => {
  const result = stitch(edges([[[0,0],[10,0],[10,10],[0,10]], [[3,3],[3,7],[7,7],[7,3]]]));
  assert.equal(result.rings.length, 2);
  assert.equal(area(result.triangles), 84);
});

test('rejects an open seam instead of publishing a cap', () => {
  const boundary = edges([[[0,0],[10,0],[10,10],[0,10]]]); boundary.pop();
  assert.throws(() => stitch(boundary), { code: 'PARTITION_FAILED' });
});

test('rejects a cap whose boundary differs from the source seam', () => {
  const ring = [[0,0],[2,0],[2,2],[0,2]], boundary = edges([ring]);
  assert.throws(() => validateLocalCap(boundary, [[[0,0],[2,0],[2,2]], [[0,0],[2,2],[0,1.9]]]), { code: 'PARTITION_FAILED' });
});

test('closes two exterior sectors sharing a resolved junction', () => {
  const result = stitch(edges([[[0,0],[1,0],[1,1],[0,1]], [[1,1],[2,1],[2,2],[1,2]]]));
  assert.equal(area(result.triangles), 2);
});

test('closes a hole and a resolved junction in the same seam', () => {
  const result = stitch(edges([[[0,0],[4,0],[4,4],[0,4]], [[4,4],[8,4],[8,8],[4,8]], [[1,1],[1,2],[2,2],[2,1]]]));
  assert.equal(area(result.triangles), 31);
});

test('large seams, nested holes, contours and high-valence junctions use bounded indexed work', () => {
  for (const target of [8192, 16384, 32768]) for (const kind of ['disjoint','nested','contour','junction']) {
    let segments = [];
    if (kind === 'contour') {
      const ring = Array.from({length:target}, (_,i) => [Math.cos(2*Math.PI*i/target), Math.sin(2*Math.PI*i/target)]);
      segments = edges([ring]);
    } else if (kind === 'junction') {
      const count = Math.floor(target / 3), rings = [];
      for (let i=0;i<count;i++) {
        const a=2*Math.PI*i/count, b=a+Math.PI/count;
        rings.push([[0,0],[Math.cos(a),Math.sin(a)],[Math.cos(b),Math.sin(b)]]);
      }
      segments = edges(rings);
    } else {
      const rings = [];
      for (let i=0;i<target/4;i++) {
        const d=(target/4-i)*2, x=i*3;
        const ring = kind === 'nested' ? [[-d,-d],[d,-d],[d,d],[-d,d]] : [[x,0],[x+1,0],[x+1,1],[x,1]];
        if (kind === 'nested' && i%2) ring.reverse();
        rings.push(ring);
      }
      segments = edges(rings);
    }
    const stats = {}, n = segments.length;
    const result = stitchLocalSeams({ edges: segments, ledger: new ResourceLedger({budget:512*1024*1024}), constructionTolerance: kind === 'contour' || kind === 'junction' ? 1e-12 : 1e-9, tolerance: 0.05, stats });
    assert.ok(result.triangles.length > 0);
    assert.ok(stats.comparisons + stats.lookups <= 64*n*(Math.ceil(Math.log2(n))+1), `${kind} ${n}: operation bound exceeded`);
  }
});
