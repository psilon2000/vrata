import { getRoomPermissions } from "@vrata/shared-types";
import { activeIdentity, assertRoomActive, identityIsActive, identityWasRemoved } from "./authority.js";
import { IdentityAuthorityViewUnavailable, IdentityStorageError, type IdentityTransaction, type RoomIdentityProof, type RoomIdentityView } from "./contracts.js";

export function projectParticipantView(state: IdentityTransaction, proof: RoomIdentityProof): RoomIdentityView | null {
  let identity: RoomIdentityView["identity"];
  try { assertRoomActive(state); identity = activeIdentity(state, proof); }
  catch (error) { if (error instanceof IdentityStorageError) return null; throw error; }
  const slot = (id: string | null) => {
    if (!id) return null;
    const participant = state.identities.get(id);
    if (!participant || participant.identityId !== id || participant.revokedAt || identityWasRemoved(state, participant.participantId)
      || participant.tenantId !== proof.tenantId || participant.roomId !== proof.roomId) throw new IdentityAuthorityViewUnavailable();
    return { participantId: participant.participantId, displayName: participant.displayName };
  };
  const role = state.authority.hostIdentityId === identity.identityId ? "host"
    : state.authority.presenterIdentityId === identity.identityId ? "presenter" : identity.baseRole;
  const roomAdministratorAssignmentId = state.roomAdministratorAssignments?.get(identity.identityId);
  const isOwner = state.authority.ownerIdentityId === identity.identityId;
  const removeProtectedParticipantIds = !isOwner && (role === "host" || roomAdministratorAssignmentId)
    ? [...state.identities.values()].filter(target => target !== identity
      && state.roomAdministratorAssignments?.has(target.identityId) && identityIsActive(state, target)).map(target => target.participantId)
    : undefined;
  return { identity, authority: state.authority, role, permissions: getRoomPermissions(role),
    isOwner,
    ...(removeProtectedParticipantIds?.length ? { removeProtectedParticipantIds } : {}),
    ...(state.roomAdministratorRevision === undefined ? {} : { roomAdministratorRevision: state.roomAdministratorRevision }),
    ...(roomAdministratorAssignmentId ? { roomAdministratorAssignmentId } : {}),
    slots: { host: slot(state.authority.hostIdentityId), presenter: slot(state.authority.presenterIdentityId), owner: slot(state.authority.ownerIdentityId) } };
}
