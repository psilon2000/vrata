import assert from "node:assert/strict";
import test from "node:test";
import { clearRuntimeKeyboardState, collectRuntimeKeyboardSample, isRuntimeUiKeyboardTarget } from "./keyboard-target.js";
import { resolveDesktopTouchInputIntents } from "./input-intents.js";

const target = (ui: boolean) => ({ closest: () => ui ? {} : null }) as unknown as EventTarget;
const intent = (keys: Record<string, boolean>) => resolveDesktopTouchInputIntents({ keys, touchActive: false, touchVector: { x: 0, z: 0 } });

test("scene keyboard samples retain standing movement and key-release semantics", () => {
  const keys: Record<string, boolean> = {};
  assert.equal(collectRuntimeKeyboardSample(keys, { code: "KeyW", target: target(false) }, true), true);
  assert.notEqual(intent(keys).move.z, 0);
  assert.equal(collectRuntimeKeyboardSample(keys, { code: "KeyW", target: target(false) }, false), true);
  assert.deepEqual(intent(keys).move, { x: 0, z: 0 });
});

test("typing or keyboard navigation in room controls cannot move the player or forward media-surface input", () => {
  const keys: Record<string, boolean> = { KeyW: true, ShiftLeft: true };
  assert.equal(collectRuntimeKeyboardSample(keys, { code: "KeyD", target: target(true) }, true), false);
  assert.deepEqual(intent(keys).move, { x: 0, z: 0 }); assert.equal(keys.ShiftLeft, false);
  assert.equal(collectRuntimeKeyboardSample(keys, { code: "Enter", target: target(true) }, false), false);
  assert.deepEqual(intent(keys).move, { x: 0, z: 0 });
});

test("focus transfer releases held keys and missing/non-element targets stay safe", () => {
  assert.equal(isRuntimeUiKeyboardTarget(null), false);
  assert.equal(isRuntimeUiKeyboardTarget({} as EventTarget), false);
  assert.equal(isRuntimeUiKeyboardTarget(target(true)), true);
  const keys = { KeyA: true, ArrowLeft: true }; clearRuntimeKeyboardState(keys);
  assert.deepEqual(keys, { KeyA: false, ArrowLeft: false });
  assert.equal(collectRuntimeKeyboardSample(keys, { code: "", target: null }, false), true);
  assert.equal(Object.hasOwn(keys, ""), false);
});

test("held scene keys stay released through focus handoff and auto-repeat", () => {
  const keys: Record<string, boolean> = {};
  const scene = { code: "KeyW", target: target(false) };
  assert.equal(collectRuntimeKeyboardSample(keys, scene, true), true);
  assert.notEqual(intent(keys).move.z, 0);
  assert.equal(collectRuntimeKeyboardSample(keys, { ...scene, repeat: true }, true), true);
  clearRuntimeKeyboardState(keys);
  for (const code of ["KeyW", "ShiftLeft", "ArrowUp", "Tab", "Escape"]) {
    assert.equal(collectRuntimeKeyboardSample(keys, { code, target: target(true) }, true), false);
    assert.equal(collectRuntimeKeyboardSample(keys, { code, target: target(false), repeat: true }, true), false);
  }
  assert.equal(collectRuntimeKeyboardSample(keys, scene, false), false);
  assert.deepEqual(intent(keys).move, { x: 0, z: 0 });
  assert.equal(collectRuntimeKeyboardSample(keys, scene, true), true);
  assert.notEqual(intent(keys).move.z, 0);
  assert.equal(collectRuntimeKeyboardSample(keys, { code: "Escape", target: target(false), defaultPrevented: true }, true), false);
});
