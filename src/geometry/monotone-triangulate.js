import { orient2d } from 'robust-predicates';
import { GeometryError } from './errors.js';

const fail = message => { throw new GeometryError('PARTITION_FAILED', message, { stage: 'monotone-triangulate' }); };
const edgeKey = (a, b) => a < b ? `${a},${b}` : `${b},${a}`;

/** Triangulate a simple y-monotone polygon. Indices refer to float64 [x,y]
 * points; returned triangles retain the original point references. */
export function triangulateMonotone({ points, indices, constructionTolerance, stats }) {
  if (!Array.isArray(points) || !Array.isArray(indices) || indices.length < 3 ||
      !Number.isFinite(constructionTolerance) || constructionTolerance <= 0) fail('Invalid monotone polygon inputs');
  const n = indices.length, vertices = new Array(n), seen = new Set();
  for (let i = 0; i < n; i++) {
    const index = indices[i], p = points[index];
    if (!Number.isInteger(index) || index < 0 || !p || !Number.isFinite(p[0]) || !Number.isFinite(p[1])) fail('Invalid polygon vertex');
    const key = `${p[0] === 0 ? 0 : p[0]},${p[1] === 0 ? 0 : p[1]}`;
    if (stats) stats.lookups++;
    if (seen.has(key)) fail('Repeated polygon vertex');
    seen.add(key); vertices[i] = p;
  }
  const orient = (a, b, c) => {
    if (stats) stats.comparisons++;
    const p = vertices[a], q = vertices[b], r = vertices[c];
    // robust-predicates uses the opposite sign from the usual cross product.
    const value = -orient2d(p[0], p[1], q[0], q[1], r[0], r[1]);
    if (!Number.isFinite(value)) fail('Unrepresentable polygon orientation');
    return value;
  };

  // Remove straight boundary subdivisions in linear time. They are restored
  // on the corresponding triangle edges after triangulation.
  const prev = new Int32Array(n), next = new Int32Array(n), alive = new Uint8Array(n);
  const queue = [];
  for (let i = 0; i < n; i++) { prev[i] = (i + n - 1) % n; next[i] = (i + 1) % n; alive[i] = 1; queue.push(i); }
  let count = n;
  for (let head = 0; head < queue.length; head++) {
    const i = queue[head]; if (!alive[i]) continue;
    const a = prev[i], b = next[i];
    if (orient(a, i, b) !== 0) continue;
    const p = vertices[i], x = vertices[a], y = vertices[b];
    if (p[0] < Math.min(x[0], y[0]) || p[0] > Math.max(x[0], y[0]) ||
        p[1] < Math.min(x[1], y[1]) || p[1] > Math.max(x[1], y[1])) fail('Overlapping polygon boundary');
    if (--count < 3) fail('Collapsed polygon');
    alive[i] = 0; next[a] = b; prev[b] = a; queue.push(a, b);
  }
  let start = 0; while (!alive[start]) start++;
  const polygon = []; let v = start;
  do { polygon.push(v); v = next[v]; } while (v !== start);
  // Translate before the shoelace sum to avoid cancellation from large offsets.
  const origin = vertices[polygon[0]]; let area = 0;
  for (let i = 0; i < count; i++) {
    const a = vertices[polygon[i]], b = vertices[polygon[(i + 1) % count]];
    area += (a[0] - origin[0]) * (b[1] - origin[1]) - (a[1] - origin[1]) * (b[0] - origin[0]);
  }
  if (!Number.isFinite(area) || area === 0) fail('Collapsed or unrepresentable polygon area');
  const reversed = area < 0;
  if (reversed) polygon.reverse();
  let top = 0, bottom = 0;
  for (let i = 1; i < count; i++) {
    if (stats) stats.comparisons += 2;
    const p = vertices[polygon[i]], t = vertices[polygon[top]], b = vertices[polygon[bottom]];
    if (p[1] > t[1] || (p[1] === t[1] && p[0] < t[0])) top = i;
    if (p[1] < b[1] || (p[1] === b[1] && p[0] > b[0])) bottom = i;
  }
  const left = [], right = [];
  for (let i = top;; i = (i + 1) % count) { left.push(polygon[i]); if (i === bottom) break; }
  for (let i = top;; i = (i + count - 1) % count) { right.push(polygon[i]); if (i === bottom) break; }
  for (const chain of [left, right]) for (let i = 1; i < chain.length; i++) {
    if (stats) stats.comparisons++;
    if (vertices[chain[i]][1] > vertices[chain[i - 1]][1]) fail('Polygon is not y-monotone');
  }
  // Merge the two already ordered chains, retaining their boundary order on
  // horizontal runs rather than sorting (which would cost O(n log n)).
  const ordered = [{ id: left[0], side: 0 }]; let l = 1, r = 1;
  while (l < left.length - 1 || r < right.length - 1) {
    if (stats && r !== right.length - 1 && l < left.length - 1) stats.comparisons++;
    if (r === right.length - 1 || (l < left.length - 1 && vertices[left[l]][1] >= vertices[right[r]][1])) ordered.push({ id: left[l++], side: 0 });
    else ordered.push({ id: right[r++], side: 1 });
  }
  ordered.push({ id: left[left.length - 1], side: 0 });
  const triangles = [], deferred = [];
  const emit = (a, b, c) => {
    const turn = orient(a, b, c);
    if (!turn) {
      // A horizontal tie can place a boundary vertex on a temporary
      // diagonal. Restore it on that edge after the stack is exhausted.
      const between = (i, j, k) => {
        if (stats) stats.comparisons++;
        const p = vertices[i], q = vertices[j], r = vertices[k];
        return q[0] >= Math.min(p[0], r[0]) && q[0] <= Math.max(p[0], r[0]) &&
          q[1] >= Math.min(p[1], r[1]) && q[1] <= Math.max(p[1], r[1]);
      };
      if (between(a, b, c)) deferred.push([a, b, c]);
      else if (between(b, a, c)) deferred.push([b, a, c]);
      else deferred.push([a, c, b]);
      return;
    }
    triangles.push(turn > 0 ? [a, b, c] : [a, c, b]);
  };
  const stack = [ordered[0], ordered[1]];
  for (let i = 2; i < ordered.length - 1; i++) {
    const current = ordered[i];
    if (current.side !== stack[stack.length - 1].side) {
      while (stack.length > 1) { const last = stack.pop(); emit(current.id, last.id, stack[stack.length - 1].id); }
      stack.pop(); stack.push(ordered[i - 1], current);
    } else {
      let last = stack.pop();
      while (stack.length) {
        const turn = orient(current.id, last.id, stack[stack.length - 1].id);
        if (current.side === 0 ? turn >= 0 : turn <= 0) break;
        emit(current.id, last.id, stack[stack.length - 1].id); last = stack.pop();
      }
      stack.push(last, current);
    }
  }
  const last = ordered[ordered.length - 1];
  while (stack.length > 1) { const item = stack.pop(); emit(last.id, item.id, stack[stack.length - 1].id); }
  if (triangles.length + deferred.length !== count - 2) fail('Incomplete monotone triangulation');

  // Index edges so each saved boundary chain can be restored without scanning
  // the triangulation. Each original subdivision is visited exactly once.
  const edges = new Map();
  const add = (a, b, id) => { if (stats) stats.lookups++; const key = edgeKey(a, b); let ids = edges.get(key); if (!ids) edges.set(key, ids = new Set()); ids.add(id); if (ids.size > 2) fail('Nonmanifold triangulation'); };
  const remove = (a, b, id) => { if (stats) stats.lookups++; const key = edgeKey(a, b), ids = edges.get(key); if (!ids || !ids.delete(id)) fail('Mismatched triangulation edge'); if (!ids.size) edges.delete(key); };
  const addTriangle = (t, id) => { for (let i = 0; i < 3; i++) add(t[i], t[(i + 1) % 3], id); };
  for (let i = 0; i < triangles.length; i++) addTriangle(triangles[i], i);
  for (let i = deferred.length - 1; i >= 0; i--) {
    if (stats) stats.lookups++;
    const [a, middle, b] = deferred[i], owners = edges.get(edgeKey(a, b));
    if (!owners || owners.size !== 1) fail('Ambiguous horizontal monotone diagonal');
    const id = owners.values().next().value, t = triangles[id];
    let k = 0;
    while (k < 3 && (stats && stats.comparisons++, edgeKey(t[k], t[(k + 1) % 3]) !== edgeKey(a, b))) k++;
    if (k === 3) fail('Missing horizontal monotone diagonal');
    const from = t[k], to = t[(k + 1) % 3], opposite = t[(k + 2) % 3];
    for (let j = 0; j < 3; j++) remove(t[j], t[(j + 1) % 3], id);
    const first = [from, middle, opposite], second = [middle, to, opposite];
    if (orient(...first) <= 0 || orient(...second) <= 0) fail('Collapsed horizontal monotone diagonal');
    triangles[id] = first; addTriangle(first, id);
    triangles.push(second); addTriangle(second, triangles.length - 1);
  }
  const step = reversed ? -1 : 1;
  for (let i = 0; i < count; i++) {
    const a = polygon[i], b = polygon[(i + 1) % count];
    let p = (a + step + n) % n;
    if (p === b) continue;
    if (stats) stats.lookups++;
    const owners = edges.get(edgeKey(a, b));
    if (!owners || owners.size !== 1) fail('Missing monotone boundary edge');
    const id = owners.values().next().value, t = triangles[id];
    let k = 0; while (k < 3 && (stats && stats.comparisons++, !(t[k] === a && t[(k + 1) % 3] === b))) k++;
    if (k === 3) fail('Incorrect monotone boundary winding');
    const opposite = t[(k + 2) % 3];
    for (let j = 0; j < 3; j++) remove(t[j], t[(j + 1) % 3], id);
    let from = a, first = true;
    while (true) {
      const to = p, replacement = [from, to, opposite];
      if (orient(...replacement) <= 0) fail('Collapsed boundary subdivision');
      const slot = first ? id : triangles.length; first = false;
      triangles[slot] = replacement; addTriangle(replacement, slot);
      if (to === b) break;
      from = to; p = (p + step + n) % n;
    }
  }
  const boundary = new Set();
  for (let i = 0; i < n; i++) boundary.add(edgeKey(i, (i + 1) % n));
  for (const [key, owners] of edges) {
    if (stats) stats.lookups++;
    if (owners.size === 1) {
      if (!boundary.has(key)) fail('Triangulation has an unexpected boundary');
    } else {
      if (boundary.has(key)) fail('Triangulation covers a boundary edge twice');
      const [a, b] = key.split(',').map(Number), ids = [...owners];
      const direction = t => {
        for (let i = 0; i < 3; i++) { if (stats) stats.comparisons++; if (t[i] === a && t[(i + 1) % 3] === b) return 1; }
        return -1;
      };
      if (direction(triangles[ids[0]]) === direction(triangles[ids[1]])) fail('Overlapping monotone triangles');
    }
  }
  for (const key of boundary) { if (stats) stats.lookups++; if (edges.get(key)?.size !== 1) fail('Triangulation omits a boundary edge'); }
  return triangles.map(t => t.map(i => vertices[i]));
}
