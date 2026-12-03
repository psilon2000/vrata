import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { getRoomPermissions, isRoomAdministratorAssignmentId } from "@vrata/shared-types";
import type { RoomSessionControlState } from "../storage-contracts.js";
import { activeIdentity, assertIdentityProofDeadline, assertRoomActive, bumpAuthority, checkRevision, fail, identityIsActive, identityLifecycle, identityWasRemoved, portalGuest, validAccountSubject, validCounter, validId } from "./authority.js";
import { transitionIdentityAuthority } from "./transition.js";
import { roomIdentityCapacityAvailable, waitingRequestCapacityAvailable } from "./admission-limits.js";
import { projectScreenSourceAuthority } from "./media-source-authority.js";
import { projectParticipantView } from "./participant-view.js";
import {
  IdentityStorageError, type IdentityPersistence, type IdentityProvenance, type IdentityTransaction,
  type RoomIdentityAuthority, type RoomIdentityMutationProof, type RoomIdentityProof, type RoomIdentityRecord, type RoomIdentityScope, type RoomIdentityStorage
} from "./contracts.js";

const validHash = (value: unknown): value is string => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

/** acct_<ULID> of one account generation in one room: unrelated to the subject, so rooms cannot match an account. */
function accountParticipantId(nowMs: number): string {
  let time = nowMs;
  let head = "";
  for (let index = 0; index < 10; index++) { head = CROCKFORD[time % 32] + head; time = Math.floor(time / 32); }
  const random = randomBytes(16);
  let tail = "";
  for (let index = 0; index < 16; index++) tail += CROCKFORD[random[index]! & 31];
  return `acct_${head}${tail}`;
}

/** The identity of an account generation: a grant identity with the subject; at most one is active per room. */
function accountGeneration(state: IdentityTransaction, subject: string): RoomIdentityRecord | null {
  return [...state.identities.values()].find(identity => identity.provenance.kind === "grant" && "subject" in identity.provenance
    && identity.provenance.subject === subject && !identity.revokedAt && !identityWasRemoved(state, identity.participantId)) ?? null;
}

// Copy the verified primitives before any await so a queued caller cannot widen
// the original deadline or re-scope its proof while persistence loads authority.
function snapshotMutationProof(input: RoomIdentityMutationProof): { proof: RoomIdentityProof; expiresAtSeconds: number } {
  const { tenantId, roomId, identityId, participantId, authEpoch, expiresAtSeconds } = input;
  return { proof: { tenantId, roomId, identityId, participantId, authEpoch }, expiresAtSeconds };
}

export function assertIdentityScope(scope: RoomIdentityScope): void {
  if (!validId(scope.tenantId) || !validId(scope.roomId)) fail("invalid_identity_input");
}

export function emptyIdentityAuthority(scope: RoomIdentityScope, legacy?: RoomSessionControlState): RoomIdentityAuthority {
  return { tenantId: scope.tenantId, roomId: scope.roomId, hostIdentityId: null, ownerIdentityId: null, presenterIdentityId: null, revision: 0, lifecycle: identityLifecycle(legacy) };
}

export function revokeIdentityInTransaction(state: IdentityTransaction, target: RoomIdentityRecord, expectedAuthEpoch: number, at: string): RoomIdentityRecord {
  if (target.revokedAt || target.authEpoch !== expectedAuthEpoch || !validCounter(expectedAuthEpoch) || expectedAuthEpoch === 2_147_483_647) fail("identity_not_active");
  target.authEpoch++;
  target.revokedAt = at;
  let changed = false;
  for (const key of ["hostIdentityId", "presenterIdentityId", "ownerIdentityId"] as const) {
    if (state.authority[key] === target.identityId) { state.authority[key] = null; changed = true; }
  }
  if (changed) bumpAuthority(state);
  return structuredClone(target);
}

function validateAdmission(provenance: IdentityProvenance, baseRole: "guest" | "member"): IdentityProvenance {
  if (!provenance || typeof provenance !== "object" || Array.isArray(provenance)) fail("invalid_identity_input");
  if (provenance.kind === "guest" && baseRole === "guest") return { kind: "guest" };
  // A portal grant was checked and consumed by the integration storage before this call.
  if (provenance.kind === "grant" && validId(provenance.grantId) && provenance.role === "guest" && baseRole === "guest") {
    return { kind: "grant", grantId: provenance.grantId, role: "guest" };
  }
  if ((provenance.kind === "invite" || provenance.kind === "waiting-room") && validId(provenance.inviteId)
    && ["guest", "member", "presenter", "host"].includes(provenance.role)
    && baseRole === (provenance.role === "guest" ? "guest" : "member")) {
    if (provenance.kind === "waiting-room") {
      if (!validId(provenance.requestId)) fail("invalid_identity_input");
      return { kind: "waiting-room", inviteId: provenance.inviteId, requestId: provenance.requestId, role: provenance.role };
    }
    return { kind: "invite", inviteId: provenance.inviteId, role: provenance.role };
  }
  // Owner bootstrap must be coupled to creating its room. Legacy ownership is
  // recovered only by the explicit single-use administrator recovery operation.
  fail("identity_forbidden");
}

function recoveryTargetIsCurrent(state: IdentityTransaction, target: { targetParticipantId: string; targetIdentityId: string | null; targetRole: "host" | "owner" }): boolean {
  const slot = target.targetRole === "owner" ? state.authority.ownerIdentityId : state.authority.hostIdentityId;
  if (target.targetIdentityId) {
    const identity = state.identities.get(target.targetIdentityId);
    return Boolean(identity && !identity.revokedAt && identity.participantId === target.targetParticipantId && slot === identity.identityId);
  }
  if (slot !== null) return false;
  return target.targetRole === "owner"
    ? state.room.roomType === "personal" && state.room.ownerParticipantId === target.targetParticipantId
    : state.authority.revision === 0 && state.room.sessionControl?.hostParticipantId === target.targetParticipantId;
}

export function createRoomIdentityStorage(persistence: IdentityPersistence, now = Date.now): RoomIdentityStorage {
  const timestamp = () => {
    const value = now();
    if (!Number.isSafeInteger(value) || value < 0) fail("invalid_identity_input");
    return new Date(value).toISOString();
  };
  return {
    async admit(input) {
      assertIdentityScope(input);
      if (typeof input.displayName !== "string" || input.displayName.length > 80
        || (input.inviteTokenHash !== undefined && (!validId(input.inviteTokenHash) || input.inviteTokenHash.length > 200))) fail("invalid_identity_input");
      return persistence.transact(input, { inviteTokenHash: input.inviteTokenHash, admissionCount: true }, state => {
        if (state.minimumProtocol < 2) fail("identity_forbidden");
        assertRoomActive(state);
        const invitation = state.invite;
        if (input.inviteTokenHash) {
          if (!invitation || invitation.roomId !== state.room.roomId || invitation.tokenHash !== input.inviteTokenHash
            || invitation.revokedAt || !Number.isFinite(Date.parse(invitation.expiresAt)) || Date.parse(invitation.expiresAt) <= Date.parse(timestamp())) {
            fail("identity_forbidden");
          }
          if (invitation.protocolVersion !== 2) fail("identity_forbidden");
          if (invitation.waitingRoomEnabled) fail("waiting_room_pending");
          if (!["guest", "member", "host", "presenter"].includes(invitation.role)) fail("identity_forbidden");
        } else if (state.room.roomType === "personal" || !["public", "unlisted"].includes(state.room.visibility ?? "") || state.room.guestAllowed !== true) {
          fail("identity_forbidden");
        }
        const canClaimInitialHost = invitation?.role === "host" && state.room.roomType !== "personal"
          && !state.room.sessionControl?.hostParticipantId && state.authority.hostIdentityId === null && state.authority.revision === 0;
        if (state.authority.lifecycle.lockedAt && !canClaimInitialHost) fail("room_blocked");
        if (!roomIdentityCapacityAvailable(state.identityCount)) fail("identity_capacity_reached");
        const role = invitation?.role ?? "guest";
        const provenance: IdentityProvenance = invitation
          ? { kind: "invite", inviteId: invitation.inviteId, role: role as "guest" | "member" | "presenter" | "host" }
          : { kind: "guest" };
        const record: RoomIdentityRecord = {
          tenantId: input.tenantId, roomId: input.roomId, identityId: randomUUID(), participantId: randomUUID(),
          authEpoch: 1, displayName: input.displayName, baseRole: role === "guest" ? "guest" : "member", provenance,
          createdAt: timestamp(), revokedAt: null
        };
        state.identities.set(record.identityId, record);
        if (canClaimInitialHost) {
          state.authority.hostIdentityId = record.identityId;
          bumpAuthority(state);
        }
        return structuredClone(record);
      });
    },
    async beginWaiting(input) {
      assertIdentityScope(input);
      if (!validId(input.inviteTokenHash) || !validId(input.pendingId) || !validHash(input.secretHash)
        || typeof input.displayName !== "string" || input.displayName.length > 80) fail("invalid_identity_input");
      return persistence.transact(input, { inviteTokenHash: input.inviteTokenHash }, state => {
        if (state.minimumProtocol < 2) fail("identity_forbidden");
        assertRoomActive(state);
        const invite = state.invite;
        const createdAt = timestamp();
        const expiresAt = Date.parse(input.expiresAt);
        if (!Number.isFinite(expiresAt) || expiresAt <= Date.parse(createdAt) || expiresAt > Date.parse(createdAt) + 900_000) fail("invalid_identity_input");
        if (!invite || invite.roomId !== state.room.roomId || invite.tokenHash !== input.inviteTokenHash
          || invite.protocolVersion !== 2 || !invite.waitingRoomEnabled || invite.revokedAt
          || Date.parse(invite.expiresAt) <= Date.parse(createdAt) || !["guest", "member", "host", "presenter"].includes(invite.role)) {
          fail("identity_forbidden");
        }
        if (state.authority.lifecycle.lockedAt) fail("room_blocked");
        if (!state.pendingCapacity || state.pendingCapacity.room >= 64 || state.pendingCapacity.invite >= 8
          || !waitingRequestCapacityAvailable(state.pendingCapacity.lifetimeRoom)) fail("waiting_room_capacity_reached");
        const participantId = randomUUID();
        const requestId = randomUUID();
        state.waitingRequest = {
          requestId, roomId: input.roomId, inviteId: invite.inviteId, participantId,
          displayName: input.displayName, status: "pending", createdAt, decidedAt: null, decidedBy: null
        };
        state.waitingRequestNew = true;
        state.pending = {
          tenantId: input.tenantId, roomId: input.roomId, pendingId: input.pendingId,
          inviteId: invite.inviteId, requestId, participantId, displayName: input.displayName,
          secretHash: input.secretHash, createdAt, expiresAt: new Date(expiresAt).toISOString(), activatedAt: null
        };
        return structuredClone(state.pending);
      });
    },
    async redeemWaiting(scope, pendingId, secretHash) {
      assertIdentityScope(scope);
      if (!validId(pendingId) || !validHash(secretHash)) fail("waiting_proof_invalid");
      return persistence.transact(scope, { pendingId }, state => {
        if (state.minimumProtocol < 2) fail("waiting_proof_invalid");
        assertRoomActive(state);
        const pending = state.pending;
        const nowAt = timestamp();
        if (!pending || pending.activatedAt || Date.parse(pending.expiresAt) <= Date.parse(nowAt)
          || !validHash(pending.secretHash) || !timingSafeEqual(Buffer.from(secretHash, "hex"), Buffer.from(pending.secretHash, "hex"))) fail("waiting_proof_invalid");
        const invitation = state.invite;
        const request = state.waitingRequest;
        if (!invitation || invitation.inviteId !== pending.inviteId || invitation.roomId !== scope.roomId
          || invitation.protocolVersion !== 2 || !invitation.waitingRoomEnabled || invitation.revokedAt
          || Date.parse(invitation.expiresAt) <= Date.parse(nowAt) || !["guest", "member", "host", "presenter"].includes(invitation.role)
          || !request || request.roomId !== scope.roomId || request.requestId !== pending.requestId
          || request.inviteId !== invitation.inviteId || request.participantId !== pending.participantId) fail("waiting_proof_invalid");
        if (request.status === "rejected") fail("waiting_room_rejected");
        if (request.status !== "approved") fail("waiting_room_pending");
        if (state.authority.lifecycle.lockedAt) fail("room_blocked");
        const role = invitation.role;
        const record: RoomIdentityRecord = {
          tenantId: scope.tenantId, roomId: scope.roomId, identityId: randomUUID(), participantId: pending.participantId,
          authEpoch: 1, displayName: pending.displayName, baseRole: role === "guest" ? "guest" : "member",
          provenance: { kind: "waiting-room", inviteId: invitation.inviteId, requestId: pending.requestId,
            role: role as "guest" | "member" | "presenter" | "host" }, createdAt: nowAt, revokedAt: null
        };
        state.identities.set(record.identityId, record);
        if (role === "host" && state.room.roomType !== "personal" && !state.room.sessionControl?.hostParticipantId
          && state.authority.hostIdentityId === null && state.authority.revision === 0) {
          state.authority.hostIdentityId = record.identityId;
          bumpAuthority(state);
        }
        pending.activatedAt = nowAt;
        return structuredClone(record);
      });
    },
    async create(input) {
      assertIdentityScope(input);
      if (typeof input.displayName !== "string" || input.displayName.length > 80) fail("invalid_identity_input");
      const provenance = validateAdmission(input.provenance, input.baseRole);
      return persistence.transact(input, {}, state => {
        assertRoomActive(state);
        if (state.authority.lifecycle.lockedAt && !((provenance.kind === "invite" || provenance.kind === "waiting-room")
          && provenance.role === "host" && state.authority.hostIdentityId === null && state.authority.revision === 0)) fail("room_blocked");
        const record: RoomIdentityRecord = {
          tenantId: input.tenantId, roomId: input.roomId, identityId: randomUUID(), participantId: randomUUID(),
          authEpoch: 1, displayName: input.displayName, baseRole: input.baseRole, provenance,
          createdAt: timestamp(), revokedAt: null
        };
        state.identities.set(record.identityId, record);
        return structuredClone(record);
      });
    },
    async admitAccount(input) {
      assertIdentityScope(input);
      const { administratorAssignmentId } = input;
      if (typeof input.displayName !== "string" || input.displayName.length > 80 || !validId(input.grantId) || !validAccountSubject(input.subject)
        || !["member", "presenter", "host"].includes(input.role)
        || administratorAssignmentId !== undefined && (!isRoomAdministratorAssignmentId(administratorAssignmentId) || input.owner || input.role !== "member")) {
        fail("invalid_identity_input");
      }
      const provenance: IdentityProvenance = administratorAssignmentId
        ? { kind: "managed-room-administrator", grantId: input.grantId, subject: input.subject, assignmentId: administratorAssignmentId }
        : { kind: "grant", grantId: input.grantId, role: input.role, subject: input.subject };
      // One transaction under the room lock: two first entries of an account end with one identity.
      return persistence.transact(input, { accountSubject: input.subject, authoritySlots: true,
        managedAdministratorAssignmentId: administratorAssignmentId, admissionCount: administratorAssignmentId !== undefined }, state => {
        assertRoomActive(state);
        if (administratorAssignmentId && !state.managedAdministratorAdmission) fail("identity_forbidden");
        if (administratorAssignmentId && state.authority.lifecycle.lockedAt) fail("room_blocked");
        const createdAt = timestamp();
        let identity = accountGeneration(state, input.subject);
        if (!identity && administratorAssignmentId) {
          identity = [...state.identities.values()].find(record => record.provenance.kind === "managed-room-administrator"
            && record.provenance.assignmentId === administratorAssignmentId && identityIsActive(state, record)) ?? null;
        }
        const resumed = identity !== null;
        if (!identity) {
          // A revoked or removed generation never returns: the next one is a new participant.
          if (state.authority.lifecycle.lockedAt) fail("room_blocked");
          if (administratorAssignmentId && !roomIdentityCapacityAvailable(state.identityCount)) fail("identity_capacity_reached");
          identity = {
            tenantId: input.tenantId, roomId: input.roomId, identityId: randomUUID(), participantId: accountParticipantId(Date.parse(createdAt)),
            authEpoch: 1, displayName: input.displayName, baseRole: "member", provenance, createdAt, revokedAt: null
          };
          state.identities.set(identity.identityId, identity);
        }
        const authority = state.authority;
        // Like a host invite: a grant makes only the first host of the room. After any authority change the host moves by
        // transfer or by the portal's explicit command, so an old unused host grant cannot take the room back.
        const firstHost = input.role === "host" && authority.hostIdentityId === null && authority.revision === 0;
        if (firstHost) authority.hostIdentityId = identity.identityId;
        // Only a new generation presents: a returning one keeps what the host decided about it.
        const presenter = input.role === "presenter" && !resumed && authority.presenterIdentityId === null;
        if (presenter) {
          authority.presenterIdentityId = identity.identityId;
          Object.assign(authority.lifecycle, { presenterGrantedAt: createdAt, presenterGrantedBy: identity.participantId, presenterRevokedAt: null, presenterRevokedBy: null });
        }
        // The owner of a managed personal room is its fixed ownerSubject, checked by the caller against the room record:
        // every generation of that account takes the vacant owner slot, as no other account ever can.
        const owner = input.owner === true && state.room.roomType === "personal" && authority.ownerIdentityId === null;
        if (owner) authority.ownerIdentityId = identity.identityId;
        if (firstHost || presenter || owner) bumpAuthority(state);
        return { identity: structuredClone(identity), resumed };
      });
    },
    async get(scope, identityId) {
      assertIdentityScope(scope);
      if (!validId(identityId)) return null;
      return (await persistence.read(scope, { identityIds: [identityId] }))?.identities.get(identityId) ?? null;
    },
    async accountIdentity(scope, subject) {
      assertIdentityScope(scope);
      if (!validAccountSubject(subject)) return null;
      const state = await persistence.read(scope, { accountSubject: subject });
      const identity = state ? accountGeneration(state, subject) : null;
      return identity ? structuredClone(identity) : null;
    },
    async authority(scope) {
      assertIdentityScope(scope);
      return (await persistence.read(scope, {}))?.authority ?? null;
    },
    async screenSourceAuthority(scope, participantIds) {
      assertIdentityScope(scope);
      if (participantIds !== undefined && (!Array.isArray(participantIds) || participantIds.length > 4096
        || !participantIds.every(validId))) fail("invalid_identity_input");
      const selected = participantIds ? Object.freeze([...participantIds]) : undefined;
      const state = await persistence.read(scope, { screenPublishers: true, ...(selected ? { participantIds: selected } : {}) });
      return state ? projectScreenSourceAuthority(state, selected) : null;
    },
    async mediaIncarnation(scope) {
      assertIdentityScope(scope);
      const incarnation = (await persistence.read(scope, {}))?.mediaIncarnation;
      if (incarnation === undefined) return null;
      if (!/^[a-f0-9]{32}$/.test(incarnation)) throw new Error("media_room_incarnation_invalid");
      return incarnation;
    },
    async resolve(proof) {
      assertIdentityScope(proof);
      if (!validId(proof.identityId) || !validId(proof.participantId) || !validCounter(proof.authEpoch) || proof.authEpoch < 1) return null;
      const state = await persistence.read(proof, { identityIds: [proof.identityId], roomAdministrators: true, roomAdministratorRevision: true });
      if (!state) return null;
      try {
        assertRoomActive(state);
        const identity = activeIdentity(state, proof);
        const role = state.authority.hostIdentityId === identity.identityId ? "host"
          : state.authority.presenterIdentityId === identity.identityId ? "presenter" : identity.baseRole;
        const roomAdministratorAssignmentId = state.roomAdministratorAssignments?.get(identity.identityId);
        return { identity, authority: state.authority, role, permissions: getRoomPermissions(role), isOwner: state.authority.ownerIdentityId === identity.identityId,
          ...(state.roomAdministratorRevision === undefined ? {} : { roomAdministratorRevision: state.roomAdministratorRevision }),
          ...(roomAdministratorAssignmentId ? { roomAdministratorAssignmentId } : {}) };
      } catch (error) {
        if (error instanceof IdentityStorageError) return null;
        throw error;
      }
    },
    async resolveView(input) {
      const { tenantId, roomId, identityId, participantId, authEpoch } = input;
      const proof = { tenantId, roomId, identityId, participantId, authEpoch };
      assertIdentityScope(proof);
      if (!validId(identityId) || !validId(participantId) || !validCounter(authEpoch) || authEpoch < 1) return null;
      const state = await persistence.read(proof, { identityIds: [identityId], authoritySlots: true, administratorTargets: true, roomAdministratorRevision: true });
      return state ? projectParticipantView(state, proof) : null;
    },
    async claimHost(input, expectedRevision) {
      const { proof, expiresAtSeconds } = snapshotMutationProof(input);
      assertIdentityScope(proof);
      return persistence.transact(proof, { identityIds: [proof.identityId] }, state => {
        assertRoomActive(state);
        assertIdentityProofDeadline(expiresAtSeconds, now());
        checkRevision(state, expectedRevision);
        const identity = activeIdentity(state, proof);
        const source = identity.provenance;
        const eligible = (source.kind === "invite" || source.kind === "waiting-room") && source.role === "host";
        if (!eligible) fail("identity_forbidden");
        // Admission can initialise the first host, not reclaim a vacancy using
        // a historical invite after transfer/revocation. Later assignment is an
        // explicit administrator/authority transition, never a refresh side effect.
        if (state.authority.hostIdentityId !== null || state.authority.revision !== 0) fail("authority_conflict");
        state.authority.hostIdentityId = identity.identityId;
        bumpAuthority(state);
        return structuredClone(state.authority);
      });
    },
    async transferHost(input, toIdentityId, expectedRevision) {
      const { proof, expiresAtSeconds } = snapshotMutationProof(input);
      assertIdentityScope(proof);
      if (!validId(toIdentityId) || toIdentityId === proof.identityId) fail("invalid_identity_input");
      return persistence.transact(proof, { identityIds: [proof.identityId, toIdentityId] }, state => {
        assertRoomActive(state);
        assertIdentityProofDeadline(expiresAtSeconds, now());
        checkRevision(state, expectedRevision);
        activeIdentity(state, proof);
        if (state.authority.hostIdentityId !== proof.identityId) fail("identity_forbidden");
        const target = state.identities.get(toIdentityId);
        if (!target || target.revokedAt || identityWasRemoved(state, target.participantId)) fail("identity_not_active");
        if (portalGuest(target)) fail("identity_forbidden");
        state.authority.hostIdentityId = toIdentityId;
        if (state.authority.presenterIdentityId === toIdentityId) state.authority.presenterIdentityId = null;
        bumpAuthority(state);
        return structuredClone(state.authority);
      });
    },
    async revoke(scope, identityId, expectedAuthEpoch) {
      assertIdentityScope(scope);
      return persistence.transact(scope, { identityIds: [identityId] }, state => {
        const target = state.identities.get(identityId);
        if (!target) fail("identity_not_active");
        return revokeIdentityInTransaction(state, target, expectedAuthEpoch, timestamp());
      });
    },
    async transition(scope, actor, expectedRevision, command) {
      assertIdentityScope(scope);
      return persistence.transact(scope, {
        identityIds: actor?.actorType === "room-session" ? [actor.proof.identityId] : [],
        participantId: command && "targetParticipantId" in command ? command.targetParticipantId : undefined,
        checkManagedAccess: actor?.actorType === "room-session",
        roomAdministrators: actor?.actorType === "room-session" && (actor.roomAdministratorAssignmentId !== undefined
          || command?.type === "grant-presenter" || command?.type === "transfer-host" || command?.type === "remove")
      }, state => {
        transitionIdentityAuthority(state, actor, expectedRevision, command, timestamp());
        return structuredClone(state.authority);
      });
    },
    async issueRecovery(input) {
      assertIdentityScope(input);
      if (input.issuer?.actorType !== "admin-token" || input.issuer.role !== "admin" || !validId(input.issuer.actorId)) fail("identity_forbidden");
      if (!validId(input.recoveryId) || !validHash(input.secretHash) || !validId(input.targetParticipantId)
        || !["owner", "host"].includes(input.targetRole)) fail("invalid_identity_input");
      return persistence.transact(input, { participantId: input.targetParticipantId, recoveryId: input.recoveryId }, state => {
        assertRoomActive(state);
        const createdAt = timestamp();
        const lifetimeMs = Date.parse(input.expiresAt) - Date.parse(createdAt);
        if (!Number.isFinite(lifetimeMs) || lifetimeMs <= 0 || lifetimeMs > 900_000) fail("invalid_identity_input");
        if (state.recovery) fail("identity_conflict");
        const target = [...state.identities.values()].find(identity => identity.participantId === input.targetParticipantId);
        const binding = { targetParticipantId: input.targetParticipantId, targetIdentityId: target?.identityId ?? null, targetRole: input.targetRole };
        if (!recoveryTargetIsCurrent(state, binding) || identityWasRemoved(state, input.targetParticipantId)) fail("identity_forbidden");
        state.recovery = {
          tenantId: input.tenantId, roomId: input.roomId, recoveryId: input.recoveryId, ...binding,
          expectedAuthEpoch: target?.authEpoch ?? null, expectedAuthorityRevision: state.authority.revision,
          secretHash: input.secretHash, issuedBy: input.issuer.actorId, createdAt,
          expiresAt: new Date(input.expiresAt).toISOString(), consumedAt: null
        };
        return structuredClone(state.recovery);
      });
    },
    async redeemRecovery(scope, recoveryId, secretHash) {
      assertIdentityScope(scope);
      if (!validId(recoveryId) || !validHash(secretHash)) fail("recovery_invalid");
      return persistence.transact(scope, { recoveryId }, state => {
        assertRoomActive(state);
        const recovery = state.recovery;
        const consumedAt = timestamp();
        if (!recovery || recovery.consumedAt || Date.parse(recovery.expiresAt) <= Date.parse(consumedAt)
          || !validHash(recovery.secretHash) || !timingSafeEqual(Buffer.from(secretHash, "hex"), Buffer.from(recovery.secretHash, "hex"))
          || state.authority.revision !== recovery.expectedAuthorityRevision || !recoveryTargetIsCurrent(state, recovery)
          || identityWasRemoved(state, recovery.targetParticipantId)) fail("recovery_invalid");
        let target = recovery.targetIdentityId ? state.identities.get(recovery.targetIdentityId) : null;
        if (recovery.targetIdentityId) {
          if (!target || target.authEpoch !== recovery.expectedAuthEpoch || !validCounter(target.authEpoch) || target.authEpoch === 2_147_483_647) fail("recovery_invalid");
          target.authEpoch++;
        } else {
          if (state.identities.size !== 0) fail("recovery_invalid");
          target = {
            tenantId: scope.tenantId, roomId: scope.roomId, identityId: randomUUID(), participantId: recovery.targetParticipantId,
            authEpoch: 1, baseRole: "member", displayName: "", provenance: { kind: "administrator-recovery", recoveryId },
            createdAt: consumedAt, revokedAt: null
          };
          state.identities.set(target.identityId, target);
        }
        if (!target) fail("recovery_invalid");
        if (recovery.targetRole === "owner") {
          state.authority.ownerIdentityId = target.identityId;
          if (state.authority.hostIdentityId === null) state.authority.hostIdentityId = target.identityId;
        } else state.authority.hostIdentityId = target.identityId;
        bumpAuthority(state);
        recovery.consumedAt = consumedAt;
        return structuredClone(target);
      });
    }
  };
}
