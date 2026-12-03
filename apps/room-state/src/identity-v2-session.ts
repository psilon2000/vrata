import { getRoomPermissions, isGuestSceneSwitchAccess, isRoomAdministratorAssignmentId, isRoomMediaPolicy, isRoomPermission, isRoomRole, isSceneEffectSwitchState, type GuestSceneSwitchAccess, type RoomMediaPolicy, type RoomRole, type RoomPermission } from "@vrata/shared-types";
import { SocketAuthorityError, type ReadIdentityProtocolPolicy } from "./identity-boundary.js";
import type { ParticipantAccessState } from "./state.js";

export interface VerifiedRoomSessionV2 {
  tenantId: string;
  roomId: string;
  identityId: string;
  participantId: string;
  displayName: string;
  authEpoch: number;
  sessionId: string;
  expiresAtSeconds: number;
  authorityRevision: number;
  role: RoomRole;
  permissions: RoomPermission[];
  roomAdministratorAssignmentId?: string;
  roomAdministratorRevision?: number;
  roomAdministratorAdmission?: true;
  guestWhiteboardDraw?: boolean;
  sceneMediaSurfaces?: ParticipantAccessState["sceneMediaSurfaces"];
  roomTemplate?: ParticipantAccessState["roomTemplate"];
  sceneEffectVersionId?: string | null;
  sceneEffectSwitches?: ParticipantAccessState["sceneEffectSwitches"];
  guestSceneSwitchAccess?: GuestSceneSwitchAccess;
  mediaPolicy?: RoomMediaPolicy;
}

type VerifiedAdministrator = Pick<VerifiedRoomSessionV2, "roomAdministratorAssignmentId" | "roomAdministratorRevision">;
export type VerifiedParticipantAuthority = VerifiedAdministrator & Pick<VerifiedRoomSessionV2,
  "tenantId" | "identityId" | "authEpoch" | "authorityRevision" | "role" | "permissions">;

/** Roster changes do not increment the leading/presenting revision. Order both snapshots separately. */
function latestAdministrator(previous: VerifiedAdministrator, incoming: VerifiedAdministrator): VerifiedAdministrator {
  if (incoming.roomAdministratorRevision === undefined) {
    // A previous API version cannot verify a cached assignment.
    return previous.roomAdministratorRevision === undefined ? {}
      : { roomAdministratorRevision: undefined, roomAdministratorAssignmentId: undefined };
  }
  const before = previous.roomAdministratorRevision ?? -1, after = incoming.roomAdministratorRevision ?? -1;
  if (before === after && previous.roomAdministratorAssignmentId !== incoming.roomAdministratorAssignmentId) {
    throw new SocketAuthorityError(1013, "identity_authority_unavailable");
  }
  const latest = after < before ? previous : incoming;
  return { roomAdministratorRevision: latest.roomAdministratorRevision, roomAdministratorAssignmentId: latest.roomAdministratorAssignmentId };
}

/** Session continuity is checked per socket; effective access is ordered across all of its participant's sockets. */
export function latestVerifiedParticipantAuthority(previous: VerifiedParticipantAuthority | undefined,
  incoming: VerifiedRoomSessionV2): VerifiedParticipantAuthority {
  let administrator: VerifiedAdministrator | undefined;
  if (previous) {
    if (incoming.tenantId !== previous.tenantId || incoming.identityId !== previous.identityId || incoming.authEpoch < previous.authEpoch) {
      throw new SocketAuthorityError(1008, "invalid_session_token");
    }
    if (incoming.authEpoch === previous.authEpoch) {
      administrator = latestAdministrator(previous, incoming);
      if (incoming.authorityRevision < previous.authorityRevision) {
        return administrator.roomAdministratorRevision === previous.roomAdministratorRevision ? previous : { ...previous, ...administrator };
      }
      if (incoming.authorityRevision === previous.authorityRevision
        && (incoming.role !== previous.role || JSON.stringify(incoming.permissions) !== JSON.stringify(previous.permissions))) {
        throw new SocketAuthorityError(1013, "identity_authority_unavailable");
      }
    }
  }
  administrator ??= latestAdministrator({}, incoming);
  return { tenantId: incoming.tenantId, identityId: incoming.identityId, authEpoch: incoming.authEpoch,
    authorityRevision: incoming.authorityRevision, role: incoming.role, permissions: [...incoming.permissions], ...administrator };
}

/** Concurrent poll and command checks must never restore an older grant. */
export function latestVerifiedRoomSession(previous: VerifiedRoomSessionV2 | null, incoming: VerifiedRoomSessionV2): VerifiedRoomSessionV2 {
  if (!previous) return incoming;
  if (incoming.identityId !== previous.identityId || incoming.participantId !== previous.participantId
    || incoming.authEpoch !== previous.authEpoch || incoming.sessionId !== previous.sessionId) {
    throw new SocketAuthorityError(1008, "invalid_session_token");
  }
  if (incoming.authorityRevision < previous.authorityRevision) {
    // Keep the newer role, but never authorize a switch using a previous read.
    const roleSnapshot = previous.guestSceneSwitchAccess ? { ...previous, guestSceneSwitchAccess: undefined } : previous;
    return { ...roleSnapshot, ...latestAdministrator(previous, incoming) };
  }
  if (incoming.authorityRevision === previous.authorityRevision
    && (incoming.role !== previous.role || JSON.stringify(incoming.permissions) !== JSON.stringify(previous.permissions))) {
    throw new SocketAuthorityError(1013, "identity_authority_unavailable");
  }
  return { ...incoming, ...latestAdministrator(previous, incoming) };
}

function validSession(value: unknown, roomId: string, participantId: string): value is VerifiedRoomSessionV2 {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const result = value as VerifiedRoomSessionV2;
  const permissions = isRoomRole(result.role) ? getRoomPermissions(result.role) : null;
  return result.roomId === roomId && result.participantId === participantId
    && (result.roomAdministratorRevision === undefined ? result.roomAdministratorAssignmentId === undefined
      : Number.isSafeInteger(result.roomAdministratorRevision) && result.roomAdministratorRevision >= 0
        && (result.roomAdministratorAssignmentId === undefined || isRoomAdministratorAssignmentId(result.roomAdministratorAssignmentId)))
    && (result.roomAdministratorAdmission === undefined
      || result.roomAdministratorAdmission === true && result.roomAdministratorAssignmentId !== undefined)
    && (result.guestWhiteboardDraw === undefined || result.guestWhiteboardDraw === true && result.role === "guest")
    && (result.guestSceneSwitchAccess === undefined || (result.role === "guest" &&
      isGuestSceneSwitchAccess(result.guestSceneSwitchAccess) && result.guestSceneSwitchAccess.versionId === result.sceneEffectVersionId))
    && (result.mediaPolicy === undefined || isRoomMediaPolicy(result.mediaPolicy))
    && (result.sceneEffectSwitches === undefined || (isSceneEffectSwitchState(result.sceneEffectSwitches) &&
      result.sceneEffectSwitches.versionId === result.sceneEffectVersionId))
    && typeof result.tenantId === "string" && result.tenantId.length > 0
    && typeof result.identityId === "string" && result.identityId.length > 0
    && typeof result.sessionId === "string" && result.sessionId.length > 0
    && Number.isInteger(result.authEpoch) && result.authEpoch >= 1
    && Number.isInteger(result.authorityRevision) && result.authorityRevision >= 0
    && Number.isSafeInteger(result.expiresAtSeconds) && result.expiresAtSeconds > Math.floor(Date.now() / 1000)
    && typeof result.displayName === "string" && result.displayName.length <= 80
    && Array.isArray(result.permissions) && result.permissions.length <= 40
    && result.permissions.every(isRoomPermission) && permissions !== null
    && result.permissions.length === permissions.length && permissions.every(permission => result.permissions.includes(permission));
}

/** A verified session is resolved by API storage; the room-state never trusts JWT role claims. */
export function createRoomSessionV2Verifier(input: {
  baseUrl: string; internalToken: string | null; readPolicy: ReadIdentityProtocolPolicy; fetch?: typeof fetch;
}) {
  return async (roomId: string, participantId: string, sessionToken: string, includeSceneContext = false): Promise<VerifiedRoomSessionV2> => {
    const policy = await input.readPolicy(roomId);
    if (policy.minimumProtocolVersion < 2) throw new SocketAuthorityError(4406, "identity_upgrade_required");
    if (!sessionToken.startsWith("rs2.") || sessionToken.length > 4096) throw new SocketAuthorityError(1008, "invalid_session_token");
    if (!input.internalToken) throw new SocketAuthorityError(1013, "identity_authority_unavailable");
    const response = await (input.fetch ?? fetch)(new URL("/api/internal/identity-session/verify", input.baseUrl), {
      method: "POST", headers: { "content-type": "application/json", "x-vrata-internal-token": input.internalToken },
      body: JSON.stringify({ roomId, participantId, sessionToken, includeSceneContext }), signal: AbortSignal.timeout(5000), cache: "no-store"
    });
    if (response.status === 401 || response.status === 403) throw new SocketAuthorityError(1008, "invalid_session_token");
    if (response.status === 409) throw new SocketAuthorityError(4406, "identity_upgrade_required");
    if (!response.ok) throw new SocketAuthorityError(1013, "identity_authority_unavailable");
    const value: unknown = await response.json();
    if (!validSession(value, roomId, participantId)) throw new SocketAuthorityError(1013, "identity_authority_unavailable");
    return value;
  };
}
