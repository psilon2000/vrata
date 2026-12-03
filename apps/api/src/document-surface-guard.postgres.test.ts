import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import test, { type TestContext } from "node:test";
import { initialSurfaceStamp, type PublishedSurface, type SurfaceMark } from "./document-surface-guard-storage.js";
import { surfaceGuardInternalPath } from "./document-surface-guard-http.js";
import { AUTHOR_HTTP_INTERNAL_TOKEN, authorHttpBearer, startAuthorHttpFixture, until } from "./plugins/author-http.test-helper.js";
import type { RoomDocumentRecord, RoomRecord } from "./storage-contracts.js";

const postgres = { skip: !process.env.VRATA_TEST_POSTGRES_URL && !process.env.CI, timeout: 60_000 };
const surfaceId = "debug-main";
const checksum = "fixture-sha";
type Snapshot = PublishedSurface & { version: 1; assignment: string | null; binding: string; linkedSurfaceId: string | null };
type Applied = { version: 1; assignment: string; binding: string; document: RoomDocumentRecord; restored: RoomDocumentRecord | null; pendingSurfaceId?: string };

async function fixture(t: TestContext, floor: 1 | 2 = 1, personal = false) {
  let published: PublishedSurface | null = null;
  const peer = createServer((request, response) => {
    assert.equal(request.headers["x-vrata-internal-token"], AUTHOR_HTTP_INTERNAL_TOKEN);
    if (request.url?.startsWith(surfaceGuardInternalPath) && published) {
      response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ version: 1, ...published }));
    } else response.writeHead(404).end();
  }).listen(0, "127.0.0.1");
  await once(peer, "listening");
  t.after(() => new Promise<void>(resolve => peer.close(() => resolve())));
  const h = await startAuthorHttpFixture(t, floor, false, false, {
    authorityUrl: `http://127.0.0.1:${(peer.address() as { port: number }).port}`
  });
  const owned = personal ? await h.request("/api/personal-room", "POST", {}, { identityProtocolVersion: 2, displayName: "Owner" }) : null;
  assert.ok(!owned || owned.status === 201);
  const ownedRoom = owned?.json<{ room: RoomRecord; identityCredential: string }>();
  const room = ownedRoom?.room ?? await h.storage.createRoom({ roomId: randomUUID(), tenantId: "demo-tenant",
    templateId: "meeting-room-basic", name: "Guarded surface" });
  const admission = async () => {
    if (floor === 2) {
      const ownerSession = ownedRoom ? await h.admit(room.roomId, { identityCredential: ownedRoom.identityCredential }) : null;
      assert.ok(!ownerSession || ownerSession.status === 200);
      const host = ownerSession?.json<Awaited<ReturnType<typeof h.session>>>() ?? await h.session(room.roomId, "host");
      const member = await h.session(room.roomId);
      const lifecycle = { room, host };
      if (!personal) await h.transition(lifecycle, `presenters/${member.participantId}/grant`, member);
      return { actorId: member.participantId, token: member.token, lifecycle, member };
    }
    const actorId = randomUUID();
    const { inviteToken } = await h.invite(room.roomId, "host");
    const admitted = await h.request("/api/tokens/state", "POST", {}, { roomId: room.roomId, participantId: actorId, inviteToken });
    assert.equal(admitted.status, 200);
    return { actorId, token: admitted.json<{ token: string }>().token };
  };
  const { actorId, token, lifecycle, member } = await admission();
  const headers = authorHttpBearer(token);
  const makeDoc = async (name: string) => (await h.storage.createRoomDocument({
    roomId: room.roomId, tenantId: room.tenantId, documentId: randomUUID(), checksum,
    filename: `${name}.pdf`, sizeBytes: 4, contentType: "application/pdf", storageKey: `fixture/${name}.pdf`,
    metadata: { kind: "pdf", pageCount: 2 }
  })).documentId;
  const [oldDoc, nextDoc, otherDoc] = await Promise.all(["old", "next", "other"].map(makeDoc));
  const path = (doc: string) => `/api/rooms/${room.roomId}/documents/${doc}/surface`;
  const internal = (body: object) => h.request(surfaceGuardInternalPath, "POST", { "x-vrata-internal-token": AUTHOR_HTTP_INTERNAL_TOKEN }, body);
  async function observe() {
    const reply = await internal({ action: "observe" });
    assert.equal(reply.status, 200, reply.bytes.toString());
    return { observedGeneration: reply.json<{ generation: string }>().generation, instanceId: randomUUID() };
  }
  const activate = (attempt: Awaited<ReturnType<typeof observe>>) => internal({ action: "activate", ...attempt });
  let attempt = await observe();
  let handler: { instanceId: string; generation: string };
  let ordinal = 0;
  async function start() {
    const result = await activate(attempt);
    assert.equal(result.status, 200);
    handler = { instanceId: attempt.instanceId, generation: result.json<{ generation: string }>().generation };
    published = { generation: handler.generation, stamp: initialSurfaceStamp, object: null };
  }
  async function replace() { attempt = await observe(); await start(); }
  const post = (doc: string, action: object) => h.request(`${path(doc)}-guard`, "POST", headers, { ...action, surfaceId });
  const read = (doc: string) => h.request(`${path(doc)}-guard?surfaceId=${surfaceId}`, "GET", headers);
  async function snapshot(doc: string) {
    const result = await read(doc);
    assert.equal(result.status, 200, result.bytes.toString());
    return result.json<Snapshot>();
  }
  const legacy = (doc: string, value: string | null) => h.request(path(doc), "POST", headers, { surfaceId: value });
  const linked = async (doc: string) => (await h.storage.getRoomDocument(room.roomId, doc))?.linkedSurfaceId;
  type MarkDetails = Pick<SurfaceMark, "transition" | "selection" | "cleanupBinding">;
  function prepare(object: PublishedSurface["object"], details?: MarkDetails) {
    const stamp = randomUUID();
    const changes = [{ surfaceId, stamp, previousStamp: published!.stamp, ...details }];
    return { mark: { action: "mark", ...handler, roomId: room.roomId, ordinal: String(++ordinal), changes,
      selectionAuthority: details?.selection || details?.cleanupBinding ? { legacyRole: "host" } : undefined },
      publication: { object, stamp, generation: handler.generation } };
  }
  function publish(surface: PublishedSurface) { published = surface; }
  async function change(object: PublishedSurface["object"], details?: MarkDetails) {
    const update = prepare(object, details);
    const result = await internal(update.mark);
    assert.equal(result.status, 200, result.bytes.toString());
    publish(update.publication);
  }
  const bind = (doc: string, basis: Snapshot, object: NonNullable<PublishedSurface["object"]>, commands: object = {}) =>
    post(doc, { action: "bind", generation: basis.generation, stamp: basis.stamp, binding: basis.binding,
      assignment: basis.assignment, objectId: object.objectId, revision: object.revision, ...commands });
  const unlink = (doc: string, basis: Snapshot, stopCommandId: string) => post(doc, { action: "unlink",
    generation: basis.generation, stamp: basis.stamp, binding: basis.binding, assignment: basis.assignment, stopCommandId });
  const object = (documentId: string | null, revision = 0) =>
    ({ objectId: randomUUID(), type: "pdf-presentation", revision, documentId, checksum: documentId ? checksum : null });
  const transition = (kind: "create" | "stop", commandId: string, value: NonNullable<PublishedSurface["object"]>, owner: string = actorId) =>
    ({ transition: { kind, commandId, actorId: owner, objectId: value.objectId, documentId: value.documentId } });
  return { h, room, actorId, oldDoc, nextDoc, otherDoc, start, replace, observe, activate, read, snapshot, post, legacy, linked, prepare,
    internal, change, publish, bind, unlink, object, transition, token, lifecycle, member, published: () => published!, activation: () => attempt };
}

test("delegated document binding commits only with the current assignment's surface selection", postgres, async t => {
  const f = await fixture(t, 2, true);
  const root = `/api/rooms/${f.room.roomId}`;
  const roster = `${root}/administrators`;
  const ownerHeaders = authorHttpBearer(f.lifecycle!.host.token);
  const delegateHeaders = authorHttpBearer(f.token);
  const assign = async (expectedRevision: number) => {
    const response = await f.h.request(roster, "POST", ownerHeaders, { participantId: f.actorId, expectedRevision });
    assert.equal(response.status, 201);
    return response.json<{ assignment: { assignmentId: string } }>().assignment.assignmentId;
  };
  const verify = await f.h.request("/api/internal/identity-session/verify", "POST", { "x-vrata-internal-token": AUTHOR_HTTP_INTERNAL_TOKEN },
    { roomId: f.room.roomId, participantId: f.actorId, sessionToken: f.token });
  assert.equal(verify.status, 200);
  const authority = verify.json<Record<string, unknown>>();
  const assignmentId = await assign(0);
  assert.equal((await f.h.request(`${root}/documents/${f.oldDoc}/surface`, "POST", ownerHeaders, { surfaceId })).status, 200);
  assert.deepEqual((await f.legacy(f.nextDoc, surfaceId)).json(), { error: "surface_guard_required" });
  assert.deepEqual((await f.legacy(f.oldDoc, null)).json(), { error: "surface_guard_required" });
  await f.start();
  const current = f.object(f.oldDoc, 2);
  await f.change(current);
  const prepare = async (documentId: string, object: NonNullable<PublishedSurface["object"]>) => {
    const reply = await f.bind(documentId, await f.snapshot(documentId), object);
    assert.equal(reply.status, 200, reply.bytes.toString());
    const receipt = reply.json<Applied>();
    assert.equal(receipt.pendingSurfaceId, surfaceId);
    assert.equal(receipt.document.linkedSurfaceId, null);
    const selection = { assignment: receipt.assignment, actorId: f.actorId, objectId: object.objectId, documentId, checksum };
    const next = { ...object, revision: object.revision + 1, documentId, checksum };
    return f.prepare(next, { selection });
  };
  const confirm = (pending: Awaited<ReturnType<typeof prepare>>, generation: string) => f.internal({
    ...pending.mark, action: "mark-administrator", selectionAuthority: undefined,
    delegatedEffect: { actorId: f.actorId, permission: "document.present", authority: { ...authority, roomAdministratorAssignmentId: generation } }
  });
  const first = await prepare(f.nextDoc, current);
  assert.deepEqual([await f.linked(f.oldDoc), await f.linked(f.nextDoc)], [surfaceId, null]);
  assert.equal((await f.h.request(`${root}/documents/${f.nextDoc}/presentation`, "GET", delegateHeaders)).status, 404);
  assert.equal((await confirm(first, assignmentId)).status, 200);
  assert.deepEqual((await confirm(first, assignmentId)).json(), { status: "marked" });
  f.publish(first.publication);
  assert.deepEqual([await f.linked(f.oldDoc), await f.linked(f.nextDoc)], [null, surfaceId]);

  const delayed = await prepare(f.otherDoc, first.publication.object!);
  assert.equal((await f.h.request(`${roster}/${assignmentId}/revoke`, "POST", ownerHeaders, { expectedRevision: 1 })).status, 200);
  assert.deepEqual((await confirm(first, assignmentId)).json(), { status: "marked" },
    "revocation does not discard an already committed selection receipt");
  assert.equal((await confirm(delayed, assignmentId)).status, 409);
  const reassigned = await assign(2);
  assert.deepEqual((await confirm(delayed, reassigned)).json(), { status: "selection_changed" });
  assert.deepEqual([await f.linked(f.nextDoc), await f.linked(f.otherDoc)], [surfaceId, null]);

  const basis = await f.snapshot(f.nextDoc);
  const stop = f.prepare(null, f.transition("stop", "stop-selected", first.publication.object!));
  const stopMark = { ...stop.mark, action: "mark-administrator", delegatedEffect: {
    actorId: f.actorId, permission: "surface.stop-object", authority: { ...authority, roomAdministratorAssignmentId: reassigned }
  } };
  assert.equal((await f.internal({ ...stopMark, action: "mark" })).status, 400);
  assert.equal((await f.internal({ ...stopMark, delegatedEffect: undefined })).status, 400);
  assert.deepEqual((await f.internal(stopMark)).json(), { status: "marked" });
  f.publish(stop.publication);
  assert.equal(await f.linked(f.nextDoc), null, "stopping removes the public binding before the browser sends unlink");
  assert.deepEqual((await f.unlink(f.nextDoc, basis, "stop-selected")).json<Applied>().document.linkedSurfaceId, null);
  assert.equal((await f.h.request(`${roster}/${reassigned}/revoke`, "POST", ownerHeaders, { expectedRevision: 3 })).status, 200);
  assert.deepEqual((await f.internal(stopMark)).json(), { status: "marked" }, "an already committed stop survives revocation");
  assert.equal((await f.unlink(f.nextDoc, basis, "stop-selected")).status, 403);
  assert.deepEqual((await f.h.request(`${root}/documents/${f.nextDoc}/presentation`, "GET", delegateHeaders)).json(),
    { error: "presentation_not_active" });
});

test("handler activation is idempotent and two contenders cannot claim the same generation", postgres, async t => {
  const f = await fixture(t);
  const first = await f.observe();
  const rival = await f.observe();
  assert.equal(first.observedGeneration, "0");
  assert.equal(rival.observedGeneration, "0");
  const replies = await Promise.all([f.activate(first), f.activate(rival)]);
  assert.deepEqual(replies.map(reply => reply.status).sort(), [200, 409]);
  const winner = replies[0].status === 200 ? first : rival;
  assert.deepEqual((await f.activate(winner)).json(), { generation: "1" }, "retry after a lost first reply");
  const next = await f.observe();
  assert.equal(next.observedGeneration, "1");
  assert.deepEqual((await f.activate(next)).json(), { generation: "2" });
  assert.equal((await f.activate(winner)).status, 409);
  assert.equal((await f.internal({ action: "reserve" })).status, 400);
  assert.equal((await f.internal({ action: "activate", instanceId: winner.instanceId, generation: "3" })).status, 400);
  assert.equal((await f.observe()).observedGeneration, "2");
});

test("guarded HTTP: old room-state unavailable, old HTTP remains compatible, rollback checks two independent generations", postgres, async t => {
  const f = await fixture(t);
  assert.equal((await f.read(f.oldDoc)).status, 503, "old room-state publishes no authenticated guard snapshot");
  assert.equal((await f.post(f.nextDoc, { action: "rollback", assignment: randomUUID() })).status, 503);
  assert.equal(await f.linked(f.nextDoc), null);
  assert.equal((await f.legacy(f.oldDoc, surfaceId)).status, 200);
  await f.start();
  const current = f.object(f.oldDoc, 2);
  await f.change(current);
  const b = await f.snapshot(f.nextDoc);
  const assigned = await f.bind(f.nextDoc, b, current);
  assert.equal(assigned.status, 200, assigned.bytes.toString());
  const { assignment, document, pendingSurfaceId } = assigned.json<Applied>();
  assert.equal(pendingSurfaceId, undefined);
  assert.equal(document.linkedSurfaceId, surfaceId);
  assert.deepEqual([await f.linked(f.oldDoc), await f.linked(f.nextDoc)], [null, surfaceId]);
  assert.deepEqual(document.metadata, { kind: "pdf", pageCount: 2 });
  const ordinary = await f.post(f.nextDoc, { action: "rollback", assignment });
  assert.equal(ordinary.status, 200);
  assert.equal(ordinary.json<Applied>().restored?.documentId, f.oldDoc);
  assert.equal((await f.post(f.nextDoc, { action: "rollback", assignment })).status, 409, "one attempt is consumed");

  const retry = (await f.bind(f.nextDoc, await f.snapshot(f.nextDoc), current)).json<Applied>();
  assert.equal((await f.legacy(f.oldDoc, "laptop-screen")).status, 200);
  const displaced = await f.post(f.nextDoc, { action: "rollback", assignment: retry.assignment });
  assert.equal(displaced.status, 200);
  assert.equal(displaced.json<Applied>().restored, null);
  assert.deepEqual([await f.linked(f.oldDoc), await f.linked(f.nextDoc)], ["laptop-screen", null], "other surface has its new link");

  assert.equal((await f.legacy(f.nextDoc, surfaceId)).status, 200);
  const active = { ...current, documentId: f.nextDoc };
  await f.change(active);
  const beforeStop = await f.snapshot(f.nextDoc);
  await f.change(null, f.transition("stop", "addressed-stop", active));
  assert.equal((await f.legacy(f.nextDoc, surfaceId)).status, 200);
  assert.equal((await f.unlink(f.nextDoc, beforeStop, "addressed-stop")).status, 409);
  assert.equal(await f.linked(f.nextDoc), surfaceId, "reassigning the same file is a new assignment");

  await f.change(active, f.transition("create", "from-legacy", active));
  const newStop = await f.snapshot(f.nextDoc);
  await f.change(null, f.transition("stop", "new-stop", active));
  assert.equal((await f.unlink(f.nextDoc, newStop, "new-stop")).status, 200);
  assert.equal(await f.linked(f.nextDoc), null);
});

test("guarded HTTP: foreign empty cycle, select after legacy reassignment, lost response and single accepted stop", postgres, async t => {
  const f = await fixture(t);
  await f.start();
  const empty = await f.snapshot(f.nextDoc);
  const foreign = f.object(null);
  await f.change(foreign, f.transition("create", "foreign-create", foreign, "foreign"));
  await f.change(null, f.transition("stop", "foreign-stop", foreign, "foreign"));
  const blank = f.object(null);
  await f.change(blank, f.transition("create", "our-create", blank));
  assert.equal((await f.bind(f.nextDoc, empty, blank, { createCommandId: "our-create" })).status, 409);

  const beforeReplacing = await f.snapshot(f.nextDoc);
  await f.change(null, f.transition("stop", "our-stop", blank));
  const replacement = f.object(null);
  await f.change(replacement, f.transition("create", "replacement-create", replacement));
  const bound = await f.bind(f.nextDoc, beforeReplacing, replacement, { stopCommandId: "our-stop", createCommandId: "replacement-create" });
  assert.equal(bound.status, 200);
  const { assignment } = bound.json<Applied>();
  const selected = { ...replacement, revision: 1, documentId: f.nextDoc, checksum };
  const selection = (id: string) => ({ selection: { assignment: id, actorId: f.actorId, documentId: f.nextDoc, checksum, objectId: replacement.objectId } });
  assert.equal((await f.legacy(f.nextDoc, surfaceId)).status, 200);
  const stale = f.prepare(selected, selection(assignment));
  assert.deepEqual((await f.internal(stale.mark)).json(), { status: "selection_changed" });
  assert.equal((await f.snapshot(f.nextDoc)).object?.documentId, null);

  const previous = await f.snapshot(f.nextDoc);
  const forSelect = await f.bind(f.nextDoc, previous, replacement);
  assert.equal(forSelect.status, 200);
  const currentAssignment = forSelect.json<Applied>().assignment;
  // No client-facing select response. The newly published object/assignment still agrees;
  // a late rollback cannot erase it even if attempted by a misbehaving caller.
  await f.change(selected, selection(currentAssignment));
  const observed = await f.snapshot(f.nextDoc);
  assert.deepEqual([observed.object, observed.assignment, observed.linkedSurfaceId], [selected, currentAssignment, surfaceId]);
  assert.equal((await f.post(f.nextDoc, { action: "rollback", assignment: currentAssignment })).status, 409);
  assert.equal(await f.linked(f.nextDoc), surfaceId);

  await f.change(null, f.transition("stop", "stop-successful-select", selected));
  const beforeBlank = await f.snapshot(f.oldDoc);
  const failed = f.object(null);
  await f.change(failed, f.transition("create", "fresh-blank", failed));
  const freshBind = await f.bind(f.oldDoc, beforeBlank, failed, { createCommandId: "fresh-blank" });
  assert.equal(freshBind.status, 200);
  const freshAssignment = freshBind.json<Applied>().assignment;
  assert.equal((await f.post(f.oldDoc, { action: "rollback", assignment: freshAssignment })).status, 409,
    "a created object must first be stopped at its original revision");
  await f.change(null, f.transition("stop", "stop-failed-blank", failed));
  const ordinaryFailure = await f.post(f.oldDoc, { action: "rollback", assignment: freshAssignment, stopCommandId: "stop-failed-blank" });
  assert.equal(ordinaryFailure.status, 200);
  assert.equal(ordinaryFailure.json<Applied>().restored?.documentId, f.nextDoc);
  assert.deepEqual([await f.linked(f.oldDoc), await f.linked(f.nextDoc)], [null, surfaceId]);
});

test("cleanup of a blank document and a competing bind serialize in both orders", postgres, async t => {
  const f = await fixture(t);
  await f.start();
  const initial = await f.snapshot(f.oldDoc);
  const blank = f.object(null);
  await f.change(blank, f.transition("create", "original-create", blank));
  const cleanup = (binding: string) => f.prepare(null, {
    ...f.transition("stop", `vrata-cleanup:${binding}`, blank), cleanupBinding: binding,
  });

  const competing = await f.bind(f.nextDoc, await f.snapshot(f.nextDoc), blank);
  assert.equal(competing.status, 200, competing.bytes.toString());
  const newerBinding = competing.json<Applied>().binding;
  assert.equal((await f.bind(f.oldDoc, initial, blank, { createCommandId: "original-create" })).status, 409);
  const rejected = await f.internal(cleanup(initial.binding).mark);
  assert.equal(rejected.status, 409);
  assert.deepEqual(rejected.json(), { status: "selection_changed" });
  assert.equal((await f.snapshot(f.nextDoc)).object?.objectId, blank.objectId);
  assert.equal(await f.linked(f.nextDoc), surfaceId);

  const accepted = cleanup(newerBinding);
  assert.equal((await f.internal(accepted.mark)).status, 200);
  // Simulate the interval after the database commit but before room-state
  // publishes its new object snapshot. The old route has no object revision.
  assert.equal(f.published().object?.objectId, blank.objectId);
  const lateLegacy = await f.legacy(f.otherDoc, surfaceId);
  assert.equal(lateLegacy.status, 409, lateLegacy.bytes.toString());
  assert.equal(await f.linked(f.otherDoc), null);
  assert.equal(await f.linked(f.nextDoc), surfaceId);
  f.publish(accepted.publication);
  assert.equal((await f.snapshot(f.nextDoc)).object, null);

  const nextObject = f.object(null);
  await f.change(nextObject, f.transition("create", "legacy-new-object", nextObject));
  assert.equal((await f.legacy(f.otherDoc, surfaceId)).status, 200);
  assert.equal(await f.linked(f.otherDoc), surfaceId);
});

test("guarded select serializes its v2 permission check with presenter revocation", postgres, async t => {
  const f = await fixture(t, 2);
  const { lifecycle, member } = f;
  assert.ok(lifecycle && member);
  assert.equal((await f.h.request(surfaceGuardInternalPath, "POST", {}, { action: "observe" })).status, 403);
  await f.start();
  const roomId = f.room.roomId;
  const blank = f.object(null);
  await f.change(blank);
  const select = async (basis: Snapshot) => {
    const bound = await f.bind(f.nextDoc, basis, blank);
    assert.equal(bound.status, 200, bound.bytes.toString());
    const verified = await f.h.request("/api/internal/identity-session/verify", "POST",
      { "x-vrata-internal-token": AUTHOR_HTTP_INTERNAL_TOKEN }, { roomId, participantId: f.actorId, sessionToken: f.token });
    assert.equal(verified.status, 200);
    const { tenantId, identityId, authEpoch, expiresAtSeconds } = verified.json<Record<string, unknown>>();
    const object = { ...blank, revision: 1, documentId: f.nextDoc, checksum };
    const update = f.prepare(object, { selection: { actorId: f.actorId, objectId: blank.objectId,
      documentId: f.nextDoc, checksum, assignment: bound.json<Applied>().assignment } });
    return { ...update.mark, selectionAuthority: { tenantId, identityId, authEpoch, expiresAtSeconds } };
  };
  const revokePath = `presenters/${f.actorId}/revoke`;
  const stale = await select(await f.snapshot(f.nextDoc));
  await f.h.transition(lifecycle, revokePath, member);
  assert.deepEqual((await f.internal(stale)).json(), { status: "selection_changed" });
  const recorded = () => f.h.pool.query("select stamp from room_surface_guards where room_id=$1 and surface_id=$2", [roomId, surfaceId]);
  assert.equal((await recorded()).rows[0].stamp, f.published().stamp);

  await f.h.transition(lifecycle, `presenters/${f.actorId}/grant`, member);
  const fresh = await select(await f.snapshot(f.nextDoc));
  const holder = await f.h.pool.connect();
  try {
    await holder.query("begin");
    await holder.query("select pg_advisory_xact_lock(hashtextextended('vrata:room-document-surface:' || $1, 0))", [roomId]);
    const blocker = (await holder.query("select pg_backend_pid() as pid")).rows[0].pid;
    const waiters = (pid: number) => f.h.pool.query<{ pid: number }>(`select pid from pg_stat_activity
      where application_name = $1 and $2 = any(pg_blocking_pids(pid))`, [f.h.schema, pid]);
    const mark = f.internal(fresh);
    void mark.catch(() => undefined);
    await until(async () => (await waiters(blocker)).rows.length === 1, "select has verified identity and waits for assignment lock");
    const marking = (await waiters(blocker)).rows[0].pid;
    const authority = await f.h.storage.roomIdentities.authority(f.room);
    const revoke = f.h.request(`/api/rooms/${roomId}/${revokePath}`, "POST",
      authorHttpBearer(lifecycle.host.token), { expectedRevision: authority?.revision, participantId: f.actorId });
    void revoke.catch(() => undefined);
    await until(async () => (await waiters(marking)).rows.length === 1, "revocation waits for the select's room lock");
    await holder.query("commit");
    assert.deepEqual((await mark).json(), { status: "marked" });
    assert.equal((await revoke).status, 200);
    assert.equal((await recorded()).rows[0].stamp, fresh.changes[0].stamp);
  } finally {
    await holder.query("rollback").catch(() => undefined);
    holder.release();
  }
});

test("guarded storage: pre-write barrier excludes media marks and handler replacement until COMMIT", postgres, async t => {
  const f = await fixture(t);
  await f.start();
  const active = f.object(null);
  await f.change(active);
  const b = await f.snapshot(f.nextDoc);
  const holder = await f.h.pool.connect();
  const key = "15971002";
  try {
    await holder.query(`create function hold_guarded_assignment() returns trigger language plpgsql as $$
      begin perform pg_advisory_xact_lock(${key}); return new; end $$`);
    await holder.query(`create trigger hold_guarded_assignment before update on room_documents
      for each row execute function hold_guarded_assignment()`);
    await holder.query("begin");
    await holder.query(`select pg_advisory_xact_lock(${key})`);
    const blocker = (await holder.query("select pg_backend_pid() as pid")).rows[0].pid;
    const bind = f.bind(f.nextDoc, b, active);
    void bind.catch(() => undefined);
    const waiters = (pid: number) => f.h.pool.query<{ pid: number }>(`select pid from pg_stat_activity
      where application_name = $1 and $2 = any(pg_blocking_pids(pid))`, [f.h.schema, pid]);
    await until(async () => (await waiters(blocker)).rows.length === 1, "guarded write holds locks before the document UPDATE");
    const writer = (await waiters(blocker)).rows[0].pid;

    const newer = await f.observe();
    const pending = f.prepare(null, f.transition("stop", "needs-lock", active));
    const mark = f.internal(pending.mark);
    const activate = f.activate(newer);
    void mark.catch(() => undefined);
    void activate.catch(() => undefined);
    await until(async () => (await waiters(writer)).rows.length === 2, "both the same-room mark and epoch change must wait for write COMMIT");
    await holder.query("commit");
    assert.equal((await bind).status, 200);
    assert.equal((await activate).status, 200);
    assert.ok([200, 409].includes((await mark).status), "mark may serialize ahead of or behind handler activation");
    assert.equal((await f.activate(f.activation())).status, 409, "old registration retry cannot reclaim authority");
    assert.deepEqual((await f.internal({ ...pending.mark, ordinal: "200" })).json(), { status: "stale" });
    assert.equal((await f.read(f.nextDoc)).status, 409, "old room-state cannot obtain a new permit");
    assert.equal((await f.bind(f.nextDoc, b, active)).status, 409, "old permit cannot write after activation");
  } finally {
    await holder.query("rollback").catch(() => undefined);
    holder.release();
  }
});
