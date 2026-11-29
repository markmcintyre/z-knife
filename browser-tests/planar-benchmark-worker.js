import { resolveSvgPaths } from '../src/svg/simple-svg.js';
import { runPlanarReference } from './planar-reference.js';

self.onmessage = async ({ data }) => {
  if (data.type === 'ready') { self.postMessage({ type: 'ready' }); return; }
  const { file, config, sessionId, operationId } = data;
  try {
    const { min, max } = config.fixture.bounds;
    const width = max[0] - min[0], height = max[1] - min[1];
    const cx = min[0] + width / 2, pad = Math.max(width, height) * 0.1;
    const svgText = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${min[0]} ${-max[1]} ${width} ${height}"><path id="cut" d="M${cx} ${-(min[1] - pad)} L${cx} ${-(max[1] + pad)}"/></svg>`;
    const setupStart = performance.now();
    const resolved = resolveSvgPaths(svgText, { modelBounds: config.fixture.bounds, tolerance: 0.05 });
    const path = resolved.paths[0];
    if (resolved.paths.length !== 1 || path.closed || path.points.length !== 2) throw new Error('Expected one straight SVG path');
    const [a, b] = path.points, dx = b[0] - a[0], dy = b[1] - a[1], length = Math.hypot(dx, dy);
    if (!(length > 0)) throw new Error('Degenerate benchmark plane');
    let normal = [-dy / length, dx / length];
    if (normal[0] < 0) normal = normal.map(x => -x);
    const plane = { normal, offset: normal[0] * a[0] + normal[1] * a[1], bounds: config.fixture.bounds, tolerance: 0.05 };
    const setupMs = performance.now() - setupStart;
    const result = await runPlanarReference({ file, plane, clearance: config.clearance, batchTriangles: config.batchTriangles, resourceBudget: config.resourceBudget, sessionId, operationId, profile: config.profile, onProgress: progress => self.postMessage({ type: 'progress', progress }) });
    if (result.pieces.length !== 2) throw new Error(`Expected two published STL files, got ${result.pieces.length}`);
    self.postMessage({ type: 'result', result: { ...result, setupMs, plane } });
  } catch (error) {
    self.postMessage({ type: 'error', error: { message: error?.message ?? String(error), code: error?.code ?? null, stack: error?.stack ?? null } });
  }
};
