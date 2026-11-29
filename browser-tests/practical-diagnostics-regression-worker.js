import { boxStl, combineMeshes, makeBoxMesh, makeHollowCubeMesh } from '../test/fixtures.js';
import { writeBinaryStl } from '../src/geometry/mesh-io.js';
import { prepareCut } from '../src/geometry/prepare-cut.js';
import { runDirectCut } from '../src/geometry/practical-cut.js';
import { removeOperation } from '../src/geometry/workspace.js';

const budget = 256 * 1024 * 1024;
const bounds = { min: [-5, -5, -5], max: [5, 5, 5] };
const assert = (value, message) => { if (!value) throw new Error(message); };
const close = (value, expected, label) => assert(Number.isFinite(value) && Math.abs(value - expected) < Math.max(0.002, Math.abs(expected) * 2e-6), `${label}: expected ${expected}, got ${value}`);
const key = point => point.map(x => x === 0 ? 0 : x).join(',');

// Inspect serialized bytes independently of both the cutter and its diagnostics.
function inspect(buffer) {
  const view = new DataView(buffer), count = view.getUint32(80, true);
  assert(count > 0 && buffer.byteLength === 84 + count * 50, 'Invalid published STL count or length');
  const edges = new Map(), parent = Array.from({ length: count }, (_, i) => i);
  const find = i => { while (parent[i] !== i) { parent[i] = parent[parent[i]]; i = parent[i]; } return i; };
  let volume6 = 0;
  for (let i = 0; i < count; i++) {
    const offset = 84 + 50 * i;
    const p = Array.from({ length: 3 }, (_, v) => Array.from({ length: 3 }, (_, axis) => {
      const x = view.getFloat32(offset + 12 + 12 * v + 4 * axis, true);
      assert(Number.isFinite(x), 'Nonfinite output coordinate'); return x;
    }));
    const [a, b, c] = p, u = b.map((x, j) => x - a[j]), v = c.map((x, j) => x - a[j]);
    const cross = [u[1]*v[2]-u[2]*v[1], u[2]*v[0]-u[0]*v[2], u[0]*v[1]-u[1]*v[0]];
    assert(cross.some(x => x !== 0), 'Degenerate output triangle');
    volume6 += a[0]*cross[0] + a[1]*cross[1] + a[2]*cross[2];
    for (let j = 0; j < 3; j++) {
      const x = key(p[j]), y = key(p[(j + 1) % 3]);
      assert(x !== y, 'Collapsed edge');
      const forward = x < y, id = forward ? `${x}|${y}` : `${y}|${x}`;
      const edge = edges.get(id) ?? { count: 0, direction: 0, triangle: i };
      if (edge.count) parent[find(i)] = find(edge.triangle);
      edge.count++; edge.direction += forward ? 1 : -1; edges.set(id, edge);
    }
  }
  for (const [id, edge] of edges) assert(edge.count === 2 && edge.direction === 0, `Open or misoriented edge ${id}`);
  return { count, volume: volume6 / 6, shells: new Set(parent.map((_, i) => find(i))).size };
}

async function requireRemoved(sessionId, operationId) {
  const root = await navigator.storage.getDirectory();
  try {
    const session = await root.getDirectoryHandle(`zknife-${sessionId}`);
    await session.getDirectoryHandle(operationId);
  } catch (error) { if (error.name === 'NotFoundError') return; throw error; }
  throw new Error('Failed transaction left an operation directory');
}

async function prepare(path) {
  return prepareCut({ revision: 1, modelId: 'diagnostics-regression', bounds,
    svgText: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="-5 -5 10 10"><path id="knife" d="${path}"/></svg>` });
}

async function transaction({ bytes, path, diagnostics, expectedStatus, expectedVolumes, expectedShells, expectedError, cancelDiagnostics = false }) {
  const sessionId = crypto.randomUUID(), operationId = crypto.randomUUID(), controller = new AbortController();
  const file = new File([bytes], 'fixture.stl'), original = new Uint8Array(await file.arrayBuffer());
  const spec = await prepare(path);
  let diagnosisProgress = false;
  try {
    let result;
    try {
      result = await runDirectCut({ file, spec, sessionId, operationId, resourceBudget: budget, diagnostics,
        classifier: 'cpu', batchTriangles: 16384, signal: controller.signal,
        onProgress: event => {
          if (event.phase === 'diagnosing-output') {
            diagnosisProgress = true;
            if (cancelDiagnostics) controller.abort();
          }
        } });
    } catch (error) {
      if (!expectedError) throw error;
      assert(error.code === expectedError, `Expected ${expectedError}, got ${error.code}: ${error.message}`);
      if (cancelDiagnostics) assert(diagnosisProgress, 'Cancellation did not occur during output diagnostics');
      await requireRemoved(sessionId, operationId);
      return;
    } finally {
      const after = new Uint8Array(await file.arrayBuffer());
      assert(after.length === original.length && after.every((value, i) => value === original[i]), 'Source file was modified');
    }
    assert(!expectedError, `Expected ${expectedError}, but files were published`);
    assert(result.status === expectedStatus, `Expected ${expectedStatus}, got ${result.status}`);
    assert(result.cut.validation.localSeams === 'passed', 'Mandatory local seams were not reported');
    assert(result.cut.validation.mode === (diagnostics ? 'passed' : 'not-run'), 'Incorrect validation mode');
    assert(result.cut.exportable && result.pieces.length === expectedVolumes.length, 'Incorrect published region count');
    for (const field of ['vertices', 'surfaceArea', 'physicalComponents', 'boundaryShells']) assert(result.input[field] === null, `Input ${field} must be unmeasured`);
    if (diagnostics) {
      assert(diagnosisProgress, 'No diagnostic output progress');
      close(result.input.volume, expectedVolumes.reduce((a, b) => a + b, 0), 'Source volume');
      close(result.cut.outputVolume, result.input.volume, 'Output volume');
      close(result.cut.removedVolume, 0, 'Removed volume');
      close(result.cut.volumeDelta, 0, 'Volume delta');
    } else {
      assert(result.input.volume === null, 'Default source volume must be null');
      for (const field of ['outputVolume', 'removedVolume', 'volumeDelta']) assert(result.cut[field] === null, `Default ${field} must be null`);
    }
    const measured = [];
    let totalBytes = 0;
    for (const piece of result.pieces) {
      assert(piece.file instanceof File, 'Missing published STL file');
      const output = piece.file;
      assert(output.size === piece.byteLength, 'Published file size mismatch');
      totalBytes += output.size;
      const info = inspect(await output.arrayBuffer());
      const metadata = piece.metadata;
      assert(metadata.triangles === info.count, 'Triangle metadata mismatch');
      if (diagnostics) {
        close(metadata.volume, info.volume, 'Measured region volume');
        assert(Number.isFinite(metadata.surfaceArea) && metadata.surfaceArea > 0, 'Missing measured surface area');
        assert(Number.isInteger(metadata.vertices) && metadata.vertices > 0, 'Missing measured vertex count');
        assert(Number.isInteger(metadata.physicalComponents) && metadata.physicalComponents > 0, 'Missing measured component count');
        assert(metadata.boundaryShells === info.shells, 'Measured shell count mismatch');
      } else {
        for (const field of ['vertices', 'volume', 'surfaceArea', 'physicalComponents', 'boundaryShells']) assert(metadata[field] === null, `Default ${field} must be null`);
      }
      measured.push(info);
    }
    assert(result.cut.outputStlByteLength === totalBytes, 'Total published byte count mismatch');
    measured.sort((a, b) => a.volume - b.volume);
    expectedVolumes = [...expectedVolumes].sort((a, b) => a - b);
    measured.forEach((item, i) => { close(item.volume, expectedVolumes[i], 'Independent volume'); assert(item.shells === expectedShells, 'Independent shell count mismatch'); });
  } finally { await removeOperation({ sessionId, operationId }); }
}

self.onmessage = async () => {
  const completed = [];
  const run = async (label, action) => { await action(); completed.push(label); };
  try {
    const cube = boxStl([-5,-5,-5], [5,5,5]);
    const hollow = writeBinaryStl(makeHollowCubeMesh());
    const stacked = writeBinaryStl(combineMeshes(makeBoxMesh([-5,-5,-5], [5,5,-1]), makeBoxMesh([-5,-5,1], [5,5,5])));
    const cases = [
      { name: 'cube', bytes: cube, cut: [500, 500], unchanged: [1000], cutShells: 1, unchangedShells: 1 },
      { name: 'hollow', bytes: hollow, cut: [468, 468], unchanged: [936], cutShells: 1, unchangedShells: 2 },
      { name: 'stacked', bytes: stacked, cut: [400, 400], unchanged: [800], cutShells: 2, unchangedShells: 2 },
    ];
    for (const fixture of cases) for (const diagnostics of [false, true]) for (const cut of [false, true]) {
      await run(`${fixture.name} ${cut ? 'cut' : 'unchanged'} diagnostics=${diagnostics}`, () => transaction({
        bytes: fixture.bytes, path: cut ? 'M0 -6 L0 6' : 'M8 -6 L8 6', diagnostics,
        expectedStatus: cut ? 'cut' : 'unchanged', expectedVolumes: cut ? fixture.cut : fixture.unchanged,
        expectedShells: cut ? fixture.cutShells : fixture.unchangedShells,
      }));
    }
    // Remove a facet while retaining a structurally valid STL; only exhaustive
    // diagnostics can detect that this unchanged output has an open boundary.
    const open = cube.slice(0, cube.byteLength - 50);
    new DataView(open).setUint32(80, 11, true);
    await run('open output rejected and cleaned', () => transaction({ bytes: open, path: 'M8 -6 L8 6', diagnostics: true, expectedError: 'INVALID_OUTPUT' }));
    const malformed = cube.slice();
    new DataView(malformed).setFloat32(96, NaN, true);
    await run('malformed source rejected and cleaned', () => transaction({ bytes: malformed, path: 'M8 -6 L8 6', diagnostics: true, expectedError: 'INVALID_STL' }));
    await run('cancel during diagnostics and clean', () => transaction({ bytes: stacked, path: 'M0 -6 L0 6', diagnostics: true, cancelDiagnostics: true, expectedError: 'CANCELLED' }));
    self.postMessage({ ok: true, completed });
  } catch (error) { self.postMessage({ ok: false, completed, code: error?.code, message: error?.message, stack: error?.stack }); }
};
