import { randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { roomFenceTransaction } from "./identity/fence-transaction.js";
import { revokeManagedAdministratorIdentities } from "./identity/postgres.js";
import type { PrivateRoomGuestAccess } from "./private-room-guest-access.js";
import type { IntegrationOperationWriter, IntegrationStore, ManagedRoomGrantInput, ManagedRoomGrantIssueResult, RoomRecord } from "./storage-contracts.js";
import { PostgresIntegrationOperations } from "./storage-integration-operations.js";
import { insertManagedRoomGrant } from "./storage-managed-rooms.js";

type RosterCommand =
  | { type: "list" }
  | { type: "assign"; subject: string; expectedRevision: number }
  | { type: "revoke"; assignmentId: string; expectedRevision: number };

export type ManagedRoomAdministratorMutation = Exclude<RosterCommand, { type: "list" }>;

interface AssignmentItem {
  assignmentId: string;
  subject: string;
  assignedAt: string;
}

type RosterResult =
  | { type: "list"; revision: number; items: AssignmentItem[] }
  | { type: "assign"; revision: number; assignment: AssignmentItem; created: boolean }
  | { type: "revoke"; revision: number; assignmentId: string; revokedAt: string }
  | { type: "revision_mismatch"; revision: number }
  | { type: "room_administrator_assignment_not_found" };

interface AdministrationScope {
  tenantId: string;
  roomId: string;
  principal: string;
  accountSubject: string;
}

interface OwnerRoster {
  execute(): Promise<RosterResult>;
  operations: IntegrationOperationWriter;
}

type ScopedResult<T> = { value: T } | "room_not_found" | "room_administrator_forbidden";
type UpdateGuestAccessResult = ReturnType<IntegrationStore["updateManagedRoomAccess"]>;
type GrantInput = Pick<ManagedRoomGrantInput, "grantId" | "codeHash" | "expiresAt" | "returnContext" | "operationId">;

interface RoomAdministration {
  room: RoomRecord;
  assignmentId: string | null;
  operations: IntegrationOperationWriter;
  updateGuestAccess(revision: number, guestAccess: PrivateRoomGuestAccess, operationId: string): UpdateGuestAccessResult;
  issueGuestInvite(input: GrantInput & { expectedRoomRevision: number }): Promise<ManagedRoomGrantIssueResult>;
}

export interface ManagedRoomAdministratorStorage {
  withOwnerRoster<T>(scope: AdministrationScope, command: RosterCommand, call: (roster: OwnerRoster) => Promise<T>): Promise<ScopedResult<T>>;
  withEntryAssignment<T>(scope: AdministrationScope, assignmentId: string, call: (entry: {
    operations: IntegrationOperationWriter;
    issue(input: GrantInput): Promise<ManagedRoomGrantIssueResult>;
  }) => Promise<T>): Promise<ScopedResult<T> | "scene_not_published">;
  withAdministration<T>(scope: AdministrationScope, options: { write?: boolean; expectedAssignmentId?: string | null },
    call: (administration: RoomAdministration) => Promise<T>): Promise<ScopedResult<T>>;
}

interface AssignmentRow {
  assignment_id: string;
  subject: string;
  assigned_at: Date;
}

function assignmentItem(row: AssignmentRow): AssignmentItem {
  return { assignmentId: row.assignment_id, subject: row.subject, assignedAt: row.assigned_at.toISOString() };
}

function operationWriter(client: PoolClient): IntegrationOperationWriter {
  const operations = new PostgresIntegrationOperations(client);
  return {
    beginIntegrationOperation: input => operations.begin(input),
    claimIntegrationOperation: (id, lease) => operations.claim(id, lease),
    completeIntegrationOperation: (id, outcome) => operations.complete(id, outcome),
    releaseIntegrationOperation: id => operations.release(id)
  };
}

async function lockAddressedRoom(client: PoolClient, scope: AdministrationScope, write: boolean) {
  const { rows: [room] } = await client.query<{ owner_subject: string }>(`
    select m.owner_subject from integration_rooms m
    join integration_tenants t on t.tenant_id = m.tenant_id and t.managed_by = m.managed_by
    join rooms r on r.room_id = m.room_id and r.tenant_id = m.tenant_id
    where m.tenant_id = $1 and m.room_id = $2 and m.managed_by = $3 and m.kind = 'custom' and m.owner_subject is not null
    ${write ? "for no key update of m" : "for share of m"}`, [scope.tenantId, scope.roomId, scope.principal]);
  return room;
}

async function lockRoomForWrite(client: PoolClient, scope: AdministrationScope) {
  // Identity transitions and effects fence on rooms; managed grant issue
  // and consumption fence on integration_rooms. Writers of both lock rooms first.
  return (await client.query("select 1 from rooms where tenant_id=$1 and room_id=$2 for update",
    [scope.tenantId, scope.roomId])).rowCount === 1;
}

async function activeAssignmentId(client: PoolClient, scope: AdministrationScope): Promise<string | null> {
  const { rows: [active] } = await client.query<{ assignment_id: string }>(`select assignment_id from integration_room_administrators
    where room_id=$1 and subject=$2 and revoked_at is null`, [scope.roomId, scope.accountSubject]);
  return active?.assignment_id ?? null;
}

async function executeCommand(client: PoolClient, scope: AdministrationScope, command: RosterCommand): Promise<RosterResult> {
  const { roomId } = scope;
  const { rows: [{ revision }] } = await client.query<{ revision: number }>(`
    select coalesce(max(revision), 0) as revision from integration_room_administrators where room_id = $1`, [roomId]);
  if (command.type === "list") {
    const { rows } = await client.query<AssignmentRow>(`
      select assignment_id, subject, assigned_at from integration_room_administrators
      where room_id = $1 and revoked_at is null order by assigned_at, assignment_id`, [roomId]);
    return { type: "list", revision, items: rows.map(assignmentItem) };
  }
  if (revision !== command.expectedRevision) return { type: "revision_mismatch", revision };
  if (command.type === "assign") {
    const { rows: [existing] } = await client.query<AssignmentRow>(`
      select assignment_id, subject, assigned_at from integration_room_administrators
      where room_id = $1 and subject = $2 and revoked_at is null`, [roomId, command.subject]);
    if (existing) return { type: "assign", revision, assignment: assignmentItem(existing), created: false };
    const { rows: [created] } = await client.query<AssignmentRow>(`
      insert into integration_room_administrators (room_id, assignment_id, subject, revision)
      values ($1, $2, $3, $4) returning assignment_id, subject, assigned_at`,
    [roomId, randomUUID(), command.subject, revision + 1]);
    return { type: "assign", revision: revision + 1, assignment: assignmentItem(created), created: true };
  }
  const { rows: [existing] } = await client.query<{ revoked_at: Date | null }>(`
    select revoked_at from integration_room_administrators where room_id = $1 and assignment_id = $2`, [roomId, command.assignmentId]);
  if (!existing) return { type: "room_administrator_assignment_not_found" };
  if (existing.revoked_at) {
    return { type: "revoke", revision, assignmentId: command.assignmentId, revokedAt: existing.revoked_at.toISOString() };
  }
  const { rows: [revoked] } = await client.query<{ revoked_at: Date }>(`
    update integration_room_administrators set revoked_at = clock_timestamp(), revision = $3
    where room_id = $1 and assignment_id = $2 returning revoked_at`, [roomId, command.assignmentId, revision + 1]);
  const revokedAt = revoked.revoked_at.toISOString();
  if (await revokeManagedAdministratorIdentities(client, scope, command.assignmentId, revokedAt)) {
    await client.query("update integration_rooms set rotate_requested_at=clock_timestamp() where room_id=$1", [roomId]);
  }
  return { type: "revoke", revision: revision + 1, assignmentId: command.assignmentId, revokedAt };
}

export function createPostgresManagedRoomAdministrators(pool: Pool, storage: {
  getRoom(client: PoolClient, roomId: string): Promise<RoomRecord | null>;
  updateGuestAccess(client: PoolClient, roomId: string, revision: number, guestAccess: PrivateRoomGuestAccess,
    operationId: string): UpdateGuestAccessResult;
}): ManagedRoomAdministratorStorage {
  return {
    withOwnerRoster(scope, command, call) {
      return roomFenceTransaction(pool, {}, async client => {
        const write = command.type !== "list";
        if (write && !await lockRoomForWrite(client, scope)) return "room_not_found";
        const room = await lockAddressedRoom(client, scope, write);
        if (!room) return "room_not_found";
        if (room.owner_subject !== scope.accountSubject) return "room_administrator_forbidden";
        // Commit the roster and its saved response together, including on an uncertain commit or a retry.
        const value = await call({
          execute: () => executeCommand(client, scope, command),
          operations: operationWriter(client)
        });
        return { value };
      });
    },
    withEntryAssignment(scope, assignmentId, call) {
      return roomFenceTransaction(pool, {}, async client => {
        const room = await lockAddressedRoom(client, scope, true);
        if (!room) return "room_not_found";
        if (await activeAssignmentId(client, scope) !== assignmentId) return "room_administrator_forbidden";
        const published = await client.query("select 1 from integration_private_room_versions where room_id=$1 and published", [scope.roomId]);
        if (!published.rowCount) return "scene_not_published";
        return { value: await call({
          operations: operationWriter(client),
          issue: input => insertManagedRoomGrant(client, { ...input, roomId: scope.roomId, subject: scope.accountSubject,
            role: "member", purpose: "visit", maxUses: 1 }, assignmentId)
        }) };
      });
    },
    withAdministration(scope, options, call) {
      return roomFenceTransaction(pool, {}, async client => {
        const { roomId, accountSubject } = scope;
        if (options.write && !await lockRoomForWrite(client, scope)) return "room_not_found";
        const addressed = await lockAddressedRoom(client, scope, options.write === true);
        if (!addressed) return "room_not_found";
        const owner = addressed.owner_subject === accountSubject;
        const assignmentId = owner ? null : await activeAssignmentId(client, scope);
        if ((!owner && !assignmentId) || (options.expectedAssignmentId !== undefined && options.expectedAssignmentId !== assignmentId)) {
          return "room_administrator_forbidden";
        }
        const room = await storage.getRoom(client, roomId);
        if (!room?.managed) return "room_not_found";
        // Check authority before any saved reply, and keep it through the effect and saved result.
        return { value: await call({
          room, assignmentId, operations: operationWriter(client),
          updateGuestAccess: (revision, guestAccess, operationId) => storage.updateGuestAccess(client, roomId, revision, guestAccess, operationId),
          issueGuestInvite: input => insertManagedRoomGrant(client, { ...input, roomId, role: "guest", purpose: "invite", maxUses: 1 })
        }) };
      });
    }
  };
}
