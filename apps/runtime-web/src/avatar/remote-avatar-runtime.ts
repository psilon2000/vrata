import * as THREE from "three";

import { applyProceduralMouthState, computeAvatarBlink, createProceduralAvatarHead } from "./avatar-instance.js";
import { createAvatarModelSlot, type AvatarRoomAssets } from "./avatar-model-slot.js";
import { readWorldGrip, rootRelativeGrip } from "./avatar-grip.js";
import { disposeSceneObject } from "../scene-dispose.js";
import type { AvatarLipsyncSourceState, AvatarLipsyncState } from "./avatar-lipsync.js";
import { createAvatarPoseBuffer, pushAvatarPoseFrame, pruneAvatarPoseBuffer, sampleAvatarPoseBuffer, type AvatarPoseBuffer } from "./avatar-pose-buffer.js";
import { resolveSeatRootPosition } from "./avatar-seating.js";
import { createMotionTrack, pushMotionSample, sampleMotion, type MotionTrack } from "../motion-state.js";
import type { PresenceState } from "../index.js";
import type { SceneBundleSeatAnchor } from "../scene-bundle.js";
import type { CompactPoseFrame } from "./avatar-types.js";
import { normalizePoseTransform } from "../pose.js";

export interface RemoteAvatarReliableStateView {
  participantId: string;
  avatarId: string;
  inputMode: string;
  updatedAt: string;
  audioActive: boolean;
  seated: boolean;
  seatId?: string;
}

export interface RemoteAvatarPoseFrameView {
  participantId: string;
  seq: number;
  locomotionMode: number;
  sentAtMs: number;
  frame: CompactPoseFrame;
}

export interface RemoteAvatarDebugState {
  remoteAvatarCount: number;
  remoteTargets: Array<{ id: string; x: number; z: number }>;
  remoteParticipants: Array<{
    participantId: string;
    mode: PresenceState["mode"];
    root: { x: number; y: number; z: number; yaw: number };
    body: { x: number; y: number; z: number; yaw: number };
    head: { x: number; y: number; z: number; yaw: number; pitch: number };
    lastSeq: number;
    staleMs: number;
    updateHz: number;
    interpolationDelayMs: number;
    maxObservedJumpM: number;
    audioJoined: boolean;
    muted: boolean;
    speaking: boolean;
    activeAudio: boolean;
    hasVisualEntity: boolean;
    hasAudioNode: boolean;
    appliedRootYaw: number;
    appliedHeadYaw: number;
    /** Cushion height of the seat the participant reports sitting on; null while standing or for an unknown seat. */
    seatCushionY: number | null;
    /** Position, vertical extent and visibility of the drawn body mesh, unlike the received root/body above. */
    renderedBody: { x: number; y: number; z: number; bottomY: number; topY: number; visible: boolean } | null;
  }>;
  remoteAvatarReliableCount: number;
  remoteAvatarPoseCount: number;
  remoteAvatarReliableStates: Array<{ participantId: string; avatarId: string; inputMode: string; updatedAt: string }>;
  remoteAvatarPoseFrames: Array<{ participantId: string; seq: number; locomotionMode: number; sentAtMs: number }>;
  remoteAvatarParticipants: Array<{
    participantId: string;
    avatarId: string | null;
    inputMode: string | null;
    presenceSeen: boolean;
    hasReliableState: boolean;
    hasPoseFrame: boolean;
    leftHandVisible: boolean;
    rightHandVisible: boolean;
    poseBufferDepth: number;
    droppedStaleCount: number;
    droppedReorderCount: number;
    lastPoseSeq: number | null;
    poseAgeMs: number | null;
    playbackDelayMs: number;
    mouthAmount: number;
    renderedModel: {
      avatarId: string;
      mouthAmount: number;
      left: THREE.QuaternionTuple | null;
      right: THREE.QuaternionTuple | null;
    } | null;
    speakingActive: boolean;
    lipsyncSourceState: AvatarLipsyncSourceState | null;
  }>;
}

interface RemoteAvatarParticipantModel {
  participantId: string;
  presenceSeen: boolean;
  reliableState: RemoteAvatarReliableStateView | null;
  poseFrame: RemoteAvatarPoseFrameView | null;
  presenceState: PresenceState | null;
  poseBuffer: AvatarPoseBuffer;
  leftHandVisible: boolean;
  rightHandVisible: boolean;
  lastPoseAppliedAtMs: number | null;
  presenceUpdateTimesMs: number[];
  observedJumpSamples: Array<{ observedAtMs: number; meters: number }>;
  lastPresenceRoot: { x: number; y: number; z: number } | null;
  lipsync: AvatarLipsyncState;
}

interface RemoteAvatarEntity {
  body: THREE.Mesh;
  head: THREE.Mesh;
  mouth: THREE.Mesh;
  leftHand: THREE.Mesh;
  rightHand: THREE.Mesh;
  hair: THREE.Mesh;
  status: THREE.Mesh<THREE.RingGeometry, THREE.MeshBasicMaterial>;
  model: ReturnType<typeof createAvatarModelSlot>;
  modelRoot: THREE.Group;
  selectedId: string | null;
  renderedModel: RemoteAvatarDebugState["remoteAvatarParticipants"][number]["renderedModel"];
  animationElapsedSeconds: number;
}

interface RemoteAvatarMotion {
  root: MotionTrack;
  body: MotionTrack;
  head: MotionTrack;
}

function getPresenceCaptureTime(updatedAt: string | undefined, fallbackNow: number): number {
  const parsed = updatedAt ? Date.parse(updatedAt) : Number.NaN;
  return Number.isFinite(parsed) ? parsed : fallbackNow;
}

function makeBody(bodyGeometry: THREE.BufferGeometry, color: number): THREE.Mesh {
  return new THREE.Mesh(bodyGeometry, new THREE.MeshStandardMaterial({ color, roughness: 0.45, metalness: 0.08 }));
}

function makeHeadVisual(headGeometry: THREE.BufferGeometry, color: number) {
  const headVisual = createProceduralAvatarHead({
    skinColor: color,
    accentColor: 0x4f6a8a
  });
  headVisual.head.rotation.order = "YXZ";
  headVisual.head.geometry.dispose();
  headVisual.head.geometry = headGeometry;
  const headMaterial = headVisual.head.material;
  if (headMaterial instanceof THREE.MeshStandardMaterial) {
    headMaterial.roughness = 0.3;
    headMaterial.metalness = 0.05;
  }
  return headVisual;
}

function makeHand(color: number): THREE.Mesh {
  return new THREE.Mesh(
    new THREE.SphereGeometry(0.09, 16, 16),
    new THREE.MeshStandardMaterial({ color, roughness: 0.35, metalness: 0.04 })
  );
}

function roundNumber(value: number, decimals = 3): number {
  const scale = 10 ** decimals;
  return Math.round(value * scale) / scale;
}

function distance3(a: { x: number; y: number; z: number }, b: { x: number; y: number; z: number }): number {
  return Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);
}

function lerpPosePoint(a: { x: number; y: number; z: number }, b: { x: number; y: number; z: number }, alpha: number): { x: number; y: number; z: number } {
  return {
    x: THREE.MathUtils.lerp(a.x, b.x, alpha),
    y: THREE.MathUtils.lerp(a.y, b.y, alpha),
    z: THREE.MathUtils.lerp(a.z, b.z, alpha)
  };
}

function lerpAngleRadians(current: number, target: number, alpha: number): number {
  const delta = Math.atan2(Math.sin(target - current), Math.cos(target - current));
  return current + delta * alpha;
}

function smoothingAlphaForDelta(baseAlphaAt60Hz: number, deltaSeconds: number): number {
  if (!Number.isFinite(deltaSeconds) || deltaSeconds <= 0) {
    return baseAlphaAt60Hz;
  }
  const normalizedDeltaSeconds = THREE.MathUtils.clamp(deltaSeconds, 1 / 240, 0.1);
  return THREE.MathUtils.clamp(1 - Math.pow(1 - baseAlphaAt60Hz, normalizedDeltaSeconds * 60), 0, 1);
}

function eulerFromQuaternion(rotation: { qx: number; qy: number; qz: number; qw: number }): { yaw: number; pitch: number } {
  const euler = new THREE.Euler(0, 0, 0, "YXZ");
  euler.setFromQuaternion(new THREE.Quaternion(rotation.qx, rotation.qy, rotation.qz, rotation.qw), "YXZ");
  return {
    yaw: euler.y,
    pitch: euler.x
  };
}

function computeUpdateHz(updateTimesMs: number[], nowMs: number): number {
  while (updateTimesMs.length > 0 && nowMs - updateTimesMs[0]! > 5000) {
    updateTimesMs.shift();
  }
  if (updateTimesMs.length < 2) {
    return 0;
  }
  const spanMs = updateTimesMs[updateTimesMs.length - 1]! - updateTimesMs[0]!;
  if (spanMs <= 0) {
    return 0;
  }
  return (updateTimesMs.length - 1) / (spanMs / 1000);
}

function computeMaxObservedJumpM(samples: Array<{ observedAtMs: number; meters: number }>, nowMs: number): number {
  while (samples.length > 0 && nowMs - samples[0]!.observedAtMs > 5000) {
    samples.shift();
  }
  return samples.reduce((maxJump, sample) => Math.max(maxJump, sample.meters), 0);
}

function resolvePlaybackDelayMs(recommendedPlaybackDelayMs: number, inputMode: string | null | undefined): number {
  if (inputMode === "desktop") {
    return Math.max(130, recommendedPlaybackDelayMs);
  }
  return recommendedPlaybackDelayMs;
}

function resolveRemoteBodyY(inputMode: string | null | undefined): number {
  return inputMode === "vr-controller" || inputMode === "vr-hand" ? 0.76 : 0.92;
}

function resolveRemoteBodyWorldY(rootY: number, inputMode: string | null | undefined): number {
  return rootY + resolveRemoteBodyY(inputMode);
}

// Standing desktop keeps the body top 4 cm under the head centre (1.56 m vs 1.60 m); a seated body keeps that
// relation to the head the pose places. The minimum keeps a visible torso if a tracked head dips to the cushion.
const SEATED_BODY_TOP_BELOW_HEAD_M = 0.04;
const SEATED_BODY_MIN_LENGTH_M = 0.3;

export interface RemoteBodyExtent {
  /** Body geometry bounds along Y at scale 1, relative to the mesh origin. */
  minY: number;
  maxY: number;
}

export interface RemoteBodyShape {
  centerY: number;
  scaleY: number;
  bottomY: number;
  topY: number;
}

/**
 * Standing: the full body at poseFrame.root.y plus the input-mode offset. Seated (cushion known): the body rests on
 * the cushion and reaches up to the head, so neither a lowered desktop rig nor a tracked VR head pushes it through
 * the seat. Orientation is not part of the shape; callers keep it yaw-only.
 */
export function resolveRemoteBodyShape(input: {
  rootY: number;
  headY: number;
  inputMode: string | null | undefined;
  seatCushionY: number | null;
  extent: RemoteBodyExtent;
}): RemoteBodyShape {
  const height = input.extent.maxY - input.extent.minY;
  if (input.seatCushionY === null || !Number.isFinite(input.seatCushionY) || !(height > 0)) {
    const centerY = resolveRemoteBodyWorldY(input.rootY, input.inputMode);
    return { centerY, scaleY: 1, bottomY: centerY + input.extent.minY, topY: centerY + input.extent.maxY };
  }
  const bottomY = input.seatCushionY;
  const topY = Math.max(input.headY - SEATED_BODY_TOP_BELOW_HEAD_M, bottomY + SEATED_BODY_MIN_LENGTH_M);
  const scaleY = (topY - bottomY) / height;
  return { centerY: bottomY - input.extent.minY * scaleY, scaleY, bottomY, topY };
}

function resolveInterpolatedPose(sample: ReturnType<typeof sampleAvatarPoseBuffer>, renderAtMs: number): CompactPoseFrame | null {
  const { previous, next, latest } = sample;
  if (previous && next && next.sentAtMs > previous.sentAtMs) {
    const alpha = THREE.MathUtils.clamp(
      (renderAtMs - previous.sentAtMs) / (next.sentAtMs - previous.sentAtMs),
      0,
      1
    );
    const nearest = alpha < 0.5 ? previous : next;
    const hand = (side: "leftHand" | "rightHand") => {
      const previousGrip = readWorldGrip(previous, side);
      const nextGrip = readWorldGrip(next, side);
      const grip = previousGrip && nextGrip ? previousGrip.slerp(nextGrip, alpha) : null;
      return {
        ...nearest[side],
        ...lerpPosePoint(previous[side], next[side], alpha),
        ...(grip ? { qx: grip.x, qy: grip.y, qz: grip.z, qw: grip.w } : {})
      };
    };
    return {
      ...next,
      sentAtMs: renderAtMs,
      flags: nearest.flags,
      root: {
        ...next.root,
        ...lerpPosePoint(previous.root, next.root, alpha),
        yaw: lerpAngleRadians(previous.root.yaw, next.root.yaw, alpha),
        vx: THREE.MathUtils.lerp(previous.root.vx, next.root.vx, alpha),
        vz: THREE.MathUtils.lerp(previous.root.vz, next.root.vz, alpha)
      },
      head: {
        ...next.head,
        ...lerpPosePoint(previous.head, next.head, alpha)
      },
      leftHand: hand("leftHand"),
      rightHand: hand("rightHand"),
      locomotion: {
        mode: nearest.locomotion.mode,
        speed: THREE.MathUtils.lerp(previous.locomotion.speed, next.locomotion.speed, alpha),
        angularVelocity: THREE.MathUtils.lerp(previous.locomotion.angularVelocity, next.locomotion.angularVelocity, alpha)
      }
    };
  }

  if (!latest || renderAtMs - latest.sentAtMs > 320) {
    return null;
  }
  if (sample.previous && latest.sentAtMs > sample.previous.sentAtMs && renderAtMs > latest.sentAtMs) {
    const intervalMs = latest.sentAtMs - sample.previous.sentAtMs;
    const extrapolationAlpha = THREE.MathUtils.clamp((renderAtMs - latest.sentAtMs) / intervalMs, 0, 1) * 0.7;
    const extrapolatePoint = (
      previous: { x: number; y: number; z: number },
      next: { x: number; y: number; z: number }
    ): { x: number; y: number; z: number } => ({
      x: next.x + (next.x - previous.x) * extrapolationAlpha,
      y: next.y + (next.y - previous.y) * extrapolationAlpha,
      z: next.z + (next.z - previous.z) * extrapolationAlpha
    });
    return {
      ...latest,
      sentAtMs: renderAtMs,
      root: {
        ...latest.root,
        ...extrapolatePoint(sample.previous.root, latest.root),
        yaw: lerpAngleRadians(sample.previous.root.yaw, latest.root.yaw, 1 + extrapolationAlpha),
        vx: latest.root.vx + (latest.root.vx - sample.previous.root.vx) * extrapolationAlpha,
        vz: latest.root.vz + (latest.root.vz - sample.previous.root.vz) * extrapolationAlpha
      },
      head: {
        ...latest.head,
        ...extrapolatePoint(sample.previous.head, latest.head)
      },
      leftHand: {
        ...latest.leftHand,
        ...extrapolatePoint(sample.previous.leftHand, latest.leftHand),
        gesture: latest.leftHand.gesture
      },
      rightHand: {
        ...latest.rightHand,
        ...extrapolatePoint(sample.previous.rightHand, latest.rightHand),
        gesture: latest.rightHand.gesture
      },
      locomotion: {
        mode: latest.locomotion.mode,
        speed: latest.locomotion.speed + (latest.locomotion.speed - sample.previous.locomotion.speed) * extrapolationAlpha,
        angularVelocity: latest.locomotion.angularVelocity + (latest.locomotion.angularVelocity - sample.previous.locomotion.angularVelocity) * extrapolationAlpha
      }
    };
  }
  return latest;
}

export function createRemoteAvatarRuntime(input: {
  scene: THREE.Scene;
  bodyGeometry: THREE.BufferGeometry;
  headGeometry: THREE.BufferGeometry;
  localParticipantId: string;
  /** Scene seat anchors of this receiver; a remote participant's reported seat resolves to its cushion height here. */
  getSeatAnchor?: (seatId: string) => SceneBundleSeatAnchor | undefined;
}) {
  const remoteAvatars = new Map<string, RemoteAvatarEntity>();
  const remoteMotionTracks = new Map<string, RemoteAvatarMotion>();
  const remoteAvatarParticipants = new Map<string, RemoteAvatarParticipantModel>();
  let assets: AvatarRoomAssets | null = null;
  if (!input.bodyGeometry.boundingBox) input.bodyGeometry.computeBoundingBox();
  const bodyExtent: RemoteBodyExtent = {
    minY: input.bodyGeometry.boundingBox!.min.y,
    maxY: input.bodyGeometry.boundingBox!.max.y
  };

  // The participant's own reliable state says whether its published pose is seated (it is sent from the same
  // current seat that lowers the sender's rig); the cushion comes from this receiver's scene seat anchor.
  function resolveSeatCushionY(reliableState: RemoteAvatarReliableStateView | null | undefined): number | null {
    if (!reliableState?.seated || typeof reliableState.seatId !== "string") return null;
    const anchor = input.getSeatAnchor?.(reliableState.seatId);
    return anchor ? resolveSeatRootPosition(anchor).y : null;
  }

  function resolveBodyShape(participant: RemoteAvatarParticipantModel | undefined, rootY: number, headY: number): RemoteBodyShape {
    return resolveRemoteBodyShape({
      rootY,
      headY,
      inputMode: participant?.reliableState?.inputMode ?? null,
      seatCushionY: resolveSeatCushionY(participant?.reliableState),
      extent: bodyExtent
    });
  }

  function ensureParticipantModel(participantId: string): RemoteAvatarParticipantModel {
    let model = remoteAvatarParticipants.get(participantId);
    if (!model) {
      model = {
        participantId,
        presenceSeen: false,
        reliableState: null,
        poseFrame: null,
        presenceState: null,
        poseBuffer: createAvatarPoseBuffer(),
        leftHandVisible: false,
        rightHandVisible: false,
        lastPoseAppliedAtMs: null,
        presenceUpdateTimesMs: [],
        observedJumpSamples: [],
        lastPresenceRoot: null,
        lipsync: {
          mouthAmount: 0,
          speakingActive: false,
          sourceState: "idle"
        }
      };
      remoteAvatarParticipants.set(participantId, model);
    }
    return model;
  }

  function ensureRemoteAvatar(participant: PresenceState): RemoteAvatarEntity {
    let entity = remoteAvatars.get(participant.participantId);
    if (!entity) {
      const body = makeBody(input.bodyGeometry, participant.activeMedia.audio ? 0x5fc8ff : 0xbfd8ee);
      const { head, hair, mouth } = makeHeadVisual(input.headGeometry, 0xf6fbff);
      const leftHand = makeHand(0xf2b3a0);
      const rightHand = makeHand(0xf2b3a0);
      const status = new THREE.Mesh(
        new THREE.RingGeometry(0.28, 0.31, 32),
        new THREE.MeshBasicMaterial({ transparent: true, depthWrite: false, side: THREE.DoubleSide })
      );
      status.rotation.x = -Math.PI / 2;
      status.visible = false;
      const modelRoot = new THREE.Group();
      modelRoot.name = `remote-avatar:${participant.participantId}`;
      input.scene.add(body, head, leftHand, rightHand, status, modelRoot);
      entity = {
        body, head, hair, mouth, leftHand, rightHand, status, modelRoot,
        model: createAvatarModelSlot(modelRoot),
        selectedId: null,
        renderedModel: null,
        animationElapsedSeconds: (remoteAvatars.size * 0.7) % 4
      };
      remoteAvatars.set(participant.participantId, entity);
      selectAvatar(entity, remoteAvatarParticipants.get(participant.participantId)?.reliableState?.avatarId ?? null);
      const root = normalizePoseTransform(participant.rootTransform);
      const bodyTransform = normalizePoseTransform(participant.bodyTransform, { x: root.x, y: 0.92, z: root.z, yaw: root.yaw });
      const headTransform = normalizePoseTransform(participant.headTransform, { x: root.x, y: 1.58, z: root.z, yaw: root.yaw, pitch: 0 });
      remoteMotionTracks.set(participant.participantId, {
        root: pushMotionSample(createMotionTrack(), { x: root.x, z: root.z, yaw: root.yaw, capturedAtMs: getPresenceCaptureTime(participant.updatedAt, Date.now()) }),
        body: pushMotionSample(createMotionTrack(), { x: bodyTransform.x, z: bodyTransform.z, yaw: bodyTransform.yaw, capturedAtMs: getPresenceCaptureTime(participant.updatedAt, Date.now()) }),
        head: pushMotionSample(createMotionTrack(), { x: headTransform.x, z: headTransform.z, yaw: headTransform.yaw, pitch: headTransform.pitch, capturedAtMs: getPresenceCaptureTime(participant.updatedAt, Date.now()) })
      });
    }
    return entity;
  }

  function selectAvatar(entity: RemoteAvatarEntity, avatarId: string | null): void {
    const preset = assets?.presets.find((candidate) => candidate.preset.avatarId === avatarId);
    entity.selectedId = preset?.preset.avatarId ?? null;
    entity.renderedModel = null;
    const palette = preset?.recipe.palette;
    const bodyMaterial = entity.body.material as THREE.MeshStandardMaterial;
    bodyMaterial.color.set(palette?.primary ?? 0xbfd8ee);
    bodyMaterial.emissiveIntensity = 0;
    (entity.head.material as THREE.MeshStandardMaterial).color.set(palette?.skin ?? 0xf6fbff);
    (entity.hair.material as THREE.MeshStandardMaterial).color.set(palette?.accent ?? 0x4f6a8a);
    for (const hand of [entity.leftHand, entity.rightHand]) {
      (hand.material as THREE.MeshStandardMaterial).color.set(palette?.accent ?? 0xf2b3a0);
    }
    entity.model.select(preset, assets?.models);
  }

  function removeRemoteAvatar(entity: RemoteAvatarEntity): void {
    entity.model.clear();
    entity.modelRoot.removeFromParent();
    // Body and head geometries belong to the room and are used by all fallback meshes.
    (entity.body.material as THREE.Material).dispose();
    (entity.head.material as THREE.Material).dispose();
    entity.body.removeFromParent();
    entity.head.removeFromParent();
    for (const object of [entity.mouth, entity.hair, entity.leftHand, entity.rightHand, entity.status]) {
      disposeSceneObject(object);
    }
  }

  function modelOriginY(rootY: number, seatCushionY: number | null, extent: RemoteBodyExtent): number {
    return seatCushionY === null ? rootY : seatCushionY - extent.minY;
  }

  function syncDebugState(debugState: RemoteAvatarDebugState): void {
    const nowMs = Date.now();
    debugState.remoteAvatarCount = remoteAvatars.size;
    debugState.remoteTargets = Array.from(remoteMotionTracks.entries()).map(([id, track]) => {
      const latest = track.root.samples[track.root.samples.length - 1];
      return { id, x: Number((latest?.x ?? 0).toFixed(2)), z: Number((latest?.z ?? 0).toFixed(2)) };
    });
    debugState.remoteAvatarReliableStates = Array.from(remoteAvatarParticipants.values())
      .map((participant) => participant.reliableState)
      .filter((state): state is RemoteAvatarReliableStateView => Boolean(state))
      .sort((a, b) => a.participantId.localeCompare(b.participantId))
      .map(({ participantId, avatarId, inputMode, updatedAt }) => ({ participantId, avatarId, inputMode, updatedAt }));
    debugState.remoteAvatarPoseFrames = Array.from(remoteAvatarParticipants.values())
      .map((participant) => participant.poseFrame)
      .filter((frame): frame is RemoteAvatarPoseFrameView => Boolean(frame))
      .sort((a, b) => a.participantId.localeCompare(b.participantId))
      .map(({ participantId, seq, locomotionMode, sentAtMs }) => ({ participantId, seq, locomotionMode, sentAtMs }));
    debugState.remoteParticipants = Array.from(remoteAvatarParticipants.values())
      .filter((participant) => participant.presenceState !== null || remoteAvatars.has(participant.participantId))
      .sort((a, b) => a.participantId.localeCompare(b.participantId))
      .map((participant) => {
        const entity = remoteAvatars.get(participant.participantId);
        const presence = participant.presenceState;
        const root = normalizePoseTransform(presence?.rootTransform);
        const head = normalizePoseTransform(presence?.headTransform, {
          x: root.x,
          y: 1.58,
          z: root.z,
          yaw: root.yaw,
          pitch: 0
        });
        const poseFrame = participant.poseFrame?.frame ?? null;
        const poseHead = poseFrame ? eulerFromQuaternion(poseFrame.head) : null;
        const debugRoot = poseFrame
          ? { x: poseFrame.root.x, y: poseFrame.root.y, z: poseFrame.root.z, yaw: poseFrame.root.yaw }
          : root;
        const seatCushionY = resolveSeatCushionY(participant.reliableState);
        const model = entity?.model.instance;
        const extent = model?.bodyExtent;
        const debugBody = poseFrame
          ? {
            x: poseFrame.root.x,
            y: extent
              ? modelOriginY(poseFrame.root.y, seatCushionY, extent) + (extent.minY + extent.maxY) / 2
              : resolveBodyShape(participant, poseFrame.root.y, poseFrame.head.y).centerY,
            z: poseFrame.root.z,
            yaw: poseFrame.root.yaw
          }
          : normalizePoseTransform(presence?.bodyTransform, {
            x: root.x,
            y: resolveRemoteBodyWorldY(root.y, participant.reliableState?.inputMode ?? null),
            z: root.z,
            yaw: root.yaw
          });
        const debugHead = poseFrame && poseHead
          ? { x: poseFrame.head.x, y: poseFrame.head.y, z: poseFrame.head.z, yaw: poseHead.yaw, pitch: poseHead.pitch }
          : head;
        const playbackDelayMs = resolvePlaybackDelayMs(participant.poseBuffer.recommendedPlaybackDelayMs, participant.reliableState?.inputMode ?? null);
        const captureTimeMs = presence ? getPresenceCaptureTime(presence.updatedAt, nowMs) : participant.poseFrame?.sentAtMs ?? nowMs;
        const modelPosition = model?.group.visible ? entity?.modelRoot.position : undefined;
        return {
          participantId: participant.participantId,
          mode: presence?.mode ?? "desktop",
          root: {
            x: roundNumber(debugRoot.x),
            y: roundNumber(debugRoot.y),
            z: roundNumber(debugRoot.z),
            yaw: roundNumber(debugRoot.yaw)
          },
          body: {
            x: roundNumber(debugBody.x),
            y: roundNumber(debugBody.y),
            z: roundNumber(debugBody.z),
            yaw: roundNumber(debugBody.yaw)
          },
          head: {
            x: roundNumber(debugHead.x),
            y: roundNumber(debugHead.y),
            z: roundNumber(debugHead.z),
            yaw: roundNumber(debugHead.yaw),
            pitch: roundNumber(debugHead.pitch)
          },
          lastSeq: Math.max(presence?.seq ?? 0, participant.poseBuffer.lastSeq ?? 0),
          staleMs: Math.max(0, nowMs - captureTimeMs),
          updateHz: roundNumber(computeUpdateHz(participant.presenceUpdateTimesMs, nowMs), 2),
          interpolationDelayMs: playbackDelayMs,
          maxObservedJumpM: roundNumber(computeMaxObservedJumpM(participant.observedJumpSamples, nowMs)),
          audioJoined: presence?.audioJoined ?? presence?.activeMedia.audio ?? participant.reliableState?.audioActive ?? false,
          muted: presence?.muted ?? participant.reliableState?.audioActive === false,
          speaking: presence?.speaking ?? false,
          activeAudio: presence?.activeMedia.audio ?? participant.reliableState?.audioActive ?? false,
          hasVisualEntity: Boolean(entity),
          hasAudioNode: false,
          appliedRootYaw: roundNumber(entity?.body.rotation.y ?? root.yaw),
          appliedHeadYaw: roundNumber(entity?.head.rotation.y ?? head.yaw),
          seatCushionY: seatCushionY === null ? null : roundNumber(seatCushionY),
          renderedBody: modelPosition && extent ? {
            x: roundNumber(modelPosition.x),
            y: roundNumber(modelPosition.y + (extent.minY + extent.maxY) / 2),
            z: roundNumber(modelPosition.z),
            bottomY: roundNumber(modelPosition.y + extent.minY),
            topY: roundNumber(modelPosition.y + extent.maxY),
            visible: entity?.modelRoot.parent === input.scene
          } : entity
            ? {
              x: roundNumber(entity.body.position.x),
              y: roundNumber(entity.body.position.y),
              z: roundNumber(entity.body.position.z),
              bottomY: roundNumber(entity.body.position.y + bodyExtent.minY * entity.body.scale.y),
              topY: roundNumber(entity.body.position.y + bodyExtent.maxY * entity.body.scale.y),
              visible: entity.body.visible && entity.body.parent === input.scene
            }
            : null
        };
      });
    debugState.remoteAvatarParticipants = Array.from(remoteAvatarParticipants.values())
      .sort((a, b) => a.participantId.localeCompare(b.participantId))
      .map((participant) => {
        const entity = remoteAvatars.get(participant.participantId);
        return {
          participantId: participant.participantId,
          avatarId: participant.reliableState?.avatarId ?? null,
          inputMode: participant.reliableState?.inputMode ?? null,
          presenceSeen: participant.presenceSeen,
          hasReliableState: participant.reliableState !== null,
          hasPoseFrame: participant.poseFrame !== null,
          leftHandVisible: participant.leftHandVisible || entity?.leftHand.visible || false,
          rightHandVisible: participant.rightHandVisible || entity?.rightHand.visible || false,
          poseBufferDepth: participant.poseBuffer.frames.length,
          droppedStaleCount: participant.poseBuffer.droppedStaleCount,
          droppedReorderCount: participant.poseBuffer.droppedReorderCount,
          lastPoseSeq: participant.poseBuffer.lastSeq,
          poseAgeMs: participant.poseFrame ? Math.max(0, Date.now() - participant.poseFrame.sentAtMs) : null,
          playbackDelayMs: resolvePlaybackDelayMs(participant.poseBuffer.recommendedPlaybackDelayMs, participant.reliableState?.inputMode ?? null),
          mouthAmount: Number(participant.lipsync.mouthAmount.toFixed(3)),
          renderedModel: entity?.renderedModel ?? null,
          speakingActive: participant.lipsync.speakingActive,
          lipsyncSourceState: participant.lipsync.sourceState
        };
      });
    debugState.remoteAvatarReliableCount = debugState.remoteAvatarReliableStates.length;
    debugState.remoteAvatarPoseCount = debugState.remoteAvatarPoseFrames.length;
  }

  return {
    setAssets(next: AvatarRoomAssets | null): void {
      if (assets === next) return;
      assets = next;
      for (const [id, entity] of remoteAvatars) {
        selectAvatar(entity, remoteAvatarParticipants.get(id)?.reliableState?.avatarId ?? null);
      }
    },
    getAudioTarget(participantId: string): THREE.Vector3 | null {
      const entity = remoteAvatars.get(participantId);
      return entity?.head.position ?? entity?.body.position ?? null;
    },
    applySnapshotParticipants(people: PresenceState[], debugState: RemoteAvatarDebugState): void {
      const activeIds = new Set<string>();
      for (const person of people) {
        if (person.participantId === input.localParticipantId) continue;
        activeIds.add(person.participantId);
        const model = ensureParticipantModel(person.participantId);
        const previousPresence = model.presenceState;
        model.presenceSeen = true;
        model.presenceState = person;
        const entity = ensureRemoteAvatar(person);
        const current = remoteMotionTracks.get(person.participantId) ?? { root: createMotionTrack(), body: createMotionTrack(), head: createMotionTrack() };
        const nowMs = Date.now();
        const capturedAtMs = getPresenceCaptureTime(person.updatedAt, nowMs);
        if (model.presenceUpdateTimesMs[model.presenceUpdateTimesMs.length - 1] !== capturedAtMs) {
          model.presenceUpdateTimesMs.push(capturedAtMs);
        }
        const root = normalizePoseTransform(person.rootTransform);
        const bodyTransform = normalizePoseTransform(person.bodyTransform, { x: root.x, y: 0.92, z: root.z, yaw: root.yaw });
        const headTransform = normalizePoseTransform(person.headTransform, { x: root.x, y: 1.58, z: root.z, yaw: root.yaw, pitch: 0 });
        const nextRoot = { x: root.x, y: root.y, z: root.z };
        if (model.lastPresenceRoot && (previousPresence?.seq ?? 0) > 0 && (person.seq ?? 0) > 0) {
          model.observedJumpSamples.push({
            observedAtMs: nowMs,
            meters: distance3(model.lastPresenceRoot, nextRoot)
          });
        }
        model.lastPresenceRoot = nextRoot;
        remoteMotionTracks.set(person.participantId, {
          root: pushMotionSample(current.root, { x: root.x, z: root.z, yaw: root.yaw, capturedAtMs }),
          body: pushMotionSample(current.body, { x: bodyTransform.x, z: bodyTransform.z, yaw: bodyTransform.yaw, capturedAtMs }),
          head: pushMotionSample(current.head, { x: headTransform.x, z: headTransform.z, yaw: headTransform.yaw, pitch: headTransform.pitch, capturedAtMs })
        });
        if (entity.body.position.lengthSq() === 0) {
          entity.body.position.set(bodyTransform.x, bodyTransform.y, bodyTransform.z);
          entity.head.position.set(headTransform.x, headTransform.y, headTransform.z);
          entity.body.rotation.y = bodyTransform.yaw;
          entity.head.rotation.y = headTransform.yaw;
          entity.head.rotation.x = headTransform.pitch;
        }
      }
      for (const [id, mesh] of remoteAvatars.entries()) {
        if (!activeIds.has(id)) {
          removeRemoteAvatar(mesh);
          remoteAvatars.delete(id);
          remoteMotionTracks.delete(id);
          remoteAvatarParticipants.delete(id);
        }
      }
      syncDebugState(debugState);
    },
    ingestReliableState(state: RemoteAvatarReliableStateView, debugState: RemoteAvatarDebugState): void {
      if (state.participantId === input.localParticipantId) return;
      const participant = ensureParticipantModel(state.participantId);
      const previousId = participant.reliableState?.avatarId;
      participant.reliableState = state;
      const entity = remoteAvatars.get(state.participantId);
      if (entity && state.avatarId !== previousId) selectAvatar(entity, state.avatarId);
      syncDebugState(debugState);
    },
    ingestPoseFrame(participantId: string, frame: CompactPoseFrame, debugState: RemoteAvatarDebugState): void {
      if (participantId === input.localParticipantId) return;
      const participant = ensureParticipantModel(participantId);
      const result = pushAvatarPoseFrame(participant.poseBuffer, frame, Date.now());
      if (!result.accepted) {
        syncDebugState(debugState);
        return;
      }
      participant.poseFrame = {
        participantId,
        seq: frame.seq,
        locomotionMode: frame.locomotion.mode,
        sentAtMs: frame.sentAtMs,
        frame
      };
      syncDebugState(debugState);
    },
    setParticipantLipsync(participantId: string, lipsync: AvatarLipsyncState, debugState: RemoteAvatarDebugState): void {
      if (participantId === input.localParticipantId) return;
      const participant = ensureParticipantModel(participantId);
      participant.lipsync = lipsync;
      syncDebugState(debugState);
    },
    update(delta: number, debugState: RemoteAvatarDebugState): void {
      const nowMs = Date.now();
      const bodyPoseAlpha = smoothingAlphaForDelta(0.35, delta);
      const headPoseAlpha = smoothingAlphaForDelta(0.45, delta);
      const fallbackBodyAlpha = smoothingAlphaForDelta(0.2, delta);
      const fallbackPoseAlpha = smoothingAlphaForDelta(0.25, delta);
      for (const [participantId, entity] of remoteAvatars.entries()) {
        const tracks = remoteMotionTracks.get(participantId);
        if (!tracks) continue;
        const participant = remoteAvatarParticipants.get(participantId);
        const playbackDelayMs = resolvePlaybackDelayMs(
          participant?.poseBuffer.recommendedPlaybackDelayMs ?? 100,
          participant?.reliableState?.inputMode ?? null
        );
        const renderAtMs = nowMs - playbackDelayMs;
        const bodySample = sampleMotion(tracks.body, renderAtMs);
        const headSample = sampleMotion(tracks.head, renderAtMs);
        const rootSample = sampleMotion(tracks.root, renderAtMs);
        const reliableState = participant?.reliableState ?? null;
        const lipsync = participant?.lipsync ?? { mouthAmount: 0, speakingActive: false, sourceState: "idle" as const };
        if (participant) {
          pruneAvatarPoseBuffer(participant.poseBuffer, nowMs);
        }
        const poseFrame = participant ? resolveInterpolatedPose(sampleAvatarPoseBuffer(participant.poseBuffer, renderAtMs), renderAtMs) : null;
        const mode = reliableState?.inputMode ?? participant?.presenceState?.mode;
        const audioActive = reliableState?.audioActive ?? participant?.presenceState?.activeMedia.audio ?? false;
        const color = mode === "mobile" ? 0xffc857
          : mode === "vr-controller" || mode === "vr-hand" || mode === "vr" ? 0x8be9fd
          : audioActive ? 0x5fc8ff : 0xbfd8ee;
        if (!entity.selectedId) {
          const material = entity.body.material as THREE.MeshStandardMaterial;
          material.color.setHex(color);
          material.emissive.setHex(lipsync.speakingActive ? 0x193247 : 0x000000);
          material.emissiveIntensity = lipsync.speakingActive ? 0.35 : 0;
        }
        applyProceduralMouthState(entity.mouth, lipsync.mouthAmount);
        entity.mouth.visible = true;
        if (poseFrame) {
          const bodyShape = resolveBodyShape(participant, poseFrame.root.y, poseFrame.head.y);
          entity.body.position.lerp(new THREE.Vector3(poseFrame.root.x, bodyShape.centerY, poseFrame.root.z), bodyPoseAlpha);
          entity.body.scale.y = THREE.MathUtils.lerp(entity.body.scale.y, bodyShape.scaleY, bodyPoseAlpha);
          entity.head.position.lerp(new THREE.Vector3(poseFrame.head.x, poseFrame.head.y, poseFrame.head.z), headPoseAlpha);
          entity.leftHand.position.lerp(new THREE.Vector3(poseFrame.leftHand.x, poseFrame.leftHand.y, poseFrame.leftHand.z), headPoseAlpha);
          entity.rightHand.position.lerp(new THREE.Vector3(poseFrame.rightHand.x, poseFrame.rightHand.y, poseFrame.rightHand.z), headPoseAlpha);
          entity.body.rotation.y = lerpAngleRadians(entity.body.rotation.y, poseFrame.root.yaw, bodyPoseAlpha);
          const headEuler = eulerFromQuaternion(poseFrame.head);
          entity.head.rotation.y = lerpAngleRadians(entity.head.rotation.y, headEuler.yaw, headPoseAlpha);
          entity.head.rotation.x = lerpAngleRadians(entity.head.rotation.x, headEuler.pitch, headPoseAlpha);
          entity.head.rotation.z = 0;
          entity.body.rotation.x = 0;
          entity.body.rotation.z = 0;
          const forceVrHandsVisible = reliableState?.inputMode === "vr-controller" || reliableState?.inputMode === "vr-hand";
          entity.leftHand.visible = forceVrHandsVisible || poseFrame.leftHand.gesture > 0;
          entity.rightHand.visible = forceVrHandsVisible || poseFrame.rightHand.gesture > 0;
          if (participant) {
            participant.leftHandVisible = entity.leftHand.visible;
            participant.rightHandVisible = entity.rightHand.visible;
            participant.lastPoseAppliedAtMs = nowMs;
          }
        } else {
          if (bodySample && headSample) {
            const fallbackRootY = participant?.presenceState?.rootTransform?.y ?? 0;
            const fallbackHeadY = participant?.presenceState?.headTransform?.y ?? 1.58;
            const bodyShape = resolveBodyShape(participant, fallbackRootY, fallbackHeadY);
            entity.body.position.lerp(new THREE.Vector3(bodySample.x, bodyShape.centerY, bodySample.z), fallbackBodyAlpha);
            entity.body.scale.y = THREE.MathUtils.lerp(entity.body.scale.y, bodyShape.scaleY, fallbackBodyAlpha);
            entity.head.position.lerp(new THREE.Vector3(headSample.x, fallbackHeadY, headSample.z), fallbackPoseAlpha);
            entity.body.rotation.x = 0;
            entity.body.rotation.z = 0;
            const fallbackBodyYaw = rootSample?.yaw ?? bodySample.yaw ?? Math.atan2(headSample.x - bodySample.x, headSample.z - bodySample.z);
            entity.body.rotation.y = lerpAngleRadians(
              entity.body.rotation.y,
              fallbackBodyYaw,
              fallbackPoseAlpha
            );
            entity.head.rotation.y = lerpAngleRadians(entity.head.rotation.y, headSample.yaw ?? fallbackBodyYaw, fallbackPoseAlpha);
            entity.head.rotation.x = lerpAngleRadians(entity.head.rotation.x, headSample.pitch ?? 0, fallbackPoseAlpha);
            entity.head.rotation.z = 0;
          }
          entity.leftHand.visible = participant?.leftHandVisible ?? false;
          entity.rightHand.visible = participant?.rightHandVisible ?? false;
        }

        const model = entity.model.instance;
        const seatCushionY = resolveSeatCushionY(reliableState);
        const rootY = poseFrame?.root.y ?? participant?.presenceState?.rootTransform?.y ?? 0;
        entity.body.visible = entity.head.visible = !model;
        entity.status.visible = Boolean(entity.selectedId);
        entity.status.material.color.setHex(color);
        entity.status.material.opacity = lipsync.speakingActive ? 0.95 : audioActive ? 0.55 : 0.22;
        entity.status.position.set(entity.body.position.x, (seatCushionY ?? rootY) + 0.015, entity.body.position.z);
        if (!model) continue;
        entity.leftHand.visible = entity.rightHand.visible = false;

        const modelY = modelOriginY(rootY, seatCushionY, model.bodyExtent);
        const rootYaw = entity.body.rotation.y;
        const drawnModelY = model.group.visible
          ? THREE.MathUtils.lerp(entity.modelRoot.position.y, modelY, bodyPoseAlpha)
          : modelY;
        entity.modelRoot.position.set(entity.body.position.x, drawnModelY, entity.body.position.z);
        entity.modelRoot.rotation.y = rootYaw;
        entity.animationElapsedSeconds += delta;
        model.update({
          head: entity.modelRoot.worldToLocal(entity.head.position.clone()),
          headRotation: new THREE.Euler(entity.head.rotation.x, entity.head.rotation.y - rootYaw, 0, "YXZ"),
          leftHand: entity.modelRoot.worldToLocal(entity.leftHand.position.clone()),
          rightHand: entity.modelRoot.worldToLocal(entity.rightHand.position.clone()),
          leftGrip: poseFrame ? rootRelativeGrip(readWorldGrip(poseFrame, "leftHand"), rootYaw) : null,
          rightGrip: poseFrame ? rootRelativeGrip(readWorldGrip(poseFrame, "rightHand"), rootYaw) : null,
          deltaSeconds: delta,
          mouthAmount: lipsync.mouthAmount,
          blinkAmount: computeAvatarBlink(entity.animationElapsedSeconds),
          seated: seatCushionY !== null,
          visibility: "full-body"
        });
        entity.renderedModel = {
          avatarId: entity.selectedId!,
          mouthAmount: roundNumber(model.getMouthAmount()),
          ...model.getWristRotations()
        };
      }
      syncDebugState(debugState);
    },
    reset(debugState: RemoteAvatarDebugState): void {
      for (const mesh of remoteAvatars.values()) {
        removeRemoteAvatar(mesh);
      }
      remoteAvatars.clear();
      remoteMotionTracks.clear();
      remoteAvatarParticipants.clear();
      syncDebugState(debugState);
    },
    getParticipantModel(participantId: string): RemoteAvatarParticipantModel | null {
      return remoteAvatarParticipants.get(participantId) ?? null;
    }
  };
}
