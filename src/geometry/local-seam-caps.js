import { ShapeUtils, Vector2 } from 'three';
import { GeometryError } from './errors.js';
import { monotoneDiagonals } from './monotone-sweep.js';
import { triangulateMonotone } from './monotone-triangulate.js';
import { localRingParents } from './local-ring-containment.js';

const fail = message => { throw new GeometryError('PARTITION_FAILED', message, { stage: 'local-seam-caps' }); };
const pointKey = p => `${p[0] === 0 ? 0 : p[0]},${p[1] === 0 ? 0 : p[1]}`;
const pair = (a,b) => a < b ? `${a},${b}` : `${b},${a}`;

/** Decompose oriented, noncrossing rings into monotone material faces. */
export function triangulateLocalRings({ rings, ledger, constructionTolerance, stats }) {
  if (!Array.isArray(rings) || !ledger || !(constructionTolerance > 0)) fail('Invalid local cap inputs');
  const points = [], indices = [], pointIds = new Map(), signs = [], reservation = Symbol('local-cap');
  let totalArea = 0, firstSign = 0, sameSign = true, shared = false;
  try {
    let vertexCount = 0;
    for (const ring of rings) { if (!Array.isArray(ring)) fail('Invalid cap ring'); vertexCount += ring.length; }
    if (!Number.isSafeInteger(vertexCount * 1024)) throw new GeometryError('RESOURCE_LIMIT', 'Local cap exceeds addressable memory');
    ledger.reserve(reservation, 65536 + vertexCount * 1024);
    for (let r = 0; r < rings.length; r++) {
      const ring = rings[r];
      if (!Array.isArray(ring) || ring.length < 3) fail('Invalid cap ring');
      const ids = [], seen = new Set(), origin = ring[0]; let area = 0;
      for (let i = 0; i < ring.length; i++) {
        const p = ring[i], q = ring[(i+1)%ring.length], id = pointKey(p);
        if (stats) stats.lookups += 2;
        const occurrences = pointIds.get(id);
        if (seen.has(id)) fail('A cap ring repeats a vertex');
        seen.add(id);
        if (occurrences) { shared = true; occurrences.push({ ring: r, index: i }); }
        else pointIds.set(id, [{ ring: r, index: i }]);
        ids.push(points.length); points.push(p);
        area += (p[0]-origin[0])*(q[1]-origin[1])-(p[1]-origin[1])*(q[0]-origin[0]);
      }
      if (!Number.isFinite(area) || !area) fail('A cap ring has zero area');
      const sign = Math.sign(area); if (firstSign && firstSign !== sign) sameSign = false; firstSign ||= sign;
      signs[r] = sign;
      totalArea += area; indices.push(ids);
    }
    if (!points.length) return [];
    if (!Number.isFinite(totalArea) || !totalArea) fail('Cap winding is ambiguous');
    if (totalArea < 0) for (const ring of indices) ring.reverse();
    if (shared) {
      // Independent exterior sectors can meet at a vertex without becoming
      // one polygon. Verify their material wedges do not overlap.
      const tau = 2 * Math.PI;
      for (const occurrences of pointIds.values()) {
        if (occurrences.length < 2) continue;
        if (occurrences.some(item => signs[item.ring] !== signs[occurrences[0].ring])) fail('Mixed-winding shared seam sector is ambiguous');
        if (!sameSign && signs[occurrences[0].ring] !== Math.sign(totalArea)) fail('Touching hole sectors require additional junction resolution');
        const events = [];
        for (const item of occurrences) {
          const ring = rings[item.ring], n = ring.length, i = item.index, p = ring[i];
          const sign = signs[item.ring], previous = ring[(i + (sign > 0 ? n - 1 : 1)) % n], next = ring[(i + (sign > 0 ? 1 : n - 1)) % n];
          let a = Math.atan2(next[1]-p[1], next[0]-p[0]), b = Math.atan2(previous[1]-p[1], previous[0]-p[0]);
          if (a < 0) a += tau; if (b < 0) b += tau;
          if (a === b) fail('Ambiguous cap junction sector');
          if (b < a) { events.push([a,1],[tau,-1],[0,1],[b,-1]); }
          else events.push([a,1],[b,-1]);
        }
        events.sort((a,b) => { if (stats) stats.comparisons++; return a[0]-b[0] || a[1]-b[1]; });
        let active = 0;
        for (const [,delta] of events) { active += delta; if (active > 1) fail('Overlapping cap junction sectors'); }
      }
      if (sameSign) return rings.flatMap(ring => triangulateLocalRings({ rings: [ring], ledger, constructionTolerance, stats }));
      const parents = localRingParents({ rings, ledger, stats }), groups = new Map(), outerSign = Math.sign(totalArea);
      for (let i = 0; i < rings.length; i++) if (signs[i] === outerSign) groups.set(i, [rings[i]]);
      for (let i = 0; i < rings.length; i++) if (signs[i] !== outerSign) {
        const owner = parents[i];
        if (owner < 0 || !groups.has(owner)) fail('Hole containment is inconsistent');
        groups.get(owner).push(rings[i]);
      }
      const result = [];
      for (const group of groups.values()) result.push(...triangulateLocalRings({ rings: group, ledger, constructionTolerance, stats }));
      return result;
    }
    const diagonals = monotoneDiagonals({ points, rings: indices, ledger, constructionTolerance, stats });
    const outgoing = Array.from({length:points.length}, () => []), directed = [], undirected = new Set();
    function add(a,b,boundary) {
      if (stats) stats.lookups++;
      if (a === b || undirected.has(pair(a,b))) fail('Duplicate cap arrangement edge');
      undirected.add(pair(a,b));
      const id = directed.length;
      directed.push({from:a,to:b,twin:id+1,boundary,face:-1}, {from:b,to:a,twin:id,boundary:false,face:-1});
      outgoing[a].push(id); outgoing[b].push(id+1);
    }
    for (const ring of indices) for (let i = 0; i < ring.length; i++) add(ring[i],ring[(i+1)%ring.length],true);
    for (const [a,b] of diagonals) add(a,b,false);
    const position = new Int32Array(directed.length);
    for (let v = 0; v < outgoing.length; v++) {
      outgoing[v].sort((a,b) => {
        if (stats) stats.comparisons++;
        const pa=points[directed[a].to], pb=points[directed[b].to], p=points[v];
        return Math.atan2(pa[1]-p[1],pa[0]-p[0])-Math.atan2(pb[1]-p[1],pb[0]-p[0]) || a-b;
      });
      for (let i=0;i<outgoing[v].length;i++) position[outgoing[v][i]]=i;
    }
    const faces = [];
    for (let start=0; start<directed.length; start++) {
      if (directed[start].face !== -1) continue;
      const face = [], id=faces.length; let at=start;
      do {
        const edge=directed[at]; if (edge.face !== -1) fail('Cap face walk is inconsistent');
        edge.face=id; face.push(edge.from);
        if (stats) stats.lookups += 3;
        const candidates=outgoing[edge.to], reverse=position[edge.twin];
        at=candidates[(reverse+candidates.length-1)%candidates.length];
      } while(at!==start);
      if(face.length<3) fail('Cap arrangement has a collapsed face');
      faces.push(face);
    }
    const parent = Int32Array.from({length:faces.length},(_,i)=>i), labels=new Int8Array(faces.length); labels.fill(-1);
    const root = x => { while(parent[x]!==x){if (stats) stats.lookups++; parent[x]=parent[parent[x]];x=parent[x]} return x; };
    for(let i=0;i<directed.length;i+=2) if(!directed[i].boundary) { const a=root(directed[i].face),b=root(directed[i+1].face); if(a!==b) parent[b]=a; }
    for(let i=0;i<directed.length;i+=2) if(directed[i].boundary) {
      for(const [face,value] of [[directed[i].face,1],[directed[i+1].face,0]]) { const r=root(face); if(labels[r]!==-1&&labels[r]!==value) fail('Cap winding is inconsistent'); labels[r]=value; }
    }
    const result=[];
    for(let f=0;f<faces.length;f++) {
      if(labels[root(f)]!==1) continue;
      const face=faces[f], poly=face.map(i=>points[i]);
      const origin=poly[0];
      let area=0; for(let i=0;i<poly.length;i++) area+=(poly[i][0]-origin[0])*(poly[(i+1)%poly.length][1]-origin[1])-(poly[i][1]-origin[1])*(poly[(i+1)%poly.length][0]-origin[0]);
      if(!(area>0)) fail('Cap face orientation is inconsistent');
      if(points.length<=256) {
        const triangles=ShapeUtils.triangulateShape(poly.map(p=>new Vector2(p[0],p[1])),[]), used=new Set();
        for(const t of triangles) for(let i=0;i<3;i++) used.add(pair(t[i],t[(i+1)%3]));
        if(triangles.length===face.length-2 && face.every((_,i)=>{ if (stats) stats.lookups++; return used.has(pair(i,(i+1)%face.length)); })) {
          for(const t of triangles) result.push(t.map(i=>poly[i]));
          continue;
        }
      }
      result.push(...triangulateMonotone({points,indices:face,constructionTolerance,stats}));
    }
    return result;
  } finally { ledger.release(reservation); }
}
