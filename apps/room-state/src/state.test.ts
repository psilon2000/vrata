import test from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_PRIVATE_ROOM_MEDIA_MODES, DISABLED_EXTENSION_CARD_TYPE, EXTENSION_TEST_CARD_TYPE, IMAGE_VIEWER_OBJECT_TYPE, MARKDOWN_BOARD_OBJECT_TYPE, MISSING_CAPABILITY_EXTENSION_CARD_TYPE, PDF_PRESENTATION_OBJECT_TYPE, VIDEO_PLAYER_OBJECT_TYPE, WHITEBOARD_OBJECT_TYPE, type VideoPlayerState } from "@vrata/shared-types";

import {
  applyRoomMediaPolicy,
  claimSeat,
  createMediaObject,
  createParticipantState,
  createRoomState,
  joinRoom,
  leaveRoom,
  mergeParticipantState,
  patchMediaObjectState,
  patchRemoteBrowserExecutorState,
  releaseSeat,
  removeDocumentMediaObjects,
  removePdfPresentationDocument,
  resolveVideoPlaybackPositionMs,
  serializeRoomState,
  setSurfaceMediaAudioEnabled,
  stopMediaObject,
  updateParticipantState
} from "./state.js";

test("joinRoom adds participant once", () => {
  const room = joinRoom(createRoomState("demo"), "p1");
  const duplicated = joinRoom(room, "p1");
  assert.equal(duplicated.participants.length, 1);
});

test("media policy retires disabled modes without letting an older authority response bring them back", () => {
  const room = joinRoom(createRoomState("custom"), "host", { role: "host" });
  const defaultPolicy = { revision: 0, modes: { ...DEFAULT_PRIVATE_ROOM_MEDIA_MODES } };
  const videoInput = {
    commandId: "start-video", surfaceId: "debug-main", objectType: VIDEO_PLAYER_OBJECT_TYPE, objectId: "video", nowMs: 1
  };
  const limited = applyRoomMediaPolicy(room, defaultPolicy);
  assert.equal(createMediaObject(limited, "host", videoInput).result.blockedReason, "feature-disabled");
  const videoPolicy = { revision: 1, modes: { ...defaultPolicy.modes, video: true } };
  const live = createMediaObject(applyRoomMediaPolicy(limited, videoPolicy), "host", videoInput);
  assert.equal(live.result.accepted, true);
  const disabled = applyRoomMediaPolicy(live.room, { ...defaultPolicy, revision: 2 });
  assert.equal(disabled.mediaObjects.objects.video, undefined);
  assert.equal(disabled.mediaObjects.surfaces["debug-main"]?.activeObjectId, null);
  const publicState = serializeRoomState(disabled);
  assert.equal(publicState.mediaObjects.surfaces["debug-main"]?.allowedObjectTypes.includes(VIDEO_PLAYER_OBJECT_TYPE), false);
  assert.equal(publicState.mediaObjects.surfaces["debug-main"]?.allowedObjectTypes.includes(WHITEBOARD_OBJECT_TYPE), true);
  const stale = applyRoomMediaPolicy(disabled, videoPolicy);
  assert.equal(createMediaObject(stale, "host", videoInput).result.blockedReason, "feature-disabled");
  assert.equal(createMediaObject(room, "host", videoInput).result.accepted, true, "an independent room keeps its previous settings");
});

test("joinRoom assigns access role and permissions", () => {
  const room = joinRoom(createRoomState("demo"), "p1", { role: "host" });
  assert.equal(room.participants[0]?.role, "host");
  assert.equal(room.participants[0]?.permissions.includes("screen-share.start"), true);
});

test("presenter can create media objects without admin-only surface audio", () => {
  const room = joinRoom(createRoomState("demo"), "presenter-1", { role: "presenter" });
  const share = createMediaObject(room, "presenter-1", {
    commandId: "cmd-presenter-share",
    surfaceId: "debug-main",
    objectType: "screen-share",
    objectId: "share-1",
    nowMs: 1
  });

  assert.equal(share.result.accepted, true);
  assert.equal(share.result.role, "presenter");

  const audioPolicy = setSurfaceMediaAudioEnabled(share.room, "presenter-1", {
    commandId: "cmd-presenter-audio",
    surfaceId: "debug-main",
    enabled: true
  });
  assert.equal(audioPolicy.result.accepted, false);
  assert.equal(audioPolicy.result.permission, "surface.configure-audio");
});

test("updateParticipantState does not allow client-side role escalation", () => {
  const joined = joinRoom(createRoomState("demo"), "p1");
  const updated = updateParticipantState(joined, {
    participantId: "p1",
    role: "host",
    permissions: ["screen-share.start"]
  });
  assert.equal(updated.participants[0]?.role, "guest");
  assert.equal(updated.participants[0]?.permissions.includes("screen-share.start"), false);
});

test("leaveRoom removes participant", () => {
  const room = leaveRoom(joinRoom(createRoomState("demo"), "p1"), "p1");
  assert.equal(room.participants.length, 0);
});

test("updateParticipantState replaces matching participant", () => {
  const joined = joinRoom(createRoomState("demo"), "p1");
  const updated = updateParticipantState(joined, {
    participantId: "p1",
    rootTransform: { x: 5, y: 0, z: 7 },
    mode: "vr"
  });
  assert.equal(updated.participants[0]?.rootTransform.x, 5);
  assert.equal(updated.participants[0]?.mode, "vr");
});

test("mergeParticipantState preserves existing head and body transforms on partial updates", () => {
  const current = createParticipantState("p1");
  const merged = mergeParticipantState(current, {
    rootTransform: { x: 3, y: 0, z: 4 },
    activeMedia: { audio: true, screenShare: false },
    updatedAt: "2026-03-28T10:00:00.000Z"
  });

  assert.deepEqual(merged.bodyTransform, current.bodyTransform);
  assert.deepEqual(merged.headTransform, current.headTransform);
  assert.equal(merged.rootTransform.x, 3);
  assert.equal(merged.activeMedia.audio, true);
  assert.equal(merged.updatedAt, "2026-03-28T10:00:00.000Z");
});

test("mergeParticipantState preserves joined muted speaking media state", () => {
  const current = createParticipantState("p1");
  const joinedMuted = mergeParticipantState(current, {
    audioJoined: true,
    muted: true,
    speaking: false,
    activeMedia: { audio: false, screenShare: false }
  });
  const speaking = mergeParticipantState(joinedMuted, {
    muted: false,
    speaking: true,
    activeMedia: { audio: true, screenShare: false }
  });

  assert.equal(joinedMuted.audioJoined, true);
  assert.equal(joinedMuted.muted, true);
  assert.equal(joinedMuted.activeMedia.audio, false);
  assert.equal(speaking.audioJoined, true);
  assert.equal(speaking.muted, false);
  assert.equal(speaking.speaking, true);
  assert.equal(speaking.activeMedia.audio, true);
});

test("mergeParticipantState defaults missing orientation to zero and preserves new orientation", () => {
  const current = createParticipantState("p1");
  const legacy = mergeParticipantState(current, {
    rootTransform: { x: 1, y: 0, z: 2 }
  });
  const oriented = mergeParticipantState(legacy, {
    rootTransform: { x: 1, y: 0, z: 2, yaw: 0.8 },
    headTransform: { x: 1, y: 1.6, z: 2, yaw: 0.9, pitch: -0.2 }
  });

  assert.equal(legacy.rootTransform.yaw, 0);
  assert.equal(oriented.rootTransform.yaw, 0.8);
  assert.equal(oriented.headTransform?.yaw, 0.9);
  assert.equal(oriented.headTransform?.pitch, -0.2);
});

test("updateParticipantState ignores stale lower sequence updates", () => {
  const room = updateParticipantState(joinRoom(createRoomState("demo"), "p1"), {
    participantId: "p1",
    rootTransform: { x: 5, y: 0, z: 7, yaw: 1 },
    seq: 5,
    clientTimeMs: 500
  });
  const stale = updateParticipantState(room, {
    participantId: "p1",
    rootTransform: { x: 99, y: 0, z: 99, yaw: 3 },
    seq: 4,
    clientTimeMs: 400
  });

  assert.equal(stale.participants[0]?.rootTransform.x, 5);
  assert.equal(stale.participants[0]?.rootTransform.yaw, 1);
  assert.equal(stale.participants[0]?.seq, 5);
});

test("claimSeat assigns free seat to participant", () => {
  const room = joinRoom(createRoomState("demo"), "p1");
  const result = claimSeat(room, "p1", "seat-a");
  assert.equal(result.accepted, true);
  assert.equal(result.room.seatOccupancy["seat-a"], "p1");
});

test("claimSeat rejects occupied seat for another participant", () => {
  const joined = joinRoom(joinRoom(createRoomState("demo"), "p1"), "p2");
  const occupied = claimSeat(joined, "p1", "seat-a").room;
  const rejected = claimSeat(occupied, "p2", "seat-a");
  assert.equal(rejected.accepted, false);
  assert.equal(rejected.occupantId, "p1");
  assert.equal(rejected.room.seatOccupancy["seat-a"], "p1");
});

test("claimSeat switches participant from previous seat atomically", () => {
  const room = claimSeat(joinRoom(createRoomState("demo"), "p1"), "p1", "seat-a").room;
  const switched = claimSeat(room, "p1", "seat-b");
  assert.equal(switched.accepted, true);
  assert.equal(switched.previousSeatId, "seat-a");
  assert.equal(switched.room.seatOccupancy["seat-a"], undefined);
  assert.equal(switched.room.seatOccupancy["seat-b"], "p1");
});

test("releaseSeat clears current participant seat", () => {
  const room = claimSeat(joinRoom(createRoomState("demo"), "p1"), "p1", "seat-a").room;
  const released = releaseSeat(room, "p1");
  assert.equal(released.releasedSeatId, "seat-a");
  assert.equal(released.room.seatOccupancy["seat-a"], undefined);
});

test("leaveRoom clears occupied seats for participant", () => {
  const room = claimSeat(joinRoom(createRoomState("demo"), "p1"), "p1", "seat-a").room;
  const left = leaveRoom(room, "p1");
  assert.equal(left.participants.length, 0);
  assert.equal(left.seatOccupancy["seat-a"], undefined);
});

test("createRoomState includes default media surface", () => {
  const room = createRoomState("demo");
  assert.equal(room.mediaObjects.surfaces["debug-main"]?.activeObjectId, null);
  assert.equal(room.mediaObjects.surfaces["debug-main"]?.label, "Main screen");
  assert.equal(room.mediaObjects.surfaces["debug-main"]?.allowedObjectTypes.includes("surface-test-card"), true);
  assert.equal(room.mediaObjects.surfaces["debug-main"]?.allowedObjectTypes.includes("screen-share"), true);
  assert.equal(room.mediaObjects.surfaces["debug-main"]?.allowedObjectTypes.includes("whiteboard"), true);
  assert.equal(room.mediaObjects.surfaces["debug-main"]?.allowedObjectTypes.includes(MARKDOWN_BOARD_OBJECT_TYPE), true);
  assert.equal(room.mediaObjects.surfaces["debug-main"]?.allowedObjectTypes.includes("remote-browser"), true);
  assert.equal(room.mediaObjects.surfaces["debug-main"]?.mediaAudioEnabled, false);
  assert.equal(room.mediaObjects.surfaces["whiteboard-wall"]?.label, "Whiteboard wall");
  assert.equal(room.mediaObjects.surfaces["whiteboard-wall"]?.allowedObjectTypes.includes("screen-share"), true);
  assert.equal(room.mediaObjects.surfaces["whiteboard-wall"]?.allowedObjectTypes.includes("whiteboard"), true);
  assert.equal(room.mediaObjects.surfaces["whiteboard-wall"]?.allowedObjectTypes.includes(MARKDOWN_BOARD_OBJECT_TYPE), true);
  assert.equal(room.mediaObjects.surfaces["whiteboard-wall"]?.allowedObjectTypes.includes("remote-browser"), true);
  assert.equal(room.mediaObjects.surfaces["laptop-screen"]?.label, "Laptop screen");
  assert.equal(room.mediaObjects.surfaces["laptop-screen"]?.allowedObjectTypes.includes("screen-share"), true);
  assert.equal(room.mediaObjects.surfaces["laptop-screen"]?.allowedObjectTypes.includes("whiteboard"), true);
  assert.equal(room.mediaObjects.surfaces["laptop-screen"]?.allowedObjectTypes.includes(MARKDOWN_BOARD_OBJECT_TYPE), true);
  assert.equal(room.mediaObjects.surfaces["laptop-screen"]?.allowedObjectTypes.includes("remote-browser"), true);
});

test("joinRoom upgrades legacy default surface object allow lists", () => {
  const room = createRoomState("demo");
  room.mediaObjects.surfaces["whiteboard-wall"]!.allowedObjectTypes = ["surface-test-card", "whiteboard"];
  room.mediaObjects.surfaces["laptop-screen"]!.allowedObjectTypes = ["surface-test-card", "screen-share", "remote-browser"];

  const joined = joinRoom(room, "host", { role: "host" });

  assert.equal(joined.mediaObjects.surfaces["whiteboard-wall"]?.allowedObjectTypes.includes("remote-browser"), true);
  assert.equal(joined.mediaObjects.surfaces["laptop-screen"]?.allowedObjectTypes.includes("whiteboard"), true);
});

test("joinRoom restores missing default media surfaces for legacy room state", () => {
  const room = createRoomState("demo");
  delete room.mediaObjects.surfaces["whiteboard-wall"];
  delete room.mediaObjects.surfaces["laptop-screen"];

  const joined = joinRoom(room, "host", { role: "host" });

  assert.equal(joined.mediaObjects.surfaces["debug-main"]?.activeObjectId, null);
  assert.equal(joined.mediaObjects.surfaces["whiteboard-wall"]?.label, "Whiteboard wall");
  assert.equal(joined.mediaObjects.surfaces["laptop-screen"]?.label, "Laptop screen");
});

test("media objects remain independent across surfaces", () => {
  const hostRoom = joinRoom(createRoomState("demo"), "host", { role: "host" });
  const share = createMediaObject(hostRoom, "host", {
    commandId: "cmd-create-share",
    surfaceId: "debug-main",
    objectType: "screen-share",
    objectId: "share-1",
    nowMs: 1
  });
  assert.equal(share.result.accepted, true);

  const board = createMediaObject(share.room, "host", {
    commandId: "cmd-create-board",
    surfaceId: "whiteboard-wall",
    objectType: "whiteboard",
    objectId: "board-1",
    nowMs: 2
  });
  assert.equal(board.result.accepted, true);
  assert.equal(board.room.mediaObjects.surfaces["debug-main"]?.activeObjectId, "share-1");
  assert.equal(board.room.mediaObjects.surfaces["whiteboard-wall"]?.activeObjectId, "board-1");

  const stoppedShare = stopMediaObject(board.room, "host", {
    commandId: "cmd-stop-share",
    surfaceId: "debug-main",
    objectId: "share-1"
  });
  assert.equal(stoppedShare.result.accepted, true);
  assert.equal(stoppedShare.room.mediaObjects.surfaces["debug-main"]?.activeObjectId, null);
  assert.equal(stoppedShare.room.mediaObjects.surfaces["whiteboard-wall"]?.activeObjectId, "board-1");
  assert.equal(stoppedShare.room.mediaObjects.objects["board-1"]?.type, "whiteboard");
});

test("setSurfaceMediaAudioEnabled is admin-only and updates one surface", () => {
  const hostRoom = joinRoom(createRoomState("demo"), "host", { role: "host" });
  const rejected = setSurfaceMediaAudioEnabled(hostRoom, "host", {
    commandId: "cmd-host-audio",
    surfaceId: "debug-main",
    enabled: true
  });
  assert.equal(rejected.result.accepted, false);
  assert.equal(rejected.result.permission, "surface.configure-audio");
  assert.equal(rejected.result.blockedReason, "missing-permission");
  assert.equal(rejected.room.mediaObjects.surfaces["debug-main"]?.mediaAudioEnabled, false);

  const adminRoom = joinRoom(hostRoom, "admin", { role: "admin" });
  const accepted = setSurfaceMediaAudioEnabled(adminRoom, "admin", {
    commandId: "cmd-admin-audio",
    surfaceId: "debug-main",
    enabled: true
  });
  assert.equal(accepted.result.accepted, true);
  assert.equal(accepted.result.permission, "surface.configure-audio");
  assert.equal(accepted.room.mediaObjects.surfaces["debug-main"]?.mediaAudioEnabled, true);
});

test("createMediaObject enforces host permissions and rejects unknown types", () => {
  const guestRoom = joinRoom(createRoomState("demo"), "guest");
  const guest = createMediaObject(guestRoom, "guest", {
    commandId: "cmd-guest",
    surfaceId: "debug-main",
    objectType: "surface-test-card",
    objectId: "obj-guest",
    nowMs: 1
  });
  assert.equal(guest.result.accepted, false);
  assert.equal(guest.result.blockedReason, "missing-permission");

  const hostRoom = joinRoom(createRoomState("demo"), "host", { role: "host" });
  const unknown = createMediaObject(hostRoom, "host", {
    commandId: "cmd-unknown",
    surfaceId: "debug-main",
    objectType: "unknown-object",
    objectId: "obj-unknown",
    nowMs: 1
  });
  assert.equal(unknown.result.accepted, false);
  assert.equal(unknown.result.blockedReason, "unknown-object-type");
});

test("extension protocol creates registered test object and rejects invalid extensions", () => {
  const hostRoom = joinRoom(createRoomState("demo"), "host", { role: "host" });
  const created = createMediaObject(hostRoom, "host", {
    commandId: "cmd-create-extension-card",
    surfaceId: "debug-main",
    objectType: EXTENSION_TEST_CARD_TYPE,
    objectId: "extension-card-1",
    nowMs: 1
  });
  assert.equal(created.result.accepted, true);
  assert.equal(created.room.mediaObjects.objects["extension-card-1"]?.type, EXTENSION_TEST_CARD_TYPE);
  assert.deepEqual(created.room.mediaObjects.objects["extension-card-1"]?.state, {
    clickCount: 0,
    lastInputEventId: null
  });

  const memberRoom = joinRoom(created.room, "member", { role: "member" });
  const patched = patchMediaObjectState(memberRoom, "member", {
    commandId: "cmd-patch-extension-card",
    surfaceId: "debug-main",
    objectId: "extension-card-1",
    expectedRevision: 0,
    patch: { type: "increment-click-count", inputEventId: "member:extension:1" },
    nowMs: 2
  });
  assert.equal(patched.result.accepted, true);
  assert.equal(patched.result.permission, "surface.input");
  assert.deepEqual(patched.room.mediaObjects.objects["extension-card-1"]?.state, {
    clickCount: 1,
    lastInputEventId: "member:extension:1"
  });

  const missingCapability = createMediaObject(hostRoom, "host", {
    commandId: "cmd-create-missing-capability",
    surfaceId: "debug-main",
    objectType: MISSING_CAPABILITY_EXTENSION_CARD_TYPE,
    objectId: "missing-capability-1",
    nowMs: 3
  });
  assert.equal(missingCapability.result.accepted, false);
  assert.equal(missingCapability.result.blockedReason, "missing-extension-capability");

  const disabled = createMediaObject(hostRoom, "host", {
    commandId: "cmd-create-disabled",
    surfaceId: "debug-main",
    objectType: DISABLED_EXTENSION_CARD_TYPE,
    objectId: "disabled-1",
    nowMs: 4
  });
  assert.equal(disabled.result.accepted, false);
  assert.equal(disabled.result.blockedReason, "extension-disabled");
});

test("extension protocol enforces action permissions through generic reducer", () => {
  const hostRoom = joinRoom(createRoomState("demo"), "host", { role: "host" });
  const created = createMediaObject(hostRoom, "host", {
    commandId: "cmd-create-extension-card-permission",
    surfaceId: "debug-main",
    objectType: EXTENSION_TEST_CARD_TYPE,
    objectId: "extension-card-permission",
    nowMs: 1
  });
  const guestRoom = joinRoom(created.room, "guest", { role: "guest" });
  const patched = patchMediaObjectState(guestRoom, "guest", {
    commandId: "cmd-guest-extension-action",
    surfaceId: "debug-main",
    objectId: "extension-card-permission",
    expectedRevision: 0,
    patch: { type: "increment-click-count", inputEventId: "guest:extension:1" },
    nowMs: 2
  });
  assert.equal(patched.result.accepted, false);
  assert.equal(patched.result.permission, "surface.input");
  assert.equal(patched.result.blockedReason, "missing-permission");
});

test("surface-test-card state updates through revisioned reducer", () => {
  const hostRoom = joinRoom(createRoomState("demo"), "host", { role: "host" });
  const created = createMediaObject(hostRoom, "host", {
    commandId: "cmd-create",
    surfaceId: "debug-main",
    objectType: "surface-test-card",
    objectId: "obj-1",
    nowMs: 1
  });
  assert.equal(created.result.accepted, true);

  const memberRoom = joinRoom(created.room, "member", { role: "member" });
  const patched = patchMediaObjectState(memberRoom, "member", {
    commandId: "cmd-patch",
    surfaceId: "debug-main",
    objectId: "obj-1",
    expectedRevision: 0,
    patch: { type: "increment-click-count", inputEventId: "member:1" },
    nowMs: 2
  });

  assert.equal(patched.result.accepted, true);
  assert.equal(patched.result.revision, 1);
  assert.deepEqual(patched.room.mediaObjects.objects["obj-1"]?.state, {
    clickCount: 1,
    lastInputEventId: "member:1"
  });

  const stale = patchMediaObjectState(patched.room, "member", {
    commandId: "cmd-stale",
    surfaceId: "debug-main",
    objectId: "obj-1",
    expectedRevision: 0,
    patch: { type: "increment-click-count", inputEventId: "member:2" },
    nowMs: 3
  });
  assert.equal(stale.result.accepted, false);
  assert.equal(stale.result.blockedReason, "revision-mismatch");

  const duplicate = patchMediaObjectState(patched.room, "member", {
    commandId: "cmd-duplicate",
    surfaceId: "debug-main",
    objectId: "obj-1",
    expectedRevision: 1,
    patch: { type: "increment-click-count", inputEventId: "member:1" },
    nowMs: 4
  });
  assert.equal(duplicate.result.accepted, false);
  assert.equal(duplicate.result.blockedReason, "duplicate-input-event");
});

test("createMediaObject rejects occupied surface and stop clears active object", () => {
  const hostRoom = joinRoom(createRoomState("demo"), "host", { role: "host" });
  const created = createMediaObject(hostRoom, "host", {
    commandId: "cmd-create",
    surfaceId: "debug-main",
    objectType: "surface-test-card",
    objectId: "obj-1",
    nowMs: 1
  });
  const occupied = createMediaObject(created.room, "host", {
    commandId: "cmd-create-2",
    surfaceId: "debug-main",
    objectType: "surface-test-card",
    objectId: "obj-2",
    nowMs: 2
  });
  assert.equal(occupied.result.accepted, false);
  assert.equal(occupied.result.blockedReason, "surface-occupied");

  const stopped = stopMediaObject(created.room, "host", {
    commandId: "cmd-stop",
    surfaceId: "debug-main",
    objectId: "obj-1"
  });
  assert.equal(stopped.result.accepted, true);
  assert.equal(stopped.room.mediaObjects.surfaces["debug-main"]?.activeObjectId, null);
  assert.equal(stopped.room.mediaObjects.objects["obj-1"], undefined);
});

test("PDF presentation syncs page and mode with presenter-only revisioned patches", () => {
  const presenterRoom = joinRoom(createRoomState("demo"), "presenter", { role: "presenter" });
  const created = createMediaObject(presenterRoom, "presenter", {
    commandId: "pdf-create",
    surfaceId: "debug-main",
    objectType: PDF_PRESENTATION_OBJECT_TYPE,
    objectId: "pdf-object",
    nowMs: 1
  });
  assert.equal(created.result.accepted, true);

  const selected = patchMediaObjectState(created.room, "presenter", {
    commandId: "pdf-select",
    surfaceId: "debug-main",
    objectId: "pdf-object",
    expectedRevision: 0,
    patch: {
      type: "select-document",
      documentId: "document-1",
      filename: "slides.pdf",
      checksum: `sha256:${"a".repeat(64)}`,
      pageCount: 3,
      inputEventId: "pdf-select-1"
    },
    nowMs: 2
  });
  assert.equal(selected.result.accepted, true);
  assert.deepEqual(selected.room.mediaObjects.objects["pdf-object"]?.state, {
    status: "active",
    documentId: "document-1",
    filename: "slides.pdf",
    checksum: `sha256:${"a".repeat(64)}`,
    pageCount: 3,
    currentPage: 1,
    displayMode: "normal",
    lastInputEventId: "pdf-select-1"
  });

  const memberRoom = joinRoom(selected.room, "member", { role: "member" });
  const denied = patchMediaObjectState(memberRoom, "member", {
    commandId: "pdf-member-page",
    surfaceId: "debug-main",
    objectId: "pdf-object",
    expectedRevision: 1,
    patch: { type: "go-to-page", page: 2, inputEventId: "member-page-2" },
    nowMs: 3
  });
  assert.equal(denied.result.accepted, false);
  assert.equal(denied.result.permission, "document.present");

  const pageTwo = patchMediaObjectState(memberRoom, "presenter", {
    commandId: "pdf-page-2",
    surfaceId: "debug-main",
    objectId: "pdf-object",
    expectedRevision: 1,
    patch: { type: "go-to-page", page: 2, inputEventId: "presenter-page-2" },
    nowMs: 4
  });
  assert.equal(pageTwo.result.accepted, true);
  assert.equal((pageTwo.room.mediaObjects.objects["pdf-object"]?.state as { currentPage?: number }).currentPage, 2);

  const invalidPage = patchMediaObjectState(pageTwo.room, "presenter", {
    commandId: "pdf-page-invalid",
    surfaceId: "debug-main",
    objectId: "pdf-object",
    expectedRevision: 2,
    patch: { type: "go-to-page", page: 4, inputEventId: "presenter-page-4" },
    nowMs: 5
  });
  assert.equal(invalidPage.result.blockedReason, "invalid-patch");

  const large = patchMediaObjectState(pageTwo.room, "presenter", {
    commandId: "pdf-large",
    surfaceId: "debug-main",
    objectId: "pdf-object",
    expectedRevision: 2,
    patch: { type: "set-display-mode", displayMode: "large", inputEventId: "presenter-large" },
    nowMs: 6
  });
  assert.equal((large.room.mediaObjects.objects["pdf-object"]?.state as { displayMode?: string }).displayMode, "large");

  const disconnected = leaveRoom(large.room, "presenter");
  assert.ok(disconnected.mediaObjects.objects["pdf-object"]);
  const cleanup = removePdfPresentationDocument(disconnected, "document-1");
  assert.equal(cleanup.removedCount, 1);
  assert.equal(cleanup.room.mediaObjects.surfaces["debug-main"]?.activeObjectId, null);
});

test("image viewer validates selection and synchronizes presenter-only fit", () => {
  const presenterRoom = joinRoom(createRoomState("demo"), "presenter", { role: "presenter" });
  const created = createMediaObject(presenterRoom, "presenter", {
    commandId: "image-create",
    surfaceId: "debug-main",
    objectType: IMAGE_VIEWER_OBJECT_TYPE,
    objectId: "image-object",
    nowMs: 1
  });
  assert.equal(created.result.accepted, true);
  assert.deepEqual(created.room.mediaObjects.objects["image-object"]?.state, {
    status: "idle",
    documentId: null,
    filename: null,
    checksum: null,
    contentType: null,
    widthPx: 0,
    heightPx: 0,
    fitMode: "contain",
    lastInputEventId: null
  });

  const selected = patchMediaObjectState(created.room, "presenter", {
    commandId: "image-select",
    surfaceId: "debug-main",
    objectId: "image-object",
    expectedRevision: 0,
    patch: {
      type: "select-image",
      documentId: "image-1",
      filename: "photo.webp",
      checksum: `sha256:${"c".repeat(64)}`,
      contentType: "image/webp",
      widthPx: 4096,
      heightPx: 2160,
      inputEventId: "image-select-1"
    },
    nowMs: 2
  });
  assert.equal(selected.result.accepted, true);

  const memberRoom = joinRoom(selected.room, "member", { role: "member" });
  const denied = patchMediaObjectState(memberRoom, "member", {
    commandId: "image-member-fit",
    surfaceId: "debug-main",
    objectId: "image-object",
    expectedRevision: 1,
    patch: { type: "set-fit-mode", fitMode: "cover", inputEventId: "member-fit-1" },
    nowMs: 3
  });
  assert.equal(denied.result.blockedReason, "missing-permission");
  assert.equal(denied.result.permission, "document.present");

  const fitted = patchMediaObjectState(memberRoom, "presenter", {
    commandId: "image-presenter-fit",
    surfaceId: "debug-main",
    objectId: "image-object",
    expectedRevision: 1,
    patch: { type: "set-fit-mode", fitMode: "cover", inputEventId: "presenter-fit-1" },
    nowMs: 4
  });
  assert.equal(fitted.result.revision, 2);
  assert.equal((fitted.room.mediaObjects.objects["image-object"]?.state as { fitMode?: string }).fitMode, "cover");

  const invalidDimensions = patchMediaObjectState(fitted.room, "presenter", {
    commandId: "image-too-large",
    surfaceId: "debug-main",
    objectId: "image-object",
    expectedRevision: 2,
    patch: {
      type: "select-image",
      documentId: "image-2",
      filename: "large.png",
      checksum: `sha256:${"d".repeat(64)}`,
      contentType: "image/png",
      widthPx: 16384,
      heightPx: 16384,
      inputEventId: "image-select-large"
    },
    nowMs: 5
  });
  assert.equal(invalidDimensions.result.blockedReason, "invalid-patch");

  const disconnected = leaveRoom(fitted.room, "presenter");
  assert.ok(disconnected.mediaObjects.objects["image-object"]);
  const cleanup = removeDocumentMediaObjects(disconnected, "image-1");
  assert.equal(cleanup.removedCount, 1);
});

test("video player uses server time for revisioned playback commands", () => {
  const presenterRoom = joinRoom(createRoomState("demo"), "presenter", { role: "presenter" });
  const created = createMediaObject(presenterRoom, "presenter", {
    commandId: "video-create",
    surfaceId: "laptop-screen",
    objectType: VIDEO_PLAYER_OBJECT_TYPE,
    objectId: "video-object",
    nowMs: 100
  });
  const selected = patchMediaObjectState(created.room, "presenter", {
    commandId: "video-select",
    surfaceId: "laptop-screen",
    objectId: "video-object",
    expectedRevision: 0,
    patch: {
      type: "select-video",
      documentId: "video-1",
      filename: "clip.mp4",
      checksum: `sha256:${"e".repeat(64)}`,
      contentType: "video/mp4",
      widthPx: 1920,
      heightPx: 1080,
      durationMs: 1000,
      inputEventId: "video-select-1"
    },
    nowMs: 150
  });
  assert.equal(selected.result.accepted, true);

  const playing = patchMediaObjectState(selected.room, "presenter", {
    commandId: "video-play",
    surfaceId: "laptop-screen",
    objectId: "video-object",
    expectedRevision: 1,
    patch: { type: "play", inputEventId: "video-play-1" },
    nowMs: 200
  });
  const playingState = playing.room.mediaObjects.objects["video-object"]?.state as VideoPlayerState;
  assert.equal(playingState.anchorServerTimeMs, 200);
  assert.equal(resolveVideoPlaybackPositionMs(playingState, 450), 250);
  assert.equal(resolveVideoPlaybackPositionMs(playingState, 1300), 1000);

  const paused = patchMediaObjectState(playing.room, "presenter", {
    commandId: "video-pause",
    surfaceId: "laptop-screen",
    objectId: "video-object",
    expectedRevision: 2,
    patch: { type: "pause", inputEventId: "video-pause-1" },
    nowMs: 500
  });
  const pausedState = paused.room.mediaObjects.objects["video-object"]?.state as VideoPlayerState;
  assert.equal(pausedState.positionMs, 300);
  assert.equal(pausedState.anchorServerTimeMs, null);
  assert.equal(resolveVideoPlaybackPositionMs(pausedState, 900), 300);

  const sought = patchMediaObjectState(paused.room, "presenter", {
    commandId: "video-seek",
    surfaceId: "laptop-screen",
    objectId: "video-object",
    expectedRevision: 3,
    patch: { type: "seek", positionMs: 800, inputEventId: "video-seek-1" },
    nowMs: 600
  });
  const looped = patchMediaObjectState(sought.room, "presenter", {
    commandId: "video-loop",
    surfaceId: "laptop-screen",
    objectId: "video-object",
    expectedRevision: 4,
    patch: { type: "set-loop", loop: true, inputEventId: "video-loop-1" },
    nowMs: 700
  });
  const replayed = patchMediaObjectState(looped.room, "presenter", {
    commandId: "video-replay",
    surfaceId: "laptop-screen",
    objectId: "video-object",
    expectedRevision: 5,
    patch: { type: "play", inputEventId: "video-play-2" },
    nowMs: 800
  });
  const loopState = replayed.room.mediaObjects.objects["video-object"]?.state as VideoPlayerState;
  assert.equal(resolveVideoPlaybackPositionMs(loopState, 1100), 100);

  const fitted = patchMediaObjectState(replayed.room, "presenter", {
    commandId: "video-fit",
    surfaceId: "laptop-screen",
    objectId: "video-object",
    expectedRevision: 6,
    patch: { type: "set-fit-mode", fitMode: "cover", inputEventId: "video-fit-1" },
    nowMs: 900
  });
  assert.equal(fitted.result.revision, 7);

  const duplicate = patchMediaObjectState(fitted.room, "presenter", {
    commandId: "video-duplicate",
    surfaceId: "laptop-screen",
    objectId: "video-object",
    expectedRevision: 7,
    patch: { type: "set-fit-mode", fitMode: "contain", inputEventId: "video-fit-1" },
    nowMs: 1000
  });
  assert.equal(duplicate.result.blockedReason, "duplicate-input-event");
  const stale = patchMediaObjectState(fitted.room, "presenter", {
    commandId: "video-stale",
    surfaceId: "laptop-screen",
    objectId: "video-object",
    expectedRevision: 6,
    patch: { type: "pause", inputEventId: "video-pause-stale" },
    nowMs: 1000
  });
  assert.equal(stale.result.blockedReason, "revision-mismatch");
  const clientTimestamp = patchMediaObjectState(fitted.room, "presenter", {
    commandId: "video-client-time",
    surfaceId: "laptop-screen",
    objectId: "video-object",
    expectedRevision: 7,
    patch: { type: "pause", inputEventId: "video-pause-time", anchorServerTimeMs: 1 },
    nowMs: 1000
  });
  assert.equal(clientTimestamp.result.blockedReason, "invalid-patch");

  const disconnected = leaveRoom(fitted.room, "presenter");
  assert.ok(disconnected.mediaObjects.objects["video-object"]);
  assert.equal(removeDocumentMediaObjects(disconnected, "video-1").removedCount, 1);
});

test("whiteboard object appends strokes and enforces draw and clear permissions", () => {
  const hostRoom = joinRoom(createRoomState("demo"), "host", { role: "host" });
  const created = createMediaObject(hostRoom, "host", {
    commandId: "cmd-create-whiteboard",
    surfaceId: "debug-main",
    objectType: "whiteboard",
    objectId: "board-1",
    nowMs: 1
  });
  assert.equal(created.result.accepted, true);

  const memberRoom = joinRoom(created.room, "member", { role: "member" });
  const appended = patchMediaObjectState(memberRoom, "member", {
    commandId: "cmd-stroke",
    surfaceId: "debug-main",
    objectId: "board-1",
    expectedRevision: 0,
    patch: {
      type: "append-stroke",
      inputEventId: "member:stroke:1",
      stroke: {
        strokeId: "stroke-1",
        participantId: "spoofed",
        tool: "pen",
        color: "#2563eb",
        width: 4,
        points: [
          { u: 0.1, v: 0.2, t: 10, pressure: 0.5 },
          { u: 0.2, v: 0.3, t: 12 }
        ]
      }
    },
    nowMs: 2
  });
  assert.equal(appended.result.accepted, true);
  assert.equal(appended.result.permission, "whiteboard.draw");
  assert.equal(appended.result.revision, 1);
  const appendedState = appended.room.mediaObjects.objects["board-1"]?.state as { strokes?: Array<{ participantId?: string }>; lastInputEventId?: string } | undefined;
  assert.equal(appendedState?.strokes?.length, 1);
  assert.equal(appendedState?.strokes?.[0]?.participantId, "member");
  assert.equal(appendedState?.lastInputEventId, "member:stroke:1");

  const duplicate = patchMediaObjectState(appended.room, "member", {
    commandId: "cmd-duplicate-stroke",
    surfaceId: "debug-main",
    objectId: "board-1",
    expectedRevision: 1,
    patch: {
      type: "append-stroke",
      inputEventId: "member:stroke:1",
      stroke: {
        strokeId: "stroke-1",
        participantId: "member",
        tool: "pen",
        color: "#2563eb",
        width: 4,
        points: [{ u: 0.1, v: 0.2, t: 10 }]
      }
    },
    nowMs: 3
  });
  assert.equal(duplicate.result.accepted, false);
  assert.equal(duplicate.result.blockedReason, "duplicate-input-event");

  const guestRoom = joinRoom(appended.room, "guest");
  const guestStroke = {
    commandId: "cmd-guest-draw",
    surfaceId: "debug-main",
    objectId: "board-1",
    expectedRevision: 1,
    patch: {
      type: "append-stroke",
      inputEventId: "guest:stroke:1",
      stroke: {
        strokeId: "stroke-guest",
        participantId: "guest",
        tool: "pen",
        color: "#111827",
        width: 2,
        points: [{ u: 0.5, v: 0.5, t: 20 }]
      }
    },
    nowMs: 4
  };
  const guestDraw = patchMediaObjectState(guestRoom, "guest", guestStroke);
  assert.equal(guestDraw.result.accepted, false);
  assert.equal(guestDraw.result.permission, "whiteboard.draw");
  assert.equal(guestDraw.result.blockedReason, "missing-permission");
  const privateDraw = patchMediaObjectState(guestRoom, "guest", { ...guestStroke, guestWhiteboardDraw: true });
  assert.equal(privateDraw.result.accepted, true);
  const privateClear = patchMediaObjectState(privateDraw.room, "guest", {
    ...guestStroke, expectedRevision: 2, guestWhiteboardDraw: true, patch: { type: "clear", inputEventId: "guest:clear:1" }
  });
  assert.equal(privateClear.result.blockedReason, "missing-permission");

  const memberClear = patchMediaObjectState(appended.room, "member", {
    commandId: "cmd-member-clear",
    surfaceId: "debug-main",
    objectId: "board-1",
    expectedRevision: 1,
    patch: { type: "clear", inputEventId: "member:clear:1" },
    nowMs: 5
  });
  assert.equal(memberClear.result.accepted, false);
  assert.equal(memberClear.result.permission, "whiteboard.clear");
  assert.equal(memberClear.result.blockedReason, "missing-permission");

  const cleared = patchMediaObjectState(appended.room, "host", {
    commandId: "cmd-clear",
    surfaceId: "debug-main",
    objectId: "board-1",
    expectedRevision: 1,
    patch: { type: "clear", inputEventId: "host:clear:1" },
    nowMs: 6
  });
  assert.equal(cleared.result.accepted, true);
  assert.equal(cleared.result.permission, "whiteboard.clear");
  assert.deepEqual((cleared.room.mediaObjects.objects["board-1"]?.state as { strokes?: unknown[] } | undefined)?.strokes, []);
});

test("revisioned stop preserves a sticky board edited after replacement consent", () => {
  const host = joinRoom(createRoomState("revisioned-stop"), "host", { role: "host" });
  const created = createMediaObject(host, "host", { commandId: "create", surfaceId: "debug-main",
    objectType: MARKDOWN_BOARD_OBJECT_TYPE, objectId: "board", nowMs: 1 });
  const member = joinRoom(created.room, "member", { role: "member" });
  const edited = patchMediaObjectState(member, "member", { commandId: "edit", surfaceId: "debug-main", objectId: "board",
    expectedRevision: 0, nowMs: 2, patch: { type: "create-note", inputEventId: "new-note", noteId: "decision",
      text: "New decision after the dialog opened", x: .2, y: .3, width: .3, height: .22, color: "#bfdbfe" } });
  assert.equal(edited.result.accepted, true);
  for (const expectedRevision of [0, -1, 1.5, NaN, Infinity, "1", null, false, {}]) {
    const stopped = stopMediaObject(edited.room, "host", { commandId: "stale-stop", surfaceId: "debug-main", objectId: "board", expectedRevision });
    assert.equal(stopped.result.accepted, false); assert.equal(stopped.result.blockedReason, "revision-mismatch");
    assert.equal(stopped.result.revision, 1); assert.equal(stopped.room, edited.room);
    assert.deepEqual(stopped.room.mediaObjects.objects.board?.state, edited.room.mediaObjects.objects.board?.state);
  }
  const denied = stopMediaObject(edited.room, "member", { commandId: "member-stop", surfaceId: "debug-main", objectId: "board", expectedRevision: 1 });
  assert.equal(denied.result.blockedReason, "missing-permission");
  const stopped = stopMediaObject(edited.room, "host", { commandId: "confirmed-stop", surfaceId: "debug-main", objectId: "board", expectedRevision: 1 });
  assert.equal(stopped.result.accepted, true); assert.equal(stopped.room.mediaObjects.surfaces["debug-main"]?.activeObjectId, null);
  assert.equal(stopped.room.mediaObjects.objects.board, undefined);
});

test("legacy stop without a revision retains its original behavior", () => {
  const room = joinRoom(createRoomState("legacy-stop"), "host", { role: "host" });
  const created = createMediaObject(room, "host", { commandId: "create", surfaceId: "debug-main", objectType: WHITEBOARD_OBJECT_TYPE, objectId: "board", nowMs: 1 });
  const stopped = stopMediaObject(created.room, "host", { commandId: "stop", surfaceId: "debug-main", objectId: "board" });
  assert.equal(stopped.result.accepted, true);
});

test("a whiteboard returns with its drawing after presenting on the same surface", () => {
  const room = joinRoom(createRoomState("preserved-board"), "host", { role: "host" });
  const create = (state: typeof room, surfaceId: string, objectType: string, objectId: string) => {
    const result = createMediaObject(state, "host", { commandId: `create-${objectId}`, surfaceId, objectType, objectId, nowMs: 1 });
    assert.equal(result.result.accepted, true);
    return result.room;
  };
  const stop = (state: typeof room, objectId: string, expectedRevision: number) => {
    const result = stopMediaObject(state, "host", { commandId: `stop-${objectId}`, surfaceId: "debug-main", objectId, expectedRevision });
    assert.equal(result.result.accepted, true);
    return result.room;
  };
  const initial = create(room, "debug-main", WHITEBOARD_OBJECT_TYPE, "original");
  const drawn = patchMediaObjectState(initial, "host", { commandId: "draw", surfaceId: "debug-main", objectId: "original",
    expectedRevision: 0, nowMs: 2, patch: { type: "append-stroke", inputEventId: "drawing",
      stroke: { strokeId: "line", participantId: "host", tool: "pen", color: "#2563eb", width: 4, points: [{ u: .1, v: .2, t: 10 }] } } });
  assert.equal(drawn.result.accepted, true);
  const expected = (drawn.room.mediaObjects.objects.original!.state as { strokes: unknown[] }).strokes;

  const paused = stop(drawn.room, "original", 1);
  assert.equal(paused.mediaObjects.objects.original, undefined);
  const presented = create(paused, "debug-main", PDF_PRESENTATION_OBJECT_TYPE, "slides");
  const other = create(presented, "whiteboard-wall", WHITEBOARD_OBJECT_TYPE, "other");
  assert.deepEqual((other.mediaObjects.objects.other!.state as { strokes: unknown[] }).strokes, []);
  const resumed = create(stop(other, "slides", 0), "debug-main", WHITEBOARD_OBJECT_TYPE, "resumed");
  assert.deepEqual(resumed.mediaObjects.objects.resumed!.state, { status: "active", revision: 0, lastInputEventId: null, strokes: expected });

  const cleared = patchMediaObjectState(resumed, "host", { commandId: "clear", surfaceId: "debug-main", objectId: "resumed",
    expectedRevision: 0, nowMs: 3, patch: { type: "clear", inputEventId: "clear-drawing" } });
  assert.equal(cleared.result.accepted, true);
  const reopened = create(stop(cleared.room, "resumed", 1), "debug-main", WHITEBOARD_OBJECT_TYPE, "reopened");
  assert.deepEqual((reopened.mediaObjects.objects.reopened!.state as { strokes: unknown[] }).strokes, []);
});

test("markdown board object persists sticky notes and enforces edit permissions", () => {
  const hostRoom = joinRoom(createRoomState("demo"), "host", { role: "host" });
  const created = createMediaObject(hostRoom, "host", {
    commandId: "cmd-create-markdown-board",
    surfaceId: "debug-main",
    objectType: MARKDOWN_BOARD_OBJECT_TYPE,
    objectId: "sticky-board-1",
    nowMs: 1
  });
  assert.equal(created.result.accepted, true);

  const memberRoom = joinRoom(created.room, "member", { role: "member" });
  const added = patchMediaObjectState(memberRoom, "member", {
    commandId: "cmd-create-note",
    surfaceId: "debug-main",
    objectId: "sticky-board-1",
    expectedRevision: 0,
    patch: {
      type: "create-note",
      inputEventId: "member:note:create:1",
      noteId: "note-1",
      text: "# Decision\n<script>alert(1)</script>",
      x: 0.2,
      y: 0.3,
      width: 0.3,
      height: 0.22,
      color: "#bfdbfe"
    },
    nowMs: 2
  });
  assert.equal(added.result.accepted, true);
  assert.equal(added.result.permission, "markdown-board.edit");
  assert.equal(added.result.revision, 1);
  const addedState = added.room.mediaObjects.objects["sticky-board-1"]?.state as { notes?: Array<{ noteId?: string; authorParticipantId?: string; text?: string; x?: number; y?: number }>; lastInputEventId?: string } | undefined;
  assert.equal(addedState?.notes?.length, 1);
  assert.equal(addedState?.notes?.[0]?.authorParticipantId, "member");
  assert.equal(addedState?.notes?.[0]?.text, "# Decision\n<script>alert(1)</script>");
  assert.equal(addedState?.lastInputEventId, "member:note:create:1");

  const moved = patchMediaObjectState(added.room, "member", {
    commandId: "cmd-move-note",
    surfaceId: "debug-main",
    objectId: "sticky-board-1",
    expectedRevision: 1,
    patch: { type: "move-note", inputEventId: "member:note:move:1", noteId: "note-1", x: 0.6, y: 0.4 },
    nowMs: 3
  });
  assert.equal(moved.result.accepted, true);
  const movedState = moved.room.mediaObjects.objects["sticky-board-1"]?.state as { notes?: Array<{ x?: number; y?: number }> } | undefined;
  assert.equal(movedState?.notes?.[0]?.x, 0.6);
  assert.equal(movedState?.notes?.[0]?.y, 0.4);

  const stale = patchMediaObjectState(moved.room, "member", {
    commandId: "cmd-stale-note",
    surfaceId: "debug-main",
    objectId: "sticky-board-1",
    expectedRevision: 1,
    patch: { type: "update-note", inputEventId: "member:note:update:1", noteId: "note-1", text: "stale" },
    nowMs: 4
  });
  assert.equal(stale.result.accepted, false);
  assert.equal(stale.result.blockedReason, "revision-mismatch");

  const guestRoom = joinRoom(moved.room, "guest");
  const guestEdit = patchMediaObjectState(guestRoom, "guest", {
    commandId: "cmd-guest-note",
    surfaceId: "debug-main",
    objectId: "sticky-board-1",
    expectedRevision: 2,
    patch: { type: "update-note", inputEventId: "guest:note:update:1", noteId: "note-1", text: "guest edit" },
    nowMs: 5
  });
  assert.equal(guestEdit.result.accepted, false);
  assert.equal(guestEdit.result.permission, "markdown-board.edit");
  assert.equal(guestEdit.result.blockedReason, "missing-permission");

  const deleted = patchMediaObjectState(moved.room, "member", {
    commandId: "cmd-delete-note",
    surfaceId: "debug-main",
    objectId: "sticky-board-1",
    expectedRevision: 2,
    patch: { type: "delete-note", inputEventId: "member:note:delete:1", noteId: "note-1" },
    nowMs: 6
  });
  assert.equal(deleted.result.accepted, true);
  assert.equal((deleted.room.mediaObjects.objects["sticky-board-1"]?.state as { notes?: unknown[] } | undefined)?.notes?.length, 0);
});

test("screen-share object state updates through host-only revisioned reducer", () => {
  const hostRoom = joinRoom(createRoomState("demo"), "host", { role: "host" });
  const created = createMediaObject(hostRoom, "host", {
    commandId: "cmd-create",
    surfaceId: "debug-main",
    objectType: "screen-share",
    objectId: "share-1",
    nowMs: 1
  });
  assert.equal(created.result.accepted, true);
  assert.deepEqual(created.room.mediaObjects.objects["share-1"]?.state, {
    status: "idle",
    ownerParticipantId: "host",
    surfaceId: "debug-main"
  });

  const selecting = patchMediaObjectState(created.room, "host", {
    commandId: "cmd-selecting",
    surfaceId: "debug-main",
    objectId: "share-1",
    expectedRevision: 0,
    patch: { type: "mark-selecting" },
    nowMs: 2
  });
  assert.equal(selecting.result.accepted, true);
  assert.equal(selecting.result.revision, 1);

  const active = patchMediaObjectState(selecting.room, "host", {
    commandId: "cmd-active",
    surfaceId: "debug-main",
    objectId: "share-1",
    expectedRevision: 1,
    patch: { type: "mark-active", mediaTrackSid: "track-1" },
    nowMs: 3
  });
  assert.equal(active.result.accepted, true);
  const activeState = active.room.mediaObjects.objects["share-1"]?.state as {
    status?: string;
    ownerParticipantId?: string;
    surfaceId?: string;
    mediaTrackSid?: string;
    startedAtMs?: number;
  } | undefined;
  assert.equal(activeState?.status, "active");
  assert.equal(activeState?.ownerParticipantId, "host");
  assert.equal(activeState?.surfaceId, "debug-main");
  assert.equal(activeState?.mediaTrackSid, "track-1");
  assert.equal(activeState?.startedAtMs, 3);

  const memberRoom = joinRoom(active.room, "member", { role: "member" });
  const memberPatch = patchMediaObjectState(memberRoom, "member", {
    commandId: "cmd-member",
    surfaceId: "debug-main",
    objectId: "share-1",
    expectedRevision: 2,
    patch: { type: "mark-stopped" },
    nowMs: 4
  });
  assert.equal(memberPatch.result.accepted, false);
  assert.equal(memberPatch.result.permission, "screen-share.start");
  assert.equal(memberPatch.result.blockedReason, "missing-permission");

  const stale = patchMediaObjectState(active.room, "host", {
    commandId: "cmd-stale",
    surfaceId: "debug-main",
    objectId: "share-1",
    expectedRevision: 1,
    patch: { type: "mark-stopped" },
    nowMs: 5
  });
  assert.equal(stale.result.accepted, false);
  assert.equal(stale.result.blockedReason, "revision-mismatch");
});

test("remote-browser object opens URL, streams input, and enforces controller lock", () => {
  const hostRoom = joinRoom(createRoomState("demo"), "host", { role: "host" });
  const created = createMediaObject(hostRoom, "host", {
    commandId: "cmd-create-browser",
    surfaceId: "debug-main",
    objectType: "remote-browser",
    objectId: "browser-1",
    nowMs: 1
  });
  assert.equal(created.result.accepted, true);

  const opened = patchMediaObjectState(created.room, "host", {
    commandId: "cmd-open",
    surfaceId: "debug-main",
    objectId: "browser-1",
    expectedRevision: 0,
    patch: {
      type: "open-url",
      url: "https://example.com/remote-browser-demo.html",
      inputEventId: "host:open:1"
    },
    nowMs: 2
  });
  assert.equal(opened.result.accepted, true);
  assert.equal(opened.result.permission, "remote-browser.open-url");
  const openedState = opened.room.mediaObjects.objects["browser-1"]?.state as {
    status?: string;
    controllerParticipantId?: string;
    executorSessionId?: string;
    executorInstanceId?: string;
    frameStreamId?: string;
    mediaParticipantId?: string;
    mediaTrackSid?: string;
    audioTrackSid?: string;
    currentUrl?: string;
  } | undefined;
  assert.equal(openedState?.status, "loading");
  assert.equal(openedState?.controllerParticipantId, "host");
  assert.equal(openedState?.executorSessionId, "remote-browser:browser-1");
  assert.equal(openedState?.executorInstanceId, "remote-browser:browser-1:instance:1");
  assert.equal(openedState?.frameStreamId, undefined);
  assert.equal(openedState?.mediaParticipantId, "remote-browser:browser-1:instance:1");
  assert.equal(openedState?.mediaTrackSid, undefined);
  assert.equal(openedState?.audioTrackSid, undefined);
  assert.equal(openedState?.currentUrl, "https://example.com/remote-browser-demo.html");

  const staleGeneration = patchRemoteBrowserExecutorState(opened.room, {
    commandId: "cmd-stale-generation",
    surfaceId: "debug-main",
    objectId: "browser-1",
    executorSessionId: "remote-browser:browser-1",
    executorInstanceId: "remote-browser:browser-1:instance:stale",
    patch: { type: "mark-publishing", mediaParticipantId: "remote-browser:browser-1", inputEventId: "executor:stale:1" },
    nowMs: 3
  });
  assert.equal(staleGeneration.result.accepted, false);
  assert.equal(staleGeneration.result.blockedReason, "invalid-patch");

  const publishing = patchRemoteBrowserExecutorState(opened.room, {
    commandId: "cmd-publishing",
    surfaceId: "debug-main",
    objectId: "browser-1",
    executorSessionId: "remote-browser:browser-1",
    executorInstanceId: "remote-browser:browser-1:instance:1",
    patch: {
      type: "mark-publishing",
      mediaParticipantId: "remote-browser:browser-1:instance:1",
      inputEventId: "executor:publishing:1"
    },
    nowMs: 3
  });
  assert.equal(publishing.result.accepted, true);
  assert.equal((publishing.room.mediaObjects.objects["browser-1"]?.state as { status?: string; streamUpdatedAtMs?: number } | undefined)?.status, "publishing");
  assert.equal((publishing.room.mediaObjects.objects["browser-1"]?.state as { streamUpdatedAtMs?: number } | undefined)?.streamUpdatedAtMs, 3);

  const active = patchRemoteBrowserExecutorState(publishing.room, {
    commandId: "cmd-browser-active",
    surfaceId: "debug-main",
    objectId: "browser-1",
    executorSessionId: "remote-browser:browser-1",
    executorInstanceId: "remote-browser:browser-1:instance:1",
    patch: {
      type: "mark-active",
      mediaParticipantId: "remote-browser:browser-1:instance:1",
      mediaTrackSid: "TR_VP",
      audioTrackSid: "TR_AUDIO",
      mediaSourceRect: { x: 12.345, y: 34.567, width: 640.111, height: 360.222, viewportWidth: 1280, viewportHeight: 720 },
      inputEventId: "executor:active:1"
    },
    nowMs: 4
  });
  assert.equal(active.result.accepted, true);
  const activeRemoteBrowserState = active.room.mediaObjects.objects["browser-1"]?.state as {
    status?: string;
    mediaTrackSid?: string;
    audioTrackSid?: string;
    mediaSourceRect?: { x: number; y: number; width: number; height: number; viewportWidth: number; viewportHeight: number };
    loadedAtMs?: number;
    streamStartedAtMs?: number;
  } | undefined;
  assert.equal(activeRemoteBrowserState?.status, "active");
  assert.equal(activeRemoteBrowserState?.mediaTrackSid, "TR_VP");
  assert.equal(activeRemoteBrowserState?.audioTrackSid, "TR_AUDIO");
  assert.deepEqual(activeRemoteBrowserState?.mediaSourceRect, { x: 12.35, y: 34.57, width: 640.11, height: 360.22, viewportWidth: 1280, viewportHeight: 720 });
  assert.equal(activeRemoteBrowserState?.loadedAtMs, 4);
  assert.equal(activeRemoteBrowserState?.streamStartedAtMs, 4);

  const staleInput = patchMediaObjectState(active.room, "host", {
    commandId: "cmd-input-stale-revision",
    surfaceId: "debug-main",
    objectId: "browser-1",
    expectedRevision: 0,
    patch: {
      type: "pointer",
      inputEventId: "host:pointer:1",
      event: {
        eventId: "host:pointer:1",
        roomId: "demo",
        surfaceId: "debug-main",
        objectId: "browser-1",
        participantId: "host",
        source: "mouse",
        kind: "click",
        uv: { u: 0.5, v: 0.5 },
        pixel: { x: 960, y: 540 },
        clientTimeMs: 3,
        seq: 1
      }
    },
    nowMs: 5
  });
  assert.equal(staleInput.result.accepted, true);
  assert.equal(staleInput.result.permission, "remote-browser.input");
  assert.equal((staleInput.room.mediaObjects.objects["browser-1"]?.state as { lastInputSeq?: number } | undefined)?.lastInputSeq, 1);

  const inputApplied = patchRemoteBrowserExecutorState(staleInput.room, {
    commandId: "cmd-input-applied",
    surfaceId: "debug-main",
    objectId: "browser-1",
    executorSessionId: "remote-browser:browser-1",
    executorInstanceId: "remote-browser:browser-1:instance:1",
    patch: {
      type: "mark-input-applied",
      input: {
        inputEventId: "host:pointer:1",
        inputType: "pointer",
        eventKind: "click",
        x: 640.123,
        y: 360.456,
        receivedAtMs: 5,
        appliedAtMs: 7,
        status: "applied",
        pageUrl: "https://example.com/remote-browser-demo.html",
        pageClosed: false,
        targetDetail: "target=VIDEO;events=pointermove:1"
      },
      inputEventId: "executor:input-applied:1"
    },
    nowMs: 7
  });
  assert.equal(inputApplied.result.accepted, true);
  assert.deepEqual((inputApplied.room.mediaObjects.objects["browser-1"]?.state as { lastExecutorInput?: unknown } | undefined)?.lastExecutorInput, {
    inputEventId: "host:pointer:1",
    inputType: "pointer",
    eventKind: "click",
    x: 640.12,
    y: 360.46,
    receivedAtMs: 5,
    appliedAtMs: 7,
    status: "applied",
    pageUrl: "https://example.com/remote-browser-demo.html",
    pageClosed: false,
    targetDetail: "target=VIDEO;events=pointermove:1",
    errorDetail: undefined
  });

  const adminRoom = joinRoom(inputApplied.room, "admin", { role: "admin" });
  const adminInput = patchMediaObjectState(adminRoom, "admin", {
    commandId: "cmd-admin-input",
    surfaceId: "debug-main",
    objectId: "browser-1",
    expectedRevision: inputApplied.result.revision ?? 5,
    patch: {
      type: "pointer",
      inputEventId: "admin:pointer:1",
      event: {
        eventId: "admin:pointer:1",
        roomId: "demo",
        surfaceId: "debug-main",
        objectId: "browser-1",
        participantId: "admin",
        source: "mouse",
        kind: "click",
        uv: { u: 0.5, v: 0.5 },
        pixel: { x: 960, y: 540 },
        clientTimeMs: 6,
        seq: 1
      }
    },
    nowMs: 6
  });
  assert.equal(adminInput.result.accepted, false);
  assert.equal(adminInput.result.blockedReason, "invalid-patch");

  const hostLeft = leaveRoom(adminRoom, "host");
  assert.equal(hostLeft.mediaObjects.surfaces["debug-main"]?.activeObjectId, null);
  assert.equal(hostLeft.mediaObjects.objects["browser-1"], undefined);
});

test("remote-browser snapshots keep the safe address and discard raw executor errors", () => {
  const hostRoom = joinRoom(createRoomState("demo"), "host", { role: "host" });
  const created = createMediaObject(hostRoom, "host", {
    commandId: "cmd-create-browser-failed",
    surfaceId: "debug-main",
    objectType: "remote-browser",
    objectId: "browser-failed",
    nowMs: 1
  });
  const opened = patchMediaObjectState(created.room, "host", {
    commandId: "cmd-open-browser-failed",
    surfaceId: "debug-main",
    objectId: "browser-failed",
    expectedRevision: 0,
    patch: {
      type: "open-url",
      url: "https://name:credential@example.com/remote-browser-demo.html?probe=query-marker#fragment-marker",
      inputEventId: "host:open-failed:1"
    },
    nowMs: 2
  });
  const failed = patchRemoteBrowserExecutorState(opened.room, {
    commandId: "cmd-browser-failed",
    surfaceId: "debug-main",
    objectId: "browser-failed",
    executorSessionId: "remote-browser:browser-failed",
    executorInstanceId: "remote-browser:browser-failed:instance:1",
    patch: {
      type: "mark-failed",
      errorCode: "viewport_capture_failed",
      errorDetail: "navigation failed at https://name:credential@example.com?probe=query-marker",
      inputEventId: "executor:failed:1"
    },
    nowMs: 3
  });

  assert.equal(failed.result.accepted, true);
  const failedState = failed.room.mediaObjects.objects["browser-failed"]?.state as { status?: string; errorCode?: string; errorDetail?: string; currentUrl?: string } | undefined;
  assert.equal(failedState?.status, "failed");
  assert.equal(failedState?.errorCode, "viewport_capture_failed");
  assert.equal(failedState?.errorDetail, undefined);
  assert.equal(failedState?.currentUrl, "https://example.com/remote-browser-demo.html");
});

test("remote-browser open-url binds the committed revision as a fresh executor instance, never the client event id", () => {
  type Room = ReturnType<typeof createRoomState>;
  const objectId = "browser-generation";
  const sessionId = `remote-browser:${objectId}`;
  const create = (): Room => createMediaObject(joinRoom(createRoomState("demo"), "host", { role: "host" }), "host", {
    commandId: "cmd-create-browser-generation",
    surfaceId: "debug-main",
    objectType: "remote-browser",
    objectId,
    nowMs: 1
  }).room;
  const revisionOf = (room: Room) => room.mediaObjects.objects[objectId]?.revision;
  const instanceOf = (room: Room) => (room.mediaObjects.objects[objectId]?.state as { executorInstanceId?: string } | undefined)?.executorInstanceId;
  const open = (room: Room, inputEventId: string, nowMs: number) => patchMediaObjectState(room, "host", {
    commandId: `cmd-open-generation-${nowMs}`,
    surfaceId: "debug-main",
    objectId,
    expectedRevision: revisionOf(room) ?? -1,
    patch: { type: "open-url", url: "https://example.com/remote-browser-demo.html", inputEventId },
    nowMs
  });
  const callback = (room: Room, executorInstanceId: string | undefined, inputEventId: string, nowMs: number) => patchRemoteBrowserExecutorState(room, {
    commandId: `cmd-callback-generation-${nowMs}`,
    surfaceId: "debug-main",
    objectId,
    executorSessionId: sessionId,
    executorInstanceId: executorInstanceId ?? "",
    patch: { type: "mark-publishing", mediaParticipantId: executorInstanceId ?? "", inputEventId },
    nowMs
  });

  // A -> B -> A: the reused client id still opens a third generation, and both earlier ones go stale.
  const openedA = open(create(), "host:open:A", 2);
  const openedB = open(openedA.room, "host:open:B", 3);
  const reopenedA = open(openedB.room, "host:open:A", 4);
  const opens = [openedA, openedB, reopenedA];
  assert.deepEqual(opens.map(({ result }) => result.accepted), [true, true, true]);
  const generations = opens.map(({ room }) => instanceOf(room));
  assert.equal(generations[0], `${sessionId}:instance:1`);
  assert.deepEqual(generations, opens.map(({ result }) => `${sessionId}:instance:${result.revision}`));
  assert.equal(new Set(generations).size, 3);
  for (const stale of [generations[0], generations[1]]) {
    const refused = callback(reopenedA.room, stale, "executor:stale:1", 5);
    assert.equal(refused.result.accepted, false);
    assert.equal(refused.result.blockedReason, "invalid-patch");
    assert.equal(revisionOf(refused.room), revisionOf(reopenedA.room));
  }
  assert.equal(callback(reopenedA.room, generations[2], "executor:current:1", 5).result.accepted, true);

  // A -> executor callback -> A with the same client id is accepted as a new open with its own generation.
  const firstOpen = open(create(), "host:open:same", 2);
  const published = callback(firstOpen.room, instanceOf(firstOpen.room), "executor:publishing:1", 3);
  assert.equal(published.result.accepted, true);
  const reopened = open(published.room, "host:open:same", 4);
  assert.equal(reopened.result.accepted, true);
  assert.equal(instanceOf(reopened.room), `${sessionId}:instance:${reopened.result.revision}`);
  assert.notEqual(instanceOf(reopened.room), instanceOf(firstOpen.room));
  assert.equal(callback(reopened.room, instanceOf(firstOpen.room), "executor:publishing:2", 5).result.accepted, false);

  // An immediate A -> A stays a duplicate: no revision, no new instance.
  const duplicate = open(firstOpen.room, "host:open:same", 3);
  assert.equal(duplicate.result.accepted, false);
  assert.equal(duplicate.result.blockedReason, "duplicate-input-event");
  assert.equal(duplicate.room, firstOpen.room);

  // The instance no longer grows with the client id.
  const longId = open(create(), "x".repeat(4096), 2);
  assert.equal(longId.result.accepted, true);
  assert.equal(instanceOf(longId.room), `${sessionId}:instance:1`);

  // A revision past the safe-integer range fails closed instead of repeating a generation.
  const fresh = create();
  const saturated: Room = {
    ...fresh,
    mediaObjects: {
      ...fresh.mediaObjects,
      objects: { ...fresh.mediaObjects.objects, [objectId]: { ...fresh.mediaObjects.objects[objectId]!, revision: Number.MAX_SAFE_INTEGER } }
    }
  };
  const overflowed = open(saturated, "host:open:overflow", 2);
  assert.equal(overflowed.result.accepted, false);
  assert.equal(overflowed.result.blockedReason, "invalid-patch");
  assert.equal(instanceOf(overflowed.room), undefined);
});

test("a stopped remote-browser instance never publishes again; only a new open starts the next one", () => {
  type Room = ReturnType<typeof createRoomState>;
  const objectId = "browser-stop";
  const sessionId = `remote-browser:${objectId}`;
  const created = createMediaObject(joinRoom(createRoomState("demo"), "host", { role: "host" }), "host", {
    commandId: "cmd-create-browser-stop", surfaceId: "debug-main", objectType: "remote-browser", objectId, nowMs: 1
  }).room;
  const open = (room: Room, nowMs: number) => patchMediaObjectState(room, "host", {
    commandId: `cmd-open-stop-${nowMs}`, surfaceId: "debug-main", objectId,
    expectedRevision: room.mediaObjects.objects[objectId]?.revision ?? -1,
    patch: { type: "open-url", url: "https://example.com/remote-browser-demo.html", inputEventId: `host:open:${nowMs}` }, nowMs
  });
  const executor = (room: Room, instanceId: string, patch: Parameters<typeof patchRemoteBrowserExecutorState>[1]["patch"], nowMs: number) =>
    patchRemoteBrowserExecutorState(room, {
      commandId: `cmd-executor-stop-${nowMs}`, surfaceId: "debug-main", objectId, executorSessionId: sessionId, executorInstanceId: instanceId, patch, nowMs
    });
  const statusOf = (room: Room) => (room.mediaObjects.objects[objectId]?.state as { status?: string } | undefined)?.status;
  const first = `${sessionId}:instance:1`;

  const opened = open(created, 2);
  // The media identity is the instance; the shared session address no longer publishes.
  assert.equal(executor(opened.room, first, { type: "mark-publishing", mediaParticipantId: sessionId, inputEventId: "executor:legacy:1" }, 3).result.accepted, false);
  const publishing = executor(opened.room, first, { type: "mark-publishing", mediaParticipantId: first, inputEventId: "executor:publishing:1" }, 3);
  assert.equal(publishing.result.accepted, true);
  const stopped = executor(publishing.room, first, { type: "mark-stopped", inputEventId: "executor:stopped:1" }, 4);
  assert.equal(stopped.result.accepted, true);
  assert.equal(statusOf(stopped.room), "stopped");

  for (const [nowMs, patch] of [
    [5, { type: "mark-publishing", mediaParticipantId: first, inputEventId: "executor:revive:1" }],
    [6, { type: "mark-active", mediaParticipantId: first, mediaTrackSid: "TR_VP", inputEventId: "executor:revive:2" }],
    [7, { type: "mark-failed", errorCode: "executor_crashed", inputEventId: "executor:revive:3" }]
  ] as const) {
    const refused = executor(stopped.room, first, patch, nowMs);
    assert.equal(refused.result.accepted, false, patch.type);
    assert.equal(statusOf(refused.room), "stopped", patch.type);
  }

  const reopened = open(stopped.room, 8);
  assert.equal(reopened.result.accepted, true);
  const second = `${sessionId}:instance:${reopened.result.revision}`;
  assert.notEqual(second, first);
  assert.equal(executor(reopened.room, first, { type: "mark-publishing", mediaParticipantId: first, inputEventId: "executor:old:1" }, 9).result.accepted, false);
  assert.equal(executor(reopened.room, second, { type: "mark-publishing", mediaParticipantId: second, inputEventId: "executor:new:1" }, 9).result.accepted, true);
});

test("leaveRoom clears owned active screen-share object", () => {
  const hostRoom = joinRoom(createRoomState("demo"), "host", { role: "host" });
  const created = createMediaObject(hostRoom, "host", {
    commandId: "cmd-create",
    surfaceId: "debug-main",
    objectType: "screen-share",
    objectId: "share-1",
    nowMs: 1
  });
  const left = leaveRoom(created.room, "host");
  assert.equal(left.mediaObjects.surfaces["debug-main"]?.activeObjectId, null);
  assert.equal(left.mediaObjects.objects["share-1"], undefined);
});

test("authority demotion retires only owned screen shares, frees surfaces and never resurrects them", () => {
  let room = joinRoom(joinRoom(createRoomState("demo"), "speaker", { role: "presenter" }), "other", { role: "host" });
  room = createMediaObject(room, "speaker", { commandId: "own", surfaceId: "debug-main", objectType: "screen-share", objectId: "own", nowMs: 1 }).room;
  room = createMediaObject(room, "other", { commandId: "foreign", surfaceId: "laptop-screen", objectType: "screen-share", objectId: "foreign", nowMs: 2 }).room;
  room = createMediaObject(room, "speaker", { commandId: "board", surfaceId: "whiteboard-wall", objectType: MARKDOWN_BOARD_OBJECT_TYPE, objectId: "board", nowMs: 3 }).room;
  assert.equal(Object.keys(room.mediaObjects.objects).length, 3);
  const next = joinRoom(room, "speaker", { role: "member" });
  assert.equal(next.mediaObjects.objects.own, undefined);
  assert.equal(next.mediaObjects.surfaces["debug-main"]!.activeObjectId, null);
  assert.deepEqual(next.mediaObjects.objects.foreign, room.mediaObjects.objects.foreign);
  assert.deepEqual(next.mediaObjects.objects.board, room.mediaObjects.objects.board);
  assert.equal(room.mediaObjects.surfaces["debug-main"]!.activeObjectId, "own", "original snapshot is immutable");
  assert.deepEqual(joinRoom(next, "speaker", { role: "member" }), next, "repeat reconciliation is idempotent");
  assert.equal(joinRoom(next, "speaker", { role: "presenter" }).mediaObjects.objects.own, undefined);
  assert.equal(createMediaObject(next, "speaker", { commandId: "denied", objectId: "denied", surfaceId: "debug-main", objectType: "screen-share", nowMs: 4 }).result.accepted, false);
});

for (const type of [PDF_PRESENTATION_OBJECT_TYPE, IMAGE_VIEWER_OBJECT_TYPE, VIDEO_PLAYER_OBJECT_TYPE, "remote-browser"]) {
  test(`permission loss retains the participant's ${type} room content`, () => {
    let room = joinRoom(createRoomState("demo"), "speaker", { role: "presenter" });
    room.mediaObjects.surfaces["debug-main"]!.allowedObjectTypes.push(type);
    const created = createMediaObject(room, "speaker", { commandId: "content", surfaceId: "debug-main", objectType: type, objectId: "content", nowMs: 1 });
    assert.equal(created.result.accepted, true);
    room = joinRoom(created.room, "speaker", { role: "member" });
    assert.deepEqual(room.mediaObjects.objects.content, created.room.mediaObjects.objects.content);
    assert.equal(room.mediaObjects.surfaces["debug-main"]!.activeObjectId, "content");
  });
}

test("host access retains a live share while a downgraded reconnect removes a grace-period share", () => {
  const room = createMediaObject(joinRoom(createRoomState("demo"), "speaker", { role: "host" }), "speaker",
    { commandId: "own", surfaceId: "debug-main", objectType: "screen-share", objectId: "own", nowMs: 1 }).room;
  assert.ok(joinRoom(room, "speaker", { role: "host" }).mediaObjects.objects.own);
  const absent = { ...room, participants: [] };
  const reconnected = joinRoom(absent, "speaker", { role: "member" });
  assert.equal(reconnected.mediaObjects.objects.own, undefined);
  assert.equal(reconnected.mediaObjects.surfaces["debug-main"]!.activeObjectId, null);
});
