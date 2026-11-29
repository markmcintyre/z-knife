import { GeometryClient } from '../src/app/geometry-client.js';
import { createWorkspaceSession } from '../src/app/workspace-session.js';
import { readStl, validateMesh, writeBinaryStl } from '../src/geometry/mesh-io.js';
import { triangleAt } from '../src/geometry/intersections.js';
import { makeBoxMesh, boxStl, combineMeshes, makeHollowCubeMesh, meshToAsciiStl } from '../test/fixtures.js';
import { fitPatternToBed, generatePatternSvg } from '../src/svg/patterns.js';
import '../src/components/zknife-viewport.js';
import '../src/components/zknife-app.js';

const check = (condition, message) => { if (!condition) throw new Error(message); };
const near = (value, expected, tolerance = 0.1) => check(Math.abs(value - expected) <= tolerance, `${value} != ${expected} ± ${tolerance}`);
const poly = (points, close = false) => `<path d="M${points.map(([x, y]) => `${x},${-y}`).join(' L')}${close ? ' Z' : ''}"/>`;
const svg = (body, bounds) => `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${bounds.min[0]} ${-bounds.max[1]} ${bounds.max[0] - bounds.min[0]} ${bounds.max[1] - bounds.min[1]}">${body}</svg>`;
const through = [[0, -60], [0, 60]], finiteL = [[-50, 0], [0, 0], [0, 50]];
const scenarios = [];
const test = (name, run) => scenarios.push({ name, run });
const volumes = (result, expected, tolerance = 0.1) => {
  const actual = result.measured.map(p => p.volume).sort((a, b) => a - b), sorted = [...expected].sort((a, b) => a - b);
  check(actual.length === sorted.length, `expected ${sorted.length} regions, got ${actual.length}`);
  sorted.forEach((v, i) => near(actual[i], v, tolerance));
};
function finiteWalls(meshes, paths, half = 50) {
  for (const mesh of meshes) for (let f = 0; f < mesh.triangles.length / 3; f++) {
    const triangle = triangleAt(mesh, f);
    if ([0, 1, 2].some(k => [-half, half].some(v => triangle.every(p => Math.abs(p[k] - v) < 0.001)))) continue;
    check(paths.some(points => points.slice(1).some((b, i) => {
      const a = points[i], dx = b[0] - a[0], dy = b[1] - a[1], length2 = dx * dx + dy * dy;
      return triangle.every(p => Math.abs(dx * (p[1] - a[1]) - dy * (p[0] - a[0])) <= 0.001 * Math.sqrt(length2) &&
        (p[0] - a[0]) * dx + (p[1] - a[1]) * dy >= -0.001 && (p[0] - a[0]) * dx + (p[1] - a[1]) * dy <= length2 + 0.001);
    })), 'new wall lies outside finite knife support');
  }
}
async function operate(buffer, body, { clearance = 0, tolerance = 0.05, diagnostics = false, fileName = 'fixture.stl' } = {}) {
  const owner = await createWorkspaceSession(), client = new GeometryClient(), file = new File([buffer], fileName);
  try {
    const loaded = await client.load({ file }), bounds = loaded.metadata.bounds;
    const spec = await client.prepare({ revision: 1, modelId: 'fixture', bounds, svgText: svg(body, bounds), clearance, tolerance, resourceBudget: 2 * 1024 ** 3 });
    check(spec.graph && spec.regions && spec.constructionTolerance > 0, 'missing float snapshot');
    const result = await client.cut({ file, spec, resourceBudget: 2 * 1024 ** 3, diagnostics, ...owner.begin() });
    check(result.cut.validation.mode === (diagnostics ? 'passed' : 'not-run') && result.cut.validation.localSeams === 'passed', 'incorrect validation contract');
    const meshes = [], measured = [];
    for (const piece of result.pieces) {
      const bytes = await piece.file.arrayBuffer(), mesh = readStl(bytes), metadata = validateMesh(mesh);
      check(bytes.byteLength === piece.byteLength, 'download byte length changed');
      if (diagnostics) near(metadata.volume, piece.metadata.volume, Math.max(1e-6, metadata.volume * 1e-7));
      else check(piece.metadata.volume === null && piece.metadata.physicalComponents === null, 'unmeasured metadata was reported');
      meshes.push(mesh); measured.push(metadata);
    }
    if (!diagnostics) check(result.cut.outputVolume === null && result.cut.removedVolume === null, 'unmeasured volumes were reported');
    result.measured = measured;
    return { result, spec, meshes };
  } finally { client.terminate(); await owner.close(); }
}
for (const [name, paths, expected] of [
  ['straight through', [through], [500000, 500000]],
  ['sloped through', [[[-60, -30], [60, 30]]], [500000, 500000]],
  ['nonparallel crossings', [[[-60, -30], [60, 30]], [[-60, 60], [60, -60]]], [187500, 187500, 312500, 312500]],
  ['finite L', [finiteL], [250000, 750000]],
  ['crossing lines', [through, [[-60, 0], [60, 0]]], [250000, 250000, 250000, 250000]],
  ['parallel lines', [[[-20, -60], [-20, 60]], [[20, -60], [20, 60]]], [300000, 300000, 400000]],
  ['closed square', [[[-25, -25], [25, -25], [25, 25], [-25, 25], [-25, -25]]], [250000, 750000]],
  ['nested squares', [[[-30, -30], [30, -30], [30, 30], [-30, 30], [-30, -30]], [[-10, -10], [10, -10], [10, 10], [-10, 10], [-10, -10]]], [40000, 320000, 640000]],
  ['T junction', [through, [[-60, 0], [0, 0]]], [250000, 250000, 500000]],
]) test(`finite partition: ${name}`, async () => {
  const { result, meshes } = await operate(boxStl(), paths.map(p => poly(p)).join(''));
  check(result.status === 'cut', 'expected a cut'); volumes(result, expected);
  finiteWalls(meshes, paths);
});
test('straight clearance retains the expected inner bounds', async () => {
  const { result, meshes } = await operate(boxStl(), poly(through), { clearance: 0.2 });
  volumes(result, [499000, 499000]);
  const bounds = meshes.map(mesh => validateMesh(mesh).bounds).sort((a, b) => a.min[0] - b.min[0]);
  near(bounds[0].max[0], -0.1, 1e-6);
  near(bounds[1].min[0], 0.1, 1e-6);
});
test('nonfinite binary normal metadata is ignored', async () => {
  const bytes = boxStl(), data = new DataView(bytes);
  data.setFloat32(84, NaN, true); data.setFloat32(88, Infinity, true);
  const { result } = await operate(bytes, poly(through));
  volumes(result, [500000, 500000]);
});
test('general mesh ignores nonfinite normal metadata', async () => {
  const bytes = writeBinaryStl(makeHollowCubeMesh()), data = new DataView(bytes);
  data.setFloat32(84, NaN, true); data.setFloat32(88, Infinity, true);
  const { result } = await operate(bytes, poly([[0, -8], [0, 8]]));
  volumes(result, [468, 468], 0.005);
});
test('ASCII nonfinite normal metadata is ignored on both routing paths', async () => {
  for (const [mesh, path, expected] of [[makeBoxMesh(), through, [500000,500000]], [makeHollowCubeMesh(), [[0,-8],[0,8]], [468,468]]]) {
    const ascii = new TextDecoder().decode(meshToAsciiStl(mesh)).replace('facet normal 0 0 0', 'facet normal NaN inf -Infinity');
    const { result } = await operate(ascii, poly(path));
    volumes(result, expected, 0.005);
  }
});
test('sloped underside cuts as a general mesh', async () => {
  const mesh = makeBoxMesh();
  for (let i = 0; i < mesh.positions.length; i += 3) {
    if (mesh.positions[i + 2] === -50) mesh.positions[i + 2] += mesh.positions[i] / 5;
  }
  for (const [clearance, expected] of [[0, [475000, 525000]], [0.2, [474000.1, 523999.9]]]) {
    const { result } = await operate(writeBinaryStl(mesh), poly(through), { clearance });
    volumes(result, expected, 0.2);
  }
});
test('general OBJ with sloped underside is cut and validated', async () => {
  const mesh = makeBoxMesh(), lines = [];
  for (let i = 0; i < mesh.positions.length; i += 3) {
    const x = mesh.positions[i], y = mesh.positions[i + 1], z = mesh.positions[i + 2];
    lines.push(`v ${x} ${y} ${z === -50 ? z + x / 5 : z}`);
  }
  for (let i = 0; i < mesh.triangles.length; i += 3) lines.push(`f ${mesh.triangles[i] + 1} ${mesh.triangles[i + 1] + 1} ${mesh.triangles[i + 2] + 1}`);
  const { result } = await operate(lines.join('\n'), poly(through), { fileName: 'fixture.obj' });
  volumes(result, [475000,525000], 0.2);
});

test('general cavity supports crossing and clearance paths', async () => {
  const bytes = writeBinaryStl(makeHollowCubeMesh()), vertical = [[0,-8],[0,8]], horizontal = [[-8,0],[8,0]];
  const single = await operate(bytes, poly(vertical), { clearance: 0.2 });
  volumes(single.result, [459.6,459.6], 0.005);
  const crossing = await operate(bytes, poly(vertical) + poly(horizontal));
  volumes(crossing.result, [234,234,234,234], 0.005);
  const cleared = await operate(bytes, poly(vertical) + poly(horizontal), { clearance: 0.2 });
  volumes(cleared.result, [225.66,225.66,225.66,225.66], 0.02);
});
test('nonfinite vertices are rejected', async () => {
  const bytes = boxStl(); new DataView(bytes).setFloat32(96, Infinity, true);
  try { await operate(bytes, poly(through)); }
  catch (error) { check(error.code === 'INVALID_STL', `unexpected ${error.code}`); return; }
  throw new Error('nonfinite source produced downloads');
});
test('vertically disconnected solids share each planar region', async () => {
  const mesh = combineMeshes(makeBoxMesh([-5, -5, -5], [5, 5, -2]), makeBoxMesh([-5, -5, 2], [5, 5, 5]));
  const { result } = await operate(writeBinaryStl(mesh), poly([[0, -8], [0, 8]]));
  volumes(result, [300, 300], 0.005);
  check(result.measured.every(item => item.physicalComponents === 2), 'stacked solids were not retained in each region');
});
test('outside path leaves material unchanged', async () => {
  const { result } = await operate(boxStl(), poly([[80, -60], [80, 60]]));
  check(result.status === 'unchanged' && result.cut.pathReports[0].outcome === 'outside', 'outside cut changed material');
  volumes(result, [1000000]);
});
test('optional diagnostics measure output', async () => {
  const { result } = await operate(boxStl(), poly(through), { diagnostics: true });
  volumes(result, [500000, 500000]);
  near(result.cut.outputVolume, 1000000); near(result.cut.removedVolume, 0);
});
test('published STL files cross the worker boundary and remain readable', async () => {
  const owner = await createWorkspaceSession(), client = new GeometryClient(), file = new File([boxStl()], 'cube.stl');
  try {
    const bounds = (await client.load({ file })).metadata.bounds;
    const spec = await client.prepare({ revision: 1, modelId: 'clone', bounds, svgText: svg(poly(through), bounds), clearance: 0 });
    const progress = [];
    const result = await client.cut({ file, spec, ...owner.begin(), onProgress: event => {
      if (event.stage === 'partitioning-source' && Number.isInteger(event.completed)) progress.push(event);
    } });
    check(progress.length > 0 && progress.at(-1).completed === 12 && progress.at(-1).total === 12, 'cut progress did not report actual facet totals');
    check(result.pieces.length === 2, 'expected two downloadable regions');
    for (const piece of result.pieces) {
      check(piece.file instanceof File, 'published result is not a File');
      const copy = structuredClone(piece.file);
      const bytes = await copy.arrayBuffer();
      check(bytes.byteLength === piece.byteLength, 'cloned STL is unreadable or truncated');
      near(validateMesh(readStl(bytes)).volume, 500000);
    }
  } finally { client.terminate(); await owner.close(); }
});
test('additional bed-sized tilings produce watertight printable regions', async () => {
  const owner = await createWorkspaceSession(), client = new GeometryClient(), file = new File([boxStl()], 'cube.stl');
  try {
    const bounds = (await client.load({ file })).metadata.bounds;
    const bedWidth = 70, bedDepth = 40, rotation = 17;
    for (const pattern of ['rectangle', 'right-triangle', 'rhombus']) {
      const dimensions = fitPatternToBed({ pattern, bedWidth, bedDepth, rotation });
      const svgText = generatePatternSvg({ bounds, pattern, rotation, ...dimensions });
      const spec = await client.prepare({ revision: 1, modelId: pattern, bounds, svgText, clearance: 0.1 });
      const result = await client.cut({ file, spec, ...owner.begin() });
      check(result.status === 'cut' && result.pieces.length > 1, `${pattern} did not cut the model`);
      for (const piece of result.pieces) {
        const mesh = readStl(await piece.file.arrayBuffer());
        validateMesh(mesh);
        const { min, max } = piece.metadata.bounds;
        check(max[0] - min[0] <= bedWidth + 0.001 && max[1] - min[1] <= bedDepth + 0.001,
          `${pattern} produced a region larger than the bed`);
      }
    }
  } finally { client.terminate(); await owner.close(); }
});
test('new models open straight on with their full bounds in view', async () => {
  const viewport = document.createElement('zknife-viewport');
  viewport.style.cssText = 'position:fixed;left:-1000px;width:320px;height:240px';
  document.body.append(viewport);
  try {
    for (const bounds of [
      { min:[-110,-20,-2], max:[90,30,4] },
      { min:[-10,-170,0], max:[40,130,5] },
      { min:[-50,-50,-100], max:[50,50,100] },
    ]) {
      const [x0,y0,z0] = bounds.min, [x1,y1,z1] = bounds.max;
      viewport.setSourceMesh([{ positions: new Float32Array([x0,y0,z0, x1,y0,z0, x0,y1,z1]) }], bounds);
      const camera = viewport.camera;
      near(camera.position.x, (x0+x1)/2, 1e-8);
      near(camera.position.y, (y0+y1)/2, 1e-8);
      check(camera.position.z > z1, 'camera is not in front of the model');
      camera.updateMatrixWorld();
      for (const x of [x0,x1]) for (const y of [y0,y1]) for (const z of [z0,z1]) {
        const point = camera.position.clone().set(x,y,z).project(camera);
        check(Math.abs(point.x) <= 1 && Math.abs(point.y) <= 1 && Math.abs(point.z) <= 1,
          'model bounds are clipped by the initial view');
      }
    }
  } finally { viewport.remove(); }
});
test('new cuts animate to 5% spacing and respect later user adjustments', async () => {
  const app = document.createElement('zknife-app');
  app.style.cssText = 'position:fixed;left:-1500px;width:800px;height:600px';
  document.body.append(app);
  const waitFor = async predicate => {
    const deadline = performance.now() + 30000;
    while (!predicate()) {
      if (performance.now() > deadline) throw new Error('cut preview or spacing animation timed out');
      await new Promise(resolve => requestAnimationFrame(resolve));
    }
  };
  try {
    await app.loadModelFile(new File([boxStl()], 'cube.stl'));
    for (const [input, value] of [[app.bedWidthInput, '70'], [app.bedDepthInput, '40']]) {
      input.value = value;
      input.dispatchEvent(new Event('input', { bubbles:true }));
      input.dispatchEvent(new Event('change', { bubbles:true }));
    }
    await waitFor(() => app.preparedCut && !app.state.isPreparing);
    await app.cut();
    check(app.state.cutResult?.status === 'cut', 'cut did not produce regions');
    if (!app.viewport.reducedMotion.matches) {
      await waitFor(() => app.state.regionSpacing > 0 && app.state.regionSpacing < 5);
    }
    await waitFor(() => app.spacingAnimationFrame === null);
    near(app.state.regionSpacing, 5, 1e-9);
    near(app.viewport.spacingAmount, 0.05, 1e-9);
    check(app.regionSpacingInput.value === '5' && app.regionSpacingValue.textContent === '5%', 'spacing control is not synchronized');
    const piece = app.viewport.pieceMeshes[0];
    near(piece.position.x, piece.userData.spacingOffset.x * 0.05, 1e-9);
    near(piece.position.y, piece.userData.spacingOffset.y * 0.05, 1e-9);

    await app.cut();
    if (!app.viewport.reducedMotion.matches) {
      await waitFor(() => app.state.regionSpacing > 0 && app.state.regionSpacing < 5);
    }
    app.regionSpacingInput.value = '40';
    app.regionSpacingInput.dispatchEvent(new Event('input', { bubbles:true }));
    await new Promise(resolve => requestAnimationFrame(resolve));
    await new Promise(resolve => requestAnimationFrame(resolve));
    check(app.spacingAnimationFrame === null && app.state.regionSpacing === 40, 'default animation overwrote a user adjustment');
    near(app.viewport.spacingAmount, 0.4, 1e-9);
    app.viewSourceButton.click();
    app.viewRegionsButton.click();
    await waitFor(() => !app.state.showingSource && app.viewport.pieceMeshes.length === app.state.pieces.length);
    near(app.state.regionSpacing, 40, 1e-9);
    near(app.viewport.spacingAmount, 0.4, 1e-9);
  } finally { app.remove(); }
});
test('region spacing expands the original layout without reordering', async () => {
  const viewport = document.createElement('zknife-viewport');
  viewport.style.cssText = 'position:fixed;left:-1000px;width:320px;height:240px';
  document.body.append(viewport);
  const waitFor = async predicate => {
    const deadline = performance.now() + 3000;
    while (!predicate()) {
      if (performance.now() > deadline) throw new Error('inspection transition timed out');
      await new Promise(resolve => requestAnimationFrame(resolve));
    }
  };
  try {
    const centers = [[-15, -5], [0, 4], [12, -2]];
    const meshes = centers.map(([x, y]) => ({
      positions: new Float32Array([x-2,y-3,0, x+2,y-3,0, x-2,y+3,1]),
    }));
    viewport.setPieces(meshes, { min:[-20,-12,0], max:[20,12,1] });
    viewport.setSpacing(0.5);
    for (let i = 0; i < centers.length; i++) {
      near(viewport.pieceMeshes[i].position.x, centers[i][0] * 0.5, 1e-9);
      near(viewport.pieceMeshes[i].position.y, centers[i][1] * 0.5, 1e-9);
      near(viewport.pieceMeshes[i].position.z, 0, 1e-9);
    }
    viewport.setInspectionInsetRight(80);
    const piece = viewport.pieceMeshes[0], original = piece.position.clone();
    viewport.setPieceSelection(0);
    if (!viewport.reducedMotion.matches) {
      check(piece.position.distanceTo(original) < 1e-9, 'inspection snapped to the foreground');
      await waitFor(() => piece.position.distanceTo(original) > 1e-4);
      check(viewport.inspectionTransition !== null, 'inspection skipped its entry transition');
    }
    viewport.setSpacing(1);
    near(viewport.pieceMeshes[1].position.y, centers[1][1], 1e-9);
    check(viewport.selectedPieceIndex === 0, 'spacing dismissed inspection');
    await waitFor(() => viewport.inspectionTransition === null);
    viewport.scene.updateMatrixWorld();
    viewport.camera.updateMatrixWorld();
    const projectedCenter = piece.userData.originalCenter.clone().applyMatrix4(piece.matrixWorld).project(viewport.camera);
    near(projectedCenter.x, -0.25, 1e-6);
    const focused = piece.position.clone();
    viewport.setPieceSelection(null);
    if (!viewport.reducedMotion.matches) {
      check(piece.position.distanceTo(focused) < 1e-9, 'inspection snapped back to the model');
      await waitFor(() => piece.position.distanceTo(focused) > 1e-4);
      check(viewport.inspectionTransition !== null, 'inspection skipped its return transition');
    }
    await waitFor(() => viewport.inspectionTransition === null);
    near(viewport.pieceMeshes[0].position.x, centers[0][0], 1e-9);
    near(viewport.pieceMeshes[0].position.y, centers[0][1], 1e-9);
    viewport.setSpacing(0);
    for (const piece of viewport.pieceMeshes) {
      check(piece.position.x === 0 && piece.position.y === 0 && piece.position.z === 0, 'zero spacing did not restore the original placement');
    }
    viewport.setPieceSelection(0);
    viewport.setPieceSelection(1);
    await waitFor(() => viewport.visualPieceIndex === 1 && viewport.inspectionTransition === null);
    check(viewport.selectedPieceIndex === 1 && !viewport.controls.enabled, 'switching inspection selected the wrong region');
    near(viewport.pieceMeshes[0].position.length(), 0, 1e-9);
    viewport.setPieceSelection(null);
    await waitFor(() => viewport.visualPieceIndex === null && viewport.inspectionTransition === null);
    check(viewport.controls.enabled, 'orbit controls did not resume after inspection');
    viewport.setPieceSelection(0);
    viewport.setSourceMesh(meshes, { min:[-20,-12,0], max:[20,12,1] });
    check(viewport.visualPieceIndex === null && viewport.inspectionTransition === null && viewport.controls.enabled,
      'changing the model left an inspection transition active');
  } finally { viewport.remove(); }
});
test('inspection backdrop fades smoothly and reverses without snapping', async () => {
  const viewport = document.createElement('zknife-viewport');
  viewport.style.cssText = 'position:fixed;left:-1000px;width:320px;height:240px';
  document.body.append(viewport);
  try {
    viewport.setPieces([{ positions: new Float32Array([-2,-3,0, 2,-3,0, -2,3,1]) }],
      { min:[-3,-4,0], max:[3,4,1] });
    viewport.setPieceSelection(0);
    if (viewport.reducedMotion.matches) {
      near(viewport.focusAmount, 1, 1e-9);
      viewport.setPieceSelection(null);
      near(viewport.focusAmount, 0, 1e-9);
      return;
    }
    near(viewport.focusAmount, 0, 1e-9);
    viewport.inspectionTransition.started = performance.now() - 175;
    viewport.updateInspectionTransition(performance.now());
    const incoming = viewport.focusAmount;
    check(incoming > 0.45 && incoming < 0.55, 'background did not fade during entry');
    viewport.setPieceSelection(null);
    check(Math.abs(viewport.focusAmount - incoming) < 0.02, 'background snapped when reversing');
    viewport.inspectionTransition.started = performance.now() - 175;
    viewport.updateInspectionTransition(performance.now());
    const outgoing = viewport.focusAmount;
    check(outgoing > 0.2 && outgoing < 0.3, 'background did not fade during return');
    viewport.setPieceSelection(0);
    check(Math.abs(viewport.focusAmount - outgoing) < 0.02, 'background snapped when reselecting');
    viewport.inspectionTransition.started = performance.now() - 175;
    viewport.updateInspectionTransition(performance.now());
    check(viewport.focusAmount > 0.59 && viewport.focusAmount < 0.66, 'background did not fade after reselection');
  } finally { viewport.remove(); }
});
test('cancelling a production worker cut rejects the request', async () => {
  const owner = await createWorkspaceSession(), client = new GeometryClient(), file = new File([boxStl()], 'cube.stl');
  try {
    const loaded = await client.load({ file }), bounds = loaded.metadata.bounds;
    const spec = await client.prepare({ revision: 1, modelId: 'cancel', bounds, svgText: svg(poly(through), bounds), clearance: 0, tolerance: 0.05 });
    const pending = client.cut({ file, spec, resourceBudget: 2 * 1024 ** 3, ...owner.begin(), onProgress: () => client.cancel() });
    try { await pending; } catch (error) { check(error.code === 'CANCELLED', `unexpected ${error.code}`); return; }
    throw new Error('cancelled cut published output');
  } finally { client.terminate(); await owner.close(); }
});


window.runGeometryTests = async (filter = '') => {
  const output = document.querySelector('#results'), results = [];
  for (const scenario of scenarios.filter(s => s.name.includes(filter))) {
    const started = performance.now();
    try { await scenario.run(); results.push({ name: scenario.name, ok: true, ms: performance.now() - started }); }
    catch (error) { results.push({ name: scenario.name, ok: false, code: error.code, message: error.message, details: error.details }); }
    output.textContent = JSON.stringify(results, null, 2);
  }
  return results;
};
document.querySelector('#run').addEventListener('click', () => window.runGeometryTests());
