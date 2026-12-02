import { createDefaultRoomMediaObjectsState, isGuestSceneSwitchAccess, isRoomMediaPolicy, isSceneEffectSwitchState, type GuestSceneSwitchAccess, type RoomMediaPolicy, type SceneEffectSwitchState, type RoomMediaObjectsState, type RoomPermission, type RoomRole } from "@vrata/shared-types";

import type { PresenceState } from "./index.js";
import type { AvatarReliableState, CompactPoseFrame } from "./avatar/avatar-types.js";
import { parseCompactPoseFrame } from "./avatar/avatar-pose-frame.js";
import { parseAvatarReliableState } from "./avatar/avatar-reliable-state.js";
import { identityRequirementFromClose, type IdentityRequirementReason } from "@vrata/shared-types";

export interface RoomStateSnapshot {
  serverTimeMs: number;
  roomId: string;
  participants: PresenceState[];
  seatOccupancy: Record<string, string>;
  mediaObjects: RoomMediaObjectsState;
  mediaPolicy?: RoomMediaPolicy;
  sceneEffectSwitches?: SceneEffectSwitchState;
  capabilities?: { surfaceStopRevision?: boolean; seatCommandCorrelation?: boolean; whiteboardResume?: boolean };
}

export interface SeatClaimResult { seatId: string; accepted: boolean; occupantId: string | null; previousSeatId: string | null; commandId?: string }
export interface SeatReleaseResult { commandId: string; seatId: string | null; releasedSeatId: string | null }
const SEAT_COMMAND_ID = /^[A-Za-z0-9:_-]{1,64}$/;
const seatCommandId = (value: unknown) => typeof value === "string" && SEAT_COMMAND_ID.test(value) ? value : undefined;

export interface RoomStateClient {
  socket: WebSocket;
  close(): void;
}

type SendableSocket = Pick<WebSocket, "OPEN" | "readyState" | "send">;

function canSend(socket: SendableSocket): boolean {
  return socket.readyState === socket.OPEN;
}

export function sendSceneEffectSwitch(client: RoomStateClient, command: { versionId: string; effectId: string; enabled: boolean }): void {
  if (canSend(client.socket)) client.socket.send(JSON.stringify({ type: "scene_effect_set", ...command }));
}

export interface RoomStateClientHandlers {
  onRoomState: (snapshot: RoomStateSnapshot) => void;
  onGuestSceneSwitchAccess?: (access?: GuestSceneSwitchAccess) => void;
  onAvatarReliableState?: (state: AvatarReliableState) => void;
  onAvatarPoseFrame?: (participantId: string, frame: CompactPoseFrame) => void;
  onSeatClaimResult?: (result: SeatClaimResult) => void;
  /** Only correlated releases are acknowledged; a server without correlation never sends this. */
  onSeatReleaseResult?: (result: SeatReleaseResult) => void;
  onAccessDenied?: (result: { accepted: boolean; permission: RoomPermission; role: RoomRole }) => void;
  onSurfaceCommandResult?: (result: SurfaceCommandResult) => void;
  onError: (error: unknown) => void;
  onOpen?: () => void;
  onClose?: () => void;
  onIdentityRequired?: (reason: IdentityRequirementReason) => void;
}

export interface SurfaceCommandResult {
  accepted: boolean;
  permission: RoomPermission;
  role: RoomRole;
  commandId?: string;
  blockedReason?: string | null;
  surfaceId?: string | null;
  objectId?: string | null;
  objectType?: string | null;
  revision?: number | null;
}

export function createRoomStateUrl(baseHost: string, roomId: string, participantId: string, accessToken?: string): string {
  const url = new URL(baseHost);
  url.searchParams.set("roomId", roomId);
  url.searchParams.set("participantId", participantId);
  if (accessToken) {
    url.searchParams.set("accessToken", accessToken);
  }
  return url.toString();
}

export function connectRoomState(
  baseHost: string,
  roomId: string,
  participantId: string,
  handlers: RoomStateClientHandlers,
  accessToken?: string
): RoomStateClient {
  const socket = new WebSocket(createRoomStateUrl(baseHost, roomId, participantId, accessToken));

  socket.addEventListener("open", () => {
    handlers.onOpen?.();
  });

  socket.addEventListener("message", (event) => {
    try {
      const payload = JSON.parse(String(event.data)) as {
        type?: string;
        serverTimeMs?: unknown;
        capabilities?: { surfaceStopRevision?: unknown; seatCommandCorrelation?: unknown; whiteboardResume?: unknown };
        room?: Omit<RoomStateSnapshot, "serverTimeMs">;
        access?: unknown;
        reliableState?: unknown;
        poseFrame?: unknown;
        participantId?: unknown;
        seatClaimResult?: {
          seatId?: unknown;
          accepted?: unknown;
          occupantId?: unknown;
          previousSeatId?: unknown;
          commandId?: unknown;
        };
        seatReleaseResult?: { commandId?: unknown; seatId?: unknown; releasedSeatId?: unknown };
        result?: {
          accepted?: unknown;
          permission?: unknown;
          role?: unknown;
          commandId?: unknown;
          blockedReason?: unknown;
          surfaceId?: unknown;
          objectId?: unknown;
          objectType?: unknown;
          revision?: unknown;
        };
      };
      if (payload.type === "guest_scene_switch_access") {
        handlers.onGuestSceneSwitchAccess?.(isGuestSceneSwitchAccess(payload.access) ? payload.access : undefined);
        return;
      }
      if (payload.type === "room_state" && payload.room) {
        handlers.onRoomState({
          serverTimeMs: typeof payload.serverTimeMs === "number" ? payload.serverTimeMs : Date.now(),
          roomId: payload.room.roomId,
          participants: payload.room.participants,
          seatOccupancy: payload.room.seatOccupancy ?? {},
          mediaObjects: payload.room.mediaObjects ?? createDefaultRoomMediaObjectsState(payload.room.roomId),
          ...(isRoomMediaPolicy(payload.room.mediaPolicy) ? { mediaPolicy: payload.room.mediaPolicy } : {}),
          ...(isSceneEffectSwitchState(payload.room.sceneEffectSwitches) ? { sceneEffectSwitches: payload.room.sceneEffectSwitches } : {}),
          ...(payload.capabilities?.surfaceStopRevision === 1 || payload.capabilities?.seatCommandCorrelation === 1
            || payload.capabilities?.whiteboardResume === 1 ? { capabilities: {
            ...(payload.capabilities.surfaceStopRevision === 1 ? { surfaceStopRevision: true } : {}),
            ...(payload.capabilities.seatCommandCorrelation === 1 ? { seatCommandCorrelation: true } : {}),
            ...(payload.capabilities.whiteboardResume === 1 ? { whiteboardResume: true } : {}) } } : {})
        });
        return;
      }
      if (payload.type === "avatar_reliable_state" && payload.reliableState) {
        handlers.onAvatarReliableState?.(parseAvatarReliableState(payload.reliableState));
        return;
      }
      if (payload.type === "avatar_pose_preview" && payload.poseFrame) {
        const participantId = typeof payload.participantId === "string" ? payload.participantId : null;
        if (!participantId) {
          throw new Error("invalid_avatar_pose_preview_participant");
        }
        handlers.onAvatarPoseFrame?.(participantId, parseCompactPoseFrame(payload.poseFrame));
        return;
      }
      if (payload.type === "seat_claim_result" && payload.seatClaimResult) {
        const seatId = typeof payload.seatClaimResult.seatId === "string" ? payload.seatClaimResult.seatId : null;
        const accepted = payload.seatClaimResult.accepted;
        if (!seatId || typeof accepted !== "boolean") {
          throw new Error("invalid_seat_claim_result");
        }
        handlers.onSeatClaimResult?.({
          seatId,
          accepted,
          occupantId: typeof payload.seatClaimResult.occupantId === "string" ? payload.seatClaimResult.occupantId : null,
          previousSeatId: typeof payload.seatClaimResult.previousSeatId === "string" ? payload.seatClaimResult.previousSeatId : null,
          ...(seatCommandId(payload.seatClaimResult.commandId) ? { commandId: seatCommandId(payload.seatClaimResult.commandId) } : {})
        });
        return;
      }
      if (payload.type === "seat_release_result" && payload.seatReleaseResult) {
        const commandId = seatCommandId(payload.seatReleaseResult.commandId);
        if (!commandId) throw new Error("invalid_seat_release_result");
        const text = (value: unknown) => typeof value === "string" && value.length > 0 ? value : null;
        handlers.onSeatReleaseResult?.({ commandId, seatId: text(payload.seatReleaseResult.seatId),
          releasedSeatId: text(payload.seatReleaseResult.releasedSeatId) });
        return;
      }
      if ((payload.type === "access_denied" || payload.type === "surface_command_result") && payload.result) {
        if (typeof payload.result.accepted !== "boolean" || typeof payload.result.permission !== "string" || typeof payload.result.role !== "string") {
          throw new Error("invalid_access_result");
        }
        const result = {
          accepted: payload.result.accepted,
          permission: payload.result.permission as RoomPermission,
          role: payload.result.role as RoomRole,
          commandId: typeof payload.result.commandId === "string" ? payload.result.commandId : undefined,
          blockedReason: typeof payload.result.blockedReason === "string" ? payload.result.blockedReason : payload.result.blockedReason === null ? null : undefined,
          surfaceId: typeof payload.result.surfaceId === "string" ? payload.result.surfaceId : payload.result.surfaceId === null ? null : undefined,
          objectId: typeof payload.result.objectId === "string" ? payload.result.objectId : payload.result.objectId === null ? null : undefined,
          objectType: typeof payload.result.objectType === "string" ? payload.result.objectType : payload.result.objectType === null ? null : undefined,
          revision: typeof payload.result.revision === "number" ? payload.result.revision : payload.result.revision === null ? null : undefined
        };
        if (payload.type === "access_denied") {
          handlers.onAccessDenied?.(result);
        } else {
          handlers.onSurfaceCommandResult?.(result);
        }
      }
    } catch (error) {
      handlers.onError(error);
    }
  });

  socket.addEventListener("error", handlers.onError);
  socket.addEventListener("close", (event) => {
    const reason = identityRequirementFromClose(event.code, event.reason);
    if (reason) handlers.onIdentityRequired?.(reason);
    handlers.onClose?.();
  });

  return {
    socket,
    close() {
      socket.close();
    }
  };
}

export function sendParticipantUpdate(client: RoomStateClient, participant: PresenceState): void {
  if (!canSend(client.socket)) {
    return;
  }
  client.socket.send(JSON.stringify({ type: "participant_update", participant }));
}

export function sendAvatarReliableState(client: RoomStateClient, reliableState: AvatarReliableState): void {
  if (!canSend(client.socket)) {
    return;
  }
  client.socket.send(JSON.stringify({ type: "avatar_reliable_state", reliableState }));
}

export function sendAvatarPoseFrame(client: RoomStateClient, participantId: string, poseFrame: CompactPoseFrame): void {
  if (!canSend(client.socket)) {
    return;
  }
  client.socket.send(JSON.stringify({ type: "avatar_pose_preview", participantId, poseFrame }));
}

export function sendSeatClaim(client: RoomStateClient, seatId: string, commandId?: string): void {
  if (!canSend(client.socket)) {
    return;
  }
  client.socket.send(JSON.stringify({ type: "seat_claim", seatId, ...(seatCommandId(commandId) ? { commandId } : {}) }));
}

export function sendSeatRelease(client: RoomStateClient, seatId?: string, commandId?: string): void {
  if (!canSend(client.socket)) {
    return;
  }
  client.socket.send(JSON.stringify({ type: "seat_release", seatId, ...(seatCommandId(commandId) ? { commandId } : {}) }));
}

export function sendSurfaceCreateObjectCommand(client: RoomStateClient, input: {
  commandId?: string;
  surfaceId?: string;
  objectType?: string;
  probeOnly?: boolean;
} = {}): void {
  if (!canSend(client.socket)) {
    return;
  }
  client.socket.send(JSON.stringify({
    type: "surface_create_object",
    commandId: input.commandId,
    surfaceId: input.surfaceId,
    objectType: input.objectType,
    probeOnly: input.probeOnly ?? true
  }));
}

export function sendSurfaceStopObjectCommand(client: RoomStateClient, input: {
  commandId?: string;
  surfaceId: string;
  objectId: string;
  expectedRevision?: number;
}): void {
  if (!canSend(client.socket)) {
    return;
  }
  client.socket.send(JSON.stringify({
    type: "surface_stop_object",
    commandId: input.commandId,
    surfaceId: input.surfaceId,
    objectId: input.objectId,
    ...(input.expectedRevision !== undefined ? { expectedRevision: input.expectedRevision } : {})
  }));
}

export function sendSurfacePatchObjectStateCommand(client: RoomStateClient, input: {
  commandId?: string;
  surfaceId: string;
  objectId: string;
  expectedRevision: number;
  patch: unknown;
}): void {
  if (!canSend(client.socket)) {
    return;
  }
  client.socket.send(JSON.stringify({
    type: "surface_patch_object_state",
    commandId: input.commandId,
    surfaceId: input.surfaceId,
    objectId: input.objectId,
    expectedRevision: input.expectedRevision,
    patch: input.patch
  }));
}

export function sendSurfaceMediaAudioCommand(client: RoomStateClient, input: {
  commandId?: string;
  surfaceId: string;
  enabled: boolean;
}): void {
  if (!canSend(client.socket)) {
    return;
  }
  client.socket.send(JSON.stringify({
    type: "surface_set_media_audio",
    commandId: input.commandId,
    surfaceId: input.surfaceId,
    enabled: input.enabled
  }));
}
