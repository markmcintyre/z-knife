import { GeometryError } from './errors.js';
import { stitchLocalSeams } from './local-seams.js';

const key = p => p.map(v => v === 0 ? 0 : v).join(',');
const pair = (a, b) => a < b ? `${a}/${b}` : `${b}/${a}`;
const sign = (a, b) => a < b ? 1 : -1;
const fail = (code, message, details = {}) => { throw new GeometryError(code, message, { stage: 'practical-caps', ...details }); };

/** Collect only affected source boundary edges. Sheet IDs are graph edge indices;
 * seam direction is the direction of the retained source facet boundary. */
export function createPracticalCapCollector({ spec, ledger, signal }) {
  if (!spec?.graph?.points || !spec.graph.edges || !ledger || !(spec.constructionTolerance > 0) || !(spec.tolerance > 0)) fail('PARTITION_FAILED', 'Invalid cap collector inputs');
  const reservation = Symbol('practical-cap-seams'), groups = new Map();
  let count = 0, state = 'open';
  const counters = { roundedSeamEndpoints: 0, removedCollapsedSeamEdges: 0, removedDegenerateCapTriangles: 0 };
  const canonical = point => {
    const result = point.map(value => Math.fround(value) || 0);
    if (!result.every(Number.isFinite)) fail('PRECISION_LIMIT', 'Source seam endpoint cannot be represented as float32');
    if (result.some((value, i) => value !== point[i])) counters.roundedSeamEndpoints++;
    return result;
  };
  const check = () => { if (signal?.aborted) fail('CANCELLED', 'Cap construction cancelled'); };
  const sheetDetails = id => ({ sheetId: id, pathIds: spec.graph.edges[id]?.pathIds ?? [] });
  const reserve = n => {
    const bytes = 65536 + n * 768;
    if (!Number.isSafeInteger(bytes)) fail('RESOURCE_LIMIT', 'Cap seam capacity exceeds addressable memory');
    ledger.reserve(reservation, bytes);
  };
  function add(seams) {
    check();
    if (state !== 'open' || !Array.isArray(seams)) fail('PARTITION_FAILED', 'Invalid cap seam collection state');
    reserve(count + seams.length);
    count += seams.length;
    for (const seam of seams) {
      const { sheetId, region, from, to } = seam ?? {};
      const edge = spec.graph.edges[sheetId];
      if (!Number.isInteger(sheetId) || !edge || !Number.isInteger(region) || region < 0 || !Array.isArray(from) || !Array.isArray(to) || from.length !== 3 || to.length !== 3 || !from.every(Number.isFinite) || !to.every(Number.isFinite)) fail('PARTITION_FAILED', 'Invalid directed source seam', sheetDetails(sheetId));
      const canonicalFrom = canonical(from), canonicalTo = canonical(to);
      // A contact that serializes to one vertex has no output boundary edge.
      // Remaining boundaries must still pass the usual local closure checks.
      if (key(canonicalFrom) === key(canonicalTo)) { counters.removedCollapsedSeamEdges++; continue; }
      const groupKey = `${sheetId}:${region}`;
      let group = groups.get(groupKey);
      if (!group) { group = { sheetId, region, edges: [] }; groups.set(groupKey, group); }
      group.edges.push({ from: canonicalFrom, to: canonicalTo, coplanar: seam.coplanar === true });
    }
  }
  async function finish(writer) {
    check();
    if (state !== 'open' || typeof writer?.writeTriangles !== 'function') fail('PARTITION_FAILED', 'Invalid cap writer or collector state');
    state = 'finishing';
    // Coincident opposite boundaries in one region may be a real finite slit;
    // they cannot be discarded without proving both sides close independently.
    const junctions = new Map();
    for (const group of groups.values()) {
      check();
      const sheet = spec.graph.edges[group.sheetId], a = spec.graph.points[sheet.a], b = spec.graph.points[sheet.b];
      if (!a || !b) fail('PARTITION_FAILED', 'Missing sheet endpoints', sheetDetails(group.sheetId));
      const dx = b[0]-a[0], dy = b[1]-a[1], length = Math.hypot(dx,dy);
      if (!(length > 0)) fail('PARTITION_FAILED', 'Collapsed cut sheet', sheetDetails(group.sheetId));
      // Project directly from serialized coordinates. Dot products with a
      // normalized sheet direction can turn a collinear float32 boundary chain
      // into a spurious 2D sliver, whose cap triangle collapses in 3D.
      // The dominant horizontal axis keeps this projection well conditioned.
      group.axis = Math.abs(dx) >= Math.abs(dy) ? 0 : 1;
      group.points = new Map(); group.projected = []; group.imbalance = new Map(); group.cutEdges = new Set(); group.wallEdges = new Set();
      const unique = new Map(), paired = new Set();
      for (const edge of group.edges) {
        const k1 = key(edge.from), k2 = key(edge.to), id = pair(k1,k2), direction = sign(k1,k2);
        if (paired.has(id)) fail('PARTITION_FAILED', 'Multiple source boundaries share a sheet edge', sheetDetails(group.sheetId));
        const previous = unique.get(id);
        if (previous) {
          if (previous.direction === direction) fail('PARTITION_FAILED', 'Duplicate directed source seam', sheetDetails(group.sheetId));
          if (!previous.coplanar && !edge.coplanar) fail('PARTITION_FAILED', 'Same-region coincident seams require independently closed slit sides', sheetDetails(group.sheetId));
          unique.delete(id); paired.add(id);
        } else unique.set(id, { ...edge, direction });
      }
      // A residual wall boundary can bound a hole in a real cap, but cannot
      // by itself justify inventing a cap over the existing source wall.
      if (unique.size && ![...unique.values()].some(edge => !edge.coplanar)) fail('PARTITION_FAILED', 'Unmatched coplanar source wall boundary', sheetDetails(group.sheetId));
      const uv = p => {
        const q = [p[group.axis], p[2]], id = key(q), old = group.points.get(id);
        if (old && key(old) !== key(p)) fail('PRECISION_LIMIT', 'Distinct source seam points have the same sheet coordinates', sheetDetails(group.sheetId));
        group.points.set(id, p); return q;
      };
      for (const edge of unique.values()) {
        const from = uv(edge.from), to = uv(edge.to);
        group.projected.push({ from, to });
        (edge.coplanar ? group.wallEdges : group.cutEdges).add(pair(key(from), key(to)));
        for (const [p, delta, xyz] of [[from, 1, edge.from], [to, -1, edge.to]]) {
          const id = key(p), item = group.imbalance.get(id) ?? { point: p, xyz, value: 0 };
          item.value += delta; group.imbalance.set(id, item);
        }
      }
      for (const item of group.imbalance.values()) {
        if (!item.value) continue;
        if (Math.abs(item.value) !== 1) fail('PARTITION_FAILED', 'Ambiguous source seam junction', sheetDetails(group.sheetId));
        let vertex = -1;
        for (const id of [sheet.a, sheet.b]) {
          const p = spec.graph.points[id];
          if (item.xyz[0] === Math.fround(p[0]) && item.xyz[1] === Math.fround(p[1])) {
            if (vertex !== -1) fail('PRECISION_LIMIT', 'Sheet endpoints collapse in output', sheetDetails(group.sheetId));
            vertex = id;
          }
        }
        if (vertex < 0) fail('PARTITION_FAILED', 'Open source seam away from a finite sheet endpoint', sheetDetails(group.sheetId));
        const id = `${group.region}:${vertex}`;
        let junction = junctions.get(id);
        if (!junction) { junction = { vertex, region: group.region, heights: new Set(), edges: new Map() }; junctions.set(id, junction); }
        junction.heights.add(item.xyz[2]);
        item.junction = junction;
      }
    }
    // Use a common vertical subdivision at each graph junction. Every artificial
    // wall boundary must be paired by an oppositely directed incident wall.
    for (const junction of junctions.values()) junction.sorted = [...junction.heights].sort((a,b) => a-b);
    for (const group of groups.values()) {
      check();
      const byJunction = new Map();
      for (const item of group.imbalance.values()) if (item.value) {
        let items = byJunction.get(item.junction);
        if (!items) { items = []; byJunction.set(item.junction, items); }
        items.push(item);
      }
      for (const [junction, items] of byJunction) {
        items.sort((a,b) => a.xyz[2]-b.xyz[2]);
        let active = 0, at = 0;
        const heights = junction.sorted;
        for (let i = 0; i + 1 < heights.length; i++) {
          while (at < items.length && items[at].xyz[2] === heights[i]) active += items[at++].value;
          if (Math.abs(active) > 1) fail('PARTITION_FAILED', 'Overlapping material intervals at sheet junction', sheetDetails(group.sheetId));
          if (!active) continue;
          const xy = spec.graph.points[junction.vertex], low = [Math.fround(xy[0]) || 0, Math.fround(xy[1]) || 0, heights[i]], high = [low[0], low[1], heights[i+1]];
          const project = p => {
            const q = [p[group.axis], p[2]], id = key(q), old = group.points.get(id);
            if (old && key(old) !== key(p)) fail('PRECISION_LIMIT', 'Junction point does not match source seam', sheetDetails(group.sheetId));
            group.points.set(id, p); return q;
          };
          // The seam imbalance is outgoing minus incoming, so close it in
          // the opposite direction along increasing height when active > 0.
          const from = active > 0 ? project(high) : project(low), to = active > 0 ? project(low) : project(high);
          group.projected.push({ from, to });
          const segment = `${heights[i]}:${heights[i+1]}`, value = junction.edges.get(segment) ?? { count: 0, sum: 0 };
          value.count++; value.sum += active > 0 ? -1 : 1; junction.edges.set(segment, value);
        }
        while (at < items.length) active += items[at++].value;
        if (active) fail('PARTITION_FAILED', 'Unclosed material interval at sheet junction', sheetDetails(group.sheetId));
      }
    }
    for (const junction of junctions.values()) for (const [segment, value] of junction.edges) {
      if (value.count !== 2 || value.sum !== 0) fail('PARTITION_FAILED', 'Unmatched finite sheet junction boundary', { vertexId: junction.vertex, region: junction.region, segment, value, point: spec.graph.points[junction.vertex] });
    }
    for (const group of groups.values()) {
      check();
      if (!group.projected.length) continue;
      let result;
      try { result = stitchLocalSeams({ edges: group.projected, ledger, constructionTolerance: spec.constructionTolerance, tolerance: spec.tolerance }); }
      catch (error) {
        if (error instanceof GeometryError && error.code === 'PARTITION_FAILED') fail('PARTITION_FAILED', `${error.message} (sheet ${group.sheetId})`, sheetDetails(group.sheetId));
        throw error;
      }
      // Triangulation and seam validation use the same float32 coordinates
      // as the output. Still reject any triangle that is degenerate in 3D.
      const triangles = [];
      for (const triangle of result.triangles) {
        const points = triangle.map(p => group.points.get(key(p)));
        if (points.some(p => !p)) fail('PARTITION_FAILED', 'Cap intersection is not a canonical source or junction vertex', sheetDetails(group.sheetId));
        const ab = points[1].map((v, i) => v - points[0][i]), ac = points[2].map((v, i) => v - points[0][i]);
        if (!(Math.hypot(ab[1]*ac[2]-ab[2]*ac[1], ab[2]*ac[0]-ab[0]*ac[2], ab[0]*ac[1]-ab[1]*ac[0]) > 0)) {
          fail('PARTITION_FAILED', 'Cap triangle collapses in output coordinates', sheetDetails(group.sheetId));
        }
        triangles.push(triangle);
      }
      const boundary = new Map();
      reserve(count + result.triangles.length * 2);
      for (const ring of result.rings) {
        let hasWall = false, hasCut = false;
        for (let i = 0; i < ring.length; i++) {
          const a = key(ring[i]), b = key(ring[(i+1)%ring.length]), id = pair(a,b);
          boundary.set(id, sign(a,b));
          hasWall ||= group.wallEdges.has(id); hasCut ||= group.cutEdges.has(id);
        }
        if (hasWall && !hasCut) fail('PARTITION_FAILED', 'Coplanar wall ring has unresolved cap ownership', sheetDetails(group.sheetId));
      }
      let reverse;
      for (const triangle of triangles) {
        for (let i = 0; i < 3; i++) {
          const a = key(triangle[i]), b = key(triangle[(i+1)%3]), direction = boundary.get(pair(a,b));
          if (direction !== undefined) { const candidate = direction === sign(a,b); if (reverse !== undefined && reverse !== candidate) fail('PARTITION_FAILED', 'Inconsistent cap/source winding', sheetDetails(group.sheetId)); reverse = candidate; }
        }
      }
      if (reverse === undefined) fail('PARTITION_FAILED', 'Cap has no source boundary', sheetDetails(group.sheetId));
      const output = new Float64Array(triangles.length * 9); let offset = 0;
      for (const triangle of triangles) {
        const points = triangle.map(p => group.points.get(key(p)));
        const order = reverse ? [0,2,1] : [0,1,2];
        for (const i of order) { output.set(points[i], offset); offset += 3; }
      }
      if (output.length) await writer.writeTriangles(group.region, output);
    }
    state = 'finished';
  }
  function dispose() { groups.clear(); ledger.release(reservation); state = 'disposed'; }
  function stats() { return { ...counters }; }
  return { add, finish, dispose, stats };
}
