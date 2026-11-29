import { createWorkspace } from '../src/geometry/workspace.js';
import { ResourceLedger } from '../src/geometry/resources.js';
self.onmessage=async()=>{const ledger=new ResourceLedger({budget:256*1024*1024}),workspace=await createWorkspace({sessionId:crypto.randomUUID(),operationId:crypto.randomUUID(),ledger});try{
 const recordSize=1024*1024,count=65,record=new Uint8Array(recordSize),view=new DataView(record.buffer);
 for(let i=0;i<count;i++){view.setUint32(0,(count-i)%7,true);view.setUint32(4,i,true);await workspace.append('input',record)}
 await workspace.sort('input','output',{recordSize,compare(a,ai,b,bi){return new DataView(a.buffer,a.byteOffset+ai).getUint32(0,true)-new DataView(b.buffer,b.byteOffset+bi).getUint32(0,true)}});
 let last=-1,ordinal=-1;for(let i=0;i<count;i++){const bytes=await workspace.read('output',i*recordSize,8),v=new DataView(bytes.buffer),key=v.getUint32(0,true),id=v.getUint32(4,true);if(key<last||key===last&&id<=ordinal)throw new Error(`Unstable merge at ${i}`);if(key!==last)ordinal=-1;last=key;ordinal=id}
 self.postMessage({ok:true,records:count,bytes:count*recordSize});
 }catch(error){self.postMessage({ok:false,message:error?.message,stack:error?.stack})}finally{await workspace.remove()}};
