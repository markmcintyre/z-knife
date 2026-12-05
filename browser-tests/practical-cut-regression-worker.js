import { boxStl, makeBoxMesh, makeHollowCubeMesh, combineMeshes, makeDenseReliefMesh } from '../test/fixtures.js';
import { writeBinaryStl } from '../src/geometry/mesh-io.js';
import { prepareCut } from '../src/geometry/prepare-cut.js';
import { runDirectCut } from '../src/geometry/practical-cut.js';
import { removeOperation } from '../src/geometry/workspace.js';
import { fitPatternToBed, generatePatternSvg } from '../src/svg/patterns.js';

const budget = 256 * 1024 * 1024;
const cubeBounds = { min: [-50, -50, -50], max: [50, 50, 50] };
const hollowBounds = { min: [-5, -5, -5], max: [5, 5, 5] };
const check = (condition, message) => { if (!condition) throw new Error(message); };
const close = (actual, expected, tolerance, label) => check(Number.isFinite(actual) && Math.abs(actual - expected) <= tolerance, `${label}: expected ${expected}, got ${actual}`);
const pointKey = point => point.map(value => value === 0 ? 0 : value).join(',');
const recordKey = bytes => Array.from(bytes, value => value.toString(16).padStart(2, '0')).join('');

// Parse the published bytes without using the cutter's mesh reader or validator.
// Exact serialized float32 edge incidence checks both closure and opposite winding.
function inspect(buffer, verifyNormals = false) {
  const bytes = new Uint8Array(buffer), view = new DataView(buffer);
  check(bytes.length >= 84, 'Truncated STL header');
  const count = view.getUint32(80, true);
  check(count > 0 && bytes.length === 84 + 50 * count, 'Invalid binary STL length/count');
  const bounds = { min: [Infinity, Infinity, Infinity], max: [-Infinity, -Infinity, -Infinity] };
  const edges = new Map(), records = new Map(), parents = Array.from({ length: count }, (_, i) => i);
  const find = i => { while (parents[i] !== i) { parents[i] = parents[parents[i]]; i = parents[i]; } return i; };
  const join = (a, b) => { a = find(a); b = find(b); if (a !== b) parents[b] = a; };
  let volume6 = 0;
  for (let i = 0; i < count; i++) {
    const offset = 84 + i * 50, record = recordKey(bytes.subarray(offset, offset + 50));
    records.set(record, (records.get(record) ?? 0) + 1);
    const points = Array.from({ length: 3 }, (_, vertex) => Array.from({ length: 3 }, (_, axis) => {
      const value = view.getFloat32(offset + 12 + 12 * vertex + 4 * axis, true);
      check(Number.isFinite(value), 'Nonfinite output coordinate');
      bounds.min[axis] = Math.min(bounds.min[axis], value); bounds.max[axis] = Math.max(bounds.max[axis], value);
      return value === 0 ? 0 : value;
    }));
    const [a, b, c] = points, ab = b.map((x, j) => x - a[j]), ac = c.map((x, j) => x - a[j]);
    const cross = [ab[1]*ac[2]-ab[2]*ac[1], ab[2]*ac[0]-ab[0]*ac[2], ab[0]*ac[1]-ab[1]*ac[0]];
    check(cross.some(value => value !== 0), 'Degenerate output triangle');
    if (verifyNormals) {
      const length = Math.hypot(...cross);
      for (let axis = 0; axis < 3; axis++) close(view.getFloat32(offset + 4 * axis, true), cross[axis] / length, 1e-5, 'Output normal');
    }
    volume6 += a[0]*cross[0] + a[1]*cross[1] + a[2]*cross[2];
    for (let j = 0; j < 3; j++) {
      const u = pointKey(points[j]), v = pointKey(points[(j+1)%3]);
      check(u !== v, 'Collapsed output edge');
      const forward = u < v, key = forward ? `${u}|${v}` : `${v}|${u}`;
      const edge = edges.get(key) ?? { count: 0, direction: 0, triangle: i };
      if (edge.count) join(i, edge.triangle);
      edge.count++; edge.direction += forward ? 1 : -1; edges.set(key, edge);
    }
  }
  for (const [key, edge] of edges) check(edge.count === 2 && edge.direction === 0, `Open, nonmanifold, or misoriented edge ${key}`);
  return { count, bounds, volume: volume6 / 6, components: new Set(parents.map((_, i) => find(i))).size, records };
}

async function requireRemoved(sessionId, operationId, label) {
  const root = await navigator.storage.getDirectory();
  let session;
  try { session = await root.getDirectoryHandle(`zknife-${sessionId}`); }
  catch (error) { if (error.name === 'NotFoundError') return; throw error; }
  try { await session.getDirectoryHandle(operationId); }
  catch (error) { if (error.name === 'NotFoundError') return; throw error; }
  throw new Error(`${label}: operation directory was not removed`);
}

async function prepare(bounds, path, clearance) {
  const [x, y] = bounds.min, width = bounds.max[0] - x, height = bounds.max[1] - y;
  return prepareCut({ revision: 1, modelId: 'regression', bounds, clearance,
    svgText: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${x} ${y} ${width} ${height}">${(Array.isArray(path) ? path : [path]).map((d, i) => `<path id="knife${i}" d="${d}"/>`).join('')}</svg>` });
}

async function transaction({ bytes, bounds, path, svgText, clearance = 0, diagnostics = false, classifier = 'cpu', gpuBufferSets = 1, modelTransform, verifyNormals = false, cancel = false, preAborted = false, expectedError, checkResult }) {
  const sessionId = crypto.randomUUID(), operationId = crypto.randomUUID(), controller = new AbortController();
  const spec = svgText === undefined ? await prepare(bounds, path, clearance) :
    await prepareCut({ revision: 1, modelId: 'regression', bounds, clearance, svgText });
  if (preAborted) controller.abort();
  let progress = false;
  try {
    let result;
    try {
      result = await runDirectCut({ file: new File([bytes], 'fixture.stl'), spec, resourceBudget: budget,
        sessionId, operationId, classifier, gpuBufferSets, modelTransform, batchTriangles: 16384, diagnostics, signal: controller.signal,
        onProgress: () => { progress = true; if (cancel) controller.abort(); } });
    } catch (error) {
      if (!expectedError) throw error;
      check(error.code === expectedError, `Expected ${expectedError}, got ${error.code}: ${error.message}`);
      if (cancel) check(progress, 'Cancellation did not occur during progress');
      await requireRemoved(sessionId, operationId, expectedError);
      return null;
    }
    check(!expectedError, `Expected ${expectedError}, but output was published`);
    check(result.cut?.validation?.localSeams === 'passed', 'Mandatory local seam validation not reported');
    check(result.cut.validation.mode === (diagnostics ? 'passed' : 'not-run'), 'Incorrect diagnostic mode');
    boundsEqual(result.bounds, bounds, 'Reported source bounds');
    if (checkResult) checkResult(result, spec);
    if (modelTransform) for (const end of ['min', 'max']) for (let axis = 0; axis < 3; axis++)
      check(result.bounds[end][axis] === bounds[end][axis], 'Transformed source bounds must match output coordinates');
    const pieces = await Promise.all(result.pieces.map(async piece => {
      const file = piece.file;
      check(file.size === piece.byteLength, 'Published byte length does not match metadata');
      return inspect(await file.arrayBuffer(), verifyNormals);
    }));
    return pieces;
  } finally { await removeOperation({ sessionId, operationId }); }
}

function boundsEqual(actual, expected, label) {
  for (const end of ['min', 'max']) for (let axis = 0; axis < 3; axis++) close(actual[end][axis], expected[end][axis], 1e-4, `${label} ${end}[${axis}]`);
}
function volume(piece, expected, label) { close(piece.volume, expected, Math.max(0.002, expected * 2e-6), label); }
function recordsEqual(actual, expected, label) {
  check(actual.size === expected.size, `${label}: changed source records`);
  for (const [record, count] of expected) check(actual.get(record) === count, `${label}: source record not preserved`);
}

function capturedFacetFixture(bounds) {
  const a = [410.3888854980469, 8.466670989990234, 0.7999999523162842];
  const b = [410.70001220703125, 8.466670989990234, 0.9599999785423279];
  const c = [410.70001220703125, 8.777777671813965, 0.9599999785423279];
  const prism = {
    positions: new Float64Array([...a, ...b, ...c, a[0], a[1], bounds.min[2], b[0], b[1], bounds.min[2], c[0], c[1], bounds.min[2]]),
    triangles: new Uint32Array([0, 1, 2, 3, 5, 4, 1, 0, 3, 1, 3, 4, 2, 1, 4, 2, 4, 5, 0, 2, 5, 0, 5, 3]),
  };
  const [x, y, z] = bounds.min, ymax = bounds.max[1], zmax = bounds.max[2];
  return writeBinaryStl(combineMeshes(prism,
    makeBoxMesh([x, y, z], [x + 1, y + 1, zmax]),
    makeBoxMesh([x, ymax - 1, z], [x + 1, ymax, zmax])));
}

self.onmessage = async () => {
  const completed = [];
  const run = async (label, action) => { await action(); completed.push(label); };
  try {
    const cube = boxStl(), hollow = writeBinaryStl(makeHollowCubeMesh());
    for (const diagnostics of [false, true]) await run(`captured float32 boundary collapse diagnostics=${diagnostics}`, async () => {
      const bounds = { min: [-89.30000305175781, -125, 0], max: [410.70001220703125, 575, 1.9199999570846558] };
      const fit = fitPatternToBed({ pattern: 'hexagon', bedWidth: 250, bedDepth: 250, rotation: 0 });
      const svgText = generatePatternSvg({ bounds, pattern: 'hexagon', ...fit, rotation: 0 });
      const pieces = await transaction({
        bytes: capturedFacetFixture(bounds), bounds, svgText, clearance: 0.1, diagnostics,
        modelTransform: { scaleX: 1, scaleY: 1, centerX: 0, centerY: 0 },
        checkResult: (result, spec) => {
          check(result.status === 'cut' && result.pieces.length > 0, 'Captured facet must produce a nonempty cut');
          check(spec.approximation.distance > 0 && spec.approximation.distance <= 0.0125, 'Captured facet requires a bounded adjustment');
          check(JSON.stringify(result.svg.approximation) === JSON.stringify(spec.approximation), 'Result must report the prepared adjustment');
          check(result.warnings.some(warning => /^Cut pattern shifted by .+ mm to avoid coincident STL boundaries\.$/.test(warning)), 'Adjustment warning missing');
          for (const end of ['min', 'max']) for (let axis = 0; axis < 3; axis++)
            check(result.input.bounds[end][axis] === bounds[end][axis], 'Transformed input bounds changed');
        },
      });
      check(pieces.length > 0 && pieces.every(piece => piece.volume > 0), 'Captured fixture output volumes must be positive');
    });
    for (const diagnostics of [false, true]) await run(`cube straight diagnostics=${diagnostics}`, async () => {
      const pieces = await transaction({ bytes: cube, bounds: cubeBounds, path: 'M0 -60 L0 60', diagnostics });
      check(pieces.length === 2, 'Straight cut must produce two planar regions');
      pieces.sort((a, b) => a.bounds.min[0] - b.bounds.min[0]);
      for (let i = 0; i < 2; i++) {
        volume(pieces[i], 500000, 'Straight cut volume'); check(pieces[i].components === 1, 'Cube region must be connected');
        boundsEqual(pieces[i].bounds, { min: [i ? 0 : -50, -50, -50], max: [i ? 50 : 0, 50, 50] }, 'Straight cut');
      }
    });
    await run('unaffected binary records survive CPU and GPU cuts', async () => {
      const view = new DataView(cube), bytes = new Uint8Array(cube), expected = [new Map(),new Map()];
      for(let i=0;i<view.getUint32(80,true);i++) {
        const at=84+i*50, x=[0,1,2].map(j=>view.getFloat32(at+12+j*12,true));
        const side=x.every(v=>v<0)?0:x.every(v=>v>0)?1:-1;
        if(side>=0){const key=recordKey(bytes.subarray(at,at+50)),m=expected[side];m.set(key,(m.get(key)??0)+1);}
      }
      check(expected.every(m=>m.size>0),'Fixture lacks unaffected records on both sides');
      for(const classifier of navigator.gpu?['cpu','webgpu']:['cpu']) {
        const pieces=await transaction({bytes:cube,bounds:cubeBounds,path:'M0 -60 L0 60',classifier});
        pieces.sort((a,b)=>a.bounds.min[0]-b.bounds.min[0]);
        for(let side=0;side<2;side++)for(const [key,count] of expected[side])check(pieces[side].records.get(key)>=count,`${classifier}: changed an unaffected STL record`);
      }
    });
    await run('anisotropic model scaling preserves Z and regenerates normals', async () => {
      const bytes = cube.slice(0), view = new DataView(bytes);
      for (let i = 0; i < view.getUint32(80, true); i++) {
        const offset = 84 + 50 * i;
        view.setFloat32(offset, 1, true); view.setFloat32(offset + 4, 0, true); view.setFloat32(offset + 8, 0, true);
      }
      const modelTransform = { scaleX: 2, scaleY: 0.5, centerX: 10, centerY: -4 };
      const bounds = { min: [-110, -27, -50], max: [90, 23, 50] };
      for (const classifier of navigator.gpu ? ['cpu', 'webgpu'] : ['cpu']) {
        const unchanged = await transaction({ bytes, bounds, path: 'M-200 -100 L-200 100', modelTransform, classifier, verifyNormals: true });
        check(unchanged.length === 1, 'Scaled outside path must leave one region');
        boundsEqual(unchanged[0].bounds, bounds, 'Scaled unchanged geometry');
        volume(unchanged[0], 1000000, 'Scaled unchanged volume');
        const pieces = await transaction({ bytes, bounds, path: 'M-10 -40 L-10 40', modelTransform, classifier, verifyNormals: true });
        check(pieces.length === 2, 'Scaled straight cut must produce two regions');
        pieces.sort((a, b) => a.bounds.min[0] - b.bounds.min[0]);
        for (let i = 0; i < 2; i++) {
          boundsEqual(pieces[i].bounds, { min: [i ? -10 : -110, -27, -50], max: [i ? 90 : -10, 23, 50] }, 'Scaled cut');
          volume(pieces[i], 500000, 'Scaled cut volume');
        }
      }
    });
    await run('scaled source bounds match float32 output coordinates', async () => {
      const modelTransform = { scaleX: 0.317, scaleY: 1.123, centerX: 10.1, centerY: -4.2 };
      const bounds = {
        min: [Math.fround(modelTransform.centerX + (cubeBounds.min[0] - modelTransform.centerX) * modelTransform.scaleX), Math.fround(modelTransform.centerY + (cubeBounds.min[1] - modelTransform.centerY) * modelTransform.scaleY), cubeBounds.min[2]],
        max: [Math.fround(modelTransform.centerX + (cubeBounds.max[0] - modelTransform.centerX) * modelTransform.scaleX), Math.fround(modelTransform.centerY + (cubeBounds.max[1] - modelTransform.centerY) * modelTransform.scaleY), cubeBounds.max[2]],
      };
      const pieces = await transaction({ bytes: cube, bounds, path: 'M-200 -100 L-200 100', modelTransform });
      check(pieces.length === 1, 'Scaled outside path must leave one region');
      boundsEqual(pieces[0].bounds, bounds, 'Fractionally scaled geometry');
    });
    await run('scaled outer wall clearance remains watertight', async () => {
      const modelTransform = { scaleX: 5, scaleY: 7, centerX: -17.850000381469727, centerY: -100 / 6 };
      const bounds = {
        min: [Math.fround(modelTransform.centerX + (-50 - modelTransform.centerX) * modelTransform.scaleX), -250, -50],
        max: [Math.fround(modelTransform.centerX + (50 - modelTransform.centerX) * modelTransform.scaleX), 450, 50],
      };
      check(bounds.min[0] === -178.60000610351562, 'Fixture must round the negative minimum outward');
      const pieces = await transaction({ bytes: cube, bounds, path: 'M-200 280 L340 280', clearance: 0.1, modelTransform });
      check(pieces.length === 2, 'Scaled clearance cut must produce two regions');
      pieces.sort((a, b) => a.bounds.min[1] - b.bounds.min[1]);
      const low = Math.fround(-80.05), high = Math.fround(-79.95), width = bounds.max[0] - bounds.min[0];
      boundsEqual(pieces[0].bounds, { min: bounds.min, max: [bounds.max[0], low, 50] }, 'Scaled lower region');
      boundsEqual(pieces[1].bounds, { min: [bounds.min[0], high, -50], max: bounds.max }, 'Scaled upper region');
      volume(pieces[0], width * (low - bounds.min[1]) * 100, 'Scaled lower volume');
      volume(pieces[1], width * (bounds.max[1] - high) * 100, 'Scaled upper volume');
      check(pieces.every(piece => piece.components === 1), 'Scaled regions must each be connected');
    });
    await run('cube sloped', async () => {
      const pieces = await transaction({ bytes: cube, bounds: cubeBounds, path: 'M-60 -60 L60 60' });
      check(pieces.length === 2, 'Sloped cut must produce two planar regions');
      for (const piece of pieces) { volume(piece, 500000, 'Sloped cut volume'); boundsEqual(piece.bounds, cubeBounds, 'Sloped cut'); }
    });
    await run('finite L cut', async () => {
      const pieces = await transaction({bytes:cube,bounds:cubeBounds,path:'M0 -60 L0 0 L60 0'});
      check(pieces.length===2,'L cut must produce two regions');
      const volumes=pieces.map(p=>p.volume).sort((a,b)=>a-b);
      close(volumes[0],250000,.2,'L cut small region'); close(volumes[1],750000,.2,'L cut large region');
    });
    await run('finite L along triangulated faces', async () => {
      const pieces=await transaction({bytes:cube,bounds:cubeBounds,path:'M-50 0 L0 0 L0 -50'});
      check(pieces.length===2,'L cut must produce two regions');
      const values=pieces.map(p=>p.volume).sort((a,b)=>a-b);
      close(values[0],250000,.2,'L small region');close(values[1],750000,.2,'L large region');
    });
    await run('nested closed paths', async () => {
      const pieces = await transaction({bytes:cube,bounds:cubeBounds,path:['M-30 -30 L30 -30 L30 30 L-30 30 Z','M-10 -10 L10 -10 L10 10 L-10 10 Z']});
      check(pieces.length===3,'Nested paths must produce three regions');
      const values=pieces.map(p=>p.volume).sort((a,b)=>a-b);
      for(let i=0;i<3;i++)close(values[i],[40000,320000,640000][i],.2,'Nested volume');
    });
    await run('T junction', async () => {
      const pieces = await transaction({bytes:cube,bounds:cubeBounds,path:['M0 -60 L0 60','M-60 0 L0 0']});
      check(pieces.length===3,'T junction must produce three regions');
      const values=pieces.map(p=>p.volume).sort((a,b)=>a-b);
      for(let i=0;i<3;i++)close(values[i],[250000,250000,500000][i],.2,'T junction volume');
    });
    await run('overlapping paths', async () => {
      const pieces = await transaction({bytes:cube,bounds:cubeBounds,path:['M0 -60 L0 60','M0 60 L0 -60']});
      check(pieces.length===2,'Overlapping paths must not duplicate a wall');
      for(const piece of pieces)volume(piece,500000,'Overlapping path volume');
    });
    await run('source boundary coplanarity', async () => {
      const pieces = await transaction({bytes:cube,bounds:cubeBounds,path:'M-50 -60 L-50 60', checkResult: (result, spec) => {
        check(spec.approximation.distance > 0 && spec.approximation.distance <= 0.0125, 'Coplanar boundary must receive a bounded adjustment');
        check(result.warnings.length > 0, 'Coplanar boundary adjustment must be reported');
      }});
      check(pieces.length===2,'Adjusted boundary path must split the cube');
      close(pieces.reduce((sum, piece) => sum + piece.volume, 0), 1000000, .2, 'Adjusted boundary volume');
    });
    await run('interior coplanar source face', async () => {
      const bytes = writeBinaryStl(combineMeshes(makeBoxMesh([-5,-5,-5], [0,5,5]), makeBoxMesh([2,-5,-5], [5,5,5])));
      const pieces = await transaction({bytes,bounds:hollowBounds,path:'M0 -6 L0 6'});
      check(pieces.length===2,'Coplanar internal source face should preserve both solids');
      const values=pieces.map(p=>p.volume).sort((a,b)=>a-b);
      close(values[0],300,.01,'Coplanar smaller solid');close(values[1],500,.01,'Coplanar larger solid');
    });
    await run('sloped underside', async () => {
      const mesh=makeBoxMesh();
      for(let i=0;i<mesh.positions.length;i+=3)if(mesh.positions[i+2]===-50)mesh.positions[i+2]+=mesh.positions[i]/5;
      const pieces=await transaction({bytes:writeBinaryStl(mesh),bounds:{min:[-50,-50,-60],max:[50,50,50]},path:'M0 -60 L0 60'});
      const values=pieces.map(p=>p.volume).sort((a,b)=>a-b);
      check(values.length===2,'Sloped underside must produce two regions');
      close(values[0],475000,.2,'Sloped underside left');close(values[1],525000,.2,'Sloped underside right');
    });
    await run('CPU and single/double GPU batches agree', async () => {
      if (!navigator.gpu) return;
      const mesh=makeDenseReliefMesh({size:100}), bounds={min:[Infinity,Infinity,Infinity],max:[-Infinity,-Infinity,-Infinity]};
      for(let i=0;i<mesh.positions.length;i++){const axis=i%3;bounds.min[axis]=Math.min(bounds.min[axis],Math.fround(mesh.positions[i]));bounds.max[axis]=Math.max(bounds.max[axis],Math.fround(mesh.positions[i]));}
      const opts={bytes:writeBinaryStl(mesh),bounds,path:'M0 -60 L0 60',clearance:.1};
      const cpu=await transaction(opts);
      for(const gpuBufferSets of [1,2]){
        let gpu; try { gpu=await transaction({...opts,classifier:'webgpu',gpuBufferSets}); } catch(error) { error.message=`GPU buffer sets ${gpuBufferSets}: ${error.message}`; throw error; }
        check(gpu.length===cpu.length,'GPU region count mismatch');
        const ordered=pieces=>pieces.slice().sort((a,b)=>a.bounds.min[0]-b.bounds.min[0]);
        const a=ordered(cpu),b=ordered(gpu);
        for(let i=0;i<a.length;i++){boundsEqual(b[i].bounds,a[i].bounds,'GPU bounds');volume(b[i],a[i].volume,'GPU volume');}
      }
    });
    await run('cube clearance', async () => {
      const pieces = await transaction({ bytes: cube, bounds: cubeBounds, path: 'M0 -60 L0 60', clearance: 0.2 });
      check(pieces.length === 2, 'Clearance cut must produce two regions');
      pieces.sort((a, b) => a.bounds.min[0] - b.bounds.min[0]);
      for (let i = 0; i < 2; i++) {
        volume(pieces[i], 499000, 'Clearance volume');
        boundsEqual(pieces[i].bounds, { min: [i ? 0.1 : -50, -50, -50], max: [i ? 50 : -0.1, 50, 50] }, 'Clearance cut');
      }
    });
    for (const clearance of [0, 0.2]) await run(`hollow crossing clearance=${clearance}`, async () => {
      const pieces = await transaction({ bytes: hollow, bounds: hollowBounds, path: ['M0 -6 L0 6', 'M-6 0 L6 0'], clearance });
      check(pieces.length === 4, 'Hollow crossing must produce four regions');
      for (const piece of pieces) { volume(piece, clearance ? 225.66 : 234, 'Hollow crossing volume'); check(piece.components === 1, 'Hollow quadrant must be connected'); }
    });
    await run('stacked solids', async () => {
      const bounds = { min: [-5, -5, -5], max: [5, 5, 5] };
      const bytes = writeBinaryStl(combineMeshes(makeBoxMesh([-5,-5,-5], [5,5,-1]), makeBoxMesh([-5,-5,1], [5,5,5])));
      const pieces = await transaction({ bytes, bounds, path: 'M0 -6 L0 6' });
      check(pieces.length === 2, 'Stacked solids must produce two region files, not four');
      for (const piece of pieces) { volume(piece, 400, 'Stacked region volume'); check(piece.components === 2, 'Each region must contain both stacked solids'); close(piece.bounds.min[2], -5, 1e-5, 'Stack min z'); close(piece.bounds.max[2], 5, 1e-5, 'Stack max z'); }
    });
    await run('outside path', async () => {
      const pieces = await transaction({ bytes: cube, bounds: cubeBounds, path: 'M80 -60 L80 60' });
      check(pieces.length === 1, 'Outside path must not split the cube'); volume(pieces[0], 1000000, 'Outside volume');
      boundsEqual(pieces[0].bounds, cubeBounds, 'Outside path'); recordsEqual(pieces[0].records, inspect(cube).records, 'Outside path');
    });
    await run('finite nonseparating path in empty gap', async () => {
      const bytes = writeBinaryStl(combineMeshes(makeBoxMesh([-5,-5,-5], [-2,5,5]), makeBoxMesh([2,-5,-5], [5,5,5])));
      const pieces = await transaction({ bytes, bounds: hollowBounds, path: 'M0 -2 L0 2' });
      check(pieces.length === 1, 'Finite path in empty space must not split the planar region');
      volume(pieces[0], 600, 'Nonseparating path volume'); check(pieces[0].components === 2, 'Nonseparating output must retain both solids');
      recordsEqual(pieces[0].records, inspect(bytes).records, 'Nonseparating path');
    });
    await run('unresolved finite endpoint', () => transaction({ bytes: cube, bounds: cubeBounds, path: 'M0 0 L0 60', expectedError: 'PARTITION_FAILED' }));
    await run('pre-aborted cleanup', () => transaction({ bytes: cube, bounds: cubeBounds, path: 'M0 -60 L0 60', preAborted: true, expectedError: 'CANCELLED' }));
    await run('active cancellation cleanup', () => transaction({ bytes: cube, bounds: cubeBounds, path: 'M0 -60 L0 60', cancel: true, expectedError: 'CANCELLED' }));
    self.postMessage({ ok: true, completed });
  } catch (error) { self.postMessage({ ok: false, completed, code: error?.code, message: error?.message, details: error?.details, stack: error?.stack }); }
};
