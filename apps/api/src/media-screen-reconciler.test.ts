import assert from "node:assert/strict";
import test from "node:test";
import { ParticipantInfo, ParticipantPermission, Room, TrackInfo, TrackSource } from "livekit-server-sdk";
import { createUserMediaIdentity, verifyUserMediaIdentity } from "@vrata/shared-types";
import { roomMediaGrantName } from "./identity/media-room.js";
import { managedMediaRoomName } from "./managed-media-names.js";
import { createMediaScreenReconciler, type MediaScreenAuthority } from "./media-screen-reconciler.js";
import { createMediaSourceIdentity, screenSourceLowering } from "./media-source-permissions.js";

const namespace = "a".repeat(32), prefix = "vrata-", roomId = "room", mediaRoom = roomMediaGrantName(roomId, prefix, namespace);
const incarnation = "1".repeat(32), recreated = "2".repeat(32), v3Room = roomMediaGrantName(roomId, prefix, namespace, incarnation);
async function peer(participantId: string, scope: "m" | "s" | "ms", room = mediaRoom, epoch?: number, roomAdministratorScreenAssignment?: string) {
  const media = await createMediaSourceIdentity(room, { participantId, scope, epoch, roomAdministratorScreenAssignment });
  const sources = scope === "m" ? [TrackSource.MICROPHONE] : scope === "s" ? [TrackSource.SCREEN_SHARE, TrackSource.SCREEN_SHARE_AUDIO]
    : [TrackSource.MICROPHONE, TrackSource.SCREEN_SHARE, TrackSource.SCREEN_SHARE_AUDIO];
  return new ParticipantInfo({ ...media, sid: `sid-${participantId}-${scope}`, permission: new ParticipantPermission({
    canPublish: true, canSubscribe: true, canPublishData: true, canPublishSources: sources
  }), tracks: sources.map(source => new TrackInfo({ sid: `track-${participantId}-${source}`, source })) });
}

/** Selected IDs default to active epoch-1 identities unless the desired state lists their lineage. */
function withLineage(value: MediaScreenAuthority, participantIds?: readonly string[]): MediaScreenAuthority {
  if (!value.authority || !participantIds) return value;
  const explicit = value.authority.participants;
  return { ...value, authority: { ...value.authority, participants: Object.fromEntries(participantIds.flatMap(id =>
    explicit ? (Object.hasOwn(explicit, id) ? [[id, explicit[id]]] : []) : [[id, { epoch: 1, active: true }]])) } };
}

function harness(options: Partial<Parameters<typeof createMediaScreenReconciler>[0]> = {}, codec: 2 | 3 = 2) {
  let time = 1000, contextEnabled = true;
  let desired: MediaScreenAuthority = { tenantId: "tenant", authority: { revision: 3, roomActive: true, publisherParticipantIds: ["current"] } };
  const rooms = new Map<string, ParticipantInfo[]>(), updates: Array<{ room: string; identity: string; permission: object }> = [], events: string[] = [];
  const removals: Array<{ room: string; identity: string }> = [];
  let beforeUpdate: (() => void | Promise<void>) | undefined, beforeRemove: (() => void | Promise<void>) | undefined;
  let afterRead: (() => void) | undefined, onList: ((room: string) => void | Promise<void>) | undefined;
  let listingFailed = false, writeFailed = false, preserveTracks = false, lists = 0;
  let removalFailed = false, keepRemovedPeer = false, loseRemovalAck = false, deletionFailed = false;
  let retired: string[] = [], current = namespace;
  const deletions: string[] = [];
  const native = {
    async listRooms(names?: string[]) { lists++; if (listingFailed) throw new Error("secret-url-must-not-escape");
      return [...rooms.keys()].filter(name => !names?.length || names.includes(name)).map(name => new Room({ name })); },
    async listParticipants(room: string) { await onList?.(room); return (rooms.get(room) ?? []).map(value => value.clone()); },
    async updateParticipant(room: string, identity: string, input: { permission?: Partial<ParticipantPermission> }) {
      await beforeUpdate?.();
      if (writeFailed) throw new Error("secret-token-must-not-escape");
      const current = rooms.get(room)!.find(peer => peer.identity === identity)!;
      updates.push({ room, identity, permission: structuredClone(input.permission!) });
      current.permission = new ParticipantPermission(input.permission);
      if (!preserveTracks) current.tracks = current.tracks.filter(track => current.permission!.canPublish && current.permission!.canPublishSources.includes(track.source));
      return current.clone();
    },
    async removeParticipant(room: string, identity: string) {
      await beforeRemove?.();
      if (removalFailed) throw new Error("private-removal-failure");
      removals.push({ room, identity });
      if (!keepRemovedPeer) rooms.set(room, (rooms.get(room) ?? []).filter(peer => peer.identity !== identity));
      if (loseRemovalAck) { loseRemovalAck = false; throw new Error("private-removal-ack-loss"); }
    },
    async deleteRoom(room: string) {
      if (deletionFailed) throw new Error("private-deletion-failure");
      deletions.push(room); rooms.delete(room);
    }
  };
  const reconciler = createMediaScreenReconciler({
    now: () => time, context: async () => contextEnabled ? { namespace: current, codec, prefix, native, retired: [...retired] } : null,
    authority: async (_roomId, participantIds) => { const value = withLineage(desired, participantIds); afterRead?.(); return value; },
    event: event => events.push(event), ...options
  });
  return { reconciler, rooms, updates, removals, deletions, events, native,
    status: (boundary: { namespace: string; codec: 2 | 3; retired?: string[] } | null = { namespace: current, codec, retired }) =>
      reconciler.status(roomId, desired, boundary && { retired: [], ...boundary }),
    /** Replaces the current namespace; "retire" keeps the previous one owned. */
    rotate: (next: string, previous: "retire" | "disown") => { if (previous === "retire") retired.push(current); current = next; },
    failDeletion: (value: boolean) => { deletionFailed = value; },
    setDesired: (value: MediaScreenAuthority) => { desired = value; },
    disable: () => { contextEnabled = false; }, advance: (ms: number) => { time += ms; },
    beforeUpdate: (callback: typeof beforeUpdate) => { beforeUpdate = callback; },
    beforeRemove: (callback: typeof beforeRemove) => { beforeRemove = callback; },
    onList: (callback: typeof onList) => { onList = callback; },
    /** Runs once, after the decision read of the next pass returns. */
    afterDecisionRead: (callback: () => void) => { afterRead = () => { afterRead = undefined; callback(); }; },
    failListing: (value: boolean) => { listingFailed = value; }, failWrite: (value: boolean) => { writeFailed = value; },
    failRemoval: (value: boolean) => { removalFailed = value; }, keepRemovedPeer: (value: boolean) => { keepRemovedPeer = value; },
    loseRemovalAck: () => { loseRemovalAck = true; },
    preserveTracks: (value: boolean) => { preserveTracks = value; }, listCount: () => lists };
}

test("terminal user removal disconnects every source class instead of merely lowering screen permissions", async () => {
  const h = harness();
  h.rooms.set(mediaRoom, [await peer("target", "m"), await peer("target", "s"), await peer("target", "ms")]);
  h.setDesired({ tenantId: "tenant", authority: { revision: 4, roomActive: false, publisherParticipantIds: [] } });
  await h.reconciler.runOnce();
  assert.equal(h.removals.length, 3);
  assert.equal(h.updates.length, 0);
  assert.equal(h.rooms.get(mediaRoom)!.length, 0);
  assert.equal(h.status().state, "observed");
});

test("reassignment does not restore an older screen source or affect the independent microphone", async () => {
  const h = harness({}, 3);
  const oldAssignment = "00000000-0000-4000-8000-000000000001";
  const newAssignment = "00000000-0000-4000-8000-000000000002";
  const oldScreen = await peer("member", "s", v3Room, 1, oldAssignment);
  const newScreen = await peer("member", "s", v3Room, 1, newAssignment);
  const microphone = await peer("member", "m", v3Room, 1);
  const canonical = await createUserMediaIdentity(v3Room, { participantId: "member", scope: "s", epoch: 1 });
  assert.equal(newScreen.attributes.vrataMediaBinding, canonical.attributes.vrataMediaBinding);
  assert.equal(newScreen.identity, canonical.identity);
  assert.deepEqual(await verifyUserMediaIdentity(v3Room, newScreen.identity, newScreen.attributes),
    { participantId: "member", scope: "s", epoch: 1 });
  h.rooms.set(v3Room, [oldScreen, microphone]);
  h.setDesired({ tenantId: "tenant", authority: { revision: 3, roomActive: true, publisherParticipantIds: [],
    mediaIncarnation: incarnation, screenAdministratorAssignments: { member: newAssignment } } });
  await h.reconciler.runOnce();
  assert.deepEqual(h.updates.map(change => change.identity), [oldScreen.identity]);
  assert.deepEqual(oldScreen.tracks.map(track => track.source), []);
  // LiveKit keeps one connection per address. The fresh credential replaces the old peer.
  h.rooms.set(v3Room, [newScreen, microphone]);
  await h.reconciler.runOnce();
  assert.equal(h.updates.length, 1);
  assert.deepEqual(newScreen.tracks.map(track => track.source), [TrackSource.SCREEN_SHARE, TrackSource.SCREEN_SHARE_AUDIO]);
  assert.deepEqual(microphone.tracks.map(track => track.source), [TrackSource.MICROPHONE]);
  assert.deepEqual(h.removals, []);
});

test("public removal evicts only its participant and never sends a competing source update", async () => {
  const h = harness(), others = await peer("current", "m");
  h.rooms.set(mediaRoom, [await peer("removed", "m"), await peer("removed", "s"), await peer("removed", "ms"), others]);
  h.setDesired({ tenantId: "tenant", authority: { revision: 4, roomActive: true, publisherParticipantIds: ["current"], removedParticipantIds: ["removed"] } });
  await h.reconciler.runOnce();
  assert.equal(h.removals.length, 3); assert.equal(h.updates.length, 0);
  assert.deepEqual(h.rooms.get(mediaRoom)!.map(peer => peer.identity), [others.identity]);
  assert.equal(h.status().enforcementVersion, 6); assert.equal(h.status().state, "observed");
});

test("failed removal, new-SID presence and lost successful removal ACK cannot falsely acknowledge eviction", async () => {
  const h = harness(), target = await peer("removed", "m"); h.rooms.set(mediaRoom, [target]);
  h.setDesired({ tenantId: "tenant", authority: { revision: 4, roomActive: true, publisherParticipantIds: [], removedParticipantIds: ["removed"] } });
  h.failRemoval(true); await h.reconciler.runOnce(); assert.equal(h.status().state, "pending");
  h.failRemoval(false); h.keepRemovedPeer(true); h.beforeRemove(() => { target.sid = "new-rejoin-sid"; });
  await h.reconciler.runOnce(); assert.equal(h.status().state, "pending", "any still-present removed identity blocks observation, including microphone-only replacements");
  h.beforeRemove(undefined); h.keepRemovedPeer(false); h.loseRemovalAck();
  await h.reconciler.runOnce(); assert.equal(h.rooms.get(mediaRoom)!.length, 0); assert.equal(h.status().state, "pending");
  const writes = h.removals.length; await h.reconciler.runOnce(); assert.equal(h.removals.length, writes); assert.equal(h.status().state, "observed");
});

test("room re-enable racing an already sent removal is an availability event, not a success for the new desired state", async () => {
  const h = harness(), target = await peer("current", "m"); h.rooms.set(mediaRoom, [target]);
  h.setDesired({ tenantId: "tenant", authority: { revision: 3, roomActive: false, publisherParticipantIds: [], observationVersion: "disabled-row" } });
  h.beforeRemove(() => h.setDesired({ tenantId: "tenant", authority: { revision: 3, roomActive: true, publisherParticipantIds: ["current"], observationVersion: "enabled-row" } }));
  await h.reconciler.runOnce(); assert.equal(h.removals.length, 1); assert.equal(h.status().state, "pending");
  h.beforeRemove(undefined); h.rooms.set(mediaRoom, [await peer("current", "m")]);
  await h.reconciler.runOnce(); assert.equal(h.removals.length, 1); assert.equal(h.status().state, "observed");
});

test("room observation tokens and removal digests prevent cache success carrying across different room records", async () => {
  const h = harness(); h.rooms.set(mediaRoom, [await peer("current", "m")]);
  const authority = { revision: 3, roomActive: true, publisherParticipantIds: ["current"], removedParticipantIds: [], observationVersion: "old-row" };
  h.setDesired({ tenantId: "tenant", authority }); await h.reconciler.runOnce(); assert.equal(h.status().state, "observed");
  h.setDesired({ tenantId: "tenant", authority: { ...authority, observationVersion: "new-row" } });
  assert.equal(h.status().state, "pending"); await h.reconciler.runOnce(); assert.equal(h.status().state, "observed");
  h.setDesired({ tenantId: "tenant", authority: { ...authority, observationVersion: "new-row", removedParticipantIds: ["current"] } });
  assert.equal(h.status().state, "pending");
});

for (const removing of [true, false]) test(`unrelated room autosave cannot prevent ${removing ? "terminal eviction" : "screen lowering"}, but invalidates its observation`, async () => {
  const h = harness(); h.rooms.set(mediaRoom, [await peer("target", removing ? "m" : "ms")]);
  const authority = { revision: 4, roomActive: true, publisherParticipantIds: ["current"],
    removedParticipantIds: removing ? ["target"] : [], observationVersion: "before-pose-autosave" };
  h.setDesired({ tenantId: "tenant", authority });
  h.afterDecisionRead(() => h.setDesired({ tenantId: "tenant", authority: { ...authority, observationVersion: "after-pose-autosave" } }));
  await h.reconciler.runOnce();
  assert.equal(h.removals.length, removing ? 1 : 0); assert.equal(h.updates.length, removing ? 0 : 1);
  assert.equal(h.status().state, "pending", "a cache-only token change cannot be acknowledged across a native observation");
  await h.reconciler.runOnce(); assert.equal(h.status().state, "observed");
});

for (const removing of [true, false]) test(`fresh semantic authority skips an obsolete ${removing ? "removal" : "lowering"} before its native RPC`, async () => {
  const h = harness(); h.rooms.set(mediaRoom, [await peer("target", removing ? "m" : "ms")]);
  h.setDesired({ tenantId: "tenant", authority: { revision: 4, roomActive: !removing, publisherParticipantIds: ["current"], observationVersion: "old-row" } });
  h.afterDecisionRead(() => h.setDesired({ tenantId: "tenant", authority: { revision: 5, roomActive: true, publisherParticipantIds: ["target"], observationVersion: "current-row" } }));
  await h.reconciler.runOnce();
  assert.equal(h.removals.length, 0); assert.equal(h.updates.length, 0); assert.equal(h.status().state, "pending");
  await h.reconciler.runOnce();
  assert.equal(h.removals.length, 0); assert.equal(h.updates.length, 0); assert.equal(h.status().state, "observed");
});

test("terminal eviction uses the existing fair per-peer budget", async () => {
  const h = harness({ maxPeers: 1 }); h.rooms.set(mediaRoom, [await peer("removed", "m"), await peer("removed", "s"), await peer("removed", "ms")]);
  h.setDesired({ tenantId: "tenant", authority: { revision: 4, roomActive: true, publisherParticipantIds: [], removedParticipantIds: ["removed"] } });
  for (let count = 1; count <= 3; count++) {
    await h.reconciler.runOnce(); assert.equal(h.removals.length, count);
    assert.equal(h.status().state, count === 3 ? "observed" : "pending");
  }
});

test("screen reconciliation lowers only unauthorized verified source classes and observes native post-state", async () => {
  const h = harness(), ms = await peer("former", "ms"), s = await peer("former", "s"), mic = await peer("former", "m"), current = await peer("current", "ms");
  h.rooms.set(mediaRoom, [ms, s, mic, current, new ParticipantInfo({ identity: "remote-browser:executor:instance:1" })]);
  const microphoneSid = ms.tracks[0].sid;
  await h.reconciler.runOnce();
  assert.equal(h.updates.length, 2);
  assert.deepEqual(h.updates.map(update => update.permission), [screenSourceLowering("ms"), screenSourceLowering("s")]);
  assert.deepEqual(ms.tracks.map(track => track.sid), [microphoneSid]);
  assert.equal(s.tracks.length, 0); assert.equal(mic.tracks.length, 1); assert.equal(current.tracks.length, 3);
  assert.equal(h.status().state, "observed");
  assert.equal(h.status({ namespace: "b".repeat(32), codec: 2 }).state, "pending", "a namespace mismatch cannot reuse a past observation");
  assert.equal(h.status({ namespace, codec: 3 }).state, "pending", "a raised codec cannot reuse a past observation");
  await h.reconciler.runOnce(); assert.equal(h.updates.length, 2, "an already retired source needs no duplicate write");
  h.advance(5001); assert.equal(h.status().state, "pending", "old observations expire");
});

test("missing native room is observed only after an independent scan and a stable authority read", async () => {
  const h = harness(); assert.equal(h.status().state, "pending");
  await h.reconciler.runOnce(); assert.deepEqual(h.status(), { enforcementVersion: 6, state: "observed", desiredVersion: { authorityRevision: 3, roomActive: true }, observedAtMs: 1000, nativeRoom: "absent" });
  h.setDesired({ tenantId: "tenant", authority: { revision: 4, roomActive: true, publisherParticipantIds: [] } });
  assert.equal(h.status().state, "pending");
});

test("frequent readers cannot starve an absent-room observation, and idle interests do not poll forever", async () => {
  const h = harness({ maxRooms: 1 });
  const desired: MediaScreenAuthority = { tenantId: "tenant", authority: { revision: 3, roomActive: true, publisherParticipantIds: ["current"] } };
  h.status(); h.reconciler.status("cold", desired, { namespace, codec: 2, retired: [] }); h.status();
  await h.reconciler.runOnce(); assert.equal(h.status().state, "observed", "the repeated request did not move the hot room behind the cold room");
  await h.reconciler.runOnce();
  const lists = h.listCount();
  await h.reconciler.runOnce(); assert.equal(h.listCount(), lists + 1, "only native discovery remains, without repeated per-room absence RPCs");
});

test("an interest requested during the native absence observation survives exactly one further scan", async () => {
  const desired: MediaScreenAuthority = { tenantId: "tenant", authority: { revision: 3, roomActive: true, publisherParticipantIds: ["current"] } };
  let reads = 0;
  const h = harness({ authority: async () => { if (++reads === 1) h.status(); return desired; } });
  h.status(); await h.reconciler.runOnce(); assert.equal(h.status().state, "observed");
  const afterFirst = h.listCount();
  await h.reconciler.runOnce(); assert.equal(h.listCount(), afterFirst + 2);
  await h.reconciler.runOnce(); assert.equal(h.listCount(), afterFirst + 3);
});

test("floor-one, foreign namespaces and invalid bindings never cause native permission writes", async () => {
  const inactive = harness(); inactive.disable(); await inactive.reconciler.runOnce(); assert.equal(inactive.listCount(), 0);
  const h = harness(), foreign = roomMediaGrantName(roomId, prefix, "b".repeat(32));
  h.rooms.set(foreign, [await peer("foreign", "ms", foreign)]);
  h.rooms.set(`vrata-${roomId}`, [await peer("legacy", "ms")]);
  const forged = await peer("former", "ms"); forged.attributes = {};
  h.rooms.set(mediaRoom, [forged]); await h.reconciler.runOnce();
  assert.equal(h.updates.length, 0); assert.equal(h.removals.length, 0); assert.equal(h.status().state, "pending");
});

for (const state of ["deleted", "disabled", "ended"] as const) test(`${state} disconnects verified user media while it is absent or inactive`, async () => {
  const h = harness(), ms = await peer("current", "ms"), s = await peer("current", "s");
  h.rooms.set(mediaRoom, [ms, s]);
  h.setDesired(state === "deleted" ? { tenantId: null, authority: null }
    : { tenantId: "tenant", authority: { revision: state === "ended" ? 4 : 3, roomActive: false, publisherParticipantIds: [] } });
  await h.reconciler.runOnce();
  assert.equal(h.removals.length, 2); assert.equal(h.updates.length, 0); assert.equal(h.rooms.get(mediaRoom)!.length, 0);
  assert.equal(h.status().state, "observed");
});

test("partial writes, lost acknowledgements and remaining native tracks remain pending until independently observed", async () => {
  const h = harness(), ms = await peer("former", "ms"); h.rooms.set(mediaRoom, [ms]);
  h.failWrite(true); await h.reconciler.runOnce(); assert.equal(h.status().state, "pending");
  h.failWrite(false); h.preserveTracks(true); await h.reconciler.runOnce(); assert.equal(h.status().state, "pending");
  h.preserveTracks(false); await h.reconciler.runOnce(); assert.equal(h.status().state, "observed");
  h.failListing(true); await h.reconciler.runOnce(); assert.equal(h.status().state, "unavailable");
  h.failListing(false); await h.reconciler.runOnce(); assert.equal(h.status().state, "observed");
});

test("a concurrent authority change or same-identity replacement cannot be acknowledged as an applied new revision", async () => {
  const h = harness(), ms = await peer("former", "ms"); h.rooms.set(mediaRoom, [ms]);
  h.beforeUpdate(() => {
    ms.sid = "replacement-sid";
    h.setDesired({ tenantId: "tenant", authority: { revision: 4, roomActive: true, publisherParticipantIds: ["former"] } });
  });
  await h.reconciler.runOnce();
  assert.equal(h.status().state, "pending"); assert.deepEqual(h.updates[0].permission, screenSourceLowering("ms"));
  assert.deepEqual(ms.permission!.canPublishSources, [TrackSource.MICROPHONE], "stale lowering may restrict a new same-class grant, never widen its credential");
  h.beforeUpdate(undefined); await h.reconciler.runOnce(); assert.equal(h.status().state, "observed");
});

test("new broad peers arriving during a pass are caught by the full native post-read", async () => {
  const h = harness(), first = await peer("former", "ms"), late = await peer("late", "ms"); h.rooms.set(mediaRoom, [first]);
  h.beforeUpdate(() => { if (!h.rooms.get(mediaRoom)!.includes(late)) h.rooms.get(mediaRoom)!.push(late); });
  await h.reconciler.runOnce(); assert.equal(h.status().state, "pending");
  await h.reconciler.runOnce(); assert.equal(h.status().state, "observed");
});

test("fair peer budgets continue past failures and never acknowledge an incomplete room", async () => {
  const h = harness({ maxPeers: 1 }); h.rooms.set(mediaRoom, [await peer("first", "ms"), await peer("second", "s")]);
  await h.reconciler.runOnce(); assert.equal(h.updates.length, 1); assert.equal(h.status().state, "pending");
  await h.reconciler.runOnce(); assert.equal(h.updates.length, 2); assert.equal(h.status().state, "pending");
});

test("same-revision lifecycle and authorized-ID changes invalidate a native observation", async () => {
  const h = harness(), ms = await peer("former", "ms"); h.rooms.set(mediaRoom, [ms]);
  await h.reconciler.runOnce(); assert.equal(h.status().state, "observed");
  h.setDesired({ tenantId: "tenant", authority: { revision: 3, roomActive: false, publisherParticipantIds: [] } });
  assert.equal(h.status().state, "pending"); await h.reconciler.runOnce(); assert.equal(h.status().state, "observed");
  h.setDesired({ tenantId: "tenant", authority: { revision: 3, roomActive: true, publisherParticipantIds: ["former"] } });
  assert.equal(h.status().state, "pending");
});

test("fair room limits and exhausted time budgets preserve pending state without starving the next room", async () => {
  const h = harness({ maxRooms: 1, passBudgetMs: 10 });
  const secondRoom = roomMediaGrantName("second-room", prefix, namespace);
  h.rooms.set(mediaRoom, [await peer("first", "ms")]); h.rooms.set(secondRoom, [await peer("second", "s", secondRoom)]);
  h.beforeUpdate(() => { h.advance(11); });
  await h.reconciler.runOnce(); assert.equal(h.status().state, "pending"); assert.equal(h.updates.length, 1);
  h.beforeUpdate(undefined); await h.reconciler.runOnce(); assert.equal(h.updates.length, 2);
  assert.equal(h.updates[1].room, secondRoom);
});

test("authority errors fail closed without any native permission write", async () => {
  const h = harness({ authority: async () => { throw new Error("private-database-error"); } });
  h.rooms.set(mediaRoom, [await peer("former", "ms")]); await h.reconciler.runOnce();
  assert.equal(h.updates.length, 0); assert.equal(h.status().state, "pending");
});

test("diagnostic callback exceptions cannot interrupt lowering or its native post-observation", async () => {
  const h = harness({ event: () => { throw new Error("private-observer-error"); } });
  h.rooms.set(mediaRoom, [await peer("former", "ms")]); await h.reconciler.runOnce();
  assert.equal(h.updates.length, 1); assert.equal(h.status().state, "observed");
});

test("single-flight and shutdown prevent a late response from scheduling writes or restoring an observation", async () => {
  const h = harness(), ms = await peer("former", "ms"); h.rooms.set(mediaRoom, [ms]);
  let release!: () => void, entered!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; }), ready = new Promise<void>(resolve => { entered = resolve; });
  h.beforeUpdate(async () => { entered(); await gate; });
  const first = h.reconciler.runOnce(); assert.equal(h.reconciler.runOnce(), first); await ready;
  h.reconciler.stop(); release(); await first;
  assert.equal(h.updates.length, 1, "an already sent RPC cannot be cancelled retroactively");
  assert.equal(h.status().state, "pending");
  await h.reconciler.runOnce(); assert.equal(h.updates.length, 1);
});

test("stop/start during an in-flight pass leaves exactly one scheduler chain", async t => {
  const timers = new Map<ReturnType<typeof setTimeout>, () => void>();
  t.mock.method(globalThis, "setTimeout", ((callback: () => void) => {
    const timer = { unref() {} } as ReturnType<typeof setTimeout>;
    timers.set(timer, callback); return timer;
  }) as typeof setTimeout);
  t.mock.method(globalThis, "clearTimeout", (timer: Parameters<typeof clearTimeout>[0]) => { timers.delete(timer as ReturnType<typeof setTimeout>); });
  let release!: () => void;
  const gate = new Promise<void>(done => { release = done; });
  const h = harness({ context: async () => { await gate; return null; } });
  h.reconciler.start(); const first = h.reconciler.runOnce();
  h.reconciler.stop(); h.reconciler.start(); release(); await first;
  assert.equal(timers.size, 1);
  const [timer, callback] = timers.entries().next().value!;
  timers.delete(timer); callback(); await h.reconciler.runOnce();
  assert.equal(timers.size, 1);
  h.reconciler.stop(); assert.equal(timers.size, 0);
});

test("codec 3 evicts the pre-recovery lineage of a participant and keeps the recovered connection", async () => {
  const h = harness({}, 3), old = await peer("host", "ms", v3Room, 1), recovered = await peer("host", "ms", v3Room, 2), other = await peer("member", "m", v3Room, 1);
  h.rooms.set(v3Room, [old, recovered, other]);
  h.setDesired({ tenantId: "tenant", authority: { revision: 6, roomActive: true, publisherParticipantIds: ["host"], mediaIncarnation: incarnation,
    participants: { host: { epoch: 2, active: true }, member: { epoch: 1, active: true } } } });
  await h.reconciler.runOnce();
  assert.deepEqual(h.removals, [{ room: v3Room, identity: old.identity }]);
  assert.deepEqual(h.rooms.get(v3Room)!.map(value => value.identity).sort(), [recovered.identity, other.identity].sort());
  assert.equal(h.updates.length, 0); assert.equal(h.status().state, "observed");
  // A cached JWT of the old lineage rejoins: the next pass removes it again, never the recovered address.
  h.rooms.get(v3Room)!.push(await peer("host", "ms", v3Room, 1));
  await h.reconciler.runOnce();
  assert.deepEqual(h.removals.map(value => value.identity), [old.identity, old.identity]);
});

test("revoked and absent identities are evicted even without a public removal or codec-3 epoch", async () => {
  const h = harness(), revoked = await peer("revoked", "m"), absent = await peer("absent", "s"), current = await peer("current", "m");
  h.rooms.set(mediaRoom, [revoked, absent, current]);
  h.setDesired({ tenantId: "tenant", authority: { revision: 5, roomActive: true, publisherParticipantIds: [], removedParticipantIds: [],
    participants: { revoked: { epoch: 2, active: false }, current: { epoch: 1, active: true } } } });
  await h.reconciler.runOnce();
  assert.deepEqual(h.removals.map(value => value.identity).sort(), [revoked.identity, absent.identity].sort());
  assert.equal(h.updates.length, 0); assert.equal(h.status().state, "observed");
});

test("a lineage read without the selected participants fails closed as pending", async () => {
  const desired: MediaScreenAuthority = { tenantId: "tenant", authority: { revision: 3, roomActive: true, publisherParticipantIds: [] } };
  const h = harness({ authority: async () => desired });
  h.rooms.set(mediaRoom, [await peer("removed", "m")]);
  await h.reconciler.runOnce();
  assert.equal(h.removals.length, 0); assert.equal(h.status().state, "pending");
});

test("a recovery between the decision read and the RPC skips the obsolete eviction", async () => {
  const h = harness({}, 3), target = await peer("host", "m", v3Room, 1);
  h.rooms.set(v3Room, [target]);
  const authority = { revision: 6, roomActive: true, publisherParticipantIds: [], mediaIncarnation: incarnation };
  h.setDesired({ tenantId: "tenant", authority: { ...authority, participants: { host: { epoch: 2, active: true } } } });
  h.afterDecisionRead(() => h.setDesired({ tenantId: "tenant", authority: { ...authority, revision: 7, participants: { host: { epoch: 3, active: true } } } }));
  await h.reconciler.runOnce();
  assert.equal(h.removals.length, 0); assert.equal(h.status().state, "pending");
  await h.reconciler.runOnce(); assert.equal(h.removals.length, 1); assert.equal(h.status().state, "observed");
});

test("after the codec-3 boundary every codec-2 room is retired and blocks the room's observation until it is empty", async () => {
  const h = harness({ maxRooms: 1 }, 3);
  h.rooms.set(mediaRoom, [await peer("current", "m"), await peer("current", "ms"), new ParticipantInfo({ identity: "remote-browser:executor:instance:1" })]);
  h.rooms.set(v3Room, [await peer("current", "ms", v3Room, 1)]);
  h.setDesired({ tenantId: "tenant", authority: { revision: 3, roomActive: true, publisherParticipantIds: ["current"], mediaIncarnation: incarnation } });
  // Rooms are visited in name order; the codec-3 room first, while the codec-2 sibling still has users.
  assert.ok(v3Room.localeCompare(mediaRoom) > 0);
  await h.reconciler.runOnce(); assert.equal(h.removals.length, 3, "both codec-2 grants and the executor of the retired room");
  assert.equal(h.status().state, "pending", "a retired generation is swept, not observed");
  await h.reconciler.runOnce(); assert.equal(h.status().state, "observed");
  assert.deepEqual(h.removals.map(value => value.room), [mediaRoom, mediaRoom, mediaRoom]);
  assert.ok(h.removals.some(value => value.identity === "remote-browser:executor:instance:1"));
  assert.equal(h.rooms.get(v3Room)!.length, 1);
});

test("a recreated room retires connections of the previous incarnation without touching the current one", async () => {
  const h = harness({}, 3), previous = roomMediaGrantName(roomId, prefix, namespace, recreated);
  const stale = await peer("current", "ms", previous, 1), current = await peer("current", "ms", v3Room, 1);
  h.rooms.set(previous, [stale]); h.rooms.set(v3Room, [current]);
  h.setDesired({ tenantId: "tenant", authority: { revision: 0, roomActive: true, publisherParticipantIds: ["current"], mediaIncarnation: incarnation } });
  await h.reconciler.runOnce();
  assert.deepEqual(h.removals, [{ room: previous, identity: stale.identity }]);
  await h.reconciler.runOnce(); assert.equal(h.status().state, "observed");
  // Deleted entirely: both generations are retired.
  h.setDesired({ tenantId: null, authority: null }); await h.reconciler.runOnce();
  assert.deepEqual(h.removals.map(value => value.identity), [stale.identity, current.identity]);
});

test("a binding of the other codec in a room name is unverified and never written", async () => {
  const h = harness({}, 3), forged = await peer("current", "ms", v3Room);
  h.rooms.set(v3Room, [forged]);
  h.setDesired({ tenantId: "tenant", authority: { revision: 3, roomActive: false, publisherParticipantIds: [], mediaIncarnation: incarnation } });
  await h.reconciler.runOnce();
  assert.equal(h.removals.length, 0); assert.equal(h.updates.length, 0); assert.equal(h.status().state, "pending");
});

test("a retired generation created during the pass is found by the post-read and blocks the observation", async () => {
  const h = harness({}, 3);
  h.rooms.set(v3Room, [await peer("current", "m", v3Room, 1)]);
  h.setDesired({ tenantId: "tenant", authority: { revision: 3, roomActive: true, publisherParticipantIds: [], mediaIncarnation: incarnation } });
  let lists = 0;
  h.onList(async room => { if (room === v3Room && ++lists === 2) h.rooms.set(mediaRoom, [await peer("current", "m")]); });
  await h.reconciler.runOnce();
  assert.equal(h.status().state, "pending", "the codec-2 connection existed before the claimed observation time");
  h.onList(undefined);
  await h.reconciler.runOnce(); assert.deepEqual(h.removals.map(value => value.room), [mediaRoom]);
  await h.reconciler.runOnce(); assert.equal(h.status().state, "observed");
});

test("a retired generation with a user beyond the selected portion invalidates the current observation", async () => {
  const h = harness({ maxRooms: 1, maxPeers: 1 }, 3);
  h.rooms.set(v3Room, [await peer("current", "m", v3Room, 1)]);
  h.setDesired({ tenantId: "tenant", authority: { revision: 3, roomActive: true, publisherParticipantIds: [], mediaIncarnation: incarnation } });
  await h.reconciler.runOnce(); assert.equal(h.status().state, "observed");
  // The executor sorts first and fills the one-peer portion; the user is outside it.
  h.rooms.set(mediaRoom, [new ParticipantInfo({ identity: "remote-browser:executor:instance:1" }), await peer("current", "ms")]);
  await h.reconciler.runOnce();
  assert.deepEqual(h.removals.map(value => value.identity), ["remote-browser:executor:instance:1"], "only the selected portion is swept this pass");
  assert.equal(h.status().state, "pending");
});

test("a participant ID spelled __proto__ is an ordinary lineage key", async () => {
  const h = harness({}, 3), target = await peer("__proto__", "m", v3Room, 2);
  h.rooms.set(v3Room, [target]);
  h.setDesired({ tenantId: "tenant", authority: { revision: 3, roomActive: true, publisherParticipantIds: [], mediaIncarnation: incarnation,
    participants: Object.fromEntries([["__proto__", { epoch: 2, active: true }]]) } });
  await h.reconciler.runOnce();
  assert.equal(h.removals.length, 0); assert.equal(h.status().state, "observed");
});

test("a portal-managed epoch room is reconciled against its platform room, not an unknown room id", async () => {
  const accessEpoch = "6f1c2d3e-4b5a-4c6d-8e7f-9a0b1c2d3e4f", epochRoom = `${mediaRoom}:${accessEpoch}`;
  const asked: string[] = [];
  const desired: MediaScreenAuthority = { tenantId: "tenant", accessEpoch,
    authority: { revision: 4, roomActive: true, publisherParticipantIds: ["current"], removedParticipantIds: ["removed"] } };
  const h = harness({ authority: async (id: string, participantIds?: readonly string[]) => { asked.push(id); return withLineage(desired, participantIds); } });
  const kept = await peer("current", "m", epochRoom);
  h.rooms.set(epochRoom, [await peer("removed", "m", epochRoom), kept]);
  await h.reconciler.runOnce();
  assert(asked.length > 0 && asked.every(id => id === roomId), JSON.stringify(asked));
  assert.deepEqual(h.removals.map(removal => removal.room), [epochRoom]);
  assert.deepEqual(h.rooms.get(epochRoom)!.map(value => value.identity), [kept.identity]);
});

test("a portal-managed room's previous access epoch is a retired generation; the current epoch is kept", async () => {
  const previous = "6f1c2d3e-4b5a-4c6d-8e7f-9a0b1c2d3e4f", current = "7a1c2d3e-4b5a-4c6d-8e7f-9a0b1c2d3e4f";
  const h = harness({}, 3), oldRoom = `${v3Room}:${previous}`, currentRoom = `${v3Room}:${current}`;
  const stale = await peer("current", "m", oldRoom, 1), kept = await peer("current", "m", currentRoom, 1);
  h.rooms.set(oldRoom, [stale]); h.rooms.set(currentRoom, [kept]);
  h.setDesired({ tenantId: "tenant", accessEpoch: current,
    authority: { revision: 3, roomActive: true, publisherParticipantIds: [], mediaIncarnation: incarnation } });
  await h.reconciler.runOnce();
  assert.deepEqual(h.removals, [{ room: oldRoom, identity: stale.identity }]);
  await h.reconciler.runOnce(); assert.equal(h.status().state, "observed");
  assert.deepEqual(h.rooms.get(currentRoom)!.map(value => value.identity), [kept.identity]);
});

for (const state of ["deleted", "ended", "retired"] as const) test(`a remote-browser executor in a ${state} room is retired`, async () => {
  const h = harness({}, state === "retired" ? 3 : 2), executor = new ParticipantInfo({ identity: "remote-browser:object-1:instance:1" });
  h.rooms.set(mediaRoom, [executor]);
  h.setDesired(state === "deleted" ? { tenantId: null, authority: null }
    : { tenantId: "tenant", authority: { revision: 4, roomActive: state !== "ended", roomEnded: state === "ended", publisherParticipantIds: [],
      mediaIncarnation: incarnation } });
  await h.reconciler.runOnce();
  assert.deepEqual(h.removals, [{ room: mediaRoom, identity: executor.identity }]);
  if (state !== "retired") { await h.reconciler.runOnce(); assert.equal(h.status().state, "observed"); }
});

test("a disabled room and a current active room keep their executor", async () => {
  const h = harness(), executor = new ParticipantInfo({ identity: "remote-browser:object-1:instance:1" });
  h.rooms.set(mediaRoom, [executor, await peer("member", "m")]);
  h.setDesired({ tenantId: "tenant", authority: { revision: 4, roomActive: false, roomEnded: false, publisherParticipantIds: [] } });
  await h.reconciler.runOnce();
  assert.deepEqual(h.removals.map(value => value.identity), [(await peer("member", "m")).identity], "users leave a disabled room; its executor stays");
  h.setDesired({ tenantId: "tenant", authority: { revision: 5, roomActive: true, roomEnded: false, publisherParticipantIds: [] } });
  await h.reconciler.runOnce(); await h.reconciler.runOnce();
  assert.equal(h.removals.length, 1); assert.equal(h.status().state, "observed");
});

test("an ended room is not observed while its executor survives a failed removal", async () => {
  const h = harness(), executor = new ParticipantInfo({ identity: "remote-browser:object-1:instance:1" });
  h.rooms.set(mediaRoom, [executor]);
  h.setDesired({ tenantId: "tenant", authority: { revision: 4, roomActive: false, roomEnded: true, publisherParticipantIds: [] } });
  h.failRemoval(true); await h.reconciler.runOnce(); assert.equal(h.status().state, "pending");
  h.failRemoval(false); await h.reconciler.runOnce(); await h.reconciler.runOnce();
  assert.equal(h.removals.length, 1); assert.equal(h.status().state, "observed");
});

test("the shared legacy executor address is retired even in a current active room", async () => {
  const h = harness(), legacy = new ParticipantInfo({ identity: "remote-browser:object-1" }), instance = new ParticipantInfo({ identity: "remote-browser:object-1:instance:2" });
  h.rooms.set(mediaRoom, [legacy, instance, await peer("current", "ms")]);
  await h.reconciler.runOnce();
  assert.deepEqual(h.removals.map(value => value.identity), [legacy.identity]);
  assert.equal(h.status().state, "observed");
  // A legacy connection that outlives its removal is never acknowledged.
  h.rooms.set(mediaRoom, [legacy, instance]); h.keepRemovedPeer(true);
  await h.reconciler.runOnce(); assert.equal(h.status().state, "pending");
});

/** Executor authority answers queued per call; the last one repeats. */
function executorAnswers(...answers: Array<{ reason: string } | null>) {
  const asked: Array<{ roomId: string; objectId: string; instanceId: string }> = [];
  return { asked, executorAuthority: async (roomId: string, executor: { objectId: string; instanceId: string }) => {
    asked.push({ roomId, ...executor });
    const answer = answers.length > 1 ? answers.shift()! : answers[0]!;
    return answer && { reason: answer.reason };
  } };
}

for (const reason of ["superseded", "stopped", "object_missing", "room_missing"]) test(`an executor instance room-state reports ${reason} is retired`, async () => {
  const answers = executorAnswers({ reason }), h = harness({ executorAuthority: answers.executorAuthority });
  const executor = new ParticipantInfo({ identity: "remote-browser:object-1:instance:3" });
  h.rooms.set(mediaRoom, [executor]);
  await h.reconciler.runOnce();
  assert.deepEqual(answers.asked.slice(0, 2), [{ roomId, objectId: "object-1", instanceId: executor.identity }, { roomId, objectId: "object-1", instanceId: executor.identity }],
    "a fresh answer is read again immediately before the removal");
  assert.deepEqual(h.removals, [{ room: mediaRoom, identity: executor.identity }]);
  await h.reconciler.runOnce(); assert.equal(h.status().state, "observed");
});

test("an executor revived between the decision and the RPC is kept", async () => {
  const answers = executorAnswers({ reason: "stopped" }, { reason: "authorized" }), h = harness({ executorAuthority: answers.executorAuthority });
  h.rooms.set(mediaRoom, [new ParticipantInfo({ identity: "remote-browser:object-1:instance:3" })]);
  await h.reconciler.runOnce();
  assert.equal(h.removals.length, 0);
  assert.equal(h.status().state, "pending", "the first answer was not a keep, so the room is not acknowledged");
  await h.reconciler.runOnce(); assert.equal(h.status().state, "observed");
});

for (const reason of ["inactive", "failed"]) test(`the current executor instance is kept while ${reason}`, async () => {
  const h = harness({ executorAuthority: executorAnswers({ reason }).executorAuthority });
  h.rooms.set(mediaRoom, [new ParticipantInfo({ identity: "remote-browser:object-1:instance:3" })]);
  await h.reconciler.runOnce();
  assert.equal(h.removals.length, 0); assert.equal(h.status().state, "observed");
});

for (const answer of [null, { reason: "mismatch" }, { reason: "future_reason" }])
  test(`an executor instance with ${answer?.reason ?? "no"} room-state answer stays and keeps the room pending`, async () => {
    const h = harness({ executorAuthority: executorAnswers(answer).executorAuthority });
    h.rooms.set(mediaRoom, [new ParticipantInfo({ identity: "remote-browser:object-1:instance:3" })]);
    await h.reconciler.runOnce(); await h.reconciler.runOnce();
    assert.equal(h.removals.length, 0); assert.equal(h.status().state, "pending");
  });

test("an authorized executor is kept, and one that joins during the pass is not acknowledged unasked", async () => {
  const answers = executorAnswers({ reason: "authorized" }), h = harness({ executorAuthority: answers.executorAuthority });
  const current = new ParticipantInfo({ identity: "remote-browser:object-1:instance:3" });
  h.rooms.set(mediaRoom, [current]);
  let reads = 0;
  // The second participant read of the room is the post-read: a new instance appears just before it.
  h.onList(room => { if (room === mediaRoom && ++reads === 2) h.rooms.get(room)!.push(new ParticipantInfo({ identity: "remote-browser:object-1:instance:4" })); });
  await h.reconciler.runOnce();
  assert.equal(h.removals.length, 0); assert.equal(h.status().state, "pending");
  await h.reconciler.runOnce(); assert.equal(h.status().state, "observed");
  assert.equal(h.removals.length, 0);
});

test("a kept executor that stops before the post-read is not acknowledged", async () => {
  const h = harness({ executorAuthority: executorAnswers({ reason: "failed" }, { reason: "stopped" }).executorAuthority });
  h.rooms.set(mediaRoom, [new ParticipantInfo({ identity: "remote-browser:object-1:instance:3" })]);
  await h.reconciler.runOnce();
  assert.equal(h.removals.length, 0); assert.equal(h.status().state, "pending");
  await h.reconciler.runOnce(); assert.equal(h.removals.length, 1);
  await h.reconciler.runOnce(); assert.equal(h.status().state, "observed");
});

test("an executor instance that outlives a confirmed removal is not acknowledged", async () => {
  const h = harness({ executorAuthority: executorAnswers({ reason: "superseded" }).executorAuthority });
  h.rooms.set(mediaRoom, [new ParticipantInfo({ identity: "remote-browser:object-1:instance:3" })]);
  h.keepRemovedPeer(true);
  await h.reconciler.runOnce(); await h.reconciler.runOnce();
  assert.equal(h.removals.length, 2); assert.equal(h.status().state, "pending");
});

test("a retired namespace loses every native room, both codecs and managed epochs included; foreign names stay", async () => {
  const h = harness(), next = "d".repeat(32), foreign = "c".repeat(32), epoch = "0f1e2d3c-4b5a-4968-8776-655443322110";
  const current = roomMediaGrantName(roomId, prefix, next), oldManaged = managedMediaRoomName("managed", epoch, prefix, namespace);
  const oldV3 = roomMediaGrantName("other", prefix, namespace, incarnation), foreignRoom = roomMediaGrantName(roomId, prefix, foreign);
  h.rooms.set(mediaRoom, [await peer("current", "ms"), new ParticipantInfo({ identity: "remote-browser:object:instance:1" }),
    new ParticipantInfo({ identity: "unverified-intruder" })]);
  h.rooms.set(oldV3, [await peer("other", "m", oldV3, 1)]);
  h.rooms.set(oldManaged, [await peer("guest", "m", oldManaged)]);
  h.rooms.set(foreignRoom, [await peer("theirs", "ms", foreignRoom)]);
  h.rooms.set(current, [await peer("current", "ms", current)]);
  h.rotate(next, "retire");
  await h.reconciler.runOnce();
  assert.deepEqual([...h.deletions].sort(), [mediaRoom, oldManaged, oldV3].sort());
  assert.equal(h.events.filter(event => event === "retired").length, 3);
  assert.equal(h.removals.length, 0, "a retired namespace is deleted whole, not swept participant by participant");
  assert.equal(h.rooms.get(foreignRoom)!.length, 1, "another deployment's namespace is never touched");
  assert.equal(h.status().state, "observed");
  assert.equal(h.status({ namespace, codec: 2 }).state, "pending", "the previous namespace cannot reuse the observation");
});

test("a disowned namespace becomes foreign: its rooms are left to the deployment that still uses it", async () => {
  const h = harness(), next = "d".repeat(32);
  h.rooms.set(mediaRoom, [await peer("theirs", "ms")]);
  h.rotate(next, "disown");
  h.status(); await h.reconciler.runOnce();
  assert.deepEqual(h.deletions, []); assert.equal(h.removals.length, 0);
  assert.equal(h.rooms.get(mediaRoom)!.length, 1);
  assert.equal(h.status().state, "observed");
  assert.equal(h.status().nativeRoom, "absent", "the room of the current namespace is absent");
});

test("a retired-namespace room of the same room ID keeps the current room pending until it is deleted", async () => {
  const h = harness(), next = "d".repeat(32), current = roomMediaGrantName(roomId, prefix, next);
  h.rooms.set(mediaRoom, [new ParticipantInfo({ identity: "remote-browser:malformed:identity" })]);
  h.rooms.set(current, [await peer("current", "m", current)]);
  h.rotate(next, "retire"); h.failDeletion(true);
  await h.reconciler.runOnce();
  assert.equal(h.status().state, "pending", "an old JWT still connected in the retired namespace is not acknowledged");
  assert.ok(h.events.includes("pending"));
  h.failDeletion(false); h.advance(1000);
  // Current rooms go first on this pass, so the deletion lands after them and the next pass observes.
  await h.reconciler.runOnce();
  assert.deepEqual(h.deletions, [mediaRoom]); assert.equal(h.status().state, "pending");
  h.advance(1000); await h.reconciler.runOnce();
  assert.equal(h.status().state, "observed");
});

test("an idle room is not absent while its retired-namespace room exists", async () => {
  const h = harness(), next = "d".repeat(32);
  h.rooms.set(mediaRoom, []);
  h.rotate(next, "retire"); h.failDeletion(true);
  h.status(); await h.reconciler.runOnce();
  assert.equal(h.status().state, "pending");
  h.failDeletion(false); h.advance(1000);
  await h.reconciler.runOnce();
  assert.deepEqual(h.deletions, [mediaRoom]);
  // The deleting pass listed the room before deleting it; the next one confirms absence independently.
  h.advance(1000); await h.reconciler.runOnce();
  assert.deepEqual(h.status(), { enforcementVersion: 6, state: "observed", desiredVersion: { authorityRevision: 3, roomActive: true },
    observedAtMs: 3000, nativeRoom: "absent" });
});

test("retired-namespace deletions share the room budget and an invalid retired list is unavailable, not permission", async () => {
  const h = harness({ maxRooms: 2 }), next = "d".repeat(32);
  for (const id of ["r1", "r2", "r3"]) h.rooms.set(roomMediaGrantName(id, prefix, namespace), []);
  h.rotate(next, "retire");
  await h.reconciler.runOnce(); assert.equal(h.deletions.length, 2);
  await h.reconciler.runOnce(); assert.equal(h.deletions.length, 3);
  h.rotate("not-a-namespace", "retire");
  await h.reconciler.runOnce();
  assert.ok(h.events.includes("unavailable")); assert.equal(h.deletions.length, 3);
});

test("retired and current rooms split one budget and take turns, so neither starves the other", async () => {
  const h = harness({ maxRooms: 1 }), next = "d".repeat(32), lists: string[] = [];
  h.onList(room => { lists.push(room); });
  const current = roomMediaGrantName(roomId, prefix, next);
  h.rooms.set(current, [await peer("current", "m", current)]);
  for (const id of ["r1", "r2"]) h.rooms.set(roomMediaGrantName(id, prefix, namespace), []);
  h.rotate(next, "retire"); h.failDeletion(true);
  const passes: Array<{ deleted: number; reconciled: boolean }> = [];
  for (let pass = 0; pass < 4; pass++) {
    const before = lists.length, attempts = h.events.length;
    await h.reconciler.runOnce();
    passes.push({ deleted: h.events.slice(attempts).filter(event => event === "pending").length, reconciled: lists.slice(before).includes(current) });
  }
  // One room per pass: deletion attempts and the current room alternate even while every deletion fails.
  assert.deepEqual(passes.map(pass => pass.reconciled), [false, true, false, true]);
  h.failDeletion(false);
  await h.reconciler.runOnce(); await h.reconciler.runOnce(); await h.reconciler.runOnce();
  assert.deepEqual([...h.deletions].sort(), ["r1", "r2"].map(id => roomMediaGrantName(id, prefix, namespace)).sort(),
    "the cursor moves past failures, so the tail of the retired list is reached too");
});

test("a retired room appearing later voids an earlier absent observation of its room ID", async () => {
  const h = harness();
  h.status(); await h.reconciler.runOnce();
  assert.equal(h.status().nativeRoom, "absent");
  h.rotate("d".repeat(32), "retire");
  h.advance(100); h.status({ namespace: "d".repeat(32), codec: 2, retired: [namespace] });
  await h.reconciler.runOnce();
  h.rooms.set(mediaRoom, [new ParticipantInfo({ identity: "replayed-old-jwt" })]); h.failDeletion(true);
  h.advance(100); await h.reconciler.runOnce();
  assert.equal(h.status().state, "pending", "an old JWT that recreated its retired room is not covered by the earlier observation");
});
