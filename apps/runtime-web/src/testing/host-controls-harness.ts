import assert from "node:assert/strict";
import type { TestContext } from "node:test";
import type { PresenceState, RuntimeSessionControlResponse } from "../index.js";
import { createHostControlsRuntime, type HostControlsContext } from "../host-controls-runtime.js";

class HostTestElement extends EventTarget {
  hidden = false;
  disabled = false;
  readonly textWrites: string[] = [];
  private text = "";
  get textContent(): string { return this.text; }
  set textContent(value: string) { this.text = value; this.textWrites.push(value); }
}

export function makeHostParticipant(participantId: string, displayName = participantId): PresenceState {
  return {
    participantId, displayName, mode: "desktop", rootTransform: { x: 0, y: 0, z: 0 },
    muted: true, activeMedia: { audio: false, screenShare: false }, updatedAt: "2026-01-01T00:00:00Z"
  };
}

export function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((onResolve, onReject) => { resolve = onResolve; reject = onReject; });
  return { promise, resolve, reject };
}

export function createHostControlsHarness(t: TestContext) {
  const elements = {
    hostControlsEl: new HostTestElement(), hostControlsStatusEl: new HostTestElement(),
    presenterLineEl: new HostTestElement(),
    lockRoomButton: new HostTestElement(), unlockRoomButton: new HostTestElement(),
    endSessionButton: new HostTestElement()
  };
  const inputs: Pick<HostControlsContext,
    "runtimeFlags" | "roomStateAccessToken" | "latestRealtimeParticipants" | "latestFallbackParticipants" | "debugState" | "sessionControlBlocked" | "activeIdentityProtocolVersion" | "participantId"
  > = {
    runtimeFlags: { hostControlsEnabled: true }, roomStateAccessToken: "token-1",
    sessionControlBlocked: false, activeIdentityProtocolVersion: null,
    participantId: "self",
    latestRealtimeParticipants: [], latestFallbackParticipants: [],
    debugState: {
      access: { canManageRoomSession: true },
      personalRoom: { roomType: "standard", isOwner: false, ownerParticipantId: null },
      hostControls: { enabled: false, visible: false, locked: false, ended: false,
        hostParticipantId: null, presenterParticipantId: null, selectedParticipantId: null,
        status: "idle", lastReason: null }
    }
  };
  // Replacing these objects models main's boot and room-state callbacks, rather
  // than testing only mutation of the objects present at construction time.
  const state = { ...inputs };
  const fetchCalls: Parameters<HostControlsContext["fetchRoomSessionControl"]>[] = [];
  const accessCalls: Parameters<HostControlsContext["applyAccessDebug"]>[] = [];
  const blockCalls: string[] = [];
  const warnings: unknown[][] = [];
  const errors: unknown[][] = [];
  t.mock.method(console, "warn", (...args: unknown[]) => { warnings.push(args); });
  t.mock.method(console, "error", (...args: unknown[]) => { errors.push(args); });
  const hooks: {
    fetch?: HostControlsContext["fetchRoomSessionControl"];
    access?: HostControlsContext["applyAccessDebug"];
    block?: HostControlsContext["disableRuntimeForSessionBlock"];
  } = {};
  const context: HostControlsContext = {
    ...elements, apiBaseUrl: "https://example.invalid", roomId: "room",
    get participantId() { return state.participantId; },
    get debugState() { return state.debugState; },
    get sessionControlBlocked() { return state.sessionControlBlocked; },
    get activeIdentityProtocolVersion() { return state.activeIdentityProtocolVersion; },
    get runtimeFlags() { return state.runtimeFlags; },
    get roomStateAccessToken() { return state.roomStateAccessToken; },
    get latestRealtimeParticipants() { return state.latestRealtimeParticipants; },
    get latestFallbackParticipants() { return state.latestFallbackParticipants; },
    async fetchRoomSessionControl(this: unknown, ...args) {
      assert.equal(this, undefined); fetchCalls.push(args);
      const fetch = hooks.fetch;
      return fetch ? fetch(...args) : { state: {} };
    },
    applyAccessDebug(this: unknown, ...args) {
      assert.equal(this, undefined); accessCalls.push(args);
      const access = hooks.access;
      if (access) access(...args);
    },
    applyAuthorityAccess(this: unknown, access) {
      assert.equal(this, undefined); accessCalls.push([access, state.roomStateAccessToken, undefined]);
      const hook = hooks.access; if (hook) hook(access, state.roomStateAccessToken, undefined);
    },
    disableRuntimeForSessionBlock(this: unknown, reason) {
      assert.equal(this, undefined); blockCalls.push(reason);
      const block = hooks.block;
      if (block) block(reason);
    }
  };
  const runtime = createHostControlsRuntime(context);
  async function respond(payload: RuntimeSessionControlResponse): Promise<void> {
    hooks.fetch = async () => payload;
    await runtime.refreshSessionControl(true);
  }
  function realtime(people: PresenceState[]) {
    state.latestRealtimeParticipants = people;
    runtime.observeRealtimePresence(people);
  }
  function fallback(people: PresenceState[]) {
    state.latestFallbackParticipants = people;
    runtime.beginFallbackPresence()(people);
  }
  return { context, state, elements, hooks, fetchCalls, accessCalls, blockCalls,
    warnings, errors, runtime, respond, realtime, fallback };
}
