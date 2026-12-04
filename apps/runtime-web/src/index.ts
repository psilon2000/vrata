import { createRoomAccessDebugState, type RoomAccessDebugState, type RoomPermission, type RoomRole, type RoomTemplateSettings, type RoomTemplateSnapshotV1, type RoomTemplateSurface, type SceneBundleIntegrity } from "@vrata/shared-types";
import { DocumentActionError, DocumentUploadError } from "./document-feedback.js";
import { isRoomAdministratorAssignmentId, parseDocumentUploadPolicy, type DocumentUploadPolicy } from "@vrata/shared-types";
import { parseAuthorityRevision, type AuthoritySlots } from "./participant-authority.js";
import { runtimeFetch as fetch } from "./session-upgrade.js";
import { MediaTokenRequestError, retryableMediaTokenError } from "./media/media-token-error.js";

interface RoomManifest {
  roomId: string;
  roomType?: "standard" | "personal";
  ownerParticipantId?: string | null;
  template: string;
  templateVersion?: string;
  templateSnapshot?: RoomTemplateSnapshotV1;
  sceneBundle?: {
    url: string;
    integrity?: SceneBundleIntegrity;
  };
  privateScene?: {bundleVersionId:string;contentHash:string;integrity:SceneBundleIntegrity};
  realtime: {
    roomStateUrl: string;
  };
  theme: {
    primaryColor: string;
    accentColor: string;
  };
  assets: Array<{
    assetId: string;
    kind: string;
    url: string;
    processedUrl?: string;
    validationStatus?: "pending" | "validated" | "rejected";
  }>;
  features: {
    voice: boolean;
    spatialAudio: boolean;
    screenShare: boolean;
  };
  avatars: {
    avatarsEnabled: boolean;
    avatarCatalogUrl?: string;
    avatarQualityProfile: "mobile-lite" | "desktop-standard" | "xr";
    avatarPoseBinaryEnabled: boolean;
    avatarLipsyncEnabled: boolean;
    avatarLegIkEnabled: boolean;
    avatarFallbackCapsulesEnabled: boolean;
    avatarSeatsEnabled: boolean;
    avatarCustomizationEnabled: boolean;
  };
  access: {
    joinMode: "link";
    guestAllowed: boolean;
    roleQueryAllowed: boolean;
    visibility: "public" | "unlisted" | "private";
  };
}

interface StateTokenResponse {
  token: string;
  expiresInSeconds: number;
  access: RoomAccessDebugState;
  role: RoomRole;
  permissions: RoomPermission[];
  identityProtocolVersion?: 2;
  participantId?: string;
  identityCredential?: string;
  waitingCredential?: string;
  isOwner?: boolean;
  isRoomAdministrator?: boolean;
  roomAdministratorRevision?: number;
  authorityRevision?: number;
  guestWhiteboardDraw?: boolean;
}

interface MediaTokenResponse {
  token: string;
  expiresInSeconds: number;
  livekitUrl: string;
}

interface RuntimeHealthResponse {
  features?: {
    identityProtocolVersion?: 2;
    xrEnabled?: boolean;
    voiceEnabled?: boolean;
    screenShareEnabled?: boolean;
    spatialAudioEnabled?: boolean;
    roomStateRealtimeEnabled?: boolean;
    remoteDiagnosticsEnabled?: boolean;
    sceneBundlesEnabled?: boolean;
    avatarsEnabled?: boolean;
    avatarPoseBinaryEnabled?: boolean;
    avatarLipsyncEnabled?: boolean;
    avatarLegIkEnabled?: boolean;
    avatarSeatingEnabled?: boolean;
    avatarCustomizationEnabled?: boolean;
    avatarFallbackCapsulesEnabled?: boolean;
    roomAccessPolicyEnabled?: boolean;
    hostControlsEnabled?: boolean;
    documentsEnabled?: boolean;
    notesEnabled?: boolean;
    personalRoomsEnabled?: boolean;
    remoteBrowserEnabled?: boolean;
    remoteBrowserExperimental?: boolean;
  };
}

export type RuntimeNoteScope = "shared" | "private";

export interface RuntimeNoteRecord {
  noteId: string;
  roomId: string;
  scope: RuntimeNoteScope;
  ownerParticipantId?: string | null;
  content: string;
  updatedAt: string | null;
  updatedBy?: string | null;
  deletedAt?: string | null;
  deletedBy?: string | null;
}

export interface RuntimeNoteVersionRecord {
  versionId: string;
  noteId: string;
  roomId: string;
  scope: RuntimeNoteScope;
  ownerParticipantId?: string | null;
  content: string;
  action: "save" | "restore" | "delete";
  restoredFromVersionId?: string | null;
  createdAt: string;
  createdBy?: string | null;
}

export interface RuntimeDocumentRecord {
  documentId: string;
  roomId: string;
  tenantId: string;
  filename: string;
  contentType: string;
  sizeBytes: number;
  checksum: string;
  metadata?: {
    kind?: "pdf" | "image" | "video";
    pageCount?: number;
    title?: string | null;
    author?: string | null;
    firstPageWidthPt?: number;
    firstPageHeightPt?: number;
    widthPx?: number;
    heightPx?: number;
    durationMs?: number;
    container?: "mp4" | "webm";
    metadataSource?: "server" | "browser";
  };
  uploadedBy?: string | null;
  uploadedAt: string;
  linkedSurfaceId?: string | null;
  downloadUrl: string;
  presentationUrl?: string | null;
  contentUrl?: string | null;
}

export interface RuntimePersonalPoseState {
  position: { x: number; y: number; z: number };
  yaw: number;
  pitch: number;
  updatedAt?: string;
  updatedBy?: string | null;
}

export interface RuntimePersonalState {
  lastPose?: RuntimePersonalPoseState | null;
}

export interface PresenceState {
  participantId: string;
  displayName: string;
  role?: RoomRole;
  permissions?: RoomPermission[];
  mode: "desktop" | "mobile" | "vr";
  rootTransform: {
    x: number;
    y: number;
    z: number;
    yaw?: number;
    pitch?: number;
    roll?: number;
  };
  headTransform?: {
    x: number;
    y: number;
    z: number;
    yaw?: number;
    pitch?: number;
    roll?: number;
  };
  bodyTransform?: {
    x: number;
    y: number;
    z: number;
    yaw?: number;
    pitch?: number;
    roll?: number;
  };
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

export interface RuntimeSpaceRecord {
  roomId: string;
  tenantId: string;
  name: string;
  templateId: string;
  roomLink: string;
}

export interface RuntimeSpaceOption extends RuntimeSpaceRecord {
  label: string;
}

export interface RuntimePersonalRoomResponse {
  created: boolean;
  identityProtocolVersion?: 2;
  identityCredential?: string;
  participantId?: string;
  room: {
    roomId: string;
    tenantId: string;
    name: string;
    templateId: string;
    roomType?: "standard" | "personal";
    ownerParticipantId?: string | null;
  };
  roomLink: string;
}

export function resolveJoinMode(userAgent: string): "desktop" | "mobile" {
  return /android|iphone|ipad/i.test(userAgent) ? "mobile" : "desktop";
}

export function describeManifest(manifest: RoomManifest): string {
  return `${manifest.roomId}:${manifest.template}`;
}

export function formatSpaceOptions(spaces: RuntimeSpaceRecord[]): RuntimeSpaceOption[] {
  const nameCounts = new Map<string, number>();
  for (const space of spaces) {
    nameCounts.set(space.name, (nameCounts.get(space.name) ?? 0) + 1);
  }

  return spaces.map((space) => ({
    ...space,
    label: (nameCounts.get(space.name) ?? 0) > 1
      ? `${space.name} (${space.roomId.slice(0, 8)})`
      : space.name
  }));
}

export function resolveCurrentSpace(spaces: RuntimeSpaceRecord[], roomId: string): RuntimeSpaceRecord | null {
  return spaces.find((space) => space.roomId === roomId) ?? null;
}

export async function fetchRoomManifest(apiBaseUrl: string, roomId: string, sessionToken?: string): Promise<RoomManifest> {
  const response = await fetch(new URL(`/api/rooms/${roomId}/manifest`, apiBaseUrl), {
    headers: sessionToken ? { "authorization": `Bearer ${sessionToken}` } : undefined
  });

  if (!response.ok) {
    throw new Error(`failed_to_load_manifest:${response.status}`);
  }

  return (await response.json()) as RoomManifest;
}

export async function fetchStateToken(apiBaseUrl: string, roomId: string, accessRequest: RuntimeAccessRequest): Promise<StateTokenResponse> {
  const response = await fetch(new URL("/api/tokens/state", apiBaseUrl), {
    method: "POST",
    headers: {
      "content-type": "application/json"
    },
    body: JSON.stringify({
      roomId,
      ...(accessRequest.identityProtocolVersion === 2
        ? { identityProtocolVersion: 2,
          ...(accessRequest.identityCredential != null ? { identityCredential: accessRequest.identityCredential } : {}),
          ...(accessRequest.waitingCredential != null ? { waitingCredential: accessRequest.waitingCredential } : {}) }
        : { participantId: accessRequest.participantId, requestedRole: accessRequest.requestedRole }),
      displayName: accessRequest.displayName,
      ...(accessRequest.inviteToken != null ? { inviteToken: accessRequest.inviteToken } : {})
    })
  });

  if ([202, 403, 401, 409, 410, 423, 426, 429].includes(response.status)) {
    const payload = await response.json().catch(() => ({})) as { error?: string; reason?: string; accessRequestId?: string; requestId?: string; waitingCredential?: string };
    if (payload.reason) {
      const initialIdentityRequired = response.status === 403 && payload.error === "identity_required" && payload.reason === "invite_required"
        && accessRequest.identityProtocolVersion === 2 && accessRequest.identityCredential == null
        && accessRequest.waitingCredential == null && accessRequest.inviteToken == null;
      throw new RuntimeAccessError(response.status, payload.reason, payload.accessRequestId, payload.requestId, payload.waitingCredential, initialIdentityRequired);
    }
  }

  if (!response.ok) {
    throw new Error(`failed_to_load_state_token:${response.status}`);
  }

  return (await response.json()) as StateTokenResponse;
}

export async function fetchRuntimeSpaces(apiBaseUrl: string, roomId: string, search = "", sessionToken?: string): Promise<RuntimeSpaceOption[]> {
  const response = await fetch(new URL(`/api/rooms/${roomId}/spaces${search}`, apiBaseUrl), {
    cache: "no-store",
    headers: sessionToken ? { authorization: `Bearer ${sessionToken}` } : undefined
  });

  if (!response.ok) {
    throw new Error(`failed_to_list_runtime_spaces:${response.status}`);
  }

  const payload = (await response.json()) as { items: RuntimeSpaceRecord[] };
  return formatSpaceOptions(payload.items);
}

export async function openPersonalRoom(apiBaseUrl: string, input: { participantId: string; displayName: string }
  | { identityProtocolVersion: 2; displayName: string; roomId?: string; identityCredential?: string }): Promise<RuntimePersonalRoomResponse> {
  const response = await fetch(new URL("/api/personal-room", apiBaseUrl), {
    method: "POST",
    headers: {
      "content-type": "application/json"
    },
    body: JSON.stringify(input)
  });
  if (!response.ok) {
    const payload = await response.json().catch(() => ({})) as { reason?: string; error?: string };
    throw new Error(`failed_to_open_personal_room:${response.status}:${payload.reason ?? payload.error ?? "unknown"}`);
  }
  return (await response.json()) as RuntimePersonalRoomResponse;
}

export async function fetchPersonalRoomState(apiBaseUrl: string, roomId: string, sessionToken: string): Promise<RuntimePersonalState> {
  const response = await fetch(new URL(`/api/rooms/${roomId}/personal-state`, apiBaseUrl), {
    headers: {
      "authorization": `Bearer ${sessionToken}`
    },
    cache: "no-store"
  });
  if (!response.ok) {
    const payload = await response.json().catch(() => ({})) as { reason?: string; error?: string };
    throw new Error(`failed_to_load_personal_state:${response.status}:${payload.reason ?? payload.error ?? "unknown"}`);
  }
  return ((await response.json()) as { state: RuntimePersonalState }).state;
}

export async function savePersonalRoomState(apiBaseUrl: string, roomId: string, sessionToken: string, state: RuntimePersonalState): Promise<RuntimePersonalState> {
  const response = await fetch(new URL(`/api/rooms/${roomId}/personal-state`, apiBaseUrl), {
    method: "PUT",
    headers: {
      "content-type": "application/json",
      "authorization": `Bearer ${sessionToken}`
    },
    body: JSON.stringify(state)
  });
  if (!response.ok) {
    const payload = await response.json().catch(() => ({})) as { reason?: string; error?: string };
    throw new Error(`failed_to_save_personal_state:${response.status}:${payload.reason ?? payload.error ?? "unknown"}`);
  }
  return ((await response.json()) as { state: RuntimePersonalState }).state;
}

export interface RuntimeBootResult {
  roomId: string;
  identityProtocolVersion?: 2;
  participantId?: string;
  identityCredential?: string;
  isOwner?: boolean;
  isRoomAdministrator?: boolean;
  roomAdministratorRevision?: number;
  authorityRevision?: number;
  guestWhiteboardDraw?: boolean;
  roomType: "standard" | "personal";
  ownerParticipantId?: string | null;
  template: string;
  templateVersion?: string;
  templateLabel?: string;
  templateSettings?: RoomTemplateSettings;
  templateSurfaces?: RoomTemplateSurface[];
  sceneReleaseId?: string;
  sceneIntegrity?: SceneBundleIntegrity;
  sceneBundleUrl?: string;
  privateScene?: {bundleVersionId:string;contentHash:string};
  roomStateUrl: string;
  theme: {
    primaryColor: string;
    accentColor: string;
  };
  assets: Array<{
    assetId: string;
    kind: string;
    url: string;
    processedUrl?: string;
    validationStatus?: "pending" | "validated" | "rejected";
  }>;
  joinMode: "desktop" | "mobile";
  voiceEnabled: boolean;
  spatialAudioEnabled: boolean;
  screenShareEnabled: boolean;
  guestAllowed: boolean;
  access: RoomAccessDebugState & {
    token: string;
    expiresInSeconds: number;
    roleQueryAllowed: boolean;
  };
  avatarConfig: RoomManifest["avatars"];
  personalState: RuntimePersonalState;
  envFlags: {
    enterVr: boolean;
    audioJoin: boolean;
    screenShare: boolean;
    spatialAudio: boolean;
    roomStateRealtime: boolean;
    remoteDiagnostics: boolean;
    sceneBundles: boolean;
    avatarsEnabled: boolean;
    avatarPoseBinaryEnabled: boolean;
    avatarLipsyncEnabled: boolean;
    avatarLegIkEnabled: boolean;
    avatarSeatingEnabled: boolean;
    avatarCustomizationEnabled: boolean;
    avatarFallbackCapsulesEnabled: boolean;
    hostControlsEnabled: boolean;
    documentsEnabled: boolean;
    notesEnabled: boolean;
    personalRoomsEnabled: boolean;
    remoteBrowserEnabled: boolean;
    remoteBrowserExperimental: boolean;
  };
}

export interface RuntimeAccessRequest {
  participantId: string;
  displayName: string;
  requestedRole?: string | null;
  inviteToken?: string | null;
  identityProtocolVersion?: 2;
  identityCredential?: string | null;
  waitingCredential?: string | null;
}

export class RuntimeAccessError extends Error {
  readonly status: number;
  readonly reason: string;
  readonly accessRequestId?: string;
  readonly requestId?: string;
  readonly waitingCredential?: string;

  constructor(status: number, reason: string, accessRequestId?: string, requestId?: string, waitingCredential?: string,
    readonly initialIdentityRequired = false) {
    super(`room_access_denied:${reason}:${status}`);
    this.name = "RuntimeAccessError";
    this.status = status;
    this.reason = reason;
    this.accessRequestId = accessRequestId;
    this.requestId = requestId;
    this.waitingCredential = waitingCredential;
  }
}

export interface RuntimeSessionControlState {
  hostParticipantId?: string | null;
  presenterParticipantId?: string | null;
  presenterGrantedAt?: string | null;
  presenterGrantedBy?: string | null;
  presenterRevokedAt?: string | null;
  presenterRevokedBy?: string | null;
  lockedAt?: string | null;
  lockedBy?: string | null;
  endedAt?: string | null;
  endedBy?: string | null;
  removedParticipants?: Record<string, { removedAt: string; removedBy?: string | null; reason?: string | null }>;
}

export interface RuntimeSessionControlResponse {
  state: RuntimeSessionControlState;
  authorityRevision?: number;
  revision?: number;
  ownerParticipantId?: string | null;
  roomAdministratorRevision?: number;
  canManageRoomAdministrators?: boolean;
  canTransferRoomOwnership?: boolean;
  removeProtectedParticipantIds?: string[];
  slots?: AuthoritySlots;
  mediaScreenReconciliation?: {
    state: "pending" | "observed" | "unavailable";
    desiredVersion: { authorityRevision: number | null; roomActive: boolean | null };
  };
  participant?: {
    participantId: string;
    role: RoomRole;
    permissions: RoomPermission[];
    guestWhiteboardDraw?: boolean;
    isOwner?: boolean;
    isRoomAdministrator?: boolean;
    access?: RoomAccessDebugState;
    status: "active" | "blocked";
    reason?: string | null;
  } | null;
  token?: string;
  expiresInSeconds?: number;
  access?: RoomAccessDebugState;
  role?: RoomRole;
  permissions?: RoomPermission[];
  /** v2 plugin runtime change hint; absent from older APIs and floor-1 sessions. */
  pluginBindingsRevision?: number;
}

export interface VoiceSessionPlan {
  roomId: string;
  participantId: string;
  livekitUrl: string;
  token: string;
  spatialAudioEnabled: boolean;
}

/**
 * Reads the API feature flags. With `required`, a non-OK answer rejects instead of degrading to defaults:
 * admission must not guess the identity protocol, because a floor-2 API answering 502/503 would otherwise
 * receive the legacy body with the client-chosen participant ID.
 */
export async function fetchRuntimeHealth(apiBaseUrl: string, options: { required?: boolean } = {}): Promise<RuntimeHealthResponse> {
  const response = await fetch(new URL("/health", apiBaseUrl));

  if (!response.ok) {
    if (options.required) throw new Error(`runtime_health_unavailable:${response.status}`);
    return {};
  }

  return (await response.json()) as RuntimeHealthResponse;
}

export async function bootRuntime(
  apiBaseUrl: string,
  roomId: string,
  userAgent: string,
  accessRequest?: RuntimeAccessRequest
): Promise<RuntimeBootResult> {
  const health = await fetchRuntimeHealth(apiBaseUrl, { required: true });
  const healthFeatures = health.features ?? {};
  const accessResponse = accessRequest ? await fetchStateToken(apiBaseUrl, roomId,
    { ...accessRequest, identityProtocolVersion: healthFeatures.identityProtocolVersion === 2 ? 2 : undefined }) : null;
  const accessDebug = accessResponse?.access ?? createRoomAccessDebugState("guest");
  const manifest = await fetchRoomManifest(apiBaseUrl, roomId, accessResponse?.token);
  if (manifest.templateSnapshot?.defaults) {
    const lock = manifest.templateSnapshot.assetLock;
    const integrity = manifest.sceneBundle?.integrity;
    if (!lock || !manifest.sceneBundle?.url || !integrity
      || integrity.manifestSha256 !== lock.sceneManifest.sha256 || integrity.assetSha256 !== lock.sceneAsset.sha256
      || manifest.templateSnapshot.templateId !== manifest.template || manifest.templateSnapshot.version !== manifest.templateVersion) {
      throw new Error("invalid_reference_room_manifest");
    }
  }
  const personalState = manifest.roomType === "personal" && accessResponse?.token
    ? await fetchPersonalRoomState(apiBaseUrl, roomId, accessResponse.token).catch(() => ({}))
    : {};

  return {
    roomId: manifest.roomId,
    ...(accessResponse?.identityProtocolVersion === 2 ? {
      identityProtocolVersion: 2 as const,
      participantId: accessResponse.participantId,
      identityCredential: accessResponse.identityCredential,
      isOwner: accessResponse.isOwner === true,
      isRoomAdministrator: accessResponse.isRoomAdministrator,
      roomAdministratorRevision: accessResponse.roomAdministratorRevision,
      authorityRevision: accessResponse.authorityRevision,
      guestWhiteboardDraw: accessResponse.guestWhiteboardDraw
    } : {}),
    roomType: manifest.roomType ?? "standard",
    ownerParticipantId: manifest.ownerParticipantId ?? null,
    template: manifest.template,
    ...(manifest.templateVersion ? { templateVersion: manifest.templateVersion } : {}),
    ...(manifest.templateSnapshot?.defaults ? {
      templateLabel: manifest.templateSnapshot.label,
      templateSettings: manifest.templateSnapshot.defaults.settings,
      templateSurfaces: manifest.templateSnapshot.defaults.surfaces,
      sceneReleaseId: manifest.templateSnapshot.assetLock?.sceneReleaseId
    } : {}),
    ...(manifest.sceneBundle?.integrity ? { sceneIntegrity: manifest.sceneBundle.integrity } : {}),
    sceneBundleUrl: manifest.privateScene ? new URL(`/api/rooms/${encodeURIComponent(roomId)}/delivery-descriptor`,apiBaseUrl).href : manifest.sceneBundle?.url,
    ...(manifest.privateScene ? {privateScene:{bundleVersionId:manifest.privateScene.bundleVersionId,contentHash:manifest.privateScene.contentHash},
      sceneIntegrity:manifest.privateScene.integrity} : {}),
    roomStateUrl: manifest.realtime.roomStateUrl,
    theme: manifest.theme,
    assets: manifest.assets,
    joinMode: resolveJoinMode(userAgent),
    voiceEnabled: manifest.features.voice,
    spatialAudioEnabled: manifest.features.spatialAudio,
    screenShareEnabled: manifest.features.screenShare,
    guestAllowed: manifest.access.guestAllowed,
    access: {
      ...accessDebug,
      token: accessResponse?.token ?? "",
      expiresInSeconds: accessResponse?.expiresInSeconds ?? 0,
      roleQueryAllowed: manifest.access.roleQueryAllowed ?? false
    },
    avatarConfig: manifest.avatars,
    personalState,
    envFlags: {
      enterVr: healthFeatures.xrEnabled ?? true,
      audioJoin: healthFeatures.voiceEnabled ?? true,
      screenShare: healthFeatures.screenShareEnabled ?? true,
      spatialAudio: healthFeatures.spatialAudioEnabled ?? true,
      roomStateRealtime: healthFeatures.roomStateRealtimeEnabled ?? true,
      remoteDiagnostics: healthFeatures.remoteDiagnosticsEnabled ?? true,
      sceneBundles: healthFeatures.sceneBundlesEnabled ?? true,
      avatarsEnabled: healthFeatures.avatarsEnabled ?? true,
      avatarPoseBinaryEnabled: healthFeatures.avatarPoseBinaryEnabled ?? true,
      avatarLipsyncEnabled: healthFeatures.avatarLipsyncEnabled ?? false,
      avatarLegIkEnabled: healthFeatures.avatarLegIkEnabled ?? false,
      avatarSeatingEnabled: healthFeatures.avatarSeatingEnabled ?? false,
      avatarCustomizationEnabled: healthFeatures.avatarCustomizationEnabled ?? false,
      avatarFallbackCapsulesEnabled: healthFeatures.avatarFallbackCapsulesEnabled ?? true,
      hostControlsEnabled: healthFeatures.hostControlsEnabled ?? true,
      documentsEnabled: healthFeatures.documentsEnabled ?? true,
      notesEnabled: healthFeatures.notesEnabled ?? true,
      personalRoomsEnabled: healthFeatures.personalRoomsEnabled ?? true,
      remoteBrowserEnabled: healthFeatures.remoteBrowserEnabled ?? false,
      remoteBrowserExperimental: healthFeatures.remoteBrowserExperimental ?? true
    }
  };
}

export interface RuntimeDocumentLibrary { items: RuntimeDocumentRecord[]; uploadPolicy: DocumentUploadPolicy | null }

export async function listRoomDocuments(apiBaseUrl: string, roomId: string, sessionToken: string): Promise<RuntimeDocumentLibrary> {
  const response = await fetch(new URL(`/api/rooms/${roomId}/documents`, apiBaseUrl), {
    headers: {
      "authorization": `Bearer ${sessionToken}`
    },
    cache: "no-store"
  });
  if (!response.ok) {
    const payload = await response.json().catch(() => ({})) as { reason?: string; error?: string };
    throw new Error(`failed_to_list_documents:${response.status}:${payload.reason ?? payload.error ?? "unknown"}`);
  }
  const library = await response.json() as { items: RuntimeDocumentRecord[]; uploadPolicy?: unknown };
  return { items: library.items, uploadPolicy: parseDocumentUploadPolicy(library.uploadPolicy) };
}

export async function uploadRoomDocument(apiBaseUrl: string, roomId: string, sessionToken: string, file: File, mediaMetadata?: { widthPx: number; heightPx: number; durationMs?: number }, signal?: AbortSignal): Promise<RuntimeDocumentRecord> {
  const form = new FormData();
  form.set("document", file);
  if (mediaMetadata) {
    form.set("mediaWidthPx", String(mediaMetadata.widthPx));
    form.set("mediaHeightPx", String(mediaMetadata.heightPx));
    if (mediaMetadata.durationMs !== undefined) form.set("mediaDurationMs", String(mediaMetadata.durationMs));
  }
  const response = await fetch(new URL(`/api/rooms/${roomId}/documents`, apiBaseUrl), {
    method: "POST",
    headers: {
      "authorization": `Bearer ${sessionToken}`
    },
    body: form,
    signal
  });
  if (!response.ok) {
    const payload = await response.json().catch(() => ({})) as { reason?: string; error?: string };
    throw new DocumentUploadError(response.status, payload.reason ?? payload.error);
  }
  return ((await response.json()) as { document: RuntimeDocumentRecord }).document;
}

export async function downloadRoomDocument(apiBaseUrl: string, document: RuntimeDocumentRecord, sessionToken: string, signal?: AbortSignal): Promise<{ blob: Blob; filename: string }> {
  const response = await fetch(new URL(document.downloadUrl, apiBaseUrl), {
    headers: {
      "authorization": `Bearer ${sessionToken}`
    }, signal, cache: "no-store"
  });
  if (!response.ok) {
    throw new DocumentActionError("download", response.status);
  }
  const disposition = response.headers.get("content-disposition") ?? "";
  const filename = disposition.match(/filename="([^"]+)"/)?.[1] ?? document.filename;
  return { blob: await response.blob(), filename };
}

export async function fetchRoomDocumentPresentation(apiBaseUrl: string, roomId: string, documentId: string, sessionToken: string): Promise<ArrayBuffer> {
  const response = await fetch(new URL(`/api/rooms/${roomId}/documents/${documentId}/presentation`, apiBaseUrl), {
    headers: {
      "authorization": `Bearer ${sessionToken}`
    },
    cache: "no-store"
  });
  if (!response.ok) {
    const payload = await response.json().catch(() => ({})) as { reason?: string; error?: string };
    throw new Error(`failed_to_fetch_presentation:${response.status}:${payload.reason ?? payload.error ?? "unknown"}`);
  }
  return response.arrayBuffer();
}

export async function fetchRoomDocumentMediaContent(apiBaseUrl: string, roomId: string, documentId: string, sessionToken: string): Promise<Blob> {
  const response = await fetch(new URL(`/api/rooms/${roomId}/documents/${documentId}/content`, apiBaseUrl), {
    headers: { "authorization": `Bearer ${sessionToken}` },
    cache: "no-store"
  });
  if (!response.ok) {
    const payload = await response.json().catch(() => ({})) as { reason?: string; error?: string };
    throw new Error(`failed_to_fetch_media_content:${response.status}:${payload.reason ?? payload.error ?? "unknown"}`);
  }
  return response.blob();
}

export async function deleteRoomDocument(apiBaseUrl: string, roomId: string, documentId: string, sessionToken: string, signal?: AbortSignal): Promise<RuntimeDocumentRecord> {
  const response = await fetch(new URL(`/api/rooms/${roomId}/documents/${documentId}`, apiBaseUrl), {
    method: "DELETE",
    headers: {
      "authorization": `Bearer ${sessionToken}`
    }, signal
  });
  if (!response.ok) {
    throw new DocumentActionError("delete", response.status);
  }
  return ((await response.json()) as { document: RuntimeDocumentRecord }).document;
}

export async function fetchRoomNote(apiBaseUrl: string, roomId: string, scope: RuntimeNoteScope, sessionToken: string): Promise<RuntimeNoteRecord> {
  const response = await fetch(new URL(`/api/rooms/${roomId}/notes/${scope}`, apiBaseUrl), {
    headers: {
      "authorization": `Bearer ${sessionToken}`
    },
    cache: "no-store"
  });
  if (!response.ok) {
    const payload = await response.json().catch(() => ({})) as { reason?: string; error?: string };
    throw new Error(`failed_to_load_note:${response.status}:${payload.reason ?? payload.error ?? "unknown"}`);
  }
  return ((await response.json()) as { note: RuntimeNoteRecord }).note;
}

export async function saveRoomNote(apiBaseUrl: string, roomId: string, scope: RuntimeNoteScope, sessionToken: string, content: string): Promise<RuntimeNoteRecord> {
  const response = await fetch(new URL(`/api/rooms/${roomId}/notes/${scope}`, apiBaseUrl), {
    method: "PUT",
    headers: {
      "content-type": "application/json",
      "authorization": `Bearer ${sessionToken}`
    },
    body: JSON.stringify({ content })
  });
  if (!response.ok) {
    const payload = await response.json().catch(() => ({})) as { reason?: string; error?: string };
    throw new Error(`failed_to_save_note:${response.status}:${payload.reason ?? payload.error ?? "unknown"}`);
  }
  return ((await response.json()) as { note: RuntimeNoteRecord }).note;
}

export async function listRoomNoteVersions(apiBaseUrl: string, roomId: string, scope: RuntimeNoteScope, sessionToken: string): Promise<RuntimeNoteVersionRecord[]> {
  const response = await fetch(new URL(`/api/rooms/${roomId}/notes/${scope}/versions`, apiBaseUrl), {
    headers: {
      "authorization": `Bearer ${sessionToken}`
    },
    cache: "no-store"
  });
  if (!response.ok) {
    const payload = await response.json().catch(() => ({})) as { reason?: string; error?: string };
    throw new Error(`failed_to_load_note_versions:${response.status}:${payload.reason ?? payload.error ?? "unknown"}`);
  }
  return ((await response.json()) as { items: RuntimeNoteVersionRecord[] }).items;
}

export async function restoreRoomNoteVersion(apiBaseUrl: string, roomId: string, scope: RuntimeNoteScope, sessionToken: string, versionId: string): Promise<RuntimeNoteRecord> {
  const response = await fetch(new URL(`/api/rooms/${roomId}/notes/${scope}/restore`, apiBaseUrl), {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "authorization": `Bearer ${sessionToken}`
    },
    body: JSON.stringify({ versionId })
  });
  if (!response.ok) {
    const payload = await response.json().catch(() => ({})) as { reason?: string; error?: string };
    throw new Error(`failed_to_restore_note:${response.status}:${payload.reason ?? payload.error ?? "unknown"}`);
  }
  return ((await response.json()) as { note: RuntimeNoteRecord }).note;
}

export async function exportRoomNote(apiBaseUrl: string, roomId: string, scope: RuntimeNoteScope, sessionToken: string, format: "markdown" | "json"): Promise<{ blob: Blob; filename: string }> {
  const response = await fetch(new URL(`/api/rooms/${roomId}/notes/${scope}/export?format=${format}`, apiBaseUrl), {
    headers: {
      "authorization": `Bearer ${sessionToken}`
    },
    cache: "no-store"
  });
  if (!response.ok) {
    const payload = await response.json().catch(() => ({})) as { reason?: string; error?: string };
    throw new Error(`failed_to_export_note:${response.status}:${payload.reason ?? payload.error ?? "unknown"}`);
  }
  const disposition = response.headers.get("content-disposition") ?? "";
  const filename = disposition.match(/filename="([^"]+)"/)?.[1] ?? `vrata-${roomId}-${scope}-notes.${format === "json" ? "json" : "md"}`;
  return { blob: await response.blob(), filename };
}

export async function exportRoomNotesArchive(apiBaseUrl: string, roomId: string, sessionToken: string, format: "json" | "zip"): Promise<{ blob: Blob; filename: string }> {
  const response = await fetch(new URL(`/api/rooms/${roomId}/notes/export?format=${format}`, apiBaseUrl), {
    headers: {
      "authorization": `Bearer ${sessionToken}`
    },
    cache: "no-store"
  });
  if (!response.ok) {
    const payload = await response.json().catch(() => ({})) as { reason?: string; error?: string };
    throw new Error(`failed_to_export_room_notes:${response.status}:${payload.reason ?? payload.error ?? "unknown"}`);
  }
  const disposition = response.headers.get("content-disposition") ?? "";
  const filename = disposition.match(/filename="([^"]+)"/)?.[1] ?? `vrata-${roomId}-room-notes.${format}`;
  return { blob: await response.blob(), filename };
}

export async function fetchRoomSessionControl(apiBaseUrl: string, roomId: string, sessionToken: string): Promise<RuntimeSessionControlResponse> {
  const response = await fetch(new URL(`/api/rooms/${roomId}/session-control`, apiBaseUrl), {
    headers: {
      "authorization": `Bearer ${sessionToken}`
    },
    cache: "no-store"
  });
  if (response.status === 410 || response.status === 423) {
    // A portal-managed room that closed, expired or paused answers every room path with its reason.
    const payload = await response.json().catch(() => ({})) as { reason?: unknown };
    if (typeof payload.reason === "string") throw new RuntimeAccessError(response.status, payload.reason);
  }
  if (!response.ok) {
    throw new Error(`failed_to_load_session_control:${response.status}`);
  }
  return (await response.json()) as RuntimeSessionControlResponse;
}

export async function runRoomSessionControlAction(apiBaseUrl: string, roomId: string, sessionToken: string, action: "lock" | "unlock" | "end"): Promise<RuntimeSessionControlResponse> {
  const response = await fetch(new URL(`/api/rooms/${roomId}/session-control/${action}`, apiBaseUrl), {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "authorization": `Bearer ${sessionToken}`
    }
  });
  if (!response.ok) {
    throw new Error(`failed_to_run_session_control:${action}:${response.status}`);
  }
  return (await response.json()) as RuntimeSessionControlResponse;
}

export async function removeRoomParticipant(apiBaseUrl: string, roomId: string, sessionToken: string, participantId: string): Promise<RuntimeSessionControlResponse> {
  const response = await fetch(new URL(`/api/rooms/${roomId}/participants/${encodeURIComponent(participantId)}/remove`, apiBaseUrl), {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "authorization": `Bearer ${sessionToken}`
    },
    body: JSON.stringify({ reason: "host_removed" })
  });
  if (!response.ok) {
    throw new Error(`failed_to_remove_participant:${response.status}`);
  }
  return (await response.json()) as RuntimeSessionControlResponse;
}

export async function transferRoomHost(apiBaseUrl: string, roomId: string, sessionToken: string, participantId: string): Promise<RuntimeSessionControlResponse> {
  const response = await fetch(new URL(`/api/rooms/${roomId}/host/transfer`, apiBaseUrl), {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "authorization": `Bearer ${sessionToken}`
    },
    body: JSON.stringify({ participantId })
  });
  if (!response.ok) {
    throw new Error(`failed_to_transfer_host:${response.status}`);
  }
  return (await response.json()) as RuntimeSessionControlResponse;
}

export async function transferRoomOwner(apiBaseUrl: string, roomId: string, sessionToken: string,
  participantId: string, expectedRevision: number): Promise<RuntimeSessionControlResponse> {
  const response = await fetch(new URL(`/api/rooms/${roomId}/owner/transfer`, apiBaseUrl), {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${sessionToken}` },
    body: JSON.stringify({ participantId, expectedRevision })
  });
  if (!response.ok) throw new Error(`failed_to_transfer_owner:${response.status}`);
  return (await response.json()) as RuntimeSessionControlResponse;
}

export interface RuntimeRoomAdministrator {
  assignmentId: string;
  participantId: string;
  displayName: string;
}

export interface RuntimeRoomAdministratorRoster {
  revision: number;
  items: RuntimeRoomAdministrator[];
}

type RoomAdministratorEdit =
  | { type: "assign"; participantId: string; expectedRevision: number }
  | { type: "revoke"; assignmentId: string; expectedRevision: number };

export async function fetchRoomAdministrators(apiBaseUrl: string, roomId: string, token: string): Promise<RuntimeRoomAdministratorRoster> {
  const response = await fetch(new URL(`/api/rooms/${encodeURIComponent(roomId)}/administrators`, apiBaseUrl), {
    headers: { authorization: `Bearer ${token}` }, cache: "no-store", signal: AbortSignal.timeout(10_000)
  });
  if (!response.ok) throw new Error(`failed_to_list_room_administrators:${response.status}`);
  const { items, revision } = await response.json() as { items?: unknown; revision?: unknown };
  const parsedRevision = parseAuthorityRevision(revision);
  if (parsedRevision === null || !Array.isArray(items) || items.some(item => !item
    || !isRoomAdministratorAssignmentId(item.assignmentId) || typeof item.participantId !== "string"
    || !item.participantId.length || item.participantId.length > 200 || typeof item.displayName !== "string")) {
    throw new Error("invalid_room_administrator_roster");
  }
  return { revision: parsedRevision, items };
}

export async function editRoomAdministrators(apiBaseUrl: string, roomId: string, token: string, command: RoomAdministratorEdit) {
  const base = `/api/rooms/${encodeURIComponent(roomId)}/administrators`;
  const path = command.type === "revoke" ? `${base}/${encodeURIComponent(command.assignmentId)}/revoke` : base;
  const response = await fetch(new URL(path, apiBaseUrl), {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
    body: JSON.stringify({ expectedRevision: command.expectedRevision,
      ...(command.type === "assign" ? { participantId: command.participantId } : {}) })
  });
  if (!response.ok) throw new Error(`failed_to_edit_room_administrators:${response.status}`);
  const revision = parseAuthorityRevision((await response.json())?.revision);
  if (revision === null) throw new Error("invalid_room_administrator_revision");
  return { roomAdministratorRevision: revision };
}

export async function grantRoomPresenter(apiBaseUrl: string, roomId: string, sessionToken: string, participantId: string): Promise<RuntimeSessionControlResponse> {
  const response = await fetch(new URL(`/api/rooms/${roomId}/presenters/${encodeURIComponent(participantId)}/grant`, apiBaseUrl), {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "authorization": `Bearer ${sessionToken}`
    }
  });
  if (!response.ok) {
    throw new Error(`failed_to_grant_presenter:${response.status}`);
  }
  return (await response.json()) as RuntimeSessionControlResponse;
}

export async function revokeRoomPresenter(apiBaseUrl: string, roomId: string, sessionToken: string, participantId: string): Promise<RuntimeSessionControlResponse> {
  const response = await fetch(new URL(`/api/rooms/${roomId}/presenters/${encodeURIComponent(participantId)}/revoke`, apiBaseUrl), {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "authorization": `Bearer ${sessionToken}`
    }
  });
  if (!response.ok) {
    throw new Error(`failed_to_revoke_presenter:${response.status}`);
  }
  return (await response.json()) as RuntimeSessionControlResponse;
}

export interface MediaPublishIntent { canPublishAudio: boolean; canPublishVideo: boolean }

export async function fetchMediaToken(
  apiBaseUrl: string,
  roomId: string,
  participantId: string,
  sessionToken: string,
  publish: MediaPublishIntent = { canPublishAudio: true, canPublishVideo: false }
): Promise<MediaTokenResponse> {
  const response = await fetch(new URL("/api/tokens/media", apiBaseUrl), {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "authorization": `Bearer ${sessionToken}`
    },
    body: JSON.stringify({
      roomId,
      participantId,
      canPublishAudio: publish.canPublishAudio,
      canPublishVideo: publish.canPublishVideo
    })
  });

  if (!response.ok) {
    const payload = await response.json().catch(() => null) as { reason?: unknown } | null;
    throw new MediaTokenRequestError(response.status, payload?.reason);
  }

  return (await response.json()) as MediaTokenResponse;
}

export async function planVoiceSession(
  apiBaseUrl: string,
  roomId: string,
  participantId: string,
  sessionToken: string,
  publish: MediaPublishIntent = { canPublishAudio: true, canPublishVideo: false }
): Promise<VoiceSessionPlan> {
  const manifest = await fetchRoomManifest(apiBaseUrl, roomId, sessionToken);
  const health = await fetchRuntimeHealth(apiBaseUrl);
  const healthFeatures = health.features ?? {};
  let media: MediaTokenResponse;
  try { media = await fetchMediaToken(apiBaseUrl, roomId, participantId, sessionToken, publish); }
  catch (error) {
    if (!retryableMediaTokenError(error)) throw error;
    media = await fetchMediaToken(apiBaseUrl, roomId, participantId, sessionToken, publish);
  }

  return {
    roomId,
    participantId,
    livekitUrl: media.livekitUrl,
    token: media.token,
    spatialAudioEnabled: manifest.features.spatialAudio && (healthFeatures.spatialAudioEnabled ?? true)
  };
}

export async function listPresence(apiBaseUrl: string, roomId: string, sessionToken?: string): Promise<PresenceState[]> {
  const response = await fetch(new URL(`/api/rooms/${roomId}/presence`, apiBaseUrl), {
    headers: sessionToken ? { authorization: `Bearer ${sessionToken}` } : undefined
  });

  if (!response.ok) {
    throw new Error(`failed_to_list_presence:${response.status}`);
  }

  const payload = (await response.json()) as { items: PresenceState[] };
  return payload.items;
}

export async function upsertPresence(
  apiBaseUrl: string,
  roomId: string,
  presence: PresenceState,
  sessionToken: string
): Promise<void> {
  const response = await fetch(new URL(`/api/rooms/${roomId}/presence/${presence.participantId}`, apiBaseUrl), {
    method: "PUT",
    headers: {
      "content-type": "application/json",
      "authorization": `Bearer ${sessionToken}`
    },
    body: JSON.stringify(presence)
  });

  if (!response.ok) {
    throw new Error(`failed_to_upsert_presence:${response.status}`);
  }
}

export async function removePresence(apiBaseUrl: string, roomId: string, participantId: string, sessionToken: string): Promise<void> {
  await fetch(new URL(`/api/rooms/${roomId}/presence/${participantId}`, apiBaseUrl), {
    method: "DELETE",
    // The page usually goes away right after (leaving, closing the tab): the removal must outlive it.
    keepalive: true,
    headers: {
      "authorization": `Bearer ${sessionToken}`
    }
  });
}
