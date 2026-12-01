import { createRoomAccessFromPermissions, type RoomPermission, type RoomRole } from "@vrata/shared-types";
import { privateSceneApproval } from "./private-scene-release.js";
import type { IdentityProvenance } from "./identity/contracts.js";
import type { ManagedRoomGrantPurpose, ManagedRoomGrantRecord, RoomRecord, Storage } from "./storage-contracts.js";

export type PrivateRoomGuestAccess = "owner" | "invite" | "public";

export function isPrivateRoomGuestAccess(value: unknown): value is PrivateRoomGuestAccess {
  return value === "owner" || value === "invite" || value === "public";
}

export function allowsPrivateRoomGuest(
  mode: PrivateRoomGuestAccess | null | undefined,
  purpose: ManagedRoomGrantPurpose
): boolean {
  return purpose === "invite" ? mode === "invite" || mode === "public" : purpose === "visit" && mode === "public";
}

export function privateRoomGuestAccessApproved(room: RoomRecord): boolean {
  if (room.roomType !== "personal" || room.managed?.kind !== "custom" || !room.managed.publishedVersionId) return false;
  const approval = privateSceneApproval();
  return approval?.guestAccessRoomId === room.roomId && room.tenantId === approval.tenantId &&
    room.managed.ownerSubject === approval.ownerSubject;
}

export function privateRoomGuestGrantActive(room: RoomRecord, grant: ManagedRoomGrantRecord | null): boolean {
  return grant?.role === "guest" && !grant.revokedAt && grant.tenantId === room.tenantId &&
    grant.roomId === room.roomId && privateRoomGuestAccessApproved(room) &&
    allowsPrivateRoomGuest(room.managed?.guestAccess, grant.purpose);
}

// Apply withdrawal to session use and renewal without waiting for the enforcer to disconnect existing media.
export async function identityMayUsePrivateRoom(storage: Storage, room: RoomRecord, provenance: IdentityProvenance) {
  if (!isPrivateGuestIdentity(room, provenance)) return true;
  return privateRoomGuestGrantActive(room, await storage.getManagedRoomGrant(provenance.grantId));
}

export function isPrivateGuestIdentity(room: RoomRecord, provenance: IdentityProvenance):
  provenance is Extract<IdentityProvenance, { kind: "grant" }> & { role: "guest" } {
  return room.managed?.kind === "custom" && provenance.kind === "grant" && provenance.role === "guest";
}

/** Project the drawing permission for the UI only after validating the room and grant. */
export function participantAccessProjection(role: RoomRole, basePermissions: RoomPermission[], privateGuest: boolean) {
  const guestWhiteboardDraw = privateGuest && role === "guest";
  const permissions: RoomPermission[] = guestWhiteboardDraw ? [...basePermissions, "whiteboard.draw"] : basePermissions;
  return { permissions, access: createRoomAccessFromPermissions(role, permissions),
    ...(guestWhiteboardDraw ? { guestWhiteboardDraw: true } : {}) };
}
