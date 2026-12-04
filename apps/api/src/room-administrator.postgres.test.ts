import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join as joinPath } from "node:path";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { ParticipantPermission } from "livekit-server-sdk";
import { Pool } from "pg";
import { PDFDocument } from "pdf-lib";
import { createRoomPluginArtifact } from "@vrata/room-plugin-sdk/artifact";
import { verifyUserMediaIdentity } from "@vrata/shared-types";
import { createRoomIdentityCodec } from "@vrata/shared-types/identity-credential";
import { createRoomSessionV2Codec } from "@vrata/shared-types/room-session-v2";
import type { RoomIdentityRecord, RoomIdentityScope } from "./identity/contracts.js";
import type { RoomAdministratorItem } from "./identity/room-administrators.js";
import { PostgresStorage } from "./storage.js";
import { startApiProcess } from "./testing/api-process.js";
import { mayPublishScreen, verifiedSourcePeer } from "./media-source-permissions.js";

const postgresUrl = process.env.VRATA_TEST_POSTGRES_URL;
const postgres = { skip: !postgresUrl && !process.env.CI, timeout: 120_000 };
const secret = "room-administrator-isolated-state-secret";
const operatorToken = "room-administrator-test-operator";
const sessions = createRoomSessionV2Codec(secret);
const ownerProofs = createRoomIdentityCodec(secret);
const tenantId = "demo-tenant";
const templateId = "personal-workspace-basic";

async function fixture(t: TestContext) {
  assert.ok(postgresUrl, "VRATA_TEST_POSTGRES_URL is required in CI");
  const schema = `room_admin_${randomUUID().replaceAll("-", "")}`;
  const admin = new Pool({ connectionString: postgresUrl });
  const connection = new URL(postgresUrl);
  connection.searchParams.set("options", `-c search_path=${schema},public`);
  const pool = new Pool({ connectionString: connection.href });
  t.after(async () => {
    try {
      await pool.end();
      await admin.query(`drop schema if exists "${schema}" cascade`);
    } finally { await admin.end(); }
  });
  await admin.query(`create schema "${schema}"`);
  const storage = new PostgresStorage(pool);
  await storage.init();
  return { pool, storage, connection, schema };
}

async function roomApi(t: TestContext, connection: URL, env: Record<string, string> = {}) {
  const api = await startApiProcess({
    POSTGRES_URL: connection.href, STATE_TOKEN_SECRET: secret, CONTROL_PLANE_ADMIN_TOKEN: operatorToken,
    FEATURE_HOST_CONTROLS: "true", FEATURE_ROOM_STATE_REALTIME: "false", ...env
  });
  t.after(() => api.stop());
  const call = (path: string, token?: string, body?: unknown, headers: Record<string, string> = {}, method = body === undefined ? "GET" : "POST") =>
    fetch(`${api.baseUrl}${path}`, {
      method, body: body === undefined ? undefined : JSON.stringify(body),
      headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers },
      signal: AbortSignal.timeout(10_000)
    });
  const issue = (roomId: string, input: object) => call("/api/tokens/state", undefined, { identityProtocolVersion: 2, roomId, ...input });
  const join = async (identity: RoomIdentityRecord) => {
    const response = await issue(identity.roomId, { identityCredential: ownerProofs.sign(identity) });
    assert.equal(response.status, 200);
    return await response.json() as { token: string; role: string; isOwner: boolean; isRoomAdministrator?: boolean };
  };
  return { ...api, call, issue, join };
}

test("room admin schema: additive migration and rerun preserve owners and assignments", postgres, async t => {
  const { pool, storage } = await fixture(t);
  // Only the new table differs from the pre-feature schema. Remove it before
  // writing old records to exercise a migration with existing owners.
  await pool.query("drop table room_administrator_assignments_v2");
  const legacy = await storage.createRoom({ tenantId, templateId, roomType: "personal", ownerParticipantId: "legacy-owner" });
  await storage.identityProtocol.raise(2);
  const { room, identity } = await storage.createPersonalOwnedRoom({ tenantId, templateId, displayName: "Existing owner" });
  const other = await storage.roomIdentities.create({ tenantId, roomId: room.roomId,
    displayName: "Existing guest", baseRole: "guest", provenance: { kind: "guest" } });
  const authority = await storage.roomIdentities.authority(room);
  assert.equal(authority?.ownerIdentityId, identity.identityId);

  await storage.init();
  const owner = { actorType: "room-session" as const, proof: identity, expiresAtSeconds: Math.floor(Date.now() / 1000) + 60 };
  assert.deepEqual(await storage.roomAdministrators.execute(owner, { type: "list" }), { type: "list", revision: 0, items: [] });
  const assigned = await storage.roomAdministrators.execute(owner, { type: "assign", participantId: other.participantId, expectedRevision: 0 });
  assert.equal(assigned.type, "assign");

  await storage.init();
  assert.equal((await storage.getRoom(legacy.roomId))?.ownerParticipantId, "legacy-owner");
  assert.deepEqual(await storage.roomIdentities.authority(room), authority);
  assert.deepEqual(await storage.roomIdentities.get(room, identity.identityId), identity);
  assert.deepEqual(await storage.roomAdministrators.execute(owner, { type: "list" }),
    { type: "list", revision: 1, items: [assigned.assignment] });
  assert.equal(await storage.deleteRoom(room.roomId), true);
  assert.equal((await pool.query("select 1 from room_administrator_assignments_v2 where room_id=$1", [room.roomId])).rowCount, 0);
});

test("room admin compat: roster revisions, retries and room ownership through HTTP", postgres, async t => {
  const { storage, connection } = await fixture(t);
  await storage.identityProtocol.raise(2);
  const api = await roomApi(t, connection);
  const { call, join } = api;
  const { room, identity: owner } = await storage.createPersonalOwnedRoom({ tenantId, templateId, displayName: "Private owner" });
  const { room: foreignRoom, identity: foreignOwner } = await storage.createPersonalOwnedRoom({ tenantId, templateId, displayName: "Foreign owner" });
  const roster = (scope: RoomIdentityScope) => `/api/rooms/${scope.roomId}/administrators`;
  const path = roster(room);
  const newGuest = (displayName: string) => storage.roomIdentities.create({ tenantId, roomId: room.roomId,
    displayName, baseRole: "guest", provenance: { kind: "guest" } });
  const guest = await newGuest("Private guest");
  const host = await newGuest("Private host");
  const guestSession = await join(guest);
  const ownerSession = await join(owner);
  assert.equal(ownerSession.isOwner, true);
  const authority = await storage.roomIdentities.authority(room);
  assert.ok(authority);
  const afterTransfer = await storage.roomIdentities.transition(room, {
    actorType: "room-session", proof: owner, expiresAtSeconds: Math.floor(Date.now() / 1000) + 60
  }, authority.revision, { type: "transfer-host", targetParticipantId: host.participantId });
  const hostSession = await join(host);
  assert.equal(hostSession.role, "host");
  const ownerToken = ownerSession.token;
  assert.deepEqual(await (await call(path, ownerToken)).json(), { revision: 0, items: [] });
  for (const token of [guestSession.token, hostSession.token, sessions.sign(foreignOwner)]) {
    assert.equal((await call(path, token)).status, 403);
    assert.equal((await call(path, token, { participantId: guest.participantId, expectedRevision: 0 })).status, 403);
  }
  assert.equal((await call(path, undefined, undefined, { "x-vrata-admin-token": operatorToken })).status, 403);
  assert.equal((await call(path, ownerToken, { participantId: foreignOwner.participantId, expectedRevision: 0 })).status, 404);
  assert.equal((await call(path, ownerToken, { participantId: guest.participantId, expectedRevision: -1 })).status, 400);

  const writes = await Promise.all([guest, host].map(({ participantId }) => call(path, ownerToken, { participantId, expectedRevision: 0 })));
  assert.deepEqual(writes.map(reply => reply.status).sort(), [201, 409]);
  const winner = writes[0].status === 201 ? guest : host;
  const loser = winner === guest ? host : guest;
  const first = await writes.find(reply => reply.status === 201)!.json() as { revision: number; assignment: RoomAdministratorItem };
  assert.equal(first.revision, 1);
  assert.equal(first.assignment.participantId, winner.participantId);
  assert.equal(first.assignment.displayName, winner.displayName);
  assert.deepEqual(await writes.find(reply => reply.status === 409)!.json(), { error: "authority_conflict" });
  const repeat = await call(path, ownerToken, { participantId: winner.participantId, expectedRevision: 1 });
  assert.equal(repeat.status, 200);
  assert.deepEqual(await repeat.json(), first);
  const next = await call(path, ownerToken, { participantId: loser.participantId, expectedRevision: 1 });
  assert.equal(next.status, 201);
  const second = await next.json() as { revision: number; assignment: RoomAdministratorItem };
  assert.equal(second.revision, 2);
  const hostActor = { actorType: "room-session" as const, proof: host, expiresAtSeconds: Math.floor(Date.now() / 1000) + 60 };
  for (const type of ["transfer-host", "grant-presenter"] as const) {
    await assert.rejects(storage.roomIdentities.transition(room, hostActor, afterTransfer.revision,
      { type, targetParticipantId: guest.participantId }), { code: "identity_forbidden" });
  }
  assert.deepEqual(await storage.roomIdentities.authority(room), afterTransfer);
  const list = await call(path, ownerToken);
  assert.equal(list.status, 200);
  assert.match(list.headers.get("cache-control") ?? "", /no-store/);
  const items = await list.json() as { revision: number; items: RoomAdministratorItem[] };
  assert.equal(items.revision, 2);
  // Neither participant has published presence. Both assignments must still be listed.
  assert.deepEqual(new Set(items.items), new Set([first.assignment, second.assignment]));
  assert.equal((await call(path, guestSession.token)).status, 403, "an assigned guest still cannot list the roster");
  const revoke = (id: string) => `${path}/${id}/revoke`;
  assert.equal((await call(revoke(first.assignment.assignmentId), guestSession.token, { expectedRevision: 2 })).status, 403);
  assert.equal((await call(`${roster(foreignRoom)}/${first.assignment.assignmentId}/revoke`, sessions.sign(foreignOwner), { expectedRevision: 0 })).status, 404);
  const removed = await call(revoke(first.assignment.assignmentId), ownerToken, { expectedRevision: 2 });
  assert.equal(removed.status, 200);
  const receipt = await removed.json() as { assignmentId: string; revokedAt: string; revision: number };
  assert.equal(receipt.assignmentId, first.assignment.assignmentId);
  assert.ok(Number.isFinite(Date.parse(receipt.revokedAt)));
  assert.equal(receipt.revision, 3);
  const repeatedRevoke = await call(revoke(first.assignment.assignmentId), ownerToken, { expectedRevision: 3 });
  assert.equal(repeatedRevoke.status, 200);
  assert.deepEqual(await repeatedRevoke.json(), receipt);
  assert.deepEqual(await (await call(path, ownerToken)).json(), { revision: 3, items: [second.assignment] });

  const reassigned = await call(path, ownerToken, { participantId: winner.participantId, expectedRevision: 3 });
  assert.equal(reassigned.status, 201);
  const replacement = await reassigned.json() as typeof first;
  assert.notEqual(replacement.assignment.assignmentId, first.assignment.assignmentId);
  assert.equal(replacement.revision, 4);
  assert.deepEqual(await (await call(revoke(first.assignment.assignmentId), ownerToken, { expectedRevision: 4 })).json(),
    { ...receipt, revision: 4 });
  assert.deepEqual(await storage.roomIdentities.authority(room), afterTransfer);
  assert.equal((await join(guest)).role, "guest");
  assert.equal((await join(host)).role, "host");
  const audit = api.logs().split("\n").filter(line => line.includes('"event":"room_administrator_changed"')).map(line => JSON.parse(line));
  assert.deepEqual(audit, [
    { service: "api", event: "room_administrator_changed", action: "assign", roomId: room.roomId, assignmentId: first.assignment.assignmentId, revision: 1 },
    { service: "api", event: "room_administrator_changed", action: "assign", roomId: room.roomId, assignmentId: second.assignment.assignmentId, revision: 2 },
    { service: "api", event: "room_administrator_changed", action: "revoke", roomId: room.roomId, assignmentId: first.assignment.assignmentId, revision: 3 },
    { service: "api", event: "room_administrator_changed", action: "assign", roomId: room.roomId, assignmentId: replacement.assignment.assignmentId, revision: 4 }
  ]);
});

test("room admin revocation: moderation protects the roster and preserves independent host authority", postgres, async t => {
  const { storage, connection } = await fixture(t);
  await storage.identityProtocol.raise(2);
  const { call, join } = await roomApi(t, connection);
  const { room, identity: owner } = await storage.createPersonalOwnedRoom({ tenantId, templateId, displayName: "Owner" });
  const newGuest = (displayName: string) => storage.roomIdentities.create({ tenantId, roomId: room.roomId,
    displayName, baseRole: "guest", provenance: { kind: "guest" } });
  const [moderator, peer, guest] = await Promise.all([newGuest("Moderator"), newGuest("Peer"), newGuest("Guest")]);
  const [ownerToken, moderatorToken, peerToken, guestToken] = (await Promise.all([owner, moderator, peer, guest].map(join))).map(session => session.token);
  const act = (path: string, token: string, body?: unknown, method?: string) =>
    call(`/api/rooms/${room.roomId}/${path}`, token, body, {}, method);
  const assign = (participantId: string, expectedRevision: number, token = ownerToken) =>
    act("administrators", token, { participantId, expectedRevision });
  const removal = (identity: RoomIdentityRecord) => `participants/${identity.participantId}/remove`;

  assert.equal((await act("session-control/lock", moderatorToken, {})).status, 403);
  const assigned = await assign(moderator.participantId, 0);
  assert.equal(assigned.status, 201);
  const { assignment } = await assigned.json() as { assignment: RoomAdministratorItem };
  assert.equal((await assign(peer.participantId, 1)).status, 201);
  assert.equal((await (await act("session-control", moderatorToken)).json()).removeProtectedParticipantIds, undefined);
  assert.equal((await act(`presence/${peer.participantId}`, peerToken, { displayName: peer.displayName }, "PUT")).status, 200);
  const view = await act("session-control", moderatorToken);
  assert.equal(view.status, 200);
  const { participant, removeProtectedParticipantIds } = await view.json();
  assert.deepEqual(removeProtectedParticipantIds, [peer.participantId]);
  assert.equal(participant.role, "guest");
  assert.equal(participant.isOwner, false);
  assert.equal(participant.isRoomAdministrator, true);
  assert.ok(!participant.permissions.includes("room.admin"));

  for (const [identity, token] of [[moderator, moderatorToken], [guest, guestToken]] as const) {
    assert.equal((await act(`presence/${identity.participantId}`, token, { displayName: identity.displayName }, "PUT")).status, 200);
  }
  assert.equal((await act(`presenters/${guest.participantId}/grant`, moderatorToken, {})).status, 200);
  assert.equal((await act(`presenters/${guest.participantId}/revoke`, moderatorToken, {})).status, 200);
  for (const target of [moderator, peer]) {
    assert.equal((await act("host/transfer", moderatorToken, { participantId: target.participantId })).status, 403);
    assert.equal((await act(`presenters/${target.participantId}/grant`, moderatorToken, {})).status, 403);
  }
  assert.equal((await act("xr-telemetry", moderatorToken)).status, 403);
  for (const identity of [moderator, owner, peer]) {
    assert.equal((await act(removal(identity), moderatorToken, {})).status, 403);
  }
  assert.equal((await act("host/transfer", moderatorToken, { participantId: guest.participantId })).status, 200);
  assert.equal((await act(removal(guest), moderatorToken, { reason: "Private moderation reason" })).status, 200);
  assert.equal(await storage.roomIdentities.resolve(guest), null);
  const locked = await act("session-control/lock", moderatorToken, {});
  assert.equal(locked.status, 200);
  const { state: lockState } = await locked.json();
  assert.deepEqual(Object.keys(lockState).sort(), ["endedAt", "hostParticipantId", "lockedAt", "presenterParticipantId"]);
  assert.equal((await act("session-control/unlock", moderatorToken, {})).status, 200);
  assert.equal((await act("administrators", moderatorToken)).status, 403);
  assert.equal((await assign(owner.participantId, 2, moderatorToken)).status, 403);
  const revokePath = `administrators/${assignment.assignmentId}/revoke`;
  assert.equal((await act(revokePath, moderatorToken, { expectedRevision: 2 })).status, 403);
  const transfer = { participantId: peer.participantId, expectedRevision: (await storage.roomIdentities.authority(room))!.revision };
  assert.equal((await act("owner/transfer", moderatorToken, transfer)).status, 403);
  assert.equal((await act("owner/transfer", ownerToken, transfer)).status, 200);
  assert.equal((await act("administrators", ownerToken)).status, 403);
  assert.equal((await (await act("administrators", peerToken)).json()).items.length, 2);
  assert.equal((await act("host/transfer", peerToken, { participantId: moderator.participantId })).status, 200,
    "the owner can grant host authority independently of the assignment");
  assert.equal((await act("session-control/lock", ownerToken, {})).status, 403, "the previous owner does not acquire an assignment");
  assert.equal((await act(revokePath, peerToken, { expectedRevision: 2 })).status, 200);

  assert.equal((await act("session-control/lock", moderatorToken, {})).status, 200, "independent host authority remains");
  assert.equal((await act("session-control/unlock", moderatorToken, {})).status, 200);
  assert.equal((await act("session-control/end", moderatorToken, {})).status, 403, "the host alone cannot end a personal room");
  assert.equal((await assign(moderator.participantId, 3, peerToken)).status, 201);
  assert.equal((await act("session-control/end", moderatorToken, {})).status, 200);
  assert.ok((await storage.roomIdentities.authority(room))?.lifecycle.endedAt);
});

test("room admin revocation: invitations and waiting decisions use current delegation without changing entry rules", postgres, async t => {
  const { storage, connection } = await fixture(t);
  await storage.identityProtocol.raise(2);
  const { call, issue, join } = await roomApi(t, connection);
  const { room, identity: owner } = await storage.createPersonalOwnedRoom({ tenantId, templateId, displayName: "Owner" });
  const { room: otherRoom } = await storage.createPersonalOwnedRoom({ tenantId, templateId, displayName: "Other owner" });
  const moderator = await storage.roomIdentities.create({ tenantId, roomId: room.roomId,
    displayName: "Moderator", baseRole: "guest", provenance: { kind: "guest" } });
  const ownerToken = (await join(owner)).token;
  const path = `/api/rooms/${room.roomId}`;
  const assigned = await call(`${path}/administrators`, ownerToken, { participantId: moderator.participantId, expectedRevision: 0 });
  assert.equal(assigned.status, 201);
  const { assignment } = await assigned.json() as { assignment: RoomAdministratorItem };
  const session = await join(moderator);
  assert.equal(session.role, "guest");
  assert.equal(session.isRoomAdministrator, true);
  const act = (suffix: string, body?: unknown) => call(`${path}/${suffix}`, session.token, body);
  assert.equal((await issue(room.roomId, { participantId: moderator.participantId })).status, 403, "an assignment is not entry proof");
  assert.equal((await call(`/api/rooms/${otherRoom.roomId}/invites`, session.token, {})).status, 403);
  assert.equal((await act("invites", { role: "admin" })).status, 400);
  const created = await act("invites", { role: "member", waitingRoomEnabled: true });
  assert.equal(created.status, 201);
  const invite = await created.json() as { inviteId: string; inviteLink: string };
  const inviteToken = new URL(invite.inviteLink).searchParams.get("invite");
  assert.ok(inviteToken);
  const list = await act("invites");
  assert.equal(list.status, 200);
  const { items } = await list.json();
  assert.equal(items[0].inviteId, invite.inviteId);
  assert.equal(items[0].tokenHash, undefined);
  assert.equal(items[0].inviteLink, undefined);

  const pending = async (displayName: string) => {
    const waiting = await issue(room.roomId, { inviteToken, displayName });
    assert.equal(waiting.status, 202);
    return await waiting.json() as { accessRequestId: string; waitingCredential: string };
  };
  const [accepted, denied, untouched] = await Promise.all([pending("Accepted"), pending("Denied"), pending("Untouched")]);
  assert.equal((await (await act("waiting-room")).json()).items.length, 3);
  const decide = (accessRequestId: string, decision: "approve" | "reject") => act(`waiting-room/${accessRequestId}/${decision}`, {});
  assert.equal((await decide(accepted.accessRequestId, "approve")).status, 200);
  assert.equal((await decide(accepted.accessRequestId, "approve")).status, 200);
  assert.equal((await decide(accepted.accessRequestId, "reject")).status, 409);
  assert.equal((await decide(denied.accessRequestId, "reject")).status, 200);
  assert.equal((await act("session-control/lock", {})).status, 200);
  assert.equal((await issue(room.roomId, { waitingCredential: accepted.waitingCredential })).status, 403);
  assert.equal((await act("session-control/unlock", {})).status, 200);
  const admitted = await issue(room.roomId, { waitingCredential: accepted.waitingCredential });
  assert.equal(admitted.status, 200);
  assert.equal((await admitted.json()).isRoomAdministrator, undefined);
  assert.equal((await issue(room.roomId, { waitingCredential: denied.waitingCredential })).status, 403);
  const revokeInvite = `invites/${invite.inviteId}/revoke`;
  const revokedInvite = await act(revokeInvite, {});
  assert.equal(revokedInvite.status, 200);
  const revoked = await revokedInvite.json();
  assert.ok(revoked.revokedAt);
  assert.deepEqual(await (await act(revokeInvite, {})).json(), revoked);
  assert.equal((await issue(room.roomId, { inviteToken })).status, 403);

  assert.equal((await call(`${path}/administrators/${assignment.assignmentId}/revoke`, ownerToken, { expectedRevision: 1 })).status, 200);
  for (const [route, body] of [["invites", undefined], ["invites", {}], [revokeInvite, {}], ["waiting-room", undefined]] as const) {
    assert.equal((await act(route, body)).status, 403);
  }
  assert.equal((await decide(untouched.accessRequestId, "approve")).status, 403);
  assert.equal((await storage.getWaitingRoomRequest(untouched.accessRequestId))?.status, "pending");
  const view = await act("session-control");
  assert.equal(view.status, 200);
  assert.equal((await view.json()).participant.isRoomAdministrator, undefined);
  assert.equal((await join(moderator)).isRoomAdministrator, undefined);
});

test("room admin revocation: a queued command loses to revocation and cannot use a later generation", postgres, async t => {
  const { pool, storage, connection, schema } = await fixture(t);
  await storage.identityProtocol.raise(2);
  connection.searchParams.set("application_name", schema);
  const { call, join } = await roomApi(t, connection);
  const { room, identity: owner } = await storage.createPersonalOwnedRoom({ tenantId, templateId, displayName: "Owner" });
  const moderator = await storage.roomIdentities.create({ tenantId, roomId: room.roomId,
    displayName: "Moderator", baseRole: "guest", provenance: { kind: "guest" } });
  const ownerToken = (await join(owner)).token;
  const moderatorToken = (await join(moderator)).token;
  const path = `/api/rooms/${room.roomId}`;
  const assign = (expectedRevision: number) => call(`${path}/administrators`, ownerToken, { participantId: moderator.participantId, expectedRevision });
  const assigned = await assign(0);
  assert.equal(assigned.status, 201);
  const { assignment } = await assigned.json() as { assignment: RoomAdministratorItem };
  const revoke = () => call(`${path}/administrators/${assignment.assignmentId}/revoke`, ownerToken, { expectedRevision: 1 });
  const lock = () => call(`${path}/session-control/lock`, moderatorToken, {});
  const list = () => call(`${path}/invites`, moderatorToken);
  const holder = await pool.connect();
  const pending: Promise<Response>[] = [];
  try {
    await holder.query("begin");
    await holder.query("select 1 from rooms where room_id=$1 for update", [room.roomId]);
    const { rows: [{ pid }] } = await holder.query("select pg_backend_pid() as pid");
    const waitForBlocked = async (count: number) => {
      for (let attempt = 0; attempt < 150; attempt++) {
        const { rows: [{ waiting }] } = await pool.query(`select count(*)::integer as waiting from pg_stat_activity
          where application_name=$1 and cardinality(pg_blocking_pids(pid))>0`, [schema]);
        if (waiting === count) return;
        await delay(10);
      }
      assert.fail(`expected ${count} requests queued on the held room row (backend ${pid})`);
    };
    const enqueue = (operation: () => Promise<Response>) => {
      const request = operation();
      void request.catch(() => undefined);
      pending.push(request);
    };
    enqueue(revoke);
    await waitForBlocked(1);
    enqueue(lock);
    enqueue(list);
    await waitForBlocked(3);
    await holder.query("commit");
    assert.deepEqual((await Promise.all(pending)).map(response => response.status), [200, 403, 403]);
  } finally {
    await holder.query("rollback");
    holder.release();
    await Promise.allSettled(pending);
  }
  const after = await storage.roomIdentities.authority(room);
  assert.equal(after?.lifecycle.lockedAt, null);
  assert.equal(after?.revision, 1);
  assert.equal((await lock()).status, 403);

  const reassigned = await assign(2);
  assert.equal(reassigned.status, 201);
  assert.notEqual((await reassigned.json()).assignment.assignmentId, assignment.assignmentId);
  const staleActor = { actorType: "room-session" as const, proof: moderator,
    expiresAtSeconds: Math.floor(Date.now() / 1000) + 60, roomAdministratorAssignmentId: assignment.assignmentId };
  await assert.rejects(storage.roomIdentities.transition(room, staleActor, after.revision, { type: "lock" }), { code: "identity_forbidden" });
  await assert.rejects(storage.createRoomInviteV2({ roomId: room.roomId, actor: staleActor, role: "guest",
    tokenHash: "a".repeat(43), waitingRoomEnabled: false, expiresAt: new Date(Date.now() + 60_000).toISOString() }), { code: "identity_forbidden" });
  assert.equal((await list()).status, 200);
  assert.equal((await lock()).status, 200, "a new command from the same session uses the new assignment");
});

test("room admin revocation: shared resources, plugin authoring and screen credentials are room scoped and fenced", postgres, async t => {
  const { storage, pool, connection, schema } = await fixture(t);
  const objectRoot = await mkdtemp(joinPath(tmpdir(), "vrata-administrator-objects-"));
  t.after(() => rm(objectRoot, { recursive: true, force: true }));
  connection.searchParams.set("application_name", schema);
  await storage.identityProtocol.raise(2);
  const internalToken = "room-administrator-test-internal";
  const api = await roomApi(t, connection, { DOCUMENT_LOCAL_UPLOAD_ROOT: objectRoot, ROOM_PLUGIN_LOCAL_UPLOAD_ROOT: objectRoot,
    VRATA_INTERNAL_SERVICE_TOKEN: internalToken });
  const { room, identity: owner } = await storage.createPersonalOwnedRoom({ tenantId, templateId, displayName: "Owner" });
  const { room: foreignRoom } = await storage.createPersonalOwnedRoom({ tenantId, templateId, displayName: "Foreign owner" });
  const guest = await storage.roomIdentities.create({ tenantId, roomId: room.roomId, displayName: "Guest administrator",
    baseRole: "guest", provenance: { kind: "guest" } });
  const ownerToken = (await api.join(owner)).token;
  const guestToken = (await api.join(guest)).token;
  const path = `/api/rooms/${room.roomId}`;
  const op = (suffix: string, method = "GET", body?: unknown, token = guestToken) => api.call(`${path}/${suffix}`, token, body, {}, method);
  const assign = async (expectedRevision: number) => {
    const response = await op("administrators", "POST", { participantId: guest.participantId, expectedRevision }, ownerToken);
    assert.equal(response.status, 201);
    return (await response.json() as { assignment: RoomAdministratorItem }).assignment.assignmentId;
  };
  const assignmentId = await assign(0);
  const revoke = () => op(`administrators/${assignmentId}/revoke`, "POST", { expectedRevision: 1 }, ownerToken);

  assert.equal((await api.call(path, guestToken)).status, 200);
  for (const suffix of ["manifest", "presence", "spaces"]) assert.equal((await op(suffix)).status, 200, suffix);
  for (const suffix of ["manifest", "spaces", "documents", "plugins/packages"]) {
    assert.equal((await api.call(`/api/rooms/${foreignRoom.roomId}/${suffix}`, guestToken)).status, 403, suffix);
  }
  assert.equal((await op(`presence/${owner.participantId}`, "PUT", { displayName: "Wrong participant" })).ok, false);
  assert.equal((await op("diagnostics")).status, 403);
  assert.equal((await op("xr-telemetry")).status, 403);
  assert.equal((await op("personal-state")).status, 403);
  assert.equal((await op("personal-state", "PUT", {})).status, 403);

  assert.equal((await op("notes/private", "PUT", { content: "Owner's private contents" }, ownerToken)).status, 201);
  assert.equal((await op("notes/shared", "PUT", { content: "Shared contents" })).status, 201);
  assert.equal((await op("notes/private", "PUT", { content: "Own private contents" })).status, 201);
  assert.equal((await op(`notes/private/versions?participantId=${owner.participantId}`)).status, 403);
  const archive = await (await op("notes/export")).text();
  assert.match(archive, /Shared contents/);
  assert.doesNotMatch(archive, /Owner's private contents/);

  const bundle = await storage.createSceneBundle({ bundleId: randomUUID(), storageKey: "fixture/scene.json",
    publicUrl: "https://example.test/fixture/scene.json", contentType: "application/json", provider: "minio-default", version: "test-v1" });
  assert.equal((await op("bind-scene-bundle", "POST", { bundleId: bundle.bundleId })).status, 200);
  assert.equal((await storage.getRoom(room.roomId))?.sceneBundleUrl, bundle.publicUrl);

  const pdf = await PDFDocument.create();
  pdf.addPage();
  const pdfBytes = Buffer.from(await pdf.save());
  const form = new FormData();
  form.set("document", new Blob([pdfBytes], { type: "application/pdf" }), "shared.pdf");
  const uploaded = await fetch(`${api.baseUrl}${path}/documents`, { method: "POST", body: form,
    headers: { authorization: `Bearer ${guestToken}` } });
  assert.equal(uploaded.status, 201);
  const { document } = await uploaded.json();
  const documentPath = `documents/${document.documentId}`;
  assert.equal((await op("documents")).status, 200);
  assert.deepEqual(Buffer.from(await (await op(`${documentPath}/download`)).arrayBuffer()), pdfBytes);
  assert.equal((await op(`${documentPath}/surface`, "POST", { surfaceId: "debug-main" })).status, 409);
  assert.equal((await op(`${documentPath}/presentation`)).status, 404);
  assert.equal((await op(`${documentPath}/surface`, "POST", { surfaceId: "debug-main" }, ownerToken)).status, 200);
  assert.equal((await op(`${documentPath}/presentation`)).status, 200);
  assert.equal((await op(`${documentPath}/surface`, "POST", { surfaceId: null }, ownerToken)).status, 200);

  const artifact = createRoomPluginArtifact({ schemaVersion: 1, sdkApiVersion: 1, id: "fixture", version: "1.0.0",
    displayName: "Fixture", requestedCapabilities: [], configSchema: {} }, "export function init() {}");
  const uploadPlugin = await fetch(`${api.baseUrl}${path}/plugins/packages`, { method: "POST", body: Buffer.from(artifact.bytes),
    headers: { authorization: `Bearer ${guestToken}`, "content-type": "application/octet-stream" } });
  assert.equal(uploadPlugin.status, 201);
  const plugin = (await uploadPlugin.json()).package;
  const library = await (await op("plugins/packages")).json();
  assert.equal(library.packages[0].packageId, plugin.packageId);
  assert.equal(library.packages[0].storageKey, undefined);
  const bindingInput = { expectedRevision: library.revision, packageId: plugin.packageId, version: plugin.version,
    artifactSha256: plugin.artifactSha256, enabled: true, config: {}, approvedCapabilities: [] };
  assert.equal((await op("plugins/bindings/fixture", "PUT", bindingInput)).status, 200);
  assert.equal((await op(`plugins/packages/${plugin.packageId}/content`)).status, 200);

  const requestScreen = () => api.call("/api/tokens/media", guestToken, {
    roomId: room.roomId, participantId: guest.participantId, canPublishVideo: true, canPublishAudio: false
  });
  const screenResponse = await requestScreen();
  assert.equal(screenResponse.status, 200);
  const { token } = await screenResponse.json();
  const screen = JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString("utf8"));
  assert.deepEqual(screen.video.canPublishSources, ["screen_share", "screen_share_audio"]);
  assert.equal((await verifyUserMediaIdentity(screen.video.room, screen.sub, screen.attributes))?.participantId, guest.participantId);
  const binding = await verifiedSourcePeer(screen.video.room, { identity: screen.sub, attributes: screen.attributes, kind: 0,
    permission: new ParticipantPermission({ canUpdateMetadata: screen.video.canUpdateOwnMetadata }) });
  assert.ok(binding);
  assert.equal(binding.roomAdministratorScreenAssignment, assignmentId);
  assert.equal(mayPublishScreen(await storage.roomIdentities.screenSourceAuthority(room), binding), true);

  const guardedAuthor = storage.roomPluginAccess.author({ actorType: "room-session", proof: guest,
    expiresAtSeconds: Math.floor(Date.now() / 1000) + 60, roomAdministratorAssignmentId: assignmentId });
  await guardedAuthor.authorize();
  const guard = (body: object) => api.call("/api/internal/document-surface-guard", undefined, body, { "x-vrata-internal-token": internalToken });
  const delegatedEffect = (id: string, permission: string) => ({ actorId: guest.participantId, permission, authority: {
      tenantId, identityId: guest.identityId, authEpoch: guest.authEpoch, expiresAtSeconds: Math.floor(Date.now() / 1000) + 60,
      roomAdministratorAssignmentId: id } });
  const authorizeEffect = (id: string, permission = "surface.create-object") =>
    guard({ action: "authorize-administrator", roomId: room.roomId, delegatedEffect: delegatedEffect(id, permission) });
  assert.equal((await authorizeEffect(assignmentId)).status, 200);
  assert.equal((await authorizeEffect(assignmentId, "surface.configure-audio")).status, 400);
  const instanceId = randomUUID();
  const generation = await storage.activateSurfaceHandler(await storage.readSurfaceHandlerGeneration(), instanceId);
  assert.ok(generation);
  const mark = (id: string, ordinal: number) => guard({ action: "mark-administrator", roomId: room.roomId, generation, instanceId,
    ordinal: String(ordinal), changes: [{ surfaceId: "debug-main", previousStamp: "00000000-0000-0000-0000-000000000000", stamp: randomUUID() }],
    delegatedEffect: delegatedEffect(id, "surface.create-object") });
  assert.deepEqual(await (await mark(assignmentId, 1)).json(), { status: "marked" });

  const holder = await pool.connect();
  const pending: Promise<Response>[] = [];
  try {
    await holder.query("begin");
    await holder.query("select 1 from rooms where room_id=$1 for update", [room.roomId]);
    const enqueue = async (request: Promise<Response>) => {
      void request.catch(() => undefined);
      pending.push(request);
      for (let attempt = 0; attempt < 150; attempt++) {
        const { rows: [{ waiting }] } = await pool.query(`select count(*)::integer as waiting from pg_stat_activity
          where application_name=$1 and cardinality(pg_blocking_pids(pid))>0`, [schema]);
        if (waiting === pending.length) return;
        await delay(10);
      }
      assert.fail(`expected ${pending.length} requests waiting on the room row`);
    };
    await enqueue(revoke());
    await enqueue(op(`${documentPath}/download`));
    await enqueue(op("notes/shared", "PUT", { content: "Rejected write" }));
    await holder.query("commit");
    const [revoked, download, note] = await Promise.all(pending);
    assert.deepEqual([revoked.status, download.status, note.status], [200, 403, 403]);
    assert.equal((await download.json()).reason, "permission_denied");
    assert.equal((await note.json()).reason, "permission_denied");
  } finally {
    await holder.query("rollback");
    holder.release();
    await Promise.allSettled(pending);
  }
  assert.equal((await op("notes/shared")).status, 200, "independent guest read is preserved");
  assert.equal((await storage.getRoomNote(room.roomId, "shared", null))?.content, "Shared contents");
  assert.equal((await op("plugins/packages")).status, 403);
  assert.equal((await op(`plugins/packages/${plugin.packageId}/content`)).status, 200, "runtime content is independent");
  assert.equal((await requestScreen()).status, 403);
  assert.equal(mayPublishScreen(await storage.roomIdentities.screenSourceAuthority(room), binding), false);

  const nextAssignment = await assign(2);
  assert.notEqual(nextAssignment, assignmentId);
  assert.equal((await authorizeEffect(assignmentId)).status, 409);
  assert.equal((await authorizeEffect(nextAssignment)).status, 200);
  assert.deepEqual(await (await mark(assignmentId, 3)).json(), { status: "administrator_denied" });
  assert.deepEqual(await (await mark(nextAssignment, 2)).json(), { status: "marked" }, "the denied ordinal did not update the surface");
  assert.equal(mayPublishScreen(await storage.roomIdentities.screenSourceAuthority(room), binding), false);
  await assert.rejects(guardedAuthor.releaseLibrary(() => assert.fail("stale author cannot release metadata")), { code: "identity_forbidden" });
  const freshLibrary = await (await op("plugins/packages")).json();
  assert.equal((await op("plugins/bindings/fixture", "DELETE", { expectedRevision: freshLibrary.revision })).status, 200);
  assert.equal((await op(`plugins/packages/${plugin.packageId}`, "DELETE")).status, 200);
  assert.equal((await op(documentPath, "DELETE")).status, 200);
});
