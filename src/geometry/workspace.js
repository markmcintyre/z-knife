import { GeometryError } from './errors.js';

const CHUNK = 8 * 1024 * 1024;
const RUN_MEMORY = 32 * 1024 * 1024;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const unavailable = (stage, error) => new GeometryError(error?.name === 'QuotaExceededError' ? 'RESOURCE_LIMIT' : 'STORAGE_UNAVAILABLE',
  error?.name === 'QuotaExceededError' ? 'Temporary storage quota exceeded.' : 'Temporary storage is unavailable.',
  { stage, reason: error instanceof Error ? error.message : String(error) });
const fail = (stage, error) => { if (error instanceof GeometryError) throw error; throw unavailable(stage, error); };
const validId = value => typeof value === 'string' && UUID.test(value);
const sessionName = id => `zknife-${id}`;
const validName = name => typeof name === 'string' && /^[a-zA-Z0-9_.-]+$/.test(name) && name !== '.' && name !== '..';

// Web Locks can be released before a terminated worker's OPFS sync handles
// have actually closed. Retry only this transient removal error, while still
// holding the relevant exclusive lease. A persistent failure remains coded.
const REMOVAL_RETRY_DELAYS = [10, 20, 40, 80, 160, 320, 640, 1000, 1000];
async function removeAfterHandleRelease(directory, name) {
  for (let attempt = 0;; attempt++) {
    try { await directory.removeEntry(name, { recursive: true }); return; }
    catch (error) {
      if (error?.name !== 'NoModificationAllowedError' || attempt >= REMOVAL_RETRY_DELAYS.length) throw error;
      await new Promise(resolve => setTimeout(resolve, REMOVAL_RETRY_DELAYS[attempt]));
    }
  }
}

async function rootDirectory() {
  if (!globalThis.navigator?.storage?.getDirectory || !globalThis.navigator?.locks?.request) throw unavailable('workspace', 'OPFS and Web Locks are required');
  try { return await navigator.storage.getDirectory(); } catch (error) { fail('workspace', error); }
}

async function acquireLease(name, options, stage) {
  let release, acquired, rejectAcquired;
  const held = new Promise(resolve => { release = resolve; });
  const ready = new Promise((resolve, reject) => { acquired = resolve; rejectAcquired = reject; });
  let request;
  try {
    request = navigator.locks.request(name, options, async lock => {
      if (!lock) throw new Error('Workspace lease was not granted');
      acquired();
      await held;
    });
    request.catch(rejectAcquired);
    await ready;
  } catch (error) { fail(stage, error); }
  let closed = false;
  return { async close() { if (!closed) { closed = true; release(); try { await request; } catch (error) { fail(stage, error); } } } };
}

/** Hold this lease in the tab for as long as its result files are reachable. */
export async function acquireSessionLease(sessionId) {
  if (!validId(sessionId) || !globalThis.navigator?.locks?.request) throw unavailable('session-lease', 'Invalid session or Web Locks unavailable');
  return acquireLease(sessionName(sessionId), { mode: 'shared' }, 'session-lease');
}

const operationLock = (sessionId, operationId) => `${sessionName(sessionId)}/${operationId}`;

/** Only sessions whose lease can be acquired exclusively are abandoned. */
export async function cleanupAbandonedSessions() {
  const root = await rootDirectory();
  try {
    for await (const [name, entry] of root.entries()) {
      if (entry.kind !== 'directory' || !name.startsWith('zknife-') || !validId(name.slice(7))) continue;
      await navigator.locks.request(name, { mode: 'exclusive', ifAvailable: true }, async lock => {
        if (lock) await removeAfterHandleRelease(root, name);
      });
    }
  } catch (error) { fail('startup-cleanup', error); }
}

/** Remove an operation after its worker has terminated. */
export async function removeOperation({ sessionId, operationId }) {
  if (!validId(sessionId) || !validId(operationId)) throw unavailable('operation-cleanup', 'Invalid workspace identifier');
  const root = await rootDirectory();
  const lease = await acquireLease(operationLock(sessionId, operationId), { mode: 'exclusive' }, 'operation-cleanup');
  try {
    const session = await root.getDirectoryHandle(sessionName(sessionId));
    await removeAfterHandleRelease(session, operationId);
  } catch (error) { if (error?.name !== 'NotFoundError') fail('operation-cleanup', error); }
  finally { await lease.close(); }
}

/** Dedicated-worker OPFS workspace. File reads and writes use at most 8 MiB per call. */
export async function createWorkspace({ sessionId, operationId, ledger, profiler }) {
  if (!validId(sessionId) || !validId(operationId)) throw unavailable('workspace', 'Invalid workspace identifier');
  const root = await rootDirectory();
  const lease = await acquireSessionLease(sessionId);
  let operationLease;
  try { operationLease = await acquireLease(operationLock(sessionId, operationId), { mode: 'exclusive', ifAvailable: true }, 'workspace'); }
  catch (error) { await lease.close(); throw error; }
  let session, directory;
  try {
    session = await root.getDirectoryHandle(sessionName(sessionId), { create: true });
    try {
      await session.getDirectoryHandle(operationId);
      throw unavailable('workspace', 'Operation directory already exists');
    } catch (error) {
      if (error?.name !== 'NotFoundError') throw error;
    }
    directory = await session.getDirectoryHandle(operationId, { create: true });
  } catch (error) { await operationLease.close(); await lease.close(); fail('workspace', error); }
  const files = new Map(), fileKeys = new Map();
  const trackSize = (name, bytes) => {
    if (!ledger) return;
    let key = fileKeys.get(name);
    if (!key) { key = Symbol(`temporary-file:${name}`); fileKeys.set(name, key); }
    ledger.trackTemporaryFile(key, bytes);
  };
  const releaseFile = name => {
    const key = fileKeys.get(name);
    if (key) { ledger?.release(key); fileKeys.delete(name); }
  };
  let closed = false, removed = false, retaining = false, retained = false, active = 0, drained = null;
  const ensureOpen = () => { if (closed) throw unavailable('workspace', 'Workspace is closed'); };
  const runOperation = async (mutating, operation) => {
    ensureOpen();
    if (retaining) throw unavailable('workspace-retain', 'Workspace publication is in progress');
    if (retained && mutating) throw unavailable('workspace-retain', 'Published workspace is read-only');
    active++;
    try { return await operation(); }
    finally { if (--active === 0 && drained) { const resolve = drained; drained = null; resolve(); } }
  };
  const file = async (name, create = false) => {
    ensureOpen();
    if (!validName(name)) throw unavailable('workspace', 'Invalid workspace file name');
    if (files.has(name)) return files.get(name);
    const opening = (async () => {
      try {
        const handle = await directory.getFileHandle(name, { create });
        if (typeof handle.createSyncAccessHandle !== 'function') throw new Error('OPFS sync file access is unavailable');
        const access = await handle.createSyncAccessHandle();
        try { trackSize(name, access.getSize()); } catch (error) { access.close(); throw error; }
        return { handle, access };
      } catch (error) { fail('workspace-file', error); }
    })();
    files.set(name, opening);
    try { return await opening; } catch (error) { files.delete(name); throw error; }
  };
  const flush = access => profiler
    ? profiler.measure('workspace', 'opfsWriteMs', () => access.flush())
    : access.flush();
  const closeFile = async name => {
    const pending = files.get(name);
    if (!pending) return;
    files.delete(name);
    const { access } = await pending;
    try { flush(access); access.close(); } catch (error) { try { access.close(); } catch {} fail('workspace-close', error); }
  };
  const writeBytes = (name, access, position, bytes) => {
    try {
      for (let offset = 0; offset < bytes.length;) {
        const end = Math.min(offset + CHUNK, bytes.length);
        while (offset < end) {
          const written = profiler
            ? profiler.measure('workspace', 'opfsWriteMs', () => access.write(bytes.subarray(offset, end), { at: position }))
            : access.write(bytes.subarray(offset, end), { at: position });
          if (profiler && written) profiler.add('workspace', 'opfsWriteBytes', written);
          if (!written) throw new Error('Temporary file write made no progress');
          offset += written; position += written;
        }
      }
      trackSize(name, access.getSize());
    } catch (error) {
      try { trackSize(name, access.getSize()); } catch {}
      fail('workspace-write', error);
    }
  };
  const bytesOf = value => {
    const bytes = value instanceof Uint8Array ? value : value instanceof ArrayBuffer ? new Uint8Array(value) : null;
    if (!bytes) throw unavailable('workspace-write', 'Expected bytes');
    return bytes;
  };
  const append = async (name, value) => {
    const bytes = bytesOf(value), { access } = await file(name, true);
    try { writeBytes(name, access, access.getSize(), bytes); } catch (error) { fail('workspace-append', error); }
  };
  const writeAt = async (name, position, value) => {
    const bytes = bytesOf(value);
    if (!Number.isSafeInteger(position) || position < 0 || !Number.isSafeInteger(position + bytes.length)) throw unavailable('workspace-write', 'Invalid write position');
    const { access } = await file(name, true);
    writeBytes(name, access, position, bytes);
  };
  const read = async (name, offset, length) => {
    if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(length) || length < 0 || length > CHUNK) throw unavailable('workspace-read', 'Invalid bounded read');
    const { access } = await file(name);
    try {
      const size = Math.min(length, Math.max(0, access.getSize() - offset));
      const data = new Uint8Array(size);
      let readBytes = 0;
      while (readBytes < size) {
        const count = profiler
          ? profiler.measure('workspace', 'opfsReadMs', () => access.read(data.subarray(readBytes), { at: offset + readBytes }))
          : access.read(data.subarray(readBytes), { at: offset + readBytes });
        if (profiler && count) profiler.add('workspace', 'opfsReadBytes', count);
        if (!count) throw new Error('Unexpected end of temporary file');
        readBytes += count;
      }
      return data;
    } catch (error) { fail('workspace-read', error); }
  };
  const size = async name => { const { access } = await file(name); try { return access.getSize(); } catch (error) { fail('workspace-read', error); } };
  const removeFile = async name => {
    ensureOpen();
    if (!validName(name)) throw unavailable('workspace-remove', 'Invalid workspace file name');
    await closeFile(name);
    try { await directory.removeEntry(name); } catch (error) { if (error?.name !== 'NotFoundError') fail('workspace-remove', error); }
    releaseFile(name);
  };
  const removePrefix = async prefix => {
    ensureOpen();
    if (!validName(prefix)) throw unavailable('workspace-remove', 'Invalid workspace file prefix');
    try {
      for (;;) {
        const names = [];
        for await (const [name, entry] of directory.entries()) {
          if (entry.kind === 'file' && name.startsWith(prefix)) names.push(name);
          if (names.length === 256) break;
        }
        if (!names.length) break;
        for (const name of names) await removeFile(name);
      }
    } catch (error) { fail('workspace-remove', error); }
  };
  // Validate the complete retained set before removing anything. Enumeration
  // is bounded even when an operation produced many temporary runs.
  const retainFiles = async names => {
    ensureOpen();
    if (!Array.isArray(names) || names.some(name => !validName(name))) throw unavailable('workspace-retain', 'Invalid retained file name');
    const retained = new Set(names);
    try {
      for (const name of retained) {
        const handle = await directory.getFileHandle(name);
        if (handle.kind !== 'file') throw new Error('Retained entry is not a file');
      }
      for (;;) {
        const remove = [];
        for await (const [name, entry] of directory.entries()) {
          if (entry.kind !== 'file') throw new Error('Unexpected operation directory entry');
          if (!retained.has(name)) remove.push(name);
          if (remove.length === 256) break;
        }
        if (!remove.length) break;
        for (const name of remove) await removeFile(name);
      }
    } catch (error) { fail('workspace-retain', error); }
  };
  const sort = async (input, output, { recordSize, compare, onProgress }) => {
    if (!Number.isSafeInteger(recordSize) || recordSize < 1 || recordSize > CHUNK || typeof compare !== 'function' || input === output) throw unavailable('workspace-sort', 'Invalid sort specification');
    const total = await size(input);
    if (total % recordSize) throw unavailable('workspace-sort', 'Incomplete fixed-size record');
    try { await directory.getFileHandle(output); throw unavailable('workspace-sort', 'Output already exists'); }
    catch (error) { if (error?.name !== 'NotFoundError') throw error instanceof GeometryError ? error : unavailable('workspace-sort', error); }
    const chunkSize = Math.max(recordSize, Math.floor(CHUNK / recordSize) * recordSize);
    const recordsPerRun = Math.max(1, Math.floor(RUN_MEMORY / (recordSize + 8)));
    const runBytes = recordsPerRun * recordSize;
    const fanIn = Math.max(2, Math.min(16, Math.floor((16 * 1024 * 1024) / recordSize)));
    const block = Math.max(recordSize, Math.floor((64 * 1024) / recordSize) * recordSize);
    const runCount = Math.min(recordsPerRun, total / recordSize), runLength = runCount * recordSize;
    const runCapacity = runLength + runCount * 8 + 2 * Math.min(CHUNK, runLength);
    const mergeCapacity = total > runBytes ? fanIn * block + chunkSize + block : 0;
    const sortReservation = Symbol('workspace-sort');
    ledger?.reserve(sortReservation, Math.max(runCapacity, mergeCapacity));
    const temporaries = new Set();
    const tempName = () => { const name = `sort-${crypto.randomUUID()}`; temporaries.add(name); return name; };
    let complete = false, failure;
    try {
    let runs = [];
    for (let start = 0; start < total; start += runBytes) {
      const length = Math.min(runBytes, total - start), data = new Uint8Array(length);
      for (let offset = 0; offset < length; offset += CHUNK) data.set(await read(input, start + offset, Math.min(CHUNK, length - offset)), offset);
      const order = Uint32Array.from({ length: length / recordSize }, (_, i) => i);
      order.sort((a, b) => compare(data, a * recordSize, data, b * recordSize) || a - b);
      const name = tempName();
      let out = new Uint8Array(Math.min(chunkSize, length)), used = 0;
      for (const index of order) {
        if (used + recordSize > out.length) { await append(name, out.subarray(0, used)); used = 0; }
        out.set(data.subarray(index * recordSize, (index + 1) * recordSize), used); used += recordSize;
      }
      if (used) await append(name, out.subarray(0, used));
      await closeFile(name); runs.push(name);
      onProgress?.({ phase: 'runs', completed: start + length, total });
    }
    while (runs.length > 1) {
      const next = [];
      let mergedBytes = 0;
      onProgress?.({ phase: 'merge', completed: 0, total });
      for (let start = 0; start < runs.length; start += fanIn) {
        const group = runs.slice(start, start + fanIn), name = tempName();
        const cursors = await Promise.all(group.map(async (run, order) => ({ name: run, order, size: await size(run), position: 0, data: new Uint8Array(0), offset: 0 })));
        const refill = async cursor => {
          if (cursor.offset < cursor.data.length || cursor.position >= cursor.size) return;
          cursor.data = await read(cursor.name, cursor.position, Math.min(block, cursor.size - cursor.position));
          cursor.position += cursor.data.length; cursor.offset = 0;
        };
        const out = new Uint8Array(chunkSize), heap=[]; let used = 0;
        const less=(a,b)=>compare(a.data,a.offset,b.data,b.offset)||a.order-b.order;
        for(const cursor of cursors){
          await refill(cursor);if(cursor.offset>=cursor.data.length)continue;
          let at=heap.length;heap.push(cursor);
          while(at){const parent=(at-1)>>1;if(less(heap[parent],cursor)<=0)break;heap[at]=heap[parent];at=parent}heap[at]=cursor;
        }
        while (heap.length) {
          const best=heap[0];
          if (used + recordSize > out.length) {
            await append(name, out.subarray(0, used)); mergedBytes += used; used = 0;
            onProgress?.({ phase: 'merge', completed: mergedBytes, total });
          }
          out.set(best.data.subarray(best.offset, best.offset + recordSize), used); used += recordSize; best.offset += recordSize;
          if(best.offset>=best.data.length)await refill(best);
          if(best.offset>=best.data.length){const last=heap.pop();if(heap.length)heap[0]=last}
          if(heap.length){const first=heap[0];let at=0;for(;;){let child=at*2+1;if(child>=heap.length)break;if(child+1<heap.length&&less(heap[child+1],heap[child])<0)child++;if(less(first,heap[child])<=0)break;heap[at]=heap[child];at=child}heap[at]=first}
        }
        if (used) { await append(name, out.subarray(0, used)); mergedBytes += used; }
        await closeFile(name);
        for (const run of group) await removeFile(run);
        next.push(name);
      }
      runs = next;
    }
    if (runs.length) {
      const finalSize = await size(runs[0]);
      for (let offset = 0; offset < finalSize; offset += CHUNK) await append(output, await read(runs[0], offset, Math.min(CHUNK, finalSize - offset)));
      await removeFile(runs[0]);
    } else await append(output, new Uint8Array(0));
      complete = true;
    } catch (error) { failure = error; }
    for (const name of temporaries) {
      try { await removeFile(name); } catch (error) { failure ??= error; }
    }
    if (!complete || failure) {
      try { await removeFile(output); } catch (error) { failure ??= error; }
    }
    ledger?.release(sortReservation);
    if (failure) throw failure;
  };
  const closeFiles = async () => {
    let firstError;
    for (const name of [...files.keys()]) {
      try { await closeFile(name); } catch (error) { firstError ??= error; }
    }
    if (firstError) throw firstError;
  };
  return {
    append, writeAt, read, size, sort, removeFile, removePrefix, retainFiles,
    async closeFile(name) {
      ensureOpen();
      if (!validName(name)) throw unavailable('workspace-close', 'Invalid workspace file name');
      await closeFile(name);
    },
    async fileHandle(name) { const item = await file(name); try { flush(item.access); return item.handle; } catch (error) { fail('workspace-file', error); } },
    async close() { if (!closed) { try { await closeFiles(); } finally { closed = true; try { await operationLease.close(); } finally { await lease.close(); } } } },
    async remove() {
      if (removed) return;
      const cleanupLease = closed ? await acquireLease(operationLock(sessionId, operationId), { mode: 'exclusive', ifAvailable: true }, 'operation-cleanup') : null;
      let firstError;
      if (!closed) {
        try { await closeFiles(); } catch (error) { firstError = error; }
      }
      try { await removeAfterHandleRelease(session, operationId); removed = true; }
      catch (error) { if (error?.name !== 'NotFoundError') firstError ??= unavailable('operation-cleanup', error); else removed = true; }
      finally {
        if (cleanupLease) await cleanupLease.close();
        if (!closed) { closed = true; try { await operationLease.close(); } finally { await lease.close(); } }
      }
      if (removed) for (const name of [...fileKeys.keys()]) releaseFile(name);
      if (firstError) throw firstError;
    },
  };
}
