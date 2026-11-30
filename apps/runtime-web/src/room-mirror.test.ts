import assert from "node:assert/strict";
import test from "node:test";
import * as THREE from "three";

import { createMirrorProjection, createRoomMirror } from "./room-mirror.js";

const anchor = {
  position: { x: 0, y: 1, z: 0 },
  normal: { x: 0, y: 0, z: 1 },
  widthM: 2,
  heightM: 2
};

function view(x: number, y: number, z: number) {
  const camera = new THREE.PerspectiveCamera(70, 1.6, 0.1, 200);
  camera.position.set(x, y, z);
  camera.updateMatrixWorld();
  return camera;
}

test("the actual aperture clips the back wall and gives lateral and depth parallax", () => {
  const project = createMirrorProjection(anchor);
  const object = new THREE.Vector3(0.5, 1.5, 2);
  for (const eye of [view(0, 1.6, 3), view(0.7, 1.6, 3), view(0.7, 1.23, 1.5)]) {
    const camera = project(eye)!;
    assert.ok(camera);
    assert.deepEqual(camera.position.toArray(), [eye.position.x, eye.position.y, -eye.position.z]);
    // Independently intersect the aperture with a sightline to the object's virtual image.
    const virtualImage = object.clone().setZ(-object.z);
    const hit = eye.position.clone().lerp(virtualImage, eye.position.z / (eye.position.z + object.z));
    const ndc = object.clone().project(camera);
    assert.ok(Math.abs(ndc.x + hit.x) < 1e-7, "the target's positive X is reversed on the mirror");
    assert.ok(Math.abs(ndc.y - (hit.y - 1)) < 1e-7);
    assert.ok(ndc.z > -1 && ndc.z < 1);
    assert.ok(new THREE.Vector3(0, 1, 1e-6).project(camera).z < -1, "the authored glass cannot occlude the reflection");
  }

  assert.equal(project(view(0, 1, -1)), null);
  const away = view(0, 1.6, 3);
  away.rotation.y = Math.PI;
  away.updateMatrixWorld();
  assert.equal(project(away), null);
});

test("each XR eye gets its own target and layers, and unused or disposed mirrors do no work", () => {
  const scene = new THREE.Scene();
  const mirror = createRoomMirror(scene, anchor);
  const surface = scene.children[0] as THREE.Mesh<THREE.PlaneGeometry, THREE.ShaderMaterial>;
  const group = new THREE.Group();
  const mainTarget = new THREE.WebGLRenderTarget(320, 240);
  let target: THREE.WebGLRenderTarget | null = mainTarget;
  let faceAndMip = [3, 2];
  let avatarReflected = false;
  let forcedError = false;
  const drawn: Array<{ target: THREE.WebGLRenderTarget; eye: THREE.Vector3; mask: number }> = [];
  const renderer = {
    xr: { enabled: true, isPresenting: true },
    shadowMap: { autoUpdate: true, needsUpdate: true },
    state: { buffers: { depth: { setMask() {} } } },
    autoClear: true, autoClearColor: true, autoClearDepth: true,
    getRenderTarget: () => target,
    getActiveCubeFace: () => faceAndMip[0],
    getActiveMipmapLevel: () => faceAndMip[1],
    setRenderTarget(value: THREE.WebGLRenderTarget | null, face = 0, mip = 0) {
      target = value;
      faceAndMip = [face, mip];
    },
    render(_: THREE.Scene, camera: THREE.PerspectiveCamera) {
      assert.equal(avatarReflected, true);
      assert.equal(surface.visible, false);
      assert.equal(renderer.xr.enabled, false);
      assert.deepEqual(renderer.shadowMap, { autoUpdate: false, needsUpdate: false });
      assert.ok(target);
      drawn.push({ target, eye: camera.position.clone(), mask: camera.layers.mask });
      mirror.render(webgl, camera, avatar); // The scene hook must not recurse.
      if (forcedError) throw new Error("render failed");
    }
  };
  const webgl = renderer as unknown as THREE.WebGLRenderer;
  const avatar = (active: boolean) => { avatarReflected = active; };
  const left = view(-0.032, 1.6, 2);
  const right = view(0.032, 1.6, 2);
  left.layers.enable(1);
  right.layers.enable(2);
  const xr = new THREE.ArrayCamera([left, right]);
  mirror.render(webgl, xr, avatar);
  assert.deepEqual(drawn.map(({ eye, mask }) => [eye.x, eye.z, mask]), [[-0.032, -2, 0b011], [0.032, -2, 0b101]]);
  assert.notEqual(drawn[0]!.target, drawn[1]!.target);
  assert.deepEqual(mirror.getRenderState(), { passes: 2, views: 2, targets: 2, width: 768, height: 768 });
  for (const [index, eye] of [left, right].entries()) {
    surface.onBeforeRender(webgl, scene, eye, surface.geometry, surface.material, group);
    assert.equal(surface.material.uniforms.reflectionMap!.value, drawn[index]!.target.texture);
  }
  function assertRestored() {
    assert.equal(avatarReflected, false);
    assert.equal(surface.visible, true);
    assert.equal(renderer.xr.enabled, true);
    assert.deepEqual(renderer.shadowMap, { autoUpdate: true, needsUpdate: true });
    assert.equal(target, mainTarget);
    assert.deepEqual(faceAndMip, [3, 2]);
  }
  assertRestored();

  right.layers.disable(0);
  mirror.render(webgl, xr, avatar);
  assert.equal(drawn[2]!.target, drawn[0]!.target);
  assert.equal(mirror.getRenderState().views, 1);
  surface.onBeforeRender(webgl, scene, right, surface.geometry, surface.material, group);
  assert.equal(surface.material.uniforms.hasReflection!.value, false);
  mirror.render(webgl, view(0, 1, -2), avatar);
  assert.equal(drawn.length, 3);

  forcedError = true;
  assert.throws(() => mirror.render(webgl, left, avatar), /render failed/);
  assertRestored();
  let disposed = 0;
  for (const resource of [drawn[0]!.target, drawn[1]!.target, surface.geometry, surface.material]) {
    resource.addEventListener("dispose", () => { disposed++; });
  }
  mirror.dispose();
  mirror.dispose();
  mirror.render(webgl, xr, avatar);
  assert.equal(disposed, 4);
  assert.equal(scene.children.length, 0);
  assert.equal(drawn.length, 4);
});
