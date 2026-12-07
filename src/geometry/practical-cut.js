import { GeometryError } from './errors.js';
import { ResourceLedger } from './resources.js';
import { createWorkspace } from './workspace.js';
import { visitSourceFacets } from './source-reader.js';
import { createStreamingStlWriter } from './streaming-stl-writer.js';
import { createPracticalSpatialIndex } from './practical-spatial-index.js';
import { createPracticalGpuClassifier } from './practical-gpu-classifier.js';
import { createPracticalFacetSplitter } from './practical-facet-splitter.js';
import { createPracticalCapCollector } from './practical-cap-collector.js';
import { createPracticalProfile } from './practical-profile.js';
import { diagnosePracticalOutputs } from './practical-diagnostics.js';

export const DEFAULT_BATCH_TRIANGLES = 1048576;
const BATCHES = new Set([16384,65536,262144,1048576]);
const fail = (code, message, details = {}) => { throw new GeometryError(code, message, { stage:'practical-cut', ...details }); };

/** One operation-private streaming transaction; publication happens only after
 * local seams and any requested exhaustive diagnostics succeed. */
export async function runDirectCut({ file, spec, modelTransform, resourceBudget, sessionId = crypto.randomUUID(), operationId = crypto.randomUUID(), signal, onProgress, diagnostics = false, profile = false, batchTriangles, classifier = 'auto', gpuBufferSets = 1 }) {
  const started = performance.now(), timing = {}, ledger = new ResourceLedger({ budget:resourceBudget }), profiler = profile ? createPracticalProfile() : null;
  let workspace, writer, index, splitter, caps, gpu, closed = false, finishedWriter = false, published = false, lastProfile = -Infinity;
  const batchKey = Symbol('practical-cut-batch');
  const check = () => { if (signal?.aborted) fail('CANCELLED', 'Geometry operation cancelled'); };
  const progress = event => {
    check(); const now = performance.now();
    if (profiler && now - lastProfile >= 500) { event = { ...event, profile: profiler.snapshot() }; lastProfile = now; }
    onProgress?.(event); check();
  };
  const phase = async (name, fn) => {
    check(); profiler?.start(name); const start = performance.now();
    try { progress({stage:name}); return await fn(); }
    finally { timing[name] = performance.now()-start; profiler?.end(name); }
  };
  try {
    if (!(file instanceof Blob) || !file.size) fail('INVALID_STL', 'An STL or OBJ file is required');
    if (!['cpu','webgpu','auto'].includes(classifier)) fail('RESOURCE_LIMIT', 'Unsupported classifier', { classifier });
    if (!spec?.graph || !Array.isArray(spec.graph.points) || !Array.isArray(spec.graph.edges) || !Array.isArray(spec.paths) || !Array.isArray(spec.regions) || !spec.bounds || !(spec.tolerance > 0) || !(spec.constructionTolerance > 0) || !(spec.clearance >= 0)) fail('PARTITION_FAILED', 'A prepared float cut snapshot is required');
    if (modelTransform != null && (typeof modelTransform !== 'object' ||
      !Number.isFinite(modelTransform.scaleX) || modelTransform.scaleX <= 0 ||
      !Number.isFinite(modelTransform.scaleY) || modelTransform.scaleY <= 0 ||
      !Number.isFinite(modelTransform.centerX) || !Number.isFinite(modelTransform.centerY))) {
      fail('PARTITION_FAILED', 'Model transform requires positive finite scales and finite centers');
    }
    const transform = modelTransform != null && (modelTransform.scaleX !== 1 || modelTransform.scaleY !== 1) ? modelTransform : null;
    const selected = classifier === 'webgpu' ? 'webgpu' : 'cpu';
    const bytesPerTriangle = 72 + 50 + 8 + 576 + (selected === 'webgpu' && gpuBufferSets === 2 ? 122 : 0);
    // Leave headroom for the cut index, seams and writer. Explicit benchmark
    // batches are never silently reduced.
    if (batchTriangles === undefined) batchTriangles = [DEFAULT_BATCH_TRIANGLES,262144,65536,16384].find(size => size * bytesPerTriangle + 65536 <= ledger.budget * 0.75) ?? 16384;
    if (!BATCHES.has(batchTriangles)) fail('RESOURCE_LIMIT', 'Unsupported triangle batch size', { batchTriangles });
    ledger.reserve(batchKey, batchTriangles * bytesPerTriangle + 65536);
    workspace = await phase('initializing-storage', () => createWorkspace({sessionId,operationId,ledger,profiler}));
    index = await phase('indexing-cut', () => createPracticalSpatialIndex({spec,ledger}));
    // Auto is deliberately CPU until matched end-to-end benchmarks justify GPU.
    if (selected === 'webgpu') gpu = await phase('initializing-gpu', () => createPracticalGpuClassifier({index,resourceBudget:ledger.budget,ledger,batchTriangles,signal,profiler,bufferSets:gpuBufferSets}));
    writer = createStreamingStlWriter({workspace,ledger,signal,collectBounds:true});
    splitter = createPracticalFacetSplitter({spec,index,ledger,signal});
    caps = createPracticalCapCollector({spec,ledger,signal});
    const sourceBounds = { min:[Infinity,Infinity,Infinity], max:[-Infinity,-Infinity,-Infinity] }, touchedPaths = new Set();
    let sourceVisits=0, candidateTriangles=0, splitTriangles=0, singleBoundaryTriangles=0, gpuSimpleTriangles=0, removedTriangles=0, seamEdges=0, sourceVolume6=0, volumeCompensation=0;
    const processBatch = async ({positions,first,records,total,pendingLabels}) => {
      check(); const count=positions.length/9, cpuStart=profiler?performance.now():0;
      for(let i=0;i<positions.length;i++){const k=i%3,v=positions[i];sourceBounds.min[k]=Math.min(sourceBounds.min[k],v);sourceBounds.max[k]=Math.max(sourceBounds.max[k],v)}
      if(diagnostics) for(let i=0;i<positions.length;i+=9){
        const ox=spec.bounds.min[0],oy=spec.bounds.min[1],oz=spec.bounds.min[2],ax=positions[i]-ox,ay=positions[i+1]-oy,az=positions[i+2]-oz,bx=positions[i+3]-ox,by=positions[i+4]-oy,bz=positions[i+5]-oz,cx=positions[i+6]-ox,cy=positions[i+7]-oy,cz=positions[i+8]-oz;
        const term=ax*(by*cz-bz*cy)+ay*(bz*cx-bx*cz)+az*(bx*cy-by*cx), adjusted=term-volumeCompensation, sum=sourceVolume6+adjusted;volumeCompensation=(sum-sourceVolume6)-adjusted;sourceVolume6=sum;
      }
      if(profiler)profiler.add('source-bounds','cpuMs',performance.now()-cpuStart);
      let labels, simple;
      if(selected==='webgpu') {
        const classified = await pendingLabels;
        if (classified.error) throw classified.error;
        labels = classified.result.labels; simple = classified.result.simple;
      }
      if(selected==='cpu'||labels.includes(-1)){
        const start=profiler?performance.now():0;
        const visits=selected==='cpu'?count:labels.reduce((n,label)=>n+(label===-1),0);
        labels=index.classifyBatch(positions,selected==='cpu'?null:labels);
        if(profiler){profiler.add('cpu-classification','cpuMs',performance.now()-start);profiler.add('cpu-classification','triangleVisits',visits)}
      }
      const routes = new Int32Array(count);
      for(let i=0;i<count;i++){const label=labels[i];if(label===-2){routes[i]=-1;removedTriangles++}else routes[i]=label===-3?-1:label;}
      const splitStart=profiler?performance.now():0, fragments=[], batchSeams=[], batchContacts=[], batchBoundaries=[];let batchAffected=0;
      for(let i=0;i<count;i++) if(labels[i]===-1 || labels[i]===-3) {
        check(); candidateTriangles++;
        const p=positions.subarray(i*9,i*9+9);
        let result;
        if(labels[i]===-3) {
          const code=simple[i]-1, sheet=Math.floor(code/8), lone=Math.floor((code%8)/2), positive=(code%2)!==0;
          result=splitter.splitSimple(p,sheet,lone,positive,index.gpuSnapshot.clipSides.subarray(sheet*2,sheet*2+2));
          gpuSimpleTriangles++; singleBoundaryTriangles++;
        } else {
          const x0=Math.min(p[0],p[3],p[6]),x1=Math.max(p[0],p[3],p[6]),y0=Math.min(p[1],p[4],p[7]),y1=Math.max(p[1],p[4],p[7]);
          const ids=index.queryBounds(x0,y0,x1,y1);
          result=splitter.split(p,ids);
          if(ids.filter(id=>spec.clearance>0?spec.graph.edges[id].buffer:spec.graph.edges[id].knife).length===1 && result.seams.length)singleBoundaryTriangles++;
        }
        if(result.unchangedRegion !== undefined) {
          routes[i]=result.unchangedRegion;
          if(result.unchangedRegion === -1) removedTriangles++;
        }
        fragments.push(...result.fragments);batchSeams.push(...result.seams);batchAffected++;splitTriangles++;seamEdges+=result.seams.length;
        if(result.contacts)batchContacts.push(...result.contacts);
        if(result.boundaries)batchBoundaries.push(...result.boundaries);
        for(const seam of result.seams) for(const id of spec.graph.edges[seam.sheetId].pathIds ?? []) touchedPaths.add(id);
      }
      if(profiler&&batchAffected){profiler.add('splitting-facets','cpuMs',performance.now()-splitStart);profiler.add('splitting-facets','triangleVisits',batchAffected)}
      if(batchSeams.length||batchContacts.length||batchBoundaries.length)caps.add(batchSeams,{contacts:batchContacts,boundaries:batchBoundaries});
      await writer.writeBatch({positions,records,regions:routes});
      for(const fragment of fragments) await writer.writeTriangles(fragment.region,fragment.positions);
      sourceVisits+=count;
      if(profiler)profiler.add('partitioning-source','triangleVisits',count);
      progress({stage:'partitioning-source',completed:first+count,total,counts:{sourceVisits,candidateTriangles,splitTriangles,gpuSimpleTriangles,seamEdges}});
    };
    await phase('partitioning-source', async () => {
      let pending = null;
      await visitSourceFacets(file, {workspace,signal,batchTriangles,includeRecords:true,profiler,async onBatch(positions,first,records,total) {
        if (transform) {
          const { scaleX, scaleY, centerX, centerY } = transform;
          for (let i = 0; i < positions.length; i += 3) {
            const x = Math.fround(centerX + (positions[i] - centerX) * scaleX);
            const y = Math.fround(centerY + (positions[i + 1] - centerY) * scaleY);
            if (!Number.isFinite(x) || !Number.isFinite(y)) fail('PRECISION_LIMIT', 'Model transform produces nonfinite coordinates');
            positions[i] = x;
            positions[i + 1] = y;
          }
          records = null;
        }
        if (selected === 'webgpu') {
          const next = {positions,first,records,total,pendingLabels:gpu.classifyBatch(positions).then(result=>({result}),error=>({error}))};
          if (pending) await processBatch(pending);
          pending = next;
          if (gpuBufferSets === 1) { await processBatch(pending); pending = null; }
        } else await processBatch({positions,first,records,total});
      }});
      if (pending) await processBatch(pending);
    });
    if (!spec.bounds.min.every((v,i)=>v===sourceBounds.min[i]) || !spec.bounds.max.every((v,i)=>v===sourceBounds.max[i])) fail('PARTITION_FAILED','Prepared bounds do not match the source mesh');
    const provenSeams=await phase('constructing-caps',()=>caps.finish(writer));
    const capWarnings=caps.warnings();
    seamEdges+=provenSeams.length;
    for(const seam of provenSeams)for(const id of spec.graph.edges[seam.sheetId].pathIds??[])touchedPaths.add(id);
    const outputs=await phase('serializing',()=>writer.finish()); finishedWriter=true;
    const sourceVolume = diagnostics ? sourceVolume6 / 6 : null;
    const diagnosticsResult = diagnostics ? await phase('exhaustive-diagnostics',()=>diagnosePracticalOutputs({outputs,workspace,ledger,signal,onProgress:event=>progress({...event,stage:event.stage ?? 'exhaustive-diagnostics'}),spec,index,sourceVolume})) : null;
    const resultPieces=outputs.map((piece,i)=>({index:i+1,regionId:piece.region,byteLength:piece.size,metadata:diagnosticsResult?.outputs[i] ?? {bounds:piece.bounds,triangles:piece.count,vertices:null,volume:null,surfaceArea:null,physicalComponents:null,boundaryShells:null}}));
    const pieceIndexes=new Map(resultPieces.map(piece=>[piece.regionId,piece.index]));
    const warnings=spec.approximation?.distance ? [`Cut pattern shifted by ${spec.approximation.distance} mm to avoid coincident STL boundaries.`] : [];
    for(const warning of capWarnings) {
      const index=pieceIndexes.get(warning.region);
      const region=index === undefined ? `Cut region ID ${warning.region} (no output piece)` : `Region ${index}`;
      warnings.push(`${region} may be cracked (sheet ${warning.sheetId}: ${warning.reason}).`);
    }
    const cutIds=new Set(spec.graph.edges.filter(edge=>edge.knife).flatMap(edge=>edge.pathIds)), pathReports=spec.paths.map(path=>({id:path.id,outcome:!cutIds.has(path.id)?'outside':touchedPaths.has(path.id)?'cut':'not-evaluated'}));
    const status=!outputs.length?'removed-all':seamEdges||removedTriangles?'cut':'unchanged';
    const files=await phase('publishing',async()=>{gpu?.assertAvailable();const handles=await Promise.all(outputs.map(piece=>workspace.fileHandle(piece.name)));check();gpu?.assertAvailable();await workspace.retainFiles(outputs.map(piece=>piece.name));check();gpu?.assertAvailable();await workspace.close();closed=true;check();const snapshots=await Promise.all(handles.map(handle=>handle.getFile()));check();gpu?.assertAvailable();return snapshots});
    for(let i=0;i<resultPieces.length;i++)resultPieces[i].file=files[i];
    const numericalCleanup = { ...splitter.stats(), ...caps.stats() };
    caps.dispose(); caps=null; splitter.dispose(); splitter=null; index.dispose(); index=null; gpu?.dispose();gpu=null;writer.release();writer=null;
    ledger.release(batchKey); published=true;
    const result={revision:spec.revision,modelId:spec.modelId,status,input:{bounds:sourceBounds,triangles:sourceVisits,vertices:null,volume:diagnosticsResult?.sourceVolume??null,surfaceArea:null,physicalComponents:null,boundaryShells:null},bounds:sourceBounds,svg:{viewBox:spec.viewBox,transform:spec.svgTransform,pathCount:spec.paths.length,tolerance:spec.tolerance,constructionTolerance:spec.constructionTolerance,approximation:spec.approximation},cut:{mode:spec.clearance?'clearance':'zero-clearance',clearance:spec.clearance,exportable:outputs.length>0,outputVolume:diagnosticsResult?.outputVolume??null,removedVolume:diagnosticsResult?.removedVolume??null,volumeDelta:diagnosticsResult?.volumeDelta??null,outputStlByteLength:outputs.reduce((n,p)=>n+p.size,0),pathReports,validation:{mode:diagnostics?'passed':'not-run',localSeams:capWarnings.length?'incomplete':'passed'}},warnings,pieces:resultPieces,counts:{sourceVisits,candidateTriangles,splitTriangles,singleBoundaryTriangles,gpuSimpleTriangles,removedTriangles,seamEdges,outputFacets:outputs.reduce((n,p)=>n+p.count,0)},timing:{...timing,totalMs:performance.now()-started},resources:ledger.report(),classifier:selected};
    result.batchTriangles = batchTriangles;
    Object.assign(result.counts, numericalCleanup);
    if(profiler)result.profile=profiler.snapshot();
    return result;
  } catch(error) {
    let cleanupError;
    try { caps?.dispose(); } catch(e){cleanupError??=e}
    try { splitter?.dispose(); } catch(e){cleanupError??=e}
    try { index?.dispose(); } catch(e){cleanupError??=e}
    try { gpu?.dispose(); } catch(e){cleanupError??=e}
    try { if(writer) { if(closed&&finishedWriter)writer.release();else await writer.dispose(); } } catch(e){cleanupError??=e}
    try { if(!published)await workspace?.remove(); } catch(e){cleanupError??=e}
    ledger.release(batchKey);
    if(cleanupError)throw new GeometryError(error?.code??'STORAGE_UNAVAILABLE',error?.message??String(error),{...error?.details,cleanupError:String(cleanupError)});
    if(profiler && error && typeof error==='object')try{error.profile=profiler.snapshot()}catch{}
    throw error;
  }
}
