import { prepareCut } from '../src/geometry/prepare-cut.js';
import { runDirectCut } from '../src/geometry/practical-cut.js';

self.onmessage = async ({ data }) => {
  if (data.type === 'ready') { self.postMessage({ type: 'ready' }); return; }
  const { file, config, sessionId, operationId } = data;
  try {
    const { min, max } = config.fixture.bounds;
    const width = max[0] - min[0], height = max[1] - min[1];
    const pad = Math.max(width, height) * 0.1, cx = (min[0] + max[0]) / 2, cy = (min[1] + max[1]) / 2;
    const vertical = x => `M${x} ${min[1] - pad} L${x} ${max[1] + pad}`;
    const paths = config.workload === '34cut' ? Array.from({ length: 34 }, (_, i) => vertical(min[0] + width * (i + 1) / 35)) : config.workload === 'crossing' ? [vertical(cx), `M${min[0] - pad} ${cy} L${max[0] + pad} ${cy}`] : [vertical(config.workload === 'outside' ? max[0] + pad : cx)];
    const svgText = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${min[0]} ${min[1]} ${width} ${height}">${paths.map((d, i) => `<path id="cut${i}" d="${d}"/>`).join('')}</svg>`;
    const setupStart = performance.now();
    const spec = await prepareCut({ revision: 1, modelId: config.fixtureKey, bounds: config.fixture.bounds, svgText, tolerance: 0.05, clearance: config.clearance });
    const setupMs = performance.now() - setupStart;
    const result = await runDirectCut({ file, spec, resourceBudget: config.resourceBudget, sessionId, operationId, profile: config.profile, batchTriangles: config.batchTriangles, classifier: config.classifier, gpuBufferSets: config.gpuBufferSets, onProgress: progress => self.postMessage({ type: 'progress', progress }) });
    self.postMessage({ type: 'result', result: { ...result, setupMs } });
  } catch (error) {
    self.postMessage({ type: 'error', error: { message: error?.message ?? String(error), code: error?.code ?? null, details: error?.details ?? null, profile: error?.profile ?? null, stack: error?.stack ?? null } });
  }
};
