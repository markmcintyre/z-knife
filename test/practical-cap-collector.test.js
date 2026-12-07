import test from 'node:test';
import assert from 'node:assert/strict';
import { ResourceLedger } from '../src/geometry/resources.js';
import { GeometryError } from '../src/geometry/errors.js';
import { createPracticalCapCollector } from '../src/geometry/practical-cap-collector.js';

const spec = { constructionTolerance: 1e-8, tolerance: 0.05, graph: {
  points: [[0,0],[1,0],[1,1]],
  edges: [{ a: 0, b: 1, knife: true, pathIds: ['cut'] }, { a: 1, b: 2, knife: true, pathIds: ['cut'] }],
} };
const edge = (sheetId, region, from, to) => ({ sheetId, region, from, to });
const collect = () => createPracticalCapCollector({ spec, ledger: new ResourceLedger() });
const sink = () => { const triangles = []; return { triangles, async writeTriangles(region, positions) { triangles.push({ region, positions }); } }; };

test('writes opposing caps from directed source boundaries', async () => {
  const collector = collect(), writer = sink();
  const ring = [[0,0,0],[1,0,0],[1,0,1],[0,0,1]];
  for (let i = 0; i < 4; i++) {
    collector.add([edge(0, 0, ring[i], ring[(i+1)%4]), edge(0, 1, ring[(i+1)%4], ring[i])]);
  }
  await collector.finish(writer);
  assert.deepEqual(writer.triangles.map(x => x.region), [0,1]);
  assert.equal(writer.triangles[0].positions.length, 18);
  assert.equal(writer.triangles[1].positions.length, 18);
  collector.dispose();
});

test('closes matching finite sheet junction material intervals', async () => {
  const collector = collect(), writer = sink();
  const a = [0,0,0], b = [1,0,0], c = [1,1,0], A = [0,0,1], B = [1,0,1], C = [1,1,1];
  collector.add([edge(0,0,a,b), edge(0,0,B,A), edge(0,0,A,a), edge(1,0,b,c), edge(1,0,c,C), edge(1,0,C,B)]);
  await collector.finish(writer);
  assert.equal(writer.triangles.length, 2);
  collector.dispose();
});

test('a source edge on a junction closes against the adjacent cap without a retraced wall', async () => {
  const collector = collect(), writer = sink();
  const a = [0,0,0], b = [1,0,0], c = [1,1,0], A = [0,0,1], B = [1,0,Math.fround(0.8000109791755676)], C = [1,1,1];
  const p = [1,0,Math.fround(0.7999996542930603)];
  collector.add([
    edge(0,0,b,a), edge(0,0,a,A), edge(0,0,A,p), edge(0,0,p,B),
    edge(1,0,B,C), edge(1,0,C,c), edge(1,0,c,b),
  ]);
  await collector.finish(writer);
  assert.equal(writer.triangles.length, 2);
  const id = point => point.join(',');
  const directed = new Map();
  for (const { positions } of writer.triangles) for (let i = 0; i < positions.length; i += 9) {
    const points = [0,3,6].map(offset => Array.from(positions.slice(i + offset, i + offset + 3)));
    for (let j = 0; j < 3; j++) {
      const from = id(points[j]), to = id(points[(j+1)%3]), key = `${from}/${to}`;
      directed.set(key, (directed.get(key) ?? 0) + 1);
    }
  }
  // The common lower junction is shared by the two caps with opposite
  // winding; the upper interval is shared by the source and just one cap.
  assert.equal(directed.get(`${id(b)}/${id(p)}`), 1);
  assert.equal(directed.get(`${id(p)}/${id(b)}`), 1);
  assert.equal(directed.get(`${id(B)}/${id(p)}`), 1);
  assert.equal(directed.get(`${id(p)}/${id(B)}`) ?? 0, 0);
  collector.dispose();
});

test('warns for an unmatched finite junction and an open source seam', async () => {
  const collector = collect();
  collector.add([edge(0,0,[0,0,0],[1,0,0]), edge(0,0,[1,0,1],[0,0,1]), edge(0,0,[0,0,1],[0,0,0])]);
  await collector.finish(sink());
  assert.match(collector.warnings()[0].reason, /Unmatched finite sheet junction/);
  collector.dispose();
  const other = collect(), writer = sink();
  other.add([edge(0,0,[0.5,0,0],[1,0,0])]);
  await other.finish(writer);
  assert.deepEqual(other.warnings(), [{ region: 0, sheetId: 0, reason: 'Open source seam away from a finite sheet endpoint' }]);
  assert.equal(writer.triangles.length, 0);
  other.dispose();
});

test('caps short source boundary edges without welding their serialized vertices', async () => {
  const diagonal = { ...spec, constructionTolerance: 4.5000906372070315e-7, graph: {
    points: [[-0.07669622696614765, -0.1400245693734809], [111.25456897037036, 56.586088373082866]],
    edges: [{ a: 0, b: 1, buffer: true }],
  } };
  const points = [
    [0.0004914510063827038, -0.10069548338651657, 0],
    [0.0004919003695249557, -0.10069525241851807, 0],
    [0.0004922212101519108, -0.10069508850574493, 0],
    [1, 0.4099999964237213, 0], [1, 0.4099999964237213, 1],
    [0.0004914510063827038, -0.10069548338651657, 1],
  ];
  const collector = createPracticalCapCollector({ spec: diagonal, ledger: new ResourceLedger() }), writer = sink();
  collector.add(points.map((p, i) => edge(0, 0, p, points[(i + 1) % points.length])));
  await collector.finish(writer);
  const directed = new Map();
  for (let i = 0; i < writer.triangles[0].positions.length; i += 9) {
    const p = [0, 3, 6].map(offset => Array.from(writer.triangles[0].positions.slice(i + offset, i + offset + 3)).join(','));
    for (let j = 0; j < 3; j++) directed.set(`${p[j]}/${p[(j + 1) % 3]}`, true);
  }
  for (let i = 0; i < points.length; i++) assert.ok(directed.has(`${points[(i + 1) % points.length].join(',')}/${points[i].join(',')}`));
  collector.dispose();
});

test('does not weld a near-junction source endpoint to a different float32 point', async () => {
  const junction = [160.6999969482422,224.90000000000006];
  const junctionSpec = { ...spec, graph: {
    points: [[70.78659948862062,69.16542731880104], junction],
    edges: [{ a: 0, b: 1, knife: true, pathIds: ['1:path:5'] }],
  } };
  const collector = createPracticalCapCollector({ spec: junctionSpec, ledger: new ResourceLedger() }), writer = sink();
  collector.add([edge(0, 0,
    [160.69998168945312,224.8999786376953,0.7199999690055847],
    [160.6422576904297,224.8000030517578,0.7199999690055847])]);
  await collector.finish(writer);
  assert.equal(collector.warnings()[0].reason, 'Open source seam away from a finite sheet endpoint');
  assert.equal(writer.triangles.length, 0);
  collector.dispose();
});

test('rejects two source edges ending at an interior vertex without inventing a cap', async () => {
  const collector = collect(), writer = sink(), p = [0.5,0,0];
  collector.add([edge(0,0,[0,0,0],p), edge(0,0,[1,0,0],p)]);
  await collector.finish(writer);
  assert.equal(collector.warnings()[0].reason, 'Ambiguous source seam junction');
  assert.equal(writer.triangles.length, 0);
  collector.dispose();
});

test('rejects unproven same-region finite slits instead of dropping them', async () => {
  const collector = collect(), a = [0,0,0], b = [1,0,0];
  collector.add([edge(0,0,a,b), edge(0,0,b,a)]);
  await collector.finish(sink());
  assert.equal(collector.warnings().length, 1);
  collector.dispose();
});

test('canonicalizes coincident float32 seam endpoints and removes collapsed contacts', async () => {
  const collector = collect(), writer = sink();
  const near = 1 + 2 ** -26;
  collector.add([
    edge(0, 0, [0,0,0], [1,0,0]),
    edge(0, 0, [near,0,0], [1,0,1]),
    edge(0, 0, [1,0,1], [0,0,1]),
    edge(0, 0, [0,0,1], [0,0,0]),
    edge(0, 0, [1,0,0], [near,0,0]),
  ]);
  await collector.finish(writer);
  assert.equal(writer.triangles.length, 1);
  assert.equal(writer.triangles[0].positions.length, 18);
  assert.ok([...writer.triangles[0].positions].every(value => Math.fround(value) === value));
  assert.ok(collector.stats().roundedSeamEndpoints > 0);
  assert.equal(collector.stats().removedCollapsedSeamEdges, 1);
  collector.dispose();
});

test('collapsed contacts do not conceal an open seam', async () => {
  const collector = collect();
  collector.add([
    edge(0, 0, [0.5,0,0], [0.75,0,0]),
    edge(0, 0, [1,0,0], [1 + 2 ** -26,0,0]),
  ]);
  await collector.finish(sink());
  assert.equal(collector.warnings().length, 1);
  collector.dispose();
});

test('preserves a float32 collinear seam chain despite normalized projection roundoff', async () => {
  const t = -0.7882376832098565;
  const diagonalSpec = { ...spec, graph: {
    points: [[t, 2*t], [t+3, 2*(t+3)]],
    edges: [{ a: 0, b: 1, knife: true, pathIds: ['diagonal'] }],
  } };
  const ring = [[0,0,0], [1,2,1], [2,4,2], [2,4,4], [0,0,2]];
  // The former normalized dot-product projection gives this exactly
  // collinear chain a nonzero 2D determinant.
  const [a,b] = diagonalSpec.graph.points;
  const dx = b[0]-a[0], dy = b[1]-a[1], length = Math.hypot(dx,dy);
  const u = p => (p[0]-a[0])*(dx/length) + (p[1]-a[1])*(dy/length);
  assert.notEqual(u(ring[0]) - 2*u(ring[1]) + u(ring[2]), 0);
  const collector = createPracticalCapCollector({ spec: diagonalSpec, ledger: new ResourceLedger() }), writer = sink();
  for (let i = 0; i < ring.length; i++) collector.add([edge(0, 0, ring[i], ring[(i+1)%ring.length])]);
  await collector.finish(writer);
  assert.equal(writer.triangles.length, 1);
  const positions = writer.triangles[0].positions, edges = new Map();
  const pointKey = p => p.join(',');
  for (let i = 0; i < positions.length; i += 9) {
    const p = Array.from(positions.slice(i, i+3)), q = Array.from(positions.slice(i+3, i+6)), r = Array.from(positions.slice(i+6, i+9));
    const ab = q.map((v,j) => v-p[j]), ac = r.map((v,j) => v-p[j]);
    assert.ok(Math.hypot(ab[1]*ac[2]-ab[2]*ac[1], ab[2]*ac[0]-ab[0]*ac[2], ab[0]*ac[1]-ab[1]*ac[0]) > 0);
    for (const [from,to] of [[p,q],[q,r],[r,p]]) {
      const id = [pointKey(from),pointKey(to)].sort().join('/');
      const item = edges.get(id) ?? [];
      item.push(`${pointKey(from)}/${pointKey(to)}`); edges.set(id, item);
    }
  }
  for (let i = 0; i < ring.length; i++) {
    const from = pointKey(ring[i]), to = pointKey(ring[(i+1)%ring.length]);
    const id = [from,to].sort().join('/');
    assert.deepEqual(edges.get(id), [`${to}/${from}`]);
    edges.delete(id);
  }
  for (const entries of edges.values()) {
    assert.equal(entries.length, 2);
    assert.equal(entries[0], entries[1].split('/').reverse().join('/'));
  }
  collector.dispose();
});

test('preserves distinct float32 seam vertices when dominant-axis projection collides', async () => {
  const collector = collect(), writer = sink();
  const ring = [[0,0,0], [0.5,0,0], [0.5,2**-20,0], [1,0,1], [0,0,1]];
  for (let i = 0; i < ring.length; i++) collector.add([edge(0, 0, ring[i], ring[(i+1)%ring.length])]);
  await collector.finish(writer);
  assert.equal(writer.triangles.length, 1);
  const positions = writer.triangles[0].positions, edges = new Map();
  const pointKey = p => p.join(',');
  for (let i = 0; i < positions.length; i += 9) {
    const triangle = [0,3,6].map(offset => Array.from(positions.slice(i+offset, i+offset+3)));
    for (let j = 0; j < 3; j++) {
      const from = pointKey(triangle[j]), to = pointKey(triangle[(j+1)%3]);
      const id = [from,to].sort().join('/'), entries = edges.get(id) ?? [];
      entries.push(`${from}/${to}`); edges.set(id, entries);
    }
  }
  for (let i = 0; i < ring.length; i++) {
    const from = pointKey(ring[i]), to = pointKey(ring[(i+1)%ring.length]);
    const id = [from,to].sort().join('/');
    assert.deepEqual(edges.get(id), [`${to}/${from}`]);
    edges.delete(id);
  }
  for (const entries of edges.values()) {
    assert.equal(entries.length, 2);
    assert.equal(entries[0], entries[1].split('/').reverse().join('/'));
  }
  collector.dispose();
});

test('projects a captured rotated-square float32 seam collision without moving its vertices', async () => {
  const rotatedSpec = { ...spec, graph: {
    points: [[321.3999938964844,205.77070762636077], [250.6999969482422,135.07071067811862]],
    edges: [{ a: 0, b: 1, knife: true, pathIds: ['1:path:2'] }],
  } };
  const p = [283.60418701171875,167.97488403320312,0.23999999463558197];
  const q = [283.60418701171875,167.97491455078125,0.23999999463558197];
  const ring = [p, q, [p[0]+1,p[1]+1,p[2]], [p[0]+1,p[1]+1,1], [p[0],p[1],1]];
  const collector = createPracticalCapCollector({ spec: rotatedSpec, ledger: new ResourceLedger() }), writer = sink();
  for (let i = 0; i < ring.length; i++) collector.add([edge(0, 0, ring[i], ring[(i+1)%ring.length])]);
  await collector.finish(writer);
  assert.equal(writer.triangles.length, 1);
  const positions = writer.triangles[0].positions, directed = [];
  for (let i = 0; i < positions.length; i += 9) {
    const triangle = [0,3,6].map(offset => Array.from(positions.slice(i+offset, i+offset+3)).join(','));
    for (let j = 0; j < 3; j++) directed.push(`${triangle[j]}/${triangle[(j+1)%3]}`);
  }
  assert.equal(directed.filter(value => value === `${q.join(',')}/${p.join(',')}`).length, 1);
  assert.equal(directed.filter(value => value === `${p.join(',')}/${q.join(',')}`).length, 0);
  collector.dispose();
});

test('rejects projected vertices too close to stitch without losing a source edge', async () => {
  const collector = collect(), writer = sink();
  const ring = [[0,0,0], [0.5,0,0], [0.5,2**-30,0], [1,0,1], [0,0,1]];
  for (let i = 0; i < ring.length; i++) collector.add([edge(0, 0, ring[i], ring[(i+1)%ring.length])]);
  try {
    await collector.finish(writer);
    assert.equal(collector.warnings().length, 1);
  } catch (error) {
    assert.equal(error.code, 'PRECISION_LIMIT');
  }
  assert.equal(writer.triangles.length, 0);
  collector.dispose();
});

test('rejects a self-crossing projected seam without publishing a cap', async () => {
  const collector = collect(), writer = sink();
  const ring = [[0,0,0], [1,0,1], [0,0,1], [1,0,0]];
  for (let i = 0; i < ring.length; i++) collector.add([edge(0, 0, ring[i], ring[(i+1)%ring.length])]);
  await collector.finish(writer);
  assert.equal(collector.warnings().length, 1);
  assert.equal(writer.triangles.length, 0);
  collector.dispose();
});

test('rejects a zero-area output seam instead of publishing a cap', async () => {
  const collector = collect(), writer = sink();
  const ring = [[0,0,0], [0.5,0,0.5], [1,0,1]];
  for (let i = 0; i < ring.length; i++) collector.add([edge(0, 0, ring[i], ring[(i+1)%ring.length])]);
  await collector.finish(writer);
  assert.equal(collector.warnings().length, 1);
  assert.equal(writer.triangles.length, 0);
  collector.dispose();
});

test('bridges only a proven collapsed sheet contact on a retained source boundary', async () => {
  const a = [0,0,0], v = [0.5,0,0], q = [Math.fround(0.50000006),0,0];
  const b = [1,0,0], c = [1,0,1], d = [0,0,1];
  const source = Symbol('discarded facet'), retained = Symbol('retained facet');
  const contact = { ...edge(0, 0, v, q), sourceEdge: 'shared source edge', facet: source };
  const boundary = { region: 0, from: v, to: q, sourceEdge: contact.sourceEdge, facet: retained };
  const seams = [edge(0,0,a,v), edge(0,0,q,b), edge(0,0,b,c), edge(0,0,c,d), edge(0,0,d,a)];
  const collector = collect(), writer = sink();
  collector.add(seams, { contacts: [contact] });
  collector.add([], { boundaries: [boundary] });
  await collector.finish(writer);
  assert.equal(writer.triangles.length, 1);
  const output = writer.triangles[0].positions;
  assert.ok(Array.from(output).some(value => value === q[0]));
  collector.dispose();

  const alreadyPresent = collect(), presentWriter = sink();
  alreadyPresent.add([...seams, edge(0,0,v,q)], { contacts: [contact], boundaries: [boundary] });
  assert.deepEqual(await alreadyPresent.finish(presentWriter), []);
  assert.equal(presentWriter.triangles.length, 1);
  alreadyPresent.dispose();

  for (const wrong of [
    { ...boundary, region: 1 },
    { ...boundary, from: q, to: v },
    { ...boundary, to: [Math.fround(q[0] + 2 ** -24), 0, 0] },
    { ...boundary, sourceEdge: 'different source edge' },
  ]) {
    const other = collect();
    other.add(seams, { contacts: [contact], boundaries: [wrong] });
    await other.finish(sink());
    assert.equal(other.warnings()[0].reason, 'Open source seam away from a finite sheet endpoint');
    other.dispose();
  }
  const sameFacet = collect();
  sameFacet.add(seams, { contacts: [contact], boundaries: [{ ...boundary, facet: source }] });
  await sameFacet.finish(sink());
  assert.equal(sameFacet.warnings()[0].reason, 'Ambiguous collapsed seam ownership');
  sameFacet.dispose();
});

test('proven source-boundary contact retains finite junction ownership checks', async () => {
  const collector = collect(), writer = sink();
  const a = [0,0,0], b = [1,0,0], c = [1,1,0], A = [0,0,1], B = [1,0,0.8], C = [1,1,1];
  const p = [1,0,0.5];
  collector.add([
    edge(0,0,b,a), edge(0,0,a,A), edge(0,0,A,p),
    edge(1,0,B,C), edge(1,0,C,c), edge(1,0,c,b),
  ], {
    contacts: [{ ...edge(0,0,p,B), sourceEdge: 'shared source edge', facet: Symbol('discarded') }],
    boundaries: [{ region: 0, from: p, to: B, sourceEdge: 'shared source edge', facet: Symbol('retained') }],
  });
  await collector.finish(writer);
  assert.equal(writer.triangles.length, 2);
  collector.dispose();
});

test('continues independent cap groups and reports each failed sheet and region', async () => {
  const collector = collect(), writer = sink();
  const ring = [[0,0,0], [1,0,0], [1,0,1], [0,0,1]];
  collector.add([
    edge(0, 0, [0.25,0,0], [0.75,0,0]),
    ...ring.map((p, i) => edge(0, 1, p, ring[(i + 1) % ring.length])),
    edge(1, 2, [1,0.25,0], [1,0.75,0]),
  ]);
  await collector.finish(writer);
  assert.deepEqual(writer.triangles.map(item => item.region), [1]);
  assert.deepEqual(collector.warnings().map(({ region, sheetId }) => ({ region, sheetId })), [
    { region: 0, sheetId: 0 }, { region: 2, sheetId: 1 },
  ]);
  collector.dispose();
});

test('does not suppress cancellation, resource failures, or writer errors', async () => {
  const cancelled = createPracticalCapCollector({ spec, ledger: new ResourceLedger(), signal: AbortSignal.abort() });
  await assert.rejects(cancelled.finish(sink()), error => error.code === 'CANCELLED');
  cancelled.dispose();
  const resourceError = Object.assign(new Error('budget'), { code: 'RESOURCE_LIMIT' });
  const limited = createPracticalCapCollector({ spec, ledger: { reserve() { throw resourceError; }, release() {} } });
  assert.throws(() => limited.add([]), error => error === resourceError);
  limited.dispose();
  const collector = collect(), ring = [[0,0,0], [1,0,0], [1,0,1], [0,0,1]];
  collector.add(ring.map((p, i) => edge(0, 0, p, ring[(i + 1) % ring.length])));
  const writerError = new GeometryError('PARTITION_FAILED', 'writer failed');
  await assert.rejects(collector.finish({ async writeTriangles() { throw writerError; } }), error => error === writerError);
  collector.dispose();
});
