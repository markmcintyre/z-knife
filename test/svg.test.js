import test from 'node:test';
import assert from 'node:assert/strict';
import { parseSvgPathData } from '../src/svg/path-data.js';
import { resolveSvgPaths, parseSvgViewBox } from '../src/svg/simple-svg.js';
import { prepareCut } from '../src/geometry/prepare-cut.js';
import { ResourceLedger } from '../src/geometry/resources.js';

const bounds={min:[-50,-50,-50],max:[50,50,50]};
const svg=body=>`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100">${body}</svg>`;
const resolve=(text,options={})=>resolveSvgPaths(text,{modelBounds:bounds,...options});
const prepare=(body,options={})=>prepareCut({revision:7,modelId:'fixture',bounds,svgText:svg(body),...options});
const code=expected=>error=>error.code===expected;
const close=(a,b,epsilon=1e-8)=>assert.ok(Math.abs(a-b)<=epsilon,`${a} != ${b}`);
function distance(p,points) {
  let best=Infinity;
  for(let i=1;i<points.length;i++) {
    const a=points[i-1],b=points[i],dx=b[0]-a[0],dy=b[1]-a[1];
    const t=dx||dy?Math.max(0,Math.min(1,((p[0]-a[0])*dx+(p[1]-a[1])*dy)/(dx*dx+dy*dy))):0;
    best=Math.min(best,Math.hypot(p[0]-a[0]-t*dx,p[1]-a[1]-t*dy));
  }
  return best;
}
function ringArea(ring) {let sum=0;for(let i=0;i<ring.length;i++){const a=ring[i],b=ring[(i+1)%ring.length];sum+=a[0]*b[1]-a[1]*b[0];}return sum/2;}

 test('absolute and relative path commands resolve identically, with subpath closure',()=>{
  const a=parseSvgPathData('M10 20 L30 20 H40 V30 C40 35 45 40 50 40 S60 45 60 50 Q65 55 70 50 T80 50 A5 5 0 0 1 90 50 Z M0 0 L1 1');
  const b=parseSvgPathData('m10 20 l20 0 h10 v10 c0 5 5 10 10 10 s10 5 10 10 q5 5 10 0 t10 0 a5 5 0 0 1 10 0 z m-10 -20 l1 1');
  assert.deepEqual(a,b);assert.equal(a.length,2);assert.equal(a[0].closed,true);assert.equal(a[1].closed,false);
  assert.deepEqual(a[0].points[0],[10,20]);assert.deepEqual(a[1].points,[[0,0],[1,1]]);
});

test('path parser consumes all grammar and compact arc flags',()=>{
  assert.deepEqual(parseSvgPathData('M0 0 A10 10 0 0110 10')[0].points.at(-1),[10,10]);
  for(const data of ['L0 0 10 10','M0 0 L1','M0 0 garbage','M0 0 L1 2?','M0 0 A1 1 0 2 0 2 2','M0 0 A1 1 0 0.5 0 2 2','M0 0 L1e999 2','M0 0,','M,0 0','M0 0 Z 1 2']) {
    assert.throws(()=>parseSvgPathData(data),code('INVALID_SVG'),data);
  }
});

test('collinear reversing cubic retains excursions and finite endpoints',()=>{
  const points=parseSvgPathData('M0 0 C100 0 -100 0 1 0',{tolerance:0.05})[0].points;
  assert.ok(points.some(p=>p[0]>20));assert.ok(points.some(p=>p[0]<-20));
  for(let i=0;i<=2000;i++){const t=i/2000,u=1-t;assert.ok(distance([300*u*u*t-300*u*t*t+t*t*t,0],points)<=0.025001);}
  assert.deepEqual(points[0],[0,0]);assert.deepEqual(points.at(-1),[1,0]);
});

test('quadratic and cubic flatten after the complete affine amplification',()=>{
  const transform=[300,120,70,600,100,-200];
  const map=([x,y])=>[transform[0]*x+transform[2]*y+transform[4],transform[1]*x+transform[3]*y+transform[5]];
  for(const [data,formula] of [
    ['M0 0 Q1 3 2 0',t=>[2*t,6*(1-t)*t]],
    ['M0 0 C1 3 -2 -4 2 1',t=>{const u=1-t;return [3*u*u*t-6*u*t*t+2*t*t*t,9*u*u*t-12*u*t*t+t*t*t];}],
  ]) {
    const points=parseSvgPathData(data,{transform,tolerance:0.05})[0].points;
    for(let i=0;i<=2000;i++)assert.ok(distance(map(formula(i/2000)),points)<=0.025001);
  }
});

test('large sheared ellipse uses a certified model-space sagitta without angular floor',()=>{
  const transform=[5000,2000,3000,8000,123,-456];
  const points=parseSvgPathData('M1 0 A1 1 0 0 1 -1 0',{transform,tolerance:0.05})[0].points;
  assert.ok(points.length>100);
  for(let i=0;i<=2000;i++) {
    const t=Math.PI*i/2000,x=Math.cos(t),y=Math.sin(t);
    assert.ok(distance([5000*x+3000*y+123,2000*x+8000*y-456],points)<=0.025001);
  }
  assert.deepEqual(points[0],[5123,1544]);assert.deepEqual(points.at(-1),[-4877,-2456]);
});

test('diametric arcs evaluate structurally exact quadrants before affine mapping', () => {
  for (const rotation of [0, 37, 90, -270]) {
    const points = parseSvgPathData(`M20 0 A20 20 ${rotation} 0 1 -20 0 A20 20 ${rotation} 0 1 20 0 Z`)[0].points;
    for (const expected of [[20, 0], [0, 20], [-20, 0], [0, -20]]) assert.ok(points.some(p => p[0] === expected[0] && p[1] === expected[1]), `Missing exact circle quadrant ${expected}`);
    for (const [sx, sy] of [[1, 1], [-1, 1], [-1, -1], [1, -1]]) {
      assert.ok(points.some(([x, y]) => Math.abs(x) > 1 && Math.abs(x) === Math.abs(y) && Math.sign(x) === sx && Math.sign(y) === sy),
        `Missing exact circle diagonal ${sx},${sy}`);
    }
  }
  const transform = [3, 2, 1, 4, 7, -11];
  const ellipse = parseSvgPathData('M0 20 A20 10 90 0 1 0 -20', { transform })[0].points;
  assert.deepEqual(ellipse[0], [27, 69]); assert.deepEqual(ellipse.at(-1), [-13, -91]);
  assert.ok(ellipse.some(p => p[0] === -23 && p[1] === -31));
  const near = parseSvgPathData('M20 0.000000001 A20 10 0 0 1 -20 -0.000000001')[0].points;
  const peak = near.reduce((best, p) => p[1] > best[1] ? p : best);
  assert.ok(Math.abs(peak[0]) > 1e-12 && Math.abs(peak[0]) < 1e-7, 'A genuine near-quadrant must not be snapped onto the axis');
});

test('arbitrary rotated and sheared ellipse retains its certified curve and endpoints', () => {
  const phi = 37 * Math.PI / 180, cp = Math.cos(phi), sp = Math.sin(phi), transform = [5, 2, 3, 8, 123, -456];
  const endpoint = [2 * cp, 2 * sp];
  const points = parseSvgPathData(`M${endpoint[0]} ${endpoint[1]} A2 1 37 0 1 ${-endpoint[0]} ${-endpoint[1]}`, { transform })[0].points;
  const map = ([x, y]) => [transform[0] * x + transform[2] * y + transform[4], transform[1] * x + transform[3] * y + transform[5]];
  assert.deepEqual(points[0], map(endpoint)); assert.deepEqual(points.at(-1), map(endpoint.map(v => -v)));
  for (let i = 0; i <= 2000; i++) {
    const t = Math.PI * i / 2000, x = 2 * cp * Math.cos(t) - sp * Math.sin(t), y = 2 * sp * Math.cos(t) + cp * Math.sin(t);
    assert.ok(distance(map([x, y]), points) <= 0.025001);
  }
});

test('prepared circle cardinal graph points do not acquire trigonometric sliver constraints', async () => {
  const spec = await prepareCut({ revision: 1, modelId: 'cardinal', bounds, svgText: '<svg viewBox="-50 -50 100 100"><path d="M20 0 A20 20 0 1 0 -20 0 A20 20 0 1 0 20 0 Z"/></svg>' });
  const vertices = new Set(spec.graph.edges.filter(e => e.knife).flatMap(e => [e.a, e.b]));
  const points = [...vertices].map(v => spec.graph.points[v]), r = 20;
  for (const expected of [[r, 0], [0, r], [-r, 0], [0, -r]]) assert.ok(points.some(p => p[0] === expected[0] && p[1] === expected[1]));
  assert.ok(points.every(p => !(Math.abs(p[0]) > 0 && Math.abs(p[0]) < 1e-12 && Math.abs(p[1]) > 0.99 * r)));
});

test('unmet curve bound rejects rather than accepting recursion-limit chords',()=>{
  assert.throws(()=>parseSvgPathData('M0 0 Q1 2 2 0',{tolerance:1e-30}),code('PRECISION_LIMIT'));
});

test('ordered XML traversal maps nested transforms, identities, and omitted zero positions',()=>{
  const result=resolve(svg('<line x2="10"/><g transform="translate(10 20) scale(2)"><path id="cut" d="M1 2 l3 4 M0 0 l1 0"/></g>'));
  assert.deepEqual(result.paths.map(p=>p.id),['1:line:1','2:cut:1','2:cut:2']);
  assert.deepEqual(result.paths[0].points,[[-50,50],[-40,50]]);
  assert.deepEqual(result.paths[1].points,[[-38,26],[-32,18]]);
  assert.deepEqual(resolve(svg('<rect width="10" height="20"/>')).paths[0].points,[[-50,50],[-40,50],[-40,30],[-50,30]]);
});

test('nonzero viewBox fit, Y inversion and model-center scale use one mapping',()=>{
  const result=resolveSvgPaths('<svg viewBox="10 20 200 100"><line x1="10" y1="20" x2="210" y2="120"/></svg>',{modelBounds:{min:[0,-20,0],max:[100,80,10]},svgTransform:{scale:2,offsetX:3,offsetY:-4}});
  assert.deepEqual(result.paths[0].points,[[-47,76],[153,-24]]);
  assert.deepEqual(result.viewBox,{minX:10,minY:20,width:200,height:100});
});

test('definitions, comments and inherited hidden/display state do not create knives',()=>{
  const result=resolve(svg('<!-- <line x2="90"/> --><defs><line x2="90"/><circle r="2"/></defs><g display="none"><line x2="90"/><circle r="2"/></g><g visibility="hidden"><line x2="90"/><line id="shown" visibility="visible" x2="10"/></g><circle visibility="hidden" r="2"/>'));
  assert.equal(result.paths.length,1);assert.ok(result.paths[0].id.includes(':shown:'));
  assert.deepEqual(result.paths[0].points,[[-50,50],[-40,50]]);
});

test('inline style overrides presentation visibility and ignores nongeometric paint',()=>{
  const result=resolve(svg('<line visibility="hidden" style="visibility:visible;fill:red;stroke-width:100" x2="10"/><line style="display:none" x2="20"/>'));
  assert.equal(result.paths.length,1);
});

test('globally effective CSS is rejected even in definitions or hidden subtrees',()=>{
  for(const body of ['<defs><style>.x { display:none }</style></defs><line x2="10"/>','<g display="none"><style>path { d:path("M0 0L1 1") }</style></g><line x2="10"/>']) assert.throws(()=>resolve(svg(body)),code('UNSUPPORTED_SVG'));
  assert.throws(()=>resolve('<?xml-stylesheet href="style.css"?>'+svg('<line x2="10"/>')),code('UNSUPPORTED_SVG'));
});

test('unsupported visible geometry and geometry-altering features identify their element',()=>{
  for(const body of ['<circle id="bad" r="2"/>','<ellipse id="bad" rx="2" ry="1"/>','<use id="bad" href="#x"/>','<svg id="bad" viewBox="0 0 1 1"><line x2="1"/></svg>','<rect id="bad" width="5" height="6" rx="1"/>','<line id="bad" x2="10" clip-path="url(#x)"/>','<g id="bad" style="transform:scale(2)"><line x2="10"/></g>']) {
    assert.throws(()=>resolve(svg(body)),error=>error.code==='UNSUPPORTED_SVG' && error.message.includes('bad'));
  }
});

test('XML validation rejects declarations, partial numeric syntax and malformed documents',()=>{
  for(const text of ['<!DOCTYPE svg [<!ENTITY custom "10">]>'+svg('<line x2="&custom;"/>'),'<svg viewBox="0 0 1 1"><line></svg>',svg('<line x2="1banana"/>'),svg('<polyline points="0 0 nope 1 1"/>'),svg('<line x2="&unknown;"/>'),svg('<line x2="1"/>')+svg('<line x2="2"/>')]) assert.throws(()=>resolve(text),code('INVALID_SVG'));
  assert.deepEqual(parseSvgViewBox('<svg viewBox="0 0 100 100"><line id="a&amp;b" x2="&#49;&#48;"/></svg>'),{minX:0,minY:0,width:100,height:100});
  assert.equal(resolve('<svg viewBox="0 0 100 100"><line id="a&amp;b" x2="&#49;&#48;"/></svg>').paths[0].id,'1:a&b:1');
});

test('finite canonical graph retains interior endpoints instead of extending them',async()=>{
  const spec=await prepare('<line x1="25" y1="50" x2="75" y2="50"/>');
  assert.equal(spec.revision,7);assert.equal(spec.modelId,'fixture');
  const edges=spec.graph.edges.filter(e=>e.knife);assert.equal(edges.length,1);
  assert.deepEqual([spec.graph.points[edges[0].a],spec.graph.points[edges[0].b]],[[-25,0],[25,0]]);
  assert.equal(spec.bufferContours.length,0);
});

test('crossings, reversed duplicates, partial overlaps and T-junctions share atomic provenance',async()=>{
  const spec=await prepare('<line id="a" x1="0" y1="50" x2="100" y2="50"/><line id="reverse" x1="100" y1="50" x2="0" y2="50"/><line id="partial" x1="25" y1="50" x2="75" y2="50"/><line id="cross" x1="50" y1="0" x2="50" y2="100"/><line id="tee" x1="75" y1="50" x2="75" y2="25"/>');
  const keys=new Set();
  for(const e of spec.graph.edges){const k=[e.a,e.b].sort((a,b)=>a-b).join(':');assert.ok(!keys.has(k));keys.add(k);}
  const horizontal=spec.graph.edges.filter(e=>e.knife && spec.graph.points[e.a][1]===0 && spec.graph.points[e.b][1]===0);
  assert.equal(horizontal.length,4);
  for(const e of horizontal){assert.ok(e.pathIds.includes('1:a:1'));assert.ok(e.pathIds.includes('2:reverse:1'));}
  assert.equal(horizontal.filter(e=>e.pathIds.includes('3:partial:1')).length,2);
  const origin=spec.graph.points.findIndex(p=>p[0]===0 && p[1]===0);assert.ok(origin>=0);
  assert.equal(spec.graph.edges.filter(e=>e.a===origin || e.b===origin).length,4);
});

test('self-intersecting closed bow-tie is noded without parity filtering the knife domain',async()=>{
  const spec=await prepare('<path d="M25 25 L75 75 L25 75 L75 25 Z"/>');
  const center=spec.graph.points.findIndex(p=>p[0]===0 && p[1]===0);assert.ok(center>=0);
  assert.equal(spec.graph.edges.filter(e=>e.knife && (e.a===center || e.b===center)).length,4);
});

test('outside paths stay reportable and collapsed features reject',async()=>{
  const outside=await prepare('<line x1="1000" y1="1000" x2="1100" y2="1000"/>');
  assert.equal(outside.paths.length,1);assert.equal(outside.graph.edges.filter(e=>e.knife).length,0);
  await assert.rejects(prepare('<line x1="10" y1="10" x2="10" y2="10"/>'),code('INVALID_SVG'));
  await assert.rejects(prepare('<line x1="75" y1="50" x2="75.000000001" y2="50"/>'),code('INVALID_SVG'));
});

test('clearance buffer has finite butt caps and duplicate support is not subtracted twice',async()=>{
  const line='<line x1="45" y1="50" x2="55" y2="50"/>';
  const spec=await prepare(line,{clearance:0.2});
  const duplicate=await prepare(line+line,{clearance:0.2});
  assert.deepEqual(duplicate.bufferContours,spec.bufferContours);
  assert.equal(spec.bufferContours.length,1);assert.ok(ringArea(spec.bufferContours[0])>0);
  const points=spec.bufferContours.flat(),x=points.map(p=>p[0]),y=points.map(p=>p[1]);
  close(Math.min(...x),-5,0.002);close(Math.max(...x),5,0.002);close(Math.min(...y),-0.1,0.002);close(Math.max(...y),0.1,0.002);
  close(ringArea(spec.bufferContours[0]),10*0.2,0.003);
});

test('closed-square distance buffer preserves a clockwise hole and bevel outer corners',async()=>{
  const spec=await prepare('<rect x="40" y="40" width="20" height="20"/>',{clearance:0.2});
  assert.equal(spec.bufferContours.length,2);
  const areas=spec.bufferContours.map(ringArea);assert.equal(areas.filter(a=>a>0).length,1);assert.equal(areas.filter(a=>a<0).length,1);
  close(areas.reduce((a,b)=>a+b,0),16-0.02,0.004);
});

test('invalid preparation options and known allocation reservations fail explicitly',async()=>{
  await assert.rejects(prepare('<line x2="10"/>',{clearance:-1}),code('PRECISION_LIMIT'));
  await assert.rejects(prepare('<line x2="10"/>',{ledger:new ResourceLedger({budget:1024})}),code('RESOURCE_LIMIT'));
});
