import test from 'node:test';
import assert from 'node:assert/strict';
import { visitStlFacets } from '../src/geometry/source-reader.js';
import { visitObjFacets } from '../src/geometry/obj-reader.js';
import { readStl, readIndexedStlFile } from '../src/geometry/mesh-io.js';
import { boxStl } from './fixtures.js';

async function collect(file) {
  const facets = [];
  const result = await visitStlFacets(file, { onBatch: (batch, first) => facets.push({ first, values: [...batch] }) });
  return { ...result, facets };
}

test('streams binary STL facets and rejects nonfinite coordinates', async () => {
  const bytes = new ArrayBuffer(134), view = new DataView(bytes);
  view.setUint32(80, 1, true);
  for (let i = 0; i < 9; i++) view.setFloat32(96 + 4 * i, i, true);
  assert.deepEqual(await collect(new Blob([bytes])), { triangles: 1, facets: [{ first: 0, values: [0, 1, 2, 3, 4, 5, 6, 7, 8] }] });
  view.setFloat32(96, NaN, true);
  await assert.rejects(collect(new Blob([bytes])), { code: 'INVALID_STL' });
});

test('ignores nonfinite normal metadata but rejects nonfinite vertices', async () => {
  const bytes = boxStl(), view = new DataView(bytes);
  view.setFloat32(84, NaN, true); view.setFloat32(88, Infinity, true);
  assert.equal((await collect(new Blob([bytes]))).triangles, 12);
  const ascii = 'solid x\nfacet normal NaN Infinity -inf outer loop vertex 0 0 0 vertex 1 0 0 vertex 0 1 0 endloop endfacet\nendsolid x\n';
  assert.equal((await collect(new Blob([ascii]))).triangles, 1);
  await assert.rejects(collect(new Blob([ascii.replace('vertex 1 0 0', 'vertex NaN 0 0')])), { code: 'INVALID_STL' });
});

test('rejects a short file whose length cannot contain a binary header', async () => {
  await assert.rejects(collect(new Blob([new Uint8Array(34)])), { code: 'INVALID_STL' });
});

test('rejects invalid UTF-8 in ASCII STL', async () => {
  await assert.rejects(collect(new Blob(['solid ', new Uint8Array([0xff]), '\nendsolid\n'])), { code: 'INVALID_STL' });
});

test('rejects oversized ASCII numeric tokens in normals and vertices', async () => {
  const long = '1'.repeat(1025);
  for (const [normal, vertex] of [[long, '0'], ['0', long]]) {
    const text = `solid x\nfacet normal ${normal} 0 1\nouter loop\nvertex ${vertex} 0 0\nvertex 1 0 0\nvertex 0 1 0\nendloop\nendfacet\nendsolid x\n`;
    await assert.rejects(collect(new Blob([text])), { code: 'RESOURCE_LIMIT', message: 'ASCII STL numeric token exceeds 1024 characters' });
  }
});

test('streams ASCII syntax and rejects truncated or malformed files', async () => {
  const source = 'solid x\nfacet normal 0 0 1 outer loop vertex 0 0 0 vertex 1 0 0 vertex 0 1 0 endloop endfacet\nendsolid x\n';
  assert.deepEqual(await collect(new Blob([source])), { triangles: 1, facets: [{ first: 0, values: [0, 0, 0, 1, 0, 0, 0, 1, 0] }] });
  await assert.rejects(collect(new Blob([source.replace('endfacet', '')])), { code: 'INVALID_STL' });
  await assert.rejects(collect(new Blob([source.replace('endsolid x', '')])), { code: 'INVALID_STL' });
  await assert.rejects(collect(new Blob([source + 'unexpected'])), { code: 'INVALID_STL' });
});

test('preserves all facets across bounded binary batches', async () => {
  const count = 65537;
  const bytes = new ArrayBuffer(84 + 50 * count);
  const view = new DataView(bytes);
  view.setUint32(80, count, true);
  view.setFloat32(84 + 50 * 65536 + 12, 42, true);
  const batches = [];
  const result = await visitStlFacets(new Blob([bytes]), {
    onBatch: (batch, first) => batches.push([first, batch.length / 9, batch[0]]),
  });
  assert.deepEqual(result, { triangles: count });
  assert.deepEqual(batches, [[0, 65536, 0], [65536, 1, 42]]);
});

test('configurable binary batches retain matching original records', async () => {
  const bytes = boxStl(), batches = [];
  await visitStlFacets(new Blob([bytes]), { batchTriangles: 5, includeRecords: true,
    onBatch(positions, first, records) { batches.push({ first, positions: positions.slice(), records: records.slice() }); } });
  assert.deepEqual(batches.map(batch => [batch.first, batch.positions.length / 9]), [[0, 5], [5, 5], [10, 2]]);
  const source = new Uint8Array(bytes);
  for (const batch of batches) assert.deepEqual(batch.records, source.slice(84 + batch.first * 50, 84 + (batch.first + batch.positions.length / 9) * 50));
});

test('streams long ASCII headers and split UTF-8 characters', async () => {
  const prefix = ' \nsolid ' + 'a'.repeat(8 * 1024 * 1024 - 9) + 'é';
  const source = prefix + '\nfacet normal 0 0 1 outer loop vertex 0 0 0 vertex 1 0 0 vertex 0 1 0 endloop endfacet\nendsolid\n';
  const progress = [];
  const batches = [];
  await visitStlFacets(new Blob([source]), {
    onBatch: batch => batches.push([...batch]),
    onProgress: event => progress.push(event.completed),
  });
  assert.deepEqual(batches, [[0, 0, 0, 1, 0, 0, 0, 1, 0]]);
  assert.equal(progress.length, 2);
});

test('does not misreport consumer failures as invalid input', async () => {
  const source = 'solid x\nfacet normal 0 0 1 outer loop vertex 0 0 0 vertex 1 0 0 vertex 0 1 0 endloop endfacet\nendsolid\n';
  const failure = new TypeError('consumer failed');
  await assert.rejects(visitStlFacets(new Blob([source]), { onBatch() { throw failure; } }), error => error === failure);
});

test('reports binary facet totals and completed counts across batches', async () => {
  const batches = [];
  await visitStlFacets(new Blob([boxStl()]), {
    batchTriangles: 5,
    onBatch(positions, first, records, total) {
      batches.push({ completed: first + positions.length / 9, total, records });
    },
  });
  assert.deepEqual(batches, [
    { completed: 5, total: 12, records: null },
    { completed: 10, total: 12, records: null },
    { completed: 12, total: 12, records: null },
  ]);
});

test('leaves ASCII STL facet totals unknown during streaming', async () => {
  const facet = 'facet normal 0 0 1 outer loop vertex 0 0 0 vertex 1 0 0 vertex 0 1 0 endloop endfacet\n';
  const batches = [];
  await visitStlFacets(new Blob(['solid x\n', facet.repeat(3), 'endsolid x\n']), {
    batchTriangles: 2,
    onBatch(positions, first, records, total) {
      batches.push([first + positions.length / 9, total]);
    },
  });
  assert.deepEqual(batches, [[2, undefined], [3, undefined]]);
});

test('leaves OBJ facet totals unknown during streaming and preserves consumer errors', async () => {
  let data = new Uint8Array();
  const workspace = {
    async append(_name, bytes) {
      const next = new Uint8Array(data.length + bytes.length);
      next.set(data); next.set(bytes, data.length); data = next;
    },
    async read(_name, offset, length) { return data.slice(offset, offset + length); },
    async removeFile() { data = new Uint8Array(); },
  };
  const obj = new Blob(['v 0 0 0\nv 1 0 0\nv 0 1 0\nf 1 2 3\nf 1 2 3\nf 1 2 3\n']);
  const batches = [];
  await visitObjFacets(obj, {
    workspace, batchTriangles: 2,
    onBatch(positions, first, records, total) {
      batches.push([first + positions.length / 9, total]);
    },
  });
  assert.deepEqual(batches, [[2, undefined], [3, undefined]]);
  const failure = new Error('consumer failed');
  await assert.rejects(visitObjFacets(obj, { workspace, batchTriangles: 2, onBatch() { throw failure; } }), error => error === failure);
});

test('indexed file import reads only bounded slices and preserves welded geometry', async () => {
  const bytes = boxStl([-50, -50, -50], [50, 50, 50]);
  let largestSlice = 0;
  class BoundedFile extends Blob {
    arrayBuffer() { throw new Error('Whole-file read is forbidden'); }
    slice(start, end) {
      largestSlice = Math.max(largestSlice, end - start);
      return super.slice(start, end);
    }
  }
  const expected = readStl(bytes);
  const actual = await readIndexedStlFile(new BoundedFile([bytes]));
  assert.deepEqual(actual, expected);
  assert.ok(largestSlice <= 8 * 1024 * 1024);
  const ascii = 'solid x\nfacet normal 0 0 1 outer loop vertex 0 0 0 vertex 1 0 0 vertex 0 1 0 endloop endfacet\nendsolid\n';
  assert.deepEqual(await readIndexedStlFile(new BoundedFile([ascii])), readStl(new TextEncoder().encode(ascii)));
});
