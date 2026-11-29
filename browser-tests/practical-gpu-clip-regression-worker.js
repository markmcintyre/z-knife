import { makeBoxMesh, makeDenseReliefMesh, makeHollowCubeMesh } from '../test/fixtures.js';
import { writeBinaryStl } from '../src/geometry/mesh-io.js';
import { prepareCut } from '../src/geometry/prepare-cut.js';
import { runDirectCut } from '../src/geometry/practical-cut.js';
import { removeOperation } from '../src/geometry/workspace.js';

const batchTriangles = 16384;
const budget = 256 * 1024 * 1024;
const check = (value, message) => { if (!value) throw new Error(message); };
const close = (a, b, tolerance, label) => check(Number.isFinite(a) && Math.abs(a - b) <= tolerance, `${label}: expected ${b}, got ${a}`);
const key = point => point.map(v => v === 0 ? 0 : v).join(',');

// Read only published STL bytes, independently of the cutter and its seam validator.
// Equality of serialized float32 endpoints and opposite directed incidence are exact.
function inspect(buffer, origin) {
  const view = new DataView(buffer);
  check(buffer.byteLength >= 84, 'Truncated STL header');
  const count = view.getUint32(80, true);
  check(count > 0 && buffer.byteLength === 84 + 50 * count, 'Invalid STL count or length');
  const edges = new Map();
  const bounds = { min: [Infinity, Infinity, Infinity], max: [-Infinity, -Infinity, -Infinity] };
  let volume6 = 0;
  for (let i = 0; i < count; i++) {
    const offset = 84 + 50 * i;
    const points = Array.from({ length: 3 }, (_, vertex) => Array.from({ length: 3 }, (_, axis) => {
      const value = view.getFloat32(offset + 12 + 12 * vertex + 4 * axis, true);
      check(Number.isFinite(value), 'Nonfinite serialized vertex');
      bounds.min[axis] = Math.min(bounds.min[axis], value);
      bounds.max[axis] = Math.max(bounds.max[axis], value);
      return value === 0 ? 0 : value;
    }));
    const [a, b, c] = points;
    const ab = b.map((v, j) => v - a[j]), ac = c.map((v, j) => v - a[j]);
    const cross = [ab[1]*ac[2]-ab[2]*ac[1], ab[2]*ac[0]-ab[0]*ac[2], ab[0]*ac[1]-ab[1]*ac[0]];
    check(cross.some(v => v !== 0), 'Degenerate serialized triangle');
    volume6 += (a[0]-origin[0])*cross[0] + (a[1]-origin[1])*cross[1] + (a[2]-origin[2])*cross[2];
    for (let j = 0; j < 3; j++) {
      const u = key(points[j]), v = key(points[(j + 1) % 3]);
      check(u !== v, 'Collapsed serialized edge');
      const forward = u < v, edgeKey = forward ? `${u}|${v}` : `${v}|${u}`;
      const edge = edges.get(edgeKey) ?? [0, 0];
      edge[0]++; edge[1] += forward ? 1 : -1; edges.set(edgeKey, edge);
    }
  }
  for (const [edge, [incidence, direction]] of edges) {
    check(incidence === 2 && direction === 0, `Open, nonmanifold or misoriented serialized edge ${edge}`);
  }
  return { count, bounds, volume: volume6 / 6 };
}

function fixture(mesh, translation = [0, 0, 0]) {
  const bounds = { min: [Infinity, Infinity, Infinity], max: [-Infinity, -Infinity, -Infinity] };
  for (let i = 0; i < mesh.positions.length; i++) {
    const axis = i % 3;
    mesh.positions[i] = Math.fround(mesh.positions[i] + translation[axis]);
    bounds.min[axis] = Math.min(bounds.min[axis], mesh.positions[i]);
    bounds.max[axis] = Math.max(bounds.max[axis], mesh.positions[i]);
  }
  return { bytes: writeBinaryStl(mesh), bounds, facets: mesh.triangles.length / 3 };
}

async function transaction({ input, paths, clearance, classifier, gpuBufferSets }) {
  const { bounds, bytes } = input;
  const [x, y] = bounds.min, width = bounds.max[0] - x, height = bounds.max[1] - y;
  const spec = await prepareCut({ revision: 1, modelId: 'gpu-clip-regression', bounds, clearance,
    svgText: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${x} ${y} ${width} ${height}">${paths.map((d, i) => `<path id="knife${i}" d="${d}"/>`).join('')}</svg>` });
  const sessionId = crypto.randomUUID(), operationId = crypto.randomUUID();
  try {
    const result = await runDirectCut({ file: new File([bytes], 'fixture.stl'), spec, resourceBudget: budget,
      sessionId, operationId, classifier, gpuBufferSets, batchTriangles });
    check(result.classifier === classifier, `Requested ${classifier}, got ${result.classifier}`);
    check(result.cut?.validation?.localSeams === 'passed', 'Local seam validation did not pass');
    const pieces = [];
    for (const piece of result.pieces) {
      const file = piece.file;
      check(file.size === piece.byteLength, 'Published STL length differs from metadata');
      pieces.push(inspect(await file.arrayBuffer(), bounds.min));
    }
    pieces.sort((a, b) => {
      for (let i = 0; i < 3; i++) if (a.bounds.min[i] !== b.bounds.min[i]) return a.bounds.min[i] - b.bounds.min[i];
      for (let i = 0; i < 3; i++) if (a.bounds.max[i] !== b.bounds.max[i]) return a.bounds.max[i] - b.bounds.max[i];
      return 0;
    });
    return { pieces, counts: result.counts };
  } finally {
    await removeOperation({ sessionId, operationId });
    const root = await navigator.storage.getDirectory();
    let session;
    try { session = await root.getDirectoryHandle(`zknife-${sessionId}`); }
    catch (error) { if (error.name !== 'NotFoundError') throw error; }
    if (session) {
      let remains = true;
      try { await session.getDirectoryHandle(operationId); }
      catch (error) { if (error.name === 'NotFoundError') remains = false; else throw error; }
      check(!remains, 'Operation directory remains after cleanup');
      await root.removeEntry(`zknife-${sessionId}`);
    }
  }
}

function compare(cpu, gpu, label) {
  check(cpu.pieces.length === gpu.pieces.length, `${label}: region count mismatch`);
  for (let i = 0; i < cpu.pieces.length; i++) {
    const a = cpu.pieces[i], b = gpu.pieces[i];
    for (const end of ['min', 'max']) for (let axis = 0; axis < 3; axis++) {
      close(b.bounds[end][axis], a.bounds[end][axis], 0.0002, `${label} region ${i} bounds`);
    }
    close(b.volume, a.volume, Math.max(0.02, Math.abs(a.volume) * 0.00002), `${label} region ${i} volume`);
  }
}

self.onmessage = async () => {
  const completed = [];
  try {
    check(navigator.gpu, 'WebGPU is unavailable; explicit GPU regression cannot run');
    const dense = fixture(makeDenseReliefMesh({ size: 100 }));
    check(dense.facets > 2 * batchTriangles, 'Dense fixture must span more than two batches');
    const cube = fixture(makeBoxMesh());
    const hollow = fixture(makeHollowCubeMesh());
    const translated = fixture(makeBoxMesh(), [1024, -2048, 512]);
    const cases = [
      { name: 'dense relief', input: dense, paths: ['M0.97 -60 L0.97 60'], simple: true },
      { name: 'cube', input: cube, paths: ['M0 -60 L0 60'], expected: c => (50 - c / 2) * 10000 },
      { name: 'hollow cube', input: hollow, paths: ['M0 -6 L0 6'], expected: c => (936 - 84 * c) / 2 },
      { name: 'translated cube', input: translated, paths: ['M1024 -2108 L1024 -1988'], expected: c => (50 - c / 2) * 10000 },
      { name: 'multiple-boundary crossing', input: cube, paths: ['M0 -60 L0 60', 'M-60 0 L60 0'], expected: c => (50 - c / 2) ** 2 * 100, multi: true },
    ];
    for (const item of cases) for (const clearance of [0, 0.1]) {
      const label = `${item.name} clearance=${clearance}`;
      const options = { input: item.input, paths: item.paths, clearance };
      const cpu = await transaction({ ...options, classifier: 'cpu', gpuBufferSets: 1 });
      check(cpu.pieces.length === (item.multi ? 4 : 2), `${label}: unexpected region count`);
      if (item.expected) for (const piece of cpu.pieces) {
        close(piece.volume, item.expected(clearance), Math.max(0.05, item.expected(clearance) * 0.00002), `${label} analytic volume`);
      }
      if (item.multi) check(cpu.counts.splitTriangles > cpu.counts.singleBoundaryTriangles, `${label}: no multi-boundary candidates reached the splitter`);
      for (const gpuBufferSets of [1, 2]) {
        const gpu = await transaction({ ...options, classifier: 'webgpu', gpuBufferSets });
        compare(cpu, gpu, `${label}, GPU buffers=${gpuBufferSets}`);
        if (item.simple) check(gpu.counts.gpuSimpleTriangles > 0, `${label}, GPU buffers=${gpuBufferSets}: simple GPU clip path was not exercised`);
        if (item.multi) check(gpu.counts.splitTriangles > gpu.counts.gpuSimpleTriangles, `${label}: CPU fallback was not exercised`);
      }
      completed.push(label);
    }
    self.postMessage({ ok: true, completed });
  } catch (error) {
    self.postMessage({ ok: false, completed, code: error?.code, message: error?.message, details: error?.details, stack: error?.stack });
  }
};
