import test from "node:test";
import assert from "node:assert/strict";
import * as THREE from "three";

import { AVATAR_SELECTION_KEY, createLocalAvatarController } from "./avatar-controller.js";
import type { LoadedAvatarPreset } from "./avatar-types.js";

function createPreset(avatarId: string): LoadedAvatarPreset {
  return {
    preset: {
      avatarId,
      label: avatarId,
      recipeId: avatarId,
      validation: {
        triangleCount: 1000,
        materialCount: 1,
        textureCount: 1,
        morphTargets: ["blink"],
        animationClips: ["idle"],
        skeletonSignature: "humanoid-v1/base"
      }
    },
    recipe: {
      schemaVersion: 1,
      avatarId,
      rig: "humanoid-v1",
      bodyVariant: "base",
      headVariant: "round",
      hairVariant: "short",
      outfitVariant: "hoodie",
      palette: {
        skin: "#f2d1b3",
        primary: "#355c7d",
        accent: "#f67280"
      },
      accessories: []
    }
  };
}

test("createLocalAvatarController restores preferred preset from storage", () => {
  const storage = {
    value: "preset-02",
    getItem(key: string) {
      return key === AVATAR_SELECTION_KEY ? this.value : null;
    },
    setItem(key: string, value: string) {
      if (key === AVATAR_SELECTION_KEY) {
        this.value = value;
      }
    }
  };

  const controller = createLocalAvatarController({
    presets: [createPreset("preset-01"), createPreset("preset-02")],
    diagnosticsInput: {
      catalogId: "technical-v1",
      packUrl: "/assets/avatars/avatar-pack.v1.glb",
      packFormat: "procedural-debug-v1",
      presetCount: 2,
      validatorSummary: ["preset-01:1000", "preset-02:1000"],
      sandboxEntryPoint: "/assets/avatars/catalog.v1.json"
    },
    storage
  });

  assert.equal(controller.selectedAvatarId, "preset-02");
  assert.equal(controller.snapshot.avatarId, "preset-02");
});

test("createLocalAvatarController updates diagnostics for vr fallback hands-only mode", () => {
  const controller = createLocalAvatarController({
    presets: [createPreset("preset-01")],
    diagnosticsInput: {
      catalogId: "technical-v1",
      packUrl: "/assets/avatars/avatar-pack.v1.glb",
      packFormat: "procedural-debug-v1",
      presetCount: 1,
      validatorSummary: ["preset-01:1000"],
      sandboxEntryPoint: "/assets/avatars/catalog.v1.json"
    }
  });

  controller.update({
    deltaSeconds: 0.016,
    inputMode: "vr-controller",
    xrPresenting: true,
    xrInputProfile: "none",
    rootPosition: { x: 0, y: 0, z: 0 },
    yaw: 0,
    headPosition: { x: 0, y: 1.6, z: 0 },
    moveX: 0,
    moveZ: 0,
    turnRate: 0
  });

  assert.equal(controller.diagnostics.visibilityState, "hands-only");
  assert.equal(controller.diagnostics.solveState, "fallback");
  assert.equal(controller.diagnostics.fallbackActive, true);
  assert.equal(controller.diagnostics.controllerProfile, "vr_no_controllers");
  assert.equal(controller.diagnostics.fallbackReason, "xr_input_missing_controllers");
  assert.equal(controller.diagnostics.xrInputProfile, "none");
  assert.equal(controller.root.children[0]?.visible, false);
  assert.equal(controller.root.children[2]?.visible, false);
  assert.equal(controller.snapshot.leftHand.visible, true);
  assert.equal(controller.snapshot.rightHand.visible, true);
});

test("createLocalAvatarController marks animation fallback when locomotion clip is unavailable", () => {
  const preset = createPreset("preset-01");
  preset.preset.validation.animationClips = ["idle"];

  const controller = createLocalAvatarController({
    presets: [preset],
    diagnosticsInput: {
      catalogId: "technical-v1",
      packUrl: "/assets/avatars/avatar-pack.v1.glb",
      packFormat: "procedural-debug-v1",
      presetCount: 1,
      validatorSummary: ["preset-01:1000"],
      sandboxEntryPoint: "/assets/avatars/catalog.v1.json"
    }
  });

  controller.update({
    deltaSeconds: 0.016,
    inputMode: "desktop",
    xrPresenting: false,
    xrInputProfile: null,
    rootPosition: { x: 0, y: 0, z: 0 },
    yaw: 0,
    headPosition: { x: 0, y: 1.6, z: 0 },
    moveX: 0,
    moveZ: 1,
    turnRate: 0
  });

  assert.equal(controller.diagnostics.locomotionState, "walk");
  assert.equal(controller.diagnostics.animationState, "idle");
  assert.equal(controller.diagnostics.fallbackReason, "animation_clip_fallback:walk");
});

test("createLocalAvatarController applies visible walk pose to body and hands", () => {
  const preset = createPreset("preset-01");
  preset.preset.validation.animationClips = ["idle", "walk"];

  const controller = createLocalAvatarController({
    presets: [preset],
    diagnosticsInput: {
      catalogId: "technical-v1",
      packUrl: "/assets/avatars/avatar-pack.v1.glb",
      packFormat: "procedural-debug-v1",
      presetCount: 1,
      validatorSummary: ["preset-01:1000"],
      sandboxEntryPoint: "/assets/avatars/catalog.v1.json"
    }
  });

  controller.update({
    deltaSeconds: 0.25,
    inputMode: "desktop",
    xrPresenting: false,
    xrInputProfile: null,
    rootPosition: { x: 0, y: 0, z: 0 },
    yaw: 0,
    headPosition: { x: 0, y: 1.6, z: 0 },
    moveX: 0,
    moveZ: 1,
    turnRate: 0
  });

  const torso = controller.root.children[0]!;
  const leftHand = controller.root.children[3];
  const rightHand = controller.root.children[4];
  assert.equal(torso.position.y > 1.12, true);
  assert.notEqual(leftHand.position.z, 0.12);
  assert.notEqual(rightHand.position.z, 0.12);
});

test("createLocalAvatarController preserves tracked head yaw in snapshot", () => {
  const controller = createLocalAvatarController({
    presets: [createPreset("preset-01")],
    diagnosticsInput: {
      catalogId: "technical-v1",
      packUrl: "/assets/avatars/avatar-pack.v1.glb",
      packFormat: "procedural-debug-v1",
      presetCount: 1,
      validatorSummary: ["preset-01:1000"],
      sandboxEntryPoint: "/assets/avatars/catalog.v1.json"
    }
  });

  controller.update({
    deltaSeconds: 0.016,
    inputMode: "vr-controller",
    xrPresenting: true,
    xrInputProfile: "dual",
    rootPosition: { x: 0, y: 0, z: 0 },
    yaw: 0,
    headPosition: { x: 0, y: 1.6, z: 0 },
    headYaw: Math.PI / 2,
    leftHand: { x: -0.2, y: 1.2, z: 0.2 },
    rightHand: { x: 0.2, y: 1.2, z: 0.2 },
    moveX: 0,
    moveZ: 0,
    turnRate: 0
  });

  assert.equal(controller.snapshot.head.yaw, Math.PI / 2);
  assert.equal(controller.root.children[2]?.rotation.y, Math.PI / 2);
});

test("createLocalAvatarController applies head pitch without moving head xz", () => {
  const controller = createLocalAvatarController({
    presets: [createPreset("preset-01")],
    diagnosticsInput: {
      catalogId: "technical-v1",
      packUrl: "/assets/avatars/avatar-pack.v1.glb",
      packFormat: "procedural-debug-v1",
      presetCount: 1,
      validatorSummary: ["preset-01:1000"],
      sandboxEntryPoint: "/assets/avatars/catalog.v1.json"
    }
  });

  controller.update({
    deltaSeconds: 0.016,
    inputMode: "desktop",
    xrPresenting: false,
    rootPosition: { x: 0, y: 0, z: 0 },
    yaw: 0,
    headPosition: { x: 0, y: 1.6, z: 0 },
    headYaw: 0,
    headPitch: 0.45,
    moveX: 0,
    moveZ: 0,
    turnRate: 0
  });

  const head = controller.root.children[2] as THREE.Mesh;
  assert.equal(controller.snapshot.head.pitch, 0.45);
  assert.equal(head.rotation.x, 0.45);
  assert.equal(controller.snapshot.head.x, 0);
  assert.equal(controller.snapshot.head.z, 0);
});

test("createLocalAvatarController keeps VR hand marker on tracked hand after yaw", () => {
  const controller = createLocalAvatarController({
    presets: [createPreset("preset-01")],
    diagnosticsInput: {
      catalogId: "technical-v1",
      packUrl: "/assets/avatars/avatar-pack.v1.glb",
      packFormat: "procedural-debug-v1",
      presetCount: 1,
      validatorSummary: ["preset-01:1000"],
      sandboxEntryPoint: "/assets/avatars/catalog.v1.json"
    }
  });

  controller.update({
    deltaSeconds: 0.016,
    inputMode: "vr-controller",
    xrPresenting: true,
    xrInputProfile: "oculus-touch-v3",
    rootPosition: { x: 1, y: 0, z: 6 },
    yaw: Math.PI / 2,
    headPosition: { x: 1, y: 1.6, z: 6 },
    leftHand: { x: 1, y: 1.2, z: 6.25 },
    rightHand: { x: 1, y: 1.2, z: 5.75 },
    moveX: 0,
    moveZ: 0,
    turnRate: 0
  });

  controller.root.updateMatrixWorld(true);
  const rightHandWorld = controller.root.children[4]!.getWorldPosition(new THREE.Vector3());
  assert.equal(Number(rightHandWorld.x.toFixed(2)), 1);
  assert.equal(Number(rightHandWorld.y.toFixed(2)), 1.2);
  assert.equal(Number(rightHandWorld.z.toFixed(2)), 5.75);
});

test("createLocalAvatarController reflects lipsync state in diagnostics", () => {
  const controller = createLocalAvatarController({
    presets: [createPreset("preset-01")],
    diagnosticsInput: {
      catalogId: "technical-v1",
      packUrl: "/assets/avatars/avatar-pack.v1.glb",
      packFormat: "procedural-debug-v1",
      presetCount: 1,
      validatorSummary: ["preset-01:1000"],
      sandboxEntryPoint: "/assets/avatars/catalog.v1.json"
    }
  });

  controller.update({
    deltaSeconds: 0.016,
    inputMode: "desktop",
    xrPresenting: false,
    xrInputProfile: null,
    rootPosition: { x: 0, y: 0, z: 0 },
    yaw: 0,
    headPosition: { x: 0, y: 1.6, z: 0 },
    moveX: 0,
    moveZ: 0,
    turnRate: 0,
    mouthAmount: 0.5,
    speakingActive: true,
    lipsyncSourceState: "active"
  });

  assert.equal(controller.diagnostics.mouthAmount > 0.4, true);
  assert.equal(controller.diagnostics.speakingActive, true);
  assert.equal(controller.diagnostics.lipsyncSourceState, "active");
});

test("createLocalAvatarController keeps mobile self avatar hands-only", () => {
  const controller = createLocalAvatarController({
    presets: [createPreset("preset-01")],
    diagnosticsInput: {
      catalogId: "technical-v1",
      packUrl: "/assets/avatars/avatar-pack.v1.glb",
      packFormat: "procedural-debug-v1",
      presetCount: 1,
      validatorSummary: ["preset-01:1000"],
      sandboxEntryPoint: "/assets/avatars/catalog.v1.json"
    }
  });

  controller.update({
    deltaSeconds: 0.016,
    inputMode: "mobile",
    xrPresenting: false,
    xrInputProfile: null,
    rootPosition: { x: 0, y: 0, z: 0 },
    yaw: 0,
    headPosition: { x: 0, y: 1.5, z: 0 },
    moveX: 0,
    moveZ: 0,
    turnRate: 0
  });

  const torso = controller.root.children[0]!;
  const lowerBody = controller.root.children[1]!;
  const head = controller.root.children[2]!;
  const mouth = head.children[0]!;
  const leftHand = controller.root.children[3]!;
  const rightHand = controller.root.children[4]!;
  assert.equal(torso.visible, false);
  assert.equal(lowerBody.visible, false);
  assert.equal(head.visible, false);
  assert.equal(mouth.visible, false);
  assert.equal(leftHand.visible, true);
  assert.equal(rightHand.visible, true);
  assert.equal(controller.diagnostics.visibilityState, "hands-only");
  assert.equal(controller.diagnostics.controllerProfile, "mobile_touch_fallback");
});

test("createLocalAvatarController keeps fallback right hand for single left vr controller", () => {
  const controller = createLocalAvatarController({
    presets: [createPreset("preset-01")],
    diagnosticsInput: {
      catalogId: "technical-v1",
      packUrl: "/assets/avatars/avatar-pack.v1.glb",
      packFormat: "procedural-debug-v1",
      presetCount: 1,
      validatorSummary: ["preset-01:1000"],
      sandboxEntryPoint: "/assets/avatars/catalog.v1.json"
    }
  });

  controller.update({
    deltaSeconds: 0.016,
    inputMode: "vr-controller",
    xrPresenting: true,
    xrInputProfile: "left-only",
    rootPosition: { x: 0, y: 0, z: 0 },
    yaw: 0,
    headPosition: { x: 0, y: 1.6, z: 0 },
    leftHand: { x: -0.2, y: 1.2, z: 0.2 },
    moveX: 0,
    moveZ: 0,
    turnRate: 0
  });

  const leftHand = controller.root.children[3]!;
  const rightHand = controller.root.children[4]!;
  assert.equal(leftHand.visible, true);
  assert.equal(rightHand.visible, true);
  assert.equal(controller.diagnostics.controllerProfile, "vr_single_left_controller");
  assert.equal(controller.diagnostics.fallbackReason, "xr_input_partial_fallback:left_only");
  assert.equal(controller.diagnostics.xrInputProfile, "left-only");
  assert.equal(controller.snapshot.leftHand.visible, true);
  assert.equal(controller.snapshot.rightHand.visible, true);
});

test("createLocalAvatarController shows both hands for dual vr controllers", () => {
  const controller = createLocalAvatarController({
    presets: [createPreset("preset-01")],
    diagnosticsInput: {
      catalogId: "technical-v1",
      packUrl: "/assets/avatars/avatar-pack.v1.glb",
      packFormat: "procedural-debug-v1",
      presetCount: 1,
      validatorSummary: ["preset-01:1000"],
      sandboxEntryPoint: "/assets/avatars/catalog.v1.json"
    }
  });

  controller.update({
    deltaSeconds: 0.016,
    inputMode: "vr-controller",
    xrPresenting: true,
    xrInputProfile: "dual",
    rootPosition: { x: 0, y: 0, z: 0 },
    yaw: 0,
    headPosition: { x: 0, y: 1.6, z: 0 },
    leftHand: { x: -0.2, y: 1.2, z: 0.2 },
    rightHand: { x: 0.2, y: 1.2, z: 0.2 },
    moveX: 0,
    moveZ: 0,
    turnRate: 0
  });

  const leftHand = controller.root.children[3]!;
  const rightHand = controller.root.children[4]!;
  assert.equal(leftHand.visible, true);
  assert.equal(rightHand.visible, true);
  assert.equal(controller.diagnostics.controllerProfile, "vr_dual_controllers");
  assert.equal(controller.diagnostics.fallbackReason, null);
  assert.equal(controller.snapshot.controllerProfile, "vr_dual_controllers");
  assert.equal(controller.snapshot.visibilityState, "hands-only");
  assert.equal(controller.diagnostics.xrInputProfile, "dual");
});

test("createLocalAvatarController preserves lateral hand tracking after yaw and movement", () => {
  const controller = createLocalAvatarController({
    presets: [createPreset("preset-01")],
    diagnosticsInput: {
      catalogId: "technical-v1",
      packUrl: "/assets/avatars/avatar-pack.v1.glb",
      packFormat: "procedural-debug-v1",
      presetCount: 1,
      validatorSummary: ["preset-01:1000"],
      sandboxEntryPoint: "/assets/avatars/catalog.v1.json"
    }
  });

  controller.update({
    deltaSeconds: 0.016,
    inputMode: "vr-controller",
    xrPresenting: true,
    xrInputProfile: "dual",
    rootPosition: { x: 3, y: 0, z: 4 },
    yaw: Math.PI / 2,
    headPosition: { x: 3, y: 1.6, z: 4 },
    leftHand: { x: 3, y: 1.2, z: 4.25 },
    rightHand: { x: 3, y: 1.2, z: 3.75 },
    moveX: 0,
    moveZ: -1,
    turnRate: 0
  });

  assert.equal(controller.snapshot.leftHand.visible, true);
  assert.equal(controller.snapshot.rightHand.visible, true);
  assert.equal(controller.snapshot.leftHand.x < 0, true);
  assert.equal(controller.snapshot.rightHand.x > 0, true);
  assert.equal(Math.abs(controller.snapshot.leftHand.x), Math.abs(controller.snapshot.rightHand.x));
});

test("createLocalAvatarController preserves hand spread after VR strafe update", () => {
  const controller = createLocalAvatarController({
    presets: [createPreset("preset-01")],
    diagnosticsInput: {
      catalogId: "technical-v1",
      packUrl: "/assets/avatars/avatar-pack.v1.glb",
      packFormat: "procedural-debug-v1",
      presetCount: 1,
      validatorSummary: ["preset-01:1000"],
      sandboxEntryPoint: "/assets/avatars/catalog.v1.json"
    }
  });

  controller.update({
    deltaSeconds: 0.016,
    inputMode: "vr-controller",
    xrPresenting: true,
    xrInputProfile: "dual",
    rootPosition: { x: 0, y: 0, z: 0 },
    yaw: 0,
    headPosition: { x: 0, y: 1.6, z: 0 },
    leftHand: { x: -0.25, y: 1.2, z: 0.2 },
    rightHand: { x: 0.25, y: 1.2, z: 0.2 },
    moveX: 1,
    moveZ: 0,
    turnRate: 0
  });

  const handDistance = controller.snapshot.rightHand.x - controller.snapshot.leftHand.x;
  assert.equal(handDistance > 0.2, true);
  assert.equal(controller.snapshot.leftHand.z !== controller.snapshot.rightHand.z, false);
});

test("createLocalAvatarController does not add procedural forward offsets to VR hands", () => {
  const preset = createPreset("preset-01");
  preset.preset.validation.animationClips = ["idle", "strafe"];
  const controller = createLocalAvatarController({
    presets: [preset],
    diagnosticsInput: {
      catalogId: "technical-v1",
      packUrl: "/assets/avatars/avatar-pack.v1.glb",
      packFormat: "procedural-debug-v1",
      presetCount: 1,
      validatorSummary: ["preset-01:1000"],
      sandboxEntryPoint: "/assets/avatars/catalog.v1.json"
    }
  });

  controller.update({
    deltaSeconds: 0.25,
    inputMode: "vr-controller",
    xrPresenting: true,
    xrInputProfile: "dual",
    rootPosition: { x: 0, y: 0, z: 0 },
    yaw: 0,
    headPosition: { x: 0, y: 1.6, z: 0 },
    leftHand: { x: -0.25, y: 1.2, z: 0.2 },
    rightHand: { x: 0.25, y: 1.2, z: 0.2 },
    moveX: 1,
    moveZ: 0,
    turnRate: 0
  });

  assert.equal(Math.round(controller.snapshot.leftHand.z * 100) / 100, 0.2);
  assert.equal(Math.round(controller.snapshot.rightHand.z * 100) / 100, 0.2);
});

test("local avatar ignores a superseded load, retains selection on failure and ignores a load after disposal", async () => {
  const north = createPreset("preset-01");
  north.model = { url: "https://example.com/north.v1.glb", packed: false };
  const fallback = createPreset("preset-02");
  const pending: Array<(error: Error) => void> = [];
  const selection = new Map<string, string>([["noah.avatarPresetId", "preset-01"]]);
  let disposed = false;
  const controller = createLocalAvatarController({
    presets: [north, fallback],
    diagnosticsInput: {
      catalogId: null, packUrl: null, packFormat: null, presetCount: 2,
      validatorSummary: [], sandboxEntryPoint: "/assets/avatars/catalog.v1.json"
    },
    storage: {
      getItem: (key) => selection.get(key) ?? null,
      setItem: (key, value) => { selection.set(key, value); }
    },
    models: {
      load: () => new Promise((_, reject) => { pending.push(reject); }),
      dispose: () => { disposed = true; }
    }
  });
  assert.equal(controller.diagnostics.modelState, "loading");
  const scene = new THREE.Scene().add(controller.root);
  assert.equal(controller.selectAvatar("preset-02"), true);
  assert.equal(controller.selectAvatar("missing"), false);
  assert.equal(controller.selectAvatar("preset-02"), false);
  pending[0]!(new Error("stale"));
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(controller.diagnostics.modelState, "procedural");
  assert.equal(controller.diagnostics.modelError, null);
  assert.equal(controller.snapshot.avatarId, "preset-02");
  assert.equal(selection.get(AVATAR_SELECTION_KEY), "preset-02");
  assert.equal(controller.root.parent, scene);

  assert.equal(controller.selectAvatar("preset-01"), true);
  pending[1]!(new Error("404"));
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(controller.diagnostics.modelState, "failed");
  assert.equal(controller.diagnostics.modelError, "avatar_model_load_failed");
  assert.equal(controller.selectedAvatarId, "preset-01");
  assert.equal(selection.get("noah.avatarPresetId"), "preset-01");
  assert.equal(controller.root.getObjectByName("rigged-avatar"), undefined);

  controller.selectAvatar("preset-02");
  controller.selectAvatar("preset-01");
  controller.dispose();
  pending[2]!(new Error("after leave"));
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(controller.diagnostics.modelError, null);
  assert.equal(scene.children.length, 0);
  assert.equal(disposed, true);
  assert.equal(controller.selectAvatar("preset-02"), false);
});
