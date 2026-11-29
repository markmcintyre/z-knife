import test from 'node:test';
import assert from 'node:assert/strict';
import { localRingParents } from '../src/geometry/local-ring-containment.js';
import { ResourceLedger } from '../src/geometry/resources.js';

const parents = rings => [...localRingParents({ rings, ledger: new ResourceLedger() })];
test('finds immediate parents for nested and unrelated rings', () => {
  const outer = [[0,0],[10,0],[10,10],[0,10]], hole = [[2,2],[2,8],[8,8],[8,2]], island = [[3,3],[7,3],[7,7],[3,7]], separate = [[12,0],[14,0],[14,4],[12,4]];
  assert.deepEqual(parents([outer,hole,island,separate]), [-1,0,1,-1]);
});
test('separates exterior regions touching at a vertex and assigns an interior hole', () => {
  const first = [[0,0],[2,0],[2,2],[0,2]], second = [[2,2],[4,2],[4,4],[2,4]], hole = [[.5,.5],[.5,1.5],[1.5,1.5],[1.5,.5]];
  assert.deepEqual(parents([first,second,hole]), [-1,-1,0]);
});
