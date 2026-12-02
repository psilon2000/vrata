import { randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { roomFenceTransaction } from "./identity/fence-transaction.js";
import type { IntegrationOperationWriter } from "./storage-contracts.js";
import { PostgresIntegrationOperations } from "./storage-integration-operations.js";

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

interface RosterScope {
  tenantId: string;
  roomId: string;
  principal: string;
  accountSubject: string;
}

interface OwnerRoster {
  execute(command: RosterCommand): Promise<RosterResult>;
  operations: IntegrationOperationWriter;
}

export interface ManagedRoomAdministratorStorage {
  withOwnerRoster<T>(scope: RosterScope, write: boolean, call: (roster: OwnerRoster) => Promise<T>):
    Promise<{ value: T } | "room_not_found" | "room_administrator_forbidden">;
}

interface AssignmentRow {
  assignment_id: string;
  subject: string;
  assigned_at: Date;
}

function assignmentItem(row: AssignmentRow): AssignmentItem {
  return { assignmentId: row.assignment_id, subject: row.subject, assignedAt: row.assigned_at.toISOString() };
}

async function executeCommand(client: PoolClient, roomId: string, command: RosterCommand): Promise<RosterResult> {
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
  return { type: "revoke", revision: revision + 1, assignmentId: command.assignmentId, revokedAt: revoked.revoked_at.toISOString() };
}

export function createPostgresManagedRoomAdministrators(pool: Pool): ManagedRoomAdministratorStorage {
  return {
    withOwnerRoster(scope, write, call) {
      return roomFenceTransaction(pool, {}, async client => {
        // All changes to the roster take the same managed room lock. Its room ID also scopes the assignments.
        const { rows: [room] } = await client.query<{ owner_subject: string }>(`
          select m.owner_subject from integration_rooms m
          join integration_tenants t on t.tenant_id = m.tenant_id and t.managed_by = m.managed_by
          join rooms r on r.room_id = m.room_id and r.tenant_id = m.tenant_id
          where m.tenant_id = $1 and m.room_id = $2 and m.managed_by = $3 and m.kind = 'custom' and m.owner_subject is not null
          ${write ? "for no key update of m" : "for share of m"}`, [scope.tenantId, scope.roomId, scope.principal]);
        if (!room) return "room_not_found";
        if (room.owner_subject !== scope.accountSubject) return "room_administrator_forbidden";
        const operations = new PostgresIntegrationOperations(client);
        // Commit the roster and its saved response together, including on an uncertain commit or a retry.
        const value = await call({
          execute: command => executeCommand(client, scope.roomId, command),
          operations: {
            beginIntegrationOperation: input => operations.begin(input),
            claimIntegrationOperation: (id, lease) => operations.claim(id, lease),
            completeIntegrationOperation: (id, outcome) => operations.complete(id, outcome),
            releaseIntegrationOperation: id => operations.release(id)
          }
        });
        return { value };
      });
    }
  };
}
