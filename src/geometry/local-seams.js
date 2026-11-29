import { GeometryError } from './errors.js';
import { nodeLocalSegments } from './local-seam-noding.js';
import { triangulateLocalRings } from './local-seam-caps.js';

const fail = message => { throw new GeometryError('PARTITION_FAILED', message, { stage: 'local-seams' }); };
const key = point => `${point[0] === 0 ? 0 : point[0]},${point[1] === 0 ? 0 : point[1]}`;
const edgeKey = (a, b) => { const ka = key(a), kb = key(b); return ka < kb ? `${ka}/${kb}` : `${kb}/${ka}`; };
const direction = (a, b) => key(a) < key(b) ? 1 : -1;
const angle = (a, b) => Math.atan2(b[1] - a[1], b[0] - a[0]);
export function validateLocalCap(segments, triangles, stats) {
    const boundary = new Map(), capEdges = new Map();
    for (const segment of segments) {
      const id = edgeKey(segment.from, segment.to);
      if (stats) stats.lookups++;
      if (boundary.has(id)) fail('Duplicate local seam boundary');
      boundary.set(id, direction(segment.from, segment.to));
    }
    for (const triangle of triangles) {
      if (!Array.isArray(triangle) || triangle.length !== 3) fail('Invalid local cap triangle');
      for (let i = 0; i < 3; i++) {
        const a = triangle[i], b = triangle[(i + 1) % 3], id = edgeKey(a, b);
        if (stats) stats.lookups++;
        const entry = capEdges.get(id) ?? { count: 0, direction: 0 };
        entry.count++; entry.direction += direction(a, b);
        if (entry.count > 2) fail('Nonmanifold local cap edge');
        capEdges.set(id, entry);
      }
    }
    let boundaryOrientation = 0;
    for (const [id, entry] of capEdges) {
      if (stats) stats.lookups++;
      if ((entry.count === 1) !== boundary.has(id) || entry.count === 2 && entry.direction !== 0) fail('Local cap boundary does not match source seam');
      if (entry.count === 1) {
        if (stats) stats.lookups++;
        const orientation = entry.direction * boundary.get(id);
        if (boundaryOrientation && orientation !== boundaryOrientation) fail('Local cap winding does not match source seam');
        boundaryOrientation = orientation;
      }
    }
    for (const id of boundary.keys()) { if (stats) stats.lookups++; if (capEdges.get(id)?.count !== 1) fail('Local cap omits a source seam edge'); }
}


/** Node directed sheet-local segments, pair each incident half-edge exactly once,
 * and triangulate the resulting oriented closed rings. */
export function stitchLocalSeams({ edges, ledger, constructionTolerance, tolerance, stats }) {
  if (!Array.isArray(edges) || !ledger || !(constructionTolerance > 0) || !(tolerance > 0)) fail('Invalid local seam inputs');
  if (stats) { stats.lookups ??= 0; stats.comparisons ??= 0; }
  if (!edges.length) return { rings: [], triangles: [] };
  const reservation = Symbol('local-seam-rings');
  try {
    const segments = nodeLocalSegments({ edges, ledger, constructionTolerance, stats });
    ledger.reserve(reservation, 65536 + segments.length * 512);
    const vertices = new Map(), links = new Array(segments.length), predecessor = new Int32Array(segments.length); predecessor.fill(-1);
    const vertex = point => {
      if (!Array.isArray(point) || point.length !== 2 || !point.every(Number.isFinite)) fail('A seam endpoint is nonfinite');
      const id = key(point); if (stats) stats.lookups++; let item = vertices.get(id);
      if (!item) { item = { point, incoming: [], outgoing: [] }; vertices.set(id, item); }
      return item;
    };
    for (let i = 0; i < segments.length; i++) {
      const { from, to } = segments[i], a = vertex(from), b = vertex(to);
      if (a === b) fail('A seam edge collapsed');
      a.outgoing.push(i); b.incoming.push(i);
    }
    for (const item of vertices.values()) {
      if (item.incoming.length !== item.outgoing.length || !item.incoming.length) fail('Open or unbalanced local seam');
      const outgoing = item.outgoing.map(id => ({ id, angle: angle(item.point, segments[id].to) })).sort((a, b) => { if (stats) stats.comparisons++; return a.angle - b.angle || a.id - b.id; });
      for (let i = 1; i < outgoing.length; i++) { if (stats) stats.comparisons++; if (outgoing[i].angle === outgoing[i-1].angle) fail('Ambiguous coincident outgoing seam edges'); }
      for (const id of item.incoming) {
        const a = angle(item.point, segments[id].from);
        let lo = 0, hi = outgoing.length;
        while (lo < hi) { const mid = (lo + hi) >>> 1; if (stats) { stats.lookups++; stats.comparisons++; } if (outgoing[mid].angle < a) lo = mid + 1; else hi = mid; }
        const next = outgoing[(lo + outgoing.length - 1) % outgoing.length].id;
        if (predecessor[next] !== -1) fail('Ambiguous local seam junction');
        predecessor[next] = id; links[id] = next;
      }
    }
    const visited = new Uint8Array(segments.length), rings = [];
    for (let start = 0; start < segments.length; start++) {
      if (visited[start]) continue;
      const ring = []; let current = start;
      do {
        if (current === undefined || visited[current]) fail('Mismatched seam successor');
        visited[current] = 1; ring.push(segments[current].from); current = links[current];
      } while (current !== start);
      if (ring.length < 3) fail('Seam ring has fewer than three edges');
      rings.push(ring);
    }
    const triangles = triangulateLocalRings({ rings, ledger, constructionTolerance, tolerance, stats });
    validateLocalCap(segments, triangles, stats);
    return { rings, triangles };
  } finally { ledger.release(reservation); }
}
