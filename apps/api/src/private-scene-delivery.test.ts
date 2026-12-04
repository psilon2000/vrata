import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import test from "node:test";
import { privateDescriptor, privateGuestSceneSwitchAccess, servePrivateAsset } from "./private-scene-delivery.js";
import type { PrivateSceneApproval, PrivateSceneVersion } from "./private-scene-release.js";
import { MemoryStorage } from "./storage.js";

test("private asset access stops at the expiry advertised in the server descriptor", async (t) => {
  const now = Date.parse("2026-11-24T10:49:00Z"), iso = new Date(now).toISOString();
  t.mock.timers.enable({ apis: ["Date"], now });
  const storage = new MemoryStorage();
  const secret = "test-secret";
  const server = createServer((req, res) => void servePrivateAsset(req, res, storage, secret));
  server.listen(0, "127.0.0.1");
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  await once(server, "listening");
  const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

  const approval = {
    tenantId: "pt_01JBQ7Z8K3M4N5P6Q7R8S9T0VW", ownerSubject: "acct_01JBQ7Z8K3M4N5P6Q7R8S9T0VW",
    bundleId: "mine", version: "v1", archiveSha256: "a".repeat(64)
  };
  const { tenantId, ownerSubject, bundleId, version, archiveSha256 } = approval;
  const scene: PrivateSceneVersion = {
    tenantId, bundleId, version, archiveSha256, state: "candidate", bundleVersionId: "v1", contentHash: "test-hash",
    files: [{ path: "scene.json", sha256: "test-hash", sizeBytes: 2, contentType: "application/json" }],
    sizeBytes: 2, createdAt: iso, validation: { issues: [] }
  };
  const room = {
    ...(await storage.getRoom("demo-room"))!, tenantId,
    managed: {
      kind: "custom" as const, status: "active" as const, ownerSubject, managedBy: "portal",
      publishedVersionId: scene.bundleVersionId, bundleContentHash: scene.contentHash,
      accessUntil: new Date(now + 900_000).toISOString(), graceSeconds: 0,
      revision: 1, createdAt: iso, updatedAt: iso, accessEpoch: "epoch"
    }
  };
  const grant = {
    grantId: "grant", roomId: room.roomId, tenantId, subject: ownerSubject, role: "host" as const, purpose: "visit" as const,
    maxUses: 1, usedCount: 1, expiresAt: room.managed.accessUntil, revokedAt: null, revokeReason: null,
    displayName: null, returnContext: null, revision: 1, lastOperationId: null, createdAt: iso, updatedAt: iso
  };
  t.mock.method(storage, "getRoom", async () => room);
  t.mock.method(storage, "getPrivateSceneVersion", async () => scene);
  t.mock.method(storage, "getManagedRoomGrant", async () => grant);
  const env = {
    NODE_ENV: "test", VRATA_PRIVATE_ASSET_ORIGIN: origin, RUNTIME_BASE_URL: "https://app.example",
    VRATA_PRIVATE_SCENE_APPROVAL: JSON.stringify(approval)
  };
  const previous = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]));
  Object.assign(process.env, env);
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  const exp = now + 600_000;
  const descriptor = privateDescriptor(room, scene, grant.grantId, (now + 900_000) / 1000, secret);
  const administratorDescriptor = privateDescriptor(room, scene, grant.grantId, (now + 900_000) / 1000, secret, { administrator: true });
  assert.ok(descriptor);
  assert.ok(administratorDescriptor);
  assert.equal(descriptor.issuedAt, iso);
  assert.equal(Date.parse(descriptor.expiresAt), exp);
  assert.equal(Date.parse(descriptor.refreshAfter), exp - 30_000);
  const shortSession = privateDescriptor(room, scene, grant.grantId, (now + 60_000) / 1000, secret, { administrator: true });
  assert.equal(Date.parse(shortSession!.expiresAt), now + 60_000);
  const shortRoom = { ...room, managed: { ...room.managed, accessUntil: new Date(now + 90_000).toISOString() } };
  const shortRoomDescriptor = privateDescriptor(shortRoom, scene, grant.grantId, (now + 900_000) / 1000, secret, { administrator: true });
  assert.equal(Date.parse(shortRoomDescriptor!.expiresAt), now + 90_000);
  t.mock.timers.setTime(exp - 1);
  assert.equal((await fetch(descriptor.manifestUrl, { method: "HEAD" })).status, 200);
  assert.equal((await fetch(administratorDescriptor.manifestUrl, { method: "HEAD" })).status, 200);
  t.mock.timers.setTime(exp);
  assert.equal((await fetch(descriptor.manifestUrl, { method: "HEAD" })).status, 403);
  assert.equal((await fetch(administratorDescriptor.manifestUrl, { method: "HEAD" })).status, 403);
});

test("guest switch approval is scoped to the exact room and published archive", async (t) => {
  const storage = new MemoryStorage();
  const roomId = "9a7f757b-6e17-4b79-a460-f75f0f3e5b24";
  const storedApproval: PrivateSceneApproval = {
    tenantId: "pt_01JBQ7Z8K3M4N5P6Q7R8S9T0VW", ownerSubject: "acct_01JBQ7Z8K3M4N5P6Q7R8S9T0VW",
    bundleId: "mine", version: "v1", archiveSha256: "a".repeat(64), guestAccessRoomId: roomId, guestSwitchEffectId: "hearth"
  };
  const now = new Date();
  const version: PrivateSceneVersion = {
    tenantId: storedApproval.tenantId, bundleId: storedApproval.bundleId, version: storedApproval.version,
    archiveSha256: storedApproval.archiveSha256, bundleVersionId: "version-1", contentHash: "content1",
    state: "candidate", files: [], effectSwitches: [{ id: "hearth", enabled: false }], sizeBytes: 0,
    createdAt: now.toISOString(), validation: { issues: [] }
  };
  const room = {
    ...(await storage.getRoom("demo-room"))!, roomId, tenantId: storedApproval.tenantId, roomType: "personal" as const,
    managed: {
      kind: "custom" as const, status: "active" as const, ownerSubject: storedApproval.ownerSubject, managedBy: "portal",
      publishedVersionId: version.bundleVersionId, bundleContentHash: version.contentHash,
      accessUntil: new Date(+now + 60_000).toISOString(), graceSeconds: 0,
      revision: 1, createdAt: now.toISOString(), updatedAt: now.toISOString(), accessEpoch: "epoch"
    }
  };
  t.mock.method(storage, "getPrivateSceneVersion", async () => version);
  const oldApproval = process.env.VRATA_PRIVATE_SCENE_APPROVAL;
  t.after(() => {
    if (oldApproval === undefined) delete process.env.VRATA_PRIVATE_SCENE_APPROVAL;
    else process.env.VRATA_PRIVATE_SCENE_APPROVAL = oldApproval;
  });
  const approve = (patch: Partial<PrivateSceneApproval> = {}) => {
    process.env.VRATA_PRIVATE_SCENE_APPROVAL = JSON.stringify({ ...storedApproval, ...patch });
  };
  approve();
  assert.deepEqual(await privateGuestSceneSwitchAccess(storage, room), { versionId: "version-1", effectId: "hearth" });
  assert.equal(await privateGuestSceneSwitchAccess(storage, { ...room, roomId: "another-room" }), undefined);
  assert.equal(await privateGuestSceneSwitchAccess(storage, { ...room, managed: { ...room.managed, publishedVersionId: "version-2" } }), undefined);
  assert.equal(await privateGuestSceneSwitchAccess(storage, { ...room, managed: { ...room.managed, bundleContentHash: "content2" } }), undefined);
  for (const change of [{ guestSwitchEffectId: undefined }, { guestSwitchEffectId: "undeclared" }, { guestSwitchEffectId: "?" },
    { guestAccessRoomId: undefined }, { version: "v2" }, { archiveSha256: "b".repeat(64) }]) {
    approve(change);
    assert.equal(await privateGuestSceneSwitchAccess(storage, room), undefined);
  }
});
