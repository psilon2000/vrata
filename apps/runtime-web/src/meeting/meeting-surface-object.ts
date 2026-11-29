import type { MediaObjectInstance } from "@vrata/shared-types";

export type SurfaceObjectAddress = Pick<MediaObjectInstance, "roomId" | "surfaceId" | "objectId" | "ownerParticipantId" | "revision" | "type">;

export const surfaceObjectAddress = ({ roomId, surfaceId, objectId, ownerParticipantId, revision, type }: MediaObjectInstance): SurfaceObjectAddress =>
  ({ roomId, surfaceId, objectId, ownerParticipantId, revision, type });

export function sameSurfaceObject(address: SurfaceObjectAddress | null, current: MediaObjectInstance | null): boolean {
  if (address === null || current === null) return address === current;
  return address.roomId === current.roomId && address.surfaceId === current.surfaceId && address.objectId === current.objectId
    && address.ownerParticipantId === current.ownerParticipantId && address.revision === current.revision && address.type === current.type;
}
