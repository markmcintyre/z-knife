export function formatNumber(value, digits = 8) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return String(value);
  return Number.isInteger(value) ? String(value) : value.toPrecision(digits);
}

export function formatMs(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return 'n/a';
  return `${formatNumber(value, 4)} ms`;
}

export function formatBytes(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return 'n/a';
  return `${formatNumber(value)} bytes (${formatNumber(value / 1024 ** 2, 5)} MiB)`;
}

export function formatBounds(bounds) {
  if (!bounds) return 'n/a';
  return ['x', 'y', 'z'].map((axis, index) => `${axis}=[${formatNumber(bounds.min[index])}, ${formatNumber(bounds.max[index])}]`).join(', ');
}

export function formatViewBox(viewBox) {
  if (!viewBox) return 'n/a';
  return `${formatNumber(viewBox.minX)} ${formatNumber(viewBox.minY)} ${formatNumber(viewBox.width)} ${formatNumber(viewBox.height)}`;
}

export function formatSvgTransform(transform) {
  if (!transform) return 'scale=1, x=0, y=0';
  return `scale=${formatNumber(transform.scale)}, x=${formatNumber(transform.offsetX)}, y=${formatNumber(transform.offsetY)}`;
}

/** Preserve nested validation evidence without inventing success for absent fields. */
export function formatEvidence(value) {
  if (value === undefined || value === null) return 'n/a';
  if (typeof value === 'number') return formatNumber(value);
  if (typeof value === 'object') {
    try { return JSON.stringify(value, (_, item) => typeof item === 'bigint' ? item.toString() : item); }
    catch { return String(value); }
  }
  return String(value);
}

function appendMesh(lines, label, mesh) {
  if (!mesh) return;
  lines.push(`${label} triangles: ${mesh.triangles}`);
  lines.push(`${label} vertices: ${mesh.vertices ?? 'not counted'}`);
  lines.push(`${label} material volume: ${mesh.volume == null ? 'not measured' : `${formatNumber(mesh.volume)} mm³`}`);
  lines.push(`${label} surface area: ${mesh.surfaceArea == null ? 'not measured' : `${formatNumber(mesh.surfaceArea)} mm²`}`);
  lines.push(`${label} physical components: ${mesh.physicalComponents ?? 'not measured'}`);
  lines.push(`${label} boundary shells: ${mesh.boundaryShells ?? 'not measured'}`);
  lines.push(`${label} bounds: ${formatBounds(mesh.bounds)}`);
}

export function formatDiagnosticsReport(result) {
  if (!result) return 'No diagnostics available.';
  const lines = ['ZKnife diagnostics', `status: ${result.status ?? 'unknown'}`, `revision: ${result.revision ?? 'n/a'}`, `model: ${result.modelId ?? 'n/a'}`];
  if (result.error) {
    lines.push('', 'Error', `code: ${result.error.code}`, `stage: ${result.error.stage ?? 'unknown'}`, `message: ${result.error.message}`);
    if (result.error.details) lines.push(`details: ${formatEvidence(result.error.details)}`);
  }
  if (result.input) {
    lines.push('', 'Input model');
    appendMesh(lines, 'input', result.input);
  }
  if (result.svg) {
    const svg = result.svg;
    lines.push('', 'SVG');
    lines.push(`svg viewBox: ${formatViewBox(svg.viewBox)}`);
    lines.push(`svg transform: ${formatSvgTransform(svg.transform)}`);
    lines.push(`svg paths: ${svg.pathCount}`);
    lines.push(`svg segments: ${svg.segmentCount ?? 'not counted'}`);
    lines.push(`path tolerance: ${formatEvidence(svg.tolerance)} mm`);
    lines.push(`construction tolerance: ${formatEvidence(svg.constructionTolerance)} mm`);
  }
  if (result.timing) {
    lines.push('', 'Timing');
    for (const [stage, value] of Object.entries(result.timing)) lines.push(`${stage}: ${formatMs(value)}`);
  }
  if (result.counts) {
    lines.push('', 'Workload counts');
    for (const [name, value] of Object.entries(result.counts)) lines.push(`${name}: ${value}`);
  }
  if (result.cut) {
    const cut = result.cut;
    lines.push('', 'Cut');
    lines.push(`mode: ${cut.mode}`);
    lines.push(`cut regions: ${result.pieces?.length ?? 0}`);
    lines.push(`exportable: ${cut.exportable === true}`);
    lines.push(`clearance: ${formatNumber(cut.clearance)} mm`);
    lines.push(`output volume: ${cut.outputVolume == null ? 'not measured' : `${formatNumber(cut.outputVolume)} mm³`}`);
    lines.push(`removed volume: ${cut.removedVolume == null ? 'not measured' : `${formatNumber(cut.removedVolume)} mm³`}`);
    lines.push(`volume delta: ${cut.volumeDelta == null ? 'not measured' : `${formatNumber(cut.volumeDelta)} mm³`}`);
    lines.push(`output STL bytes: ${formatBytes(cut.outputStlByteLength)}`);
    for (const report of cut.pathReports ?? []) lines.push(`path ${report.id}: ${report.outcome}`);
    lines.push('', 'Validation evidence');
    if (cut.validation) {
      for (const [key, value] of Object.entries(cut.validation)) lines.push(`${key}: ${formatEvidence(value)}`);
    } else {
      lines.push('validation evidence: n/a');
    }
  }
  if (result.resources) {
    const resources = result.resources;
    lines.push('', 'Resources (estimated worker budget, not a browser or device limit)');
    lines.push(`estimated budget: ${formatBytes(resources.budget)}`);
    for (const [key, value] of Object.entries(resources.peak ?? {})) lines.push(`peak ${key}: ${formatBytes(value)}`);
    lines.push(`estimate coefficients: ${formatEvidence(resources.coefficients)}`);
    if (resources.note) lines.push(resources.note);
  }
  for (const warning of result.warnings ?? []) lines.push(`warning: ${warning}`);
  if (result.pieces?.length) {
    lines.push('', 'Cut regions (each may contain multiple disconnected solids)');
    for (const piece of result.pieces) {
      appendMesh(lines, `region ${piece.index}`, piece.metadata);
      lines.push(`region ${piece.index} STL bytes: ${formatBytes(piece.byteLength)}`);
    }
  }
  return lines.join('\n');
}
