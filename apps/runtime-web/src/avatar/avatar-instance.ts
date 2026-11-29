import * as THREE from "three";
import { clone } from "three/examples/jsm/utils/SkeletonUtils.js";

import type { AvatarPosePoint } from "./avatar-ik.js";
import type { LoadedAvatarPreset } from "./avatar-types.js";
import type { AvatarSelfVisibility } from "./avatar-visibility.js";

export interface RiggedAvatarInstance {
  group: THREE.Group;
  hasLeftPalm: boolean;
  hasRightPalm: boolean;
  update(input: {
    head: AvatarPosePoint;
    headRotation: THREE.Euler;
    mouthAmount: number;
    blinkAmount: number;
    leftHand: AvatarPosePoint;
    rightHand: AvatarPosePoint;
    visibility: AvatarSelfVisibility;
  }): void;
  dispose(): void;
}

const RIG_FORWARD = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), Math.PI);
const NEUTRAL_HEAD_HEIGHT = 1.6;

function findBone(root: THREE.Object3D, name: string): THREE.Bone | undefined {
  const node = root.getObjectByName(name);
  return node instanceof THREE.Bone ? node : undefined;
}

export function createRiggedAvatarInstance(source: THREE.Object3D): RiggedAvatarInstance {
  // SkeletonUtils remaps skin joints to this clone while sharing geometry and materials.
  const rig = clone(source);
  const head = findBone(rig, "head");
  const meshes: THREE.Mesh[] = [];
  const sourceSkeletons: THREE.Skeleton[] = [];
  source.traverse((node) => {
    if (node instanceof THREE.SkinnedMesh) sourceSkeletons.push(node.skeleton);
  });
  const skeletons = new Map<THREE.Skeleton, THREE.Skeleton>();
  let skinnedMeshIndex = 0;
  const blink: Array<{ weights: number[]; index: number }> = [];
  const mouth: Array<{ weights: number[]; index: number }> = [];
  rig.traverse((node) => {
    if (!(node instanceof THREE.Mesh)) return;
    meshes.push(node);
    if (node instanceof THREE.SkinnedMesh) {
      const sourceSkeleton = sourceSkeletons[skinnedMeshIndex++]!;
      // The clone has the same traversal order. Preserve shared skinning within this instance.
      const existing = skeletons.get(sourceSkeleton);
      if (existing) node.skeleton = existing;
      else skeletons.set(sourceSkeleton, node.skeleton);
    }
    const weights = node.morphTargetInfluences;
    if (!weights) return;
    const blinkIndex = node.morphTargetDictionary?.blink;
    const mouthIndex = node.morphTargetDictionary?.["viseme-aa"];
    if (blinkIndex !== undefined) blink.push({ weights, index: blinkIndex });
    if (mouthIndex !== undefined) mouth.push({ weights, index: mouthIndex });
  });
  const skins = [...skeletons.values()];
  const boundHead = head && skins.some((skin) => skin.bones.includes(head));
  const brokenSkin = skins.some((skin) => skin.bones.some((bone) => !(bone instanceof THREE.Bone)));
  if (!head?.parent || !boundHead || brokenSkin || !blink.length || !mouth.length) {
    throw new Error("avatar_model_missing_rig_or_face_morphs");
  }
  const headParent = head.parent;
  const group = new THREE.Group();
  group.name = "rigged-avatar";
  const basis = new THREE.Group();
  basis.quaternion.copy(RIG_FORWARD);
  group.add(basis);
  basis.add(rig);

  // GLB front is +Z; the runtime faces -Z. Head pose is expressed in runtime coordinates.
  const position = new THREE.Vector3();
  const headBase = head.getWorldPosition(new THREE.Vector3());
  const headBaseRotation = head.getWorldQuaternion(new THREE.Quaternion());
  const parentRotation = new THREE.Quaternion();
  const rotation = new THREE.Quaternion();
  const headDelta = new THREE.Quaternion();
  const headOffsetY = headBase.y - NEUTRAL_HEAD_HEIGHT;
  const leftWrist = findBone(rig, "handleft");
  const rightWrist = findBone(rig, "handright");
  const leftPalm = leftWrist && rig.getObjectByName("Palmleft");
  const rightPalm = rightWrist && rig.getObjectByName("Palmright");
  const palms = new Set<THREE.Object3D>();
  for (const palm of [leftPalm, rightPalm]) {
    palm?.traverse((node) => {
      palms.add(node);
      node.frustumCulled = false; // A tracked wrist can move outside the authored mesh bounds.
    });
  }
  const leftWristRest = leftWrist?.position.clone();
  const rightWristRest = rightWrist?.position.clone();

  function moveWrist(bone: THREE.Bone | undefined, rest: THREE.Vector3 | undefined,
    target: AvatarPosePoint, handsOnly: boolean): void {
    if (!bone?.parent || !rest) return;
    if (!handsOnly) {
      bone.position.copy(rest);
      return;
    }
    position.set(target.x, target.y, target.z);
    bone.position.copy(bone.parent.worldToLocal(group.localToWorld(position)));
  }

  return {
    group,
    hasLeftPalm: Boolean(leftPalm),
    hasRightPalm: Boolean(rightPalm),
    update(input) {
      const handsOnly = input.visibility === "hands-only";
      group.visible = input.visibility !== "hidden";
      for (const mesh of meshes) {
        mesh.visible = !handsOnly || palms.has(mesh);
      }
      position.set(input.head.x + headBase.x, input.head.y + headOffsetY, input.head.z + headBase.z);
      head.position.copy(headParent.worldToLocal(group.localToWorld(position)));
      headParent.getWorldQuaternion(parentRotation).invert();
      group.getWorldQuaternion(rotation)
        .multiply(headDelta.setFromEuler(input.headRotation))
        .multiply(headBaseRotation);
      head.quaternion.multiplyQuaternions(parentRotation, rotation);
      for (const { weights, index } of blink) weights[index] = input.blinkAmount;
      for (const { weights, index } of mouth) weights[index] = input.mouthAmount;
      moveWrist(leftWrist, leftWristRest, input.leftHand, handsOnly && Boolean(leftPalm));
      moveWrist(rightWrist, rightWristRest, input.rightHand, handsOnly && Boolean(rightPalm));
    },
    dispose() {
      group.removeFromParent();
      for (const skeleton of skins) skeleton.dispose();
    }
  };
}

export interface ProceduralAvatarHeadVisual {
  head: THREE.Mesh;
  mouth: THREE.Mesh;
  hair: THREE.Mesh;
}

export interface AvatarVisualInstance {
  avatarId: string;
  label: string;
  group: THREE.Group;
  setHighlighted(highlighted: boolean): void;
}

function createMaterial(color: THREE.ColorRepresentation): THREE.MeshStandardMaterial {
  return new THREE.MeshStandardMaterial({ color, roughness: 0.86, metalness: 0.04 });
}

export function createProceduralAvatarHead(input: {
  skinColor: THREE.ColorRepresentation;
  accentColor: THREE.ColorRepresentation;
  mouthColor?: THREE.ColorRepresentation;
}): ProceduralAvatarHeadVisual {
  const head = new THREE.Mesh(new THREE.SphereGeometry(0.18, 20, 20), createMaterial(input.skinColor));

  const mouth = new THREE.Mesh(
    new THREE.BoxGeometry(0.12, 0.028, 0.024),
    createMaterial(input.mouthColor ?? 0x5a1f24)
  );
  mouth.position.set(0, -0.055, -0.165);
  head.add(mouth);

  const hair = new THREE.Mesh(new THREE.SphereGeometry(0.12, 16, 16), createMaterial(input.accentColor));
  hair.scale.set(1.1, 0.72, 1.1);
  hair.position.set(0, 0.14, -0.01);
  head.add(hair);

  return { head, mouth, hair };
}

export function applyProceduralMouthState(mouth: THREE.Mesh, mouthAmount: number): void {
  const clampedAmount = THREE.MathUtils.clamp(mouthAmount, 0, 1);
  mouth.scale.y = 1 + clampedAmount * 4.6;
  mouth.position.y = -0.055 - clampedAmount * 0.02;
}

export function createProceduralAvatarInstance(preset: LoadedAvatarPreset): AvatarVisualInstance {
  const group = new THREE.Group();
  group.name = `avatar:${preset.preset.avatarId}`;

  const body = new THREE.Mesh(new THREE.CapsuleGeometry(0.2, 0.72, 6, 12), createMaterial(preset.recipe.palette.primary));
  body.position.y = 0.9;
  group.add(body);

  const { head } = createProceduralAvatarHead({
    skinColor: preset.recipe.palette.skin,
    accentColor: preset.recipe.palette.accent
  });
  head.position.y = 1.56;
  group.add(head);

  const shoulderLeft = new THREE.Mesh(new THREE.SphereGeometry(0.07, 14, 14), createMaterial(preset.recipe.palette.accent));
  shoulderLeft.position.set(-0.24, 1.22, 0);
  group.add(shoulderLeft);

  const shoulderRight = shoulderLeft.clone();
  shoulderRight.position.x = 0.24;
  group.add(shoulderRight);

  const outline = new THREE.Mesh(
    new THREE.RingGeometry(0.34, 0.39, 28),
    new THREE.MeshBasicMaterial({ color: 0xf7f2e8, transparent: true, opacity: 0.18, side: THREE.DoubleSide })
  );
  outline.rotation.x = -Math.PI / 2;
  outline.position.y = 0.02;
  group.add(outline);

  return {
    avatarId: preset.preset.avatarId,
    label: preset.preset.label,
    group,
    setHighlighted(highlighted: boolean) {
      outline.material = new THREE.MeshBasicMaterial({
        color: highlighted ? 0xffe7a1 : 0xf7f2e8,
        transparent: true,
        opacity: highlighted ? 0.55 : 0.18,
        side: THREE.DoubleSide
      });
      group.scale.setScalar(highlighted ? 1.06 : 1);
    }
  };
}

export function positionAvatarRing(instances: AvatarVisualInstance[], radius = 3.8): void {
  instances.forEach((instance, index) => {
    const angle = (index / instances.length) * Math.PI * 2;
    instance.group.position.set(Math.cos(angle) * radius, 0, Math.sin(angle) * radius);
    instance.group.lookAt(0, 1.2, 0);
  });
}
