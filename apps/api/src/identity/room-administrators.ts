import { randomUUID } from "node:crypto";
import { activeIdentity, assertActorSession, assertRoomActive, fail, validCounter, validId } from "./authority.js";
import type { IdentityTransaction, RoomIdentityActor, RoomIdentityRecord } from "./contracts.js";

export type RoomAdministratorOwner = Extract<RoomIdentityActor, { actorType: "room-session" }>;

export type RoomAdministratorCommand =
  | { type: "list" }
  | { type: "assign"; participantId: string; expectedRevision: number }
  | { type: "revoke"; assignmentId: string; expectedRevision: number };

export interface RoomAdministratorAssignment {
  assignmentId: string;
  identityId: string;
  assignedAt: string;
  revokedAt: string | null;
}

export interface RoomAdministratorItem {
  assignmentId: string;
  participantId: string;
  displayName: string;
  assignedAt: string;
}

export type RoomAdministratorResult =
  | { type: "list"; revision: number; items: RoomAdministratorItem[] }
  | { type: "assign"; revision: number; changed: boolean; assignment: RoomAdministratorItem }
  | { type: "revoke"; revision: number; changed: boolean; assignmentId: string; revokedAt: string };

export interface RoomAdministratorStorage {
  execute(owner: RoomAdministratorOwner, command: RoomAdministratorCommand): Promise<RoomAdministratorResult>;
}

export class RoomAdministratorNotFound extends Error {
  constructor(readonly code: "participant_not_found" | "assignment_not_found") {
    super(code); this.name = "RoomAdministratorNotFound";
  }
}

export function validRoomAdministratorAssignmentId(value: string): boolean {
  return /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(value);
}

/** A command admitted by assignment may only execute under that same generation. */
export function assertRoomAdministratorPin(assignmentId: string | undefined, currentAssignmentId: string | undefined): boolean {
  if (assignmentId === undefined) return false;
  if (assignmentId !== currentAssignmentId) fail("identity_forbidden");
  return true;
}

export function assertRoomAdministratorOwner(state: IdentityTransaction | null, owner: RoomAdministratorOwner, managed: boolean, now: number): asserts state is IdentityTransaction {
  if (!state) fail("room_not_found");
  if (state.minimumProtocol < 2 || state.room.roomType !== "personal" || managed) fail("identity_forbidden");
  assertRoomActive(state);
  assertActorSession(owner, now);
  if (activeIdentity(state, owner.proof).identityId !== state.authority.ownerIdentityId) fail("identity_forbidden");
}

export function checkRosterRevision(revision: number, expectedRevision: number): void {
  if (!validCounter(expectedRevision)) fail("invalid_identity_input");
  if (revision !== expectedRevision) fail("authority_conflict");
}

function nextRosterRevision(revision: number): number {
  if (!validCounter(revision + 1)) fail("authority_conflict");
  return revision + 1;
}

export function roomAdministratorTarget(state: IdentityTransaction, participantId: string): RoomIdentityRecord {
  if (!validId(participantId)) fail("invalid_identity_input");
  const target = [...state.identities.values()].find(identity => identity.participantId === participantId);
  if (!target) throw new RoomAdministratorNotFound("participant_not_found");
  return activeIdentity(state, target);
}

export function roomAdministratorItem(assignment: RoomAdministratorAssignment, identity: Pick<RoomIdentityRecord, "participantId" | "displayName">): RoomAdministratorItem {
  return { assignmentId: assignment.assignmentId, assignedAt: assignment.assignedAt,
    participantId: identity.participantId, displayName: identity.displayName };
}

export function assignRoomAdministrator(current: RoomAdministratorAssignment | undefined, target: RoomIdentityRecord, revision: number, now: number) {
  const changed = !current;
  const record = current ?? { assignmentId: randomUUID(), identityId: target.identityId, assignedAt: new Date(now).toISOString(), revokedAt: null };
  return { record, result: { type: "assign", revision: changed ? nextRosterRevision(revision) : revision,
    changed, assignment: roomAdministratorItem(record, target) } satisfies RoomAdministratorResult };
}

export function revokeRoomAdministrator(current: RoomAdministratorAssignment | undefined, revision: number, now: number) {
  if (!current) throw new RoomAdministratorNotFound("assignment_not_found");
  const changed = current.revokedAt === null;
  const revokedAt = current.revokedAt ?? new Date(now).toISOString();
  return { record: { ...current, revokedAt }, result: { type: "revoke", revision: changed ? nextRosterRevision(revision) : revision,
    changed, assignmentId: current.assignmentId, revokedAt } satisfies RoomAdministratorResult };
}
