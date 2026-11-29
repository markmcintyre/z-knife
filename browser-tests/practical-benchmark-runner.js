import { createServer } from 'node:http';
import { createReadStream, createWriteStream, existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { spawn, execFile } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { createServer as createViteServer } from 'vite';

// One invocation is one measurement. PRACTICAL_VALIDATE=0 skips the optional
// external validator; output files and the raw JSON are retained under /tmp.
const [key, workload, classifier, batchArg, setsArg, output, profileArg = 'profile'] = process.argv.slice(2);
const batchTriangles = Number(batchArg), gpuBufferSets = Number(setsArg);
if (!key || !['zero', 'clearance', '34cut', 'crossing', 'outside'].includes(workload) || !['cpu', 'webgpu'].includes(classifier) || ![16384, 65536, 262144, 1048576].includes(batchTriangles) || ![1, 2].includes(gpuBufferSets) || !output || !resolve(output).startsWith('/tmp/') || !['profile', 'unprofiled'].includes(profileArg) || process.argv.length > 9) {
  console.error('Usage: node browser-tests/practical-benchmark-runner.js FIXTURE_KEY zero|clearance|34cut|crossing|outside cpu|webgpu 16384|65536|262144|1048576 1|2 /tmp/result.json [profile|unprofiled]');
  process.exit(2);
}
const fixtures = JSON.parse(await readFile('/tmp/zknife-fixtures.json', 'utf8'));
fixtures.cube = { path: '/tmp/zknife-cube.stl', facets: 12, bytes: 684, sha256: 'c276edea012a046977f0b2a9daffc8d4a1a6a6ee2e32647016425adb4c9d536d', bounds: { min: [-50, -50, -50], max: [50, 50, 50] } };
const fixture = fixtures[key];
if (!fixture) throw new Error(`Unknown fixture ${key}; available: ${Object.keys(fixtures).join(', ')}`);
const fileStat = await stat(fixture.path), hash = createHash('sha256');
let header = Buffer.alloc(0);
for await (const chunk of createReadStream(fixture.path)) { hash.update(chunk); if (header.length < 84) header = Buffer.concat([header, chunk.subarray(0, 84 - header.length)]); }
if (header.length < 84 || fileStat.size !== fixture.bytes || header.readUInt32LE(80) !== fixture.facets || fileStat.size !== 84 + 50 * fixture.facets || hash.digest('hex') !== fixture.sha256) throw new Error('Fixture size, count or SHA-256 differs from metadata');
const chrome = process.env.CHROME_BIN || ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/Applications/Chromium.app/Contents/MacOS/Chromium', '/usr/bin/chromium', '/usr/bin/google-chrome'].find(existsSync);
if (!chrome) throw new Error('Set CHROME_BIN to a Chromium executable');
const config = { fixtureKey: key, fixture, workload, classifier, batchTriangles, gpuBufferSets, clearance: workload === 'clearance' ? 0.1 : 0, timeoutMs: 60000, resourceBudget: 8 * 1024 ** 3, profile: profileArg === 'profile' };
const profileDir = await mkdtemp(join(tmpdir(), 'zknife-practical-chrome-'));
const outputDir = await mkdtemp(join('/tmp', 'zknife-practical-output-'));
const outputs = [];
const vite = await createViteServer({ server: { middlewareMode: true, ws: false }, appType: 'custom' });
const html = await readFile(new URL('./practical-benchmark.html', import.meta.url));
let child, outcome = null, cleanup = null, lastProgress = null, sampling = false, busy = false, timer, watchdog, startup;
const samples = [];
let complete;
const done = new Promise(resolveDone => { complete = resolveDone; });
function sample() {
  if (busy || !child?.pid) return;
  busy = true;
  execFile('ps', ['-axo', 'pid=,ppid=,rss=,command='], { maxBuffer: 16 * 1024 * 1024 }, (error, stdout) => {
    busy = false; if (error || !sampling) return;
    const processes = stdout.split('\n').map(line => { const m = line.match(/^\s*(\d+)\s+(\d+)\s+(\d+)\s+(.*)$/); return m && { pid: +m[1], ppid: +m[2], rssBytes: +m[3] * 1024, command: m[4] }; }).filter(Boolean);
    const descendants = new Set([child.pid]); let changed;
    do { changed = false; for (const p of processes) if (descendants.has(p.ppid) && !descendants.has(p.pid)) { descendants.add(p.pid); changed = true; } } while (changed);
    samples.push({ at: Date.now(), processes: processes.filter(p => descendants.has(p.pid)).map(p => ({ pid: p.pid, ppid: p.ppid, rssBytes: p.rssBytes, type: p.pid === child.pid ? 'browser' : /--type=gpu-process/.test(p.command) ? 'gpu' : /--type=renderer/.test(p.command) ? 'renderer-worker' : 'other' })) });
  });
}
function stopSampling() { sampling = false; clearInterval(timer); }
const server = createServer((req, res) => {
  if (req.url === '/browser-tests/practical-benchmark.html') { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); res.end(html); return; }
  if (req.url === '/__practical/config') { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(config)); return; }
  if (req.url === '/__practical/fixture') { res.writeHead(200, { 'content-type': 'model/stl', 'content-length': fixture.bytes }); createReadStream(fixture.path).pipe(res); return; }
  const match = req.url?.match(/^\/__practical\/output\/(0|[1-9]\d*)$/);
  if (req.method === 'POST' && match) {
    const index = Number(match[1]);
    if (!Number.isSafeInteger(index) || index >= (outcome?.result?.pieces?.length ?? 0)) { res.writeHead(400); res.end(); return; }
    const path = join(outputDir, `region-${index}.stl`);
    pipeline(req, createWriteStream(path)).then(() => { outputs[index] = path; res.writeHead(204); res.end(); }, () => { res.writeHead(500); res.end(); }); return;
  }
  if (req.method === 'POST' && req.url?.startsWith('/__practical/')) {
    let body = ''; req.setEncoding('utf8'); req.on('data', chunk => { body += chunk; }); req.on('end', () => {
      let data; try { data = JSON.parse(body); } catch { res.writeHead(400); res.end(); return; }
      const kind = req.url.slice('/__practical/'.length);
      if (kind === 'start') { sampling = true; sample(); timer = setInterval(sample, 250); watchdog = setTimeout(() => { if (!outcome) { outcome = { status: 'timeout', wallMs: 60000, lastProgress, externalWatchdog: true }; stopSampling(); child.kill('SIGKILL'); complete(); } }, 60500); }
      else if (kind === 'progress') lastProgress = data;
      else if (kind === 'browser-error') { outcome ??= { status: 'error', error: data, lastProgress }; stopSampling(); complete(); }
      else if (kind === 'finish') { outcome = data; clearTimeout(watchdog); stopSampling(); watchdog = setTimeout(() => { cleanup = { ok: false, message: 'Output transfer or cleanup did not finish within 5 minutes' }; complete(); }, 300000); }
      else if (kind === 'cleanup') { cleanup = data; complete(); }
      res.writeHead(204); res.end();
    }); return;
  }
  vite.middlewares(req, res, () => { res.writeHead(404); res.end(); });
});
await new Promise(resolveListen => server.listen(0, '127.0.0.1', resolveListen));
const url = `http://127.0.0.1:${server.address().port}/browser-tests/practical-benchmark.html`;
let chromeStderr = '';
child = spawn(chrome, ['--headless=new', '--no-first-run', '--no-default-browser-check', '--disable-background-timer-throttling', '--disable-renderer-backgrounding', '--enable-unsafe-webgpu', `--user-data-dir=${profileDir}`, url], { stdio: ['ignore', 'ignore', 'pipe'] });
child.stderr.on('data', chunk => { chromeStderr = (chromeStderr + chunk.toString()).slice(-16384); });
child.on('error', error => { outcome ??= { status: 'error', error: { message: error.message } }; complete(); });
child.on('exit', (code, signal) => { if (!outcome) { outcome = { status: 'error', error: { message: `Chromium exited (${code ?? signal})`, chromeStderr }, lastProgress }; complete(); } });
startup = setTimeout(() => { if (!sampling && !outcome) { outcome = { status: 'error', error: { message: 'Browser or worker did not start within 120 seconds', chromeStderr } }; complete(); } }, 120000);
await done;
clearTimeout(startup); clearTimeout(watchdog); stopSampling(); child.kill('SIGKILL');
const peaks = { browser: 0, 'renderer-worker': 0, gpu: 0, other: 0, total: 0 };
for (const sample of samples) { const sums = { browser: 0, 'renderer-worker': 0, gpu: 0, other: 0, total: 0 }; for (const p of sample.processes) { sums[p.type] += p.rssBytes; sums.total += p.rssBytes; } for (const type of Object.keys(peaks)) peaks[type] = Math.max(peaks[type], sums[type]); }
await vite.close(); server.close();
await rm(profileDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
if (classifier === 'webgpu' && outcome?.status === 'error' && outcome.lastProgress?.stage === 'initializing-gpu' && ['GPU_UNAVAILABLE', 'RESOURCE_LIMIT'].includes(outcome.error?.code)) outcome.status = 'skipped';
const validation = [];
const report = { config, outcome, cleanup, outputs, validation, memory: { sampledPeakRssBytes: peaks, samples, vramBytes: null, note: 'RSS sums may double-count shared pages; workers share renderer processes. GPU RSS is not device VRAM.' } };
await writeFile(output, JSON.stringify(report, null, 2));
if (process.env.PRACTICAL_VALIDATE !== '0' && outcome?.status === 'completed' && cleanup?.upload?.ok) for (const path of outputs) {
  const result = await new Promise(resolveResult => execFile(process.execPath, [new URL('./planar-output-validation.js', import.meta.url).pathname, path], { timeout: 600000, maxBuffer: 1024 * 1024 }, (error, stdout, stderr) => { try { resolveResult(JSON.parse(stdout)); } catch { resolveResult({ path, status: 'unverified', error: error?.message ?? stderr ?? 'No validator output' }); } }));
  const expected = outcome.result.pieces[validation.length];
  result.metadataMatches = result.bytes === expected.byteLength && result.triangles === expected.metadata.triangles;
  validation.push(result); await writeFile(output, JSON.stringify(report, null, 2));
}
await writeFile(output, JSON.stringify(report, null, 2));
console.log(`${output}: ${outcome?.status ?? 'unknown'} ${outcome?.wallMs ?? 'unavailable'} ms; output files: ${outputDir}`);
if (outcome?.status !== 'skipped' && (outcome?.status !== 'completed' || !cleanup?.ok || !cleanup?.upload?.ok || process.env.PRACTICAL_VALIDATE !== '0' && (validation.length !== outputs.length || validation.some(v => !v.watertight || !v.metadataMatches)))) process.exitCode = 1;
