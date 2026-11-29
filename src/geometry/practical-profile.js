// All stage times are inclusive; they must not be summed. Unknown metrics stay null.
const FIELDS = ['elapsedMs', 'triangleVisits', 'cpuMs', 'sourceReadMs', 'opfsReadMs', 'opfsWriteMs', 'uploadEnqueueMs', 'uploadBytes', 'gpuPassMs', 'readbackWaitMs', 'readbackBytes', 'opfsReadBytes', 'opfsWriteBytes'];

export function createPracticalProfile() {
  const stages = Object.create(null), active = new Map(), unavailable = new Map();
  const stage = name => stages[name] ??= Object.fromEntries(FIELDS.map(field => [field, null]));
  return {
    stages,
    add(name, field, value) {
      if (!FIELDS.includes(field) || !Number.isFinite(value)) throw new TypeError(`Invalid profiling metric: ${field}`);
      if (unavailable.get(name)?.has(field)) return;
      const entry = stage(name);
      entry[field] = (entry[field] ?? 0) + value;
    },
    invalidate(name, field) {
      if (!FIELDS.includes(field)) throw new TypeError(`Invalid profiling metric: ${field}`);
      if (!unavailable.has(name)) unavailable.set(name, new Set());
      unavailable.get(name).add(field);
      stage(name)[field] = null;
    },
    measure(name, field, fn) {
      const start = performance.now();
      let result;
      try { result = fn(); } catch (error) { this.add(name, field, performance.now() - start); throw error; }
      if (result && typeof result.then === 'function') return Promise.resolve(result).finally(() => this.add(name, field, performance.now() - start));
      this.add(name, field, performance.now() - start);
      return result;
    },
    start(name) { stage(name); active.set(name, performance.now()); },
    end(name) { const start = active.get(name); if (start !== undefined) { this.add(name, 'elapsedMs', performance.now() - start); active.delete(name); } },
    snapshot() {
      const now = performance.now(), copy = {};
      for (const [name, entry] of Object.entries(stages)) {
        const elapsedMs = active.has(name) ? (entry.elapsedMs ?? 0) + now - active.get(name) : entry.elapsedMs;
        copy[name] = { ...entry, elapsedMs, trianglesPerMs: entry.triangleVisits !== null && elapsedMs > 0 ? entry.triangleVisits / elapsedMs : null };
      }
      return { stages: copy };
    },
  };
}
