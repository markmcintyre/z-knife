import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';

// Independent exact serialized-edge incidence check, outside the timed transaction.
// The edge table can be large; a resource failure is reported as unverified.
export async function validateBinaryStl(path) {
  const size = (await stat(path)).size;
  let remainder = Buffer.alloc(0), count = null, triangles = 0, volume6 = 0, compensation = 0, origin = null, degenerate = 0;
  const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity], edges = new Map();
  for await (const chunk of createReadStream(path, { highWaterMark: 1024 * 1024 })) {
    let data = remainder.length ? Buffer.concat([remainder, chunk]) : chunk, offset = 0;
    if (count === null) {
      if (data.length < 84) { remainder = data; continue; }
      count = data.readUInt32LE(80); offset = 84;
      if (size !== 84 + 50 * count) throw new Error('STL header count does not match file size');
    }
    for (; offset + 50 <= data.length; offset += 50) {
      const p = [];
      for (let i = 0; i < 3; i++) {
        const v = [];
        for (let j = 0; j < 3; j++) {
          let x = data.readFloatLE(offset + 12 + 12 * i + 4 * j);
          if (!Number.isFinite(x)) throw new Error('Nonfinite STL vertex');
          if (Object.is(x, -0)) x = 0;
          min[j] = Math.min(min[j], x); max[j] = Math.max(max[j], x); v.push(x);
        }
        p.push(v);
      }
      const [a,b,c] = p;
      const ab = b.map((x,i) => x-a[i]), ac = c.map((x,i) => x-a[i]);
      const cross = [ab[1]*ac[2]-ab[2]*ac[1], ab[2]*ac[0]-ab[0]*ac[2], ab[0]*ac[1]-ab[1]*ac[0]];
      if (cross.every(x => x === 0)) degenerate++;
      origin ??= a;
      const term = (a[0]-origin[0])*cross[0] + (a[1]-origin[1])*cross[1] + (a[2]-origin[2])*cross[2];
      const adjusted = term - compensation, total = volume6 + adjusted;
      compensation = (total - volume6) - adjusted; volume6 = total;
      const keys = p.map(v => v.join(','));
      for (let i = 0; i < 3; i++) {
        const x = keys[i], y = keys[(i+1)%3], forward = x < y, key = forward ? `${x}|${y}` : `${y}|${x}`;
        const entry = edges.get(key) ?? [0,0]; entry[0]++; entry[1] += forward ? 1 : -1; edges.set(key, entry);
      }
      triangles++;
    }
    remainder = data.subarray(offset);
  }
  if (count === null || remainder.length || triangles !== count) throw new Error('Truncated STL');
  let boundaryEdges = 0, nonmanifoldEdges = 0, inconsistentEdges = 0;
  for (const [incidence, direction] of edges.values()) {
    if (incidence === 1) boundaryEdges++;
    else if (incidence !== 2) nonmanifoldEdges++;
    if (incidence === 2 && direction !== 0) inconsistentEdges++;
  }
  const watertight = triangles > 0 && !degenerate && !boundaryEdges && !nonmanifoldEdges && !inconsistentEdges;
  return { path, bytes: size, triangles, bounds: triangles ? { min, max } : null, signedVolume: volume6 / 6, volume: Math.abs(volume6 / 6), watertight, boundaryEdges, nonmanifoldEdges, inconsistentEdges, degenerateTriangles: degenerate, method: 'exact float32 serialized undirected edge incidence and opposing winding' };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.argv.length < 3) { console.error('Usage: node browser-tests/planar-output-validation.js /tmp/output.stl [...]'); process.exitCode = 2; }
  else for (const path of process.argv.slice(2)) {
    try { const result = await validateBinaryStl(path); console.log(JSON.stringify(result)); if (!result.watertight) process.exitCode = 1; }
    catch (error) { console.log(JSON.stringify({ path, status: 'unverified', error: error.message })); process.exitCode = 1; }
  }
}
