import { GeometryError } from './errors.js';
import { visitObjFacets } from './obj-reader.js';

export const isObjFile = file => typeof file?.name === 'string' && /\.obj$/i.test(file.name);

/** Select the same decoder for source preview and cutting. */
export function visitSourceFacets(file, options = {}) {
  return isObjFile(file) ? visitObjFacets(file, options) : visitStlFacets(file, options);
}

const READ_BYTES = 8 * 1024 * 1024;
const FACETS_PER_BATCH = 65536;
const invalid = message => { throw new GeometryError('INVALID_STL', message); };
const numberPattern = /^[+-]?(?:(?:\d+\.?\d*)|(?:\.\d+))(?:[eE][+-]?\d+)?$/;

/** Visit source facets without reading the complete file into memory. */
export async function visitStlFacets(file, { onBatch, onProgress, profiler, batchTriangles = FACETS_PER_BATCH, includeRecords = false, signal } = {}) {
  if (!(file instanceof Blob) || !file.size) invalid('STL is empty or inaccessible');
  if (!Number.isSafeInteger(batchTriangles) || batchTriangles < 1 || batchTriangles > 1048576) throw new GeometryError('RESOURCE_LIMIT', 'Invalid source batch size');
  const cancel = () => { if (signal?.aborted) throw new GeometryError('CANCELLED', 'Geometry operation cancelled'); };
  cancel();
  const read = (start, end) => profiler
    ? profiler.measure('source-read', 'sourceReadMs', () => file.slice(start, end).arrayBuffer())
    : file.slice(start, end).arrayBuffer();
  const header = await read(0, 84);
  const count = header.byteLength === 84 ? new DataView(header).getUint32(80, true) : -1;
  let batch = null;
  let used = 0, facets = 0;
  const emit = async () => {
    if (!used) return;
    profiler?.add('decoding-model', 'triangleVisits', used / 9);
    cancel();
    await onBatch?.(used === batch.length ? batch : batch.subarray(0, used), facets - used / 9, null);
    cancel();
    batch = null;
    used = 0;
  };
  const add = async values => {
    batch ??= new Float64Array(batchTriangles * 9);
    for (const value of values) {
      if (!Number.isFinite(value)) invalid('STL contains a nonfinite coordinate');
      batch[used++] = value;
    }
    facets++;
    if (used === batch.length) await emit();
  };
  if (count >= 0 && 84 + 50 * count === file.size) {
    if (!count) invalid('STL contains no triangles');
    for (let first = 0; first < count; first += batchTriangles) {
      cancel();
      const n = Math.min(batchTriangles, count - first);
      const bytes = new Uint8Array(await read(84 + 50 * first, 84 + 50 * (first + n)));
      cancel();
      const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      const positions = new Float64Array(n * 9);
      for (let i = 0; i < n; i++) {
        for (let j = 0; j < 9; j++) {
          const value = view.getFloat32(i * 50 + 12 + 4 * j, true);
          if (!Number.isFinite(value)) invalid('STL contains a nonfinite coordinate');
          positions[i * 9 + j] = value === 0 ? 0 : value;
        }
      }
      facets += n;
      profiler?.add('decoding-model', 'triangleVisits', n);
      await onBatch?.(positions, first, includeRecords ? bytes : null, count);
      cancel();
      onProgress?.({ stage: 'decoding', completed: first + n, total: count });
    }
  } else {
    const decoder = new TextDecoder('utf-8', { fatal: true });
    let text = '', offset = 0, state = 'header-leading', headerIndex = 0, token = '', values = [], step = 0;
    const grammar = ['facet', 'normal', '#', '#', '#', 'outer', 'loop', 'vertex', '#', '#', '#', 'vertex', '#', '#', '#', 'vertex', '#', '#', '#', 'endloop', 'endfacet'];
    const consumeToken = async word => {
      if (step === 0 && word === 'endsolid') { state = 'endline'; return; }
      const expected = grammar[step];
      if (expected === '#') {
        const normal = step >= 2 && step <= 4;
        if (!(numberPattern.test(word) || normal && /^[+-]?(?:nan|inf(?:inity)?)$/i.test(word)) || !normal && !Number.isFinite(Number(word))) invalid('Expected valid ASCII STL number');
        if (step >= 8 && step <= 18 && step !== 11 && step !== 15) values.push(Number(word));
      } else if (word !== expected) invalid(`Expected ${expected} in ASCII STL`);
      if (++step === grammar.length) { await add(values); values = []; step = 0; }
    };
    const process = async final => {
      for (let i = 0; i < text.length; i++) {
        const c = text[i];
        if (state === 'header-leading') {
          if (/[\t\r\n ]/.test(c)) continue;
          state = 'header-word';
        }
        if (state === 'header-word') {
          if (c !== 'solid'[headerIndex++]) invalid('Binary STL has an invalid byte length or ASCII STL lacks solid');
          if (headerIndex === 5) state = 'header-delimiter';
          continue;
        }
        if (state === 'header-delimiter') {
          if (!/[\t \r\n]/.test(c)) invalid('Binary STL has an invalid byte length or ASCII STL lacks solid');
          state = c === '\r' || c === '\n' ? 'body' : 'header-name';
          continue;
        }
        if (state === 'header-name') {
          if (c === '\r' || c === '\n') state = 'body';
          continue;
        }
        if (state === 'endline') { if (c === '\r' || c === '\n') state = 'trailing'; continue; }
        if (state === 'trailing') { if (!/\s/.test(c)) invalid('Unexpected data after ASCII endsolid'); continue; }
        if (/\s/.test(c)) {
          if (token) {
            await consumeToken(token);
            token = '';
            if (state === 'endline' && (c === '\r' || c === '\n')) state = 'trailing';
          }
        } else if (step === 0 && token === 'endsolid' && !/[A-Za-z0-9_]/.test(c)) {
          token = '';
          state = 'endline';
        } else {
          const expected = grammar[step];
          if (expected === '#' && token.length >= 1024) throw new GeometryError('RESOURCE_LIMIT', 'ASCII STL numeric token exceeds 1024 characters');
          token += c;
          if (expected !== '#' && !expected.startsWith(token) && !(step === 0 && 'endsolid'.startsWith(token))) {
            invalid(`Expected ${expected} in ASCII STL`);
          }
        }
      }
      text = '';
      if (final) {
        if (state.startsWith('header-')) invalid('ASCII solid header must end with a newline');
        if (state === 'body' && token) { await consumeToken(token); token = ''; }
        if (state === 'body') invalid('ASCII STL is missing endsolid');
      }
    };
    const decode = (bytes, options) => {
      try { return decoder.decode(bytes, options); }
      catch { invalid('STL is neither an exact-length binary file nor valid ASCII'); }
    };
    while (offset < file.size) {
      cancel();
      const end = Math.min(offset + READ_BYTES, file.size);
      text += decode(await read(offset, end), { stream: true });
      offset = end;
      await process(false);
      onProgress?.({ stage: 'decoding', completed: offset, total: file.size });
    }
    text += decode();
    await process(true);
    if (!facets) invalid('ASCII STL contains no triangles');
  }
  await emit();
  return { triangles: facets };
}

