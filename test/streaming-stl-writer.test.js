import test from 'node:test';
import assert from 'node:assert/strict';
import { createStreamingStlWriter } from '../src/geometry/streaming-stl-writer.js';
import { visitStlFacets } from '../src/geometry/source-reader.js';
import { ResourceLedger } from '../src/geometry/resources.js';
import { boxStl } from './fixtures.js';

function memoryWorkspace() {
  const files = new Map();
  return { files,
    async append(name, bytes) { const old = files.get(name) ?? new Uint8Array(), next = new Uint8Array(old.length + bytes.length); next.set(old); next.set(bytes, old.length); files.set(name, next); },
    async writeAt(name, offset, bytes) { files.get(name).set(bytes, offset); },
    async closeFile() {}, async size(name) { return files.get(name).length; },
    async removePrefix(prefix) { for (const name of files.keys()) if (name.startsWith(prefix)) files.delete(name); },
  };
}

test('writes unchanged records by region, patches counts and cleans up', async () => {
  const source = boxStl(), workspace = memoryWorkspace(), writer = createStreamingStlWriter({ workspace });
  await visitStlFacets(new Blob([source]), { batchTriangles: 5, includeRecords: true, async onBatch(positions, first, records) {
    const regions = Int32Array.from({ length: positions.length / 9 }, (_, i) => (first + i) % 2);
    await writer.writeBatch({ positions, records, regions });
  } });
  const outputs = await writer.finish();
  assert.deepEqual(outputs.map(item => item.count), [6, 6]);
  for (const output of outputs) {
    const bytes = workspace.files.get(output.name), view = new DataView(bytes.buffer);
    assert.equal(view.getUint32(80, true), 6);
    for (let i = 0; i < 6; i++) assert.deepEqual(bytes.slice(84 + i * 50, 134 + i * 50), new Uint8Array(source).slice(84 + (2 * i + output.region) * 50, 134 + (2 * i + output.region) * 50));
  }
  await writer.dispose(); assert.equal(workspace.files.size, 0);
});

test('regenerates nonfinite normals and releases storage on cancellation', async () => {
  const source = boxStl(), view = new DataView(source); view.setFloat32(84, NaN, true);
  const workspace = memoryWorkspace(), controller = new AbortController(), ledger = new ResourceLedger({ budget: 1024 * 1024 });
  const writer = createStreamingStlWriter({ workspace, ledger, signal: controller.signal });
  await visitStlFacets(new Blob([source]), { includeRecords: true, async onBatch(positions, first, records) {
    await writer.writeBatch({ positions, records, regions: new Int32Array(positions.length / 9) });
  } });
  const [output] = await writer.finish(), bytes = workspace.files.get(output.name);
  assert.ok(Number.isFinite(new DataView(bytes.buffer).getFloat32(84, true)));
  assert.deepEqual(bytes.slice(96, 134), new Uint8Array(source).slice(96, 134));
  await writer.dispose(); assert.equal(workspace.files.size, 0);
  const cancelled = createStreamingStlWriter({ workspace, signal: controller.signal }); controller.abort();
  await assert.rejects(cancelled.writeTriangles(0, new Float64Array(9)), { code: 'CANCELLED' });
  await cancelled.dispose();
});

test('release after finish preserves published files and frees ledger state', async () => {
  const workspace = memoryWorkspace(), ledger = new ResourceLedger({ budget: 1024 * 1024 });
  const writer = createStreamingStlWriter({ workspace, ledger });
  await writer.writeTriangles(0, new Float64Array([0,0,0, 1,0,0, 0,1,0]));
  const [output] = await writer.finish();
  writer.release();
  assert.equal(workspace.files.get(output.name).length, 134);
  assert.equal(ledger.live.size, 0);
});

test('tracks serialized bounds for each output region during writing', async () => {
  const workspace = memoryWorkspace(), writer = createStreamingStlWriter({ workspace, collectBounds: true });
  await writer.writeTriangles(4, new Float64Array([-.123456789,0,2, 1,0,2, 0,1,2]));
  const [output] = await writer.finish();
  assert.deepEqual(output.bounds, { min: [Math.fround(-.123456789),0,2], max: [1,1,2] });
  writer.release();
});

test('rejects float32 collapse from positions and ASCII sources', async () => {
  const workspace = memoryWorkspace(), writer = createStreamingStlWriter({ workspace });
  const positions = new Float64Array([16777216,0,0, 16777217,0,0, 16777216,1,0]);
  await assert.rejects(writer.writeTriangles(0, positions), { code: 'PRECISION_LIMIT' });
  const ascii = 'solid x\nfacet normal 0 0 1\nouter loop\nvertex 16777216 0 0\nvertex 16777217 0 0\nvertex 16777216 1 0\nendloop\nendfacet\nendsolid x\n';
  await assert.rejects(visitStlFacets(new Blob([ascii]), { async onBatch(batch) {
    await writer.writeTriangles(0, batch);
  } }), { code: 'PRECISION_LIMIT' });
  await writer.dispose();
  assert.equal(workspace.files.size, 0);
});

test('writes a normal matching quantized vertices', async () => {
  const workspace = memoryWorkspace(), writer = createStreamingStlWriter({ workspace });
  await writer.writeTriangles(0, new Float64Array([0,0,0, 1.00000001,0,0, 0,1,1.00000006]));
  const [output] = await writer.finish(), view = new DataView(workspace.files.get(output.name).buffer);
  const y = view.getFloat32(124, true), z = view.getFloat32(128, true);
  const length = Math.hypot(y, z);
  assert.equal(view.getFloat32(88, true), Math.fround(-z / length));
  assert.equal(view.getFloat32(92, true), Math.fround(y / length));
  await writer.dispose();
});
