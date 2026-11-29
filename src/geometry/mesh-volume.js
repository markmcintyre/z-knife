import { GeometryError } from './errors.js';
import { orientVolume6 } from './numerics.js';
import { pointAt, triangleAt } from './intersections.js';

const bits = new DataView(new ArrayBuffer(8));
const FRACTION_MASK = (1n << 52n) - 1n;
function dyadic(value) {
  bits.setFloat64(0, value, false);
  const word = bits.getBigUint64(0, false), exponent = Number((word >> 52n) & 2047n);
  let coefficient = word & FRACTION_MASK;
  if (exponent) coefficient |= 1n << 52n;
  if (word >> 63n) coefficient = -coefficient;
  return [coefficient, coefficient === 0n ? 0 : exponent ? exponent - 1075 : -1074];
}
function exactSignedVolume(mesh, faceIndices, origin) {
  const count = faceIndices?.length ?? mesh.triangles.length / 3;
  let exponent = 0;
  for (const value of origin) { const [coefficient, power] = dyadic(value); if (coefficient) exponent = Math.min(exponent, power); }
  for (let index = 0; index < count; index++) {
    const face = faceIndices ? faceIndices[index] : index;
    for (let corner = 0; corner < 3; corner++) for (let axis = 0; axis < 3; axis++) {
      const [coefficient, power] = dyadic(mesh.positions[3 * mesh.triangles[3 * face + corner] + axis]);
      if (coefficient) exponent = Math.min(exponent, power);
    }
  }
  const integer = value => { const [coefficient, power] = dyadic(value); return coefficient ? coefficient << BigInt(power - exponent) : 0n; };
  const o = origin.map(integer);
  let sum = 0n;
  for (let index = 0; index < count; index++) {
    const face = faceIndices ? faceIndices[index] : index;
    const vectors = [0, 1, 2].map(corner => [0, 1, 2].map(axis => integer(mesh.positions[3 * mesh.triangles[3 * face + corner] + axis]) - o[axis]));
    const [a, b, c] = vectors;
    sum += a[0] * (b[1] * c[2] - b[2] * c[1]) - a[1] * (b[0] * c[2] - b[2] * c[0]) + a[2] * (b[0] * c[1] - b[1] * c[0]);
  }
  if (sum === 0n) return 0;
  const sign = sum < 0n ? -1 : 1, magnitude = sum < 0n ? -sum : sum;
  const shift = Math.max(0, magnitude.toString(2).length - 53), leading = Number(magnitude >> BigInt(shift));
  const power = 3 * exponent + shift, firstPower = Math.max(-1022, Math.min(1023, power));
  const volume = sign * (leading / 6 * 2 ** firstPower) * 2 ** (power - firstPower);
  if (!Number.isFinite(volume) || volume === 0) throw new GeometryError('PRECISION_LIMIT', 'A proven nonzero signed volume cannot be represented as a finite model-unit number');
  return volume;
}

/** Shell-local adaptive determinants; exact dyadic accumulation resolves an uncertain total sign. */
export function signedMeshVolume(mesh, faceIndices, origin) {
  const count = faceIndices?.length ?? mesh.triangles.length / 3;
  if (!count) return 0;
  const anchor = origin || pointAt(mesh, mesh.triangles[3 * (faceIndices ? faceIndices[0] : 0)]);
  let sum = 0, error = 0, absoluteSum = 0;
  for (let index = 0; index < count; index++) {
    const face = faceIndices ? faceIndices[index] : index, triangle = triangleAt(mesh, face);
    const determinant = orientVolume6(anchor, ...triangle);
    const corrected = determinant - error, next = sum + corrected;
    error = (next - sum) - corrected; sum = next; absoluteSum += Math.abs(determinant);
  }
  if (Number.isFinite(sum) && sum / 6 !== 0 && Math.abs(sum) > absoluteSum * 128 * Number.EPSILON) return sum / 6;
  return exactSignedVolume(mesh, faceIndices, anchor);
}
