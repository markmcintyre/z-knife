import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import { FocusRenderer } from './focus-renderer.js';

const PIECE_COLORS = [0x56b6c2, 0xc678dd, 0x98c379, 0xe5c07b, 0xe06c75, 0x61afef, 0xd19a66, 0xabb2bf];
const INSPECTION_TRANSITION_MS = 350;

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
      const material = new THREE.MeshStandardMaterial({ color: 0x8aa4c8, roughness: 0.58, metalness: 0.05, flatShading: true });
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
      const color = PIECE_COLORS[index % PIECE_COLORS.length];
      const material = new THREE.MeshStandardMaterial({
        color,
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
    this.camera.updateProjectionMatrix();
    this.focusRenderer.resize();
    if (this.selectedPieceIndex !== null) this.applySpacingTransforms();
    this.focusRenderer.invalidate();
  }

  animate(now = performance.now()) {
    if (this.visualPieceIndex === null) this.controls.update();
    const transition = this.inspectionTransition;
    this.updateInspectionTransition(now);
    this.focusRenderer.render(this.scene, this.camera, this.pieceMeshes, this.visualPieceIndex, this.focusAmount);
    // Exclude the first cached-backdrop render from the motion duration.
    if (transition && transition === this.inspectionTransition && transition.started === null) transition.started = performance.now();
    this.animationFrame = requestAnimationFrame(this.animate);
  }
}

customElements.define('zknife-viewport', ZKnifeViewport);
