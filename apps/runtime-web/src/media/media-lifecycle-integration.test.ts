import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import { getRoomPermissions, roomAdministratorResourcePermissions, roomAllowsMediaObject, type MediaObjectInstance } from "@vrata/shared-types";
import { createDocumentSurfaceTransaction, DocumentSurfaceFailure, isDocumentSurfaceType } from "../document-surface-transaction.js";
import type { DocumentSurfaceWrite } from "../document-surface-guard.js";
import { sameSurfaceObject, surfaceObjectAddress } from "../meeting/meeting-surface-object.js";
import { createMeetingToolTransition, MeetingToolTransitionError } from "../meeting/meeting-tool-transition.js";
import { accepted, makeDocument, makeObject } from "../testing/document-surface-actions-harness.js";
import { createCoalescedConnection } from "./coalesced-connection.js";
import { createMediaLifecycleDiagnostics } from "./media-lifecycle-diagnostics.js";
import { createDeferredMediaStopQueue } from "./media-room-lifecycle.js";
import { createMediaSourceUpgrade, permitsScreenShare } from "./media-source-upgrade.js";
import { captureScreenShareStream } from "./screen-share-capture.js";

// Execute the actual composition-root callsites with inert SDK/render dependencies.
// The regular tsc + runtime test path builds and discovers these tests.
const source = readFileSync(new URL("../../src/main.ts", import.meta.url), "utf8");
const ast = ts.createSourceFile("main.ts", source, ts.ScriptTarget.Latest, true);
function declaration(name: string): string {
  const node = ast.statements.find(statement => ts.isFunctionDeclaration(statement) && statement.name?.text === name
    || ts.isVariableStatement(statement) && statement.declarationList.declarations.some(item => ts.isIdentifier(item.name) && item.name.text === name));
  assert.ok(node, `missing runtime integration ${name}`);
  return node.getText(ast);
}
function load<T>(name: string, context: Record<string, unknown>, also: string[] = []): T {
  const text = [...also, name].map(declaration).join("\n") + `\nglobalThis.result = ${name};`;
  runInNewContext(ts.transpileModule(text, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None } }).outputText, context);
  return context.result as T;
}
function deferred() {
  let resolve!: () => void, reject!: (error: unknown) => void;
  const promise = new Promise<void>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
const tick = () => new Promise<void>(resolve => setImmediate(resolve));
type Room = { connect(...args: unknown[]): Promise<void>; disconnect(): Promise<void> };
type Connection = { create(): Room; connect(room: Room, plan?: unknown): Promise<void>; cleanupFailed(room: Room): Promise<void> };
function fixture(upgrade = false) {
  let now = 10;
  const mediaLifecycle = createMediaLifecycleDiagnostics(true, () => now);
  const connect = deferred(), devices = deferred(), calls: string[] = [];
  const context: Record<string, any> = {
    mediaLifecycle, livekitRoom: null, mediaRoomReady: false, mediaDiagnosticsTransports: [], meetingTools: null,
    Room: class { connect() { calls.push("connect"); return connect.promise; } async disconnect() { calls.push("disconnect"); } },
    faultConfig: {}, roomStateAccessToken: "private-token", shareMockEnabled: false,
    sessionControlBlocked: false, spaceLeaving: false, roomPageSuspended: false,
    debugState: { access: {}, media: {} }, runtimeSessionGate: { assertActive() {} },
    planBaseMedia: async () => ({ livekitUrl: "private-url", token: "private-token" }),
    planVoiceSession() { throw new Error("unused planning callback"); },
    createCoalescedConnection: (options: unknown) => options, createMediaSourceUpgrade: (options: unknown) => options,
    setupAudio() { calls.push("setup"); }, setupMediaTransportDiagnostics() {},
    applyPreferredAudioDevices() { calls.push("devices"); return devices.promise; },
    createUnavailableWebRtcDiagnostics: () => ({}), clearMediaRoomReference() {},
    createFaultError: (_name: string, reason: string) => new Error(reason),
    permitsScreenShare() {}, ensureBaseMediaRoom() {}, roomPermitsScreenShare() {}, installMediaRoom() {},
    ConnectionState: { Connected: "connected", Disconnected: "disconnected" },
    mediaSourceUpgrade: { ownsRoom: (room: Room) => room === context.livekitRoom },
    disconnectMediaRoom() {},
    syncRemoteBrowserLiveKitTracks() { calls.push("browser-reconcile"); },
    syncScreenShareLiveKitTracks() { calls.push("screen-reconcile"); },
    reconcileRemoteAudioTracksWithPresence() { calls.push("audio-reconcile"); },
    refreshWebRtcDiagnostics: async () => {}, startShareButton: {}, canUseScreenShareControl: () => false
  };
  context.cleanupFailedBaseMediaRoom = load("cleanupFailedBaseMediaRoom", context);
  const options = load<Connection>(upgrade ? "mediaSourceUpgrade" : "mediaRoomConnection", context);
  return { context, options, connect, devices, calls, mediaLifecycle, time: (value: number) => { now = value; } };
}

for (const upgrade of [false, true]) test(`${upgrade ? "upgrade" : "base"} actual connect/devices awaits retain pending timing and original failures`, async () => {
  const f = fixture(upgrade), room = f.options.create();
  const pending = f.options.connect(room, { livekitUrl: "private-url", token: "private-token" });
  await tick();
  assert.equal(f.mediaLifecycle.snapshot()!.generations[0]!.stages.connect.status, "pending");
  assert.deepEqual(f.calls, ["setup", "connect"]);
  f.time(19); f.connect.resolve(); await tick();
  let snapshot = f.mediaLifecycle.snapshot()!;
  assert.equal(snapshot.generations[0]!.stages.connect.completedAtMs, 19);
  assert.equal(snapshot.generations[0]!.stages.devices.status, "pending");
  f.time(21); f.devices.resolve(); await pending;
  snapshot = f.mediaLifecycle.snapshot()!;
  assert.equal(snapshot.generations[0]!.stages.devices.completedAtMs, 21);
  assert.equal(snapshot.currentGeneration, null); // connect completion is not installation
  assert.deepEqual(f.calls, ["setup", "connect", "devices"]);
  for (const failAt of ["connect", "devices"] as const) {
    const failed = fixture(upgrade), rejectedRoom = failed.options.create(), error = new Error("private SDK failure");
    const attempt = failed.options.connect(rejectedRoom, {});
    const rejection = assert.rejects(attempt, actual => actual === error);
    if (failAt === "devices") { failed.connect.resolve(); await tick(); failed.devices.reject(error); }
    else failed.connect.reject(error);
    await rejection;
    assert.equal(failed.mediaLifecycle.snapshot()!.generations[0]!.stages[failAt].status, "failed");
    assert.doesNotMatch(JSON.stringify(failed.mediaLifecycle.snapshot()), /private SDK failure|private-token|private-url/);
  }
});

test("actual install observes current reference and exactly one ordered reconciliation; thrown errors propagate", () => {
  const f = fixture(), room = f.options.create();
  const install = load<(room: Room) => void>("installMediaRoom", f.context);
  install(room);
  assert.equal(f.context.livekitRoom, room);
  assert.equal(f.context.mediaRoomReady, true);
  let snapshot = f.mediaLifecycle.snapshot()!;
  assert.equal(snapshot.currentGeneration, 1);
  assert.equal(snapshot.generations[0]!.stages.install.status, "succeeded");
  assert.equal(snapshot.generations[0]!.stages.reconcile.status, "succeeded");
  assert.deepEqual(f.calls, ["browser-reconcile", "screen-reconcile", "audio-reconcile"]);
  const failed = fixture(), failedRoom = failed.options.create(), error = new Error("private reconcile failure");
  failed.context.syncScreenShareLiveKitTracks = () => { throw error; };
  assert.throws(() => load<(room: Room) => void>("installMediaRoom", failed.context)(failedRoom), actual => actual === error);
  snapshot = failed.mediaLifecycle.snapshot()!;
  assert.equal(snapshot.generations[0]!.stages.install.status, "succeeded");
  assert.equal(snapshot.generations[0]!.stages.reconcile.status, "failed");
  assert.deepEqual(failed.calls, ["browser-reconcile"]);
});

for (const failOn of [1, 2]) test(`actual concurrent ensure callers retain both installs and latest reconciliation (failure on execution ${failOn})`, async () => {
  const f = fixture(), room = f.options.create(), error = new Error("original reconciliation failure");
  let release!: (room: Room) => void, executions = 0;
  const pendingRoom = new Promise<Room>(resolve => { release = resolve; });
  Object.assign(f.options, { ensure() { f.calls.push("ensure"); return pendingRoom; }, owns: () => true, release() {} });
  f.context.syncRemoteBrowserLiveKitTracks = () => { executions++; f.time(executions * 10 + 1); f.calls.push("browser-reconcile"); };
  f.context.syncScreenShareLiveKitTracks = () => {
    f.time(executions * 10 + 2); f.calls.push("screen-reconcile");
    if (executions === failOn) throw error;
  };
  f.context.reconcileRemoteAudioTracksWithPresence = () => { f.time(executions * 10 + 3); f.calls.push("audio-reconcile"); };
  const ensure = load<() => Promise<Room>>("ensureBaseMediaRoom", f.context, ["installMediaRoom"]);
  const first = ensure(), second = ensure();
  assert.deepEqual(f.calls, ["ensure", "ensure"]);
  release(room);
  const results = await Promise.allSettled([first, second]);
  assert.equal(executions, 2);
  for (const [index, result] of results.entries()) {
    assert.equal(result.status, index + 1 === failOn ? "rejected" : "fulfilled");
    if (result.status === "rejected") assert.equal(result.reason, error);
    else assert.equal(result.value, room);
  }
  const firstCompleted = failOn === 1 ? 12 : 13, latestCompleted = failOn === 2 ? 22 : 23;
  const snapshot = f.mediaLifecycle.snapshot()!;
  assert.equal(f.context.livekitRoom, room);
  assert.equal(f.context.mediaRoomReady, true);
  assert.equal(snapshot.currentGeneration, 1);
  assert.equal(snapshot.generations[0]!.stages.reconcile.status, failOn === 2 ? "failed" : "succeeded");
  assert.equal(snapshot.generations[0]!.stages.reconcile.completedAtMs, latestCompleted);
  assert.deepEqual(snapshot.generations[0]!.stages.install,
    { execution: 2, status: "succeeded", startedAtMs: firstCompleted, completedAtMs: firstCompleted });
  assert.deepEqual(snapshot.generations[0]!.stages.reconcile,
    { execution: 2, status: failOn === 2 ? "failed" : "succeeded", startedAtMs: firstCompleted, completedAtMs: latestCompleted });
  assert.deepEqual(snapshot.events.filter(event => event.stage === "reconcile").map(event => [event.execution, event.outcome, event.atMs]),
    [[1, "pending", 10], [1, failOn === 1 ? "failed" : "succeeded", firstCompleted],
      [2, "pending", firstCompleted], [2, failOn === 2 ? "failed" : "succeeded", latestCompleted]]);
  assert.deepEqual(f.calls, ["ensure", "ensure", "browser-reconcile", "screen-reconcile", ...(failOn === 1 ? [] : ["audio-reconcile"]),
    "browser-reconcile", "screen-reconcile", ...(failOn === 2 ? [] : ["audio-reconcile"])]);
});

test("actual reentrant install keeps the newest execution summary when the older reconciliation finishes late", () => {
  const f = fixture(), room = f.options.create();
  const install = load<(room: Room) => void>("installMediaRoom", f.context);
  const error = new Error("nested original error");
  let nested = false, insideNested = false;
  f.context.syncRemoteBrowserLiveKitTracks = () => {
    if (!nested) {
      nested = true; insideNested = true; f.time(20);
      assert.throws(() => install(room), actual => actual === error);
      insideNested = false; f.time(30);
    }
  };
  f.context.syncScreenShareLiveKitTracks = () => { if (insideNested) throw error; };
  install(room);
  const snapshot = f.mediaLifecycle.snapshot()!;
  assert.deepEqual(snapshot.generations[0]!.stages.reconcile,
    { execution: 2, status: "failed", startedAtMs: 20, completedAtMs: 20 });
  assert.deepEqual(snapshot.events.filter(event => event.stage === "reconcile").map(event => [event.execution, event.outcome, event.atMs]),
    [[1, "pending", 10], [2, "pending", 20], [2, "failed", 20], [1, "succeeded", 30]]);
});

test("actual subscription ignores preinstall/stale callbacks and logs the unchanged binding verdict exactly once", () => {
  const f = fixture(), room = f.options.create();
  const handlers = new Map<string, (...args: any[]) => void>();
  Object.assign(room, { on(name: string, callback: (...args: any[]) => void) { handlers.set(name, callback); return room; } });
  Object.assign(f.context, {
    RoomEvent: { Disconnected: "disconnect", TrackSubscribed: "subscribe" }, Track: { Kind: { Video: "video", Audio: "audio" } },
    shouldHandleMediaRoomEvent: (current: Room | null, observed: Room) => current === observed,
    resolveRemoteBrowserObjectForTrack: () => null,
    resolveScreenShareObjectForTrack() { f.calls.push("binding"); f.mediaLifecycle.verdict(room, "screen-share-binding", false, "binding-media-only"); return null; }
  });
  load<(room: Room) => void>("setupAudio", f.context)(room);
  handlers.get("subscribe")!({ kind: "video" }, {}, {});
  assert.equal(f.calls.length, 0);
  assert.equal(f.mediaLifecycle.snapshot()!.events.at(-1)!.reason, "room-not-current");
  f.context.livekitRoom = room; f.mediaLifecycle.installed(room);
  handlers.get("subscribe")!({ kind: "video" }, {}, {});
  assert.deepEqual(f.calls, ["binding"]);
  assert.equal(f.mediaLifecycle.snapshot()!.events.at(-1)!.reason, "binding-media-only");
  f.context.livekitRoom = null;
  handlers.get("disconnect")!();
  assert.equal(f.mediaLifecycle.snapshot()!.currentGeneration, null);
  assert.equal(f.mediaLifecycle.snapshot()!.generations[0]!.invalidationReason, "disconnected");
});

test("actual identical noncurrent subscription before install and after invalidation retains both callback times", () => {
  const f = fixture(), room = f.options.create();
  const handlers = new Map<string, (...args: any[]) => void>();
  Object.assign(room, { on(name: string, callback: (...args: any[]) => void) { handlers.set(name, callback); return room; } });
  Object.assign(f.context, {
    RoomEvent: { Disconnected: "disconnect", TrackSubscribed: "subscribe" }, Track: { Kind: { Video: "video", Audio: "audio" } },
    shouldHandleMediaRoomEvent: (current: Room | null, observed: Room) => current === observed,
    resolveRemoteBrowserObjectForTrack() { throw new Error("guard must still skip resolver"); },
    resolveScreenShareObjectForTrack() { throw new Error("guard must still skip resolver"); }
  });
  load<(room: Room) => void>("setupAudio", f.context)(room);
  f.time(11); handlers.get("subscribe")!({ kind: "video" }, {}, {});
  f.time(12); handlers.get("subscribe")!({ kind: "video" }, {}, {});
  f.time(13); handlers.get("disconnect")!();
  f.time(14); handlers.get("subscribe")!({ kind: "video" }, {}, {});
  f.time(15); handlers.get("subscribe")!({ kind: "video" }, {}, {});
  const snapshot = f.mediaLifecycle.snapshot()!;
  assert.equal(snapshot.currentGeneration, null);
  assert.equal(snapshot.generations[0]!.invalidatedAtMs, 13);
  assert.deepEqual(snapshot.events.filter(event => event.stage === "subscription").map(event => [event.relation, event.reason, event.atMs]),
    [["attempt", "room-not-current", 11], ["invalidated", "room-not-current", 14]]);
  assert.deepEqual(f.calls, []);
});

test("only the current room's reconnect and microphone events refresh local audio", () => {
  const f = fixture(), current = f.options.create(), old = f.options.create(), microphone = { source: "microphone" };
  const connect = (room: Room) => {
    const handlers = new Map<string, (...args: unknown[]) => void>();
    Object.assign(room, {
      localParticipant: {},
      on(name: string, callback: (...args: unknown[]) => void) { handlers.set(name, callback); return room; }
    });
    load<(room: Room) => void>("setupAudio", f.context)(room);
    return (name: string, ...args: unknown[]) => handlers.get(name)!(...args);
  };
  Object.assign(f.context, {
    RoomEvent: { Reconnecting: "reconnecting", Reconnected: "reconnected", LocalTrackPublished: "published",
      TrackMuted: "muted", TrackUnmuted: "unmuted" },
    livekitRoom: current, audioSessionJoined: true, audioReconnecting: false, microphoneAwaitingPublication: false,
    shouldHandleMediaRoomEvent: (active: Room, observed: Room) => active === observed,
    isCurrentAudioRoom: (room: Room) => room === f.context.livekitRoom,
    isMicrophonePublication: (publication: typeof microphone) => publication.source === "microphone",
    microphonePublication: () => microphone,
    refreshLocalMicrophone: () => f.calls.push(f.context.audioReconnecting ? "pending" : "refresh")
  });
  const active = connect(current), stale = connect(old);
  const stalePublication = { source: "microphone", track: { stop: () => f.calls.push("stop-old") } };
  active("reconnecting"); stale("reconnected");
  assert.equal(f.context.audioReconnecting, true);
  stale("published", stalePublication);
  stale("muted", microphone);
  active("reconnected");
  assert.equal(f.context.microphoneAwaitingPublication, true);
  active("published", microphone);
  assert.equal(f.context.microphoneAwaitingPublication, false);
  active("muted", microphone, (current as unknown as { localParticipant: object }).localParticipant);
  assert.equal(f.context.audioReconnecting, false);
  assert.deepEqual(f.calls, ["pending", "stop-old", "refresh", "refresh", "refresh"]);
});

for (const stage of ["capture-downgrade", "capture-reconnect", "base-downgrade", "base-reconnect", "upgrade-reconnect",
  "base-disconnect", "upgrade-disconnect"] as const) {
  test(`owned LiveKit events during a screen attempt (${stage})`, async t => {
    const f = fixture();
    const capturing = stage.startsWith("capture");
    const upgrading = stage.startsWith("upgrade");
    const terminal = stage.endsWith("disconnect");
    const allowed = { canPublish: true, canPublishSources: ["microphone", "screen_share", "screen_share_audio"] };
    const limited = { canPublish: true, canPublishSources: ["microphone"] };
    const rooms: TestRoom[] = [];
    const plans: boolean[] = [], restored: TestRoom[] = [];
    class TestRoom {
      state = "connected";
      disconnects = 0;
      localParticipant = { permissions: allowed };
      handlers = new Map<string, (...args: unknown[]) => void>();
      constructor() { rooms.push(this); }
      on(event: string, handler: (...args: unknown[]) => void) { this.handlers.set(event, handler); }
      emit(event: string, ...args: unknown[]) { this.handlers.get(event)?.(...args); }
      connect() { return f.connect.promise; }
      async disconnect() { this.disconnects++; this.state = "disconnected"; this.emit("disconnected"); }
    }
    const old = new TestRoom();
    if (upgrading) old.localParticipant.permissions = limited;
    const ctx = { ...f.context };
    Object.assign(ctx, {
      Room: TestRoom, RoomEvent: { Disconnected: "disconnected", ParticipantPermissionsChanged: "permissions",
        SignalReconnecting: "signal-reconnecting", Reconnecting: "reconnecting", Reconnected: "reconnected" },
      Track: { sourceFromProto: (value: string) => value },
      createCoalescedConnection, createMediaSourceUpgrade, permitsScreenShare,
      livekitRoom: upgrading || capturing ? old : null,
      apiBaseUrl: "private-url", roomId: "room", participantId: "self",
      planVoiceSession: async (_api: string, _room: string, _id: string, _proof: string, options: { canPublishVideo: boolean }) => {
        plans.push(options.canPublishVideo);
        return {};
      },
      audioMockEnabled: false, audioSessionJoined: upgrading, mediaAudioAction: { settled: async () => {} }, screenShareRuntimeByObjectId: new Map(),
      disconnectLocalAudioTrack() {}, syncAudioControls() {}, clearMediaRoomIdleDisconnect() {}, reconcileMediaRoomIdleDisconnect() {},
      disconnectMediaRoom: async (room: TestRoom) => { ctx.clearMediaRoomReference(room); await room.disconnect(); },
      clearMediaRoomReference: (room: TestRoom) => { if (ctx.livekitRoom === room) ctx.livekitRoom = null; },
      isCurrentAudioRoom: (room: TestRoom) => ctx.livekitRoom === room,
      refreshLocalMicrophone() {},
      microphonePublicationOperation: { epoch: () => 1 }, microphoneWanted: true,
      setLocalMicrophoneEnabled: async (room: TestRoom, wanted: boolean) => { assert.equal(wanted, true); restored.push(room); }
    });
    ctx.liveKitPermissionsAllowScreenShare = load("liveKitPermissionsAllowScreenShare", ctx);
    ctx.roomPermitsScreenShare = load("roomPermitsScreenShare", ctx);
    ctx.setupAudio = load("setupAudio", ctx);
    ctx.setupAudio(old);
    ctx.cleanupFailedBaseMediaRoom = load("cleanupFailedBaseMediaRoom", ctx);
    ctx.mediaRoomConnection = load("mediaRoomConnection", ctx);
    ctx.installMediaRoom = load("installMediaRoom", ctx);
    ctx.ensureBaseMediaRoom = load("ensureBaseMediaRoom", ctx);
    ctx.mediaSourceUpgrade = load("mediaSourceUpgrade", ctx);
    const track = () => ({ readyState: "live", stop() { this.readyState = "ended"; } });
    const video = track(), audio = track();
    const stream = { getTracks: () => [video, audio], getVideoTracks: () => [video] } as unknown as MediaStream;
    const display = deferred();
    const getDisplayMedia = t.mock.fn(async () => { await display.promise; return stream; });
    if (capturing) t.mock.getter(globalThis, "navigator", () => ({ mediaDevices: { getDisplayMedia } }) as unknown as Navigator);
    const runtime = createMeetingToolTransition({
      current: () => ({ leaseKey: "lease", blocked: false, connected: true, participantId: "self",
        permissions: getRoomPermissions("host"), screenSupported: true, screenEnabled: true, documentsEnabled: true,
        stopRevisionSupported: true, xrActive: false, selectedSurfaceId: "screen", selectedDocumentId: null,
        selectedDocumentChecksum: null, documents: [], physicalSurfaceIds: new Set(["screen"]), objects: {},
        surfaces: { screen: { surfaceId: "screen", roomId: "room", widthPx: 1, heightPx: 1, inputEnabled: false,
          mediaAudioEnabled: false, visible: true, allowedObjectTypes: ["screen-share"], activeObjectId: null, lockedByParticipantId: null } } }),
      capture: capturing ? () => captureScreenShareStream(true) : async () => stream,
      prepareScreen: async () => {
        f.calls.push("prepare");
        const room: TestRoom = await ctx.mediaSourceUpgrade.ensure(true);
        return { assertActive: () => assert.equal(room.state, "connected") };
      },
      stop: async () => assert.fail("no previous show"),
      start: async () => { f.calls.push("start"); return true; }, changed() {}
    });
    ctx.meetingTools = runtime;
    const attempt = runtime.request({ kind: "screen" });
    if (capturing) {
      assert.equal(runtime.snapshot().phase, "capturing");
      assert.equal(getDisplayMedia.mock.callCount(), 1);
      old.state = "reconnecting";
      old.emit("reconnecting");
      old.state = "connected";
      old.emit("reconnected");
      if (stage === "capture-downgrade") {
        old.localParticipant.permissions = limited;
        old.emit("permissions", allowed, old.localParticipant);
      }
      assert.deepEqual(f.calls, []);
      display.resolve();
      await attempt;
      assert.deepEqual(f.calls, stage === "capture-downgrade" ? [] : ["prepare", "start"]);
      assert.deepEqual([video.readyState, audio.readyState], stage === "capture-downgrade" ? ["ended", "ended"] : ["live", "live"]);
      return;
    }
    await tick();
    f.connect.resolve();
    await tick();
    const room = rooms.at(-1)!;
    assert.notEqual(room, old);
    assert.equal(runtime.snapshot().phase, "preparing");
    old.emit("reconnecting"); // includes expected retirement in the upgrade case
    room.localParticipant.permissions = limited;
    room.emit("permissions", allowed, {}); // remote participant
    room.emit("permissions", undefined, room.localParticipant); // initial/restricted grant is not a downgrade
    room.localParticipant.permissions = allowed;
    assert.equal(video.readyState, "live");
    if (terminal) {
      // Resolve the devices promise first; its continuation can finish before the terminal event.
      f.devices.resolve();
      queueMicrotask(() => { room.state = "disconnected"; room.emit("disconnected"); });
      await attempt;
      assert.equal(video.readyState, "ended");
      assert.ok(!f.calls.includes("start"));
      assert.equal(room.disconnects, 1);
      assert.equal(f.mediaLifecycle.snapshot()!.generations.find(entry => entry.invalidationReason === "disconnected"
        && entry.stages.devices.status === "succeeded")?.stages.install.status, "not-started");
      assert.deepEqual(plans, upgrading ? [true, false] : []);
      const recovery = upgrading ? rooms.at(-1)! : null;
      assert.equal(ctx.livekitRoom, recovery);
      assert.deepEqual(restored, recovery ? [recovery] : []);
      return;
    }
    if (stage === "base-downgrade") {
      room.localParticipant.permissions = limited;
      room.emit("permissions", allowed, room.localParticipant);
      room.localParticipant.permissions = allowed; // the downgraded grant is no longer visible on return
    } else {
      room.state = "reconnecting";
      room.emit(stage === "base-reconnect" ? "signal-reconnecting" : "reconnecting");
      room.state = "connected";
      room.emit("reconnected");
    }
    assert.equal(video.readyState, "ended");
    f.devices.resolve();
    await attempt;
    assert.equal(ctx.livekitRoom, room);
    assert.ok(!f.calls.includes("start"));
    if (stage === "base-downgrade") {
      ctx.planVoiceSession = async () => { throw new Error("fresh-token-required"); };
      await assert.rejects(ctx.mediaSourceUpgrade.ensure(true), /fresh-token-required/);
    }
  });
}

for (const [mode, change] of [
  ["replacement", "surface"], ["replacement", "downgrade"], ["replacement", "revoked"],
  ["replacement", "session"], ["replacement", "media-policy"],
  ["manual", "media-policy"], ["manual", "revoked"], ["manual", "session"], ["manual", "assignment"]
] as const) {
  test(`a document Stop receipt only fences unlink by the original room session and authority (${mode}, ${change})`, async () => {
    const f = fixture(), ctx = f.context, sent = deferred(), receipt = deferred();
    const document = { ...makeDocument("pdf"), linkedSurfaceId: "screen" };
    const object = makeObject("pdf", document.documentId);
    const previous = { ...object, surfaceId: "screen", state: { ...object.state, checksum: document.checksum } };
    let active: MediaObjectInstance | null = previous;
    let administratorRevision = change === "assignment" ? 1 : null;
    const writes: DocumentSurfaceWrite[] = [];
    const reports: string[] = [];
    const video = { readyState: "live", stop() { this.readyState = "ended"; } };
    const surface = { surfaceId: "screen", visible: true, allowedObjectTypes: ["pdf-presentation", "screen-share"] };
    ctx.documentSurfaceTransaction = createDocumentSurfaceTransaction({
      current: () => active, token: () => "proof", participantId: () => "self", refreshLibrary: async () => [],
      inputEventId: () => assert.fail("no document input"),
      commands: { createObjectOnSurface: async () => assert.fail("must not replace"),
        patchObjectState: async () => assert.fail("must not replace") },
      guard: {
        read: async () => ({ version: 1, generation: "2", stamp: "stamp", binding: "binding", assignment: "original",
          surfaceId: "screen", linkedSurfaceId: "screen", object: { ...surfaceObjectAddress(previous),
            documentId: document.documentId, checksum: document.checksum } }),
        write: async (_id, _surface, _token, request) => {
          writes.push(request);
          return { version: 1, binding: "unlinked", assignment: "new", document: { ...document, linkedSurfaceId: null }, restored: null };
        }
      },
      stopObject: (address, reason, commandId) => ctx.stopAddressedObject(address, reason, commandId)
    });
    Object.assign(ctx, {
      roomId: "room", participantId: "self", roomStateConnectionGeneration: 1, roomStateClient: { socket: { OPEN: 1, readyState: 1 } },
      roomStateConnected: true, roomStateOccupancySeen: true, surfaceStopRevisionSupported: true,
      roomStateRenewal: { expired: () => false, sync() {} }, authorityRevision: () => 1,
      roomAdministratorAuthorityKey: () => administratorRevision, roomDocumentsEnabled: () => true,
      roomMediaPolicy: { revision: 1, modes: { whiteboard: true, remoteBrowser: true, pdf: true, video: true } },
      runtimeFlags: { screenShare: true }, browserMediaCapabilities: { screenShare: { supported: true } },
      roomAllowsMediaObject, whiteboardResumeSupported: false, renderer: { xr: { isPresenting: false } },
      selectedMediaSurfaceId: "screen", selectedDocument: () => null, roomDocuments: [], meetingToolsCurrent: null,
      mediaSurfaceViews: new Map([["screen", { object: { visible: true } }]]),
      roomMediaObjects: { surfaces: { screen: { ...surface, activeObjectId: previous.objectId } }, objects: { [previous.objectId]: previous } },
      createMeetingToolTransition, MeetingToolTransitionError, DocumentSurfaceFailure, sameSurfaceObject, isDocumentSurfaceType,
      SCREEN_SHARE_OBJECT_TYPE: "screen-share", REMOTE_BROWSER_OBJECT_TYPE: "remote-browser",
      hasRoomPermission: (permissions: string[], permission: string) => permissions.includes(permission),
      canPresentDocuments: () => ctx.debugState.access.permissions.includes("document.present"),
      pendingShowStops: new Set(), unconfirmedSurfaceStops: new Map(), getMediaSurfaceLabel: () => "Screen",
      meetingActiveShows: { sync() {}, report: (code: string) => reports.push(code) }, syncMediaObjectsDebugState() {},
      mediaSurfaceCommands: {
        async stopObject(objectId: string, surfaceId: string, reason: string, revision: number) {
          assert.equal(reason, "document-stop");
          sent.resolve();
          await receipt.promise;
          active = null;
          return accepted({ objectId, surfaceId, revision, commandId: "receipt" });
        }
      },
      activeMediaObjectForSurface: () => active, captureScreenShareStream: async () => ({
        getTracks: () => [video], getVideoTracks: () => [video] }),
      shouldPublishMediaSurfaceAudio: () => false, ensureMediaRoom: async () => { ctx.livekitRoom = { state: "connected" }; return ctx.livekitRoom; },
      roomPermitsScreenShare: () => true, screenShareActions: { start: () => assert.fail("must not start the new show") },
      meetingToolUi: { render() {} }, renderDocumentsUi() {}, syncMediaCapabilityControls() {}, syncWhiteboardControls() {},
      syncMarkdownBoardControls() {}, stopShareButton: {}, canStopLocalScreenShare: () => false, reconcileMediaRoomIdleDisconnect() {}
    });
    ctx.debugState.access.permissions = change === "assignment"
      ? [...getRoomPermissions("member"), ...roomAdministratorResourcePermissions] : getRoomPermissions("host");
    ctx.stopAddressedObject = load("stopAddressedObject", ctx, [
      "canStopOnServer", "localShowEntry", "releaseLocalShow",
      "hasStopAuthority", "hasStopTransport", "hasStopPermission", "screenShareStopSession", "showSession"
    ]);
    ctx.createDocumentUnlinkCheck = load("createDocumentUnlinkCheck", ctx);
    load<() => void>("initializeMeetingTools", ctx)();
    const runtime: ReturnType<typeof createMeetingToolTransition> = ctx.meetingTools;
    const manual = mode === "manual";
    let attempt: Promise<void>;
    if (manual) {
      const stop = load<(address: ReturnType<typeof surfaceObjectAddress> & { session: string }, ownOnly: boolean) => Promise<void>>(
        "stopMeetingShow", ctx, ["canStopMeetingShow"]);
      attempt = stop({ ...surfaceObjectAddress(previous), session: ctx.showSession() }, false);
    } else {
      await runtime.request({ kind: "screen" });
      attempt = runtime.confirm();
    }
    await Promise.race([sent.promise, attempt.then(() => assert.fail(`Stop was not sent: ${reports.at(-1) ?? runtime.snapshot().message}`))]);
    assert.ok(active);
    if (change === "surface") {
      ctx.selectedMediaSurfaceId = "wall";
      ctx.renderer.xr.isPresenting = true;
      ctx.runtimeFlags.screenShare = false;
    } else if (change === "media-policy") {
      ctx.roomMediaPolicy = { revision: 2, modes: { ...ctx.roomMediaPolicy.modes, remoteBrowser: false } };
      runtime.sync();
    } else if (!manual) runtime.invalidateScreen();
    if (change === "revoked") ctx.debugState.access.permissions = ctx.debugState.access.permissions.filter((permission: string) => permission !== "document.present");
    if (change === "session") ctx.roomStateConnectionGeneration++;
    if (change === "assignment") administratorRevision = 2;
    receipt.resolve();
    await attempt;
    assert.equal(active, null);
    const canUnlink = change === "surface" || change === "downgrade" || change === "media-policy";
    if (manual) {
      assert.deepEqual(reports, [canUnlink ? "show-stopped" : "stopped-binding-unconfirmed"]);
    } else {
      assert.equal(video.readyState, "ended");
      assert.equal(runtime.snapshot().afterStop, true);
      assert.equal(runtime.snapshot().message, canUnlink ? "context-changed" : "stopped-binding-unconfirmed");
    }
    assert.deepEqual(writes, canUnlink
      ? [{ action: "unlink", generation: "2", stamp: "stamp", binding: "binding", assignment: "original", stopCommandId: "receipt" }] : []);
  });
}

for (const order of ["reject first", "revoked before rejection", "snapshot first", "snapshot denies stop", "participant changed", "session ended",
  "closed socket", "before first snapshot", "first snapshot denies stop", "no revision support", "already forbidden", "final refusal"] as const) {
  test(`manual Stop recovery uses current snapshot after socket replacement (${order})`, async () => {
    const f = fixture(), ctx = f.context, rejected = deferred(), sends: number[] = [];
    const unsent = ["closed socket", "before first snapshot", "first snapshot denies stop",
      "no revision support", "already forbidden", "final refusal"].includes(order);
    const rejectBeforeSnapshot = order === "reject first" || order === "revoked before rejection";
    let released = 0, directSends = 0;
    const active: MediaObjectInstance = { roomId: "room", surfaceId: "screen", objectId: "share", type: "screen-share",
      ownerParticipantId: "self", revision: 1, status: "active", state: {}, createdAtMs: 1, updatedAtMs: 1 };
    Object.assign(ctx, {
      roomId: "room", participantId: "self", roomStateConnectionGeneration: 1, roomStateClient: { socket: { OPEN: 1, readyState: 1 } },
      roomStateConnected: true, roomStateOccupancySeen: true, surfaceStopRevisionSupported: true, roomPageSuspended: false,
      roomStateRenewal: { expired: () => false },
      SCREEN_SHARE_OBJECT_TYPE: "screen-share", REMOTE_BROWSER_OBJECT_TYPE: "remote-browser",
      sameSurfaceObject, isDocumentSurfaceType: () => false, DocumentSurfaceFailure, createDeferredMediaStopQueue,
      hasRoomPermission: (permissions: string[], permission: string) => permissions.includes(permission),
      activeMediaObjectForSurface: () => active, pendingShowStops: new Set(), unconfirmedSurfaceStops: new Map(),
      getMediaSurfaceLabel: () => "Screen", meetingTools: null, meetingToolsCurrent: null, meetingActiveShows: null,
      releaseLocalShow: () => { released++; return true; }, syncMediaObjectsDebugState() {}, lastScreenShareStoppedAtMs: 0,
      mediaSurfaceCommands: {
        stopObject: () => { directSends++; return rejected.promise; },
        stopScreenShareObject: async (_objectId: string, _surfaceId: string, revision: number) => {
          sends.push(revision);
          return order === "final refusal" ? { accepted: false, blockedReason: "missing-permission" } : { accepted: true };
        }
      },
      window: { setTimeout: () => assert.fail("the old socket cannot schedule a retry") }
    });
    ctx.debugState.access.permissions = ["surface.stop-object", "screen-share.stop"];
    ctx.showSession = load("showSession", ctx);
    ctx.screenShareStopSession = load("screenShareStopSession", ctx);
    ctx.hasStopTransport = load("hasStopTransport", ctx);
    ctx.hasStopPermission = load("hasStopPermission", ctx);
    ctx.hasStopAuthority = load("hasStopAuthority", ctx);
    ctx.deferredScreenShareStops = load("deferredScreenShareStops", ctx);
    const stop = load<(address: ReturnType<typeof surfaceObjectAddress> & { session: string }) => Promise<void>>(
      "stopMeetingShow", ctx, ["canStopMeetingShow", "localShowEntry", "canStopOnServer", "stopAddressedObject"]);
    ctx.screenShareEntryForObject = () => unsent && !released ? { surfaceId: "screen", ownerParticipantId: "self" } : null;
    if (unsent) {
      if (order === "closed socket") ctx.roomStateClient.socket.readyState = 3; // onClose is still queued.
      else ctx.roomStateOccupancySeen = ctx.surfaceStopRevisionSupported = false;
      if (order === "already forbidden") ctx.debugState.access.permissions = ["surface.stop-object"];
    }
    const pending = stop({ ...surfaceObjectAddress(active), session: ctx.showSession() });
    assert.equal(released, 1);
    assert.equal(directSends, unsent ? 0 : 1);
    if (!unsent || order === "closed socket") ctx.roomStateConnectionGeneration++;
    ctx.roomStateConnected = ctx.roomStateOccupancySeen = false;
    if (unsent) {
      await pending;
      assert.equal(ctx.deferredScreenShareStops.size(), order === "already forbidden" ? 0 : 1);
    } else if (rejectBeforeSnapshot) {
      if (order === "revoked before rejection") ctx.debugState.access.permissions = ["surface.stop-object"];
      rejected.reject(new Error("old-socket"));
      await pending;
      assert.equal(ctx.deferredScreenShareStops.size(), order === "reject first" ? 1 : 0);
    }
    assert.deepEqual(sends, []);
    active.revision = 2;
    if (order === "snapshot denies stop" || order === "first snapshot denies stop") {
      ctx.debugState.access.permissions = ["surface.stop-object"];
    }
    if (order === "already forbidden") ctx.debugState.access.permissions = ["surface.stop-object", "screen-share.stop"];
    if (order === "participant changed") ctx.participantId = active.ownerParticipantId = "other";
    if (order === "session ended") ctx.sessionControlBlocked = true;
    ctx.roomStateClient.socket.readyState = 1;
    ctx.roomStateConnected = ctx.roomStateOccupancySeen = true;
    ctx.surfaceStopRevisionSupported = order !== "no revision support";
    await ctx.deferredScreenShareStops.flush(); // first snapshot of the replacement socket
    if (!unsent && !rejectBeforeSnapshot) { rejected.reject(new Error("old-socket")); await pending; }
    await tick(); // The queued command may settle after the manual Stop handler returns.
    assert.deepEqual(sends, ["reject first", "snapshot first", "closed socket", "before first snapshot", "final refusal"].includes(order) ? [2] : []);
    assert.equal(ctx.deferredScreenShareStops.size(), 0);
  });
}

test("actual private screen binding resolves once and exposes only the observed safe reason", () => {
  const f = fixture(), room = f.options.create();
  let binding: unknown = null, object: unknown = null, resolveCalls = 0, physicalCalls = 0;
  Object.assign(f.context, { livekitRoom: { ...room, name: "secret-room", remoteParticipants: new Map() },
    activeIdentityProtocolVersion: 2, roomMediaObjects: {}, mediaSurfaceViews: new Map(),
    resolveMediaPeer() { resolveCalls++; return binding; }, getPublicationTrackSid: () => "secret-track",
    physicalScreenShareObjectForMediaTrack() { physicalCalls++; return object; }, getPublicationName: () => "secret-name" });
  // Observe the same actual SDK key the binding function reads.
  f.mediaLifecycle.created(f.context.livekitRoom); f.mediaLifecycle.installed(f.context.livekitRoom);
  const resolve = load<(...args: unknown[]) => unknown>("resolveScreenShareObjectForTrack", f.context);
  for (const [value, reason] of [[null, "binding-not-user"], [{ kind: "user", scope: "m" }, "binding-media-only"],
    [{ kind: "user", scope: "ms", participantId: "secret-participant" }, "no-physical-object"]] as const) {
    binding = value; assert.equal(resolve("secret-identity", {}, {}, "video"), null);
    assert.equal(f.mediaLifecycle.snapshot()!.events.at(-1)!.reason, reason);
  }
  object = { objectId: "secret-object" };
  assert.equal(resolve("secret-identity", {}, {}, "video"), object);
  assert.equal(resolveCalls, 4); assert.equal(physicalCalls, 2);
  assert.equal(f.mediaLifecycle.snapshot()!.events.at(-1)!.reason, "matched");
  assert.doesNotMatch(JSON.stringify(f.mediaLifecycle.snapshot()), /secret-/);
});

test("actual attachment branches never repeat attach; a thrown SDK error is preserved", () => {
  for (const remoteBrowser of [false, true]) {
    const f = fixture(), room = f.options.create(); f.context.livekitRoom = room; f.mediaLifecycle.installed(room);
    let attachments = 0;
    const element = {}, error = new Error("private attach error");
    const track = { attach() { attachments++; return element; } };
    const object = { objectId: "secret-object", surfaceId: "secret-surface", state: {} };
    const options = { ...object, remote: true, mediaTrackSid: "secret-track" };
    const entries = new Map();
    Object.assign(f.context, { mediaSurfaceViews: new Map([[object.surfaceId, {}]]), roomMediaObjects: { surfaces: { [object.surfaceId]: {} } },
      screenShareRuntimeByObjectId: entries, remoteBrowserVideoByObjectId: entries,
      moveScreenShareEntryToSurface() {}, moveRemoteBrowserVideoEntryToSurface() {},
      getPublicationTrackSid: () => "secret-track", prepareHiddenVideoElement() {}, document: { body: { appendChild() {} } },
      startHiddenVideoPlayback() {}, createScreenShareVideoTexture() {}, createRemoteBrowserVideoTexture() {}, applySurfaceTexture() {},
      registerScreenShareEntry(entry: unknown) { entries.set(object.objectId, entry); }, remoteScreenShareTrackCount: () => entries.size,
      reconcileMediaRoomIdleDisconnect() {}, startRemoteBrowserExternalVideoFrameDiagnostics() {}, currentRemoteBrowserObject() {},
      createRemoteBrowserExternalVideoDebugSnapshot: () => ({}) });
    f.context.debugState.screenShare = {}; f.context.debugState.remoteBrowser = {};
    const attach = load<(...args: any[]) => void>(remoteBrowser ? "attachRemoteBrowserVideoTrack" : "attachVideoTrack", f.context);
    const args = remoteBrowser ? [track, object, {}] : [track, options];
    attach(...args); attach(...args);
    assert.equal(attachments, 1);
    assert.equal(f.mediaLifecycle.snapshot()!.events.at(-1)!.reason, "reused");
    entries.clear(); track.attach = () => { attachments++; throw error; };
    assert.throws(() => attach(...args), actual => actual === error);
    assert.equal(attachments, 2);
    assert.equal(f.mediaLifecycle.snapshot()!.events.at(-1)!.reason, "threw");
    f.context.mediaSurfaceViews.clear(); attach(...args);
    assert.equal(attachments, 2);
    assert.equal(f.mediaLifecycle.snapshot()!.events.at(-1)!.reason, "missing-surface");
    assert.doesNotMatch(JSON.stringify(f.mediaLifecycle.snapshot()), /secret-|private attach error/);
  }
});
