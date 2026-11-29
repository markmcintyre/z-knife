import boxIntersect from 'box-intersect';
import { signedArea2, orientVolume6 } from './numerics.js';
import { GeometryError } from './errors.js';

export const pointAt = (mesh, index) => [mesh.positions[3 * index], mesh.positions[3 * index + 1], mesh.positions[3 * index + 2]];
export const triangleAt = (mesh, face) => [0, 1, 2].map(i => pointAt(mesh, mesh.triangles[3 * face + i]));
export const sub = (a, b) => a.map((v, i) => v - b[i]);
export const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
export const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
export const normal = triangle => cross(sub(triangle[1], triangle[0]), sub(triangle[2], triangle[0]));
export function projectionAxis(triangle) {
  const n = normal(triangle).map(Math.abs);
  return n[0] >= n[1] && n[0] >= n[2] ? 0 : n[1] >= n[2] ? 1 : 2;
}
export const project = (point, axis) => axis === 0 ? [point[1], point[2]] : axis === 1 ? [point[2], point[0]] : [point[0], point[1]];
export function polygonArea(polygon) {
  if (polygon.length < 3) return 0;
  let sum = 0;
  for (let i = 1; i + 1 < polygon.length; i++) sum += signedArea2(polygon[0], polygon[i], polygon[i + 1]);
  return sum / 2;
}

// This index owns O(F) typed storage; package sweep pools never see more than two leaves.
export function triangleIndex(mesh, { maxLeafSize = 256 } = {}) {
  if (!Number.isInteger(maxLeafSize) || maxLeafSize < 1 || maxLeafSize > 2048) throw new RangeError('Triangle leaf capacity must be 1…2048');
  const count = mesh.triangles.length / 3;
  const order = Uint32Array.from({ length: count }, (_, i) => i);
  const faceBoxes = new Float64Array(count * 6);
  for (let f = 0; f < count; f++) {
    const o = f * 6;
    for (let k = 0; k < 3; k++) {
      const a = mesh.positions[3 * mesh.triangles[3 * f] + k];
      const b = mesh.positions[3 * mesh.triangles[3 * f + 1] + k];
      const c = mesh.positions[3 * mesh.triangles[3 * f + 2] + k];
      faceBoxes[o + k] = Math.min(a, b, c);
      faceBoxes[o + 3 + k] = Math.max(a, b, c);
    }
  }
  // Splitting at the median gives fewer than 4*ceil(F/leaf) nodes.
  const capacity = Math.max(1, 4 * Math.ceil(count / maxLeafSize));
  const boxes = new Float64Array(capacity * 6);
  const starts = new Uint32Array(capacity), ends = new Uint32Array(capacity);
  const left = new Int32Array(capacity).fill(-1), right = new Int32Array(capacity).fill(-1);
  let nodes = 0;
  const center = (f, axis) => faceBoxes[f * 6 + axis] / 2 + faceBoxes[f * 6 + axis + 3] / 2;
  function build(start, end) {
    const node = nodes++;
    starts[node] = start; ends[node] = end;
    const cbMin = [Infinity, Infinity, Infinity], cbMax = [-Infinity, -Infinity, -Infinity];
    for (let k = 0; k < 3; k++) { boxes[6 * node + k] = Infinity; boxes[6 * node + 3 + k] = -Infinity; }
    for (let i = start; i < end; i++) for (let k = 0; k < 3; k++) {
      const f = order[i], c = center(f, k);
      boxes[6 * node + k] = Math.min(boxes[6 * node + k], faceBoxes[6 * f + k]);
      boxes[6 * node + k + 3] = Math.max(boxes[6 * node + k + 3], faceBoxes[6 * f + k + 3]);
      cbMin[k] = Math.min(cbMin[k], c); cbMax[k] = Math.max(cbMax[k], c);
    }
    if (end - start <= maxLeafSize) return node;
    const spans = cbMax.map((v, k) => v - cbMin[k]);
    const axis = spans[0] >= spans[1] && spans[0] >= spans[2] ? 0 : spans[1] >= spans[2] ? 1 : 2;
    const compare = (a, b) => center(a, axis) - center(b, axis) || a - b;
    const middle = (start + end) >>> 1;
    // In-place deterministic quickselect, without allocating arrays of face objects.
    let lo = start, hi = end - 1;
    while (lo < hi) {
      const pivot = order[(lo + hi) >>> 1];
      let i = lo, j = hi;
      while (i <= j) {
        while (compare(order[i], pivot) < 0) i++;
        while (compare(order[j], pivot) > 0) j--;
        if (i <= j) { const t = order[i]; order[i++] = order[j]; order[j--] = t; }
      }
      if (middle <= j) hi = j;
      else if (middle >= i) lo = i;
      else break;
    }
    left[node] = build(start, middle); right[node] = build(middle, end);
    return node;
  }
  if (count) build(0, count);
  return { mesh, count, nodes, order, faceBoxes, boxes, starts, ends, left, right, maxLeafSize,
    measuredBytes: order.byteLength + faceBoxes.byteLength + boxes.byteLength + starts.byteLength + ends.byteLength + left.byteLength + right.byteLength,
    estimatedSweepBytes: 2 * maxLeafSize * 256 };
}
const boxesOverlap = (a, ao, b, bo) => a[ao] <= b[bo + 3] && b[bo] <= a[ao + 3] && a[ao + 1] <= b[bo + 4] && b[bo + 1] <= a[ao + 4] && a[ao + 2] <= b[bo + 5] && b[bo + 2] <= a[ao + 5];
export function visitTrianglePairs(mesh, visit, { otherMesh, maxLeafSize = 256, index = triangleIndex(mesh, { maxLeafSize }), otherIndex } = {}) {
  const same = !otherMesh || otherMesh === mesh;
  const b = same ? index : otherIndex || triangleIndex(otherMesh, { maxLeafSize });
  if (!index.count || !b.count) return;
  const stack = [0, 0];
  while (stack.length) {
    const nb = stack.pop(), na = stack.pop();
    if (!boxesOverlap(index.boxes, 6 * na, b.boxes, 6 * nb)) continue;
    if (same && na === nb && index.left[na] !== -1) {
      const l = index.left[na], r = index.right[na];
      stack.push(l, l, l, r, r, r); continue;
    }
    const aLeaf = index.left[na] === -1, bLeaf = b.left[nb] === -1;
    if (aLeaf && bLeaf) {
      const aa = [], bb = [];
      for (let i = index.starts[na]; i < index.ends[na]; i++) aa.push(index.faceBoxes.subarray(6 * index.order[i], 6 * index.order[i] + 6));
      if (same && na === nb) {
        boxIntersect(aa, (i, j) => {
          const x = index.order[index.starts[na] + i], y = index.order[index.starts[na] + j];
          visit(Math.min(x, y), Math.max(x, y));
        });
      } else {
        for (let i = b.starts[nb]; i < b.ends[nb]; i++) bb.push(b.faceBoxes.subarray(6 * b.order[i], 6 * b.order[i] + 6));
        boxIntersect(aa, bb, (i, j) => {
          const x = index.order[index.starts[na] + i], y = b.order[b.starts[nb] + j];
          if (same) visit(Math.min(x, y), Math.max(x, y)); else visit(x, y);
        });
      }
    } else if (!aLeaf && (bLeaf || index.ends[na] - index.starts[na] >= b.ends[nb] - b.starts[nb])) {
      stack.push(index.left[na], nb, index.right[na], nb);
    } else stack.push(na, b.left[nb], na, b.right[nb]);
  }
}
export function queryTriangles(index, bounds, visit) {
  if (!index.count) return;
  const stack = [0];
  while (stack.length) {
    const node = stack.pop();
    if (!boxesOverlap(index.boxes, node * 6, bounds, 0)) continue;
    if (index.left[node] !== -1) stack.push(index.left[node], index.right[node]);
    else for (let i = index.starts[node]; i < index.ends[node]; i++) {
      const face = index.order[i];
      if (boxesOverlap(index.faceBoxes, face * 6, bounds, 0)) visit(face);
    }
  }
}

function clipHalfplane(polygon, a, b, inside, allowance = 0) {
  const result = [];
  for (let i = 0; i < polygon.length; i++) {
    const p = polygon[i], q = polygon[(i + 1) % polygon.length];
    const dp = signedArea2(a, b, p) + allowance, dq = signedArea2(a, b, q) + allowance;
    const ip = inside ? dp >= 0 : dp <= 0, iq = inside ? dq >= 0 : dq <= 0;
    if (ip) result.push(p);
    if (ip !== iq) {
      if (dp === 0) result.push(p);
      else if (dq === 0) result.push(q);
      else {
        const t = dp / (dp - dq);
        result.push([p[0] + t * (q[0] - p[0]), p[1] + t * (q[1] - p[1])]);
      }
    }
  }
  return result;
}
export function intersectPolygons(subject, triangle) {
  let polygon = subject;
  const tri = polygonArea(triangle) < 0 ? triangle.slice().reverse() : triangle;
  for (let i = 0; i < tri.length && polygon.length; i++) {
    const a = tri[i], b = tri[(i + 1) % tri.length];
    if (a[0] !== b[0] || a[1] !== b[1]) polygon = clipHalfplane(polygon, a, b, true);
  }
  return polygon;
}
export function subtractConvex(polygon, triangle, tolerance = 0) {
  const tri = polygonArea(triangle) < 0 ? triangle.slice().reverse() : triangle;
  const outside = [];
  let remaining = polygon;
  for (let i = 0; i < tri.length && remaining.length; i++) {
    const a = tri[i], b = tri[(i + 1) % tri.length];
    if (a[0] === b[0] && a[1] === b[1]) continue;
    const allowance = tolerance * Math.hypot(b[0] - a[0], b[1] - a[1]);
    const part = clipHalfplane(remaining, a, b, false, allowance);
    if (part.length >= 3 && Math.abs(polygonArea(part)) > 0) outside.push(part);
    remaining = clipHalfplane(remaining, a, b, true, allowance);
  }
  return outside;
}
export const subtractTriangle = subtractConvex;
function onSegment(p, a, b) {
  return signedArea2(a, b, p) === 0 && p[0] >= Math.min(a[0], b[0]) && p[0] <= Math.max(a[0], b[0]) && p[1] >= Math.min(a[1], b[1]) && p[1] <= Math.max(a[1], b[1]);
}
function pointInTriangle(p, tri) {
  const signs = [0, 1, 2].map(i => signedArea2(tri[i], tri[(i + 1) % 3], p));
  return signs.every(v => v >= 0) || signs.every(v => v <= 0);
}
function coplanarForbidden(a, b, shared) {
  const axis = projectionAxis(a), pa = a.map(p => project(p, axis)), pb = b.map(p => project(p, axis));
  if (Math.abs(polygonArea(intersectPolygons(pa, pb))) > 0) return true;
  const allowed = p => shared.some(q => p[0] === q[0] && p[1] === q[1]) || (shared.length === 2 && onSegment(p, shared[0], shared[1]));
  const common = shared.map(p => project(p, axis));
  // Work in the projected coordinates from here on.
  shared = common;
  for (const p of pa) if (pointInTriangle(p, pb) && !allowed(p)) return true;
  for (const p of pb) if (pointInTriangle(p, pa) && !allowed(p)) return true;
  for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) {
    const p = pa[i], q = pa[(i + 1) % 3], r = pb[j], s = pb[(j + 1) % 3];
    const x = signedArea2(p, q, r), y = signedArea2(p, q, s), z = signedArea2(r, s, p), w = signedArea2(r, s, q);
    if (x * y < 0 && z * w < 0) return true;
    for (const v of [p, q]) if (onSegment(v, r, s) && !allowed(v)) return true;
    for (const v of [r, s]) if (onSegment(v, p, q) && !allowed(v)) return true;
  }
  return false;
}
function planeSection(triangle, distances, axis) {
  const values = [];
  for (let i = 0; i < 3; i++) {
    const j = (i + 1) % 3, a = distances[i], b = distances[j];
    if (a === 0) values.push(triangle[i][axis]);
    if ((a < 0 && b > 0) || (a > 0 && b < 0)) {
      const t = a / (a - b);
      values.push(triangle[i][axis] + t * (triangle[j][axis] - triangle[i][axis]));
    }
  }
  return [Math.min(...values), Math.max(...values)];
}
/** True for any contact beyond a common indexed vertex/edge; coplanar face overlap is forbidden. */
export function forbiddenTriangleIntersection(a, b, shared = []) {
  // Adjacent triangles share an entire edge.  Their planes either meet only
  // on that edge, or are identical; in the latter case robust 2D side tests
  // decide whether their interiors overlap.  Avoid six expensive adaptive
  // orient3d calls and polygon clipping for every edge of a dense mesh.
  if (shared.length === 2) {
    const samePoint = (p, q) => p[0] === q[0] && p[1] === q[1] && p[2] === q[2];
    const oppositeA = a.find(p => !samePoint(p, shared[0]) && !samePoint(p, shared[1]));
    const oppositeB = b.find(p => !samePoint(p, shared[0]) && !samePoint(p, shared[1]));
    if (oppositeA && oppositeB) {
      const planeSide = orientVolume6(shared[0], shared[1], oppositeA, oppositeB);
      if (Number.isFinite(planeSide) && planeSide !== 0) return false;
      if (planeSide === 0) {
        const axis = projectionAxis(a), p = project(shared[0], axis), q = project(shared[1], axis);
        const sideA = signedArea2(p, q, project(oppositeA, axis));
        const sideB = signedArea2(p, q, project(oppositeB, axis));
        if (Number.isFinite(sideA) && Number.isFinite(sideB) && sideA !== 0 && sideB !== 0) return (sideA > 0) === (sideB > 0);
      }
    }
  }
  if (shared.length === 1) {
    // A coordinate plane through the common vertex is an exact separating
    // plane if one triangle touches it only at that vertex.
    const p = shared[0];
    for (let k = 0; k < 3; k++) {
      const aMin = Math.min(a[0][k], a[1][k], a[2][k]), aMax = Math.max(a[0][k], a[1][k], a[2][k]);
      const bMin = Math.min(b[0][k], b[1][k], b[2][k]), bMax = Math.max(b[0][k], b[1][k], b[2][k]);
      const aOnly = a.reduce((n, v) => n + (v[k] === p[k]), 0) === 1;
      const bOnly = b.reduce((n, v) => n + (v[k] === p[k]), 0) === 1;
      if ((aMax === p[k] && bMin === p[k] || bMax === p[k] && aMin === p[k]) && (aOnly || bOnly)) return false;
    }
    // A line through the shared vertex also certifies separation in XY when
    // one projected triangle lies strictly across an edge of the other.
    // Disjoint projections imply disjoint 3D triangles, even if noncoplanar.
    const other = tri => tri.filter(v => v[0] !== p[0] || v[1] !== p[1] || v[2] !== p[2]);
    const aa = other(a), bb = other(b);
    if (aa.length === 2 && bb.length === 2) {
      const origin = [p[0], p[1]], ap = aa.map(v => [v[0], v[1]]), bp = bb.map(v => [v[0], v[1]]);
      for (let i = 0; i < 2; i++) {
        const side = signedArea2(origin, ap[i], ap[1 - i]);
        const first = signedArea2(origin, ap[i], bp[0]), second = signedArea2(origin, ap[i], bp[1]);
        if (Number.isFinite(side) && Number.isFinite(first) && Number.isFinite(second) &&
            (side > 0 && first < 0 && second < 0 || side < 0 && first > 0 && second > 0)) return false;
      }
    }
  }
  const da = a.map(p => orientVolume6(...b, p)), db = b.map(p => orientVolume6(...a, p));
  if (da.every(v => v > 0) || da.every(v => v < 0) || db.every(v => v > 0) || db.every(v => v < 0)) return false;
  if (da.every(v => v === 0) && db.every(v => v === 0)) return coplanarForbidden(a, b, shared);
  if (shared.length === 2) return false; // The noncoplanar supporting planes meet on exactly this edge.
  // Two distinct vertices exactly on the other supporting plane certify the
  // planes' intersection line, even when crossing rounded normals cancels.
  let direction;
  for (const [triangle, distances] of [[a, da], [b, db]]) {
    const onPlane = triangle.filter((_, i) => distances[i] === 0);
    if (onPlane.length >= 2) {
      const line = sub(onPlane[1], onPlane[0]);
      if (line.some(value => value !== 0)) { direction = line; break; }
    }
  }
  direction ||= cross(normal(a), normal(b));
  const abs = direction.map(Math.abs);
  // A cancelled or unrepresentable line cannot prove separation.
  if (abs.some(value => !Number.isFinite(value)) || !Math.max(...abs)) return true;
  const axis = abs[0] >= abs[1] && abs[0] >= abs[2] ? 0 : abs[1] >= abs[2] ? 1 : 2;
  const ia = planeSection(a, da, axis), ib = planeSection(b, db, axis);
  const lo = Math.max(ia[0], ib[0]), hi = Math.min(ia[1], ib[1]);
  if (lo > hi) return false;
  return !(shared.length === 1 && lo === hi && lo === shared[0][axis]);
}

export function identicalTriangle(a, b, oriented) {
  const equal = (p, q) => p[0] === q[0] && p[1] === q[1] && p[2] === q[2];
  for (let i = 0; i < 3; i++) if (equal(a[0], b[i]) &&
      (equal(a[1], b[(i + 1) % 3]) && equal(a[2], b[(i + 2) % 3]) ||
       !oriented && equal(a[1], b[(i + 2) % 3]) && equal(a[2], b[(i + 1) % 3]))) return true;
  return false;
}

export function exactTriangleCapacity(count) {
  let capacity = 1;
  while (capacity < count * 2) capacity *= 2;
  if (capacity > 0x80000000) throw new GeometryError('RESOURCE_LIMIT', 'Exact triangle index exceeds addressable capacity', { faces: count });
  return capacity;
}

/**
 * Exact, winding-aware triangle lookup. Hashes are only an index: every
 * candidate is compared coordinate-by-coordinate before it proves coverage.
 * The table retains one uint32 per slot and no per-face objects.
 */
export function exactTriangleIndex(mesh) {
  const count = mesh.triangles.length / 3;
  const capacity = exactTriangleCapacity(count);
  const table = new Uint32Array(capacity), bits = new DataView(new ArrayBuffer(8)), mask = capacity - 1;
  // Low float bits on regular grids are highly correlated. Avalanche before
  // masking into a power-of-two table to prevent pathological probe chains.
  const mix = value => {
    value = Math.imul(value ^ value >>> 16, 0x85ebca6b);
    value = Math.imul(value ^ value >>> 13, 0xc2b2ae35);
    return (value ^ value >>> 16) >>> 0;
  };
  const vertexHash = p => {
    let h = 2166136261;
    for (let k = 0; k < 3; k++) {
      bits.setFloat64(0, p[k] === 0 ? 0 : p[k], true);
      h = Math.imul(h ^ bits.getUint32(0, true), 16777619);
      h = Math.imul(h ^ bits.getUint32(4, true), 16777619);
    }
    return mix(h);
  };
  const triangleHash = tri => {
    const a = vertexHash(tri[0]), b = vertexHash(tri[1]), c = vertexHash(tri[2]);
    return mix((a + b + c) ^ Math.imul(a ^ b ^ c, 0x9e3779b1));
  };
  for (let face = 0; face < count; face++) {
    let slot = triangleHash(triangleAt(mesh, face)) & mask;
    while (table[slot]) slot = (slot + 1) & mask;
    table[slot] = face + 1;
  }
  return {
    mesh, table, scratch: bits,
    has(triangle, oriented = true) {
      let slot = triangleHash(triangle) & mask;
      while (table[slot]) {
        if (identicalTriangle(triangle, triangleAt(mesh, table[slot] - 1), oriented)) return true;
        slot = (slot + 1) & mask;
      }
      return false;
    },
  };
}

/** Complete projected coverage, not a centroid/vertex-only support test. */
export function assertSurfaceCoverage(reference, candidate, { tolerance = 0, oriented = true, code = 'PRECISION_LIMIT', ledger } = {}) {
  let index, exact;
  const exactKey = Symbol('coverage-exact-index'), spatialKey = Symbol('coverage-spatial-index');
  const faces = candidate.triangles.length / 3;
  try {
    for (let f = 0; f < reference.triangles.length / 3; f++) {
      const tri = triangleAt(reference, f), n = normal(tri), length = Math.hypot(...n), axis = projectionAxis(tri);
      if (!length) throw new GeometryError(code, 'A surface coverage reference triangle collapsed', { face: f });
      // The face index is only a hint; coordinates and winding must match.
      if (f < faces && identicalTriangle(tri, triangleAt(candidate, f), oriented)) continue;
      if (!exact) {
        ledger?.reserve(exactKey, 4 * exactTriangleCapacity(faces) + 256);
        exact = exactTriangleIndex(candidate);
        ledger?.track(exactKey, exact);
      }
      if (exact.has(tri, oriented)) continue;
      const base = tri.map(p => project(p, axis));
      let remainder = [base];
      if (!index) {
        // triangleIndex retains 52 bytes/face plus 64 bytes/node, with
        // capacity bounded by four nodes per leaf.
        ledger?.reserve(spatialKey, 52 * faces + 64 * Math.max(1, 4 * Math.ceil(faces / 256)) + 512);
        index = triangleIndex(candidate);
        ledger?.track(spatialKey, index);
      }
      const bounds = [0, 1, 2].map(k => Math.min(...tri.map(p => p[k])) - tolerance).concat([0, 1, 2].map(k => Math.max(...tri.map(p => p[k])) + tolerance));
      queryTriangles(index, bounds, g => {
        if (!remainder.length) return;
        const other = triangleAt(candidate, g);
        if (identicalTriangle(tri, other, oriented)) {
          remainder = [];
          return;
        }
        const nn = normal(other);
        if (oriented && dot(n, nn) <= 0) return;
        if (other.some(p => Math.abs(orientVolume6(...tri, p)) > tolerance * length)) return;
        const projected = other.map(p => project(p, axis));
        if (!polygonArea(projected)) return;
        remainder = remainder.flatMap(poly => subtractTriangle(poly, projected, tolerance));
      });
      const missing = remainder.reduce((sum, poly) => sum + Math.abs(polygonArea(poly)), 0);
      // Arithmetic cancellation alone may leave roundoff-sized wedges, never a fixed area gate.
      const roundoff = Math.abs(polygonArea(base)) * 128 * Number.EPSILON;
      if (missing > roundoff) throw new GeometryError(code, 'Kernel geometry does not cover a required source surface patch', { face: f, uncoveredProjectedArea: missing, tolerance });
    }
    return true;
  } finally {
    ledger?.release(exactKey);
    ledger?.release(spatialKey);
  }
}
