import * as THREE from 'three';

const vertexShader = `
  varying vec2 vUv;
  void main() {
    vUv = uv;
    gl_Position = vec4(position.xy, 0.0, 1.0);
  }
`;

const blurShader = `
  uniform sampler2D image;
  uniform vec2 stepSize;
  varying vec2 vUv;
  void main() {
    vec4 color = texture2D(image, vUv) * 0.227027;
    color += texture2D(image, vUv + stepSize * 1.384615) * 0.316216;
    color += texture2D(image, vUv - stepSize * 1.384615) * 0.316216;
    color += texture2D(image, vUv + stepSize * 3.230769) * 0.070270;
    color += texture2D(image, vUv - stepSize * 3.230769) * 0.070270;
    gl_FragColor = color;
  }
`;

const copyShader = `
  uniform sampler2D image;
  uniform sampler2D blurredImage;
  uniform float focusAmount;
  varying vec2 vUv;
  void main() {
    vec4 sharp = texture2D(image, vUv);
    vec4 blurred = texture2D(blurredImage, vUv);
    gl_FragColor = mix(sharp, vec4(blurred.rgb * 0.24, blurred.a), focusAmount);
    #include <tonemapping_fragment>
    #include <colorspace_fragment>
  }
`;

const bloomExtractShader = `
  uniform sampler2D image;
  varying vec2 vUv;
  void main() {
    vec3 color = texture2D(image, vUv).rgb;
    float brightness = max(max(color.r, color.g), color.b);
    gl_FragColor = vec4(color * (max(brightness - 1.0, 0.0) / max(brightness, 0.0001)), 1.0);
  }
`;

const bloomCompositeShader = `
  uniform sampler2D image;
  uniform sampler2D bloomImage;
  varying vec2 vUv;
  void main() {
    vec4 color = texture2D(image, vUv);
    color.rgb += texture2D(bloomImage, vUv).rgb * 0.28;
    gl_FragColor = color;
    #include <tonemapping_fragment>
    #include <colorspace_fragment>
  }
`;

function target(depthBuffer) {
  return new THREE.WebGLRenderTarget(1, 1, { depthBuffer, stencilBuffer: false });
}

function visibleInHierarchy(object) {
  for (let node = object; node; node = node.parent) {
    if (!node.visible) return false;
  }
  return true;
}

export class FocusRenderer {
  constructor(renderer) {
    this.renderer = renderer;
    this.size = new THREE.Vector2();
    this.background = target(true);
    this.blurred = target(false);
    this.scratch = target(false);
    this.bloomEnabled = false;
    this.bloomScene = new THREE.WebGLRenderTarget(1, 1, {
      type: THREE.HalfFloatType, depthBuffer: true, stencilBuffer: false,
    });
    this.bloomSource = new THREE.WebGLRenderTarget(1, 1, {
      type: THREE.HalfFloatType, depthBuffer: true, stencilBuffer: false,
    });
    this.bloomScratch = new THREE.WebGLRenderTarget(1, 1, {
      type: THREE.HalfFloatType, depthBuffer: false, stencilBuffer: false,
    });
    this.bloomBlurred = new THREE.WebGLRenderTarget(1, 1, {
      type: THREE.HalfFloatType, depthBuffer: false, stencilBuffer: false,
    });
    this.bloomClearColor = new THREE.Color();
    this.bloomExtractMaterial = new THREE.ShaderMaterial({
      uniforms: { image: { value: this.bloomSource.texture } },
      vertexShader,
      fragmentShader: bloomExtractShader,
      depthTest: false,
      depthWrite: false,
      toneMapped: false,
    });
    this.bloomCompositeMaterial = new THREE.ShaderMaterial({
      uniforms: {
        image: { value: this.bloomScene.texture },
        bloomImage: { value: this.bloomBlurred.texture },
      },
      vertexShader,
      fragmentShader: bloomCompositeShader,
      depthTest: false,
      depthWrite: false,
      toneMapped: true,
    });
    this.blurMaterial = new THREE.ShaderMaterial({
      uniforms: {
        image: { value: null },
        stepSize: { value: new THREE.Vector2() },
      },
      vertexShader,
      fragmentShader: blurShader,
      depthTest: false,
      depthWrite: false,
      toneMapped: false,
    });
    this.copyMaterial = new THREE.ShaderMaterial({
      uniforms: {
        image: { value: this.background.texture },
        blurredImage: { value: this.blurred.texture },
        focusAmount: { value: 0 },
      },
      vertexShader,
      fragmentShader: copyShader,
      depthTest: false,
      depthWrite: false,
      toneMapped: true,
    });
    this.quadGeometry = new THREE.PlaneGeometry(2, 2);
    this.quad = new THREE.Mesh(this.quadGeometry, this.copyMaterial);
    this.quad.frustumCulled = false;
    this.quadScene = new THREE.Scene();
    this.quadScene.add(this.quad);
    this.quadCamera = new THREE.Camera();
    this.foreground = new THREE.Scene();
    this.foreground.matrixWorldAutoUpdate = false;
    this.dirty = true;
    this.cachedSelection = null;
    this.cachedScene = null;
    this.cachedCamera = null;
    this.resize();
  }

  resize() {
    this.renderer.getDrawingBufferSize(this.size);
    const width = Math.max(1, Math.floor(this.size.x));
    const height = Math.max(1, Math.floor(this.size.y));
    if (this.background.width !== width || this.background.height !== height) {
      this.background.setSize(width, height);
      this.scratch.setSize(Math.max(1, Math.floor(width / 2)), Math.max(1, Math.floor(height / 2)));
      this.blurred.setSize(this.scratch.width, this.scratch.height);
      this.bloomScene.setSize(width, height);
      this.bloomSource.setSize(Math.max(1, Math.floor(width / 4)), Math.max(1, Math.floor(height / 4)));
      this.bloomScratch.setSize(Math.max(1, Math.floor(width / 4)), Math.max(1, Math.floor(height / 4)));
      this.bloomBlurred.setSize(this.bloomScratch.width, this.bloomScratch.height);
      this.invalidate();
    }
  }

  invalidate() {
    this.dirty = true;
  }

  setBloomEnabled(enabled) {
    this.bloomEnabled = Boolean(enabled);
  }

  render(scene, camera, pieceMeshes, selectedIndex, focusAmount) {
    if (!this.bloomEnabled) {
      this.renderScene(scene, camera, pieceMeshes, selectedIndex, focusAmount);
      return;
    }

    this.resize();
    const renderer = this.renderer;
    const previousTarget = renderer.getRenderTarget();
    const previousCubeFace = renderer.getActiveCubeFace();
    const previousMipmapLevel = renderer.getActiveMipmapLevel();
    const previousAutoClear = renderer.autoClear;
    try {
      renderer.setRenderTarget(this.bloomScene);
      renderer.autoClear = true;
      this.renderScene(scene, camera, pieceMeshes, selectedIndex, focusAmount);

      // Only explicitly marked laser effects contribute to the bloom, not bright
      // model surfaces or the scene background.
      const previousLayers = camera.layers.mask;
      const previousBackground = scene.background;
      const previousClearAlpha = renderer.getClearAlpha();
      renderer.getClearColor(this.bloomClearColor);
      try {
        camera.layers.set(31);
        scene.background = null;
        renderer.setClearColor(0x000000, 0);
        renderer.setRenderTarget(this.bloomSource);
        renderer.autoClear = true;
        renderer.render(scene, camera);
      } finally {
        camera.layers.mask = previousLayers;
        scene.background = previousBackground;
        renderer.setClearColor(this.bloomClearColor, previousClearAlpha);
      }

      renderer.autoClear = false;
      this.quad.material = this.bloomExtractMaterial;
      renderer.setRenderTarget(this.bloomScratch);
      renderer.render(this.quadScene, this.quadCamera);

      this.quad.material = this.blurMaterial;
      this.blurMaterial.uniforms.image.value = this.bloomScratch.texture;
      this.blurMaterial.uniforms.stepSize.value.set(1 / this.bloomScratch.width, 0);
      renderer.setRenderTarget(this.bloomBlurred);
      renderer.render(this.quadScene, this.quadCamera);
      this.blurMaterial.uniforms.image.value = this.bloomBlurred.texture;
      this.blurMaterial.uniforms.stepSize.value.set(0, 1 / this.bloomScratch.height);
      renderer.setRenderTarget(this.bloomScratch);
      renderer.render(this.quadScene, this.quadCamera);

      this.bloomCompositeMaterial.uniforms.bloomImage.value = this.bloomScratch.texture;
      this.quad.material = this.bloomCompositeMaterial;
      renderer.setRenderTarget(previousTarget, previousCubeFace, previousMipmapLevel);
      renderer.render(this.quadScene, this.quadCamera);
    } finally {
      renderer.setRenderTarget(previousTarget, previousCubeFace, previousMipmapLevel);
      renderer.autoClear = previousAutoClear;
    }
  }

  renderScene(scene, camera, pieceMeshes, selectedIndex, focusAmount) {
    const selected = selectedIndex == null ? null : pieceMeshes[selectedIndex];
    if (!selected) {
      this.cachedSelection = null;
      this.renderer.render(scene, camera);
      return;
    }

    this.resize();
    const renderer = this.renderer;
    const previousTarget = renderer.getRenderTarget();
    const previousCubeFace = renderer.getActiveCubeFace();
    const previousMipmapLevel = renderer.getActiveMipmapLevel();
    const previousAutoClear = renderer.autoClear;

    try {
      if (this.dirty || this.cachedSelection !== selected || this.cachedScene !== scene || this.cachedCamera !== camera) {
        const wasVisible = selected.visible;
        try {
          selected.visible = false;
          renderer.setRenderTarget(this.background);
          renderer.clear(true, true, true);
          renderer.autoClear = true;
          renderer.render(scene, camera);
        } finally {
          selected.visible = wasVisible;
        }

        renderer.autoClear = false;
        this.quad.material = this.blurMaterial;
        this.blurMaterial.uniforms.image.value = this.background.texture;
        this.blurMaterial.uniforms.stepSize.value.set(4 / this.scratch.width, 0);
        renderer.setRenderTarget(this.scratch);
        renderer.render(this.quadScene, this.quadCamera);
        this.blurMaterial.uniforms.image.value = this.scratch.texture;
        this.blurMaterial.uniforms.stepSize.value.set(0, 4 / this.scratch.height);
        renderer.setRenderTarget(this.blurred);
        renderer.render(this.quadScene, this.quadCamera);
        this.cachedSelection = selected;
        this.cachedScene = scene;
        this.cachedCamera = camera;
        this.dirty = false;
      }

      renderer.setRenderTarget(previousTarget, previousCubeFace, previousMipmapLevel);
      renderer.autoClear = false;
      this.quad.material = this.copyMaterial;
      this.copyMaterial.uniforms.focusAmount.value = focusAmount;
      renderer.render(this.quadScene, this.quadCamera);
      renderer.clearDepth();

      if (visibleInHierarchy(selected)) {
        // Keep the real parent relationships and world transforms intact. Only the
        // selected subtree and visible lights are traversed by the foreground pass.
        scene.updateMatrixWorld();
        const foreground = this.foreground;
        foreground.children.length = 0;
        scene.traverseVisible((object) => {
          if (object.isLight && object !== selected) foreground.children.push(object);
        });
        foreground.children.push(selected);
        foreground.fog = scene.fog;
        foreground.environment = scene.environment;
        foreground.environmentIntensity = scene.environmentIntensity;
        foreground.environmentRotation.copy(scene.environmentRotation);
        foreground.overrideMaterial = scene.overrideMaterial;
        renderer.render(foreground, camera);
        foreground.children.length = 0;
      }
    } finally {
      this.foreground.children.length = 0;
      renderer.setRenderTarget(previousTarget, previousCubeFace, previousMipmapLevel);
      renderer.autoClear = previousAutoClear;
    }
  }

  dispose() {
    this.background.dispose();
    this.blurred.dispose();
    this.scratch.dispose();
    this.bloomScene.dispose();
    this.bloomSource.dispose();
    this.bloomScratch.dispose();
    this.bloomBlurred.dispose();
    this.bloomExtractMaterial.dispose();
    this.bloomCompositeMaterial.dispose();
    this.quadGeometry.dispose();
    this.blurMaterial.dispose();
    this.copyMaterial.dispose();
    this.foreground.children.length = 0;
  }
}
