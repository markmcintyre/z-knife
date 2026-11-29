import test from 'node:test';
import assert from 'node:assert/strict';
import { nodeLocalSegments } from '../src/geometry/local-seam-noding.js';
import { ResourceLedger } from '../src/geometry/resources.js';

const node = edges => nodeLocalSegments({ edges, ledger: new ResourceLedger({ budget: 64 * 1024 * 1024 }), constructionTolerance: 1e-9 });

test('nodes crossings while preserving directed source edges', () => {
  const result = node([{ from: [-2, 0], to: [2, 0] }, { from: [0, -2], to: [0, 2] }]);
  assert.equal(result.length, 4);
  assert.equal(result.filter(edge => edge.from[0] === 0 && edge.from[1] === 0).length, 2);
  assert.equal(result.filter(edge => edge.to[0] === 0 && edge.to[1] === 0).length, 2);
});

test('nodes a T junction at its actual endpoint', () => {
  const result = node([{ from: [-2, 0], to: [2, 0] }, { from: [0, 0], to: [0, 2] }]);
  assert.equal(result.length, 3);
  assert.equal(result.filter(edge => edge.from[0] === 0 && edge.from[1] === 0).length, 2);
});

test('nodes nearly parallel proper crossings without unstable parameters', () => {
  const a = [0.18332983155269175, 0.07403905692044645];
  const c = [0.7853012068662792, 0.7935993140563369];
  const b = [0.6494033163812348, 0.6311551762919733];
  const d = [0.9943432745882187, 1.0434755875317314];
  const edges = [{ from: a, to: c, id: 'ac' }, { from: b, to: d, id: 'bd' }];
  for (const input of [edges, [...edges].reverse()]) {
    const result = node(input);
    for (const edge of edges) {
      const fragments = result.filter(fragment => fragment.id === edge.id);
      assert.ok(fragments.length >= 1);
      assert.deepEqual(fragments[0].from, edge.from);
      assert.deepEqual(fragments.at(-1).to, edge.to);
      for (let i = 0; i < fragments.length; i++) {
        assert.notDeepEqual(fragments[i].from, fragments[i].to);
        if (i) assert.deepEqual(fragments[i - 1].to, fragments[i].from);
      }
    }
    const first = result.filter(fragment => fragment.id === 'ac').flatMap(fragment => [fragment.from, fragment.to]);
    const second = result.filter(fragment => fragment.id === 'bd').flatMap(fragment => [fragment.from, fragment.to]);
    assert.ok(first.some(p => second.some(q => p[0] === q[0] && p[1] === q[1])));
  }
});

test('coalesces a crossing near an endpoint into the endpoint event', () => {
  const endpoint = [1, 0];
  const result = node([
    { from: [0, 0], to: endpoint, id: 'horizontal' },
    { from: [1 - 5e-10, -1], to: [1 - 5e-10, 1], id: 'vertical' },
  ]);
  const horizontal = result.filter(edge => edge.id === 'horizontal');
  const vertical = result.filter(edge => edge.id === 'vertical');
  assert.equal(horizontal.length, 1);
  assert.equal(vertical.length, 2);
  assert.deepEqual(vertical[0].to, endpoint);
  assert.deepEqual(vertical[1].from, endpoint);
});

test('rejects an ambiguous crowded representative bucket', () => {
  assert.throws(() => nodeLocalSegments({ constructionTolerance: .5, edges: [
    {from:[0,0],to:[4,1]}, {from:[.4,.4],to:[4,2]}, {from:[.45,.2],to:[4,3]},
  ] }), { code: 'PARTITION_FAILED' });
});

test('indexes many disjoint seam rings within the comparison bound', () => {
  for (const size of [8192, 16384, 32768]) {
    const edges = [];
    for (let i = 0; i < size / 4; i++) {
      const x = i * 3, a = [x,0], b = [x+1,0], c = [x+1,1], d = [x,1];
      edges.push({from:a,to:b},{from:b,to:c},{from:c,to:d},{from:d,to:a});
    }
    const stats = {}, result = nodeLocalSegments({ edges, ledger: new ResourceLedger({ budget: 512 * 1024 * 1024 }), constructionTolerance: 1e-9, stats });
    assert.equal(result.length, size);
    assert.ok(stats.lookups + stats.comparisons <= 64 * size * (Math.ceil(Math.log2(size)) + 1));
  }
});
