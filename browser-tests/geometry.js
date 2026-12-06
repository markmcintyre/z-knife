import { GeometryClient } from '../src/app/geometry-client.js';
import { createWorkspaceSession } from '../src/app/workspace-session.js';
import { readStl, validateMesh, writeBinaryStl } from '../src/geometry/mesh-io.js';
import { triangleAt } from '../src/geometry/intersections.js';
import { makeBoxMesh, boxStl, combineMeshes, makeHollowCubeMesh, meshToAsciiStl } from '../test/fixtures.js';
import { fitPatternToBed, generatePatternSvg } from '../src/svg/patterns.js';
import '../src/components/zknife-viewport.js';
import '../src/components/zknife-app.js';
import { resolveSvgPaths } from '../src/svg/simple-svg.js';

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
test('laser cut traces disconnected segments by length and restores the camera', async () => {
  const viewport = document.createElement('zknife-viewport');
  viewport.style.cssText = 'position:fixed;left:-1000px;width:320px;height:240px';
  document.body.append(viewport);
  const bounds = { min:[0,-10,-5], max:[140,10,5] };
  const spec = {
    bounds, modelId: 'laser', svgTransform: { offsetX:0, offsetY:0, scale:1 }, bufferContours: [],
    graph: { points:[[0,0],[10,0],[100,0],[130,0]], edges:[
      { a:0, b:1, knife:true }, { a:2, b:3, knife:true },
    ] },
  };
  try {
    viewport.setSourceMesh([{ positions: new Float32Array([
      0,-10,5, 140,-10,5, 0,10,5, 140,-10,5, 140,10,5, 0,10,5,
    ]) }], bounds);
    viewport.setPreparedCut(spec);
    viewport.camera.position.set(170, 130, 220);
    viewport.camera.lookAt(viewport.controls.target);
    const position = viewport.camera.position.clone(), target = viewport.controls.target.clone();
    const nearPlane = viewport.camera.near, farPlane = viewport.camera.far;
    const bloomChanges = [], renderer = viewport.focusRenderer;
    const setBloomEnabled = renderer.setBloomEnabled;
    renderer.setBloomEnabled = function (enabled) {
      bloomChanges.push(enabled);
      return setBloomEnabled.call(this, enabled);
    };
    const startup = viewport.startCutAnimation(spec);
    if (viewport.reducedMotion.matches) {
      await startup;
      check(!viewport.cutAnimation, 'reduced motion started a decorative animation');
      await viewport.finishCutAnimation();
    } else {
      const a = viewport.cutAnimation;
      check(a && !viewport.controls.enabled && !viewport.overlayGroup.visible, 'laser pose did not suspend interaction');
      check(bloomChanges.at(-1) === true, 'laser visual did not enable bloom');
      near(viewport.camera.position.distanceTo(position), 0, 1e-8);
      near(viewport.controls.target.distanceTo(target), 0, 1e-8);
      near(a.pivot.rotation.x, 0, 1e-9);
      near(a.plate.material.opacity, 0, 1e-9);
      const plateStart = a.plate.position.x, plateCenter = (bounds.min[0] + bounds.max[0]) / 2;
      near(plateStart, plateCenter, 1e-8);
      // Keep the remaining clock-driven assertions deterministic while projection finishes.
      const update = viewport.updateCutAnimation;
      viewport.updateCutAnimation = () => {};
      try { await startup; }
      finally { viewport.updateCutAnimation = update; }
      a.started = performance.now();
      a.progressStarted = a.started;
      viewport.updateCutAnimation(a.started + 600);
      check(a.pivot.rotation.x < 0 && a.pivot.rotation.x > -Math.PI * 65 / 180, 'model did not move into the cutting pose');
      near(a.plate.position.x, plateCenter, 1e-8);
      near(a.plate.material.opacity, 0.5, 1e-8);
      viewport.updateCutAnimation(a.started + 1200);
      near(a.plate.position.x, plateCenter, 1e-8);
      near(a.plate.material.opacity, 1, 1e-8);
      const cuttingView = viewport.camera.position.clone().sub(a.center).normalize();
      const surfaceNormal = cuttingView.clone().set(0, Math.sin(Math.PI * 65 / 180), Math.cos(Math.PI * 65 / 180));
      check(cuttingView.y > 0 && cuttingView.dot(surfaceNormal) > 0.65 && cuttingView.dot(surfaceNormal) < 0.9,
        'camera is not looking down at an upward-facing table');
      const cuttingPosition = viewport.camera.position.clone();
      check(a.progress.value === 0 && !a.beam.visible, 'zero progress rendered a trail');
      viewport.updateCutAnimation(a.started + 1300);
      check(a.fraction > 0 && a.fraction < 0.06 && a.beam.visible, 'laser did not start after entering the cutting pose');
      viewport.setCutAnimationProgress(0.5);
      viewport.updateCutAnimation(a.progressStarted + 300);
      near(a.fraction, 0.25, 1e-9);
      near(a.beam.geometry.attributes.position.getX(0), 10, 1e-6);
      viewport.updateCutAnimation(a.progressStarted + 335);
      check(a.beam.material.opacity > 0 && a.beam.material.opacity < 0.9, 'beam did not fade out at the gap');
      viewport.updateCutAnimation(a.progressStarted + 380);
      check(!a.beam.visible, 'beam stayed on while changing cuts');
      near(a.beam.geometry.attributes.position.getX(0), 100, 1e-6);
      viewport.updateCutAnimation(a.progressStarted + 480);
      check(a.beam.visible && a.beam.material.opacity > 0 && a.beam.material.opacity < 0.9, 'beam did not fade back in');
      check(a.particleGeometry.drawRange.count > 0, 'reignited laser did not produce sparks');
      viewport.updateCutAnimation(a.progressStarted + 520);
      check(viewport.camera.position.distanceTo(cuttingPosition) > 0.01, 'camera did not move during the cut');
      check(a.fraction > 0.25 && a.fraction < 1, 'reported progress did not advance the trace');
      check(a.progress.value > 10 && a.progress.value < 40 && a.beam.visible, 'half progress did not reach the second segment');
      const beam = a.beam.geometry.attributes.position;
      near(beam.getX(0), 100 + a.fraction * 40 - 10, 1e-5);
      near(beam.getY(0), 0, 1e-6);
      a.content.updateWorldMatrix(true, false);
      const beamTop = a.content.localToWorld(viewport.camera.position.clone().set(beam.getX(1), beam.getY(1), beam.getZ(1)));
      const cameraForward = viewport.camera.position.clone().set(0, 0, -1).applyQuaternion(viewport.camera.quaternion);
      check(beamTop.sub(viewport.camera.position).dot(cameraForward) < 0, 'beam does not extend behind the camera');
      const heat = a.glow.geometry.attributes.color;
      let hotIndex = 0;
      for (let i = 1; i < heat.count; i++) if (heat.getX(i) > heat.getX(hotIndex)) hotIndex = i;
      const hot = heat.getX(hotIndex) + heat.getY(hotIndex) + heat.getZ(hotIndex);
      check(hot > 0, 'newly cut trail did not glow');
      check(a.dust.visible && a.dustGeometry.drawRange.count > 0, 'beam has no visible dust');
      const dustPositions = a.dustGeometry.attributes.position;
      let dustInBeam = false;
      for (let i = 0; i < a.dustGeometry.drawRange.count; i++) {
        const z = dustPositions.getZ(i);
        if (z > beam.getZ(0) && z < beam.getZ(1)) dustInBeam = true;
      }
      check(dustInBeam, 'dust is not distributed along the beam');
      const dustHeights = Array.from({ length: a.dustCount }, (_, i) => dustPositions.getZ(i));
      const sparkTime = a.progressStarted + 520;
      for (const slot of a.particleSlots) slot.born = -Infinity;
      Object.assign(a.particleSlots[0], { born: sparkTime, x: 0, y: 0, vx: a.extent * 0.00032, vy: 0, vz: a.extent * 0.00072 });
      a.lastEmission = sparkTime + 2000;
      viewport.updateCutAnimation(sparkTime + 160);
      const sparks = a.particleGeometry.attributes.position;
      check(a.particles.isLineSegments && a.particleGeometry.drawRange.count === 2, 'spark is not a line streak');
      const sparkColors = a.particleGeometry.attributes.color, initialBrightness = sparkColors.getX(1);
      check(initialBrightness > 0 && sparkColors.getX(0) < initialBrightness, 'spark streak lacks a bright head and fading tail');
      check(sparks.getZ(1) > a.z + a.extent * 0.05 && sparks.getZ(1) < a.z + a.extent * 0.065, 'spark did not reach the intended height');
      viewport.updateCutAnimation(sparkTime + 320);
      near(sparks.getZ(1), a.z, 1e-5);
      viewport.updateCutAnimation(sparkTime + 350);
      check(sparks.getZ(1) > a.z && sparks.getX(1) > sparks.getX(0), 'spark did not bounce above the surface as a streak');
      viewport.updateCutAnimation(sparkTime + 528);
      near(sparks.getZ(1), a.z, 1e-5);
      viewport.updateCutAnimation(sparkTime + 550);
      check(sparks.getZ(1) > a.z, 'spark did not bounce a second time');
      check(sparkColors.getX(1) < initialBrightness && sparkColors.getX(1) > 0, 'spark did not fade with age');
      check(sparks.getX(1) > a.extent * 0.16 && sparks.getX(1) < a.extent * 0.19, 'spark travel is outside the intended range');
      viewport.updateCutAnimation(sparkTime + 600);
      near(sparkColors.getX(1), 0, 1e-6);
      viewport.updateCutAnimation(sparkTime + 601);
      check(a.particleGeometry.drawRange.count === 0, 'expired spark remained visible');
      const drift = dustHeights.map((z, i) => dustPositions.getZ(i) - z);
      check(drift.some(d => d > 1e-5) && drift.some(d => d < -1e-5), 'dust motes drifted together vertically');
      check(a.core.material.color.r < 0.2 && a.core.material.color.g < 0.2 && a.core.material.color.b < 0.2,
        'cooled cut is not a dark line');
      const reported = a.fraction;
      viewport.updateCutAnimation(a.progressStarted + 1550);
      const predicted = a.fraction;
      check(predicted > reported && predicted < 1, 'trace did not continue while waiting for another report');
      viewport.updateCutAnimation(a.progressStarted + 2000);
      check(a.fraction >= predicted && a.fraction < 1, 'predicted progress regressed or reached completion');
      viewport.setCutAnimationProgress(0.1);
      viewport.updateCutAnimation(a.progressStarted + 3000);
      check(a.fraction >= predicted && a.fraction < 1, 'lower report regressed or completed the trace');
      const cooled = heat.getX(hotIndex) + heat.getY(hotIndex) + heat.getZ(hotIndex);
      check(cooled < hot * 0.1, 'older trail did not cool');
      viewport.setCutAnimationProgress(1);
      viewport.updateCutAnimation(a.progressStarted + 10000);
      near(a.fraction, 1, 1e-9);
      near(a.progress.value, 40, 1e-6);
      const random = Math.random;
      try {
        Math.random = () => 0;
        viewport.updateCutAnimation(a.progressStarted + 11000);
        check(!a.beam.visible && !a.impactLight.visible, 'stationary beam did not blink off');
        viewport.updateCutAnimation(a.progressStarted + 11100);
        check(a.beam.visible && a.impactLight.visible && a.beam.material.opacity === 0.9,
          'stationary beam did not blink back on at full brightness');
      } finally { Math.random = random; }
      const finished = viewport.finishCutAnimation();
      viewport.cancelCutAnimation();
      await finished;
      check(!viewport.cutAnimation && viewport.controls.enabled && viewport.overlayGroup.visible, 'cancel did not restore the viewport');
      check(bloomChanges.at(-1) === false, 'cancellation left bloom enabled');
    }
    near(viewport.camera.position.distanceTo(position), 0, 1e-8);
    near(viewport.controls.target.distanceTo(target), 0, 1e-8);
    near(viewport.camera.near, nearPlane, 1e-8);
    near(viewport.camera.far, farPlane, 1e-8);

    const empty = { ...spec, graph: { points:[[0,0]], edges:[{ a:0, b:0, knife:true }] } };
    await viewport.startCutAnimation(empty);
    if (viewport.cutAnimation) {
      const a = viewport.cutAnimation;
      viewport.setCutAnimationProgress(1);
      viewport.updateCutAnimation(a.progressStarted + 300);
      check(a.trailGeometry.attributes.position.count === 0 && !a.beam.visible && a.dustGeometry.drawRange.count === 0,
        'zero-length graph rendered laser effects');
      viewport.cancelCutAnimation();
    }
    const preference = viewport.reducedMotion;
    viewport.reducedMotion = { matches:true };
    try {
      await viewport.startCutAnimation(spec);
      check(!viewport.cutAnimation, 'reduced motion created laser effects');
      check(bloomChanges.at(-1) !== true, 'reduced motion enabled bloom');
      await viewport.finishCutAnimation();
    } finally { viewport.reducedMotion = preference; }
  } finally { viewport.remove(); }
});

test('cut entrance and laser start while surface projection is pending', async () => {
  const viewport = document.createElement('zknife-viewport');
  viewport.style.cssText = 'position:fixed;left:-1000px;width:320px;height:240px';
  document.body.append(viewport);
  const bounds = { min:[0,0,0], max:[100,20,9] };
  const spec = { bounds, clearance:1, graph:{ points:[[5,10],[95,10]], edges:[{ a:0, b:1, knife:true }] } };
  const preference = viewport.reducedMotion;
  const delayProjection = () => {
    const NativeWorker = window.Worker;
    let release, ready;
    const messageReady = new Promise(resolve => { ready = resolve; });
    window.Worker = class extends NativeWorker {
      set onmessage(handler) {
        super.onmessage = event => {
          release = () => handler(event);
          ready();
        };
      }
    };
    let startup;
    try { startup = viewport.startCutAnimation(spec); }
    finally { window.Worker = NativeWorker; }
    return { startup, messageReady, release: () => release() };
  };
  try {
    viewport.setSourceMesh([{ positions:new Float32Array([
      0,0,2, 40,0,6, 0,20,2, 40,0,6, 40,20,6, 0,20,2,
      60,0,9, 100,0,7, 60,20,9, 100,0,7, 100,20,7, 60,20,9,
    ]) }], bounds);
    viewport.reducedMotion = { matches:false };
    const delayed = delayProjection();
    let settled = false;
    delayed.startup.then(() => { settled = true; }, () => { settled = true; });
    const animation = viewport.cutAnimation;
    check(animation && !viewport.controls.enabled, 'pose did not start before surface projection');
    viewport.updateCutAnimation(animation.started + 600);
    check(animation.pivot.rotation.x < 0 && animation.plate.material.opacity > 0,
      'entrance did not move while projection was pending');
    viewport.setCutAnimationProgress(0.4);
    viewport.updateCutAnimation(animation.started + 1300);
    check(animation.beam.visible && animation.fraction > 0, 'laser did not start at the end of the entrance');
    check(animation.glow.geometry.attributes.color.array.some(value => value > 0), 'temporary trail did not glow while projection was pending');
    check(!settled && viewport.cutStartup, 'surface projection was not held pending during the entrance');
    const fraction = animation.fraction;
    await Promise.race([
      delayed.messageReady,
      delayed.startup.then(() => { throw new Error('projection settled before its message was released'); }),
    ]);
    delayed.release();
    check(await delayed.startup, 'surface projection did not finish');
    check(viewport.cutAnimation === animation && animation.fraction >= fraction && animation.progressTarget === 0.4,
      'installing the projected trail reset the animation or worker progress');
    viewport.updateCutAnimation(animation.lastFrameAt + 1);
    check(animation.glow.geometry.attributes.color.array.some(value => value > 0),
      'glow disappeared when the projected trail replaced the temporary trail');
    viewport.completeCutAnimation();
    const positions = viewport.cutMarks?.geometry.attributes.position;
    check(positions?.count, 'projected marks were not retained');
    let left = 0, right = 0;
    for (let i = 0; i + 2 < positions.count; i += 3) {
      const xs = [positions.getX(i), positions.getX(i + 1), positions.getX(i + 2)];
      const ys = [positions.getY(i), positions.getY(i + 1), positions.getY(i + 2)];
      if (Math.abs((xs[1] - xs[0]) * (ys[2] - ys[0]) - (xs[2] - xs[0]) * (ys[1] - ys[0])) < 1e-8) continue;
      check(Math.max(...xs) <= 40.2 || Math.min(...xs) >= 59.8, 'projected mark bridged the surface gap');
      const x = (xs[0] + xs[1] + xs[2]) / 3;
      const z = (positions.getZ(i) + positions.getZ(i + 1) + positions.getZ(i + 2)) / 3;
      const surface = x < 50 ? 2 + x * 0.1 : 12 - x * 0.05;
      check(Math.abs(z - surface) < 0.3, 'retained mark did not follow the projected surface');
      if (x < 35) left++; else if (x > 65) right++;
    }
    check(left && right, 'projected marks did not cover both surface patches');

    const cancelled = delayProjection();
    check(viewport.cutAnimation, 'second pose did not start immediately');
    await Promise.race([
      cancelled.messageReady,
      cancelled.startup.then(() => { throw new Error('projection settled before cancellation'); }),
    ]);
    viewport.cancelCutAnimation();
    cancelled.release();
    check(!await cancelled.startup && !viewport.cutAnimation && !viewport.cutMarks && viewport.controls.enabled,
      'late projection revived a cancelled animation');
  } finally {
    viewport.cancelCutAnimation();
    viewport.reducedMotion = preference;
    viewport.remove();
  }
});

test('laser cut retains marks at the configured width until cleared', async () => {
  const viewport = document.createElement('zknife-viewport');
  viewport.style.cssText = 'position:fixed;left:-1000px;width:320px;height:240px';
  document.body.append(viewport);
  const bounds = { min:[0,0,0], max:[100,100,10] };
  const spec = { bounds, clearance:4, graph:{ points:[[10,50],[90,50]], edges:[{ a:0, b:1, knife:true }] } };
  try {
    viewport.setSourceMesh([{ positions:new Float32Array([
      0,0,0, 100,0,0, 0,100,10, 100,0,0, 100,100,10, 0,100,10,
    ]) }], bounds);
    await viewport.startCutAnimation(spec);
    const animation = viewport.cutAnimation;
    if (animation) {
      viewport.setCutAnimationProgress(1);
      viewport.updateCutAnimation(animation.progressStarted + animation.progressDuration);
      const width = geometry => {
        const positions = geometry.attributes.position;
        const ys = Array.from({ length:positions.count }, (_, i) => positions.getY(i));
        return Math.max(...ys) - Math.min(...ys);
      };
      near(width(animation.trailGeometry), 4, 1e-5);
      check(width(animation.glow.geometry) > 4, 'glowing cut is not wider than the configured black mark');
      const finished = viewport.finishCutAnimation();
      viewport.updateCutAnimation(animation.progressStarted + 500);
      viewport.updateCutAnimation(animation.returnStarted + 450);
      await finished;
    } else {
      await viewport.finishCutAnimation();
    }
    const marks = viewport.cutMarks;
    check(marks && marks.parent && marks.geometry.attributes.position.count > 0, 'finished cut did not retain its marks');
    const p = marks.geometry.attributes.position;
    const ys = Array.from({ length:p.count }, (_, i) => p.getY(i));
    near(Math.max(...ys) - Math.min(...ys), 4, 1e-5);
    viewport.setPieces([{ positions:new Float32Array([0,0,0, 100,0,0, 0,100,10]) }], bounds, { frame:false });
    check(viewport.cutMarks === marks && marks.parent, 'preview replacement removed marks before separation');
    viewport.clearCutMarks();
    check(!viewport.cutMarks && !marks.parent, 'cut marks were not cleared');
  } finally { viewport.remove(); }
});

test('laser marks follow sloped source surfaces and leave gaps unmarked', async () => {
  const viewport = document.createElement('zknife-viewport');
  viewport.style.cssText = 'position:fixed;left:-1000px;width:320px;height:240px';
  document.body.append(viewport);
  const bounds = { min:[0,0,0], max:[100,20,9] };
  const spec = { bounds, clearance:1, graph:{ points:[[5,10],[95,10]], edges:[{ a:0, b:1, knife:true }] } };
  const preference = viewport.reducedMotion;
  try {
    // Two separate sloped patches, with no material between x=40 and x=60.
    viewport.setSourceMesh([{ positions:new Float32Array([
      0,0,2, 40,0,6, 0,20,2, 40,0,6, 40,20,6, 0,20,2,
      60,0,9, 100,0,7, 60,20,9, 100,0,7, 100,20,7, 60,20,9,
    ]) }], bounds);
    viewport.reducedMotion = { matches:false };
    await viewport.startCutAnimation(spec);
    const animation = viewport.cutAnimation;
    check(animation, 'laser animation did not start');
    viewport.setCutAnimationProgress(1);
    viewport.updateCutAnimation(animation.progressStarted + animation.progressDuration);

    const checkSurface = (geometry, label) => {
      const positions = geometry.attributes.position;
      let left = 0, right = 0;
      for (let i = geometry.drawRange.start; i + 2 < Math.min(positions.count, geometry.drawRange.start + geometry.drawRange.count); i += 3) {
        const xs = [positions.getX(i), positions.getX(i + 1), positions.getX(i + 2)];
        const ys = [positions.getY(i), positions.getY(i + 1), positions.getY(i + 2)];
        const area = (xs[1] - xs[0]) * (ys[2] - ys[0]) - (xs[2] - xs[0]) * (ys[1] - ys[0]);
        if (Math.abs(area) < 1e-8) continue;
        const min = Math.min(...xs), max = Math.max(...xs);
        // The 90-unit path is sampled at roughly 1/1024 intervals; allow
        // two intervals at either edge but no bridge across the gap.
        check(max <= 40.2 || min >= 59.8, `${label} spans the surface gap`);
        const x = (xs[0] + xs[1] + xs[2]) / 3;
        const z = (positions.getZ(i) + positions.getZ(i + 1) + positions.getZ(i + 2)) / 3;
        const surface = x < 50 ? 2 + x * 0.1 : 12 - x * 0.05;
        check(Math.abs(z - surface) < 0.3, `${label} is not near the sloped surface at x=${x}: z=${z}`);
        if (x < 35) left++; else if (x > 65) right++;
      }
      check(left && right, `${label} did not cover both surface patches`);
    };
    checkSurface(animation.trailGeometry, 'dark trail');
    checkSurface(animation.glow.geometry, 'glowing trail');
    const finished = viewport.finishCutAnimation();
    viewport.updateCutAnimation(animation.progressStarted + 500);
    viewport.updateCutAnimation(animation.returnStarted + 450);
    await finished;
    check(viewport.cutMarks?.parent, 'finished cut did not retain marks');
    checkSurface(viewport.cutMarks.geometry, 'retained marks');
    viewport.clearCutMarks();
    check(!viewport.cutMarks, 'surface marks were not cleared');
  } finally {
    viewport.reducedMotion = preference;
    viewport.remove();
  }
});

test('laser cut spawns dust ahead and lights it as the beam approaches', async () => {
  const viewport = document.createElement('zknife-viewport');
  viewport.style.cssText = 'position:fixed;left:-1000px;width:320px;height:240px';
  document.body.append(viewport);
  const bounds = { min:[0,0,0], max:[100,100,10] };
  const spec = { bounds, graph: { points:[[0,50],[100,50]], edges:[{ a:0, b:1, knife:true }] } };
  try {
    viewport.setSourceMesh([{ positions: new Float32Array([0,0,0, 100,0,0, 0,100,10]) }], bounds);
    await viewport.startCutAnimation(spec);
    const a = viewport.cutAnimation;
    if (!a) return; // Reduced motion has no decorative effects.
    viewport.setCutAnimationProgress(0.2);
    viewport.updateCutAnimation(a.progressStarted + a.progressDuration);
    const beam = a.beam.geometry.attributes.position;
    const index = a.dustCount - 1, mote = a.dustSlots[index];
    const positions = a.dustGeometry.attributes.position, colors = a.dustGeometry.attributes.color;
    check(a.dustSlots.every((slot, i) => slot.active && colors.getX(i) > 0),
      'initial motes were not illuminated around the laser');
    const x = beam.getX(0) + 10, y = beam.getY(0);
    Object.assign(mote, { baseX:x, baseY:y, x:0, y:0, speed:0, pathDistance:30 });
    viewport.updateCutAnimation(a.progressStarted + a.progressDuration);
    const initialLight = colors.getX(index);
    viewport.updateCutAnimation(a.progressStarted + a.progressDuration + 10);
    near(positions.getX(index), x, 1e-6);
    near(positions.getY(index), y, 1e-6);
    viewport.setCutAnimationProgress(0.3);
    viewport.updateCutAnimation(a.progressStarted + a.progressDuration);
    near(positions.getX(index), x, 1e-6);
    check(colors.getX(index) > initialLight, 'dust did not brighten as the beam approached');
    viewport.setCutAnimationProgress(0.7);
    viewport.updateCutAnimation(a.progressStarted + a.progressDuration);
    check(Math.hypot(positions.getX(index) - x, positions.getY(index) - y) > 30, 'distant mote was not replaced');
    check(positions.getX(index) > beam.getX(0) &&
      Math.hypot(positions.getX(index) - beam.getX(0), positions.getY(index) - beam.getY(0)) < a.extent * 0.12,
      'new dust did not spawn within the leading edge of the radius');
    check(a.dustSlots.filter(slot => slot.active).length === a.dustCount, 'dust density dropped as the beam moved');
    const lit = a.dustSlots.filter((slot, i) => colors.getX(i) > 0.01);
    check(lit.length > a.dustCount / 4, 'moving beam did not illuminate a distributed dust field');
  } finally { viewport.remove(); }
});

async function laserTestApp({ visible = false } = {}) {
  const app = document.createElement('zknife-app');
  app.style.cssText = `position:fixed;left:${visible ? '0' : '-1500px'};top:0;width:800px;height:600px`;
  document.body.append(app);
  const waitFor = async predicate => {
    const deadline = performance.now() + 30000;
    while (!predicate()) {
      if (performance.now() > deadline) throw new Error('laser cut setup timed out');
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
    return { app, waitFor };
  } catch (error) {
    app.remove();
    throw error;
  }
}

test('rotating a generated square pattern preserves its cell size', async () => {
  const { app, waitFor } = await laserTestApp();
  try {
    const spacing = () => {
      const paths = resolveSvgPaths(app.patternSvgForTransform(), { modelBounds: app.state.bounds }).paths;
      const lines = paths.map(({ points: [a, b] }) => {
        const dx = b[0] - a[0], dy = b[1] - a[1], length = Math.hypot(dx, dy);
        return { a, nx: -dy / length, ny: dx / length };
      });
      let best = Infinity;
      for (let i = 0; i < lines.length; i++) for (let j = i + 1; j < lines.length; j++) {
        const a = lines[i], b = lines[j];
        if (Math.abs(a.nx * b.ny - a.ny * b.nx) > 1e-8) continue;
        const distance = Math.abs((b.a[0] - a.a[0]) * a.nx + (b.a[1] - a.a[1]) * a.ny);
        if (distance > 1e-6) best = Math.min(best, distance);
      }
      return best;
    };
    const original = spacing();
    app.patternRotationInput.value = '45';
    app.patternRotationInput.dispatchEvent(new Event('input', { bubbles: true }));
    app.patternRotationInput.dispatchEvent(new Event('change', { bubbles: true }));
    await waitFor(() => app.preparedCut && !app.state.isPreparing);
    near(spacing(), original, 1e-6);
  } finally { app.remove(); }
});

test('pattern icon choices and rotation control update the cut preview', async () => {
  const { app, waitFor } = await laserTestApp();
  try {
    const choices = app.patternShapePicker.querySelectorAll('button[data-shape]');
    check(choices.length === 9 && [...choices].every(button => button.getAttribute('aria-label') &&
      button.textContent.trim() === (button.dataset.shape === 'svg' ? 'SVG' : '')),
      'shape choices do not have the expected accessible labels');
    const triangle = app.patternShapePicker.querySelector('[data-shape="triangle"]');
    triangle.click();
    await waitFor(() => app.preparedCut && !app.state.isPreparing);
    check(triangle.getAttribute('aria-pressed') === 'true' && app.state.patternShape === 'triangle', 'shape choice did not update');
    const beforeRotation = app.preparedCut;
    app.patternRotationRange.value = '45';
    app.patternRotationRange.dispatchEvent(new Event('input', { bubbles: true }));
    check(app.patternRotationInput.value === '45', 'rotation range did not update exact input');
    app.patternRotationRange.dispatchEvent(new Event('change', { bubbles: true }));
    await waitFor(() => app.preparedCut && app.preparedCut !== beforeRotation && !app.state.isPreparing);
    check(app.patternRotationRange.value === '45', 'rotation control did not retain the selected angle');
    app.patternRotationInput.value = '-12.5';
    app.patternRotationInput.dispatchEvent(new Event('input', { bubbles: true }));
    check(Number(app.patternRotationRange.value) === 348, 'exact rotation did not synchronize the visual control');
    app.patternRotationInput.dispatchEvent(new Event('change', { bubbles: true }));
    await waitFor(() => app.preparedCut && !app.state.isPreparing);
    const svg = app.patternShapePicker.querySelector('[data-shape="svg"]');
    svg.click();
    check(!app.svgOptions.hidden && app.generatedOptions.hidden && svg.getAttribute('aria-pressed') === 'true',
      'SVG choice did not reveal file input');
  } finally { app.remove(); }
});

test('workspace groups keep pattern transforms and SVG selection accessible', async () => {
  const { app, waitFor } = await laserTestApp({ visible: true });
  try {
    const headings = [...app.shadowRoot.querySelectorAll('#modelTitle, #patternTitle, #slicingSettingsTitle')];
    check(headings.map(heading => heading.textContent.trim()).join(',') === 'Model,Pattern,Print bed',
      'workspace headings are missing or out of order');
    check(headings.every(heading => heading.getClientRects().length), 'workspace headings are not visible');

    check(app.fitToBedInput.checked && app.svgScaleInput.disabled, 'bed fit should initially lock scale');
    const beforeFreeScale = app.preparedCut;
    app.fitToBedInput.click();
    await waitFor(() => app.preparedCut && app.preparedCut !== beforeFreeScale && !app.state.isPreparing);
    check(!app.svgScaleInput.disabled, 'disabling bed fit did not enable scale');

    const beforeTransform = app.preparedCut;
    for (const [input, value] of [[app.svgOffsetXInput, '13'], [app.svgOffsetYInput, '-7'], [app.svgScaleInput, '0.7']]) {
      input.value = value;
    }
    app.svgScaleInput.dispatchEvent(new Event('change', { bubbles: true }));
    await waitFor(() => app.preparedCut && app.preparedCut !== beforeTransform && !app.state.isPreparing);
    const transform = app.preparedCut.svgTransform;
    check(transform.offsetX === 13 && transform.offsetY === -7 && transform.scale === 0.7,
      'prepared cut did not use the edited offsets and scale');
    check(app.state.svgTransform.offsetX === 13 && app.state.svgTransform.offsetY === -7 &&
      app.state.svgTransform.scale === 0.7, 'edited transform was not retained');

    const beforeFit = app.preparedCut;
    app.fitToBedInput.click();
    await waitFor(() => app.preparedCut && app.preparedCut !== beforeFit && !app.state.isPreparing);
    check(app.svgScaleInput.disabled && app.state.svgTransform.scale === 1 && Number(app.svgScaleInput.value) === 1,
      'enabling bed fit did not reset and disable scale');
    check(!app.viewport.overlayHandles.some(handle => handle.kind === 'scale'), 'bed fit did not lock the scale handle');

    const svgChoice = app.patternShapePicker.querySelector('[data-shape="svg"]');
    const svgInput = app.svgInput;
    let inputClicks = 0;
    svgInput.addEventListener('click', event => { inputClicks++; event.preventDefault(); });
    svgChoice.click();
    check(inputClicks === 1 && app.shadowRoot.querySelector('#svg') === svgInput,
      'SVG choice did not activate the original file input');
    check(app.svgOptions.querySelectorAll('input[type="file"]').length === 1 &&
      !app.svgOptions.querySelector('button'), 'SVG selection added a second picker button');
    check(!app.svgOptions.hidden && app.generatedOptions.hidden && !app.advancedSection.hidden,
      'SVG selection did not keep the expected pattern controls visible');
  } finally { app.remove(); }
});

test('new generated pattern choices prepare cuts', async () => {
  const { app, waitFor } = await laserTestApp();
  try {
    for (const shape of ['trapezoid', 'brick']) {
      const previous = app.preparedCut;
      const button = app.patternShapePicker.querySelector(`[data-shape="${shape}"]`);
      check(button, `${shape} choice is missing`);
      button.click();
      await waitFor(() => app.preparedCut && app.preparedCut !== previous && !app.state.isPreparing);
      check(button.getAttribute('aria-pressed') === 'true' && app.state.patternShape === shape,
        `${shape} choice did not update`);
      check(app.preparedCut.graph.edges.some(edge => edge.knife), `${shape} did not prepare a cut`);
    }
  } finally { app.remove(); }
});

test('translated generated patterns cover the full model', async () => {
  const { app, waitFor } = await laserTestApp();
  try {
    const original = app.preparedCut;
    app.svgOffsetXInput.value = '263';
    app.svgOffsetYInput.value = '-197';
    app.svgOffsetXInput.dispatchEvent(new Event('change', { bubbles: true }));
    await waitFor(() => app.preparedCut && app.preparedCut !== original && !app.state.isPreparing);
    const spec = app.preparedCut;
    check(spec.svgTransform.offsetX === 263 && spec.svgTransform.offsetY === -197, 'translation was not applied');
    for (const axis of [0, 1]) for (const wall of [spec.bounds.min[axis], spec.bounds.max[axis]]) {
      check(spec.graph.edges.some(edge => edge.knife && [edge.a, edge.b].some(i => Math.abs(spec.graph.points[i][axis] - wall) < 1e-6)),
        `translated pattern does not reach boundary ${axis}:${wall}`);
    }
  } finally { app.remove(); }
});

test('dragging shows live pattern lines before preparing on release', async () => {
  const { app, waitFor } = await laserTestApp();
  const viewport = app.viewport, client = app.geometryClient, prepare = client.prepare;
  let calls = 0;
  client.prepare = (...args) => { calls++; return prepare.apply(client, args); };
  try {
    const originalHandles = new Map(viewport.overlayHandles.map(handle => [handle.kind, handle.button]));
    const transform = { ...app.state.svgTransform, offsetX: 13, offsetY: 7 };
    viewport.dispatchEvent(new CustomEvent('svgtransformchange', { detail: { transform, dragging: true } }));
    await waitFor(() => viewport.overlayTransform.offsetX === 13 && app.preparationFrame === null);
    check(calls === 0 && !app.preparedCut, 'dragging waited for canonical preparation');
    check(viewport.overlayHandles.some(handle => handle.kind === 'translate' && handle.button instanceof HTMLButtonElement), 'translation arrow is missing');
    check(!viewport.overlayHandles.some(handle => handle.kind === 'scale'), 'bed fit should disable the scale handle');
    check(viewport.overlayHandles.every(handle => originalHandles.get(handle.kind) === handle.button), 'drag preview replaced overlay icons');
    const lines = viewport.overlayGroup.children.filter(item => item.isLine);
    check(lines.some(line => Math.abs(line.geometry.attributes.position.getX(0) - 13) < 0.01),
      'drag preview did not move the pattern');
    viewport.dispatchEvent(new CustomEvent('svgtransformchange', { detail: { transform, dragging: false } }));
    await waitFor(() => app.preparedCut && !app.state.isPreparing);
    check(calls === 1 && app.preparedCut.svgTransform.offsetX === 13, 'release did not prepare the final transform');
  } finally { client.prepare = prepare; app.remove(); }
});

test('bed fit locks scale and free scaling restores it', async () => {
  const { app, waitFor } = await laserTestApp();
  try {
    check(app.fitToBedInput.checked && app.svgScaleInput.disabled, 'bed fit was not enabled by default');
    check(!app.viewport.overlayHandles.some(handle => handle.kind === 'scale'), 'scale handle was not locked');
    app.fitToBedInput.click();
    await waitFor(() => app.preparedCut && !app.state.isPreparing);
    check(!app.svgScaleInput.disabled && app.viewport.overlayHandles.some(handle => handle.kind === 'scale'), 'free scaling was not enabled');
    app.svgScaleInput.value = '0.7';
    app.svgScaleInput.dispatchEvent(new Event('change', { bubbles: true }));
    await waitFor(() => app.preparedCut && !app.state.isPreparing);
    check(app.state.svgTransform.scale === 0.7, 'free scale was not applied');
    app.fitToBedInput.click();
    await waitFor(() => app.preparedCut && !app.state.isPreparing);
    check(app.svgScaleInput.disabled && app.state.svgTransform.scale === 1, 'bed fit did not restore fitted scale');
  } finally { app.remove(); }
});

test('cut progress paints before visual startup while the worker runs', async () => {
  const { app, waitFor } = await laserTestApp();
  const viewport = app.viewport, client = app.geometryClient;
  const originalCut = client.cut, originalCancel = client.cancel;
  const originalStart = viewport.startCutAnimation, originalProgress = viewport.setCutAnimationProgress;
  let rejectWorker, releaseStart, startupEntered = false, painted = false;
  const trace = [];
  try {
    requestAnimationFrame(() => setTimeout(() => {
      const rect = app.cutProgress.getBoundingClientRect();
      painted = !app.cutProgress.hidden && getComputedStyle(app.cutProgress).display !== 'none' &&
        rect.width > 0 && rect.height > 0;
    }, 0));
    client.cut = options => {
      options.onProgress({ stage: 'partitioning-source', completed: 2, total: 10 });
      return new Promise((resolve, reject) => { rejectWorker = reject; });
    };
    client.cancel = () => rejectWorker?.(new Error('cancelled worker'));
    viewport.setCutAnimationProgress = value => { trace.push(value); };
    viewport.startCutAnimation = () => {
      startupEntered = true;
      check(painted, 'visual startup ran before cut progress had a paint opportunity');
      check(rejectWorker, 'visual startup delayed the cutting worker');
      return new Promise(resolve => { releaseStart = resolve; });
    };
    const cut = app.cut();
    await waitFor(() => startupEntered);
    check(app.state.isCutting && !app.cutProgress.hidden, 'pending visual startup hid cut progress');
    check(trace.length === 2 && trace[1] === 0.2, 'worker progress before visual startup was not retained');
    app.invalidateInputs();
    releaseStart(false);
    await cut;
    check(!app.state.isCutting && !app.state.cutResult && app.cutProgress.hidden,
      'cancelling pending visual startup left a cut active');
  } finally {
    client.cut = originalCut;
    client.cancel = originalCancel;
    viewport.startCutAnimation = originalStart;
    viewport.setCutAnimationProgress = originalProgress;
    app.remove();
  }
});

test('visual startup failure cancels the worker and discards its operation', async () => {
  const { app } = await laserTestApp();
  const viewport = app.viewport, client = app.geometryClient;
  const originalCut = client.cut, originalCancel = client.cancel, originalStart = viewport.startCutAnimation;
  let rejectWorker, cancelled = false, discarded = false, session, originalDiscard;
  try {
    client.cut = () => {
      session = app.workspaceSession;
      originalDiscard = session.discard;
      session.discard = function (...args) {
        discarded = true;
        return originalDiscard.apply(this, args);
      };
      return new Promise((resolve, reject) => { rejectWorker = reject; });
    };
    client.cancel = () => {
      cancelled = true;
      rejectWorker?.(new Error('cancelled worker'));
    };
    viewport.startCutAnimation = async () => { throw new Error('visual setup failed'); };
    await app.cut();
    check(cancelled && discarded, 'visual failure did not cancel and clean up the worker operation');
    check(!app.state.isCutting && !app.state.cutResult && app.cutProgress.hidden,
      'visual failure left the cut active');
    check(app.status.textContent.includes('visual setup failed'), 'visual failure was not reported');
  } finally {
    if (session && originalDiscard) session.discard = originalDiscard;
    client.cut = originalCut;
    client.cancel = originalCancel;
    viewport.startCutAnimation = originalStart;
    app.remove();
  }
});

test('laser cut progress follows only current partition batches and cancellation restores the source', async () => {
  const { app, waitFor } = await laserTestApp();
  const viewport = app.viewport, client = app.geometryClient;
  const originalCut = client.cut, originalProgress = viewport.setCutAnimationProgress;
  const progress = [];
  let pending, rejectCut;
  try {
    client.cut = options => {
      pending = options;
      return new Promise((resolve, reject) => { rejectCut = reject; });
    };
    viewport.setCutAnimationProgress = value => {
      progress.push(value);
      originalProgress.call(viewport, value);
    };
    const position = viewport.camera.position.clone(), target = viewport.controls.target.clone();
    const nearPlane = viewport.camera.near, farPlane = viewport.camera.far;
    const cut = app.cut();
    await waitFor(() => pending);
    const overlay = app.cutProgress, bar = app.cutProgressBar;
    const workspace = viewport.getBoundingClientRect(), overlayRect = overlay.getBoundingClientRect();
    check(!overlay.hidden && app.progress.hidden, 'cut progress did not move out of the sidebar');
    check(overlayRect.left >= workspace.left && overlayRect.right <= workspace.right &&
      overlayRect.top >= workspace.top && overlayRect.bottom <= workspace.bottom, 'cut progress is outside the viewport');
    const report = (stage, completed, total) => pending.onProgress({ stage, completed, total });
    report('partitioning-source', 2, 10);
    near(bar.value, 0.2, 1e-9);
    check(app.cutProgressMessage.textContent.includes('Partitioning'), 'cut overlay did not show the current stage');
    check(app.cutProgressCount.textContent === '2 / 10', 'progress counts are not separate from the stage');
    const messageRect = app.cutProgressMessage.getBoundingClientRect(), countRect = app.cutProgressCount.getBoundingClientRect();
    check(messageRect.right <= countRect.left && Math.abs(messageRect.top - countRect.top) < 1,
      'progress status and counts are not on one line');
    report('constructing-caps', 9, 10);
    report('partitioning-source', 7, undefined);
    check(app.cutProgressCount.textContent === '7', 'missing total did not clear the previous count');
    report('partitioning-source', NaN, 10);
    report('partitioning-source', 1, 10);
    report('partitioning-source', 50, 10);
    check(progress.length === 3, `unexpected trace updates: ${progress}`);
    near(progress[0], 0.2, 1e-9);
    near(progress[1], 0.2, 1e-9);
    near(progress[2], 1, 1e-9);
    app.invalidateInputs();
    check(overlay.hidden, 'cancelled cut left progress over the viewport');
    report('partitioning-source', 5, 10);
    check(progress.length === 3, 'stale progress advanced the trace');
    rejectCut(new Error('cancelled worker'));
    await cut;
    check(!app.state.cutResult && !app.state.isCutting, 'cancelled cut published a result');
    near(viewport.camera.position.distanceTo(position), 0, 1e-8);
    near(viewport.controls.target.distanceTo(target), 0, 1e-8);
    near(viewport.camera.near, nearPlane, 1e-8);
    near(viewport.camera.far, farPlane, 1e-8);
    check(viewport.controls.enabled, 'cancellation did not restore orbit controls');
  } finally {
    client.cut = originalCut;
    viewport.setCutAnimationProgress = originalProgress;
    app.remove();
  }
});

test('laser cut waits for return before publishing and ignores a cancelled finish', async () => {
  const { app, waitFor } = await laserTestApp();
  const viewport = app.viewport, client = app.geometryClient;
  const originalCut = client.cut, originalFinish = viewport.finishCutAnimation;
  let releaseFinish, enteredFinish = false;
  try {
    client.cut = async ({ spec }) => ({
      revision: spec.revision, modelId: spec.modelId, status: 'removed-all',
      pieces: [], input: app.state.sourceMetadata,
      cut: { exportable: false, pathReports: [], validation: { localSeams: 'passed' } }, warnings: [],
    });
    viewport.finishCutAnimation = () => {
      enteredFinish = true;
      return new Promise(resolve => { releaseFinish = resolve; });
    };
    const cut = app.cut();
    await waitFor(() => enteredFinish);
    check(!app.state.cutResult && viewport.pieceMeshes.length === 0, 'result appeared before visual return');
    app.invalidateInputs();
    releaseFinish();
    await cut;
    check(!app.state.cutResult && viewport.pieceMeshes.length === 0, 'cancelled finish published a stale result');
  } finally {
    client.cut = originalCut;
    viewport.finishCutAnimation = originalFinish;
    app.remove();
  }
});

test('laser cut worker failure restores interaction and allows another cut', async () => {
  const { app, waitFor } = await laserTestApp();
  const viewport = app.viewport, client = app.geometryClient;
  const originalCut = client.cut, originalSetPieces = viewport.setPieces, originalSetSpacing = viewport.setSpacing;
  const renderer = viewport.focusRenderer, setBloomEnabled = renderer.setBloomEnabled;
  const bloomChanges = [];
  renderer.setBloomEnabled = function (enabled) {
    bloomChanges.push(enabled);
    return setBloomEnabled.call(this, enabled);
  };
  let previewSeen = false;
  const position = viewport.camera.position.clone(), target = viewport.controls.target.clone();
  try {
    client.cut = async () => { throw new Error('controlled laser worker failure'); };
    await app.cut();
    check(!app.state.cutResult && !app.state.isCutting, 'failed cut left a result or active request');
    near(viewport.camera.position.distanceTo(position), 0, 1e-8);
    near(viewport.controls.target.distanceTo(target), 0, 1e-8);
    check(viewport.controls.enabled && viewport.overlayGroup.visible, 'failed cut did not restore interaction and overlay');
    check(bloomChanges.at(-1) !== true, 'failed cut left bloom enabled');
    check(!viewport.cutMarks, 'failed cut left black marks');
    client.cut = originalCut;
    viewport.setPieces = function (...args) {
      check(!this.cutAnimation, 'pieces appeared before the laser returned');
      near(this.camera.position.distanceTo(position), 0, 1e-8);
      near(this.controls.target.distanceTo(target), 0, 1e-8);
      check(this.cutMarks?.parent, 'marks disappeared before preview replacement');
      previewSeen = true;
      const result = originalSetPieces.apply(this, args);
      check(this.cutMarks?.parent, 'preview replacement removed cut marks');
      return result;
    };
    viewport.setSpacing = function (amount) {
      if (amount > 0) check(!this.cutMarks, 'cut marks survived the start of separation');
      return originalSetSpacing.call(this, amount);
    };
    await app.cut();
    check(app.state.cutResult?.status === 'cut', 'subsequent cut failed');
    check(previewSeen, 'successful cut did not show region previews');
    await waitFor(() => app.spacingAnimationFrame === null);
    near(app.state.regionSpacing, 5, 1e-9);
  } finally {
    client.cut = originalCut;
    viewport.setPieces = originalSetPieces;
    viewport.setSpacing = originalSetSpacing;
    renderer.setBloomEnabled = setBloomEnabled;
    app.remove();
  }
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
    const sourceColor = app.viewport.meshGroup.children[0].material.color.getHex();
    for (const [input, value] of [[app.bedWidthInput, '70'], [app.bedDepthInput, '40']]) {
      input.value = value;
      input.dispatchEvent(new Event('input', { bubbles:true }));
      input.dispatchEvent(new Event('change', { bubbles:true }));
    }
    await waitFor(() => app.preparedCut && !app.state.isPreparing);
    await app.cut();
    check(app.state.cutResult?.status === 'cut', 'cut did not produce regions');
    const clickRegion = selector => {
      const button = app.pieceList.querySelector(selector);
      check(button && !button.disabled, `missing enabled ${selector}`);
      (button.querySelector('span, svg') || button).dispatchEvent(new MouseEvent('click', { bubbles: true }));
    };
    clickRegion('[data-piece-select="0"]');
    check(app.state.selectedPieceIndex === 0, 'region selection failed');
    clickRegion('[data-piece-select="0"]');
    check(app.state.selectedPieceIndex === null, 'region selection did not toggle off');
    clickRegion('[data-piece-toggle="0"]');
    check(app.state.pieceVisible[0] === false, 'region visibility did not toggle');
    clickRegion('[data-piece-isolate="0"]');
    check(app.state.isolation?.index === 0 && app.state.pieceVisible[0], 'region isolation failed');
    clickRegion('[data-piece-isolate="0"]');
    check(app.state.isolation === null && !app.state.pieceVisible[0], 'region isolation did not restore visibility');
    let exported = null;
    const exportPiece = app.exportPiece;
    app.exportPiece = index => { exported = index; };
    clickRegion('[data-piece="0"]');
    check(exported === 0, 'region export did not dispatch');
    app.state.isCutting = true;
    app.renderPieces();
    const disabled = app.pieceList.querySelector('[data-piece="0"]');
    check(disabled.disabled, 'export control should be disabled while cutting');
    exported = null;
    disabled.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    check(exported === null, 'disabled export dispatched an action');
    app.state.isCutting = false;
    app.exportPiece = exportPiece;
    app.renderPieces();
    if (!app.viewport.reducedMotion.matches) {
      await waitFor(() => app.state.regionSpacing > 0 && app.state.regionSpacing < 5);
    }
    await waitFor(() => app.spacingAnimationFrame === null);
    near(app.state.regionSpacing, 5, 1e-9);
    near(app.viewport.spacingAmount, 0.05, 1e-9);
    check(app.regionSpacingInput.value === '5' && app.regionSpacingValue.textContent === '5%', 'spacing control is not synchronized');
    const colorToggle = app.colorRegionsInput;
    check(!colorToggle.checked, 'region colors are enabled by default');
    check(app.viewport.pieceMeshes.every(mesh => mesh.material.color.getHex() === sourceColor),
      'uncolored regions do not match the source');
    colorToggle.click();
    check(colorToggle.checked && new Set(app.viewport.pieceMeshes.map(mesh => mesh.material.color.getHex())).size > 1,
      'color toggle did not distinguish regions');
    const piece = app.viewport.pieceMeshes[0];
    near(piece.position.x, piece.userData.spacingOffset.x * 0.05, 1e-9);
    near(piece.position.y, piece.userData.spacingOffset.y * 0.05, 1e-9);

    await app.cut();
    check(colorToggle.checked && new Set(app.viewport.pieceMeshes.map(mesh => mesh.material.color.getHex())).size > 1,
      'region colors were lost on a subsequent cut');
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
    check(new Set(app.viewport.pieceMeshes.map(mesh => mesh.material.color.getHex())).size > 1,
      'region colors were lost after switching views');
    colorToggle.click();
    check(!colorToggle.checked && app.viewport.pieceMeshes.every(mesh => mesh.material.color.getHex() === sourceColor),
      'disabling region colors did not restore the source color');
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
