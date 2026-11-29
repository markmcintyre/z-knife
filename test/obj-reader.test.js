import test from 'node:test';
import assert from 'node:assert/strict';
import { visitSourceFacets } from '../src/geometry/source-reader.js';
import { createPracticalProfile } from '../src/geometry/practical-profile.js';

function workspace() {
  const files = new Map();
  return {
    files,
    async append(name, data) {
      const old = files.get(name) || new Uint8Array();
      const next = new Uint8Array(old.length + data.length);
      next.set(old); next.set(data, old.length); files.set(name, next);
    },
    async read(name, offset, length) { return files.get(name).slice(offset, offset + length); },
    async removeFile(name) { files.delete(name); },
  };
}
function obj(text) {
  const file = new Blob([text]);
  Object.defineProperty(file, 'name', { value: 'mesh.OBJ' });
  return file;
}
async function collect(file, storage = workspace()) {
  const batches = [];
  const result = await visitSourceFacets(file, { workspace: storage, onBatch: (values, first) => batches.push({ first, values: [...values] }) });
  return { ...result, batches };
}

const vertices = 'v 0 0 0\nv 2 0 0\nv 2 2 0\nv 1 1 0\nv 0 2 0\n';
test('triangulates concave indexed polygons and preserves winding with comments and attributes', async () => {
  const storage = workspace();
  const file = obj(`${vertices}vt 0 0\nvn 0 0 1\nusemtl ignored\nf -5/1/1 -4/1/1 -3/1/1 -2/1/1 -1/1/1 # concave\n`);
  const preview = await collect(file, storage);
  assert.equal(preview.triangles, 3);
  const values = preview.batches[0].values;
  let area = 0;
  for (let i = 0; i < values.length; i += 9) {
    const [ax, ay, , bx, by, , cx, cy] = values.slice(i, i + 9);
    const twice = (bx - ax) * (cy - ay) - (by - ay) * (cx - ax);
    assert.ok(twice > 0); area += twice / 2;
  }
  assert.equal(area, 3);
  assert.equal(storage.files.size, 0);
});

test('profiles decoded OBJ facets and bounded source reads', async () => {
  const profiler = createPracticalProfile(), storage = workspace();
  profiler.start('decoding-model');
  const result = await visitSourceFacets(obj(`${vertices}f 1 2 4\nf 1 4 5\n`), { workspace: storage, profiler });
  profiler.end('decoding-model');
  const { stages } = profiler.snapshot();
  assert.equal(result.triangles, 2);
  assert.equal(stages['decoding-model'].triangleVisits, 2);
  assert.ok(stages['source-read'].sourceReadMs >= 0);
  assert.equal(storage.files.size, 0);
});

test('supports vertex-only and vertex//normal indices and homogeneous coordinates', async () => {
  const file = obj('v 0 0 0 1\nv 2 0 0 2\nv 0 1 0\nvn 0 0 1\nf 1 2 3\nf -3//-1 -2//-1 -1//-1\n');
  const result = await collect(file);
  assert.equal(result.triangles, 2);
  assert.deepEqual(result.batches[0].values, [0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 1, 0]);
});

test('rejects malformed geometry and removes the temporary vertex table', async () => {
  for (const text of [
    'v NaN 0 0\nf 1 1 1', `${vertices}f 0 2 3`, `${vertices}f -6 2 3`,
    `${vertices}f 1/1 2/1 3/1`, `${vertices}f 1// 2// 3//`,
    `${vertices}f 1 2`, `${vertices}f 1 3 2 5`, 'v 0 0 0\nv 1 0 0\nv 1 1 1\nv 0 1 0\nf 1 2 3 4',
    `${vertices}l 1 2`, 'v 1 2 3 0\nf 1 1 1',
  ]) {
    const storage = workspace();
    await assert.rejects(collect(obj(text), storage), { code: 'INVALID_OBJ' });
    assert.equal(storage.files.size, 0);
  }
});

test('propagates consumer errors and cleans up', async () => {
  const storage = workspace();
  const failure = new Error('consumer failure');
  await assert.rejects(visitSourceFacets(obj(`${vertices}f 1 2 4`), { workspace: storage, onBatch() { throw failure; } }), error => error === failure);
  assert.equal(storage.files.size, 0);
});

test('streams bounded input slices and facet batches', async () => {
  class BoundedBlob extends Blob {
    get name() { return 'large.obj'; }
    arrayBuffer() { throw new Error('whole-file reads are forbidden'); }
    slice(start, end) {
      assert.ok(end - start <= 8 * 1024 * 1024);
      return super.slice(start, end);
    }
  }
  const file = new BoundedBlob(['v 0 0 0\nv 1 0 0\nv 0 1 0\n', 'f 1 2 3\n'.repeat(65537)]);
  const sizes = [];
  const result = await visitSourceFacets(file, {
    workspace: workspace(),
    onBatch: (values, first) => sizes.push([first, values.length / 9]),
  });
  assert.equal(result.triangles, 65537);
  assert.deepEqual(sizes, [[0, 65536], [65536, 1]]);
});
