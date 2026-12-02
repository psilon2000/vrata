import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test, { type TestContext } from "node:test";
import { Pool } from "pg";
import { createRoomIdentityCodec } from "@vrata/shared-types/identity-credential";
import { createRoomSessionV2Codec } from "@vrata/shared-types/room-session-v2";
import type { RoomIdentityRecord, RoomIdentityScope } from "./identity/contracts.js";
import type { RoomAdministratorItem } from "./identity/room-administrators.js";
import { PostgresStorage } from "./storage.js";
import { startApiProcess } from "./testing/api-process.js";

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
  return { pool, storage, connection };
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
  const api = await startApiProcess({
    POSTGRES_URL: connection.href, STATE_TOKEN_SECRET: secret, CONTROL_PLANE_ADMIN_TOKEN: operatorToken,
    FEATURE_HOST_CONTROLS: "true", FEATURE_ROOM_STATE_REALTIME: "false"
  });
  t.after(() => api.stop());
  const call = (path: string, token?: string, body?: unknown, headers: Record<string, string> = {}) => fetch(`${api.baseUrl}${path}`, {
    method: body === undefined ? "GET" : "POST", body: body === undefined ? undefined : JSON.stringify(body),
    headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers },
    signal: AbortSignal.timeout(10_000)
  });
  const { room, identity: owner } = await storage.createPersonalOwnedRoom({ tenantId, templateId, displayName: "Private owner" });
  const { room: foreignRoom, identity: foreignOwner } = await storage.createPersonalOwnedRoom({ tenantId, templateId, displayName: "Foreign owner" });
  const roster = (scope: RoomIdentityScope) => `/api/rooms/${scope.roomId}/administrators`;
  const path = roster(room);
  const join = async (identity: RoomIdentityRecord) => {
    const response = await call("/api/tokens/state", undefined, { identityProtocolVersion: 2, roomId: identity.roomId,
      identityCredential: ownerProofs.sign(identity) });
    assert.equal(response.status, 200);
    return await response.json() as { token: string; role: string; isOwner: boolean };
  };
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
