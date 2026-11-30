import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import * as THREE from "three";
import { GLTFLoader } from "three/examples/jsm/loaders/GLTFLoader.js";

import { createRiggedAvatarInstance } from "./avatar-instance.js";
import { createAvatarModelLoader } from "./avatar-loader.js";
import type { LoadedAvatarPreset } from "./avatar-types.js";

test("North instances share GLB resources but own bones, facial expressions and bone textures", async () => {
  const bytes = await readFile(new URL("../../public/assets/avatars/models/north.v1.glb", import.meta.url));
  let loads = 0;
  const models = createAvatarModelLoader({
    loadGltf: async () => {
      loads++;
      return new GLTFLoader().parseAsync(Uint8Array.from(bytes).buffer, "");
    }
  });
  const preset = { model: { url: "https://example.com/north.v1.glb", packed: false } } as LoadedAvatarPreset;
  const [source, sameSource] = await Promise.all([models.load(preset), models.load(preset)]);
  assert.ok(source);
  assert.equal(source, sameSource);
  assert.equal(loads, 1);

  const a = createRiggedAvatarInstance(source);
  const b = createRiggedAvatarInstance(source);
  const faceA = a.group.getObjectByName("Face") as THREE.SkinnedMesh;
  const faceB = b.group.getObjectByName("Face") as THREE.SkinnedMesh;
  const headA = a.group.getObjectByName("head") as THREE.Bone;
  const headB = b.group.getObjectByName("head") as THREE.Bone;
  assert.equal(faceA.geometry, faceB.geometry);
  assert.equal(faceA.material, faceB.material);
  assert.notEqual(faceA.skeleton, faceB.skeleton);
  assert.equal(faceA.skeleton.getBoneByName("head"), headA);
  assert.equal(faceB.skeleton.getBoneByName("head"), headB);
  assert.notEqual(headA, headB);

  const head = { x: 0.12, y: 1.68, z: -0.1 };
  const headRotation = new THREE.Euler(0.3, 0.5, 0, "YXZ");
  const leftHand = { x: -0.4, y: 1.2, z: -0.35 };
  const rightHand = { x: 0.52, y: 1.08, z: -0.25 };
  a.group.position.set(2, 0.4, 3);
  a.group.rotation.y = Math.PI / 3;
  a.update({ head, headRotation, leftHand, rightHand, mouthAmount: 0.12, blinkAmount: 1, visibility: "hands-only" });

  const speech = a.getMouthAmount();
  assert.ok(speech > 0.25 && speech < 0.4, "a conversational signal visibly opens the mouth");
  assert.deepEqual(faceA.morphTargetInfluences, [1, speech]);
  assert.deepEqual(faceB.morphTargetInfluences, [0, 0]);
  assert.equal(faceA.visible, false);
  assert.equal(a.group.getObjectByName("Palmleft")?.visible, true);
  assert.equal(faceB.visible, true);
  const expectedForward = new THREE.Vector3(0, 0, -1).applyEuler(headRotation).applyQuaternion(a.group.quaternion);
  assert.ok(headA.getWorldDirection(new THREE.Vector3()).distanceTo(expectedForward) < 1e-5);
  assert.ok(headB.getWorldDirection(new THREE.Vector3()).distanceTo(new THREE.Vector3(0, 0, -1)) < 1e-5);
  const headLocal = a.group.worldToLocal(headA.getWorldPosition(new THREE.Vector3()));
  assert.ok(Math.abs(headLocal.x - head.x) < 1e-5 && Math.abs(headLocal.y - 1.55) < 1e-5);
  for (const [boneName, target] of [["handleft", leftHand], ["handright", rightHand]] as const) {
    const wristWorld = a.group.getObjectByName(boneName)!.getWorldPosition(new THREE.Vector3());
    assert.ok(a.group.worldToLocal(wristWorld).distanceTo(new THREE.Vector3(target.x, target.y, target.z)) < 1e-5);
  }
  const wristA = a.group.getObjectByName("handleft")!;
  const wristB = b.group.getObjectByName("handleft")!;
  const restWorld = wristB.getWorldQuaternion(new THREE.Quaternion()).normalize();
  const grip = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 0, 1), Math.PI / 2);
  const reachable = { x: -0.33, y: 1.13, z: -0.2 };
  const fullPose = { head, headRotation, leftHand: reachable, rightHand, mouthAmount: 1, blinkAmount: 1, visibility: "full-body" } as const;
  a.update({ ...fullPose, leftGrip: grip });
  const targetWorld = a.group.localToWorld(new THREE.Vector3(reachable.x, reachable.y, reachable.z));
  assert.ok(wristA.getWorldPosition(new THREE.Vector3()).distanceTo(targetWorld) < 1e-5);
  const expectedWristWorld = a.group.quaternion.clone().multiply(grip).multiply(restWorld);
  const rotatedWrist = wristA.getWorldQuaternion(new THREE.Quaternion()).normalize();
  assert.ok(rotatedWrist.angleTo(expectedWristWorld) < 1e-6);
  assert.ok(wristB.getWorldQuaternion(new THREE.Quaternion()).normalize().angleTo(restWorld) < 1e-6);

  const outOfReach = { x: -1, y: 1.4, z: -0.75 };
  a.update({ ...fullPose, leftGrip: grip, leftHand: outOfReach, visibility: "hands-only" });
  const primaryWrist = wristA.getWorldPosition(new THREE.Vector3());
  const primaryRightWrist = a.getWristRotations().right;
  a.setRenderVisibility("upper-body");
  assert.equal(faceA.visible, true);
  assert.deepEqual(faceA.morphTargetInfluences, [1, 1]);
  assert.ok(wristA.getWorldPosition(new THREE.Vector3()).distanceTo(primaryWrist) > 0.01);
  assert.ok(wristA.getWorldQuaternion(new THREE.Quaternion()).normalize().angleTo(expectedWristWorld) < 1e-6);
  a.setRenderVisibility("hands-only");
  assert.equal(faceA.visible, false);
  assert.ok(wristA.getWorldPosition(new THREE.Vector3()).distanceTo(primaryWrist) < 1e-6);
  assert.deepEqual(a.getWristRotations().right, primaryRightWrist);

  a.update({ ...fullPose, deltaSeconds: 1 / 60 });
  const fadingWrist = wristA.getWorldQuaternion(new THREE.Quaternion());
  const neutralWrist = a.group.quaternion.clone().multiply(restWorld);
  assert.ok(fadingWrist.angleTo(neutralWrist) > 0.5 && fadingWrist.angleTo(rotatedWrist) > 0.1);
  for (let tick = 0; tick < 60; tick++) a.update({ ...fullPose, deltaSeconds: 1 / 60 });
  assert.ok(wristA.getWorldQuaternion(new THREE.Quaternion()).normalize().angleTo(neutralWrist) < 1e-6);
  a.update({ ...fullPose, mouthAmount: 0 });
  assert.equal(a.getMouthAmount(), 0);

  let sharedDisposals = 0;
  faceA.geometry.addEventListener("dispose", () => { sharedDisposals++; });
  faceA.skeleton.computeBoneTexture();
  faceB.skeleton.computeBoneTexture();
  a.dispose();
  assert.equal(faceA.skeleton.boneTexture, null);
  assert.ok(faceB.skeleton.boneTexture);
  assert.equal(sharedDisposals, 0);
  b.dispose();
  models.dispose();
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(sharedDisposals, 1);
});
