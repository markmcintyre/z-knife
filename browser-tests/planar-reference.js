import { GeometryError } from '../src/geometry/errors.js';
import { ResourceLedger } from '../src/geometry/resources.js';
import { createWorkspace } from '../src/geometry/workspace.js';
import { visitSourceFacets } from '../src/geometry/source-reader.js';
import { createStreamingStlWriter } from '../src/geometry/streaming-stl-writer.js';
import { stitchLocalSeams } from '../src/geometry/local-seams.js';
import { createPracticalProfile } from '../src/geometry/practical-profile.js';

const fail = (code, message) => { throw new GeometryError(code, message, { stage: 'planar-reference' }); };
const key = point => `${point[0]},${point[1]}`;
const nonzero = value => value === 0 ? 0 : value;

/** Independent, benchmark-only vertical-plane transaction. plane.bounds is the
 * already prepared input bounds; normal and offset describe n·(x,y)=offset. */
export async function runPlanarReference({ file, plane, clearance = 0, batchTriangles = 65536, resourceBudget, sessionId = crypto.randomUUID(), operationId = crypto.randomUUID(), signal, onProgress, profile = false }) {
  const started = performance.now(), timing = {}, ledger = new ResourceLedger({ budget: resourceBudget }), profiler = profile ? createPracticalProfile() : null;
  let lastProfile = -Infinity;
  const check = () => { if (signal?.aborted) fail('CANCELLED', 'Planar reference cancelled'); };
  const bounds = plane?.bounds, normal = plane?.normal, tolerance = plane?.tolerance ?? 0.05;
  if (!(file instanceof Blob) || !bounds?.min || !bounds?.max || bounds.min.length !== 3 || bounds.max.length !== 3 || !bounds.min.every(Number.isFinite) || !bounds.max.every(Number.isFinite) || !Array.isArray(normal) || normal.length !== 2 || !normal.every(Number.isFinite) || !Number.isFinite(plane.offset) || !Number.isFinite(clearance) || clearance < 0 || !Number.isFinite(tolerance) || tolerance <= 0) fail('PRECISION_LIMIT', 'Invalid planar reference inputs');
  const spans = bounds.max.map((x, i) => x - bounds.min[i]), span = Math.max(...spans), maximum = Math.max(...bounds.min.map(Math.abs), ...bounds.max.map(Math.abs));
  if (!(span > 0) || spans.some(x => x < 0)) fail('PRECISION_LIMIT', 'Degenerate model bounds');
  const constructionTolerance = Math.max(span * 1e-9, maximum * 32 * Number.EPSILON, Number.MIN_VALUE * 1024);
  if (tolerance < 8 * constructionTolerance || clearance > 0 && clearance < 8 * constructionTolerance) fail('PRECISION_LIMIT', 'Cut tolerance or clearance is below construction precision');
  const magnitude = Math.hypot(...normal);
  if (!(magnitude > 0) || !Number.isFinite(magnitude)) fail('PRECISION_LIMIT', 'Invalid plane normal');
  const nx = normal[0] / magnitude, ny = normal[1] / magnitude, offset = plane.offset / magnitude;
  const origin = bounds.min.map((x, i) => x + spans[i] / 2), localOffset = offset - nx * origin[0] - ny * origin[1];
  const levels = clearance ? [localOffset - clearance / 2, localOffset + clearance / 2] : [localOffset, localOffset];
  const distance = (x, y) => nx * (x - origin[0]) + ny * (y - origin[1]);
  let maxQuantizationError = 0;
  const origins = new Map();
  const roundPoint = point => {
    const rounded = point.map(value => {
      const result = nonzero(Math.fround(value)), error = Math.abs(result - value);
      if (!Number.isFinite(result) || error > tolerance) fail('PRECISION_LIMIT', 'A generated coordinate cannot be represented within the requested tolerance');
      return result;
    });
    const error = Math.hypot(...rounded.map((value, i) => value - point[i]));
    if (error > tolerance) fail('PRECISION_LIMIT', 'A generated vertex exceeds the requested rounding tolerance');
    maxQuantizationError = Math.max(maxQuantizationError, error);
    const id = rounded.join(','), existing = origins.get(id);
    if (existing && Math.hypot(...point.map((value, i) => value - existing[i])) > constructionTolerance) fail('PRECISION_LIMIT', 'Distinct seam vertices collapse after serialization');
    if (!existing) origins.set(id, point);
    return rounded;
  };
  const uv = p => [nonzero(-ny * (p[0] - origin[0]) + nx * (p[1] - origin[1])), nonzero(p[2] - origin[2])];
  const edges = [[], []], points = [new Map(), new Map()], cache = new Map(), seamKey = Symbol('planar-seams'), batchKey = Symbol('planar-batch');
  let workspace, writer, published = false, visits = 0, affected = 0;
  const remember = (side, point) => {
    const coordinates = uv(point), id = key(coordinates), existing = points[side].get(id);
    if (existing && existing.some((value, i) => value !== point[i])) fail('PRECISION_LIMIT', 'Distinct seam vertices collapse after serialization');
    points[side].set(id, point); return coordinates;
  };
  function intersection(a, b, da, db, level, side) {
    const first = a[0] < b[0] || a[0] === b[0] && (a[1] < b[1] || a[1] === b[1] && a[2] <= b[2]);
    if (!first) { [a, b] = [b, a]; [da, db] = [db, da]; }
    const edgeId = `${a.join(',')}:${b.join(',')}`, id = `${side}:${edgeId}`;
    let point = cache.get(id);
    if (!point) {
      const t = (level - da) / (db - da);
      point = roundPoint(a.map((value, i) => value + (b[i] - value) * t));
      const opposite = cache.get(`${1 - side}:${edgeId}`);
      if (clearance && opposite && point.every((value, i) => value === opposite[i])) fail('PRECISION_LIMIT', 'Clearance boundaries collapse after serialization');
      cache.set(id, point);
    }
    return point;
  }
  function clip(vertices, distances, level, side) {
    const output = [];
    for (let i = 0; i < 3; i++) {
      const j = (i + 1) % 3, a = vertices[i], b = vertices[j], da = distances[i], db = distances[j];
      const insideA = side === 0 ? da <= level : da >= level, insideB = side === 0 ? db <= level : db >= level;
      if (insideA) output.push({ point: da === level ? roundPoint(a) : a, boundary: da === level });
      if (insideA !== insideB) output.push({ point: intersection(a, b, da, db, level, side), boundary: true });
    }
    const compact = output.filter((item, i) => !i || item.point.some((v, k) => v !== output[i - 1].point[k]));
    if (compact.length > 1 && compact[0].point.every((v, k) => v === compact.at(-1).point[k])) compact.pop();
    return compact;
  }
  function addTriangles(poly, output, side) {
    if (poly.length < 3) return;
    for (let i = 0; i < poly.length; i++) {
      const a = poly[i], b = poly[(i + 1) % poly.length];
      if (a.boundary && b.boundary && a.point.some((value, axis) => value !== b.point[axis])) edges[side].push({ from: remember(side, a.point), to: remember(side, b.point) });
    }
    for (let i = 1; i + 1 < poly.length; i++) {
      const a = poly[0].point, b = poly[i].point, c = poly[i + 1].point;
      const ab = b.map((v, k) => v - a[k]), ac = c.map((v, k) => v - a[k]);
      if (!(Math.hypot(ab[1]*ac[2]-ab[2]*ac[1], ab[2]*ac[0]-ab[0]*ac[2], ab[0]*ac[1]-ab[1]*ac[0]) > 0)) fail('PRECISION_LIMIT', 'A split facet collapses after serialization');
      output.push(...a, ...b, ...c);
    }
  }
  function addAlignedEdge(positions, at, distances, level, side) {
    for (let i = 0; i < 3; i++) {
      const j = (i + 1) % 3;
      if (distances[i] !== level || distances[j] !== level) continue;
      const a = roundPoint(Array.from(positions.subarray(at + i * 3, at + i * 3 + 3)));
      const b = roundPoint(Array.from(positions.subarray(at + j * 3, at + j * 3 + 3)));
      if (a.every((value, axis) => value === b[axis])) fail('PRECISION_LIMIT', 'A source seam edge collapses after serialization');
      edges[side].push({ from: remember(side, a), to: remember(side, b) });
    }
  }
  try {
    check();
    if (!Number.isSafeInteger(batchTriangles) || batchTriangles < 1 || batchTriangles > 1048576) fail('RESOURCE_LIMIT', 'Invalid source batch size');
    ledger.reserve(batchKey, batchTriangles * (72 + 50 + 4 + 576) + 65536);
    workspace = await createWorkspace({ sessionId, operationId, ledger, profiler });
    writer = await createStreamingStlWriter({ workspace, ledger, signal });
    const readStart = performance.now();
    profiler?.start('partitioning-source');
    await visitSourceFacets(file, { workspace, signal, batchTriangles, includeRecords: true, profiler, async onBatch(positions, first, records) {
      check(); const cpuStart = profiler ? performance.now() : 0, count = positions.length / 9, regions = new Int32Array(count), fragments = [[], []];
      for (let i = 0; i < count; i++) {
        const at = i * 9, a = distance(positions[at], positions[at+1]), b = distance(positions[at+3], positions[at+4]), c = distance(positions[at+6], positions[at+7]);
        const low = Math.min(a,b,c), high = Math.max(a,b,c);
        if (high <= levels[0]) { regions[i] = 0; if (high === levels[0] && low < high) addAlignedEdge(positions, at, [a,b,c], levels[0], 0); continue; }
        if (low >= levels[1]) { regions[i] = 1; if (low === levels[1] && low < high) addAlignedEdge(positions, at, [a,b,c], levels[1], 1); continue; }
        regions[i] = -1;
        if (clearance && low >= levels[0] && high <= levels[1]) continue;
        affected++;
        const vertices = [0,3,6].map(j => [positions[at+j],positions[at+j+1],positions[at+j+2]]), distances = [a,b,c];
        for (let side = 0; side < 2; side++) addTriangles(clip(vertices, distances, levels[side], side), fragments[side], side);
      }
      if (profiler) { profiler.add('partitioning-source', 'cpuMs', performance.now() - cpuStart); profiler.add('partitioning-source', 'triangleVisits', count); }
      ledger.reserve(seamKey, cache.size * 256 + origins.size * 128 + (edges[0].length + edges[1].length) * 192 + 65536);
      await writer.writeBatch({ positions, records, regions });
      for (let side = 0; side < 2; side++) if (fragments[side].length) await writer.writeTriangles(side, Float64Array.from(fragments[side]));
      visits += count; const now = performance.now(), event = { stage: 'planar-partition', completed: first + count, counts: { sourceVisits: visits, affectedFacets: affected } };
      if (profiler && now - lastProfile >= 500) { event.profile = profiler.snapshot(); lastProfile = now; }
      onProgress?.(event); check();
    } });
    profiler?.end('partitioning-source');
    timing.partitionMs = performance.now() - readStart;
    const seamStart = performance.now();
    profiler?.start('constructing-caps');
    for (let side = 0; side < 2; side++) {
      const result = stitchLocalSeams({ edges: edges[side], ledger, constructionTolerance, tolerance });
      const caps = [];
      for (const triangle of result.triangles) {
        const p = triangle.map(point => points[side].get(key(point)));
        if (p.some(value => !value)) fail('PARTITION_FAILED', 'Cap vertex does not match its source seam');
        const area = (triangle[1][0]-triangle[0][0])*(triangle[2][1]-triangle[0][1])-(triangle[1][1]-triangle[0][1])*(triangle[2][0]-triangle[0][0]);
        if (!area) fail('PRECISION_LIMIT', 'A cap triangle collapses');
        const winding = (area > 0) === (side === 0) ? p : [p[0],p[2],p[1]];
        caps.push(...winding[0], ...winding[1], ...winding[2]);
      }
      if (caps.length) await writer.writeTriangles(side, Float64Array.from(caps));
    }
    profiler?.end('constructing-caps');
    timing.seamsMs = performance.now() - seamStart;
    const outputs = await writer.finish();
    const handles = await Promise.all(outputs.map(output => workspace.fileHandle(output.name)));
    await workspace.retainFiles(outputs.map(output => output.name));
    await workspace.close();
    writer.release();
    published = true;
    return { pieces: outputs.map((piece, i) => ({ ...piece, fileHandle: handles[i] })), counts: { sourceVisits: visits, affectedFacets: affected, seamEdges: edges[0].length + edges[1].length }, timing: { ...timing, totalMs: performance.now() - started }, resources: ledger.report(), precision: { constructionTolerance, gpuClassificationError: null, maxQuantizationError }, ...(profiler ? { profile: profiler.snapshot() } : {}) };
  } finally {
    ledger.release(seamKey);
    ledger.release(batchKey);
    if (!published) { try { await writer?.dispose(); } finally { await workspace?.remove(); } }
  }
}
