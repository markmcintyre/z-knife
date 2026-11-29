import { orient2d } from 'robust-predicates';
import { GeometryError } from './errors.js';
import { ResourceLedger } from './resources.js';

const fail = (message, details = {}) => { throw new GeometryError('PARTITION_FAILED', message, { stage: 'local-seam-noding', ...details }); };
const sign = x => x < 0 ? -1 : x > 0 ? 1 : 0;
const orderPoint = (a, b) => a.x - b.x || a.y - b.y;

// An AVL tree with stable node handles. The ordering is changed only at an
// event, after all segments incident to that event have been removed.
class Status {
  constructor(compare, stats) { this.root = null; this.compare = compare; this.stats = stats; }
  height(n) { return n ? n.height : 0; }
  update(n) { n.height = 1 + Math.max(this.height(n.left), this.height(n.right)); }
  rotate(n, left) {
    const p = n.parent, r = left ? n.right : n.left, middle = left ? r.left : r.right;
    if (p) { if (p.left === n) p.left = r; else p.right = r; } else this.root = r;
    r.parent = p; n.parent = r;
    if (left) { r.left = n; n.right = middle; } else { r.right = n; n.left = middle; }
    if (middle) middle.parent = n;
    this.update(n); this.update(r); return r;
  }
  balance(n) {
    while (n) {
      this.update(n);
      const d = this.height(n.left) - this.height(n.right);
      if (d > 1) {
        if (this.height(n.left.left) < this.height(n.left.right)) this.rotate(n.left, true);
        n = this.rotate(n, false);
      } else if (d < -1) {
        if (this.height(n.right.right) < this.height(n.right.left)) this.rotate(n.right, false);
        n = this.rotate(n, true);
      }
      n = n.parent;
    }
  }
  insert(segment) {
    const n = { segment, left: null, right: null, parent: null, height: 1 };
    segment.node = n;
    if (!this.root) { this.root = n; return n; }
    let p = this.root;
    for (;;) {
      if (this.stats) { this.stats.lookups++; this.stats.comparisons++; }
      const side = this.compare(segment, p.segment) < 0 ? 'left' : 'right';
      if (!p[side]) { p[side] = n; n.parent = p; this.balance(p); return n; }
      p = p[side];
    }
  }
  remove(n) {
    const removed = n.segment;
    if (n.left && n.right) {
      let successor = n.right;
      while (successor.left) { if (this.stats) this.stats.lookups++; successor = successor.left; }
      n.segment = successor.segment;
      n.segment.node = n;
      n = successor;
    }
    const child = n.left || n.right, p = n.parent;
    if (child) child.parent = p;
    if (!p) this.root = child; else if (p.left === n) p.left = child; else p.right = child;
    removed.node = null;
    this.balance(p);
  }
  next(n) {
    if (n.right) { n = n.right; while (n.left) { if (this.stats) this.stats.lookups++; n = n.left; } return n; }
    while (n.parent && n.parent.right === n) { if (this.stats) this.stats.lookups++; n = n.parent; }
    return n.parent;
  }
  previous(n) {
    if (n.left) { n = n.left; while (n.right) { if (this.stats) this.stats.lookups++; n = n.right; } return n; }
    while (n.parent && n.parent.left === n) { if (this.stats) this.stats.lookups++; n = n.parent; }
    return n.parent;
  }
  lowerBound(y, at) {
    let n = this.root, result = null;
    while (n) {
      if (this.stats) { this.stats.lookups++; this.stats.comparisons++; }
      if (at(n.segment) >= y) { result = n; n = n.left; } else n = n.right;
    }
    return result;
  }
}

class EventHeap {
  constructor(stats) { this.items = []; this.stats = stats; }
  push(e) {
    const a = this.items; let i = a.length; a.push(e);
    while (i) { const p = (i - 1) >> 1; if (this.stats) { this.stats.lookups++; this.stats.comparisons++; } if (orderPoint(a[p], e) <= 0) break; a[i] = a[p]; i = p; }
    a[i] = e;
  }
  pop() {
    const a = this.items, first = a[0], last = a.pop();
    if (a.length) {
      let i = 0;
      while (2 * i + 1 < a.length) {
        let c = 2 * i + 1;
        if (c + 1 < a.length) { if (this.stats) { this.stats.lookups += 2; this.stats.comparisons++; } if (orderPoint(a[c + 1], a[c]) < 0) c++; }
        if (this.stats) { this.stats.lookups++; this.stats.comparisons++; }
        if (orderPoint(last, a[c]) <= 0) break; a[i] = a[c]; i = c;
      }
      a[i] = last;
    }
    return first;
  }
}

/** Node directed float64 UV segments. Unambiguous nearby points share a
 * deterministic representative; supplied coordinates are never rounded.
 * The returned fragments retain direction and all original edge properties.
 */
export function nodeLocalSegments({ edges, ledger = new ResourceLedger(), constructionTolerance, stats }) {
  if (!Array.isArray(edges) || !Number.isFinite(constructionTolerance) || constructionTolerance <= 0) fail('Invalid seam segments or construction tolerance');
  if (stats) { stats.lookups ??= 0; stats.comparisons ??= 0; }
  const reservation = Symbol('local-seam-noding');
  let capacity = 0, used = 0;
  function account(n = 1) {
    used += n;
    if (used <= capacity) return;
    capacity = Math.max(64, capacity * 2, used);
    const bytes = 65536 + capacity * 768;
    if (!Number.isSafeInteger(bytes)) throw new GeometryError('RESOURCE_LIMIT', 'Seam noding exceeds addressable memory');
    ledger.reserve(reservation, bytes);
  }
  try {
    account(edges.length * 8);
    if (!edges.length) return [];
    let minU = Infinity, minV = Infinity, maxU = -Infinity, maxV = -Infinity;
    const raw = [];
    for (let i = 0; i < edges.length; i++) {
      const edge = edges[i];
      for (const point of [edge?.from, edge?.to]) {
        if (!Array.isArray(point) || point.length !== 2 || !point.every(Number.isFinite)) fail('Invalid seam endpoint');
        minU = Math.min(minU, point[0]); maxU = Math.max(maxU, point[0]);
        minV = Math.min(minV, point[1]); maxV = Math.max(maxV, point[1]);
        raw.push({ u: point[0] || 0, v: point[1] || 0, edge: i });
      }
    }
    const scale = Math.max(maxU - minU, maxV - minV);
    if (!Number.isFinite(scale) || !(scale > 0)) fail('Degenerate or unrepresentable seam extent');
    const tolerance = constructionTolerance / scale;
    if (!(tolerance > 0) || !Number.isFinite(tolerance) || 1 / tolerance > Number.MAX_SAFE_INTEGER / 8) fail('Seam tolerance cannot be indexed reliably');
    for (const p of raw) { p.u0 = (p.u - minU) / scale; p.v0 = (p.v - minV) / scale; }
    let shear = null;
    const heap = new EventHeap(stats), grid = new Map(), segments = [];
    let current = null;
    const cell = p => [Math.floor(p.u0 / tolerance), Math.floor(p.v0 / tolerance)];
    const key = (x, y) => `${x},${y}`;
    function root(p) {
      let r = p;
      while (r.parent !== r) { if (stats) stats.lookups++; r = r.parent; }
      while (p.parent !== p) { if (stats) stats.lookups++; const next = p.parent; p.parent = r; p = next; }
      return r;
    }
    function representative(p, requireFuture = false) {
      const [cx, cy] = cell(p); let match = null;
      if (!Number.isSafeInteger(cx) || !Number.isSafeInteger(cy)) fail('Seam grid index is not representable');
      for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) {
        if (stats) stats.lookups++;
        const bucket = grid.get(key(cx + dx, cy + dy));
        if (!bucket) continue;
        for (const q of bucket) if ((stats && stats.comparisons++, Math.hypot(p.u0 - q.u0, p.v0 - q.v0) <= tolerance)) {
          const r = root(q);
          if (match && match !== r) fail('Ambiguous seam endpoint cluster');
          match = r;
        }
      }
      if (match) { p.parent = match; return root(p); }
      if (requireFuture && orderPoint({ x: p.u0 + shear * p.v0, y: p.v0 }, current) <= 0) return null;
      account();
      const event = { ...p, x: p.u0 + shear * p.v0, y: p.v0, starts: [], ends: [], crossings: new Set(), done: false };
      event.parent = event;
      if (stats) stats.lookups++;
      const id = key(cx, cy), bucket = grid.get(id);
      if (bucket) { if (bucket.length >= 4) fail('Crowded seam representative bucket'); bucket.push(event); }
      else grid.set(id, [event]);
      if (shear !== null) heap.push(event);
      return event;
    }
    // Sorting makes the chosen input representative independent of input order.
    raw.sort((a, b) => { if (stats) stats.comparisons++; return a.u - b.u || a.v - b.v || a.edge - b.edge; });
    for (const p of raw) p.rep = representative(p);
    const endpointMap = new Map();
    for (const p of raw) endpointMap.set(`${p.u},${p.v}`, p.rep);
    // Select a shear outside every segment's numerically vertical interval.
    // Sorting these intervals bounds direction selection by O(S log S).
    const forbidden = [];
    for (const edge of edges) {
      if (stats) stats.lookups += 2;
      const a = endpointMap.get(`${edge.from[0] || 0},${edge.from[1] || 0}`);
      const b = endpointMap.get(`${edge.to[0] || 0},${edge.to[1] || 0}`);
      if (a === b) fail('Degenerate seam segment');
      const dx = b.u0 - a.u0, dy = b.v0 - a.v0;
      if (!dy) {
        if (Math.abs(dx) <= 128 * Number.EPSILON) fail('Numerically unresolved seam segment');
        continue;
      }
      const center = -dx / dy, radius = 128 * Number.EPSILON / Math.abs(dy);
      const lo = Math.max(-1, center - radius), hi = Math.min(1, center + radius);
      if (lo <= hi) forbidden.push([lo, hi]);
    }
    forbidden.sort((a, b) => { if (stats) stats.comparisons++; return a[0] - b[0] || a[1] - b[1]; });
    let end = -1, bestLo = -1, bestHi = -1;
    for (const [lo, hi] of forbidden) {
      if (lo > end && lo - end > bestHi - bestLo) { bestLo = end; bestHi = lo; }
      end = Math.max(end, hi);
    }
    if (1 - end > bestHi - bestLo) { bestLo = end; bestHi = 1; }
    if (!(bestHi > bestLo)) fail('No numerically stable seam sweep direction');
    shear = bestLo / 2 + bestHi / 2;
    for (const bucket of grid.values()) for (const event of bucket) {
      event.x = event.u0 + shear * event.v0;
      heap.push(event);
    }
    for (let i = 0; i < edges.length; i++) {
      if (stats) stats.lookups += 2;
      const edge = edges[i], from = endpointMap.get(`${edge.from[0] || 0},${edge.from[1] || 0}`), to = endpointMap.get(`${edge.to[0] || 0},${edge.to[1] || 0}`);
      if (from === to) fail('Degenerate seam segment');
      const forward = orderPoint(from, to) < 0, left = forward ? from : to, right = forward ? to : from;
      if (right.x - left.x <= 64 * Number.EPSILON) fail('Snapped seam has an unstable sweep direction');
      const segment = { id: i, edge, from, to, left, right, slope: (right.y - left.y) / (right.x - left.x), cuts: [from, to], node: null };
      segments.push(segment); left.starts.push(segment); right.ends.push(segment);
    }
    const at = s => s.left.y + (current.x - s.left.x) * s.slope;
    const status = new Status((a, b) => {
      const ay = at(a), by = at(b), epsilon = tolerance * (1 + Math.abs(shear)) + 512 * Number.EPSILON;
      if (Math.abs(ay - current.y) <= epsilon && Math.abs(by - current.y) <= epsilon) {
        return a.slope - b.slope || a.id - b.id;
      }
      return ay - by || a.slope - b.slope || a.id - b.id;
    }, stats);
    const orientation = (a, b, c) => {
      const left = (a.u0 - c.u0) * (b.v0 - c.v0), right = (a.v0 - c.v0) * (b.u0 - c.u0), determinant = left - right;
      if (Math.abs(determinant) > 3.3306690738754716e-16 * (Math.abs(left) + Math.abs(right))) return -sign(determinant);
      return sign(orient2d(a.u0, a.v0, b.u0, b.v0, c.u0, c.v0));
    };
    function schedule(a, b) {
      if (!a || !b || a === b) return;
      if (stats) stats.comparisons++;
      const a0 = a.from, a1 = a.to, b0 = b.from, b1 = b.to;
      const o1 = orientation(a0, a1, b0), o2 = orientation(a0, a1, b1), o3 = orientation(b0, b1, a0), o4 = orientation(b0, b1, a1);
      if (!o1 || !o2 || !o3 || !o4 || o1 === o2 || o3 === o4) return;
      // The cross product of the direction vectors can lose all significant
      // bits for nearly parallel segments. The adaptive oriented areas retain
      // their signs and relative magnitudes, giving barycentric weights on a.
      const area0 = Math.abs(orient2d(b0.u0, b0.v0, b1.u0, b1.v0, a0.u0, a0.v0));
      const area1 = Math.abs(orient2d(b0.u0, b0.v0, b1.u0, b1.v0, a1.u0, a1.v0));
      const sum = area0 + area1;
      if (!(sum > 0) || !Number.isFinite(sum)) fail('Unrepresentable seam intersection');
      // Interpolate from the nearer endpoint so a weight rounded to one does
      // not unnecessarily erase the distance from the other endpoint.
      const nearStart = area0 <= area1, weight = (nearStart ? area0 : area1) / sum;
      const start = nearStart ? a0 : a1, end = nearStart ? a1 : a0;
      const u0 = start.u0 + weight * (end.u0 - start.u0), v0 = start.v0 + weight * (end.v0 - start.v0);
      const u = start.u + weight * (end.u - start.u), v = start.v + weight * (end.v - start.v);
      if (![u, v, u0, v0].every(Number.isFinite)) fail('Unrepresentable seam intersection');
      const p = representative({ u: u || 0, v: v || 0, u0, v0 }, true);
      if (!p || p.done || orderPoint(p, current) <= 0) return;
      account(2); p.crossings.add(a); p.crossings.add(b);
    }
    while (heap.items.length) {
      current = heap.pop();
      if (current.done) continue;
      const incident = new Set([...current.starts, ...current.ends, ...current.crossings]);
      const epsilon = tolerance * (1 + Math.abs(shear)) + 512 * Number.EPSILON;
      let n = status.lowerBound(current.y - epsilon, at), unrelated = 0, matched = 0, first = null, last = null, gap = false;
      while (n && (stats && (stats.lookups++, stats.comparisons++), at(n.segment) <= current.y + epsilon)) {
        const next = status.next(n), s = n.segment;
        const dx = s.to.u0 - s.from.u0, dy = s.to.v0 - s.from.v0;
        const length = Math.hypot(dx, dy);
        const distance = Math.abs(dx * (current.v0 - s.from.v0) - dy * (current.u0 - s.from.u0)) / length;
        const parameter = ((current.u0 - s.from.u0) * dx + (current.v0 - s.from.v0) * dy) / (length * length);
        if (stats) stats.comparisons++;
        if (distance <= tolerance + 512 * Number.EPSILON && parameter >= -epsilon && parameter <= 1 + epsilon) {
          if (stats) stats.lookups++;
          if (!incident.has(s) && orientation(s.from, s.to, current) && distance > 512 * Number.EPSILON) fail('Ambiguous near-contact between seam segments');
          if (gap) fail('Ambiguous seam status ordering');
          incident.add(s); matched++; if (!first) first = n; last = n;
        } else { if (first) gap = true; if (++unrelated > 16) fail('Crowded ambiguous seam status'); }
        n = next;
      }
      account(incident.size);
      const active = [...incident].filter(s => s.node);
      if (active.length !== matched) fail('Unresolved seam event incidence');
      const below = first ? status.previous(first)?.segment : null;
      const above = last ? status.next(last)?.segment : null;
      for (const s of active) status.remove(s.node);
      for (const s of incident) {
        if (current !== s.from && current !== s.to) s.cuts.push(current);
      }
      const outgoing = [...incident].filter(s => s.right !== current && orderPoint(s.right, current) > 0);
      outgoing.sort((a, b) => { if (stats) stats.comparisons++; return a.slope - b.slope || a.id - b.id; });
      for (const s of outgoing) status.insert(s);
      if (outgoing.length) {
        for (const s of outgoing) {
          const prev = status.previous(s.node), next = status.next(s.node);
          if (prev) schedule(prev.segment, s);
          if (next) schedule(s, next.segment);
        }
      } else schedule(below, above);
      current.done = true;
    }
    const result = [];
    for (const s of segments) {
      const forward = orderPoint(s.from, s.to) < 0;
      s.cuts.sort((a, b) => { if (stats) stats.comparisons++; return forward ? orderPoint(a, b) : orderPoint(b, a); });
      let previous = null;
      for (const p of s.cuts) {
        if (p === previous) continue;
        if (previous) {
          account();
          result.push({ ...s.edge, from: [previous.u, previous.v], to: [p.u, p.v] });
        }
        previous = p;
      }
    }
    return result;
  } finally { ledger.release(reservation); }
}
