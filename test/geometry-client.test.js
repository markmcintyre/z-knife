import test from 'node:test';
import assert from 'node:assert/strict';
import { GeometryClient } from '../src/app/geometry-client.js';

class ControlledWorker {
  handlers = new Map();
  terminated = false;
  addEventListener(type, callback) { this.handlers.set(type, callback); }
  postMessage(data, transfer) { this.request = data; this.transfer = transfer; if (this.failure) throw this.failure; }
  emit(type, event) { this.handlers.get(type)?.(event); }
  terminate() { this.terminated = true; }
}
function setup() {
  const workers = [];
  const client = new GeometryClient({ workerFactory() { const worker = new ControlledWorker(); workers.push(worker); return worker; } });
  return { client, workers };
}

test('single-flight rejects overlapping work; cancellation settles and permits new work', async () => {
  const { client, workers } = setup();
  assert.equal(workers.length, 0);
  const first = client.prepare({ revision: 1 });
  await assert.rejects(client.prepare({ revision: 2 }), { code: 'BUSY' });
  const cancelled = assert.rejects(first, { code: 'CANCELLED' });
  client.cancel(); await cancelled;
  assert.equal(workers[0].terminated, true);
  const next = client.prepare({ revision: 3 });
  // A terminated worker can still have an already-queued completion.
  workers[0].emit('message', { data: { id: workers[0].request.id, ok: true, result: 'stale' } });
  workers[1].emit('message', { data: { id: workers[1].request.id, ok: true, result: { revision: 3 } } });
  assert.deepEqual(await next, { revision: 3 });
  assert.equal(workers[1].terminated, true);
});

test('worker error and messageerror settle callers and permit successful subsequent work', async () => {
  for (const event of ['error', 'messageerror']) {
    const { client, workers } = setup();
    const pending = client.prepare({});
    const rejection = assert.rejects(pending, { code: 'PARTITION_FAILED' });
    workers[0].emit(event, { message: 'native failure' }); await rejection;
    const next = client.prepare({});
    workers[1].emit('message', { data: { id: workers[1].request.id, ok: true, result: 42 } });
    assert.equal(await next, 42);
  }
});

test('synchronous cloning or worker creation failure never strands an active promise', async () => {
  let fail = true, worker;
  const client = new GeometryClient({ workerFactory() {
    if (fail) throw new Error('creation failure');
    worker = new ControlledWorker(); worker.failure = new Error('clone failure'); return worker;
  } });
  await assert.rejects(client.prepare({}), /creation failure/);
  fail = false;
  await assert.rejects(client.prepare({}), /clone failure/);
  assert.equal(worker.terminated, true);
  client.workerFactory = () => (worker = new ControlledWorker());
  const next = client.prepare({});
  worker.emit('message', { data: { id: worker.request.id, ok: true, result: 'recovered' } });
  assert.equal(await next, 'recovered');
});

test('coded worker failure preserves details; cut clones the file without transferring it', async () => {
  const { client, workers } = setup();
  const input = new Blob([new Uint8Array(84)]);
  const modelTransform = { scaleX: 2, scaleY: 0.5, centerX: 3, centerY: -4 };
  const pending = client.cut({ file: input, spec: { revision: 1 }, modelTransform, resourceBudget: 4096, sessionId: 'session', operationId: 'operation' });
  assert.equal(workers[0].request.file, input);
  assert.deepEqual(workers[0].request.modelTransform, modelTransform);
  assert.equal(workers[0].request.sessionId, 'session');
  assert.equal(workers[0].request.operationId, 'operation');
  assert.equal(workers[0].request.resourceBudget, 4096);
  assert.deepEqual(workers[0].transfer, []);
  workers[0].emit('message', { data: { id: workers[0].request.id, ok: false, error: { code: 'PRECISION_LIMIT', message: 'collapsed feature', details: { edge: 9 } } } });
  await assert.rejects(pending, error => error.code === 'PRECISION_LIMIT' && error.details.edge === 9);
});

test('cut forwards opt-in profiles in requests, progress and errors', async () => {
  const { client, workers } = setup(), events = [], profile = { attempts: [] };
  const pending = client.cut({ file: new Blob([new Uint8Array(84)]), spec: {}, profile: true, onProgress: event => events.push(event) });
  const worker = workers[0];
  assert.equal(worker.request.profile, true);
  worker.emit('message', { data: { id: worker.request.id, type: 'progress', stage: 'decoding', profile } });
  worker.emit('message', { data: { id: worker.request.id, ok: false, error: { code: 'INVALID_STL', message: 'invalid', profile } } });
  await assert.rejects(pending, error => error.profile === profile);
  assert.equal(events[0].profile, profile);
});

test('load clones its input and reports progress without settling', async () => {
  const { client, workers } = setup();
  const input = new Blob([new Uint8Array(84)]);
  const stages = [];
  let settled = false;
  const pending = client.load({ file: input, onProgress: event => stages.push(event) });
  pending.then(() => { settled = true; });
  const worker = workers[0];
  assert.equal(worker.request.type, 'load');
  assert.equal(worker.request.file, input);
  assert.deepEqual(worker.transfer, []);
  worker.emit('message', { data: { id: worker.request.id, type: 'progress', stage: 'decoding', completed: 2, total: 4 } });
  worker.emit('message', { data: { id: worker.request.id, type: 'progress', stage: 'inspecting' } });
  await Promise.resolve();
  assert.equal(settled, false);
  const result = { chunks: [], metadata: {} };
  worker.emit('message', { data: { id: worker.request.id, ok: true, result } });
  assert.equal(await pending, result);
  assert.deepEqual(stages, [{ stage: 'decoding', completed: 2, total: 4 }, { stage: 'inspecting', completed: undefined, total: undefined }]);
});

test('cut progress ignores stale and cancelled worker messages', async () => {
  const { client, workers } = setup();
  const stages = [];
  const first = client.cut({ file: new Blob([new Uint8Array(84)]), spec: {}, onProgress: event => stages.push(event.stage) });
  const cancelled = assert.rejects(first, { code: 'CANCELLED' });
  const old = workers[0];
  old.emit('message', { data: { id: old.request.id + 1, type: 'progress', stage: 'wrong-id' } });
  old.emit('message', { data: { id: old.request.id, type: 'progress', stage: 'initializing' } });
  client.cancel();
  await cancelled;
  const next = client.cut({ file: new Blob([new Uint8Array(84)]), spec: {}, onProgress: event => stages.push(event.stage) });
  old.emit('message', { data: { id: old.request.id, type: 'progress', stage: 'stale' } });
  const current = workers[1];
  current.emit('message', { data: { id: current.request.id, type: 'progress', stage: 'partitioning' } });
  current.emit('message', { data: { id: current.request.id, ok: true, result: 'done' } });
  assert.equal(await next, 'done');
  assert.deepEqual(stages, ['initializing', 'partitioning']);
});

test('malformed matching responses reject instead of stranding requests', async () => {
  for (const message of [{ type: 'progress' }, { type: 'unknown' }, { ok: true }, { ok: false }]) {
    const { client, workers } = setup();
    const pending = client.load({ file: new Blob([new Uint8Array(84)]) });
    const rejection = assert.rejects(pending, { code: 'PARTITION_FAILED' });
    workers[0].emit('message', { data: { id: workers[0].request.id, ...message } });
    await rejection;
    assert.equal(workers[0].terminated, true);
  }
});
