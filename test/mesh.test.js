import test from 'node:test';
import assert from 'node:assert/strict';
import { STLLoader } from 'three/examples/jsm/loaders/STLLoader.js';
import { readStl, writeBinaryStl, validateMesh, inspectMesh, buildExtrudedRegion } from '../src/geometry/mesh-io.js';
import { visitTrianglePairs, forbiddenTriangleIntersection, triangleAt, assertSurfaceCoverage } from '../src/geometry/intersections.js';
import { analyzeTopology, signedMeshVolume } from '../src/geometry/mesh-topology.js';
import { makeBoxMesh, makeHollowCubeMesh, makeNestedIslandMesh, makeIntersectingShellsMesh, makeBowTieVertexMesh, reverseMesh, combineMeshes, meshToAsciiStl, makeDenseReliefMesh } from './fixtures.js';

const closes = (actual, expected, tolerance = 1e-8) => assert.ok(Math.abs(actual - expected) <= tolerance, `${actual} != ${expected}`);

test('binary STL uses exact record length, ignores supplied normals, preserves triangle order and original coordinates', () => {
  const source = makeBoxMesh([-2, -3, -4], [7, 5, 6]), bytes = writeBinaryStl(source);
  const view = new DataView(bytes);
  new Uint8Array(bytes).set(new TextEncoder().encode('solid misleading binary header'));
  view.setFloat32(84, NaN, true); // Normals never define geometry.
  const decoded = readStl(bytes), metadata = validateMesh(decoded);
  assert.equal(metadata.triangles, 12); assert.equal(metadata.vertices, 8);
  assert.deepEqual(metadata.bounds, { min: [-2, -3, -4], max: [7, 5, 6] });
  closes(metadata.volume, 720);
  for (let f = 0; f < 12; f++) assert.deepEqual(triangleAt(decoded, f), triangleAt(source, f));
  const independentlyRead = new STLLoader().parse(bytes);
  try {
    const vertices = independentlyRead.getAttribute('position');
    assert.equal(vertices.count, 36);
    for (let h = 0; h < 36; h++) assert.deepEqual([vertices.getX(h), vertices.getY(h), vertices.getZ(h)], triangleAt(source, Math.floor(h / 3))[h % 3]);
  } finally { independentlyRead.dispose(); }
  assert.throws(() => readStl(bytes.slice(0, -1)), { code: 'INVALID_STL' });
  const trailing = new Uint8Array(bytes.byteLength + 1); trailing.set(new Uint8Array(bytes));
  assert.throws(() => readStl(trailing), { code: 'INVALID_STL' });
  const nonfinite = bytes.slice(0); new DataView(nonfinite).setFloat32(96, Infinity, true);
  assert.throws(() => readStl(nonfinite), { code: 'INVALID_STL' });
});

test('binary STL parsing uses float32 soup within its reduced reservation', () => {
  const source = makeBoxMesh([-2, -3, -4], [7, 5, 6]);
  const bytes = writeBinaryStl(source), reservations = [];
  const ledger = {
    reserve(key, size) { reservations.push([key, size]); assert.ok(size <= 12 * 132); },
    release(key) { assert.equal(key, 'stl-parse'); },
  };
  const decoded = readStl(bytes, { ledger });
  assert.deepEqual(reservations, [['stl-parse', 12 * 132]]);
  for (let f = 0; f < 12; f++) assert.deepEqual(triangleAt(decoded, f), triangleAt(source, f));
});

test('ASCII STL requires complete finite facets, not isolated regex-matched vertices', () => {
  const mesh = makeBoxMesh(), ascii = meshToAsciiStl(mesh);
  assert.equal(validateMesh(readStl(ascii)).volume, 1000000);
  const text = new TextDecoder().decode(ascii);
  for (const malformed of [text.replace('endfacet', 'garbage'), text.replace('endloop', 'vertex 0 0 0\nendloop'), text.replace('vertex -50 -50 -50', 'vertex NaN 0 0'), text.replace('endsolid fixture', ''), `${text}\nfacet normal 0 0 0`, text.replace('vertex -50 -50 -50', 'vertex -50-50-50')]) {
    assert.throws(() => readStl(new TextEncoder().encode(malformed)), { code: 'INVALID_STL' });
  }
  assert.throws(() => readStl(new ArrayBuffer(0)), { code: 'INVALID_STL' });
});

test('strict raw topology rejects open, duplicate, inverted, bow-tie and intersecting soups', () => {
  const box = makeBoxMesh();
  assert.throws(() => validateMesh({ positions: box.positions, triangles: box.triangles.slice(3) }), { code: 'INVALID_STL' });
  const duplicate = new Uint32Array(box.triangles.length + 3); duplicate.set(box.triangles); duplicate.set(box.triangles.subarray(0, 3), box.triangles.length);
  assert.throws(() => validateMesh({ positions: box.positions, triangles: duplicate }), { code: 'INVALID_STL' });
  assert.throws(() => validateMesh(reverseMesh(box)), { code: 'INVALID_STL' });
  assert.throws(() => validateMesh(makeBowTieVertexMesh()), { code: 'INVALID_STL' });
  assert.throws(() => validateMesh(makeIntersectingShellsMesh()), { code: 'INVALID_STL' });
  assert.throws(() => validateMesh(combineMeshes(makeBoxMesh([-5, -5, -5], [5, 5, 5]), makeBoxMesh([-2, -2, -2], [2, 2, 2]))), { code: 'INVALID_STL' });
  const edgeTouch = combineMeshes(makeBoxMesh([0, 0, 0], [1, 1, 1]), makeBoxMesh([1, 1, 0], [2, 2, 1]));
  assert.throws(() => validateMesh(edgeTouch), { code: 'INVALID_STL' });
});

test('hollow material has volume936 and a nested positive island is a separate physical component', () => {
  const hollow = validateMesh(makeHollowCubeMesh());
  assert.equal(hollow.boundaryShells, 2); assert.equal(hollow.physicalComponents, 1); closes(hollow.volume, 936);
  const nested = validateMesh(makeNestedIslandMesh());
  assert.equal(nested.boundaryShells, 3); assert.equal(nested.physicalComponents, 2); closes(nested.volume, 944);
  const bytes = writeBinaryStl(makeHollowCubeMesh());
  closes(validateMesh(readStl(bytes)).volume, 936);
});

test('dense topology preserves adjacency and nested physical components', () => {
  const mesh = makeDenseReliefMesh({ size: 20 });
  const data = analyzeTopology(mesh, { intersections: false });
  assert.equal(data.boundaryShells, 1);
  assert.equal(data.shellFaces.length, mesh.triangles.length / 3);
  assert.equal(new Set(data.shellFaces).size, data.shellFaces.length);
  for (let h = 0; h < mesh.triangles.length; h++) {
    const other = data.opposite[h];
    assert.equal(data.opposite[other], h);
    assert.equal(mesh.triangles[h], mesh.triangles[other - other % 3 + (other % 3 + 1) % 3]);
  }
  const nested = analyzeTopology(makeNestedIslandMesh(), { intersections: false });
  assert.deepEqual(nested.shells.map(shell => shell.depth), [0, 1, 2]);
  assert.equal(nested.physicalComponents, 2);
});


test('direct indexed extrusion preserves holes and winding', () => {
  const mesh = buildExtrudedRegion({ rings: [[[-5, -5], [5, -5], [5, 5], [-5, 5]], [[-2, -2], [-2, 2], [2, 2], [2, -2]]], zBounds: [0, 10] });
  const metadata = validateMesh(mesh);
  assert.equal(metadata.physicalComponents, 1); assert.equal(metadata.boundaryShells, 1); closes(metadata.volume, 840);
  closes(validateMesh(readStl(writeBinaryStl(mesh))).volume, 840);
  assert.throws(() => buildExtrudedRegion({ rings: [[[0, 0], [1, 0], [2, 0]]], zBounds: [0, 1] }), { code: 'PRECISION_LIMIT' });
});

test('world float32 collapse fails rather than relocating the exported mesh', () => {
  const translated = makeBoxMesh([2 ** 30, 0, 0], [2 ** 30 + 1, 1, 1]);
  closes(validateMesh(translated).volume, 1);
  assert.throws(() => writeBinaryStl(translated), { code: 'PRECISION_LIMIT' });
  assert.deepEqual(inspectMesh(translated, { previewOnly: true }), { bounds: { min: [2 ** 30, 0, 0], max: [2 ** 30 + 1, 1, 1] }, vertices: 8, triangles: 12 });
});

test('bounded broadphase consumes unordered self callbacks, including the descending-box regression', () => {
  const mesh = { positions: new Float64Array([1, 0, 0, 3, 1, 0, 1, 0, 1, 0, 0, 0, 2, 1, 0, 2, 0, 1]), triangles: new Uint32Array([0, 1, 2, 3, 4, 5]) };
  for (const maxLeafSize of [1, 2, 256]) {
    const seen = [];
    // The visitor must return undefined; no array-push return leaks into box-intersect's early-exit API.
    visitTrianglePairs(mesh, (a, b) => { seen.push([a, b]); }, { index: undefined, maxLeafSize });
    assert.deepEqual(seen, [[0, 1]]);
  }
  assert.equal(forbiddenTriangleIntersection(triangleAt(mesh, 0), triangleAt(mesh, 1)), true);
});

test('nearly coplanar triangle sections use their exact shared plane line', () => {
  const a = [[0.5,0.49499306082725525,0.003999999724328518], [0.5,0.4942297637462616,0.003999999724328518], [0.46494588689229926,0.4375,0.005036344771065482]];
  const b = [[0.5,0.49839454889297485,0.003999999724328518], [0.4526971927994465,0.4375,0.005398466996583596], [0.5,0.4992199242115021,0.003999999724328518]];
  assert.equal(forbiddenTriangleIntersection(a, b), false);
  const overlapping = [[0.5,0.4947,0.003999999724328518], b[1], [0.5,0.4955,0.003999999724328518]];
  assert.equal(forbiddenTriangleIntersection(a, overlapping), true);
});

test('nearly coplanar facets crossing beyond a shared vertex remain forbidden', () => {
  const a = [[0.17068864405155182,-0.016811363399028778,0.003999999724328518], [0.18357455662152392,-0.03251289945186172,0.0031548361070618883], [0.1875,-0.018467137590050697,0.0034540346823632717]];
  const b = [[0.1875,-0.02552965099507426,0.0032452374913000577], a[0], [0.1875,0,0.003999999724328518]];
  assert.equal(forbiddenTriangleIntersection(a, b, [a[0]]), true);
});

test('projected coverage rejects a hole even when all reference vertices and centroid are covered', () => {
  const reference = { positions: new Float64Array([0, 0, 0, 10, 0, 0, 0, 10, 0]), triangles: new Uint32Array([0, 1, 2]) };
  const candidate = { positions: new Float64Array([0, 0, 0, 4, 0, 0, 0, 4, 0, 10, 0, 0, 6, 0, 0, 4, 6, 0, 0, 10, 0, 0, 6, 0, 6, 4, 0, 3, 3, 0, 4, 3, 0, 3, 4, 0]), triangles: new Uint32Array([0, 1, 2, 3, 5, 4, 6, 7, 8, 9, 10, 11]) };
  assert.throws(() => assertSurfaceCoverage(reference, candidate), { code: 'PRECISION_LIMIT' });
  assert.equal(assertSurfaceCoverage(reference, reference), true);
});

test('a thin nonzero Boolean boundary patch cannot be replaced by a nearby tilted facet', () => {
  // Captured before and after reconstruction of a byte-validation difference.
  const reference = {
    positions: new Float64Array([
      -0.19456739723682404, 0.04536435380578041, -0.004999999888241291,
      -0.19456739723682404, 0.04536435753107071, -0.004999999888241291,
      -0.1913880705833435, 0.05805693566799164, -0.004999999888241291,
    ]),
    triangles: new Uint32Array([0, 1, 2]),
  };
  const reconstructed = {
    positions: new Float64Array([
      ...reference.positions.slice(0, 6),
      -0.19297772645950317, 0.051710646599531174, 0.004999999888241291,
    ]),
    triangles: new Uint32Array([0, 1, 2]),
  };
  const tolerance = 9.5367431640625e-7;
  assert.equal(assertSurfaceCoverage(reference, reference, { tolerance }), true);
  assert.throws(() => assertSurfaceCoverage(reference, reconstructed, { tolerance }), { code: 'PRECISION_LIMIT' });
});


test('dense relief fixture owns exact shared indexed vertices and the specified analytic triangle count', () => {
  const mesh = makeDenseReliefMesh();
  assert.equal(mesh.triangles.length / 3, 1052672); assert.equal(mesh.positions.length / 3, 526338);
  const small = makeDenseReliefMesh({ size: 8 });
  closes(validateMesh(small).volume, 10000, 1e-7);
});



test('shell-local proven volume retains real distinct-plane slivers and their orientation', () => {
  const low = 0.001, high = low + 3e-11;
  const positive = makeBoxMesh([low, -0.5, -0.5], [high, 0.5, 0.5]);
  const negative = reverseMesh(positive);
  const width = high - low;
  assert.ok(signedMeshVolume(positive) > 0);
  assert.ok(signedMeshVolume(negative) < 0);
  closes(signedMeshVolume(positive), width, width * 1e-12);
  const separated = combineMeshes(positive, makeBoxMesh([-high, -0.5, -0.5], [-low, 0.5, 0.5]));
  const metadata = validateMesh(separated);
  assert.equal(metadata.physicalComponents, 2);
  closes(metadata.volume, 2 * width, width * 1e-12);
  const opposite = combineMeshes(positive, negative);
  assert.equal(signedMeshVolume(opposite), 0); // Exact dyadic cancellation, never absolute-value accumulation.
});
