import type { RoomPermission, RoomRole } from "@vrata/shared-types";

export interface TransformState {
  x: number;
  y: number;
  z: number;
  yaw?: number;
  pitch?: number;
  roll?: number;
}

export type PresenceMode = "desktop" | "mobile" | "vr";

export interface PresenceState {
  participantId: string;
  displayName: string;
  role: RoomRole;
  permissions: RoomPermission[];
  mode: PresenceMode;
  rootTransform: TransformState;
  bodyTransform?: TransformState;
  headTransform?: TransformState;
  audioJoined?: boolean;
  muted: boolean;
  speaking?: boolean;
  activeMedia: {
    audio: boolean;
    screenShare: boolean;
  };
  seq?: number;
  clientTimeMs?: number;
  serverTimeMs?: number;
  updatedAt: string;
}

export interface AvatarReliableStatePayload {
  participantId: string;
  avatarId: string;
  recipeVersion: 1;
  inputMode: string;
  seated: boolean;
  seatId?: string;
  muted: boolean;
  audioActive: boolean;
  updatedAt: string;
}

export function isAvatarReliableStatePayload(input: unknown): input is AvatarReliableStatePayload {
  if (!input || typeof input !== "object") return false;
  const state = input as Record<string, unknown>;
  return typeof state.participantId === "string"
    && typeof state.avatarId === "string"
    && state.recipeVersion === 1
    && typeof state.inputMode === "string"
    && typeof state.seated === "boolean"
    && typeof state.muted === "boolean"
    && typeof state.audioActive === "boolean"
    && typeof state.updatedAt === "string";
}
