import test from 'node:test';
import assert from 'node:assert/strict';
import { formatDiagnosticsReport } from '../src/app/format.js';

test('failure report includes model, stage and resource estimate', () => {
  const report = formatDiagnosticsReport({ status: 'error', revision: 4, modelId: 'model-2',
    error: { code: 'RESOURCE_LIMIT', stage: 'importing-model', message: 'budget exceeded',
      details: { budget: 8589934592, estimatedTotalBytes: 9000000000, allocation: 'mesh-import-construction' } },
    input: { triangles: 7254642, vertices: 3627323 },
  });
  assert.match(report, /status: error/);
  assert.match(report, /input triangles: 7254642/);
  assert.match(report, /stage: importing-model/);
  assert.match(report, /mesh-import-construction/);
  assert.match(report, /9000000000/);
});
