import { GeometryError } from './errors.js';
import { ResourceLedger } from './resources.js';
import { resolveSvgPaths } from '../svg/simple-svg.js';
import { buildFloatClearance, classifyClearance } from './float-clearance.js';
import { buildFloatArrangement } from './float-cut-arrangement.js';

const fail = (code, message, details) => { throw new GeometryError(code, message, details); };
const equal = (a,b) => a[0] === b[0] && a[1] === b[1];

// Liang–Barsky clipping in local XY coordinates; no infinite knife extension.
function clipSegment(from, to, bounds) {
  const origin = bounds.min, width = bounds.max[0] - origin[0], height = bounds.max[1] - origin[1];
  const x = from[0] - origin[0], y = from[1] - origin[1], dx = to[0] - from[0], dy = to[1] - from[1];
  let start = 0, end = 1;
  for (const [p,q] of [[-dx,x],[dx,width-x],[-dy,y],[dy,height-y]]) {
    if (p === 0) { if (q < 0) return null; continue; }
    const t = q / p;
    if (p < 0) { if (t > end) return null; start = Math.max(start,t); }
    else { if (t < start) return null; end = Math.min(end,t); }
  }
  if (!(end > start)) return null;
  const point = t => [Math.max(bounds.min[0],Math.min(bounds.max[0],from[0] + t*dx)), Math.max(bounds.min[1],Math.min(bounds.max[1],from[1] + t*dy))];
  return [point(start),point(end)];
}

function buildSnapshotGeometry(paths, bounds, clearance, constructionTolerance, ledger) {
  const retained = Symbol('candidate-geometry'), indexReservation = Symbol('float-clearance-index');
  try {
    ledger.track(retained, paths);
    const segments = [];
    for (const path of paths) for (let i = 0; i < pointsCount(path); i++) {
      const a = path.points[i], b = path.points[(i + 1) % path.points.length];
      if (Math.hypot(b[0]-a[0],b[1]-a[1]) <= constructionTolerance) fail('INVALID_SVG', `Path ${path.id} contains a collapsed segment`, { pathId: path.id });
      const clipped = clipSegment(a,b,bounds);
      if (clipped) segments.push({ from: clipped[0], to: clipped[1], knife: true, pathIds: [path.id] });
    }
    const buffered = clearance > 0 ? buildFloatClearance({ paths, bounds, clearance, constructionTolerance, ledger }) : { primitives: [], segments: [] };
    ledger.track(retained, { paths, segments, buffered });
    ledger.reserve(indexReservation, 65536 + buffered.primitives.length * 256);
    return buildFloatArrangement({ bounds, segments: [...segments, ...buffered.segments], ledger, constructionTolerance,
      classifyRemoved: point => clearance > 0 && classifyClearance(point, buffered.primitives) });
  } finally { ledger.release(indexReservation); ledger.release(retained); }
}

function boundaryCollapses(graph, bounds, clearance, constructionTolerance) {
  const ids = [];
  graph.edges.forEach((edge, id) => {
    if (!(clearance > 0 ? edge.buffer : edge.knife)) return;
    const a = graph.points[edge.a], b = graph.points[edge.b];
    if (Math.hypot(b[0] - a[0], b[1] - a[1]) <= constructionTolerance) return;
    for (let axis = 0; axis < 2; axis++) {
      if (Math.abs(b[1-axis] - a[1-axis]) <= constructionTolerance) continue;
      for (const wall of [bounds.min[axis], bounds.max[axis]]) {
        if (Math.fround(a[axis]) === Math.fround(wall) && Math.fround(b[axis]) === Math.fround(wall)) {
          ids.push(id);
          return;
        }
      }
    }
  });
  return ids;
}

const directions = [[1,0],[-1,0],[0,1],[0,-1],[Math.SQRT1_2,Math.SQRT1_2],[-Math.SQRT1_2,Math.SQRT1_2],[Math.SQRT1_2,-Math.SQRT1_2],[-Math.SQRT1_2,-Math.SQRT1_2]];

/** Build a cloneable float-only planar snapshot, without inspecting 3D facets. */
export async function prepareCut({ revision, modelId, bounds, svgText, svgTransform, tolerance = 0.05, clearance = 0, ledger = new ResourceLedger() }) {
  if (!bounds || !Array.isArray(bounds.min) || !Array.isArray(bounds.max) || bounds.min.length !== 3 || bounds.max.length !== 3 || !bounds.min.every(Number.isFinite) || !bounds.max.every(Number.isFinite) || !Number.isFinite(tolerance) || tolerance <= 0 || !Number.isFinite(clearance) || clearance < 0) fail('PRECISION_LIMIT', 'Cut bounds or precision parameters are invalid');
  const spans = bounds.max.map((value,i) => value - bounds.min[i]), maxSpan = Math.max(...spans), maxAbsCoordinate = Math.max(...bounds.min.map(Math.abs), ...bounds.max.map(Math.abs));
  if (!Number.isFinite(maxSpan) || spans.some(value => !(value > 0))) fail('PRECISION_LIMIT', 'Cut bounds are degenerate or unrepresentable');
  const constructionTolerance = Math.max(maxSpan * 1e-9, maxAbsCoordinate * 32 * Number.EPSILON, Number.MIN_VALUE * 1024);
  if (!Number.isFinite(constructionTolerance) || tolerance < 8 * constructionTolerance || clearance > 0 && clearance < 8 * constructionTolerance) fail('PRECISION_LIMIT', 'Requested tolerance or clearance is below construction precision');
  const reservation = Symbol('float-cut-preparation'), retained = Symbol('float-cut-snapshot');
  ledger.reserve(reservation, Math.max(65536, typeof svgText === 'string' ? svgText.length * 8 : 0));
  try {
    const resolved = resolveSvgPaths(svgText, { modelBounds: bounds, svgTransform, tolerance });
    const originalPaths = resolved.paths.map(path => {
      const points = [];
      for (const value of path.points) {
        if (!Array.isArray(value) || value.length !== 2 || !value.every(Number.isFinite)) fail('INVALID_SVG', `Path ${path.id} contains a nonfinite coordinate`, { pathId: path.id });
        const point = value.map(v => v === 0 ? 0 : v);
        if (!points.length || !equal(point, points.at(-1))) points.push(point);
      }
      if (path.closed && points.length > 1 && equal(points[0],points.at(-1))) points.pop();
      if (points.length < 2 || path.closed && points.length < 3) fail('INVALID_SVG', `Path ${path.id} is collapsed`, { pathId: path.id });
      return { id: path.id, closed: path.closed, points };
    });
    let paths = originalPaths;
    let arrangement = buildSnapshotGeometry(paths, bounds, clearance, constructionTolerance, ledger);
    ledger.track(retained, { paths, arrangement });
    const offendingEdgeIds = boundaryCollapses(arrangement.graph, bounds, clearance, constructionTolerance);
    let approximation = { offsetX: 0, offsetY: 0, distance: 0 };
    if (offendingEdgeIds.length) {
      const budget = tolerance / 4;
      let found = false;
      candidate: for (const fraction of [0.25, 0.5, 0.75, 1]) for (const [dx,dy] of directions) {
        const offsetX = budget * fraction * dx, offsetY = budget * fraction * dy;
        const candidatePaths = originalPaths.map(path => ({ ...path, points: path.points.map(([x,y]) => [x + offsetX, y + offsetY]) }));
        let candidate;
        try { candidate = buildSnapshotGeometry(candidatePaths, bounds, clearance, constructionTolerance, ledger); }
        catch (error) {
          if (error.code === 'PARTITION_FAILED' && ['float-cut-arrangement', 'local-seam-noding'].includes(error.details?.stage)) continue;
          throw error;
        }
        if (boundaryCollapses(candidate.graph, bounds, clearance, constructionTolerance).length) continue;
        paths = candidatePaths;
        arrangement = candidate;
        approximation = { offsetX, offsetY, distance: Math.hypot(offsetX, offsetY) };
        found = true;
        break candidate;
      }
      if (!found) fail('PRECISION_LIMIT', 'Unable to separate cutting boundaries from STL bounds within the adjustment budget', { stage: 'prepare-cut', budget, offendingEdgeIds });
    }
    const snapshot = { revision, modelId, bounds: { min: bounds.min.slice(), max: bounds.max.slice() }, tolerance, constructionTolerance, clearance,
      viewBox: resolved.viewBox, svgTransform: resolved.svgTransform, paths, approximation, graph: arrangement.graph, regions: arrangement.regions, bufferContours: arrangement.bufferContours };
    ledger.track(retained, snapshot);
    return snapshot;
  } finally { ledger.release(retained); ledger.release(reservation); }
}
function pointsCount(path) { return path.points.length - (path.closed ? 0 : 1); }
