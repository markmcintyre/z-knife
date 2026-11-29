import { orient2d } from 'robust-predicates';
import { GeometryError } from './errors.js';
import { ResourceLedger } from './resources.js';
import { nodeLocalSegments } from './local-seam-noding.js';

const fail = message => { throw new GeometryError('PARTITION_FAILED', message, { stage: 'float-cut-arrangement' }); };

// Clip buffer edges too: unlike the knife centerlines, their offsets may lie
// partly or entirely outside the model envelope.
function clipSegment(from, to, min, max) {
  let lo = 0, hi = 1;
  const delta = [to[0] - from[0], to[1] - from[1]];
  if (!delta.every(Number.isFinite)) fail('Unrepresentable segment extent');
  for (let axis = 0; axis < 2; axis++) {
    const d = delta[axis];
    if (!d) {
      if (from[axis] < min[axis] || from[axis] > max[axis]) return null;
      continue;
    }
    let a = (min[axis] - from[axis]) / d, b = (max[axis] - from[axis]) / d;
    if (a > b) [a, b] = [b, a];
    lo = Math.max(lo, a); hi = Math.min(hi, b);
    if (lo >= hi) return null;
  }
  const at = t => t === 0 ? from.slice() : t === 1 ? to.slice() : [
    Math.max(min[0], Math.min(max[0], from[0] + t * delta[0])),
    Math.max(min[1], Math.min(max[1], from[1] + t * delta[1])),
  ];
  return [at(lo), at(hi)];
}

// For each disconnected component, find the face immediately to the left of
// its leftmost vertex. The sweep handles all queries together, without a
// component-by-edge containment scan. A shear avoids horizontal sweep edges.
function containingCycles(points, edges, halfedges, components, cycles, scale, origin) {
  const forbidden = [];
  for (const edge of edges) {
    const a = points[edge.a], b = points[edge.b];
    const dx = (b[0] - a[0]) / scale, dy = (b[1] - a[1]) / scale;
    if (!dx) {
      if (Math.abs(dy) <= 128 * Number.EPSILON) fail('Unstable containment sweep edge');
      continue;
    }
    const center = -dy / dx, radius = 128 * Number.EPSILON / Math.abs(dx);
    const lo = Math.max(-1, center - radius), hi = Math.min(1, center + radius);
    if (lo <= hi) forbidden.push([lo, hi]);
  }
  forbidden.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  let end = -1, bestLo = -1, bestHi = -1;
  for (const [lo, hi] of forbidden) {
    if (lo > end && lo - end > bestHi - bestLo) { bestLo = end; bestHi = lo; }
    end = Math.max(end, hi);
  }
  if (1 - end > bestHi - bestLo) { bestLo = end; bestHi = 1; }
  if (!(bestHi > bestLo)) fail('No stable containment sweep direction');
  const shear = (bestLo + bestHi) / 2;
  const xy = points.map(p => {
    const x = (p[0] - origin[0]) / scale, y = (p[1] - origin[1]) / scale;
    return [x, y + shear * x];
  });
  const events = [];
  for (let i = 0; i < edges.length; i++) {
    const edge = edges[i], a = xy[edge.a], b = xy[edge.b];
    if (a[1] === b[1]) fail('Unstable containment sweep edge');
    const up = a[1] < b[1], low = up ? a : b, high = up ? b : a;
    const item = { id: i, low, high, slope: (high[0] - low[0]) / (high[1] - low[1]), up, node: null };
    events.push({ y: low[1], type: 1, item }, { y: high[1], type: 0, item });
  }
  for (const component of components) events.push({ y: xy[component.left][1], x: xy[component.left][0], type: 2, component });
  events.sort((a, b) => a.y - b.y || a.type - b.type || (a.x ?? 0) - (b.x ?? 0) || (a.item?.id ?? 0) - (b.item?.id ?? 0));
  let root = null, y = 0;
  const height = n => n ? n.height : 0;
  const update = n => { n.height = 1 + Math.max(height(n.left), height(n.right)); };
  function rotate(n, left) {
    const p = n.parent, c = left ? n.right : n.left, middle = left ? c.left : c.right;
    if (!p) root = c; else if (p.left === n) p.left = c; else p.right = c;
    c.parent = p; n.parent = c;
    if (left) { c.left = n; n.right = middle; } else { c.right = n; n.left = middle; }
    if (middle) middle.parent = n;
    update(n); update(c); return c;
  }
  function balance(n) {
    while (n) {
      update(n); const d = height(n.left) - height(n.right);
      if (d > 1) { if (height(n.left.left) < height(n.left.right)) rotate(n.left, true); n = rotate(n, false); }
      else if (d < -1) { if (height(n.right.right) < height(n.right.left)) rotate(n.right, false); n = rotate(n, true); }
      n = n.parent;
    }
  }
  const at = e => e.low[0] + (y - e.low[1]) * e.slope;
  function insert(item) {
    const n = { item, left: null, right: null, parent: null, height: 1 }; item.node = n;
    if (!root) { root = n; return; }
    let p = root;
    for (;;) {
      const order = at(item) - at(p.item) || item.slope - p.item.slope || item.id - p.item.id;
      const side = order < 0 ? 'left' : 'right';
      if (!p[side]) { p[side] = n; n.parent = p; balance(p); return; }
      p = p[side];
    }
  }
  function remove(n) {
    const old = n.item;
    if (n.left && n.right) { let successor = n.right; while (successor.left) successor = successor.left; n.item = successor.item; n.item.node = n; n = successor; }
    const child = n.left || n.right, p = n.parent;
    if (child) child.parent = p;
    if (!p) root = child; else if (p.left === n) p.left = child; else p.right = child;
    old.node = null; balance(p);
  }
  for (const event of events) {
    y = event.y;
    if (event.type === 0) { if (!event.item.node) fail('Containment sweep lost an edge'); remove(event.item.node); }
    else if (event.type === 1) insert(event.item);
    else {
      let n = root, best = null;
      while (n) {
        if (at(n.item) < event.x) { best = n.item; n = n.right; } else n = n.left;
      }
      if (best) {
        // Right of an upward edge is its right face; the reverse applies to a
        // downward edge. Cycle indices correspond to directed halfedges.
        const h = best.id * 2 + (best.up ? 1 : 0);
        event.component.containerCycle = halfedges[h].cycle;
        if (cycles[event.component.containerCycle].component === event.component.id) fail('Ambiguous component containment');
      }
    }
  }
}

/** Build the noded finite XY arrangement and its bounded planar cells. */
export function buildFloatArrangement({ bounds, segments, ledger = new ResourceLedger(), constructionTolerance, classifyRemoved = () => false }) {
  const min = bounds?.min, max = bounds?.max;
  if (!Array.isArray(min) || !Array.isArray(max) || min.length < 2 || max.length < 2 ||
      ![min[0], min[1], max[0], max[1], constructionTolerance].every(Number.isFinite) ||
      !(max[0] > min[0]) || !(max[1] > min[1]) || !(constructionTolerance > 0) ||
      !Array.isArray(segments) || typeof classifyRemoved !== 'function') fail('Invalid arrangement input');
  const scale = Math.max(max[0] - min[0], max[1] - min[1]);
  if (!Number.isFinite(scale)) fail('Unrepresentable arrangement bounds');
  const reservation = Symbol('float-cut-arrangement');
  let capacity = 0;
  function account(count) {
    if (count <= capacity) return;
    capacity = Math.max(64, capacity * 2, count);
    const bytes = 65536 + capacity * 1024;
    if (!Number.isSafeInteger(bytes)) throw new GeometryError('RESOURCE_LIMIT', 'Arrangement exceeds addressable memory');
    ledger.reserve(reservation, bytes);
  }
  try {
    account(segments.length + 4);
    const input = [];
    for (const segment of segments) {
      if (![segment?.from, segment?.to].every(p => Array.isArray(p) && p.length === 2 && p.every(Number.isFinite))) fail('Invalid arrangement segment');
      const clipped = clipSegment(segment.from, segment.to, min, max);
      if (clipped) input.push({ ...segment, from: clipped[0], to: clipped[1] });
    }
    const corners = [[min[0], min[1]], [max[0], min[1]], [max[0], max[1]], [min[0], max[1]]];
    for (let i = 0; i < 4; i++) input.push({ from: corners[i], to: corners[(i + 1) % 4], bounds: true, pathIds: [] });
    const fragments = nodeLocalSegments({ edges: input, ledger, constructionTolerance });
    account(input.length + fragments.length * 4);
    const points = [], pointIndex = new Map(), edges = [], edgeIndex = new Map();
    function pointId(p) {
      const x = p[0] || 0, y = p[1] || 0, key = `${x},${y}`;
      let id = pointIndex.get(key);
      if (id === undefined) { id = points.length; points.push([x, y]); pointIndex.set(key, id); }
      return id;
    }
    let provenanceCount = 0;
    for (const fragment of fragments) {
      const a = pointId(fragment.from), b = pointId(fragment.to);
      if (a === b) fail('Collapsed noded arrangement edge');
      const key = a < b ? `${a}:${b}` : `${b}:${a}`;
      let edge = edgeIndex.get(key);
      if (!edge) { edge = { a, b, knife: false, buffer: false, bounds: false, pathIds: [] }; edges.push(edge); edgeIndex.set(key, edge); }
      edge.knife ||= !!fragment.knife; edge.buffer ||= !!fragment.buffer; edge.bounds ||= !!fragment.bounds;
      if (fragment.pathIds != null && !Array.isArray(fragment.pathIds)) fail('Invalid arrangement path provenance');
      provenanceCount += fragment.pathIds?.length || 0;
      account(input.length + fragments.length * 4 + provenanceCount);
      for (const id of fragment.pathIds || []) edge.pathIds.push(id);
    }
    for (const edge of edges) edge.pathIds = [...new Set(edge.pathIds)];
    const parent = points.map((_, i) => i);
    function root(i) { while (parent[i] !== i) { parent[i] = parent[parent[i]]; i = parent[i]; } return i; }
    for (const edge of edges) { const a = root(edge.a), b = root(edge.b); if (a !== b) parent[b] = a; }
    const components = [], componentMap = new Map();
    for (let i = 0; i < points.length; i++) {
      const r = root(i); let component = componentMap.get(r);
      if (!component) { component = { id: components.length, left: i, exterior: -1, containerCycle: -1 }; components.push(component); componentMap.set(r, component); }
      const p = points[i], q = points[component.left];
      if (p[0] < q[0] || p[0] === q[0] && p[1] < q[1]) component.left = i;
    }
    const outgoing = points.map(() => []), halfedges = [];
    for (let i = 0; i < edges.length; i++) {
      const { a, b } = edges[i];
      halfedges.push({ from: a, to: b, edge: i, cycle: -1 }, { from: b, to: a, edge: i, cycle: -1 });
      outgoing[a].push(i * 2); outgoing[b].push(i * 2 + 1);
    }
    const position = new Int32Array(halfedges.length);
    for (let v = 0; v < outgoing.length; v++) {
      const p = points[v], list = outgoing[v];
      list.sort((a, b) => {
        const x = points[halfedges[a].to], z = points[halfedges[b].to];
        const ax = (x[0] - p[0]) / scale, ay = (x[1] - p[1]) / scale;
        const bx = (z[0] - p[0]) / scale, by = (z[1] - p[1]) / scale;
        const ah = ay > 0 || ay === 0 && ax >= 0 ? 0 : 1;
        const bh = by > 0 || by === 0 && bx >= 0 ? 0 : 1;
        if (ah !== bh) return ah - bh;
        const left = ax * by, right = ay * bx, det = left - right;
        const cross = Math.abs(det) > (Math.abs(left) + Math.abs(right)) * 8 * Number.EPSILON
          ? det : -orient2d(0, 0, ax, ay, bx, by);
        if (!cross && a !== b) fail('Overlapping outgoing arrangement edges were not noded');
        return cross > 0 ? -1 : cross < 0 ? 1 : 0;
      });
      list.forEach((h, i) => { position[h] = i; });
    }
    const cycles = [];
    for (let start = 0; start < halfedges.length; start++) {
      if (halfedges[start].cycle !== -1) continue;
      const id = cycles.length, walk = []; let h = start, area = 0;
      const origin = points[halfedges[start].from];
      do {
        const he = halfedges[h];
        if (he.cycle !== -1) fail('Inconsistent arrangement face walk');
        he.cycle = id; walk.push(h);
        const p = points[he.from], q = points[he.to];
        area += ((p[0] - origin[0]) / scale) * ((q[1] - origin[1]) / scale) - ((p[1] - origin[1]) / scale) * ((q[0] - origin[0]) / scale);
        const list = outgoing[he.to], reverse = h ^ 1;
        h = list[(position[reverse] + list.length - 1) % list.length];
      } while (h !== start);
      if (!Number.isFinite(area)) fail('Unrepresentable arrangement face area');
      cycles.push({ walk, area, component: componentMap.get(root(halfedges[start].from)).id, region: -1 });
    }
    const regions = [];
    for (let i = 0; i < cycles.length; i++) {
      const cycle = cycles[i], component = components[cycle.component];
      if (cycle.area > 0) {
        cycle.region = regions.length;
        regions.push({ id: regions.length, retained: true, removed: false, rings: [], boundarySegments: [] });
      } else {
        if (component.exterior !== -1) fail('Unresolved degenerate arrangement face');
        component.exterior = i;
      }
    }
    for (const component of components) if (component.exterior === -1) fail('Missing exterior arrangement face');
    containingCycles(points, edges, halfedges, components, cycles, scale, min);
    // Component containment always moves strictly left, so this ordering makes
    // the containing face available before any nested exterior is assigned.
    const ordered = components.slice().sort((a, b) => points[a.left][0] - points[b.left][0] || points[a.left][1] - points[b.left][1] || a.id - b.id);
    for (const component of ordered) {
      const exterior = cycles[component.exterior];
      if (component.containerCycle !== -1) exterior.region = cycles[component.containerCycle].region;
    }
    for (const cycle of cycles) {
      if (cycle.region < 0) continue;
      const region = regions[cycle.region];
      region.rings.push(cycle.walk.map(h => halfedges[h].from));
      for (const h of cycle.walk) { const he = halfedges[h]; region.boundarySegments.push({ edge: he.edge, from: he.from, to: he.to }); }
    }
    for (const cycle of cycles) {
      if (!(cycle.area > 0)) continue;
      const he = halfedges[cycle.walk[0]], a = points[he.from], b = points[he.to];
      const dx = (b[0] - a[0]) / scale, dy = (b[1] - a[1]) / scale, length = Math.hypot(dx, dy);
      const offset = Math.min(constructionTolerance / scale / 8, length / 8);
      const sample = [a[0] + (b[0] - a[0]) / 2 - dy / length * offset * scale, a[1] + (b[1] - a[1]) / 2 + dx / length * offset * scale];
      if (!sample.every(Number.isFinite)) fail('Unrepresentable face sample');
      const removed = !!classifyRemoved(sample);
      regions[cycle.region].removed = removed; regions[cycle.region].retained = !removed;
    }
    const boundary = new Set();
    for (let i = 0; i < edges.length; i++) {
      const l = cycles[halfedges[2 * i].cycle].region, r = cycles[halfedges[2 * i + 1].cycle].region;
      const left = l >= 0 && regions[l].removed, right = r >= 0 && regions[r].removed;
      if (left !== right) boundary.add(2 * i + (left ? 0 : 1));
    }
    // Precompute successors in one pass per vertex, including high-valence
    // junctions where repeated clockwise searches would be quadratic.
    const successor = new Int32Array(halfedges.length);
    successor.fill(-1);
    for (const list of outgoing) {
      let previous = -1;
      for (const h of list) if (boundary.has(h)) previous = h;
      for (const h of list) {
        if (boundary.has(h ^ 1)) successor[h ^ 1] = previous;
        if (boundary.has(h)) previous = h;
      }
    }
    const bufferContours = [];
    while (boundary.size) {
      const start = boundary.values().next().value, contour = []; let h = start;
      do {
        if (!boundary.delete(h)) fail('Unresolved clearance contour junction');
        const he = halfedges[h]; contour.push(points[he.from].slice());
        const next = successor[h];
        if (next < 0) fail('Open clearance contour');
        h = next;
      } while (h !== start);
      bufferContours.push(contour);
    }
    return { graph: { points, edges }, regions, bufferContours };
  } finally { ledger.release(reservation); }
}
