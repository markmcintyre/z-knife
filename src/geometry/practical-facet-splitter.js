import cdt2d from 'cdt2d';
import { orient2d } from 'robust-predicates';
import { projectionAxis, project, normal } from './intersections.js';
import { GeometryError } from './errors.js';
import { ResourceLedger } from './resources.js';

const fail = (code, message, details = {}) => { throw new GeometryError(code, message, { stage: 'practical-facet-splitter', ...details }); };
const cross = (a, b) => a[0] * b[1] - a[1] * b[0];
const minus = (a, b) => [a[0] - b[0], a[1] - b[1]];
const interpolate = (a, b, t) => a.map((v, i) => v + (b[i] - v) * t);
const pointKey = p => p.map(v => v === 0 ? 0 : v).join(',');
const pairKey = (a, b) => a < b ? `${a}/${b}` : `${b}/${a}`;
const floatUlp = v => v === 0 ? 2 ** -149 : Math.max(2 ** (Math.floor(Math.log2(Math.abs(v))) - 23), 2 ** -149);
const nearSheet = (point, a, b, tolerance) => {
  const dx = b[0] - a[0], dy = b[1] - a[1];
  return Math.abs((point[0] - a[0]) * dy - (point[1] - a[1]) * dx) <=
    tolerance * Math.hypot(dx, dy) + Math.abs(dy) * floatUlp(point[0]) + Math.abs(dx) * floatUlp(point[1]);
};
function orientation(a, b, c) {
  const x = (b[0] - a[0]) * (c[1] - a[1]), y = (b[1] - a[1]) * (c[0] - a[0]);
  const d = x - y;
  return Math.abs(d) > (Math.abs(x) + Math.abs(y)) * 8 * Number.EPSILON ? d : -orient2d(a[0], a[1], b[0], b[1], c[0], c[1]);
}

/** Splits only facets selected by the arrangement index. The cache contains only
 * touched source-edge/sheet intersections, never the source mesh topology. */
export function createPracticalFacetSplitter({ spec, index, ledger = new ResourceLedger(), signal }) {
  const tolerance = spec?.constructionTolerance, requested = spec?.tolerance;
  if (!(tolerance > 0) || !(requested > 0) || !spec?.graph?.points || !spec?.graph?.edges || !index?.locate) fail('PARTITION_FAILED', 'Invalid facet splitter inputs');
  const cache = new Map(), cacheKey = Symbol('affected facet vertices'), workKey = Symbol('facet arrangement');
  let disposed = false;
  const counters = { snappedVertices: 0, mergedVertices: 0, removedDegenerateTriangles: 0 };
  function account(extra = 0) { ledger.reserve(cacheKey, (cache.size + extra) * 256); }
  function canonical(p, identity) {
    if (identity && cache.has(identity)) return cache.get(identity);
    const q = p.map(v => { const f = Math.fround(v); if (!Number.isFinite(f) || Math.abs(f - v) > requested) fail('PRECISION_LIMIT', 'Generated facet vertex exceeds STL precision'); return f === 0 ? 0 : f; });
    if (q.some((v, i) => v !== p[i])) counters.snappedVertices++;
    if (Math.hypot(...q.map((v, i) => v - p[i])) > requested) fail('PRECISION_LIMIT', 'Generated facet vertex exceeds STL precision');
    if (identity) { account(1); cache.set(identity, q); }
    return q;
  }
  // Independently rounded XY coordinates can reverse the order of close
  // intersections on diagonal sheets. Derive both from one float32 sheet
  // parameter so incident facets share the same serialized boundary.
  function sheetIntersection(p, a, b) {
    // At a shared finite junction, a source-edge hit can round one ULP away
    // on each incident sheet. Use the graph endpoint for both sheets, within
    // the requested output tolerance, before caching the source-edge hit.
    const nearby = [a, b].filter(endpoint =>
      endpoint.every((v, i) => Math.abs(Math.fround(p[i]) - Math.fround(v)) <= floatUlp(Math.fround(v))) &&
      Math.hypot(Math.fround(endpoint[0]) - p[0], Math.fround(endpoint[1]) - p[1], Math.fround(p[2]) - p[2]) <= requested);
    if (nearby.length === 1) return [nearby[0][0], nearby[0][1], p[2]];
    const axis = Math.abs(b[0] - a[0]) >= Math.abs(b[1] - a[1]) ? 0 : 1, other = 1 - axis;
    const span = b[axis] - a[axis];
    const t = (p[axis] - a[axis]) / span;
    const rounded = Math.fround(p[axis]), roundedT = (rounded - a[axis]) / span;
    // Endpoints can belong to multiple sheets; don't move them independently.
    if (!(t > 0 && t < 1 && roundedT > 0 && roundedT < 1)) return p;
    const q = p.slice();
    q[axis] = rounded;
    q[other] = a[other] + roundedT * (b[other] - a[other]);
    const output = q.map(Math.fround);
    if (!output.every(Number.isFinite) || Math.hypot(...output.map((v, i) => v - p[i])) > requested)
      fail('PRECISION_LIMIT', 'Generated facet vertex exceeds STL precision');
    return q;
  }
  function split(positions, candidateEdgeIds) {
    if (disposed) fail('RESOURCE_LIMIT', 'Facet splitter has been disposed');
    if (signal?.aborted) fail('CANCELLED', 'Geometry operation cancelled');
    if (!positions || positions.length !== 9 || !Array.from(positions).every(Number.isFinite) || !Array.isArray(candidateEdgeIds)) fail('PARTITION_FAILED', 'Invalid affected facet');
    const tri = [Array.from(positions.slice(0, 3)), Array.from(positions.slice(3, 6)), Array.from(positions.slice(6, 9))]
      .map(p => p.map(v => { const f = Math.fround(v); if (!Number.isFinite(f)) fail('PRECISION_LIMIT', 'Source vertex cannot be represented in STL output'); return f === 0 ? 0 : f; }));
    const axis = projectionAxis(tri), n = normal(tri), magnitude = Math.hypot(...n);
    if (!(magnitude > 0) || !Number.isFinite(magnitude)) fail('PARTITION_FAILED', 'Degenerate affected source facet');
    const origin = project(tri[0], axis), scale = Math.max(...tri.flatMap(p => p.map((v, i) => Math.abs(v - tri[0][i]))));
    if (!(scale > 0) || !Number.isFinite(scale)) fail('PARTITION_FAILED', 'Unrepresentable affected source facet');
    const proj = p => project(p, axis).map((v, i) => (v - origin[i]) / scale);
    const eps = tolerance / scale;
    const pts = tri.map((p, i) => ({ p, uv: proj(p), original: i }));
    const segments = [0, 1, 2].map(i => ({ a: i, b: (i + 1) % 3, sheet: null,
      source: pairKey(pointKey(tri[i]), pointKey(tri[(i + 1) % 3])), marks: [{ t: 0, id: i }, { t: 1, id: (i + 1) % 3 }] }));
    const reserve = 65536 + candidateEdgeIds.length * candidateEdgeIds.length * 512;
    if (!Number.isSafeInteger(reserve)) fail('RESOURCE_LIMIT', 'Facet arrangement is too large');
    ledger.reserve(workKey, reserve);
    try {
      // A whole source facet on one finite sheet already supplies the wall.
      // Its outward normal identifies the material side without probing an
      // arbitrary distance into potentially thin or nested solids.
      const coplanar = [];
      for (const sheet of new Set(candidateEdgeIds)) {
        const edge = spec.graph.edges[sheet];
        if (!edge) fail('PARTITION_FAILED', 'Invalid candidate sheet', { sheetId: sheet });
        if (spec.clearance > 0 ? !edge.buffer : !edge.knife) continue;
        const a = spec.graph.points[edge.a], b = spec.graph.points[edge.b];
        const dx = b[0] - a[0], dy = b[1] - a[1], length = Math.hypot(dx, dy);
        if (!(length > 0)) fail('PARTITION_FAILED', 'Collapsed candidate sheet', { sheetId: sheet });
        const distances = tri.map(p => ((p[0] - a[0]) * dy - (p[1] - a[1]) * dx) / length);
        if (!distances.every(d => Math.abs(d) <= tolerance)) continue;
        const ts = tri.map(p => ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / (length * length));
        if (Math.max(...ts) < 0 || Math.min(...ts) > 1) continue;
        if (tri.some(p => orientation(a, b, p) !== 0)) fail('PARTITION_FAILED', 'Near-coplanar source facet has ambiguous sheet ownership', { sheetId: sheet });
        if (Math.min(...ts) < 0 || Math.max(...ts) > 1) fail('PARTITION_FAILED', 'Coplanar facet crosses a finite sheet endpoint', { sheetId: sheet });
        coplanar.push({ sheet, dx, dy, length });
      }
      if (coplanar.length) {
        if (coplanar.length !== 1) fail('PARTITION_FAILED', 'Coplanar facet has multiple sheet owners', { sheetIds: coplanar.map(item => item.sheet) });
        const { sheet, dx, dy, length } = coplanar[0];
        // Other cutting sheets meeting the facet can change its ownership
        // along its interior; do not assign such a facet wholesale.
        for (const id of new Set(candidateEdgeIds)) {
          if (id === sheet) continue;
          const edge = spec.graph.edges[id];
          if (spec.clearance > 0 ? !edge.buffer : !edge.knife) continue;
          const a = spec.graph.points[edge.a], b = spec.graph.points[edge.b];
          const ds = tri.map(p => orientation(a, b, p));
          const threshold = tolerance * Math.hypot(b[0] - a[0], b[1] - a[1]);
          if (Math.min(...ds) < -threshold && Math.max(...ds) > threshold) fail('PARTITION_FAILED', 'Coplanar facet crosses another cutting sheet', { sheetId: sheet, otherSheetId: id });
        }
        const side = (dx * -n[1] - dy * -n[0]) / (length * magnitude);
        if (Math.abs(side) < 1 - 1e-8) fail('PARTITION_FAILED', 'Coplanar facet material side is ambiguous', { sheetId: sheet });
        const region = index.gpuSnapshot.clipSides[sheet * 2 + (side > 0 ? 0 : 1)];
        if (region === -2) return { fragments: [], seams: [], unchangedRegion: -1 };
        if (region < 0) fail('PARTITION_FAILED', 'Coplanar facet material side has no region', { sheetId: sheet });
        const points = tri.map(p => p.map(v => { const f = Math.fround(v); if (!Number.isFinite(f) || Math.abs(f - v) > requested) fail('PRECISION_LIMIT', 'Source wall vertex exceeds STL precision'); return f === 0 ? 0 : f; }));
        return { fragments: [], unchangedRegion: region, seams: points.map((from, i) => ({ sheetId: sheet, region, from, to: points[(i + 1) % 3], coplanar: true })).filter(seam => pointKey(seam.from) !== pointKey(seam.to)) };
      }
      // Distinct intersections on source edges must remain distinct even
      // within construction tolerance; adjoining facets must share each edge.
      const vertex = (p, identity, boundary = false) => {
        const cached = identity && cache.has(identity);
        let q = canonical(p, identity);
        const uv = proj(q), key = pointKey(q);
        for (let i = 0; i < pts.length; i++) {
          if (pointKey(pts[i].p) === key || (!cached && ((!boundary || !pts[i].boundary) &&
              Math.hypot(uv[0] - pts[i].uv[0], uv[1] - pts[i].uv[1]) <= eps ||
              (pts[i].original >= 0 && p.every((v, k) => Math.abs(v - pts[i].p[k]) <= floatUlp(pts[i].p[k]) / 2))))) {
            if (pointKey(pts[i].p) !== key) counters.snappedVertices++;
            counters.mergedVertices++;
            q = pts[i].p;
            if (identity) cache.set(identity, q);
            return i;
          }
        }
        pts.push({ p: q, uv, original: -1, boundary }); return pts.length - 1;
      };
      const sourceIdentity = (i, sheet) => {
        const a = pointKey(tri[i]), b = pointKey(tri[(i + 1) % 3]);
        return `${pairKey(a, b)}:${sheet}`;
      };
      for (const sheet of new Set(candidateEdgeIds)) {
        const edge = spec.graph.edges[sheet];
        if (!edge) fail('PARTITION_FAILED', 'Invalid candidate sheet', { sheetId: sheet });
        if (spec.clearance > 0 ? !edge.buffer : !edge.knife) continue;
        const a = spec.graph.points[edge.a], b = spec.graph.points[edge.b];
        const dx = (b[0] - a[0]) / scale, dy = (b[1] - a[1]) / scale, len2 = dx * dx + dy * dy;
        if (!(len2 > 0)) fail('PARTITION_FAILED', 'Collapsed candidate sheet', { sheetId: sheet });
        const ds = tri.map(p => orientation([0, 0], [dx, dy], [(p[0] - a[0]) / scale, (p[1] - a[1]) / scale]));
        const threshold = eps * Math.sqrt(len2);
        const zero = ds.map(d => Math.abs(d) <= threshold);
        if (zero.every(Boolean)) {
          const ts = tri.map(p => (((p[0] - a[0]) / scale) * dx + ((p[1] - a[1]) / scale) * dy) / len2);
          if (Math.max(...ts) >= 0 && Math.min(...ts) <= 1) fail('PARTITION_FAILED', 'Coplanar source facet has ambiguous sheet ownership', { sheetId: sheet });
          continue;
        }
        // A short but nonzero crossing is still a real source boundary.
        const hits = [];
        const addHit = (p, sourceEdge, sourceVertex = null) => { if (!hits.some(h => pointKey(h.p) === pointKey(p))) hits.push({ p, sourceEdge, sourceVertex }); };
        for (let i = 0; i < 3; i++) {
          const j = (i + 1) % 3;
          if (zero[i]) addHit(tri[i], i, i);
          if (!zero[i] && !zero[j] && (ds[i] < 0) !== (ds[j] < 0)) addHit(interpolate(tri[i], tri[j], ds[i] / (ds[i] - ds[j])), i);
        }
        if (hits.length < 2) continue;
        if (hits.length !== 2) fail('PARTITION_FAILED', 'Ambiguous sheet intersection', { sheetId: sheet });
        const endpointTolerance = tolerance / (scale * Math.sqrt(len2));
        const tOf = p => {
          const t = (((p[0] - a[0]) / scale) * dx + ((p[1] - a[1]) / scale) * dy) / len2;
          return Math.abs(t) <= endpointTolerance ? 0 : Math.abs(t - 1) <= endpointTolerance ? 1 : t;
        };
        const t0 = tOf(hits[0].p), t1 = tOf(hits[1].p), dt = t1 - t0;
        if (Math.abs(dt) <= Number.EPSILON) { if (t0 < 0 || t0 > 1) continue; }
        let lo = 0, hi = 1;
        if (dt !== 0) { const u = -t0 / dt, v = (1 - t0) / dt; lo = Math.max(0, Math.min(u, v)); hi = Math.min(1, Math.max(u, v)); }
        if (hi < lo) continue;
        if (hi === lo) {
          // A finite sheet may end exactly on a shared source edge without
          // entering this facet. Node that edge even though there is no wall
          // segment here; the adjoining facet can have a real intersection
          // ending at the same point.
          const p = interpolate(hits[0].p, hits[1].p, (lo + hi) / 2), uv = proj(p);
          for (let i = 0; i < 3; i++) {
            const a = pts[i].uv, b = pts[(i + 1) % 3].uv, d = minus(b, a);
            const length2 = d[0] * d[0] + d[1] * d[1];
            const t = ((uv[0] - a[0]) * d[0] + (uv[1] - a[1]) * d[1]) / length2;
            if (t <= 0 || t >= 1 || Math.abs(orientation(a, b, uv)) > eps * Math.sqrt(length2)) continue;
            const id = vertex(interpolate(tri[i], tri[(i + 1) % 3], t), sourceIdentity(i, sheet), true);
            segments[i].marks.push({ t, id });
          }
          continue;
        }
        const ends = [lo, hi].map(t => {
          const h = t === 0 ? hits[0] : t === 1 ? hits[1] : null;
          const identity = h ? h.sourceVertex === null ? sourceIdentity(h.sourceEdge, sheet) : `vertex:${pointKey(tri[h.sourceVertex])}:${sheet}` : null;
          let point = interpolate(hits[0].p, hits[1].p, t), snappedToSource = false;
          if (h && h.sourceVertex === null) {
            // A crossing within one float32 ULP of a source vertex can round
            // onto a different incident edge, collapsing the intervening
            // retained sliver. Make this decision from the shared source edge
            // and unrounded hit, so both incident facets use the same vertex.
            const roundedSheetPoint = sheetIntersection(point, a, b);
            const nearby = [tri[h.sourceEdge], tri[(h.sourceEdge + 1) % 3]].filter(candidate => {
              const along = (((candidate[0] - a[0]) / scale) * dx + ((candidate[1] - a[1]) / scale) * dy) / len2;
              return along >= 0 && along <= 1 &&
                point.every((v, i) => Math.abs(v - candidate[i]) <= floatUlp(candidate[i]) ||
                  Math.abs(roundedSheetPoint[i] - candidate[i]) <= floatUlp(candidate[i])) &&
                Math.hypot(...point.map((v, i) => v - candidate[i])) <= requested;
            });
            if (nearby.length === 1) {
              if (point.some((v, i) => Math.fround(v) !== nearby[0][i])) counters.snappedVertices++;
              point = nearby[0];
              snappedToSource = true;
            }
          }
          const id = vertex(snappedToSource || h?.sourceVertex != null ? point : sheetIntersection(point, a, b), identity, h?.sourceVertex === null);
          if (h && h.sourceVertex === null) {
            const i = h.sourceEdge, d = minus(pts[(i + 1) % 3].uv, pts[i].uv);
            const uv = proj(h.p), l2 = d[0] ** 2 + d[1] ** 2;
            const u = ((uv[0] - pts[i].uv[0]) * d[0] + (uv[1] - pts[i].uv[1]) * d[1]) / l2;
            segments[i].marks.push({ t: Math.max(0, Math.min(1, u)), id });
          }
          return id;
        });
        if (ends[0] === ends[1]) continue;
        segments.push({ a: ends[0], b: ends[1], sheet, marks: [{ t: 0, id: ends[0] }, { t: 1, id: ends[1] }] });
      }
      // Node all local constraints, including their intersections with the triangle boundary.
      for (let i = 0; i < segments.length; i++) for (let j = i + 1; j < segments.length; j++) {
        const s = segments[i], t = segments[j], a = pts[s.a].uv, b = pts[s.b].uv, c = pts[t.a].uv, d = pts[t.b].uv;
        // Already noded source-edge hits can lie an ulp off the unrounded
        // straight edge; do not construct a second intersection with it.
        if (i < 3 && t.sheet != null && s.marks.some(mark => mark.id === t.a || mark.id === t.b)) continue;
        const r = minus(b, a), v = minus(d, c), det = cross(r, v), offset = minus(c, a);
        if (Math.abs(det) <= Number.EPSILON * 16 * Math.hypot(...r) * Math.hypot(...v)) {
          if (Math.abs(orientation(a, b, c)) > eps * Math.hypot(...r)) continue;
          for (const [source, target] of [[s, t], [t, s]]) {
            const x = pts[target.a].uv, delta = minus(pts[target.b].uv, x), l2 = delta[0] ** 2 + delta[1] ** 2;
            for (const id of [source.a, source.b]) { const p = pts[id].uv, u = ((p[0] - x[0]) * delta[0] + (p[1] - x[1]) * delta[1]) / l2; if (u > 0 && u < 1 && Math.abs(orientation(x, pts[target.b].uv, p)) <= eps * Math.sqrt(l2)) target.marks.push({ t: u, id }); }
          }
          continue;
        }
        const u = cross(offset, v) / det, w = cross(offset, r) / det;
        if (u < -eps || u > 1 + eps || w < -eps || w > 1 + eps) continue;
        const uc = Math.max(0, Math.min(1, u)), wc = Math.max(0, Math.min(1, w));
        let id = uc === 0 ? s.a : uc === 1 ? s.b : wc === 0 ? t.a : wc === 1 ? t.b : vertex(interpolate(pts[s.a].p, pts[s.b].p, uc), null);
        s.marks.push({ t: uc, id }); t.marks.push({ t: wc, id });
      }
      const constraints = new Map();
      for (const s of segments) {
        s.marks.sort((a, b) => a.t - b.t);
        for (let i = 1; i < s.marks.length; i++) {
          const a = s.marks[i - 1].id, b = s.marks[i].id;
          if (a === b) continue;
          const key = pairKey(a, b), old = constraints.get(key);
          if (!old) constraints.set(key, { a, b, source: s.sheet == null ? s.source : null, sheets: s.sheet == null ? [] : [s.sheet] });
          else if (s.sheet != null && !old.sheets.includes(s.sheet)) {
            // Different finite sheets can meet along a vertical source facet:
            // their intersection is the same vertical interval at a shared
            // graph endpoint, but each bounds a different material sector.
            const edge = spec.graph.edges[s.sheet];
            for (const id of old.sheets) {
              const other = spec.graph.edges[id];
              const junction = [edge.a, edge.b].find(v => v === other.a || v === other.b);
              const point = spec.graph.points[junction];
              if (junction == null || ![pts[a].p, pts[b].p].every(p =>
                p[0] === Math.fround(point[0]) && p[1] === Math.fround(point[1]))) {
                fail('PARTITION_FAILED', 'Overlapping sheet constraints', { sheetId: s.sheet, otherSheetId: id, facet: tri });
              }
            }
            old.sheets.push(s.sheet);
          }
        }
      }
      // The rounded source-edge intersections define the actual serialized
      // boundary, which may bend by an ulp relative to the original edge.
      const boundary = segments.slice(0, 3).flatMap(s => s.marks.slice(0, -1).map(m => pts[m.id].uv));
      const insideBoundary = p => {
        let inside = false;
        for (let i = 0, j = boundary.length - 1; i < boundary.length; j = i++) {
          const a = boundary[i], b = boundary[j];
          if ((a[1] > p[1]) !== (b[1] > p[1]) && p[0] < (b[0] - a[0]) * (p[1] - a[1]) / (b[1] - a[1]) + a[0]) inside = !inside;
        }
        return inside;
      };
      let cells;
      try { cells = cdt2d(pts.map(p => p.uv), Array.from(constraints.values(), e => [e.a, e.b]), { delaunay: true, interior: true, exterior: true }); }
      catch (error) { fail('PARTITION_FAILED', `Facet triangulation failed: ${error.message}`); }
      const fragments = [], seams = [], contacts = [], boundaries = [], facet = Symbol('affected facet');
      const sheetVertices = new Map();
      for (const segment of segments) if (segment.sheet != null) for (const mark of segment.marks) {
        let sheets = sheetVertices.get(mark.id);
        if (!sheets) { sheets = new Set(); sheetVertices.set(mark.id, sheets); }
        sheets.add(segment.sheet);
      }
      const nearCandidateSheet = (point, sheet) => {
        const edge = spec.graph.edges[sheet];
        return nearSheet(point, spec.graph.points[edge.a], spec.graph.points[edge.b], tolerance);
      };
      const sign = Math.sign(orientation(pts[0].uv, pts[1].uv, pts[2].uv));
      for (const cell of cells) {
        const area = orientation(...cell.map(i => pts[i].uv));
        const u = cell.map(i => pts[i].uv), longest = Math.max(...u.map((v,i) => Math.hypot(v[0]-u[(i+1)%3][0],v[1]-u[(i+1)%3][1])));
        if (!insideBoundary([(u[0][0] + u[1][0] + u[2][0]) / 3, (u[0][1] + u[1][1] + u[2][1]) / 3])) continue;
        if (Math.abs(area) <= 64 * Number.EPSILON * longest * longest) { counters.removedDegenerateTriangles++; continue; }
        if (Math.sign(area) !== sign) [cell[1], cell[2]] = [cell[2], cell[1]];
        const p = cell.map(i => pts[i].p), outNormal = normal(p);
        if (!(Math.hypot(...outNormal) > 0)) { counters.removedDegenerateTriangles++; continue; }
        if (outNormal.reduce((sum, v, i) => sum + v * n[i], 0) <= 0) {
          fail('PRECISION_LIMIT', 'Facet triangle reversed in STL output', { facet: tri, fragment: p, sheetIds: candidateEdgeIds });
        }
        const q = p[0].map((v, k) => v + ((p[1][k] - v) + (p[2][k] - v)) / 3);
        const sheetLabel = (id, i) => {
          const sheet = spec.graph.edges[id], a = spec.graph.points[sheet.a], b = spec.graph.points[sheet.b];
          const from = p[i], to = p[(i + 1) % 3], opposite = p[(i + 2) % 3];
          const direction = [b[0] - a[0], b[1] - a[1]];
          const edge = [to[0] - from[0], to[1] - from[1]];
          let side;
          if (edge[0] === 0 && edge[1] === 0) {
            // A vertical facet can project a sheet constraint to a point.
            side = orientation([0, 0], direction, [opposite[0] - from[0], opposite[1] - from[1]]);
          } else {
            // The serialized constraint can kink at a rounded sheet junction.
            // Its side, not the ideal sheet's direction, bounds this cell.
            const along = edge[0] * direction[0] + edge[1] * direction[1];
            if (along === 0) fail('PRECISION_LIMIT', 'Rounded sheet constraint has ambiguous direction', { sheetId: id, facet: tri });
            side = orientation([0, 0], edge, [opposite[0] - from[0], opposite[1] - from[1]]) * Math.sign(along);
          }
          return side === 0 ? -1 : index.gpuSnapshot?.clipSides?.[id * 2 + (side > 0 ? 0 : 1)] ?? -1;
        };
        let region = index.locate(q[0], q[1]);
        if (region === -1 && spec.bounds?.min && spec.bounds?.max &&
            q[0] >= spec.bounds.min[0] && q[0] <= spec.bounds.max[0] &&
            q[1] >= spec.bounds.min[1] && q[1] <= spec.bounds.max[1]) {
          // A valid, very thin fragment can lie entirely within the index's
          // boundary ambiguity margin. Its constrained sheet edge supplies
          // a topological side witness without moving the sample across a
          // nearby cut or changing any serialized seam coordinates.
          let witness = -1;
          for (let i = 0; i < 3; i++) {
            const constraint = constraints.get(pairKey(cell[i], cell[(i + 1) % 3]));
            if (!constraint?.sheets.length) continue;
            const labels = constraint.sheets.map(id => sheetLabel(id, i)).filter(label => Number.isInteger(label) && label !== -1);
            // At a shared finite endpoint, the opposite half-plane of one
            // sheet is not necessarily removed: it may lie beyond that
            // sheet's endpoint and in the other sheet's retained sector.
            const retained = labels.filter(label => label >= 0);
            const candidates = retained.length ? retained : labels;
            for (const label of candidates) {
              if (witness !== -1 && witness !== label) fail('PARTITION_FAILED', 'Conflicting affected facet region witnesses', { point: q, facet: tri, sheetIds: candidateEdgeIds });
              witness = label;
            }
          }
          region = witness;
        }
        if (region === -1) fail('PARTITION_FAILED', 'Cannot determine affected facet region', { point: q, facet: tri, sheetIds: candidateEdgeIds });
        if (region === -2) {
          for (let i = 0; i < 3; i++) {
            const constraint = constraints.get(pairKey(cell[i], cell[(i + 1) % 3]));
            if (!constraint?.source || constraint.sheets.length !== 1) continue;
            const sheetId = constraint.sheets[0], sides = index.gpuSnapshot?.clipSides;
            if (sheetLabel(sheetId, i) !== -2 || !sides) continue;
            const retained = [sides[sheetId * 2], sides[sheetId * 2 + 1]].filter(label => Number.isInteger(label) && label >= 0);
            if (retained.length === 1) contacts.push({ sheetId, region: retained[0], from: p[(i + 1) % 3], to: p[i], sourceEdge: constraint.source, facet });
          }
          continue;
        }
        if (!Number.isInteger(region) || region < 0) fail('PARTITION_FAILED', 'Invalid affected facet region');
        fragments.push({ region, positions: Float64Array.from(p.flat()) });
        for (let i = 0; i < 3; i++) {
          const a = cell[i], b = cell[(i + 1) % 3], constraint = constraints.get(pairKey(a, b));
          if (constraint?.source && [a, b].some((id, j) =>
            [...(sheetVertices.get(id) ?? [])].some(sheet => nearCandidateSheet(p[j ? i : (i + 1) % 3], sheet)))) {
            boundaries.push({ region, from: p[i], to: p[(i + 1) % 3], sourceEdge: constraint.source, facet });
          }
        }
        for (let i = 0; i < 3; i++) {
          const edge = constraints.get(pairKey(cell[i], cell[(i + 1) % 3]));
          if (!edge?.sheets.length) continue;
          if (edge.sheets.length === 1) {
            seams.push({ sheetId: edge.sheets[0], region, from: p[i], to: p[(i + 1) % 3] });
          } else {
            const owners = edge.sheets.filter(id => sheetLabel(id, i) === region);
            if (owners.length !== 1) fail('PARTITION_FAILED', 'Ambiguous coincident sheet ownership', { facet: tri, sheetIds: edge.sheets, region });
            seams.push({ sheetId: owners[0], region, from: p[i], to: p[(i + 1) % 3] });
          }
        }
      }
      if (!cells.length) fail('PARTITION_FAILED', 'Facet triangulation produced no cells');
      return { fragments, seams, contacts, boundaries };
    } finally { ledger.release(workKey); }
  }
  // The GPU has already proved the finite sheet, side signs and clipping
  // topology. Construct the two shared intersections in float64, through the
  // same affected-edge cache used by the general splitter.
  function splitSimple(positions, sheet, lone, positive, sides) {
    if (disposed) fail('RESOURCE_LIMIT', 'Facet splitter has been disposed');
    if (signal?.aborted) fail('CANCELLED', 'Geometry operation cancelled');
    const tri = [Array.from(positions.slice(0, 3)), Array.from(positions.slice(3, 6)), Array.from(positions.slice(6, 9))]
      .map(p => p.map(v => { const f = Math.fround(v); if (!Number.isFinite(f)) fail('PRECISION_LIMIT', 'Source vertex cannot be represented in STL output'); return f === 0 ? 0 : f; }));
    const n = normal(tri), magnitude = Math.hypot(...n);
    if (!(magnitude > 0) || !Number.isFinite(magnitude)) fail('PARTITION_FAILED', 'Degenerate affected source facet');
    const edge = spec.graph.edges[sheet], a = spec.graph.points[edge.a], b = spec.graph.points[edge.b];
    // The general path records source-boundary evidence for contacts which
    // can collapse at a serialized vertex; the fast fan cannot prove them.
    if (tri.some(p => nearSheet(p, a, b, tolerance))) return split(positions, [sheet]);
    const scale = Math.max(...tri.flatMap(p => p.map((v, i) => Math.abs(v - tri[0][i]))));
    if (!(scale > 0) || !Number.isFinite(scale)) fail('PARTITION_FAILED', 'Unrepresentable affected source facet');
    const dx = (b[0] - a[0]) / scale, dy = (b[1] - a[1]) / scale;
    const ds = tri.map(p => orientation([0, 0], [dx, dy], [(p[0] - a[0]) / scale, (p[1] - a[1]) / scale]));
    const hit = i => {
      const j = (i + 1) % 3;
      const p = interpolate(tri[i], tri[j], ds[i] / (ds[i] - ds[j]));
      return canonical(sheetIntersection(p, a, b), `${pairKey(pointKey(tri[i]), pointKey(tri[j]))}:${sheet}`);
    };
    const next = (lone + 1) % 3, prev = (lone + 2) % 3;
    const h0 = hit(lone), h1 = hit(prev);
    const rounded = tri.map(p => p.map(v => { const f = Math.fround(v); if (!Number.isFinite(f)) fail('PRECISION_LIMIT', 'Source vertex cannot be represented in STL output'); return f === 0 ? 0 : f; }));
    // Rounding can change the clipping topology proved by the GPU. Let the
    // canonical local arrangement retriangulate instead of emitting a folded
    // or collapsed fan.
    const candidates = [[rounded[lone], h0, h1], [h0, rounded[next], rounded[prev]], [h0, rounded[prev], h1]];
    if (candidates.some(p => {
      const m = normal(p);
      return m.reduce((sum, v, i) => sum + v * n[i], 0) <= 0;
    })) return split(positions, [sheet]);
    const fragments = [], seams = [], loneRegion = sides[positive ? 0 : 1], otherRegion = sides[positive ? 1 : 0];
    const emit = (region, p) => {
      if (region === -2) return;
      const outNormal = normal(p);
      if (!(Math.hypot(...outNormal) > 0)) { counters.removedDegenerateTriangles++; return; }
      if (outNormal.reduce((sum, v, i) => sum + v * n[i], 0) <= 0)
        fail('PRECISION_LIMIT', 'Facet triangle reversed in STL output', { facet: tri, fragment: p, sheetIds: [sheet] });
      fragments.push({ region, positions: Float64Array.from(p.flat()) });
    };
    emit(loneRegion, [rounded[lone], h0, h1]);
    emit(otherRegion, [h0, rounded[next], rounded[prev]]);
    emit(otherRegion, [h0, rounded[prev], h1]);
    if (pointKey(h0) !== pointKey(h1)) {
      if (loneRegion !== -2 && fragments.some(f => f.region === loneRegion)) seams.push({ sheetId: sheet, region: loneRegion, from: h0, to: h1 });
      if (otherRegion !== -2 && fragments.some(f => f.region === otherRegion)) seams.push({ sheetId: sheet, region: otherRegion, from: h1, to: h0 });
    }
    return { fragments, seams };
  }
  return { split, splitSimple, stats() { return { ...counters }; }, dispose() { if (!disposed) { disposed = true; cache.clear(); ledger.release(cacheKey); ledger.release(workKey); } } };
}
