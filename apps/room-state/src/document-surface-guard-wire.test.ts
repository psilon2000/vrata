import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer, type Server } from "node:http";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { getRoomPermissions } from "@vrata/shared-types";
import { WebSocket } from "ws";
import { startRoomStateService } from "./index.js";
import { createDocumentSurfaceGuard, SurfaceHandlerReplaced, surfaceGuardInternalPath } from "./document-surface-guard.js";

const token = "local-surface-guard-wire";
const roomId = "guarded-wire-room";
const surfaceId = "debug-main";
const sceneEffectVersionId = "guarded-wire-scene";

interface Mark {
  action: string;
  generation: string;
  ordinal: string;
  changes: Array<{ surfaceId: string; stamp: string; previousStamp: string;
    cleanupBinding?: string;
    transition?: { kind: "create" | "stop"; commandId: string; objectId: string; documentId: string | null };
    selection?: { assignment: string; documentId: string; checksum: string; actorId: string; objectId: string } }>;
}
interface Message {
  type: string;
  result?: { commandId: string; objectId: string; accepted: boolean; revision: number; blockedReason?: string };
  room?: {
    participants: Array<{ participantId: string }>;
    mediaObjects: { surfaces: Record<string, { activeObjectId: string | null }>; objects: Record<string, { state: { documentId?: string } }> };
    sceneEffectSwitches?: { switches: Array<{ enabled: boolean }> };
  };
}

async function waitFor<T>(read: () => T | undefined, description: string, maxWaitMs = 3000): Promise<T> {
  const deadline = Date.now() + maxWaitMs;
  for (;;) {
    const value = read();
    if (value !== undefined) return value;
    assert.ok(Date.now() < deadline, description);
    await delay(10);
  }
}

async function origin(server: Server) {
  if (!server.listening) await once(server, "listening");
  return `http://127.0.0.1:${(server.address() as { port: number }).port}`;
}

async function fixture(t: TestContext, administratorAssignmentId?: string) {
  const marks: Mark[] = [];
  let current = "0";
  let instanceId: string | undefined;
  let hold: { seen?: Mark; release?: () => void } | undefined;
  let rejectSelect = false;
  let rejectedCleanupBinding: string | undefined;
  let failuresRemaining = 0;
  let loseDocumentReply = false;
  const authority = createServer((request, response) => {
    void (async () => {
      assert.equal(request.headers["x-vrata-internal-token"], token);
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(chunk);
      const input = JSON.parse(Buffer.concat(chunks).toString()) as {
        action: string; observedGeneration?: string; instanceId?: string; participantId: string; sessionToken: string;
      } & Mark;
      const send = (status: number, value: unknown) =>
        response.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(value));
      if (administratorAssignmentId && request.url === "/api/internal/identity-session/verify") {
        const { participantId, sessionToken } = input;
        send(200, {
          roomId, participantId, tenantId: "tenant", identityId: `identity-${participantId}`, sessionId: sessionToken,
          displayName: participantId, authEpoch: 1, expiresAtSeconds: Math.floor(Date.now() / 1000) + 60,
          authorityRevision: 0, role: "member", permissions: getRoomPermissions("member"), roomAdministratorRevision: 1,
          roomAdministratorAssignmentId: participantId === "delegate" ? administratorAssignmentId : undefined,
          sceneEffectVersionId, sceneEffectSwitches: { versionId: sceneEffectVersionId, switches: [{ id: "hearth", enabled: false }] }
        });
        return;
      }
      assert.equal(request.url, surfaceGuardInternalPath);
      if (input.action === "observe") { send(200, { generation: current }); return; }
      if (input.action === "activate") {
        if (instanceId !== input.instanceId && input.observedGeneration !== current) {
          send(409, { error: "surface_handler_replaced" });
          return;
        }
        if (instanceId !== input.instanceId) {
          current = String(Number(current) + 1);
          instanceId = input.instanceId;
        }
        send(200, { generation: current });
        return;
      }
      assert.equal(input.action, "delegatedEffect" in input ? "mark-administrator" : "mark");
      marks.push(input);
      if (hold) {
        const pending = hold;
        hold = undefined;
        pending.seen = input;
        await new Promise<void>(resolve => { pending.release = resolve; });
      }
      if (input.generation !== current) { send(409, { status: "stale" }); return; }
      if (rejectSelect && input.changes.some(change => change.selection)) { send(409, { status: "selection_changed" }); return; }
      if (rejectedCleanupBinding && input.changes.some(change => change.cleanupBinding === rejectedCleanupBinding)) {
        send(409, { status: "selection_changed" }); return;
      }
      if (failuresRemaining > 0) {
        failuresRemaining -= 1;
        send(503, { error: "temporarily_unavailable" });
        return;
      }
      if (loseDocumentReply && input.changes.some(change => change.selection || (change.transition?.kind === "stop" && change.transition.documentId))) {
        loseDocumentReply = false;
        response.destroy();
        return;
      }
      send(200, { status: "marked" });
    })().catch(() => response.writeHead(500).end());
  }).listen(0, "127.0.0.1");

  const env = { API_INTERNAL_URL: await origin(authority), VRATA_INTERNAL_SERVICE_TOKEN: token, VRATA_DEV_ROLE_QUERY: "true" };
  const prior = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]));
  Object.assign(process.env, env);
  const services: Server[] = [];
  const sockets: WebSocket[] = [];
  const holds: NonNullable<typeof hold>[] = [];
  t.after(async () => {
    for (const pending of holds) pending.release?.();
    for (const socket of sockets) socket.terminate();
    await Promise.all([...services, authority].map(service => new Promise<void>(resolve => service.close(() => resolve()))));
    for (const [key, value] of Object.entries(prior)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
  });
  async function service() {
    const server = startRoomStateService(0, { readIdentityPolicy: async () => ({
      minimumProtocolVersion: administratorAssignmentId ? 2 : 1, roomRequiresV2: !!administratorAssignmentId
    }) });
    services.push(server);
    return origin(server);
  }
  async function connect(base: string, participantId: string) {
    const access = administratorAssignmentId ? `accessToken=rs2.${participantId}` : "role=host";
    const socket = new WebSocket(`${base.replace("http:", "ws:")}?roomId=${roomId}&participantId=${participantId}&${access}`);
    sockets.push(socket);
    const messages: Message[] = [];
    socket.on("message", data => messages.push(JSON.parse(String(data))));
    await waitFor(() => messages.find(message => message.type === "room_state"), "room admission");
    const send = (commandId: string, command: object) => socket.send(JSON.stringify({ commandId, surfaceId, ...command }));
    const result = (commandId: string) => waitFor(() => messages.find(message => message.result?.commandId === commandId)?.result, commandId);
    const latestRoom = () => messages.filter(message => message.room).at(-1)?.room;
    const active = () => latestRoom()?.mediaObjects.surfaces[surfaceId].activeObjectId;
    return { socket, send, result, active, latestRoom };
  }
  const read = async (base: string) => {
    const response = await fetch(`${base}${surfaceGuardInternalPath}?roomId=${roomId}&surfaceId=${surfaceId}`,
      { headers: { "x-vrata-internal-token": token }, signal: AbortSignal.timeout(6000) });
    assert.equal(response.status, 200);
    return response.json() as Promise<{ stamp: string; generation: string; object: { objectId: string; documentId: string | null } | null }>;
  };
  const pauseNextMark = () => {
    const pending: NonNullable<typeof hold> = {};
    hold = pending;
    holds.push(pending);
    return waitFor(() => pending.release && pending, "next mark is held");
  };
  return { marks, service, connect, read, pauseNextMark,
    rejectSelect: () => { rejectSelect = true; },
    rejectCleanup: (binding: string) => { rejectedCleanupBinding = binding; },
    failMarks(count: number) { failuresRemaining = count; },
    loseNextDocumentReply() { loseDocumentReply = true; }
  };
}

test("an accepted delegated scene switch publishes after the initiating socket closes", async t => {
  const f = await fixture(t, randomUUID());
  const base = await f.service();
  const delegate = await f.connect(base, "delegate");
  const observer = await f.connect(base, "observer");
  const switchEnabled = () => observer.latestRoom()?.sceneEffectSwitches?.switches[0]?.enabled;
  assert.equal(switchEnabled(), false);
  const waiting = f.pauseNextMark();
  delegate.send("switch", { type: "scene_effect_set", versionId: sceneEffectVersionId, effectId: "hearth", enabled: true });
  const pending = await waiting;
  const closing = once(delegate.socket, "close");
  delegate.socket.close();
  await closing;
  pending.release!();
  await waitFor(() => switchEnabled() || undefined, "observer sees the accepted scene switch");
});

for (const losesReply of [false, true]) {
  test(`delegated document selection publishes after disconnect ${losesReply ? "and a lost receipt" : "with an acknowledged receipt"}`, async t => {
    const f = await fixture(t, randomUUID());
    const base = await f.service();
    const delegate = await f.connect(base, "delegate");
    const observer = await f.connect(base, "observer");
    delegate.send("create", { type: "surface_create_object", objectType: "pdf-presentation", probeOnly: false });
    const created = await delegate.result("create");
    assert.equal(created.accepted, true);
    const select = { type: "surface_patch_object_state", objectId: created.objectId, expectedRevision: created.revision,
      patch: { type: "select-document", documentId: "document-a", filename: "A.pdf", checksum: `sha256:${"a".repeat(64)}`,
        pageCount: 2, inputEventId: "select-input" } };
    delegate.send("unconfirmed-select", select);
    assert.equal((await delegate.result("unconfirmed-select")).accepted, false);
    assert.equal((await f.read(base)).object?.documentId, null);

    const waiting = f.pauseNextMark();
    if (losesReply) f.loseNextDocumentReply();
    delegate.send(`vrata-bind:${randomUUID()}`, select);
    const pending = await waiting;
    assert.equal(pending.seen!.changes[0]?.selection?.documentId, "document-a");
    const closing = once(delegate.socket, "close");
    delegate.socket.close();
    await closing;
    pending.release!();

    await waitFor(() => observer.latestRoom()?.mediaObjects.objects[created.objectId]?.state.documentId, "observer sees the approved document");
    const confirmed = await f.read(base);
    assert.deepEqual([confirmed.stamp, confirmed.object?.documentId], [pending.seen!.changes[0]!.stamp, "document-a"]);
    assert.deepEqual(f.marks.filter(mark => mark.changes.some(change => change.selection)),
      losesReply ? [pending.seen, pending.seen] : [pending.seen]);
  });
}

test("a delegated document stop publishes after disconnect and a lost receipt", async t => {
  const f = await fixture(t, randomUUID());
  const base = await f.service();
  const delegate = await f.connect(base, "delegate");
  const observer = await f.connect(base, "observer");
  delegate.send("create", { type: "surface_create_object", objectType: "pdf-presentation", probeOnly: false });
  const created = await delegate.result("create");
  const selectId = `vrata-bind:${randomUUID()}`;
  delegate.send(selectId, { type: "surface_patch_object_state", objectId: created.objectId, expectedRevision: created.revision,
    patch: { type: "select-document", documentId: "document-a", filename: "A.pdf", checksum: `sha256:${"a".repeat(64)}`,
      pageCount: 2, inputEventId: "select-input" } });
  const selected = await delegate.result(selectId);
  assert.equal(selected.accepted, true);

  const waiting = f.pauseNextMark();
  f.loseNextDocumentReply();
  delegate.send("stop", { type: "surface_stop_object", objectId: created.objectId, expectedRevision: selected.revision });
  const pending = await waiting;
  assert.equal(pending.seen!.changes[0]?.transition?.documentId, "document-a");
  const closing = once(delegate.socket, "close");
  delegate.socket.close();
  await closing;
  pending.release!();
  await waitFor(() => observer.active() === null || undefined, "observer sees the approved stop");
  assert.equal((await f.read(base)).stamp, pending.seen!.changes[0]?.stamp);
  assert.deepEqual(f.marks.filter(mark => mark.changes.some(change => change.transition?.kind === "stop")), [pending.seen, pending.seen]);
});

test("legacy WebSocket commands persist before observation; guarded selection refuses a replaced binding", async t => {
  const f = await fixture(t);
  const base = await f.service();
  const host = await f.connect(base, "host");
  const initial = await f.read(base);
  assert.equal(initial.object, null);
  const waiting = f.pauseNextMark();
  host.send("legacy-create", { type: "surface_create_object", objectType: "pdf-presentation", probeOnly: false });
  const pending = await waiting;
  assert.equal(host.active(), null, "object has not been broadcast while its mark is unconfirmed");
  const change = pending.seen!.changes.find(item => item.surfaceId === surfaceId)!;
  assert.equal(change.previousStamp, initial.stamp);
  pending.release!();
  const created = await host.result("legacy-create");
  const now = await f.read(base);
  assert.equal(change.transition?.objectId, created.objectId);
  assert.deepEqual([now.stamp, now.object?.objectId], [change.stamp, created.objectId]);

  f.rejectSelect();
  const assignment = randomUUID();
  const select = { type: "surface_patch_object_state", objectId: created.objectId, expectedRevision: 0,
    patch: { type: "select-document", documentId: "document-a", filename: "A.pdf", checksum: `sha256:${"a".repeat(64)}`,
      pageCount: 2, inputEventId: "select-input" } };
  const command = `vrata-bind:${assignment}`;
  host.send(command, select);
  assert.deepEqual([(await host.result(command)).accepted, (await host.result(command)).blockedReason], [false, "revision-mismatch"]);
  assert.equal((await f.read(base)).object?.documentId, null);
  assert.equal(f.marks.at(-1)?.changes[0]?.selection?.assignment, assignment);
  host.send("vrata-bind:undefined", select);
  assert.equal((await host.result("vrata-bind:undefined")).blockedReason, "invalid-patch");
  assert.equal((await f.read(base)).object?.documentId, null, "a malformed guarded command cannot fall back to legacy");
  host.send("legacy-select", select);
  assert.equal((await host.result("legacy-select")).accepted, true);
  assert.equal((await f.read(base)).object?.documentId, "document-a");
  assert.equal(f.marks.at(-1)?.changes[0]?.selection, undefined);

  host.send("stop-pdf", { type: "surface_stop_object", objectId: created.objectId, expectedRevision: 1 });
  assert.equal((await host.result("stop-pdf")).accepted, true);
  host.send("board", { type: "surface_create_object", objectType: "whiteboard", probeOnly: false });
  const board = await host.result("board");
  const count = f.marks.length;
  host.send("stroke", { type: "surface_patch_object_state", objectId: board.objectId, expectedRevision: 0,
    patch: { type: "append-stroke", inputEventId: "stroke-input",
      stroke: { strokeId: "stroke", participantId: "host", tool: "pen", color: "#2563eb", width: 4, points: [{ u: 0.2, v: 0.3, t: 10 }] } } });
  assert.equal((await host.result("stroke")).accepted, true);
  assert.equal(f.marks.length, count, "an ordinary stroke never reaches the guard API");
  host.send("clear", { type: "surface_patch_object_state", objectId: board.objectId, expectedRevision: 1,
    patch: { type: "clear", inputEventId: "clear-input" } });
  assert.equal((await host.result("clear")).accepted, true);
  assert.equal(f.marks.length, count + 1, "clearing the whole board is a content transition");
});

test("cleanup WS stop needs the exact revision and a confirmed database condition", async t => {
  const f = await fixture(t);
  const base = await f.service();
  const creator = await f.connect(base, "host");
  const viewer = await f.connect(base, "viewer");
  creator.send("create-blank", { type: "surface_create_object", objectType: "pdf-presentation", probeOnly: false });
  const created = await creator.result("create-blank");
  const stop = { type: "surface_stop_object", objectId: created.objectId, expectedRevision: created.revision };
  const stale = randomUUID();
  f.rejectCleanup(stale);
  const markCount = f.marks.length;
  creator.send("vrata-cleanup:malformed", stop);
  assert.equal((await creator.result("vrata-cleanup:malformed")).accepted, false);
  const missingRevision = `vrata-cleanup:${randomUUID()}`;
  creator.send(missingRevision, { ...stop, expectedRevision: undefined });
  assert.equal((await creator.result(missingRevision)).accepted, false);
  assert.equal(f.marks.length, markCount);

  const rejected = `vrata-cleanup:${stale}`;
  creator.send(rejected, stop);
  assert.equal((await creator.result(rejected)).accepted, false);
  assert.equal(f.marks.at(-1)?.changes[0]?.cleanupBinding, stale);
  assert.equal((await f.read(base)).object?.objectId, created.objectId);
  assert.equal(viewer.active(), created.objectId);

  const fresh = `vrata-cleanup:${randomUUID()}`;
  creator.send(fresh, stop);
  assert.equal((await creator.result(fresh)).accepted, true);
  await waitFor(() => viewer.active() === null ? true : undefined, "viewer observes the confirmed stop");
  assert.equal((await f.read(base)).object, null);
});

test("closed sockets never publish pending mutation; the next snapshot clears a mark with newer ordinal", async t => {
  const f = await fixture(t);
  const base = await f.service();
  const host = await f.connect(base, "host");
  const observer = await f.connect(base, "observer");
  const initial = await f.read(base);
  const waiting = f.pauseNextMark();
  host.send("abandoned-create", { type: "surface_create_object", objectType: "pdf-presentation", probeOnly: false });
  const pending = await waiting;
  const closing = once(host.socket, "close");
  host.socket.close();
  await closing;
  pending.release!();
  const resynchronized = await f.read(base);
  assert.equal(observer.active(), null);
  assert.equal(resynchronized.object, null);
  assert.notEqual(resynchronized.stamp, initial.stamp);
  assert.notEqual(resynchronized.stamp, pending.seen!.changes[0]!.stamp);
  assert.ok(BigInt(f.marks.at(-1)!.ordinal) > BigInt(pending.seen!.ordinal));

  const replacement = await f.service();
  await f.connect(replacement, "new-host");
  assert.notEqual((await f.read(replacement)).generation, resynchronized.generation);
  const retired = once(observer.socket, "close");
  observer.send("old-create", { type: "surface_create_object", objectType: "pdf-presentation", probeOnly: false });
  assert.equal((await retired)[0], 1012);
  assert.equal(observer.active(), null, "the replaced server cannot start another object");
  const late = new WebSocket(`${base.replace("http:", "ws:")}?roomId=${roomId}&participantId=late-host&role=host`);
  assert.equal((await once(late, "close"))[0], 1012, "known replaced server rejects new admission even without a content change");
});

test("disconnect cleanup resumes after two failed marks", async t => {
  const f = await fixture(t);
  const base = await f.service();
  const host = await f.connect(base, "departing-host");
  const observer = await f.connect(base, "observer");
  host.send("start-share", { type: "surface_create_object", objectType: "screen-share", probeOnly: false });
  const share = await host.result("start-share");
  assert.equal(share.accepted, true);
  await waitFor(() => observer.active() === share.objectId || undefined, "observer saw the share");
  const previousCount = f.marks.length;
  f.failMarks(2);
  const closing = once(host.socket, "close");
  host.socket.close();
  await closing;
  await waitFor(() => f.marks.length === previousCount + 2 || undefined, "two cleanup marks failed", 6_000);
  assert.equal(observer.active(), share.objectId);
  await waitFor(() => observer.active() === null || undefined, "cleanup after guard recovery", 10_000);
  assert.ok(!observer.latestRoom()?.participants.some(participant => participant.participantId === "departing-host"));
  assert.equal(f.marks.length, previousCount + 3);
});

test("lost activation response cannot make an old process observe and claim a newer generation", async () => {
  let current = "0";
  let winner: string | undefined;
  let loseNextReply = true;
  let observations = 0;
  const fetch: typeof globalThis.fetch = async (_url, init) => {
    const command = JSON.parse(String(init?.body)) as { action: string; observedGeneration: string; instanceId: string };
    if (command.action === "observe") {
      observations += 1;
      return Response.json({ generation: current });
    }
    assert.equal(command.action, "activate");
    if (winner !== command.instanceId && command.observedGeneration !== current) {
      return Response.json({ error: "surface_handler_replaced" }, { status: 409 });
    }
    if (winner !== command.instanceId) {
      current = String(Number(current) + 1);
      winner = command.instanceId;
    }
    if (loseNextReply) {
      loseNextReply = false;
      throw new Error("activation reply lost after commit");
    }
    return Response.json({ generation: current });
  };
  const options = { baseUrl: "http://127.0.0.1", token: null, fetch };
  const original = createDocumentSurfaceGuard(options);
  await assert.rejects(original.warmUp(), /activation reply lost after commit/);
  assert.equal(current, "1");
  assert.equal(await createDocumentSurfaceGuard(options).warmUp(), "2");
  await assert.rejects(original.warmUp(), SurfaceHandlerReplaced);
  assert.equal(observations, 2, "the original activation retry must use its fixed basis");
  assert.equal(current, "2");
});

test("old v2 API replies neither authorize guarded writes nor replace room-state", async () => {
  let oldApi = true;
  const fetch: typeof globalThis.fetch = async (_url, init) => {
    const command = JSON.parse(String(init?.body)) as { action: string };
    if (oldApi) return Response.json({ error: "identity_required", reason: "identity_upgrade_required" }, { status: 409 });
    if (command.action === "observe") {
      oldApi = true; // A response from the old API during rollout may race activation.
      return Response.json({ generation: "0" });
    }
    assert.equal(command.action, "activate");
    return Response.json({ generation: "1" });
  };
  const guard = createDocumentSurfaceGuard({ baseUrl: "http://127.0.0.1", token: null, fetch });
  assert.equal(await guard.warmUp(), null, "the old API has no guarded capability");
  oldApi = false;
  await assert.rejects(guard.warmUp(), /surface_guard_registration_unavailable/);
  oldApi = false;
  assert.equal(await guard.warmUp(), "1", "the same process may retry its fixed activation basis");
});
