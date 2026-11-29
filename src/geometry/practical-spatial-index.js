import { GeometryError } from './errors.js';
import { ResourceLedger } from './resources.js';

const fail = (message) => { throw new GeometryError('PRECISION_LIMIT', message); };
const overlaps = (a, minX, minY, maxX, maxY) => a.minX <= maxX && a.maxX >= minX && a.minY <= maxY && a.maxY >= minY;
// Conservative segment/rectangle contact; callers inflate the rectangle by
// construction tolerance before candidate queries.
function segmentBox(a, b, x0, y0, x1, y1) {
  let lo = 0, hi = 1, delta = b[0] - a[0];
  if (delta === 0) { if (a[0] < x0 || a[0] > x1) return false; }
  else { const first=(x0-a[0])/delta, second=(x1-a[0])/delta; lo=Math.max(lo,Math.min(first,second)); hi=Math.min(hi,Math.max(first,second)); }
  delta = b[1] - a[1];
  if (delta === 0) { if (a[1] < y0 || a[1] > y1) return false; }
  else { const first=(y0-a[1])/delta, second=(y1-a[1])/delta; lo=Math.max(lo,Math.min(first,second)); hi=Math.min(hi,Math.max(first,second)); }
  if (lo > hi + 32 * Number.EPSILON) return false;
  return true;
}

/** An operation-owned index over the arrangement, never over source facets. */
export function createPracticalSpatialIndex({ spec, ledger = new ResourceLedger() }) {
  const points = spec?.graph?.points, edges = spec?.graph?.edges, regions = spec?.regions;
  const min = spec?.bounds?.min, max = spec?.bounds?.max, tolerance = spec?.constructionTolerance;
  if (!Array.isArray(points) || !Array.isArray(edges) || !Array.isArray(regions) ||
      !Array.isArray(min) || !Array.isArray(max) || min.length < 2 || max.length < 2 ||
      ![min[0], min[1], max[0], max[1], tolerance].every(Number.isFinite) ||
      !(max[0] > min[0]) || !(max[1] > min[1]) || !(tolerance > 0)) fail('Invalid practical spatial index snapshot');
  const scale = Math.max(...max.map((v, i) => v - min[i]));
  if (!(scale > 0) || !Number.isFinite(scale)) fail('Unrepresentable spatial index bounds');
  const gridSize = 128;
  const width = Math.max(1, Math.ceil((max[0] - min[0]) / scale * gridSize));
  const height = Math.max(1, Math.ceil((max[1] - min[1]) / scale * gridSize));
  const errorBound = 32 * 2 ** -23 + tolerance / scale;
  const cuttingEdge = edge => !edge.bounds && (edge.buffer || (!(spec.clearance > 0) && edge.knife));
  const key = Symbol('practical spatial index');
  let disposed = false;
  const estimate = 262144 + edges.length * 536 + regions.length * 128 + width * height * 20;
  if (!Number.isSafeInteger(estimate)) throw new GeometryError('RESOURCE_LIMIT', 'Spatial index exceeds addressable memory');
  ledger.reserve(key, estimate);
  try {
    const sides = edges.map(() => [-1, -1]);
    const byId = new Map();
    for (const region of regions) {
      if (!Number.isInteger(region.id) || region.id < 0 || region.id > 0x7fffffff || byId.has(region.id) || !Array.isArray(region.boundarySegments)) fail('Invalid spatial index region');
      byId.set(region.id, region.removed ? -2 : region.id);
      for (const segment of region.boundarySegments) {
        const edge = edges[segment.edge];
        if (!edge || !(segment.from === edge.a && segment.to === edge.b || segment.from === edge.b && segment.to === edge.a)) fail('Invalid spatial index boundary');
        const side = segment.from === edge.a ? 0 : 1;
        if (sides[segment.edge][side] !== -1 && sides[segment.edge][side] !== region.id) fail('Conflicting spatial index boundaries');
        sides[segment.edge][side] = region.id;
      }
    }
    const boxes = edges.map(edge => {
      const a = points[edge.a], b = points[edge.b];
      if (!Array.isArray(a) || !Array.isArray(b) || ![a[0], a[1], b[0], b[1]].every(Number.isFinite)) fail('Invalid spatial index edge');
      return { minX: Math.min(a[0], b[0]), minY: Math.min(a[1], b[1]), maxX: Math.max(a[0], b[0]), maxY: Math.max(a[1], b[1]) };
    });
    // A median BVH avoids duplicating long segments into unbounded grid buckets.
    function build(ids) {
      if (!ids.length) return null;
      let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
      for (const id of ids) { const b = boxes[id]; minX = Math.min(minX, b.minX); minY = Math.min(minY, b.minY); maxX = Math.max(maxX, b.maxX); maxY = Math.max(maxY, b.maxY); }
      const node = { minX, minY, maxX, maxY };
      if (ids.length <= 8) node.ids = ids;
      else {
        const x = maxX - minX >= maxY - minY;
        ids.sort((a, b) => x ? (boxes[a].minX - boxes[b].minX || boxes[a].maxX - boxes[b].maxX) : (boxes[a].minY - boxes[b].minY || boxes[a].maxY - boxes[b].maxY));
        const mid = ids.length >> 1;
        node.left = build(ids.slice(0, mid)); node.right = build(ids.slice(mid));
      }
      return node;
    }
    const root = build(edges.map((_, i) => i));
    function visit(node, x0, y0, x1, y1, callback) {
      if (!node || !overlaps(node, x0, y0, x1, y1)) return;
      if (node.ids) { for (const id of node.ids) if (overlaps(boxes[id], x0, y0, x1, y1) && segmentBox(points[edges[id].a], points[edges[id].b], x0, y0, x1, y1)) callback(id); }
      else { visit(node.left, x0, y0, x1, y1, callback); visit(node.right, x0, y0, x1, y1, callback); }
    }
    function assertLive() { if (disposed) throw new GeometryError('RESOURCE_LIMIT', 'Spatial index has been disposed'); }
    function queryBounds(minX, minY, maxX, maxY) {
      assertLive();
      if (![minX, minY, maxX, maxY].every(Number.isFinite) || minX > maxX || minY > maxY) fail('Invalid spatial query bounds');
      const result = [];
      visit(root, minX - tolerance, minY - tolerance, maxX + tolerance, maxY + tolerance, id => {
        if (cuttingEdge(edges[id])) result.push(id);
      });
      return result;
    }
    function locate(x, y) {
      assertLive();
      if (!Number.isFinite(x) || !Number.isFinite(y) || x < min[0] || x > max[0] || y < min[1] || y > max[1]) return -1;
      // A retained fragment can project onto the outer model boundary. Move
      // only that sample inward, and only if no cutting boundary meets the
      // swept rectangle; its planar region is then unchanged.
      if (x === min[0] || x === max[0] || y === min[1] || y === max[1]) {
        const insetX = Math.min((max[0] - min[0]) / 4, 2 * tolerance), insetY = Math.min((max[1] - min[1]) / 4, 2 * tolerance);
        const nextX = Math.max(min[0] + insetX, Math.min(max[0] - insetX, x));
        const nextY = Math.max(min[1] + insetY, Math.min(max[1] - insetY, y));
        let cuttingContact = false;
        visit(root, Math.min(x,nextX)-tolerance, Math.min(y,nextY)-tolerance, Math.max(x,nextX)+tolerance, Math.max(y,nextY)+tolerance, id => {
          if (cuttingEdge(edges[id])) cuttingContact = true;
        });
        if (!cuttingContact) { x = nextX; y = nextY; }
      }
      // Boundary proximity is deliberately ambiguous, including point and tangent contacts.
      let contact = false;
      visit(root, x - tolerance, y - tolerance, x + tolerance, y + tolerance, id => {
        const edge = edges[id], a = points[edge.a], b = points[edge.b];
        if (!edge.bounds && !cuttingEdge(edge)) return;
        const dx = (b[0] - a[0]) / scale, dy = (b[1] - a[1]) / scale;
        const px = (x - a[0]) / scale, py = (y - a[1]) / scale, length2 = dx * dx + dy * dy;
        const t = length2 ? Math.max(0, Math.min(1, (px * dx + py * dy) / length2)) : 0;
        if (Math.hypot(px - t * dx, py - t * dy) <= tolerance / scale) contact = true;
      });
      if (contact) return -1;
      // A ray can hit an arrangement junction exactly, even when the sample
      // itself is well inside a region. Try the opposite and perpendicular
      // rays when that junction has conflicting incident face labels.
      function ray(axis, forward) {
        let nearest = Infinity, region = -1, ambiguous = false;
        const along = axis === 0 ? x : y, across = axis === 0 ? y : x;
        const end = forward ? max[axis] : min[axis];
        const x0 = axis === 0 ? Math.min(along, end) : x;
        const x1 = axis === 0 ? Math.max(along, end) : x;
        const y0 = axis === 1 ? Math.min(along, end) : y;
        const y1 = axis === 1 ? Math.max(along, end) : y;
        visit(root, x0, y0, x1, y1, id => {
          const edge = edges[id], a = points[edge.a], b = points[edge.b];
          const other = 1 - axis;
          if ((a[other] > across) === (b[other] > across)) return;
          const crossing = a[axis] + (b[axis] - a[axis]) * ((across - a[other]) / (b[other] - a[other]));
          const distance = forward ? crossing - along : along - crossing;
          if (distance < 0) return;
          const increasing = b[other] > a[other];
          const side = axis === 0 ? (increasing === forward ? 0 : 1) : (increasing === forward ? 1 : 0);
          const candidate = sides[id][side];
          if (distance < nearest - tolerance) { nearest = distance; region = candidate; ambiguous = false; }
          else if (distance <= nearest + tolerance) {
            if (candidate !== region) ambiguous = true;
            nearest = Math.min(nearest, distance);
          }
        });
        return ambiguous || !byId.has(region) ? -1 : byId.get(region);
      }
      for (const [axis, forward] of [[0, true], [0, false], [1, true], [1, false]]) {
        const region = ray(axis, forward);
        if (region !== -1) return region;
      }
      return -1;
    }
    const labels = new Int32Array(width * height), clipCells = new Int32Array(width * height * 4);
    const clipEdges = new Float32Array(edges.length * 4), clipSides = new Int32Array(edges.length * 2);
    clipCells.fill(-1); clipSides.fill(-1);
    for (let id = 0; id < edges.length; id++) {
      const edge = edges[id], a = points[edge.a], b = points[edge.b], at = id * 4;
      clipEdges[at] = (a[0] - min[0]) / scale; clipEdges[at + 1] = (a[1] - min[1]) / scale;
      clipEdges[at + 2] = (b[0] - min[0]) / scale; clipEdges[at + 3] = (b[1] - min[1]) / scale;
      if (cuttingEdge(edge)) {
        clipSides[id * 2] = byId.get(sides[id][0]) ?? -1;
        clipSides[id * 2 + 1] = byId.get(sides[id][1]) ?? -1;
      }
    }
    const cell = scale / gridSize;
    for (let iy = 0; iy < height; iy++) for (let ix = 0; ix < width; ix++) {
      const x0 = min[0] + ix * cell, y0 = min[1] + iy * cell;
      const x1 = min[0] + (ix + 1) * cell, y1 = min[1] + (iy + 1) * cell;
      let boundary = x1 > max[0] || y1 > max[1], clips = [];
      visit(root, x0 - tolerance, y0 - tolerance, x1 + tolerance, y1 + tolerance, id => {
        if (edges[id].bounds || cuttingEdge(edges[id])) boundary = true;
        // Ignore a non-cutting arrangement edge only when both adjacent faces
        // have the same output label (e.g. a knife inside a clearance strip).
        if (!edges[id].bounds) {
          const left = byId.get(sides[id][0]), right = byId.get(sides[id][1]);
          if ((cuttingEdge(edges[id]) || left === undefined || right === undefined || left !== right) && clips.length <= 4) clips.push(id);
        }
      });
      labels[iy * width + ix] = boundary ? -1 : locate(x0 + cell / 2, y0 + cell / 2);
      const offset = (iy * width + ix) * 4;
      if (clips.length > 4) clipCells[offset] = -2;
      else for (let k = 0; k < clips.length; k++) clipCells[offset + k] = clips[k];
    }
    const gpuSnapshot = { originX: min[0], originY: min[1], scale, gridSize, width, height, labels, errorBound, clipCells, clipEdges, clipSides };
    function classifyBatch(positions, ambiguous = null) {
      assertLive();
      if (!(positions instanceof Float64Array) || positions.length % 9) fail('Invalid triangle positions');
      if (ambiguous !== null && (!(ambiguous instanceof Int32Array) || ambiguous.length !== positions.length / 9)) fail('Invalid ambiguity labels');
      const result = ambiguous ?? new Int32Array(positions.length / 9);
      for (let i = 0, j = 0; i < positions.length; i += 9, j++) {
        if (ambiguous && result[j] !== -1) continue;
        const x0 = positions[i], y0 = positions[i + 1], x1 = positions[i + 3], y1 = positions[i + 4], x2 = positions[i + 6], y2 = positions[i + 7];
        if (!Number.isFinite(x0) || !Number.isFinite(y0) || !Number.isFinite(positions[i + 2]) ||
            !Number.isFinite(x1) || !Number.isFinite(y1) || !Number.isFinite(positions[i + 5]) ||
            !Number.isFinite(x2) || !Number.isFinite(y2) || !Number.isFinite(positions[i + 8])) fail('Nonfinite triangle position');
        const loX = Math.min(x0, x1, x2), hiX = Math.max(x0, x1, x2), loY = Math.min(y0, y1, y2), hiY = Math.max(y0, y1, y2);
        if (loX < min[0] || hiX > max[0] || loY < min[1] || hiY > max[1]) { result[j] = -1; continue; }
        const gx0 = Math.max(0, Math.min(width - 1, Math.floor((loX - min[0]) / scale * gridSize)));
        const gx1 = Math.max(0, Math.min(width - 1, Math.floor((hiX - min[0]) / scale * gridSize)));
        const gy0 = Math.max(0, Math.min(height - 1, Math.floor((loY - min[1]) / scale * gridSize)));
        const gy1 = Math.max(0, Math.min(height - 1, Math.floor((hiY - min[1]) / scale * gridSize)));
        const label = labels[gy0 * width + gx0];
        let uniform = label !== -1;
        for (let gy = gy0; uniform && gy <= gy1; gy++) for (let gx = gx0; gx <= gx1; gx++) {
          if (labels[gy * width + gx] !== label) { uniform = false; break; }
        }
        if (uniform) { result[j] = label; continue; }
        let candidate = false;
        visit(root, loX - tolerance, loY - tolerance, hiX + tolerance, hiY + tolerance, id => {
          if (cuttingEdge(edges[id])) candidate = true;
        });
        if (candidate) { result[j] = -1; continue; }
        let sampleX = x0 + (x1 - x0) / 3 + (x2 - x0) / 3;
        let sampleY = y0 + (y1 - y0) / 3 + (y2 - y0) / 3;
        // A vertical facet can project entirely onto the model bounding box.
        // Move its sample inward only after checking the swept area for cuts.
        const insetX = Math.max(min[0] + 2 * tolerance, Math.min(max[0] - 2 * tolerance, sampleX));
        const insetY = Math.max(min[1] + 2 * tolerance, Math.min(max[1] - 2 * tolerance, sampleY));
        if (insetX !== sampleX || insetY !== sampleY) {
          visit(root, Math.min(sampleX, insetX) - tolerance, Math.min(sampleY, insetY) - tolerance,
            Math.max(sampleX, insetX) + tolerance, Math.max(sampleY, insetY) + tolerance, id => {
              if (cuttingEdge(edges[id])) candidate = true;
            });
          sampleX = insetX; sampleY = insetY;
        }
        result[j] = candidate ? -1 : locate(sampleX, sampleY);
      }
      return result;
    }
    return { classifyBatch, queryBounds, locate, gpuSnapshot, dispose() { if (!disposed) { disposed = true; ledger.release(key); } } };
  } catch (error) { ledger.release(key); throw error; }
}
