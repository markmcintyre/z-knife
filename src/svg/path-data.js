import { GeometryError } from '../geometry/errors.js';

const NUMBER = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?/;
const COMMAND = /^[MmLlHhVvCcSsQqTtAaZz]$/;
const MAX_SEGMENTS = 100000;
const same = (a, b) => a[0] === b[0] && a[1] === b[1];
const midpoint = (a, b) => [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
const invalid = message => { throw new GeometryError('INVALID_SVG', `<path> ${message}`); };
const QUADRANTS = [[1, 0], [0, 1], [-1, 0], [0, -1]];
const quadrantSinCos = quarter => QUADRANTS[((quarter % 4) + 4) % 4];
const OCTANTS = [[1, 0], [Math.SQRT1_2, Math.SQRT1_2], [0, 1], [-Math.SQRT1_2, Math.SQRT1_2],
  [-1, 0], [-Math.SQRT1_2, -Math.SQRT1_2], [0, -1], [Math.SQRT1_2, -Math.SQRT1_2]];
const octantSinCos = octant => OCTANTS[((octant % 8) + 8) % 8];
function exactDifferenceIs(a, b, expected) {
  if (!Number.isFinite(expected)) return false;
  const difference = a - b, virtualB = a - difference;
  // Error-free subtraction certifies the input relation, rather than accepting
  // an arbitrary near-quadrant angle which merely rounded to a quadrant.
  const remainder = (a - (difference + virtualB)) + (virtualB - b);
  return difference === expected && remainder === 0;
}

function segmentDistance(p, a, b) {
  const dx = b[0] - a[0], dy = b[1] - a[1];
  const t = dx || dy ? Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / (dx * dx + dy * dy))) : 0;
  return Math.hypot(p[0] - a[0] - t * dx, p[1] - a[1] - t * dy);
}

/** Flatten in model coordinates; tolerance is the total path budget (half is reserved). */
export function parseSvgPathData(pathData, { tolerance = 0.05, transform = [1, 0, 0, 1, 0, 0] } = {}) {
  if (typeof pathData !== 'string' || !pathData.trim()) invalid('requires nonempty d data.');
  if (!(Number.isFinite(tolerance) && tolerance > 0) || transform.length !== 6 || !transform.every(Number.isFinite)) invalid('requires a finite affine transform and positive tolerance.');
  const error = tolerance / 2;
  const map = ([x, y]) => {
    const p = [transform[0] * x + transform[2] * y + transform[4], transform[1] * x + transform[3] * y + transform[5]];
    if (!p.every(Number.isFinite)) invalid('overflows model coordinates.');
    return p;
  };
  let offset = 0, segmentCount = 0;
  let command = null, previous = null, current = [0, 0], start = [0, 0], points = [];
  let cubicControl = null, quadraticControl = null;
  const paths = [];
  const whitespace = () => { while (/\s/.test(pathData[offset] ?? '') && offset < pathData.length) offset++; };
  const read = (flag = false, first = false) => {
    whitespace();
    if (pathData[offset] === ',') {
      if (first) invalid(`unexpected comma at ${offset}.`);
      offset++; whitespace();
    }
    if (flag) {
      const c = pathData[offset++];
      if (c !== '0' && c !== '1') invalid(`arc flag must be 0 or 1 at ${offset - 1}.`);
      return Number(c);
    }
    const match = pathData.slice(offset).match(NUMBER);
    if (!match) invalid(`missing numeric parameter at ${offset}.`);
    offset += match[0].length;
    const value = Number(match[0]);
    if (!Number.isFinite(value)) invalid(`non-finite number at ${offset}.`);
    return value;
  };
  const push = p => {
    if (!p.every(Number.isFinite)) invalid('contains non-finite resolved points.');
    if (points.length && same(points[points.length - 1], p)) return;
    if (points.length && ++segmentCount > MAX_SEGMENTS) throw new GeometryError('RESOURCE_LIMIT', 'SVG exceeds 100000 flattened segments');
    points.push(p);
  };
  const finish = closed => {
    if (!points.length) return;
    if (closed && points.length > 1 && same(points[0], points[points.length - 1])) points.pop();
    paths.push({ kind: 'path', closed, points });
    points = [];
  };
  const flatten = (controls, depth = 0) => {
    const last = controls.length - 1;
    if (controls.slice(1, -1).every(p => segmentDistance(p, controls[0], controls[last]) <= error)) {
      push(controls[last]); return;
    }
    if (depth === 32) throw new GeometryError('PRECISION_LIMIT', 'Bezier subdivision cannot meet model-space tolerance');
    let level = controls;
    const left = [level[0]], right = [level[last]];
    while (level.length > 1) {
      level = level.slice(0, -1).map((p, i) => midpoint(p, level[i + 1]));
      left.push(level[0]); right.push(level[level.length - 1]);
    }
    flatten(left, depth + 1); flatten(right.reverse(), depth + 1);
  };
  const arc = (from, to, rx, ry, rotation, large, sweep) => {
    if (rx < 0 || ry < 0) invalid('arc radii must be nonnegative.');
    if (same(from, to)) return;
    if (rx === 0 || ry === 0) { push(map(to)); return; }
    // Circle rotation has no geometric effect. Quadrantal ellipse rotations
    // are exact algebraic signed-axis permutations, not approximate trig.
    const exactRotation = rx === ry ? 0 : Number.isSafeInteger(rotation) && rotation % 90 === 0 ? rotation / 90 : null;
    const phi = rotation * Math.PI / 180;
    const [cp, sp] = exactRotation === null ? [Math.cos(phi), Math.sin(phi)] : quadrantSinCos(exactRotation);
    const dx = (from[0] - to[0]) / 2, dy = (from[1] - to[1]) / 2;
    const xp = cp * dx + sp * dy, yp = -sp * dx + cp * dy;
    const radiusScale = Math.hypot(xp / rx, yp / ry);
    if (radiusScale > 1) { rx *= radiusScale; ry *= radiusScale; }
    let halfStartQuarter = null;
    if (exactRotation !== null) {
      const localFrom = [cp * from[0] + sp * from[1], -sp * from[0] + cp * from[1]];
      const localTo = [cp * to[0] + sp * to[1], -sp * to[0] + cp * to[1]];
      if (localFrom[1] === localTo[1]) {
        if (exactDifferenceIs(localFrom[0], localTo[0], 2 * rx)) halfStartQuarter = 0;
        else if (exactDifferenceIs(localFrom[0], localTo[0], -2 * rx)) halfStartQuarter = 2;
      } else if (localFrom[0] === localTo[0]) {
        if (exactDifferenceIs(localFrom[1], localTo[1], 2 * ry)) halfStartQuarter = 1;
        else if (exactDifferenceIs(localFrom[1], localTo[1], -2 * ry)) halfStartQuarter = 3;
      }
    }
    const u = xp / rx, v = yp / ry, denominator = u * u + v * v;
    const factor = (large === sweep ? -1 : 1) * Math.sqrt(Math.max(0, (1 - denominator) / denominator));
    const cxp = factor * rx * v, cyp = -factor * ry * u;
    const center = [cp * cxp - sp * cyp + (from[0] + to[0]) / 2, sp * cxp + cp * cyp + (from[1] + to[1]) / 2];
    const theta = Math.atan2((yp - cyp) / ry, (xp - cxp) / rx);
    const endTheta = Math.atan2((-yp - cyp) / ry, (-xp - cxp) / rx);
    let delta = endTheta - theta;
    if (sweep && delta < 0) delta += 2 * Math.PI;
    if (!sweep && delta > 0) delta -= 2 * Math.PI;
    const a = transform[0] * cp * rx + transform[2] * sp * rx;
    const b = transform[1] * cp * rx + transform[3] * sp * rx;
    const c = -transform[0] * sp * ry + transform[2] * cp * ry;
    const d = -transform[1] * sp * ry + transform[3] * cp * ry;
    // Largest singular value of the complete transformed ellipse matrix.
    const norm = Math.sqrt(((a * a + b * b + c * c + d * d) + Math.hypot(a * a + b * b - c * c - d * d, 2 * (a * c + b * d))) / 2);
    if (![...center, theta, delta, norm].every(Number.isFinite)) invalid('arc parameters overflow.');
    const mappedCenter = map(center);
    const sample = (t, exactOctant) => {
      const [cos, sin] = exactOctant === null ? [Math.cos(t), Math.sin(t)] : octantSinCos(exactOctant);
      return [mappedCenter[0] + a * cos + c * sin, mappedCenter[1] + b * cos + d * sin];
    };
    const subdivide = (t, span, depth = 0, index = 0) => {
      // 2*sin(span/4)^2 avoids cancellation of 1-cos(span/2).
      if (Math.abs(span) <= Math.PI && norm * 2 * Math.sin(span / 4) ** 2 <= error) {
        // Certified axis-diameter arcs have exact dyadic subdivision angles.
        // Algebraic octants preserve the equality of their sine/cosine values;
        // arbitrary near-octant angles are never snapped.
        const denominator = 2 ** depth;
        const quarterNumerator = halfStartQuarter === null ? null : halfStartQuarter * denominator + (sweep ? 2 : -2) * (index + 1);
        const exactOctant = quarterNumerator !== null && (2 * quarterNumerator) % denominator === 0 ? 2 * quarterNumerator / denominator : null;
        push(sample(t + span, exactOctant)); return;
      }
      if (depth === 32) throw new GeometryError('PRECISION_LIMIT', 'Arc subdivision cannot meet model-space tolerance');
      subdivide(t, span / 2, depth + 1, index * 2);
      subdivide(t + span / 2, span / 2, depth + 1, index * 2 + 1);
    };
    subdivide(theta, delta);
    // Preserve the specified finite endpoint, not its trigonometric approximation.
    points[points.length - 1] = map(to);
  };
  whitespace();
  if (!/[Mm]/.test(pathData[offset] ?? '')) invalid('must start with moveto.');
  while (offset < pathData.length) {
    whitespace();
    if (offset === pathData.length) break;
    let explicit = false;
    if (COMMAND.test(pathData[offset])) { command = pathData[offset++]; explicit = true; }
    else if (!command) invalid(`unexpected token at ${offset}.`);
    const upper = command.toUpperCase(), relative = command !== upper;
    const origin = current;
    const point = first => {
      const p = [read(false, first), read()];
      return relative ? [origin[0] + p[0], origin[1] + p[1]] : p;
    };
    if (upper === 'Z') {
      if (!points.length) invalid('closepath has no open subpath.');
      if (!same(points[points.length - 1], map(start))) push(map(start));
      finish(true); current = start.slice(); command = null; previous = 'Z'; cubicControl = quadraticControl = null;
      continue;
    }
    if (upper !== 'M' && !points.length) { start = current.slice(); push(map(current)); }
    let target;
    switch (upper) {
      case 'M':
        target = point(explicit); finish(false); current = start = target; push(map(target)); command = relative ? 'l' : 'L'; break;
      case 'L': target = point(explicit); push(map(target)); current = target; break;
      case 'H': target = [read(false, explicit) + (relative ? origin[0] : 0), origin[1]]; push(map(target)); current = target; break;
      case 'V': target = [origin[0], read(false, explicit) + (relative ? origin[1] : 0)]; push(map(target)); current = target; break;
      case 'C': {
        const c1 = point(explicit), c2 = point(false); target = point(false);
        flatten([map(origin), map(c1), map(c2), map(target)]); current = target; cubicControl = c2; break;
      }
      case 'S': {
        const c1 = previous === 'C' || previous === 'S' ? [2 * origin[0] - cubicControl[0], 2 * origin[1] - cubicControl[1]] : origin;
        const c2 = point(explicit); target = point(false);
        flatten([map(origin), map(c1), map(c2), map(target)]); current = target; cubicControl = c2; break;
      }
      case 'Q': {
        const c = point(explicit); target = point(false);
        flatten([map(origin), map(c), map(target)]); current = target; quadraticControl = c; break;
      }
      case 'T': {
        const c = previous === 'Q' || previous === 'T' ? [2 * origin[0] - quadraticControl[0], 2 * origin[1] - quadraticControl[1]] : origin;
        target = point(explicit); flatten([map(origin), map(c), map(target)]); current = target; quadraticControl = c; break;
      }
      case 'A': {
        const rx = read(false, explicit), ry = read(), rotation = read(), large = read(true), sweep = read(true);
        target = point(false); arc(origin, target, rx, ry, rotation, large, sweep); current = target; break;
      }
      default: invalid(`unsupported command ${command}.`);
    }
    if (!['C', 'S'].includes(upper)) cubicControl = null;
    if (!['Q', 'T'].includes(upper)) quadraticControl = null;
    previous = upper;
    whitespace();
    if (offset < pathData.length && !COMMAND.test(pathData[offset]) && !/[+\-.\d,]/.test(pathData[offset])) invalid(`unexpected token at ${offset}.`);
  }
  finish(false);
  return paths;
}
