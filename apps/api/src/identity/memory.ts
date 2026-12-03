import { randomUUID } from "node:crypto";
import { isRoomAdministratorAssignmentId } from "@vrata/shared-types";
import { IdentityStorageError, type IdentityPersistence, type IdentityRoomBinding, type IdentitySelection, type IdentityTransaction, type RoomIdentityActor, type RoomIdentityAuthority, type RoomIdentityPending, type RoomIdentityRecord, type RoomIdentityRecovery, type RoomIdentityScope } from "./contracts.js";
import type { RoomInviteRecord, RoomRecord, WaitingRoomRequestRecord } from "../storage-contracts.js";
import { createRoomIdentityStorage, emptyIdentityAuthority } from "./store.js";
import { admissionWindows, assertAdmissionLimitInput, type AdmissionLimitInput } from "./admission-limits.js";
import { assertMemoryEffect, type RoomEffectGuard } from "./effect-write-guard.js";
import { assertActorSession, fail } from "./authority.js";
import { assertPersonalOwnerResponse } from "./personal-owner-response.js";
import type { RoomIdentityCredential } from "@vrata/shared-types/identity-credential";
import {
  assertRoomAdministratorOwner, assertRoomAdministratorPin, assignRoomAdministrator, checkRosterRevision, revokeRoomAdministrator,
  roomAdministratorItem, roomAdministratorTarget,
  type RoomAdministratorAssignment, type RoomAdministratorStorage
} from "./room-administrators.js";

export function createMemoryRoomIdentities(getRoom: (roomId: string) => (IdentityRoomBinding & Pick<RoomRecord, "managed">) | undefined, now = Date.now,
  getInviteByHash: (hash: string) => RoomInviteRecord | undefined = () => undefined, getMinimumProtocol = () => 1,
  getInviteById: (id: string) => RoomInviteRecord | undefined = () => undefined,
  getWaitingRequest: (id: string) => WaitingRoomRequestRecord | undefined = () => undefined,
  saveWaitingRequest: (request: WaitingRoomRequestRecord) => void = () => undefined,
  getMediaIncarnation: (roomId: string) => string | undefined = () => undefined) {
  const identities = new Map<string, Map<string, RoomIdentityRecord>>();
  const authorities = new Map<string, RoomIdentityAuthority>();
  const recoveries = new Map<string, Map<string, RoomIdentityRecovery>>();
  const pendingByRoom = new Map<string, Map<string, RoomIdentityPending>>();
  const administratorRosters = new Map<string, { revision: number; assignments: Map<string, RoomAdministratorAssignment> }>();
  const observationVersions = new WeakMap<IdentityRoomBinding, string>();
  const snapshot = (scope: RoomIdentityScope, selection: IdentitySelection): IdentityTransaction | null => {
    const room = getRoom(scope.roomId);
    if (!room || room.tenantId !== scope.tenantId) return null;
    if (!observationVersions.has(room)) observationVersions.set(room, `mem:${randomUUID()}`);
    const roomObservationVersion = observationVersions.get(room)!;
    if (authorities.has(scope.roomId) && authorities.get(scope.roomId)!.tenantId !== scope.tenantId) return null;
    const recovery = selection.recoveryId ? recoveries.get(scope.roomId)?.get(selection.recoveryId) ?? null : null;
    const pending = selection.pendingId ? pendingByRoom.get(scope.roomId)?.get(selection.pendingId) ?? null : null;
    const participantId = selection.participantId ?? recovery?.targetParticipantId;
    const participantIds = new Set(selection.participantIds ?? []);
    const selected = new Set([...(selection.identityIds ?? []), ...(recovery?.targetIdentityId ? [recovery.targetIdentityId] : [])]);
    if (selection.screenPublishers || selection.authoritySlots) {
      const authority = authorities.get(scope.roomId);
      if (authority?.hostIdentityId) selected.add(authority.hostIdentityId);
      if (authority?.presenterIdentityId) selected.add(authority.presenterIdentityId);
      if (selection.authoritySlots && authority?.ownerIdentityId) selected.add(authority.ownerIdentityId);
    }
    const invite = selection.inviteTokenHash ? getInviteByHash(selection.inviteTokenHash) ?? null
      : pending ? getInviteById(pending.inviteId) ?? null : null;
    const waitingRequest = pending ? getWaitingRequest(pending.requestId) ?? null : null;
    const open = invite && selection.inviteTokenHash
      ? [...(pendingByRoom.get(scope.roomId)?.values() ?? [])].filter(value => !value.activatedAt && Date.parse(value.expiresAt) > now()) : null;
    const pendingCapacity = open ? { room: open.length, invite: open.filter(value => value.inviteId === invite!.inviteId).length,
      lifetimeRoom: pendingByRoom.get(scope.roomId)?.size ?? 0 } : null;
    const mediaIncarnation = getMediaIncarnation(scope.roomId);
    const minimumProtocol = getMinimumProtocol();
    const allAdministrators = selection.screenPublishers || selection.administratorTargets;
    const roomAdministratorAssignments = (selection.roomAdministrators || allAdministrators) && minimumProtocol >= 2 && room.roomType === "personal" && !room.managed
      ? new Map([...(administratorRosters.get(scope.roomId)?.assignments.values() ?? [])]
        .filter(assignment => assignment.revokedAt === null)
        .map(assignment => [assignment.identityId, assignment.assignmentId])) : undefined;
    if (allAdministrators) for (const id of roomAdministratorAssignments?.keys() ?? []) selected.add(id);
    const roomAdministratorRevision = selection.roomAdministratorRevision && roomAdministratorAssignments
      ? administratorRosters.get(scope.roomId)?.revision ?? 0 : undefined;
    return structuredClone({ room, roomObservationVersion, ...(mediaIncarnation ? { mediaIncarnation } : {}), minimumProtocol, managedCustom: room.managed?.kind === "custom",
      roomAdministratorAssignments, roomAdministratorRevision, authority: authorities.get(scope.roomId) ?? emptyIdentityAuthority(scope, room.sessionControl), recovery, invite, pending, waitingRequest, waitingRequestNew: false, pendingCapacity,
      identityCount: selection.admissionCount ? identities.get(scope.roomId)?.size ?? 0 : null,
      identities: new Map([...(identities.get(scope.roomId) ?? new Map<string, RoomIdentityRecord>())].filter(([id, identity]) =>
        selected.has(id) || (participantId !== undefined && identity.participantId === participantId)
        || participantIds.has(identity.participantId)
        || (selection.accountSubject !== undefined && identity.provenance.kind === "grant" && "subject" in identity.provenance
          && identity.provenance.subject === selection.accountSubject))) });
  };
  const persistence: IdentityPersistence = {
    async read(scope, selection) { return snapshot(scope, selection); },
    async transact(scope, selection, apply) {
      // The whole read/reduce/commit is synchronous: no await can interleave a
      // room delete, another recovery or a role transfer in this adapter.
      const state = snapshot(scope, selection);
      if (!state) throw new IdentityStorageError("room_not_found");
      const result = apply(state);
      const roomIdentities = identities.get(scope.roomId) ?? new Map<string, RoomIdentityRecord>();
      for (const record of state.identities.values()) {
        const existing = [...roomIdentities.values()].find(item => item.participantId === record.participantId && item.identityId !== record.identityId);
        if (existing) throw new IdentityStorageError("identity_conflict");
      }
      for (const record of state.identities.values()) roomIdentities.set(record.identityId, structuredClone(record));
      identities.set(scope.roomId, roomIdentities);
      authorities.set(scope.roomId, structuredClone(state.authority));
      if (state.recovery) {
        const roomRecoveries = recoveries.get(scope.roomId) ?? new Map<string, RoomIdentityRecovery>();
        roomRecoveries.set(state.recovery.recoveryId, structuredClone(state.recovery));
        recoveries.set(scope.roomId, roomRecoveries);
      }
      if (state.waitingRequestNew && state.waitingRequest) saveWaitingRequest(structuredClone(state.waitingRequest));
      if (state.pending) {
        const pending = pendingByRoom.get(scope.roomId) ?? new Map<string, RoomIdentityPending>();
        pending.set(state.pending.pendingId, structuredClone(state.pending));
        pendingByRoom.set(scope.roomId, pending);
      }
      return result;
    }
  };
  const administrators: RoomAdministratorStorage = {
    async execute(owner, command) {
      // No awaits: the identity snapshot and roster mutation are atomic here.
      const { roomId, identityId } = owner.proof;
      const roster = administratorRosters.get(roomId) ?? { revision: 0, assignments: new Map<string, RoomAdministratorAssignment>() };
      const state = snapshot(owner.proof, {
        identityIds: [identityId], participantId: command.type === "assign" ? command.participantId : undefined
      });
      const at = now();
      assertRoomAdministratorOwner(state, owner, Boolean(getRoom(roomId)?.managed), at);
      if (command.type === "list") {
        const items = [...roster.assignments.values()].filter(assignment => assignment.revokedAt === null)
          .sort((a, b) => a.assignedAt.localeCompare(b.assignedAt) || a.assignmentId.localeCompare(b.assignmentId))
          .map(assignment => roomAdministratorItem(assignment, identities.get(roomId)!.get(assignment.identityId)!));
        return { type: "list", revision: roster.revision, items };
      }
      checkRosterRevision(roster.revision, command.expectedRevision);
      let mutation;
      if (command.type === "assign") {
        const target = roomAdministratorTarget(state, command.participantId);
        const current = [...roster.assignments.values()].find(item => item.identityId === target.identityId && item.revokedAt === null);
        mutation = assignRoomAdministrator(current, target, roster.revision, at);
      } else {
        if (!isRoomAdministratorAssignmentId(command.assignmentId)) fail("invalid_identity_input");
        mutation = revokeRoomAdministrator(roster.assignments.get(command.assignmentId), roster.revision, at);
      }
      const { record, result } = mutation;
      if (result.changed) {
        roster.assignments.set(record.assignmentId, record);
        roster.revision = result.revision;
        administratorRosters.set(roomId, roster);
      }
      return result;
    }
  };
  return {
    storage: createRoomIdentityStorage(persistence, now),
    administrators,
    assertPersonalOwnerResponse(proof: RoomIdentityCredential) {
      return assertPersonalOwnerResponse(snapshot(proof, { identityIds: [proof.identityId] }), proof, now());
    },
    assertCurrentEffect(guard: RoomEffectGuard) {
      const room = getRoom(guard.roomId);
      const state = room && snapshot(room, { identityIds: [guard.identityId],
        roomAdministrators: guard.roomAdministratorAssignmentId !== undefined });
      if (!state || state.minimumProtocol < 2) throw new IdentityStorageError("room_not_found");
      return assertMemoryEffect(state, guard, now());
    },
    authorizeInvite(roomId: string, actor: RoomIdentityActor, create: (atMs: number) => RoomInviteRecord): RoomInviteRecord {
      const room = getRoom(roomId);
      if (!room || getMinimumProtocol() < 2 || room.status === "disabled" || room.disabledAt) throw new IdentityStorageError("room_blocked");
      const state = snapshot(room, { identityIds: actor.actorType === "room-session" ? [actor.proof.identityId] : [],
        roomAdministrators: actor.actorType === "room-session" && actor.roomAdministratorAssignmentId !== undefined });
      if (!state || state.authority.lifecycle.endedAt) throw new IdentityStorageError("room_blocked");
      const at = now();
      assertActorSession(actor, at);
      if (actor.actorType === "room-session") {
        const proof = actor.proof;
        const identity = state.identities.get(proof.identityId);
        if (!identity || identity.revokedAt || identity.tenantId !== room.tenantId || identity.roomId !== roomId
          || proof.tenantId !== room.tenantId || proof.roomId !== roomId
          || identity.participantId !== proof.participantId || identity.authEpoch !== proof.authEpoch) fail("identity_forbidden");
        const delegated = assertRoomAdministratorPin(actor.roomAdministratorAssignmentId, state.roomAdministratorAssignments?.get(identity.identityId));
        if (!delegated && ![state.authority.hostIdentityId, state.authority.ownerIdentityId].includes(identity.identityId)) fail("identity_forbidden");
      } else if (actor.role !== "admin" || !actor.actorId) throw new IdentityStorageError("identity_forbidden");
      return create(at);
    },
    bootstrapOwner(room: IdentityRoomBinding, participantId: string, displayName: string): RoomIdentityRecord {
      if (room.roomType !== "personal" || room.ownerParticipantId !== participantId || authorities.has(room.roomId)
        || identities.has(room.roomId) || !Number.isSafeInteger(now()) || displayName.length > 80) {
        throw new IdentityStorageError("identity_forbidden");
      }
      const identity: RoomIdentityRecord = {
        tenantId: room.tenantId, roomId: room.roomId, identityId: randomUUID(), participantId,
        displayName, authEpoch: 1, baseRole: "member", provenance: { kind: "personal-owner" },
        createdAt: new Date(now()).toISOString(), revokedAt: null
      };
      identities.set(room.roomId, new Map([[identity.identityId, structuredClone(identity)]]));
      authorities.set(room.roomId, { ...emptyIdentityAuthority(room, room.sessionControl), hostIdentityId: identity.identityId,
        ownerIdentityId: identity.identityId, revision: 1 });
      return structuredClone(identity);
    },
    hasRoomBindings(roomId: string) { return authorities.has(roomId); },
    deleteRoom(roomId: string) {
      identities.delete(roomId); authorities.delete(roomId); recoveries.delete(roomId); pendingByRoom.delete(roomId);
      administratorRosters.delete(roomId);
    }
  };
}
