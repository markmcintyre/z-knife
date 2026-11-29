import { prepareCut } from '../geometry/prepare-cut.js';
import { runDirectCut } from '../geometry/practical-cut.js';
import { GeometryError } from '../geometry/errors.js';
import { isObjFile, visitSourceFacets } from '../geometry/source-reader.js';
import { createWorkspace } from '../geometry/workspace.js';
import { ResourceLedger } from '../geometry/resources.js';


self.addEventListener('message', async event => {
  const { id, type, ...payload } = event.data || {};
  try {
    if (type !== 'prepare' && type !== 'cut' && type !== 'load') throw new GeometryError('PARTITION_FAILED', `Unsupported worker request: ${type}`);
    const onProgress = ({ stage, completed, total, counts, profile }) => self.postMessage({ id, type: 'progress', stage, completed, total, ...(counts ? { counts } : {}), ...(profile ? { profile } : {}) });
    if (type === 'load') {
      if (!(payload.file instanceof Blob)) throw new GeometryError('INVALID_STL', 'Load requires an STL file');
      const chunks = [];
      const bounds = { min: [Infinity, Infinity, Infinity], max: [-Infinity, -Infinity, -Infinity] };
      const workspace = isObjFile(payload.file)
        ? await createWorkspace({ sessionId: payload.sessionId, operationId: payload.operationId })
        : null;
      let decoded;
      try {
        decoded = await visitSourceFacets(payload.file, {
          workspace,
          onProgress,
          onBatch(positions) {
            for (let i = 0; i < positions.length; i++) {
              const axis = i % 3;
              bounds.min[axis] = Math.min(bounds.min[axis], positions[i]);
              bounds.max[axis] = Math.max(bounds.max[axis], positions[i]);
            }
            chunks.push({ positions: Float32Array.from(positions) });
          },
        });
        decoded.previewTriangles = decoded.triangles;
        decoded.previewReduced = false;
      } finally {
        await workspace?.remove();
      }
      const { triangles, previewTriangles, previewReduced } = decoded;
      self.postMessage({ id, ok: true, result: { chunks, metadata: { bounds, triangles, previewTriangles, previewReduced } } },
        chunks.map(chunk => chunk.positions.buffer));
      return;
    }
    if (type === 'cut') onProgress({ stage: 'initializing' });
    let result;
    if (type === 'prepare') {
      result = await prepareCut({ ...payload, ledger: new ResourceLedger({ budget: payload.resourceBudget }) });
    } else {
      result = await runDirectCut({ ...payload, onProgress });
    }
    self.postMessage({ id, ok: true, result });
  } catch (error) {
    self.postMessage({ id, ok: false, error: { code: error?.code || 'PARTITION_FAILED', message: error instanceof Error ? error.message : String(error), details: error?.details || {}, ...(error?.profile ? { profile: error.profile } : {}) } });
  }
});
