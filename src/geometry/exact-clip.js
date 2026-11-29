import { signedArea2 } from './numerics.js';
import { GeometryError } from './errors.js';

const ZERO = [0n, 1n];
const bits = new DataView(new ArrayBuffer(8));
function gcd(a, b) { while (b) { const next = a % b; a = b; b = next; } return a; }
function fraction(n, d = 1n) {
  if (!n) return ZERO;
  if (d < 0n) { n = -n; d = -d; }
  const divisor = gcd(n < 0n ? -n : n, d);
  return [n / divisor, d / divisor];
}
function exact(value) {
  bits.setFloat64(0, value, false);
  const raw = bits.getBigUint64(0, false), exponent = Number((raw >> 52n) & 2047n);
  let numerator = raw & ((1n << 52n) - 1n);
  if (exponent) numerator |= 1n << 52n;
  if (raw >> 63n) numerator = -numerator;
  const shift = (exponent || 1) - 1023 - 52;
  return shift >= 0 ? fraction(numerator << BigInt(shift)) : fraction(numerator, 1n << BigInt(-shift));
}
const add = (a, b) => fraction(a[0] * b[1] + b[0] * a[1], a[1] * b[1]);
const subtract = (a, b) => fraction(a[0] * b[1] - b[0] * a[1], a[1] * b[1]);
const multiply = (a, b) => fraction(a[0] * b[0], a[1] * b[1]);
const divide = (a, b) => fraction(a[0] * b[1], a[1] * b[0]);
const equal = (a, b) => a[0] === b[0] && a[1] === b[1];
const samePoint = (a, b) => a.every((v, k) => equal(v, b[k]));
const axes = axis => axis === 0 ? [1, 2] : axis === 1 ? [2, 0] : [0, 1];
function area(a, b, c, coordinates = [0, 1]) {
  const [x, y] = coordinates;
  return subtract(multiply(subtract(b[x], a[x]), subtract(c[y], a[y])), multiply(subtract(b[y], a[y]), subtract(c[x], a[x])));
}
function toFloat(value) {
  const sign = value[0] < 0n ? -1 : 1, numerator = value[0] < 0n ? -value[0] : value[0];
  if (!numerator) return 0;
  const ns = Math.max(0, numerator.toString(2).length - 53), ds = Math.max(0, value[1].toString(2).length - 53);
  const result = sign * Number(numerator >> BigInt(ns)) / Number(value[1] >> BigInt(ds)) * 2 ** (ns - ds);
  if (!Number.isFinite(result)) throw new GeometryError('PRECISION_LIMIT', 'An exact clipped coordinate is not representable');
  return result;
}
function rationalPolygon(triangle, cell, axis) {
  let polygon = triangle.map(point => point.map(exact));
  const constraints = cell.map(point => [exact(point[0]), exact(point[1])]);
  for (let edge = 0; edge < constraints.length && polygon.length; edge++) {
    const a = constraints[edge], b = constraints[(edge + 1) % constraints.length], output = [];
    for (let i = 0; i < polygon.length; i++) {
      const p = polygon[i], q = polygon[(i + 1) % polygon.length], dp = area(a, b, p), dq = area(a, b, q);
      if (dp[0] >= 0n) output.push(p);
      if ((dp[0] < 0n && dq[0] > 0n) || (dp[0] > 0n && dq[0] < 0n)) {
        const t = divide(dp, subtract(dp, dq));
        output.push(p.map((v, k) => add(v, multiply(t, subtract(q[k], v)))));
      }
    }
    polygon = output.filter((point, i) => !i || !samePoint(point, output[i - 1]));
    if (polygon.length > 1 && samePoint(polygon[0], polygon[polygon.length - 1])) polygon.pop();
  }
  const coordinates = axes(axis);
  // Only EXACTLY collinear rational vertices are removed; a genuinely tiny
  // positive region survives this filter and must pass ordinary coverage checks.
  let changed = true;
  while (polygon.length >= 3 && changed) {
    changed = false;
    for (let i = 0; i < polygon.length; i++) if (!area(polygon[(i + polygon.length - 1) % polygon.length], polygon[i], polygon[(i + 1) % polygon.length], coordinates)[0]) {
      polygon.splice(i, 1); changed = true; break;
    }
  }
  return polygon.length < 3 ? [] : polygon;
}

/** Positive area is decided on exact dyadic inputs, without needing to round
 * an internal overlay vertex into a standalone floating-point triangle. */
export function exactTriangleOverlap(a, b) {
  const cell = signedArea2(...b) > 0 ? b : [b[0], b[2], b[1]];
  return rationalPolygon(a, cell, 2).length >= 3;
}

function exactPolygon(triangle, cell, axis) {
  const polygon = rationalPolygon(triangle, cell, axis), coordinates = axes(axis);
  if (!polygon.length) return [];
  const output = polygon.map(point => point.map(toFloat));
  for (let i = 1; i + 1 < polygon.length; i++) {
    const [x, y] = coordinates;
    const exactArea = area(polygon[0], polygon[i], polygon[i + 1], coordinates);
    if (exactArea[0] && !signedArea2([output[0][x], output[0][y]], [output[i][x], output[i][y]], [output[i + 1][x], output[i + 1][y]])) {
      throw new GeometryError('PRECISION_LIMIT', 'A nonzero exact clipped patch collapsed in floating point', {
        triangle, cell, clippedPolygon: output, collapsedFan: i,
        exactSignedArea: { numerator: exactArea[0].toString(), denominator: exactArea[1].toString() },
      });
    }
  }
  return output;
}

/** Fast floating clipping remains the normal path. The relative bound selects
 * exact arithmetic, NEVER an area-deletion policy. Exact dyadic/rational clipping
 * distinguishes real small patches from roundoff-created duplicate endpoints.
 */
export function certifyClippedPolygon(triangle, cell, polygon, { ledger } = {}) {
  const a = triangle[0], u = triangle[1].map((v, k) => v - a[k]), v = triangle[2].map((value, k) => value - a[k]);
  const normal = triangle[0].length === 2 ? [0, 0, u[0] * v[1] - u[1] * v[0]]
    : [u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]];
  const axis = Math.abs(normal[0]) >= Math.abs(normal[1]) && Math.abs(normal[0]) >= Math.abs(normal[2]) ? 0 : Math.abs(normal[1]) >= Math.abs(normal[2]) ? 1 : 2;
  const [x, y] = axes(axis), bound = Math.abs(normal[axis]) * 1024 * Number.EPSILON;
  let uncertain = polygon.length > 0 && polygon.length < 3;
  for (let i = 1; i + 1 < polygon.length && !uncertain; i++) {
    const projected = [polygon[0], polygon[i], polygon[i + 1]].map(p => [p[x], p[y]]);
    uncertain = Math.abs(signedArea2(...projected)) <= bound;
  }
  if (!polygon.length) {
    // Exact predicate signs on original inputs provide cheap separating axes.
    // If no original separating axis proves emptiness, certify it rationally.
    const separated = cell.some((p, e) => triangle.every(q => signedArea2(p, cell[(e + 1) % cell.length], q) < 0));
    const sign = Math.sign(signedArea2(...triangle));
    const reverseSeparated = sign && triangle.some((p, e) => cell.every(q => sign * signedArea2(p, triangle[(e + 1) % 3], q) < 0));
    uncertain = !separated && !reverseSeparated;
  }
  if (!uncertain) return polygon;
  const key = Symbol('exact-source-clip');
  ledger?.reserve(key, 256 * 1024);
  try { return exactPolygon(triangle, cell, axis); }
  finally { ledger?.release(key); }
}

// Shared only inside the geometry worker. Rational coordinates never cross the
// worker boundary, and source clipping keeps its existing rounding contract.
export const exactRational = Object.freeze({
  zero: ZERO, fraction, fromNumber: exact, add, subtract, multiply, divide,
  equal, samePoint,
});
