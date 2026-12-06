import test from 'node:test';
import assert from 'node:assert/strict';
import { generatePatternSvg, fitPatternToBed } from '../src/svg/patterns.js';
import { parseSvgViewBox, resolveSvgPaths } from '../src/svg/simple-svg.js';
import { prepareCut } from '../src/geometry/prepare-cut.js';

const bounds = {min:[10,20,-2], max:[50,50,8]};
const close = (a,b,eps=1e-8) => assert.ok(Math.abs(a-b) < eps, `${a} != ${b}`);
const generate = (pattern, sideLength=10, rotation=0, modelBounds=bounds) => generatePatternSvg({bounds:modelBounds,pattern,sideLength,rotation});
const paths = (pattern, sideLength=10, rotation=0, modelBounds=bounds) => resolveSvgPaths(generate(pattern,sideLength,rotation,modelBounds),{modelBounds}).paths;
const length = ([a,b]) => Math.hypot(b[0]-a[0],b[1]-a[1]);
const key = p => p.map(n => n.toFixed(8)).join(',');

test('bed dimensions determine the largest fitting regular cell at the selected rotation', () => {
  const side = (pattern, rotation = 0) => fitPatternToBed({ pattern, bedWidth: 200, bedDepth: 100, rotation }).sideLength;
  close(side('square'), 100);
  close(side('triangle'), 200 / Math.sqrt(3));
  close(side('hexagon'), 100 / Math.sqrt(3));
  close(side('square', 45), 100 / Math.sqrt(2));
  close(side('triangle', 90), 100);
  close(side('hexagon', 90), 50);

  const vertices = {
    square: [[0,0], [1,0], [1,1], [0,1]],
    triangle: [[0,0], [1,0], [.5,Math.sqrt(3)/2]],
    'right-triangle': [[0,0], [1,0], [0,1]],
    rhombus: [[0,0], [1,0], [1.5,Math.sqrt(3)/2], [.5,Math.sqrt(3)/2]],
    hexagon: Array.from({length:6}, (_, i) => [Math.cos(i*Math.PI/3), Math.sin(i*Math.PI/3)]),
  };
  for (const pattern of Object.keys(vertices)) for (const rotation of [-47, 0, 17, 45, 90, 181]) {
    for (const [bedWidth,bedDepth] of [[200,100],[100,200],[50,50],[1000,7]]) {
      const a = rotation * Math.PI / 180, c = Math.cos(a), s = Math.sin(a);
      const points = vertices[pattern].map(([x,y]) => [c*x-s*y, s*x+c*y]);
      const span = axis => Math.max(...points.map(p => p[axis])) - Math.min(...points.map(p => p[axis]));
      const result = fitPatternToBed({pattern,bedWidth,bedDepth,rotation}).sideLength;
      const width = span(0) * result, depth = span(1) * result;
      assert.ok(width <= bedWidth + 1e-10 && depth <= bedDepth + 1e-10, `${pattern} ${rotation} exceeds the bed`);
      assert.ok(Math.abs(width - bedWidth) < 1e-10 || Math.abs(depth - bedDepth) < 1e-10, `${pattern} ${rotation} is not maximal`);
    }
  }
});

test('rectangle fitting maximizes area for diverse beds and rotations', () => {
  for (const [bedWidth,bedDepth] of [[200,100],[100,100],[1000,3],[3,1000]]) {
    for (const rotation of [0, 1, 17, 30, 45, 46, 89, 90, 137, -23]) {
      const {sideLength:w,cellHeight:h} = fitPatternToBed({pattern:'rectangle',bedWidth,bedDepth,rotation});
      const angle=rotation*Math.PI/180, a=Math.abs(Math.cos(angle)), b=Math.abs(Math.sin(angle));
      assert.ok(a*w+b*h <= bedWidth+1e-9);
      assert.ok(b*w+a*h <= bedDepth+1e-9);
      // Independently sample feasible aspect ratios across twelve orders of magnitude.
      for (let i=-600;i<=600;i++) {
        const ratio=10**(i/100);
        const candidateH=Math.min(bedWidth/(a*ratio+b),bedDepth/(b*ratio+a));
        assert.ok(w*h >= ratio*candidateH*candidateH*(1-1e-10), `${bedWidth}x${bedDepth} at ${rotation}`);
      }
    }
  }
  assert.deepEqual(fitPatternToBed({pattern:'rectangle',bedWidth:200,bedDepth:100}),{sideLength:200,cellHeight:100});
  const diagonal=fitPatternToBed({pattern:'rectangle',bedWidth:200,bedDepth:100,rotation:45});
  close(diagonal.sideLength,100/Math.SQRT2);
  close(diagonal.cellHeight,100/Math.SQRT2);
});

test('new tilings use the intended shared edge line families', () => {
  const getLines = (pattern, cellHeight=10) => resolveSvgPaths(
    generatePatternSvg({bounds,pattern,sideLength:10,cellHeight}),{modelBounds:bounds}
  ).paths.map(p=>p.points);
  const families = lines => {
    const result = new Map();
    for (const [a,b] of lines) {
      const angle = Math.round(((Math.atan2(b[1]-a[1],b[0]-a[0])*180/Math.PI)%180+180)%180)%180;
      const theta=angle*Math.PI/180;
      const offset=(a[0]-30)*-Math.sin(theta)+(a[1]-35)*Math.cos(theta);
      if (!result.has(angle)) result.set(angle,[]);
      result.get(angle).push(offset);
    }
    return result;
  };
  for (const [pattern,height,expected] of [
    ['rectangle',7,[[0,7],[90,10]]],
    ['rhombus',10,[[0,5*Math.sqrt(3)],[60,5*Math.sqrt(3)]]],
    ['right-triangle',10,[[0,10],[90,10],[135,5*Math.sqrt(2)]]],
  ]) {
    const groups=families(getLines(pattern,height));
    assert.deepEqual([...groups.keys()].sort((a,b)=>a-b),expected.map(([angle])=>angle));
    for (const [angle,spacing] of expected) {
      const offsets=groups.get(angle).sort((a,b)=>a-b);
      assert.ok(offsets.some(offset=>Math.abs(offset)<1e-8));
      for (let i=1;i<offsets.length;i++) close(offsets[i]-offsets[i-1],spacing);
    }
  }
});

test('bed dimensions and rotation must be valid', () => {
  const base = { pattern:'square', bedWidth:200, bedDepth:100, rotation:0 };
  for (const change of [
    {pattern:'other'}, {bedWidth:0}, {bedWidth:-1}, {bedWidth:Infinity},
    {bedDepth:0}, {bedDepth:NaN}, {rotation:Infinity},
  ]) assert.throws(() => fitPatternToBed({...base, ...change}));
});

test('a model wholly inside a large hexagonal cell prepares as unchanged', async () => {
  const {sideLength} = fitPatternToBed({pattern:'hexagon', bedWidth:1000, bedDepth:1000});
  const svgText = generatePatternSvg({bounds, pattern:'hexagon', sideLength, rotation:17});
  const spec = await prepareCut({revision:1, modelId:'whole-cell', bounds, svgText});
  assert.equal(spec.graph.edges.filter(edge => edge.knife).length, 0);
  assert.equal(spec.regions.filter(region => region.retained).length, 1);
});

test('square grid maps exact dimensions, translated coordinates and inverted SVG Y', () => {
  const svg = generate('square');
  assert.deepEqual(parseSvgViewBox(svg), {minX:0,minY:0,width:40,height:30});
  const lines = resolveSvgPaths(svg,{modelBounds:bounds}).paths.map(p=>p.points);
  const vertical = lines.filter(([a,b])=>Math.abs(a[0]-b[0]) < 1e-8);
  const horizontal = lines.filter(([a,b])=>Math.abs(a[1]-b[1]) < 1e-8);
  assert.deepEqual(vertical.map(p=>Math.round(p[0][0])).sort((a,b)=>a-b),[10,20,30,40,50]);
  assert.deepEqual(horizontal.map(p=>Math.round(p[0][1])).sort((a,b)=>a-b),[25,35,45]);
  assert.ok(vertical.every(([a,b])=>Math.min(a[1],b[1]) < 20 && Math.max(a[1],b[1]) > 50));
  assert.ok(horizontal.every(([a,b])=>Math.min(a[0],b[0]) < 10 && Math.max(a[0],b[0]) > 50));
  assert.match(svg,/-0\.8/); // Positive model Y is negative SVG Y at the upper clip edge.
});

test('triangle line families have equilateral edge spacing and share the center', () => {
  const lines = paths('triangle').map(p=>p.points);
  const angles = new Set(lines.map(([a,b])=>Math.round(((Math.atan2(b[1]-a[1],b[0]-a[0])*180/Math.PI)%180+180)%180)%180));
  assert.deepEqual([...angles].sort((a,b)=>a-b),[0,60,120]);
  for (const angle of [0,60,120]) {
    const u=angle*Math.PI/180, nx=-Math.sin(u), ny=Math.cos(u);
    const offsets = lines.filter(([a,b])=>Math.abs(Math.sin(Math.atan2(b[1]-a[1],b[0]-a[0])-u))<1e-8)
      .map(([a])=>(a[0]-30)*nx+(a[1]-35)*ny).sort((a,b)=>a-b);
    assert.ok(offsets.some(x=>Math.abs(x)<1e-8));
    for(let i=1;i<offsets.length;i++) close(offsets[i]-offsets[i-1],5*Math.sqrt(3));
  }
});

test('hexagon uses shared lattice edges exactly once and has regular interior cells', () => {
  const lines = paths('hexagon',5).map(p=>p.points);
  const seen = new Set(), degrees = new Map();
  for (const line of lines) {
    const ends=line.map(key), edge=ends.slice().sort().join(':');
    assert.ok(!seen.has(edge),`duplicate ${edge}`); seen.add(edge);
    for(const endpoint of ends) degrees.set(endpoint,(degrees.get(endpoint) ?? 0)+1);
    assert.ok(length(line)<=5+1e-8);
    const inside=line.every(([x,y])=>x>11 && x<49 && y>21 && y<49);
    if(inside) close(length(line),5);
  }
  for(const [point,degree] of degrees) {
    const [x,y]=point.split(',').map(Number);
    if(x>11 && x<49 && y>21 && y<49) assert.equal(degree,3);
  }
  for (const expected of [[35,35],[32.5,35+5*Math.sqrt(3)/2],[27.5,35+5*Math.sqrt(3)/2],[25,35]]) {
    assert.ok(degrees.has(key(expected)),`missing ${expected}`);
  }
});

test('trapezoid and brick use shared finite edges without duplicates', () => {
  const expected = {
    trapezoid: [[[30,35],[45,35]], [[30,35],[35,45]], [[45,35],[40,45]]],
    brick: [[[30,35],[35,35]], [[30,35],[30,40]], [[35,40],[35,45]]],
  };
  for (const pattern of Object.keys(expected)) {
    const lines = paths(pattern, 10).map(p => p.points);
    const edgeKey = line => line.map(key).sort().join(':');
    const edges = new Set(lines.map(edgeKey));
    assert.equal(edges.size, lines.length, `${pattern} has duplicate edges`);
    for (const edge of expected[pattern]) assert.ok(edges.has(edgeKey(edge)), `${pattern} missing ${edge}`);
  }
});

test('new cell footprints fit the bed at any rotation', () => {
  const shapes = {
    trapezoid: [[0,0],[1.5,0],[1,1],[.5,1]],
    brick: [[0,0],[1,0],[1,.5],[0,.5]],
  };
  for (const [pattern, vertices] of Object.entries(shapes)) for (const rotation of [0, 17, 45, 90, 137]) {
    const bedWidth = 200, bedDepth = 70;
    const side = fitPatternToBed({pattern,bedWidth,bedDepth,rotation}).sideLength;
    const angle = rotation * Math.PI / 180;
    let width = 0, depth = 0;
    for (const shape of [vertices]) {
      const c = Math.cos(angle), s = Math.sin(angle);
      const points = shape.map(([x,y]) => [c*x-s*y,s*x+c*y]);
      width = Math.max(width, (Math.max(...points.map(p=>p[0])) - Math.min(...points.map(p=>p[0]))) * side);
      depth = Math.max(depth, (Math.max(...points.map(p=>p[1])) - Math.min(...points.map(p=>p[1]))) * side);
    }
    assert.ok(width <= bedWidth + 1e-9 && depth <= bedDepth + 1e-9);
    assert.ok(Math.abs(width-bedWidth) < 1e-9 || Math.abs(depth-bedDepth) < 1e-9);
  }
});

test('every generated region fits the bed when rotated for printing', async () => {
  const modelBounds = { min:[-120,-120,0], max:[120,120,10] };
  for (const pattern of ['square','rectangle','triangle','right-triangle','rhombus','hexagon','trapezoid','brick']) {
    const fit = fitPatternToBed({ pattern, bedWidth:70, bedDepth:40 });
    for (const rotation of [0, 17, 45]) {
      const svgText = generatePatternSvg({ bounds:modelBounds, pattern, rotation, ...fit });
      const spec = await prepareCut({ revision:1, modelId:'bed-fit', bounds:modelBounds, svgText, clearance:0 });
      const angle = -rotation * Math.PI / 180, c = Math.cos(angle), s = Math.sin(angle);
      for (const region of spec.regions.filter(region => region.retained)) {
        const points = region.rings.flat().map(i => spec.graph.points[i]).map(([x,y]) => [c*x-s*y,s*x+c*y]);
        const span = axis => Math.max(...points.map(p => p[axis])) - Math.min(...points.map(p => p[axis]));
        assert.ok(span(0) <= 70 + 1e-6 && span(1) <= 40 + 1e-6, `${pattern} region exceeds bed at ${rotation}°: ${span(0)} × ${span(1)}`);
      }
    }
  }
});

test('new tilings reject excessive cell counts and unsafe offsets', () => {
  for (const pattern of ['trapezoid','brick']) {
    assert.throws(() => generatePatternSvg({bounds,pattern,sideLength:0.001}), /size limit/);
    assert.throws(() => generatePatternSvg({bounds,pattern,sideLength:10,svgTransform:{offsetX:1e20}}), /size limit/);
  }
});

test('rotation is counterclockwise in model space and exact at quadrants', () => {
  const original=paths('hexagon',5,0).map(p=>p.points);
  const rotated=paths('hexagon',5,90).map(p=>p.points);
  const endpointSet = new Set(rotated.flat().map(key));
  for(const p of original.flat().filter(([x,y])=>x>16 && x<44 && y>21 && y<49)) {
    const transformed=[30-(p[1]-35),35+(p[0]-30)];
    if(transformed[0]>10 && transformed[0]<50 && transformed[1]>20 && transformed[1]<50) assert.ok(endpointSet.has(key(transformed)));
  }
  const lines=paths('square',10,90).map(p=>p.points);
  assert.ok(lines.every(([a,b])=>a[0]===b[0] || a[1]===b[1]));
  const oblique=paths('square',10,30).map(p=>p.points);
  assert.ok(oblique.some(([a,b])=>Math.abs((b[1]-a[1])/(b[0]-a[0])-Math.tan(Math.PI/6))<1e-8));
});

test('generated tilings feed the existing prepared cut graph', async () => {
  for (const pattern of ['square','rectangle','triangle','right-triangle','rhombus','hexagon','trapezoid','brick']) {
    const svgText=generatePatternSvg({bounds,pattern,sideLength:10,cellHeight:7});
    const spec=await prepareCut({revision:1,modelId:'tiling',bounds,svgText});
    assert.ok(spec.graph.edges.some(edge=>edge.knife),pattern);
  }
});

test('translated and scaled generated patterns keep covering the model', async () => {
  const modelBounds = { min: [-50,-40,0], max: [50,40,10] };
  for (const pattern of ['square', 'rectangle', 'triangle', 'right-triangle', 'rhombus', 'hexagon', 'trapezoid', 'brick']) {
    for (const transform of [{ offsetX: 500, offsetY: -320, scale: 1 }, { offsetX: -173, offsetY: 129, scale: 0.7 }]) {
      const svgText = generatePatternSvg({ bounds: modelBounds, pattern, sideLength: 10, cellHeight: 8, rotation: 17, svgTransform: transform });
      const spec = await prepareCut({ revision: 1, modelId: 'coverage', bounds: modelBounds, svgText, svgTransform: transform, clearance: 0 });
      for (const [axis, wall] of [[0,-50],[0,50],[1,-40],[1,40]]) {
        assert.ok(spec.graph.edges.some(edge => edge.knife && [edge.a, edge.b].some(i => Math.abs(spec.graph.points[i][axis] - wall) < 1e-7)), `${pattern} does not reach ${axis}:${wall}`);
      }
    }
  }
});

test('a translated model wholly inside a large square cell remains exportable', async () => {
  const modelBounds = { min: [-5,-5,0], max: [5,5,10] };
  const svgTransform = { offsetX: 50, offsetY: 50, scale: 1 };
  const svgText = generatePatternSvg({ bounds: modelBounds, pattern: 'square', sideLength: 100, svgTransform });
  const spec = await prepareCut({ revision: 1, modelId: 'inside-cell', bounds: modelBounds, svgText, svgTransform, clearance: 0 });
  assert.ok(!spec.graph.edges.some(edge => edge.knife));
});

test('invalid inputs and excessive tilings fail before generation', () => {
  const base={bounds,pattern:'square',sideLength:10};
  for(const change of [
    {bounds:null}, {bounds:{min:[0,0,0],max:[0,1,1]}}, {bounds:{min:[0,0,0],max:[1,1,NaN]}},
    {bounds:{min:[-Number.MAX_VALUE,0,0],max:[Number.MAX_VALUE,1,1]}},
    {pattern:'other'}, {sideLength:0}, {sideLength:-1}, {sideLength:Infinity}, {sideLength:1e-12},
    {pattern:'rectangle'}, {pattern:'rectangle',cellHeight:0}, {pattern:'rectangle',cellHeight:1e-12},
    {rotation:NaN}, {rotation:Infinity},
  ]) assert.throws(()=>generatePatternSvg({...base,...change}));
  assert.equal(generate('square'),generate('square'));
});
