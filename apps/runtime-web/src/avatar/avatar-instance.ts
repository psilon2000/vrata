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
    leftGrip?: THREE.Quaternion | null;
    rightGrip?: THREE.Quaternion | null;
    deltaSeconds?: number;
    seated?: boolean;
    visibility: AvatarSelfVisibility;
  }): void;
  setRenderVisibility(visibility: AvatarSelfVisibility, followProceduralHands?: boolean): void;
  bodyExtent: { minY: number; maxY: number };
  getMouthAmount(): number;
  getWristRotations(): { left: THREE.QuaternionTuple | null; right: THREE.QuaternionTuple | null };
  dispose(): void;
}

const RIG_FORWARD = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), Math.PI);
const NEUTRAL_HEAD_HEIGHT = 1.6;

export function computeAvatarBlink(elapsedSeconds: number): number {
  return Math.max(0, 1 - Math.abs((elapsedSeconds % 4) - 3.6) / 0.08);
}

function findBone(root: THREE.Object3D, name: string): THREE.Bone | undefined {
  const node = root.getObjectByName(name);
  return node instanceof THREE.Bone ? node : undefined;
}

function createWristDriver(group: THREE.Group, wrist: THREE.Bone) {
  const elbow = wrist.parent!;
  const shoulder = elbow.parent!;
  const wristRestPosition = wrist.position.clone();
  const wristRestRotation = wrist.quaternion.clone();
  const elbowRestRotation = elbow.quaternion.clone();
  const shoulderRestRotation = shoulder.quaternion.clone();
  const wristRestInGroup = wrist.getWorldQuaternion(new THREE.Quaternion()).normalize();
  const target = new THREE.Vector3();
  const handTarget = new THREE.Vector3();
  const origin = new THREE.Vector3();
  const elbowPosition = new THREE.Vector3();
  const wristPosition = new THREE.Vector3();
  const upperDirection = new THREE.Vector3();
  const lowerDirection = new THREE.Vector3();
  const axis = new THREE.Vector3();
  const bend = new THREE.Vector3();
  const rotation = new THREE.Quaternion();
  const groupRotation = new THREE.Quaternion();
  const gripRotation = new THREE.Quaternion();
  const jointWorldRotation = new THREE.Quaternion();
  let reachWeight = 0;
  let hasGrip = false;

  function apply(handsOnly: boolean, followProceduralHands: boolean) {
    wrist.position.copy(wristRestPosition);
    shoulder.quaternion.copy(shoulderRestRotation);
    elbow.quaternion.copy(elbowRestRotation);

    const reach = followProceduralHands ? 1 : reachWeight;
    group.localToWorld(target.copy(handTarget));
    if (handsOnly) {
      wrist.position.copy(elbow.worldToLocal(target));
    } else if (reach > 0.001 && shoulder instanceof THREE.Bone && elbow instanceof THREE.Bone) {
      // Solve shoulder/elbow before the wrist so the sleeve follows the palm. Keep the authored
      // elbow bend plane and clamp an unreachable grip to the arm's physical reach.
      shoulder.getWorldPosition(origin);
      elbow.getWorldPosition(elbowPosition);
      wrist.getWorldPosition(wristPosition);
      upperDirection.subVectors(elbowPosition, origin);
      lowerDirection.subVectors(wristPosition, elbowPosition);
      const upperLength = upperDirection.length();
      const lowerLength = lowerDirection.length();
      axis.copy(wristPosition).lerp(target, reach).sub(origin);
      if (axis.lengthSq() > 1e-8 && upperLength > 0.001 && lowerLength > 0.001) {
        const distance = THREE.MathUtils.clamp(axis.length(), Math.abs(upperLength - lowerLength) + 0.001,
          upperLength + lowerLength - 0.001);
        axis.normalize();
        bend.copy(upperDirection).addScaledVector(axis, -upperDirection.dot(axis));
        if (bend.lengthSq() < 1e-8) bend.set(0, -1, 0).addScaledVector(axis, axis.y);
        if (bend.lengthSq() < 1e-8) bend.set(1, 0, 0);
        bend.normalize();
        const along = (distance * distance + upperLength * upperLength - lowerLength * lowerLength) / (2 * distance);
        bend.multiplyScalar(Math.sqrt(Math.max(0, upperLength * upperLength - along * along)));
        bend.addScaledVector(axis, along);
        lowerDirection.copy(axis).multiplyScalar(distance).sub(bend).normalize();
        rotation.setFromUnitVectors(upperDirection.normalize(), bend.normalize());
        shoulder.getWorldQuaternion(jointWorldRotation).premultiply(rotation);
        shoulder.quaternion.copy(shoulder.parent!.getWorldQuaternion(rotation).invert().multiply(jointWorldRotation).normalize());
        upperDirection.copy(wrist.getWorldPosition(wristPosition)).sub(elbow.getWorldPosition(elbowPosition)).normalize();
        rotation.setFromUnitVectors(upperDirection, lowerDirection);
        elbow.getWorldQuaternion(jointWorldRotation).premultiply(rotation);
        elbow.quaternion.copy(shoulder.getWorldQuaternion(rotation).invert().multiply(jointWorldRotation).normalize());
      }
    }

    // Grip is relative to the avatar root. Apply its delta to the authored palm basis, then
    // express the resulting orientation in the posed forearm's local coordinates.
    group.getWorldQuaternion(groupRotation).multiply(gripRotation).multiply(wristRestInGroup);
    wrist.quaternion.copy(elbow.getWorldQuaternion(rotation).invert().multiply(groupRotation).normalize());
    if (!handsOnly && reachWeight <= 0.001 && !hasGrip) wrist.quaternion.copy(wristRestRotation);
  }

  return {
    apply,
    sample(point: AvatarPosePoint, grip: THREE.Quaternion | null | undefined, blend: number) {
      handTarget.copy(point);
      hasGrip = Boolean(grip);
      gripRotation.slerp(grip ?? rotation.identity(), blend);
      reachWeight = THREE.MathUtils.lerp(reachWeight, Number(hasGrip), blend);
    }
  };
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
      node.frustumCulled = false; // Head and wrist motion can leave the authored bounds.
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
  const chest = findBone(rig, "chest");
  const chestParent = chest?.parent;
  const chestBase = chest?.getWorldPosition(new THREE.Vector3());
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
  const moveLeftWrist = leftWrist?.parent?.parent && createWristDriver(group, leftWrist);
  const moveRightWrist = rightWrist?.parent?.parent && createWristDriver(group, rightWrist);
  const bodyExtent = { minY: new THREE.Box3().setFromObject(group).min.y, maxY: headBase.y };
  function setRenderVisibility(visibility: AvatarSelfVisibility, followProceduralHands = false) {
    const handsOnly = visibility === "hands-only";
    group.visible = visibility !== "hidden";
    for (const mesh of meshes) {
      mesh.visible = !handsOnly || palms.has(mesh);
    }
    moveLeftWrist?.apply(handsOnly && Boolean(leftPalm), followProceduralHands);
    moveRightWrist?.apply(handsOnly && Boolean(rightPalm), followProceduralHands);
  }

  return {
    group,
    bodyExtent,
    getMouthAmount: () => mouth[0]!.weights[mouth[0]!.index]!,
    getWristRotations() {
      group.getWorldQuaternion(parentRotation).invert();
      const readWrist = (wrist: THREE.Bone | undefined) =>
        wrist?.getWorldQuaternion(rotation).premultiply(parentRotation).normalize().toArray() ?? null;
      return { left: readWrist(leftWrist), right: readWrist(rightWrist) };
    },
    hasLeftPalm: Boolean(leftPalm),
    hasRightPalm: Boolean(rightPalm),
    setRenderVisibility,
    update(input) {
      if (chest && chestParent && chestBase) {
        // The waist stays on the seat while the chest follows the tracked head height.
        // The mesh blends from the fixed spine to the chest; no scaling of the face or hands.
        position.copy(chestBase);
        if (input.seated) position.y += THREE.MathUtils.clamp(input.head.y - NEUTRAL_HEAD_HEIGHT, -0.14, 0.28);
        chest.position.copy(chestParent.worldToLocal(group.localToWorld(position)));
      }
      position.set(input.head.x + headBase.x, input.head.y + headOffsetY, input.head.z + headBase.z);
      head.position.copy(headParent.worldToLocal(group.localToWorld(position)));
      headParent.getWorldQuaternion(parentRotation).invert();
      group.getWorldQuaternion(rotation)
        .multiply(headDelta.setFromEuler(input.headRotation))
        .multiply(headBaseRotation);
      head.quaternion.multiplyQuaternions(parentRotation, rotation);
      for (const { weights, index } of blink) weights[index] = input.blinkAmount;
      // The authored viseme is fully open at 1. At conversational levels a
      // linear weight moves the lips by less than a pixel in the room mirror.
      const level = THREE.MathUtils.clamp(input.mouthAmount, 0, 1);
      const speechWeight = level / (0.30 + 0.70 * level);
      for (const { weights, index } of mouth) weights[index] = speechWeight;
      const blend = input.deltaSeconds === undefined ? 1 : 1 - Math.exp(-18 * Math.max(0, input.deltaSeconds));
      moveLeftWrist?.sample(input.leftHand, input.leftGrip, blend);
      moveRightWrist?.sample(input.rightHand, input.rightGrip, blend);
      setRenderVisibility(input.visibility);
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
