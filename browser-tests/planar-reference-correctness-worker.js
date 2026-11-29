import { runPlanarReference } from './planar-reference.js';
import { boxStl, makeHollowCubeMesh, makeDenseReliefMesh } from '../test/fixtures.js';
import { writeBinaryStl } from '../src/geometry/mesh-io.js';
import { removeOperation } from '../src/geometry/workspace.js';

function check(condition, message) { if (!condition) throw new Error(message); }
function close(actual, expected, tolerance, label) {
  check(Math.abs(actual - expected) <= tolerance, `${label}: expected ${expected}, got ${actual}`);
}
function recordKey(bytes) { return Array.from(bytes, b => b.toString(16).padStart(2, '0')).join(''); }

// Parse STL records directly, independently of the cutter's reader and validation code.
function inspect(buffer) {
  const view = new DataView(buffer), bytes = new Uint8Array(buffer);
  check(bytes.length >= 84, 'Truncated STL header');
  const count = view.getUint32(80, true);
  check(bytes.length === 84 + count * 50, 'STL count and file length disagree');
  const bounds = { min: [Infinity, Infinity, Infinity], max: [-Infinity, -Infinity, -Infinity] };
  const edges = new Map(), records = new Set();
  let volume6 = 0;
  const pointKey = p => p.map(x => x === 0 ? 0 : x).join(',');
  for (let i = 0; i < count; i++) {
    const offset = 84 + 50 * i, p = [];
    records.add(recordKey(bytes.subarray(offset, offset + 50)));
    for (let j = 0; j < 3; j++) {
      const vertex = [];
      for (let axis = 0; axis < 3; axis++) {
        const value = view.getFloat32(offset + 12 + 12 * j + 4 * axis, true);
        check(Number.isFinite(value), 'Nonfinite output vertex');
        vertex.push(value);
        bounds.min[axis] = Math.min(bounds.min[axis], value);
        bounds.max[axis] = Math.max(bounds.max[axis], value);
      }
      p.push(vertex);
    }
    const [a, b, c] = p;
    const cross = [b[1]*c[2]-b[2]*c[1], b[2]*c[0]-b[0]*c[2], b[0]*c[1]-b[1]*c[0]];
    volume6 += a[0]*cross[0] + a[1]*cross[1] + a[2]*cross[2];
    for (let j = 0; j < 3; j++) {
      const u = pointKey(p[j]), v = pointKey(p[(j+1)%3]);
      check(u !== v, 'Collapsed triangle edge');
      const key = u < v ? `${u}|${v}` : `${v}|${u}`, direction = u < v ? 1 : -1;
      const edge = edges.get(key) ?? { count: 0, direction: 0 };
      edge.count++; edge.direction += direction; edges.set(key, edge);
    }
  }
  for (const [edge, data] of edges) check(data.count === 2 && data.direction === 0, `Open or inconsistently oriented edge ${edge}: ${JSON.stringify(data)}`);
  return { count, bounds, volume: volume6 / 6, records };
}

function unchangedRecords(buffer, clearance) {
  const view = new DataView(buffer), bytes = new Uint8Array(buffer), result = [[], []];
  for (let i = 0; i < view.getUint32(80, true); i++) {
    const offset = 84 + 50*i;
    const x = [0, 1, 2].map(j => view.getFloat32(offset + 12 + 12*j, true));
    const side = Math.max(...x) <= -clearance/2 ? 0 : Math.min(...x) >= clearance/2 ? 1 : -1;
    if (side >= 0) result[side].push(recordKey(bytes.subarray(offset, offset + 50)));
  }
  return result;
}

async function run(bytes, bounds, clearance, offset = 0, tolerance = 0.05) {
  const sessionId = crypto.randomUUID(), operationId = crypto.randomUUID();
  try {
    const result = await runPlanarReference({ file: new File([bytes], 'fixture.stl'), plane: { normal: [1, 0], offset, bounds, tolerance }, clearance, batchTriangles: 16384, resourceBudget: 256 * 1024 * 1024, sessionId, operationId });
    const buffers = await Promise.all(result.pieces.map(async piece => {
      const file = await piece.fileHandle.getFile();
      check(file.size === piece.size, 'Published size differs from reported size');
      const buffer = await file.arrayBuffer();
      check(new DataView(buffer).getUint32(80, true) === piece.count, 'Published count differs from reported count');
      return buffer;
    }));
    return { result, buffers };
  } finally { await removeOperation({ sessionId, operationId }); }
}

async function scenario(label, bytes, bounds, clearance, expectedVolume) {
  const { result, buffers } = await run(bytes, bounds, clearance);
  check(result.pieces.length === 2, `${label}: expected two pieces`);
  check(result.counts.seamEdges > 0, `${label}: expected collected seams`);
  const pieces = buffers.map(inspect).sort((a, b) => a.bounds.min[0] - b.bounds.min[0]);
  const unchanged = unchangedRecords(bytes, clearance);
  for (let side = 0; side < 2; side++) {
    const piece = pieces[side];
    close(piece.volume, expectedVolume, Math.max(0.001, expectedVolume * 1e-6), `${label} volume`);
    close(piece.bounds.min[0], side ? clearance/2 : bounds.min[0], 1e-5, `${label} min x`);
    close(piece.bounds.max[0], side ? bounds.max[0] : -clearance/2, 1e-5, `${label} max x`);
    for (let axis = 1; axis < 3; axis++) {
      close(piece.bounds.min[axis], bounds.min[axis], 1e-5, `${label} min`);
      close(piece.bounds.max[axis], bounds.max[axis], 1e-5, `${label} max`);
    }
    check(unchanged[side].length > 0, `${label}: no unchanged records tested`);
    for (const record of unchanged[side]) check(piece.records.has(record), `${label}: original unaffected STL record changed`);
  }
}

function removeCrossingFacet(buffer) {
  const view = new DataView(buffer), count = view.getUint32(80, true), bytes = new Uint8Array(buffer);
  let removed = -1;
  for (let i = 0; i < count; i++) {
    const x = [0,1,2].map(j => view.getFloat32(84 + i*50 + 12 + j*12, true));
    if (Math.min(...x) < 0 && Math.max(...x) > 0) { removed = i; break; }
  }
  check(removed >= 0, 'No crossing facet in open seam fixture');
  const out = new Uint8Array(bytes.length - 50), at = 84 + removed*50;
  out.set(bytes.subarray(0, at)); out.set(bytes.subarray(at + 50), at);
  new DataView(out.buffer).setUint32(80, count - 1, true);
  return out.buffer;
}
async function rejectsCode(label, callback, code) {
  try { await callback(); } catch (error) { check(error.code === code, `${label}: expected ${code}, got ${error.code}: ${error.message}`); return; }
  throw new Error(`${label}: expected ${code}, but output was published`);
}

self.onmessage = async () => {
  const results = [];
  try {
    const cube = boxStl(), cubeBounds = { min: [-50,-50,-50], max: [50,50,50] };
    const hollow = writeBinaryStl(makeHollowCubeMesh()), hollowBounds = { min: [-5,-5,-5], max: [5,5,5] };
    for (const [label, bytes, bounds, clearance, volume] of [
      ['cube zero', cube, cubeBounds, 0, 500000], ['cube clearance', cube, cubeBounds, 0.1, 499500],
      ['hollow zero', hollow, hollowBounds, 0, 468], ['hollow clearance', hollow, hollowBounds, 0.1, 463.8],
    ]) { await scenario(label, bytes, bounds, clearance, volume); results.push(label); }
    const reliefMesh = makeDenseReliefMesh({ size: 16 });
    let maxZ = -Infinity; for (let i = 2; i < reliefMesh.positions.length; i += 3) maxZ = Math.max(maxZ, Math.fround(reliefMesh.positions[i]));
    const relief = await run(writeBinaryStl(reliefMesh, { validate: false }), { min: [-50,-50,0], max: [50,50,maxZ] }, 0);
    check(relief.buffers.length === 2, 'aligned relief cut should publish two regions');
    close(relief.buffers.map(inspect).reduce((sum, piece) => sum + piece.volume, 0), 10000, 0.1, 'aligned relief volume');
    results.push('grid-aligned relief');
    await rejectsCode('open seam', () => run(removeCrossingFacet(cube), cubeBounds, 0), 'PARTITION_FAILED');
    results.push('open seam');
    const farBounds = { min: [1e9-128,-50,-50], max: [1e9+128,50,50] };
    await rejectsCode('float32 quantization', () => run(boxStl(farBounds.min, farBounds.max), farBounds, 0, 1e9+1), 'PRECISION_LIMIT');
    results.push('float32 quantization');
    await rejectsCode('collapsed clearance', () => run(boxStl(farBounds.min, farBounds.max), farBounds, 0.1, 1e9), 'PRECISION_LIMIT');
    results.push('collapsed clearance');
    self.postMessage({ ok: true, results });
  } catch (error) { self.postMessage({ ok: false, results, message: error.message, stack: error.stack, code: error.code }); }
};
