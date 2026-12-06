import * as THREE from 'three';
import boxIntersect from 'box-intersect';

self.onmessage = ({ data: { spec, meshes } }) => {
  const size = new THREE.Vector3().fromArray(spec.bounds.max).sub(new THREE.Vector3().fromArray(spec.bounds.min));
  const extent = Math.max(size.x, size.y, size.z, 1);
  const width = Number.isFinite(spec.clearance) && spec.clearance > 0 ? spec.clearance : extent * 0.001;
  const segments = [];
  let total = 0;
  for (const edge of spec.graph.edges) {
    if (!edge.knife) continue;
    const a = spec.graph.points[edge.a], b = spec.graph.points[edge.b];
    if (!a || !b) continue;
    const length = Math.hypot(b[0] - a[0], b[1] - a[1]);
    if (!Number.isFinite(length) || length === 0) continue;
    segments.push({ a, b, length, start: total });
    total += length;
  }
  const corePositions = [], coreDistances = [], glowPositions = [], glowDistances = [];
  const heatCells = [], samples = [], sampleBoxes = [];
  const offset = extent * 0.00001;
  const glowHalfWidth = Math.max(width * 0.7, extent * 0.003);
  for (const segment of segments) {
    const intervals = Math.max(1, Math.ceil(1024 * segment.length / total));
    const ux = (segment.b[0] - segment.a[0]) / segment.length;
    const uy = (segment.b[1] - segment.a[1]) / segment.length;
    segment.samples = [];
    for (let i = 0; i <= intervals; i++) {
      const distance = segment.start + segment.length * i / intervals;
      const x = THREE.MathUtils.lerp(segment.a[0], segment.b[0], i / intervals);
      const y = THREE.MathUtils.lerp(segment.a[1], segment.b[1], i / intervals);
      const row = [];
      for (const side of [-glowHalfWidth, -width / 2, 0, width / 2, glowHalfWidth]) {
        const sample = { x: x - uy * side, y: y + ux * side, z: -Infinity, distance };
        row.push(sample);
        samples.push(sample);
        sampleBoxes.push([sample.x, sample.y, sample.x, sample.y]);
      }
      segment.samples.push(row);
    }
  }
  const facets = [], facetBoxes = [];
  if (samples.length) {
    let sampleMinX = Infinity, sampleMaxX = -Infinity, sampleMinY = Infinity, sampleMaxY = -Infinity;
    for (const sample of samples) {
      sampleMinX = Math.min(sampleMinX, sample.x);
      sampleMaxX = Math.max(sampleMaxX, sample.x);
      sampleMinY = Math.min(sampleMinY, sample.y);
      sampleMaxY = Math.max(sampleMaxY, sample.y);
    }
    const point = new THREE.Vector3();
    for (const mesh of meshes) {
      const positions = new THREE.BufferAttribute(mesh.positions, 3);
      const matrix = new THREE.Matrix4().fromArray(mesh.matrix);
      const index = mesh.index;
      const count = index ? index.length : positions.count;
      for (let i = 0; i + 2 < count; i += 3) {
        const triangle = [];
        for (let j = 0; j < 3; j++) {
          point.fromBufferAttribute(positions, index ? index[i + j] : i + j).applyMatrix4(matrix);
          triangle.push([point.x, point.y, point.z]);
        }
        const [a, b, c] = triangle;
        const det = (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
        if (!det) continue;
        const minX = Math.min(a[0], b[0], c[0]), maxX = Math.max(a[0], b[0], c[0]);
        const minY = Math.min(a[1], b[1], c[1]), maxY = Math.max(a[1], b[1], c[1]);
        if (maxX < sampleMinX || minX > sampleMaxX || maxY < sampleMinY || minY > sampleMaxY) continue;
        facets.push({ a, b, c, det });
        facetBoxes.push([minX, minY, maxX, maxY]);
      }
    }
    if (facets.length) boxIntersect(facetBoxes, sampleBoxes, (facetIndex, sampleIndex) => {
      const { a, b, c, det } = facets[facetIndex];
      const sample = samples[sampleIndex], x = sample.x - a[0], y = sample.y - a[1];
      const u = (x * (c[1] - a[1]) - y * (c[0] - a[0])) / det;
      const v = ((b[0] - a[0]) * y - (b[1] - a[1]) * x) / det;
      if (u >= -1e-9 && v >= -1e-9 && u + v <= 1 + 1e-9) {
        sample.z = Math.max(sample.z, a[2] + u * (b[2] - a[2]) + v * (c[2] - a[2]) + offset);
      }
    });
  }
  const appendQuad = (a, b, c, d, positions, distances) => {
    if (![a, b, c, d].every((sample) => Number.isFinite(sample.z))) return;
    for (const sample of [a, b, c, c, b, d]) {
      positions.push(sample.x, sample.y, sample.z);
      distances.push(sample.distance);
    }
  };
  for (const segment of segments) {
    for (let i = 0; i + 1 < segment.samples.length; i++) {
      const a = segment.samples[i], b = segment.samples[i + 1];
      if (Number.isFinite(a[2].z) && Number.isFinite(b[2].z)) {
        appendQuad(a[1], a[2], b[1], b[2], corePositions, coreDistances);
        appendQuad(a[2], a[3], b[2], b[3], corePositions, coreDistances);
      }
      const cell = { segment, start: a[0].distance, end: b[0].distance, born: null, first: glowPositions.length / 3 };
      appendQuad(a[0], a[2], b[0], b[2], glowPositions, glowDistances);
      appendQuad(a[2], a[4], b[2], b[4], glowPositions, glowDistances);
      cell.count = glowPositions.length / 3 - cell.first;
      heatCells.push(cell);
    }
    delete segment.samples;
  }
  const core = new Float32Array(corePositions), coreDistance = new Float32Array(coreDistances);
  const glow = new Float32Array(glowPositions), glowDistance = new Float32Array(glowDistances);
  self.postMessage({ segments, total, width, extent, heatCells, core, coreDistance, glow, glowDistance },
    [core.buffer, coreDistance.buffer, glow.buffer, glowDistance.buffer]);
};
