import test from 'node:test';
import assert from 'node:assert/strict';
import { createPracticalProfile } from '../src/geometry/practical-profile.js';
import { visitStlFacets } from '../src/geometry/source-reader.js';
import { boxStl } from './fixtures.js';

test('profiling counts actual decoded facets and leaves unmeasured fields null', async () => {
  const profiler = createPracticalProfile();
  profiler.start('decoding-model');
  const decoded = await visitStlFacets(new Blob([boxStl()]), { profiler });
  profiler.end('decoding-model');
  const { stages } = profiler.snapshot();
  assert.equal(stages['decoding-model'].triangleVisits, decoded.triangles);
  assert.equal(decoded.triangles, 12);
  assert.ok(stages['decoding-model'].elapsedMs >= 0);
  assert.equal(stages['decoding-model'].gpuPassMs, null);
  assert.equal(stages['source-read'].triangleVisits, null);
  assert.ok(stages['source-read'].sourceReadMs >= 0);
});

test('profile records nested inclusive time and retains timing after errors', async () => {
  const profiler = createPracticalProfile();
  profiler.start('outer');
  profiler.start('inner');
  await assert.rejects(profiler.measure('inner', 'sourceReadMs', async () => { throw Error('failed'); }), /failed/);
  profiler.end('inner');
  profiler.end('outer');
  const { stages } = profiler.snapshot();
  assert.ok(stages.outer.elapsedMs >= stages.inner.elapsedMs);
  assert.ok(stages.inner.sourceReadMs >= 0);
  assert.equal(stages.outer.trianglesPerMs, null);
});


test('unavailable metrics stay null after a partial measurement', () => {
  const profiler = createPracticalProfile();
  profiler.add('compute', 'gpuPassMs', 1);
  profiler.invalidate('compute', 'gpuPassMs');
  profiler.add('compute', 'gpuPassMs', 2);
  assert.equal(profiler.snapshot().stages.compute.gpuPassMs, null);
});