import { hasRoomPermission, isRoomAdministratorAssignmentId, isRoomPermission, isRoomRole, roomAdministratorResourcePermissions, type RoomRole } from "@vrata/shared-types";
import type { PublishedSurface, SurfaceGuardRequest, SurfaceMark, SurfaceMarkBatch } from "./document-surface-guard-storage.js";
import type { RoomEffectGuard } from "./identity/effect-write-guard.js";

export const surfaceGuardInternalPath = "/api/internal/document-surface-guard";

type SurfaceEffectPermission = "document.present" | "surface.stop-object";

const uuid = (value: unknown): value is string =>
  typeof value === "string" && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(value);
const identifier = (value: unknown): value is string =>
  typeof value === "string" && value.length > 0 && value.length <= 512 && !value.includes("\0");
const counter = (value: unknown): value is string =>
  typeof value === "string" && /^[1-9][0-9]{0,18}$/.test(value) && BigInt(value) <= 9223372036854775807n;
const revision = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};

export function parseSurfaceGuardWrite(value: unknown): SurfaceGuardRequest | null {
  const { action, generation, stamp, binding, assignment, objectId, revision: expectedRevision, createCommandId, stopCommandId } = record(value);
  if (action === "rollback" && uuid(assignment) && (stopCommandId === undefined || identifier(stopCommandId))) {
    return { action, assignment, stopCommandId };
  }
  if (!counter(generation) || !uuid(stamp) || !uuid(binding) || (assignment !== null && !uuid(assignment))) return null;
  if (action === "bind" && (assignment === null || uuid(assignment)) && identifier(objectId) && revision(expectedRevision)) {
    if (createCommandId !== undefined && !identifier(createCommandId)) return null;
    if (stopCommandId !== undefined && (!createCommandId || !identifier(stopCommandId))) return null;
    return { action, generation, stamp, binding, assignment, objectId, revision: expectedRevision, createCommandId, stopCommandId };
  }
  if (action === "unlink" && identifier(stopCommandId)) {
    return { action, generation, stamp, binding, assignment, stopCommandId };
  }
  return null;
}

export function parseSurfaceGuardInternal(value: unknown): { action: "observe" }
  | { action: "activate"; observedGeneration: string; instanceId: string }
  | { action: "authorize-administrator"; guard: RoomEffectGuard }
  | ({ action: "mark"; effect: { actorId: string; legacyRole: RoomRole; permission: SurfaceEffectPermission }
    | { guard: RoomEffectGuard } | null } & SurfaceMarkBatch) | null {
  const { action, generation, observedGeneration, instanceId, roomId, ordinal, changes, selectionAuthority, delegatedEffect } = record(value);
  if (action === "observe") return { action };
  if (action === "authorize-administrator" && identifier(roomId)) {
    const guard = parseDelegatedSurfaceEffect(roomId, delegatedEffect, true);
    return guard ? { action, guard } : null;
  }
  if (action === "activate" && (observedGeneration === "0" || counter(observedGeneration)) && uuid(instanceId)) {
    return { action, observedGeneration, instanceId };
  }
  if (!counter(generation) || !uuid(instanceId)) return null;
  if ((action !== "mark" && action !== "mark-administrator") || !identifier(roomId) || !counter(ordinal)
    || !Array.isArray(changes) || changes.length > 256) return null;
  const parsed: SurfaceMark[] = [];
  const seen = new Set<string>();
  let effect: { actorId: string; permission: SurfaceEffectPermission } | null = null;
  for (const change of changes) {
    const { surfaceId, stamp, previousStamp, transition, selection, cleanupBinding } = record(change);
    if (!identifier(surfaceId) || seen.has(surfaceId) || !uuid(stamp) || !uuid(previousStamp) || stamp === previousStamp) return null;
    seen.add(surfaceId);
    if (selection !== undefined) {
      const { actorId, objectId, documentId, checksum, assignment } = record(selection);
      if (effect || transition !== undefined || cleanupBinding !== undefined || !identifier(actorId) || !identifier(objectId) || !identifier(documentId)
        || !identifier(checksum) || !uuid(assignment)) return null;
      effect = { actorId, permission: "document.present" };
      parsed.push({ surfaceId, stamp, previousStamp, selection: { actorId, objectId, documentId, checksum, assignment } });
    } else if (transition === undefined) {
      if (cleanupBinding !== undefined) return null;
      parsed.push({ surfaceId, stamp, previousStamp });
    } else {
      const { kind, actorId, commandId, objectId, documentId } = record(transition);
      if ((kind !== "create" && kind !== "stop") || !identifier(actorId) || !identifier(commandId) || !identifier(objectId)
        || (documentId !== null && !identifier(documentId))) return null;
      const mark = { surfaceId, stamp, previousStamp, transition: { kind, actorId, commandId, objectId, documentId } } satisfies SurfaceMark;
      if (cleanupBinding !== undefined || (action === "mark-administrator" && kind === "stop" && documentId !== null)) {
        if (effect || kind !== "stop") return null;
        effect = { actorId, permission: "surface.stop-object" };
      }
      if (cleanupBinding !== undefined) {
        if (documentId !== null || !uuid(cleanupBinding) || commandId !== `vrata-cleanup:${cleanupBinding}`) return null;
        parsed.push({ ...mark, cleanupBinding });
      } else {
        parsed.push(mark);
      }
    }
  }
  const mark = { action: "mark", generation, instanceId, roomId, ordinal, changes: parsed } as const;
  if (action === "mark-administrator") {
    const guard = parseDelegatedSurfaceEffect(roomId, delegatedEffect, parsed.length === 0);
    if (!guard || (effect && (guard.participantId !== effect.actorId || guard.permission !== effect.permission))
      || selectionAuthority !== undefined) return null;
    return { ...mark, effect: { guard } };
  }
  if (delegatedEffect !== undefined || !parsed.length) return null;
  if (!effect) return selectionAuthority === undefined ? { ...mark, effect: null } : null;
  const { legacyRole, tenantId, identityId, authEpoch, expiresAtSeconds } = record(selectionAuthority);
  if (isRoomRole(legacyRole) && tenantId === undefined && identityId === undefined) {
    return { ...mark, effect: { ...effect, legacyRole } };
  }
  if (legacyRole !== undefined || !identifier(tenantId) || !identifier(identityId) || !revision(authEpoch) || authEpoch === 0
    || !revision(expiresAtSeconds) || expiresAtSeconds === 0) return null;
  const guard: RoomEffectGuard = { tenantId, roomId, identityId, participantId: effect.actorId, authEpoch, expiresAtSeconds, permission: effect.permission };
  return { ...mark, effect: { guard } };
}

function parseDelegatedSurfaceEffect(roomId: string, value: unknown, allowJoin = false): RoomEffectGuard | null {
  const { actorId, permission, authority } = record(value);
  const { tenantId, identityId, authEpoch, expiresAtSeconds, roomAdministratorAssignmentId } = record(authority);
  if (!identifier(actorId) || !isRoomPermission(permission)
    || !(hasRoomPermission(roomAdministratorResourcePermissions, permission) || allowJoin && permission === "room.join")
    || !identifier(tenantId) || !identifier(identityId) || !revision(authEpoch) || authEpoch === 0
    || !revision(expiresAtSeconds) || expiresAtSeconds === 0 || !isRoomAdministratorAssignmentId(roomAdministratorAssignmentId)) return null;
  return { tenantId, roomId, identityId, participantId: actorId, authEpoch, expiresAtSeconds, permission, roomAdministratorAssignmentId };
}

export async function readPublishedDocumentSurface(baseUrl: string | undefined, headers: Record<string, string>,
  roomId: string, surfaceId: string): Promise<PublishedSurface | null> {
  if (!baseUrl) return null;
  try {
    const url = new URL(surfaceGuardInternalPath, baseUrl);
    url.searchParams.set("roomId", roomId);
    url.searchParams.set("surfaceId", surfaceId);
    const response = await fetch(url, { headers, signal: AbortSignal.timeout(6000), redirect: "error", cache: "no-store" });
    if (!response.ok) return null;
    const { version, generation, stamp, object } = record(await response.json());
    if (version !== 1 || !counter(generation) || !uuid(stamp)) return null;
    if (object === null) return { generation, stamp, object };
    const { objectId, type, revision: objectRevision, documentId, checksum } = record(object);
    if (!identifier(objectId) || !identifier(type) || !revision(objectRevision) || (documentId !== null && !identifier(documentId))
      || (checksum !== null && !identifier(checksum))) return null;
    return { generation, stamp, object: { objectId, type, revision: objectRevision, documentId, checksum } };
  } catch {
    return null;
  }
}
