import { GeometryError } from './errors.js';
import { ResourceLedger } from './resources.js';

const STAGE = 'practical-gpu-classification';
const BATCH_SIZES = new Set([16384, 65536, 262144, 1048576]);
const WORKGROUP = 64;
const MIN_ERROR = 32 * 2 ** -23;
const fail = (code, message, details = {}) => { throw new GeometryError(code, message, { stage: STAGE, ...details }); };

// Cells are certified by the spatial index, not by a test of their centers. A
// rectangle that is too large, leaves the grid, or includes different/unknown
// labels always takes the CPU boundary path. The extra cell on each side also
// covers rounding when converting normalized coordinates to integer cells.
const shader = `
@group(0) @binding(0) var<storage, read> labels: array<i32>;
@group(0) @binding(1) var<storage, read> vertices: array<f32>;
@group(0) @binding(2) var<storage, read_write> result: array<i32>;
struct Params { count: u32, gridSize: u32, width: u32, height: u32, error: f32, pad0: u32, pad1: u32, pad2: u32 };
@group(0) @binding(3) var<uniform> p: Params;
@group(0) @binding(4) var<storage, read> clipCells: array<i32>;
@group(0) @binding(5) var<storage, read> clipEdges: array<vec4<f32>>;
@group(0) @binding(6) var<storage, read> clipSides: array<i32>;
fn cross2(a: vec2<f32>, b: vec2<f32>) -> f32 { return a.x*b.y-a.y*b.x; }
@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) id: vec3<u32>) {
  let i = id.x;
  if (i >= p.count) { return; }
  let outputIndex = i * 2u;
  result[outputIndex] = -1; result[outputIndex + 1u] = 0;
  let j = i * 6u;
  let a = vec2<f32>(vertices[j], vertices[j + 1u]);
  let b = vec2<f32>(vertices[j + 2u], vertices[j + 3u]);
  let c = vec2<f32>(vertices[j + 4u], vertices[j + 5u]);
  if (!(abs(a.x) <= 3.402823e38 && abs(a.y) <= 3.402823e38 &&
        abs(b.x) <= 3.402823e38 && abs(b.y) <= 3.402823e38 &&
        abs(c.x) <= 3.402823e38 && abs(c.y) <= 3.402823e38)) { return; }
  let lo = min(a, min(b, c)) - vec2<f32>(p.error);
  let hi = max(a, max(b, c)) + vec2<f32>(p.error);
  let s = f32(p.gridSize);
  if (!(lo.x >= 0.0 && lo.y >= 0.0 && hi.x < f32(p.width) / s && hi.y < f32(p.height) / s)) { return; }
  let x0 = max(i32(floor(lo.x * s)) - 1, 0);
  let y0 = max(i32(floor(lo.y * s)) - 1, 0);
  let x1 = min(u32(floor(hi.x * s)) + 1u, p.width - 1u);
  let y1 = min(u32(floor(hi.y * s)) + 1u, p.height - 1u);
  let nx = x1 - u32(x0) + 1u;
  let ny = y1 - u32(y0) + 1u;
  if (nx > 4096u || ny > 4096u || nx * ny > 4096u) { return; }
  let label = labels[u32(y0) * p.width + u32(x0)];
  var sameLabel = label >= -2 && label != -1;
  var sheet = -1;
  var multiple = false;
  for (var y = u32(y0); y <= y1; y++) {
    for (var x = u32(x0); x <= x1; x++) {
      let k = y * p.width + x;
      if (labels[k] != label) { sameLabel = false; }
      for (var slot = 0u; slot < 4u; slot++) {
        let candidate = clipCells[k*4u+slot];
        if (candidate == -2) { multiple = true; }
        if (candidate >= 0) {
          let edge = clipEdges[u32(candidate)];
          if (!(edge.x >= 0.0 && edge.x <= 1.0 && edge.y >= 0.0 && edge.y <= 1.0 &&
                edge.z >= 0.0 && edge.z <= 1.0 && edge.w >= 0.0 && edge.w <= 1.0)) {
            multiple = true;
          } else {
            let edgeLo = min(edge.xy, edge.zw) - vec2<f32>(p.error);
            let edgeHi = max(edge.xy, edge.zw) + vec2<f32>(p.error);
            if (all(edgeLo <= hi) && all(edgeHi >= lo)) {
              if (sheet >= 0 && sheet != candidate) { multiple = true; }
              sheet = candidate;
            }
          }
        }
      }
    }
  }
  if (sameLabel) { result[outputIndex] = label; return; }
  if (multiple || sheet < 0 || sheet >= 268435455) { return; }
  let e = clipEdges[u32(sheet)];
  if (!(e.x >= 0.0 && e.x <= 1.0 && e.y >= 0.0 && e.y <= 1.0 &&
        e.z >= 0.0 && e.z <= 1.0 && e.w >= 0.0 && e.w <= 1.0)) { return; }
  let q = e.xy; let d = e.zw - q;
  let len2 = dot(d, d);
  let left = clipSides[u32(sheet)*2u]; let right = clipSides[u32(sheet)*2u+1u];
  if (!(len2 > 0.0001) || left == -1 || right == -1 || left == right) { return; }
  let da = cross2(d, a-q); let db = cross2(d, b-q); let dc = cross2(d, c-q);
  // Inputs and endpoints are normalized. This absolute margin bounds all
  // conversions, determinant and dot/interpolation arithmetic, including
  // the index's construction tolerance. Near-zero cases stay on the CPU.
  let margin = 16.0 * p.error;
  if (!(abs(da) > margin && abs(db) > margin && abs(dc) > margin)) { return; }
  if ((da > 0.0) == (db > 0.0) && (da > 0.0) == (dc > 0.0)) { return; }
  var lone = 0u;
  if ((da > 0.0) == (db > 0.0)) { lone = 2u; }
  else if ((da > 0.0) == (dc > 0.0)) { lone = 1u; }
  var v = array<vec2<f32>, 3>(a,b,c);
  var ds = array<f32, 3>(da,db,dc);
  let n = (lone+1u)%3u; let prev = (lone+2u)%3u;
  let x = dot(v[lone]-q,d);
  let denom0 = abs(ds[lone]) + abs(ds[n]);
  let denom1 = abs(ds[lone]) + abs(ds[prev]);
  let t0 = abs(ds[n])*x + abs(ds[lone])*dot(v[n]-q,d);
  let t1 = abs(ds[prev])*x + abs(ds[lone])*dot(v[prev]-q,d);
  if (!(t0 > margin && t0 < len2*denom0-margin &&
        t1 > margin && t1 < len2*denom1-margin)) { return; }
  result[outputIndex] = -3;
  result[outputIndex+1u] = sheet * 8 + i32(lone) * 2 + select(0, 1, ds[lone] > 0.0) + 1;
}`;

/** The index certifies cells; this classifier only combines those certificates.
 * Returned arrays belong to the caller. The ledger accounts each result until
 * its slot is reused or this classifier is disposed; a caller retaining a result
 * longer must account for it independently. */
export async function createPracticalGpuClassifier({ index, resourceBudget, ledger, batchTriangles = 65536, signal, profiler = null, bufferSets = 1 } = {}) {
  if (!BATCH_SIZES.has(batchTriangles) || (bufferSets !== 1 && bufferSets !== 2)) fail('RESOURCE_LIMIT', 'Unsupported GPU batch size or buffer set count', { batchTriangles, bufferSets });
  const grid = index?.gpuSnapshot;
  if (!grid || !Number.isFinite(grid.originX) || !Number.isFinite(grid.originY) || !Number.isFinite(grid.scale) || grid.scale <= 0 ||
      !Number.isSafeInteger(grid.gridSize) || grid.gridSize < 1 || grid.gridSize > 0x1000000 ||
      !Number.isSafeInteger(grid.width) || grid.width < 1 || grid.width > grid.gridSize ||
      !Number.isSafeInteger(grid.height) || grid.height < 1 || grid.height > grid.gridSize ||
      !(grid.labels instanceof Int32Array) || grid.labels.length !== grid.width * grid.height || grid.labels.length > 0xffffffff ||
      !(grid.clipCells instanceof Int32Array) || grid.clipCells.length !== grid.labels.length * 4 ||
      !(grid.clipEdges instanceof Float32Array) || grid.clipEdges.length % 4 ||
      !(grid.clipSides instanceof Int32Array) || grid.clipSides.length !== grid.clipEdges.length / 2 ||
      !Number.isFinite(grid.errorBound) || grid.errorBound < MIN_ERROR) {
    fail('GPU_UNAVAILABLE', 'Invalid conservative GPU spatial snapshot');
  }
  ledger ??= new ResourceLedger({ budget: resourceBudget });
  resourceBudget ??= ledger.budget;
  if (!Number.isFinite(resourceBudget) || resourceBudget <= 0) fail('RESOURCE_LIMIT', 'Invalid GPU resource budget');
  let device, closed = false, lost = false;
  const buffers = [], keys = new Set(), slots = [], waiters = [];
  let abortListener;
  const cleanup = () => {
    for (const slot of slots) { slot.query?.destroy(); if (slot.readback?.mapState === 'mapped') slot.readback.unmap(); }
    for (const buffer of buffers) buffer.destroy();
    for (const key of keys) ledger.release(key);
    buffers.length = 0; keys.clear();
    if (abortListener) signal?.removeEventListener('abort', abortListener);
    for (const waiter of waiters.splice(0)) waiter();
  };
  const dispose = () => { if (!closed) { closed = true; cleanup(); device?.destroy(); } };
  const check = () => {
    if (signal?.aborted) fail('CANCELLED', 'Geometry operation cancelled');
    if (lost || closed) fail('GPU_UNAVAILABLE', 'GPU classifier is unavailable', { reason: lost ? 'device-lost' : 'device-closed' });
  };
  const reserve = (kind, bytes) => {
    const key = Symbol(kind); ledger[kind === 'gpu' ? 'trackGpu' : 'reserve'](key, bytes); keys.add(key); return key;
  };
  const makeBuffer = async (size, usage) => {
    reserve('gpu', size);
    let buffer;
    device.pushErrorScope('out-of-memory'); device.pushErrorScope('validation');
    try { buffer = device.createBuffer({ size, usage }); }
    finally {
      const validation = await device.popErrorScope(), memory = await device.popErrorScope();
      if (validation || memory) { buffer?.destroy(); fail('RESOURCE_LIMIT', 'GPU buffer allocation failed', { reason: (validation || memory).message, size }); }
    }
    if (closed || signal?.aborted) { buffer?.destroy(); check(); }
    buffers.push(buffer); check(); return buffer;
  };
  try {
    if (signal?.aborted) fail('CANCELLED', 'Geometry operation cancelled');
    if (!globalThis.navigator?.gpu) fail('GPU_UNAVAILABLE', 'WebGPU is unavailable');
    let adapter;
    try { adapter = await globalThis.navigator.gpu.requestAdapter(); }
    catch (error) { fail('GPU_UNAVAILABLE', 'WebGPU adapter request failed', { reason: String(error) }); }
    if (!adapter) fail('GPU_UNAVAILABLE', 'WebGPU adapter is unavailable');
    if (signal?.aborted) fail('CANCELLED', 'Geometry operation cancelled');
    try {
      if (profiler && adapter.features?.has('timestamp-query')) {
        try { device = await adapter.requestDevice({ requiredFeatures: ['timestamp-query'] }); }
        catch { device = await adapter.requestDevice(); }
      } else device = await adapter.requestDevice();
    } catch (error) { fail('GPU_UNAVAILABLE', 'WebGPU device request failed', { reason: String(error) }); }
    device.lost.then(() => { if (!closed) { lost = true; closed = true; cleanup(); } });
    abortListener = () => dispose();
    signal?.addEventListener('abort', abortListener, { once: true });
    check();
    const limits = device.limits;
    const inputBytes = batchTriangles * 24, resultBytes = batchTriangles * 8;
    const edgeBytes = Math.max(16, grid.clipEdges.byteLength), sideBytes = Math.max(8, grid.clipSides.byteLength);
    const staticBytes = grid.labels.byteLength + grid.clipCells.byteLength + edgeBytes + sideBytes;
    const baseBytes = staticBytes + bufferSets * (inputBytes * 2 + resultBytes * 3 + 32);
    const timestampBytes = bufferSets * 336;
    // Profiling is optional: do not reject a batch solely for timestamp storage.
    const timestamp = Boolean(profiler && device.features?.has('timestamp-query') &&
      baseBytes + timestampBytes <= resourceBudget &&
      ledger.measure().estimatedTotalBytes + baseBytes + timestampBytes + 4096 <= ledger.budget &&
      resultBytes + 16 <= limits.maxBufferSize && 256 <= limits.maxBufferSize);
    const readbackBytes = resultBytes + (timestamp ? 16 : 0);
    const required = baseBytes + (timestamp ? timestampBytes : 0);
    if (required > resourceBudget || [grid.labels.byteLength, grid.clipCells.byteLength, edgeBytes, sideBytes, inputBytes, resultBytes, readbackBytes, 32].some(size => size > limits.maxBufferSize) ||
        [grid.labels.byteLength, grid.clipCells.byteLength, edgeBytes, sideBytes, inputBytes, resultBytes].some(size => size > limits.maxStorageBufferBindingSize) ||
        Math.ceil(batchTriangles / WORKGROUP) > limits.maxComputeWorkgroupsPerDimension) {
      fail('RESOURCE_LIMIT', 'Requested GPU batch does not fit the device or resource budget', { batchTriangles, bufferSets, requiredBytes: required });
    }
    const gridBuffer = await makeBuffer(grid.labels.byteLength, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST);
    const cellsBuffer = await makeBuffer(grid.clipCells.byteLength, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST);
    const edgesBuffer = await makeBuffer(edgeBytes, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST);
    const sidesBuffer = await makeBuffer(sideBytes, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST);
    const upload = (buffer, data) => {
      const start = profiler ? performance.now() : 0;
      device.queue.writeBuffer(buffer, 0, data);
      if (profiler) { profiler.add(STAGE, 'uploadEnqueueMs', performance.now() - start); profiler.add(STAGE, 'uploadBytes', data.byteLength); }
    };
    upload(gridBuffer, grid.labels);
    upload(cellsBuffer, grid.clipCells);
    if (grid.clipEdges.length) upload(edgesBuffer, grid.clipEdges);
    if (grid.clipSides.length) upload(sidesBuffer, grid.clipSides);
    let pipeline;
    try { pipeline = await device.createComputePipelineAsync({ layout: 'auto', compute: { module: device.createShaderModule({ code: shader }), entryPoint: 'main' } }); }
    catch (error) { check(); fail('GPU_UNAVAILABLE', 'GPU classifier pipeline creation failed', { reason: String(error) }); }
    check();
    for (let n = 0; n < bufferSets; n++) {
      const hostKey = reserve('host', inputBytes);
      const host = new Float32Array(batchTriangles * 6);
      ledger.track(hostKey, host);
      const slot = { host, busy: false, resultKey: null };
      slots.push(slot);
      slot.input = await makeBuffer(inputBytes, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST);
      slot.output = await makeBuffer(resultBytes, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC);
      slot.readback = await makeBuffer(readbackBytes, GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST);
      slot.params = await makeBuffer(32, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST);
      if (timestamp) {
        reserve('gpu', 64);
        slot.query = device.createQuerySet({ type: 'timestamp', count: 2 });
        slot.resolve = await makeBuffer(256, GPUBufferUsage.QUERY_RESOLVE | GPUBufferUsage.COPY_SRC);
      }
      slot.group = device.createBindGroup({ layout: pipeline.getBindGroupLayout(0), entries: [
        { binding: 0, resource: { buffer: gridBuffer } }, { binding: 1, resource: { buffer: slot.input } },
        { binding: 2, resource: { buffer: slot.output } }, { binding: 3, resource: { buffer: slot.params } },
        { binding: 4, resource: { buffer: cellsBuffer } }, { binding: 5, resource: { buffer: edgesBuffer } },
        { binding: 6, resource: { buffer: sidesBuffer } },
      ] });
    }
    const acquire = async () => {
      for (;;) {
        check();
        const slot = slots.find(item => !item.busy);
        if (slot) { slot.busy = true; return slot; }
        await new Promise(resolve => waiters.push(resolve));
      }
    };
    const classifyBatch = async positions => {
      if (!(positions instanceof Float64Array) || positions.length % 9 || positions.length / 9 > batchTriangles) fail('RESOURCE_LIMIT', 'Invalid GPU classification batch', { batchTriangles });
      const count = positions.length / 9;
      check();
      if (!count) return { labels: new Int32Array(0), simple: new Int32Array(0) };
      const slot = await acquire();
      try {
        check();
        if (slot.resultKey) { ledger.release(slot.resultKey); keys.delete(slot.resultKey); slot.resultKey = null; }
        for (let i = 0, j = 0; i < positions.length; i += 3) {
          // Invalid world coordinates are never certified as an uncut facet.
          const valid = Number.isFinite(positions[i]) && Number.isFinite(positions[i + 1]) && Number.isFinite(positions[i + 2]);
          slot.host[j++] = valid ? (positions[i] - grid.originX) / grid.scale : NaN;
          slot.host[j++] = valid ? (positions[i + 1] - grid.originY) / grid.scale : NaN;
        }
        const params = new ArrayBuffer(32), u = new Uint32Array(params), f = new Float32Array(params);
        u[0] = count; u[1] = grid.gridSize; u[2] = grid.width; u[3] = grid.height;
        // Round upward even if f32 conversion rounds the bound down.
        f[4] = grid.errorBound * (1 + 2 ** -22);
        upload(slot.input, slot.host.subarray(0, count * 6)); upload(slot.params, new Uint8Array(params));
        const encoder = device.createCommandEncoder();
        const pass = encoder.beginComputePass(slot.query ? { timestampWrites: { querySet: slot.query, beginningOfPassWriteIndex: 0, endOfPassWriteIndex: 1 } } : {});
        pass.setPipeline(pipeline); pass.setBindGroup(0, slot.group); pass.dispatchWorkgroups(Math.ceil(count / WORKGROUP)); pass.end();
        encoder.copyBufferToBuffer(slot.output, 0, slot.readback, 0, count * 8);
        if (slot.query) { encoder.resolveQuerySet(slot.query, 0, 2, slot.resolve, 0); encoder.copyBufferToBuffer(slot.resolve, 0, slot.readback, resultBytes, 16); }
        device.queue.submit([encoder.finish()]);
        const start = profiler ? performance.now() : 0;
        await slot.readback.mapAsync(GPUMapMode.READ, 0, slot.query ? readbackBytes : count * 8);
        if (profiler) { profiler.add(STAGE, 'readbackWaitMs', performance.now() - start); profiler.add(STAGE, 'readbackBytes', count * 8 + (slot.query ? 16 : 0)); }
        check();
        if (slot.query) {
          const times = new BigUint64Array(slot.readback.getMappedRange(resultBytes, 16));
          if (times[1] >= times[0]) profiler.add(STAGE, 'gpuPassMs', Number(times[1] - times[0]) / 1e6);
          else profiler.invalidate(STAGE, 'gpuPassMs');
        }
        slot.resultKey = reserve('host', count * 8);
        const data = new Int32Array(count * 2), mapped = new Int32Array(slot.readback.getMappedRange(0, count * 8));
        const labels = data.subarray(0, count), simple = data.subarray(count);
        for (let i = 0; i < count; i++) { labels[i] = mapped[i * 2]; simple[i] = mapped[i * 2 + 1]; }
        ledger.track(slot.resultKey, data);
        return { labels, simple };
      } catch (error) {
        check();
        if (error instanceof GeometryError) throw error;
        fail('GPU_UNAVAILABLE', 'GPU classification failed', { reason: String(error) });
      } finally {
        if (slot.readback.mapState === 'mapped') slot.readback.unmap();
        slot.busy = false; waiters.shift()?.();
      }
    };
    return { classifyBatch, dispose, assertAvailable: check, batchTriangles, bufferSets, errorBound: grid.errorBound };
  } catch (error) {
    dispose();
    if (signal?.aborted) fail('CANCELLED', 'Geometry operation cancelled');
    if (error instanceof GeometryError) throw error;
    fail('GPU_UNAVAILABLE', 'GPU classifier initialization failed', { reason: String(error) });
  }
}
