import { GeometryError } from './errors.js';
import { ResourceLedger } from './resources.js';

const RECORD = 50, HEADER = 84, BUFFER = RECORD * 4096, MAX_CACHES = 16;
const fail = (code, message) => { throw new GeometryError(code, message, { stage: 'streaming-stl-writer' }); };

function scaledNormal(positions, offset, quantize = false) {
  const value = i => quantize ? Math.fround(positions[offset + i]) : positions[offset + i];
  const ax = value(0), ay = value(1), az = value(2);
  const ux = value(3) - ax, uy = value(4) - ay, uz = value(5) - az;
  const vx = value(6) - ax, vy = value(7) - ay, vz = value(8) - az;
  const scale = Math.max(Math.abs(ux), Math.abs(uy), Math.abs(uz), Math.abs(vx), Math.abs(vy), Math.abs(vz));
  if (!scale || !Number.isFinite(scale)) return [0, 0, 0];
  return [(uy / scale) * (vz / scale) - (uz / scale) * (vy / scale),
    (uz / scale) * (vx / scale) - (ux / scale) * (vz / scale),
    (ux / scale) * (vy / scale) - (uy / scale) * (vx / scale)];
}

/** Operation-private, bounded-buffer binary STL output. dispose() removes its files,
 * including finished files; keep the writer alive until publication has completed. */
export function createStreamingStlWriter({ workspace, ledger = new ResourceLedger(), signal, collectBounds = false }) {
  if (!workspace || ['append', 'writeAt', 'closeFile', 'size', 'removePrefix'].some(k => typeof workspace[k] !== 'function')) fail('STORAGE_UNAVAILABLE', 'Temporary storage is required for STL output');
  const prefix = `streaming-stl-${crypto.randomUUID()}`, bufferKey = Symbol(prefix), indexKey = Symbol('streaming-stl-index');
  const files = new Map(), cache = new Map();
  let finished = false, disposed = false;
  const cancel = () => { if (signal?.aborted) fail('CANCELLED', 'Geometry operation cancelled'); };
  const check = () => { if (finished || disposed) fail('STORAGE_UNAVAILABLE', 'STL writer is closed'); cancel(); };
  async function flush(item) {
    if (item.used) { cancel(); await workspace.append(item.file.name, item.bytes.subarray(0, item.used)); item.used = 0; cancel(); }
  }
  async function acquire(region) {
    let item = cache.get(region);
    if (item) { cache.delete(region); cache.set(region, item); return item; }
    let bytes;
    if (cache.size === MAX_CACHES) {
      const first = cache.keys().next().value, old = cache.get(first);
      await flush(old); cache.delete(first); bytes = old.bytes;
    } else {
      ledger.reserve(bufferKey, (cache.size + 1) * BUFFER);
      bytes = new Uint8Array(BUFFER);
    }
    let file = files.get(region);
    if (!file) {
      file = { region, name: `${prefix}-${region}.stl`, count: 0, ...(collectBounds ? { bounds: { min: [Infinity,Infinity,Infinity], max: [-Infinity,-Infinity,-Infinity] } } : {}) };
      files.set(region, file);
      ledger.track(indexKey, files);
      await workspace.append(file.name, new Uint8Array(HEADER));
    }
    item = { file, bytes, view: new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength), used: 0 };
    cache.set(region, item);
    ledger.track(bufferKey, cache);
    return item;
  }
  function encode(item, positions, offset, records, recordOffset, sourceView) {
    const at = item.used, out = item.view;
    if (collectBounds) for (let i = 0; i < 9; i++) { const axis = i % 3, value = positions[offset + i]; item.file.bounds.min[axis] = Math.min(item.file.bounds.min[axis], value); item.file.bounds.max[axis] = Math.max(item.file.bounds.max[axis], value); }
    if (records) item.bytes.set(records.subarray(recordOffset, recordOffset + RECORD), at);
    if (!records) {
      for (let j = 0; j < 9; j++) {
        const value = Math.fround(positions[offset + j]);
        if (!Number.isFinite(value)) fail('PRECISION_LIMIT', 'STL coordinate cannot be represented as float32');
        out.setFloat32(at + 12 + 4 * j, value === 0 ? 0 : value, true);
      }
      out.setUint16(at + 48, 0, true);
    }
    if (!records || !Number.isFinite(sourceView.getFloat32(recordOffset, true)) || !Number.isFinite(sourceView.getFloat32(recordOffset + 4, true)) || !Number.isFinite(sourceView.getFloat32(recordOffset + 8, true))) {
      const original = scaledNormal(positions, offset);
      const n = records ? original : scaledNormal(positions, offset, true);
      const length = Math.hypot(...n);
      if (!records && Math.hypot(...original) > 0 &&
          (!Number.isFinite(length) || length === 0 || n.some(v => !Number.isFinite(v)) ||
           n.reduce((sum, v, k) => sum + v * original[k], 0) <= 0)) {
        fail('PRECISION_LIMIT', 'STL float32 conversion collapses or reverses a triangle');
      }
      const nx = length ? n[0] / length : 0, ny = length ? n[1] / length : 0, nz = length ? n[2] / length : 0;
      out.setFloat32(at, nx, true); out.setFloat32(at + 4, ny, true); out.setFloat32(at + 8, nz, true);
    }
    item.used += RECORD; item.file.count++;
  }
  async function write(positions, records, regions, singleRegion) {
    check();
    if (!(positions instanceof Float64Array) || positions.length % 9 || records != null && (!(records instanceof Uint8Array) || records.length !== positions.length / 9 * RECORD) || regions && (!(regions instanceof Int32Array) || regions.length !== positions.length / 9)) fail('INVALID_OUTPUT', 'Invalid STL output batch');
    const sourceView = records && new DataView(records.buffer, records.byteOffset, records.byteLength);
    let current = -2, item;
    for (let i = 0; i < positions.length / 9; i++) {
      if (!(i & 1023)) cancel();
      const region = regions ? regions[i] : singleRegion;
      if (region === -1) continue;
      if (!Number.isSafeInteger(region) || region < 0 || region > 0x7fffffff) fail('INVALID_OUTPUT', 'Invalid output region');
      if (region !== current) { item = cache.get(region); if (!item) item = await acquire(region); else { cache.delete(region); cache.set(region, item); } current = region; }
      if (item.used === BUFFER) await flush(item);
      if (item.file.count === 0xffffffff) fail('RESOURCE_LIMIT', 'A binary STL exceeds its triangle count limit');
      encode(item, positions, i * 9, records, i * RECORD, sourceView);
    }
  }
  return {
    async writeBatch({ positions, records = null, regions }) {
      if (!(regions instanceof Int32Array)) fail('INVALID_OUTPUT', 'Invalid STL output regions');
      await write(positions, records, regions, null);
    },
    async writeTriangles(region, positions) { await write(positions, null, null, region); },
    async finish() {
      check();
      for (const item of cache.values()) await flush(item);
      const result = [];
      for (const file of [...files.values()].sort((a, b) => a.region - b.region)) {
        cancel();
        const count = new Uint8Array(4); new DataView(count.buffer).setUint32(0, file.count, true);
        await workspace.writeAt(file.name, 80, count);
        await workspace.closeFile(file.name);
        const size = HEADER + file.count * RECORD;
        if (collectBounds) for (const endpoint of [file.bounds.min, file.bounds.max]) for (let axis = 0; axis < 3; axis++) endpoint[axis] = Math.fround(endpoint[axis]) || 0;
        if (await workspace.size(file.name) !== size) fail('STORAGE_UNAVAILABLE', 'Output STL length is inconsistent');
        result.push({ ...file, size });
      }
      cancel(); finished = true;
      cache.clear(); ledger.release(bufferKey);
      return result;
    },
    release() {
      if (!finished) fail('STORAGE_UNAVAILABLE', 'STL writer has not finished');
      cache.clear(); files.clear(); ledger.release(bufferKey); ledger.release(indexKey);
    },
    async dispose() {
      if (disposed) return;
      disposed = true;
      try { await workspace.removePrefix(prefix); }
      finally { cache.clear(); files.clear(); ledger.release(bufferKey); ledger.release(indexKey); }
    },
  };
}
