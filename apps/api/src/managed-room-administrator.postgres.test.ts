import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test, { type TestContext } from "node:test";
import { Pool } from "pg";
import { PostgresStorage } from "./storage.js";
import { startApiProcess, type ApiProcess } from "./testing/api-process.js";
import { createIntegrationTestKey, integrationKeysEnv, signIntegrationAssertion } from "./testing/integration-assertions.js";

const postgresUrl = process.env.VRATA_TEST_POSTGRES_URL;
const postgres = { skip: !postgresUrl && !process.env.CI, timeout: 120_000 };
const tenantId = `pt_${"A".repeat(26)}`;
const otherTenantId = `pt_${"B".repeat(26)}`;
const ownerSubject = `acct_${"A".repeat(26)}`;
const firstSubject = `acct_${"B".repeat(26)}`;
const secondSubject = `acct_${"C".repeat(26)}`;
const otherSubject = `acct_${"D".repeat(26)}`;
const portal = createIntegrationTestKey();
const otherPortal = createIntegrationTestKey("other-portal", "portal:prod");
const newKey = () => randomUUID().replaceAll("-", "");

async function fixture(t: TestContext, migrate = false) {
  assert.ok(postgresUrl, "VRATA_TEST_POSTGRES_URL is required in CI");
  const schema = `managed_room_admin_${newKey()}`;
  const admin = new Pool({ connectionString: postgresUrl });
  const connection = new URL(postgresUrl);
  connection.searchParams.set("options", `-c search_path=${schema},public`);
  const pool = new Pool({ connectionString: connection.href });
  let api: ApiProcess | undefined;
  t.after(async () => {
    try {
      await api?.stop();
      await pool.end();
      await admin.query(`drop schema if exists "${schema}" cascade`);
    } finally { await admin.end(); }
  });
  await admin.query(`create schema "${schema}"`);
  const storage = new PostgresStorage(pool);
  await storage.init();
  await storage.identityProtocol.raise(2);
  if (migrate) await pool.query("drop table integration_room_administrators");
  await storage.upsertIntegrationTenant({ tenantId, managedBy: portal.issuer, displayName: "Room tenant" });
  await storage.upsertIntegrationTenant({ tenantId: otherTenantId, managedBy: portal.issuer, displayName: "Other tenant" });

  const roomId = randomUUID();
  const otherRoomId = randomUUID();
  const bundle = {
    tenantId, bundleId: "office", archiveSha256: "a".repeat(64), contentHash: `sha256:${"b".repeat(64)}`,
    sizeBytes: 0, files: [], state: "candidate" as const, createdAt: new Date().toISOString(), validation: { issues: [] }
  };
  for (const [id, version, owner] of [[roomId, "v1", ownerSubject], [otherRoomId, "v2", otherSubject]] as const) {
    const scene = await storage.registerPrivateSceneVersion({ ...bundle, version, bundleVersionId: randomUUID() });
    assert.ok(scene);
    await storage.createManagedRoom({ roomId: id, tenantId, name: "Custom room" }, {
      managedBy: portal.issuer, kind: "custom", customVersion: scene, ownerSubject: owner,
      accessUntil: new Date(Date.now() + 3_600_000).toISOString(), graceSeconds: 0, operationId: randomUUID()
    });
    assert.equal(await storage.publishPrivateScene(id, scene.bundleVersionId, null, randomUUID()), true);
  }
  // API startup applies the additive schema even to rooms created before the table existed.
  api = await startApiProcess({
    POSTGRES_URL: connection.href, STATE_TOKEN_SECRET: "managed-room-administrator-postgres-secret",
    VRATA_PORTAL_MANAGED: "true", VRATA_INTEGRATION_KEYS: integrationKeysEnv([portal, otherPortal]),
    VRATA_PRIVATE_SCENE_APPROVAL: JSON.stringify({
      tenantId, ownerSubject, bundleId: bundle.bundleId, version: "v1", archiveSha256: bundle.archiveSha256, guestAccessRoomId: roomId
    }),
    RUNTIME_BASE_URL: "https://app.example.test", LIVEKIT_URL: ""
  });
  const { baseUrl, logs } = api;
  const roomPath = `/integration/v1/tenants/${tenantId}/rooms/${roomId}`;
  const otherRoomPath = `/integration/v1/tenants/${tenantId}/rooms/${otherRoomId}`;
  const rosterPath = `${roomPath}/administrators`;
  const call = async (method: string, path: string, input: { token?: string; key?: string; body?: unknown } = {}) => {
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (path.startsWith("/integration/")) headers.authorization = `Bearer ${input.token ?? signIntegrationAssertion(portal)}`;
    if (input.key !== undefined) headers["idempotency-key"] = input.key;
    const response = await fetch(`${baseUrl}${path}`, {
      method, headers, body: JSON.stringify(input.body), signal: AbortSignal.timeout(10_000)
    });
    return { status: response.status, headers: response.headers, body: await response.json() };
  };
  const asOwner = () => signIntegrationAssertion(portal, { sub: ownerSubject });
  const list = () => call("GET", rosterPath, { token: asOwner() });
  const assign = (subject: string, expectedRevision: number, key = newKey()) =>
    call("POST", rosterPath, { token: asOwner(), key, body: { subject, expectedRevision } });
  return { pool, storage, roomId, roomPath, otherRoomPath, rosterPath, call, asOwner, list, assign, logs };
}

test("room admin compat: custom room roster is scoped to the signed owner and leaves existing entry unchanged", postgres, async t => {
  const { storage, roomId, roomPath, otherRoomPath, rosterPath, call, asOwner, list, assign, logs } = await fixture(t, true);
  const exchange = (entryUrl: string) => call("POST", "/api/room-grants/exchange", {
    body: { roomId, code: new URL(entryUrl).hash.slice("#grant=".length), displayName: "Participant" }
  });
  const ownerGrant = () => call("POST", `${roomPath}/grants`, {
    key: newKey(), body: { role: "host", purpose: "visit", subject: ownerSubject }
  });
  const initialRoom = await call("GET", roomPath);
  assert.deepEqual([initialRoom.status, initialRoom.body.contract, initialRoom.body.ownerSubject, initialRoom.body.guestAccess],
    [200, "platform-integration-v1", ownerSubject, "owner"]);
  const initialOwnerGrant = await ownerGrant();
  assert.equal(initialOwnerGrant.status, 201, logs());
  const initialOwner = await exchange(initialOwnerGrant.body.entryUrl);
  assert.deepEqual([initialOwner.status, initialOwner.body.role], [200, "host"]);
  assert.deepEqual((await list()).body, { revision: 0, items: [] });

  const firstKey = newKey();
  const first = await assign(firstSubject, 0, firstKey);
  assert.equal(first.status, 201, logs());
  assert.deepEqual(first.body, { revision: 1, assignment: {
    assignmentId: first.body.assignment.assignmentId, subject: firstSubject, assignedAt: first.body.assignment.assignedAt
  } });
  const firstId = first.body.assignment.assignmentId as string;
  assert.match(firstId, /^[0-9a-f-]{36}$/);
  const second = await assign(secondSubject, 1);
  assert.equal(second.status, 201);
  assert.deepEqual((await list()).body, { revision: 2, items: [first.body.assignment, second.body.assignment] });
  assert.deepEqual((await assign(firstSubject, 2)).body, { assignment: first.body.assignment, revision: 2 });
  assert.deepEqual((await assign(firstSubject, 2, firstKey)).body.error.code, "idempotency_key_reused");
  const stale = await assign(firstSubject, 1);
  assert.deepEqual([stale.status, stale.body.error.code, stale.body.error.details.currentRevision], [409, "revision_mismatch", 2]);

  const revokePath = `${rosterPath}/${firstId}/revoke`;
  const revoke = (expectedRevision: number, key = newKey()) =>
    call("POST", revokePath, { token: asOwner(), key, body: { expectedRevision } });
  const revocationKey = newKey();
  const revoked = await revoke(2, revocationKey);
  assert.deepEqual([revoked.status, revoked.body.assignmentId, revoked.body.revision], [200, firstId, 3]);
  assert.ok(Number.isFinite(Date.parse(revoked.body.revokedAt)));
  const replay = await revoke(2, revocationKey);
  assert.equal(replay.headers.get("idempotency-replayed"), "true");
  assert.deepEqual(replay.body, revoked.body);
  assert.deepEqual((await revoke(3)).body, revoked.body);
  const firstReplay = await assign(firstSubject, 0, firstKey);
  assert.equal(firstReplay.headers.get("idempotency-replayed"), "true");
  assert.deepEqual(firstReplay.body, first.body);
  assert.deepEqual((await list()).body, { revision: 3, items: [second.body.assignment] });

  const rosterWrite = (token?: string, key = newKey(), body: unknown = { subject: firstSubject, expectedRevision: 0 }) =>
    call("POST", rosterPath, { token, key, body });
  const denied = await rosterWrite(signIntegrationAssertion(portal, { sub: secondSubject }), firstKey);
  assert.deepEqual([denied.status, denied.body.error.code], [403, "room_administrator_forbidden"]);
  const impersonation = await rosterWrite(undefined, newKey(), { subject: firstSubject, expectedRevision: 3, actorSubject: ownerSubject });
  assert.deepEqual([impersonation.status, impersonation.body.error.code], [401, "unauthenticated"]);
  const ownerGrantAfter = await ownerGrant();
  assert.equal(ownerGrantAfter.status, 201);
  const ownerAfter = await exchange(ownerGrantAfter.body.entryUrl);
  assert.deepEqual([ownerAfter.status, ownerAfter.body.role, ownerAfter.body.participantId],
    [200, "host", initialOwner.body.participantId]);
  assert.deepEqual((await call("GET", roomPath)).body, initialRoom.body);
  const legacyGrantToAdministrator = await call("POST", `${roomPath}/grants`, {
    key: newKey(), body: { role: "member", purpose: "visit", subject: secondSubject }
  });
  assert.deepEqual([legacyGrantToAdministrator.status, legacyGrantToAdministrator.body.error.code], [400, "invalid_request"]);

  // Open the legacy invite mode to obtain an ordinary guest session and check its actual token.
  assert.equal((await call("PATCH", `${roomPath}/access`, { key: newKey(), body: { guestAccess: "invite", expectedRevision: 0 } })).status, 200);
  const guestGrant = await call("POST", `${roomPath}/grants`, {
    key: newKey(), body: { role: "guest", purpose: "invite", expectedRoomRevision: 1 }
  });
  assert.equal(guestGrant.status, 201);
  const guest = await exchange(guestGrant.body.entryUrl);
  assert.deepEqual([guest.status, guest.body.role], [200, "guest"]);

  for (const [path, token, status, code] of [
    [rosterPath, guest.body.sessionToken, 401, "unauthenticated"],
    [rosterPath, signIntegrationAssertion(portal, { sub: "guest" }), 401, "unauthenticated"],
    [rosterPath, signIntegrationAssertion(portal, { sub: ownerSubject, scope: "getRoom" }), 403, "forbidden_scope"],
    [rosterPath, signIntegrationAssertion(portal, { sub: otherSubject }), 403, "room_administrator_forbidden"],
    [rosterPath, signIntegrationAssertion(otherPortal, { sub: ownerSubject }), 403, "tenant_mismatch"],
    [rosterPath.replace(tenantId, otherTenantId), asOwner(), 404, "room_not_found"],
    [`${otherRoomPath}/administrators`, asOwner(), 403, "room_administrator_forbidden"]
  ] as const) {
    const result = await call("GET", path, { token });
    assert.deepEqual([result.status, result.body.error.code], [status, code], path);
  }
  const foreignRevoke = await call("POST", `${otherRoomPath}/administrators/${firstId}/revoke`, {
    token: signIntegrationAssertion(portal, { sub: otherSubject }), key: newKey(), body: { expectedRevision: 0 }
  });
  assert.deepEqual([foreignRevoke.status, foreignRevoke.body.error.code], [404, "room_administrator_assignment_not_found"]);
  const renewed = await assign(firstSubject, 3);
  assert.equal(renewed.status, 201);
  assert.notEqual(renewed.body.assignment.assignmentId, firstId);
  await storage.init();
  assert.deepEqual((await list()).body, { revision: 4, items: [second.body.assignment, renewed.body.assignment] });
});

test("room admin compat: managed writes serialize on the roster and roll back with their operation result", postgres, async t => {
  const { pool, rosterPath, call, asOwner, assign, list } = await fixture(t);
  const concurrent = await Promise.all([assign(firstSubject, 0), assign(secondSubject, 0)]);
  assert.deepEqual(concurrent.map(result => result.status).sort(), [201, 409]);
  const winner = concurrent.find(result => result.status === 201)!.body.assignment;
  assert.deepEqual((await list()).body, { revision: 1, items: [winner] });

  await pool.query(`create function reject_admin_result() returns trigger language plpgsql as $$
    begin raise exception 'test: result persistence failed'; end $$;
    create trigger reject_admin_result before update on integration_operations
    for each row when (new.kind = 'room.administrator.revoke' and new.state = 'succeeded')
    execute function reject_admin_result()`);
  const idempotencyKey = newKey();
  const revoke = () => call("POST", `${rosterPath}/${winner.assignmentId}/revoke`, {
    token: asOwner(), key: idempotencyKey, body: { expectedRevision: 1 }
  });
  assert.equal((await revoke()).status, 503);
  assert.deepEqual((await list()).body, { revision: 1, items: [winner] });
  await pool.query("drop trigger reject_admin_result on integration_operations");
  assert.equal((await revoke()).status, 200);
  assert.deepEqual((await list()).body, { revision: 2, items: [] });
});
