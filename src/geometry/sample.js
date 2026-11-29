import { writeBinaryStl } from './mesh-io.js';

export const SAMPLE_SVG = `
<svg viewBox="0 0 100 100" xmlns="http://www.w3.org/2000/svg">
  <g id="crossing-line">
    <path d="M 50 0 V 100" />
  </g>
  <g id="square-contour" transform="translate(25 25)">
    <path d="M 0 0 H 50 V 50 H 0 Z" />
  </g>
</svg>`;

/** A centered 100 mm cube with eight shared vertices and twelve outward faces. */
export function createSampleStlBuffer() {
  return writeBinaryStl({
    positions: new Float64Array([
      -50, -50, -50, 50, -50, -50, 50, 50, -50, -50, 50, -50,
      -50, -50, 50, 50, -50, 50, 50, 50, 50, -50, 50, 50,
    ]),
    triangles: new Uint32Array([
      0, 2, 1, 0, 3, 2,
      4, 5, 6, 4, 6, 7,
      0, 1, 5, 0, 5, 4,
      1, 2, 6, 1, 6, 5,
      2, 3, 7, 2, 7, 6,
      3, 0, 4, 3, 4, 7,
    ]),
  });
}
