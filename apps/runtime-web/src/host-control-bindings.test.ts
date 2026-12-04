import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { bindHostControls, type HostControlBindingsContext } from "./host-control-bindings.js";
import type { RuntimeSessionControlResponse } from "./index.js";
import { renderText } from "./i18n/i18n.js";
import { createRoomStateRenewalCutover } from "./room-state-renewal.js";
import { createHostControlsHarness, makeHostParticipant } from "./testing/host-controls-harness.js";

async function createBindingsHarness(t: TestContext, syncRoomStateRenewal = () => {}) {
  const h = createHostControlsHarness(t);
  const calls: Array<{ name: string; args: unknown[] }> = [];
  const notifications: string[] = [];
  const focus: unknown[] = [];
  const button = () => Object.assign(new EventTarget(), { textContent: "", focus() { focus.push(this); } }) as unknown as HTMLButtonElement;
  const dialog = Object.assign(new EventTarget(), {
    open: false, ownerDocument: { querySelector: () => null },
    showModal() { this.open = true; }, close() { this.open = false; }
  }) as unknown as HTMLDialogElement;
  const cancelButton = button(), confirmButton = button(), initiator = button();
  const question = { textContent: "" } as HTMLElement;
  function service(name: string) {
    return async function (this: unknown, ...args: unknown[]): Promise<RuntimeSessionControlResponse> {
      assert.equal(this, undefined); calls.push({ name, args }); return { state: {} };
    };
  }
  await h.respond({ state: { hostParticipantId: "self" } });
  const bindings = bindHostControls({
    ...h.elements, apiBaseUrl: "https://example.invalid", roomId: "room", debugState: h.state.debugState,
    get roomStateAccessToken() { return h.state.roomStateAccessToken; },
    commandSnapshot: h.runtime.commandSnapshot, participantLabel: h.runtime.participantLabel,
    dialog, cancelButton, confirmButton, question,
    restoreFocus: target => focus.push(target), findAction: () => initiator,
    announceInvalidation: () => notifications.push("invalidated"),
    syncRoomStateRenewal,
    transferRoomOwner: service("owner"),
    async editRoomAdministrators(...args) {
      calls.push({ name: "administrator", args });
      return { roomAdministratorRevision: 2 };
    },
    async runHostControlAction(this: unknown, action, status) {
      assert.equal(this, undefined);
      await action();
      notifications.push(renderText(status));
    },
    runRoomSessionControlAction: service("session"), removeRoomParticipant: service("remove"),
    transferRoomHost: service("transfer"), grantRoomPresenter: service("grant"), revokeRoomPresenter: service("revoke")
  } satisfies HostControlBindingsContext);
  h.context.onAuthorityChanged = bindings.sync;
  const click = (control: EventTarget) => control.dispatchEvent(new Event("click"));
  return { ...h, calls, bindings, notifications, dialog, cancelButton, confirmButton, initiator, question, focus, click };
}

test("same-name targets and a rotated token preserve the confirmed ID, with focus initially on cancel", async t => {
  const h = await createBindingsHarness(t);
  h.realtime([makeHostParticipant("a", "Alex"), makeHostParticipant("b", "Alex")]);
  h.bindings.request("grant-presenter", "b", h.initiator);
  assert.match(h.question.textContent!, /Alex.*show documents/);
  assert.equal(h.focus.at(-1), h.cancelButton);
  assert.equal(h.calls.length, 0);
  h.state.latestRealtimeParticipants.reverse();
  h.state.roomStateAccessToken = "refreshed-token";
  h.click(h.confirmButton);
  assert.deepEqual(h.calls, [{ name: "grant", args: ["https://example.invalid", "room", "refreshed-token", "b"] }]);
});

for (const outcome of ["confirm", "cancel", "departure", "expired"] as const) {
  test(`a planned socket replacement ends on ${outcome} of the exact participant confirmation`, async t => {
    let sync = () => {};
    const h = await createBindingsHarness(t, () => sync());
    const socket = {};
    let now = 100;
    let replacements = 0;
    const renewal = createRoomStateRenewalCutover({
      current: () => ({ connection: socket, transition: h.bindings.participantConfirmation(), authority: "host:7" }),
      replace: () => {
        replacements++;
        h.runtime.resetCommandPresence();
      },
      now: () => now,
      // Deliberately don't run the timer: confirm must check a deadline that has already passed.
      schedule: () => () => {}
    });
    sync = renewal.sync;
    h.context.onAuthorityChanged = () => {
      h.bindings.sync();
      renewal.sync();
    };
    h.realtime([makeHostParticipant("recipient")]);
    h.bindings.request("grant-presenter", "recipient", h.initiator);
    h.state.roomStateAccessToken = "fresh-token";
    renewal.request(socket, true, 150);
    assert.equal(replacements, 0);
    assert.equal(h.dialog.open, true);

    if (outcome === "departure") {
      h.realtime([]);
      h.runtime.renderHostControls();
    }
    if (outcome === "cancel") h.click(h.cancelButton);
    if (outcome === "expired") now = 150;
    h.click(h.confirmButton);
    h.click(h.confirmButton);

    assert.equal(replacements, 1);
    assert.equal(h.dialog.open, false);
    assert.deepEqual(h.calls, outcome === "confirm"
      ? [{ name: "grant", args: ["https://example.invalid", "room", "fresh-token", "recipient"] }]
      : []);
  });
}

for (const invalidation of ["departure", "authority"] as const) {
  test(`observed ${invalidation} cancels confirmation permanently and restores a safe focus`, async t => {
    const h = await createBindingsHarness(t);
    const target = makeHostParticipant("a", "Alex");
    h.realtime([target]);
    h.fallback([target]);
    const olderFallback = h.runtime.beginFallbackPresence();
    h.bindings.request("remove-participant", "a", h.initiator);
    assert.equal(h.dialog.open, true);
    if (invalidation === "departure") h.realtime([]);
    else h.state.debugState.access.canManageRoomSession = false;
    h.runtime.renderHostControls();
    assert.equal(h.dialog.open, false);
    assert.deepEqual(h.notifications, ["invalidated"]);
    assert.equal(h.focus.at(-1), null, "fall back to workspace instead of a stale card");
    olderFallback([target]);
    assert.equal(h.runtime.commandSnapshot("remove-participant", "a"), null);
    h.realtime([target]);
    h.state.debugState.access.canManageRoomSession = true;
    h.runtime.renderHostControls();
    h.click(h.confirmButton);
    assert.equal(h.calls.length, 0);
    h.bindings.request("remove-participant", "a", h.initiator);
    h.click(h.confirmButton);
    assert.equal(h.calls[0]!.args[3], "a");
  });
}

test("owner transfer requires the original authority revision and confirmation even after renewal", async t => {
  const h = await createBindingsHarness(t);
  h.state.activeIdentityProtocolVersion = 2;
  h.state.debugState.personalRoom = { roomType: "personal", isOwner: true, ownerParticipantId: "self" };
  h.realtime([makeHostParticipant("recipient")]);
  await h.respond({ state: {}, authorityRevision: 7, ownerParticipantId: "self" });
  h.bindings.request("transfer-owner", "recipient", h.initiator);
  assert.match(h.question.textContent!, /does not transfer the host role/);
  await h.respond({ state: {}, authorityRevision: 8, ownerParticipantId: "self" });
  h.click(h.confirmButton);
  assert.equal(h.calls.length, 0);
  h.bindings.request("transfer-owner", "recipient", h.initiator);
  h.state.roomStateAccessToken = "fresh-token";
  h.click(h.confirmButton);
  assert.deepEqual(h.calls, [{ name: "owner", args: ["https://example.invalid", "room", "fresh-token", "recipient", 8] }]);
});

test("only end needs confirmation; cancelling end leaves session actions to explicit clicks", async t => {
  const h = await createBindingsHarness(t);
  h.click(h.elements.endSessionButton);
  assert.match(h.question.textContent!, /everyone.*disconnected/i);
  h.click(h.cancelButton);
  assert.equal(h.calls.length, 0);
  h.click(h.elements.lockRoomButton);
  await h.respond({ state: { lockedAt: "locked" } });
  h.click(h.elements.unlockRoomButton);
  h.click(h.elements.endSessionButton);
  h.click(h.confirmButton);
  assert.deepEqual(h.calls.map(call => call.args.at(-1)), ["lock", "unlock", "end"]);
});

test("offline administrator confirmation is pinned to the assignment generation", async t => {
  const h = await createBindingsHarness(t);
  h.state.activeIdentityProtocolVersion = 2;
  h.state.debugState.personalRoom = { roomType: "personal", isOwner: true, ownerParticipantId: "self" };
  const view = (revision: number): RuntimeSessionControlResponse => ({
    state: {}, authorityRevision: 7, ownerParticipantId: "self",
    roomAdministratorRevision: revision, canManageRoomAdministrators: true,
    participant: { participantId: "self", role: "member", permissions: ["room.join"], isOwner: true, status: "active" }
  });
  const oldAssignmentId = "0249cad5-1e78-44fd-97a3-688981cdacbc";
  const newAssignmentId = "b9c62701-007f-43ee-bd74-8bbb967449c3";
  const roster = (revision: number, assignmentId: string) => async () => ({
    revision, items: [{ participantId: "offline", displayName: "Alex", assignmentId }]
  });
  h.context.fetchRoomAdministrators = roster(1, oldAssignmentId);
  await h.respond(view(1));
  h.bindings.request("revoke-room-administrator", "offline", h.initiator);
  assert.match(h.question.textContent!, /Remove room administrator access from “Alex”/);

  h.context.fetchRoomAdministrators = roster(3, newAssignmentId);
  await h.respond(view(3));
  assert.equal(h.dialog.open, false);
  h.click(h.confirmButton);
  assert.deepEqual(h.calls, []);

  h.bindings.request("revoke-room-administrator", "offline", h.initiator);
  h.click(h.confirmButton);
  assert.deepEqual(h.calls, [{ name: "administrator", args: ["https://example.invalid", "room", "token-1",
    { type: "revoke", assignmentId: newAssignmentId, expectedRevision: 3 }] }]);
});
