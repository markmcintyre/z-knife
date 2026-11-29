import { GeometryError } from './errors.js';

const fail = message => { throw new GeometryError('PARTITION_FAILED', message, { stage: 'local-ring-containment' }); };

/** Parent ring for each noncrossing ring, using a horizontal-ray sweep. The
 * closest boundary on the left either enters its ring or exits to its parent. */
export function localRingParents({ rings, ledger, stats }) {
  const count = rings.reduce((n, ring) => n + ring.length, 0), reservation = Symbol('ring-containment');
  if (!Number.isSafeInteger(count * 512)) throw new GeometryError('RESOURCE_LIMIT', 'Ring index is too large');
  ledger.reserve(reservation, 65536 + count * 512);
  try {
    const events = [], left = [], areas = [], candidates = new Array(rings.length);
    for (let r=0;r<rings.length;r++) {
      const ring=rings[r], origin=ring[0]; let area=0, leftmost=0;
      for(let i=0;i<ring.length;i++) {
        const p=ring[i], q=ring[(i+1)%ring.length];
        if(p[0]<ring[leftmost][0] || p[0]===ring[leftmost][0]&&p[1]<ring[leftmost][1]) leftmost=i;
        area+=(p[0]-origin[0])*(q[1]-origin[1])-(p[1]-origin[1])*(q[0]-origin[0]);
        if(p[1]!==q[1]) {
          const low=p[1]<q[1]?p:q, high=low===p?q:p;
          const edge={id:events.length, ring:r, low, high, slope:(high[0]-low[0])/(high[1]-low[1]), dy:q[1]-p[1],node:null};
          events.push({y:low[1],type:1,edge},{y:high[1],type:0,edge});
        }
      }
      if(!Number.isFinite(area)||!area) fail('A containment ring has zero area');
      areas[r]=area; left[r]=ring[leftmost]; events.push({y:left[r][1],type:2,ring:r,x:left[r][0]});
    }
    events.sort((a,b)=>{if(stats)stats.comparisons++;return a.y-b.y || a.type-b.type || (a.x??0)-(b.x??0) || (a.ring??a.edge.id)-(b.ring??b.edge.id)});
    let root=null, y=0;
    const height=n=>n?n.height:0, update=n=>{n.height=1+Math.max(height(n.left),height(n.right))};
    function rotate(n,leftward) {
      const p=n.parent, child=leftward?n.right:n.left, middle=leftward?child.left:child.right;
      if(!p) root=child; else if(p.left===n)p.left=child;else p.right=child;
      child.parent=p;n.parent=child;
      if(leftward){child.left=n;n.right=middle}else{child.right=n;n.left=middle}
      if(middle)middle.parent=n;update(n);update(child);return child;
    }
    function balance(n) { while(n){update(n);const d=height(n.left)-height(n.right);if(d>1){if(height(n.left.left)<height(n.left.right))rotate(n.left,true);n=rotate(n,false)}else if(d< -1){if(height(n.right.right)<height(n.right.left))rotate(n.right,false);n=rotate(n,true)}n=n.parent} }
    const at=edge=>edge.low[0]+(y-edge.low[1])*edge.slope;
    const compare=(a,b)=>{if(stats){stats.lookups+=2;stats.comparisons++}return at(a)-at(b)||a.slope-b.slope||a.id-b.id};
    function insert(edge) {
      const n={edge,left:null,right:null,parent:null,height:1};edge.node=n;
      if(!root){root=n;return}let p=root;for(;;){const side=compare(edge,p.edge)<0?'left':'right';if(!p[side]){p[side]=n;n.parent=p;balance(p);return}p=p[side]}
    }
    function remove(n) {
      const old=n.edge;
      if(n.left&&n.right){let next=n.right;while(next.left)next=next.left;n.edge=next.edge;n.edge.node=n;n=next}
      const child=n.left||n.right,p=n.parent;if(child)child.parent=p;if(!p)root=child;else if(p.left===n)p.left=child;else p.right=child;old.node=null;balance(p);
    }
    function predecessor(x) { let n=root,best=null;while(n){if(stats){stats.lookups++;stats.comparisons++}if(at(n.edge)<x){best=n.edge;n=n.right}else n=n.left}return best; }
    for(const event of events) {
      y=event.y;
      if(event.type===0){if(!event.edge.node)fail('Containment sweep lost an active edge');remove(event.edge.node)}
      else if(event.type===1)insert(event.edge);
      else candidates[event.ring]=predecessor(event.x);
    }
    const order=Array.from({length:rings.length},(_,i)=>i).sort((a,b)=>{if(stats)stats.comparisons++;return left[a][0]-left[b][0]||left[a][1]-left[b][1]||a-b}), parents=new Int32Array(rings.length);parents.fill(-1);
    for(const r of order) {
      const candidate=candidates[r]; if(!candidate)continue;
      const other=candidate.ring;
      if(other===r || !(left[other][0]<left[r][0])) fail('Ambiguous containment parent');
      parents[r]=(candidate.dy<0)===(areas[other]>0)?other:parents[other];
    }
    return parents;
  } finally { ledger.release(reservation); }
}
