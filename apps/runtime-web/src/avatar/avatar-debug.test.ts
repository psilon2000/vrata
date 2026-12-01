import test from "node:test";
import assert from "node:assert/strict";

import {
  createAvatarFailedDiagnostics,
  createAvatarLoadedDiagnostics,
  createAvatarLoadingDiagnostics,
  createEmptyAvatarDiagnostics
} from "./avatar-debug.js";

test("createEmptyAvatarDiagnostics returns idle baseline", () => {
  assert.deepEqual(createEmptyAvatarDiagnostics(), {
    state: "idle",
    catalogId: null,
    packUrl: null,
    packFormat: null,
    presetCount: 0,
    selectedAvatarId: null,
    modelState: null,
    modelError: null,
    inputMode: null,
    locomotionState: null,
    visibilityState: null,
    solveState: null,
    animationState: null,
    activeControllerCount: 0,
    controllerProfile: null,
    xrInputProfile: null,
    fallbackActive: false,
    fallbackReason: null,
    mouthAmount: 0,
    speakingActive: false,
    lipsyncSourceState: null,
    sandboxEntryPoint: null,
    validatorSummary: []
  });
});

test("createAvatarLoadingDiagnostics marks loading state", () => {
  const diagnostics = createAvatarLoadingDiagnostics("/assets/avatars/catalog.v1.json");
  assert.equal(diagnostics.state, "loading");
  assert.equal(diagnostics.sandboxEntryPoint, "/assets/avatars/catalog.v1.json");
});

test("createAvatarFailedDiagnostics enables fallback state", () => {
  const diagnostics = createAvatarFailedDiagnostics("/assets/avatars/catalog.v1.json", "failed_to_load_avatar_catalog:404");
  assert.equal(diagnostics.state, "failed");
  assert.equal(diagnostics.fallbackActive, true);
  assert.equal(diagnostics.fallbackReason, "failed_to_load_avatar_catalog:404");
});

test("createAvatarLoadedDiagnostics stores selected preset and validation summary", () => {
  const diagnostics = createAvatarLoadedDiagnostics({
    sandboxEntryPoint: "/assets/avatars/catalog.v1.json",
    selectedAvatarId: "preset-01",
    catalogId: "technical-v1",
      packUrl: "/assets/avatars/avatar-pack.v1.glb",
      packFormat: "procedural-debug-v1",
      presetCount: 10,
      validatorSummary: ["preset-01:11800"],
      inputMode: "desktop",
      locomotionState: "idle",
      visibilityState: "full-body",
      solveState: "active",
      animationState: "idle",
      activeControllerCount: 0,
      controllerProfile: "desktop_no_controllers",
      xrInputProfile: "none"
    });
  assert.equal(diagnostics.state, "loaded");
  assert.equal(diagnostics.selectedAvatarId, "preset-01");
  assert.deepEqual(diagnostics.validatorSummary, ["preset-01:11800"]);
  assert.equal(diagnostics.visibilityState, "full-body");
  assert.equal(diagnostics.animationState, "idle");
  assert.equal(diagnostics.controllerProfile, "desktop_no_controllers");
  assert.equal(diagnostics.xrInputProfile, "none");
});
