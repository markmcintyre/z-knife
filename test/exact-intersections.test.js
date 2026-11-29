import test from 'node:test';
import assert from 'node:assert/strict';
import { forbiddenExactTriangleIntersection as forbidden } from '../src/geometry/exact-intersections.js';
import { exactRational } from '../src/geometry/exact-clip.js';

const a = [[0, 0, 0], [2, 0, 0], [0, 2, 0]];
test('accepts only declared shared vertices and edges', () => {
  assert.equal(forbidden(a, [[0, 0, 0], [-1, 0, 1], [0, -1, 1]]), false);
  assert.equal(forbidden(a, [[0, 0, 0], [2, 0, 0], [0, 0, 2]]), false);
  assert.equal(forbidden(a, [[0, 0, 0], [2, 0, 0], [0, 1, 0]]), true);
  assert.equal(forbidden(a, [[0, 0, 0], [2, 0, 0], [0, -1, 0]]), false);
  assert.equal(forbidden(a, [[2, 0, 0], [0, 0, 0], [0, 2, 0]]), true);
});

test('detects crossings, contained overlap, and coplanar touching without shared vertices', () => {
  assert.equal(forbidden(a, [[0.5, 0.5, -1], [0.5, 0.5, 1], [1.5, 0.5, 0]]), true);
  assert.equal(forbidden(a, [[0.25, 0.25, 0], [0.5, 0.25, 0], [0.25, 0.5, 0]]), true);
  assert.equal(forbidden(a, [[1, -1, 0], [1, 0, 0], [2, -1, 0]]), true);
  assert.equal(forbidden(a, [[3, 0, 0], [4, 0, 0], [3, 1, 0]]), false);
  assert.equal(forbidden(a, [[0, 0, 1], [2, 0, 1], [0, 2, 1]]), false);
});

test('handles exact near-coplanar and plane-through-edge contacts', () => {
  const tiny = 2 ** -50;
  assert.equal(forbidden(a, [[0.25, 0.25, tiny], [0.5, 0.25, tiny], [0.25, 0.5, tiny]]), false);
  assert.equal(forbidden(a, [[0.25, 0.25, 0], [1, 0.25, 0], [0.25, 0.25, 1]]), true);
  assert.throws(() => forbidden(a, [[0, 0, 0], [1, 1, 1], [2, 2, 2]]), { code: 'INVALID_STL' });
});

test('accepts exact rational coordinates without float conversion', () => {
  const q = (n, d = 1n) => [BigInt(n), BigInt(d)];
  const triangle = [[q(0), q(0), q(0)], [q(1, 3), q(0), q(0)], [q(0), q(1, 3), q(0)]];
  const shared = [[q(0), q(0), q(0)], [q(1, 3), q(0), q(0)], [q(0), q(-1, 3), q(0)]];
  const crossing = [[q(1, 10), q(1, 10), q(-1)], [q(1, 10), q(1, 10), q(1)], [q(1, 5), q(1, 10), q(0)]];
  const tiny = q(1, 1n << 1100n);
  const disjoint = [[q(0), q(0), tiny], [q(1, 3), q(0), tiny], [q(0), q(1, 3), tiny]];
  assert.equal(forbidden(triangle, shared), false);
  assert.equal(forbidden(triangle, crossing), true);
  assert.equal(forbidden(triangle, disjoint), false);
});

test('filtered triangle decisions agree with rational predicates for varied contacts', () => {
  let state = 0x1c75ab4d;
  const next = () => { state = (Math.imul(state, 1664525) + 1013904223) >>> 0; return (state % 17) - 8; };
  const exact = points => points.map(point => point.map(value => [BigInt(value), 1n]));
  for (let i = 0; i < 1000; i++) {
    const first = Array.from({ length: 3 }, () => [next(), next(), next()]);
    const second = Array.from({ length: 3 }, () => [next(), next(), next()]);
    if (i % 3 === 0) second[0] = first[0].slice();
    if (i % 7 === 0) second[1] = first[1].slice();
    let actual, expected, actualError, expectedError;
    try { actual = forbidden(first, second); } catch (error) { actualError = error.code; }
    try { expected = forbidden(exact(first), exact(second)); } catch (error) { expectedError = error.code; }
    assert.equal(actualError, expectedError, `error mismatch at case ${i}`);
    assert.equal(actual, expected, `intersection mismatch at case ${i}`);
  }
});

test('projected separation preserves coplanar vertex contacts and rejects overlap', () => {
  const exact = points => points.map(point => point.map(value => [BigInt(value), 1n]));
  const triangles = [
    [[0, 0, 0], [-1, 0, 0], [0, -1, 0]],
    [[0, 0, 0], [1, 1, 0], [-1, 1, 0]],
    [[0, 0, 0], [2, 0, 0], [0, -2, 0]],
    [[1, 1, 0], [2, 1, 0], [1, 2, 0]],
  ];
  for (const other of triangles) assert.equal(forbidden(a, other), forbidden(exact(a), exact(other)));
});

test('floating-point filters preserve exact results across extreme scales', () => {
  const asExact = triangles => triangles.map(point => point.map(exactRational.fromNumber));
  for (const scale of [2 ** -310, 2 ** -100, 1, 2 ** 250, 2 ** 310]) {
    const first = [[0, 0, 0], [2 * scale, 0, 0], [0, 2 * scale, 0]];
    for (const second of [
      [[0, 0, 0], [-scale, 0, 0], [0, -scale, 0]],
      [[0, 0, 0], [scale, scale, 0], [-scale, scale, 0]],
      [[scale, -scale, -scale], [scale, scale, scale], [scale, scale, -scale]],
    ]) assert.equal(forbidden(first, second), forbidden(asExact(first), asExact(second)));
  }
});
