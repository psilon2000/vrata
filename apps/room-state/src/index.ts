import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { randomUUID, timingSafeEqual } from "node:crypto";

import { WebSocketServer, type RawData, type WebSocket } from "ws";
import { applyRoomTemplateContext } from "./template-context.js";
import { admitSceneEffectSwitches, setSceneEffectSwitch } from "./scene-effect-switch.js";
import {
  IMAGE_VIEWER_OBJECT_TYPE,
  REMOTE_BROWSER_OBJECT_TYPE,
  PDF_PRESENTATION_OBJECT_TYPE,
  REMOTE_BROWSER_PUBLIC_HTTPS_AUTHORITY_PATH,
  REMOTE_BROWSER_PUBLIC_HTTPS_SESSION_PATH,
  REMOTE_BROWSER_ROOM_POLICY_PATH,
  VIDEO_PLAYER_OBJECT_TYPE,
  SCREEN_SHARE_OBJECT_TYPE,
  IDENTITY_UPGRADE_CLOSE_CODE,
  getRoomPermissions,
  hasRoomPermission,
  isRemoteBrowserLeaseDuration,
  isRemoteBrowserPublicHttpsBinding,
  parseRoomRole,
  registerSceneMediaSurfaces,
  roomAdministratorResourcePermissions,
  sameRemoteBrowserPublicHttpsBinding,
  type MediaObjectCommandResult,
  type MediaObjectInstance,
  type RemoteBrowserObjectState,
  type RemoteBrowserPatch,
  type RemoteBrowserPublicHttpsBinding,
  type RemoteBrowserRoomPolicy,
  type RoomPermission,
  type RoomRole
} from "@vrata/shared-types";
import { getRoomSessionTokenSecret, isRotatedDevelopmentSession, verifyRoomSessionToken } from "@vrata/shared-types/session-token";
import { createIdentityProtocolReader, guardLegacySocket, SocketAuthorityError, type ReadIdentityProtocolPolicy } from "./identity-boundary.js";
import { createRoomSessionV2Verifier, latestVerifiedRoomSession, latestVerifiedParticipantAuthority,
  type VerifiedParticipantAuthority, type VerifiedRoomSessionV2 } from "./identity-v2-session.js";
import { createDocumentSurfaceGuard, guardedSelectAssignment, guardedStopBinding, SurfaceGuardUnavailable, SurfaceHandlerReplaced,
  SurfaceAdministratorDenied, SurfaceSelectionChanged, surfaceGuardInternalPath, type DelegatedSurfaceEffect } from "./document-surface-guard.js";

import type { PresenceState } from "./schema.js";
import {
  applyRoomMediaPolicy,
  claimSeat,
  createMediaObject,
  createRoomState,
  joinRoom,
  leaveRoom,
  patchMediaObjectState,
  patchRemoteBrowserExecutorState,
  releaseSeat,
  removeDocumentMediaObjects,
  serializeRoomState,
  setSurfaceMediaAudioEnabled,
  stopMediaObject,
  updateParticipantState,
  type MediaObjectMutationResult,
  type ParticipantAccessState,
  type RoomState
} from "./state.js";

interface AvatarReliableStatePayload {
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

interface CompactPoseFramePayload {
  seq: number;
  sentAtMs: number;
  flags: number;
  root: { x: number; y: number; z: number; yaw: number; vx: number; vz: number };
  head: { x: number; y: number; z: number; qx: number; qy: number; qz: number; qw: number };
  leftHand: { x: number; y: number; z: number; qx: number; qy: number; qz: number; qw: number; gesture: number };
  rightHand: { x: number; y: number; z: number; qx: number; qy: number; qz: number; qw: number; gesture: number };
  locomotion: { mode: number; speed: number; angularVelocity: number };
}

export interface RoomStateServer {
  rooms: Map<string, RoomState>;
  clients: Map<string, Set<WebSocket>>;
  avatarReliableStates: Map<string, Map<string, AvatarReliableStatePayload>>;
  socketParticipants: Map<WebSocket, { roomId: string; participantId: string; access: ParticipantAccessState }>;
  pendingDisconnects: Map<string, Map<string, ReturnType<typeof setTimeout>>>;
  participantAuthorities: Map<string, Map<string, VerifiedParticipantAuthority>>;
  v2Connections: Map<WebSocket, { roomId: string; participantId: string }>;
  publicHttpsOpens: Map<string, { binding: RemoteBrowserPublicHttpsBinding; participantId: string; phase: "pending" | "claimed" | "revoked"; url?: string;
    authorizeStart?: () => Promise<boolean> }>;
  surfaceGuard?: ReturnType<typeof createDocumentSurfaceGuard>;
}

const DISCONNECT_GRACE_MS = 1500;
const requestIds = new WeakMap<IncomingMessage, string>();
const metrics = {
  requestsTotal: 0,
  requestFailuresTotal: 0,
  socketDisconnectsTotal: 0,
  presentationsStartedTotal: 0,
  presentationPageChangesTotal: 0,
  presentationPermissionDeniedTotal: 0,
  imageViewersStartedTotal: 0,
  videoPlayersStartedTotal: 0,
  documentMediaPermissionDeniedTotal: new Map<string, number>(),
  videoPlaybackCommandsTotal: new Map<string, number>(),
  remoteBrowserDeniedTotal: new Map<string, number>(),
  screenShareRetiredTotal: 0
};

export interface SeatClaimResultPayload {
  seatId: string;
  accepted: boolean;
  occupantId: string | null;
  previousSeatId: string | null;
  /** Echoed only when the claim carried a valid commandId. */
  commandId?: string;
}

/** Targeted acknowledgement of a correlated release; sent after any resulting room broadcast. */
export interface SeatReleaseResultPayload {
  commandId: string;
  seatId: string | null;
  releasedSeatId: string | null;
}

export interface PrivilegedRoomCommandResultPayload {
  accepted: boolean;
  permission: RoomPermission;
  role: RoomRole;
}

export type MediaObjectCommandResultPayload = MediaObjectCommandResult;

interface RemoteBrowserExecutorPatchRequest {
  roomId?: string;
  surfaceId?: string;
  objectId?: string;
  commandId?: string;
  executorInstanceId?: string;
  patch?: unknown;
}

interface RemoteBrowserBindingRequest {
  roomId?: string;
  objectId?: string;
  executorSessionId?: string;
  executorInstanceId?: string;
  mediaParticipantId?: string;
  frameStreamId?: string;
}

interface DocumentMediaCleanupRequest {
  roomId?: string;
  documentId?: string;
}

function logEvent(event: Record<string, unknown>): void {
  process.stdout.write(`${JSON.stringify(event)}\n`);
}

function json(response: ServerResponse, statusCode: number, body: unknown): void {
  response.writeHead(statusCode, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff"
  });
  response.end(JSON.stringify(body));
}

function text(response: ServerResponse, statusCode: number, body: string, contentType = "text/plain; charset=utf-8"): void {
  response.writeHead(statusCode, {
    "content-type": contentType,
    "cache-control": "no-store",
    "x-content-type-options": "nosniff"
  });
  response.end(body);
}

function getHeaderString(request: IncomingMessage, name: string): string | null {
  const value = request.headers[name.toLowerCase()];
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return value[0] ?? null;
  return null;
}

function requestId(request: IncomingMessage): string {
  const existing = requestIds.get(request);
  if (existing) {
    return existing;
  }
  const id = getHeaderString(request, "x-request-id")?.trim() || randomUUID();
  requestIds.set(request, id);
  return id;
}

function formatMetricLine(name: string, value: number, labels?: Record<string, string>): string {
  const labelEntries = Object.entries(labels ?? {});
  const labelText = labelEntries.length === 0
    ? ""
    : `{${labelEntries.map(([key, labelValue]) => `${key}="${labelValue.replace(/\\/g, "\\\\").replace(/"/g, "\\\"")}"`).join(",")}}`;
  return `${name}${labelText} ${value}`;
}

function roomStateMetricsText(authority: RoomStateServer): string {
  let clientCount = 0;
  let activePresentations = 0;
  let activeImageViewers = 0;
  let activeVideoPlayers = 0;
  for (const clients of authority.clients.values()) {
    clientCount += clients.size;
  }
  for (const room of authority.rooms.values()) {
    activePresentations += Object.values(room.mediaObjects.objects).filter((object) => object.type === PDF_PRESENTATION_OBJECT_TYPE).length;
    activeImageViewers += Object.values(room.mediaObjects.objects).filter((object) => object.type === IMAGE_VIEWER_OBJECT_TYPE).length;
    activeVideoPlayers += Object.values(room.mediaObjects.objects).filter((object) => object.type === VIDEO_PLAYER_OBJECT_TYPE).length;
  }
  return `${[
    "# HELP vrata_room_state_requests_total Total room-state HTTP requests handled by this process.",
    "# TYPE vrata_room_state_requests_total counter",
    formatMetricLine("vrata_room_state_requests_total", metrics.requestsTotal),
    "# HELP vrata_room_state_request_failures_total Total unhandled room-state HTTP request failures.",
    "# TYPE vrata_room_state_request_failures_total counter",
    formatMetricLine("vrata_room_state_request_failures_total", metrics.requestFailuresTotal),
    "# HELP vrata_room_state_active_rooms Rooms currently held by room-state.",
    "# TYPE vrata_room_state_active_rooms gauge",
    formatMetricLine("vrata_room_state_active_rooms", authority.rooms.size),
    "# HELP vrata_room_state_active_participants Active websocket participant connections.",
    "# TYPE vrata_room_state_active_participants gauge",
    formatMetricLine("vrata_room_state_active_participants", clientCount),
    "# HELP vrata_room_state_disconnects_total Websocket disconnects observed by room-state.",
    "# TYPE vrata_room_state_disconnects_total counter",
    formatMetricLine("vrata_room_state_disconnects_total", metrics.socketDisconnectsTotal),
    "# HELP vrata_room_state_screen_share_retired_total Screen-share objects retired after permission loss.",
    "# TYPE vrata_room_state_screen_share_retired_total counter",
    formatMetricLine("vrata_room_state_screen_share_retired_total", metrics.screenShareRetiredTotal, { reason: "permission_lost" }),
    "# HELP vrata_presentations_started_total Accepted PDF presentation object creations.",
    "# TYPE vrata_presentations_started_total counter",
    formatMetricLine("vrata_presentations_started_total", metrics.presentationsStartedTotal),
    "# HELP vrata_presentation_page_changes_total Accepted PDF presentation page changes.",
    "# TYPE vrata_presentation_page_changes_total counter",
    formatMetricLine("vrata_presentation_page_changes_total", metrics.presentationPageChangesTotal),
    "# HELP vrata_presentation_permission_denied_total PDF presentation commands denied by permissions.",
    "# TYPE vrata_presentation_permission_denied_total counter",
    formatMetricLine("vrata_presentation_permission_denied_total", metrics.presentationPermissionDeniedTotal),
    "# HELP vrata_pdf_presentations_active Active PDF presentation objects.",
    "# TYPE vrata_pdf_presentations_active gauge",
    formatMetricLine("vrata_pdf_presentations_active", activePresentations),
    "# HELP vrata_image_viewers_started_total Accepted image viewer object creations.",
    "# TYPE vrata_image_viewers_started_total counter",
    formatMetricLine("vrata_image_viewers_started_total", metrics.imageViewersStartedTotal),
    "# HELP vrata_video_players_started_total Accepted video player object creations.",
    "# TYPE vrata_video_players_started_total counter",
    formatMetricLine("vrata_video_players_started_total", metrics.videoPlayersStartedTotal),
    "# HELP vrata_video_playback_commands_total Accepted video player commands by bounded command type.",
    "# TYPE vrata_video_playback_commands_total counter",
    ...["select-video", "play", "pause", "seek", "set-loop", "set-fit-mode"].map((command) => formatMetricLine("vrata_video_playback_commands_total", metrics.videoPlaybackCommandsTotal.get(command) ?? 0, { command })),
    "# HELP vrata_document_media_permission_denied_total Image and video commands denied by permissions.",
    "# TYPE vrata_document_media_permission_denied_total counter",
    ...[IMAGE_VIEWER_OBJECT_TYPE, VIDEO_PLAYER_OBJECT_TYPE].map((objectType) => formatMetricLine("vrata_document_media_permission_denied_total", metrics.documentMediaPermissionDeniedTotal.get(objectType) ?? 0, { object_type: objectType })),
    "# HELP vrata_image_viewers_active Active image viewer objects.",
    "# TYPE vrata_image_viewers_active gauge",
    formatMetricLine("vrata_image_viewers_active", activeImageViewers),
    "# HELP vrata_video_players_active Active video player objects.",
    "# TYPE vrata_video_players_active gauge",
    formatMetricLine("vrata_video_players_active", activeVideoPlayers),
    "# HELP vrata_remote_browser_denied_total Remote-browser commands denied by bounded reason.",
    "# TYPE vrata_remote_browser_denied_total counter",
    ...["disabled", "permission"].map((reason) => formatMetricLine("vrata_remote_browser_denied_total", metrics.remoteBrowserDeniedTotal.get(reason) ?? 0, { reason }))
  ].join("\n")}\n`;
}

function parseBody<T>(request: IncomingMessage): Promise<T | null> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let bytes = 0;
    request.on("data", (chunk: Buffer) => {
      bytes += chunk.byteLength;
      if (bytes > 64 * 1024) {
        reject(new Error("payload_too_large"));
        request.destroy();
        return;
      }
      chunks.push(chunk);
    });
    request.on("end", () => {
      if (chunks.length === 0) {
        resolve(null);
        return;
      }
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")) as T);
      } catch (error) {
        reject(error);
      }
    });
    request.on("error", reject);
  });
}

function getInternalServiceToken(env: NodeJS.ProcessEnv = process.env): string | null {
  const token = env.VRATA_INTERNAL_SERVICE_TOKEN?.trim() || env.NOAH_INTERNAL_SERVICE_TOKEN?.trim() || env.REMOTE_BROWSER_INTERNAL_TOKEN?.trim() || "";
  return token || null;
}

function isAuthorizedInternalRequest(request: IncomingMessage, env: NodeJS.ProcessEnv = process.env): boolean {
  const token = getInternalServiceToken(env);
  if (!token) {
    return env.NODE_ENV !== "production";
  }
  const provided = request.headers["x-vrata-internal-token"] ?? request.headers["x-noah-internal-token"];
  return typeof provided === "string" && safeEqual(provided, token);
}

function getRemoteBrowserInternalToken(env: NodeJS.ProcessEnv = process.env): string | null {
  const scopedToken = env.REMOTE_BROWSER_INTERNAL_TOKEN?.trim();
  if (scopedToken) return scopedToken;
  return env.NODE_ENV === "production" ? null : getInternalServiceToken(env);
}

function isAuthorizedRemoteBrowserRequest(request: IncomingMessage, env: NodeJS.ProcessEnv = process.env): boolean {
  const token = getRemoteBrowserInternalToken(env);
  if (!token) return false;
  const provided = request.headers["x-vrata-internal-token"] ?? request.headers["x-noah-internal-token"];
  return typeof provided === "string" && safeEqual(provided, token);
}

function getRemoteBrowserFetchHeaders(): Record<string, string> {
  const token = getRemoteBrowserInternalToken();
  return {
    "content-type": "application/json",
    ...(token ? { "x-vrata-internal-token": token } : {})
  };
}

function isEnabledEnvValue(value: string | undefined): boolean | null {
  if (value === undefined || value.trim().length === 0) {
    return null;
  }
  const normalized = value.trim().toLowerCase();
  if (["1", "true", "yes", "on"].includes(normalized)) {
    return true;
  }
  if (["0", "false", "no", "off"].includes(normalized)) {
    return false;
  }
  return null;
}

export function isRemoteBrowserFeatureEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const configured = isEnabledEnvValue(env.REMOTE_BROWSER_ENABLED);
  return configured ?? env.NODE_ENV !== "production";
}

function isDevRoleQueryAllowed(env: NodeJS.ProcessEnv = process.env): boolean {
  const explicit = isEnabledEnvValue(env.VRATA_DEV_ROLE_QUERY ?? env.NOAH_DEV_ROLE_QUERY ?? env.FEATURE_DEV_ROLE_QUERY);
  if (explicit !== null) {
    return explicit;
  }
  return env.NODE_ENV !== "production";
}

function defaultAccess(role: RoomRole = "guest"): ParticipantAccessState {
  return {
    role,
    permissions: getRoomPermissions(role)
  };
}

function safeEqual(left: string, right: string): boolean {
  const leftBuffer = Buffer.from(left);
  const rightBuffer = Buffer.from(right);
  return leftBuffer.length === rightBuffer.length && timingSafeEqual(leftBuffer, rightBuffer);
}

function getStateTokenSecret(env: NodeJS.ProcessEnv = process.env): string {
  return getRoomSessionTokenSecret(env);
}

function resolveConnectionAccess(url: URL, roomId: string, participantId: string, env: NodeJS.ProcessEnv = process.env): ParticipantAccessState | null {
  const tokenResult = verifyRoomSessionToken(url.searchParams.get("accessToken"), getStateTokenSecret(env), {
    roomId,
    participantId
  });
  if (tokenResult.ok) {
    return { ...defaultAccess(tokenResult.payload.role), sceneMediaSurfaces: tokenResult.payload.sceneMediaSurfaces, ...(tokenResult.payload.roomTemplate ? { roomTemplate: tokenResult.payload.roomTemplate } : {}) };
  }
  if (tokenResult.code === "missing_token" && isDevRoleQueryAllowed(env)) {
    return defaultAccess(parseRoomRole(url.searchParams.get("role"), "guest"));
  }
  return null;
}

export function createRoomStateServer(): RoomStateServer {
  return {
    rooms: new Map<string, RoomState>(),
    clients: new Map<string, Set<WebSocket>>(),
    avatarReliableStates: new Map<string, Map<string, AvatarReliableStatePayload>>(),
    socketParticipants: new Map<WebSocket, { roomId: string; participantId: string; access: ParticipantAccessState }>(),
    pendingDisconnects: new Map<string, Map<string, ReturnType<typeof setTimeout>>>(),
    participantAuthorities: new Map<string, Map<string, VerifiedParticipantAuthority>>(),
    publicHttpsOpens: new Map(),
    // Includes initial verifications, before the socket becomes an admitted participant.
    v2Connections: new Map<WebSocket, { roomId: string; participantId: string }>()
  };
}

function cancelPendingDisconnect(server: RoomStateServer, roomId: string, participantId: string): void {
  const roomTimers = server.pendingDisconnects.get(roomId);
  const timer = roomTimers?.get(participantId);
  if (timer) {
    clearTimeout(timer);
    roomTimers?.delete(participantId);
  }
  if (roomTimers && roomTimers.size === 0) {
    server.pendingDisconnects.delete(roomId);
  }
}

function scheduleDisconnectCleanup(server: RoomStateServer, roomId: string, participantId: string): void {
  cancelPendingDisconnect(server, roomId, participantId);
  const roomTimers = server.pendingDisconnects.get(roomId) ?? new Map<string, ReturnType<typeof setTimeout>>();
  const cleanup = () => {
    const room = server.rooms.get(roomId);
    if (room) {
      for (const object of Object.values(room.mediaObjects.objects)) {
        if (object.type === REMOTE_BROWSER_OBJECT_TYPE && object.ownerParticipantId === participantId) {
          stopRemoteBrowserSession(server, object as MediaObjectInstance<RemoteBrowserObjectState>);
        }
      }
      server.rooms.set(roomId, leaveRoom(room, participantId));
    }
    getRoomReliableStates(server, roomId).delete(participantId);
    cancelPendingDisconnect(server, roomId, participantId);
    broadcastRoom(server, roomId);
  };
  server.pendingDisconnects.set(roomId, roomTimers);

  function schedule(delayMs: number, first: boolean): void {
    const timer = setTimeout(() => {
      if (!server.surfaceGuard) { cleanup(); return; }
      const stillDisconnected = () => server.pendingDisconnects.get(roomId)?.get(participantId) === timer;
      void server.surfaceGuard.mutate(roomId, () => server.rooms.get(roomId),
        room => room && leaveRoom(room, participantId), cleanup, { alive: stillDisconnected }).catch(error => {
        if (!stillDisconnected()) return;
        if (error instanceof SurfaceHandlerReplaced) {
          cancelPendingDisconnect(server, roomId, participantId);
          return;
        }
        if (first) logEvent({ service: "room-state", event: "disconnect_surface_cleanup_failed", roomId,
          reason: error instanceof Error ? error.name : "unknown" });
        schedule(Math.min(delayMs * 2, 30_000), false);
      });
    }, delayMs);
    roomTimers.set(participantId, timer.unref());
  }
  schedule(DISCONNECT_GRACE_MS, true);
}

function hasOtherParticipantSocket(server: RoomStateServer, roomId: string, participantId: string, excludedSocket: WebSocket): boolean {
  for (const client of server.clients.get(roomId) ?? []) {
    if (client === excludedSocket) {
      continue;
    }
    const metadata = server.socketParticipants.get(client);
    if (metadata?.roomId === roomId && metadata.participantId === participantId) {
      return true;
    }
  }
  return false;
}

function isObjectRecord(input: unknown): input is Record<string, unknown> {
  return Boolean(input) && typeof input === "object";
}

function isCompactPoseFramePayload(input: unknown): input is CompactPoseFramePayload {
  if (!isObjectRecord(input)) {
    return false;
  }
  const root = input.root;
  const head = input.head;
  const leftHand = input.leftHand;
  const rightHand = input.rightHand;
  const locomotion = input.locomotion;
  return isObjectRecord(root)
    && isObjectRecord(head)
    && isObjectRecord(leftHand)
    && isObjectRecord(rightHand)
    && isObjectRecord(locomotion)
    && typeof input.seq === "number"
    && typeof input.sentAtMs === "number"
    && typeof input.flags === "number"
    && typeof root.x === "number"
    && typeof root.y === "number"
    && typeof root.z === "number"
    && typeof root.yaw === "number"
    && typeof root.vx === "number"
    && typeof root.vz === "number"
    && typeof head.x === "number"
    && typeof head.y === "number"
    && typeof head.z === "number"
    && typeof leftHand.x === "number"
    && typeof leftHand.y === "number"
    && typeof leftHand.z === "number"
    && typeof leftHand.gesture === "number"
    && typeof rightHand.x === "number"
    && typeof rightHand.y === "number"
    && typeof rightHand.z === "number"
    && typeof rightHand.gesture === "number"
    && typeof locomotion.mode === "number"
    && typeof locomotion.speed === "number"
    && typeof locomotion.angularVelocity === "number";
}

function isAvatarReliableStatePayload(input: unknown): input is AvatarReliableStatePayload {
  if (!isObjectRecord(input)) {
    return false;
  }
  return typeof input.participantId === "string"
    && typeof input.avatarId === "string"
    && input.recipeVersion === 1
    && typeof input.inputMode === "string"
    && typeof input.seated === "boolean"
    && typeof input.muted === "boolean"
    && typeof input.audioActive === "boolean"
    && typeof input.updatedAt === "string";
}

function ensureRoom(server: RoomStateServer, roomId: string): RoomState {
  const existing = server.rooms.get(roomId);
  if (existing) {
    return existing;
  }
  const room = createRoomState(roomId);
  server.rooms.set(roomId, room);
  return room;
}

function broadcastRoom(server: RoomStateServer, roomId: string): void {
  const room = server.rooms.get(roomId);
  const payload = JSON.stringify({ type: "room_state", serverTimeMs: Date.now(), capabilities: { surfaceStopRevision: 1, seatCommandCorrelation: 1, whiteboardResume: 1 }, room: room ? serializeRoomState(room) : null });
  for (const client of server.clients.get(roomId) ?? []) {
    if (client.readyState === client.OPEN) {
      client.send(payload);
    }
  }
}

function getRoomReliableStates(server: RoomStateServer, roomId: string): Map<string, AvatarReliableStatePayload> {
  const existing = server.avatarReliableStates.get(roomId);
  if (existing) {
    return existing;
  }
  const created = new Map<string, AvatarReliableStatePayload>();
  server.avatarReliableStates.set(roomId, created);
  return created;
}

function sendToSocket(socket: WebSocket, payload: unknown): void {
  if (socket.readyState === socket.OPEN) {
    socket.send(JSON.stringify(payload));
  }
}

function broadcastToRoom(server: RoomStateServer, roomId: string, payload: unknown): void {
  for (const client of server.clients.get(roomId) ?? []) {
    sendToSocket(client, payload);
  }
}

function joinWithAccess(room: RoomState, participantId: string, access: ParticipantAccessState): RoomState {
  const next = joinRoom(room, participantId, access);
  metrics.screenShareRetiredTotal += Object.values(room.mediaObjects.objects).filter(object =>
    object.type === SCREEN_SHARE_OBJECT_TYPE && object.ownerParticipantId === participantId && !next.mediaObjects.objects[object.objectId]).length;
  return next;
}

export function releaseVerifiedParticipantSocket(server: RoomStateServer, socket: WebSocket): void {
  const closing = server.v2Connections.get(socket);
  if (!closing) return;
  server.v2Connections.delete(socket);
  for (const connection of server.v2Connections.values()) {
    if (connection.roomId === closing.roomId && connection.participantId === closing.participantId) return;
  }
  // No still-open initial verification can deliver an older grant. A fresh
  // reconnect must read API authority again; a closed socket cannot repopulate this cache.
  const records = server.participantAuthorities.get(closing.roomId);
  records?.delete(closing.participantId);
  if (records?.size === 0) server.participantAuthorities.delete(closing.roomId);
}

export function applyVerifiedParticipantAccess(server: RoomStateServer, current: VerifiedRoomSessionV2): ParticipantAccessState {
  const records = server.participantAuthorities.get(current.roomId) ?? new Map<string, VerifiedParticipantAuthority>();
  const effective = latestVerifiedParticipantAuthority(records.get(current.participantId), current);
  records.set(current.participantId, effective);
  server.participantAuthorities.set(current.roomId, records);
  const access: ParticipantAccessState = { role: effective.role, permissions: [...effective.permissions],
    canKeepScreenShare: !!effective.roomAdministratorAssignmentId,
    sceneMediaSurfaces: current.sceneMediaSurfaces, roomTemplate: current.roomTemplate,
    sceneEffectVersionId: current.sceneEffectVersionId, sceneEffectSwitches: current.sceneEffectSwitches };
  for (const metadata of server.socketParticipants.values()) {
    if (metadata.roomId === current.roomId && metadata.participantId === current.participantId) {
      metadata.access = { ...metadata.access, role: access.role, permissions: [...effective.permissions], canKeepScreenShare: access.canKeepScreenShare };
    }
  }
  const previousRoom = current.mediaPolicy ? ensureRoom(server, current.roomId) : server.rooms.get(current.roomId);
  const updatedRoom = previousRoom && applyRoomMediaPolicy(previousRoom, current.mediaPolicy);
  if (updatedRoom && previousRoom && updatedRoom !== previousRoom) {
    for (const object of Object.values(previousRoom.mediaObjects.objects)) {
      if (object.type === REMOTE_BROWSER_OBJECT_TYPE && !updatedRoom.mediaObjects.objects[object.objectId]) {
        stopRemoteBrowserSession(server, object as MediaObjectInstance<RemoteBrowserObjectState>);
      }
    }
  }
  const room = updatedRoom?.sceneEffectSwitches && current.sceneEffectVersionId !== undefined &&
    updatedRoom.sceneEffectSwitches.versionId !== current.sceneEffectVersionId
    ? { ...updatedRoom, sceneEffectSwitches: undefined } : updatedRoom;
  const previous = room?.participants.find(participant => participant.participantId === current.participantId);
  if (room && previous && (previous.role !== access.role || JSON.stringify(previous.permissions) !== JSON.stringify(access.permissions)
    || !access.canKeepScreenShare && !hasRoomPermission(effective.permissions, "screen-share.start")
      && Object.values(room.mediaObjects.objects).some(object => object.type === SCREEN_SHARE_OBJECT_TYPE && object.ownerParticipantId === current.participantId))) {
    server.rooms.set(current.roomId, joinWithAccess(room, current.participantId, access));
    broadcastRoom(server, current.roomId);
  } else if (room && room !== previousRoom) {
    server.rooms.set(current.roomId, room);
    broadcastRoom(server, current.roomId);
  }
  return access;
}

function participantTemplateRoom(room: RoomState, roomId: string, access: ParticipantAccessState): RoomState {
  const bound = applyRoomTemplateContext(room, access.roomTemplate);
  return !access.roomTemplate && access.sceneMediaSurfaces
    ? { ...bound, mediaObjects: registerSceneMediaSurfaces(bound.mediaObjects, roomId, access.sceneMediaSurfaces) }
    : bound;
}

export function connectParticipant(server: RoomStateServer, roomId: string, participantId: string, socket: WebSocket, access: ParticipantAccessState = defaultAccess()): void {
  const latest = server.participantAuthorities.get(roomId)?.get(participantId);
  if (latest) access = { ...access, role: latest.role, permissions: [...latest.permissions],
    canKeepScreenShare: !!latest.roomAdministratorAssignmentId };
  const room = ensureRoom(server, roomId);
  const configured = participantTemplateRoom(room, roomId, access);
  cancelPendingDisconnect(server, roomId, participantId);
  const next = joinWithAccess(configured, participantId, access);
  const sceneEffectSwitches = admitSceneEffectSwitches(next.sceneEffectSwitches, access);
  server.rooms.set(roomId, sceneEffectSwitches === next.sceneEffectSwitches ? next : { ...next, sceneEffectSwitches });
  const set = server.clients.get(roomId) ?? new Set<WebSocket>();
  set.add(socket);
  server.clients.set(roomId, set);
  server.socketParticipants.set(socket, { roomId, participantId, access });
  broadcastRoom(server, roomId);
  for (const reliableState of getRoomReliableStates(server, roomId).values()) {
    sendToSocket(socket, {
      type: "avatar_reliable_state",
      reliableState
    });
  }
}

export function disconnectParticipant(server: RoomStateServer, roomId: string, participantId: string, socket: WebSocket): void {
  const set = server.clients.get(roomId);
  set?.delete(socket);
  server.socketParticipants.delete(socket);
  if (!hasOtherParticipantSocket(server, roomId, participantId, socket)) {
    scheduleDisconnectCleanup(server, roomId, participantId);
    return;
  }
  broadcastRoom(server, roomId);
}

export function applyParticipantUpdate(server: RoomStateServer, roomId: string, nextState: Partial<PresenceState> & { participantId: string }): void {
  const room = ensureRoom(server, roomId);
  server.rooms.set(roomId, updateParticipantState(room, {
    ...nextState,
    serverTimeMs: Date.now()
  }));
  broadcastRoom(server, roomId);
}

export function applyPrivilegedRoomCommand(server: RoomStateServer, roomId: string, participantId: string, permission: RoomPermission): PrivilegedRoomCommandResultPayload {
  const room = ensureRoom(server, roomId);
  const participant = room.participants.find((item) => item.participantId === participantId);
  const role = participant?.role ?? "guest";
  const permissions = participant?.permissions ?? getRoomPermissions(role);
  return {
    accepted: hasRoomPermission(permissions, permission),
    permission,
    role
  };
}

interface MediaCreateCommand {
  commandId?: string;
  surfaceId?: string;
  objectType?: string;
  objectId?: string;
}

function projectMediaCreate(room: RoomState, participantId: string, input: MediaCreateCommand, featureEnv: NodeJS.ProcessEnv, permissions?: RoomPermission[]) {
  if (input.objectType?.trim() === REMOTE_BROWSER_OBJECT_TYPE && !isRemoteBrowserFeatureEnabled(featureEnv)) {
    const participant = room.participants.find((item) => item.participantId === participantId);
    return { room, result: {
      accepted: false,
      commandId: input.commandId?.trim() || randomUUID(),
      role: participant?.role ?? "guest",
      permission: "surface.create-object",
      blockedReason: "feature-disabled",
      surfaceId: input.surfaceId?.trim() || "debug-main",
      objectId: null,
      objectType: REMOTE_BROWSER_OBJECT_TYPE,
      revision: null
    } satisfies MediaObjectCommandResultPayload };
  }
  return createMediaObject(room, participantId, {
    commandId: input.commandId?.trim() || randomUUID(),
    surfaceId: input.surfaceId?.trim() || "debug-main",
    objectType: input.objectType?.trim() || "surface-test-card",
    objectId: input.objectId ?? randomUUID(),
    nowMs: Date.now()
  }, permissions);
}

export function applyMediaObjectCreateCommand(server: RoomStateServer, roomId: string, participantId: string, input: MediaCreateCommand,
  featureEnv: NodeJS.ProcessEnv = process.env, permissions?: RoomPermission[]): MediaObjectCommandResultPayload {
  const result = projectMediaCreate(ensureRoom(server, roomId), participantId, input, featureEnv, permissions);
  if (result.result.blockedReason === "feature-disabled") {
    metrics.remoteBrowserDeniedTotal.set("disabled", (metrics.remoteBrowserDeniedTotal.get("disabled") ?? 0) + 1);
  }
  server.rooms.set(roomId, result.room);
  if (input.objectType === PDF_PRESENTATION_OBJECT_TYPE) {
    if (result.result.accepted) metrics.presentationsStartedTotal += 1;
    if (result.result.blockedReason === "missing-permission") metrics.presentationPermissionDeniedTotal += 1;
  }
  if (input.objectType === IMAGE_VIEWER_OBJECT_TYPE || input.objectType === VIDEO_PLAYER_OBJECT_TYPE) {
    if (result.result.accepted && input.objectType === IMAGE_VIEWER_OBJECT_TYPE) metrics.imageViewersStartedTotal += 1;
    if (result.result.accepted && input.objectType === VIDEO_PLAYER_OBJECT_TYPE) metrics.videoPlayersStartedTotal += 1;
    if (result.result.blockedReason === "missing-permission") {
      metrics.documentMediaPermissionDeniedTotal.set(input.objectType, (metrics.documentMediaPermissionDeniedTotal.get(input.objectType) ?? 0) + 1);
    }
  }
  if (input.objectType?.trim() === REMOTE_BROWSER_OBJECT_TYPE && result.result.blockedReason === "missing-permission") {
    metrics.remoteBrowserDeniedTotal.set("permission", (metrics.remoteBrowserDeniedTotal.get("permission") ?? 0) + 1);
  }
  if (result.result.accepted) {
    broadcastRoom(server, roomId);
  }
  return result.result;
}

export function applyMediaObjectStopCommand(server: RoomStateServer, roomId: string, participantId: string, input: {
  commandId?: string;
  surfaceId?: string;
  objectId?: string;
  expectedRevision?: unknown;
}, permissions?: RoomPermission[]): MediaObjectCommandResultPayload {
  const room = ensureRoom(server, roomId);
  const objectId = input.objectId?.trim() || "";
  const remoteBrowser = getRemoteBrowserObject(server, roomId, objectId);
  const result = stopMediaObject(room, participantId, {
    commandId: input.commandId?.trim() || randomUUID(),
    surfaceId: input.surfaceId?.trim() || "debug-main",
    objectId,
    expectedRevision: input.expectedRevision
  }, permissions);
  server.rooms.set(roomId, result.room);
  if (result.result.accepted) {
    if (remoteBrowser) stopRemoteBrowserSession(server, remoteBrowser);
    broadcastRoom(server, roomId);
  }
  return result.result;
}

interface MediaPatchCommand {
  commandId?: string;
  surfaceId?: string;
  objectId?: string;
  expectedRevision?: number;
  patch?: unknown;
  guestWhiteboardDraw?: boolean;
}

function projectMediaPatch(room: RoomState, participantId: string, input: MediaPatchCommand, featureEnv: NodeJS.ProcessEnv, permissions?: RoomPermission[]) {
  const objectType = room.mediaObjects.objects[input.objectId?.trim() || ""]?.type;
  if (objectType === REMOTE_BROWSER_OBJECT_TYPE && !isRemoteBrowserFeatureEnabled(featureEnv)) {
    const participant = room.participants.find((item) => item.participantId === participantId);
    const object = room.mediaObjects.objects[input.objectId?.trim() || ""];
    return { room, result: {
      accepted: false,
      commandId: input.commandId?.trim() || randomUUID(),
      role: participant?.role ?? "guest",
      permission: (input.patch as { type?: unknown } | null)?.type === "open-url" ? "remote-browser.open-url" : "remote-browser.input",
      blockedReason: "feature-disabled",
      surfaceId: input.surfaceId?.trim() || "debug-main",
      objectId: input.objectId?.trim() || null,
      objectType,
      revision: object?.revision ?? null
    } satisfies MediaObjectCommandResultPayload };
  }
  return patchMediaObjectState(room, participantId, {
    commandId: input.commandId?.trim() || randomUUID(),
    surfaceId: input.surfaceId?.trim() || "debug-main",
    objectId: input.objectId?.trim() || "",
    expectedRevision: typeof input.expectedRevision === "number" ? input.expectedRevision : -1,
    patch: input.patch,
    guestWhiteboardDraw: input.guestWhiteboardDraw,
    nowMs: Date.now()
  }, permissions);
}

export function applyMediaObjectPatchCommand(server: RoomStateServer, roomId: string, participantId: string, input: MediaPatchCommand,
  featureEnv: NodeJS.ProcessEnv = process.env, permissions?: RoomPermission[], authorizeBrowserStart?: () => Promise<boolean>): MediaObjectCommandResultPayload {
  const room = ensureRoom(server, roomId);
  const objectType = room.mediaObjects.objects[input.objectId?.trim() || ""]?.type;
  const result = projectMediaPatch(room, participantId, input, featureEnv, permissions);
  if (result.result.blockedReason === "feature-disabled") {
    metrics.remoteBrowserDeniedTotal.set("disabled", (metrics.remoteBrowserDeniedTotal.get("disabled") ?? 0) + 1);
  }
  server.rooms.set(roomId, result.room);
  if (objectType === PDF_PRESENTATION_OBJECT_TYPE) {
    if (result.result.accepted && (input.patch as { type?: unknown } | undefined)?.type === "go-to-page") metrics.presentationPageChangesTotal += 1;
    if (result.result.blockedReason === "missing-permission") metrics.presentationPermissionDeniedTotal += 1;
  }
  if (objectType === IMAGE_VIEWER_OBJECT_TYPE || objectType === VIDEO_PLAYER_OBJECT_TYPE) {
    if (result.result.blockedReason === "missing-permission") {
      metrics.documentMediaPermissionDeniedTotal.set(objectType, (metrics.documentMediaPermissionDeniedTotal.get(objectType) ?? 0) + 1);
    }
    const command = (input.patch as { type?: unknown } | undefined)?.type;
    if (result.result.accepted && objectType === VIDEO_PLAYER_OBJECT_TYPE && typeof command === "string"
      && ["select-video", "play", "pause", "seek", "set-loop", "set-fit-mode"].includes(command)) {
      metrics.videoPlaybackCommandsTotal.set(command, (metrics.videoPlaybackCommandsTotal.get(command) ?? 0) + 1);
    }
  }
  if (objectType === REMOTE_BROWSER_OBJECT_TYPE && result.result.blockedReason === "missing-permission") {
    metrics.remoteBrowserDeniedTotal.set("permission", (metrics.remoteBrowserDeniedTotal.get("permission") ?? 0) + 1);
  }
  if (result.result.accepted) {
    if (result.result.objectType === REMOTE_BROWSER_OBJECT_TYPE) {
      forwardRemoteBrowserPatch(server, roomId, participantId, result.result.objectId, input.patch, featureEnv, authorizeBrowserStart);
    }
    broadcastRoom(server, roomId);
  }
  return result.result;
}

export function applyDocumentMediaObjectsCleanup(server: RoomStateServer, roomId: string, documentId: string): number {
  const room = server.rooms.get(roomId);
  if (!room) {
    return 0;
  }
  const result = removeDocumentMediaObjects(room, documentId);
  server.rooms.set(roomId, result.room);
  if (result.removedCount > 0) {
    broadcastRoom(server, roomId);
  }
  return result.removedCount;
}

export const applyPdfPresentationDocumentCleanup = applyDocumentMediaObjectsCleanup;

type BrowserExecutorCommand = {
  roomId?: string;
  surfaceId?: string;
  objectId?: string;
  executorSessionId?: string;
  executorInstanceId?: string;
  commandId?: string;
  patch?: unknown;
};

function projectExecutorPatch(room: RoomState, input: BrowserExecutorCommand) {
  return patchRemoteBrowserExecutorState(room, {
    commandId: input.commandId?.trim() || randomUUID(),
    surfaceId: input.surfaceId?.trim() || "debug-main",
    objectId: input.objectId?.trim() || "",
    executorSessionId: input.executorSessionId?.trim() || "",
    executorInstanceId: input.executorInstanceId?.trim() || "",
    patch: input.patch,
    nowMs: Date.now()
  });
}

export function applyRemoteBrowserExecutorPatchCommand(server: RoomStateServer, input: BrowserExecutorCommand): MediaObjectCommandResultPayload {
  const roomId = input.roomId?.trim() || "demo-room";
  const result = projectExecutorPatch(ensureRoom(server, roomId), input);
  server.rooms.set(roomId, result.room);
  if (result.result.accepted) {
    broadcastRoom(server, roomId);
  }
  return result.result;
}

function runRemoteBrowserExecutorPatch(server: RoomStateServer, input: BrowserExecutorCommand, alive?: () => boolean) {
  const roomId = input.roomId?.trim() || "demo-room";
  const commit = () => applyRemoteBrowserExecutorPatchCommand(server, input);
  return server.surfaceGuard?.mutate(roomId, () => server.rooms.get(roomId),
    room => projectExecutorPatch(room ?? createRoomState(roomId), input).room, commit, { alive }) ?? Promise.resolve(commit());
}

export function applySurfaceMediaAudioCommand(server: RoomStateServer, roomId: string, participantId: string, input: {
  commandId?: string;
  surfaceId?: string;
  enabled?: boolean;
}): MediaObjectCommandResultPayload {
  const room = ensureRoom(server, roomId);
  const result = setSurfaceMediaAudioEnabled(room, participantId, {
    commandId: input.commandId?.trim() || randomUUID(),
    surfaceId: input.surfaceId?.trim() || "debug-main",
    enabled: input.enabled === true
  });
  server.rooms.set(roomId, result.room);
  if (result.result.accepted) {
    broadcastRoom(server, roomId);
  }
  return result.result;
}

export function applyAvatarReliableState(server: RoomStateServer, roomId: string, participantId: string, reliableState: unknown): void {
  if (!isAvatarReliableStatePayload(reliableState)) {
    throw new Error("invalid_avatar_reliable_state");
  }
  const sanitizedState: AvatarReliableStatePayload = {
    ...reliableState,
    participantId
  };
  getRoomReliableStates(server, roomId).set(participantId, sanitizedState);
  broadcastToRoom(server, roomId, {
    type: "avatar_reliable_state",
    reliableState: sanitizedState
  });
}

export function applySeatClaim(server: RoomStateServer, roomId: string, participantId: string, seatId: string): SeatClaimResultPayload {
  if (typeof seatId !== "string" || seatId.trim().length === 0) {
    throw new Error("invalid_seat_claim");
  }
  const room = ensureRoom(server, roomId);
  const result = claimSeat(room, participantId, seatId.trim());
  server.rooms.set(roomId, result.room);
  if (result.accepted) {
    broadcastRoom(server, roomId);
  }
  return {
    seatId: result.seatId,
    accepted: result.accepted,
    occupantId: result.occupantId,
    previousSeatId: result.previousSeatId
  };
}

const SEAT_COMMAND_ID = /^[A-Za-z0-9:_-]{1,64}$/;

/** Seat claim/release from the participant's own socket. A valid commandId is an additive correlation:
 * commands without it keep exactly the legacy replies, and it never carries authority. */
export function handleSeatCommand(server: RoomStateServer, roomId: string, participantId: string,
  payload: { type?: string; seatId?: unknown; commandId?: unknown }, reply: (message: unknown) => void): boolean {
  const commandId = typeof payload.commandId === "string" && SEAT_COMMAND_ID.test(payload.commandId) ? payload.commandId : undefined;
  if (payload.type === "seat_claim") {
    const result = applySeatClaim(server, roomId, participantId, typeof payload.seatId === "string" ? payload.seatId : "");
    reply({ type: "seat_claim_result", seatClaimResult: commandId ? { ...result, commandId } : result });
    return true;
  }
  if (payload.type === "seat_release") {
    const seatId = typeof payload.seatId === "string" ? payload.seatId : undefined;
    const releasedSeatId = applySeatRelease(server, roomId, participantId, seatId);
    if (commandId) {
      const result: SeatReleaseResultPayload = { commandId, seatId: seatId?.trim() || null, releasedSeatId };
      reply({ type: "seat_release_result", seatReleaseResult: result });
    }
    return true;
  }
  return false;
}

export function applySeatRelease(server: RoomStateServer, roomId: string, participantId: string, seatId?: string): string | null {
  if (seatId !== undefined && (typeof seatId !== "string" || seatId.trim().length === 0)) {
    throw new Error("invalid_seat_release");
  }
  const room = ensureRoom(server, roomId);
  const result = releaseSeat(server.rooms.get(roomId) ?? room, participantId, seatId?.trim());
  server.rooms.set(roomId, result.room);
  if (result.releasedSeatId) {
    broadcastRoom(server, roomId);
  }
  return result.releasedSeatId;
}

export function relayAvatarPoseFrame(server: RoomStateServer, roomId: string, participantId: string, poseFrame: unknown): void {
  if (!isCompactPoseFramePayload(poseFrame)) {
    throw new Error("invalid_avatar_pose_preview");
  }
  broadcastToRoom(server, roomId, {
    type: "avatar_pose_preview",
    participantId,
    poseFrame
  });
}

function getRemoteBrowserInternalUrl(env: NodeJS.ProcessEnv = process.env): string | null {
  const url = env.REMOTE_BROWSER_INTERNAL_URL?.trim();
  return url && /^https?:\/\//.test(url) ? url.replace(/\/$/, "") : null;
}

function getRemoteBrowserObject(server: RoomStateServer, roomId: string, objectId?: string | null): MediaObjectInstance<RemoteBrowserObjectState> | null {
  if (!objectId) {
    return null;
  }
  const object = server.rooms.get(roomId)?.mediaObjects.objects[objectId];
  if (object?.type !== REMOTE_BROWSER_OBJECT_TYPE) {
    return null;
  }
  return object as MediaObjectInstance<RemoteBrowserObjectState>;
}

// Open-url leaves frameStreamId unset, so the executor and frame credentials bind the one stream derived from the session.
function remoteBrowserFrameStreamId(state: RemoteBrowserObjectState): string | undefined {
  return state.frameStreamId ?? (state.executorSessionId ? `${state.executorSessionId}:frames` : undefined);
}

/** Why an executor instance is or is not the object's current one. An instance lives in its object and the object in
 * its room, and rooms live only in this process with nothing restored: superseded, stopped, object_missing and
 * room_missing never become authorized again for that instance. inactive and failed still name the current one. */
export type RemoteBrowserBindingReason = "authorized" | "superseded" | "stopped" | "object_missing" | "room_missing"
  | "inactive" | "failed" | "mismatch";

export function classifyRemoteBrowserBinding(server: RoomStateServer, input: Required<Pick<RemoteBrowserBindingRequest, "roomId" | "objectId" | "executorSessionId" | "executorInstanceId">> & Pick<RemoteBrowserBindingRequest, "mediaParticipantId" | "frameStreamId">): RemoteBrowserBindingReason {
  const room = server.rooms.get(input.roomId);
  if (!room) return "room_missing";
  const object = room.mediaObjects.objects[input.objectId];
  if (!object) return "object_missing";
  if (object.type !== REMOTE_BROWSER_OBJECT_TYPE) return "mismatch";
  const state = object.state as RemoteBrowserObjectState;
  if (!state || state.executorSessionId !== input.executorSessionId) return "mismatch";
  // Instances are object revisions and never repeat; a different current one has replaced this one for good.
  if (state.executorInstanceId !== input.executorInstanceId) return state.executorInstanceId ? "superseded" : "mismatch";
  if (state.status === "stopped") return "stopped";
  if (state.status === "failed") return "failed";
  if (room.mediaObjects.surfaces[object.surfaceId]?.activeObjectId !== object.objectId) return "inactive";
  if (input.mediaParticipantId !== undefined && state.mediaParticipantId !== input.mediaParticipantId) return "mismatch";
  if (input.frameStreamId !== undefined && remoteBrowserFrameStreamId(state) !== input.frameStreamId) return "mismatch";
  return "authorized";
}

export function verifyRemoteBrowserBinding(server: RoomStateServer, input: Parameters<typeof classifyRemoteBrowserBinding>[1]): boolean {
  return classifyRemoteBrowserBinding(server, input) === "authorized";
}

async function readBrowserRoomPolicy(roomId: string, env: NodeJS.ProcessEnv): Promise<RemoteBrowserRoomPolicy | null> {
  const token = getInternalServiceToken(env);
  const response = await fetch(new URL(REMOTE_BROWSER_ROOM_POLICY_PATH, env.API_INTERNAL_URL?.trim() || "http://127.0.0.1:4000"), {
    method: "POST",
    headers: { "content-type": "application/json", ...(token ? { "x-vrata-internal-token": token } : {}) },
    body: JSON.stringify({ roomId }),
    redirect: "error",
    signal: AbortSignal.timeout(2000)
  });
  if (response.status === 403) return null;
  if (!response.ok) throw new Error("remote_browser_policy_unavailable");
  const decision = await response.json() as Partial<RemoteBrowserRoomPolicy> | null;
  if (decision?.roomId === roomId) {
    if (decision.mode === "allowlist") return { mode: "allowlist", roomId };
    if (decision.mode === "public-https" && typeof decision.tenantId === "string" && decision.tenantId
      && typeof decision.policyRevision === "string" && decision.policyRevision && isRemoteBrowserLeaseDuration(decision.validForMs)) {
      return { mode: "public-https", roomId, tenantId: decision.tenantId, policyRevision: decision.policyRevision, validForMs: decision.validForMs };
    }
  }
  throw new Error("remote_browser_policy_unavailable");
}

function currentBrowserOpen(server: RoomStateServer, input: Pick<RemoteBrowserPublicHttpsBinding, "roomId" | "surfaceId" | "objectId" | "sessionId" | "executorInstanceId">) {
  const room = server.rooms.get(input.roomId);
  const object = getRemoteBrowserObject(server, input.roomId, input.objectId);
  if (!room || room.mediaPolicy?.modes.remoteBrowser === false || object?.surfaceId !== input.surfaceId
    || !verifyRemoteBrowserBinding(server, { ...input, executorSessionId: input.sessionId })) return null;
  return { room, object };
}

async function authorizePublicHttps(
  server: RoomStateServer, binding: RemoteBrowserPublicHttpsBinding, purpose: "start" | "renew", env: NodeJS.ProcessEnv
) {
  const claimable = () => {
    const open = server.publicHttpsOpens.get(binding.objectId);
    if (!open || !sameRemoteBrowserPublicHttpsBinding(open.binding, binding) || open.phase !== (purpose === "renew" ? "claimed" : "pending")
      || !isRemoteBrowserFeatureEnabled(env)) return null;
    const current = currentBrowserOpen(server, binding);
    if (!current || (purpose === "start" && !open.url)) return null;
    if (purpose === "start" && !open.authorizeStart && !hasRoomPermission(
      current.room.participants.find(item => item.participantId === open.participantId)?.permissions ?? [], "remote-browser.open-url"
    )) return null;
    return { open, url: open.url };
  };
  if (!claimable()) return null;
  const policy = await readBrowserRoomPolicy(binding.roomId, env);
  const authorize = purpose === "start" ? claimable()?.open.authorizeStart : undefined;
  const authorized = !authorize || await authorize();
  const current = claimable();
  if (!current) return null;
  if (!authorized || policy?.mode !== "public-https" || policy.tenantId !== binding.tenantId || policy.policyRevision !== binding.policyRevision) {
    current.open.phase = "revoked";
    delete current.open.url;
    delete current.open.authorizeStart;
    return null;
  }
  current.open.phase = "claimed";
  delete current.open.url;
  delete current.open.authorizeStart;
  return { binding: current.open.binding, validForMs: policy.validForMs, ...(purpose === "start" ? { url: current.url } : {}) };
}

function forwardRemoteBrowserPatch(
  server: RoomStateServer, roomId: string, participantId: string, objectId: string | null | undefined, patch: unknown, env: NodeJS.ProcessEnv,
  authorizeStart?: () => Promise<boolean>
): void {
  const baseUrl = getRemoteBrowserInternalUrl();
  if (!baseUrl || !patch || typeof patch !== "object") {
    return;
  }
  const object = getRemoteBrowserObject(server, roomId, objectId);
  const state = object?.state;
  if (!object || !state?.executorSessionId || !state.executorInstanceId || !state.mediaParticipantId) {
    return;
  }
  const remotePatch = patch as RemoteBrowserPatch;
  const binding = {
    sessionId: state.executorSessionId, executorInstanceId: state.executorInstanceId,
    roomId, surfaceId: object.surfaceId, objectId: object.objectId
  };
  const start = async () => {
    if (remotePatch.type !== "open-url") return null;
    // A new object revision supersedes the previous instance even if its start has not reached the executor.
    const stopped = stopPublicHttpsOpen(server, object.objectId, baseUrl);
    const policy = await readBrowserRoomPolicy(roomId, env);
    if (stopped) await stopped;
    if (authorizeStart && !await authorizeStart()) throw new Error("remote_browser_not_authorized");
    const current = currentBrowserOpen(server, binding);
    if (!current) return null;
    if (!isRemoteBrowserFeatureEnabled(env) || !authorizeStart && !hasRoomPermission(
      current.room.participants.find(item => item.participantId === participantId)?.permissions ?? [], "remote-browser.open-url"
    )) throw new Error("remote_browser_not_authorized");
    if (!policy) throw new Error("remote_browser_not_authorized");
    const headers = getRemoteBrowserFetchHeaders();
    if (policy.mode === "public-https") {
      const expanded = { ...binding, tenantId: policy.tenantId, policyRevision: policy.policyRevision };
      server.publicHttpsOpens.set(object.objectId, { binding: expanded, participantId, phase: "pending", url: remotePatch.url, authorizeStart });
      return fetch(`${baseUrl}${REMOTE_BROWSER_PUBLIC_HTTPS_SESSION_PATH}`, {
        method: "POST", headers, redirect: "error", signal: AbortSignal.timeout(5000), body: JSON.stringify(expanded)
      });
    }
    return fetch(`${baseUrl}/api/sessions`, {
      method: "POST", headers, redirect: "error",
      body: JSON.stringify({ ...binding, frameStreamId: remoteBrowserFrameStreamId(state), mediaParticipantId: state.mediaParticipantId, url: remotePatch.url })
    });
  };
  const publicOpen = server.publicHttpsOpens.get(object.objectId);
  const request = remotePatch.type === "open-url" ? start()
    : (remotePatch.type === "pointer" || remotePatch.type === "scroll" || remotePatch.type === "keyboard")
      ? (publicOpen?.binding.executorInstanceId === binding.executorInstanceId
        ? fetch(`${baseUrl}${REMOTE_BROWSER_PUBLIC_HTTPS_SESSION_PATH}/input`, {
          method: "POST", headers: getRemoteBrowserFetchHeaders(), redirect: "error", signal: AbortSignal.timeout(2000),
          body: JSON.stringify({ binding: publicOpen.binding, patch: remotePatch })
        })
        : fetch(`${baseUrl}/api/sessions/${encodeURIComponent(state.executorSessionId)}/input`, {
        method: "POST",
        headers: getRemoteBrowserFetchHeaders(),
        body: JSON.stringify(remotePatch)
      }))
      : null;
  if (!request) {
    return;
  }
  const markUnavailable = () => {
    if (remotePatch.type === "open-url" && currentBrowserOpen(server, binding)?.object.state.status === "loading") {
      void runRemoteBrowserExecutorPatch(server, { ...binding, executorSessionId: binding.sessionId,
        patch: { type: "mark-failed", errorCode: "executor_unavailable", inputEventId: `${binding.executorInstanceId}:forward-failed` } },
      () => currentBrowserOpen(server, binding)?.object.state.status === "loading").catch(() => undefined);
    }
  };
  request.then((response) => {
    if (!response || response.ok) return;
    markUnavailable();
    logEvent({
      service: "room-state",
      env: process.env.NODE_ENV ?? "development",
      errorCode: "remote_browser_forward_rejected",
      roomId,
      objectId,
      patchType: remotePatch.type,
      status: response.status,
      timestamp: new Date().toISOString()
    });
  }).catch(() => {
    markUnavailable();
    logEvent({
      service: "room-state",
      env: process.env.NODE_ENV ?? "development",
      errorCode: "remote_browser_forward_failed",
      roomId,
      objectId,
      timestamp: new Date().toISOString()
    });
  });
}

function stopPublicHttpsOpen(server: RoomStateServer, objectId: string, baseUrl: string): Promise<unknown> | undefined {
  const open = server.publicHttpsOpens.get(objectId);
  if (!open) return undefined;
  server.publicHttpsOpens.delete(objectId);
  return fetch(`${baseUrl}${REMOTE_BROWSER_PUBLIC_HTTPS_SESSION_PATH}`, {
    method: "DELETE", headers: getRemoteBrowserFetchHeaders(), redirect: "error",
    signal: AbortSignal.timeout(2000), body: JSON.stringify(open.binding)
  }).catch(() => undefined); // The executor's lease independently expires if this notification is lost.
}

function stopRemoteBrowserSession(server: RoomStateServer, object: MediaObjectInstance<RemoteBrowserObjectState>): void {
  const baseUrl = getRemoteBrowserInternalUrl();
  const sessionId = object.state.executorSessionId;
  if (!baseUrl || !sessionId || stopPublicHttpsOpen(server, object.objectId, baseUrl)) {
    return;
  }
  fetch(`${baseUrl}/api/sessions/${encodeURIComponent(sessionId)}`, { method: "DELETE", headers: getRemoteBrowserFetchHeaders() }).catch(() => {
    logEvent({
      service: "room-state",
      env: process.env.NODE_ENV ?? "development",
      errorCode: "remote_browser_stop_failed",
      sessionId,
      timestamp: new Date().toISOString()
    });
  });
}

export function startRoomStateService(port = Number.parseInt(process.env.ROOM_STATE_PORT ?? "2567", 10), dependencies: { readIdentityPolicy?: ReadIdentityProtocolPolicy } = {}) {
  getStateTokenSecret();
  const configuredApiUrl = process.env.API_INTERNAL_URL?.trim();
  const internalToken = getInternalServiceToken();
  if (!dependencies.readIdentityPolicy && process.env.NODE_ENV === "production"
    && (!configuredApiUrl || !internalToken)) throw new Error("identity_authority_configuration_required");
  const apiBaseUrl = configuredApiUrl || `http://127.0.0.1:${process.env.API_PORT?.trim() || "4000"}`;
  const readIdentityPolicy = dependencies.readIdentityPolicy ?? createIdentityProtocolReader({
    baseUrl: apiBaseUrl, internalToken
  });
  const verifyV2Session = createRoomSessionV2Verifier({
    baseUrl: apiBaseUrl, internalToken, readPolicy: readIdentityPolicy
  });
  const authority = createRoomStateServer();
  // With no explicit endpoint or service token, keep standalone development mutations local.
  const surfaceGuard = createDocumentSurfaceGuard({ baseUrl: internalToken ? apiBaseUrl : configuredApiUrl, token: internalToken,
    onReplaced: () => {
      for (const roomClients of authority.clients.values()) {
        for (const socket of roomClients) socket.close(1012, "room_state_replaced");
      }
    }
  });
  authority.surfaceGuard = surfaceGuard;
  void surfaceGuard.warmUp().catch(() => undefined); // API may start after room-state; the next use retries registration.
  const guardedMutation = <T>(roomId: string, project: (room: RoomState | undefined) => RoomState | undefined, commit: () => T,
    options?: Parameters<typeof surfaceGuard.mutate>[4]) =>
    surfaceGuard.mutate(roomId, () => authority.rooms.get(roomId), project, commit, options);
  const roomOrDefault = (room: RoomState | undefined, roomId: string) => room ?? createRoomState(roomId);
  const httpServer = createServer((request, response) => {
    void (async () => {
      const id = requestId(request);
      response.setHeader("x-request-id", id);
      metrics.requestsTotal += 1;
      const url = new URL(request.url ?? "/", `http://${request.headers.host ?? `localhost:${port}`}`);
      if (request.method === "GET" && url.pathname === "/health/live") {
        json(response, 200, {
          status: "live",
          service: "room-state",
          env: process.env.NODE_ENV ?? "development",
          port,
          timestamp: new Date().toISOString()
        });
        return;
      }
      if (request.method === "GET" && url.pathname === "/health/ready") {
        json(response, 200, {
          status: "ready",
          service: "room-state",
          env: process.env.NODE_ENV ?? "development",
          port,
          timestamp: new Date().toISOString(),
          dependencies: {
            websocketServer: true
          }
        });
        return;
      }

      if (request.method === "GET" && url.pathname === "/health") {
        json(response, 200, {
          status: "ok",
          service: "room-state",
          env: process.env.NODE_ENV ?? "development",
          port,
          timestamp: new Date().toISOString(),
          dependencies: {
            websocketServer: true
          },
          featureFlags: {
            realtimeEnabled: process.env.FEATURE_ROOM_STATE_REALTIME !== "false",
            remoteBrowserEnabled: isRemoteBrowserFeatureEnabled(),
            remoteBrowserExperimental: true
          }
        });
        return;
      }
      if (request.method === "GET" && url.pathname === "/metrics") {
        text(response, 200, roomStateMetricsText(authority));
        return;
      }
      if (request.method === "GET" && url.pathname === surfaceGuardInternalPath) {
        if (!isAuthorizedInternalRequest(request)) return json(response, 403, { error: "forbidden" });
        const roomId = url.searchParams.get("roomId");
        const surfaceId = url.searchParams.get("surfaceId");
        if (!roomId || !surfaceId) return json(response, 400, { error: "invalid_surface_guard" });
        const snapshot = await surfaceGuard.snapshot(roomId, surfaceId, () => authority.rooms.get(roomId)).catch(() => null);
        return snapshot ? json(response, 200, snapshot) : json(response, 503, { error: "surface_guard_unavailable" });
      }
      const documentMediaCleanupMatch = url.pathname.match(/^\/api\/internal\/rooms\/([^/]+)\/documents\/([^/]+)\/(media-objects|presentation)$/);
      if (request.method === "DELETE" && documentMediaCleanupMatch) {
        if (!isAuthorizedInternalRequest(request)) {
          json(response, 403, { error: "forbidden" });
          return;
        }
        const payload = await parseBody<DocumentMediaCleanupRequest>(request);
        const roomId = decodeURIComponent(documentMediaCleanupMatch[1] ?? payload?.roomId ?? "");
        const documentId = decodeURIComponent(documentMediaCleanupMatch[2] ?? payload?.documentId ?? "");
        if (!roomId || !documentId) {
          json(response, 400, { error: "invalid_document_media_cleanup" });
          return;
        }
        const removedCount = await guardedMutation(roomId, room => room && removeDocumentMediaObjects(room, documentId).room,
          () => applyDocumentMediaObjectsCleanup(authority, roomId, documentId));
        json(response, 200, { removedCount });
        return;
      }
      const remoteBrowserSessionMatch = url.pathname.match(/^\/api\/internal\/remote-browser\/sessions\/([^/]+)$/);
      if (request.method === "POST" && url.pathname === REMOTE_BROWSER_PUBLIC_HTTPS_AUTHORITY_PATH) {
        if (!isAuthorizedRemoteBrowserRequest(request)) return json(response, 403, { error: "forbidden" });
        const payload = await parseBody<{ binding?: unknown; purpose?: unknown }>(request).catch(() => null);
        if (!isRemoteBrowserPublicHttpsBinding(payload?.binding) || (payload?.purpose !== "start" && payload?.purpose !== "renew")) {
          return json(response, 400, { error: "invalid_remote_browser_binding" });
        }
        response.setHeader("cache-control", "no-store");
        try {
          const grant = await authorizePublicHttps(authority, payload.binding, payload.purpose, process.env);
          return grant ? json(response, 200, grant) : json(response, 403, { error: "remote_browser_not_authorized" });
        } catch {
          return json(response, 503, { error: "remote_browser_policy_unavailable" });
        }
      }
      if (request.method === "POST" && url.pathname === "/api/internal/remote-browser/bindings/verify") {
        if (!isAuthorizedInternalRequest(request)) {
          json(response, 403, { error: "forbidden" });
          return;
        }
        const payload = await parseBody<RemoteBrowserBindingRequest & { publicHttpsBinding?: unknown }>(request);
        if (!payload?.roomId || !payload.objectId || !payload.executorSessionId || !payload.executorInstanceId) {
          json(response, 400, { error: "invalid_remote_browser_binding" });
          return;
        }
        if (payload.publicHttpsBinding !== undefined) {
          const binding = payload.publicHttpsBinding;
          const authorized = isRemoteBrowserPublicHttpsBinding(binding)
            && binding.roomId === payload.roomId && binding.objectId === payload.objectId
            && binding.sessionId === payload.executorSessionId && binding.executorInstanceId === payload.executorInstanceId
            && binding.executorInstanceId === payload.mediaParticipantId
            && await authorizePublicHttps(authority, binding, "renew", process.env).catch(() => null);
          return json(response, authorized ? 200 : 409, { publicHttpsAuthorized: Boolean(authorized) });
        }
        if (authority.publicHttpsOpens.get(payload.objectId)?.binding.executorInstanceId === payload.executorInstanceId) {
          return json(response, 409, { authorized: false, reason: "mismatch" });
        }
        const reason = classifyRemoteBrowserBinding(authority, {
          roomId: payload.roomId,
          objectId: payload.objectId,
          executorSessionId: payload.executorSessionId,
          executorInstanceId: payload.executorInstanceId,
          mediaParticipantId: payload.mediaParticipantId,
          frameStreamId: payload.frameStreamId
        });
        json(response, reason === "authorized" ? 200 : 409, { authorized: reason === "authorized", reason });
        return;
      }
      if (request.method === "POST" && remoteBrowserSessionMatch) {
        if (!isAuthorizedRemoteBrowserRequest(request)) {
          json(response, 403, { error: "forbidden" });
          return;
        }
        const payload = await parseBody<RemoteBrowserExecutorPatchRequest>(request);
        const input = {
          roomId: payload?.roomId,
          surfaceId: payload?.surfaceId,
          objectId: payload?.objectId,
          commandId: payload?.commandId,
          executorSessionId: decodeURIComponent(remoteBrowserSessionMatch[1] ?? ""),
          executorInstanceId: payload?.executorInstanceId,
          patch: payload?.patch
        };
        const result = (await runRemoteBrowserExecutorPatch(authority, input))!;
        json(response, result.accepted ? 200 : 409, { result });
        return;
      }
      json(response, 404, { error: "not_found" });
    })().catch((error: unknown) => {
      metrics.requestFailuresTotal += 1;
      const path = request.url ?? "";
      const browserRequest = path.startsWith("/api/internal/remote-browser/");
      const details = browserRequest ? {} : { message: error instanceof Error ? error.message : "unknown" };
      logEvent({
        service: "room-state",
        event: "request_failed",
        env: process.env.NODE_ENV ?? "development",
        requestId: requestId(request),
        errorCode: "room_state_error",
        ...(browserRequest ? {} : { path, ...details }),
        method: request.method ?? "GET",
        timestamp: new Date().toISOString()
      });
      json(response, 500, { error: "room_state_error", ...details });
    });
  });
  const wss = new WebSocketServer({ server: httpServer });

  wss.on("connection", (socket, request) => {
    const url = new URL(request.url ?? "/", `http://${request.headers.host ?? `localhost:${port}`}`);
    const roomId = url.searchParams.get("roomId") ?? "demo-room";
    const participantId = url.searchParams.get("participantId") ?? randomUUID();
    const token = url.searchParams.get("accessToken");
    const v2 = Boolean(token?.startsWith("rs2."));
    const access = v2 ? null : resolveConnectionAccess(url, roomId, participantId);
    if (!v2 && !access) {
      if (isRotatedDevelopmentSession(token, getStateTokenSecret())) socket.close(IDENTITY_UPGRADE_CLOSE_CODE, "identity_upgrade_required");
      else socket.close(1008, "invalid_session_token");
      return;
    }

    const alive = () => socket.readyState === socket.OPEN && authority.socketParticipants.has(socket);
    const surfaceEffectAuthority = () => lastVerified ? {
      tenantId: lastVerified.tenantId, identityId: lastVerified.identityId,
      authEpoch: lastVerified.authEpoch, expiresAtSeconds: lastVerified.expiresAtSeconds
    } : { legacyRole: access?.role ?? "guest" as const };
    const assignmentAdmissionEffect = (verified: VerifiedRoomSessionV2 | null): DelegatedSurfaceEffect | undefined => {
      if (!verified?.roomAdministratorAdmission || !verified.roomAdministratorAssignmentId) return undefined;
      const { tenantId, identityId, authEpoch, expiresAtSeconds, roomAdministratorAssignmentId } = verified;
      return { actorId: participantId, permission: "room.join",
        authority: { tenantId, identityId, authEpoch, expiresAtSeconds, roomAdministratorAssignmentId } };
    };
    const applyAdmissionMutation = (apply: () => void) => {
      const admission = assignmentAdmissionEffect(lastVerified);
      if (admission) return guardedMutation(roomId, room => room, apply, { alive, delegatedEffect: () => admission });
      apply();
    };
    const dispatch = async (raw: RawData, receivedAssignmentId?: string) => {
      try {
        const payload = JSON.parse(String(raw)) as {
          type?: string;
          participant?: Partial<PresenceState>;
          reliableState?: unknown;
          poseFrame?: unknown;
          seatId?: unknown;
          commandId?: unknown;
          surfaceId?: unknown;
          objectType?: unknown;
          objectId?: unknown;
          expectedRevision?: unknown;
          patch?: unknown;
          enabled?: unknown;
          probeOnly?: unknown;
          effectId?: unknown;
          versionId?: unknown;
        };
        if (payload.type === "participant_update") {
          const participant = payload.participant;
          if (participant) await applyAdmissionMutation(() => applyParticipantUpdate(authority, roomId, { ...participant, participantId }));
          return;
        }
        if (payload.type === "avatar_reliable_state") {
          await applyAdmissionMutation(() => applyAvatarReliableState(authority, roomId, participantId, payload.reliableState));
          return;
        }
        if (payload.type === "avatar_pose_preview") {
          relayAvatarPoseFrame(authority, roomId, participantId, payload.poseFrame);
          return;
        }
        if (payload.type === "seat_claim" || payload.type === "seat_release") {
          await applyAdmissionMutation(() => { handleSeatCommand(authority, roomId, participantId, payload, message => sendToSocket(socket, message)); });
          return;
        }
        const verified = lastVerified;
        // A session admitted solely by an assignment is itself bound to that
        // generation, including messages queued during initial admission.
        const assignmentId = receivedAssignmentId ?? (verified?.roomAdministratorAdmission ? verified.roomAdministratorAssignmentId : undefined);
        const pin = assignmentId && verified?.roomAdministratorAssignmentId === assignmentId
          ? { tenantId: verified.tenantId, identityId: verified.identityId, authEpoch: verified.authEpoch,
              expiresAtSeconds: verified.expiresAtSeconds, roomAdministratorAssignmentId: assignmentId }
          : undefined;
        if (payload.type === "scene_effect_set") {
          if (!verified?.sceneEffectVersionId) return;
          let delegated: DelegatedSurfaceEffect | undefined;
          const reduce = (room: RoomState | undefined, roomAdministrator: boolean) => {
            const liveAccess = authority.socketParticipants.get(socket)?.access;
            if (!room || !liveAccess || verified.expiresAtSeconds <= Date.now() / 1000) return room;
            const access = { role: liveAccess.role, sceneEffectVersionId: verified.sceneEffectVersionId,
              guestSceneSwitchAccess: verified.guestSceneSwitchAccess, roomAdministrator };
            const after = setSceneEffectSwitch(room.sceneEffectSwitches, access, payload);
            return after === room.sceneEffectSwitches ? room : { ...room, sceneEffectSwitches: after };
          };
          await guardedMutation(roomId, room => {
            const independent = reduce(room, false);
            if (verified.roomAdministratorAdmission && independent !== room && pin) {
              delegated = { actorId: participantId, permission: "room.join", authority: pin };
              return independent;
            }
            if (!pin || independent !== room) return independent;
            const next = reduce(room, true);
            if (next !== room) delegated = { actorId: participantId, permission: "room.join", authority: pin };
            return next;
          }, () => {
            const room = authority.rooms.get(roomId);
            const next = reduce(room, !!delegated);
            if (!next || next === room) return;
            authority.rooms.set(roomId, next);
            broadcastRoom(authority, roomId);
          }, { alive, delegatedEffect: pin ? () => delegated : undefined }).catch(error => {
            if (!(error instanceof SurfaceAdministratorDenied)) throw error;
          });
          return;
        }
        let delegated: DelegatedSurfaceEffect | undefined;
        let commandPermissions: RoomPermission[] | undefined;
        const project = (room: RoomState, reduce: (permissions?: RoomPermission[]) => MediaObjectMutationResult) => {
          const independent = reduce();
          if (pin && verified?.roomAdministratorAdmission && independent.result.accepted
            && hasRoomPermission(roomAdministratorResourcePermissions, independent.result.permission)) {
            // Even a baseline permission needs the admission pin when the
            // participant has no independent way to stay in this room.
            delegated = { actorId: participantId, permission: independent.result.permission, authority: pin };
          }
          if (!pin || independent.result.blockedReason !== "missing-permission"
            || !hasRoomPermission(roomAdministratorResourcePermissions, independent.result.permission)) return independent;
          const base = room.participants.find(participant => participant.participantId === participantId)?.permissions ?? [];
          const permissions = [...new Set([...base, ...roomAdministratorResourcePermissions])];
          const elevated = reduce(permissions);
          if (elevated.result.accepted) {
            delegated = { actorId: participantId, permission: elevated.result.permission, authority: pin };
            commandPermissions = permissions;
          }
          return elevated;
        };
        const delegatedEffect = pin ? () => delegated : undefined;
        const authorizeBrowserStart = () => {
          const effect = delegated;
          if (!effect || effect.permission !== "remote-browser.open-url") return undefined;
          return async () => {
            try { await surfaceGuard.authorizeAdministrator(roomId, effect); return true; }
            catch { return false; }
          };
        };
        const administratorDenial = (error: unknown, preview?: MediaObjectCommandResultPayload): MediaObjectCommandResultPayload => {
          if (!(error instanceof SurfaceAdministratorDenied) || !preview) throw error;
          return { ...preview, accepted: false, blockedReason: "missing-permission" };
        };
        if (payload.type === "surface_create_object") {
          const input = {
            commandId: (typeof payload.commandId === "string" && payload.commandId.trim()) || randomUUID(),
            surfaceId: typeof payload.surfaceId === "string" ? payload.surfaceId : undefined,
            objectType: typeof payload.objectType === "string" ? payload.objectType : undefined,
            objectId: randomUUID()
          };
          if (payload.probeOnly !== false) {
            const result = applyPrivilegedRoomCommand(authority, roomId, participantId, "surface.create-object");
            if (!result.accepted && pin) {
              await surfaceGuard.authorizeAdministrator(roomId, { actorId: participantId, permission: result.permission, authority: pin })
                .then(() => { result.accepted = true; }, error => { if (!(error instanceof SurfaceAdministratorDenied)) throw error; });
            }
            sendToSocket(socket, { type: result.accepted ? "surface_command_result" : "access_denied", result });
            return;
          }
          let preview: MediaObjectCommandResultPayload | undefined;
          const result = await guardedMutation(roomId, previous => {
            const room = roomOrDefault(previous, roomId);
            const projected = project(room, permissions => projectMediaCreate(room, participantId, input, process.env, permissions));
            preview = projected.result;
            return projected.room;
          }, () => applyMediaObjectCreateCommand(authority, roomId, participantId, input, process.env, commandPermissions),
          { alive, delegatedEffect, command: { kind: "create", actorId: participantId, commandId: input.commandId } })
            .catch(error => administratorDenial(error, preview));
          if (!result) return;
          sendToSocket(socket, {
            type: result.accepted ? "surface_command_result" : "access_denied",
            result
          });
          return;
        }
        if (payload.type === "surface_stop_object") {
          const input = {
            commandId: (typeof payload.commandId === "string" && payload.commandId.trim()) || randomUUID(),
            surfaceId: (typeof payload.surfaceId === "string" && payload.surfaceId.trim()) || "debug-main",
            objectId: (typeof payload.objectId === "string" && payload.objectId.trim()) || "",
            expectedRevision: payload.expectedRevision
          };
          const cleanup = guardedStopBinding(input.commandId);
          let preview: MediaObjectCommandResultPayload | undefined;
          const result = await guardedMutation(roomId, previous => {
            const room = roomOrDefault(previous, roomId);
            const projected = project(room, permissions => stopMediaObject(room, participantId, input, permissions));
            preview = projected.result;
            if (cleanup === null || (cleanup && !Number.isSafeInteger(input.expectedRevision))) throw new SurfaceSelectionChanged();
            return projected.room;
          },
            () => applyMediaObjectStopCommand(authority, roomId, participantId, input, commandPermissions),
            { alive, delegatedEffect, command: { kind: "stop", actorId: participantId, commandId: input.commandId },
              guardedCleanup: cleanup ? { surfaceId: input.surfaceId, binding: cleanup, authority: surfaceEffectAuthority() } : undefined }
          ).catch(error => {
            if (!(error instanceof SurfaceSelectionChanged) || !preview) return administratorDenial(error, preview);
            return { ...preview, accepted: false, blockedReason: "revision-mismatch" as const };
          });
          if (!result) return;
          sendToSocket(socket, {
            type: result.accepted ? "surface_command_result" : "access_denied",
            result
          });
          return;
        }
        if (payload.type === "surface_patch_object_state") {
          const input = {
            commandId: typeof payload.commandId === "string" ? payload.commandId : undefined,
            surfaceId: typeof payload.surfaceId === "string" ? payload.surfaceId : undefined,
            objectId: typeof payload.objectId === "string" ? payload.objectId : undefined,
            expectedRevision: typeof payload.expectedRevision === "number" ? payload.expectedRevision : undefined,
            patch: payload.patch,
            guestWhiteboardDraw: lastVerified?.guestWhiteboardDraw === true
          };
          const patchType = (input.patch as { type?: unknown } | null)?.type;
          const selectsDocument = patchType === "select-document" || patchType === "select-image" || patchType === "select-video";
          const changesContent = selectsDocument || patchType === "clear" || patchType === "create-note"
            || patchType === "update-note" || patchType === "delete-note" || patchType === "seek";
          const changedSurface = changesContent ? input.surfaceId?.trim() || "debug-main" : undefined;
          const assignment = selectsDocument ? guardedSelectAssignment(input.commandId) : undefined;
          if (assignment === null) {
            const preview = projectMediaPatch(ensureRoom(authority, roomId), participantId, input, process.env).result;
            sendToSocket(socket, { type: "access_denied", result: { ...preview, accepted: false, blockedReason: "invalid-patch",
              revision: input.expectedRevision ?? null } });
            return;
          }
          let preview: MediaObjectCommandResultPayload | undefined;
          const result = await guardedMutation(roomId, previous => {
            const room = roomOrDefault(previous, roomId);
            const projected = project(room, permissions => projectMediaPatch(room, participantId, input, process.env, permissions));
            preview = projected.result;
            return projected.room;
          }, () => applyMediaObjectPatchCommand(authority, roomId, participantId, input, process.env, commandPermissions, authorizeBrowserStart()),
          { alive, delegatedEffect, changedSurface, guardedSelection: assignment ? { actorId: participantId, assignment, authority: surfaceEffectAuthority() } : undefined }).catch(error => {
            if (!(error instanceof SurfaceSelectionChanged) || !preview) return administratorDenial(error, preview);
            return { ...preview, accepted: false, blockedReason: "revision-mismatch", revision: input.expectedRevision ?? null };
          });
          if (!result) return;
          sendToSocket(socket, {
            type: result.accepted ? "surface_command_result" : "access_denied",
            result
          });
          return;
        }
        if (payload.type === "surface_set_media_audio") {
          const result = applySurfaceMediaAudioCommand(authority, roomId, participantId, {
            commandId: typeof payload.commandId === "string" ? payload.commandId : undefined,
            surfaceId: typeof payload.surfaceId === "string" ? payload.surfaceId : undefined,
            enabled: typeof payload.enabled === "boolean" ? payload.enabled : undefined
          });
          sendToSocket(socket, {
            type: result.accepted ? "surface_command_result" : "access_denied",
            result
          });
          return;
        }
      } catch (error) {
        if (error instanceof SurfaceAdministratorDenied) {
          socket.close(1008, "invalid_session_token");
          return;
        }
        if (error instanceof SurfaceHandlerReplaced) {
          socket.close(1012, "room_state_replaced");
          return;
        }
        if (error instanceof SurfaceGuardUnavailable) {
          socket.close(1013, "surface_guard_unavailable");
          return;
        }
        logEvent({
          service: "room-state",
          env: process.env.NODE_ENV ?? "development",
          errorCode: "avatar_payload_rejected",
          roomId,
          participantId,
          message: error instanceof Error ? error.message : "unknown_avatar_payload_error",
          timestamp: new Date().toISOString()
        });
      }
    };
    const onDenied = (event: { code: number; reason: string; queuedMessages: number; queuedBytes: number; errorKind?: string }) =>
      logEvent({ service: "room-state", event: "identity_boundary_denied", roomId, participantId, ...event });
    const admit = async (admittedAccess: ParticipantAccessState) => {
      const admission = assignmentAdmissionEffect(lastVerified);
      try {
        await guardedMutation(roomId, previous => {
          const room = participantTemplateRoom(roomOrDefault(previous, roomId), roomId, admittedAccess);
          const latest = authority.participantAuthorities.get(roomId)?.get(participantId);
          return joinRoom(room, participantId, latest ? { ...admittedAccess, role: latest.role, permissions: [...latest.permissions],
            canKeepScreenShare: !!latest.roomAdministratorAssignmentId } : admittedAccess);
        }, () => connectParticipant(authority, roomId, participantId, socket, admittedAccess),
        { alive: () => socket.readyState === socket.OPEN, deferEmptySurfaceMarks: !!admission,
          delegatedEffect: admission ? () => admission : undefined });
      } catch (error) {
        if (error instanceof SurfaceAdministratorDenied) throw new SocketAuthorityError(1008, "invalid_session_token");
        if (error instanceof SurfaceHandlerReplaced) throw new SocketAuthorityError(1012, "room_state_replaced");
        if (error instanceof SurfaceGuardUnavailable) throw new SocketAuthorityError(1013, "surface_guard_unavailable");
        throw error;
      }
    };
    let verifiedAccess: ParticipantAccessState | null = null;
    let lastVerified: VerifiedRoomSessionV2 | null = null;
    let advertisedSwitchAccess: VerifiedRoomSessionV2["guestSceneSwitchAccess"];
    if (v2) {
      authority.v2Connections.set(socket, { roomId, participantId });
      guardLegacySocket({ socket, roomId, onDenied, dispatch, captureAssignment: () => lastVerified?.roomAdministratorAssignmentId,
        // Reuse the bounded ordered socket bridge; v2 authorization is checked
        // against the real floor AND fresh API authority before every effect.
        readPolicy: async () => {
          const current = latestVerifiedRoomSession(lastVerified, await verifyV2Session(roomId, participantId, token!,
            !authority.socketParticipants.has(socket)));
          if (socket.readyState !== socket.OPEN) throw new SocketAuthorityError(1008, "invalid_session_token");
          lastVerified = current;
          const accessUpdate = { ...current,
            sceneMediaSurfaces: current.sceneMediaSurfaces ?? verifiedAccess?.sceneMediaSurfaces,
            roomTemplate: current.roomTemplate ?? verifiedAccess?.roomTemplate };
          try {
            verifiedAccess = await guardedMutation(roomId, previous => {
              if (!previous) return previous; // Admission owns the first observable configuration.
              const room = applyRoomMediaPolicy(previous, current.mediaPolicy);
              const latest = latestVerifiedParticipantAuthority(authority.participantAuthorities.get(roomId)?.get(participantId), current);
              const member = room.participants.find(participant => participant.participantId === participantId);
              return member ? joinRoom(room, participantId, { role: latest.role, permissions: [...latest.permissions],
                canKeepScreenShare: !!latest.roomAdministratorAssignmentId }) : room;
            }, () => applyVerifiedParticipantAccess(authority, accessUpdate), { alive: () => socket.readyState === socket.OPEN }) ?? null;
          } catch (error) {
            if (error instanceof SurfaceHandlerReplaced) throw new SocketAuthorityError(1012, "room_state_replaced");
            throw error;
          }
          const switchAccess = verifiedAccess?.role === "guest" ? current.guestSceneSwitchAccess : undefined;
          if (switchAccess?.versionId !== advertisedSwitchAccess?.versionId || switchAccess?.effectId !== advertisedSwitchAccess?.effectId) {
            sendToSocket(socket, { type: "guest_scene_switch_access", access: switchAccess ?? null });
            advertisedSwitchAccess = switchAccess;
          }
          return { minimumProtocolVersion: 1, roomRequiresV2: false };
        },
        admit: async () => {
          if (!verifiedAccess) throw new Error("identity_authority_unavailable");
          await admit(verifiedAccess);
        }
      });
    } else guardLegacySocket({ socket, roomId, readPolicy: readIdentityPolicy, onDenied,
      admit: () => admit(access!), dispatch });

    socket.on("close", () => {
      metrics.socketDisconnectsTotal += 1;
      releaseVerifiedParticipantSocket(authority, socket);
      if (authority.socketParticipants.has(socket)) disconnectParticipant(authority, roomId, participantId, socket);
    });

    socket.on("error", (error) => {
      logEvent({
        service: "room-state",
        env: process.env.NODE_ENV ?? "development",
        errorCode: "socket_error",
        roomId,
        participantId,
        message: error.message,
        timestamp: new Date().toISOString()
      });
    });
  });

  return httpServer.listen(port, () => {
    logEvent({ service: "room-state", event: "listening", env: process.env.NODE_ENV ?? "development", port, timestamp: new Date().toISOString() });
  });
}

if (process.env.NODE_ENV !== "test" && process.env.VRATA_DISABLE_AUTOSTART !== "1" && process.env.NOAH_DISABLE_AUTOSTART !== "1" && !process.execArgv.includes("--test")) {
  startRoomStateService();
}
