import { GeometryError } from './errors.js';

export const DEFAULT_RESOURCE_BUDGET = 2 * 1024 ** 3;

/** Worker buffer capacities and conservative bookkeeping estimates. */
export class ResourceLedger {
  constructor({ budget = DEFAULT_RESOURCE_BUDGET } = {}) {
    if (!Number.isFinite(budget) || budget <= 0) throw new GeometryError('RESOURCE_LIMIT', 'Resource budget must be positive');
    this.budget = budget;
    this.live = new Map();
    // Only own data properties of frozen objects are stable. Descendants are
    // still traversed on every check: they may be mutable or share buffers.
    this.frozenChildren = new WeakMap();
    this.peak = { measuredArrayBufferBytes: 0, gpuBufferBytes: 0, temporaryFileBytes: 0, estimatedHousekeepingBytes: 0, estimatedPendingBytes: 0, estimatedTotalBytes: 0 };
  }

  /** Call before allocation using reserve; replace reservation with track after allocation. */
  reserve(key, bytes) {
    if (!Number.isFinite(bytes) || bytes < 0) throw new GeometryError('RESOURCE_LIMIT', 'Resource reservation must be finite and nonnegative');
    const previous = this.live.get(key);
    this.live.set(key, { pending: bytes });
    try { this.check(key); } catch (error) {
      if (previous) this.live.set(key, previous); else this.live.delete(key);
      throw error;
    }
  }

  track(key, value, { entries = 0 } = {}) {
    if (!Number.isFinite(entries) || entries < 0) throw new GeometryError('RESOURCE_LIMIT', 'Resource estimates must be finite and nonnegative');
    const previous = this.live.get(key);
    this.live.set(key, { value, entries });
    try { this.check(key); } catch (error) {
      if (previous) this.live.set(key, previous); else this.live.delete(key);
      throw error;
    }
  }

  /** Account an operation-owned, immutable object graph without rewalking it on every allocation.
   * Shared arrays may be counted again elsewhere, which is conservative. Mutable or
   * buffer-backed graphs use track() instead so capacity changes remain visible. */
  trackStable(key, value) {
    const snapshot = new ResourceLedger({ budget: this.budget });
    snapshot.live.set(key, { value });
    let hasBuffers = false;
    const usage = snapshot.measure({ includePool: false, onBuffer: () => { hasBuffers = true; } });
    if (hasBuffers) return this.track(key, value);
    return this.track(key, null, { entries: usage.estimatedHousekeepingBytes / 64 - 1 });
  }

  /** Track requested GPU buffer capacities, not measured device memory. */
  trackGpu(key, bytes) {
    if (!Number.isSafeInteger(bytes) || bytes < 0) throw new GeometryError('RESOURCE_LIMIT', 'GPU buffer capacity must be a nonnegative integer');
    const previous = this.live.get(key);
    this.live.set(key, { gpu: bytes });
    try { this.check(key); } catch (error) {
      if (previous) this.live.set(key, previous); else this.live.delete(key);
      throw error;
    }
  }

  /** File bytes are disk usage, not part of the worker memory estimate. */
  trackTemporaryFile(key, bytes) {
    if (!Number.isSafeInteger(bytes) || bytes < 0) throw new GeometryError('RESOURCE_LIMIT', 'Temporary file size must be a nonnegative integer');
    const previous = this.live.get(key);
    this.live.set(key, { file: bytes });
    try { this.check(key); } catch (error) {
      if (previous) this.live.set(key, previous); else this.live.delete(key);
      throw error;
    }
  }

  release(key) { this.live.delete(key); }

  measure({ includePool = true, onBuffer } = {}) {
    const seen = new Set(), buffers = new Set();
    let arrays = 0, entries = this.live.size, pending = 0, gpuBufferBytes = 0, temporaryFileBytes = 0;
    const visit = value => {
      if (!value || typeof value !== 'object' || seen.has(value)) return;
      seen.add(value);
      if (Array.isArray(value)) {
        arrays++;
        if (value.length === 0) {
          // Empty typed-array-pool buckets are common; retain custom-property
          // accounting without expensive frozen-container inspection.
          for (const key in value) {
            if (!Object.hasOwn(value, key)) continue;
            const child = value[key];
            if (child && typeof child === 'object') visit(child);
          }
          return;
        }
      }
      else if (ArrayBuffer.isView(value)) { buffers.add(value.buffer); arrays++; return; }
      else if (value instanceof ArrayBuffer || (typeof SharedArrayBuffer !== 'undefined' && value instanceof SharedArrayBuffer)) { buffers.add(value); return; }
      else if (value instanceof Map) { entries += value.size; for (const [key, item] of value) { visit(key); visit(item); } return; }
      else if (value instanceof Set) { entries += value.size; for (const item of value) visit(item); return; }
      // Frozen ordinary containers have stable own data properties. Cache
      // their object-valued children, but never cache a subtree's total:
      // descendants and resizable backing stores can change independently.
      const cacheable = (Array.isArray(value) || Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null)
        && Object.isFrozen(value);
      let children = cacheable && this.frozenChildren.get(value);
      if (!children && cacheable) {
        children = [];
        for (const key in value) {
          if (!Object.hasOwn(value, key)) continue;
          const property = Object.getOwnPropertyDescriptor(value, key);
          if (!property || !('value' in property)) { children = null; break; }
          if (property.value && typeof property.value === 'object') children.push(property.value);
        }
        if (children) this.frozenChildren.set(value, children);
      }
      if (children) {
        for (const child of children) visit(child);
      } else {
        // Do not materialize every index in mutable, potentially huge arrays.
        for (const key in value) {
          if (!Object.hasOwn(value, key)) continue;
          const child = value[key];
          if (child && typeof child === 'object') visit(child);
        }
      }
    };
    for (const record of this.live.values()) {
      visit(record.value);
      pending += record.pending || 0;
      gpuBufferBytes += record.gpu || 0;
      temporaryFileBytes += record.file || 0;
      entries += record.entries || 0;
    }
    // typedarray-pool retains capacity between operations within this worker.
    if (includePool) visit(globalThis.__TYPEDARRAY_POOL);
    let measuredArrayBufferBytes = 0;
    for (const buffer of buffers) { onBuffer?.(buffer); measuredArrayBufferBytes += buffer.byteLength; }
    const estimatedHousekeepingBytes = 64 * (arrays + entries);
    const estimatedTotalBytes = measuredArrayBufferBytes + gpuBufferBytes + estimatedHousekeepingBytes + pending;
    return { measuredArrayBufferBytes, gpuBufferBytes, temporaryFileBytes, estimatedHousekeepingBytes, estimatedPendingBytes: pending, estimatedTotalBytes };
  }

  check(key) {
    const usage = this.measure();
    for (const name of Object.keys(usage)) this.peak[name] = Math.max(this.peak[name], usage[name]);
    if (usage.estimatedTotalBytes > this.budget) throw new GeometryError('RESOURCE_LIMIT', 'Operation exceeds the estimated desktop memory budget', {
      budget: this.budget, ...usage,
      allocation: typeof key === 'symbol' ? key.description : typeof key === 'string' ? key : undefined,
    });
    return usage;
  }

  report() {
    return { budget: this.budget, peak: { ...this.peak }, coefficients: { housekeepingEntryBytes: 64 }, note: 'ArrayBuffer capacities, requested GPU buffer capacities and temporary-file bytes are tracked separately; housekeeping and pending operation memory are estimates, not browser or device memory measurements.' };
  }
}
