import assert from "node:assert/strict";
import test from "node:test";
import { isMeetingActionHidden } from "./meeting-workspace.js";

function node(hidden: boolean, parentElement: HTMLElement | null = null): HTMLElement {
  return { hidden, parentElement } as HTMLElement;
}

test("the workspace does not mask a hidden producer or any non-navigation ancestor", () => {
  const permissionGate = node(false);
  const workspace = node(true, permissionGate);
  const section = node(true, workspace);
  const producer = node(false, section);
  const navigation = new Set([section, workspace]);

  assert.equal(isMeetingActionHidden(producer, navigation), false);
  permissionGate.hidden = true;
  assert.equal(isMeetingActionHidden(producer, navigation), true);
  permissionGate.hidden = false;
  producer.hidden = true;
  assert.equal(isMeetingActionHidden(producer, navigation), true);
});
