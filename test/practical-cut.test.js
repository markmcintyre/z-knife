import test from 'node:test';
import assert from 'node:assert/strict';
import { runDirectCut } from '../src/geometry/practical-cut.js';

const file = new Blob(['fixture']);
const spec = { graph: { points: [], edges: [] }, paths: [], regions: [], bounds: { min:[0,0,0], max:[1,1,1] }, tolerance:.05, constructionTolerance:1e-9, clearance:0 };
test('rejects unsupported explicit classifier and batch before opening storage', async () => {
  await assert.rejects(runDirectCut({file,spec,batchTriangles:12345}), {code:'RESOURCE_LIMIT'});
  await assert.rejects(runDirectCut({file,spec,classifier:'invalid'}), {code:'RESOURCE_LIMIT'});
});
test('preflight preserves cancellation and invalid-input errors', async () => {
  const controller = new AbortController(); controller.abort();
  await assert.rejects(runDirectCut({file,spec,signal:controller.signal}), {code:'CANCELLED'});
  await assert.rejects(runDirectCut({file:null,spec}), {code:'INVALID_STL'});
  await assert.rejects(runDirectCut({file,spec:{}}), {code:'PARTITION_FAILED'});
});

test('rejects malformed model transforms before opening storage', async () => {
  const valid = { scaleX: 2, scaleY: 0.5, centerX: 10, centerY: -3 };
  for (const modelTransform of [
    {}, { ...valid, scaleX: 0 }, { ...valid, scaleY: -1 },
    { ...valid, scaleX: Infinity }, { ...valid, scaleY: NaN },
    { ...valid, centerX: Infinity }, { ...valid, centerY: NaN }, 'invalid'
  ]) await assert.rejects(runDirectCut({ file, spec, modelTransform }), { code: 'PARTITION_FAILED' });
});
