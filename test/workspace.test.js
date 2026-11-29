import test from 'node:test';
import assert from 'node:assert/strict';
import { createWorkspace, cleanupAbandonedSessions, acquireSessionLease, removeOperation } from '../src/geometry/workspace.js';
import { createWorkspaceSession } from '../src/app/workspace-session.js';
import { ResourceLedger } from '../src/geometry/resources.js';
import { createPracticalProfile } from '../src/geometry/practical-profile.js';

const id = '10000000-0000-4000-8000-000000000000';
test('rejects invalid workspace and lease identifiers', async () => {
  await assert.rejects(createWorkspace({ sessionId: '../other', operationId: id }), { code: 'STORAGE_UNAVAILABLE' });
  await assert.rejects(acquireSessionLease('../other'), { code: 'STORAGE_UNAVAILABLE' });
});
test('requires OPFS and Web Locks', { skip: Boolean(globalThis.navigator?.storage?.getDirectory && globalThis.navigator?.locks?.request) }, async () => {
  await assert.rejects(createWorkspace({ sessionId: id, operationId: id }), { code: 'STORAGE_UNAVAILABLE' });
  await assert.rejects(cleanupAbandonedSessions(), { code: 'STORAGE_UNAVAILABLE' });
});

test('workspace sorting, session leases, quota errors and operation cleanup', async () => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  const held = new Map();
  class Directory {
    kind = 'directory';
    entriesMap = new Map();
    async getDirectoryHandle(name, { create = false } = {}) {
      let entry = this.entriesMap.get(name);
      if (!entry && create) { entry = new Directory(); this.entriesMap.set(name, entry); }
      if (!entry) throw new DOMException('Missing', 'NotFoundError');
      return entry;
    }
    async getFileHandle(name, { create = false } = {}) {
      let entry = this.entriesMap.get(name);
      if (!entry && create) { entry = new File(); this.entriesMap.set(name, entry); }
      if (!entry) throw new DOMException('Missing', 'NotFoundError');
      return entry;
    }
    async removeEntry(name) {
      if (!this.entriesMap.delete(name)) throw new DOMException('Missing', 'NotFoundError');
    }
    async *entries() { yield* this.entriesMap.entries(); }
  }
  let quota = false;
  class File {
    kind = 'file';
    bytes = new Uint8Array();
    async createSyncAccessHandle() {
      const owner = this;
      return {
        getSize: () => owner.bytes.length,
        read(target, { at }) {
          const data = owner.bytes.subarray(at, at + target.length);
          target.set(data); return data.length;
        },
        write(source, { at }) {
          if (quota) throw new DOMException('Quota', 'QuotaExceededError');
          const next = new Uint8Array(Math.max(owner.bytes.length, at + source.length));
          next.set(owner.bytes); next.set(source, at); owner.bytes = next;
          return source.length;
        },
        flush() {},
        close() {},
      };
    }
  }
  const root = new Directory(), waiters = new Map();
  const locks = { async request(name, options, callback) {
    if (options.ifAvailable && held.has(name)) return callback(null);
    while (options.mode === 'exclusive' && held.has(name)) {
      await new Promise(resolve => { if (!waiters.has(name)) waiters.set(name, []); waiters.get(name).push(resolve); });
    }
    held.set(name, (held.get(name) || 0) + 1);
    try { return await callback({ name }); }
    finally {
      const remaining = held.get(name) - 1;
      if (remaining) held.set(name, remaining);
      else { held.delete(name); for (const resolve of waiters.get(name) || []) resolve(); waiters.delete(name); }
    }
  } };
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { storage: { getDirectory: async () => root }, locks } });
  const operationId = '20000000-0000-4000-8000-000000000000';
  try {
    const tabLease = await acquireSessionLease(id);
    const profiler = createPracticalProfile();
    const workspace = await createWorkspace({ sessionId: id, operationId, profiler });
    await assert.rejects(createWorkspace({ sessionId: id, operationId }), { code: 'STORAGE_UNAVAILABLE' });
    const pendingRemoval = removeOperation({ sessionId: id, operationId });
    await workspace.writeAt('page', 2, new Uint8Array([7, 8]));
    await workspace.writeAt('page', 3, new Uint8Array([9]));
    assert.deepEqual([...await workspace.read('page', 0, 4)], [0, 0, 7, 9]);
    assert.equal(profiler.snapshot().stages.workspace.opfsWriteBytes, 3);
    assert.equal(profiler.snapshot().stages.workspace.opfsReadBytes, 4);
    await workspace.closeFile('page');
    await workspace.append('page', new Uint8Array([5]));
    assert.deepEqual([...await workspace.read('page', 0, 5)], [0, 0, 7, 9, 5]);
    await workspace.append('input', new Uint8Array([4, 1, 3, 1, 2]));
    const sortProgress = [];
    await workspace.sort('input', 'output', { recordSize: 1, compare: (a, x, b, y) => a[x] - b[y], onProgress: progress => sortProgress.push(progress) });
    assert.deepEqual(sortProgress, [{ phase: 'runs', completed: 5, total: 5 }]);
    assert.deepEqual([...await workspace.read('output', 0, 5)], [1, 1, 2, 3, 4]);
    await workspace.append('temp-one', new Uint8Array([1]));
    await workspace.append('temp-two', new Uint8Array([2]));
    await workspace.removePrefix('temp-');
    quota = true;
    await assert.rejects(workspace.sort('input', 'failed', { recordSize: 1, compare: (a, x, b, y) => a[x] - b[y] }), { code: 'RESOURCE_LIMIT' });
    quota = false;
    const activeSession = await root.getDirectoryHandle(`zknife-${id}`);
    const activeOperation = await activeSession.getDirectoryHandle(operationId);
    assert.equal([...activeOperation.entriesMap.keys()].some(name => name === 'failed' || name.startsWith('sort-') || name.startsWith('temp-')), false);
    await assert.rejects(workspace.retainFiles(['output', 'missing']), { code: 'STORAGE_UNAVAILABLE' });
    assert.ok(activeOperation.entriesMap.has('input'));
    await workspace.retainFiles(['output']);
    assert.deepEqual([...activeOperation.entriesMap.keys()], ['output']);
    assert.deepEqual([...await workspace.read('output', 0, 5)], [1, 1, 2, 3, 4]);
    await workspace.close();
    await pendingRemoval;
    await cleanupAbandonedSessions();
    assert.ok(root.entriesMap.has(`zknife-${id}`));
    const session = await root.getDirectoryHandle(`zknife-${id}`);
    assert.equal(session.entriesMap.has(operationId), false);
    const quotaWorkspace = await createWorkspace({ sessionId: id, operationId });
    quota = true;
    await assert.rejects(quotaWorkspace.append('data', new Uint8Array([1])), { code: 'RESOURCE_LIMIT' });
    quota = false;
    await quotaWorkspace.remove();
    const limitedWorkspace = await createWorkspace({ sessionId: id, operationId, ledger: new ResourceLedger({ budget: 4096 }) });
    await limitedWorkspace.append('data', new Uint8Array(1000));
    await assert.rejects(limitedWorkspace.sort('data', 'sorted', { recordSize: 1, compare: (a, x, b, y) => a[x] - b[y] }), { code: 'RESOURCE_LIMIT' });
    await limitedWorkspace.remove();
    await tabLease.close();
    await cleanupAbandonedSessions();
    assert.equal(root.entriesMap.has(`zknife-${id}`), false);
    const owner = await createWorkspaceSession();
    const owned = owner.begin();
    const ownedWorkspace = await createWorkspace(owned);
    await ownedWorkspace.append('result', new Uint8Array([7]));
    await ownedWorkspace.close();
    await owner.close();
    assert.equal(root.entriesMap.has(`zknife-${owner.sessionId}`), false);
  } finally {
    if (previous) Object.defineProperty(globalThis, 'navigator', previous);
    else delete globalThis.navigator;
  }
});

async function controlledRemoval({ busyFailures, errorName = 'NoModificationAllowedError' }, run) {
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'navigator'), originalTimer = globalThis.setTimeout;
  const operationId = '20000000-0000-4000-8000-000000000000', sessionId = id;
  const lockName = `zknife-${sessionId}/${operationId}`, held = new Set(), delays = [];
  let attempts = 0, present = true;
  const session = { async removeEntry(name, options) {
    assert.equal(name, operationId); assert.deepEqual(options, { recursive: true });
    assert.ok(held.has(lockName), 'exclusive operation lease is held during removal');
    attempts++;
    if (attempts <= busyFailures) throw new DOMException('Handle still open', errorName);
    if (!present) throw new DOMException('Missing', 'NotFoundError');
    present = false;
  } };
  const root = { async getDirectoryHandle(name) { assert.equal(name, `zknife-${sessionId}`); return session; } };
  const locks = { async request(name, _options, callback) {
    assert.ok(!held.has(name)); held.add(name);
    try { return await callback({ name }); } finally { held.delete(name); }
  } };
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { storage: { getDirectory: async () => root }, locks } });
  globalThis.setTimeout = (callback, delay) => { delays.push(delay); queueMicrotask(callback); return 0; };
  try { await run({ sessionId, operationId, held, delays, attempts: () => attempts, present: () => present }); }
  finally {
    globalThis.setTimeout = originalTimer;
    if (previous) Object.defineProperty(globalThis, 'navigator', previous); else delete globalThis.navigator;
  }
}

test('operation cleanup waits for delayed OPFS handle release under its exclusive lease', async () => {
  await controlledRemoval({ busyFailures: 3 }, async context => {
    await removeOperation(context);
    assert.equal(context.attempts(), 4);
    assert.deepEqual(context.delays, [10, 20, 40]);
    assert.equal(context.present(), false);
    assert.equal(context.held.size, 0);
  });
});

test('permanently busy OPFS cleanup fails explicitly and releases its lease', async () => {
  await controlledRemoval({ busyFailures: Infinity }, async context => {
    await assert.rejects(removeOperation(context), error => error.code === 'STORAGE_UNAVAILABLE' && error.details.stage === 'operation-cleanup');
    assert.equal(context.attempts(), 10);
    assert.equal(context.delays.length, 9);
    assert.equal(context.present(), true);
    assert.equal(context.held.size, 0);
  });
});

test('unrelated storage failures are not retried', async () => {
  await controlledRemoval({ busyFailures: 1, errorName: 'SecurityError' }, async context => {
    await assert.rejects(removeOperation(context), { code: 'STORAGE_UNAVAILABLE' });
    assert.equal(context.attempts(), 1);
    assert.deepEqual(context.delays, []);
    assert.equal(context.held.size, 0);
  });
});

test('abandoned session cleanup retries only while holding the exclusive session lease', async () => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'navigator'), originalTimer = globalThis.setTimeout;
  const abandoned = `zknife-${id}`, active = 'zknife-30000000-0000-4000-8000-000000000000', held = new Set();
  const entries = new Map([[abandoned, { kind: 'directory' }], [active, { kind: 'directory' }]]);
  let attempts = 0;
  const root = {
    async *entries() { yield* entries; },
    async removeEntry(name) {
      assert.equal(name, abandoned); assert.ok(held.has(name));
      if (++attempts < 3) throw new DOMException('Handle still open', 'NoModificationAllowedError');
      entries.delete(name);
    },
  };
  const locks = { async request(name, _options, callback) {
    if (name === active) return callback(null);
    held.add(name);
    try { return await callback({ name }); } finally { held.delete(name); }
  } };
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { storage: { getDirectory: async () => root }, locks } });
  globalThis.setTimeout = callback => { queueMicrotask(callback); return 0; };
  try {
    await cleanupAbandonedSessions();
    assert.equal(attempts, 3); assert.ok(!entries.has(abandoned)); assert.ok(entries.has(active)); assert.equal(held.size, 0);
  } finally {
    globalThis.setTimeout = originalTimer;
    if (previous) Object.defineProperty(globalThis, 'navigator', previous); else delete globalThis.navigator;
  }
});
