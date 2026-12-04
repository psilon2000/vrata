import assert from "node:assert/strict";
import test from "node:test";
import { createServer, type ServerResponse } from "node:http";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { WebSocket } from "ws";
import { DEFAULT_PRIVATE_ROOM_MEDIA_MODES, getRoomPermissions } from "@vrata/shared-types";
import { startRoomStateService } from "./index.js";

test("real sockets apply a demotion before a delayed initial verification and reject conflicting authority", { timeout: 20_000 }, async () => {
  const previousEnv = { API_INTERNAL_URL: process.env.API_INTERNAL_URL, VRATA_INTERNAL_SERVICE_TOKEN: process.env.VRATA_INTERNAL_SERVICE_TOKEN };
  let revision = 5, conflict = false;
  let mediaPolicy = { revision: 0, modes: { ...DEFAULT_PRIVATE_ROOM_MEDIA_MODES } };
  let held: ServerResponse | undefined;
  const session = (sessionId: string, rev: number, elevated: boolean) => ({ tenantId: "tenant", roomId: "room", participantId: "speaker", identityId: "identity",
    displayName: "Speaker", authEpoch: 1, sessionId, expiresAtSeconds: Math.floor(Date.now() / 1000) + 600,
    authorityRevision: rev, role: elevated ? "presenter" : "member", permissions: getRoomPermissions(elevated ? "presenter" : "member"), mediaPolicy });
  const answer = (response: ServerResponse, body: unknown) => { response.writeHead(200, { "content-type": "application/json" }); response.end(JSON.stringify(body)); };
  const api = createServer((request, response) => {
    if (request.url === "/api/internal/document-surface-guard") { response.writeHead(404).end(); return; }
    let body = "";
    request.on("data", bytes => { body += String(bytes); });
    request.on("end", () => {
      const token = JSON.parse(body).sessionToken as string;
      if (token === "rs2.delayed" && !held) { held = response; return; }
      answer(response, session(token, revision, revision === 5 || conflict));
    });
  });
  api.listen(0, "127.0.0.1"); await once(api, "listening");
  process.env.API_INTERNAL_URL = `http://127.0.0.1:${(api.address() as { port: number }).port}`;
  process.env.VRATA_INTERNAL_SERVICE_TOKEN = "owned-authority-fixture";
  const server = startRoomStateService(0, { readIdentityPolicy: async () => ({ minimumProtocolVersion: 2, roomRequiresV2: true }) });
  await once(server, "listening");
  const origin = `ws://127.0.0.1:${(server.address() as { port: number }).port}`;
  const connections: WebSocket[] = [];
  const wait = async (predicate: () => boolean) => {
    for (let attempt = 0; attempt < 200; attempt++) { if (predicate()) return; await delay(10); }
    assert.fail("socket_authority_condition_timeout");
  };
  const connect = async (token: string) => {
    const socket = new WebSocket(`${origin}?roomId=room&participantId=speaker&accessToken=${token}`);
    connections.push(socket);
    const messages: Array<{ type: string; room?: { participants: Array<{ role: string }>; mediaObjects: { objects: Record<string, unknown>; surfaces: Record<string, { activeObjectId: string | null }> } }; result?: { accepted: boolean; commandId: string } }> = [];
    socket.on("message", bytes => { messages.push(JSON.parse(String(bytes))); });
    await once(socket, "open"); return { socket, messages };
  };
  try {
    const first = await connect("rs2.first");
    await wait(() => first.messages.some(message => message.type === "room_state"));
    const startVideo = (commandId: string) => first.socket.send(JSON.stringify({
      type: "surface_create_object", commandId, surfaceId: "debug-main", objectType: "video-player", probeOnly: false
    }));
    startVideo("video-disabled");
    await wait(() => first.messages.some(message => message.result?.commandId === "video-disabled"));
    assert.equal(first.messages.find(message => message.result?.commandId === "video-disabled")?.result?.accepted, false);
    mediaPolicy = { revision: 1, modes: { ...mediaPolicy.modes, video: true } };
    startVideo("video-enabled");
    await wait(() => first.messages.some(message => message.result?.commandId === "video-enabled"));
    assert.equal(first.messages.find(message => message.result?.commandId === "video-enabled")?.result?.accepted, true);
    mediaPolicy = { revision: 2, modes: { ...mediaPolicy.modes, video: false } };
    const afterDisable = first.messages.length;
    await wait(() => first.messages.slice(afterDisable).some(message => message.room?.mediaObjects.surfaces["debug-main"]?.activeObjectId === null));
    first.socket.send(JSON.stringify({ type: "surface_create_object", commandId: "create", surfaceId: "debug-main", objectType: "screen-share", probeOnly: false }));
    await wait(() => first.messages.some(message => message.result?.commandId === "create"));
    assert.equal(first.messages.find(message => message.result?.commandId === "create")!.result!.accepted, true);
    const delayed = await connect("rs2.delayed"); await wait(() => !!held);
    revision = 6;
    // No client role poll or voluntary stop: idle authority polling performs the retirement.
    await wait(() => first.messages.some(message => message.room?.participants[0]?.role === "member"
      && message.room.mediaObjects.surfaces["debug-main"]!.activeObjectId === null));
    answer(held!, session("rs2.delayed", 5, true));
    await wait(() => delayed.messages.some(message => message.type === "room_state"));
    const admitted = delayed.messages.find(message => message.type === "room_state")!.room!;
    assert.equal(admitted.participants[0]!.role, "member"); assert.equal(Object.keys(admitted.mediaObjects.objects).length, 0);
    delayed.socket.send(JSON.stringify({ type: "surface_create_object", commandId: "stale-create", surfaceId: "debug-main", objectType: "screen-share", probeOnly: false }));
    await wait(() => delayed.messages.some(message => message.result?.commandId === "stale-create"));
    assert.equal(delayed.messages.find(message => message.result?.commandId === "stale-create")!.type, "access_denied");
    const closed = once(first.socket, "close"); conflict = true;
    first.socket.send(JSON.stringify({ type: "surface_create_object", commandId: "conflict", surfaceId: "debug-main", objectType: "screen-share", probeOnly: false }));
    assert.equal((await closed)[0], 1013);
    assert.equal(first.messages.some(message => message.result?.commandId === "conflict"), false);
  } finally {
    held?.end();
    for (const socket of connections) socket.terminate();
    await new Promise<void>(resolve => server.close(() => resolve()));
    api.closeAllConnections(); await new Promise<void>(resolve => api.close(() => resolve()));
    for (const [name, value] of Object.entries(previousEnv)) { if (value === undefined) delete process.env[name]; else process.env[name] = value; }
  }
});

test("room admin revocation: sockets fence applying commands and never rebase queued commands onto a new assignment", { timeout: 20_000 }, async () => {
  const firstAssignment = "00000000-0000-4000-8000-000000000001";
  const nextAssignment = "00000000-0000-4000-8000-000000000002";
  let assignmentId: string | undefined = firstAssignment;
  let roomAdministratorRevision = 1;
  let assignmentOnlyRevoked = false;
  const sceneEffectVersionId = "published-version";
  const previousEnv = { API_INTERNAL_URL: process.env.API_INTERNAL_URL, VRATA_INTERNAL_SERVICE_TOKEN: process.env.VRATA_INTERNAL_SERVICE_TOKEN };
  const effects: Array<{ permission: string; authority: { roomAdministratorAssignmentId: string } }> = [];
  let holdNextEffect = false;
  let releaseHeldEffect: (() => void) | undefined;
  const json = (response: ServerResponse, status: number, body: unknown) =>
    response.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
  const api = createServer((request, response) => {
    let bytes = "";
    request.setEncoding("utf8").on("data", chunk => { bytes += chunk; });
    request.on("end", () => {
      const body = JSON.parse(bytes);
      if (request.url === "/api/internal/identity-session/verify") {
        if (body.sessionToken === "rs2.assignment-only" && assignmentOnlyRevoked) return json(response, 401, {});
        return json(response, 200, { tenantId: "tenant", roomId: "room", participantId: body.participantId, identityId: `identity-${body.participantId}`,
          displayName: "Administrator", authEpoch: 1, sessionId: body.sessionToken, expiresAtSeconds: Math.floor(Date.now() / 1000) + 600,
          authorityRevision: 5, role: "member", permissions: getRoomPermissions("member"), roomAdministratorRevision,
          roomAdministratorAssignmentId: assignmentId, sceneEffectVersionId,
          ...(body.sessionToken === "rs2.assignment-only" ? { roomAdministratorAdmission: true } : {}),
          ...(body.includeSceneContext ? { sceneEffectSwitches: { versionId: sceneEffectVersionId, switches: [{ id: "hearth", enabled: false }] } } : {}) });
      }
      assert.equal(request.url, "/api/internal/document-surface-guard");
      if (body.action === "observe" || body.action === "activate") {
        return json(response, 200, { generation: body.action === "observe" ? "0" : "1" });
      }
      const effect = body.delegatedEffect;
      if (effect) effects.push(effect);
      const finish = () => effect && effect.authority.roomAdministratorAssignmentId !== assignmentId
        ? json(response, 409, { status: "administrator_denied" })
        : json(response, 200, { status: body.action === "authorize-administrator" ? "authorized" : "marked" });
      if (effect && holdNextEffect) { holdNextEffect = false; releaseHeldEffect = finish; return; }
      finish();
    });
  });
  api.listen(0, "127.0.0.1");
  await once(api, "listening");
  process.env.API_INTERNAL_URL = `http://127.0.0.1:${(api.address() as { port: number }).port}`;
  process.env.VRATA_INTERNAL_SERVICE_TOKEN = "owned-delegation-fixture";
  const server = startRoomStateService(0, { readIdentityPolicy: async () => ({ minimumProtocolVersion: 2, roomRequiresV2: true }) });
  await once(server, "listening");
  const url = `ws://127.0.0.1:${(server.address() as { port: number }).port}?roomId=room`;
  const socket = new WebSocket(`${url}&participantId=actor&accessToken=rs2.fixture`);
  let deniedAdmissionSocket: WebSocket | undefined;
  let assignmentOnlySocket: WebSocket | undefined;
  const messages: Array<{ type: string; reliableState?: { avatarId: string }; room?: { seatOccupancy: Record<string, string>;
    participants: { role: string; permissions: string[]; displayName: string }[];
    sceneEffectSwitches?: { switches: { id: string; enabled: boolean }[] } }; result?: {
    commandId: string; accepted: boolean; blockedReason?: string; objectId?: string; revision?: number
  } }> = [];
  socket.on("message", bytes => { messages.push(JSON.parse(String(bytes))); });
  const wait = async (predicate: () => boolean) => {
    for (let attempt = 0; attempt < 200; attempt++) { if (predicate()) return; await delay(10); }
    assert.fail("administrator_socket_condition_timeout");
  };
  const send = (body: object) => socket.send(JSON.stringify({ surfaceId: "debug-main", ...body }));
  const sceneSwitch = (enabled: boolean, versionId = sceneEffectVersionId) => send({ type: "scene_effect_set", versionId, effectId: "hearth", enabled });
  const switchEnabled = () => messages.filter(message => message.room?.sceneEffectSwitches).at(-1)?.room?.sceneEffectSwitches?.switches[0].enabled;
  const result = async (id: string) => {
    await wait(() => messages.some(message => message.result?.commandId === id));
    return messages.find(message => message.result?.commandId === id)!.result!;
  };
  try {
    await wait(() => messages.some(message => message.type === "room_state"));
    const [participant] = messages.find(message => message.type === "room_state")!.room!.participants;
    assert.equal(participant.role, "member");
    assert.deepEqual(participant.permissions, getRoomPermissions("member"));
    send({ type: "surface_set_media_audio", commandId: "audio", enabled: true });
    assert.equal((await result("audio")).blockedReason, "missing-permission");
    assert.equal(effects.length, 0);

    sceneSwitch(true, "previous-version");
    send({ type: "surface_set_media_audio", commandId: "after-wrong-scene", enabled: true });
    await result("after-wrong-scene");
    assert.equal(switchEnabled(), false);
    assert.equal(effects.length, 0);
    sceneSwitch(true);
    await wait(() => switchEnabled() === true);
    assert.equal(effects.shift()?.permission, "room.join");

    send({ type: "surface_create_object", commandId: "create", objectType: "whiteboard", probeOnly: false });
    const created = await result("create");
    assert.equal(created.accepted, true);
    const objectId = created.objectId;
    assert.ok(objectId);
    const clear = (commandId: string, revision: number) => send({ type: "surface_patch_object_state", commandId, objectId,
      expectedRevision: revision, patch: { type: "clear", inputEventId: commandId } });
    clear("first-clear", 0);
    const cleared = await result("first-clear");
    assert.equal(cleared.accepted, true);
    const revision = cleared.revision!;

    holdNextEffect = true;
    clear("held-clear", revision);
    await wait(() => !!releaseHeldEffect);
    send({ type: "surface_stop_object", commandId: "queued-stop", objectId, expectedRevision: revision });
    sceneSwitch(false);
    // Let room-state receive the stop while its dispatch queue is blocked at the first command's effect.
    await new Promise<void>(resolve => { socket.once("pong", () => resolve()); socket.ping(); });
    assignmentId = nextAssignment;
    roomAdministratorRevision = 3;
    releaseHeldEffect!();
    assert.equal((await result("held-clear")).blockedReason, "missing-permission");
    assert.equal((await result("queued-stop")).blockedReason, "missing-permission");
    assert.deepEqual(effects.map(effect => [effect.permission, effect.authority.roomAdministratorAssignmentId]),
      [["surface.create-object", firstAssignment], ["whiteboard.clear", firstAssignment], ["whiteboard.clear", firstAssignment]]);
    clear("fresh-clear", revision);
    const fresh = await result("fresh-clear");
    assert.equal(fresh.accepted, true, "neither queued effect changed the object or its revision");
    assert.equal(effects.at(-1)?.authority.roomAdministratorAssignmentId, nextAssignment);
    assert.equal(switchEnabled(), true, "a queued scene switch cannot use the new assignment");
    sceneSwitch(false);
    await wait(() => switchEnabled() === false);
    assert.equal(effects.at(-1)?.authority.roomAdministratorAssignmentId, nextAssignment);
    send({ type: "surface_stop_object", commandId: "fresh-stop", objectId, expectedRevision: fresh.revision });
    assert.equal((await result("fresh-stop")).accepted, true);

    send({ type: "surface_create_object", commandId: "second-board", objectType: "whiteboard", probeOnly: false });
    const secondBoard = await result("second-board");
    assert.equal(secondBoard.accepted, true);

    releaseHeldEffect = undefined;
    holdNextEffect = true;
    deniedAdmissionSocket = new WebSocket(`${url}&participantId=late&accessToken=rs2.assignment-only`);
    const admissionDenied = once(deniedAdmissionSocket, "close");
    const leakedMessages: string[] = [];
    deniedAdmissionSocket.on("message", bytes => { leakedMessages.push(JSON.parse(String(bytes)).type); });
    await wait(() => !!releaseHeldEffect);
    assert.equal(effects.at(-1)?.permission, "room.join");
    assignmentId = undefined;
    releaseHeldEffect!();
    assert.equal((await admissionDenied)[0], 1008);
    assert.ok(!leakedMessages.includes("room_state"));

    const lateMutations = [
      { type: "seat_claim", seatId: "seat-after-revocation", commandId: "late-seat" },
      { type: "participant_update", participant: { displayName: "Unpublished presence" } },
      { type: "avatar_reliable_state", reliableState: { participantId: "assignment-only", avatarId: "unpublished-avatar",
        recipeVersion: 1, inputMode: "desktop", seated: false, muted: false, audioActive: true, updatedAt: new Date(0).toISOString() } }
    ];
    for (const mutation of lateMutations) {
      assignmentId = nextAssignment;
      assignmentOnlyRevoked = false;
      roomAdministratorRevision++;
      assignmentOnlySocket = new WebSocket(`${url}&participantId=assignment-only-${mutation.type}&accessToken=rs2.assignment-only`);
      await new Promise<void>((resolve, reject) => {
        assignmentOnlySocket!.once("error", reject);
        assignmentOnlySocket!.on("message", bytes => { if (JSON.parse(String(bytes)).type === "room_state") resolve(); });
      });
      const closed = once(assignmentOnlySocket, "close");
      releaseHeldEffect = undefined;
      holdNextEffect = true;
      assignmentOnlySocket.send(JSON.stringify(mutation));
      await wait(() => !!releaseHeldEffect);
      assert.equal(effects.at(-1)?.permission, "room.join");
      assignmentOnlyRevoked = true;
      assignmentId = undefined;
      roomAdministratorRevision++;
      releaseHeldEffect!();
      assert.equal((await closed)[0], 1008);
    }
    assert.ok(!messages.some(message => message.room?.seatOccupancy["seat-after-revocation"]));
    assert.ok(!messages.some(message => message.room?.participants.some(participant => participant.displayName === "Unpublished presence")));
    assert.ok(!messages.some(message => message.reliableState?.avatarId === "unpublished-avatar"));
    sceneSwitch(true);
    send({ type: "surface_stop_object", commandId: "after-revocation", objectId: secondBoard.objectId, expectedRevision: 0 });
    assert.equal((await result("after-revocation")).blockedReason, "missing-permission");
    assert.equal(switchEnabled(), false);
    const beforeDraw = effects.length;
    send({ type: "surface_patch_object_state", commandId: "member-draw", objectId: secondBoard.objectId, expectedRevision: 0,
      patch: { type: "append-stroke", inputEventId: "member-draw", stroke: {
        strokeId: "stroke", tool: "pen", color: "#2563eb", width: 4, points: [{ u: 0.1, v: 0.2, t: 10 }]
      } } });
    assert.equal((await result("member-draw")).accepted, true, "independent member drawing is preserved");
    assert.equal(effects.length, beforeDraw);
  } finally {
    socket.terminate();
    deniedAdmissionSocket?.terminate();
    assignmentOnlySocket?.terminate();
    api.closeAllConnections();
    await Promise.all([new Promise<void>(resolve => server.close(() => resolve())), new Promise<void>(resolve => api.close(() => resolve()))]);
    for (const [name, value] of Object.entries(previousEnv)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
});
