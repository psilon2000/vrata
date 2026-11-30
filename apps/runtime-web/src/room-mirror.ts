import * as THREE from "three";
import type { SceneBundleMirrorAnchor } from "./scene-bundle.js";

const MAX_REFLECTION_EDGE = 768;
const MIN_EYE_DISTANCE = 0.01;
const GLASS_SURFACE_OFFSET = 0.001;

export function createMirrorProjection(anchor: SceneBundleMirrorAnchor) {
  const center = new THREE.Vector3().copy(anchor.position);
  const normal = new THREE.Vector3().copy(anchor.normal).normalize();
  const up = new THREE.Vector3(0, 1, 0);
  const right = new THREE.Vector3().crossVectors(normal, up);
  const halfWidth = anchor.widthM / 2;
  const halfHeight = anchor.heightM / 2;
  const corners = [-1, 1].flatMap(x => [-1, 1].map(y =>
    center.clone().addScaledVector(right, x * halfWidth).addScaledVector(up, y * halfHeight)
  ));
  const camera = new THREE.PerspectiveCamera();
  const frustum = new THREE.Frustum();
  const viewProjection = new THREE.Matrix4();
  const eye = new THREE.Vector3();
  const offset = new THREE.Vector3();
  const aim = new THREE.Vector3();

  return (viewer: THREE.PerspectiveCamera): THREE.PerspectiveCamera | null => {
    eye.setFromMatrixPosition(viewer.matrixWorld);
    offset.subVectors(eye, center);
    const distance = offset.dot(normal);
    if (distance < MIN_EYE_DISTANCE) return null;
    frustum.setFromProjectionMatrix(viewProjection.multiplyMatrices(viewer.projectionMatrix, viewer.matrixWorldInverse));
    if (frustum.planes.some(plane => corners.every(corner => plane.distanceToPoint(corner) < 0))) return null;

    // Use the actual aperture as the reflected eye's off-axis near plane.
    // This clips everything between the virtual eye and the glass, including the wall behind it.
    camera.position.copy(eye).addScaledVector(normal, -2 * distance);
    camera.lookAt(aim.copy(camera.position).add(normal));
    camera.updateMatrixWorld();
    camera.layers.mask = viewer.layers.mask;
    // Step past the double-sided GLB glass face, whose float transform can place it
    // fractionally in front of the anchor. Preserve the aperture's sightlines.
    camera.near = distance + GLASS_SURFACE_OFFSET;
    camera.far = distance + viewer.far;
    const x = offset.dot(right);
    const y = offset.dot(up);
    const scale = camera.near / distance;
    camera.projectionMatrix.makePerspective(
      (-halfWidth - x) * scale, (halfWidth - x) * scale,
      (halfHeight - y) * scale, (-halfHeight - y) * scale, camera.near, camera.far
    );
    camera.projectionMatrixInverse.copy(camera.projectionMatrix).invert();
    return camera;
  };
}

export function createRoomMirror(scene: THREE.Scene, anchor: SceneBundleMirrorAnchor) {
  const project = createMirrorProjection(anchor);
  const scale = MAX_REFLECTION_EDGE / Math.max(anchor.widthM, anchor.heightM);
  const width = Math.max(1, Math.round(anchor.widthM * scale));
  const height = Math.max(1, Math.round(anchor.heightM * scale));
  const geometry = new THREE.PlaneGeometry(anchor.widthM, anchor.heightM);
  const material = new THREE.ShaderMaterial({
    uniforms: { reflectionMap: { value: null as THREE.Texture | null }, hasReflection: { value: false } },
    vertexShader: `
      varying vec2 mirrorUv;
      void main() {
        mirrorUv = vec2(1.0 - uv.x, uv.y);
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
      }
    `,
    fragmentShader: `
      uniform sampler2D reflectionMap;
      uniform bool hasReflection;
      varying vec2 mirrorUv;
      void main() {
        if (!hasReflection) discard;
        gl_FragColor = texture2D(reflectionMap, mirrorUv);
        #include <tonemapping_fragment>
        #include <colorspace_fragment>
      }
    `
  });
  const surface = new THREE.Mesh(geometry, material);
  surface.name = "room-mirror";
  const normal = new THREE.Vector3().copy(anchor.normal).normalize();
  // Separate the raster surface from the fallback glass to avoid competing for the same depth.
  // The optical projection still uses the plane from the manifest.
  surface.position.copy(anchor.position).addScaledVector(normal, GLASS_SURFACE_OFFSET);
  surface.quaternion.setFromUnitVectors(new THREE.Vector3(0, 0, 1), normal);
  scene.add(surface);

  const targets = new Map<number, THREE.WebGLRenderTarget>();
  const textures = new Map<THREE.Camera, THREE.Texture>();
  let rendering = false;
  let disposed = false;
  let passes = 0;
  surface.onBeforeRender = (_renderer, _scene, viewer) => {
    material.uniforms.reflectionMap!.value = textures.get(viewer) ?? null;
    material.uniforms.hasReflection!.value = textures.has(viewer);
    material.uniformsNeedUpdate = true; // Each eye uses the same material, but a different texture.
  };

  function render(renderer: THREE.WebGLRenderer, viewer: THREE.Camera, setAvatarReflection?: (active: boolean) => void) {
    if (rendering || disposed) return;
    textures.clear();
    const cameras = viewer instanceof THREE.ArrayCamera ? viewer.cameras : [viewer];
    let restore: (() => void) | undefined;
    try {
      for (let index = 0; index < Math.min(2, cameras.length); index++) {
        const eye = cameras[index];
        if (!(eye instanceof THREE.PerspectiveCamera) || !surface.layers.test(eye.layers)) continue;
        const reflected = project(eye);
        if (!reflected) continue;
        if (!restore) {
          const target = renderer.getRenderTarget();
          const cubeFace = renderer.getActiveCubeFace();
          const mipLevel = renderer.getActiveMipmapLevel();
          const xrEnabled = renderer.xr.enabled;
          const shadows = renderer.shadowMap.autoUpdate;
          const shadowUpdateRequested = renderer.shadowMap.needsUpdate;
          restore = () => {
            renderer.xr.enabled = xrEnabled;
            renderer.shadowMap.autoUpdate = shadows;
            renderer.shadowMap.needsUpdate = shadowUpdateRequested;
            renderer.setRenderTarget(target, cubeFace, mipLevel);
            surface.visible = true;
            rendering = false;
            setAvatarReflection?.(false);
          };
          rendering = true;
          surface.visible = false;
          renderer.xr.enabled = false;
          renderer.shadowMap.autoUpdate = false;
          renderer.shadowMap.needsUpdate = false;
          setAvatarReflection?.(true);
        }
        let target = targets.get(index);
        if (!target) {
          target = new THREE.WebGLRenderTarget(width, height, { type: THREE.HalfFloatType });
          targets.set(index, target);
        }
        renderer.setRenderTarget(target);
        renderer.state.buffers.depth.setMask(true);
        if (!renderer.autoClear || !renderer.autoClearColor || !renderer.autoClearDepth) renderer.clear(true, true, false);
        renderer.render(scene, reflected);
        textures.set(eye, target.texture);
        passes++;
      }
    } finally {
      restore?.();
    }
  }

  return {
    render,
    getRenderState: () => ({ passes, views: textures.size, targets: targets.size, width, height }),
    dispose() {
      if (disposed) return;
      disposed = true;
      surface.removeFromParent();
      textures.clear();
      for (const target of targets.values()) target.dispose();
      targets.clear();
      geometry.dispose();
      material.dispose();
    }
  };
}
