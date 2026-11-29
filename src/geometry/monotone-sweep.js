import { orient2d } from 'robust-predicates';
import { GeometryError } from './errors.js';

const fail = message => { throw new GeometryError('PARTITION_FAILED', message, { stage: 'monotone-sweep' }); };

// The lexicographic order is the limit of a clockwise infinitesimal rotation:
// higher y first, and left to right for equal y. It gives horizontal edges a
// well-defined upper and lower endpoint without moving any input coordinate.
const above = (a, b) => a[1] > b[1] || (a[1] === b[1] && a[0] < b[0]);
const side = (a, b, c) => {
  const result = orient2d(a[0], a[1], b[0], b[1], c[0], c[1]);
  if (!Number.isFinite(result)) fail('Unrepresentable sweep orientation');
  return -Math.sign(result);
};

/**
 * Generate diagonals for y-monotone decomposition of a CCW simple polygon.
 * `points` contains [x,y] pairs. Optional `rings` contains index arrays:
 * CCW exterior rings and CW hole rings. Without it, the points themselves form
 * one exterior ring.
 *
 * The input must already be noded and sector-resolved. Intersecting, touching,
 * repeated or coincident vertices/edges and weakly-simple bridge walks are not
 * supported. This routine does not certify the simple-polygon precondition.
 * Horizontal edges and equal-height events use symbolic event ordering; no
 * coordinates are perturbed or snapped. Diagonals reference original indices.
 */
export function monotoneDiagonals({ points, rings, ledger, constructionTolerance, stats }) {
  if (!Array.isArray(points) || !ledger || typeof ledger.reserve !== 'function' || typeof ledger.release !== 'function' ||
      !Number.isFinite(constructionTolerance) || constructionTolerance <= 0) fail('Invalid sweep inputs');
  const n = points.length;
  if (n < 3 || n > 0x7fffffff) fail('Invalid polygon size');
  const reservation = Symbol('monotone-sweep');
  ledger.reserve(reservation, 65536 + n * 320);
  try {
    const boundaries = rings === undefined ? [Array.from({ length: n }, (_, i) => i)] : rings;
    if (!Array.isArray(boundaries) || !boundaries.length) fail('Missing polygon boundary');
    const previous = new Int32Array(n), next = new Int32Array(n), present = new Uint8Array(n);
    const events = [];
    for (let r = 0; r < boundaries.length; r++) {
      const ring = boundaries[r];
      if (!Array.isArray(ring) || ring.length < 3) fail('Invalid polygon ring');
      for (let j = 0; j < ring.length; j++) {
        const i = ring[j];
        if (!Number.isInteger(i) || i < 0 || i >= n || present[i]) fail('Repeated or invalid polygon index');
        const p = points[i];
        if (!Array.isArray(p) || p.length !== 2 || !Number.isFinite(p[0]) || !Number.isFinite(p[1])) fail('Nonfinite polygon point');
        present[i] = 1; events.push(i);
        previous[i] = ring[(j + ring.length - 1) % ring.length];
        next[i] = ring[(j + 1) % ring.length];
      }
      const origin = points[ring[0]];
      let area = 0, compensation = 0;
      for (let j = 1; j + 1 < ring.length; j++) {
        const a = points[ring[j]], b = points[ring[j + 1]];
        const term = (a[0] - origin[0]) * (b[1] - origin[1]) - (a[1] - origin[1]) * (b[0] - origin[0]);
        const corrected = term - compensation, sum = area + corrected;
        compensation = (sum - area) - corrected; area = sum;
      }
      if (!Number.isFinite(area) || area === 0) fail('Polygon ring has invalid area');
    }
    events.sort((i, j) => { if (stats) stats.comparisons++; return above(points[i], points[j]) ? -1 : above(points[j], points[i]) ? 1 : i - j; });
    for (let j = 1; j < events.length; j++) {
      if (stats) stats.comparisons++;
      const a = points[events[j - 1]], b = points[events[j]];
      if (a[0] === b[0] && a[1] === b[1]) fail('Coincident polygon vertices require sector resolution');
    }

    // AVL status nodes represent the downward-oriented active boundary edges.
    // A simple boundary cannot change their relative order between events.
    const nodes = new Array(n), helpers = new Int32Array(n); helpers.fill(-1);
    const types = new Uint8Array(n); // 1 start, 2 end, 3 split, 4 merge, 5 regular
    const height = node => node ? node.height : 0;
    let root = null;
    const update = node => { node.height = 1 + Math.max(height(node.left), height(node.right)); };
    const replace = (old, node) => {
      if (!old.parent) root = node;
      else if (old.parent.left === old) old.parent.left = node;
      else old.parent.right = node;
      if (node) node.parent = old.parent;
    };
    const rotateLeft = node => {
      const child = node.right; replace(node, child);
      node.right = child.left; if (node.right) node.right.parent = node;
      child.left = node; node.parent = child; update(node); update(child); return child;
    };
    const rotateRight = node => {
      const child = node.left; replace(node, child);
      node.left = child.right; if (node.left) node.left.parent = node;
      child.right = node; node.parent = child; update(node); update(child); return child;
    };
    const rebalance = start => {
      for (let node = start; node;) {
        update(node);
        if (height(node.left) - height(node.right) > 1) {
          if (height(node.left.right) > height(node.left.left)) rotateLeft(node.left);
          node = rotateRight(node);
        } else if (height(node.right) - height(node.left) > 1) {
          if (height(node.right.left) > height(node.right.right)) rotateRight(node.right);
          node = rotateLeft(node);
        }
        node = node.parent;
      }
    };
    const upper = edge => above(points[edge], points[next[edge]]) ? edge : next[edge];
    const lower = edge => upper(edge) === edge ? next[edge] : edge;
    // Compare a vertex with the intersection of a status edge and the event
    // sweep line. Positive means the vertex lies to the edge's right.
    const vertexSide = (edge, vertex) => { if (stats) { stats.lookups++; stats.comparisons++; } return side(points[upper(edge)], points[lower(edge)], points[vertex]); };
    const insert = (edge, vertex) => {
      if (nodes[edge]) fail('Duplicate active polygon edge');
      const node = { edge, left: null, right: null, parent: null, height: 1 };
      if (!root) root = node;
      else {
        let current = root;
        for (;;) {
          if (stats) stats.lookups++;
          let order = vertexSide(current.edge, vertex);
          if (!order) {
            // At a shared upper endpoint compare the outgoing rays just below it.
            if (upper(current.edge) !== vertex || upper(edge) !== vertex) fail('Ambiguous sweep edge contact');
            if (stats) stats.comparisons++;
            order = side(points[vertex], points[lower(current.edge)], points[lower(edge)]);
            if (!order) fail('Overlapping sweep edges');
          }
          const direction = order > 0 ? 'right' : 'left';
          if (!current[direction]) { current[direction] = node; node.parent = current; break; }
          current = current[direction];
        }
        rebalance(node.parent);
      }
      nodes[edge] = node;
    };
    const remove = edge => {
      let node = nodes[edge];
      if (!node) fail('Missing active polygon edge');
      nodes[edge] = null;
      if (node.left && node.right) {
        let successor = node.right; while (successor.left) { if (stats) stats.lookups++; successor = successor.left; }
        node.edge = successor.edge; nodes[node.edge] = node; node = successor;
      }
      const parent = node.parent;
      replace(node, node.left || node.right);
      rebalance(parent);
    };
    const leftOf = vertex => {
      let node = root, found = null;
      while (node) {
        if (stats) stats.lookups++;
        const order = vertexSide(node.edge, vertex);
        if (!order) fail('Vertex touches a nonincident sweep edge');
        if (order > 0) { found = node.edge; node = node.right; }
        else node = node.left;
      }
      if (found === null) fail('No left sweep edge for polygon vertex');
      return found;
    };
    const diagonals = [];
    const connect = (a, b) => {
      if (b < 0 || a === b || next[a] === b || previous[a] === b) fail('Invalid sweep helper diagonal');
      diagonals.push([a, b]);
    };
    const mergeHelper = (edge, vertex) => {
      const h = helpers[edge];
      if (h < 0) fail('Missing sweep helper');
      if (types[h] === 4) connect(vertex, h);
    };
    for (const v of events) {
      if (stats) stats.comparisons += 3;
      const p = previous[v], q = next[v], pBelow = above(points[v], points[p]), qBelow = above(points[v], points[q]);
      const turn = side(points[p], points[v], points[q]);
      let type;
      if (pBelow && qBelow) { if (!turn) fail('Degenerate polygon extremum'); type = turn > 0 ? 1 : 3; }
      else if (!pBelow && !qBelow) { if (!turn) fail('Degenerate polygon extremum'); type = turn > 0 ? 2 : 4; }
      else type = 5;
      types[v] = type;
      if (type === 1) { insert(v, v); helpers[v] = v; }
      else if (type === 2) { mergeHelper(p, v); remove(p); }
      else if (type === 3) {
        const edge = leftOf(v); connect(v, helpers[edge]); helpers[edge] = v;
        insert(v, v); helpers[v] = v;
      } else if (type === 4) {
        mergeHelper(p, v); remove(p);
        const edge = leftOf(v); mergeHelper(edge, v); helpers[edge] = v;
      } else if (qBelow) {
        mergeHelper(p, v); remove(p); insert(v, v); helpers[v] = v;
      } else {
        const edge = leftOf(v); mergeHelper(edge, v); helpers[edge] = v;
      }
    }
    if (root) fail('Unclosed polygon sweep status');
    return diagonals;
  } finally { ledger.release(reservation); }
}
