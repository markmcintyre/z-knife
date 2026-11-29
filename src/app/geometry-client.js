import { GeometryError } from '../geometry/errors.js';
import { isObjFile } from '../geometry/source-reader.js';
import { removeOperation } from '../geometry/workspace.js';

export class GeometryClient {
  constructor({ workerFactory = () => new Worker(new URL('../workers/geometry-worker.js', import.meta.url), { type: 'module' }) } = {}) {
    this.workerFactory = workerFactory;
    this.worker = null;
    this.nextRequestId = 1;
    this.active = null;
  }

  createWorker() {
    const worker = this.workerFactory();
    this.worker = worker;
    worker.addEventListener('message', event => {
      if (this.worker !== worker || !this.active || this.active.id !== event.data?.id) return;
      const { type, ok, result, error, stage, completed, total, counts, profile } = event.data;
      if (type === 'progress') {
        if (typeof stage !== 'string' || !stage) {
          this.settle(new GeometryError('PARTITION_FAILED', 'Geometry worker returned malformed progress'));
          return;
        }
        try { this.active.onProgress?.({ stage, completed, total, ...(counts ? { counts } : {}), ...(profile ? { profile } : {}) }); }
        catch (callbackError) { this.settle(new GeometryError('PARTITION_FAILED', callbackError instanceof Error ? callbackError.message : String(callbackError))); }
        return;
      }
      if (type !== undefined || typeof ok !== 'boolean' || (ok && !Object.hasOwn(event.data, 'result')) ||
          (!ok && (!error || typeof error !== 'object'))) {
        this.settle(new GeometryError('PARTITION_FAILED', 'Geometry worker returned a malformed response'));
        return;
      }
      const failure = ok ? null : new GeometryError(error?.code || 'PARTITION_FAILED', error?.message || 'Geometry worker failed', error?.details || {});
      if (failure && error?.profile) failure.profile = error.profile;
      this.settle(failure, result);
    });
    worker.addEventListener('error', event => {
      if (this.worker === worker) this.settle(new GeometryError('PARTITION_FAILED', event.message || 'Geometry worker failed'));
    });
    worker.addEventListener('messageerror', () => {
      if (this.worker === worker) this.settle(new GeometryError('PARTITION_FAILED', 'Geometry worker returned an unserializable response'));
    });
    return worker;
  }

  request(type, payload, transfer = [], onProgress, cleanup = null) {
    if (this.active) return Promise.reject(new GeometryError('BUSY', 'A geometry request is already running'));
    return new Promise((resolve, reject) => {
      const id = this.nextRequestId++;
      this.active = { id, resolve, reject, onProgress, cleanup };
      try {
        const worker = this.worker || this.createWorker();
        worker.postMessage({ ...payload, id, type }, transfer);
      } catch (error) {
        this.settle(new GeometryError(error?.code || 'PARTITION_FAILED', error instanceof Error ? error.message : String(error)));
      }
    });
  }

  prepare(options) { return this.request('prepare', options); }

  load({ file, onProgress }) {
    if (this.active) return Promise.reject(new GeometryError('BUSY', 'A geometry request is already running'));
    if (!(file instanceof Blob)) return Promise.reject(new GeometryError('INVALID_STL', 'Load requires an STL file'));
    const operation = isObjFile(file) ? { sessionId: crypto.randomUUID(), operationId: crypto.randomUUID() } : null;
    return this.request('load', { file, ...operation }, [], onProgress, operation);
  }

  cut({ file, spec, modelTransform, resourceBudget, sessionId, operationId, onProgress, profile = false, diagnostics = false }) {
    if (this.active) return Promise.reject(new GeometryError('BUSY', 'A geometry request is already running'));
    if (!(file instanceof Blob)) return Promise.reject(new GeometryError('INVALID_STL', 'Cut requires an STL file'));
    return this.request('cut', { file, spec, modelTransform, resourceBudget, sessionId, operationId, profile, diagnostics }, [], onProgress);
  }

  settle(error, result) {
    const active = this.active;
    this.active = null;
    this.worker?.terminate();
    this.worker = null;
    if (!active) return;
    if (active.cleanup && error) {
      removeOperation(active.cleanup).then(() => active.reject(error), cleanupError => active.reject(cleanupError));
    } else if (error) active.reject(error); else active.resolve(result);
  }

  cancel() { this.settle(new GeometryError('CANCELLED', 'Geometry operation cancelled')); }
  terminate() { this.cancel(); }
}
