import test from "node:test";
import assert from "node:assert/strict";
import * as THREE from "three";

import {
  applySurfaceInputResolution,
  createSurfaceInputDebugState,
  createSyntheticSurfaceHit,
  resolveSurfaceHitFromPlanePoint,
  resolveSurfaceHitFromRay,
  resolveSurfaceInputEvent,
  tryFocusSurface
} from "./surface-input.js";

test("resolveSurfaceHitFromRay maps plane hit to stable uv and pixels", () => {
  const surface = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), new THREE.MeshBasicMaterial());
  surface.position.set(0, 0, -2);
  surface.updateMatrixWorld(true);

  const hit = resolveSurfaceHitFromRay({
    ray: new THREE.Ray(new THREE.Vector3(0, 0, 0), new THREE.Vector3(0, 0, -1)),
    surfaces: [{ surfaceId: "debug-main", object: surface, widthPx: 200, heightPx: 100, inputEnabled: true }],
    raycaster: new THREE.Raycaster(),
    source: "mouse"
  });

  assert.ok(hit);
  assert.equal(hit!.surfaceId, "debug-main");
  assert.deepEqual(hit!.uv, { u: 0.5, v: 0.5 });
  assert.deepEqual(hit!.pixel, { x: 100, y: 50 });
});

test("F3 near-contact distance does not limit remote ray reach", () => {
  const surface = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), new THREE.MeshBasicMaterial());
  surface.position.set(0, 0, -2);
  surface.updateMatrixWorld(true);
  const definition = {
    surfaceId: "debug-main",
    object: surface,
    widthPx: 200,
    heightPx: 100,
    widthM: 2,
    heightM: 2,
    maxDistanceM: 0.05,
    inputEnabled: true
  };

  const rayHit = resolveSurfaceHitFromRay({
    ray: new THREE.Ray(new THREE.Vector3(0, 0, 0), new THREE.Vector3(0, 0, -1)),
    surfaces: [definition],
    raycaster: new THREE.Raycaster(),
    source: "mouse"
  });
  const nearContactHit = resolveSurfaceHitFromPlanePoint({
    point: new THREE.Vector3(0, 0, -1.949),
    surfaces: [definition],
    source: "xr-controller"
  });

  assert.ok(rayHit);
  assert.equal(rayHit.distanceM, 2);
  assert.equal(nearContactHit, null);
});

test("ray targeting skips hidden and input-disabled surfaces in front of an enabled surface", () => {
  const disabledSurface = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), new THREE.MeshBasicMaterial());
  disabledSurface.position.set(0, 0, -1);
  disabledSurface.updateMatrixWorld(true);
  const hiddenSurface = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), new THREE.MeshBasicMaterial());
  hiddenSurface.position.set(0, 0, -1.5);
  hiddenSurface.visible = false;
  hiddenSurface.updateMatrixWorld(true);
  const enabledSurface = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), new THREE.MeshBasicMaterial());
  enabledSurface.position.set(0, 0, -2);
  enabledSurface.updateMatrixWorld(true);

  const hit = resolveSurfaceHitFromRay({
    ray: new THREE.Ray(new THREE.Vector3(0, 0, 0), new THREE.Vector3(0, 0, -1)),
    surfaces: [
      { surfaceId: "disabled", object: disabledSurface, widthPx: 200, heightPx: 100, inputEnabled: false },
      { surfaceId: "hidden", object: hiddenSurface, widthPx: 200, heightPx: 100, inputEnabled: true },
      { surfaceId: "enabled", object: enabledSurface, widthPx: 200, heightPx: 100, inputEnabled: true }
    ],
    raycaster: new THREE.Raycaster(),
    source: "mouse"
  });

  assert.equal(hit?.surfaceId, "enabled");
  assert.equal(hit?.distanceM, 2);
});

test("resolveSurfaceHitFromPlanePoint maps a nearby pencil tip to surface uv", () => {
  const surface = new THREE.Mesh(new THREE.PlaneGeometry(2, 1), new THREE.MeshBasicMaterial());
  surface.position.set(0, 0, -2);
  surface.updateMatrixWorld(true);

  const hit = resolveSurfaceHitFromPlanePoint({
    point: new THREE.Vector3(0.5, 0.25, -1.98),
    surfaces: [{ surfaceId: "debug-main", object: surface, widthPx: 200, heightPx: 100, widthM: 2, heightM: 1, maxDistanceM: 0.05, inputEnabled: true }],
    source: "xr-controller"
  });

  assert.ok(hit);
  assert.deepEqual(hit!.uv, { u: 0.75, v: 0.75 });
  assert.deepEqual(hit!.pixel, { x: 150, y: 75 });
  assert.equal(hit!.distanceM, 0.02);
});

test("resolveSurfaceHitFromPlanePoint accepts local positive-z contact and rejects the back face", () => {
  const surface = new THREE.Mesh(new THREE.PlaneGeometry(2, 1), new THREE.MeshBasicMaterial());
  surface.position.set(0, 0, -2);
  surface.updateMatrixWorld(true);
  const surfaces = [{ surfaceId: "debug-main", object: surface, widthPx: 200, heightPx: 100, widthM: 2, heightM: 1, maxDistanceM: 0.05, inputEnabled: true }];

  assert.ok(resolveSurfaceHitFromPlanePoint({ point: new THREE.Vector3(0, 0, -1.98), surfaces, source: "xr-controller" }));
  assert.equal(resolveSurfaceHitFromPlanePoint({ point: new THREE.Vector3(0, 0, -2.02), surfaces, source: "xr-controller" }), null);
});

test("resolveSurfaceHitFromPlanePoint rejects distant or out-of-bounds tips", () => {
  const surface = new THREE.Mesh(new THREE.PlaneGeometry(2, 1), new THREE.MeshBasicMaterial());
  surface.position.set(0, 0, -2);
  surface.updateMatrixWorld(true);
  const surfaces = [{ surfaceId: "debug-main", object: surface, widthPx: 200, heightPx: 100, widthM: 2, heightM: 1, maxDistanceM: 0.05, inputEnabled: true }];

  assert.equal(resolveSurfaceHitFromPlanePoint({ point: new THREE.Vector3(0, 0, -1.9), surfaces, source: "xr-controller" }), null);
  assert.equal(resolveSurfaceHitFromPlanePoint({ point: new THREE.Vector3(1.2, 0, -1.99), surfaces, source: "xr-controller" }), null);
});

test("near-contact targeting ignores hidden and input-disabled surfaces", () => {
  const disabledSurface = new THREE.Mesh(new THREE.PlaneGeometry(2, 1), new THREE.MeshBasicMaterial());
  const hiddenSurface = new THREE.Mesh(new THREE.PlaneGeometry(2, 1), new THREE.MeshBasicMaterial());
  hiddenSurface.visible = false;
  disabledSurface.updateMatrixWorld(true);
  hiddenSurface.updateMatrixWorld(true);
  const definition = { widthPx: 200, heightPx: 100, widthM: 2, heightM: 1, maxDistanceM: 0.05 };

  assert.equal(resolveSurfaceHitFromPlanePoint({
    point: new THREE.Vector3(0, 0, 0.01),
    surfaces: [{ ...definition, surfaceId: "disabled", object: disabledSurface, inputEnabled: false }],
    source: "xr-controller"
  }), null);
  assert.equal(resolveSurfaceHitFromPlanePoint({
    point: new THREE.Vector3(0, 0, 0.01),
    surfaces: [{ ...definition, surfaceId: "hidden", object: hiddenSurface, inputEnabled: true }],
    source: "xr-controller"
  }), null);
});

test("resolveSurfaceInputEvent accepts member surface input", () => {
  const resolution = resolveSurfaceInputEvent({
    roomId: "room-1",
    participantId: "p-1",
    permissions: ["room.join", "surface.view", "surface.input"],
    hit: createSyntheticSurfaceHit({ surfaceId: "debug-main", source: "mouse", uv: { u: 0.25, v: 0.75 }, widthPx: 400, heightPx: 200 }),
    kind: "click",
    source: "mouse",
    clientTimeMs: 10,
    seq: 1
  });

  assert.equal(resolution.accepted, true);
  assert.equal(resolution.accepted ? resolution.event.eventId : "", "p-1:1");
  assert.deepEqual(resolution.accepted ? resolution.event.pixel : null, { x: 100, y: 150 });
});

test("resolveSurfaceInputEvent preserves signed scroll delta", () => {
  const resolution = resolveSurfaceInputEvent({
    roomId: "room-1",
    participantId: "p-1",
    permissions: ["surface.input"],
    hit: createSyntheticSurfaceHit({ surfaceId: "debug-main", source: "mouse", uv: { u: 0.5, v: 0.5 }, widthPx: 400, heightPx: 200 }),
    kind: "scroll",
    source: "mouse",
    clientTimeMs: 10,
    seq: 2,
    scrollDelta: { x: -12.34567, y: -240.5 }
  });

  assert.equal(resolution.accepted, true);
  assert.deepEqual(resolution.accepted ? resolution.event.scrollDelta : null, { x: -12.3457, y: -240.5 });
});

test("drawing permission alone accepts only gestures targeted at the whiteboard", () => {
  const input = {
    roomId: "room-1", participantId: "guest", permissions: ["whiteboard.draw"] as const,
    hit: createSyntheticSurfaceHit({ surfaceId: "screen", source: "mouse", uv: { u: 0.5, v: 0.5 }, widthPx: 100, heightPx: 100 }),
    kind: "pointer-down" as const, source: "mouse" as const, clientTimeMs: 10, seq: 1
  };
  assert.equal(resolveSurfaceInputEvent(input).accepted, false);
  assert.equal(resolveSurfaceInputEvent({ ...input, drawingOnWhiteboard: true }).accepted, true);
  assert.equal(resolveSurfaceInputEvent({ ...input, drawingOnWhiteboard: true, kind: "scroll" }).accepted, false);
  assert.equal(resolveSurfaceInputEvent({ ...input, drawingOnWhiteboard: true, kind: "key-down" }).accepted, false);
});

test("resolveSurfaceInputEvent rejects guest, disabled surfaces, and invalid uv", () => {
  const hit = createSyntheticSurfaceHit({ surfaceId: "debug-main", source: "mouse", uv: { u: 0.5, v: 0.5 }, widthPx: 100, heightPx: 100 });
  const guest = resolveSurfaceInputEvent({
    roomId: "room-1",
    participantId: "p-1",
    permissions: ["room.join", "surface.view"],
    hit,
    kind: "click",
    source: "mouse",
    clientTimeMs: 10,
    seq: 1
  });
  assert.deepEqual(guest, { accepted: false, blockedReason: "missing-permission:surface.input" });

  const disabled = resolveSurfaceInputEvent({
    roomId: "room-1",
    participantId: "p-1",
    permissions: ["surface.input"],
    hit: { ...hit, inputEnabled: false },
    kind: "click",
    source: "mouse",
    clientTimeMs: 10,
    seq: 2
  });
  assert.deepEqual(disabled, { accepted: false, blockedReason: "surface-disabled" });

  const invalidUv = resolveSurfaceInputEvent({
    roomId: "room-1",
    participantId: "p-1",
    permissions: ["surface.input"],
    hit: { ...hit, uv: { u: 1.2, v: 0.5 } },
    kind: "click",
    source: "mouse",
    clientTimeMs: 10,
    seq: 3
  });
  assert.deepEqual(invalidUv, { accepted: false, blockedReason: "uv-out-of-range" });
});

test("surface input debug state records accepted and blocked resolutions", () => {
  const state = createSurfaceInputDebugState("debug-main");
  const accepted = resolveSurfaceInputEvent({
    roomId: "room-1",
    participantId: "p-1",
    permissions: ["surface.input"],
    hit: createSyntheticSurfaceHit({ surfaceId: "debug-main", source: "xr-controller", uv: { u: 0.5, v: 0.5 }, widthPx: 100, heightPx: 100 }),
    kind: "pointer-down",
    source: "xr-controller",
    clientTimeMs: 10,
    seq: 4
  });
  applySurfaceInputResolution(state, accepted);

  assert.equal(state.acceptedEventCount, 1);
  assert.equal(state.lastEvent?.source, "xr-controller");
  assert.equal(state.seq, 4);

  applySurfaceInputResolution(state, { accepted: false, blockedReason: "missing-hit" });
  assert.equal(state.blockedReason, "missing-hit");
});

test("tryFocusSurface requires surface.select permission", () => {
  const state = createSurfaceInputDebugState("debug-main");
  const hit = createSyntheticSurfaceHit({ surfaceId: "debug-main", source: "mouse", uv: { u: 0.5, v: 0.5 }, widthPx: 100, heightPx: 100 });

  assert.equal(tryFocusSurface({ state, permissions: ["surface.input"], hit }), "missing-permission:surface.select");
  assert.equal(state.focusedSurfaceId, null);
  assert.equal(tryFocusSurface({ state, permissions: ["surface.select"], hit }), null);
  assert.equal(state.focusedSurfaceId, "debug-main");
});
