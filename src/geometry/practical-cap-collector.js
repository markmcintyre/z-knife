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
  const reservation = Symbol('practical-cap-seams'), groups = new Map(), contacts = new Map(), boundaries = new Map();
  let count = 0, state = 'open';
  const counters = { roundedSeamEndpoints: 0, removedCollapsedSeamEdges: 0, removedDegenerateCapTriangles: 0 };
  const capWarnings = [];
  const warn = (group, reason) => {
    if (!capWarnings.some(item => item.region === group.region && item.sheetId === group.sheetId)) {
      capWarnings.push({ region: group.region, sheetId: group.sheetId, reason });
    }
    groups.delete(`${group.sheetId}:${group.region}`);
  };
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
  function add(seams, evidence = {}) {
    check();
    const { contacts: candidates = [], boundaries: sourceEdges = [] } = evidence;
    if (state !== 'open' || !Array.isArray(seams) || !Array.isArray(candidates) || !Array.isArray(sourceEdges)) fail('PARTITION_FAILED', 'Invalid cap seam collection state');
    reserve(count + seams.length + candidates.length + sourceEdges.length);
    count += seams.length + candidates.length + sourceEdges.length;
    for (const [entries, target] of [[candidates, contacts], [sourceEdges, boundaries]]) for (const entry of entries) {
      const { region, from, to, facet, sourceEdge } = entry ?? {};
      if (!Number.isInteger(region) || region < 0 || typeof facet !== 'symbol' || typeof sourceEdge !== 'string' ||
          !Array.isArray(from) || !Array.isArray(to) || from.length !== 3 || to.length !== 3 ||
          !from.every(Number.isFinite) || !to.every(Number.isFinite) ||
          (target === contacts && (!Number.isInteger(entry.sheetId) || !spec.graph.edges[entry.sheetId]))) {
        fail('PARTITION_FAILED', 'Invalid collapsed seam evidence');
      }
      const a = canonical(from), b = canonical(to);
      if (key(a) === key(b)) continue;
      const id = `${region}:${sourceEdge}:${key(a)}/${key(b)}`, list = target.get(id);
      const item = { ...entry, from: a, to: b };
      if (list) list.push(item); else target.set(id, [item]);
    }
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
    // A rounded-away retained sliver can leave its sheet constraint on the
    // source boundary. It is a cap seam only if a different retained facet
    // actually owns the identical directed output edge.
    const proven = [];
    for (const [id, candidates] of contacts) {
      const matches = boundaries.get(id);
      if (!matches) continue;
      if (candidates.length !== 1 || matches.length !== 1 || candidates[0].facet === matches[0].facet) {
        for (const candidate of candidates) warn(candidate, 'Ambiguous collapsed seam ownership');
        continue;
      }
      proven.push(candidates[0]);
    }
    const pending = new Map();
    const seamKey = (sheet, region, from, to) => `${sheet}:${region}:${key(from)}/${key(to)}`;
    for (const candidate of proven) {
      const id = seamKey(candidate.sheetId, candidate.region, candidate.from, candidate.to);
      if (pending.has(id)) {
        warn(candidate, 'Ambiguous collapsed seam ownership');
        pending.delete(id);
        continue;
      }
      pending.set(id, candidate);
    }
    if (pending.size) for (const group of groups.values()) for (const edge of group.edges) {
      pending.delete(seamKey(group.sheetId, group.region, edge.from, edge.to));
    }
    const additional = [...pending.values()].filter(candidate =>
      !capWarnings.some(item => item.region === candidate.region && item.sheetId === candidate.sheetId));
    if (additional.length) add(additional);
    state = 'finishing';
    // Coincident opposite boundaries in one region may be a real finite slit;
    // they cannot be discarded without proving both sides close independently.
    let junctions;
    for (;;) {
      junctions = new Map();
      let currentGroup, currentJunction;
      try {
    for (const group of groups.values()) {
      currentGroup = group;
      group.cancelledJunctionSource = undefined;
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
      // Independent float32 rounding can give distinct XYZ endpoints the same
      // dominant coordinate and height. Keep the exact source vertices and use
      // an oblique projection only for such sheets; merging them would leave
      // the source and cap with different boundaries.
      const other = 1 - group.axis, origin = a;
      let project = p => [p[group.axis], p[2]];
      const collision = projection => {
        const points = new Map();
        for (const edge of unique.values()) for (const p of [edge.from, edge.to]) {
          const id = key(projection(p)), old = points.get(id);
          if (old && key(old) !== key(p)) return true;
          points.set(id, p);
        }
        return false;
      };
      if (collision(project)) {
        const direction = Math.sign((b[group.axis] - a[group.axis]) * (b[other] - a[other])) || 1;
        let found = false;
        for (const factor of [0.5, -0.5, 0.75, -0.75, 0.25, -0.25]) {
          const slope = factor * direction;
          const candidate = p => [(p[group.axis] - origin[group.axis]) + slope * (p[other] - origin[other]), p[2]];
          if (!collision(candidate)) { project = candidate; found = true; break; }
        }
        if (!found) fail('PRECISION_LIMIT', 'Distinct source seam points cannot be projected separately', sheetDetails(group.sheetId));
        group.oblique = true;
      }
      const uv = p => {
        const q = project(p), id = key(q), old = group.points.get(id);
        if (old && key(old) !== key(p)) fail('PRECISION_LIMIT', 'Distinct source seam points have the same sheet coordinates', sheetDetails(group.sheetId));
        group.points.set(id, p); return q;
      };
      group.project = uv;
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
        if (vertex < 0) fail('PARTITION_FAILED', 'Open source seam away from a finite sheet endpoint', {
          ...sheetDetails(group.sheetId), region: group.region, point: item.xyz, imbalance: item.value,
        });
        const id = `${group.region}:${vertex}`;
        let junction = junctions.get(id);
        if (!junction) { junction = { vertex, region: group.region, heights: new Set(), edges: new Map() }; junctions.set(id, junction); }
        junction.heights.add(item.xyz[2]);
        item.junction = junction;
      }
    }
    // A source edge may lie on a sheet junction even when its endpoint is
    // balanced within this sheet. Include those endpoints in the shared
    // subdivision, so the other sheet can meet the actual source edge.
    for (const group of groups.values()) {
      currentGroup = group;
      group.junctionSource = new Map();
      const sheet = spec.graph.edges[group.sheetId];
      for (const projected of group.projected) {
        const from = group.points.get(key(projected.from)), to = group.points.get(key(projected.to));
        if (from[0] !== to[0] || from[1] !== to[1]) continue;
        for (const vertex of [sheet.a, sheet.b]) {
          const point = spec.graph.points[vertex], junction = junctions.get(`${group.region}:${vertex}`);
          if (!junction || from[0] !== Math.fround(point[0]) || from[1] !== Math.fround(point[1])) continue;
          junction.heights.add(from[2]); junction.heights.add(to[2]);
          let source = group.junctionSource.get(junction);
          if (!source) { source = { edges: new Map(), ordered: [] }; group.junctionSource.set(junction, source); }
          const low = Math.min(from[2], to[2]), high = Math.max(from[2], to[2]), id = `${low}:${high}`;
          if (source.edges.has(id)) fail('PARTITION_FAILED', 'Multiple source edges share a sheet junction interval', sheetDetails(group.sheetId));
          const entry = { projected, low, high, direction: Math.sign(to[2] - from[2]) };
          source.edges.set(id, entry); source.ordered.push(entry);
        }
      }
      for (const source of group.junctionSource.values()) {
        source.ordered.sort((a, b) => a.low - b.low || a.high - b.high);
        for (let i = 1; i < source.ordered.length; i++) {
          if (source.ordered[i].low < source.ordered[i-1].high) fail('PARTITION_FAILED', 'Overlapping source edges at a sheet junction', sheetDetails(group.sheetId));
        }
      }
    }
    // Use a common vertical subdivision at each graph junction. Every artificial
    // wall boundary must be paired by an oppositely directed incident wall.
    for (const junction of junctions.values()) junction.sorted = [...junction.heights].sort((a,b) => a-b);
    for (const group of groups.values()) {
      currentGroup = group;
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
          const project = group.project;
          // The seam imbalance is outgoing minus incoming, so close it in
          // the opposite direction along increasing height when active > 0.
          const from = active > 0 ? project(high) : project(low), to = active > 0 ? project(low) : project(high);
          const segment = `${heights[i]}:${heights[i+1]}`, wallDirection = active > 0 ? -1 : 1;
          const sourceEdges = group.junctionSource.get(junction);
          const source = sourceEdges?.edges.get(segment);
          if (!source && sourceEdges) {
            let lo = 0, hi = sourceEdges.ordered.length;
            while (lo < hi) {
              const mid = (lo + hi) >>> 1;
              if (sourceEdges.ordered[mid].low < heights[i+1]) lo = mid + 1; else hi = mid;
            }
            if (lo && sourceEdges.ordered[lo-1].high > heights[i]) fail('PARTITION_FAILED', 'Source edge requires subdivision at sheet junction', sheetDetails(group.sheetId));
          }
          if (source && source.direction === wallDirection) fail('PARTITION_FAILED', 'Source and wall have inconsistent junction winding', sheetDetails(group.sheetId));
          if (source && source.direction === -wallDirection) {
            // The source already owns this junction edge. Its opposite wall
            // would retrace it; the other sheet's cap closes against the
            // source instead. Do not discard either edge independently.
            group.cancelledJunctionSource ??= new Set();
            group.cancelledJunctionSource.add(source.projected);
          } else {
            group.projected.push({ from, to });
          }
          const value = junction.edges.get(segment) ?? { count: 0, sum: 0 };
          value.count++; value.sum += wallDirection; junction.edges.set(segment, value);
        }
        while (at < items.length) active += items[at++].value;
        if (active) fail('PARTITION_FAILED', 'Unclosed material interval at sheet junction', sheetDetails(group.sheetId));
      }
    }
    for (const group of groups.values()) if (group.cancelledJunctionSource) {
      group.projected = group.projected.filter(edge => !group.cancelledJunctionSource.has(edge));
    }
    currentGroup = undefined;
    for (const junction of junctions.values()) for (const [segment, value] of junction.edges) {
      currentJunction = junction;
      if (value.count !== 2 || value.sum !== 0) fail('PARTITION_FAILED', 'Unmatched finite sheet junction boundary', { vertexId: junction.vertex, region: junction.region, segment, value, point: spec.graph.points[junction.vertex] });
    }
      break;
      } catch (error) {
        if (!(error instanceof GeometryError) || error.code !== 'PARTITION_FAILED') throw error;
        const affected = currentGroup ? [currentGroup] : [...groups.values()].filter(group => {
          const sheet = spec.graph.edges[group.sheetId];
          return group.region === currentJunction?.region && (sheet.a === currentJunction.vertex || sheet.b === currentJunction.vertex);
        });
        if (!affected.length) throw error;
        for (const group of affected) warn(group, error.message);
      }
    }
    for (const group of groups.values()) {
      let output;
      try {
      check();
      if (!group.projected.length) continue;
      // Source boundaries are already serialized vertices. Do not let the
      // noder's proximity clustering collapse a real short boundary edge.
      let constructionTolerance = spec.constructionTolerance;
      if (!group.oblique) for (const edge of group.projected) {
        const length = Math.hypot(edge.to[0] - edge.from[0], edge.to[1] - edge.from[1]);
        constructionTolerance = Math.min(constructionTolerance, length / 8);
      }
      let result;
      try { result = stitchLocalSeams({ edges: group.projected, ledger, constructionTolerance, tolerance: spec.tolerance }); }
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
      // Noding must not snap away or subdivide any source or junction edge:
      // the already-written neighboring faces cannot share a changed boundary.
      if (boundary.size !== group.projected.length) fail('PARTITION_FAILED', 'Cap boundary does not match source seam', sheetDetails(group.sheetId));
      for (const edge of group.projected) {
        const a = key(edge.from), b = key(edge.to);
        if (boundary.get(pair(a,b)) !== sign(a,b)) fail('PARTITION_FAILED', 'Cap boundary does not match source seam', sheetDetails(group.sheetId));
      }
      let reverse;
      for (const triangle of triangles) {
        for (let i = 0; i < 3; i++) {
          const a = key(triangle[i]), b = key(triangle[(i+1)%3]), direction = boundary.get(pair(a,b));
          if (direction !== undefined) { const candidate = direction === sign(a,b); if (reverse !== undefined && reverse !== candidate) fail('PARTITION_FAILED', 'Inconsistent cap/source winding', sheetDetails(group.sheetId)); reverse = candidate; }
        }
      }
      if (reverse === undefined) fail('PARTITION_FAILED', 'Cap has no source boundary', sheetDetails(group.sheetId));
      output = new Float64Array(triangles.length * 9); let offset = 0;
      for (const triangle of triangles) {
        const points = triangle.map(p => group.points.get(key(p)));
        const order = reverse ? [0,2,1] : [0,1,2];
        for (const i of order) { output.set(points[i], offset); offset += 3; }
      }
      } catch (error) {
        if (!(error instanceof GeometryError) || error.code !== 'PARTITION_FAILED') throw error;
        warn(group, error.message);
        continue;
      }
      if (output.length) await writer.writeTriangles(group.region, output);
    }
    state = 'finished';
    return additional;
  }
  function dispose() { groups.clear(); contacts.clear(); boundaries.clear(); ledger.release(reservation); state = 'disposed'; }
  function stats() { return { ...counters }; }
  function warnings() { return capWarnings.map(item => ({ ...item })); }
  return { add, finish, dispose, stats, warnings };
}
