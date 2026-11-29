import { orient2d, orient3d } from 'robust-predicates';
import { GeometryError, geometryAssert } from './errors.js';

export const signedArea2 = (a, b, c) => -orient2d(a[0], a[1], b[0], b[1], c[0], c[1]);
export const orientVolume6 = (a, b, c, d) => -orient3d(...a, ...b, ...c, ...d);

export function numericalContract(bounds, tolerance = 0.05, clearance = 0) {
  geometryAssert(bounds?.min?.length === 3 && bounds?.max?.length === 3 && [...bounds.min, ...bounds.max].every(Number.isFinite), 'INVALID_STL', 'Finite three-dimensional bounds are required');
  const spans = bounds.max.map((v, i) => v - bounds.min[i]);
  const scale = Math.max(...spans);
  geometryAssert(spans.every(v => v > 0) && scale > 0, 'INVALID_STL', 'Model must span three dimensions');
  geometryAssert(Number.isFinite(tolerance) && tolerance > 0, 'PRECISION_LIMIT', 'Tolerance must be positive and finite');
  geometryAssert(Number.isFinite(clearance) && clearance >= 0, 'INVALID_SVG', 'Clearance must be nonnegative and finite');
  const constructionTolerance = Math.max(1e-6, scale * 2 ** -20);
  if (constructionTolerance > tolerance / 8 || (clearance > 0 && clearance < 8 * constructionTolerance)) {
    throw new GeometryError('PRECISION_LIMIT', 'Requested geometry is below the construction precision', { constructionTolerance, tolerance, clearance });
  }
  return { normalization: { origin: bounds.min.map((v, i) => v + spans[i] / 2), scale }, constructionTolerance };
}

export function normalizeMesh(mesh, normalization) {
  const { origin, scale } = normalization;
  const positions = new Float64Array(mesh.positions.length);
  for (let i = 0; i < positions.length; i++) positions[i] = (mesh.positions[i] - origin[i % 3]) / scale;
  return { positions, triangles: mesh.triangles.slice() };
}

export function worldMesh(mesh, normalization) {
  const { origin, scale } = normalization;
  const positions = new Float64Array(mesh.positions.length);
  for (let i = 0; i < positions.length; i++) positions[i] = mesh.positions[i] * scale + origin[i % 3];
  return { positions, triangles: mesh.triangles.slice() };
}
