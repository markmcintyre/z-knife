import { GeometryError } from './errors.js';
import { exactRational as r } from './exact-clip.js';

const zero = r.zero, one = [1n, 1n];
const compare = (a, b) => { const v = a[0] * b[1] - b[0] * a[1]; return v < 0n ? -1 : v > 0n ? 1 : 0; };
const sign = a => a[0] < 0n ? -1 : a[0] > 0n ? 1 : 0;
const sub = (a, b) => a.map((v, i) => r.subtract(v, b[i]));
const addScaled = (a, b, t) => a.map((v, i) => r.add(v, r.multiply(r.subtract(b[i], v), t)));
const cross2 = (a, b) => r.subtract(r.multiply(a[0], b[1]), r.multiply(a[1], b[0]));
const cross3 = (a, b) => [
  r.subtract(r.multiply(a[1], b[2]), r.multiply(a[2], b[1])),
  r.subtract(r.multiply(a[2], b[0]), r.multiply(a[0], b[2])),
  r.subtract(r.multiply(a[0], b[1]), r.multiply(a[1], b[0])),
];
const dot = (a, b) => a.reduce((sum, v, i) => r.add(sum, r.multiply(v, b[i])), zero);

// These filters only certify nonzero signs. The exponent guard keeps every
// product and its error bound normal and finite, including the orient3d
// triple products. Uncertain signs are always left to rational arithmetic.
const filterMin = 2 ** -300, filterMax = 2 ** 300;
const safeDifference = x => x === 0 || Number.isFinite(x) && Math.abs(x) >= filterMin && Math.abs(x) <= filterMax;
const filterError = 32 * Number.EPSILON;

function filteredOrient2(a, b, c, x, y) {
  const ax = a[x] - c[x], ay = a[y] - c[y], bx = b[x] - c[x], by = b[y] - c[y];
  if (!safeDifference(ax) || !safeDifference(ay) || !safeDifference(bx) || !safeDifference(by)) return 0;
  const left = ax * by, right = ay * bx, determinant = left - right;
  const error = filterError * (Math.abs(left) + Math.abs(right));
  return Math.abs(determinant) > error ? Math.sign(determinant) : 0;
}

function filteredOrient3(a, b, c, d) {
  const ax = a[0] - d[0], ay = a[1] - d[1], az = a[2] - d[2];
  const bx = b[0] - d[0], by = b[1] - d[1], bz = b[2] - d[2];
  const cx = c[0] - d[0], cy = c[1] - d[1], cz = c[2] - d[2];
  if (!safeDifference(ax) || !safeDifference(ay) || !safeDifference(az) ||
      !safeDifference(bx) || !safeDifference(by) || !safeDifference(bz) ||
      !safeDifference(cx) || !safeDifference(cy) || !safeDifference(cz)) return 0;
  const bycz = by * cz, bzcy = bz * cy, bzcx = bz * cx, bxcz = bx * cz, bxcy = bx * cy, bycx = by * cx;
  const determinant = ax * (bycz - bzcy) + ay * (bzcx - bxcz) + az * (bxcy - bycx);
  const permanent = Math.abs(ax) * (Math.abs(bycz) + Math.abs(bzcy)) +
    Math.abs(ay) * (Math.abs(bzcx) + Math.abs(bxcz)) + Math.abs(az) * (Math.abs(bxcy) + Math.abs(bycx));
  return Math.abs(determinant) > filterError * permanent ? Math.sign(determinant) : 0;
}

function nondegenerate(triangle) {
  return filteredOrient2(triangle[0], triangle[1], triangle[2], 0, 1) ||
    filteredOrient2(triangle[0], triangle[1], triangle[2], 1, 2) ||
    filteredOrient2(triangle[0], triangle[1], triangle[2], 2, 0);
}

const sameNumberPoint = (a, b) => a[0] === b[0] && a[1] === b[1] && a[2] === b[2];

// A strict plane separation proves disjointness; with one shared vertex it
// proves the triangles meet only at that vertex. Nondegeneracy of the other
// triangle must also be certified, since invalid facets must still throw.
function strictlySeparatedByPlane(triangle, other) {
  let side = 0, shared = 0;
  for (const point of other) {
    if (triangle.some(vertex => sameNumberPoint(vertex, point))) { shared++; continue; }
    const next = filteredOrient3(triangle[0], triangle[1], triangle[2], point);
    if (!next || side && next !== side) return false;
    side = next;
  }
  return shared <= 1 && side !== 0 && Boolean(nondegenerate(other));
}

// A separating line in any coordinate projection proves that triangles are
// disjoint, or meet only at a declared vertex lying on that line.
function separatedInProjection(triangle, other) {
  for (const [x, y] of [[0, 1], [1, 2], [2, 0]]) {
    for (let i = 0; i < 3; i++) {
      const start = triangle[i], end = triangle[(i + 1) % 3];
      const side = filteredOrient2(start, end, triangle[(i + 2) % 3], x, y);
      if (!side) continue;
      let shared = 0, separated = true;
      for (const point of other) {
        if (sameNumberPoint(point, start) || sameNumberPoint(point, end)) { shared++; continue; }
        if (filteredOrient2(start, end, point, x, y) !== -side) { separated = false; break; }
      }
      if (separated && shared <= 1 && nondegenerate(other)) return true;
    }
  }
  return false;
}

function definitelyPermitted(a, b) {
  let touchingAxes = 0;
  for (let axis = 0; axis < 3; axis++) {
    const amin = Math.min(a[0][axis], a[1][axis], a[2][axis]), amax = Math.max(a[0][axis], a[1][axis], a[2][axis]);
    const bmin = Math.min(b[0][axis], b[1][axis], b[2][axis]), bmax = Math.max(b[0][axis], b[1][axis], b[2][axis]);
    if (amax < bmin || bmax < amin) return Boolean(nondegenerate(a) && nondegenerate(b));
    if (Math.max(amin, bmin) === Math.min(amax, bmax)) touchingAxes |= 1 << axis;
  }
  let first = null, second = null, otherA = null, otherB = null, shared = 0;
  for (const point of a) {
    if (b.some(other => sameNumberPoint(point, other))) {
      if (!shared) first = point; else if (shared === 1) second = point;
      shared++;
    } else otherA = point;
  }
  if (shared === 1 && (touchingAxes & (touchingAxes - 1))) {
    // A point-sized projected box overlap can only contain the shared vertex
    // when that triangle has no second vertex with the same projection.
    for (const [x, y] of [[0, 1], [1, 2], [2, 0]]) {
      if ((touchingAxes & (1 << x)) && (touchingAxes & (1 << y)) &&
          a.every(p => p === first || p[x] !== first[x] || p[y] !== first[y]) &&
          nondegenerate(a) && nondegenerate(b)) return true;
    }
  }
  if (shared === 2 && otherA) {
    for (const point of b) if (!a.some(other => sameNumberPoint(point, other))) otherB = point;
    if (otherB) {
      // Distinct planes through a common edge meet only on that edge.
      if (filteredOrient3(first, second, otherA, otherB)) return true;
      // Opposite sides in any projection also certify an edge-only meeting.
      for (const [x, y] of [[0, 1], [1, 2], [2, 0]]) {
        const aSide = filteredOrient2(first, second, otherA, x, y);
        const bSide = filteredOrient2(first, second, otherB, x, y);
        if (aSide && bSide && aSide !== bSide) return true;
      }
    }
    return false;
  }
  return shared <= 1 && (strictlySeparatedByPlane(a, b) || strictlySeparatedByPlane(b, a) ||
    separatedInProjection(a, b) || separatedInProjection(b, a));
}
const same = (a, b) => a.every((v, i) => compare(v, b[i]) === 0);
const projected = (p, axis) => axis === 0 ? [p[1], p[2]] : axis === 1 ? [p[0], p[2]] : [p[0], p[1]];
const orient2 = (a, b, c) => cross2(sub(b, a), sub(c, a));
const between = (x, a, b) => compare(x, a) >= 0 && compare(x, b) <= 0 || compare(x, b) >= 0 && compare(x, a) <= 0;

function inTriangle(point, triangle, axis) {
  const p = projected(point, axis), vertices = triangle.map(v => projected(v, axis));
  const signs = vertices.map((v, i) => sign(orient2(v, vertices[(i + 1) % 3], p)));
  return signs.every(s => s >= 0) || signs.every(s => s <= 0);
}
function onSegment(point, a, b) {
  return cross3(sub(point, a), sub(b, a)).every(v => v[0] === 0n) && point.every((v, i) => between(v, a[i], b[i]));
}

/** Visit exact intersections of coplanar 3D segments projected on a valid plane. */
function visitSegmentIntersections(a, b, c, d, axis, visit) {
  const ap = projected(a, axis), bp = projected(b, axis), cp = projected(c, axis), dp = projected(d, axis);
  const u = sub(bp, ap), v = sub(dp, cp), offset = sub(cp, ap), determinant = cross2(u, v);
  if (determinant[0] !== 0n) {
    const t = r.divide(cross2(offset, v), determinant), s = r.divide(cross2(offset, u), determinant);
    if (compare(t, zero) >= 0 && compare(t, one) <= 0 && compare(s, zero) >= 0 && compare(s, one) <= 0) return visit(addScaled(a, b, t));
    return false;
  }
  if (cross2(offset, u)[0] !== 0n) return false;
  return [a, b, c, d].some(point => onSegment(point, a, b) && onSegment(point, c, d) && visit(point));
}

/**
 * True when triangles meet beyond their exact shared source vertex or edge.
 * Coplanar overlap, plane-through-edge and tangency use rational constructions.
 */
export function forbiddenExactTriangleIntersection(first, second) {
  const coordinate = value => Number.isFinite(value) || Array.isArray(value) && value.length === 2 &&
    typeof value[0] === 'bigint' && typeof value[1] === 'bigint' && value[1] > 0n;
  const valid = triangle => Array.isArray(triangle) && triangle.length === 3 && triangle.every(p => Array.isArray(p) && p.length === 3 && p.every(coordinate));
  if (!valid(first) || !valid(second)) throw new GeometryError('INVALID_STL', 'Finite exact triangle coordinates are required.', { stage: 'source-intersections' });
  if (first.every(p => p.every(Number.isFinite)) && second.every(p => p.every(Number.isFinite)) && definitelyPermitted(first, second)) return false;
  const exact = value => typeof value === 'number' ? r.fromNumber(value) : r.fraction(value[0], value[1]);
  const a = first.map(p => p.map(exact)), b = second.map(p => p.map(exact));
  const normal = triangle => cross3(sub(triangle[1], triangle[0]), sub(triangle[2], triangle[0]));
  const na = normal(a), nb = normal(b);
  const axisA = na.findIndex(v => v[0] !== 0n), axisB = nb.findIndex(v => v[0] !== 0n);
  if (axisA < 0 || axisB < 0) throw new GeometryError('INVALID_STL', 'Zero-area triangle.', { stage: 'source-intersections' });
  const shared = a.filter(p => b.some(q => same(p, q)));
  if (shared.length === 3) return true;
  const forbidden = point => shared.length === 0 || shared.length === 1 ? shared.length === 0 || !same(point, shared[0]) : !onSegment(point, shared[0], shared[1]);
  const edgeAgainstTriangle = (p, q, triangle, n, axis) => {
    const dp = dot(n, sub(p, triangle[0])), dq = dot(n, sub(q, triangle[0]));
    const sp = sign(dp), sq = sign(dq);
    if (sp === 0 && sq === 0) {
      if (inTriangle(p, triangle, axis) && forbidden(p) || inTriangle(q, triangle, axis) && forbidden(q)) return true;
      for (let i = 0; i < 3; i++) if (visitSegmentIntersections(p, q, triangle[i], triangle[(i + 1) % 3], axis, forbidden)) return true;
      return false;
    }
    if (sp === sq && sp !== 0) return false;
    const t = r.divide(dp, r.subtract(dp, dq)), point = addScaled(p, q, t);
    return inTriangle(point, triangle, axis) && forbidden(point);
  };
  for (let i = 0; i < 3; i++) if (edgeAgainstTriangle(a[i], a[(i + 1) % 3], b, nb, axisB)) return true;
  for (let i = 0; i < 3; i++) if (edgeAgainstTriangle(b[i], b[(i + 1) % 3], a, na, axisA)) return true;
  return false;
}
