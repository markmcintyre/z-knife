import test from 'node:test';
import assert from 'node:assert/strict';
import { ResourceLedger } from '../src/geometry/resources.js';

test('memory estimate counts shared backing storage once and rejects before reserved allocation', () => {
  const ledger = new ResourceLedger({ budget: 4096 });
  const storage = new ArrayBuffer(512);
  ledger.track('mesh', { a: new Float64Array(storage), b: new Uint8Array(storage) });
  assert.equal(ledger.measure().measuredArrayBufferBytes, 512);
  assert.throws(() => ledger.reserve('too-large', 4096), error => error.code === 'RESOURCE_LIMIT'
    && error.details.allocation === 'too-large' && error.details.estimatedTotalBytes > error.details.budget);
  ledger.reserve('small', 256);
  assert.equal(ledger.measure().estimatedPendingBytes, 256);
  ledger.release('small');
  ledger.release('mesh');
  assert.equal(ledger.measure().measuredArrayBufferBytes, 0);
});

test('tracks GPU capacity separately from temporary-file bytes and enforces memory budget', () => {
  const ledger = new ResourceLedger({ budget: 4096 });
  ledger.trackGpu('gpu', 1024);
  ledger.trackTemporaryFile('disk', 20_000);
  const usage = ledger.measure();
  assert.equal(usage.gpuBufferBytes, 1024);
  assert.equal(usage.temporaryFileBytes, 20_000);
  assert.ok(usage.estimatedTotalBytes < 4096);
  assert.throws(() => ledger.trackGpu('gpu', 4096), { code: 'RESOURCE_LIMIT' });
  assert.equal(ledger.measure().gpuBufferBytes, 1024);
  ledger.release('gpu');
  assert.equal(ledger.measure().gpuBufferBytes, 0);
  assert.equal(ledger.report().peak.temporaryFileBytes, 20_000);
});

test('tracked arrays include custom properties and shared buffers only once', () => {
  const ledger = new ResourceLedger({ budget: 4096 });
  const buffer = new ArrayBuffer(256);
  const values = [new Uint8Array(buffer)];
  values.extra = { view: new Float32Array(buffer), other: new ArrayBuffer(64) };
  ledger.track('values', values);
  assert.equal(ledger.measure().measuredArrayBufferBytes, 320);
});

test('checks rescan mutable tracked arrays and maps while deduplicating shared buffers', () => {
  const ledger = new ResourceLedger({ budget: 4096 });
  const shared = new ArrayBuffer(128);
  const child = { data: new Uint8Array(shared) };
  const values = [child], roots = new Map([['first', values]]);
  ledger.track('first', roots);
  ledger.track('second', child);
  assert.equal(ledger.measure().measuredArrayBufferBytes, 128);
  values.extra = new Uint8Array(256);
  roots.set('later', new Uint8Array(512));
  assert.equal(ledger.measure().measuredArrayBufferBytes, 896);
  assert.throws(() => ledger.reserve('too-large', 4096), { code: 'RESOURCE_LIMIT' });
  delete values.extra;
  roots.delete('later');
  child.data = new Uint8Array(64);
  assert.equal(ledger.measure().measuredArrayBufferBytes, 64);
});

test('failed reservation replacement preserves the existing reservation', () => {
  const ledger = new ResourceLedger({ budget: 1024 });
  ledger.reserve('scratch', 512);
  assert.throws(() => ledger.reserve('scratch', 2048), { code: 'RESOURCE_LIMIT' });
  assert.equal(ledger.measure().estimatedPendingBytes, 512);
  assert.throws(() => ledger.reserve('scratch', NaN), { code: 'RESOURCE_LIMIT' });
  assert.equal(ledger.measure().estimatedPendingBytes, 512);
});

test('tracked map keys contribute their backing storage', () => {
  const ledger = new ResourceLedger({ budget: 4096 });
  const buffer = new ArrayBuffer(512);
  ledger.track('map', new Map([[new Uint8Array(buffer), new Uint16Array(buffer)]]));
  assert.equal(ledger.measure().measuredArrayBufferBytes, 512);
});

test('stable operation graph is accounted without revisiting it on every reservation', () => {
  let reads = 0;
  const child = [1, 2, 3], stable = new Proxy({ child }, {
    get(target, key, receiver) { reads++; return Reflect.get(target, key, receiver); },
  });
  const ordinary = new ResourceLedger({ budget: 4096 });
  ordinary.track('spec', stable);
  const expected = ordinary.measure().estimatedHousekeepingBytes;
  const ledger = new ResourceLedger({ budget: 4096 });
  ledger.trackStable('spec', stable);
  assert.equal(ledger.measure().estimatedHousekeepingBytes, expected);
  const afterTrack = reads;
  for (let i = 0; i < 10; i++) { ledger.reserve('temporary', 256); ledger.release('temporary'); }
  assert.equal(reads, afterTrack);
  assert.throws(() => ledger.reserve('too-large', 4096), { code: 'RESOURCE_LIMIT' });
});

test('stable tracking falls back to live tracking for even empty backing buffers', () => {
  const ledger = new ResourceLedger({ budget: 4096 });
  const value = { view: new Uint8Array(0) };
  ledger.trackStable('buffer-backed', value);
  value.view = new Uint8Array(512);
  assert.equal(ledger.measure().measuredArrayBufferBytes, 512);
});

test('empty tracked arrays still account for object-valued custom properties', () => {
  const ledger = new ResourceLedger({ budget: 4096 });
  const values = [];
  values.extra = new Uint8Array(256);
  ledger.track('values', values);
  assert.equal(ledger.measure().measuredArrayBufferBytes, 256);
});

