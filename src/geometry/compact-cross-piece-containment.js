import { exactRational as r } from './exact-clip.js';
import { buildShellHierarchy, classifySourceMaterialSide } from './source-shells.js';
import { ResourceLedger } from './resources.js';
import { GeometryError } from './errors.js';

const HEADER = 84, STL = 50, FACET = 88, BOUNDS = 48, BATCH = 512;
const valid = n => Number.isSafeInteger(n) && n >= 0;
const view = b => new DataView(b.buffer, b.byteOffset, b.byteLength);
const fail = (code, message) => { throw new GeometryError(code, message, { stage: 'compact-cross-piece-containment' }); };
const sub = (a, b) => a.map((x, i) => r.subtract(x, b[i]));
const cross = (a, b) => [r.subtract(r.multiply(a[1], b[2]), r.multiply(a[2], b[1])), r.subtract(r.multiply(a[2], b[0]), r.multiply(a[0], b[2])), r.subtract(r.multiply(a[0], b[1]), r.multiply(a[1], b[0]))];
const compare = (a, b) => { const n = a[0] * b[1] - b[0] * a[1]; return n < 0n ? -1 : n > 0n ? 1 : 0; };

/**
 * Prove that distinct immutable binary STL pieces have disjoint open material
 * interiors. Preconditions: each file has passed rounded closed-manifold,
 * orientation, self-intersection and shell-nesting validation; the rounded
 * cross-piece contact certificate has passed for these exact files, forbidding
 * all boundary intersections except certified shared wall simplices. Inputs
 * must not change between those proofs and this one.
 *
 * For every oriented facet, query the exact infinitesimal material side of its
 * rational centroid against every other piece. Boundary contact is allowed:
 * the oracle steps strictly along the inward normal before classifying. With
 * embedded closed boundaries and no forbidden cross-piece crossings, any
 * nonempty open overlap has a boundary facet whose material-side neighborhood
 * is inside the other piece; checking both directions also detects containment.
 * The parity oracle includes all shells of each piece, including cavities and
 * nested islands. No floating epsilon, volume equality, or assumption that
 * pieces have disjoint AABBs is used. Bounds from actual STL bytes reject
 * only strictly disjoint piece pairs, facets, or exact centroids.
 *
 * Workspace sorting must use the same ledger. Temporary hierarchy storage is
 * external and one piece hierarchy is live at a time. This is a separate
 * certificate; it does not establish the stated preconditions or publication.
 */
export async function certifyCompactCrossPieceContainment({ serialized, workspace, ledger = new ResourceLedger(), signal, onProgress }) {
  if (!serialized || !valid(serialized.count) || !valid(serialized.count * BOUNDS) || typeof serialized.readPieces !== 'function' || !workspace || ['read', 'size', 'append', 'sort', 'removePrefix'].some(k => typeof workspace[k] !== 'function') || !ledger || typeof ledger.reserve !== 'function' || typeof ledger.release !== 'function') fail('PRECISION_LIMIT', 'Invalid cross-piece containment inputs');
  const prefix = `compact-cross-containment-${crypto.randomUUID()}`, key = Symbol(prefix), boundsFile = `${prefix}-bounds`;
  const cancel = () => { if (signal?.aborted) fail('CANCELLED', 'Geometry operation cancelled'); };
  const checked = Object.create(workspace);
  for (const method of ['read', 'size', 'append']) checked[method] = async (...args) => { cancel(); return workspace[method](...args); };
  checked.sort = async (input, output, options) => { cancel(); return workspace.sort(input, output, { ...options, onProgress: event => { cancel(); options?.onProgress?.(event); } }); };
  async function read(name, offset, length) {
    const bytes = await checked.read(name, offset, length);
    if (!(bytes instanceof Uint8Array) || bytes.length !== length) fail('STORAGE_UNAVAILABLE', 'Serialized containment data is incomplete');
    return bytes;
  }
  async function piece(index) {
    cancel(); const list = await serialized.readPieces(index, 1), p = list?.[0];
    if (!Array.isArray(list) || list.length !== 1 || !p || !valid(p.component) || p.component > 0xffffffff || typeof p.name !== 'string' || !p.name || !valid(p.triangleCount) || !p.triangleCount || p.triangleCount > 0xffffffff || p.size !== HEADER + p.triangleCount * STL || await checked.size(p.name) !== p.size) fail('INVALID_OUTPUT', 'Invalid serialized piece metadata');
    const header = await read(p.name, 0, HEADER); if (view(header).getUint32(80, true) !== p.triangleCount) fail('INVALID_OUTPUT', 'Serialized STL header does not match its length');
    return p;
  }
  async function readBounds(index) {
    const d = view(await read(boundsFile, index * BOUNDS, BOUNDS));
    return Array.from({ length: 3 }, (_, axis) => [d.getFloat64(axis * 8, true), d.getFloat64(24 + axis * 8, true)]);
  }
  const overlaps = (a, b) => a.every((range, axis) => range[0] <= b[axis][1] && b[axis][0] <= range[1]);
  let failure, result, queries = 0;
  try {
    ledger.reserve(key, 2 * 1024 * 1024);
    await checked.append(boundsFile, new Uint8Array());
    let previous = -1;
    for (let index = 0; index < serialized.count; index++) {
      const p = await piece(index);
      if (p.component <= previous) fail('INVALID_OUTPUT', 'Serialized components are missing, duplicated or unordered');
      previous = p.component;
      const low = [Infinity, Infinity, Infinity], high = [-Infinity, -Infinity, -Infinity];
      for (let start = 0; start < p.triangleCount;) {
        const n = Math.min(BATCH, p.triangleCount - start), data = view(await read(p.name, HEADER + start * STL, n * STL));
        for (let i = 0; i < n; i++) for (let k = 0; k < 9; k++) {
          const value = data.getFloat32(i * STL + 12 + k * 4, true), axis = k % 3;
          if (!Number.isFinite(value)) fail('INVALID_OUTPUT', 'Serialized facet has a nonfinite coordinate');
          low[axis] = Math.min(low[axis], value); high[axis] = Math.max(high[axis], value);
        }
        start += n;
        if (onProgress) await onProgress({ phase: 'cross-piece-bounds', piece: index, completed: start, total: p.triangleCount });
      }
      const bytes = new Uint8Array(BOUNDS), data = view(bytes);
      for (let axis = 0; axis < 3; axis++) { data.setFloat64(axis * 8, low[axis], true); data.setFloat64(24 + axis * 8, high[axis], true); }
      await checked.append(boundsFile, bytes);
    }
    for (let targetIndex = 0; targetIndex < serialized.count; targetIndex++) {
      const targetBounds = await readBounds(targetIndex);
      let needsHierarchy = false;
      for (let i = 0; i < serialized.count; i++) {
        if (i !== targetIndex && overlaps(targetBounds, await readBounds(i))) { needsHierarchy = true; break; }
      }
      if (!needsHierarchy) continue;
      const target = await piece(targetIndex);
      const base = `${prefix}-${targetIndex}`, input = `${base}-facets`, hierarchyPrefix = `${base}-hierarchy`;
      await checked.append(input, new Uint8Array());
      for (let start = 0; start < target.triangleCount;) {
        const n = Math.min(BATCH, target.triangleCount - start), bytes = view(await read(target.name, HEADER + start * STL, n * STL)), out = new Uint8Array(n * FACET), d = view(out);
        for (let i = 0; i < n; i++) {
          d.setFloat64(i * FACET, 0, true); d.setFloat64(i * FACET + 8, start + i, true);
          for (let k = 0; k < 9; k++) { const value = bytes.getFloat32(i * STL + 12 + k * 4, true); if (!Number.isFinite(value)) fail('INVALID_OUTPUT', 'Serialized facet has a nonfinite coordinate'); d.setFloat64(i * FACET + 16 + 8 * k, value, true); }
        }
        await checked.append(input, out); start += n;
      }
      const hierarchy = await buildShellHierarchy(checked, input, target.triangleCount, hierarchyPrefix);
      const bounds = targetBounds.map(range => range.map(r.fromNumber));
      for (let sourceIndex = 0; sourceIndex < serialized.count; sourceIndex++) {
        if (sourceIndex === targetIndex || !overlaps(targetBounds, await readBounds(sourceIndex))) continue;
        const source = await piece(sourceIndex); if (source.component === target.component || source.name === target.name) fail('INVALID_OUTPUT', 'Serialized pieces are not distinct');
        for (let start = 0; start < source.triangleCount;) {
          cancel(); const n = Math.min(BATCH, source.triangleCount - start), bytes = view(await read(source.name, HEADER + start * STL, n * STL));
          for (let i = 0; i < n; i++) {
            cancel();
            let disjoint = false;
            for (let axis = 0; axis < 3; axis++) {
              const a = bytes.getFloat32(i * STL + 12 + axis * 4, true), b = bytes.getFloat32(i * STL + 24 + axis * 4, true), c = bytes.getFloat32(i * STL + 36 + axis * 4, true);
              if (!Number.isFinite(a) || !Number.isFinite(b) || !Number.isFinite(c)) fail('INVALID_OUTPUT', 'Serialized facet has a nonfinite coordinate');
              if (Math.max(a, b, c) < targetBounds[axis][0] || Math.min(a, b, c) > targetBounds[axis][1]) { disjoint = true; break; }
            }
            if (disjoint) continue;
            const vertices = Array.from({ length: 3 }, (_, v) => Array.from({ length: 3 }, (_, axis) => r.fromNumber(bytes.getFloat32(i * STL + 12 + v * 12 + axis * 4, true))));
            const point = [0, 1, 2].map(axis => r.divide(r.add(r.add(vertices[0][axis], vertices[1][axis]), vertices[2][axis]), [3n, 1n]));
            if (point.some((x, axis) => compare(x, bounds[axis][0]) < 0 || compare(x, bounds[axis][1]) > 0)) continue;
            const normal = cross(sub(vertices[1], vertices[0]), sub(vertices[2], vertices[0]));
            if (normal.every(x => x[0] === 0n)) fail('INVALID_OUTPUT', 'Serialized facet is degenerate');
            const inward = normal.map(x => r.subtract(r.zero, x));
            const result = await classifySourceMaterialSide({ workspace: checked, hierarchy, point, direction: inward });
            queries++; if (!valid(queries)) fail('RESOURCE_LIMIT', 'Containment query count exceeds addressable capacity');
            if (result === 'inside') fail('INVALID_OUTPUT', 'Distinct serialized pieces have overlapping material interiors');
            if (result !== 'outside') fail('INVALID_OUTPUT', 'Cannot certify a cross-piece material-side witness');
          }
          start += n;
          if (onProgress) await onProgress({ phase: 'cross-piece-containment', target: targetIndex, source: sourceIndex, completed: start, total: source.triangleCount });
        }
      }
      await workspace.removePrefix(base);
    }
    cancel(); result = { crossPieceMaterialSeparation: true, exactQueries: queries };
  } catch (error) {
    failure = error instanceof GeometryError && error.code === 'INVALID_STL' ? new GeometryError('INVALID_OUTPUT', error.message, { stage: 'compact-cross-piece-containment', causeStage: error.details?.stage }) : error;
  }
  try { await workspace.removePrefix(prefix); } catch (error) { failure ??= error; }
  ledger.release(key);
  if (failure) throw failure;
  return result;
}
