import assert from "node:assert/strict";
import test from "node:test";
import { createHostControlsRuntime } from "./host-controls-runtime.js";
import { createHostControlsHarness, makeHostParticipant } from "./testing/host-controls-harness.js";

test("construction does not read runtime state before main initializes it", (t) => {
  const h = createHostControlsHarness(t);
  const context = { ...h.context };
  for (const key of ["debugState", "runtimeFlags", "roomStateAccessToken", "latestRealtimeParticipants", "latestFallbackParticipants"]) {
    Object.defineProperty(context, key, { get() { throw new Error(`early_read:${key}`); } });
  }
  assert.doesNotThrow(() => createHostControlsRuntime(context));
  assert.equal(h.fetchCalls.length, 0);
});

test("empty host panel retains its original visibility and disabled states", (t) => {
  const h = createHostControlsHarness(t); h.runtime.renderHostControls();
  const e = h.elements;
  assert.equal(e.hostControlsEl.hidden, false);
  assert.equal(e.presenterLineEl.textContent, "Presenter: none");
  assert.equal(e.hostControlsStatusEl.textContent, "Room open");
  assert.equal(h.state.debugState.hostControls.selectedParticipantId, null);
  assert.equal(e.lockRoomButton.disabled, true);
  assert.equal(e.unlockRoomButton.disabled, true);
  assert.equal(e.endSessionButton.disabled, true);
  assert.deepEqual(h.runtime.participantCommands("missing"), []);
});

test("flags and replaced access state immediately hide and re-enable host controls", async (t) => {
  const h = createHostControlsHarness(t);
  h.realtime([makeHostParticipant("guest")]);
  await h.respond({ state: {} });
  h.runtime.renderHostControls("keep this status");
  h.state.runtimeFlags = { hostControlsEnabled: false };
  h.runtime.renderHostControls();
  assert.equal(h.elements.hostControlsEl.hidden, true);
  assert.equal(h.state.debugState.hostControls.enabled, false);
  assert.equal(h.elements.hostControlsStatusEl.textContent, "keep this status");
  h.state.runtimeFlags = { hostControlsEnabled: true };
  h.state.debugState = { ...h.state.debugState, access: { canManageRoomSession: false } };
  h.runtime.renderHostControls();
  assert.equal(h.elements.hostControlsEl.hidden, true);
  h.state.debugState.access = { canManageRoomSession: true };
  h.runtime.renderHostControls();
  assert.equal(h.elements.hostControlsEl.hidden, false);
  assert.ok(h.runtime.participantCommands("guest").includes("remove-participant"));
  assert.equal(h.elements.hostControlsStatusEl.textContent, "keep this status");
});

test("presence uses realtime for commands and names, then a confirmed fallback if realtime is unavailable", async (t) => {
  const h = createHostControlsHarness(t);
  const fallback = [makeHostParticipant("c", "Charlie"), makeHostParticipant("b", "Old name")];
  const realtime = [makeHostParticipant("b", "Bob"), { ...makeHostParticipant("a", "Alice"), role: "member" as const }];
  h.realtime(realtime); h.fallback(fallback);
  await h.respond({ state: {} });
  assert.equal(h.runtime.participantLabel("b"), "Bob");
  assert.ok(h.runtime.participantCommands("a").includes("remove-participant"));
  assert.ok(h.runtime.participantCommands("c").includes("remove-participant"));
  const oldFallback = h.runtime.beginFallbackPresence();
  h.realtime([realtime[1]!]);
  oldFallback(fallback);
  assert.deepEqual(h.runtime.participantCommands("b"), []);
  h.fallback(fallback);
  assert.ok(h.runtime.participantCommands("b").includes("remove-participant"), "a later HTTP read allows a new confirmation");
  assert.deepEqual(fallback.map((item) => item.participantId), ["c", "b"]);
  assert.deepEqual(realtime.map((item) => item.participantId), ["b", "a"]);
});

test("lock state and self/host/presenter restrictions are rendered independently", async (t) => {
  const h = createHostControlsHarness(t); const e = h.elements;
  h.realtime([makeHostParticipant("self"), makeHostParticipant("peer")]);
  await h.respond({ state: { hostParticipantId: "self", presenterParticipantId: "peer", lockedAt: "locked" } });
  assert.equal(e.lockRoomButton.disabled, true); assert.equal(e.unlockRoomButton.disabled, false);
  assert.equal(h.state.debugState.hostControls.locked, true);
  assert.deepEqual(h.runtime.participantCommands("self"), ["grant-presenter"]);
  assert.deepEqual(h.runtime.participantCommands("peer"), ["revoke-presenter", "remove-participant", "transfer-host"]);
  assert.equal(e.presenterLineEl.textContent, "Presenter: peer");
  assert.equal(e.hostControlsStatusEl.textContent, "Room locked");
});

test("an offline presenter remains selectable solely for presenter revocation", async (t) => {
  const h = createHostControlsHarness(t); const e = h.elements;
  await h.respond({ state: { presenterParticipantId: "offline" } });
  assert.equal(e.presenterLineEl.textContent, "Presenter: Participant (offline)");
  assert.deepEqual(h.runtime.offlinePresenter(), { participantId: "offline", displayName: "Participant" });
  assert.deepEqual(h.runtime.participantCommands("offline"), ["revoke-presenter"]);
  h.realtime([makeHostParticipant("peer")]); h.runtime.renderHostControls();
  assert.deepEqual(h.runtime.participantCommands("offline"), ["revoke-presenter"]);
});

test("an ended session hides all actions but still renders the presenter and explicit status", async (t) => {
  const h = createHostControlsHarness(t);
  h.realtime([makeHostParticipant("speaker", "Speaker")]);
  await h.respond({ state: { endedAt: "ended", presenterParticipantId: "speaker" } });
  h.runtime.renderHostControls("Session ended by host");
  assert.equal(h.elements.hostControlsEl.hidden, true);
  assert.equal(h.state.debugState.hostControls.ended, true);
  assert.equal(h.elements.presenterLineEl.textContent, "Presenter: Speaker");
  assert.equal(h.elements.hostControlsStatusEl.textContent, "Session ended by host");
  for (const [name, element] of Object.entries(h.elements)) {
    if (name.endsWith("Button")) assert.equal(element.disabled, true, name);
  }
});

test("routing IDs never become visible fallback names and an offline presenter retains its known name", async t => {
  const h = createHostControlsHarness(t), hostId = "opaque-host-routing-id", presenterId = "opaque-presenter-routing-id";
  h.realtime([makeHostParticipant(hostId, ""), makeHostParticipant(presenterId, "Alice")]);
  await h.respond({ state: { hostParticipantId: hostId, presenterParticipantId: presenterId } });
  assert.equal(h.elements.presenterLineEl.textContent, "Presenter: Alice");
  assert.ok(!h.elements.hostControlsStatusEl.textContent.includes(hostId));
  h.realtime([]); h.runtime.renderHostControls();
  assert.equal(h.elements.presenterLineEl.textContent, "Presenter: Alice (offline)");
  assert.deepEqual(h.runtime.offlinePresenter(), { participantId: presenterId, displayName: "Alice" });
  assert.deepEqual(h.runtime.participantCommands(presenterId), ["revoke-presenter"]);
});
