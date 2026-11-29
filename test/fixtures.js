import { writeBinaryStl, weldExact } from '../src/geometry/mesh-io.js';

export function makeBoxMesh(min = [-50, -50, -50], max = [50, 50, 50]) {
  const positions = new Float64Array([
    min[0], min[1], min[2], max[0], min[1], min[2], max[0], max[1], min[2], min[0], max[1], min[2],
    min[0], min[1], max[2], max[0], min[1], max[2], max[0], max[1], max[2], min[0], max[1], max[2],
  ]);
  return { positions, triangles: new Uint32Array([2, 1, 0, 3, 2, 0, 4, 5, 6, 4, 6, 7, 0, 1, 5, 0, 5, 4, 1, 2, 6, 1, 6, 5, 2, 3, 7, 2, 7, 6, 3, 0, 4, 3, 4, 7]) };
}
export const boxStl = (min, max) => writeBinaryStl(makeBoxMesh(min, max));
export function combineMeshes(...meshes) {
  const positions = new Float64Array(meshes.reduce((sum, mesh) => sum + mesh.positions.length, 0));
  const triangles = new Uint32Array(meshes.reduce((sum, mesh) => sum + mesh.triangles.length, 0));
  let vertexOffset = 0, halfedgeOffset = 0;
  for (const mesh of meshes) {
    positions.set(mesh.positions, 3 * vertexOffset);
    for (let i = 0; i < mesh.triangles.length; i++) triangles[halfedgeOffset + i] = mesh.triangles[i] + vertexOffset;
    vertexOffset += mesh.positions.length / 3; halfedgeOffset += mesh.triangles.length;
  }
  return { positions, triangles };
}
export function reverseMesh(mesh) {
  const triangles = mesh.triangles.slice();
  for (let i = 0; i < triangles.length; i += 3) [triangles[i + 1], triangles[i + 2]] = [triangles[i + 2], triangles[i + 1]];
  return { positions: mesh.positions.slice(), triangles };
}
export function makeHollowCubeMesh() { return combineMeshes(makeBoxMesh([-5, -5, -5], [5, 5, 5]), reverseMesh(makeBoxMesh([-2, -2, -2], [2, 2, 2]))); }
export function makeNestedIslandMesh() { return combineMeshes(makeHollowCubeMesh(), makeBoxMesh([-1, -1, -1], [1, 1, 1])); }
export function makeIntersectingShellsMesh() { return combineMeshes(makeBoxMesh([-2, -2, -2], [1, 1, 1]), makeBoxMesh([-1, -1, -1], [2, 2, 2])); }
export function makeBowTieVertexMesh() {
  const combined = combineMeshes(makeBoxMesh([-1, -1, -1], [0, 0, 0]), makeBoxMesh([0, 0, 0], [1, 1, 1]));
  const raw = new Float64Array(combined.triangles.length * 3);
  for (let h = 0; h < combined.triangles.length; h++) raw.set(combined.positions.subarray(3 * combined.triangles[h], 3 * combined.triangles[h] + 3), 3 * h);
  return weldExact(raw);
}
export function makeBentBridgeStl() {
  const boxes = [
    [[-3, -2, 0], [-1, 2, 1]], [[1, -2, 0], [3, 2, 1]], [[-1, -0.5, 0], [1, 0.5, 1]],
    [[-3, -1, 3], [0.5, 1, 4]], [[-3, -1, 0], [-2, 1, 4]],
    [[-0.5, -1, 6], [3, 1, 7]], [[2, -1, 0], [3, 1, 7]],
  ];
  const axes = [0, 1, 2].map(axis => [...new Set(boxes.flatMap(box => [box[0][axis], box[1][axis]]))].sort((a, b) => a - b));
  const occupied = (i, j, k) => {
    const indices = [i, j, k];
    if (indices.some((index, axis) => index < 0 || index >= axes[axis].length - 1)) return false;
    return boxes.some(([min, max]) => indices.every((index, axis) => axes[axis][index] >= min[axis] && axes[axis][index + 1] <= max[axis]));
  };
  const positions = [], triangles = [], vertices = new Map();
  const vertex = point => {
    const key = point.join(',');
    if (!vertices.has(key)) { vertices.set(key, positions.length / 3); positions.push(...point.map((index, axis) => axes[axis][index])); }
    return vertices.get(key);
  };
  for (let i = 0; i < axes[0].length - 1; i++) for (let j = 0; j < axes[1].length - 1; j++) for (let k = 0; k < axes[2].length - 1; k++) {
    if (!occupied(i, j, k)) continue;
    for (let axis = 0; axis < 3; axis++) for (const side of [-1, 1]) {
      const base = [i, j, k], neighbor = base.slice(); neighbor[axis] += side;
      if (occupied(...neighbor)) continue;
      const u = (axis + 1) % 3, v = (axis + 2) % 3, point = base.slice();
      if (side > 0) point[axis]++;
      const corners = [point.slice(), point.slice(), point.slice(), point.slice()];
      corners[1][u]++; corners[2][u]++; corners[2][v]++; corners[3][v]++;
      const ids = corners.map(vertex);
      if (side > 0) triangles.push(ids[0], ids[1], ids[2], ids[0], ids[2], ids[3]);
      else triangles.push(ids[0], ids[2], ids[1], ids[0], ids[3], ids[2]);
    }
  }
  return writeBinaryStl({ positions: new Float64Array(positions), triangles: new Uint32Array(triangles) });
}

/** Exact shared grid vertices; default has 1,052,672 outward triangles and analytic volume 10000. */
export function makeDenseReliefMesh({ size = 512 } = {}) {
  if (!Number.isInteger(size) || size < 1) throw new RangeError('Relief size must be a positive integer');
  const side = size + 1, layer = side * side;
  const positions = new Float64Array(6 * layer), triangles = new Uint32Array(3 * (4 * size * size + 8 * size));
  for (let j = 0; j <= size; j++) for (let i = 0; i <= size; i++) {
    const v = j * side + i, x = -50 + 100 * i / size, y = -50 + 100 * j / size;
    positions.set([x, y, 0], 3 * v);
    positions.set([x, y, 1 + 0.2 * Math.sin(8 * Math.PI * i / size) * Math.sin(6 * Math.PI * j / size)], 3 * (v + layer));
  }
  let cursor = 0;
  for (let j = 0; j < size; j++) for (let i = 0; i < size; i++) {
    const a = j * side + i, b = a + 1, d = a + side, c = d + 1;
    triangles.set([a, c, b, a, d, c, a + layer, b + layer, c + layer, a + layer, c + layer, d + layer], cursor); cursor += 12;
  }
  const wall = (a, b) => { triangles.set([a, b, b + layer, a, b + layer, a + layer], cursor); cursor += 6; };
  for (let i = 0; i < size; i++) wall(i, i + 1);
  for (let j = 0; j < size; j++) wall(j * side + size, (j + 1) * side + size);
  for (let i = size; i > 0; i--) wall(size * side + i, size * side + i - 1);
  for (let j = size; j > 0; j--) wall(j * side, (j - 1) * side);
  return { positions, triangles };
}
export function makeDenseReliefStl(options) { return writeBinaryStl(makeDenseReliefMesh(options)); }

export function meshToAsciiStl(mesh) {
  const rows = ['solid fixture'];
  for (let f = 0; f < mesh.triangles.length / 3; f++) {
    rows.push('facet normal 0 0 0', 'outer loop');
    for (let j = 0; j < 3; j++) { const v = mesh.triangles[3 * f + j]; rows.push(`vertex ${mesh.positions[3 * v]} ${mesh.positions[3 * v + 1]} ${mesh.positions[3 * v + 2]}`); }
    rows.push('endloop', 'endfacet');
  }
  rows.push('endsolid fixture');
  return new TextEncoder().encode(rows.join('\n')).buffer;
}

