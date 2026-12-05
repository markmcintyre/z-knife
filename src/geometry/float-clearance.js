import { orient2d } from 'robust-predicates';
import { GeometryError } from './errors.js';

// The index is an implementation detail, not part of the cloneable snapshot.
// A cloned primitives array gets its own index on first use.
const indexes = new WeakMap();

function orientation(a, b, c) {
  const x = (b[0] - a[0]) * (c[1] - a[1]);
  const y = (b[1] - a[1]) * (c[0] - a[0]);
  const det = x - y;
  if (Math.abs(det) > (Math.abs(x) + Math.abs(y)) * 4 * Number.EPSILON) return det;
  // robust-predicates uses the opposite sign convention.
  return -orient2d(a[0], a[1], b[0], b[1], c[0], c[1]);
}

function clipPolygon(polygon, bounds) {
  let result = polygon;
  for (const [axis, value, lower] of [[0, bounds.min[0], true], [0, bounds.max[0], false], [1, bounds.min[1], true], [1, bounds.max[1], false]]) {
    const input = result;
    result = [];
    if (!input.length) break;
    let previous = input[input.length - 1];
    let prevInside = lower ? previous[axis] >= value : previous[axis] <= value;
    for (const point of input) {
      const inside = lower ? point[axis] >= value : point[axis] <= value;
      if (inside !== prevInside) {
        const t = (value - previous[axis]) / (point[axis] - previous[axis]);
        const other = 1 - axis;
        const intersection = [];
        intersection[axis] = value;
        intersection[other] = previous[other] + t * (point[other] - previous[other]);
        result.push(intersection);
      }
      if (inside) result.push(point);
      previous = point;
      prevInside = inside;
    }
  }
  // Clipping at a box corner can emit repeated consecutive vertices.
  const clean = [];
  for (const p of result) if (!clean.length || p[0] !== clean[clean.length - 1][0] || p[1] !== clean[clean.length - 1][1]) clean.push(p);
  if (clean.length > 1 && clean[0][0] === clean[clean.length - 1][0] && clean[0][1] === clean[clean.length - 1][1]) clean.pop();
  if (clean.length < 3) return [];
  // A box tangency is not an area to remove.
  let noncollinear = false;
  for (let i = 2; i < clean.length; i++) if (orientation(clean[0], clean[1], clean[i]) !== 0) { noncollinear = true; break; }
  return noncollinear ? clean : [];
}

function makeIndex(primitives) {
  const items = primitives.map((polygon, id) => {
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (const p of polygon) {
      minX = Math.min(minX, p[0]); minY = Math.min(minY, p[1]);
      maxX = Math.max(maxX, p[0]); maxY = Math.max(maxY, p[1]);
    }
    return { minX, minY, maxX, maxY, id };
  });
  function build(start, end) {
    if (start === end) return null;
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (let i = start; i < end; i++) {
      const b = items[i];
      minX = Math.min(minX, b.minX); minY = Math.min(minY, b.minY);
      maxX = Math.max(maxX, b.maxX); maxY = Math.max(maxY, b.maxY);
    }
    if (end - start <= 8) return { minX, minY, maxX, maxY, start, end };
    const axis = maxX - minX >= maxY - minY ? 'X' : 'Y';
    const sorted = items.slice(start, end).sort((a, b) => (a['min' + axis] / 2 + a['max' + axis] / 2) - (b['min' + axis] / 2 + b['max' + axis] / 2) || a.id - b.id);
    for (let i = 0; i < sorted.length; i++) items[start + i] = sorted[i];
    const middle = start + Math.floor((end - start) / 2);
    return { minX, minY, maxX, maxY, left: build(start, middle), right: build(middle, end) };
  }
  return { items, root: build(0, items.length) };
}

function containsBox(box, point) {
  return point[0] >= box.minX && point[0] <= box.maxX && point[1] >= box.minY && point[1] <= box.maxY;
}

/** True on or inside any clipped clearance primitive. */
export function classifyClearance(point, primitives) {
  let index = indexes.get(primitives);
  if (!index) { index = makeIndex(primitives); indexes.set(primitives, index); }
  if (!index.root) return false;
  const stack = [index.root];
  while (stack.length) {
    const node = stack.pop();
    if (!containsBox(node, point)) continue;
    if (node.left) { stack.push(node.left, node.right); continue; }
    for (let i = node.start; i < node.end; i++) {
      const item = index.items[i];
      if (!containsBox(item, point)) continue;
      const polygon = primitives[item.id];
      let positive = false, negative = false;
      for (let j = 0; j < polygon.length; j++) {
        const side = orientation(polygon[j], polygon[(j + 1) % polygon.length], point);
        positive ||= side > 0; negative ||= side < 0;
        if (positive && negative) break;
      }
      if (!(positive && negative)) return true;
    }
  }
  return false;
}

/** Construct clipped rectangular strips and bevel join triangles, without unioning pairs. */
export function buildFloatClearance({ paths, bounds, clearance, constructionTolerance, ledger }) {
  const primitives = [], segments = [];
  if (!(clearance > 0)) return { primitives, segments };
  const count = paths.reduce((n, path) => n + path.points.length, 0);
  const estimate = 4096 + count * 8192;
  if (!Number.isSafeInteger(estimate)) throw new GeometryError('RESOURCE_LIMIT', 'Clearance primitive capacity is too large');
  const reservation = {};
  ledger?.reserve(reservation, estimate);
  try {
    const radius = clearance / 2;
    const add = (polygon, id) => {
      const clipped = clipPolygon(polygon, bounds);
      if (!clipped.length) return;
      primitives.push(clipped);
      // The clipped polygon closes along the model envelope. Those artificial
      // edges are bounds, not cutting sheets; the arrangement clips the real
      // primitive edges and adds the envelope independently.
      for (let i = 0; i < polygon.length; i++) {
        segments.push({ from: polygon[i], to: polygon[(i + 1) % polygon.length], knife: false, pathIds: [id], buffer: true });
      }
    };
    for (const path of paths) {
      const points = path.points;
      const n = points.length;
      const countEdges = path.closed ? n : Math.max(0, n - 1);
      const normals = new Array(countEdges);
      for (let i = 0; i < countEdges; i++) {
        const a = points[i], b = points[(i + 1) % n];
        const dx = b[0] - a[0], dy = b[1] - a[1], length = Math.hypot(dx, dy);
        if (!(length > 0) || !Number.isFinite(length)) throw new GeometryError('PRECISION_LIMIT', 'Clearance path has a collapsed or nonfinite segment', { pathId: path.id });
        const nx = -dy / length * radius, ny = dx / length * radius;
        normals[i] = [nx, ny];
        add([[a[0] - nx, a[1] - ny], [b[0] - nx, b[1] - ny], [b[0] + nx, b[1] + ny], [a[0] + nx, a[1] + ny]], path.id);
      }
      const first = path.closed ? 0 : 1, end = path.closed ? n : n - 1;
      for (let i = first; i < end; i++) {
        const previous = points[(i + n - 1) % n], point = points[i], next = points[(i + 1) % n];
        const turn = orientation(previous, point, next);
        if (!turn) continue;
        const side = turn > 0 ? -1 : 1;
        const before = normals[(i + countEdges - 1) % countEdges], after = normals[i % countEdges];
        add([point.slice(), [point[0] + side * before[0], point[1] + side * before[1]], [point[0] + side * after[0], point[1] + side * after[1]]], path.id);
      }
    }
    indexes.set(primitives, makeIndex(primitives));
    return { primitives, segments };
  } finally { ledger?.release(reservation); }
}
