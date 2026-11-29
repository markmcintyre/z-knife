import test from 'node:test';
import assert from 'node:assert/strict';
import { validateMesh } from '../src/geometry/mesh-io.js';
import { makeBoxMesh } from './fixtures.js';

test('float32 indexed validation matches float64 and still rejects invalid topology', () => {
  const mesh = makeBoxMesh([-2, -3, -4], [7, 5, 6]);
  const compact = { positions: Float32Array.from(mesh.positions), triangles: mesh.triangles };
  assert.deepEqual(validateMesh(compact), validateMesh(mesh));
  const invalid = { positions: compact.positions, triangles: compact.triangles.slice(3) };
  assert.throws(() => validateMesh(invalid), { code: 'INVALID_STL' });
});

test('worker preserves every source facet in bounded preview chunks', async () => {
  const previousSelf = globalThis.self;
  let listener, response;
  globalThis.self = {
    addEventListener(type, handler) { if (type === 'message') listener = handler; },
    postMessage(message) { if (message.ok !== undefined) response = message; },
  };
  try {
    await import('../src/workers/geometry-worker.js');
    const makeFile = count => {
      const bytes = new ArrayBuffer(84 + 50 * count);
      const view = new DataView(bytes);
      view.setUint32(80, count, true);
      for (let face = 0; face < count; face++) {
        const x = face % 2 ? 100 : 0;
        const start = 84 + face * 50 + 12;
        for (let vertex = 0; vertex < 3; vertex++) {
          view.setFloat32(start + vertex * 12, x + (vertex === 1 ? 1 : 0), true);
          view.setFloat32(start + vertex * 12 + 4, vertex === 2 ? 1 : 0, true);
        }
      }
      return new Blob([bytes]);
    };
    const load = async file => {
      response = null;
      await listener({ data: { id: 1, type: 'load', file } });
      assert.equal(response.ok, true, response.error?.message);
      return response.result;
    };
    const small = await load(makeFile(2));
    assert.equal(small.metadata.previewReduced, false);
    assert.equal(small.metadata.previewTriangles, 2);
    assert.equal(small.chunks[0].positions.length, 18);
    assert.deepEqual(small.metadata.bounds, { min: [0, 0, 0], max: [101, 1, 0] });

    const file = makeFile(256001);
    const large = await load(file);
    assert.equal(large.metadata.triangles, 256001);
    assert.equal(large.metadata.previewReduced, false);
    assert.equal(large.metadata.previewTriangles, 256001);
    assert.deepEqual(large.metadata.bounds, small.metadata.bounds);
    let face = 0;
    for (const chunk of large.chunks) {
      assert.ok(chunk.positions.length <= 65536 * 9);
      for (let i = 0; i < chunk.positions.length; i += 9, face++) {
        const x = face % 2 ? 100 : 0;
        assert.deepEqual(Array.from(chunk.positions.subarray(i, i + 9)), [x, 0, 0, x + 1, 0, 0, x, 1, 0]);
      }
    }
    assert.equal(face, 256001);
    assert.equal(file.size, 84 + 50 * 256001);
  } finally {
    if (previousSelf === undefined) delete globalThis.self;
    else globalThis.self = previousSelf;
  }
});

