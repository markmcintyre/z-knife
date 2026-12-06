// Keep both the emitted SVG and the arrangement passed to the geometry kernel bounded.
const MAX_CELLS = 20000;
const MAX_SEGMENTS = 50000;
const ROOT3 = Math.sqrt(3);

/** Largest-area cell whose rotated XY footprint fits the rectangular print bed. */
export function fitPatternToBed({ pattern, bedWidth, bedDepth, rotation = 0 } = {}) {
  if (!['square', 'rectangle', 'triangle', 'right-triangle', 'rhombus', 'hexagon', 'trapezoid', 'brick'].includes(pattern)) throw new Error('Unsupported tiling pattern');
  if (!(Number.isFinite(bedWidth) && bedWidth > 0 && Number.isFinite(bedDepth) && bedDepth > 0)) {
    throw new Error('Bed width and depth must be positive and finite');
  }
  if (!Number.isFinite(rotation)) throw new Error('Rotation must be finite');
  const angle = (rotation % 360) * Math.PI / 180;
  const quadrant = ((rotation % 360) + 360) % 360;
  const c = quadrant === 90 || quadrant === 270 ? 0 : quadrant === 0 ? 1 : quadrant === 180 ? -1 : Math.cos(angle);
  const s = quadrant === 0 || quadrant === 180 ? 0 : quadrant === 90 ? 1 : quadrant === 270 ? -1 : Math.sin(angle);
  if (pattern === 'rectangle') {
    const a = Math.abs(c), b = Math.abs(s);
    if (a === 0) return { sideLength: bedDepth, cellHeight: bedWidth };
    if (b === 0) return { sideLength: bedWidth, cellHeight: bedDepth };
    // A maximum of w*h occurs at a constraint's stationary point or where
    // the two footprint constraints meet.
    const candidates = [
      [bedWidth / (2*a), bedWidth / (2*b)],
      [bedDepth / (2*b), bedDepth / (2*a)],
    ];
    const determinant = a*a - b*b;
    if (determinant !== 0) candidates.push([
      (a*bedWidth - b*bedDepth) / determinant,
      (a*bedDepth - b*bedWidth) / determinant,
    ]);
    let best, bestArea = -1;
    for (const [w, h] of candidates) {
      if (!(w > 0 && h > 0 && Number.isFinite(w) && Number.isFinite(h))) continue;
      // Scale down for roundoff and for an inactive constraint.
      const scale = Math.min(1, bedWidth / (a*w + b*h), bedDepth / (b*w + a*h));
      const width = w*scale, height = h*scale;
      const area = Math.log(width) + Math.log(height);
      if (area > bestArea || !best) { best = { sideLength: width, cellHeight: height }; bestArea = area; }
    }
    return best;
  }
  const vertices = pattern === 'square'
    ? [[0, 0], [1, 0], [1, 1], [0, 1]]
    : pattern === 'right-triangle'
      ? [[0, 0], [1, 0], [0, 1]]
      : pattern === 'rhombus'
        ? [[0, 0], [1, 0], [1.5, ROOT3 / 2], [0.5, ROOT3 / 2]]
        : pattern === 'triangle'
          ? [[0, 0], [1, 0], [0.5, ROOT3 / 2]]
          : pattern === 'trapezoid'
            ? [[0, 0], [1.5, 0], [1, 1], [0.5, 1]]
            : pattern === 'brick'
              ? [[0, 0], [1, 0], [1, 0.5], [0, 0.5]]
              : [[1, 0], [0.5, ROOT3 / 2], [-0.5, ROOT3 / 2], [-1, 0], [-0.5, -ROOT3 / 2], [0.5, -ROOT3 / 2]];
  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
  for (const [x, y] of vertices) {
    const rx = c * x - s * y, ry = s * x + c * y;
    minX = Math.min(minX, rx); maxX = Math.max(maxX, rx);
    minY = Math.min(minY, ry); maxY = Math.max(maxY, ry);
  }
  const footprintX = maxX - minX, footprintY = maxY - minY;
  return { sideLength: Math.min(bedWidth / footprintX, bedDepth / footprintY) };
}

/** Generate finite tiling centerlines in model millimeters, clipped just outside the model. */
export function generatePatternSvg({ bounds, pattern, sideLength, cellHeight, rotation = 0, svgTransform = {} } = {}) {
  const min = bounds?.min, max = bounds?.max;
  if (!Array.isArray(min) || !Array.isArray(max) || min.length < 3 || max.length < 3 ||
      ![...min.slice(0, 3), ...max.slice(0, 3)].every(Number.isFinite) ||
      !(max[0] > min[0] && max[1] > min[1] && max[2] >= min[2])) {
    throw new Error('Finite model bounds with positive XY dimensions are required');
  }
  if (!['square', 'rectangle', 'triangle', 'right-triangle', 'rhombus', 'hexagon', 'trapezoid', 'brick'].includes(pattern)) throw new Error('Unsupported tiling pattern');
  if (!(Number.isFinite(sideLength) && sideLength > 0 && sideLength <= Number.MAX_VALUE / 4)) throw new Error('Side length must be positive and finite');
  if (pattern === 'rectangle' && !(Number.isFinite(cellHeight) && cellHeight > 0 && cellHeight <= Number.MAX_VALUE / 4)) throw new Error('Cell height must be positive and finite');
  if (!Number.isFinite(rotation)) throw new Error('Rotation must be finite');
  const { offsetX = 0, offsetY = 0, scale = 1 } = svgTransform;
  if (![offsetX, offsetY, scale].every(Number.isFinite) || scale <= 0) throw new Error('Pattern offsets must be finite and scale positive');
  const width = max[0] - min[0], height = max[1] - min[1];
  const margin = Math.max(Math.max(width, height) * 0.02, 1e-6);
  const halfX = (width / 2 + margin) / scale, halfY = (height / 2 + margin) / scale;
  const centerX = -offsetX / scale, centerY = -offsetY / scale;
  if (![width, height, margin, halfX, halfY, centerX, centerY].every(Number.isFinite)) throw new Error('Model bounds or pattern transform are too large');
  const angle = (rotation % 360) * Math.PI / 180;
  // Exact quadrants avoid spurious nearly coincident graph edges.
  const quadrant = ((rotation % 360) + 360) % 360;
  const c = quadrant === 90 || quadrant === 270 ? 0 : quadrant === 0 ? 1 : quadrant === 180 ? -1 : Math.cos(angle);
  const s = quadrant === 0 || quadrant === 180 ? 0 : quadrant === 90 ? 1 : quadrant === 270 ? -1 : Math.sin(angle);
  const extentX = Math.abs(c) * halfX + Math.abs(s) * halfY;
  const extentY = Math.abs(s) * halfX + Math.abs(c) * halfY;
  const localX = c * centerX + s * centerY, localY = -s * centerX + c * centerY;
  const cells = (2 * extentX / sideLength + 3) * (2 * extentY / (pattern === 'rectangle' ? cellHeight : sideLength) + 3);
  if (!Number.isFinite(cells) || cells > MAX_CELLS) throw new Error('Tiling exceeds the pattern size limit');

  const segments = [];
  let fallback = null;
  const minLength = Math.max(width, height, margin) * 1e-10;
  const add = (a, b) => {
    // Rotate the lattice, then clip around the inverse-transformed model center.
    const x = c * a[0] - s * a[1] - centerX, y = s * a[0] + c * a[1] - centerY;
    const endX = c * b[0] - s * b[1] - centerX, endY = s * b[0] + c * b[1] - centerY;
    const dx = endX - x, dy = endY - y;
    let lo = 0, hi = 1;
    for (const [p, d, bound] of [[x, dx, halfX], [y, dy, halfY]]) {
      if (d === 0) { if (p < -bound || p > bound) return; continue; }
      const t1 = (-bound - p) / d, t2 = (bound - p) / d;
      lo = Math.max(lo, Math.min(t1, t2)); hi = Math.min(hi, Math.max(t1, t2));
      if (hi <= lo) return;
    }
    if (Math.hypot(dx, dy) * (hi - lo) <= minLength) return;
    const point = t => {
      const px = t === 1 ? endX : t === 0 ? x : x + t * dx;
      const py = t === 1 ? endY : t === 0 ? y : y + t * dy;
      return [width / 2 + px + centerX, height / 2 - py - centerY];
    };
    segments.push([point(lo), point(hi)]);
    if (segments.length > MAX_SEGMENTS) throw new Error('Tiling exceeds the pattern size limit');
  };

  if (pattern === 'hexagon') {
    // Flat-topped hexagons on an integer vertex lattice, so shared edges have identical keys.
    const offsets = [[2,0], [1,1], [-1,1], [-2,0], [-1,-1], [1,-1]];
    const edges = new Set();
    const qMax = Math.ceil((extentX + sideLength) / (1.5 * sideLength));
    const rMax = Math.ceil((extentY + sideLength) / (ROOT3 * sideLength) + qMax / 2);
    const qCenter = Math.round(localX / (1.5 * sideLength));
    const rCenter = Math.round(localY / (ROOT3 * sideLength) - qCenter / 2);
    if (![qMax, rMax, qCenter, rCenter, qCenter-qMax, qCenter+qMax, rCenter-rMax, rCenter+rMax].every(Number.isSafeInteger) || (2*qMax+1)*(2*rMax+1) > MAX_CELLS * 4) throw new Error('Tiling exceeds the pattern size limit');
    for (let q = qCenter-qMax; q <= qCenter+qMax; q++) for (let r = rCenter-rMax; r <= rCenter+rMax; r++) {
      const vertices = offsets.map(([x,y]) => [3*q+x, 2*r+q+y]);
      for (let i = 0; i < 6; i++) {
        const a = vertices[i], b = vertices[(i+1)%6];
        const first = a[0] < b[0] || (a[0] === b[0] && a[1] < b[1]) ? a : b;
        const second = first === a ? b : a;
        const key = `${first[0]},${first[1]}:${second[0]},${second[1]}`;
        if (edges.has(key)) continue;
        edges.add(key);
        add([a[0]*sideLength/2, a[1]*ROOT3*sideLength/2], [b[0]*sideLength/2, b[1]*ROOT3*sideLength/2]);
      }
    }
  } else if (pattern === 'trapezoid' || pattern === 'brick') {
    // Integer quarter-side coordinates keep shared vertices exactly identical.
    const stepX = pattern === 'trapezoid' ? 8 : 4;
    const stepY = pattern === 'brick' ? 2 : 4;
    const unit = sideLength / 4;
    const x0 = Math.floor((localX - extentX) / (stepX * unit)) - 1;
    const x1 = Math.ceil((localX + extentX) / (stepX * unit)) + 1;
    const y0 = Math.floor((localY - extentY) / (stepY * unit)) - 1;
    const y1 = Math.ceil((localY + extentY) / (stepY * unit)) + 1;
    if (![x0, x1, y0, y1, x0 * stepX - 8, x1 * stepX + 8, y0 * stepY - 4, y1 * stepY + 4].every(Number.isSafeInteger) ||
        (x1 - x0 + 1) * (y1 - y0 + 1) > MAX_CELLS * 4) throw new Error('Tiling exceeds the pattern size limit');
    const edge = (a, b) => {
      const p = [a[0] * unit, a[1] * unit], q = [b[0] * unit, b[1] * unit];
      if (!fallback) {
        const toSvg = ([x, y]) => [width / 2 + c*x - s*y, height / 2 - (s*x + c*y)];
        fallback = [toSvg(p), toSvg(q)];
      }
      add(p, q);
    };
    for (let j = y0; j <= y1; j++) for (let i = x0; i <= x1; i++) {
      const x = i * stepX, y = j * stepY;
      if (pattern === 'brick') {
        edge([x, y], [x + 2, y]);
        edge([x + 2, y], [x + 4, y]);
        const bx = x + (Math.abs(j % 2) ? 2 : 0);
        edge([bx, y], [bx, y + 2]);
      } else {
        const even = j % 2 === 0;
        const a = even ? 0 : 2, b = even ? 6 : 4;
        const nextA = even ? 2 : 0, nextB = even ? 4 : 6;
        // The horizontal boundary is split at every connector endpoint.
        if (a) edge([x, y], [x + a, y]);
        edge([x + a, y], [x + b, y]);
        edge([x + b, y], [x + 8, y]);
        edge([x + a, y], [x + nextA, y + 4]);
        edge([x + b, y], [x + nextB, y + 4]);
      }
    }
  } else {
    // Infinite parallel line families, clipped only after rotation.
    const families = pattern === 'square' || pattern === 'rectangle'
      ? [[1,0,pattern === 'rectangle' ? cellHeight : sideLength], [0,1,sideLength]]
      : pattern === 'right-triangle'
        ? [[1,0,sideLength], [0,1,sideLength], [Math.SQRT1_2,-Math.SQRT1_2,sideLength*Math.SQRT1_2]]
        : pattern === 'rhombus'
          ? [[1,0,ROOT3*sideLength/2], [0.5,ROOT3/2,ROOT3*sideLength/2]]
          : [[1,0,ROOT3*sideLength/2], [0.5,ROOT3/2,ROOT3*sideLength/2], [-0.5,ROOT3/2,ROOT3*sideLength/2]];
    const radius = Math.hypot(extentX, extentY);
    for (const [ux, uy, spacing] of families) {
      const count = Math.ceil(radius / spacing);
      const nx = -uy, ny = ux, centerIndex = Math.round((nx * localX + ny * localY) / spacing);
      const along = ux * localX + uy * localY;
      if (!fallback) {
        const offset = centerIndex * spacing;
        const toSvg = (x, y) => [width / 2 + c*x - s*y, height / 2 - (s*x + c*y)];
        fallback = [toSvg(nx*offset+ux*(along-radius), ny*offset+uy*(along-radius)),
          toSvg(nx*offset+ux*(along+radius), ny*offset+uy*(along+radius))];
      }
      if (![count, centerIndex, centerIndex-count-1, centerIndex+count+1].every(Number.isSafeInteger) || count > MAX_SEGMENTS) throw new Error('Tiling exceeds the pattern size limit');
      for (let i = centerIndex-count-1; i <= centerIndex+count+1; i++) {
        const offset = i * spacing;
        add([nx*offset+ux*(along-radius), ny*offset+uy*(along-radius)], [nx*offset+ux*(along+radius), ny*offset+uy*(along+radius)]);
      }
    }
  }
  if (!segments.length && pattern === 'hexagon') {
    // The whole model lies inside one cell. Retain a real cell edge outside the
    // bounds so preparation can report an unchanged, exportable model.
    const q = Math.round(localX / (1.5 * sideLength)), r = Math.round(localY / (ROOT3 * sideLength) - q / 2);
    const x = 1.5 * q * sideLength, y = (r + q / 2) * ROOT3 * sideLength;
    const toSvg = ([px, py]) => [width / 2 + c * px - s * py, height / 2 - (s * px + c * py)];
    segments.push([toSvg([x + sideLength, y]), toSvg([x + sideLength / 2, y + ROOT3 * sideLength / 2])]);
  }
  if (!segments.length && fallback) segments.push(fallback);
  if (!segments.length) throw new Error('Pattern has no usable centerlines in the model bounds');
  const number = value => String(Object.is(value, -0) ? 0 : value);
  const paths = segments.map(([a,b]) => `M${number(a[0])} ${number(a[1])}L${number(b[0])} ${number(b[1])}`).join(' ');
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${number(width)} ${number(height)}"><path d="${paths}"/></svg>`;
}
