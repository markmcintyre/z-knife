import { visitStlFacets } from '../geometry/source-reader.js';
import { GeometryClient } from '../app/geometry-client.js';
import { createWorkspaceSession } from '../app/workspace-session.js';
import { formatNumber } from '../app/format.js';
import { downloadBlob } from '../app/mesh-utils.js';
import { generatePatternSvg, fitPatternToBed } from '../svg/patterns.js';
import { resolveSvgPaths } from '../svg/simple-svg.js';
const MIN_SIDEBAR_WIDTH = 260;
const MAX_SIDEBAR_WIDTH = 640;
const MIN_WORKSPACE_WIDTH = 360;
const SIDEBAR_WIDTH_KEY = 'zknife.sidebarWidth';
const DEFAULT_REGION_SPACING = 5;
const DEFAULT_SPACING_ANIMATION_MS = 500;


const PATTERN_SHAPES = [
  { value: 'square', label: 'Square', drawing: '<rect x="8" y="8" width="24" height="24"/>' },
  { value: 'rectangle', label: 'Rectangle', drawing: '<rect x="5" y="11" width="30" height="18"/>' },
  { value: 'triangle', label: 'Triangle', drawing: '<path d="M20 5 36 33H4Z"/>' },
  { value: 'right-triangle', label: 'Right triangle', drawing: '<path d="M7 7v26h26Z"/>' },
  { value: 'rhombus', label: 'Rhombus', drawing: '<path d="M12 8h24L24 29H0Z" transform="translate(2 1)"/>' },
  { value: 'trapezoid', label: 'Trapezoid', drawing: '<path d="M12 8h16l8 24H4Z"/>' },
  { value: 'brick', label: 'Brick', drawing: '<path d="M4 8h32v24H4Z M4 20h32 M20 8v12 M12 20v12 M28 20v12"/>' },
  { value: 'hexagon', label: 'Hexagon', drawing: '<path d="M12 6h16l8 14-8 14H12L4 20Z"/>' },
  { value: 'svg', label: 'SVG file', drawing: '<path d="M10 4h13l7 7v25H10Z M23 4v7h7 M14 27l4-6 4 4 3-3 3 5 M14 16h.1"/>' },
];

const regionIcon = (paths) => `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${paths}</svg>`;
const REGION_ICONS = {
  visible: regionIcon('<path d="M2 12s3.5-6 10-6 10 6 10 6-3.5 6-10 6S2 12 2 12Z"/><circle cx="12" cy="12" r="3"/>'),
  hidden: regionIcon('<path d="M3 3l18 18M10.6 6.1A11.7 11.7 0 0 1 12 6c6.5 0 10 6 10 6a14.6 14.6 0 0 1-3.1 3.7M6.3 6.3A15.4 15.4 0 0 0 2 12s3.5 6 10 6a11 11 0 0 0 4-.7"/><path d="M9.9 9.9a3 3 0 0 0 4.2 4.2"/>'),
  isolate: regionIcon('<path d="M8 3H5a2 2 0 0 0-2 2v3M16 3h3a2 2 0 0 1 2 2v3M21 16v3a2 2 0 0 1-2 2h-3M8 21H5a2 2 0 0 1-2-2v-3"/><rect x="8" y="8" width="8" height="8" rx="1"/>'),
  export: regionIcon('<path d="M12 3v12m-4-4 4 4 4-4M4 17v2a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-2"/>'),
};


async function readPiecePreview(piece, onBatch) {
  const file = piece.file;
  const count = piece.metadata.triangles;
  const positions = new Float32Array(count * 9);
  let offset = 0;
  await visitStlFacets(file, {
    onBatch(batch) {
      if (offset + batch.length > positions.length) throw new Error('Stored STL no longer matches its manifest.');
      positions.set(batch, offset);
      offset += batch.length;
      onBatch?.(batch.length / 9);
    },
  });
  if (offset !== positions.length || file.size !== piece.byteLength) throw new Error('Stored STL no longer matches its manifest.');
  return { positions };
}



export class ZKnifeApp extends HTMLElement {
  constructor() {
    super();
    this.attachShadow({ mode: 'open' });
    this.shadowRoot.innerHTML = `
      <style>
        :host {
          --accent: #bea0df;
          --accent-hover: #d2b9ec;
          --accent-ink: #251633;
          --accent-surface: #392b49;
          --accent-surface-hover: #473656;
          --accent-border: #806799;
          --accent-muted: #ac94c3;
          display: block;
          height: 100vh;
          height: 100dvh;
          color: #eef3f6;
          background: #11161d;
          font: 16px/1.45 system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
          -webkit-font-smoothing: antialiased;
        }
        * { box-sizing: border-box; }
        .layout {
          display: grid;
          grid-template-columns: minmax(292px, min(calc(var(--sidebar-width, 380px) + 32px), calc(100% - 360px))) minmax(0, 1fr);
          height: 100%; min-height: 0;
        }
        .viewport-area { grid-column: 2; grid-row: 1; position: relative; min-width: 0; min-height: 0; }
        zknife-viewport { width: 100%; height: 100%; }
        .cut-progress {
          position: absolute; z-index: 1; bottom: 20px; right: 20px;
          width: min(420px, calc(100% - 40px)); padding: 10px 14px;
          border: 1px solid #52616e; border-radius: 9px; background: #19212bf2;
          box-shadow: 0 6px 20px #0008; color: #eef3f6; pointer-events: none;
          font-size: 13px; line-height: 1.4; overflow-wrap: anywhere;
        }
        .cut-progress-row { display: flex; align-items: baseline; gap: 12px; min-width: 0; white-space: nowrap; }
        .cut-progress-message { flex: 1 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; }
        .cut-progress-count { flex: 0 1 auto; max-width: 55%; overflow: hidden; text-overflow: ellipsis; text-align: right; font-variant-numeric: tabular-nums; }
        .cut-progress .progress { display: block; margin-top: 8px; }
        .file-card.drag-over, .viewport-area.drag-over:has(zknife-viewport[has-model]) { outline: 2px solid #a76bd0; outline-offset: -3px; }
        .view-switch {
          grid-column: 2; grid-row: 1; z-index: 2; align-self: start; justify-self: start;
          display: inline-flex; gap: 2px; margin: 16px 0 0 20px; padding: 3px;
          border: 1px solid #3b4a57; border-radius: 9px; background: #19212b;
          box-shadow: 0 6px 20px #0006;
        }
        .view-switch button { min-height: 34px; padding: 6px 11px; border: 0; background: transparent; color: #bac9d1; font-size: 13px; }
        .view-switch button[aria-pressed="true"] { background: #7d2db7; color: #fff; }
        .view-switch button:hover:not(:disabled) { background: var(--accent-surface-hover); }
        .view-switch button[aria-pressed="true"]:hover:not(:disabled) { background: #69249a; }
        aside {
          grid-column: 1;
          grid-row: 1;
          position: relative; z-index: 1; display: flex;
          flex-direction: column;
          min-width: 0; min-height: 0; margin: 16px;
          overflow: hidden; border: 1px solid #303d4a; border-radius: 12px;
          background: #19212b; box-shadow: 0 12px 36px #000b, 0 3px 12px #0008;
        }
        .sidebar-resizer {
          grid-column: 1; grid-row: 1; z-index: 3; justify-self: end;
          position: relative; width: 14px; margin-right: 9px; cursor: col-resize;
          touch-action: none; user-select: none;
        }
        .sidebar-resizer::after {
          content: ''; position: absolute; top: 50%; left: 5px; width: 4px; height: 42px;
          transform: translateY(-50%); border-radius: 4px; background: var(--accent-border);
        }
        .sidebar-resizer:hover::after, .sidebar-resizer:focus-visible::after { background: var(--accent); }
        .sidebar-resizer:focus-visible { outline: 2px solid var(--accent); outline-offset: -2px; }
        .brand { display: flex; align-items: center; gap: 12px; padding: 23px 24px 21px; border-bottom: 1px solid #303d4a; }
        .brand-mark { display: grid; place-items: center; width: 38px; height: 38px; flex: none; }
        .brand-mark img { display: block; width: 100%; height: 100%; object-fit: contain; }
        h1 { margin: 0; font-size: 16px; font-weight: 700; letter-spacing: -.02em; line-height: 1.2; }
        .brand-caption { display: block; margin-top: 3px; color: #92a3b0; font-size: 11px; letter-spacing: .02em; }
        .local-badge { margin-left: auto; color: var(--accent); font-size: 10px; font-weight: 700; letter-spacing: .08em; text-transform: uppercase; white-space: nowrap; }
        .local-badge::before { content: ''; display: inline-block; width: 6px; height: 6px; margin-right: 6px; border-radius: 50%; background: var(--accent-muted); vertical-align: 1px; }
        .sidebar-scroll { flex: 1; min-height: 0; overflow: auto; overscroll-behavior: contain; scrollbar-color: #43515d transparent; }
        .section { padding: 22px 24px; border-bottom: 1px solid #303d4a; }
        .section-header { display: flex; align-items: baseline; gap: 10px; margin-bottom: 13px; }
        .section-header > svg { width: 20px; height: 20px; flex: none; color: #70468f; align-self: center; }
        h2 { margin: 0; color: #eef3f6; font-size: 16px; font-weight: 650; letter-spacing: -.01em; }
        p { margin: 0; color: #a5b3bd; }
        .description { margin: -4px 0 14px; font-size: 12px; line-height: 1.5; }
        .stack { display: grid; gap: 12px; }
        .row { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; }
        .grid-2 { display: grid; grid-template-columns: 1fr 1fr; gap: 10px; }
        .grid-3 { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 8px; }
        label { color: #b6c3cc; font-size: 14px; font-weight: 550; }
        label.stack { gap: 6px; }
        .spacing-heading { display: flex; justify-content: space-between; align-items: center; }
        input[type="range"] { width: 100%; margin: 0; accent-color: var(--accent); cursor: pointer; }
        button, input, select, textarea { font: inherit; }
        button, .file-picker {
          display: inline-flex;
          align-items: center;
          justify-content: center;
          gap: 7px;
          min-height: 37px;
          border: 1px solid #3b4a57;
          border-radius: 8px;
          background: #26323d;
          color: #eaf1f3;
          padding: 8px 12px;
          font-size: 12px;
          font-weight: 600;
          line-height: 1.25;
          cursor: pointer;
          transition: background .15s, border-color .15s;
        }
        button:hover:not(:disabled), .file-picker:hover { background: #30404a; border-color: var(--accent-border); }
        button:disabled { opacity: .38; cursor: not-allowed; }
        button:focus-visible, input:focus-visible, select:focus-visible, textarea:focus-visible, summary:focus-visible, .file-picker:focus-within { outline: 2px solid var(--accent); outline-offset: 2px; }
        .primary { width: 100%; min-height: 43px; border-color: var(--accent); background: var(--accent); color: var(--accent-ink); font-size: 13px; font-weight: 700; }
        .primary:hover:not(:disabled) { background: var(--accent-hover); border-color: var(--accent-hover); }
        .primary:disabled { opacity: 1; color: #9b8eaa; background: #3d3548; border-color: #3d3548; }
        .secondary { width: 100%; background: transparent; }
        .quiet { background: transparent; border-color: transparent; color: #b9c9d1; }
        .quiet:hover:not(:disabled) { background: #26323d; }
        .file-card { display: flex; align-items: center; gap: 12px; min-width: 0; padding: 12px; border: 1px solid #384752; border-radius: 10px; background: #202b35; }
        .file-icon { display: grid; place-items: center; flex: none; width: 38px; height: 38px; border-radius: 8px; background: var(--accent-surface); color: var(--accent); }
        .file-icon svg { width: 19px; height: 19px; }
        .file-copy { flex: 1; min-width: 0; }
        .file-copy strong, .file-copy span { display: block; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
        .file-copy strong { color: #edf3f4; font-size: 12px; font-weight: 650; }
        .file-copy span { margin-top: 3px; color: #99aab5; font-size: 11px; }
        .file-picker { position: relative; flex: none; min-height: 33px; padding: 6px 10px; background: #2b3944; }
        .file-picker input { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }
        input[type="number"], select, textarea {
          width: 100%; min-width: 0; border: 1px solid #3b4a57; border-radius: 8px;
          background: #141c24; color: #eef3f6; padding: 9px 10px; font-size: 13px;
        }
        input[type="number"], select { min-height: 39px; }
        select {
          appearance: none; padding-right: 28px;
          background-image: linear-gradient(45deg, transparent 50%, #a5b3bd 50%), linear-gradient(135deg, #a5b3bd 50%, transparent 50%);
          background-position: calc(100% - 16px) center, calc(100% - 11px) center;
          background-size: 5px 5px; background-repeat: no-repeat;
        }
        textarea { min-height: 132px; resize: vertical; font: 11px/1.55 ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; }
        textarea::placeholder { color: #778b99; }
        .hint { color: #98aab5; font-size: 11px; line-height: 1.5; }
        .clearance-hint { margin-top: 8px; }
        .input-note { display: flex; justify-content: space-between; gap: 8px; color: #aebec7; font-size: 13px; }
        .pieces-count { margin-left: auto; }
        .input-note strong { color: #c3d0d5; font-weight: 600; }
        details { border-top: 1px solid #303d4a; }
        details:first-of-type { border-top: 0; }
        summary { position: relative; display: flex; align-items: center; gap: 9px; min-height: 45px; color: #c2cfd4; font-size: 12px; font-weight: 650; cursor: pointer; list-style: none; }
        summary::-webkit-details-marker { display: none; }
        summary::after { content: '+'; margin-left: auto; color: #90a5b0; font-size: 17px; font-weight: 400; }
        details[open] > summary::after { content: '−'; }
        .details-body { display: grid; gap: 12px; padding: 0 0 16px; }
        .shape-field { display: grid; gap: 6px; }
        .settings-section { border-top: 1px solid #d9d1df; padding-top: 16px; }
        .shape-label { color: #b6c3cc; font-size: 12px; font-weight: 550; }
        .shape-icon { display: grid; place-items: center; color: currentColor; }
        .shape-icon svg { width: 28px; height: 28px; }
        .shape-choices { display: grid; grid-template-columns: repeat(5, minmax(0, 1fr)); gap: 6px; }
        .shape-choices button { position: relative; min-width: 0; min-height: 45px; padding: 6px; }
        .shape-choices button[aria-pressed="true"] { border-color: var(--accent); background: var(--accent-surface); color: var(--accent); box-shadow: inset 0 0 0 1px var(--accent); }
        .shape-choices button::after { content: attr(data-label); display: none; position: absolute; z-index: 5; top: calc(100% + 4px); left: 50%; transform: translateX(-50%); padding: 5px 8px; border-radius: 5px; background: #302836; color: #fff; font-size: 12px; white-space: nowrap; pointer-events: none; }
        .shape-choices button:hover::after, .shape-choices button:focus-visible::after { display: block; }
        .shape-choices button[data-shape="svg"] { grid-column: span 2; border-style: dashed; }
        .rotation-control { display: grid; grid-template-columns: minmax(0, 1fr) 86px; gap: 10px; align-items: center; }
        .advanced-section { padding-top: 4px; padding-bottom: 4px; }
        .advanced-group { display: grid; gap: 10px; padding-top: 14px; border-top: 1px solid #303d4a; }
        .advanced-group h3 { margin: 0; color: #c2cfd4; font-size: 12px; font-weight: 650; }
        .badge { color: #f1ce82; font-size: 11px; }
        .pieces { display: grid; gap: 6px; margin: 0; padding: 0; list-style: none; min-height: 0; overflow-y: auto; overscroll-behavior: contain; scrollbar-color: var(--accent-border) transparent; }
        .pieces li { display: flex; align-items: center; gap: 4px; min-width: 0; padding: 4px; border: 1px solid transparent; border-radius: 8px; background: #f0ebf3; }
        .pieces li.selected { border-color: #9872b7; background: #eadff4; }
        .pieces li.hidden-piece .piece-select { color: #716579; text-decoration: line-through; }
        .pieces button { min-height: 34px; padding: 6px 8px; font-size: 13px; }
        .pieces .piece-action { flex: none; width: 34px; padding: 6px; }
        .pieces .piece-action svg { width: 18px; height: 18px; }
        .pieces .piece-select { flex: 1; min-width: 0; justify-content: flex-start; border: 0; background: transparent; text-align: left; }
        .pieces .piece-select span { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
        .results-actions button { flex: 1 1 auto; }
        .results-panel {
          grid-column: 2; grid-row: 1; z-index: 1; align-self: start; justify-self: end;
          width: min(320px, calc(100% - 24px)); max-height: min(520px, calc(100% - 100px));
          margin: 16px 16px 0; padding: 14px; display: flex; flex-direction: column; gap: 10px;
          min-height: 0; border: 1px solid #d9d1df; border-radius: 12px;
          color: #292431; color-scheme: light; background: #f8f6fa; box-shadow: 0 12px 36px #0008;
        }
        .results-panel .section-header { margin: 0; }
        .results-panel h2 { color: #2b2531; }
        .results-panel label { color: #443c4c; }
        .results-panel .input-note, .results-panel .hint { color: #625969; }
        .results-panel input[type="range"] { accent-color: #8a5eb2; }
        .color-regions { display: flex; align-items: center; justify-content: space-between; gap: 10px; font-size: 13px; cursor: pointer; }
        .color-regions input { appearance: none; flex: none; width: 36px; height: 20px; margin: 0; border: 1px solid #a99bb2; border-radius: 999px; background: #d9d1df; cursor: pointer; }
        .color-regions input::before { content: ''; display: block; width: 14px; height: 14px; margin: 2px; border-radius: 50%; background: #fff; transition: transform 150ms; }
        .color-regions input:checked { border-color: #8a5eb2; background: #8a5eb2; }
        .color-regions input:checked::before { transform: translateX(16px); }
        .color-regions input:focus-visible { outline: 2px solid #704493; outline-offset: 2px; }
        .color-regions input:disabled { opacity: .5; cursor: not-allowed; }
        .results-panel button { border-color: #cfc5d6; background: #fff; color: #302836; }
        .results-panel button:hover:not(:disabled) { background: #f0e8f7; border-color: #9470b2; }
        .results-panel button:disabled { opacity: 1; border-color: #ddd4e4; background: #e9e3ed; color: #716579; }
        .results-panel .primary:not(:disabled) { border-color: #7d2db7; background: #7d2db7; color: #fff; }
        .results-panel .primary:hover:not(:disabled) { border-color: #69249a; background: #69249a; }
        .results-panel .pieces .piece-select { border-color: transparent; background: transparent; }
        .results-panel button[aria-pressed="true"]:not(.piece-select) { border-color: #9872b7; background: #eadff4; color: #382446; }
        .results-panel .primary { min-height: 36px; }
        .results-panel .results-actions { display: flex; gap: 6px; }
        .results-panel .results-actions button { min-width: 0; min-height: 36px; padding: 6px; font-size: 13px; }
        .results-panel #exportAll, .results-panel #exportSelected { flex: 1 1 0; }
        .results-panel .collapse-results { min-height: 28px; width: 28px; padding: 0; border: 0; background: transparent; font-size: 20px; line-height: 1; }
        .results-panel:has(.collapse-results[aria-expanded="false"]) > :not(.section-header) { display: none; }
        .action-bar { padding: 15px 24px 20px; border-top: 1px solid #364450; background: #1c2730; }
        .status { max-height: 100px; overflow: auto; margin-top: 10px; color: #acbbc4; font-size: 11px; line-height: 1.5; white-space: pre-wrap; overflow-wrap: anywhere; }
        .status-panel { position: absolute; z-index: 2; left: 20px; bottom: 20px; display: flex; align-items: flex-start; gap: 8px; width: min(360px, calc(100% - 40px)); padding: 10px 12px; border: 1px solid #52616e; border-radius: 9px; background: #19212bf2; box-shadow: 0 6px 20px #0008; }
        .status-panel .status { flex: 1; min-width: 0; margin: 0; font-size: 13px; color: #eef3f6; }
        .status-panel .status.warning { color: #f1ce82; }
        .status-panel .status.error { color: #ffb1a9; }
        .status-panel button { flex: none; min-height: 24px; width: 24px; padding: 0; border: 0; background: transparent; color: #eef3f6; font-size: 20px; }
        .status-icon { flex: none; width: 20px; height: 20px; color: #f1ce82; }
        .status-panel[data-kind="error"] .status-icon { color: #ffb1a9; }
        .status-panel[data-kind="error"] .warning-icon, .status-panel:not([data-kind="error"]) .error-icon { display: none; }
        .status.error { color: #ffb1a9; }
        .status.ok { color: var(--accent); }
        .status.warning { color: #f1ce82; }
        .progress { width: 100%; height: 6px; margin-top: 12px; accent-color: var(--accent); }
        /* The setup sidebar uses a light surface; the 3D workspace stays dark. */
        aside { container: sidebar / inline-size; color: #292431; background: #f8f6fa; border-color: #d9d1df; color-scheme: light; }
        aside .brand, aside .section, aside details { border-color: #ddd6e3; }
        aside .brand { padding: 20px; }
        aside .section { padding: 18px 20px; }
        aside .advanced-section { padding-top: 4px; padding-bottom: 4px; }
        aside h1 { color: #28222f; font-size: 20px; }
        aside .brand-caption { color: #5d5663; font-size: 13px; }
        aside h2 { color: #2b2531; font-size: 17px; }
        aside p, aside .hint { color: #575160; font-size: 14px; }
        aside label, aside .shape-label { color: #443c4c; font-size: 14px; }
        aside button, aside .file-picker {
          min-height: 40px; border-color: #cfc5d6; background: #fff;
          color: #302836; font-size: 14px;
        }
        aside button:hover:not(:disabled), aside .file-picker:hover { background: #f0e8f7; border-color: #9470b2; }
        aside .primary:not(:disabled) { min-height: 46px; border-color: #7d2db7; background: #7d2db7; color: #fff; font-size: 16px; }
        aside .primary:hover:not(:disabled) { border-color: #69249a; background: #69249a; }
        aside .primary:disabled { opacity: 1; border-color: #ddd4e4; background: #e9e3ed; color: #716579; }
        aside .quiet { border-color: transparent; background: transparent; color: #674288; }
        aside .quiet:hover:not(:disabled) { background: #eee5f5; }
        aside .file-card { gap: 8px; padding: 10px; background: #fff; border-color: #ddd6e3; }
        aside .file-icon { background: #eee4f6; color: #76509a; }
        aside .file-copy strong { color: #302837; font-size: 14px; }
        aside .file-copy span { margin-top: 3px; color: #625969; font-size: 13px; line-height: 1.3; white-space: normal; }
        aside .file-picker { min-height: 38px; background: #f5effa; color: #4a315d; }
        aside input[type="number"], aside select, aside textarea {
          min-height: 42px; border-color: #cfc5d6; background: #fff; color: #292431; font-size: 16px;
        }
        aside input[type="number"]:disabled { background: #eeeaf0; color: #817788; }
        aside input::placeholder, aside textarea::placeholder { color: #766d7d; }
        aside summary { color: #3f3747; font-size: 15px; }
        aside summary::after { color: #725d80; }
        aside .shape-choices button { background: #fff; color: #55455f; }
        aside .shape-choices button[aria-pressed="true"] { border-color: #9872b7; background: #eadff4; color: #70468f; box-shadow: inset 0 0 0 1px #9872b7; }
        aside .advanced-group { border-color: #ddd6e3; }
        aside .advanced-group h3 { color: #443b4b; font-size: 14px; }
        aside .sidebar-scroll { scrollbar-color: #ac98b8 transparent; }
        aside .action-bar { background: #f0ebf3; border-color: #d9d1df; }
        aside .status { color: #5d5363; font-size: 13px; }
        aside .status.ok { color: #674188; }
        aside .status.error { color: #a62f37; }
        aside .status.warning { color: #805600; }
        aside .progress { accent-color: #8a5eb2; }
        @container sidebar (max-width: 330px) {
          .file-card { display: grid; grid-template-columns: 38px minmax(0, 1fr); }
          .file-picker { grid-column: 1 / -1; }
        }
        [hidden] { display: none !important; }
        @media (max-width: 760px) {
          :host { height: auto; min-height: 100dvh; }
          .layout { display: flex; flex-direction: column; min-height: 100dvh; }
          .sidebar-resizer { display: none; }
          .viewport-area { height: 50vh; min-height: 360px; }
          .cut-progress { right: 12px; bottom: 12px; width: min(420px, calc(100% - 24px)); }
          .status-panel { left: 12px; bottom: 76px; width: min(360px, calc(100% - 24px)); }
          .results-panel { position: static; align-self: center; width: calc(100% - 24px); max-height: 320px; margin: 12px; padding: 10px; gap: 7px; }
          .view-switch { position: absolute; top: 16px; left: 16px; margin: 0; }
          .layout { position: relative; }
          .results-panel .primary { min-height: 32px; }
          aside { min-height: auto; margin: 12px; overflow: visible; border: 1px solid #d9d1df; }
          aside .action-bar { border-radius: 0 0 11px 11px; }
          .sidebar-scroll { overflow: visible; }
          .action-bar { position: sticky; bottom: 0; z-index: 2; }
        }
        @media (prefers-reduced-motion: reduce) { button, .file-picker { transition: none; } }
      </style>
      <div class="layout">
        <div class="viewport-area">
          <zknife-viewport></zknife-viewport>
          <div id="cutProgress" class="cut-progress" hidden>
            <div class="cut-progress-row" aria-hidden="true"><span id="cutProgressMessage" class="cut-progress-message"></span><span id="cutProgressCount" class="cut-progress-count"></span></div>
            <progress id="cutProgressBar" class="progress" aria-label="Cutting progress"></progress>
          </div>
          <div id="statusPanel" class="status-panel" hidden>
            <svg class="status-icon warning-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 3 2 21h20L12 3ZM12 9v5m0 3h.01"/></svg>
            <svg class="status-icon error-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="m9 9 6 6m0-6-6 6"/></svg>
            <div id="status" class="status" role="status" aria-live="polite"></div>
            <button id="dismissStatus" type="button" aria-label="Dismiss message">×</button>
          </div>
        </div>
        <div class="sidebar-resizer" role="separator" tabindex="0" title="Drag to resize sidebar" aria-label="Resize sidebar" aria-orientation="vertical" aria-controls="sidebar" aria-valuemin="260" aria-valuemax="640" aria-valuenow="380"></div>
        <div class="view-switch" role="group" aria-label="Workspace view" hidden>
          <button id="viewSource" type="button" aria-pressed="true" disabled>Source</button>
          <button id="viewRegions" type="button" aria-pressed="false" disabled>Cut regions</button>
        </div>
        <section id="piecesSection" class="results-panel" aria-labelledby="piecesTitle" hidden>
          <div class="section-header"><h2 id="piecesTitle">Cut regions</h2><span id="piecesCount" class="input-note pieces-count"></span><button id="toggleResults" class="collapse-results" type="button" aria-label="Collapse cut regions" aria-expanded="true" aria-controls="resultsActions regionSpacingControl colorRegionsControl pieces">−</button></div>
          <div id="resultsActions" class="results-actions">
            <button id="exportAll" class="primary" disabled>Download all</button>
            <button id="exportSelected" disabled>Export selected</button>
          </div>
          <label id="regionSpacingControl" class="stack" for="regionSpacing"><span class="spacing-heading"><span>Region spacing</span><output id="regionSpacingValue" for="regionSpacing">0%</output></span>
            <input id="regionSpacing" type="range" min="0" max="100" step="1" value="0" disabled />
          </label>
          <label id="colorRegionsControl" class="color-regions" for="colorRegions"><span>Color regions</span><input id="colorRegions" type="checkbox" role="switch" disabled /></label>
          <ul id="pieces" class="pieces" aria-label="Cut regions"></ul>
        </section>
        <aside id="sidebar" aria-label="Cut setup">
          <header class="brand">
            <span class="brand-mark" aria-hidden="true"><img src="/z-knife.svg" alt="" /></span>
            <div><h1>ZKnife</h1><span class="brand-caption">Cut your model</span></div>
          </header>
          <div class="sidebar-scroll">
            <section class="section" aria-labelledby="modelTitle">
              <div class="section-header">${regionIcon('<path d="m12 3 8 4.5v9L12 21l-8-4.5v-9L12 3Z M4 7.5l8 4.5 8-4.5M12 12v9"/>')}<h2 id="modelTitle">Model</h2></div>
              <div class="stack">
                <div class="file-card">
                  <span class="file-icon" aria-hidden="true"><svg viewBox="0 0 24 24" fill="none"><path d="m12 3 7.5 4.2v9.6L12 21l-7.5-4.2V7.2L12 3Z" stroke="currentColor" stroke-width="1.5"/><path d="m4.5 7.2 7.5 4.3 7.5-4.3M12 11.5V21" stroke="currentColor" stroke-width="1.5"/></svg></span>
                  <span class="file-copy"><strong id="modelFileName">No model selected</strong><span id="modelFileHint">STL or OBJ file · units in mm</span></span>
                  <label class="file-picker"><span id="modelPickerText">Choose model</span><input id="stl" type="file" accept=".stl,.obj,model/stl,model/obj" aria-label="Choose STL or OBJ file" /></label>
                </div>
                <div id="modelSizeControls" class="stack" hidden>
                  <div class="grid-2">
                    <label class="stack">Width · X (mm)<input id="modelWidth" type="number" min="0" step="any" disabled /></label>
                    <label class="stack">Height · Y (mm)<input id="modelHeight" type="number" min="0" step="any" disabled /></label>
                  </div>
                  <label class="color-regions"><span>Lock aspect ratio</span><input id="modelAspectLock" type="checkbox" role="switch" checked disabled /></label>
                </div>
              </div>
            </section>

            <section id="patternSection" class="section" aria-labelledby="patternTitle" hidden>
              <div class="section-header">${regionIcon('<path d="m12 3 9 5-9 5-9-5 9-5ZM3 12l9 5 9-5M3 16l9 5 9-5"/>')}<h2 id="patternTitle">Pattern</h2></div>
              <div class="stack">
                <div class="shape-field">
                  <span id="shapeLabel" class="shape-label">Shape</span>
                  <div id="patternShape" class="shape-choices" role="group" aria-labelledby="shapeLabel">
                    ${PATTERN_SHAPES.map((shape) => `<button type="button" data-shape="${shape.value}" data-label="${shape.label}" aria-label="${shape.label}" aria-pressed="${shape.value === 'square'}"><span class="shape-icon" aria-hidden="true"><svg viewBox="0 0 40 40" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round" stroke-linecap="round">${shape.drawing}</svg></span>${shape.value === 'svg' ? '<span>SVG</span>' : ''}</button>`).join('')}
                  </div>
                </div>
                <div id="svgOptions" class="stack" hidden>
                  <input id="svg" type="file" accept=".svg,image/svg+xml" aria-label="Choose SVG file" hidden />
                  <p id="svgFileName" class="hint">No SVG selected</p>
                </div>
                <details id="advancedSection" hidden>
                  <summary>Pattern options</summary>
                  <div class="details-body" aria-label="Pattern position">
                    <div id="generatedOptions" class="shape-field">
                      <label for="patternRotation" class="shape-label">Rotation (degrees)</label>
                      <div class="rotation-control">
                        <input id="patternRotationRange" type="range" min="0" max="360" step="1" value="0" aria-label="Pattern rotation" />
                        <input id="patternRotation" type="number" step="any" value="0" />
                      </div>
                    </div>
                    <div class="grid-2">
                      <label class="stack">X offset<input id="svgOffsetX" type="number" step="1" value="0" /></label>
                      <label class="stack">Y offset<input id="svgOffsetY" type="number" step="1" value="0" /></label>
                    </div>
                  </div>
                </details>
              </div>
            </section>
            <section id="printBedSection" class="section" aria-labelledby="slicingSettingsTitle" hidden>
              <div class="section-header">${regionIcon('<path d="M4 20V4h16v16M3 20h18M8 17h8M9 4v5h6V4M10 9l2 3 2-3"/>')}<h2 id="slicingSettingsTitle">Print bed</h2></div>
              <div class="stack">
                  <div id="bedFitOptions" class="stack">
                    <label class="color-regions"><span>Fit segments to bed size</span><input id="fitToBed" type="checkbox" role="switch" checked /></label>
                    <div id="bedDimensions" class="grid-2">
                      <label class="stack">Bed width · X (mm)<input id="bedWidth" type="number" min="0" step="any" value="180" /></label>
                      <label class="stack">Bed depth · Y (mm)<input id="bedDepth" type="number" min="0" step="any" value="180" /></label>
                    </div>
                  </div>
                  <div id="scaleControl" class="shape-field" hidden>
                    <label for="svgScale" class="shape-label">Scale</label>
                    <div class="rotation-control">
                      <input id="svgScaleRange" type="range" min="0.1" max="2" step="0.01" value="1" aria-label="Scale" />
                      <input id="svgScale" type="number" step="any" min="0.01" value="1" />
                    </div>
                  </div>
              </div>
            </section>
            <section id="cutSettingsSection" class="section" aria-labelledby="cutSettingsTitle" hidden>
              <div class="section-header">${regionIcon('<circle cx="6" cy="6" r="3"/><circle cx="6" cy="18" r="3"/><path d="m8.2 8.2 11.3 11.3M8.2 15.8 19.5 4.5"/>')}<h2 id="cutSettingsTitle">Cut settings</h2></div>
              <div class="stack">
                  <div class="shape-field">
                    <label for="clearance" class="shape-label">Cut width (mm) <span title="Material removed along the cut. Use 0 to keep all material." aria-label="Material removed along the cut. Use 0 to keep all material.">ⓘ</span></label>
                    <div class="rotation-control">
                      <input id="clearanceRange" type="range" min="0" max="5" step="0.05" value="0.1" aria-label="Cut width" />
                      <input id="clearance" type="number" step="0.05" min="0" value="0.1" />
                    </div>
                  </div>
              </div>
            </section>
          </div>
          <footer class="action-bar">
            <button id="cut" class="primary" disabled hidden>Cut model</button>
            <progress id="progress" class="progress" aria-label="Current work progress" hidden></progress>
          </footer>
        </aside>
      </div>
    `;

    this.geometryClient = new GeometryClient();
    this.workspaceSession = null;
    this.workspaceSessionPromise = null;
    this.resultOperationId = null;
    this.previewGeneration = 0;
    this.pendingPreview = null;
    this.spacingAnimationFrame = null;
    this.handlePageHide = () => this.closeWorkspace();
    this.handleSidebarPointerDown = this.handleSidebarPointerDown.bind(this);
    this.handleSidebarPointerMove = this.handleSidebarPointerMove.bind(this);
    this.handleSidebarPointerUp = this.handleSidebarPointerUp.bind(this);
    this.handleSidebarKeyDown = this.handleSidebarKeyDown.bind(this);
    this.inputRevision = 0;
    this.modelId = 'model-0';
    this.modelSequence = 0;
    this.preparedCut = null;
    this.pendingPreparation = null;
    this.activeRequest = null;
    this.preparationFrame = null;
    this.state = {
      resultSourceName: null,
      sourceFile: null,
      sourceChunks: [],
      sourceName: 'model',
      bounds: null,
      sourceBounds: null,
      modelTransform: null,
      modelSizeDirty: false,
      modelAspectRatio: null,
      patternShape: 'square',
      svgText: '',
      isPreparing: false,
      pieces: [],
      pieceMetadata: [],
      pieceVisible: [],
      isolation: null,
      selectedPieceIndex: null,
      regionSpacing: 0,
      showingSource: true,
      cutResult: null,
      sourceMetadata: null,
      svgTransform: { offsetX: 0, offsetY: 0, scale: 1 },
      clearance: 0.1,
      cutExportable: false,
      isCutting: false,
    };
  }

  connectedCallback() {
    window.addEventListener('pagehide', this.handlePageHide);
    this.viewport = this.shadowRoot.querySelector('zknife-viewport');
    this.handleChooseModel ??= () => this.shadowRoot.querySelector('#stl').click();
    this.viewport.removeEventListener('choosemodel', this.handleChooseModel);
    this.viewport.addEventListener('choosemodel', this.handleChooseModel);
    this.layout = this.shadowRoot.querySelector('.layout');
    this.sidebar = this.shadowRoot.querySelector('#sidebar');
    this.sidebarResizer = this.shadowRoot.querySelector('.sidebar-resizer');
    try {
      const savedWidth = localStorage.getItem(SIDEBAR_WIDTH_KEY);
      const width = Number(savedWidth);
      if (savedWidth !== null && Number.isFinite(width) && width >= MIN_SIDEBAR_WIDTH && width <= MAX_SIDEBAR_WIDTH) {
        this.layout.style.setProperty('--sidebar-width', `${width}px`);
      }
    } catch {
      // Storage may be unavailable in private or restricted browsing contexts.
    }
    this.sidebarResizer.addEventListener('pointerdown', this.handleSidebarPointerDown);
    this.sidebarResizer.addEventListener('pointermove', this.handleSidebarPointerMove);
    this.sidebarResizer.addEventListener('pointerup', this.handleSidebarPointerUp);
    this.sidebarResizer.addEventListener('pointercancel', this.handleSidebarPointerUp);
    this.sidebarResizer.addEventListener('lostpointercapture', this.handleSidebarPointerUp);
    this.sidebarResizer.addEventListener('keydown', this.handleSidebarKeyDown);
    this.sidebarResizeObserver = new ResizeObserver(() => this.updateSidebarSeparator());
    this.sidebarResizeObserver.observe(this.layout);
    this.sidebarResizeObserver.observe(this.sidebar);
    this.status = this.shadowRoot.querySelector('#status');
    this.statusPanel = this.shadowRoot.querySelector('#statusPanel');
    this.shadowRoot.querySelector('#dismissStatus').addEventListener('click', () => { this.statusPanel.hidden = true; });
    this.shadowRoot.querySelector('#toggleResults').addEventListener('click', (event) => {
      const button = event.currentTarget;
      const expanded = button.getAttribute('aria-expanded') !== 'true';
      button.setAttribute('aria-expanded', String(expanded));
      button.setAttribute('aria-label', expanded ? 'Collapse cut regions' : 'Expand cut regions');
      button.textContent = expanded ? '−' : '+';
    });
    this.pieceList = this.shadowRoot.querySelector('#pieces');
    this.handlePieceListClick = this.handlePieceListClick ?? ((event) => {
      const button = event.target.closest('button');
      if (!button || !this.pieceList.contains(button) || button.disabled) return;
      if ('pieceSelect' in button.dataset) {
        const index = Number(button.dataset.pieceSelect);
        this.selectPiece(this.state.selectedPieceIndex === index ? null : index);
      } else if ('pieceToggle' in button.dataset) {
        event.stopPropagation();
        this.togglePieceVisibility(Number(button.dataset.pieceToggle));
      } else if ('pieceIsolate' in button.dataset) {
        this.isolatePiece(Number(button.dataset.pieceIsolate));
      } else if ('piece' in button.dataset) {
        event.stopPropagation();
        this.exportPiece(Number(button.dataset.piece));
      }
    });
    this.pieceList.addEventListener('click', this.handlePieceListClick);
    this.piecesSection = this.shadowRoot.querySelector('#piecesSection');
    this.resultsResizeObserver = new ResizeObserver(() => {
      const panel = this.piecesSection.getBoundingClientRect();
      const viewport = this.viewport.getBoundingClientRect();
      const overlaps = panel.width && panel.top < viewport.bottom && panel.bottom > viewport.top;
      this.viewport.setInspectionInsetRight(overlaps ? Math.max(0, viewport.right - panel.left) : 0);
    });
    this.resultsResizeObserver.observe(this.piecesSection);
    this.piecesCount = this.shadowRoot.querySelector('#piecesCount');
    this.modelFileName = this.shadowRoot.querySelector('#modelFileName');
    this.modelFileHint = this.shadowRoot.querySelector('#modelFileHint');
    this.modelSizeControls = this.shadowRoot.querySelector('#modelSizeControls');
    this.modelWidthInput = this.shadowRoot.querySelector('#modelWidth');
    this.modelHeightInput = this.shadowRoot.querySelector('#modelHeight');
    this.modelAspectLock = this.shadowRoot.querySelector('#modelAspectLock');
    for (const input of [this.modelWidthInput, this.modelHeightInput]) {
      input.addEventListener('input', () => this.editModelSize(input));
      input.addEventListener('change', () => this.applyModelSize());
      input.addEventListener('blur', () => this.applyModelSize());
    }
    this.modelAspectLock.addEventListener('change', () => {
      const width = Number(this.modelWidthInput.value), height = Number(this.modelHeightInput.value);
      if (this.modelAspectLock.checked && this.modelWidthInput.value.trim() && this.modelHeightInput.value.trim()
        && Number.isFinite(width) && Number.isFinite(height) && width > 0 && height > 0) {
        this.state.modelAspectRatio = width / height;
      }
    });
    this.progress = this.shadowRoot.querySelector('#progress');
    this.cutProgress = this.shadowRoot.querySelector('#cutProgress');
    this.cutProgressMessage = this.shadowRoot.querySelector('#cutProgressMessage');
    this.cutProgressCount = this.shadowRoot.querySelector('#cutProgressCount');
    this.cutProgressBar = this.shadowRoot.querySelector('#cutProgressBar');
    this.generatedOptions = this.shadowRoot.querySelector('#generatedOptions');
    this.svgOptions = this.shadowRoot.querySelector('#svgOptions');
    this.svgFileName = this.shadowRoot.querySelector('#svgFileName');
    this.svgOffsetXInput = this.shadowRoot.querySelector('#svgOffsetX');
    this.svgOffsetYInput = this.shadowRoot.querySelector('#svgOffsetY');
    this.svgScaleInput = this.shadowRoot.querySelector('#svgScale');
    this.svgScaleRange = this.shadowRoot.querySelector('#svgScaleRange');
    this.svgScaleRange.disabled = true;
    this.svgScaleRange.addEventListener('input', () => {
      this.svgScaleInput.value = this.svgScaleRange.value;
      this.applySvgTransformFromControls({ dragging: true });
    });
    this.svgScaleRange.addEventListener('change', () => this.applySvgTransformFromControls());
    this.fitToBedInput = this.shadowRoot.querySelector('#fitToBed');
    this.svgScaleInput.disabled = true;
    this.viewport.allowPatternScale = false;
    this.fitToBedInput.addEventListener('change', () => {
      const fit = this.fitToBedInput.checked;
      this.shadowRoot.querySelector('#bedDimensions').hidden = !fit;
      this.shadowRoot.querySelector('#scaleControl').hidden = fit;
      this.svgScaleInput.disabled = fit;
      this.svgScaleRange.disabled = fit;
      this.viewport.allowPatternScale = !fit;
      this.applySvgTransform({ ...this.state.svgTransform, scale: fit ? 1 : this.state.svgTransform.scale });
    });
    this.clearanceInput = this.shadowRoot.querySelector('#clearance');
    this.clearanceRange = this.shadowRoot.querySelector('#clearanceRange');
    this.patternShapePicker = this.shadowRoot.querySelector('#patternShape');
    this.svgInput = this.shadowRoot.querySelector('#svg');
    this.bedWidthInput = this.shadowRoot.querySelector('#bedWidth');
    this.bedDepthInput = this.shadowRoot.querySelector('#bedDepth');
    for (const input of [this.bedWidthInput, this.bedDepthInput]) {
      const storageKey = `zknife.${input.id}`;
      try {
        const saved = localStorage.getItem(storageKey);
        if (saved !== null) input.value = saved;
      } catch {
        // Storage may be unavailable in private or restricted browsing contexts.
      }
      input.addEventListener('input', () => {
        try {
          localStorage.setItem(storageKey, input.value);
        } catch {
          // Keep editing functional even when browser storage is unavailable.
        }
        this.invalidateInputs();
        this.setStatus('Finish editing the bed dimensions.');
      });
      input.addEventListener('change', () => this.generatePattern());
    }
    this.patternShapePicker.addEventListener('click', (event) => {
      const button = event.target.closest('button[data-shape]');
      if (!button) return;
      const shape = PATTERN_SHAPES.find((item) => item.value === button.dataset.shape);
      if (shape.value !== this.state.patternShape) {
        this.state.patternShape = shape.value;
        for (const choice of this.patternShapePicker.querySelectorAll('button[data-shape]')) {
          choice.setAttribute('aria-pressed', String(choice.dataset.shape === shape.value));
        }
        this.changePattern();
      }
      if (shape.value === 'svg') this.svgInput.click();
    });
    this.patternRotationInput = this.shadowRoot.querySelector('#patternRotation');
    this.patternRotationRange = this.shadowRoot.querySelector('#patternRotationRange');
    const syncRotation = () => {
      const value = Number(this.patternRotationInput.value);
      if (!this.patternRotationInput.value.trim() || !Number.isFinite(value)) return;
      const angle = ((value % 360) + 360) % 360;
      this.patternRotationRange.value = String(angle);
    };
    this.patternRotationRange.addEventListener('input', () => {
      this.patternRotationInput.value = this.patternRotationRange.value;
      this.applySvgTransform(this.state.svgTransform, { dragging: true });
    });
    this.patternRotationRange.addEventListener('change', () => this.applySvgTransform(this.state.svgTransform));
    this.patternRotationInput.addEventListener('input', () => {
      syncRotation();
      this.invalidateInputs();
      this.setStatus('Finish editing the pattern rotation.');
    });
    this.patternRotationInput.addEventListener('change', () => this.generatePattern());
    this.viewport.addEventListener('patternrotationchange', (event) => {
      this.patternRotationInput.value = String(event.detail.rotation);
      syncRotation();
      this.applySvgTransform(event.detail.transform, { dragging: event.detail.dragging });
    });
    this.cutButton = this.shadowRoot.querySelector('#cut');
    this.patternSection = this.shadowRoot.querySelector('#patternSection');
    this.advancedSection = this.shadowRoot.querySelector('#advancedSection');
    this.viewSourceButton = this.shadowRoot.querySelector('#viewSource');
    this.viewRegionsButton = this.shadowRoot.querySelector('#viewRegions');
    this.exportAllButton = this.shadowRoot.querySelector('#exportAll');
    this.exportSelectedButton = this.shadowRoot.querySelector('#exportSelected');
    this.regionSpacingInput = this.shadowRoot.querySelector('#regionSpacing');
    this.colorRegionsInput = this.shadowRoot.querySelector('#colorRegions');
    this.regionSpacingValue = this.shadowRoot.querySelector('#regionSpacingValue');
    this.shadowRoot.querySelector('#stl').addEventListener('change', (event) => {
      const file = event.target.files?.[0];
      event.target.value = '';
      this.loadModelFile(file);
    });
    for (const target of [this.shadowRoot.querySelector('.file-card'), this.shadowRoot.querySelector('.viewport-area')]) {
      target.addEventListener('dragover', (event) => {
        if (!event.dataTransfer.types.includes('Files')) return;
        event.preventDefault();
        event.dataTransfer.dropEffect = 'copy';
        target.classList.add('drag-over');
        if (target === this.viewport.parentElement) this.viewport.setAttribute('drag-over', '');
      });
      target.addEventListener('dragleave', (event) => {
        if (!target.contains(event.relatedTarget)) {
          target.classList.remove('drag-over');
          if (target === this.viewport.parentElement) this.viewport.removeAttribute('drag-over');
        }
      });
      target.addEventListener('drop', (event) => {
        event.preventDefault();
        target.classList.remove('drag-over');
        if (target === this.viewport.parentElement) this.viewport.removeAttribute('drag-over');
        const files = event.dataTransfer.files;
        if (files.length !== 1 || !/\.(stl|obj)$/i.test(files[0].name)) {
          this.setStatus('Drop one STL or OBJ model file.', 'error');
          return;
        }
        this.loadModelFile(files[0]);
      });
    }
    this.svgInput.addEventListener('change', (event) => this.loadSvgFile(event.target.files?.[0]));
    for (const input of [this.svgOffsetXInput, this.svgOffsetYInput, this.svgScaleInput]) {
      input.addEventListener('change', () => this.applySvgTransformFromControls());
    }
    this.clearanceRange.addEventListener('input', () => {
      this.clearanceInput.value = this.clearanceRange.value;
      this.applyClearance();
    });
    this.clearanceInput.addEventListener('input', () => {
      const value = Number(this.clearanceInput.value);
      if (this.clearanceInput.value.trim() && Number.isFinite(value)) this.clearanceRange.value = String(Math.max(0, Math.min(5, value)));
      this.applyClearance();
    });
    this.cutButton.addEventListener('click', () => this.cut());
    this.viewSourceButton.addEventListener('click', () => {
      if (!this.state.showingSource) this.showSourceMesh();
    });
    this.viewRegionsButton.addEventListener('click', () => {
      if (!this.state.showingSource) return;
      if (this.canPreviewPieces()) this.showPiecesView();
      else if (this.state.cutResult) {
        this.state.showingSource = false;
        this.viewport.clearAll();
        this.viewport.setEmptyMessage('No material remains', 'The cut removed the entire model.');
        this.updateActions();
      }
    });
    this.exportAllButton.addEventListener('click', () => this.exportAllPieces());
    this.exportSelectedButton.addEventListener('click', () => this.exportSelectedPiece());
    this.regionSpacingInput.addEventListener('input', () => {
      this.cancelSpacingAnimation();
      this.setRegionSpacing(Number(this.regionSpacingInput.value));
      if (this.state.showingSource) this.showPiecesView();
    });
    this.colorRegionsInput.addEventListener('change', () => {
      this.viewport.setPieceColors(this.colorRegionsInput.checked);
    });
    this.viewport.addEventListener('svgtransformchange', (event) => this.applySvgTransform(event.detail.transform, { dragging: event.detail.dragging }));
    this.viewport.addEventListener('pieceselect', (event) => this.selectPiece(event.detail.index));
    this.syncSvgTransformControls();
  }

  disconnectedCallback() {
    this.pieceList?.removeEventListener('click', this.handlePieceListClick);
    window.removeEventListener('pagehide', this.handlePageHide);
    this.resultsResizeObserver?.disconnect();
    this.sidebarResizeObserver?.disconnect();
    this.sidebarResizer?.removeEventListener('pointerdown', this.handleSidebarPointerDown);
    this.sidebarResizer?.removeEventListener('pointermove', this.handleSidebarPointerMove);
    this.sidebarResizer?.removeEventListener('pointerup', this.handleSidebarPointerUp);
    this.sidebarResizer?.removeEventListener('pointercancel', this.handleSidebarPointerUp);
    this.sidebarResizer?.removeEventListener('lostpointercapture', this.handleSidebarPointerUp);
    this.sidebarResizer?.removeEventListener('keydown', this.handleSidebarKeyDown);
    this.sidebarDrag = null;
    this.closeWorkspace();
    this.viewport?.clearAll();
    this.state.sourceFile = null;
    this.state.sourceChunks = [];
    this.state.sourceMetadata = null;
    this.state.bounds = null;
    this.state.pieces = [];
  }

  sidebarWidthLimit() {
    return Math.max(MIN_SIDEBAR_WIDTH, Math.min(MAX_SIDEBAR_WIDTH, this.layout.clientWidth - MIN_WORKSPACE_WIDTH - 32));
  }

  updateSidebarSeparator() {
    if (!this.sidebarResizer.getClientRects().length) return;
    const width = Math.round(this.sidebar.getBoundingClientRect().width);
    this.sidebarResizer.setAttribute('aria-valuemax', String(this.sidebarWidthLimit()));
    this.sidebarResizer.setAttribute('aria-valuenow', String(width));
    this.sidebarResizer.setAttribute('aria-valuetext', `${width} pixels`);
  }

  setSidebarWidth(width) {
    const value = Math.round(Math.max(MIN_SIDEBAR_WIDTH, Math.min(this.sidebarWidthLimit(), width)));
    this.layout.style.setProperty('--sidebar-width', `${value}px`);
    this.sidebarResizer.setAttribute('aria-valuenow', String(value));
    this.sidebarResizer.setAttribute('aria-valuetext', `${value} pixels`);
  }

  saveSidebarWidth() {
    try {
      localStorage.setItem(SIDEBAR_WIDTH_KEY, this.layout.style.getPropertyValue('--sidebar-width').replace('px', ''));
    } catch {
      // Resizing remains available when browser storage is unavailable.
    }
  }

  handleSidebarPointerDown(event) {
    if (!event.isPrimary || event.button !== 0 || this.sidebarDrag) return;
    event.preventDefault();
    this.sidebarDrag = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startWidth: this.sidebar.getBoundingClientRect().width,
    };
    this.sidebarResizer.setPointerCapture(event.pointerId);
  }

  handleSidebarPointerMove(event) {
    if (this.sidebarDrag?.pointerId !== event.pointerId) return;
    this.setSidebarWidth(this.sidebarDrag.startWidth + event.clientX - this.sidebarDrag.startX);
    this.sidebarDrag.changed = true;
  }

  handleSidebarPointerUp(event) {
    if (this.sidebarDrag?.pointerId !== event.pointerId) return;
    if (this.sidebarDrag.changed) this.saveSidebarWidth();
    this.sidebarDrag = null;
    if (this.sidebarResizer.hasPointerCapture(event.pointerId)) this.sidebarResizer.releasePointerCapture(event.pointerId);
  }

  handleSidebarKeyDown(event) {
    const step = event.shiftKey ? 50 : 10;
    let width = this.sidebar.getBoundingClientRect().width;
    if (event.key === 'ArrowLeft') width -= step;
    else if (event.key === 'ArrowRight') width += step;
    else if (event.key === 'Home') width = MIN_SIDEBAR_WIDTH;
    else if (event.key === 'End') width = this.sidebarWidthLimit();
    else return;
    event.preventDefault();
    this.setSidebarWidth(width);
    this.saveSidebarWidth();
  }

  closeWorkspace() {
    this.viewport.cancelCutAnimation();
    this.cancelSpacingAnimation();
    this.inputRevision++;
    this.activeRequest = null;
    this.previewGeneration++;
    cancelAnimationFrame(this.preparationFrame);
    this.geometryClient.terminate();
    const session = this.workspaceSessionPromise;
    this.workspaceSession = null;
    this.workspaceSessionPromise = null;
    this.activeOperationId = null;
    this.resultOperationId = null;
    if (session) void session.then(owner => owner.close()).catch(error => console.error('Failed to clean temporary storage:', error));
  }

  disposePieces() {
    this.cancelSpacingAnimation();
    this.previewGeneration++;
    const operationId = this.resultOperationId;
    this.resultOperationId = null;
    if (operationId && this.workspaceSession) void this.workspaceSession.discard(operationId).catch(error => this.reportError(error));
    this.state.pieces = [];
    this.state.pieceMetadata = [];
    this.state.pieceVisible = [];
    this.state.isolation = null;
    this.state.selectedPieceIndex = null;
    this.state.regionSpacing = 0;
    this.state.cutResult = null;
    this.state.cutExportable = false;
    this.state.resultSourceName = null;
  }

  setRegionSpacing(value) {
    if (value > 0) this.viewport.clearCutMarks();
    this.state.regionSpacing = value;
    const displayed = Math.round(value);
    this.regionSpacingInput.value = String(displayed);
    this.regionSpacingValue.textContent = `${displayed}%`;
    this.viewport.setSpacing(value / 100);
  }

  cancelSpacingAnimation() {
    if (this.spacingAnimationFrame === null) return;
    cancelAnimationFrame(this.spacingAnimationFrame);
    this.spacingAnimationFrame = null;
  }

  animateDefaultSpacing() {
    this.cancelSpacingAnimation();
    if (this.viewport.reducedMotion.matches) {
      this.setRegionSpacing(DEFAULT_REGION_SPACING);
      return;
    }
    const result = this.state.cutResult;
    let started = null;
    const animate = () => {
      this.spacingAnimationFrame = null;
      if (this.state.cutResult !== result || this.state.showingSource) return;
      const now = performance.now();
      started ??= now;
      const t = Math.min((now - started) / DEFAULT_SPACING_ANIMATION_MS, 1);
      this.setRegionSpacing(DEFAULT_REGION_SPACING * t * t * (3 - 2 * t));
      if (t < 1) this.spacingAnimationFrame = requestAnimationFrame(animate);
    };
    this.spacingAnimationFrame = requestAnimationFrame(animate);
  }

  invalidateInputs({ replacement = false, preserveOverlay = false } = {}) {
    this.viewport.cancelCutAnimation();
    const hadResult = Boolean(this.state.cutResult);
    this.inputRevision++;
    this.activeRequest = null;
    // Worker cancellation invalidates promises, not a same-model pointer interaction.
    this.pendingPreparation = null;
    this.preparedCut = null;
    cancelAnimationFrame(this.preparationFrame);
    this.preparationFrame = null;
    this.geometryClient.cancel();
    const operationId = this.activeOperationId;
    this.activeOperationId = null;
    if (operationId && this.workspaceSession) void this.workspaceSession.discard(operationId).catch(error => this.reportError(error));
    this.state.isPreparing = false;
    this.state.isCutting = false;
    this.progress.hidden = true;
    this.cutProgress.hidden = true;
    this.disposePieces();
    if (replacement || !preserveOverlay) this.viewport.setPreparedCut(null);
    if (replacement) this.viewport.cancelOverlayInteraction();
    if (hadResult && this.state.sourceFile) this.displaySource({ frame: false });
    this.renderPieces();
    this.updateActions();
    return this.inputRevision;
  }

  isCurrent(request) {
    return this.activeRequest === request
      && request.revision === this.inputRevision && request.modelId === this.modelId;
  }

  beginRequest(kind) {
    const request = { kind, revision: this.inputRevision, modelId: this.modelId, sourceName: this.state.sourceName };
    this.activeRequest = request;
    return request;
  }

  reportError(error) {
    const details = error?.details;
    const memory = error?.code === 'RESOURCE_LIMIT' && Number.isFinite(details?.budget) && Number.isFinite(details?.estimatedTotalBytes)
      ? `\nEstimated ${(details.estimatedTotalBytes / 1024 ** 3).toFixed(2)} GiB of ${(details.budget / 1024 ** 3).toFixed(2)} GiB budget${details.allocation ? ` (${details.allocation})` : ''}.`
      : '';
    this.setStatus(`${error?.code ? `${error.code}: ` : ''}${error instanceof Error ? error.message : String(error)}${memory}`, 'error');
  }

  setStatus(message, kind = '') {
    if (kind !== 'warning' && kind !== 'error') return;
    this.statusPanel.dataset.kind = kind;
    this.status.className = `status ${kind}`.trim();
    this.status.textContent = message;
    this.statusPanel.hidden = !message;
  }

  setProgress(message, fraction, count = '') {
    const cutting = this.activeRequest?.kind === 'cut';
    this.progress.hidden = cutting;
    this.cutProgress.hidden = !cutting;
    const progress = cutting ? this.cutProgressBar : this.progress;
    if (cutting) {
      this.cutProgressMessage.textContent = message;
      this.cutProgressCount.textContent = count;
    }
    if (Number.isFinite(fraction)) progress.value = Math.max(0, Math.min(1, fraction));
    else progress.removeAttribute('value');
    this.setStatus(count ? `${message} ${count}` : message);
  }


  defaultSvgTransform() {
    return { offsetX: 0, offsetY: 0, scale: 1 };
  }

  syncSvgTransformControls() {
    const { offsetX, offsetY, scale } = this.state.svgTransform;
    this.svgOffsetXInput.value = String(offsetX);
    this.svgOffsetYInput.value = String(offsetY);
    this.svgScaleInput.value = String(scale);
    this.svgScaleRange.value = String(scale);
  }

  readSvgTransformControls() {
    const offsetX = Number(this.svgOffsetXInput.value);
    const offsetY = Number(this.svgOffsetYInput.value);
    const scale = Number(this.svgScaleInput.value);
    if (!this.svgOffsetXInput.value.trim() || !this.svgOffsetYInput.value.trim() || !Number.isFinite(offsetX) || !Number.isFinite(offsetY)) {
      throw new Error('SVG X/Y offsets must be finite numbers.');
    }
    if (!Number.isFinite(scale) || !(scale > 0)) {
      throw new Error('SVG scale must be a positive number.');
    }
    return { offsetX, offsetY, scale };
  }

  readClearanceControl() {
    const value = this.clearanceInput.value.trim();
    const clearance = Number(value);
    if (!value || !Number.isFinite(clearance) || clearance < 0) {
      throw new Error('Cut width must be a non-negative number.');
    }
    return clearance;
  }


  applyClearance() {
    this.invalidateInputs({ preserveOverlay: true });
    try {
      this.state.clearance = this.readClearanceControl();
      this.prepare();
    } catch (error) {
      this.viewport.setPreparedCut(null);
      this.reportError(error);
    }
  }

  applySvgTransform(transform, { dragging = false } = {}) {
    this.invalidateInputs({ preserveOverlay: dragging });
    try {
      if (![transform.offsetX, transform.offsetY, transform.scale].every(Number.isFinite) || transform.scale <= 0) {
        throw new Error('SVG offsets must be finite and scale must be positive.');
      }
      this.state.svgTransform = { ...transform };
      this.syncSvgTransformControls();
      if (dragging) {
        this.preparationFrame = requestAnimationFrame(() => {
          this.preparationFrame = null;
          try {
            const svgText = this.patternSvgForTransform();
            const { paths } = resolveSvgPaths(svgText, { modelBounds: this.state.bounds, svgTransform: this.state.svgTransform, tolerance: 0.05 });
            this.viewport.setTransformPreview(paths, this.state.svgTransform);
            this.setStatus('Previewing cut lines; cut width updates on release.');
          } catch (error) {
            this.reportError(error);
          }
        });
      } else this.prepare();
    } catch (error) {
      this.viewport.setPreparedCut(null);
      this.reportError(error);
    }
  }

  applySvgTransformFromControls(options) {
    try {
      this.applySvgTransform(this.readSvgTransformControls(), options);
    } catch (error) {
      this.invalidateInputs();
      this.reportError(error);
    }
  }



  editModelSize(input) {
    if (!this.state.sourceBounds) return;
    this.state.modelSizeDirty = true;
    this.modelSizeEditedInput = input;
    this.invalidateInputs();
    const value = Number(input.value);
    const ratio = this.state.modelAspectRatio;
    if (this.modelAspectLock.checked && input.value.trim() && Number.isFinite(value) && value > 0
      && Number.isFinite(ratio) && ratio > 0) {
      const other = input === this.modelWidthInput ? this.modelHeightInput : this.modelWidthInput;
      other.value = (input === this.modelWidthInput ? value / ratio : value * ratio).toFixed(2);
    }
    this.setStatus('Enter positive model dimensions, then finish editing to apply them.');
  }

  applyModelSize() {
    if (!this.state.modelSizeDirty || !this.state.sourceBounds) return;
    let width = Number(this.modelWidthInput.value), height = Number(this.modelHeightInput.value);
    if (this.modelAspectLock.checked && Number.isFinite(this.state.modelAspectRatio) && this.state.modelAspectRatio > 0) {
      if (this.modelSizeEditedInput === this.modelWidthInput) height = width / this.state.modelAspectRatio;
      else if (this.modelSizeEditedInput === this.modelHeightInput) width = height * this.state.modelAspectRatio;
    }
    const source = this.state.sourceBounds;
    const sourceWidth = source.max[0] - source.min[0], sourceHeight = source.max[1] - source.min[1];
    const scaleX = width / sourceWidth, scaleY = height / sourceHeight;
    const centerX = (source.min[0] + source.max[0]) / 2, centerY = (source.min[1] + source.max[1]) / 2;
    if (!this.modelWidthInput.value.trim() || !this.modelHeightInput.value.trim()
      || ![width, height, scaleX, scaleY, centerX, centerY].every(Number.isFinite)
      || width <= 0 || height <= 0 || scaleX <= 0 || scaleY <= 0) {
      this.setStatus('Model width and height must be finite positive numbers, and the original XY bounds must have positive size.', 'error');
      this.updateActions();
      return;
    }
    const transform = scaleX === 1 && scaleY === 1 ? null : { scaleX, scaleY, centerX, centerY };
    const bounds = {
      min: [transform ? Math.fround(centerX + (source.min[0] - centerX) * scaleX) : source.min[0], transform ? Math.fround(centerY + (source.min[1] - centerY) * scaleY) : source.min[1], source.min[2]],
      max: [transform ? Math.fround(centerX + (source.max[0] - centerX) * scaleX) : source.max[0], transform ? Math.fround(centerY + (source.max[1] - centerY) * scaleY) : source.max[1], source.max[2]],
    };
    if (![...bounds.min, ...bounds.max].every(Number.isFinite)) {
      this.setStatus('Model dimensions produce non-finite bounds.', 'error');
      return;
    }
    this.state.modelTransform = transform;
    this.state.bounds = bounds;
    this.state.modelSizeDirty = false;
    this.modelWidthInput.value = width.toFixed(2);
    this.modelHeightInput.value = height.toFixed(2);
    this.state.modelAspectRatio = width / height;
    this.displaySource({ frame: true });
    if (this.state.patternShape === 'svg') this.prepare();
    else this.generatePattern();
  }

  clearSource() {
    this.state.sourceFile = null;
    this.state.sourceChunks = [];
    this.state.sourceMetadata = null;
    this.state.bounds = null;
    this.state.sourceBounds = null;
    this.state.modelTransform = null;
    this.state.modelSizeDirty = false;
    this.state.modelAspectRatio = null;
    this.modelWidthInput.value = '';
    this.modelHeightInput.value = '';
    this.modelAspectLock.checked = true;
    this.modelWidthInput.disabled = this.modelHeightInput.disabled = this.modelAspectLock.disabled = true;
    this.modelSizeControls.hidden = true;
    this.viewport.clearAll();
    this.renderMeta();
    this.updateActions();
  }

  async loadModelFile(file) {
    if (!file) return;
    this.invalidateInputs({ replacement: true });
    this.modelId = `model-${++this.modelSequence}`;
    this.clearSource();
    const request = this.beginRequest('load-model');
    this.setProgress(`Reading ${file.name}…`, 0);
    try {
      const loaded = await this.geometryClient.load({
        file,
        onProgress: ({ stage, completed, total }) => {
          if (this.isCurrent(request)) this.setProgress(stage === 'inspecting' ? 'Inspecting model…' : stage === 'previewing' ? 'Preparing 3D preview…' : 'Decoding model…', total ? completed / total : undefined);
        },
      });
      if (!this.isCurrent(request)) return;
      this.setProgress('Preparing 3D preview…');
      this.setSourceMesh(file, file.name.replace(/\.(?:stl|obj)$/i, '') || 'model', loaded.chunks, loaded.metadata);
      this.progress.hidden = true;
      this.activeRequest = null;
      if (this.state.patternShape !== 'svg') this.generatePattern();
      else this.prepare();
    } catch (error) {
      if (!this.isCurrent(request)) return;
      this.clearSource();
      this.reportError(error);
    } finally {
      if (this.isCurrent(request)) {
        this.progress.hidden = true;
        this.activeRequest = null;
        this.updateActions();
      }
    }
  }

  async loadSvgFile(file) {
    if (!file) return;
    this.invalidateInputs({ replacement: true });
    this.state.svgText = '';
    this.svgFileName.textContent = 'Loading SVG…';
    this.updateActions();
    const request = this.beginRequest('load-svg');
    this.setStatus(`Loading ${file.name}…`);
    try {
      const text = await file.text();
      if (!this.isCurrent(request)) return;
      this.state.svgText = text;
      this.svgFileName.textContent = file.name;
      this.activeRequest = null;
      this.prepare();
    } catch (error) {
      if (this.isCurrent(request)) {
        this.svgFileName.textContent = 'Could not load SVG';
        this.reportError(error);
      }
    } finally {
      if (this.isCurrent(request)) {
        this.activeRequest = null;
        this.updateActions();
      }
    }
  }

  setSourceMesh(file, name, chunks, metadata) {
    this.state.sourceFile = file;
    this.state.sourceChunks = chunks;
    this.state.sourceName = name;
    this.state.bounds = metadata.bounds;
    this.state.sourceBounds = metadata.bounds;
    this.state.modelTransform = null;
    this.state.modelSizeDirty = false;
    const width = metadata.bounds.max[0] - metadata.bounds.min[0];
    const height = metadata.bounds.max[1] - metadata.bounds.min[1];
    if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) this.state.modelSizeDirty = true;
    this.modelWidthInput.value = width.toFixed(2);
    this.modelHeightInput.value = height.toFixed(2);
    this.state.modelAspectRatio = width / height;
    this.modelAspectLock.checked = true;
    this.modelWidthInput.disabled = this.modelHeightInput.disabled = this.modelAspectLock.disabled = false;
    this.modelSizeControls.hidden = false;
    this.state.sourceMetadata = metadata;
    this.state.showingSource = true;
    this.viewport.setSourceMesh(chunks, metadata.bounds);
    this.renderMeta();
    this.updateActions();
  }

  changePattern() {
    const custom = this.state.patternShape === 'svg';
    this.generatedOptions.hidden = custom;
    this.svgOptions.hidden = !custom;
    this.shadowRoot.querySelector('#bedFitOptions').hidden = custom;
    this.shadowRoot.querySelector('#bedDimensions').hidden = !this.fitToBedInput.checked;
    this.shadowRoot.querySelector('#scaleControl').hidden = !custom && this.fitToBedInput.checked;
    this.svgScaleInput.disabled = !custom && this.fitToBedInput.checked;
    this.svgScaleRange.disabled = this.svgScaleInput.disabled;
    this.viewport.allowPatternScale = custom || !this.fitToBedInput.checked;
    this.invalidateInputs({ replacement: true });
    this.state.svgText = '';
    this.svgInput.value = '';
    this.svgFileName.textContent = 'No SVG selected';
    this.state.svgTransform = this.defaultSvgTransform();
    this.syncSvgTransformControls();
    if (custom) {
      this.setStatus('Choose an SVG file to define the cut.');
      this.updateActions();
    } else {
      this.generatePattern();
    }
  }

  generatePattern() {
    if (!this.state.bounds || this.state.patternShape === 'svg') return;
    try {
      const widthText = this.bedWidthInput.value.trim();
      const depthText = this.bedDepthInput.value.trim();
      if (!widthText || !depthText) {
        this.state.svgText = '';
        this.setStatus('Enter the bed width and depth to size the pattern.');
        this.updateActions();
        return;
      }
      const rotationText = this.patternRotationInput.value.trim();
      const bedWidth = Number(widthText), bedDepth = Number(depthText), rotation = Number(rotationText);
      if (!rotationText || !Number.isFinite(rotation)) throw new Error('Rotation must be finite.');
      const fit = fitPatternToBed({ pattern: this.state.patternShape, bedWidth, bedDepth });
      const text = generatePatternSvg({
        bounds: this.state.bounds,
        pattern: this.state.patternShape,
        ...fit,
        rotation,
        svgTransform: this.state.svgTransform,
      });
      this.applySvgText(text);
    } catch (error) {
      this.invalidateInputs();
      this.state.svgText = '';
      this.updateActions();
      if (error?.code) this.reportError(error);
      else this.setStatus(`PATTERN_GENERATION_FAILED: ${error instanceof Error ? error.message : String(error)}`, 'error');
    }
  }


  applySvgText(text) {
    this.invalidateInputs({ replacement: true });
    this.state.svgText = text;
    this.prepare();
  }

  patternSvgForTransform() {
    if (this.state.patternShape === 'svg') return this.state.svgText;
    const rotation = Number(this.patternRotationInput.value);
    return generatePatternSvg({
      bounds: this.state.bounds,
      pattern: this.state.patternShape,
      ...fitPatternToBed({ pattern: this.state.patternShape, bedWidth: Number(this.bedWidthInput.value), bedDepth: Number(this.bedDepthInput.value) }),
      rotation,
      svgTransform: this.state.svgTransform,
    });
  }

  async prepare() {
    if (this.state.modelSizeDirty) {
      this.setStatus('Apply valid positive model dimensions before cutting.', 'error');
      this.updateActions();
      return;
    }
    try {
      this.state.clearance = this.readClearanceControl();
    } catch (error) {
      this.viewport.setPreparedCut(null);
      this.reportError(error);
      this.updateActions();
      return;
    }
    if (!this.state.bounds || !this.state.sourceFile || !this.state.svgText) {
      this.setStatus('Load a model and apply supported SVG paths before cutting.');
      this.updateActions();
      return;
    }
    const request = this.beginRequest('prepare');
    this.state.isPreparing = true;
    this.setStatus('Preparing canonical SVG knife network…');
    this.updateActions();
    try {
      const svgText = this.patternSvgForTransform();
      this.viewport.patternRotation = this.state.patternShape === 'svg' ? null : Number(this.patternRotationInput.value);
      const promise = this.geometryClient.prepare({
        revision: request.revision,
        modelId: request.modelId,
        bounds: this.state.bounds,
        svgText,
        svgTransform: { ...this.state.svgTransform },
        tolerance: 0.05,
        clearance: this.state.clearance,
      });
      this.pendingPreparation = promise;
      const spec = await promise;
      if (!this.isCurrent(request)) return;
      if (spec.revision !== request.revision || spec.modelId !== request.modelId) throw new Error('Prepared knife identity does not match the applied inputs.');
      this.preparedCut = spec;
      this.viewport.setPreparedCut(spec);
      this.setStatus(`Pattern ready · ${spec.paths.length} ${spec.paths.length === 1 ? 'path' : 'paths'}${spec.approximation.distance ? ` · adjusted ${formatNumber(spec.approximation.distance)} mm for STL precision` : ''}.`, 'ok');
    } catch (error) {
      if (!this.isCurrent(request)) return;
      this.preparedCut = null;
      this.viewport.setPreparedCut(null);
      this.reportError(error);
    } finally {
      if (this.isCurrent(request)) {
        this.activeRequest = null;
        this.pendingPreparation = null;
        this.state.isPreparing = false;
        this.updateActions();
      }
    }
  }

  async cut() {
    const spec = this.preparedCut;
    if (!spec || this.activeRequest || spec.revision !== this.inputRevision || spec.modelId !== this.modelId) return;
    const request = this.beginRequest('cut');
    this.disposePieces();
    this.state.isCutting = true;
    this.renderPieces();
    this.updateActions();
    this.setProgress('Starting cutting worker…');
    let visualAllowed = true;
    try {
      if (!this.workspaceSessionPromise) {
        this.workspaceSessionPromise = createWorkspaceSession().catch(error => {
          this.workspaceSessionPromise = null;
          throw error;
        });
      }
      const session = await this.workspaceSessionPromise;
      if (!this.isCurrent(request)) return;
      this.workspaceSession = session;
      const operation = session.begin();
      this.activeOperationId = operation.operationId;
      const stages = {
        initializing: 'Starting worker…',
        'initializing-storage': 'Preparing storage…',
        'indexing-cut': 'Indexing cuts…',
        'initializing-gpu': 'Starting GPU…',
        'partitioning-source': 'Partitioning…',
        'constructing-caps': 'Closing seams…',
        serializing: 'Preparing STL files…',
        publishing: 'Publishing regions…',
      };
      let traceProgress = 0;
      const workerResult = this.geometryClient.cut({
        file: this.state.sourceFile,
        modelTransform: this.state.modelTransform,
        spec,
        ...operation,
        onProgress: ({ stage, completed, total }) => {
          if (this.isCurrent(request) && stage === 'partitioning-source'
              && Number.isFinite(completed) && completed >= 0
              && Number.isFinite(total) && total > 0) {
            traceProgress = Math.max(traceProgress, Math.min(completed / total, 1));
            this.viewport.setCutAnimationProgress(traceProgress);
          }
          if (this.isCurrent(request) && stages[stage]) {
            const count = Number.isSafeInteger(completed) && completed >= 0
              ? `${completed.toLocaleString()}${Number.isSafeInteger(total) && total > 0 ? ` / ${total.toLocaleString()}` : ''}` : '';
            this.setProgress(stages[stage], Number.isSafeInteger(total) && total > 0 ? completed / total : undefined, count);
          }
        },
      });
      // Two frames give the progress update a paint before visual setup begins.
      // Dispatch the worker first so projection setup cannot delay cutting.
      const visualStart = (async () => {
        if (!document.hidden) {
          await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        }
        if (!visualAllowed || !this.isCurrent(request)) return false;
        if (this.viewport.pieceMeshes.length || !this.viewport.meshGroup.children.length) this.displaySource();
        this.viewport.setPreparedCut(spec);
        const started = this.viewport.startCutAnimation(spec);
        if (traceProgress > 0) this.viewport.setCutAnimationProgress(traceProgress);
        const ready = await started;
        if (!ready && visualAllowed && this.isCurrent(request)) throw new Error('Cut animation was cancelled before it started.');
        return ready;
      })();
      const [result, started] = await Promise.all([workerResult, visualStart]);
      if (!this.isCurrent(request)) return;
      if (!started) throw new Error('Cut animation was cancelled before it started.');
      if (result.revision !== request.revision || result.modelId !== request.modelId) throw new Error('Cut result identity does not match the applied inputs.');
      if (result.pieces.length && (!result.cut.exportable || !['passed', 'incomplete'].includes(result.cut.validation?.localSeams))) throw new Error('Worker did not complete local seam checks.');
      await this.viewport.finishCutAnimation();
      if (!this.isCurrent(request)) return;
      this.setProgress('Preparing region previews…');
      this.viewport.setPreparedCut(null);
      this.activeOperationId = null;
      this.resultOperationId = operation.operationId;
      this.state.cutResult = result;
      this.state.sourceMetadata = result.input;
      this.state.cutExportable = result.cut.exportable;
      this.state.resultSourceName = request.sourceName;
      this.state.pieces = result.pieces;
      this.state.pieceMetadata = result.pieces.map((piece) => piece.metadata);
      this.state.pieceVisible = result.pieces.map(() => true);
      this.state.isolation = null;
      this.state.selectedPieceIndex = null;
      let previewSucceeded = true;
      this.state.regionSpacing = 0;
      if (result.pieces.length) {
        previewSucceeded = await this.showPiecesView();
        if (!this.isCurrent(request)) return;
      } else {
        this.state.showingSource = false;
        this.viewport.clearAll();
        this.viewport.setEmptyMessage('No material remains', 'The cut removed the entire model.');
      }
      this.renderMeta();
      this.renderPieces();
      if (!previewSucceeded) return;
      if (result.pieces.length) this.animateDefaultSpacing();
      const notable = result.cut.pathReports.filter(({ outcome }) => outcome !== 'cut');
      const pathText = notable.length ? `\n${notable.length} ${notable.length === 1 ? 'path has' : 'paths have'} no confirmed cut.` : '';
      const warnings = result.warnings.map((warning) => `\nWarning: ${warning}`).join('');
      if (pathText || warnings) this.setStatus(`${pathText}${warnings}`.trim(), 'warning');
    } catch (error) {
      if (!this.isCurrent(request)) return;
      visualAllowed = false;
      this.geometryClient.cancel();
      this.viewport.cancelCutAnimation();
      if (this.activeOperationId && this.workspaceSession) {
        const operationId = this.activeOperationId;
        this.activeOperationId = null;
        try { await this.workspaceSession.discard(operationId); }
        catch (cleanupError) { console.error('Failed to clean temporary storage:', cleanupError); }
      }
      if (!this.isCurrent(request)) return;
      this.disposePieces();
      this.viewport.setPreparedCut(spec);
      this.renderPieces();
      this.reportError(error);
    } finally {
      visualAllowed = false;
      if (this.isCurrent(request)) {
        this.progress.hidden = true;
        this.cutProgress.hidden = true;
        this.activeRequest = null;
        this.state.isCutting = false;
        this.renderPieces();
        this.updateActions();
      }
    }
  }

  displaySource({ frame = false } = {}) {
    const { sourceFile, sourceChunks, bounds } = this.state;
    if (!sourceFile || !bounds) return;
    this.previewGeneration++;
    this.state.showingSource = true;
    this.viewport.setSourceMesh(sourceChunks, bounds, { frame, modelTransform: this.state.modelTransform });
  }

  showSourceMesh() {
    if (!this.state.sourceFile || !this.state.bounds) return;
    try {
      if (this.spacingAnimationFrame !== null) {
        this.cancelSpacingAnimation();
        this.setRegionSpacing(DEFAULT_REGION_SPACING);
      }
      this.state.showingSource = true;
      this.state.selectedPieceIndex = null;
      this.displaySource();
      this.viewport.setPreparedCut(this.state.cutResult ? null : this.preparedCut);
      this.renderPieces();
      this.updateActions();
    } catch (error) {
      this.reportError(error);
    }
  }

  canPreviewPieces() {
    return this.state.pieces.length > 0;
  }

  showPiecesView() {
    if (!this.canPreviewPieces() || !this.state.bounds) return Promise.resolve(false);
    this.state.showingSource = false;
    this.updateActions();
    if (this.viewport.pieceMeshes.length !== this.state.pieces.length
      && this.pendingPreview?.generation === this.previewGeneration) return this.pendingPreview.promise;
    const generation = ++this.previewGeneration;
    const promise = this.buildPiecesView(generation);
    this.pendingPreview = { generation, promise };
    promise.then(() => {
      if (this.pendingPreview?.promise === promise) this.pendingPreview = null;
    });
    return promise;
  }

  async buildPiecesView(generation) {
    const pieces = this.state.pieces;
    try {
      if (this.viewport.pieceMeshes.length !== pieces.length) {
        const meshes = [];
        const total = pieces.reduce((sum, piece) => sum + piece.metadata.triangles, 0);
        let completed = 0;
        for (const piece of pieces) {
          meshes.push(await readPiecePreview(piece, count => {
            completed += count;
            if (this.activeRequest && generation === this.previewGeneration && pieces === this.state.pieces) this.setProgress('Preparing previews…', total ? completed / total : undefined, `${completed.toLocaleString()} / ${total.toLocaleString()}`);
          }));
          if (generation !== this.previewGeneration || pieces !== this.state.pieces) return;
        }
        this.viewport.setPieces(meshes, this.state.bounds, { frame: false });
        this.viewport.setPreparedCut(null);
      }
      this.syncViewportPieceState();
      this.viewport.setSpacing(this.state.regionSpacing / 100);
      return true;
    } catch (error) {
      if (generation === this.previewGeneration) {
        this.viewport.clearCutMarks();
        this.state.showingSource = true;
        this.updateActions();
        this.reportError(error);
      }
      return false;
    }
  }

  hasCurrentExports() {
    return Boolean(this.state.cutExportable && this.state.cutResult
      && this.state.cutResult.revision === this.inputRevision && this.state.cutResult.modelId === this.modelId);
  }

  updateActions() {
    const busy = Boolean(this.activeRequest);
    const canCut = Boolean(this.preparedCut && this.state.sourceFile && !this.state.modelSizeDirty && !busy);
    const canPreview = this.canPreviewPieces();
    const canExport = this.hasCurrentExports();
    const hasSelected = this.state.selectedPieceIndex !== null;
    const hasModel = Boolean(this.state.sourceFile);
    this.viewport.toggleAttribute('has-model', hasModel);
    this.viewport.toggleAttribute('cutting', this.state.isCutting);
    this.patternSection.hidden = !hasModel;
    this.shadowRoot.querySelector('#printBedSection').hidden = !hasModel;
    this.shadowRoot.querySelector('#cutSettingsSection').hidden = !hasModel;
    this.advancedSection.hidden = !hasModel;
    this.piecesSection.hidden = !this.state.cutResult || this.state.showingSource;
    this.cutButton.hidden = !hasModel;
    this.cutButton.disabled = !canCut;
    this.cutButton.textContent = this.state.isCutting ? 'Cutting…' : this.state.isPreparing ? 'Preparing…' : 'Cut model';
    this.viewSourceButton.parentElement.hidden = !this.state.cutResult || this.state.isCutting;
    this.viewSourceButton.disabled = !this.state.sourceFile || busy;
    this.viewRegionsButton.disabled = !this.state.cutResult || busy;
    this.viewSourceButton.setAttribute('aria-pressed', String(this.state.showingSource));
    this.viewRegionsButton.setAttribute('aria-pressed', String(!this.state.showingSource));
    this.exportAllButton.disabled = !canExport || busy;
    this.exportSelectedButton.disabled = !hasSelected || !canExport || busy;
    this.regionSpacingInput.disabled = !canPreview || busy;
    this.colorRegionsInput.disabled = !canPreview || busy;
    this.regionSpacingInput.value = String(Math.round(this.state.regionSpacing));
    this.regionSpacingValue.textContent = `${Math.round(this.state.regionSpacing)}%`;
  }

  renderMeta() {
    const metadata = this.state.sourceMetadata;
    this.modelFileName.textContent = metadata ? this.state.sourceFile.name : 'No model selected';
    this.shadowRoot.querySelector('#modelPickerText').textContent = metadata ? 'Replace' : 'Choose model';
    this.modelFileHint.textContent = metadata
      ? `${formatNumber(metadata.triangles)} triangles · mm`
      : 'STL or OBJ file · units in mm';
  }

  renderPieces() {
    this.piecesCount.textContent = `${this.state.pieceMetadata.length} ${this.state.pieceMetadata.length === 1 ? 'region' : 'regions'}`;
    if (this.state.pieceMetadata.length === 0) {
      this.pieceList.innerHTML = '<li><span class="hint">No regions to display</span></li>';
      return;
    }

    const canPreviewPieces = this.canPreviewPieces();
    this.pieceList.innerHTML = this.state.pieceMetadata.map((metadata, index) => {
      const selected = this.state.selectedPieceIndex === index;
      const visible = this.state.pieceVisible[index] ?? true;
      const isolated = this.state.isolation?.index === index;
      const previewDisabled = this.state.isCutting || !canPreviewPieces;
      return `
        <li class="${selected ? 'selected' : ''} ${visible ? '' : 'hidden-piece'}">
          <button class="piece-select" data-piece-select="${index}" aria-pressed="${selected}"><span>Region ${index + 1}${metadata.volume == null ? '' : ` · ${formatNumber(metadata.volume)} mm³`}</span></button>
          <button class="piece-action" data-piece-toggle="${index}" aria-label="${visible ? 'Hide' : 'Show'} region ${index + 1}" title="${canPreviewPieces ? `${visible ? 'Hide' : 'Show'} region ${index + 1}` : 'Preview unavailable'}" ${previewDisabled ? 'disabled' : ''}>${visible ? REGION_ICONS.visible : REGION_ICONS.hidden}</button>
          <button class="piece-action" data-piece-isolate="${index}" aria-label="Isolate region ${index + 1}" aria-pressed="${isolated}" title="${canPreviewPieces ? (isolated ? 'Restore previous visibility' : `Isolate region ${index + 1}`) : 'Preview unavailable'}" ${previewDisabled ? 'disabled' : ''}>${REGION_ICONS.isolate}</button>
          <button class="piece-action" data-piece="${index}" aria-label="Export region ${index + 1}" title="Export region ${index + 1}" ${this.state.isCutting || !this.hasCurrentExports() ? 'disabled' : ''}>${REGION_ICONS.export}</button>
        </li>
      `;
    }).join('');
  }

  syncViewportPieceState() {
    this.viewport.setPieceStates({
      visible: this.state.pieceVisible,
      selectedIndex: this.state.selectedPieceIndex,
    });
  }

  selectPiece(index) {
    if (index !== null && (!Number.isInteger(index) || index < 0 || index >= this.state.pieceMetadata.length)) return;
    if (index !== null && this.state.isolation && !this.state.pieceVisible[index]) this.state.isolation = null;
    if (index !== null) this.state.pieceVisible[index] = true;
    this.state.selectedPieceIndex = index;
    if (this.canPreviewPieces()) this.showPiecesView();
    this.renderPieces();
    if (index !== null) {
      const row = this.pieceList.querySelector('.selected');
      if (row) {
        const top = row.getBoundingClientRect().top - this.pieceList.getBoundingClientRect().top + this.pieceList.scrollTop;
        if (top < this.pieceList.scrollTop) this.pieceList.scrollTop = top;
        else if (top + row.offsetHeight > this.pieceList.scrollTop + this.pieceList.clientHeight) {
          this.pieceList.scrollTop = top + row.offsetHeight - this.pieceList.clientHeight;
        }
      }
    }
    this.updateActions();
  }

  togglePieceVisibility(index) {
    if (!this.canPreviewPieces() || index < 0 || index >= this.state.pieces.length) return;
    this.state.isolation = null;
    this.state.pieceVisible[index] = !(this.state.pieceVisible[index] ?? true);
    if (!this.state.pieceVisible[index] && this.state.selectedPieceIndex === index) this.state.selectedPieceIndex = null;
    this.showPiecesView();
    this.renderPieces();
    this.updateActions();
  }

  isolatePiece(index) {
    if (!this.canPreviewPieces() || !Number.isInteger(index) || index < 0 || index >= this.state.pieces.length) return;
    const isolation = this.state.isolation;
    if (isolation?.index === index) {
      this.state.pieceVisible = isolation.visible;
      this.state.isolation = null;
      if (this.state.selectedPieceIndex !== null && !this.state.pieceVisible[this.state.selectedPieceIndex]) this.state.selectedPieceIndex = null;
    } else {
      this.state.isolation = { index, visible: isolation?.visible ?? [...this.state.pieceVisible] };
      this.state.pieceVisible = this.state.pieces.map((_, pieceIndex) => pieceIndex === index);
      if (this.state.selectedPieceIndex !== index) this.state.selectedPieceIndex = null;
    }
    this.showPiecesView();
    this.renderPieces();
    this.updateActions();
  }

  async exportPiece(index) {
    if (!this.hasCurrentExports() || this.activeRequest) return false;
    const piece = this.state.pieces[index];
    if (!piece) return false;
    const result = this.state.cutResult;
    try {
      const file = piece.file;
      if (result !== this.state.cutResult || !this.hasCurrentExports()) return false;
      if (file.size !== piece.byteLength) throw new Error('Stored STL no longer matches its manifest.');
      downloadBlob(file, `${this.state.resultSourceName}-region-${String(index + 1).padStart(2, '0')}.stl`);
      return true;
    } catch (error) {
      this.reportError(error);
      return false;
    }
  }

  exportSelectedPiece() {
    if (this.state.selectedPieceIndex === null) return;
    this.exportPiece(this.state.selectedPieceIndex);
  }

  async exportAllPieces() {
    for (let index = 0; index < this.state.pieces.length; index++) {
      if (!await this.exportPiece(index)) break;
      // Browsers may silently discard a burst of simultaneous downloads.
      if (index + 1 < this.state.pieces.length) await new Promise(resolve => setTimeout(resolve, 100));
    }
  }
}

customElements.define('zknife-app', ZKnifeApp);
