import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import { FocusRenderer } from './focus-renderer.js';

const MODEL_COLOR = 0xd8d2c6;
const PIECE_COLORS = [0x56b6c2, 0xc678dd, 0x98c379, 0xe5c07b, 0xe06c75, 0x61afef, 0xd19a66, 0xabb2bf];
const INSPECTION_TRANSITION_MS = 350;
const CUT_ENTRANCE_MS = 1200;

function sparkHeight(time, velocity, gravity) {
  for (let bounce = 0; bounce < 4; bounce++) {
    const flight = 2 * velocity / gravity;
    if (time <= flight) return Math.max(0, velocity * time - gravity * time * time / 2);
    time -= flight;
    velocity *= 0.65;
  }
  return 0;
}

export class ZKnifeViewport extends HTMLElement {
  constructor() {
    super();
    this.attachShadow({ mode: 'open' });
    this.shadowRoot.innerHTML = `
      <style>
        :host {
          position: relative;
          display: block;
          min-height: 0;
          overflow: hidden;
          background: #11161d;
          color: #eef3f6;
          font-family: system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
        }
        canvas { display: block; width: 100%; height: 100%; touch-action: none; }
        .legend, .empty {
          position: absolute;
          pointer-events: none;
        }
        .empty {
          top: 50%;
          left: 50%;
          width: min(320px, calc(100% - 48px));
          transform: translate(-50%, -50%);
          text-align: center;
        }
        .empty[hidden] { display: none; }
        .empty-mark {
          display: grid;
          place-items: center;
          width: 48px;
          height: 48px;
          margin: 0 auto 16px;
          border: 1px solid #303d4a;
          border-radius: 12px;
          background: #19212b;
          color: var(--accent, #bea0df);
        }
        .empty h2 { margin: 0 0 8px; font-size: 16px; font-weight: 600; }
        .empty p { margin: 0; color: #9aaab8; font-size: 13px; line-height: 1.6; }
        .legend {
          right: 20px;
          bottom: 20px;
          display: flex;
          flex-wrap: wrap;
          justify-content: flex-end;
          gap: 6px 14px;
          padding: 9px 12px;
          border: 1px solid #303d4a;
          border-radius: 10px;
          background: #19212b;
          color: #9aaab8;
          font-size: 13px;
        }
        .legend strong { color: #eef3f6; font-weight: 600; }
        .legend[hidden] { display: none; }
        @media (max-width: 480px) {
          .legend { right: 12px; bottom: 12px; left: 12px; justify-content: center; }
        }
      </style>
      <canvas></canvas>
      <div class="empty">
        <div class="empty-mark" aria-hidden="true">
          <svg width="25" height="25" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.2" stroke-linejoin="round">
            <path d="M12 2.5 20 7v10l-8 4.5L4 17V7l8-4.5Z M4 7l8 4.5L20 7 M12 11.5v10"/>
          </svg>
        </div>
        <h2>No model in view</h2>
        <p>Choose an STL file to get started.</p>
      </div>
      <div class="legend" aria-label="Viewport controls">
        <span><strong>Orbit</strong> left drag</span>
        <span><strong>Pan</strong> right drag</span>
        <span><strong>Zoom</strong> scroll</span>
      </div>
      <div class="legend inspect-legend" aria-label="Inspection controls" hidden>
        <span><strong>Rotate</strong> drag</span>
        <span><strong>Zoom</strong> scroll</span>
        <span><strong>Deselect</strong> click segment or background, or press Escape</span>
      </div>
    `;

    this.canvas = this.shadowRoot.querySelector('canvas');
    this.emptyState = this.shadowRoot.querySelector('.empty');
    this.normalLegend = this.shadowRoot.querySelector('.legend');
    this.inspectLegend = this.shadowRoot.querySelector('.inspect-legend');
    this.scene = new THREE.Scene();
    this.scene.background = new THREE.Color(0x11161d);
    this.camera = new THREE.PerspectiveCamera(45, 1, 0.1, 10000);
    this.renderer = new THREE.WebGLRenderer({ canvas: this.canvas, antialias: true });
    this.renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
    this.focusRenderer = new FocusRenderer(this.renderer);
    this.controls = new OrbitControls(this.camera, this.renderer.domElement);
    this.controls.enableDamping = true;
    this.controls.addEventListener('change', () => this.focusRenderer.invalidate());

    this.meshGroup = new THREE.Group();
    this.overlayGroup = new THREE.Group();
    this.scene.add(this.meshGroup, this.overlayGroup);
    this.raycaster = new THREE.Raycaster();
    this.pointer = new THREE.Vector2();
    this.overlayHandles = [];
    this.overlayDrag = null;
    this.overlayModelId = null;
    this.overlayPlane = new THREE.Plane(new THREE.Vector3(0, 0, 1), 0);
    this.overlayTransform = { offsetX: 0, offsetY: 0, scale: 1 };

    this.pieceMeshes = [];
    this.pieceColorsEnabled = false;
    this.selectedPieceIndex = null;
    this.visualPieceIndex = null;
    this.inspectionTransition = null;
    this.focusAmount = 0;
    this.reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');
    this.transitionCenter = new THREE.Vector3();
    this.transitionTarget = new THREE.Vector3();
    this.inspectionRight = new THREE.Vector3();
    this.inspectionInsetRight = 0;
    this.identityRotation = new THREE.Quaternion();
    this.piecePointer = null;
    this.selectionDirection = new THREE.Vector3();
    this.pickBox = new THREE.Box3();
    this.pickPoint = new THREE.Vector3();
    this.spacingAmount = 0;
    this.bounds = null;
    this.resizeObserver = new ResizeObserver(() => this.resize());
    this.cutAnimation = null;
    this.cutMarks = null;
    this.pendingCutSpec = null;
    this.handleCutMotionChange = () => {
      if (this.reducedMotion.matches && this.cutAnimation) {
        const { spec, finishing } = this.cutAnimation;
        if (finishing) this.completeCutAnimation();
        else {
          this.cancelCutAnimation();
          this.pendingCutSpec = spec;
        }
      }
    };
    this.handleCutVisibilityChange = () => {
      if (document.hidden && this.cutAnimation?.finishing) this.completeCutAnimation();
    };
    this.animate = this.animate.bind(this);
    this.handlePointerDown = this.handlePointerDown.bind(this);
    this.handlePointerMove = this.handlePointerMove.bind(this);
    this.handlePointerUp = this.handlePointerUp.bind(this);
    this.handleWheel = this.handleWheel.bind(this);
    this.handleKeyDown = this.handleKeyDown.bind(this);
  }

  connectedCallback() {
    this.setupScene();
    this.resizeObserver.observe(this);
    this.resize();
    this.canvas.addEventListener('pointerdown', this.handlePointerDown);
    this.canvas.addEventListener('pointermove', this.handlePointerMove);
    this.canvas.addEventListener('pointerup', this.handlePointerUp);
    this.canvas.addEventListener('pointercancel', this.handlePointerUp);
    this.canvas.addEventListener('lostpointercapture', this.handlePointerUp);
    this.canvas.addEventListener('wheel', this.handleWheel, { passive: false });
    window.addEventListener('keydown', this.handleKeyDown);
    this.reducedMotion.addEventListener('change', this.handleCutMotionChange);
    document.addEventListener('visibilitychange', this.handleCutVisibilityChange);
    this.animate();
  }

  disconnectedCallback() {
    cancelAnimationFrame(this.animationFrame);
    this.resizeObserver.disconnect();
    this.canvas.removeEventListener('pointerdown', this.handlePointerDown);
    this.canvas.removeEventListener('pointermove', this.handlePointerMove);
    this.canvas.removeEventListener('pointerup', this.handlePointerUp);
    this.canvas.removeEventListener('pointercancel', this.handlePointerUp);
    this.canvas.removeEventListener('lostpointercapture', this.handlePointerUp);
    this.canvas.removeEventListener('wheel', this.handleWheel);
    window.removeEventListener('keydown', this.handleKeyDown);
    this.reducedMotion.removeEventListener('change', this.handleCutMotionChange);
    document.removeEventListener('visibilitychange', this.handleCutVisibilityChange);
    this.clearAll();
    this.focusRenderer.dispose();
    this.renderer.dispose();
  }

  setupScene() {
    const ambient = new THREE.AmbientLight(0xffffff, 0.55);
    const key = new THREE.DirectionalLight(0xffffff, 1.2);
    key.position.set(120, -160, 240);
    const fill = new THREE.DirectionalLight(0x9ab7ff, 0.45);
    fill.position.set(-160, 120, 80);
    this.scene.add(ambient, key, fill);
  }

  clearGroup(group) {
    for (const child of [...group.children]) {
      group.remove(child);
      child.geometry?.dispose();
      if (Array.isArray(child.material)) {
        child.material.forEach((material) => material.dispose());
      } else {
        child.material?.dispose();
      }
    }
  }

  setSourceMesh(chunks, bounds, { frame = true, modelTransform = null } = {}) {
    this.cancelCutAnimation();
    this.setPieceSelection(null, { immediate: true });
    this.focusRenderer.invalidate();
    this.clearGroup(this.meshGroup);
    this.piecePointer = null;
    this.pieceMeshes = [];
    this.selectedPieceIndex = null;
    this.spacingAmount = 0;
    this.bounds = bounds;
    for (const mesh of chunks) {
      const geometry = new THREE.BufferGeometry();
      geometry.setAttribute('position', new THREE.BufferAttribute(mesh.positions, 3));
      geometry.computeBoundingBox();
      geometry.computeBoundingSphere();
      const material = new THREE.MeshStandardMaterial({ color: MODEL_COLOR, emissive: MODEL_COLOR, emissiveIntensity: 0.25, roughness: 0.58, metalness: 0.05, flatShading: true });
      const displayMesh = new THREE.Mesh(geometry, material);
      if (modelTransform) {
        const { scaleX, scaleY, centerX, centerY } = modelTransform;
        displayMesh.scale.set(scaleX, scaleY, 1);
        displayMesh.position.set(centerX * (1 - scaleX), centerY * (1 - scaleY), 0);
      }
      this.meshGroup.add(displayMesh);
    }
    this.emptyState.hidden = true;
    if (frame) this.frameBounds(bounds);
  }

  setPieces(pieces, bounds, { frame = true } = {}) {
    this.setPieceSelection(null, { immediate: true });
    this.focusRenderer.invalidate();
    this.clearGroup(this.meshGroup);
    this.pieceMeshes = [];
    this.piecePointer = null;
    this.selectedPieceIndex = null;
    this.bounds = bounds;
    this.spacingAmount = 0;

    const geometries = pieces.map(({ positions }) => {
      const geometry = new THREE.BufferGeometry();
      geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3));
      geometry.computeBoundingBox();
      geometry.boundingSphere = geometry.boundingBox.getBoundingSphere(new THREE.Sphere());
      return geometry;
    });
    const modelCenter = this.boundsCenter(bounds);

    geometries.forEach((geometry, index) => {
      const color = this.pieceColorsEnabled ? PIECE_COLORS[index % PIECE_COLORS.length] : MODEL_COLOR;
      const material = new THREE.MeshStandardMaterial({
        color,
        emissive: color,
        emissiveIntensity: 0.25,
        roughness: 0.55,
        metalness: 0.04,
        flatShading: true,
      });
      const displayMesh = new THREE.Mesh(geometry, material);
      displayMesh.userData.baseColor = color;
      displayMesh.userData.pieceIndex = index;
      const center = geometry.boundingBox.getCenter(new THREE.Vector3());
      displayMesh.userData.originalCenter = center;
      displayMesh.userData.spacingOffset = new THREE.Vector3(center.x - modelCenter.x, center.y - modelCenter.y, 0);
      this.pieceMeshes.push(displayMesh);
      this.meshGroup.add(displayMesh);
    });
    this.emptyState.hidden = pieces.length > 0;
    if (frame) this.frameBounds(bounds);
  }

  setPieceColors(enabled) {
    this.pieceColorsEnabled = Boolean(enabled);
    for (const [index, piece] of this.pieceMeshes.entries()) {
      const color = this.pieceColorsEnabled ? PIECE_COLORS[index % PIECE_COLORS.length] : MODEL_COLOR;
      piece.userData.baseColor = color;
      piece.material.color.setHex(color);
      piece.material.emissive.setHex(color);
    }
    this.focusRenderer.invalidate();
  }

  setPieceVisibility(index, visible) {
    const piece = this.pieceMeshes[index];
    if (!piece) return;
    if (piece.visible === visible) return;
    piece.visible = visible;
    this.focusRenderer.invalidate();
    if (!visible && (this.selectedPieceIndex === index || this.visualPieceIndex === index)) {
      this.setPieceSelection(null, { immediate: true });
    }
  }

  setPieceSelection(index, { immediate = false } = {}) {
    const nextIndex = Number.isInteger(index) && this.pieceMeshes[index]?.visible ? index : null;
    if (!immediate && nextIndex === this.selectedPieceIndex) return;
    if (this.inspectionTransition) this.updateInspectionTransition(performance.now(), this.reducedMotion.matches);
    this.cancelPiecePointer();
    this.selectedPieceIndex = nextIndex;
    this.inspectLegend.hidden = nextIndex === null;
    this.normalLegend.hidden = nextIndex !== null;

    if (immediate) {
      const previous = this.pieceMeshes[this.visualPieceIndex];
      if (previous) {
        previous.quaternion.identity();
        previous.scale.setScalar(1);
      }
      this.visualPieceIndex = nextIndex;
      this.inspectionTransition = null;
      this.focusAmount = nextIndex === null ? 0 : 1;
      this.controls.enabled = nextIndex === null && !this.overlayDrag;
      this.applySpacingTransforms();
      this.focusRenderer.invalidate();
      return;
    }

    this.controls.enabled = false;
    if (this.visualPieceIndex === null && nextIndex !== null) {
      this.visualPieceIndex = nextIndex;
      this.startInspectionTransition('in');
    } else if (this.visualPieceIndex === nextIndex) {
      this.startInspectionTransition('in');
    } else if (this.inspectionTransition?.direction !== 'out') {
      this.startInspectionTransition('out');
    }
    this.focusRenderer.invalidate();
  }

  startInspectionTransition(direction) {
    const piece = this.pieceMeshes[this.visualPieceIndex];
    if (!piece) return;
    this.inspectionTransition = {
      index: this.visualPieceIndex,
      direction,
      started: null,
      position: piece.position.clone(),
      rotation: piece.quaternion.clone(),
      scale: piece.scale.x,
      focusAmount: this.focusAmount,
    };
    if (this.reducedMotion.matches) this.updateInspectionTransition(performance.now(), true);
  }

  setInspectionInsetRight(inset) {
    const next = Number.isFinite(inset) ? Math.max(0, inset) : 0;
    if (next === this.inspectionInsetRight) return;
    this.inspectionInsetRight = next;
    if (this.selectedPieceIndex !== null) this.applySpacingTransforms();
  }

  inspectionPosition(piece, target) {
    const radius = piece.geometry.boundingSphere.radius;
    const halfVertical = THREE.MathUtils.degToRad(this.camera.fov / 2);
    const width = Math.max(1, this.canvas.clientWidth);
    const inset = Math.min(this.inspectionInsetRight, width * 0.75);
    const available = (width - inset) / width;
    const halfHorizontal = Math.atan(Math.tan(halfVertical) * this.camera.aspect * available);
    const fitDepth = radius * 1.1 / Math.sin(Math.min(halfVertical, halfHorizontal));
    const depth = Math.max(this.camera.near + radius * piece.scale.x, fitDepth);
    target.copy(this.camera.position).addScaledVector(this.selectionDirection, -depth);
    const offset = -inset / width * depth * Math.tan(halfVertical) * this.camera.aspect;
    target.addScaledVector(this.inspectionRight.set(1, 0, 0).applyQuaternion(this.camera.quaternion), offset);
    return target.sub(this.transitionCenter.copy(piece.userData.originalCenter).multiply(piece.scale).applyQuaternion(piece.quaternion));
  }

  updateInspectionTransition(now, immediate = false) {
    const transition = this.inspectionTransition;
    if (!transition) return;
    if (transition.started === null && !immediate) return;
    const piece = this.pieceMeshes[transition.index];
    if (!piece) { this.inspectionTransition = null; this.visualPieceIndex = null; return; }
    const t = immediate || this.reducedMotion.matches ? 1 : THREE.MathUtils.clamp((now - transition.started) / INSPECTION_TRANSITION_MS, 0, 1);
    const eased = t * t * (3 - 2 * t);
    this.focusAmount = THREE.MathUtils.lerp(transition.focusAmount, transition.direction === 'in' ? 1 : 0, eased);
    if (transition.direction === 'in') {
      this.camera.updateMatrixWorld();
      this.camera.getWorldDirection(this.selectionDirection).negate();
      this.inspectionPosition(piece, this.transitionTarget);
    } else {
      piece.quaternion.slerpQuaternions(transition.rotation, this.identityRotation, eased);
      piece.scale.setScalar(THREE.MathUtils.lerp(transition.scale, 1, eased));
      this.transitionTarget.copy(piece.userData.spacingOffset).multiplyScalar(this.spacingAmount);
    }
    piece.position.lerpVectors(transition.position, this.transitionTarget, eased);
    if (t < 1) return;
    this.inspectionTransition = null;
    if (transition.direction === 'out') {
      this.visualPieceIndex = null;
      if (this.selectedPieceIndex !== null && this.pieceMeshes[this.selectedPieceIndex]?.visible) {
        this.visualPieceIndex = this.selectedPieceIndex;
        this.startInspectionTransition('in');
      } else {
        this.controls.enabled = !this.overlayDrag;
      }
      this.focusRenderer.invalidate();
    }
    this.applySpacingTransforms();
  }

  setPieceStates({ visible, selectedIndex }) {
    visible?.forEach((isVisible, index) => this.setPieceVisibility(index, isVisible));
    this.setPieceSelection(selectedIndex ?? null);
  }

  setSpacing(amount) {
    if (!Number.isFinite(amount)) return;
    this.spacingAmount = THREE.MathUtils.clamp(amount, 0, 1);
    this.applySpacingTransforms();
    this.focusRenderer.invalidate();
  }

  boundsCenter(bounds) {
    return new THREE.Vector3(
      (bounds.min[0] + bounds.max[0]) / 2,
      (bounds.min[1] + bounds.max[1]) / 2,
      (bounds.min[2] + bounds.max[2]) / 2,
    );
  }

  applySpacingTransforms() {
    this.camera.updateMatrixWorld();
    this.camera.getWorldDirection(this.selectionDirection).negate();
    for (const [index, piece] of this.pieceMeshes.entries()) {
      if (this.inspectionTransition?.index === index) continue;
      piece.position.copy(piece.userData.spacingOffset).multiplyScalar(this.spacingAmount);
      if (index === this.selectedPieceIndex && index === this.visualPieceIndex) {
        this.inspectionPosition(piece, piece.position);
      }
    }
  }

  createCutTrail(spec) {
    const size = new THREE.Vector3().fromArray(spec.bounds.max).sub(new THREE.Vector3().fromArray(spec.bounds.min));
    const extent = Math.max(size.x, size.y, size.z, 1);
    const width = Number.isFinite(spec.clearance) && spec.clearance > 0 ? spec.clearance : extent * 0.001;
    const segments = [];
    let total = 0;
    for (const edge of spec.graph.edges) {
      if (!edge.knife) continue;
      const a = spec.graph.points[edge.a], b = spec.graph.points[edge.b];
      if (!a || !b) continue;
      const length = Math.hypot(b[0] - a[0], b[1] - a[1]);
      if (!Number.isFinite(length) || length === 0) continue;
      segments.push({ a, b, length, start: total });
      total += length;
    }
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.BufferAttribute(new Float32Array(segments.length * 18), 3).setUsage(THREE.DynamicDrawUsage));
    geometry.setDrawRange(0, 0);
    const core = new THREE.Mesh(geometry, new THREE.MeshBasicMaterial({
      color: 0x000000, depthWrite: false, side: THREE.DoubleSide,
    }));
    core.frustumCulled = false;
    return { segments, total, width, z: this.overlayZ(spec.bounds), trailGeometry: geometry, core };
  }

  updateCutTrail(trail, fraction) {
    const positions = trail.trailGeometry.attributes.position;
    const distance = trail.total * fraction;
    let count = 0, endpoint = null;
    for (const segment of trail.segments) {
      if (distance <= segment.start) break;
      const t = Math.min(1, (distance - segment.start) / segment.length);
      const x = THREE.MathUtils.lerp(segment.a[0], segment.b[0], t);
      const y = THREE.MathUtils.lerp(segment.a[1], segment.b[1], t);
      const dx = -(segment.b[1] - segment.a[1]) / segment.length * trail.width / 2;
      const dy = (segment.b[0] - segment.a[0]) / segment.length * trail.width / 2;
      const ax = segment.a[0], ay = segment.a[1], z = trail.z;
      positions.setXYZ(count++, ax + dx, ay + dy, z);
      positions.setXYZ(count++, ax - dx, ay - dy, z);
      positions.setXYZ(count++, x + dx, y + dy, z);
      positions.setXYZ(count++, x + dx, y + dy, z);
      positions.setXYZ(count++, ax - dx, ay - dy, z);
      positions.setXYZ(count++, x - dx, y - dy, z);
      endpoint = { x, y };
    }
    positions.needsUpdate = true;
    trail.trailGeometry.setDrawRange(0, count);
    return endpoint;
  }

  clearCutMarks() {
    if (!this.cutMarks) return;
    this.cutMarks.removeFromParent();
    this.cutMarks.geometry.dispose();
    this.cutMarks.material.dispose();
    this.cutMarks = null;
    this.focusRenderer.invalidate();
  }

  retainCutTrail(trail) {
    this.clearCutMarks();
    this.updateCutTrail(trail, 1);
    trail.core.removeFromParent();
    this.scene.add(trail.core);
    this.cutMarks = trail.core;
    this.focusRenderer.invalidate();
  }


  startCutAnimation(spec) {
    this.cancelCutAnimation();
    this.dismissInspection();
    this.setPieceSelection(null, { immediate: true });
    this.cancelOverlayInteraction();
    this.cancelPiecePointer();
    if (this.reducedMotion.matches) {
      this.pendingCutSpec = spec;
      return;
    }

    // Consume pending orbit damping without moving the view at the start.
    const initialPosition = this.camera.position.clone();
    const initialQuaternion = this.camera.quaternion.clone();
    const initialTarget = this.controls.target.clone();
    const damping = this.controls.enableDamping;
    this.controls.enableDamping = false;
    this.controls.update();
    this.controls.enableDamping = damping;
    this.camera.position.copy(initialPosition);
    this.camera.quaternion.copy(initialQuaternion);
    this.controls.target.copy(initialTarget);
    const center = this.boundsCenter(spec.bounds);
    const size = new THREE.Vector3().fromArray(spec.bounds.max).sub(new THREE.Vector3().fromArray(spec.bounds.min));
    const extent = Math.max(size.x, size.y, size.z, 1);
    const plateWidth = Math.max(size.x * 1.2, extent * 0.01);
    const plateHeight = Math.max(size.y * 1.2, extent * 0.01);
    const plateDepth = extent * 0.015;
    const pivot = new THREE.Group();
    pivot.position.copy(center);
    const content = new THREE.Group();
    content.position.copy(center).negate();
    pivot.add(content);
    this.scene.add(pivot);
    this.scene.remove(this.meshGroup);
    content.add(this.meshGroup);

    const plate = new THREE.Mesh(
      new THREE.BoxGeometry(plateWidth, plateHeight, plateDepth),
      new THREE.MeshStandardMaterial({ color: 0x48515b, metalness: 0.8, roughness: 0.38, transparent: true, opacity: 0 }),
    );
    plate.position.set(center.x - plateWidth * 1.2, center.y, spec.bounds.min[2] - plateDepth * 0.6);
    content.add(plate);

    const { segments, total, width, z, trailGeometry, core } = this.createCutTrail(spec);
    const gaps = [];
    for (let i = 1; i < segments.length; i++) {
      const previous = segments[i - 1], next = segments[i];
      if (previous.b[0] !== next.a[0] || previous.b[1] !== next.a[1]) {
        gaps.push({ distance: next.start, next: next.a });
      }
    }
    const heatCells = [];
    for (const segment of segments) {
      for (let i = 0; i < 12; i++) {
        heatCells.push({ segment, start: segment.start + segment.length * i / 12,
          end: segment.start + segment.length * (i + 1) / 12, born: null });
      }
    }
    const glowGeometry = new THREE.BufferGeometry();
    glowGeometry.setAttribute('position', new THREE.BufferAttribute(new Float32Array(heatCells.length * 36), 3).setUsage(THREE.DynamicDrawUsage));
    glowGeometry.setAttribute('color', new THREE.BufferAttribute(new Float32Array(heatCells.length * 36), 3).setUsage(THREE.DynamicDrawUsage));
    glowGeometry.setDrawRange(0, 0);
    const glow = new THREE.Mesh(glowGeometry, new THREE.MeshBasicMaterial({
      vertexColors: true, transparent: true, opacity: 0.8, blending: THREE.AdditiveBlending,
      depthWrite: false, side: THREE.DoubleSide, toneMapped: false,
    }));
    glow.layers.enable(31);
    core.frustumCulled = false;
    glow.frustumCulled = false;
    content.add(glow, core);
    const beamGeometry = new THREE.BufferGeometry();
    beamGeometry.setAttribute('position', new THREE.BufferAttribute(new Float32Array(6), 3).setUsage(THREE.DynamicDrawUsage));
    const beam = new THREE.Line(beamGeometry, new THREE.LineBasicMaterial({
      color: new THREE.Color(0xffb17a).multiplyScalar(2), transparent: true, opacity: 0.9,
      blending: THREE.AdditiveBlending, depthWrite: false, toneMapped: false,
    }));
    beam.layers.enable(31);
    beam.visible = false;
    beam.frustumCulled = false;
    content.add(beam);
    const particleCount = 48;
    const particleGeometry = new THREE.BufferGeometry();
    particleGeometry.setAttribute('position', new THREE.BufferAttribute(new Float32Array(particleCount * 6), 3).setUsage(THREE.DynamicDrawUsage));
    particleGeometry.setAttribute('color', new THREE.BufferAttribute(new Float32Array(particleCount * 6), 3).setUsage(THREE.DynamicDrawUsage));
    particleGeometry.setDrawRange(0, 0);
    const particles = new THREE.LineSegments(particleGeometry, new THREE.LineBasicMaterial({
      color: new THREE.Color(0xffa040).multiplyScalar(2.5), vertexColors: true, transparent: true, opacity: 0.95,
      blending: THREE.AdditiveBlending, depthWrite: false, toneMapped: false,
    }));
    particles.layers.enable(31);
    particles.frustumCulled = false;
    content.add(particles);
    const dustCount = 128;
    const dustGeometry = new THREE.BufferGeometry();
    dustGeometry.setAttribute('position', new THREE.BufferAttribute(new Float32Array(dustCount * 3), 3).setUsage(THREE.DynamicDrawUsage));
    dustGeometry.setAttribute('color', new THREE.BufferAttribute(new Float32Array(dustCount * 3), 3).setUsage(THREE.DynamicDrawUsage));
    dustGeometry.setDrawRange(0, 0);
    const dust = new THREE.Points(dustGeometry, new THREE.PointsMaterial({
      color: 0xffffff, vertexColors: true, size: extent * 0.004,
      transparent: true, opacity: 0.6, blending: THREE.AdditiveBlending, depthWrite: false, toneMapped: false,
    }));
    dust.layers.enable(31);
    dust.frustumCulled = false;
    content.add(dust);
    const impactLight = new THREE.PointLight(0xff7132, 0.3 * extent * extent, extent * 0.55, 2);
    impactLight.visible = false;
    content.add(impactLight);
    const saved = {
      position: this.camera.position.clone(), quaternion: this.camera.quaternion.clone(),
      target: this.controls.target.clone(), near: this.camera.near, far: this.camera.far,
      controlsEnabled: this.controls.enabled, overlayVisible: this.overlayGroup.visible,
    };
    this.controls.enabled = false;
    this.overlayGroup.visible = false;
    const radius = Math.max(Math.hypot(plateWidth / 2, plateHeight / 2, size.z / 2 + plateDepth), 1);
    const halfVertical = THREE.MathUtils.degToRad(this.camera.fov / 2);
    const halfAngle = Math.min(halfVertical, Math.atan(Math.tan(halfVertical) * this.camera.aspect));
    // Lay the work on an upward-facing table and view it from above the near edge.
    const direction = new THREE.Vector3(0.3, 0.9, 1.7).normalize();
    const distance = Math.max(this.camera.position.distanceTo(center), radius * 1.1 / Math.sin(halfAngle));
    const cutPosition = center.clone().addScaledVector(direction, distance);
    const cutQuaternion = new THREE.Quaternion();
    // Widen clipping planes without changing the saved view; camera motion starts
    // on the first animation frame rather than jumping to the fitted position.
    this.camera.near = Math.min(this.camera.near, Math.max(0.001, (distance - radius) * 0.5));
    this.camera.far = Math.max(this.camera.far, distance + radius * 2, saved.position.distanceTo(center) + radius * 2);
    this.camera.updateProjectionMatrix();
    const started = performance.now();
    this.cutAnimation = {
      spec, pivot, content, plate, trailGeometry, core, glow, beam, particleGeometry, particles,
      dust, dustGeometry, dustCount, impactLight, heatCells,
      segments, gaps, gapIndex: 0, gapTransition: null, total, width, extent, z, saved, started, center, radius, direction, cutPosition, cutQuaternion, plateWidth, fraction: 0,
      cameraOffset: new THREE.Vector3(), cameraPosition: new THREE.Vector3(),
      cameraMatrix: new THREE.Matrix4(), orbitAxis: new THREE.Vector3(0, 1, 0),
      beamOrigin: new THREE.Vector3(), beamAxis: new THREE.Vector3(), cameraForward: new THREE.Vector3(),
      progressFrom: 0, progressTarget: 0, progressStarted: started,
      progressDuration: 300, lastProgressAt: null, predictionRate: 0, predictionAt: started,
      lastFrameAt: started,
      particleSlots: Array.from({ length: particleCount }, () => ({ born: -Infinity, x: 0, y: 0, vx: 0, vy: 0, vz: 0 })),
      dustSlots: Array.from({ length: dustCount }, (_, i) => {
        // Unrelated phases and speeds avoid a synchronized rising column.
        const random = (salt) => {
          const n = Math.sin((i + 1) * salt) * 43758.5453;
          return n - Math.floor(n);
        };
        return { active: false, baseX: 0, baseY: 0, currentX: 0, currentY: 0, height: 0, pathDistance: 0,
          x: random(78.233) * Math.PI * 2, y: random(34.351) * Math.PI * 2,
          z: random(45.164) * Math.PI * 2, speed: 0.0004 + random(93.989) * 0.0006 };
      }),
      dustInitialized: false, lastDustDistance: 0, nextParticle: 0, lastEmission: 0, finishing: false, resolve: null,
    };
    this.focusRenderer.setBloomEnabled(true);
    this.focusRenderer.invalidate();
  }

  setCutAnimationProgress(fraction) {
    const animation = this.cutAnimation;
    if (!animation || animation.finishing || !Number.isFinite(fraction)) return;
    const target = THREE.MathUtils.clamp(fraction, 0, 1);
    if (target <= animation.progressTarget) return;
    const now = performance.now();
    this.updateCutAnimation(now);
    const interval = Math.max(300, now - (animation.lastProgressAt ?? animation.started));
    animation.predictionRate = (target - animation.progressTarget) / interval;
    animation.predictionAt = Math.max(now, animation.started + CUT_ENTRANCE_MS);
    animation.progressFrom = animation.fraction;
    animation.progressTarget = target;
    animation.progressDuration = THREE.MathUtils.clamp(interval, 300, 4000);
    animation.lastProgressAt = now;
    animation.progressStarted = Math.max(now, animation.started + CUT_ENTRANCE_MS);
  }

  finishCutAnimation() {
    const animation = this.cutAnimation;
    if (!animation) {
      if (this.pendingCutSpec) {
        this.retainCutTrail(this.createCutTrail(this.pendingCutSpec));
        this.pendingCutSpec = null;
      }
      return Promise.resolve();
    }
    if (animation.finishPromise) return animation.finishPromise;
    if (document.hidden || this.reducedMotion.matches) {
      this.completeCutAnimation();
      return Promise.resolve();
    }
    this.updateCutAnimation(performance.now());
    animation.finishing = true;
    animation.progressFrom = animation.fraction;
    animation.progressTarget = 1;
    animation.progressStarted = Math.max(performance.now(), animation.started + CUT_ENTRANCE_MS);
    animation.finishPromise = new Promise((resolve) => { animation.resolve = resolve; });
    return animation.finishPromise;
  }

  completeCutAnimation() {
    const animation = this.cutAnimation;
    if (!animation) return;
    this.retainCutTrail(animation);
    this.disposeCutAnimation(animation, true);
  }

  cancelCutAnimation() {
    this.pendingCutSpec = null;
    this.clearCutMarks();
    const animation = this.cutAnimation;
    if (!animation) return;
    this.disposeCutAnimation(animation, false);
  }

  disposeCutAnimation(animation, retainTrail) {
    this.cutAnimation = null;
    animation.content.remove(this.meshGroup);
    this.scene.add(this.meshGroup);
    this.scene.remove(animation.pivot);
    animation.plate.geometry.dispose();
    animation.plate.material.dispose();
    if (!retainTrail) {
      animation.trailGeometry.dispose();
      animation.core.material.dispose();
    }
    animation.glow.geometry.dispose();
    animation.glow.material.dispose();
    animation.beam.geometry.dispose();
    animation.beam.material.dispose();
    animation.particleGeometry.dispose();
    animation.particles.material.dispose();
    animation.dustGeometry.dispose();
    animation.dust.material.dispose();
    this.focusRenderer.setBloomEnabled(false);
    this.overlayGroup.visible = animation.saved.overlayVisible;
    this.camera.position.copy(animation.saved.position);
    this.camera.quaternion.copy(animation.saved.quaternion);
    this.camera.near = animation.saved.near;
    this.camera.far = animation.saved.far;
    this.camera.updateProjectionMatrix();
    this.controls.target.copy(animation.saved.target);
    this.controls.enabled = animation.saved.controlsEnabled;
    this.focusRenderer.invalidate();
    animation.resolve?.();
  }

  updateCutAnimation(now) {
    const a = this.cutAnimation;
    if (!a) return;
    const smooth = (t) => t * t * (3 - 2 * t);
    const pose = smooth(THREE.MathUtils.clamp((now - a.started) / CUT_ENTRANCE_MS, 0, 1));
    const previousFraction = a.fraction;
    const duration = a.finishing && a.progressFrom < 1 ? 500 : a.finishing ? 300 : a.progressDuration;
    const progress = THREE.MathUtils.clamp((now - a.progressStarted) / duration, 0, 1);
    let nextFraction = THREE.MathUtils.lerp(a.progressFrom, a.progressTarget, progress);
    if (!a.finishing && a.progressTarget > 0 && a.progressTarget < 1 && now - a.predictionAt >= a.progressDuration) {
      const elapsed = Math.max(0, now - a.predictionAt - a.progressDuration);
      const predicted = a.progressTarget + 0.12 * (1 - Math.exp(-a.predictionRate * elapsed / 0.12));
      nextFraction = Math.max(nextFraction, Math.min(0.95, predicted));
    }
    nextFraction = Math.max(a.fraction, nextFraction);
    let transition = a.gapTransition;
    if (transition && now - transition.started >= 220) {
      a.gapIndex++;
      a.gapTransition = transition = null;
    }
    const gap = a.gaps[a.gapIndex];
    if (!transition && gap && nextFraction * a.total > gap.distance) {
      a.gapTransition = transition = { gap, started: now };
    }
    a.fraction = transition ? transition.gap.distance / a.total : nextFraction;
    if (a.finishing && progress === 1 && a.fraction === 1 && !transition && now >= a.started + CUT_ENTRANCE_MS && !a.returnStarted) a.returnStarted = now;
    const returning = a.returnStarted ? smooth(THREE.MathUtils.clamp((now - a.returnStarted) / 450, 0, 1)) : 0;
    const amount = pose * (1 - returning);
    a.pivot.rotation.x = THREE.MathUtils.degToRad(-65) * amount;
    a.plate.position.x = a.center.x - a.plateWidth * 1.2 * (1 - amount);
    a.plate.material.opacity = amount;
    // A slow, small orbit keeps the cutting view alive without affecting the
    // user's saved camera or moving the subject out of its fitted sphere.
    const sway = Math.sin(Math.max(0, now - a.started - CUT_ENTRANCE_MS) * 0.0007) * 0.045;
    a.cameraOffset.copy(a.cutPosition).sub(a.center).applyAxisAngle(a.orbitAxis, sway);
    a.cameraPosition.copy(a.center).add(a.cameraOffset);
    a.cutQuaternion.setFromRotationMatrix(a.cameraMatrix.lookAt(a.cameraPosition, a.center, this.camera.up));
    this.camera.position.lerpVectors(a.saved.position, a.cameraPosition, amount);
    this.camera.quaternion.slerpQuaternions(a.saved.quaternion, a.cutQuaternion, amount);
    this.controls.target.lerpVectors(a.saved.target, a.center, amount);
    let endpoint = this.updateCutTrail(a, a.fraction);
    const glowPositions = a.glow.geometry.attributes.position;
    const glowColors = a.glow.geometry.attributes.color;
    const distance = a.total * a.fraction;
    let glowCount = 0;
    let beamPower = 1;
    if (transition) {
      const elapsed = Math.max(0, now - transition.started);
      if (elapsed < 70) beamPower = 1 - elapsed / 70;
      else {
        endpoint = { x: transition.gap.next[0], y: transition.gap.next[1] };
        beamPower = elapsed < 140 ? 0 : Math.min(1, (elapsed - 140) / 80);
      }
    }
    for (const cell of a.heatCells) {
      if (distance <= cell.start) break;
      const segment = cell.segment;
      if (cell.born === null) {
        const span = (a.fraction - previousFraction) * a.total;
        const crossing = span > 0 ? THREE.MathUtils.clamp((cell.start - previousFraction * a.total) / span, 0, 1) : 1;
        cell.born = THREE.MathUtils.lerp(a.lastFrameAt, now, crossing);
      }
      const heat = Math.max(0, 1 - (now - cell.born) / 2200);
      const t0 = (cell.start - segment.start) / segment.length;
      const t1 = (Math.min(distance, cell.end) - segment.start) / segment.length;
      const ax = THREE.MathUtils.lerp(segment.a[0], segment.b[0], t0);
      const ay = THREE.MathUtils.lerp(segment.a[1], segment.b[1], t0);
      const x = THREE.MathUtils.lerp(segment.a[0], segment.b[0], t1);
      const y = THREE.MathUtils.lerp(segment.a[1], segment.b[1], t1);
      const glowHalfWidth = Math.max(a.width * 0.7, a.extent * 0.003);
      const dx = -(segment.b[1] - segment.a[1]) / segment.length * glowHalfWidth;
      const dy = (segment.b[0] - segment.a[0]) / segment.length * glowHalfWidth;
      // Feather the edges of the hot strip into the additive background.
      const first = glowCount;
      glowPositions.setXYZ(glowCount++, ax + dx, ay + dy, a.z);
      glowPositions.setXYZ(glowCount++, ax, ay, a.z);
      glowPositions.setXYZ(glowCount++, x + dx, y + dy, a.z);
      glowPositions.setXYZ(glowCount++, x + dx, y + dy, a.z);
      glowPositions.setXYZ(glowCount++, ax, ay, a.z);
      glowPositions.setXYZ(glowCount++, x, y, a.z);
      glowPositions.setXYZ(glowCount++, ax, ay, a.z);
      glowPositions.setXYZ(glowCount++, ax - dx, ay - dy, a.z);
      glowPositions.setXYZ(glowCount++, x, y, a.z);
      glowPositions.setXYZ(glowCount++, x, y, a.z);
      glowPositions.setXYZ(glowCount++, ax - dx, ay - dy, a.z);
      glowPositions.setXYZ(glowCount++, x - dx, y - dy, a.z);
      for (let i = 0; i < 12; i++) {
        const intensity = i === 1 || i === 4 || i === 5 || i === 6 || i === 8 || i === 9 ? 1 : 0;
        glowColors.setXYZ(first + i, heat * 2 * intensity, heat * heat * 0.8 * intensity, heat * heat * heat * 0.3 * intensity);
      }
    }
    glowPositions.needsUpdate = true;
    glowColors.needsUpdate = true;
    a.glow.geometry.setDrawRange(0, glowCount);
    a.beam.material.opacity = 0.9 * beamPower;
    a.beam.visible = !!endpoint && !a.returnStarted && beamPower > 0;
    a.impactLight.visible = a.beam.visible;
    a.impactLight.intensity = 0.3 * a.extent * a.extent * beamPower;
    if (endpoint) a.impactLight.position.set(endpoint.x, endpoint.y, a.z + a.extent * 0.02);
    let beamLength = 0;
    if (endpoint) {
      const beam = a.beam.geometry.attributes.position;
      beam.setXYZ(0, endpoint.x, endpoint.y, a.z);
      // Extend through the camera plane, even as the camera or endpoint moves.
      a.content.updateWorldMatrix(true, false);
      a.beamOrigin.set(endpoint.x, endpoint.y, a.z).applyMatrix4(a.content.matrixWorld);
      a.beamAxis.set(0, 0, 1).transformDirection(a.content.matrixWorld);
      a.cameraForward.set(0, 0, -1).applyQuaternion(this.camera.quaternion);
      const depth = a.beamOrigin.sub(this.camera.position).dot(a.cameraForward);
      const towardCamera = -a.beamAxis.dot(a.cameraForward);
      beamLength = Math.max(a.extent * 0.8, (depth + a.extent * 0.1) / Math.max(0.05, towardCamera));
      beam.setXYZ(1, endpoint.x, endpoint.y, a.z + beamLength);
      beam.needsUpdate = true;
    }
    const dustPositions = a.dustGeometry.attributes.position;
    const dustColors = a.dustGeometry.attributes.color;
    if (a.beam.visible) {
      const radius = a.extent * 0.2;
      // Seed the illuminated volume once; then recycle motes along the
      // distance the beam traveled, at the same fixed lead ahead of its path.
      const lead = a.extent * 0.12;
      const first = !a.dustInitialized;
      const spawnStart = first ? Math.max(0, distance - radius)
        : Math.max(distance - radius, a.lastDustDistance + lead);
      const spawnEnd = Math.min(a.total, distance + lead);
      let available = 0;
      for (const mote of a.dustSlots) {
        const time = now * mote.speed;
        mote.currentX = mote.baseX + Math.sin(time + mote.x) * a.extent * 0.006;
        mote.currentY = mote.baseY + Math.sin(time * 0.73 + mote.y) * a.extent * 0.006;
        if (mote.active && distance >= mote.pathDistance &&
            (distance > mote.pathDistance + radius || Math.hypot(mote.currentX - endpoint.x, mote.currentY - endpoint.y) >= radius)) mote.active = false;
        if (!mote.active) available++;
      }
      let spawned = 0, segmentIndex = 0;
      for (let i = 0; i < a.dustCount; i++) {
        const mote = a.dustSlots[i], time = now * mote.speed;
        let x = mote.currentX, y = mote.currentY;
        if (!mote.active && (first || spawnEnd > spawnStart)) {
          let pathDistance;
          if (first) {
            const angle = Math.random() * Math.PI * 2;
            const offset = Math.sqrt(Math.random()) * radius * 0.65;
            x = endpoint.x + Math.cos(angle) * offset;
            y = endpoint.y + Math.sin(angle) * offset;
            pathDistance = distance;
          } else {
            pathDistance = THREE.MathUtils.lerp(spawnStart, spawnEnd, (spawned++ + 0.5) / available);
            while (segmentIndex + 1 < a.segments.length &&
                pathDistance >= a.segments[segmentIndex].start + a.segments[segmentIndex].length) segmentIndex++;
            const segment = a.segments[segmentIndex];
            const t = (pathDistance - segment.start) / segment.length;
            const offset = (Math.random() - 0.5) * radius * 0.4;
            const nx = -(segment.b[1] - segment.a[1]) / segment.length;
            const ny = (segment.b[0] - segment.a[0]) / segment.length;
            x = THREE.MathUtils.lerp(segment.a[0], segment.b[0], t) + nx * offset;
            y = THREE.MathUtils.lerp(segment.a[1], segment.b[1], t) + ny * offset;
          }
          mote.baseX = x - Math.sin(time + mote.x) * a.extent * 0.006;
          mote.baseY = y - Math.sin(time * 0.73 + mote.y) * a.extent * 0.006;
          mote.height = (0.08 + Math.random() * 0.78) * beamLength;
          mote.pathDistance = pathDistance;
          mote.active = true;
        }
        if (!mote.active) {
          dustColors.setXYZ(i, 0, 0, 0);
          continue;
        }
        const light = Math.max(0, 1 - Math.hypot(x - endpoint.x, y - endpoint.y) / radius);
        const intensity = light * light * 0.85 * beamPower;
        dustPositions.setXYZ(i, x, y, a.z + mote.height + Math.sin(time * 0.57 + mote.z) * a.extent * 0.025);
        dustColors.setXYZ(i, intensity, intensity * 0.54, intensity * 0.26);
      }
      a.dustInitialized = true;
      a.lastDustDistance = distance;
      dustPositions.needsUpdate = true;
      dustColors.needsUpdate = true;
    }
    a.dustGeometry.setDrawRange(0, a.beam.visible ? a.dustCount : 0);
    if (endpoint) {
      if (a.beam.visible && beamPower >= 0.5 && (!transition || now - transition.started >= 140) &&
          a.fraction < 1 && now - a.lastEmission >= 35) {
        const particle = a.particleSlots[a.nextParticle++ % a.particleSlots.length];
        const angle = a.nextParticle * 2.4;
        Object.assign(particle, { born: now, x: endpoint.x, y: endpoint.y,
          vx: Math.cos(angle) * a.extent * 0.00032, vy: Math.sin(angle) * a.extent * 0.00032,
          vz: a.extent * (0.00072 + (a.nextParticle % 3) * 0.000075) });
        a.lastEmission = now;
      }
    }
    const particles = a.particleGeometry.attributes.position;
    const particleColors = a.particleGeometry.attributes.color;
    let active = 0;
    for (const particle of a.particleSlots) {
      const age = now - particle.born;
      if (age < 0 || age > 600 || a.returnStarted) continue;
      const gravity = a.extent * 0.0000045;
      const tail = Math.max(0, age - 35);
      const tailHeight = sparkHeight(tail, particle.vz, gravity);
      const headHeight = sparkHeight(age, particle.vz, gravity);
      const fade = Math.max(0, 1 - age / 600);
      particleColors.setXYZ(active, fade * 0.4, fade * 0.4, fade * 0.4);
      particles.setXYZ(active++, particle.x + particle.vx * tail, particle.y + particle.vy * tail, a.z + Math.max(0, tailHeight));
      particleColors.setXYZ(active, fade, fade, fade);
      particles.setXYZ(active++, particle.x + particle.vx * age, particle.y + particle.vy * age, a.z + Math.max(0, headHeight));
    }
    particles.needsUpdate = true;
    particleColors.needsUpdate = true;
    a.particleGeometry.setDrawRange(0, active);
    a.lastFrameAt = now;
    this.focusRenderer.invalidate();
    if (returning === 1) this.completeCutAnimation();
  }

  setPreparedCut(spec, { editable = true } = {}) {
    this.focusRenderer.invalidate();
    if (!spec) {
      this.cancelOverlayInteraction();
      this.clearGroup(this.overlayGroup);
      this.overlayHandles = [];
      this.overlayModelId = null;
      return;
    }
    if (!editable || (this.overlayModelId !== null && this.overlayModelId !== spec.modelId)) {
      this.cancelOverlayInteraction();
    }
    this.overlayModelId = spec.modelId;
    this.clearGroup(this.overlayGroup);
    this.overlayHandles = [];
    this.overlayTransform = { ...spec.svgTransform };
    const { bounds, graph } = spec;
    this.bounds = bounds;
    const z = this.overlayZ(bounds);
    this.overlayPlane.constant = -z;
    const worldPoint = (index) => graph.points[index];
    const paths = graph.edges.filter((edge) => edge.knife).map((edge) => ({
      points: [worldPoint(edge.a), worldPoint(edge.b)],
    }));
    for (const path of paths) {
      const geometry = new THREE.BufferGeometry().setFromPoints(path.points.map(([x, y]) => new THREE.Vector3(x, y, z)));
      this.overlayGroup.add(new THREE.Line(geometry, new THREE.LineBasicMaterial({ color: 0xff4d6d })));
    }
    // These are the cutter's canonical rings, not independently widened preview strokes.
    if (spec.bufferContours.length) {
      const isClockWise = THREE.ShapeUtils.isClockWise;
      const outers = [];
      const holes = [];
      for (const ring of spec.bufferContours) {
        const points = ring.map(([x, y]) => new THREE.Vector2(x, y));
        if (isClockWise(points)) holes.push(points);
        else outers.push(new THREE.Shape(points));
      }
      for (const hole of holes) {
        const owner = outers.filter((shape) => this.ringContains(shape.getPoints(), hole[0]))
          .sort((a, b) => Math.abs(THREE.ShapeUtils.area(a.getPoints())) - Math.abs(THREE.ShapeUtils.area(b.getPoints())))[0];
        if (owner) owner.holes.push(new THREE.Path(hole));
      }
      const geometry = new THREE.ShapeGeometry(outers);
      const material = new THREE.MeshBasicMaterial({ color: 0xffd166, opacity: 0.35, transparent: true, side: THREE.DoubleSide, depthWrite: false });
      const footprint = new THREE.Mesh(geometry, material);
      footprint.position.z = z;
      this.overlayGroup.add(footprint);
    }
    if (editable) this.addOverlayHandles(paths, bounds);
  }

  ringContains(ring, point) {
    let inside = false;
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
      const a = ring[i], b = ring[j];
      if ((a.y > point.y) !== (b.y > point.y) && point.x < (b.x - a.x) * (point.y - a.y) / (b.y - a.y) + a.x) inside = !inside;
    }
    return inside;
  }

  overlayZ(bounds) {
    return bounds.max[2] + Math.max(0.5, (bounds.max[2] - bounds.min[2]) * 0.015);
  }

  overlayBounds(paths) {
    const box = {
      minX: Infinity,
      maxX: -Infinity,
      minY: Infinity,
      maxY: -Infinity,
    };

    for (const path of paths) {
      for (const [x, y] of path.points) {
        box.minX = Math.min(box.minX, x);
        box.maxX = Math.max(box.maxX, x);
        box.minY = Math.min(box.minY, y);
        box.maxY = Math.max(box.maxY, y);
      }
    }

    return Number.isFinite(box.minX) ? box : null;
  }

  addOverlayHandles(paths, bounds) {
    const box = this.overlayBounds(paths);
    if (!box) return;

    const z = this.overlayZ(bounds);
    const center = new THREE.Vector3((box.minX + box.maxX) / 2, (box.minY + box.maxY) / 2, z);
    const size = Math.max(...bounds.max.map((value, axis) => value - bounds.min[axis]), 1);
    const handleSize = Math.max(size * 0.025, 1);
    this.addOverlayHandle('translate', center, handleSize * 1.2, 0x61afef);

    for (const [x, y] of [
      [box.minX, box.minY],
      [box.minX, box.maxY],
      [box.maxX, box.minY],
      [box.maxX, box.maxY],
    ]) {
      this.addOverlayHandle('scale', new THREE.Vector3(x, y, z), handleSize, 0xffd166);
    }
  }

  addOverlayHandle(kind, position, size, color) {
    const geometry = new THREE.SphereGeometry(size, 16, 8);
    const material = new THREE.MeshBasicMaterial({ color, depthTest: false });
    const handle = new THREE.Mesh(geometry, material);
    handle.position.copy(position);
    handle.renderOrder = 10;
    handle.userData.overlayHandleKind = kind;
    this.overlayHandles.push(handle);
    this.overlayGroup.add(handle);
  }

  pointerToOverlayPoint(event) {
    const rect = this.canvas.getBoundingClientRect();
    this.pointer.set(
      ((event.clientX - rect.left) / rect.width) * 2 - 1,
      -(((event.clientY - rect.top) / rect.height) * 2 - 1),
    );
    this.raycaster.setFromCamera(this.pointer, this.camera);
    const point = new THREE.Vector3();
    return this.raycaster.ray.intersectPlane(this.overlayPlane, point) ? point : null;
  }

  handlePointerDown(event) {
    if (this.cutAnimation) return;
    if (this.selectedPieceIndex !== null) {
      if (this.visualPieceIndex !== this.selectedPieceIndex) return;
      if (event.button !== 0 || !event.isPrimary || this.piecePointer) return;
      this.piecePointer = { pointerId: event.pointerId, x: event.clientX, y: event.clientY,
        lastX: event.clientX, lastY: event.clientY, moved: false };
      this.canvas.setPointerCapture(event.pointerId);
      event.preventDefault();
      return;
    }
    if (event.button === 0 && event.isPrimary && this.pieceMeshes.length) {
      this.piecePointer = { pointerId: event.pointerId, x: event.clientX, y: event.clientY, moved: false };
    } else {
      this.piecePointer = null;
    }
    if (this.overlayHandles.length === 0) return;

    const point = this.pointerToOverlayPoint(event);
    if (!point) return;

    this.raycaster.setFromCamera(this.pointer, this.camera);
    const hit = this.raycaster.intersectObjects(this.overlayHandles, false)[0];
    if (!hit) return;

    this.piecePointer = null;

    event.preventDefault();
    this.controls.enabled = false;
    this.canvas.setPointerCapture(event.pointerId);

    const kind = hit.object.userData.overlayHandleKind;
    const center = this.boundsCenter(this.bounds);
    center.x += this.overlayTransform.offsetX;
    center.y += this.overlayTransform.offsetY;
    center.z = point.z;
    this.overlayDrag = {
      pointerId: event.pointerId,
      kind,
      startPoint: point,
      startTransform: { ...this.overlayTransform },
      center,
      startDistance: Math.max(point.distanceTo(center), 1e-6),
    };
  }

  handlePointerMove(event) {
    if (this.cutAnimation) return;
    if (this.selectedPieceIndex !== null && this.piecePointer?.pointerId === event.pointerId) {
      const pointer = this.piecePointer;
      if (!pointer.moved && Math.hypot(event.clientX - pointer.x, event.clientY - pointer.y) > 4) pointer.moved = true;
      if (pointer.moved) {
        const piece = this.pieceMeshes[this.selectedPieceIndex];
        const dx = event.clientX - pointer.lastX;
        const dy = event.clientY - pointer.lastY;
        const up = new THREE.Vector3(0, 1, 0).applyQuaternion(this.camera.quaternion);
        const right = new THREE.Vector3(1, 0, 0).applyQuaternion(this.camera.quaternion);
        piece.quaternion.premultiply(new THREE.Quaternion().setFromAxisAngle(up, dx * 0.01));
        piece.quaternion.premultiply(new THREE.Quaternion().setFromAxisAngle(right, dy * 0.01));
        this.applySpacingTransforms();
      }
      pointer.lastX = event.clientX;
      pointer.lastY = event.clientY;
      event.preventDefault();
      return;
    }
    if (this.piecePointer?.pointerId === event.pointerId &&
        Math.hypot(event.clientX - this.piecePointer.x, event.clientY - this.piecePointer.y) > 4) {
      this.piecePointer.moved = true;
    }
    if (!this.overlayDrag || this.overlayDrag.pointerId !== event.pointerId) return;

    const point = this.pointerToOverlayPoint(event);
    if (!point) return;

    event.preventDefault();
    const next = { ...this.overlayDrag.startTransform };
    if (this.overlayDrag.kind === 'translate') {
      next.offsetX += point.x - this.overlayDrag.startPoint.x;
      next.offsetY += point.y - this.overlayDrag.startPoint.y;
    } else {
      const distance = point.distanceTo(this.overlayDrag.center);
      next.scale = Math.min(Math.max(this.overlayDrag.startTransform.scale * (distance / this.overlayDrag.startDistance), 0.01), 100);
    }
    this.overlayTransform = next;
    this.dispatchEvent(new CustomEvent('svgtransformchange', {
      bubbles: true,
      composed: true,
      detail: { transform: next },
    }));
  }

  handlePointerUp(event) {
    if (this.cutAnimation) return;
    if (this.overlayDrag?.pointerId === event.pointerId) {
      this.piecePointer = null;
      this.cancelOverlayInteraction();
      return;
    }
    const pointer = this.piecePointer;
    if (!pointer || pointer.pointerId !== event.pointerId) return;
    this.piecePointer = null;
    if (this.canvas.hasPointerCapture(pointer.pointerId)) this.canvas.releasePointerCapture(pointer.pointerId);
    if (event.type !== 'pointerup' || pointer.moved ||
        Math.hypot(event.clientX - pointer.x, event.clientY - pointer.y) > 4) return;
    this.selectPieceAt(event);
  }

  selectPieceAt(event) {
    const rect = this.canvas.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    this.pointer.set(
      ((event.clientX - rect.left) / rect.width) * 2 - 1,
      -((event.clientY - rect.top) / rect.height) * 2 + 1,
    );
    this.camera.updateMatrixWorld();
    this.meshGroup.updateMatrixWorld(true);
    this.raycaster.setFromCamera(this.pointer, this.camera);
    if (this.selectedPieceIndex !== null) {
      this.selectPiece(null);
      return;
    }
    const candidates = [];
    for (const piece of this.pieceMeshes) {
      if (!piece.visible) continue;
      this.pickBox.copy(piece.geometry.boundingBox).applyMatrix4(piece.matrixWorld);
      if (this.raycaster.ray.intersectBox(this.pickBox, this.pickPoint)) {
        candidates.push({ piece, distance: this.pickBox.containsPoint(this.raycaster.ray.origin)
          ? 0 : this.raycaster.ray.origin.distanceTo(this.pickPoint) });
      }
    }
    candidates.sort((a, b) => a.distance - b.distance);
    let index = null;
    let nearest = Infinity;
    for (const candidate of candidates) {
      if (candidate.distance > nearest) break;
      const hit = this.raycaster.intersectObject(candidate.piece, false)[0];
      if (hit && hit.distance < nearest) {
        nearest = hit.distance;
        index = candidate.piece.userData.pieceIndex;
      }
    }
    this.selectPiece(index);
  }

  selectPiece(index) {
    this.setPieceSelection(index);
    this.dispatchEvent(new CustomEvent('pieceselect', {
      bubbles: true, composed: true, detail: { index: this.selectedPieceIndex },
    }));
  }

  dismissInspection() {
    if (this.selectedPieceIndex !== null) this.selectPiece(null);
  }

  cancelPiecePointer() {
    const pointerId = this.piecePointer?.pointerId;
    this.piecePointer = null;
    if (pointerId !== undefined && this.canvas.hasPointerCapture(pointerId)) {
      this.canvas.releasePointerCapture(pointerId);
    }
  }

  handleWheel(event) {
    if (this.cutAnimation) return;
    if (this.selectedPieceIndex === null || this.visualPieceIndex !== this.selectedPieceIndex) return;
    event.preventDefault();
    const piece = this.pieceMeshes[this.selectedPieceIndex];
    const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? this.canvas.clientHeight : 1;
    const scale = THREE.MathUtils.clamp(piece.scale.x * Math.exp(-event.deltaY * unit * 0.001), 0.25, 3);
    piece.scale.setScalar(scale);
    this.applySpacingTransforms();
  }

  handleKeyDown(event) {
    if (event.key === 'Escape' && this.selectedPieceIndex !== null) {
      event.preventDefault();
      this.dismissInspection();
    }
  }

  cancelOverlayInteraction() {
    const pointerId = this.overlayDrag?.pointerId;
    this.overlayDrag = null;
    this.controls.enabled = this.selectedPieceIndex === null && this.visualPieceIndex === null;
    if (pointerId !== undefined && this.canvas.hasPointerCapture(pointerId)) {
      this.canvas.releasePointerCapture(pointerId);
    }
  }
  setEmptyMessage(title, description) {
    this.emptyState.querySelector('h2').textContent = title;
    this.emptyState.querySelector('p').textContent = description;
    this.emptyState.hidden = false;
  }



  clearMeshes() {
    this.setPieceSelection(null, { immediate: true });
    this.cancelPiecePointer();
    this.focusRenderer.invalidate();
    this.clearGroup(this.meshGroup);
    this.pieceMeshes = [];
    this.selectedPieceIndex = null;
    this.spacingAmount = 0;
    this.setEmptyMessage('No model in view', 'Choose an STL file to get started.');
  }

  clearAll() {
    this.cancelCutAnimation();
    this.cancelOverlayInteraction();
    this.overlayHandles = [];
    this.overlayModelId = null;
    this.clearMeshes();
    this.clearGroup(this.overlayGroup);
    this.focusRenderer.invalidate();
    this.bounds = null;
  }

  frameBounds(bounds) {
    if (!bounds) return;
    const center = new THREE.Vector3(
      (bounds.min[0] + bounds.max[0]) / 2,
      (bounds.min[1] + bounds.max[1]) / 2,
      (bounds.min[2] + bounds.max[2]) / 2,
    );
    const size = new THREE.Vector3(
      bounds.max[0] - bounds.min[0],
      bounds.max[1] - bounds.min[1],
      bounds.max[2] - bounds.min[2],
    );
    const radius = Math.max(size.length() * 0.55, 1);
    // Clear any residual orbit damping before placing a newly loaded model.
    const damping = this.controls.enableDamping;
    this.controls.enableDamping = false;
    this.controls.update();
    this.controls.enableDamping = damping;
    this.controls.target.copy(center);
    const halfHeight = Math.max(size.y, size.x / this.camera.aspect) / 2;
    const clearance = Math.max(halfHeight * 1.12 / Math.tan(THREE.MathUtils.degToRad(this.camera.fov / 2)), radius / 50, 1);
    const distance = size.z / 2 + clearance;
    this.camera.near = Math.max(radius / 200, 0.01);
    this.camera.far = Math.max(radius * 20, distance + radius * 2);
    this.camera.position.set(center.x, center.y, center.z + distance);
    this.camera.updateProjectionMatrix();
    this.focusRenderer.invalidate();
    this.controls.update();
  }

  resize() {
    const rect = this.getBoundingClientRect();
    const width = Math.max(1, rect.width);
    const height = Math.max(1, rect.height);
    this.renderer.setSize(width, height, false);
    this.camera.aspect = width / height;
    if (this.cutAnimation) {
      const a = this.cutAnimation;
      const halfVertical = THREE.MathUtils.degToRad(this.camera.fov / 2);
      const halfAngle = Math.min(halfVertical, Math.atan(Math.tan(halfVertical) * this.camera.aspect));
      const distance = Math.max(a.saved.position.distanceTo(a.center), a.radius * 1.1 / Math.sin(halfAngle));
      a.cutPosition.copy(a.center).addScaledVector(a.direction, distance);
      this.camera.far = Math.max(a.saved.far, distance + a.radius * 2, a.saved.position.distanceTo(a.center) + a.radius * 2);
      this.camera.near = Math.min(a.saved.near, Math.max(0.001, (distance - a.radius) * 0.5));
    }
    this.camera.updateProjectionMatrix();
    this.focusRenderer.resize();
    if (this.selectedPieceIndex !== null) this.applySpacingTransforms();
    this.focusRenderer.invalidate();
  }

  animate(now = performance.now()) {
    if (this.visualPieceIndex === null && !this.cutAnimation) this.controls.update();
    this.updateCutAnimation(now);
    const transition = this.inspectionTransition;
    this.updateInspectionTransition(now);
    this.focusRenderer.render(this.scene, this.camera, this.pieceMeshes, this.visualPieceIndex, this.focusAmount);
    // Exclude the first cached-backdrop render from the motion duration.
    if (transition && transition === this.inspectionTransition && transition.started === null) transition.started = performance.now();
    this.animationFrame = requestAnimationFrame(this.animate);
  }
}

customElements.define('zknife-viewport', ZKnifeViewport);
