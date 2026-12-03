import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import { getRoomPermissions, type MediaObjectInstance } from "@vrata/shared-types";
import { DocumentSurfaceFailure } from "../document-surface-transaction.js";
import { sameSurfaceObject, surfaceObjectAddress } from "../meeting/meeting-surface-object.js";
import { createMeetingToolTransition } from "../meeting/meeting-tool-transition.js";
import { createCoalescedConnection } from "./coalesced-connection.js";
import { createMediaLifecycleDiagnostics } from "./media-lifecycle-diagnostics.js";
import { createDeferredMediaStopQueue } from "./media-room-lifecycle.js";
import { createMediaSourceUpgrade, permitsScreenShare } from "./media-source-upgrade.js";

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
    mediaSourceUpgrade: { ownsRoom: (room: Room) => room === context.livekitRoom },
    disconnectMediaRoom() {},
    syncRemoteBrowserLiveKitTracks() { calls.push("browser-reconcile"); },
    syncScreenShareLiveKitTracks() { calls.push("screen-reconcile"); },
    reconcileRemoteAudioTracksWithPresence() { calls.push("audio-reconcile"); },
    refreshWebRtcDiagnostics: async () => {}, startShareButton: {}, canUseScreenShareControl: () => false
  };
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
  Object.assign(f.options, { ensure() { f.calls.push("ensure"); return pendingRoom; }, release() {} });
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

for (const stage of ["base-downgrade", "base-reconnect", "upgrade-reconnect"] as const) {
  test(`owned LiveKit events before install abort a captured show (${stage})`, async () => {
    const f = fixture();
    const allowed = { canPublish: true, canPublishSources: ["microphone", "screen_share", "screen_share_audio"] };
    const limited = { canPublish: true, canPublishSources: ["microphone"] };
    const rooms: TestRoom[] = [];
    class TestRoom {
      state = "connected";
      localParticipant = { permissions: allowed };
      handlers = new Map<string, (...args: unknown[]) => void>();
      constructor() { rooms.push(this); }
      on(event: string, handler: (...args: unknown[]) => void) { this.handlers.set(event, handler); }
      emit(event: string, ...args: unknown[]) { this.handlers.get(event)?.(...args); }
      connect() { return f.connect.promise; }
      async disconnect() { this.emit("disconnected"); }
    }
    const old = new TestRoom();
    old.localParticipant.permissions = limited;
    const ctx = { ...f.context };
    Object.assign(ctx, {
      Room: TestRoom, RoomEvent: { Disconnected: "disconnected", ParticipantPermissionsChanged: "permissions",
        SignalReconnecting: "signal-reconnecting", Reconnecting: "reconnecting", Reconnected: "reconnected" },
      Track: { sourceFromProto: (value: string) => value }, ConnectionState: { Connected: "connected" },
      createCoalescedConnection, createMediaSourceUpgrade, permitsScreenShare,
      livekitRoom: stage.startsWith("upgrade") ? old : null,
      apiBaseUrl: "private-url", roomId: "room", participantId: "self",
      planVoiceSession: async () => { f.calls.push("fresh-token"); return {}; },
      audioMockEnabled: false, audioSessionJoined: false, mediaAudioAction: { settled: async () => {} }, screenShareRuntimeByObjectId: new Map(),
      disconnectLocalAudioTrack() {}, syncAudioControls() {}, clearMediaRoomIdleDisconnect() {}, reconcileMediaRoomIdleDisconnect() {},
      disconnectMediaRoom: async (room: TestRoom) => { ctx.livekitRoom = null; await room.disconnect(); },
      isCurrentAudioRoom: (room: TestRoom) => ctx.livekitRoom === room,
      refreshLocalMicrophone: () => assert.fail("room is not installed")
    });
    ctx.liveKitPermissionsAllowScreenShare = load("liveKitPermissionsAllowScreenShare", ctx);
    ctx.roomPermitsScreenShare = load("roomPermitsScreenShare", ctx);
    ctx.setupAudio = load("setupAudio", ctx);
    ctx.setupAudio(old);
    ctx.mediaRoomConnection = load("mediaRoomConnection", ctx);
    ctx.installMediaRoom = load("installMediaRoom", ctx);
    ctx.ensureBaseMediaRoom = load("ensureBaseMediaRoom", ctx);
    ctx.mediaSourceUpgrade = load("mediaSourceUpgrade", ctx);
    const video = { readyState: "live", stop() { this.readyState = "ended"; } };
    const stream = { getTracks: () => [video], getVideoTracks: () => [video] } as unknown as MediaStream;
    const runtime = createMeetingToolTransition({
      current: () => ({ leaseKey: "lease", blocked: false, connected: true, participantId: "self",
        permissions: getRoomPermissions("host"), screenSupported: true, screenEnabled: true, documentsEnabled: true,
        stopRevisionSupported: true, xrActive: false, selectedSurfaceId: "screen", selectedDocumentId: null,
        selectedDocumentChecksum: null, documents: [], physicalSurfaceIds: new Set(["screen"]), objects: {},
        surfaces: { screen: { surfaceId: "screen", roomId: "room", widthPx: 1, heightPx: 1, inputEnabled: false,
          mediaAudioEnabled: false, visible: true, allowedObjectTypes: ["screen-share"], activeObjectId: null, lockedByParticipantId: null } } }),
      capture: async () => stream,
      prepareScreen: async () => {
        const room: TestRoom = await ctx.mediaSourceUpgrade.ensure(true);
        return { assertActive: () => assert.equal(room.state, "connected") };
      },
      stop: async () => assert.fail("no previous show"),
      start: async () => { f.calls.push("start"); return true; }, changed() {}
    });
    ctx.meetingTools = runtime;
    const attempt = runtime.request({ kind: "screen" });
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

for (const order of ["reject first", "snapshot first", "snapshot denies stop", "participant changed", "session ended"] as const) {
  test(`manual Stop recovery uses current snapshot after socket replacement (${order})`, async () => {
    const f = fixture(), ctx = f.context, rejected = deferred(), sends: number[] = [];
    const active: MediaObjectInstance = { roomId: "room", surfaceId: "screen", objectId: "share", type: "screen-share",
      ownerParticipantId: "self", revision: 1, status: "active", state: {}, createdAtMs: 1, updatedAtMs: 1 };
    Object.assign(ctx, {
      roomId: "room", participantId: "self", roomStateConnectionGeneration: 1, roomStateClient: {},
      roomStateConnected: true, roomStateOccupancySeen: true, surfaceStopRevisionSupported: true, roomPageSuspended: false,
      roomStateRenewal: { expired: () => false },
      SCREEN_SHARE_OBJECT_TYPE: "screen-share", REMOTE_BROWSER_OBJECT_TYPE: "remote-browser",
      sameSurfaceObject, isDocumentSurfaceType: () => false, DocumentSurfaceFailure, createDeferredMediaStopQueue,
      hasRoomPermission: (permissions: string[], permission: string) => permissions.includes(permission),
      activeMediaObjectForSurface: () => active, pendingShowStops: new Set(), unconfirmedSurfaceStops: new Map(),
      getMediaSurfaceLabel: () => "Screen", meetingTools: null, meetingToolsCurrent: null, meetingActiveShows: null,
      releaseLocalShow: () => true, syncMediaObjectsDebugState() {}, lastScreenShareStoppedAtMs: 0,
      mediaSurfaceCommands: {
        stopObject: () => rejected.promise,
        stopScreenShareObject: async (_objectId: string, _surfaceId: string, revision: number) => {
          sends.push(revision);
          return { accepted: true };
        }
      },
      window: { setTimeout: () => assert.fail("the old socket cannot schedule a retry") }
    });
    ctx.debugState.access.permissions = ["surface.stop-object", "screen-share.stop"];
    ctx.showSession = load("showSession", ctx);
    ctx.screenShareStopSession = load("screenShareStopSession", ctx);
    ctx.hasStopAuthority = load("hasStopAuthority", ctx);
    ctx.deferredScreenShareStops = load("deferredScreenShareStops", ctx);
    const stop = load<(address: ReturnType<typeof surfaceObjectAddress> & { session: string }) => Promise<void>>(
      "stopMeetingShow", ctx, ["canStopMeetingShow", "localShowEntry", "canStopOnServer", "stopAddressedObject"]);
    ctx.screenShareEntryForObject = () => null;
    const pending = stop({ ...surfaceObjectAddress(active), session: ctx.showSession() });
    ctx.roomStateConnectionGeneration++;
    ctx.roomStateConnected = ctx.roomStateOccupancySeen = false;
    if (order === "reject first") { rejected.reject(new Error("old-socket")); await pending; }
    assert.deepEqual(sends, []);
    active.revision = 2;
    if (order === "snapshot denies stop") ctx.debugState.access.permissions = ["surface.stop-object"];
    if (order === "participant changed") ctx.participantId = active.ownerParticipantId = "other";
    if (order === "session ended") ctx.sessionControlBlocked = true;
    ctx.roomStateConnected = ctx.roomStateOccupancySeen = true;
    await ctx.deferredScreenShareStops.flush(); // first snapshot of the replacement socket
    if (order !== "reject first") { rejected.reject(new Error("old-socket")); await pending; }
    await tick(); // The queued command may settle after the manual Stop handler returns.
    assert.deepEqual(sends, order === "reject first" || order === "snapshot first" ? [2] : []);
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
