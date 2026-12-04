import type { RoomPermission, RoomRole } from "@vrata/shared-types";
import type { RoomIdentityAuthority, RoomIdentityRecord } from "./contracts.js";
import type { ManagedRoomBlockReason, RoomRecord, RoomSessionControlState, Storage } from "../storage-contracts.js";
import { getManagedAccessBlockReason } from "../room-session-control.js";
import { identityMayUsePrivateRoom, isPrivateGuestIdentity } from "../private-room-guest-access.js";
import { createRoomIdentityService } from "./service.js";
import { verifyExpiredSession } from "./session-expiry.js";
import { IdentityBoundaryError } from "./legacy-boundary.js";
import { managedRoomAdministratorKey } from "../managed-room-administrator-key.js";

export interface VerifiedRoomRequestV2 {
  room: RoomRecord;
  identity: RoomIdentityRecord;
  authority: RoomIdentityAuthority;
  role: RoomRole;
  permissions: RoomPermission[];
  isOwner: boolean;
  roomAdministratorAssignmentId?: string;
  roomAdministratorRevision?: number;
  privateGuest?: boolean;
  sessionId: string;
  expiresAtSeconds: number;
}

/** A valid session of a paused, expired or closed managed room: no room data, whatever the session's own expiry. */
export class ManagedRoomAccessBlocked extends Error {
  constructor(readonly reason: ManagedRoomBlockReason) { super(reason); this.name = "ManagedRoomAccessBlocked"; }
}

/** Untrusted scope is only a bounded lookup hint; MAC and persisted scope follow. */
export function untrustedSessionRoom(token: unknown): string | null {
  if (typeof token !== "string" || token.length > 4096) return null;
  const match = /^rs2\.([A-Za-z0-9_-]{1,3000})\.[A-Za-z0-9_-]{43}$/.exec(token);
  if (!match) return null;
  try {
    const bytes = Buffer.from(match[1], "base64url");
    if (bytes.toString("base64url") !== match[1]) return null;
    const room: unknown = JSON.parse(bytes.toString("utf8"))?.roomId;
    return typeof room === "string" && room.length > 0 && room.length <= 200 && !/[\u0000-\u001f]/.test(room) ? room : null;
  } catch { return null; }
}

/** Every successful call resolves current role and epoch from the storage. */
export async function resolveRoomRequestV2(input: {
  storage: Storage; secret: string; token: unknown; expectedRoomId?: string; participantId?: string; now?: () => number;
}): Promise<VerifiedRoomRequestV2 | null> {
  const roomId = untrustedSessionRoom(input.token);
  if (!roomId || (input.expectedRoomId !== undefined && roomId !== input.expectedRoomId)) return null;
  const room = await input.storage.getRoom(roomId);
  if (!room) return null;
  const now = input.now ?? Date.now;
  const scope = { tenantId: room.tenantId, roomId: room.roomId };
  const alternateKey = room.managed?.kind === "custom" ? managedRoomAdministratorKey(input.secret) : undefined;
  const current = await createRoomIdentityService(input.storage.roomIdentities, input.secret, now).resolveSession(input.token, scope)
    ?? (alternateKey ? await createRoomIdentityService(input.storage.roomIdentities, alternateKey, now).resolveSession(input.token, scope) : null);
  if (!current) {
    const nowSeconds = Math.floor(now() / 1000);
    const expired = verifyExpiredSession(input.token, input.secret, scope, nowSeconds)
      ?? (alternateKey ? verifyExpiredSession(input.token, alternateKey, scope, nowSeconds) : null);
    if (expired && (input.participantId === undefined || expired.participantId === input.participantId)
      && await input.storage.roomIdentities.resolve(expired)) {
      throw new IdentityBoundaryError(401, "identity_session_expired");
    }
    return null;
  }
  if (input.participantId !== undefined && current.identity.participantId !== input.participantId) return null;
  // Also cover expiry during the awaited authority read, without returning an
  // expired context to callers or treating the underlying identity as revoked.
  if (now() >= current.expiresAtSeconds * 1000) throw new IdentityBoundaryError(401, "identity_session_expired");
  // A managed room's window applies to every request at once, not when the rs2 expires. It is read after the session
  // was resolved, so a pause or cutoff during that wait is seen; what remains is the time the handler itself takes.
  const latest = room.managed ? await input.storage.getRoom(roomId) : room;
  const managedBlock = room.managed ? getManagedAccessBlockReason(latest, now()) : null;
  if (managedBlock) throw new ManagedRoomAccessBlocked(managedBlock);
  if (!latest || !await identityMayUsePrivateRoom(input.storage, latest, current.identity.provenance)) return null;
  if (now() >= current.expiresAtSeconds * 1000) throw new IdentityBoundaryError(401, "identity_session_expired");
  return { room: latest, identity: current.identity, authority: current.authority, role: current.role,
    privateGuest: isPrivateGuestIdentity(latest, current.identity.provenance),
    permissions: current.permissions, isOwner: current.isOwner, roomAdministratorAssignmentId: current.roomAdministratorAssignmentId,
    roomAdministratorRevision: !latest.managed || latest.managed.kind === "custom" ? current.roomAdministratorRevision : undefined,
    sessionId: current.sessionId, expiresAtSeconds: current.expiresAtSeconds };
}

/** Read-only projection for existing UI DTOs; legacy JSON is never a writer. */
export async function currentSessionControlV2(storage: Storage, room: RoomRecord): Promise<RoomSessionControlState> {
  const scope = { tenantId: room.tenantId, roomId: room.roomId };
  const authority = await storage.roomIdentities.authority(scope);
  if (!authority) throw new Error("room_identity_authority_unavailable");
  const host = authority.hostIdentityId ? await storage.roomIdentities.get(scope, authority.hostIdentityId) : null;
  const presenter = authority.presenterIdentityId ? await storage.roomIdentities.get(scope, authority.presenterIdentityId) : null;
  if ((authority.hostIdentityId && !host) || (authority.presenterIdentityId && !presenter)) throw new Error("room_identity_authority_unavailable");
  return { ...structuredClone(authority.lifecycle),
    hostParticipantId: host?.participantId ?? null, presenterParticipantId: presenter?.participantId ?? null };
}
