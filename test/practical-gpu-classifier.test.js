import test from 'node:test';
import assert from 'node:assert/strict';
import { createPracticalGpuClassifier } from '../src/geometry/practical-gpu-classifier.js';
import { ResourceLedger } from '../src/geometry/resources.js';

const index = { gpuSnapshot: { originX:0, originY:0, scale:1, gridSize:1, width:1, height:1, labels:new Int32Array([0]), errorBound:32*2**-23, clipCells:new Int32Array([-1,-1,-1,-1]), clipEdges:new Float32Array(0), clipSides:new Int32Array(0) } };
test('rejects unsupported explicit batch sizes before allocating', async () => {
  const ledger = new ResourceLedger({budget:1024*1024});
  await assert.rejects(createPracticalGpuClassifier({index,ledger,batchTriangles:1234}), {code:'RESOURCE_LIMIT'});
  assert.equal(ledger.live.size, 0);
});
test('explicit WebGPU reports absence without a fallback', {skip:Boolean(globalThis.navigator?.gpu)}, async () => {
  const ledger = new ResourceLedger({budget:1024*1024});
  await assert.rejects(createPracticalGpuClassifier({index,ledger,batchTriangles:16384}), {code:'GPU_UNAVAILABLE', message:'WebGPU is unavailable'});
  assert.equal(ledger.live.size, 0);
});

test('device loss releases allocations and rejects later classification', async () => {
  const navigatorDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  const usageDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'GPUBufferUsage');
  let lose;
  const destroyed = [];
  const device = {
    lost: new Promise(resolve => { lose = resolve; }),
    limits: {maxBufferSize:2**30,maxStorageBufferBindingSize:2**30,maxComputeWorkgroupsPerDimension:65535},
    features: new Set(), queue: {writeBuffer() {}},
    pushErrorScope() {}, async popErrorScope() { return null; },
    createBuffer() { const buffer={mapState:'unmapped',destroy(){destroyed.push(this);}}; return buffer; },
    createShaderModule() { return {}; },
    async createComputePipelineAsync() { return {getBindGroupLayout(){return {};}}; },
    createBindGroup() { return {}; },
    destroy() {},
  };
  Object.defineProperty(globalThis, 'navigator', {configurable:true,value:{gpu:{async requestAdapter(){return {features:new Set(),async requestDevice(){return device;}};}}}});
  Object.defineProperty(globalThis, 'GPUBufferUsage', {configurable:true,value:{STORAGE:1,COPY_DST:2,COPY_SRC:4,MAP_READ:8,UNIFORM:16}});
  try {
    const ledger = new ResourceLedger({budget:64*1024*1024});
    const classifier = await createPracticalGpuClassifier({index,ledger,batchTriangles:16384});
    lose({reason:'unknown'}); await Promise.resolve();
    assert.throws(() => classifier.assertAvailable(), {code:'GPU_UNAVAILABLE',details:{stage:'practical-gpu-classification',reason:'device-lost'}});
    assert.ok(destroyed.length > 0);
    assert.equal(ledger.live.size, 0);
  } finally {
    if (navigatorDescriptor) Object.defineProperty(globalThis, 'navigator', navigatorDescriptor); else delete globalThis.navigator;
    if (usageDescriptor) Object.defineProperty(globalThis, 'GPUBufferUsage', usageDescriptor); else delete globalThis.GPUBufferUsage;
  }
});
