import * as THREE from "three";

import type { CompactPoseFrame } from "./avatar-types.js";
import type { AvatarHandOrientation } from "./avatar-xr-hands.js";

// Older publishers sent identity for both hands, even while tracking.
export const LEFT_GRIP_TRACKED = 1 << 4;
export const RIGHT_GRIP_TRACKED = 1 << 5;
const Y_AXIS = new THREE.Vector3(0, 1, 0);

export function rootRelativeGrip(world: AvatarHandOrientation | null | undefined, yaw: number): THREE.Quaternion | null {
  if (!world) return null;
  return new THREE.Quaternion(world.x, world.y, world.z, world.w)
    .premultiply(new THREE.Quaternion().setFromAxisAngle(Y_AXIS, -yaw));
}

export function encodeWorldGrip(local: AvatarHandOrientation | undefined, yaw: number) {
  const world = local
    ? new THREE.Quaternion(local.x, local.y, local.z, local.w)
      .premultiply(new THREE.Quaternion().setFromAxisAngle(Y_AXIS, yaw))
    : new THREE.Quaternion();
  return { qx: world.x, qy: world.y, qz: world.z, qw: world.w };
}

export function readWorldGrip(frame: CompactPoseFrame, side: "leftHand" | "rightHand"): THREE.Quaternion | null {
  if (!(frame.flags & (side === "leftHand" ? LEFT_GRIP_TRACKED : RIGHT_GRIP_TRACKED))) return null;
  const { qx, qy, qz, qw } = frame[side];
  const lengthSquared = qx * qx + qy * qy + qz * qz + qw * qw;
  if (!Number.isFinite(lengthSquared) || lengthSquared < 1e-6) return null;
  return new THREE.Quaternion(qx, qy, qz, qw).normalize();
}
