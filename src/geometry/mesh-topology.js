import { GeometryError } from './errors.js';
import { signedArea2, orientVolume6 } from './numerics.js';
import { pointAt, triangleAt, normal, sub, project, triangleIndex, queryTriangles, visitTrianglePairs, forbiddenTriangleIntersection } from './intersections.js';
import { signedMeshVolume } from './mesh-volume.js';
export { signedMeshVolume } from './mesh-volume.js';

const fail = (message, details = {}, code = 'INVALID_STL') => { throw new GeometryError(code, message, details); };
export function meshBounds(mesh) {
  const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < mesh.positions.length; i++) {
    const k = i % 3, v = mesh.positions[i];
    if (!Number.isFinite(v)) fail('Mesh coordinates must be finite', { coordinate: i });
    min[k] = Math.min(min[k], v); max[k] = Math.max(max[k], v);
  }
  return { min, max };
}
function checkArrays(mesh) {
  if (!(mesh?.positions instanceof Float64Array || mesh?.positions instanceof Float32Array) || !(mesh?.triangles instanceof Uint32Array) || !mesh.positions.length || !mesh.triangles.length || mesh.positions.length % 3 || mesh.triangles.length % 3) fail('A nonempty indexed triangle mesh is required');
}

export function analyzeTopology(mesh, { allowZeroVolume = false, allowDegenerateFaces = false, intersections = true, classify = true, code = 'INVALID_STL', ledger, ledgerKey } = {}) {
  try {
    checkArrays(mesh);
    const bounds = meshBounds(mesh), vertices = mesh.positions.length / 3, faces = mesh.triangles.length / 3, halfedges = mesh.triangles.length;
    let edgeOrder = new Uint32Array(halfedges);
    const opposite = new Uint32Array(halfedges);
    let valence = new Uint32Array(vertices), first = new Uint32Array(vertices).fill(0xffffffff);
    const edgeEnd = h => mesh.triangles[h - h % 3 + (h % 3 + 1) % 3];
    for (let h = 0; h < halfedges; h++) edgeOrder[h] = h;
    let surfaceArea = 0;
    for (let f = 0; f < faces; f++) {
      const ids = mesh.triangles.subarray(3 * f, 3 * f + 3);
      if (ids.some(v => v >= vertices) || ids[0] === ids[1] || ids[1] === ids[2] || ids[2] === ids[0]) fail('Triangle has invalid or repeated vertices', { face: f });
      const tri = triangleAt(mesh, f);
      const degenerate = [0, 1, 2].every(axis => signedArea2(...tri.map(p => project(p, axis))) === 0);
      if (degenerate && !allowDegenerateFaces) fail('Zero-area triangle', { face: f });
      const area = degenerate ? 0 : Math.hypot(...normal(tri)) / 2;
      if (!Number.isFinite(area) || (!degenerate && area === 0)) fail('Triangle exceeds representable numerical precision', { face: f }, 'PRECISION_LIMIT');
      surfaceArea += area;
      for (let j = 0; j < 3; j++) { const v = ids[j]; valence[v]++; first[v] = 3 * f + j; }
    }
    const low = h => Math.min(mesh.triangles[h], edgeEnd(h)), high = h => Math.max(mesh.triangles[h], edgeEnd(h));
    // Stable LSD radix sort by (low, high, halfedge). The opposite array is
    // scratch until pairing, avoiding a comparator sort's large temporary copy.
    const counts = new Uint32Array(256);
    let source = edgeOrder, target = opposite;
    for (let pass = 0; pass < 8; pass++) {
      const endpoint = pass < 4 ? high : low, shift = (pass % 4) * 8;
      counts.fill(0);
      for (let i = 0; i < halfedges; i++) counts[(endpoint(source[i]) >>> shift) & 255]++;
      let offset = 0;
      for (let i = 0; i < 256; i++) { const count = counts[i]; counts[i] = offset; offset += count; }
      for (let i = 0; i < halfedges; i++) { const h = source[i]; target[counts[(endpoint(h) >>> shift) & 255]++] = h; }
      [source, target] = [target, source];
    }
    source = target = null;
    for (let i = 0; i < halfedges;) {
      let end = i + 1;
      while (end < halfedges && low(edgeOrder[i]) === low(edgeOrder[end]) && high(edgeOrder[i]) === high(edgeOrder[end])) end++;
      if (end - i !== 2) fail('Every edge must have exactly two incident faces', { edge: [low(edgeOrder[i]), high(edgeOrder[i])], incidences: end - i });
      const a = edgeOrder[i], b = edgeOrder[i + 1];
      if (mesh.triangles[a] !== edgeEnd(b) || edgeEnd(a) !== mesh.triangles[b]) fail('Incident faces must have opposite edge orientations', { halfedges: [a, b] });
      opposite[a] = b; opposite[b] = a; i = end;
    }
    // With two opposite incidences every vertex link has degree two. Walking it must visit its entire star.
    for (let v = 0; v < vertices; v++) {
      if (!valence[v]) fail('Unused indexed vertex', { vertex: v });
      let h = first[v], seen = 0;
      do {
        if (mesh.triangles[h] !== v || ++seen > valence[v]) fail('Invalid vertex link', { vertex: v });
        const other = opposite[h];
        h = other - other % 3 + (other % 3 + 1) % 3;
      } while (h !== first[v]);
      if (seen !== valence[v]) fail('Vertex link has more than one cycle (point-touching material)', { vertex: v });
    }
    const faceShell = new Uint32Array(faces).fill(0xffffffff), shellFaces = new Uint32Array(faces);
    const shells = [];
    let cursor = 0;
    for (let root = 0; root < faces; root++) {
      if (faceShell[root] !== 0xffffffff) continue;
      const id = shells.length, start = cursor, min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
      let read = start;
      shellFaces[cursor++] = root; faceShell[root] = id;
      while (read < cursor) {
        const f = shellFaces[read++];
        const tri = triangleAt(mesh, f);
        for (const p of tri) for (let k = 0; k < 3; k++) { min[k] = Math.min(min[k], p[k]); max[k] = Math.max(max[k], p[k]); }
        for (let j = 0; j < 3; j++) {
          const next = Math.floor(opposite[3 * f + j] / 3);
          if (faceShell[next] === 0xffffffff) { faceShell[next] = id; shellFaces[cursor++] = next; }
        }
      }
      const volume = signedMeshVolume(mesh, shellFaces.subarray(start, cursor));
      if (!Number.isFinite(volume) || (!allowZeroVolume && volume === 0)) fail('A closed shell has zero or nonfinite signed volume', { shell: id });
      shells.push({ index: id, start, end: cursor, bounds: { min, max }, volume, parent: -1, depth: 0, vertices: 0, euler: 0 });
    }
    for (let vertex = 0; vertex < vertices; vertex++) shells[faceShell[Math.floor(first[vertex] / 3)]].vertices++;
    for (const shell of shells) shell.euler = shell.vertices - (shell.end - shell.start) / 2;
    // Temporary edge and vertex workspaces must not be retained by the ledger
    // while the considerably larger triangle index is alive.
    edgeOrder = valence = first = null;
    if (ledger && ledgerKey) ledger.track(ledgerKey, { opposite, faceShell, shellFaces, shells }, { entries: shells.length * 2 });
    let index = null;
    if (intersections || (classify && shells.length > 1)) {
      const indexReservation = Symbol('topology-triangle-index');
      ledger?.reserve(indexReservation, 52 * faces + 64 * Math.max(1, 4 * Math.ceil(faces / 256)) + 512);
      try { index = triangleIndex(mesh); }
      finally { ledger?.release(indexReservation); }
    }
    if (ledger && ledgerKey) ledger.track(ledgerKey, { opposite, faceShell, shellFaces, shells, index }, { entries: shells.length * 2 + (index ? index.estimatedSweepBytes / 64 : 0) });
    if (intersections) visitTrianglePairs(mesh, (a, b) => {
      const ia = mesh.triangles.subarray(3 * a, 3 * a + 3), ib = mesh.triangles.subarray(3 * b, 3 * b + 3);
      const shared = [];
      for (const v of ia) if (ib.includes(v)) shared.push(pointAt(mesh, v));
      if (shared.length === 3 || forbiddenTriangleIntersection(triangleAt(mesh, a), triangleAt(mesh, b), shared)) fail('Triangles intersect beyond their legitimate shared simplex', { faces: [a, b] });
    }, { index });
    if (classify) classifyShells(mesh, { shells, shellFaces, faceShell, index });
    ledger?.check();
    // Each shell uses its own local origin; reusing one origin for disjoint thin
    // shells loses significant digits before their signed volumes are combined.
    let volume = 0, compensation = 0;
    for (const shell of shells) {
      const corrected = shell.volume - compensation;
      const next = volume + corrected;
      compensation = (next - volume) - corrected;
      volume = next;
    }
    if (!allowZeroVolume && !(volume > 0)) fail('Mesh must enclose positive material volume');
    const physicalComponents = shells.filter(shell => shell.depth % 2 === 0).length;
    return { bounds, volume, surfaceArea, vertices, triangles: faces, boundaryShells: shells.length, physicalComponents, shells, shellFaces, faceShell, opposite };
  } catch (error) {
    if (error instanceof GeometryError && error.code === 'INVALID_STL' && code !== 'INVALID_STL') throw new GeometryError(code, error.message, error.details);
    throw error;
  }
}

const directions = [[1, 2, 4], [2, 5, 11], [7, 13, 29], [17, 37, 79]];
function containsBounds(outer, inner) { return outer.min.every((v, k) => v <= inner.min[k] && outer.max[k] >= inner.max[k]); }
export function pointInsideShell(mesh, data, shell, point) {
  for (const direction of directions) {
    const far = shell.bounds.max.map((v, k) => Math.max(v, point[k]));
    const rayBox = [...point, ...far];
    let hits = 0, ambiguous = false;
    queryTriangles(data.index, rayBox, face => {
      if (ambiguous || data.faceShell[face] !== shell.index) return;
      const tri = triangleAt(mesh, face), local = tri.map(p => sub(p, point)), zero = [0, 0, 0];
      if ([0, 1, 2].every(axis => signedArea2(...tri.map(p => project(p, axis))) === 0)) return;
      const denominator = orientVolume6(zero, sub(local[1], local[0]), sub(local[2], local[0]), direction);
      const numerator = -orientVolume6(...local, zero);
      if (!denominator) { if (!numerator) ambiguous = true; return; }
      if (Math.sign(numerator) !== Math.sign(denominator) || numerator === 0) return;
      // Adaptive line/edge predicates avoid classifying a rounded ray intersection as a different side.
      const signs = [0, 1, 2].map(i => orientVolume6(zero, direction, local[i], local[(i + 1) % 3]));
      if (signs.every(v => v >= 0) || signs.every(v => v <= 0)) {
        if (signs.some(v => v === 0)) ambiguous = true;
        else hits++;
      }
    });
    if (!ambiguous) return hits % 2 === 1;
  }
  fail('Shell containment is ambiguous for every certified ray direction', { shell: shell.index });
}
export function classifyShells(mesh, data) {
  const { shells, shellFaces } = data;
  for (const shell of shells) {
    const point = pointAt(mesh, mesh.triangles[3 * shellFaces[shell.start]]);
    const containers = shells.filter(other => other !== shell && containsBounds(other.bounds, shell.bounds) && pointInsideShell(mesh, data, other, point));
    if (containers.length) {
      // Nested disjoint closed shells are totally ordered by inclusion; smallest AABB volume is innermost.
      containers.sort((a, b) => a.bounds.max.reduce((v, x, k) => v * (x - a.bounds.min[k]), 1) - b.bounds.max.reduce((v, x, k) => v * (x - b.bounds.min[k]), 1));
      shell.parent = containers[0].index;
    }
  }
  for (const shell of shells) {
    let parent = shell.parent, depth = 0;
    while (parent !== -1) {
      if (++depth > shells.length) fail('Cyclic shell nesting');
      parent = shells[parent].parent;
    }
    shell.depth = depth;
    if ((shell.volume > 0) !== (depth % 2 === 0)) fail('Shell winding must alternate outward/inward through material nesting', { shell: shell.index, depth, signedVolume: shell.volume });
  }
}
export function publicMetadata(data) {
  const { bounds, volume, surfaceArea, vertices, triangles, physicalComponents, boundaryShells } = data;
  return { bounds, volume, surfaceArea, vertices, triangles, physicalComponents, boundaryShells };
}
