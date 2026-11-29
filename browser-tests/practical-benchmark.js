import { removeOperation } from '../src/geometry/workspace.js';

const send = (kind, data) => fetch(`/__practical/${kind}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(data) });
const config = await (await fetch('/__practical/config')).json();
const response = await fetch('/__practical/fixture');
if (!response.ok) throw new Error(`Fixture fetch failed: ${response.status}`);
const file = new File([await response.blob()], 'fixture.stl', { type: 'model/stl' });
const sessionId = crypto.randomUUID(), operationId = crypto.randomUUID();
const worker = new Worker(new URL('./practical-benchmark-worker.js', import.meta.url), { type: 'module' });
let settle, lastProgress = null, lastSent = -Infinity, started;
const finished = new Promise(resolve => { settle = resolve; });
worker.onerror = event => { event.preventDefault(); settle({ status: 'error', wallMs: started == null ? null : performance.now() - started, error: { message: event.message, filename: event.filename, line: event.lineno }, lastProgress }); };
worker.onmessageerror = () => settle({ status: 'error', wallMs: started == null ? null : performance.now() - started, error: { message: 'Worker message could not be deserialized' }, lastProgress });
const ready = new Promise(resolve => { worker.onmessage = ({ data }) => { if (data.type === 'ready') resolve(); }; worker.postMessage({ type: 'ready' }); });
await Promise.race([ready, finished.then(outcome => { throw new Error(outcome.error.message); })]);
worker.onmessage = ({ data }) => {
  if (data.type === 'progress') {
    lastProgress = data.progress;
    const now = performance.now();
    if (now - lastSent >= 500) { lastSent = now; void send('progress', { wallMs: now - started, lastProgress }).catch(() => {}); }
  } else if (data.type === 'result') settle({ status: 'completed', wallMs: performance.now() - started, result: data.result, lastProgress });
  else if (data.type === 'error') settle({ status: 'error', wallMs: performance.now() - started, error: data.error, lastProgress });
};
await send('start', { sessionId, operationId });
started = performance.now();
const timer = setTimeout(() => { worker.terminate(); settle({ status: 'timeout', wallMs: performance.now() - started, lastProgress }); }, config.timeoutMs);
worker.postMessage({ type: 'run', file, config, sessionId, operationId });
const outcome = await finished;
clearTimeout(timer); worker.terminate();
// Publication is timed; downloading and independently validating its files are not.
const pieces = outcome.result?.pieces;
if (pieces) outcome.result.pieces = pieces.map(({ file, ...metadata }) => metadata);
await send('finish', outcome);
let upload = { ok: true, count: 0 };
try {
  if (pieces) for (let i = 0; i < pieces.length; i++) {
    if (!pieces[i].file) throw new Error(`Output ${i} has no published STL file`);
    const blob = pieces[i].file;
    const uploaded = await fetch(`/__practical/output/${i}`, { method: 'POST', body: blob });
    if (!uploaded.ok) throw new Error(`Output ${i} upload failed: ${uploaded.status}`);
    upload.count++;
  }
} catch (error) { upload = { ...upload, ok: false, message: error.message }; }
let cleanup = { ok: true };
try { await removeOperation({ sessionId, operationId }); } catch (error) { cleanup = { ok: false, message: error.message, code: error.code }; }
await send('cleanup', { ...cleanup, upload });
