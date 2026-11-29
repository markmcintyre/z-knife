import { GeometryError } from './errors.js';
import { ResourceLedger } from './resources.js';
import { readStl, validateMesh } from './mesh-io.js';
import { triangleAt, triangleIndex, visitTrianglePairs } from './intersections.js';
import { forbiddenExactTriangleIntersection } from './exact-intersections.js';
import { certifyCompactCrossPieceContainment } from './compact-cross-piece-containment.js';
import { orient2d } from 'robust-predicates';

const HEADER = 84, RECORD = 50, CHUNK = 8 * 1024 * 1024;
const fail = (code, message, details = {}) => { throw new GeometryError(code, message, { stage: 'practical-diagnostics', ...details }); };
const samePoint = (a, b) => a.every((value, axis) => value === b[axis]);
const oppositeTriangle = (a, b) => b.some((p, i) => samePoint(a[0], p) && samePoint(a[1], b[(i + 2) % 3]) && samePoint(a[2], b[(i + 1) % 3]));
const overlap = (a, b) => a.min.every((v, i) => v <= b.max[i] && b.min[i] <= a.max[i]);
function sharedSheetContact(first, second, sheets, spec) {
  const cross = triangle => {
    const [a,b,c] = triangle, u=b.map((v,i)=>v-a[i]), v=c.map((n,i)=>n-a[i]);
    return [u[1]*v[2]-u[2]*v[1],u[2]*v[0]-u[0]*v[2],u[0]*v[1]-u[1]*v[0]];
  };
  const na=cross(first), nb=cross(second);
  if (!(na[0]*nb[0]+na[1]*nb[1]+na[2]*nb[2] < 0)) return false;
  return sheets.some(id => {
    const sheet=spec.graph.edges[id], a=spec.graph.points[sheet.a], b=spec.graph.points[sheet.b], dx=b[0]-a[0], dy=b[1]-a[1], length2=dx*dx+dy*dy;
    if (!(length2 > 0)) return false;
    return [...first,...second].every(p => {
      if (orient2d(a[0],a[1],b[0],b[1],p[0],p[1]) !== 0) return false;
      const t=((p[0]-a[0])*dx+(p[1]-a[1])*dy)/length2;
      return t >= 0 && t <= 1;
    });
  });
}

/** Independently inspect immutable finished binary STL files. Coincident caps
 * may differ in triangulation only when both lie on an actual common finite
 * sheet and have opposing normals. The
 * exact material-side containment certificate also checks for nested overlap.
 * Source volume is independently accumulated while reading input facets. */
export async function diagnosePracticalOutputs({ outputs, workspace, ledger = new ResourceLedger(), signal, onProgress, spec, index, sourceVolume }) {
  if (!Array.isArray(outputs) || !workspace || ['read', 'size', 'append', 'sort', 'removePrefix'].some(name => typeof workspace[name] !== 'function') || !ledger || typeof ledger.reserve !== 'function' || typeof ledger.track !== 'function' || typeof ledger.release !== 'function') fail('INVALID_OUTPUT', 'Invalid diagnostic inputs');
  const check = () => { if (signal?.aborted) fail('CANCELLED', 'Geometry operation cancelled'); };
  const progress = async event => { check(); await onProgress?.(event); check(); };
  const meshes = [], metadata = [], keys = [], names = new Set(), regions = new Set();
  const readKey = Symbol('diagnostic STL bytes'), indexKey = Symbol('diagnostic triangle indices');
  try {
    for (let i = 0; i < outputs.length; i++) {
      check();
      const output = outputs[i], name = output?.name, count = output?.count ?? output?.triangleCount, size = output?.size;
      if (typeof name !== 'string' || !name || names.has(name) || !Number.isSafeInteger(count) || count <= 0 || count > 0xffffffff || size !== HEADER + RECORD * count || !Number.isSafeInteger(size) || await workspace.size(name) !== size) fail('INVALID_OUTPUT', 'Invalid or duplicate output STL', { output: i });
      names.add(name);
      if (output.region != null) {
        if (!Number.isSafeInteger(output.region) || output.region < 0 || regions.has(output.region)) fail('INVALID_OUTPUT', 'Invalid or duplicate output region', { output: i });
        regions.add(output.region);
      }
      ledger.reserve(readKey, size + Math.min(size, CHUNK));
      const bytes = new Uint8Array(size);
      for (let offset = 0; offset < size; offset += CHUNK) {
        check(); const chunk = await workspace.read(name, offset, Math.min(CHUNK, size - offset)); check();
        if (!(chunk instanceof Uint8Array) || chunk.byteLength !== Math.min(CHUNK, size - offset)) fail('INVALID_OUTPUT', 'Output STL is incomplete', { output: i });
        bytes.set(chunk, offset);
      }
      if (new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(80, true) !== count) fail('INVALID_OUTPUT', 'Output STL header or length is inconsistent', { output: i });
      let mesh;
      try { mesh = readStl(bytes, { ledger }); }
      catch (error) { if (error?.code === 'INVALID_STL') fail('INVALID_OUTPUT', error.message, { output: i }); throw error; }
      const key = Symbol(`diagnostic mesh ${i}`); keys.push(key); ledger.track(key, mesh);
      check();
      const measured = validateMesh(mesh, { ledger, code: 'INVALID_OUTPUT' });
      check();
      ledger.release(readKey);
      meshes.push(mesh);
      metadata.push({ ...measured, name, region: output.region ?? null, size, triangleCount: count });
      await progress({ phase: 'diagnosing-output', completed: i + 1, total: outputs.length });
    }
    let exactTests = 0;
    const edgeRegions = new Map(), sharedSheets = new Map();
    for (const region of spec.regions) for (const boundary of region.boundarySegments) {
      const edge = spec.graph.edges[boundary.edge]; if (!edge || !(edge.knife || edge.buffer)) continue;
      let ids = edgeRegions.get(boundary.edge); if (!ids) edgeRegions.set(boundary.edge, ids = new Set()); ids.add(region.id);
    }
    for (const [edge, ids] of edgeRegions) {
      const regions = [...ids];
      if (regions.length === 2) { const id = regions.slice().sort((a,b)=>a-b).join(','); let list=sharedSheets.get(id); if(!list)sharedSheets.set(id,list=[]); list.push(edge); }
    }
    for (let a = 0; a < meshes.length; a++) for (let b = a + 1; b < meshes.length; b++) {
      check();
      if (!overlap(metadata[a].bounds, metadata[b].bounds)) continue;
      const first = meshes[a], second = meshes[b], na = first.triangles.length / 3, nb = second.triangles.length / 3;
      ledger.reserve(indexKey, 64 * (na + nb) + 2 * 256 * 256 + 2048);
      const firstIndex = triangleIndex(first), secondIndex = triangleIndex(second);
      visitTrianglePairs(first, (fa, fb) => {
        check();
        if (!Number.isSafeInteger(++exactTests)) fail('RESOURCE_LIMIT', 'Diagnostic candidate count exceeds addressable capacity');
        const ta = triangleAt(first, fa), tb = triangleAt(second, fb);
        const shared = ta.filter(p => tb.some(q => samePoint(p, q))).length;
        if (shared === 3 ? !oppositeTriangle(ta, tb) : forbiddenExactTriangleIntersection(ta, tb)) {
          const id=[outputs[a].region,outputs[b].region].sort((x,y)=>x-y).join(','), sheets=sharedSheets.get(id) ?? [];
          if (!sharedSheetContact(ta,tb,sheets,spec)) fail('INVALID_OUTPUT', 'Output regions have forbidden boundary intersections', { outputs: [a, b], faces: [fa, fb], triangles: [ta, tb] });
        }
      }, { otherMesh: second, index: firstIndex, otherIndex: secondIndex });
      ledger.release(indexKey);
      await progress({ phase: 'diagnosing-contacts', first: a, second: b, exactTests });
    }
    check();
    const serialized = { count: outputs.length, async readPieces(start, count) { return outputs.slice(start, start + count).map((output, offset) => ({ component: start + offset, name: output.name, triangleCount: output.count ?? output.triangleCount, size: output.size })); } };
    const containment = outputs.length > 1 ? await certifyCompactCrossPieceContainment({ serialized, workspace, ledger, signal, onProgress: progress }) : { crossPieceMaterialSeparation: true, exactQueries: 0 };
    check();
    let outputVolume = 0, compensation = 0;
    for (const item of metadata) { const corrected = item.volume - compensation, next = outputVolume + corrected; compensation = (next - outputVolume) - corrected; outputVolume = next; }
    if (!Number.isFinite(outputVolume)) fail('INVALID_OUTPUT', 'Output volume is not finite');
    if (!Number.isFinite(sourceVolume) || sourceVolume <= 0) fail('INVALID_OUTPUT', 'Input volume is not positive and finite');
    const bounds = spec.bounds, radius = Math.max(...bounds.max.map((value, axis) => value - bounds.min[axis]));
    const facets = outputs.reduce((sum, output) => sum + output.count, 0);
    const volumeTolerance = facets * 3 * spec.tolerance * radius * radius + 64 * Number.EPSILON * (Math.abs(sourceVolume) + Math.abs(outputVolume) + 1);
    if (!Number.isFinite(volumeTolerance)) fail('PRECISION_LIMIT', 'Volume diagnostic tolerance is not representable');
    const volumeDelta = spec.clearance === 0 ? Math.abs(sourceVolume - outputVolume) : null;
    if (volumeDelta !== null && volumeDelta > volumeTolerance) fail('INVALID_OUTPUT', 'Output volume disagrees with input volume', { volumeDelta, volumeTolerance });
    const removedVolume = spec.clearance === 0 ? 0 : sourceVolume - outputVolume;
    if (removedVolume < 0) fail('INVALID_OUTPUT', 'Clearance output volume exceeds input volume', { sourceVolume, outputVolume });
    return { outputs: metadata, sourceVolume, outputVolume, removedVolume, volumeDelta, crossPiece: { contactsCertified: true, exactTests, ...containment } };
  } finally {
    ledger.release(readKey); ledger.release(indexKey);
    for (const key of keys) ledger.release(key);
  }
}
