import { orient2d, orient3d } from 'robust-predicates';
import { GeometryError } from './errors.js';

const READ_BYTES = 8 * 1024 * 1024;
const VERTEX_BLOCK = 64 * 1024 - (64 * 1024 % 24);
const FACETS_PER_BATCH = 65536;
const NUMBER = /^[+-]?(?:(?:\d+\.?\d*)|(?:\.\d+))(?:[eE][+-]?\d+)?$/;
const INDEX = /^[+-]?\d+$/;
const invalid = message => { throw new GeometryError('INVALID_OBJ', message); };

/** Decode OBJ against a disk-backed vertex table; no per-model vertex array is retained. */
export async function visitObjFacets(file, { workspace, onBatch, onProgress, profiler, batchTriangles = FACETS_PER_BATCH, signal } = {}) {
  if (!(file instanceof Blob) || !file.size) invalid('OBJ is empty or inaccessible');
  if (!workspace) throw new GeometryError('STORAGE_UNAVAILABLE', 'Temporary storage is required to read OBJ.');
  if (!Number.isSafeInteger(batchTriangles) || batchTriangles < 1 || batchTriangles > 1048576) throw new GeometryError('RESOURCE_LIMIT', 'Invalid source batch size');
  const cancel = () => { if (signal?.aborted) throw new GeometryError('CANCELLED', 'Geometry operation cancelled'); };
  cancel();
  const name = `obj-vertices-${crypto.randomUUID()}.bin`;
  let vertexCount = 0, textureCount = 0, normalCount = 0, facets = 0;
  let vertices = new Float64Array(VERTEX_BLOCK / 8), vertexUsed = 0;
  let cache = null, cacheStart = -1, batch = null, used = 0, failure;
  const flushVertices = async () => {
    if (!vertexUsed) return;
    await workspace.append(name, new Uint8Array(vertices.buffer, 0, vertexUsed * 8));
    vertexUsed = 0; cache = null;
  };
  const vertex = async index => {
    const offset = index * 24, start = Math.floor(offset / VERTEX_BLOCK) * VERTEX_BLOCK;
    if (cacheStart !== start || !cache) {
      cache = await workspace.read(name, start, Math.min(VERTEX_BLOCK, vertexCount * 24 - start));
      cacheStart = start;
    }
    if (offset - start + 24 > cache.byteLength) throw new GeometryError('STORAGE_UNAVAILABLE', 'OBJ vertex storage is incomplete.');
    const view = new DataView(cache.buffer, cache.byteOffset + offset - start, 24);
    return [view.getFloat64(0, true), view.getFloat64(8, true), view.getFloat64(16, true)];
  };
  const emit = async () => {
    if (!used) return;
    profiler?.add('decoding-model', 'triangleVisits', used / 9);
    cancel();
    await onBatch?.(used === batch.length ? batch : batch.subarray(0, used), facets - used / 9, null);
    cancel();
    batch = null; used = 0;
  };
  const add = async (a, b, c) => {
    batch ??= new Float64Array(batchTriangles * 9);
    batch.set(a, used); batch.set(b, used + 3); batch.set(c, used + 6); used += 9; facets++;
    if (used === batch.length) await emit();
  };
  const number = token => {
    if (!NUMBER.test(token) || !Number.isFinite(Number(token))) invalid('OBJ contains an invalid number');
    return Number(token);
  };
  const index = (token, count) => {
    if (!INDEX.test(token)) invalid('OBJ contains an invalid face index');
    const value = Number(token);
    if (!Number.isSafeInteger(value) || !value) invalid('OBJ contains an invalid face index');
    const resolved = value > 0 ? value - 1 : count + value;
    if (resolved < 0 || resolved >= count) invalid('OBJ face index is out of range');
    return resolved;
  };
  const face = async words => {
    if (words.length < 3) invalid('OBJ face has fewer than three vertices');
    await flushVertices();
    const points = [];
    for (const word of words) {
      const parts = word.split('/');
      if (parts.length > 3 || !parts[0] || (parts.length === 2 && !parts[1]) || (parts.length === 3 && !parts[2])) invalid('OBJ face reference is malformed');
      const id = index(parts[0], vertexCount);
      if (parts.length > 1 && parts[1]) index(parts[1], textureCount);
      if (parts.length === 3) index(parts[2], normalCount);
      points.push(await vertex(id));
    }
    // Project onto the dominant normal plane, preserving winding and every boundary vertex.
    let normal = [0, 0, 0];
    for (let i = 0; i < points.length; i++) {
      const a = points[i], b = points[(i + 1) % points.length];
      normal[0] += (a[1] - b[1]) * (a[2] + b[2]);
      normal[1] += (a[2] - b[2]) * (a[0] + b[0]);
      normal[2] += (a[0] - b[0]) * (a[1] + b[1]);
    }
    const axis = Math.abs(normal[0]) >= Math.abs(normal[1]) && Math.abs(normal[0]) >= Math.abs(normal[2]) ? 0 : Math.abs(normal[1]) >= Math.abs(normal[2]) ? 1 : 2;
    const xy = points.map(p => axis === 0 ? [p[1], p[2]] : axis === 1 ? [p[0], p[2]] : [p[0], p[1]]);
    const turn = (a, b, c) => orient2d(...xy[a], ...xy[b], ...xy[c]);
    let winding = 0;
    for (let i = 0; i < xy.length; i++) {
      const a = xy[i], b = xy[(i + 1) % xy.length];
      if (a[0] === b[0] && a[1] === b[1]) invalid('OBJ face has a collapsed edge');
      winding += (a[0] - b[0]) * (a[1] + b[1]);
    }
    if (!Number.isFinite(winding) || !winding) invalid('OBJ face has zero or unrepresentable area');
    const sign = -Math.sign(winding);
    for (let i = 0; i < xy.length; i++) {
      for (let j = i + 1; j < xy.length; j++) {
        if (j === i + 1 || (i === 0 && j === xy.length - 1)) continue;
        const k = (i + 1) % xy.length, l = (j + 1) % xy.length;
        const a = turn(i, k, j), b = turn(i, k, l), c = turn(j, l, i), d = turn(j, l, k);
        if (![a, b, c, d].every(Number.isFinite)) invalid('OBJ face coordinates are unrepresentable');
        const within = (p, q, r) => xy[r][0] >= Math.min(xy[p][0], xy[q][0]) && xy[r][0] <= Math.max(xy[p][0], xy[q][0]) &&
          xy[r][1] >= Math.min(xy[p][1], xy[q][1]) && xy[r][1] <= Math.max(xy[p][1], xy[q][1]);
        if ((a === 0 && within(i, k, j)) || (b === 0 && within(i, k, l)) ||
            (c === 0 && within(j, l, i)) || (d === 0 && within(j, l, k)) ||
            (Math.sign(a) !== Math.sign(b) && Math.sign(c) !== Math.sign(d))) invalid('OBJ face is self-intersecting');
      }
    }
    let third = 2;
    while (third < points.length && !turn(0, 1, third)) third++;
    if (third === points.length) invalid('OBJ face has zero area');
    for (let i = 0; i < points.length; i++) {
      const volume = orient3d(...points[0], ...points[1], ...points[third], ...points[i]);
      if (!Number.isFinite(volume) || volume !== 0) invalid('OBJ face is not planar');
    }
    const remaining = points.map((_, i) => i);
    while (remaining.length > 3) {
      let ear = -1;
      for (let i = 0; i < remaining.length; i++) {
        const a = remaining[(i + remaining.length - 1) % remaining.length], b = remaining[i], c = remaining[(i + 1) % remaining.length];
        if (Math.sign(turn(a, b, c)) !== sign) continue;
        let occupied = false;
        for (const p of remaining) {
          if (p === a || p === b || p === c) continue;
          if (sign * turn(a, b, p) >= 0 && sign * turn(b, c, p) >= 0 && sign * turn(c, a, p) >= 0) { occupied = true; break; }
        }
        if (!occupied) { ear = i; await add(points[a], points[b], points[c]); break; }
      }
      if (ear < 0) invalid('OBJ face cannot be triangulated');
      remaining.splice(ear, 1);
    }
    if (Math.sign(turn(...remaining)) !== sign) invalid('OBJ face is degenerate or self-intersecting');
    await add(...remaining.map(i => points[i]));
  };
  const line = async text => {
    const words = text.split('#', 1)[0].trim().split(/\s+/);
    const kind = words.shift();
    if (!kind) return;
    if (kind === 'v') {
      if (words.length < 3) invalid('OBJ vertex requires three coordinates');
      const values = words.map(number);
      if (values.length === 4) {
        if (!values[3]) invalid('OBJ homogeneous vertex has zero weight');
        for (let i = 0; i < 3; i++) values[i] /= values[3];
      }
      if (!values.slice(0, 3).every(Number.isFinite)) invalid('OBJ vertex is not finite');
      vertices.set(values.slice(0, 3), vertexUsed); vertexUsed += 3; vertexCount++;
      if (vertexUsed === vertices.length) await flushVertices();
    } else if (kind === 'vt' || kind === 'vn') {
      if ((kind === 'vt' && (words.length < 1 || words.length > 3)) || (kind === 'vn' && words.length !== 3)) invalid('OBJ texture or normal record is malformed');
      words.forEach(number);
      if (kind === 'vt') textureCount++; else normalCount++;
    } else if (kind === 'f') await face(words);
    else if (['p', 'l', 'curv', 'curv2', 'surf', 'parm', 'trim', 'hole', 'scrv', 'sp', 'end', 'con'].includes(kind)) {
      invalid('OBJ contains unsupported non-polygon geometry');
    }
  };
  try {
    const decoder = new TextDecoder('utf-8', { fatal: true });
    let pending = '';
    for (let offset = 0; offset < file.size; offset += READ_BYTES) {
      cancel();
      let decoded;
      try { const read = () => file.slice(offset, Math.min(offset + READ_BYTES, file.size)).arrayBuffer(); decoded = decoder.decode(await (profiler ? profiler.measure('source-read', 'sourceReadMs', read) : read()), { stream: true }); }
      catch (error) { if (error instanceof TypeError) invalid('OBJ is not valid UTF-8'); throw error; }
      pending += decoded;
      let end;
      while ((end = pending.indexOf('\n')) !== -1) {
        if (end > READ_BYTES) throw new GeometryError('RESOURCE_LIMIT', 'OBJ line exceeds the bounded parser limit.');
        await line(pending.slice(0, end)); pending = pending.slice(end + 1);
      }
      if (pending.length > READ_BYTES) throw new GeometryError('RESOURCE_LIMIT', 'OBJ line exceeds the bounded parser limit.');
      onProgress?.({ stage: 'decoding-model', completed: Math.min(offset + READ_BYTES, file.size), total: file.size });
    }
    try { pending += decoder.decode(); } catch { invalid('OBJ is not valid UTF-8'); }
    if (pending) await line(pending);
    if (!facets) invalid('OBJ contains no triangles');
    await emit();
  } catch (error) { failure = error; }
  try { await workspace.removeFile(name); } catch (error) { failure ??= error; }
  if (failure) throw failure;
  return { triangles: facets };
}
