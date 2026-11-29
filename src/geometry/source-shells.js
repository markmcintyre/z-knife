import { exactRational as r } from './exact-clip.js';
import { GeometryError } from './errors.js';

const FACETS_PER_BATCH = 4096, RECORD_BYTES = 88, SUMMARY_BYTES = 104;
const fail = (code, message) => { throw new GeometryError(code, message, { stage: 'source-shells' }); };
const viewCache = new WeakMap();
function dataView(bytes) {
  let result = viewCache.get(bytes);
  if (!result) { result = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength); viewCache.set(bytes, result); }
  return result;
}
const compareNumber = (a, b) => a < b ? -1 : a > b ? 1 : 0;

/**
 * Externally group source facets by edge-connected shell and record exact
 * signed-volume orientation and bounds. This is a staged summary, NOT shell
 * nesting validation: orientation cannot be accepted until containment depth
 * and exact separation of shells have also been certified.
 *
 * `shellIds` is the 16-byte (facet ID, shell ID) file produced by
 * writeSourceShellIds. The returned 104-byte records are sorted by shell ID:
 * shell ID, facet count, seed facet ID, min XYZ, max XYZ, seed XYZ, sign.
 */
export async function buildSourceShellSummaries({ source, workspace, shellIds, prefix = 'source-shells' }) {
  if (!Number.isSafeInteger(source.count) || source.count <= 0) fail('INVALID_STL', 'STL contains no triangles');
  if (!Number.isSafeInteger(source.count * RECORD_BYTES)) fail('RESOURCE_LIMIT', 'Source shell records exceed addressable capacity');
  const raw = `${prefix}-facets-raw.bin`, sorted = `${prefix}-facets.bin`, summaries = `${prefix}-summary.bin`;
  for (let start = 0; start < source.count; start += FACETS_PER_BATCH) {
    const count = Math.min(FACETS_PER_BATCH, source.count - start);
    const [positions, idBytes] = await Promise.all([
      source.readWorldFacets(start, count), workspace.read(shellIds, start * 16, count * 16),
    ]);
    if (positions.length !== count * 9 || idBytes.length !== count * 16) fail('STORAGE_UNAVAILABLE', 'Source shell records are incomplete');
    const input = dataView(idBytes), output = new Uint8Array(count * RECORD_BYTES), dv = dataView(output);
    for (let i = 0; i < count; i++) {
      const idOffset = i * 16, offset = i * RECORD_BYTES, id = input.getFloat64(idOffset, true), shell = input.getFloat64(idOffset + 8, true);
      if (id !== start + i || !Number.isSafeInteger(shell) || shell < 0 || shell >= source.count) fail('STORAGE_UNAVAILABLE', 'Invalid source shell assignment');
      dv.setFloat64(offset, shell, true); dv.setFloat64(offset + 8, id, true);
      for (let j = 0; j < 9; j++) {
        const value = positions[i * 9 + j];
        if (!Number.isFinite(value)) fail('INVALID_STL', 'STL contains a nonfinite vertex');
        dv.setFloat64(offset + 16 + j * 8, value === 0 ? 0 : value, true);
      }
    }
    await workspace.append(raw, output);
  }
  await workspace.sort(raw, sorted, { recordSize: RECORD_BYTES, compare(a, ai, b, bi) {
    const av = dataView(a), bv = dataView(b);
    return compareNumber(av.getFloat64(ai, true), bv.getFloat64(bi, true)) || compareNumber(av.getFloat64(ai + 8, true), bv.getFloat64(bi + 8, true));
  } });
  const output = new Uint8Array(FACETS_PER_BATCH * SUMMARY_BYTES), out = dataView(output);
  const anchor = new Array(3), vectors = [new Array(3), new Array(3), new Array(3)];
  const low = new Float64Array(3), high = new Float64Array(3), seed = new Float64Array(3);
  let used = 0, shellCount = 0, shell = -1, count = 0, seedFace = -1, volume = r.zero, totalVolume6 = r.zero;
  async function flush() { await workspace.append(summaries, output.subarray(0, used)); used = 0; }
  async function finish() {
    if (shell < 0) return;
    if (volume[0] === 0n) fail('INVALID_STL', 'Source shell has zero exact signed volume');
    totalVolume6 = r.add(totalVolume6, volume);
    out.setFloat64(used, shell, true); out.setFloat64(used + 8, count, true); out.setFloat64(used + 16, seedFace, true);
    for (let axis = 0; axis < 3; axis++) {
      out.setFloat64(used + 24 + axis * 8, low[axis], true);
      out.setFloat64(used + 48 + axis * 8, high[axis], true);
      out.setFloat64(used + 72 + axis * 8, seed[axis], true);
    }
    out.setFloat64(used + 96, volume[0] > 0n ? 1 : -1, true);
    used += SUMMARY_BYTES; shellCount++;
    if (used === output.length) await flush();
  }
  for (let start = 0; start < source.count; start += FACETS_PER_BATCH) {
    const length = Math.min(FACETS_PER_BATCH, source.count - start), bytes = await workspace.read(sorted, start * RECORD_BYTES, length * RECORD_BYTES);
    if (bytes.length !== length * RECORD_BYTES) fail('STORAGE_UNAVAILABLE', 'Sorted source shell records are incomplete');
    const dv = dataView(bytes);
    for (let i = 0; i < length; i++) {
      const offset = i * RECORD_BYTES, next = dv.getFloat64(offset, true);
      if (next !== shell) {
        await finish(); shell = next; count = 0; seedFace = dv.getFloat64(offset + 8, true); volume = r.zero;
        for (let axis = 0; axis < 3; axis++) {
          low[axis] = Infinity; high[axis] = -Infinity;
          seed[axis] = dv.getFloat64(offset + 16 + axis * 8, true); anchor[axis] = r.fromNumber(seed[axis]);
        }
      }
      count++;
      for (let vertex = 0; vertex < 3; vertex++) for (let axis = 0; axis < 3; axis++) {
        const value = dv.getFloat64(offset + 16 + (vertex * 3 + axis) * 8, true);
        low[axis] = Math.min(low[axis], value); high[axis] = Math.max(high[axis], value);
        vectors[vertex][axis] = r.subtract(r.fromNumber(value), anchor[axis]);
      }
      const a = vectors[0], b = vectors[1], c = vectors[2];
      const x = r.subtract(r.multiply(b[1], c[2]), r.multiply(b[2], c[1]));
      const y = r.subtract(r.multiply(b[2], c[0]), r.multiply(b[0], c[2]));
      const z = r.subtract(r.multiply(b[0], c[1]), r.multiply(b[1], c[0]));
      volume = r.add(volume, r.add(r.add(r.multiply(a[0], x), r.multiply(a[1], y)), r.multiply(a[2], z)));
    }
  }
  await finish(); await flush();
  return { summaries, shellCount, recordSize: SUMMARY_BYTES, sortedFacets: sorted, facetRecordSize: RECORD_BYTES, totalVolume6 };
}

const validCoordinate = value => typeof value === 'number' ? Number.isFinite(value) :
  Array.isArray(value) && value.length === 2 && typeof value[0] === 'bigint' && typeof value[1] === 'bigint' && value[1] > 0n;
const exactCoordinate = value => typeof value === 'number' ? r.fromNumber(value) : r.fraction(value[0], value[1]);

/**
 * Exact ray/triangle predicate for future shell containment traversal.
 * Returns 'crossing', 'none', 'contact', or 'ambiguous'; ambiguous rays must
 * be retried, never assigned an arbitrary crossing parity.
 */
export function classifyShellRayTriangle(origin, direction, triangle) {
  if (origin.length !== 3 || direction.length !== 3 || triangle.length !== 3 ||
      !origin.every(validCoordinate) || !direction.every(v => typeof v === 'bigint' || validCoordinate(v)) ||
      triangle.some(p => p.length !== 3 || !p.every(validCoordinate)) ||
      direction.every(v => typeof v === 'bigint' ? v === 0n : typeof v === 'number' ? v === 0 : v[0] === 0n)) {
    fail('PRECISION_LIMIT', 'Invalid source shell ray');
  }
  const vector = p => p.map(value => typeof value === 'bigint' ? r.fraction(value) : exactCoordinate(value));
  const minus = (a, b) => a.map((v, i) => r.subtract(v, b[i]));
  const cross = (a, b) => [
    r.subtract(r.multiply(a[1], b[2]), r.multiply(a[2], b[1])),
    r.subtract(r.multiply(a[2], b[0]), r.multiply(a[0], b[2])),
    r.subtract(r.multiply(a[0], b[1]), r.multiply(a[1], b[0])),
  ];
  const dot = (a, b) => r.add(r.add(r.multiply(a[0], b[0]), r.multiply(a[1], b[1])), r.multiply(a[2], b[2]));
  const a = vector(triangle[0]), b = vector(triangle[1]), c = vector(triangle[2]), o = vector(origin), d = vector(direction);
  const n = cross(minus(b, a), minus(c, a));
  if (n.every(value => value[0] === 0n)) fail('INVALID_STL', 'Source shell contains a zero-area facet');
  const denominator = dot(n, d), numerator = dot(n, minus(a, o));
  if (!denominator[0]) return numerator[0] ? 'none' : 'ambiguous';
  const t = r.divide(numerator, denominator);
  if (t[0] < 0n) return 'none';
  const point = o.map((value, axis) => r.add(value, r.multiply(t, d[axis])));
  const s0 = dot(n, cross(minus(b, a), minus(point, a)))[0];
  const s1 = dot(n, cross(minus(c, b), minus(point, b)))[0];
  const s2 = dot(n, cross(minus(a, c), minus(point, c)))[0];
  if (s0 < 0n || s1 < 0n || s2 < 0n) return 'none';
  if (!t[0]) return 'contact';
  if (!s0 || !s1 || !s2) return 'ambiguous';
  return 'crossing';
}

const NODE_BYTES = 80, LEAF_FACETS = 128, IO_NODES = 4096;

// Disk-backed hierarchy over facet boxes. Sorting by x is only an index
// heuristic; each node stores its exact union bounds on all three axes.
export async function buildShellHierarchy(workspace, facets, facetCount, prefix, { signal, profiler } = {}) {
  const cancel = () => { if (signal?.aborted) fail('CANCELLED', 'Geometry operation cancelled'); };
  cancel();
  const ordered = `${prefix}-spatial-facets.bin`, nodes = `${prefix}-spatial-nodes.bin`;
  await workspace.sort(facets, ordered, { recordSize: RECORD_BYTES, onProgress: cancel, compare(a, ai, b, bi) {
    const av = dataView(a), bv = dataView(b);
    const ax = Math.min(av.getFloat64(ai + 16, true), av.getFloat64(ai + 40, true), av.getFloat64(ai + 64, true));
    const bx = Math.min(bv.getFloat64(bi + 16, true), bv.getFloat64(bi + 40, true), bv.getFloat64(bi + 64, true));
    return compareNumber(ax, bx) || compareNumber(av.getFloat64(ai + 8, true), bv.getFloat64(bi + 8, true));
  } });
  const output = new Uint8Array(IO_NODES * NODE_BYTES), out = dataView(output);
  let used = 0, nodeCount = 0;
  async function flush() { if (used) { await workspace.append(nodes, output.subarray(0, used)); used = 0; } }
  async function emit(low, high, left, right, start, count) {
    for (let axis = 0; axis < 3; axis++) {
      out.setFloat64(used + axis * 8, low[axis], true);
      out.setFloat64(used + 24 + axis * 8, high[axis], true);
    }
    out.setFloat64(used + 48, left, true); out.setFloat64(used + 56, right, true);
    out.setFloat64(used + 64, start, true); out.setFloat64(used + 72, count, true);
    used += NODE_BYTES; nodeCount++;
    if (used === output.length) await flush();
  }
  const low = new Float64Array(3), high = new Float64Array(3);
  for (let start = 0; start < facetCount; start += LEAF_FACETS) {
    cancel();
    const count = Math.min(LEAF_FACETS, facetCount - start), bytes = await workspace.read(ordered, start * RECORD_BYTES, count * RECORD_BYTES);
    if (bytes.length !== count * RECORD_BYTES) fail('STORAGE_UNAVAILABLE', 'Source spatial facets are incomplete');
    const cpuStart = profiler ? performance.now() : 0;
    const dv = dataView(bytes); low.fill(Infinity); high.fill(-Infinity);
    for (let i = 0; i < count; i++) for (let v = 0; v < 3; v++) for (let axis = 0; axis < 3; axis++) {
      const x = dv.getFloat64(i * RECORD_BYTES + 16 + (v * 3 + axis) * 8, true);
      low[axis] = Math.min(low[axis], x); high[axis] = Math.max(high[axis], x);
    }
    if (profiler) { profiler.add('validating-source', 'triangleVisits', count); profiler.add('validating-source', 'cpuMs', performance.now() - cpuStart); }
    await emit(low, high, -1, -1, start, count);
  }
  await flush();
  let levelStart = 0, levelCount = nodeCount;
  while (levelCount > 1) {
    const nextStart = nodeCount;
    for (let i = 0; i < levelCount; i += 2) {
      cancel();
      const left = levelStart + i, right = i + 1 < levelCount ? left + 1 : -1;
      const bytes = await workspace.read(nodes, left * NODE_BYTES, right < 0 ? NODE_BYTES : 2 * NODE_BYTES);
      if (bytes.length !== (right < 0 ? NODE_BYTES : 2 * NODE_BYTES)) fail('STORAGE_UNAVAILABLE', 'Source spatial hierarchy is incomplete');
      const dv = dataView(bytes);
      for (let axis = 0; axis < 3; axis++) {
        low[axis] = dv.getFloat64(axis * 8, true); high[axis] = dv.getFloat64(24 + axis * 8, true);
        if (right >= 0) {
          low[axis] = Math.min(low[axis], dv.getFloat64(NODE_BYTES + axis * 8, true));
          high[axis] = Math.max(high[axis], dv.getFloat64(NODE_BYTES + 24 + axis * 8, true));
        }
      }
      await emit(low, high, left, right, 0, 0);
    }
    await flush(); levelStart = nextStart; levelCount = nodeCount - nextStart;
  }
  cancel(); return { ordered, nodes, root: levelStart, facetCount };
}

const compareRational = (a, b) => {
  const n = a[0] * b[1] - b[0] * a[1];
  return n < 0n ? -1 : n > 0n ? 1 : 0;
};

// Slab traversal is exact: rounded ray/AABB intersections must not exclude a
// triangle. Directions may have arbitrary rational signs.
export function rayOverlapsNode(dv, origin, direction) {
  let lo = r.zero, hi = null;
  for (let axis = 0; axis < 3; axis++) {
    const min = r.fromNumber(dv.getFloat64(axis * 8, true)), max = r.fromNumber(dv.getFloat64(24 + axis * 8, true));
    const delta = exactCoordinate(origin[axis]);
    const divisor = typeof direction[axis] === 'bigint' ? r.fraction(direction[axis]) : exactCoordinate(direction[axis]);
    if (!divisor[0]) {
      if (compareRational(delta, min) < 0 || compareRational(delta, max) > 0) return false;
    } else {
      let lower = r.divide(r.subtract(min, delta), divisor);
      let upper = r.divide(r.subtract(max, delta), divisor);
      if (divisor[0] < 0n) { const temporary = lower; lower = upper; upper = temporary; }
      if (compareRational(lower, lo) > 0) lo = lower;
      if (!hi || compareRational(upper, hi) < 0) hi = upper;
      if (hi && compareRational(lo, hi) > 0) return false;
    }
  }
  return true;
}

/**
 * Classify containment depth and check alternating shell winding. Requires the
 * separately completed edge/link and exact intersection certificates: in
 * particular distinct shells must not touch. Returns disk-backed (shell ID,
 * depth) records and (inner ID, containing ID) records, not a full source
 * validation result.
 */
export async function inspectSourceShellNesting({ source, workspace, shellSummaries, prefix = 'source-shells', requireOrientation = true, signal, profiler }) {
  const cancel = () => { if (signal?.aborted) fail('CANCELLED', 'Geometry operation cancelled'); };
  cancel();
  if (!Number.isSafeInteger(source.count) || source.count <= 0 || !Number.isSafeInteger(shellSummaries.shellCount) || shellSummaries.shellCount <= 0) fail('INVALID_STL', 'STL contains no source shells');
  const hierarchy = await buildShellHierarchy(workspace, shellSummaries.sortedFacets, source.count, prefix, { signal, profiler });
  const depths = `${prefix}-depths.bin`, relations = `${prefix}-relations.bin`;
  const depthBytes = new Uint8Array(FACETS_PER_BATCH * 16), depthView = dataView(depthBytes);
  const relationBytes = new Uint8Array(FACETS_PER_BATCH * 16), relationView = dataView(relationBytes);
  let depthUsed = 0, relationUsed = 0, physicalComponents = 0;
  async function flushDepths() { await workspace.append(depths, depthBytes.subarray(0, depthUsed)); depthUsed = 0; }
  async function flushRelations() { await workspace.append(relations, relationBytes.subarray(0, relationUsed)); relationUsed = 0; }
  for (let base = 0; base < shellSummaries.shellCount; base += FACETS_PER_BATCH) {
    cancel();
    const count = Math.min(FACETS_PER_BATCH, shellSummaries.shellCount - base);
    const bytes = await workspace.read(shellSummaries.summaries, base * SUMMARY_BYTES, count * SUMMARY_BYTES);
    if (bytes.length !== count * SUMMARY_BYTES) fail('STORAGE_UNAVAILABLE', 'Source shell summaries are incomplete');
    const summary = dataView(bytes);
    for (let i = 0; i < count; i++) {
      cancel();
      const offset = i * SUMMARY_BYTES, shell = summary.getFloat64(offset, true), orientation = summary.getFloat64(offset + 96, true);
      const origin = [summary.getFloat64(offset + 72, true), summary.getFloat64(offset + 80, true), summary.getFloat64(offset + 88, true)];
      const rawHits = `${prefix}-ray-hits.bin`, sortedHits = `${prefix}-ray-sorted.bin`;
      const hitBytes = new Uint8Array(FACETS_PER_BATCH * 8), hitView = dataView(hitBytes);
      let depth = 0, k = 0n;
      for (;;) {
        cancel();
        let hitUsed = 0, hitCount = 0, ambiguous = false;
        async function flushHits() { await workspace.append(rawHits, hitBytes.subarray(0, hitUsed)); hitUsed = 0; }
        try {
          await workspace.append(rawHits, new Uint8Array(0));
          const direction = [1n, k, k * k], stack = [hierarchy.root];
          while (stack.length && !ambiguous) {
            cancel();
            const nodeIndex = stack.pop(), nodeBytes = await workspace.read(hierarchy.nodes, nodeIndex * NODE_BYTES, NODE_BYTES);
            if (nodeBytes.length !== NODE_BYTES) fail('STORAGE_UNAVAILABLE', 'Source spatial node is incomplete');
            const node = dataView(nodeBytes);
            if (!rayOverlapsNode(node, origin, direction)) continue;
            const left = node.getFloat64(48, true), right = node.getFloat64(56, true);
            if (left >= 0) { if (right >= 0) stack.push(right); stack.push(left); continue; }
            const start = node.getFloat64(64, true), length = node.getFloat64(72, true);
            const facetBytes = await workspace.read(hierarchy.ordered, start * RECORD_BYTES, length * RECORD_BYTES);
            if (facetBytes.length !== length * RECORD_BYTES) fail('STORAGE_UNAVAILABLE', 'Source spatial leaf is incomplete');
            let cpuStart = profiler ? performance.now() : 0, visits = length;
            const facets = dataView(facetBytes);
            for (let j = 0; j < length; j++) {
              const at = j * RECORD_BYTES, other = facets.getFloat64(at, true);
              if (other === shell) continue;
              const triangle = [[0, 0, 0], [0, 0, 0], [0, 0, 0]];
              for (let v = 0; v < 3; v++) for (let axis = 0; axis < 3; axis++) triangle[v][axis] = facets.getFloat64(at + 16 + (v * 3 + axis) * 8, true);
              const result = classifyShellRayTriangle(origin, direction, triangle);
              if (result === 'contact') fail('INVALID_STL', 'Source shells touch');
              if (result === 'ambiguous') { ambiguous = true; visits = j + 1; break; }
              if (result === 'crossing') {
                if (!Number.isSafeInteger((hitCount + 1) * 8)) fail('RESOURCE_LIMIT', 'Source shell crossing file exceeds addressable capacity');
                hitView.setFloat64(hitUsed, other, true); hitUsed += 8; hitCount++;
                if (hitUsed === hitBytes.length) {
                  if (profiler) { profiler.add('validating-source', 'cpuMs', performance.now() - cpuStart); cpuStart = 0; }
                  await flushHits();
                  if (profiler) cpuStart = performance.now();
                }
              }
            }
            if (profiler) { profiler.add('validating-source', 'triangleVisits', visits); profiler.add('validating-source', 'cpuMs', performance.now() - cpuStart); }
          }
          if (ambiguous) { k++; continue; }
          await flushHits();
          await workspace.sort(rawHits, sortedHits, { recordSize: 8, onProgress: cancel, compare(a, ai, b, bi) {
            return compareNumber(dataView(a).getFloat64(ai, true), dataView(b).getFloat64(bi, true));
          } });
          let previous = -1, odd = false;
          async function finishHit() {
            if (previous < 0 || !odd) return;
            depth++;
            relationView.setFloat64(relationUsed, shell, true); relationView.setFloat64(relationUsed + 8, previous, true); relationUsed += 16;
            if (relationUsed === relationBytes.length) await flushRelations();
          }
          for (let start = 0; start < hitCount; start += FACETS_PER_BATCH) {
            cancel();
            const length = Math.min(FACETS_PER_BATCH, hitCount - start), bytes = await workspace.read(sortedHits, start * 8, length * 8);
            if (bytes.length !== length * 8) fail('STORAGE_UNAVAILABLE', 'Sorted source shell crossings are incomplete');
            const sorted = dataView(bytes);
            for (let j = 0; j < length; j++) {
              const value = sorted.getFloat64(j * 8, true);
              if (value !== previous) { await finishHit(); previous = value; odd = true; } else odd = !odd;
            }
          }
          await finishHit();
          break;
        } finally {
          await Promise.all([workspace.removeFile(rawHits), workspace.removeFile(sortedHits)]);
        }
      }
      if (requireOrientation && orientation !== (depth % 2 ? -1 : 1)) fail('INVALID_STL', 'Source shell orientation disagrees with its nesting depth');
      if (depth % 2 === 0) physicalComponents++;
      depthView.setFloat64(depthUsed, shell, true); depthView.setFloat64(depthUsed + 8, depth, true); depthUsed += 16;
      if (depthUsed === depthBytes.length) await flushDepths();
    }
  }
  await flushDepths(); await flushRelations(); cancel();
  return { depths, relations, recordSize: 16, physicalComponents, hierarchy };
}

/**
 * Classify an exact world-coordinate point against a validated source surface.
 * The hierarchy is returned by inspectSourceShellNesting; callers must first
 * complete source topology and intersection validation. Rays use exact
 * predicates and retry only when a positive intersection hits an edge/vertex.
 */
export async function classifySourceMaterialPoint({ workspace, hierarchy, point, signal }) {
  const cancel = () => { if (signal?.aborted) fail('CANCELLED', 'Geometry operation cancelled'); };
  cancel();
  if (!Array.isArray(point) || point.length !== 3 || !point.every(validCoordinate) ||
      !hierarchy || typeof hierarchy.nodes !== 'string' || typeof hierarchy.ordered !== 'string' ||
      !Number.isSafeInteger(hierarchy.root) || hierarchy.root < 0) fail('PRECISION_LIMIT', 'Invalid source material point or hierarchy');
  const origin = point.map(exactCoordinate);
  const triangle = [[0, 0, 0], [0, 0, 0], [0, 0, 0]];
  for (let k = 0n;; k++) {
    cancel();
    const direction = [1n, k, k * k], stack = [hierarchy.root];
    let parity = false, ambiguous = false;
    while (stack.length && !ambiguous) {
      cancel();
      const nodeBytes = await workspace.read(hierarchy.nodes, stack.pop() * NODE_BYTES, NODE_BYTES);
      if (nodeBytes.length !== NODE_BYTES) fail('STORAGE_UNAVAILABLE', 'Source spatial node is incomplete');
      const node = dataView(nodeBytes);
      if (!rayOverlapsNode(node, origin, direction)) continue;
      const left = node.getFloat64(48, true), right = node.getFloat64(56, true);
      if (left >= 0) { if (right >= 0) stack.push(right); stack.push(left); continue; }
      const start = node.getFloat64(64, true), length = node.getFloat64(72, true);
      const bytes = await workspace.read(hierarchy.ordered, start * RECORD_BYTES, length * RECORD_BYTES);
      if (bytes.length !== length * RECORD_BYTES) fail('STORAGE_UNAVAILABLE', 'Source spatial leaf is incomplete');
      const facets = dataView(bytes);
      for (let i = 0; i < length; i++) {
        const offset = i * RECORD_BYTES;
        for (let v = 0; v < 3; v++) for (let axis = 0; axis < 3; axis++) triangle[v][axis] = facets.getFloat64(offset + 16 + (v * 3 + axis) * 8, true);
        const result = classifyShellRayTriangle(origin, direction, triangle);
        if (result === 'contact') return 'boundary';
        if (result === 'ambiguous') { ambiguous = true; break; }
        if (result === 'crossing') parity = !parity;
      }
    }
    if (!ambiguous) return parity ? 'inside' : 'outside';
  }
}

// Exact first positive contact of a ray with a triangle. Coplanar rays are
// clipped against the triangle's three in-plane halfspaces in parameter t.
function forwardTriangleContact(origin, direction, triangle) {
  const minus = (a, b) => a.map((v, i) => r.subtract(v, b[i]));
  const cross = (a, b) => [
    r.subtract(r.multiply(a[1], b[2]), r.multiply(a[2], b[1])),
    r.subtract(r.multiply(a[2], b[0]), r.multiply(a[0], b[2])),
    r.subtract(r.multiply(a[0], b[1]), r.multiply(a[1], b[0])),
  ];
  const dot = (a, b) => r.add(r.add(r.multiply(a[0], b[0]), r.multiply(a[1], b[1])), r.multiply(a[2], b[2]));
  const vertices = triangle.map(p => p.map(r.fromNumber));
  const normal = cross(minus(vertices[1], vertices[0]), minus(vertices[2], vertices[0]));
  if (normal.every(v => !v[0])) fail('INVALID_STL', 'Source shell contains a zero-area facet');
  const denominator = dot(normal, direction), numerator = dot(normal, minus(vertices[0], origin));
  if (denominator[0]) {
    const t = r.divide(numerator, denominator);
    if (t[0] <= 0n) return null;
    const point = origin.map((v, i) => r.add(v, r.multiply(t, direction[i])));
    for (let i = 0; i < 3; i++) {
      if (dot(normal, cross(minus(vertices[(i + 1) % 3], vertices[i]), minus(point, vertices[i])))[0] < 0n) return null;
    }
    return t;
  }
  if (numerator[0]) return null;
  let lo = r.zero, hi = null;
  for (let i = 0; i < 3; i++) {
    const edge = minus(vertices[(i + 1) % 3], vertices[i]);
    const initial = dot(normal, cross(edge, minus(origin, vertices[i])));
    const slope = dot(normal, cross(edge, direction));
    if (!slope[0]) { if (initial[0] < 0n) return null; continue; }
    const t = r.divide(r.subtract(r.zero, initial), slope);
    if (slope[0] > 0n) { if (compareRational(t, lo) > 0) lo = t; }
    else if (!hi || compareRational(t, hi) < 0) hi = t;
    if (hi && compareRational(lo, hi) > 0) return null;
  }
  if (hi && hi[0] <= 0n) return null;
  return lo[0] === 0n ? 'boundary' : lo;
}

/**
 * Exact one-sided material classification along an arbitrary nonzero world
 * direction. Requires the same validated source hierarchy as the point oracle.
 */
export async function classifySourceMaterialSide({ workspace, hierarchy, point, direction, signal }) {
  const cancel = () => { if (signal?.aborted) fail('CANCELLED', 'Geometry operation cancelled'); };
  cancel();
  if (!Array.isArray(point) || point.length !== 3 || !point.every(validCoordinate) ||
      !Array.isArray(direction) || direction.length !== 3 || !direction.every(validCoordinate) ||
      !hierarchy || typeof hierarchy.nodes !== 'string' || typeof hierarchy.ordered !== 'string' ||
      !Number.isSafeInteger(hierarchy.root) || hierarchy.root < 0) fail('PRECISION_LIMIT', 'Invalid source material side query');
  const origin = point.map(exactCoordinate), ray = direction.map(exactCoordinate);
  if (ray.every(v => !v[0])) fail('PRECISION_LIMIT', 'Source material side direction is zero');
  const stack = [hierarchy.root], triangle = [[0, 0, 0], [0, 0, 0], [0, 0, 0]];
  let nearest = null;
  while (stack.length) {
    cancel();
    const bytes = await workspace.read(hierarchy.nodes, stack.pop() * NODE_BYTES, NODE_BYTES);
    if (bytes.length !== NODE_BYTES) fail('STORAGE_UNAVAILABLE', 'Source spatial node is incomplete');
    const node = dataView(bytes);
    if (!rayOverlapsNode(node, origin, ray)) continue;
    const left = node.getFloat64(48, true), right = node.getFloat64(56, true);
    if (left >= 0) { if (right >= 0) stack.push(right); stack.push(left); continue; }
    const start = node.getFloat64(64, true), length = node.getFloat64(72, true);
    const facets = await workspace.read(hierarchy.ordered, start * RECORD_BYTES, length * RECORD_BYTES);
    if (facets.length !== length * RECORD_BYTES) fail('STORAGE_UNAVAILABLE', 'Source spatial leaf is incomplete');
    const data = dataView(facets);
    for (let i = 0; i < length; i++) {
      const offset = i * RECORD_BYTES;
      for (let v = 0; v < 3; v++) for (let axis = 0; axis < 3; axis++) triangle[v][axis] = data.getFloat64(offset + 16 + (v * 3 + axis) * 8, true);
      const contact = forwardTriangleContact(origin, ray, triangle);
      if (contact === 'boundary') return 'boundary';
      if (contact && (!nearest || compareRational(contact, nearest) < 0)) nearest = contact;
    }
  }
  const t = nearest ? r.divide(nearest, [2n, 1n]) : [1n, 1n];
  const sample = origin.map((v, axis) => r.add(v, r.multiply(t, ray[axis])));
  return classifySourceMaterialPoint({ workspace, hierarchy, point: sample, signal });
}
