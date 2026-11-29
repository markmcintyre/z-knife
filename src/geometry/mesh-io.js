import cdt2d from 'cdt2d';
import { GeometryError } from './errors.js';
import { signedArea2 } from './numerics.js';
import { analyzeTopology, publicMetadata, meshBounds } from './mesh-topology.js';
import { triangleAt, normal, polygonArea } from './intersections.js';
import { visitStlFacets } from './source-reader.js';

const invalid = (message, details = {}) => { throw new GeometryError('INVALID_STL', message, details); };
function bytesOf(buffer) {
  if (buffer instanceof ArrayBuffer) return new Uint8Array(buffer);
  if (ArrayBuffer.isView(buffer)) return new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength);
  invalid('STL input must be an ArrayBuffer or byte view');
}
/** Exact-coordinate welding only; face order is intentionally retained for STL correspondence. */
export function weldExact(rawPositions) {
  const count = rawPositions.length / 3;
  const order = Uint32Array.from({ length: count }, (_, i) => i);
  for (let i = 0; i < rawPositions.length; i++) {
    if (!Number.isFinite(rawPositions[i])) invalid('STL contains a nonfinite vertex', { coordinate: i });
    if (rawPositions[i] === 0) rawPositions[i] = 0;
  }
  const compare = (a, b) => rawPositions[3 * a] - rawPositions[3 * b] || rawPositions[3 * a + 1] - rawPositions[3 * b + 1] || rawPositions[3 * a + 2] - rawPositions[3 * b + 2];
  order.sort(compare);
  let vertices = 0;
  const triangles = new Uint32Array(count);
  for (let i = 0; i < count; i++) {
    if (i === 0 || compare(order[i - 1], order[i]) !== 0) vertices++;
    triangles[order[i]] = vertices - 1;
  }
  const positions = new Float64Array(3 * vertices);
  for (let i = 0; i < count; i++) {
    if (i && triangles[order[i]] === triangles[order[i - 1]]) continue;
    positions.set(rawPositions.subarray(3 * order[i], 3 * order[i] + 3), 3 * triangles[order[i]]);
  }
  return { positions, triangles };
}
/** Read STL bytes in bounded slices and return an indexed mesh. */
export async function readIndexedStlFile(file, { ledger, onProgress } = {}) {
  if (!(file instanceof Blob) || !file.size) invalid('STL is empty or inaccessible');
  const header = await file.slice(0, 84).arrayBuffer();
  const count = header.byteLength === 84 ? new DataView(header).getUint32(80, true) : -1;
  const binary = count >= 0 && 84 + 50 * count === file.size;
  if (binary && count * 3 > 0xffffffff) throw new GeometryError('RESOURCE_LIMIT', 'The legacy indexed cutter cannot address this many STL vertices');
  const reservation = {};
  const bytes = binary ? count * 132 : file.size * 16;
  ledger?.reserve(reservation, bytes + Math.min(file.size, 8 * 1024 * 1024) + Math.min(binary ? count : 65536, 65536) * 72);
  try {
    let raw = binary ? new Float32Array(count * 9) : null;
    const chunks = [];
    let length = 0;
    await visitStlFacets(file, {
      onProgress,
      onBatch(batch) {
        if (binary) raw.set(batch, length);
        else chunks.push(batch);
        length += batch.length;
      },
    });
    if (!binary) {
      if (length / 3 > 0xffffffff) throw new GeometryError('RESOURCE_LIMIT', 'The legacy indexed cutter cannot address this many STL vertices');
      raw = new Float64Array(length);
      let offset = 0;
      for (const chunk of chunks) { raw.set(chunk, offset); offset += chunk.length; }
      chunks.length = 0;
    }
    return weldExact(raw);
  } finally { ledger?.release(reservation); }
}

export function readStl(buffer, { ledger } = {}) {
  const bytes = bytesOf(buffer);
  if (!bytes.byteLength) invalid('STL is empty');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (bytes.length >= 84) {
    const count = view.getUint32(80, true);
    if (84 + 50 * count === bytes.length) {
      if (!count) invalid('STL contains no triangles');
      // Binary coordinates are already float32; widening the temporary soup
      // doubles its size without preserving any additional information.
      ledger?.reserve('stl-parse', count * 132);
      try {
        const raw = new Float32Array(9 * count);
        for (let f = 0; f < count; f++) for (let j = 0; j < 9; j++) raw[9 * f + j] = view.getFloat32(84 + 50 * f + 12 + 4 * j, true);
        return weldExact(raw);
      } finally { ledger?.release('stl-parse'); }
    }
  }
  ledger?.reserve('stl-ascii', bytes.byteLength * 16);
  try {
  let text;
  try { text = new TextDecoder('utf-8', { fatal: true }).decode(bytes); }
  catch { invalid('STL is neither an exact-length binary file nor valid ASCII'); }
  if (!/^[\t\r\n ]*solid(?:[\t ]|\r|\n)/.test(text)) invalid('Binary STL has an invalid byte length or ASCII STL lacks solid');
  const start = /^[\t\r\n ]*solid[^\r\n]*(?:\r\n|\n|\r)/.exec(text);
  if (!start) invalid('ASCII solid header must end with a newline');
  let cursor = start[0].length;
  const raw = [];
  const number = /^[+-]?(?:(?:\d+\.?\d*)|(?:\.\d+))(?:[eE][+-]?\d+)?/;
  const skip = () => { while (cursor < text.length && /\s/.test(text[cursor])) cursor++; };
  const word = expected => {
    skip();
    if (text.slice(cursor, cursor + expected.length) !== expected || /[A-Za-z0-9_]/.test(text[cursor + expected.length] || '')) invalid(`Expected ${expected} in ASCII STL`, { offset: cursor });
    cursor += expected.length;
  };
  const scalar = () => {
    skip(); const match = number.exec(text.slice(cursor));
    if (!match) invalid('Expected finite ASCII STL number', { offset: cursor });
    cursor += match[0].length;
    if (cursor < text.length && !/\s/.test(text[cursor])) invalid('ASCII STL numbers must be whitespace separated', { offset: cursor });
    const value = Number(match[0]);
    if (!Number.isFinite(value)) invalid('ASCII STL contains a nonfinite number', { offset: cursor });
    return value;
  };
  while (true) {
    skip();
    if (text.startsWith('endsolid', cursor)) break;
    if (cursor >= text.length) invalid('ASCII STL is missing endsolid');
    word('facet'); word('normal'); scalar(); scalar(); scalar(); word('outer'); word('loop');
    for (let j = 0; j < 3; j++) { word('vertex'); raw.push(scalar(), scalar(), scalar()); }
    word('endloop'); word('endfacet');
  }
  word('endsolid');
  const end = /^[^\r\n]*(?:\r\n|\n|\r|$)/.exec(text.slice(cursor));
  cursor += end[0].length; skip();
  if (cursor !== text.length) invalid('Unexpected data after ASCII endsolid', { offset: cursor });
  if (!raw.length) invalid('ASCII STL contains no triangles');
  return weldExact(Float64Array.from(raw));
  } finally { ledger?.release('stl-ascii'); }
}

export function inspectMesh(mesh, options = {}) {
  if (options.previewOnly) return { bounds: meshBounds(mesh), vertices: mesh.positions.length / 3, triangles: mesh.triangles.length / 3 };
  return validateMesh(mesh, options);
}
export function validateMesh(mesh, options = {}) {
  const { ledger } = options;
  const reservation = mesh.triangles.length / 3 * 168 + mesh.positions.length / 3 * 8 + 2 * 256 * 256;
  ledger?.reserve('mesh-validation', reservation);
  try { return publicMetadata(analyzeTopology(mesh, { ...options, allowZeroVolume: false, allowDegenerateFaces: false, intersections: true, classify: true, ledgerKey: 'mesh-validation' })); }
  finally { ledger?.release('mesh-validation'); }
}

export function writeBinaryStl(mesh, { constructionTolerance, ledger, validate = true } = {}) {
  const bounds = meshBounds(mesh);
  const scale = Math.max(...bounds.max.map((v, k) => v - bounds.min[k]));
  const tolerance = constructionTolerance ?? Math.max(1e-6, scale * 2 ** -20);
  const count = mesh.triangles.length / 3;
  if (!Number.isInteger(count) || !count || count > 0xffffffff) invalid('Binary STL requires a positive 32-bit triangle count');
  ledger?.reserve('stl-write', 84 + (validate ? 218 : 50) * count + mesh.positions.byteLength);
  try {
    const quantized = { positions: Float64Array.from(mesh.positions, Math.fround), triangles: mesh.triangles };
    for (let i = 0; i < mesh.positions.length; i += 3) {
      const displacement = Math.hypot(...[0, 1, 2].map(k => quantized.positions[i + k] - mesh.positions[i + k]));
      if (!Number.isFinite(displacement) || displacement > tolerance) throw new GeometryError('PRECISION_LIMIT', 'World-coordinate STL float32 displacement exceeds construction precision', { vertex: i / 3, displacement, constructionTolerance: tolerance });
    }
    if (validate) {
      // Strict standalone serialization validates the quantized topology before writing.
      const raw = new Float64Array(mesh.triangles.length * 3);
      for (let h = 0; h < mesh.triangles.length; h++) raw.set(quantized.positions.subarray(3 * mesh.triangles[h], 3 * mesh.triangles[h] + 3), 3 * h);
      try { validateMesh(weldExact(raw), { code: 'PRECISION_LIMIT', ledger }); }
      catch (error) {
        if (error.code === 'RESOURCE_LIMIT') throw error;
        throw new GeometryError('PRECISION_LIMIT', `STL float32 serialization changes valid topology: ${error.message}`, error.details);
      }
    }
    const buffer = new ArrayBuffer(84 + 50 * count), view = new DataView(buffer);
    new Uint8Array(buffer).set(new TextEncoder().encode('Z-Knife binary STL'));
    view.setUint32(80, count, true);
    for (let f = 0; f < count; f++) {
      const tri = triangleAt(quantized, f), n = normal(tri), length = Math.hypot(...n), offset = 84 + 50 * f;
      const originalNormal = normal(triangleAt(mesh, f));
      if (!Number.isFinite(length) || length === 0 || n.some((value, k) => !Number.isFinite(value) || !Number.isFinite(originalNormal[k])) || n.reduce((sum, value, k) => sum + value * originalNormal[k], 0) <= 0) throw new GeometryError('PRECISION_LIMIT', 'STL float32 conversion collapses or reverses a triangle', { face: f });
      for (let k = 0; k < 3; k++) view.setFloat32(offset + 4 * k, n[k] / length, true);
      for (let j = 0; j < 3; j++) for (let k = 0; k < 3; k++) view.setFloat32(offset + 12 + 12 * j + 4 * k, tri[j][k], true);
      view.setUint16(offset + 48, 0, true);
    }
    return buffer;
  } finally { ledger?.release('stl-write'); }
}


/** Direct indexed extrusion; rings are oriented outer CCW / holes CW in the supplied coordinate system. */
export function buildExtrudedRegion({ rings, zBounds }) {
  if (!Array.isArray(rings) || !rings.length || !Array.isArray(zBounds) || zBounds.length !== 2 || !zBounds.every(Number.isFinite) || !(zBounds[1] > zBounds[0])) throw new GeometryError('PARTITION_FAILED', 'Extrusion requires oriented closed rings and increasing finite Z bounds');
  const points = [], edges = [];
  for (const input of rings) {
    const ring = input.length > 1 && input[0][0] === input.at(-1)[0] && input[0][1] === input.at(-1)[1] ? input.slice(0, -1) : input;
    if (ring.length < 3 || ring.some(p => p.length !== 2 || !p.every(Number.isFinite)) || !polygonArea(ring)) throw new GeometryError('PRECISION_LIMIT', 'A cutter contour collapsed');
    const start = points.length;
    for (let i = 0; i < ring.length; i++) { points.push(ring[i]); edges.push([start + i, start + (i + 1) % ring.length]); }
  }
  const caps = cdt2d(points, edges, { delaunay: true, interior: true, exterior: false, infinity: false });
  const n = points.length, positions = new Float64Array(6 * n), triangles = new Uint32Array(6 * caps.length + 6 * edges.length);
  for (let i = 0; i < n; i++) for (let z = 0; z < 2; z++) positions.set([points[i][0], points[i][1], zBounds[z]], 3 * (i + z * n));
  let cursor = 0;
  const capEdges = new Set();
  for (const face of caps) {
    let [a, b, c] = face;
    const area = signedArea2(points[a], points[b], points[c]);
    if (!area) throw new GeometryError('PRECISION_LIMIT', 'Extrusion cap has a degenerate triangle');
    if (area < 0) [b, c] = [c, b];
    triangles.set([c, b, a, a + n, b + n, c + n], cursor); cursor += 6;
    for (const [u, v] of [[a, b], [b, c], [c, a]]) capEdges.add(`${Math.min(u, v)}:${Math.max(u, v)}`);
  }
  for (const [a, b] of edges) {
    if (!capEdges.has(`${Math.min(a, b)}:${Math.max(a, b)}`)) throw new GeometryError('PRECISION_LIMIT', 'Extrusion cap omitted a contour constraint');
    triangles.set([a, b, b + n, a, b + n, a + n], cursor); cursor += 6;
  }
  const mesh = { positions, triangles };
  validateMesh(mesh, { code: 'PARTITION_FAILED' });
  return mesh;
}
