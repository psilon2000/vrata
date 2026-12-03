import * as THREE from "three";
import { createMeetingNavigationRuntime } from "./meeting/meeting-navigation-runtime.js";
import { createMeetingDeparture } from "./meeting/meeting-departure.js";
import { createMicrophonePublication, enabledMicrophoneTrack, microphonePublication } from "./media/microphone-publication.js";
import { clearRuntimeKeyboardState, collectRuntimeKeyboardSample, isRuntimeUiKeyboardTarget } from "./input/keyboard-target.js";
import { createRoomTemplatePreferences, fetchPublicTemplateSettings } from "./template-preferences.js";
import { ConnectionState, Room, RoomEvent, Track } from "livekit-client";
import {
  MARKDOWN_BOARD_OBJECT_TYPE,
  PDF_PRESENTATION_OBJECT_TYPE,
  IMAGE_VIEWER_OBJECT_TYPE,
  VIDEO_PLAYER_OBJECT_TYPE,
  REMOTE_BROWSER_OBJECT_TYPE,
  SCREEN_SHARE_OBJECT_TYPE,
  SURFACE_TEST_CARD_TYPE,
  WHITEBOARD_MAX_POINTS_PER_STROKE,
  WHITEBOARD_OBJECT_TYPE,
  getMediaExtensionDebugSnapshot,
  hasRoomPermission,
  isMediaObjectTypeAvailable,
  roomAllowsMediaObject,
  type MediaObjectInstance,
  type MarkdownBoardPatch,
  type MarkdownBoardState,
  type PdfPresentationPatch,
  type PdfPresentationState,
  type ImageViewerPatch,
  type ImageViewerState,
  type VideoPlayerPatch,
  type VideoPlayerState,
  type RemoteBrowserErrorCode,
  type RemoteBrowserObjectState,
  type RemoteBrowserPatch,
  type RoomMediaObjectsState,
  type ScreenShareErrorCode,
  type ScreenShareObjectState,
  type SurfaceInputEvent,
  type SurfaceInputButton,
  type SurfaceInputKind,
  type SurfaceInputScrollDelta,
  type SurfaceInputSource,
  type SurfaceTestCardState,
  type WhiteboardStroke,
  type WhiteboardState
} from "@vrata/shared-types";

import { appendBrandingSuffix, applyRoomShellBootState, renderSceneAttributions } from "./boot-session.js";
import { RuntimeAccessError, bootRuntime, deleteRoomDocument, downloadRoomDocument, editRoomAdministrators, exportRoomNote, exportRoomNotesArchive, fetchRoomAdministrators, fetchRoomDocumentMediaContent, fetchRoomDocumentPresentation, fetchRoomNote, fetchRoomSessionControl, fetchRuntimeSpaces, fetchStateToken, grantRoomPresenter, listPresence, listRoomDocuments, listRoomNoteVersions, openPersonalRoom, planVoiceSession, removePresence, removeRoomParticipant, resolveCurrentSpace, resolveJoinMode, restoreRoomNoteVersion, revokeRoomPresenter, runRoomSessionControlAction, savePersonalRoomState, saveRoomNote, transferRoomHost, transferRoomOwner, uploadRoomDocument, upsertPresence, type PresenceState, type RuntimeDocumentRecord, type RuntimePersonalState, type RuntimeSessionControlResponse, type RuntimeSpaceOption } from "./index.js";
import { createSessionControlPoller } from "./session-control-poller.js";
import { RoomPluginController } from "./plugins/controller.js";
import { RoomPluginTokenBound } from "./plugins/token-bound.js";
import { createRoomPluginSeatChoiceView, createRoomPluginStatusView } from "./plugins/status-view.js";
import { createRoomPluginAuthorHttp } from "./plugins/author-http.js";
import { RoomPluginAuthorSession } from "./plugins/author-session.js";
import { createRoomPluginAuthorPanel } from "./plugins/author-panel.js";
import { RoomPluginSeatAdapter } from "./plugins/seat-adapter.js";
import { createRoomPluginSeatOptOut } from "./plugins/seat-opt-out.js";
import { planStandUp } from "./seating/stand-up.js";
import { createMediaSourceUpgrade, permitsScreenShare } from "./media/media-source-upgrade.js";
import { createMediaActionBarrier } from "./media/media-action-barrier.js";
import { planBaseMedia } from "./media/media-token-error.js";
import { createMediaParticipantResolver, planRemoteMicrophones, sameMicrophoneOwner } from "./media/media-participant.js";
import { createRoomIdentityTab } from "./identity-session-tab.js";
import { createSceneSwitchRuntime } from "./interaction/scene-switch-runtime.js";
import { redeemRoomRecovery } from "./identity-recovery.js";
import { probeDocumentMedia } from "./document-media-probe.js";
import { createRuntimeDebugState } from "./runtime-debug-state.js";
import { formatClientCompatibilityStatus, resolveClientCompatibility, type ClientCompatibilitySummary } from "./client-capabilities.js";
import { classifyMicrophoneCheckError, formatGuestCompatibilityWarnings, microphoneCheckFailureMessage, formatGuestControlsHint, shouldShowGuestOnboarding, validateGuestDisplayName } from "./guest-onboarding.js";
import { bindLanguageSwitch, translateStaticText } from "./i18n/dom.js";
import { currentLocale, LOCALE_STORAGE_KEY, onLocaleChange, renderText, resolveRuntimeLocale, setLocale, t, type LocalizedText } from "./i18n/i18n.js";
import { createRoomReturnTab, planLeaveSpace } from "./room-return.js";
import { createMotionTrack, pushMotionSample, sampleMotion, type MotionTrack } from "./motion-state.js";
import { mergePresenceSources } from "./presence-sources.js";
import {
  connectRoomState,
  sendAvatarPoseFrame,
  sendAvatarReliableState,
  sendParticipantUpdate,
  sendSceneEffectSwitch,
  type RoomStateClient,
  type RoomStateSnapshot,
  type SurfaceCommandResult
} from "./room-state-client.js";
import { createRoomStateRenewalCutover } from "./room-state-renewal.js";
import { classifyMediaError, classifyRoomStateError, classifyScreenShareActionError, createFaultError, getRuntimeIssue, shouldRetryConnection, type RuntimeIssue } from "./runtime-errors.js";
import { canRetry, createReconnectPolicy, getReconnectDelayMs } from "./reconnect.js";
import { applyRuntimeIssueState, clearRuntimeIssueState, createRuntimeUiState } from "./runtime-state.js";
import { createNotesRuntime, createNotesRuntimeState } from "./notes-runtime.js";
import { applyPassiveMediaRecovery, applyPostBootControls, shouldStartPassiveMedia } from "./runtime-startup.js";
import { describeMediaCapabilityReason, detectBrowserMediaCapabilities, recordDisplayCaptureUnsupported } from "./media-capabilities.js";
import { collectWebRtcDiagnostics, createUnavailableWebRtcDiagnostics, type WebRtcStatsTransport, type WebRtcTransportRole } from "./webrtc-diagnostics.js";
import { isScreenShareAudioSource, shouldPublishMediaSurfaceAudio } from "./media-surface-audio.js";
import { createMediaSurfaceCommandClient } from "./media/media-surface-commands.js";
import {
  physicalRemoteBrowserObjectForMediaTrack,
  physicalScreenShareObjectForMediaTrack
} from "./media/media-object-state.js";
import { mediaSurfaceDimensionsChanged, planMediaSurfaceMismatches } from "./media/media-surface-layout.js";
import { createMediaSurfaceTextureController } from "./media/media-surface-textures.js";
import {
  DEBUG_SURFACE_ID,
  DEBUG_SURFACE_WIDTH_M,
  DEBUG_SURFACE_HEIGHT_M,
  DEBUG_SURFACE_HEIGHT_PX,
  DEFAULT_RUNTIME_MEDIA_SURFACES,
  createMediaSurfaceMesh,
  applyMediaSurfaceTransform,
  createMediaSurfaceView,
  updateMediaSurfaceView,
  runtimeMediaSurfaceDefinitionFromScene,
  type RuntimeMediaSurfaceView
} from "./media/media-surface-view.js";
import { cleanupMediaRoomConsumers, createDeferredMediaStopQueue, createMediaRoomIdleScheduler, disconnectMediaRoomWithCleanup, hasMediaRoomSurfaceConsumer, planMediaRoomIdleAction, shouldHandleMediaRoomEvent, transitionPassiveMediaOwnership } from "./media/media-room-lifecycle.js";
import { createCoalescedConnection } from "./media/coalesced-connection.js";
import { createMediaLifecycleDiagnostics } from "./media/media-lifecycle-diagnostics.js";
import { allocatePlannedMediaCanvasRuntimes, planMediaCanvasRuntimeAllocations, releaseMediaCanvasRuntime, type MediaCanvasRuntimeAllocation } from "./media/media-canvas-runtime-plan.js";
import { routeMediaObjectSurfaceInput } from "./media/media-object-router.js";
import { createInactiveMarkdownBoardDebugSnapshot, createMarkdownBoardObjectRuntime } from "./media/markdown-board-object.js";
import { createPdfPresentationObjectRuntime } from "./media/pdf-presentation-object.js";
import { createImageViewerObjectRuntime } from "./media/image-viewer-object.js";
import { createVideoPlayerObjectRuntime } from "./media/video-player-object.js";
import { createInactiveRemoteBrowserDebugSnapshot, createRemoteBrowserObjectRuntime, createRemoteBrowserOpenUrlPatch, remoteBrowserSiteStatus } from "./media/remote-browser-object.js";
import {
  createRemoteBrowserVrKeyboardView,
  cycleRemoteBrowserVrKeyboardLayout,
  mountRemoteBrowserVrKeyboard,
  planRemoteBrowserVrKeyboardInput,
  resolveRemoteBrowserVrKeyboardHit,
  setRemoteBrowserVrKeyboardActive,
  setRemoteBrowserVrKeyboardOpen,
  setRemoteBrowserVrKeyboardTargets,
  targetFromRemoteBrowserVrKeyboardHit,
  type RemoteBrowserVrKeyboardHit,
  type RemoteBrowserVrKeyboardTarget
} from "./media/remote-browser-vr-keyboard.js";
import { planRemoteBrowserXrPointer } from "./media/remote-browser-xr-input.js";
import { getScreenShareErrorCode } from "./media/screen-share-object.js";
import { captureScreenShareStream, createMockShareStream } from "./media/screen-share-capture.js";
import { createScreenShareActions } from "./media/screen-share-actions.js";
import { createMeetingToolTransition, MeetingToolTransitionError, planMeetingTool, type MeetingToolContext } from "./meeting/meeting-tool-transition.js";
import { createMeetingToolUi, meetingToolMessage } from "./meeting/meeting-tool-ui.js";
import { createMeetingActiveShows, type ShowAddress } from "./meeting/meeting-active-shows.js";
import { sameSurfaceObject, surfaceObjectAddress, type SurfaceObjectAddress } from "./meeting/meeting-surface-object.js";
import { createDocumentSurfaceGuardApi } from "./document-surface-guard.js";
import { createDocumentSurfaceTransaction, documentSurfaceType, DocumentSurfaceFailure, isDocumentSurfaceType } from "./document-surface-transaction.js";
import { createInactiveWhiteboardDebugSnapshot, createWhiteboardObjectRuntime } from "./media/whiteboard-object.js";
import { applySpatialSettings, createSpatialAudioSettings, resolveSpatialAudioMode } from "./spatial-audio.js";
import { captureCanvasDiagnostics, inspectSceneObject } from "./scene-debug.js";
import { loadSceneBundle } from "./scene-loader.js";
import { privateSceneSource } from "./private-scene-source.js";
import { createSceneLoadingStatus } from "./scene-loading-status.js";
import { startSceneBundleSession } from "./scene-session.js";
import { createSceneFrameReadiness } from "./scene-frame-readiness.js";
import {
  createXrRendererWiringDebug,
  detectXrSupport,
  getEnterVrVisibility,
  markXrSessionEnded,
  markXrSessionEntering,
  markXrSessionFailed,
  markXrSessionStarted,
  recordXrTransformSync,
  shouldSyncXrTransform,
  type XrRendererWiringDebug,
  type XrSessionLifecycleState
} from "./xr.js";
import { createAvatarLoadingDiagnostics } from "./avatar/avatar-debug.js";
import { createAvatarLipsyncDriver, sampleAvatarLipsyncLevel, updateAvatarLipsyncDriver, type AvatarLipsyncDriver, type AvatarLipsyncSourceState } from "./avatar/avatar-lipsync.js";
import { createAvatarOutboundPublisher, type AvatarOutboundPayload } from "./avatar/avatar-publish.js";
import { createRemoteAvatarRuntime } from "./avatar/remote-avatar-runtime.js";
import { createInitialAvatarRuntimeFlags, resolveAvatarCatalogUrl, resolveAvatarRuntimeFlags } from "./avatar/avatar-runtime.js";
import { NON_XR_CAMERA_HEIGHT } from "./local/seat-pose.js";
import { createSeatView } from "./local/seat-view.js";
import { createFloorLinkPicker } from "./interaction/floor-link-picker.js";
import { isWalkablePoint, type SceneFloorArea, type SceneFloorLink } from "@vrata/shared-types";
import { resolveAvatarViewProfile } from "./avatar/avatar-visibility.js";
import { createSyntheticLocalAvatarHandFrame, resolveLocalAvatarHandFrame, type LocalAvatarHandFrameResult } from "./avatar/avatar-xr-hands.js";
import { sampleXrGripPressed } from "./input/xr-grip.js";
import { resolveXrViewerPose } from "./input/xr-viewer.js";
import { resolveAvatarXrInput } from "./avatar/avatar-xr-input.js";
import { setAvatarSandboxStatus } from "./avatar/avatar-sandbox.js";
import { resetAvatarSession, startAvatarSandboxSession, startLocalAvatarSession } from "./avatar/avatar-session.js";
import type { AvatarRoomAssets } from "./avatar/avatar-model-slot.js";
import type { LocalAvatarController } from "./avatar/avatar-controller.js";
import type { LocalAvatarSnapshotV1 } from "./avatar/avatar-types.js";
import { createAvatarRegistry } from "./avatar/avatar-registry.js";
import { createAvatarPicker } from "./avatar/avatar-picker.js";
import {
  type SceneBundleMediaSurface,
  type SceneBundleRenderProfile,
  type SceneBundleSeatAnchor
} from "./scene-bundle.js";
import { createRoomMirror } from "./room-mirror.js";
import { createLocalPoseController, type Vector3Like } from "./local/local-pose.js";
import { applySceneSpawnPoint } from "./local/scene-spawn.js";
import { resolveSceneRenderSettings } from "./scene-render-profile.js";
import { createPbrRoomEnvironment, type PbrRoomEnvironment } from "./scene-environment.js";
import { resolveDesktopTouchInputIntents, resolveTouchControlZone, resolveTouchDragMoveVector, resolveXrConfirmInteractionIntent, resolveXrInputIntents, type TouchControlZone } from "./input/input-intents.js";
import type { RuntimeFrameContext } from "./input/runtime-frame-context.js";
import {
  applySurfaceInputResolution,
  createSyntheticSurfaceHit,
  recordSurfaceInputHit,
  resolveSurfaceHitFromRay,
  resolveSurfaceHitFromPlanePoint,
  resolveSurfaceInputEvent,
  tryFocusSurface,
  type ResolvedSurfaceHit
} from "./input/surface-input.js";
import { resolveXrPencilPose, type XrPencilPose } from "./input/xr-pencil.js";
import { executeFrameLocomotionCommands, type FrameLocomotionCommand } from "./locomotion/frame-command-bridge.js";
import { executeFrameLocomotionPipeline, type FrameLocomotionPipelineHandlers } from "./locomotion/frame-locomotion.js";
import { createInteractionCommandPlanner } from "./locomotion/interaction-command-planner.js";
import { createRuntimeCommandExecutor } from "./locomotion/runtime-command-bridge.js";
import {
  applyAcceptedSeatClaimToOccupancy,
  applyForcedSeatOccupancy,
  removeParticipantFromSeatOccupancy
} from "./seating/seat-occupancy.js";
import { createSeatingController } from "./seating/seating-controller.js";
import {
  createSeatAnchorReadModel,
  planMissingCurrentSeatAnchorCommands,
  planSeatAnchorReconciliation
} from "./seating/seat-anchor-reconcile.js";
import { planSeatReclaimOnReconnect, shouldRetrySeatReclaim } from "./seating/seat-reclaim.js";
import { resolveRuntimeInteractionRay, updateInteractionRayState } from "./interaction/interaction-frame.js";
import { createXrMenuState, stepXrMenu, withoutLocomotionInput, XR_MENU_ACTIONS, xrMenuButtonLabel, xrMenuOwnsFrame, type XrRoomMenuAction, type XrMenuCommand } from "./xr-menu/xr-menu.js";
import { createXrMenuView, resolveXrMenuHit } from "./xr-menu/xr-menu-view.js";
import { clearInteractionRayView, createInteractionRayView, showInteractionRayPointView } from "./interaction/interaction-ray-view.js";
import { createInteractionTargetPerformer } from "./interaction/interaction-perform.js";
import { createSeatMarkerViewController } from "./interaction/seat-marker-view.js";
import { createMediaObjectTestControls } from "./testing/media-object-test-controls.js";
import { createMediaSurfaceTestControls } from "./testing/media-surface-test-controls.js";
import type { RuntimeTestApi } from "./testing/runtime-test-api.js";
import { createMediaObjectQueries } from "./media/media-object-queries.js";
import { createRemoteBrowserVideoRuntime, type RemoteBrowserVideoEntry } from "./media/remote-browser-video-runtime.js";
import { createScreenShareRuntime, resolveScreenShareSubscriptionCount, type ScreenShareRuntimeEntry } from "./media/screen-share-runtime.js";
import { createMediaSurfaceAudioRuntime, type MediaSurfaceAudioNode } from "./media/media-surface-audio-runtime.js";
import { createDocumentSurfaceActions } from "./document-surface-actions.js";
import { runtimeFetch as fetch, runtimeSessionGate, SessionUpgradeError, describeIdentityRequirement } from "./session-upgrade.js";
import { mountSessionUpgradeUi } from "./session-upgrade-ui.js";
import { createHostControlsRuntime, SESSION_CONTROL_REFRESH_INTERVAL_MS } from "./host-controls-runtime.js";
import { bindHostControls } from "./host-control-bindings.js";
import { describeRoomAccessError, describeSessionControlReason } from "./room-access-messages.js";
import { createDocumentLibraryRuntime } from "./document-library-runtime.js";
import { createDocumentSurfaceView } from "./document-surface-view.js";
import { createDocumentMediaPendingPatch } from "./document-media-pending.js";
import { bindDocumentControls } from "./document-control-bindings.js";

import { createRuntimeDiagnostics, reportRuntimeBootDiagnostics } from "./runtime-diagnostics.js";
import { createXrTelemetryReporter } from "./xr-telemetry-reporter.js";
import { exchangeRoomGrant, takeRoomGrant } from "./room-grant-entry.js";
import { showRoomAccessEnded } from "./room-access-ended.js";

function fallbackUuid(): string {
  return `guest-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

function getStoredValue(storage: Storage, key: string, legacyKey: string): string | null {
  const value = storage.getItem(key);
  if (value !== null) {
    return value;
  }
  const legacyValue = storage.getItem(legacyKey);
  if (legacyValue !== null) {
    storage.setItem(key, legacyValue);
  }
  return legacyValue;
}

function getParticipantId(): string {
  const stored = getStoredValue(sessionStorage, "vrata.participantId", "noah.participantId");
  if (stored) {
    sessionStorage.setItem("vrata.participantId", stored);
    return stored;
  }

  const generated = typeof globalThis.crypto?.randomUUID === "function" ? globalThis.crypto.randomUUID() : fallbackUuid();
  sessionStorage.setItem("vrata.participantId", generated);
  return generated;
}

function getPersonalOwnerId(): string {
  const stored = getStoredValue(localStorage, "vrata.personalOwnerId", "noah.personalOwnerId");
  if (stored) {
    return stored;
  }

  const generated = typeof globalThis.crypto?.randomUUID === "function" ? globalThis.crypto.randomUUID() : fallbackUuid();
  localStorage.setItem("vrata.personalOwnerId", generated);
  return generated;
}

function mustElement<T extends Element>(selector: string): T {
  const element = document.querySelector<T>(selector);
  if (!element) {
    throw new Error(`runtime_dom_missing:${selector}`);
  }
  return element;
}

function parseBotStart(value: string | null): { x: number; z: number } | null {
  if (!value) {
    return null;
  }
  const [xRaw, zRaw] = value.split(",");
  const x = Number.parseFloat(xRaw ?? "");
  const z = Number.parseFloat(zRaw ?? "");
  if (!Number.isFinite(x) || !Number.isFinite(z)) {
    return null;
  }
  return { x, z };
}

const apiBaseUrl = window.location.origin;
const roomId = window.location.pathname.split("/").filter(Boolean)[1] ?? "demo-room";
const query = new URLSearchParams(window.location.search);
const debugEnabled = query.get("debug") === "1";
const mediaLifecycle = createMediaLifecycleDiagnostics(debugEnabled);
const sceneFitEnabled = debugEnabled && query.get("scenefit") !== "0";
const sceneMaterialDebugMode = debugEnabled ? (query.get("mat") ?? "off") : "off";
const requestedCleanSceneMode = query.get("clean") === "1";
const avatarSandboxEnabled = query.get("avatarsandbox") === "1" || query.get("avatarSandbox") === "1";
const avatarLegIkQueryOverrideEnabled = query.get("avatarik") === "1";
const avatarVrMockEnabled = debugEnabled && query.get("avatarvrmock") === "1";
const presenceXrMockEnabled = debugEnabled && query.get("xrmock") === "1";
const botMode = query.get("bot") ?? "off";
const botSpeed = Math.max(0.1, Number.parseFloat(query.get("botSpeed") ?? "1") || 1);
const botStart = parseBotStart(query.get("botStart"));
const spatialAudioQueryEnabled = query.get("spatial") !== "0";
const shareMockEnabled = query.get("sharemock") === "1";
const audioMockEnabled = debugEnabled && query.get("audiomock") === "1";
const failSpaces = query.get("failspaces") === "1";
const roomStateFaultMode = query.get("failroomstate");
const audioFaultMode = query.get("failaudio");
const faultConfig = {
  audio: (audioFaultMode === "connection_failed" ? "media_network_blocked" : audioFaultMode) as RuntimeIssue["code"] | null,
  roomState: roomStateFaultMode === "1" || roomStateFaultMode === "temporary",
  xrUnavailable: query.get("failxr") === "1"
};
type RuntimeNavigatorXr = {
  isSessionSupported?: (mode: "immersive-vr") => Promise<boolean>;
  requestSession?: (mode: "immersive-vr", options?: XRSessionInit) => Promise<XRSession>;
};
const XR_SESSION_OPTIONS: XRSessionInit = {
  optionalFeatures: ["local-floor", "bounded-floor", "layers"]
};
let participantId = getParticipantId();
const roomIdentityTab = createRoomIdentityTab(sessionStorage, roomId);
const roomReturnTab = createRoomReturnTab(sessionStorage, roomId);
// Read before anything else touches the address: the one-time portal grant code leaves the URL here.
const pendingRoomGrant = takeRoomGrant(window.location, window.history, sessionStorage, roomId);
let activeIdentityProtocolVersion: 2 | null = null;
const personalOwnerId = getPersonalOwnerId();
const displayNameFromQuery = query.get("name")?.trim() || null;
const storedDisplayName = getStoredValue(localStorage, "vrata.displayName", "noah.displayName")?.trim() || null;
let displayName = displayNameFromQuery ?? storedDisplayName ?? `Guest-${participantId.slice(0, 4)}`;
if (displayNameFromQuery) {
  localStorage.setItem("vrata.displayName", displayNameFromQuery);
}
const browserMediaCapabilities = detectBrowserMediaCapabilities({
  isSecureContext: window.isSecureContext,
  mediaDevices: navigator.mediaDevices,
  rtcPeerConnection: globalThis.RTCPeerConnection
});
const browserWebGlAvailable = Boolean(globalThis.WebGLRenderingContext || globalThis.WebGL2RenderingContext);
const browserWebSocketAvailable = typeof globalThis.WebSocket === "function";
const browserTouchInputAvailable = navigator.maxTouchPoints > 0 || "ontouchstart" in window;

const roomNameEl = mustElement<HTMLDivElement>("#room-name");
const roomTitleEl = mustElement<HTMLHeadingElement>("#meeting-room-title");
const statusLineEl = mustElement<HTMLDivElement>("#status-line");
const brandingLineEl = mustElement<HTMLDivElement>("#branding-line");
const roomStateLineEl = mustElement<HTMLDivElement>("#room-state-line");
const reportLineEl = mustElement<HTMLDivElement>("#report-line");
const diagnosticsLink = mustElement<HTMLAnchorElement>("#diagnostics-link");
const guestAccessLineEl = mustElement<HTMLDivElement>("#guest-access-line");
const presenterLineEl = mustElement<HTMLDivElement>("#presenter-line");
const compatibilityStatusEl = mustElement<HTMLDivElement>("#compatibility-status");
const guestOnboardingEl = mustElement<HTMLElement>("#guest-onboarding");
const roomAccessEndedEl = mustElement<HTMLElement>("#room-access-ended");
const guestNameInput = mustElement<HTMLInputElement>("#guest-name-input");
const guestJoinMutedCheckbox = mustElement<HTMLInputElement>("#guest-join-muted");
const guestCheckMicrophoneButton = mustElement<HTMLButtonElement>("#guest-check-microphone");
const guestEnterWithoutAudioButton = mustElement<HTMLButtonElement>("#guest-enter-without-audio");
const guestEnterRoomButton = mustElement<HTMLButtonElement>("#guest-enter-room");
const guestCompatibilityWarningEl = mustElement<HTMLDivElement>("#guest-compatibility-warning");
const guestControlsHintEl = mustElement<HTMLDivElement>("#guest-controls-hint");
const guestOnboardingStatusEl = mustElement<HTMLDivElement>("#guest-onboarding-status");
const guestEnterVrButton = mustElement<HTMLButtonElement>("#guest-enter-vr");
const leaveSpaceButton = mustElement<HTMLButtonElement>("#leave-space");
const spaceLeftEl = mustElement<HTMLElement>("#space-left");
const spaceLeftRejoinButton = mustElement<HTMLButtonElement>("#space-left-rejoin");
const roomAccessEndedBackLink = mustElement<HTMLAnchorElement>("#room-access-ended-back");
const vrReadyEl = mustElement<HTMLElement>("#vr-ready");
const vrReadyEnterButton = mustElement<HTMLButtonElement>("#vr-ready-enter");
const vrReadyStayButton = mustElement<HTMLButtonElement>("#vr-ready-stay");
const languageSelect = mustElement<HTMLSelectElement>("#language-select");
const guestLanguageSelect = mustElement<HTMLSelectElement>("#guest-language-select");
setLocale(resolveRuntimeLocale({
  stored: (() => { try { return sessionStorage.getItem(LOCALE_STORAGE_KEY); } catch { return null; } })(),
  query: query.get("lang"), cookie: document.cookie, languages: navigator.languages ?? [navigator.language]
}));
translateStaticText(document);
roomNameEl.textContent = t("room.loading");
bindLanguageSwitch(languageSelect, () => sessionStorage);
bindLanguageSwitch(guestLanguageSelect, () => sessionStorage);
// The status line keeps its source, so a language switch renders it again.
let statusSource: string | LocalizedText = { key: "status.connecting" };
onLocaleChange(() => {
  translateStaticText(document);
  setStatus(statusSource);
  updateVrButtonState();
  syncAudioControls();
  renderAudioDevices();
  syncRemoteBrowserControls();
  if (!guestOnboardingEl.hidden) renderGuestOnboarding();
  if (!roomAccessEndedEl.hidden && roomAccessEndedEl.dataset.reason) showRoomEnded(roomAccessEndedEl.dataset.reason);
});
const sceneAttributionsPanelEl = mustElement<HTMLDivElement>("#scene-attributions");
const sceneLoadingStatus = createSceneLoadingStatus(
  mustElement<HTMLElement>("#scene-loading"),
  mustElement<HTMLElement>("#scene-loading-message"),
  mustElement<HTMLProgressElement>("#scene-loading-progress")
);
const sceneAttributionsListEl = mustElement<HTMLUListElement>("#scene-attributions-list");
const spaceSelect = mustElement<HTMLSelectElement>("#space-select");
const openPersonalRoomButton = mustElement<HTMLButtonElement>("#open-personal-room");
const roomRecoveryCredential = mustElement<HTMLInputElement>("#room-recovery-credential");
const roomRecoverySubmit = mustElement<HTMLButtonElement>("#room-recovery-submit");
const roomRecoveryStatus = mustElement<HTMLElement>("#room-recovery-status");
const spaceSelectStatusEl = mustElement<HTMLDivElement>("#space-select-status");
const notesPanelEl = mustElement<HTMLDivElement>("#notes-panel");
const notesScopeSelect = mustElement<HTMLSelectElement>("#notes-scope-select");
const notesEditor = mustElement<HTMLTextAreaElement>("#notes-editor");
const notesRetrySaveButton = mustElement<HTMLButtonElement>("#notes-retry-save");
const notesStatusEl = mustElement<HTMLDivElement>("#notes-status");
const notesPreviewEl = mustElement<HTMLDivElement>("#notes-preview");
const notesVersionSelect = mustElement<HTMLSelectElement>("#notes-version-select");
const notesRestoreVersionButton = mustElement<HTMLButtonElement>("#notes-restore-version");
const notesExportMarkdownButton = mustElement<HTMLButtonElement>("#notes-export-markdown");
const notesExportJsonButton = mustElement<HTMLButtonElement>("#notes-export-json");
const notesExportRoomJsonButton = mustElement<HTMLButtonElement>("#notes-export-room-json");
const documentsPanelEl = mustElement<HTMLDivElement>("#documents-panel");
const documentUploadInput = mustElement<HTMLInputElement>("#document-upload-input");
const documentUploadButton = mustElement<HTMLButtonElement>("#document-upload-button");
const documentSelect = mustElement<HTMLSelectElement>("#document-select");
const documentDownloadButton = mustElement<HTMLButtonElement>("#document-download-button");
const documentSurfaceButton = mustElement<HTMLButtonElement>("#document-surface-button");
const documentDeleteButton = mustElement<HTMLButtonElement>("#document-delete-button");
const documentStatusEl = mustElement<HTMLDivElement>("#document-status");
const documentUploadPolicyEl = mustElement<HTMLElement>("#document-upload-policy");
const documentOperationProgressEl = mustElement<HTMLProgressElement>("#document-operation-progress");
const documentRefreshButton = mustElement<HTMLButtonElement>("#document-refresh-button");
const presentationControlsEl = mustElement<HTMLDivElement>("#presentation-controls");
const presentationPrevButton = mustElement<HTMLButtonElement>("#presentation-prev");
const presentationNextButton = mustElement<HTMLButtonElement>("#presentation-next");
const presentationPageLabel = mustElement<HTMLSpanElement>("#presentation-page-label");
const presentationLargeButton = mustElement<HTMLButtonElement>("#presentation-large");
const presentationStopButton = mustElement<HTMLButtonElement>("#presentation-stop");
const presentationThumbnailsEl = mustElement<HTMLDivElement>("#presentation-thumbnails");
const presentationStatusEl = mustElement<HTMLDivElement>("#presentation-status");
const documentMediaControlsEl = mustElement<HTMLDivElement>("#document-media-controls");
const documentMediaTitleEl = mustElement<HTMLDivElement>("#document-media-title");
const documentMediaPlayButton = mustElement<HTMLButtonElement>("#document-media-play");
const documentMediaFitButton = mustElement<HTMLButtonElement>("#document-media-fit");
const documentMediaLoopLabel = mustElement<HTMLLabelElement>("#document-media-loop-label");
const documentMediaLoopInput = mustElement<HTMLInputElement>("#document-media-loop");
const documentMediaStopButton = mustElement<HTMLButtonElement>("#document-media-stop");
const documentMediaSeekInput = mustElement<HTMLInputElement>("#document-media-seek");
const documentMediaTimeEl = mustElement<HTMLDivElement>("#document-media-time");
const documentMediaStatusEl = mustElement<HTMLDivElement>("#document-media-status");
const sceneHost = mustElement<HTMLDivElement>("#scene");
const mediaSurfaceSelect = mustElement<HTMLSelectElement>("#media-surface-select");
const joinAudioButton = mustElement<HTMLButtonElement>("#join-audio");
const leaveAudioButton = mustElement<HTMLButtonElement>("#leave-audio");
const localAudioStatus = mustElement<HTMLElement>("#local-audio-status");
const startWhiteboardButton = mustElement<HTMLButtonElement>("#start-whiteboard");
const drawWhiteboardButton = mustElement<HTMLButtonElement>("#draw-whiteboard");
const clearWhiteboardButton = mustElement<HTMLButtonElement>("#clear-whiteboard");
const stopWhiteboardButton = mustElement<HTMLButtonElement>("#stop-whiteboard");
const startMarkdownBoardButton = mustElement<HTMLButtonElement>("#start-markdown-board");
const markdownBoardControlEl = mustElement<HTMLDivElement>("#markdown-board-control");
const markdownBoardNoteText = mustElement<HTMLTextAreaElement>("#markdown-board-note-text");
const addStickyNoteButton = mustElement<HTMLButtonElement>("#add-sticky-note");
const updateStickyNoteButton = mustElement<HTMLButtonElement>("#update-sticky-note");
const moveStickyNoteButton = mustElement<HTMLButtonElement>("#move-sticky-note");
const deleteStickyNoteButton = mustElement<HTMLButtonElement>("#delete-sticky-note");
const stopMarkdownBoardButton = mustElement<HTMLButtonElement>("#stop-markdown-board");
const markdownBoardStatusEl = mustElement<HTMLDivElement>("#markdown-board-status");
const startShareButton = mustElement<HTMLButtonElement>("#start-share");
const stopShareButton = mustElement<HTMLButtonElement>("#stop-share");
const hostControlsEl = mustElement<HTMLDivElement>("#host-controls");
const hostControlsStatusEl = mustElement<HTMLDivElement>("#host-controls-status");
const lockRoomButton = mustElement<HTMLButtonElement>("#lock-room");
const unlockRoomButton = mustElement<HTMLButtonElement>("#unlock-room");
const endSessionButton = mustElement<HTMLButtonElement>("#end-session");
const remoteBrowserControlEl = mustElement<HTMLDivElement>("#remote-browser-control");
const remoteBrowserUrlInput = mustElement<HTMLInputElement>("#remote-browser-url");
const openRemoteBrowserButton = mustElement<HTMLButtonElement>("#open-remote-browser");
const takeRemoteBrowserControlButton = mustElement<HTMLButtonElement>("#take-remote-browser-control");
const releaseRemoteBrowserControlButton = mustElement<HTMLButtonElement>("#release-remote-browser-control");
const stopRemoteBrowserButton = mustElement<HTMLButtonElement>("#stop-remote-browser");
const remoteBrowserStatusEl = mustElement<HTMLDivElement>("#remote-browser-status");
const micSelect = mustElement<HTMLSelectElement>("#mic-select");
const speakerSelect = mustElement<HTMLSelectElement>("#speaker-select");
const sceneSoundsButton = mustElement<HTMLButtonElement>("#scene-sounds");
const joinMutedCheckbox = mustElement<HTMLInputElement>("#join-muted");
const micLevelFill = mustElement<HTMLDivElement>("#mic-level-fill");
const speakerLevelFill = mustElement<HTMLDivElement>("#speaker-level-fill");
const audioDeviceStatusEl = mustElement<HTMLDivElement>("#audio-device-status");
const remoteMicStatusEl = mustElement<HTMLDivElement>("#remote-mic-status");
const surfaceAudioControlEl = mustElement<HTMLDivElement>("#surface-audio-control");
const surfaceAudioCheckbox = mustElement<HTMLInputElement>("#surface-audio-enabled");
const surfaceAudioStatusEl = mustElement<HTMLDivElement>("#surface-audio-status");
const xrDebugPanelEl = mustElement<HTMLDivElement>("#xr-debug-panel");
const debugPanel = mustElement<HTMLPreElement>("#debug-panel");
const avatarSandboxPanel = mustElement<HTMLDivElement>("#avatar-sandbox-panel");
const avatarPresetSelect = mustElement<HTMLSelectElement>("#avatar-preset-select");
const avatarSandboxStatusEl = mustElement<HTMLDivElement>("#avatar-sandbox-status");
const avatarPresetLabel = mustElement<HTMLLabelElement>('label[for="avatar-preset-select"]');

const diagnosticsUrl = new URL("/diagnostics", apiBaseUrl);
diagnosticsUrl.searchParams.set("roomId", roomId);
diagnosticsLink.href = diagnosticsUrl.toString();

if (debugEnabled) {
  debugPanel.hidden = false;
  xrDebugPanelEl.hidden = false;
}

avatarSandboxPanel.hidden = !avatarSandboxEnabled;

void refreshAudioDevices().catch((error: unknown) => {
  console.error(error);
  updateAudioDeviceStatus(t("audio.devicesUnavailable"));
});
if (navigator.mediaDevices?.addEventListener) {
  navigator.mediaDevices.addEventListener("devicechange", () => {
    void refreshAudioDevices().catch((error: unknown) => {
      console.error(error);
      updateAudioDeviceStatus(t("audio.devicesUnavailable"));
    });
  });
}

const scene = new THREE.Scene();

scene.fog = new THREE.Fog(0x08111f, 12, 50);
let defaultSceneFog = scene.fog;

const camera = new THREE.PerspectiveCamera(70, window.innerWidth / window.innerHeight, 0.1, 200);
camera.position.set(0, NON_XR_CAMERA_HEIGHT, 0);

const renderer = new THREE.WebGLRenderer({ antialias: true, preserveDrawingBuffer: debugEnabled });
renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
renderer.setSize(window.innerWidth, window.innerHeight);
renderer.xr.enabled = true;
sceneHost.append(renderer.domElement);

const player = new THREE.Group();
const pitch = new THREE.Group();
const seatView = createSeatView(camera, pitch);
pitch.add(camera);
player.add(pitch);
scene.add(player);
const initialLocalPosition = { x: botStart?.x ?? 0, y: 0, z: botStart?.z ?? 6 };
const localPoseController = createLocalPoseController({
  player,
  pitch,
  initialPose: {
    position: initialLocalPosition,
    yaw: 0,
    pitch: 0
  }
});
const WHITEBOARD_PENCIL_TIP_LOCAL_Z = -0.32;
const WHITEBOARD_PENCIL_GRIP_ROTATION = new THREE.Quaternion().setFromEuler(new THREE.Euler(-Math.PI / 8, 0, 0, "XYZ"));
const xrControllers = [renderer.xr.getController(0), renderer.xr.getController(1)];
const xrControllerGrips = [renderer.xr.getControllerGrip(0), renderer.xr.getControllerGrip(1)];
const whiteboardPencils = xrControllers.map(() => {
  const pencil = new THREE.Group();
  const shaft = new THREE.Mesh(
    new THREE.CylinderGeometry(0.012, 0.012, 0.28, 10),
    new THREE.MeshBasicMaterial({ color: 0x2563eb })
  );
  shaft.rotation.x = Math.PI / 2;
  shaft.position.z = -0.12;
  const tip = new THREE.Mesh(
    new THREE.ConeGeometry(0.022, 0.07, 10),
    new THREE.MeshBasicMaterial({ color: 0x111827 })
  );
  tip.rotation.x = -Math.PI / 2;
  tip.position.z = -0.285;
  pencil.add(shaft, tip);
  pencil.visible = false;
  return pencil;
});
for (const controller of xrControllers) {
  controller.addEventListener("connected", (event) => {
    const payload = (event as { data?: { handedness?: string } }).data;
    controller.userData.handedness = payload?.handedness ?? "";
  });
  controller.addEventListener("disconnected", () => {
    controller.userData.handedness = "";
  });
  scene.add(controller);
}
for (const [index, pencil] of whiteboardPencils.entries()) {
  pencil.userData.controllerIndex = index;
  scene.add(pencil);
}
for (const grip of xrControllerGrips) {
  scene.add(grip);
}

for (const controller of xrControllers) {
  controller.addEventListener("selectstart", () => {
    if (!renderer.xr.isPresenting) {
      return;
    }
    xrSelectEventCount += 1;
    xrSelectEventPending = true;
  });
}

const hemisphereLight = new THREE.HemisphereLight(0xcbe9ff, 0x152033, 1.4);
scene.add(hemisphereLight);
const directional = new THREE.DirectionalLight(0xffffff, 1.4);
directional.position.set(5, 9, 3);
scene.add(directional);
const ambientLight = new THREE.AmbientLight(0xffffff, 1.0);
ambientLight.visible = false;
scene.add(ambientLight);

const floor = new THREE.Mesh(
  new THREE.PlaneGeometry(40, 40, 10, 10),
  new THREE.MeshStandardMaterial({ color: 0x163354, metalness: 0.1, roughness: 0.9, wireframe: false })
);
floor.rotation.x = -Math.PI / 2;
scene.add(floor);

const interactionRayView = createInteractionRayView(scene);

const seatMarkerView = createSeatMarkerViewController();
scene.add(seatMarkerView.root);

const grid = new THREE.GridHelper(40, 40, 0x5fc8ff, 0x31587f);
grid.position.y = 0.01;
scene.add(grid);

const wallMaterial = new THREE.MeshBasicMaterial({ color: 0x244266, wireframe: true, transparent: true, opacity: 0.35 });
const roomBox = new THREE.Mesh(new THREE.BoxGeometry(14, 5, 14), wallMaterial);
roomBox.position.set(0, 2.5, 0);
scene.add(roomBox);

const displaySurface = createMediaSurfaceMesh(DEBUG_SURFACE_WIDTH_M, DEBUG_SURFACE_HEIGHT_M);
applyMediaSurfaceTransform(displaySurface, DEFAULT_RUNTIME_MEDIA_SURFACES[0]!);
scene.add(displaySurface);
const remoteBrowserVrKeyboardView = createRemoteBrowserVrKeyboardView();
scene.add(remoteBrowserVrKeyboardView.root);

const whiteboardPreviewPositions = new Float32Array(WHITEBOARD_MAX_POINTS_PER_STROKE * 3);
const whiteboardPreviewGeometry = new THREE.BufferGeometry();
const whiteboardPreviewPositionAttribute = new THREE.BufferAttribute(whiteboardPreviewPositions, 3);
whiteboardPreviewPositionAttribute.setUsage(THREE.DynamicDrawUsage);
whiteboardPreviewGeometry.setAttribute("position", whiteboardPreviewPositionAttribute);
whiteboardPreviewGeometry.setDrawRange(0, 0);
const whiteboardPreviewLine = new THREE.Line(
  whiteboardPreviewGeometry,
  new THREE.LineBasicMaterial({ color: 0x2563eb, transparent: true, opacity: 0.95, depthTest: false, depthWrite: false })
);
whiteboardPreviewLine.position.z = 0.018;
whiteboardPreviewLine.renderOrder = 40;
whiteboardPreviewLine.frustumCulled = false;
whiteboardPreviewLine.visible = false;
displaySurface.add(whiteboardPreviewLine);

const mediaSurfaceViews = new Map<string, RuntimeMediaSurfaceView>();
let meetingNavigation: ReturnType<typeof createMeetingNavigationRuntime> | null = null;
for (const definition of DEFAULT_RUNTIME_MEDIA_SURFACES) {
  const view = createMediaSurfaceView(definition, definition.surfaceId === DEBUG_SURFACE_ID ? displaySurface : undefined);
  mediaSurfaceViews.set(definition.surfaceId, view);
  if (view.object.parent !== scene) {
    scene.add(view.object);
  }
}

const fallbackEnvironment: THREE.Object3D[] = [floor, grid, roomBox];

const bodyGeometry = new THREE.CapsuleGeometry(0.24, 0.8, 6, 12);
const headGeometry = new THREE.SphereGeometry(0.18, 20, 20);
const API_PRESENCE_SYNC_INTERVAL_MS = 1000;
const API_PRESENCE_REFRESH_INTERVAL_MS = 1000;
const XR_REMOTE_BROWSER_SCROLL_AXIS_THRESHOLD = 0.22;
const XR_REMOTE_BROWSER_SCROLL_INTERVAL_MS = 80;
const XR_REMOTE_BROWSER_SCROLL_DELTA_PX = 360;
const XR_REMOTE_BROWSER_KEYBOARD_RAY_END_OFFSET_M = 0.03;
const REMOTE_BROWSER_HOVER_MOVE_INTERVAL_MS = 50;

const keyState: Record<string, boolean> = {};
let pointerActive = false;
let whiteboardPointerActive = false;
let remoteBrowserPointerActive = false;
let whiteboardDrawToolActive = false;
let xrWhiteboardPointerActive = false;
let lastXrWhiteboardHit: ResolvedSurfaceHit | null = null;
let xrRemoteBrowserPointerActive = false;
let lastXrRemoteBrowserHit: ResolvedSurfaceHit | null = null;
let lastXrRemoteBrowserScrollAtMs = 0;
let remoteBrowserVrKeyboardOpen = false;
let remoteBrowserVrKeyboardPress: RemoteBrowserVrKeyboardHit | null = null;
let lastRemoteBrowserHoverMoveAtMs = 0;
let pointerMovedSinceDown = false;
let suppressPointerClick = false;
let pointerHoveringScene = false;
let pointerDownAtMs = 0;
let pointerDownClientX = 0;
let pointerDownClientY = 0;
let livekitRoom: Room | null = null;
let mediaRoomTransitionInFlight = false;
const mediaAudioAction = createMediaActionBarrier();
const microphonePublicationOperation = createMicrophonePublication(() =>
  spaceLeaving || sessionControlBlocked || roomPageSuspended ? null : livekitRoom);
let audioSessionJoined = false;
let audioDisabling = false;
let audioReconnecting = false;
let microphoneAwaitingPublication = false;
let audioConnectionLost = false;
let voicePlaybackDisabled = false;
let audioFeedback: LocalizedText | null = null;
let passiveMediaRequired = false;
let microphoneWanted = false;
let microphoneEnabled = false;
let xrTurnCooldown = 0;
let xrTurnArmed = true;
let mobileTouchActive = false;
let mobileTouchIdentifier: number | null = null;
let mobileTouchZone: TouchControlZone | null = null;
let mobileTouchMovedSinceStart = false;
let mobileTouchStartClientX = 0;
let mobileTouchStartClientY = 0;
let mobileTouchLastClientX = 0;
let mobileTouchLastClientY = 0;
const mobileTouchVector = { x: 0, z: 0 };
let diagnosticsAccumulator = 0;
let latestMode: PresenceState["mode"] = presenceXrMockEnabled ? "vr" : resolveJoinMode(navigator.userAgent);

const screenShareRuntimeByObjectId = new Map<string, ScreenShareRuntimeEntry>();
const remoteBrowserVideoByObjectId = new Map<string, RemoteBrowserVideoEntry>();
let lastScreenShareStoppedAtMs = 0;
let mediaRoomReady = false;
let mediaDiagnosticsTransports: WebRtcStatsTransport[] = [];
const mediaTransportDiagnosticsRooms = new WeakSet<Room>();
let surfaceMediaRoomPromise: Promise<void> | null = null;
const mediaRoomIdleDisconnectScheduler = createMediaRoomIdleScheduler<Room, number>({
  delayMs: 10000,
  setTimer: (callback, delayMs) => window.setTimeout(callback, delayMs),
  clearTimer: (timer) => window.clearTimeout(timer)
});
let roomStateClient: RoomStateClient | null = null;
let roomStateSocketDeadlineMs: number | null = null;
let roomStateAccessToken = "";
const roomPluginTokenBound = new RoomPluginTokenBound();
let roomStateConnected = false;
let roomStateConnectionGeneration = 0;
let latestRealtimeParticipants: PresenceState[] = [];
let latestFallbackParticipants: PresenceState[] = [];
const retainedDisplayTextures = new Set<THREE.Texture>();
const {
  applySurfaceTexture,
  getSurfaceTextureDebugId,
  sampleMediaSurfaceTexture
} = createMediaSurfaceTextureController({ mediaSurfaceViews, retainedDisplayTextures });
let lastApiPresenceSyncAtMs = 0;
let lastApiPresenceRefreshAtMs = 0;
let apiPresenceSyncInFlight = false;
let apiPresenceRefreshInFlight = false;
let roomStateReconnectTimer: number | null = null;
let seatReclaimRetryTimer: number | null = null;
let xrSelectPressedLastFrame = false;
let xrSelectEventPending = false;
let xrSelectEventCount = 0;
let xrRayVisibleLatched = false;
const { markXrTelemetry, reportXrTelemetry } = createXrTelemetryReporter({
  fetch, sessionGate: runtimeSessionGate,
  apiBaseUrl, roomId, renderer, avatarVrMockEnabled, localPoseController,
  get participantId() { return participantId; },
  get roomStateAccessToken() { return roomStateAccessToken; },
  get syntheticXrState() { return syntheticXrState; },
  get xrSelectEventCount() { return xrSelectEventCount; },
  get debugState() { return debugState; }
});
let audioContext: AudioContext | null = null;
let spatialAudioServerEnabled = true;
let spatialAudioRoomEnabled = true;
let spatialAudioFallbackReason: string | null = null;
let syntheticXrState: {
  rightController: { x: number; y: number; z: number };
  rightGrip: { x: number; y: number; z: number } | null;
  leftGrip?: { x: number; y: number; z: number } | null;
  leftGripOrientation?: import("./avatar/avatar-xr-hands.js").AvatarHandOrientation;
  rightGripOrientation?: import("./avatar/avatar-xr-hands.js").AvatarHandOrientation;
  rayDirection: { x: number; y: number; z: number };
  axes: { moveX: number; moveY: number; turnX: number; turnY: number };
  triggerPressed: boolean;
  gripPressed: boolean;
  menuPressed: boolean;
  rayVisible: boolean;
} | null = null;
let activeSceneBundleRoot: THREE.Object3D | null = null;
let activeSceneEffects: import("./scene-effects.js").SceneEffects | undefined;
const sceneSwitches = createSceneSwitchRuntime({
  canActivate: () => !sessionControlBlocked && roomStateConnected,
  role: () => debugState.access.role,
  isRoomAdministrator: () => isRoomAdministrator(),
  send: command => { if (roomStateClient) sendSceneEffectSwitch(roomStateClient, command); }
});
let sceneSoundsRequested = false;
let avatarSandboxRegistry: ReturnType<typeof createAvatarRegistry> | null = null;
let localAvatarController: LocalAvatarController | null = null;
let roomMirror: ReturnType<typeof createRoomMirror> | null = null;
scene.onBeforeRender = (activeRenderer, _scene, viewer) => {
  roomMirror?.render(activeRenderer, viewer, localAvatarController?.setReflectionView);
};
let avatarRoomAssets: AvatarRoomAssets | null = null;
let localAvatarBoot: AbortController | null = null;
let localBodyMesh: THREE.Mesh | null = null;
let localHeadMesh: THREE.Mesh | null = null;
const seatingController = createSeatingController({ participantId });
let lastAppliedSeatLockId: string | null = null;
let lastRuntimeFrameContext: RuntimeFrameContext | null = null;
const localAvatarHandFrameCache = new WeakMap<RuntimeFrameContext, LocalAvatarHandFrameResult | null>();
const interactionCommandPlanner = createInteractionCommandPlanner();
let forcedTestInteractionRay: THREE.Ray | null = null;
let forcedTestInteractionSeatId: string | null = null;
let forcedTestSeatId: string | null = null;
let sceneTeleportFloorY = 0;
let sceneFloorAreas: SceneFloorArea[] | undefined;
let pickFloorLink: ReturnType<typeof createFloorLinkPicker>;
let lastStandingFloorY = 0;
let pendingStandingExit: Vector3Like | undefined;

function interactionFloorY(): number {
  if (!sceneFloorAreas) return sceneTeleportFloorY;
  return sceneSeatAnchorMap.get(getCurrentSeatId() ?? "")?.position.y ?? lastStandingFloorY;
}
let sceneSeatAnchors: SceneBundleSeatAnchor[] = [];
let sceneSeatAnchorMap = createSeatAnchorReadModel([]).anchorMap;
// The scene's entry point is the safe place to stand after leaving a seat.
let sceneEntryPoint: { x: number; y: number; z: number } | null = null;
const standUpButton = document.querySelector<HTMLButtonElement>("#stand-up")!;
let sceneAnchorsReady = true;
let roomSeatOccupancy: Record<string, string> = {};
let roomMediaObjects: RoomMediaObjectsState | null = null;
let selectedMediaSurfaceId = DEBUG_SURFACE_ID;
let selectedMediaSurfaceExplicitly = false;
const {
  activeMediaObjectForSurface,
  activeMediaObjectIdForSurface,
  activeScreenShareObjectForSurface,
  activeWhiteboardObjectForSurface,
  activeMarkdownBoardObjectForSurface,
  activeRemoteBrowserObjectForSurface,
  activePdfPresentationObjectForSurface,
  activeImageViewerObjectForSurface,
  activeVideoPlayerObjectForSurface,
  findActiveScreenShareObject,
  findActiveMarkdownBoardObject,
  findActiveRemoteBrowserObject,
  findRemoteBrowserObjectNeedingLiveKitRoom,
  findScreenShareObjectNeedingLiveKitRoom,
  currentWhiteboardObject,
  currentMarkdownBoardObject,
  currentRemoteBrowserObject,
  currentPdfPresentationObject,
  currentImageViewerObject,
  currentVideoPlayerObject,
  activeWhiteboardObjects,
  activeMarkdownBoardObjects,
  activeRemoteBrowserObjects,
  activePdfPresentationObjects
} = createMediaObjectQueries({
  get roomMediaObjects() { return roomMediaObjects; },
  get selectedMediaSurfaceId() { return selectedMediaSurfaceId; },
  get participantId() { return participantId; },
  mediaSurfaceViews
});
const {
  remoteBrowserVideoEntryForObject,
  remoteBrowserVideoEntryForTrack,
  createRemoteBrowserVideoTexture,
  moveRemoteBrowserVideoEntryToSurface,
  detachRemoteBrowserVideoEntry,
  syncRemoteBrowserVideoRuntimeWithObjects,
  startRemoteBrowserExternalVideoFrameDiagnostics,
  createRemoteBrowserExternalVideoDebugSnapshot
} = createRemoteBrowserVideoRuntime({
  remoteBrowserVideoByObjectId,
  retainedDisplayTextures,
  mediaSurfaceViews,
  getMediaSurfaceView,
  applySurfaceTexture,
  activeRemoteBrowserObjectForSurface,
  getRemoteBrowserRuntime,
  reconcileMediaRoomIdleDisconnect,
  get roomMediaObjects() { return roomMediaObjects; },
  get livekitRoom() { return livekitRoom; }
});
const mediaSurfaceCommands = createMediaSurfaceCommandClient({
  get participantId() { return participantId; },
  getClient: () => roomStateClient,
  isConnected: () => roomStateConnected,
  createConnectionError: () => createFaultError("ConnectionError", "room_state_failed")
});
const deferredScreenShareStops = createDeferredMediaStopQueue({
  session: screenShareStopSession,
  connection: showSession,
  connected: hasStopTransport,
  participantId: () => participantId,
  activeObject: surfaceId => activeMediaObjectForSurface(surfaceId),
  hasStopAuthority,
  revisionSupported: () => surfaceStopRevisionSupported,
  send: async (objectId, surfaceId, revision) => {
    const result = await mediaSurfaceCommands.stopScreenShareObject(objectId, surfaceId, revision);
    return result.blockedReason === "revision-mismatch" && result.revision != null && result.revision !== revision ? "retry" : "done";
  },
  scheduleRetry: callback => { window.setTimeout(callback, 500); }
});
const whiteboardRuntimes = new Map<string, ReturnType<typeof createWhiteboardObjectRuntime>>();
const markdownBoardRuntimes = new Map<string, ReturnType<typeof createMarkdownBoardObjectRuntime>>();
const remoteBrowserRuntimes = new Map<string, ReturnType<typeof createRemoteBrowserObjectRuntime>>();
const pdfPresentationRuntimes = new Map<string, ReturnType<typeof createPdfPresentationObjectRuntime>>();
const imageViewerRuntimes = new Map<string, ReturnType<typeof createImageViewerObjectRuntime>>();
const videoPlayerRuntimes = new Map<string, ReturnType<typeof createVideoPlayerObjectRuntime>>();
let mediaSurfaceRuntimeResetCount = 0;
let lastMediaSurfaceRuntimeResetIds: string[] = [];
let lastMediaSurfaceRuntimeResetIdsWithCachedRuntimes: string[] = [];
let roomStateServerOffsetMs = 0;

function getFallbackMediaSurfaceView(): RuntimeMediaSurfaceView {
  const selected = mediaSurfaceViews.get(selectedMediaSurfaceId);
  const debug = mediaSurfaceViews.get(DEBUG_SURFACE_ID);
  const first = mediaSurfaceViews.values().next().value as RuntimeMediaSurfaceView | undefined;
  const view = selected ?? debug ?? first;
  if (!view) {
    throw new Error("missing_runtime_media_surface");
  }
  return view;
}

function releaseSurfaceCanvasRuntime(
  surfaceId: string,
  runtime: { texture: THREE.Texture; ownsTexture(texture: THREE.Texture | null | undefined): boolean },
  dispose: () => void
): void {
  const material = mediaSurfaceViews.get(surfaceId)?.object.material;
  releaseMediaCanvasRuntime({
    currentTexture: material instanceof THREE.MeshBasicMaterial ? material.map : null,
    ownsTexture: (texture) => runtime.ownsTexture(texture),
    clearOwnedTexture: () => applySurfaceTexture(surfaceId, null),
    dispose: () => {
      retainedDisplayTextures.delete(runtime.texture);
      dispose();
    }
  });
}

function closeMediaSurfaceRuntimes(surfaceId: string): boolean {
  const hadCachedRuntime = whiteboardRuntimes.has(surfaceId)
    || markdownBoardRuntimes.has(surfaceId)
    || remoteBrowserRuntimes.has(surfaceId)
    || pdfPresentationRuntimes.has(surfaceId)
    || imageViewerRuntimes.has(surfaceId)
    || videoPlayerRuntimes.has(surfaceId)
    || Array.from(screenShareRuntimeByObjectId.values()).some((entry) => entry.surfaceId === surfaceId)
    || Array.from(remoteBrowserVideoByObjectId.values()).some((entry) => entry.surfaceId === surfaceId)
    || mediaSurfaceAudioNodes.has(surfaceId)
    || Boolean(mediaSurfaceViews.get(surfaceId)?.object.material.map);
  for (const entry of Array.from(screenShareRuntimeByObjectId.values())) {
    if (entry.surfaceId === surfaceId) {
      detachScreenShareEntry(entry);
    }
  }
  for (const entry of Array.from(remoteBrowserVideoByObjectId.values())) {
    if (entry.surfaceId === surfaceId) {
      detachRemoteBrowserVideoEntry(entry);
    }
  }
  disconnectMediaSurfaceAudioTrack(surfaceId);

  const whiteboardRuntime = whiteboardRuntimes.get(surfaceId);
  if (whiteboardRuntime) {
    releaseSurfaceCanvasRuntime(surfaceId, whiteboardRuntime, () => whiteboardRuntime.close());
  }
  whiteboardRuntimes.delete(surfaceId);
  const markdownRuntime = markdownBoardRuntimes.get(surfaceId);
  if (markdownRuntime) {
    releaseSurfaceCanvasRuntime(surfaceId, markdownRuntime, () => markdownRuntime.close());
  }
  markdownBoardRuntimes.delete(surfaceId);
  const remoteBrowserRuntime = remoteBrowserRuntimes.get(surfaceId);
  if (remoteBrowserRuntime) {
    releaseSurfaceCanvasRuntime(surfaceId, remoteBrowserRuntime, () => remoteBrowserRuntime.dispose());
  }
  remoteBrowserRuntimes.delete(surfaceId);
  const pdfRuntime = pdfPresentationRuntimes.get(surfaceId);
  if (pdfRuntime) {
    releaseSurfaceCanvasRuntime(surfaceId, pdfRuntime, () => { void pdfRuntime.close(); });
  }
  pdfPresentationRuntimes.delete(surfaceId);
  const imageRuntime = imageViewerRuntimes.get(surfaceId);
  if (imageRuntime) {
    releaseSurfaceCanvasRuntime(surfaceId, imageRuntime, () => imageRuntime.close());
  }
  imageViewerRuntimes.delete(surfaceId);
  const videoRuntime = videoPlayerRuntimes.get(surfaceId);
  if (videoRuntime) {
    releaseSurfaceCanvasRuntime(surfaceId, videoRuntime, () => videoRuntime.close());
  }
  videoPlayerRuntimes.delete(surfaceId);
  return hadCachedRuntime;
}

function configureRuntimeMediaSurfaces(sceneSurfaces?: SceneBundleMediaSurface[]): void {
  const definitions = sceneSurfaces?.length
    ? sceneSurfaces.map((surface) => runtimeMediaSurfaceDefinitionFromScene(surface))
    : DEFAULT_RUNTIME_MEDIA_SURFACES;
  const nextSurfaceIds = new Set(definitions.map((definition) => definition.surfaceId));
  const resetSurfaceIds: string[] = [];
  const resetSurfaceIdsWithCachedRuntimes: string[] = [];

  for (const [surfaceId, view] of Array.from(mediaSurfaceViews)) {
    if (nextSurfaceIds.has(surfaceId)) {
      continue;
    }
    if (closeMediaSurfaceRuntimes(surfaceId)) {
      resetSurfaceIdsWithCachedRuntimes.push(surfaceId);
    }
    resetSurfaceIds.push(surfaceId);
    if (whiteboardPreviewLine.parent === view.object) {
      whiteboardPreviewLine.visible = false;
      displaySurface.add(whiteboardPreviewLine);
    }
    scene.remove(view.object);
    view.object.visible = false;
    mediaSurfaceViews.delete(surfaceId);
    if (view.object !== displaySurface) {
      view.object.geometry.dispose();
      view.object.material.dispose();
    }
  }

  for (const definition of definitions) {
    const existing = mediaSurfaceViews.get(definition.surfaceId);
    if (existing) {
      if (mediaSurfaceDimensionsChanged(existing, definition)) {
        if (closeMediaSurfaceRuntimes(definition.surfaceId)) {
          resetSurfaceIdsWithCachedRuntimes.push(definition.surfaceId);
        }
        resetSurfaceIds.push(definition.surfaceId);
      }
      updateMediaSurfaceView(existing, definition);
      if (existing.object.parent !== scene) {
        scene.add(existing.object);
      }
      continue;
    }
    const view = createMediaSurfaceView(definition, definition.surfaceId === DEBUG_SURFACE_ID ? displaySurface : undefined);
    mediaSurfaceViews.set(definition.surfaceId, view);
    if (view.object.parent !== scene) {
      scene.add(view.object);
    }
  }

  if (!selectedMediaSurfaceExplicitly && !mediaSurfaceViews.has(selectedMediaSurfaceId)) {
    selectedMediaSurfaceId = definitions[0]?.surfaceId ?? DEBUG_SURFACE_ID;
  }
  if (resetSurfaceIds.length > 0) {
    mediaSurfaceRuntimeResetCount += resetSurfaceIds.length;
  }
  lastMediaSurfaceRuntimeResetIds = resetSurfaceIds;
  lastMediaSurfaceRuntimeResetIdsWithCachedRuntimes = resetSurfaceIdsWithCachedRuntimes;
  syncMediaObjectsDebugState();
  ensureSurfaceLiveKitRoom();
  syncRemoteBrowserLiveKitTracks();
  syncScreenShareLiveKitTracks();
  reconcileMediaRoomIdleDisconnect(livekitRoom, "media_surfaces_reconciled_idle");
}

function getWhiteboardRuntime(surfaceId: string): ReturnType<typeof createWhiteboardObjectRuntime> {
  const existing = whiteboardRuntimes.get(surfaceId);
  if (existing) {
    return existing;
  }
  const surface = getMediaSurfaceView(surfaceId);
  const runtime = createWhiteboardObjectRuntime({
    participantId,
    surfaceId,
    widthPx: surface.widthPx,
    heightPx: surface.heightPx,
    getPermissions: () => debugState.access.permissions,
    getLatestObject: (targetSurfaceId) => activeWhiteboardObjectForSurface(targetSurfaceId),
    patchObject: (objectId, targetSurfaceId, expectedRevision, patch) => mediaSurfaceCommands.patchWhiteboardObject(objectId, targetSurfaceId, expectedRevision, patch),
    applyTexture: (texture) => applySurfaceTexture(surfaceId, texture),
    applyPreview: (stroke) => applyWhiteboardPreviewOverlay(surfaceId, stroke),
    onBlocked: (blockedReason, errorCode) => {
      debugState.mediaObjects.blockedReason = blockedReason;
      debugState.whiteboard.errorCode = errorCode;
    }
  });
  whiteboardRuntimes.set(surfaceId, runtime);
  retainedDisplayTextures.add(runtime.texture);
  return runtime;
}

function getMarkdownBoardRuntime(surfaceId: string): ReturnType<typeof createMarkdownBoardObjectRuntime> {
  const existing = markdownBoardRuntimes.get(surfaceId);
  if (existing) {
    return existing;
  }
  const surface = getMediaSurfaceView(surfaceId);
  const runtime = createMarkdownBoardObjectRuntime({
    participantId,
    surfaceId,
    widthPx: surface.widthPx,
    heightPx: surface.heightPx,
    getPermissions: () => debugState.access.permissions,
    applyTexture: (texture) => applySurfaceTexture(surfaceId, texture)
  });
  markdownBoardRuntimes.set(surfaceId, runtime);
  retainedDisplayTextures.add(runtime.texture);
  return runtime;
}

function getRemoteBrowserRuntime(surfaceId: string): ReturnType<typeof createRemoteBrowserObjectRuntime> {
  const existing = remoteBrowserRuntimes.get(surfaceId);
  if (existing) {
    return existing;
  }
  const surface = getMediaSurfaceView(surfaceId);
  const runtime = createRemoteBrowserObjectRuntime({
    apiBaseUrl,
    roomId,
    participantId,
    getSessionToken: () => roomStateAccessToken,
    surfaceId,
    widthPx: surface.widthPx,
    heightPx: surface.heightPx,
    getPermissions: () => debugState.access.permissions,
    getLatestObject: (targetSurfaceId) => activeRemoteBrowserObjectForSurface(targetSurfaceId),
    patchObject: (objectId, targetSurfaceId, expectedRevision, patch) => mediaSurfaceCommands.patchRemoteBrowserObject(objectId, targetSurfaceId, expectedRevision, patch),
    isExternalVideoActive: (object) => Boolean(remoteBrowserVideoEntryForObject(object.objectId)?.element),
    applyTexture: (texture) => applySurfaceTexture(surfaceId, texture),
    onBlocked: (blockedReason, errorCode) => {
      debugState.mediaObjects.blockedReason = blockedReason;
      debugState.remoteBrowser.errorCode = errorCode as RemoteBrowserErrorCode | string | null;
    }
  });
  remoteBrowserRuntimes.set(surfaceId, runtime);
  retainedDisplayTextures.add(runtime.texture);
  return runtime;
}

function getPdfPresentationRuntime(surfaceId: string): ReturnType<typeof createPdfPresentationObjectRuntime> {
  const existing = pdfPresentationRuntimes.get(surfaceId);
  if (existing) {
    return existing;
  }
  const surface = getMediaSurfaceView(surfaceId);
  const runtime = createPdfPresentationObjectRuntime({
    surfaceId,
    widthPx: surface.widthPx,
    heightPx: surface.heightPx,
    loadDocumentBytes: (documentId) => fetchRoomDocumentPresentation(apiBaseUrl, roomId, documentId, roomStateAccessToken),
    applyTexture: (texture) => applySurfaceTexture(surfaceId, texture),
    applyDisplayMode: (mode) => surface.object.scale.set(mode === "large" ? 1.28 : 1, mode === "large" ? 1.28 : 1, 1),
    onStatus: (message, nextErrorCode) => {
      presentationStatusEl.textContent = message;
      debugState.pdfPresentation.errorCode = nextErrorCode;
    }
  });
  pdfPresentationRuntimes.set(surfaceId, runtime);
  retainedDisplayTextures.add(runtime.texture);
  return runtime;
}

function getImageViewerRuntime(surfaceId: string): ReturnType<typeof createImageViewerObjectRuntime> {
  const existing = imageViewerRuntimes.get(surfaceId);
  if (existing) return existing;
  const surface = getMediaSurfaceView(surfaceId);
  const runtime = createImageViewerObjectRuntime({
    surfaceId,
    widthPx: surface.widthPx,
    heightPx: surface.heightPx,
    loadContent: (documentId) => fetchRoomDocumentMediaContent(apiBaseUrl, roomId, documentId, roomStateAccessToken),
    applyTexture: (texture) => applySurfaceTexture(surfaceId, texture),
    onStatus: (message) => { documentMediaStatusEl.textContent = message; }
  });
  imageViewerRuntimes.set(surfaceId, runtime);
  retainedDisplayTextures.add(runtime.texture);
  return runtime;
}

function getVideoPlayerRuntime(surfaceId: string): ReturnType<typeof createVideoPlayerObjectRuntime> {
  const existing = videoPlayerRuntimes.get(surfaceId);
  if (existing) return existing;
  const surface = getMediaSurfaceView(surfaceId);
  const runtime = createVideoPlayerObjectRuntime({
    surfaceId,
    widthPx: surface.widthPx,
    heightPx: surface.heightPx,
    loadContent: (documentId) => fetchRoomDocumentMediaContent(apiBaseUrl, roomId, documentId, roomStateAccessToken),
    getAudioEnabled: () => roomMediaObjects?.surfaces[surfaceId]?.mediaAudioEnabled ?? false,
    applyTexture: (texture) => applySurfaceTexture(surfaceId, texture),
    onStatus: (message) => { documentMediaStatusEl.textContent = message; }
  });
  videoPlayerRuntimes.set(surfaceId, runtime);
  retainedDisplayTextures.add(runtime.texture);
  return runtime;
}

function planActiveMediaCanvasRuntimes(): MediaCanvasRuntimeAllocation[] {
  return planMediaCanvasRuntimeAllocations(Array.from(mediaSurfaceViews.values()).map((surface) => ({
    surfaceId: surface.surfaceId,
    widthPx: surface.widthPx,
    heightPx: surface.heightPx,
    activeObjectType: activeMediaObjectForSurface(surface.surfaceId)?.type ?? null
  })));
}

function allocateActiveMediaCanvasRuntimes(plan: readonly MediaCanvasRuntimeAllocation[]): void {
  allocatePlannedMediaCanvasRuntimes(plan, {
    whiteboard: ({ surfaceId }) => { getWhiteboardRuntime(surfaceId); },
    "markdown-board": ({ surfaceId }) => { getMarkdownBoardRuntime(surfaceId); },
    "remote-browser": ({ surfaceId }) => { getRemoteBrowserRuntime(surfaceId); }
  });
}

function syncWhiteboardSurfaceTextures(plan: readonly MediaCanvasRuntimeAllocation[]): void {
  const plannedSurfaceIds = new Set(plan.filter((allocation) => allocation.kind === "whiteboard").map((allocation) => allocation.surfaceId));
  const activeSurfaceIds = new Set<string>();
  for (const object of activeWhiteboardObjects()) {
    if (!plannedSurfaceIds.has(object.surfaceId)) {
      continue;
    }
    activeSurfaceIds.add(object.surfaceId);
    whiteboardRuntimes.get(object.surfaceId)?.render(object.state);
  }
  for (const [surfaceId, runtime] of whiteboardRuntimes) {
    if (!activeSurfaceIds.has(surfaceId)) {
      releaseSurfaceCanvasRuntime(surfaceId, runtime, () => runtime.close());
      whiteboardRuntimes.delete(surfaceId);
    }
  }
}

function syncMarkdownBoardSurfaceTextures(plan: readonly MediaCanvasRuntimeAllocation[]): void {
  const plannedSurfaceIds = new Set(plan.filter((allocation) => allocation.kind === "markdown-board").map((allocation) => allocation.surfaceId));
  const activeSurfaceIds = new Set<string>();
  for (const object of activeMarkdownBoardObjects()) {
    if (!plannedSurfaceIds.has(object.surfaceId)) {
      continue;
    }
    activeSurfaceIds.add(object.surfaceId);
    markdownBoardRuntimes.get(object.surfaceId)?.render(object.state);
  }
  for (const [surfaceId, runtime] of markdownBoardRuntimes) {
    if (activeSurfaceIds.has(surfaceId)) {
      continue;
    }
    releaseSurfaceCanvasRuntime(surfaceId, runtime, () => runtime.close());
    markdownBoardRuntimes.delete(surfaceId);
  }
}

function syncRemoteBrowserSurfaceTextures(plan: readonly MediaCanvasRuntimeAllocation[]): void {
  const plannedSurfaceIds = new Set(plan.filter((allocation) => allocation.kind === "remote-browser").map((allocation) => allocation.surfaceId));
  const activeSurfaceIds = new Set<string>();
  syncRemoteBrowserVideoRuntimeWithObjects();
  for (const object of activeRemoteBrowserObjects()) {
    if (!plannedSurfaceIds.has(object.surfaceId)) {
      continue;
    }
    activeSurfaceIds.add(object.surfaceId);
    remoteBrowserRuntimes.get(object.surfaceId)?.sync(object);
  }
  for (const [surfaceId, runtime] of remoteBrowserRuntimes) {
    if (activeSurfaceIds.has(surfaceId)) {
      continue;
    }
    releaseSurfaceCanvasRuntime(surfaceId, runtime, () => runtime.dispose());
    remoteBrowserRuntimes.delete(surfaceId);
  }
}

function syncPdfPresentationSurfaceTextures(): void {
  const activeSurfaceIds = new Set<string>();
  for (const object of activePdfPresentationObjects()) {
    if (!mediaSurfaceViews.has(object.surfaceId)) continue;
    activeSurfaceIds.add(object.surfaceId);
    getPdfPresentationRuntime(object.surfaceId).sync(object);
  }
  for (const [surfaceId, runtime] of pdfPresentationRuntimes) {
    if (activeSurfaceIds.has(surfaceId)) continue;
    runtime.clear();
    const material = getMediaSurfaceView(surfaceId).object.material;
    if (material instanceof THREE.MeshBasicMaterial && runtime.ownsTexture(material.map)) {
      applySurfaceTexture(surfaceId, null);
    }
  }
}

function syncDocumentMediaSurfaceTextures(): void {
  const activeImageSurfaces = new Set<string>();
  const activeVideoSurfaces = new Set<string>();
  if (roomMediaObjects) {
    for (const surfaceId of Object.keys(roomMediaObjects.surfaces)) {
      const image = activeImageViewerObjectForSurface(surfaceId);
      if (image && mediaSurfaceViews.has(surfaceId)) {
        activeImageSurfaces.add(surfaceId);
        getImageViewerRuntime(surfaceId).sync(image);
      }
      const video = activeVideoPlayerObjectForSurface(surfaceId);
      if (video && mediaSurfaceViews.has(surfaceId)) {
        activeVideoSurfaces.add(surfaceId);
        getVideoPlayerRuntime(surfaceId).sync(video);
      }
    }
  }
  for (const [surfaceId, runtime] of imageViewerRuntimes) {
    if (activeImageSurfaces.has(surfaceId)) continue;
    runtime.clear();
    const material = getMediaSurfaceView(surfaceId).object.material;
    if (material instanceof THREE.MeshBasicMaterial && runtime.ownsTexture(material.map)) applySurfaceTexture(surfaceId, null);
  }
  for (const [surfaceId, runtime] of videoPlayerRuntimes) {
    if (activeVideoSurfaces.has(surfaceId)) continue;
    runtime.clear();
    const material = getMediaSurfaceView(surfaceId).object.material;
    if (material instanceof THREE.MeshBasicMaterial && runtime.ownsTexture(material.map)) applySurfaceTexture(surfaceId, null);
  }
  const activeVideo = currentVideoPlayerObject();
  const activeImage = activeVideo ? null : currentImageViewerObject();
  const videoDebug = activeVideo ? getVideoPlayerRuntime(activeVideo.surfaceId).createDebugSnapshot() : null;
  const imageDebug = activeImage ? getImageViewerRuntime(activeImage.surfaceId).createDebugSnapshot() : null;
  debugState.documentMedia = {
    kind: activeVideo ? "video" : activeImage ? "image" : null,
    surfaceId: videoDebug?.surfaceId ?? imageDebug?.surfaceId ?? selectedMediaSurfaceId,
    objectId: videoDebug?.objectId ?? imageDebug?.objectId ?? null,
    documentId: videoDebug?.documentId ?? imageDebug?.documentId ?? null,
    renderState: imageDebug?.renderState ?? (activeVideo ? "ready" : "idle"),
    playbackState: videoDebug?.playbackState ?? "paused",
    actualPositionMs: videoDebug?.actualPositionMs ?? 0,
    driftMs: videoDebug?.driftMs ?? 0,
    correctionMode: videoDebug?.correctionMode ?? "none",
    muted: videoDebug?.muted ?? true,
    errorCode: videoDebug?.errorCode ?? imageDebug?.errorCode ?? null
  };
}

function updateVideoPlayerSurfaces(): void {
  const serverNowMs = Date.now() + roomStateServerOffsetMs;
  for (const runtime of videoPlayerRuntimes.values()) runtime.update(serverNowMs);
}

let surfaceAudioCommandPending = false;
let surfaceAudioPendingEnabled: boolean | null = null;
const pointerNdc = new THREE.Vector2(0, 0);
const interactionRaycaster = new THREE.Raycaster();
const xrMenuView = createXrMenuView();
scene.add(xrMenuView.group);
let xrMenuState = createXrMenuState();
const avatarPicker = createAvatarPicker({
  trigger: mustElement<HTMLButtonElement>("#open-avatar-picker"),
  dialog: mustElement<HTMLDialogElement>("#avatar-picker"),
  optionsElement: mustElement("#avatar-picker-options"),
  selectedAvatarId: () => localAvatarController?.selectedAvatarId ?? null,
  onOpen: () => {
    clearRuntimeKeyboardState(keyState);
    resetMobileTouchInput();
    pointerActive = false;
    clearInteractionVisuals();
  },
  select: selectLocalAvatarPreset
});
const surfaceInputRaycaster = new THREE.Raycaster();
const remoteBrowserVrKeyboardRaycaster = new THREE.Raycaster();
const cameraWorldPosition = new THREE.Vector3();
const forcedInteractionDirection = new THREE.Vector3();
const avatarOutboundPublisher = createAvatarOutboundPublisher();
let lastAvatarMove = { x: 0, z: 0 };
let lastAvatarTurnRate = 0;
let currentBotMove = { x: 0, z: 0 };
let surfaceInputSeq = 0;
let lastAvatarXrInputProfile: string | null = null;
let lastAvatarPoseSentAtMs = 0;
let preferredMicDeviceId = getStoredValue(localStorage, "vrata.audioinput", "noah.audioinput") ?? "default";
let preferredSpeakerDeviceId = getStoredValue(localStorage, "vrata.audiooutput", "noah.audiooutput") ?? "default";
const templatePreferences = createRoomTemplatePreferences(roomId, {
  read: (key, legacyKey) => getStoredValue(localStorage, key, legacyKey),
  write: (key, value) => localStorage.setItem(key, value)
});
let joinMutedPreference = templatePreferences.joinMuted();
const notesState = createNotesRuntimeState(templatePreferences.notesScope());
let roomDocuments: RuntimeDocumentRecord[] = [];
let selectedDocumentId = getStoredValue(localStorage, `vrata.documents.selected.${roomId}`, `noah.documents.selected.${roomId}`) ?? "";
let presentationActionInFlight = false;
joinMutedCheckbox.checked = joinMutedPreference;
guestJoinMutedCheckbox.checked = templatePreferences.joinMuted(true);
notesScopeSelect.value = notesState.activeNotesScope;
notesEditor.disabled = true;
notesScopeSelect.disabled = true;
notesVersionSelect.disabled = true;
notesRestoreVersionButton.disabled = true;
notesExportMarkdownButton.disabled = true;
notesExportJsonButton.disabled = true;
notesExportRoomJsonButton.disabled = true;
documentUploadInput.disabled = true;
documentUploadButton.disabled = true;
documentSelect.disabled = true;
documentDownloadButton.disabled = true;
documentSurfaceButton.disabled = true;
documentDeleteButton.disabled = true;
presentationPrevButton.disabled = true;
presentationNextButton.disabled = true;
presentationLargeButton.disabled = true;
presentationStopButton.disabled = true;
documentMediaPlayButton.disabled = true;
documentMediaFitButton.disabled = true;
documentMediaLoopInput.disabled = true;
documentMediaStopButton.disabled = true;
documentMediaSeekInput.disabled = true;
let audioActionInFlight = false;
let audioInputDevices: MediaDeviceInfo[] = [];
let audioOutputDevices: MediaDeviceInfo[] = [];
let localMicLevel = 0;
let speakerOutputLevel = 0;
const avatarPoseSendTimestamps: number[] = [];
const recentFrameBudgetMs: number[] = [];
const localAudioTrackEndHandlers = new WeakSet<MediaStreamTrack>();
const roomStateReconnectPolicy = createReconnectPolicy({
  maxRetries: Number.parseInt(query.get("roomstateretries") ?? "3", 10),
  baseDelayMs: Number.parseInt(query.get("roomstatedelay") ?? "1000", 10),
  maxDelayMs: Number.parseInt(query.get("roomstatemaxdelay") ?? "8000", 10)
});
const botStartedAtSeconds = performance.now() / 1000;
const botInitialPosition = { x: initialLocalPosition.x, z: initialLocalPosition.z };

interface RemoteAudioNode {
  participantId: string;
  mediaIdentity: string;
  trackKey: string;
  track: Track;
  element: HTMLMediaElement;
  source: MediaElementAudioSourceNode | null;
  gain: GainNode | null;
  analyser: AnalyserNode | null;
  panner: PannerNode | null;
  sampleBuffer: Uint8Array | null;
  lipsync: AvatarLipsyncDriver;
  trackId: string;
  fallbackReason: string | null;
}

interface LocalAudioNode {
  source: MediaStreamAudioSourceNode;
  analyser: AnalyserNode;
  sampleBuffer: Uint8Array;
  lipsync: AvatarLipsyncDriver;
  trackId: string;
}

interface MockAudioSource {
  oscillator: OscillatorNode;
  gain: GainNode;
  destination: MediaStreamAudioDestinationNode;
  track: MediaStreamTrack;
}

const remoteAudioNodes = new Map<string, RemoteAudioNode>();
let selectedRemoteMicrophones: ReturnType<typeof planRemoteMicrophones> = new Map();
const resolveMediaPeer = createMediaParticipantResolver(() => {
  reconcileRemoteAudioTracksWithPresence();
  syncScreenShareLiveKitTracks();
});
const mediaSurfaceAudioNodes = new Map<string, MediaSurfaceAudioNode>();
const {
  connectMediaSurfaceAudioTrack,
  disconnectMediaSurfaceAudioTrack,
  disconnectMediaSurfaceAudioTrackByTrack
} = createMediaSurfaceAudioRuntime({
  mediaSurfaceViews,
  mediaSurfaceAudioNodes,
  getTrackNodeId,
  ensureAudioContext,
  createAudioAnalyser,
  resumeAudioContext,
  reconcileMediaRoomIdleDisconnect,
  syncSurfaceAudioControl,
  get roomMediaObjects() { return roomMediaObjects; },
  get livekitRoom() { return livekitRoom; }
});
let localAudioNode: LocalAudioNode | null = null;
let mockAudioSource: MockAudioSource | null = null;
const localAvatarLipsync = createAvatarLipsyncDriver();
let runtimeUiState = createRuntimeUiState();
let runtimeFlags = {
  enterVr: true,
  audioJoin: true,
  screenShare: true,
  roomStateRealtime: true,
  remoteDiagnostics: true,
  sceneBundles: true,
  spatialAudio: true,
  hostControlsEnabled: true,
  documentsEnabled: true,
  notesEnabled: true,
  personalRoomsEnabled: true,
  remoteBrowserEnabled: false,
  remoteBrowserExperimental: true,
  ...createInitialAvatarRuntimeFlags(),
  avatarFallbackCapsulesEnabled: true
};
let xrSupport = detectXrSupport({
  navigatorXr: faultConfig.xrUnavailable ? undefined : (navigator as Navigator & { xr?: unknown }).xr,
  immersiveVrSupported: !faultConfig.xrUnavailable
});
let currentXrSession: XRSession | null = null;
let vrButton: HTMLButtonElement | null = null;
function buildClientCompatibility(): ClientCompatibilitySummary {
  return resolveClientCompatibility({
    resolvedJoinMode: latestMode,
    media: browserMediaCapabilities,
    xr: xrSupport,
    enterVrFeatureEnabled: runtimeFlags.enterVr,
    webGlAvailable: browserWebGlAvailable,
    webSocketAvailable: browserWebSocketAvailable,
    touchInputAvailable: browserTouchInputAvailable,
    xrMockEnabled: presenceXrMockEnabled,
    xrSessionActive: renderer.xr.isPresenting
  });
}
let clientCompatibility = buildClientCompatibility();
let xrSessionDebug = createXrRendererWiringDebug({
  featureEnabled: runtimeFlags.enterVr,
  support: xrSupport,
  rendererXrEnabled: renderer.xr.enabled,
  animationLoopConfigured: true,
  presenting: renderer.xr.isPresenting
});
let effectiveCleanSceneMode = requestedCleanSceneMode;
let activeSceneRenderProfile: SceneBundleRenderProfile | undefined;
let pbrRoomEnvironment: PbrRoomEnvironment | null = null;
let availableSpaces: RuntimeSpaceOption[] = [];
// Host controls can render before the plugin author session below is constructed.
let roomPluginAuthorReady = false;
let hostBindings: ReturnType<typeof bindHostControls> | undefined;
const { renderHostControls, refreshSessionControl, runHostControlAction, canManageHostControls, authorityRevision,
  observeAdmissionRevision, acceptRenewedAuthority, peopleAuthority, participantLabel, refreshDiagnostics,
  isRoomAdministrator, roomAdministratorAuthorityKey, roomAdministrators, commandSnapshot, participantCommands,
  offlinePresenter, beginFallbackPresence, observeRealtimePresence, resetCommandPresence } = createHostControlsRuntime({
  apiBaseUrl, roomId,
  get participantId() { return participantId; },
  get debugState() { return debugState; },
  get roomStateAccessToken() { return roomStateAccessToken; },
  get runtimeFlags() { return runtimeFlags; },
  get latestRealtimeParticipants() { return latestRealtimeParticipants; },
  get latestFallbackParticipants() { return latestFallbackParticipants; },
  get controlsActive() { return !spaceLeaving && !roomPageSuspended && Boolean(roomStateAccessToken); },
  get sessionControlBlocked() { return sessionControlBlocked; },
  get activeIdentityProtocolVersion() { return activeIdentityProtocolVersion; },
  hostControlsEl, hostControlsStatusEl, presenterLineEl, lockRoomButton, unlockRoomButton, endSessionButton,
  hostPeopleStatusEl: mustElement("#host-people-status"),
  fetchRoomSessionControl, fetchRoomAdministrators, applyAccessDebug, disableRuntimeForSessionBlock,
  applyAuthorityAccess: access => applyAccessDebug(access, roomStateAccessToken),
  onAuthorityChanged: () => {
    hostBindings?.sync();
    roomStateRenewal.sync();
    meetingNavigation?.requestSync(); if (roomPluginAuthorReady) roomPluginAuthor.sync();
  },
  onPluginBindingsRevision: revision => { roomPluginRuntime.observeRevisionHint(revision); if (roomPluginAuthorReady) roomPluginAuthor.observeRevision(revision); }
});
let sessionControlBlocked = false;
let meetingTools: ReturnType<typeof createMeetingToolTransition> | null = null;
let meetingToolsCurrent: (() => MeetingToolContext) | null = null;
let meetingActiveShows: ReturnType<typeof createMeetingActiveShows> | null = null;
const pendingShowStops = new Set<string>();
const unconfirmedSurfaceStops = new Map<string, SurfaceObjectAddress>();
const roomStateRenewal = createRoomStateRenewalCutover<RoomStateClient, object>({
  current: () => {
    const transition = meetingTools?.snapshot();
    // Keep priority for an in-flight screen handoff; don't hold a socket for a picker.
    const finishingScreen = transition?.plan?.intent.kind === "screen"
      && (transition.phase === "stopping" || transition.phase === "starting") ? transition.plan : null;
    return {
      connection: roomStateClient,
      authority: roomStateAuthorityKey(),
      transition: roomStateConnected ? finishingScreen ?? hostBindings?.participantConfirmation() ?? null : null
    };
  },
  replace: replaceRoomStateSocket,
  now: () => performance.now(),
  schedule: (run, delayMs) => {
    const timer = window.setTimeout(run, delayMs);
    return () => window.clearTimeout(timer);
  }
});
let roomPageSuspended = false;
let roomStateRefreshOnRestore: RoomStateClient | null = null;

function roomStateAuthorityKey(): string | null {
  const revision = authorityRevision();
  return revision === null ? null : JSON.stringify([revision, debugState.access.role,
    [...debugState.access.permissions].sort(), debugState.personalRoom.isOwner, roomAdministratorAuthorityKey()]);
}
let surfaceStopRevisionSupported = false;
let whiteboardResumeSupported = false;
let roomMediaPolicy: RoomStateSnapshot["mediaPolicy"];
const roomDocumentsEnabled = () => runtimeFlags.documentsEnabled
  && (!roomMediaPolicy || roomMediaPolicy.modes.pdf || roomMediaPolicy.modes.video);
// Seat claim/release correlation announced by room-state, and whether this connection delivered occupancy yet.
let seatCommandCorrelationSupported = false;
let roomStateOccupancySeen = false;
const remoteAvatarRuntime = createRemoteAvatarRuntime({
  scene,
  bodyGeometry,
  headGeometry,
  get localParticipantId() { return participantId; },
  getSeatAnchor: (seatId) => sceneSeatAnchorMap.get(seatId)
});

function setFallbackEnvironmentVisible(visible: boolean): void {
  for (const object of fallbackEnvironment) {
    object.visible = visible;
  }
}

function markSceneMaterialsForRenderUpdate(root: THREE.Object3D): void {
  root.traverse((object) => {
    if (!(object instanceof THREE.Mesh)) {
      return;
    }
    const materials = Array.isArray(object.material) ? object.material : [object.material];
    for (const material of materials) {
      material.needsUpdate = true;
    }
  });
}

function applySceneRenderProfile(profile: SceneBundleRenderProfile | undefined, root: THREE.Object3D | null): void {
  activeSceneRenderProfile = profile;
  const settings = resolveSceneRenderSettings(profile, effectiveCleanSceneMode);
  if (settings.environment === "room" && !pbrRoomEnvironment) {
    pbrRoomEnvironment = createPbrRoomEnvironment(renderer);
  }
  scene.environment = settings.environment === "room" ? pbrRoomEnvironment?.texture ?? null : null;
  scene.environmentIntensity = settings.environmentIntensity;
  renderer.toneMapping = settings.toneMapping === "agx" ? THREE.AgXToneMapping : THREE.NoToneMapping;
  renderer.toneMappingExposure = settings.toneMappingExposure;
  markSceneMaterialsForRenderUpdate(root ?? scene);
  applySceneLighting();
}

function applySceneLighting(): void {
  const settings = resolveSceneRenderSettings(activeSceneRenderProfile, effectiveCleanSceneMode);
  ambientLight.visible = settings.ambientVisible;
  ambientLight.intensity = settings.ambientIntensity;
  hemisphereLight.visible = settings.hemisphereVisible;
  hemisphereLight.intensity = settings.hemisphereIntensity;
  directional.visible = settings.directionalVisible;
  directional.intensity = settings.directionalIntensity;
}

function applyCleanSceneMode(enabled: boolean): void {
  effectiveCleanSceneMode = enabled;
  applySceneLighting();
  scene.fog = enabled ? null : defaultSceneFog;
  floor.visible = !enabled;
  grid.visible = !enabled;
  roomBox.visible = !enabled;
  for (const surface of mediaSurfaceViews.values()) {
    surface.object.visible = surface.visible && roomMediaObjects?.surfaces[surface.surfaceId]?.visible !== false;
  }
}

function updateLocalPositionDebug(): void {
  const pose = localPoseController.getPose();
  debugState.localPosition = {
    x: Number(pose.position.x.toFixed(2)),
    z: Number(pose.position.z.toFixed(2))
  };
  updateLocalPresenceDiagnostics();
}

function roundDebugNumber(value: number, decimals = 3): number {
  const scale = 10 ** decimals;
  return Math.round(value * scale) / scale;
}

function resolveNonXrHeadWorldPosition(pose: ReturnType<typeof localPoseController.getPose>, headHeight = NON_XR_CAMERA_HEIGHT): THREE.Vector3 {
  return new THREE.Vector3(pose.position.x, pose.position.y + headHeight, pose.position.z);
}

function updateLocalPresenceDiagnostics(): void {
  const pose = localPoseController.getPose();
  const useTrackedHead = renderer.xr.isPresenting && !presenceXrMockEnabled;
  const headWorld = useTrackedHead ? camera.getWorldPosition(new THREE.Vector3()) : resolveNonXrHeadWorldPosition(pose);
  const headYaw = useTrackedHead ? getCameraWorldYaw() : pose.yaw;
  const headPitch = useTrackedHead ? getCameraWorldPitch() : pose.pitch;
  debugState.mode = latestMode;
  debugState.localPose = {
    root: {
      x: roundDebugNumber(pose.position.x),
      y: roundDebugNumber(pose.position.y),
      z: roundDebugNumber(pose.position.z),
      yaw: roundDebugNumber(pose.yaw)
    },
    head: {
      x: roundDebugNumber(headWorld.x),
      y: roundDebugNumber(headWorld.y),
      z: roundDebugNumber(headWorld.z),
      yaw: roundDebugNumber(headYaw),
      pitch: roundDebugNumber(headPitch)
    }
  };
}

function deriveMediaDebugAudioState(): "not_joined" | "joining" | "joined" | "muted" | "degraded" | "failed" {
  if (debugState.audioState === "joining") {
    return "joining";
  }
  if (debugState.audioState === "not_joined") {
    return "not_joined";
  }
  if (debugState.issueCode === "mic_denied" || debugState.issueCode === "no_audio_device") {
    return "degraded";
  }
  if (debugState.issueCode === "audio_unsupported" || debugState.issueCode === "livekit_failed" || debugState.issueCode === "media_network_blocked" || debugState.audioState === "disabled") {
    return "failed";
  }
  if (!livekitRoom || !audioSessionJoined) {
    return "not_joined";
  }
  if (!microphoneEnabled) {
    return "muted";
  }
  return "joined";
}

function updateMediaDiagnostics(): void {
  debugState.media = {
    audioState: deriveMediaDebugAudioState(),
    audioJoined: audioSessionJoined,
    muted: !microphoneEnabled,
    speaking: Boolean(microphoneEnabled && (localAvatarController?.diagnostics.speakingActive || localMicLevel >= 0.04)),
    publishedAudio: Boolean(livekitRoom && microphoneEnabled),
    audioSource: livekitRoom && microphoneEnabled ? audioMockEnabled ? "mock" : "microphone" : "none",
    subscribedAudioCount: remoteAudioNodes.size,
    webrtc: debugState.media.webrtc
  };
  const activeRemoteBrowser = currentRemoteBrowserObject();
  const remoteBrowserRuntime = activeRemoteBrowser
    ? getRemoteBrowserRuntime(activeRemoteBrowser.surfaceId)
    : remoteBrowserRuntimes.get(selectedMediaSurfaceId) ?? null;
  if (activeRemoteBrowser) {
    remoteBrowserRuntime?.sync(activeRemoteBrowser);
  }
  const remoteBrowserSnapshot = remoteBrowserRuntime
    ? remoteBrowserRuntime.createDebugSnapshot(activeRemoteBrowser)
    : createInactiveRemoteBrowserDebugSnapshot({
      surfaceId: selectedMediaSurfaceId,
      permissions: debugState.access.permissions,
      errorCode: debugState.remoteBrowser.errorCode
    });
  debugState.remoteBrowser = {
    ...debugState.remoteBrowser,
    ...remoteBrowserSnapshot,
    ...createRemoteBrowserExternalVideoDebugSnapshot(activeRemoteBrowser)
  };
}

async function refreshWebRtcDiagnostics(): Promise<void> {
  const transports = mediaDiagnosticsTransports;
  const diagnostics = await collectWebRtcDiagnostics(transports);
  if (mediaDiagnosticsTransports === transports) {
    debugState.media.webrtc = diagnostics;
  }
}

function syncRemoteAudioDiagnostics(): void {
  reconcileRemoteAudioTracksWithPresence();
  debugState.remoteParticipants = debugState.remoteParticipants.map((participant) => ({
    ...participant,
    hasAudioNode: remoteAudioNodes.has(participant.participantId),
    activeAudio: participant.activeAudio || remoteAudioNodes.has(participant.participantId)
  }));
  syncRemoteMicStatus();
}

function getCurrentSeatId(): string | null {
  return seatingController.getCurrentSeatId();
}

function getPendingSeatId(): string | null {
  return seatingController.getPendingSeatId();
}

function syncSeatDebugState(): void {
  const snapshot = seatingController.getSnapshot();
  debugState.currentSeatId = snapshot.currentSeatId;
  debugState.pendingSeatId = snapshot.pendingSeatId;
  standUpButton.hidden = !snapshot.currentSeatId;
}

function applySceneDebugFit(bounds: NonNullable<typeof debugState.sceneDebug.boundingBox>): void {
  const horizontalSize = Math.max(bounds.size.x, bounds.size.z, 1);
  const distance = Math.max(horizontalSize * 0.65, 12);
  // Keep the current spawn height; debug fit should reframe x/z and look-at,
  // not launch the player up to the scene's vertical center.
  const currentPose = localPoseController.getPose();
  const targetY = currentPose.position.y;

  const cameraWorld = new THREE.Vector3();
  camera.getWorldPosition(cameraWorld);
  const target = new THREE.Vector3(bounds.center.x, bounds.center.y, bounds.center.z);
  const delta = target.sub(cameraWorld);
  const yaw = Math.atan2(delta.x, delta.z) + Math.PI;
  const horizontalDistance = Math.max(0.001, Math.hypot(delta.x, delta.z));
  const pitchAngle = THREE.MathUtils.clamp(-Math.atan2(delta.y, horizontalDistance), -1.1, 1.1);
  localPoseController.setPose({
    position: { x: bounds.center.x, y: targetY, z: bounds.center.z + distance },
    yaw,
    pitch: pitchAngle
  }, "debug_fit");
  updateLocalPositionDebug();
}

function applySceneMaterialDebugMode(root: THREE.Object3D, mode: string): void {
  if (mode === "off") {
    return;
  }
  root.traverse((child) => {
    if (!(child instanceof THREE.Mesh)) {
      return;
    }
    if (mode === "basic") {
      child.material = new THREE.MeshBasicMaterial({ color: 0xf2efe8, wireframe: false });
      return;
    }
    if (mode === "wire") {
      child.material = new THREE.MeshBasicMaterial({ color: 0xf2efe8, wireframe: true });
    }
  });
}

function applySnapshotParticipants(people: PresenceState[]): void {
  remoteAvatarRuntime.applySnapshotParticipants(people, debugState);
  debugState.lastPresenceRefreshAt = Date.now();
}

function applyMergedPresenceParticipants(): void {
  const people = mergePresenceSources(latestRealtimeParticipants, latestFallbackParticipants);
  applySnapshotParticipants(people);
  meetingNavigation?.updatePeople(people);
  meetingActiveShows?.sync();
  renderHostControls();
}

function applyAccessDebug(access: NonNullable<RuntimeSessionControlResponse["access"]>, token: string, expiresInSeconds?: number): void {
  if (sessionControlBlocked) return;
  const previousRole = debugState.access.role;
  const previouslyCouldViewDocuments = canViewDocuments();
  const previousLastDeniedPermission = debugState.access.lastDeniedPermission;
  const previousLastSurfaceCommandAccepted = debugState.access.lastSurfaceCommandAccepted;
  roomPluginTokenBound.observeToken(token);
  roomStateAccessToken = token;
  debugState.access = {
    ...access,
    token: token ? "[redacted]" : "",
    expiresInSeconds: expiresInSeconds ?? debugState.access.expiresInSeconds,
    roleQueryAllowed: debugState.access.roleQueryAllowed,
    lastDeniedPermission: previousLastDeniedPermission,
    lastSurfaceCommandAccepted: previousLastSurfaceCommandAccepted
  };
  if (previousRole !== access.role && debugState.roomStateUrl) {
    replaceRoomStateSocket(roomStateClient);
  }
  syncMediaCapabilityControls();
  syncNotesAccessUi();
  renderDocumentsUi();
  renderHostControls();
  if (canViewNotes() && notesState.notesSaveState === "idle") {
    void loadActiveNote();
  }
  if (!previouslyCouldViewDocuments && canViewDocuments()) {
    void loadRoomDocuments();
  }
}

function replaceRoomStateSocket(previous: RoomStateClient | null): void {
  if (roomStateClient !== previous || !debugState.roomStateUrl || sessionControlBlocked || runtimeSessionGate.reason) return;
  roomStateRenewal.clear();
  roomStateConnected = false;
  resetCommandPresence();
  debugState.roomStateConnected = false;
  mediaSurfaceCommands.rejectAll("room_state_reconnecting");
  roomStateClient = null;
  previous?.close();
  connectRoomStateWithRetry(debugState.roomStateUrl);
}

function disableRuntimeForSessionBlock(reason: string): void {
  const message = describeSessionControlReason(reason);
  const draft = getUnsavedNote();
  if (draft) sessionUpgradeUi.preserveDraft(draft);
  showRoomEnded(reason);
  if (!roomAccessEndedEl.hidden) sessionUpgradeUi.mountDrafts(mustElement("#room-access-drafts"));
  stopRoomSession("session_blocked", "room_session_blocked");
  setStatus(message);
  guestAccessLineEl.textContent = message;
  debugState.issueCode = "room_access_denied";
  debugState.issueSeverity = "warn";
  debugState.degradedMode = "access_denied";
  debugState.lastRecoveryAction = reason;
  debugState.hostControls.lastReason = reason;
  renderHostControls(message);
}

/** Stops everything this tab runs for the room: plugins, room-state, media, surfaces; the scene stays. */
function stopRoomSession(mediaReason: string, commandReason: string): void {
  sceneSoundsRequested = false;
  activeSceneEffects?.setAudio();
  sceneSoundsButton.disabled = true;
  sceneSoundsButton.setAttribute("aria-pressed", "false");
  roomPluginTokenBound.clear();
  try { roomPluginRuntime.stop(); if (roomPluginAuthorReady) roomPluginAuthor.stop(); } catch { /* Plugin cleanup must not prevent the core session block. */ }
  sessionControlPoller.stop();
  sessionControlBlocked = true;
  meetingDeparture.invalidate();
  disposeRoomMirror();
  disposeLocalAvatarSession();
  roomStateRenewal.clear();
  meetingTools?.invalidate();
  clearRoomStateReconnect();
  clearSeatReclaimRetry();
  roomStateConnectionGeneration++;
  roomStateConnected = false;
  debugState.roomStateConnected = false;
  roomStateAccessToken = "";
  runtimeBootReady = false;
  roomStateClient?.close();
  roomStateClient = null;
  cancelRoomAudio();
  mediaRoomConnection.invalidate();
  mediaSourceUpgrade.invalidate();
  mediaLifecycle.invalidateAll();
  deferredScreenShareStops.clear();
  passiveMediaRequired = false;
  if (livekitRoom) void disconnectMediaRoom(livekitRoom, mediaReason).catch(() => undefined);
  mediaSurfaceCommands.rejectAll(commandReason);
  clearNotesSession();
  renderHostControls();
  invalidateDocumentLibrary();
  clearDocumentFeedback();
  renderDocumentsUi();
  for (const surfaceId of Array.from(mediaSurfaceViews.keys())) {
    closeMediaSurfaceRuntimes(surfaceId);
  }
  joinAudioButton.disabled = true;
  leaveAudioButton.disabled = true;
  startShareButton.disabled = true;
  stopShareButton.disabled = true;
  syncWhiteboardControls();
}

function showRoomEnded(reason: string): void {
  if (!showRoomAccessEnded(roomAccessEndedEl, reason)) return;
  const back = roomReturnTab.urlFor(currentLocale());
  roomAccessEndedBackLink.hidden = !back;
  if (back) roomAccessEndedBackLink.href = back;
}

let spaceLeaving = false;
let roomEntered = false;

/**
 * "Leave the space": the participant goes, not only the headset view. Media and room-state stop and the tab returns to
 * the portal page the grant came from; without one it shows that the space was left and can be entered again.
 */
async function leaveSpace(destination?: string): Promise<void> {
  // Before the room is entered there is nothing to leave yet. A room that paused or removed the participant can still
  // be left: the way back works, there is just no session to stop.
  if (spaceLeaving || !roomEntered) return;
  spaceLeaving = true;
  meetingDeparture.invalidate();
  sessionUpgradeUi.endAdmission();
  clearNotesSession();
  hostBindings?.invalidate();
  cancelRoomAudio();
  mediaRoomConnection.invalidate();
  mediaSourceUpgrade.invalidate();
  meetingTools?.invalidate();
  disposeRoomMirror();
  disposeLocalAvatarSession();
  // No presence is published from here on, so nothing re-creates it after the DELETE.
  runtimeBootReady = false;
  leaveSpaceButton.disabled = true;
  vrReadyEl.hidden = true;
  setStatus({ key: "status.leaving" });
  const returnUrl = destination ?? roomReturnTab.urlFor(currentLocale());
  const token = roomStateAccessToken;
  debugState.leave = { requested: true, returnUrl, steps: [] };
  for (const step of planLeaveSpace({ xrPresenting: Boolean(currentXrSession), sessionActive: !sessionControlBlocked, admitted: Boolean(token), returnUrl })) {
    debugState.leave.steps.push(step);
    if (step === "end_xr") {
      await currentXrSession?.end().catch(() => undefined);
    } else if (step === "remove_presence") {
      // An update already on its way normally lands first, then the DELETE, which outlives the page (keepalive). The
      // waits are bounded: a slow API must not keep the participant on the page. An update delayed past them can bring
      // the presence back, but nothing renews it, so it lapses with the API presence TTL (15 s).
      const deadline = Date.now() + 4000;
      while (apiPresenceSyncInFlight && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 25));
      await Promise.race([removePresence(apiBaseUrl, roomId, participantId, token).catch(() => undefined), new Promise((resolve) => setTimeout(resolve, 1500))]);
    } else if (step === "stop_session") {
      stopRoomSession("left_space", "left_space");
      debugState.media.audioJoined = false;
      debugState.media.publishedAudio = false;
    } else if (step === "navigate" && returnUrl) {
      window.location.assign(returnUrl);
    } else if (step === "show_left") {
      spaceLeftEl.hidden = false;
      spaceLeftRejoinButton.focus();
    }
  }
}

leaveSpaceButton.addEventListener("click", () => {
  void meetingDeparture.request({ kind: "leave", initiator: leaveSpaceButton, isAvailable: canDepart, commit: () => { void leaveSpace(); } });
});
// Back after leaving may restore this page from the back/forward cache with its session stopped: enter again instead.
window.addEventListener("pageshow", (event) => { if (event.persisted && spaceLeaving) window.location.reload(); });
spaceLeftRejoinButton.addEventListener("click", () => { window.location.reload(); });
vrReadyStayButton.addEventListener("click", () => { vrReadyEl.hidden = true; });
vrReadyEnterButton.addEventListener("click", () => {
  vrReadyEl.hidden = true;
  void toggleXrSession();
});

/** After a preflight choice of VR: the room is ready, one press starts the immersive session (it needs a user gesture). */
function offerVrEntryIfChosen(): void {
  if (!preflightVrChosen || !runtimeFlags.enterVr || !getEnterVrVisibility(xrSupport, runtimeFlags.enterVr) || currentXrSession) return;
  vrReadyEl.hidden = false;
  vrReadyEnterButton.focus();
}

const sessionControlPoller = createSessionControlPoller({ intervalMs: SESSION_CONTROL_REFRESH_INTERVAL_MS,
  refresh: () => refreshSessionControl() });
window.addEventListener("pagehide", event => {
  roomPageSuspended = true;
  hostBindings?.invalidate();
  if (event.isTrusted && roomEntered) {
    // The cached page can be painted before pageshow checks this tab's current admission.
    if (event.persisted) document.documentElement.setAttribute("data-room-notes-suspended", "");
    const draft = activeIdentityProtocolVersion === 2 ? getUnsavedNote() : null;
    if (draft) sessionUpgradeUi.preserveDraft(draft);
  }
  meetingDeparture.invalidate();
  if (debugState.personalRoom.openState === "opening") setPersonalRoomOpening(false);
  roomStateRefreshOnRestore = roomStateRenewal.clear();
  sessionControlPoller.stop(); roomPluginRuntime.stop();
});
window.addEventListener("pageshow", event => {
  if (document.documentElement.hasAttribute("data-room-notes-suspended")) {
    // Storage can still hold the old credential after a different admission
    // failed to persist. Only a new admission may mount the editor or drafts.
    clearNotesSession();
    sessionUpgradeUi.endAdmission();
    window.location.reload();
    return;
  }
  roomPageSuspended = false;
  if (event.persisted && !sessionControlBlocked && !runtimeSessionGate.reason) {
    openPersonalRoomButton.disabled = !runtimeFlags.personalRoomsEnabled;
    if (roomStateRefreshOnRestore && roomStateConnected
      && roomStateRefreshOnRestore.socket.readyState === WebSocket.OPEN) replaceRoomStateSocket(roomStateRefreshOnRestore);
    sessionControlPoller.start(); roomPluginRuntime.start(activeIdentityProtocolVersion);
  }
  roomStateRefreshOnRestore = null;
});
document.addEventListener("visibilitychange", () => roomPluginRuntime.availabilityChanged());
window.addEventListener("online", () => { roomPluginRuntime.availabilityChanged(); roomPluginAuthor.sync(); });
window.addEventListener("offline", () => { roomPluginRuntime.availabilityChanged(); roomPluginAuthor.sync(); });

function startIdentitySessionRenewal(expiresInSeconds: number): void {
  if (activeIdentityProtocolVersion !== 2) return;
  let nextAttemptAtMs = Date.now() + Math.max(30_000, Math.min(420_000, (expiresInSeconds - 120) * 1000));
  let inFlight = false;
  const timer = window.setInterval(() => {
    if (sessionControlBlocked || runtimeSessionGate.reason) {
      window.clearInterval(timer);
      return;
    }
    if (roomPageSuspended || inFlight || Date.now() < nextAttemptAtMs) return;
    inFlight = true;
    nextAttemptAtMs = Date.now() + 60_000;
    void (async () => {
      try {
        const identityCredential = roomIdentityTab.identityCredential();
        if (!identityCredential) {
          runtimeSessionGate.require("identity_recovery_required");
          return;
        }
        const pluginTokenRequest = roomPluginTokenBound.begin();
        const renewed = await fetchStateToken(apiBaseUrl, roomId, {
          identityProtocolVersion: 2, identityCredential, participantId, displayName
        });
        if (sessionControlBlocked || runtimeSessionGate.reason || roomPageSuspended) return;
        if (renewed.identityProtocolVersion !== 2 || renewed.participantId !== participantId
          || !renewed.identityCredential || !renewed.token) {
          runtimeSessionGate.require("identity_recovery_required");
          return;
        }
        roomIdentityTab.rememberIdentity(renewed.identityCredential);
        const previousRole = debugState.access.role;
        const previousAuthority = roomStateAuthorityKey();
        const previousSocket = roomStateClient;
        const access = acceptRenewedAuthority(renewed);
        roomPluginTokenBound.admit(pluginTokenRequest, renewed.token, renewed.expiresInSeconds);
        applyAccessDebug(access ?? debugState.access, renewed.token, renewed.expiresInSeconds);
        roomPluginRuntime.kick();
        nextAttemptAtMs = Date.now() + Math.max(30_000, Math.min(420_000, (renewed.expiresInSeconds - 120) * 1000));
        // The server still checks the old socket's own proof on every command.
        // Only a confirmed, unchanged authority can finish an in-flight handoff.
        if (previousRole === debugState.access.role && previousSocket && roomStateClient === previousSocket) {
          roomStateRenewal.request(previousSocket, access !== null && previousAuthority === roomStateAuthorityKey(),
            previousSocket.socket.readyState === WebSocket.OPEN ? roomStateSocketDeadlineMs : null);
        }
      } catch (error) {
        if (runtimeSessionGate.reason) return;
        if (error instanceof RuntimeAccessError && [403, 410, 423].includes(error.status)) disableRuntimeForSessionBlock(error.reason);
        else console.warn("identity_session_renewal_failed", error);
      } finally {
        inFlight = false;
      }
    })();
  }, 60_000);
}

function clearInteractionVisuals(): void {
  clearInteractionRayView({
    view: interactionRayView,
    state: debugState.interactionRay,
    markTelemetry: markXrTelemetry
  });
  updateSeatMarkerVisuals(performance.now() / 1000);
}

function updateSeatMarkerVisuals(timeSeconds: number): void {
  seatMarkerView.update({
    hoveredSeatId: debugState.interactionRay.seatId,
    currentSeatId: getCurrentSeatId(),
    pendingSeatId: getPendingSeatId(),
    occupancy: roomSeatOccupancy,
    timeSeconds
  });
}

function setSceneSeatAnchors(anchors: SceneBundleSeatAnchor[], teleportFloorY = 0, areas?: SceneFloorArea[], links?: SceneFloorLink[]): void {
  sceneFloorAreas = areas;
  pickFloorLink = createFloorLinkPicker(activeSceneBundleRoot, links);
  lastStandingFloorY = sceneEntryPoint?.y ?? teleportFloorY;
  pendingStandingExit = undefined;
  const readModel = createSeatAnchorReadModel(anchors, teleportFloorY);
  sceneSeatAnchors = readModel.anchors;
  sceneSeatAnchorMap = readModel.anchorMap;
  seatMarkerView.rebuild(readModel.anchors);
  sceneTeleportFloorY = readModel.teleportFloorY;
  sceneAnchorsReady = true;
  const reconciliation = seatingController.reconcileAnchors(readModel.availableSeatIds);
  syncSeatDebugState();
  const plan = planSeatAnchorReconciliation({
    releases: reconciliation.commands,
    seatOccupancy: roomSeatOccupancy,
    participantId
  });
  roomSeatOccupancy = plan.seatOccupancy;
  if (plan.resetSeatLock) {
    lastAppliedSeatLockId = null;
  }
  if (plan.commands.length > 0) {
    debugState.seatOccupancy = { ...roomSeatOccupancy };
    executeRuntimeCommandList(plan.commands);
  }
  updateSeatMarkerVisuals(performance.now() / 1000);
}

function releaseCurrentSeatLocally(): void {
  seatView.reset();
  pendingStandingExit = undefined;
  forcedTestSeatId = null;
  roomSeatOccupancy = removeParticipantFromSeatOccupancy(roomSeatOccupancy, participantId);
  seatingController.releaseLocal();
  lastAppliedSeatLockId = null;
  syncSeatDebugState();
  debugState.seatOccupancy = { ...roomSeatOccupancy };
  updateSeatMarkerVisuals(performance.now() / 1000);
}

function syncSeatStateFromOccupancy(): void {
  roomSeatOccupancy = applyForcedSeatOccupancy(roomSeatOccupancy, { forcedSeatId: forcedTestSeatId, participantId });
  debugState.seatOccupancy = { ...roomSeatOccupancy };
  seatingController.applyOccupancy({ seatOccupancy: roomSeatOccupancy, forcedSeatId: forcedTestSeatId });
  syncSeatDebugState();
  updateSeatMarkerVisuals(performance.now() / 1000);
  roomPluginSeats.observe();
  roomPluginRuntime.seatingChanged();
  const currentSeatId = getCurrentSeatId();
  if (!currentSeatId) {
    if (lastAppliedSeatLockId) pendingStandingExit = sceneSeatAnchorMap.get(lastAppliedSeatLockId)?.exit;
    lastAppliedSeatLockId = null;
    return;
  }
  const commands = planMissingCurrentSeatAnchorCommands({
    currentSeatId,
    anchorsReady: sceneAnchorsReady,
    seatAnchorMap: sceneSeatAnchorMap
  });
  if (commands.length > 0) {
    executeRuntimeCommandList(commands);
  }
}

function syncMediaSurfaceObjectIds(): void {
  for (const surface of mediaSurfaceViews.values()) {
    surface.object.userData.objectId = activeMediaObjectIdForSurface(surface.surfaceId) ?? null;
  }
}

function getMediaSurfaceView(surfaceId: string): RuntimeMediaSurfaceView {
  return mediaSurfaceViews.get(surfaceId) ?? getFallbackMediaSurfaceView();
}

function isMediaSurfaceInputEnabled(surface: RuntimeMediaSurfaceView): boolean {
  const logicalSurface = roomMediaObjects?.surfaces[surface.surfaceId];
  if (!logicalSurface) {
    return false;
  }
  return debugState.surfaceInput.enabled
    && surface.inputEnabled
    && surface.object.visible
    && logicalSurface.visible !== false
    && logicalSurface.inputEnabled !== false;
}

function getSelectedMediaSurfaceView(): RuntimeMediaSurfaceView {
  return getMediaSurfaceView(selectedMediaSurfaceId);
}

function getKnownMediaSurfaceIds(): string[] {
  return Array.from(mediaSurfaceViews.keys());
}

function getMediaSurfaceLabel(surfaceId: string): string {
  return roomMediaObjects?.surfaces[surfaceId]?.label
    ?? mediaSurfaceViews.get(surfaceId)?.label
    ?? (surfaceId === DEBUG_SURFACE_ID ? "Main screen" : surfaceId);
}

function surfaceAllowsObject(surfaceId: string, objectType: string): boolean {
  if (!mediaSurfaceViews.has(surfaceId)) {
    return false;
  }
  const surface = roomMediaObjects?.surfaces[surfaceId];
  return surface?.allowedObjectTypes.includes(objectType) ?? false;
}

function selectMediaSurface(surfaceId: string): boolean {
  if (!mediaSurfaceViews.has(surfaceId)) {
    return false;
  }
  selectedMediaSurfaceId = surfaceId;
  selectedMediaSurfaceExplicitly = true;
  mediaSurfaceSelect.value = surfaceId;
  meetingTools?.sync();
  renderDocumentsUi();
  syncMediaObjectsDebugState();
  return true;
}

function syncMediaSurfaceSelector(): void {
  const surfaceIds = getKnownMediaSurfaceIds();
  mediaSurfaceSelect.replaceChildren();
  for (const surfaceId of surfaceIds) {
    const option = document.createElement("option");
    option.value = surfaceId;
    option.textContent = getMediaSurfaceLabel(surfaceId);
    option.selected = surfaceId === selectedMediaSurfaceId;
    mediaSurfaceSelect.appendChild(option);
  }
  mediaSurfaceSelect.value = selectedMediaSurfaceId;
  mediaSurfaceSelect.disabled = surfaceIds.length < 2 && surfaceIds.includes(selectedMediaSurfaceId);
}

async function setMediaSurfaceAudioEnabled(surfaceId: string, enabled: boolean): Promise<SurfaceCommandResult> {
  return mediaSurfaceCommands.setMediaSurfaceAudioEnabled(surfaceId, enabled);
}

function canConfigureSurfaceAudio(): boolean {
  return hasRoomPermission(debugState.access.permissions, "surface.configure-audio");
}

function syncSurfaceAudioControl(): void {
  const surface = roomMediaObjects?.surfaces[selectedMediaSurfaceId] ?? null;
  const canConfigure = canConfigureSurfaceAudio();
  const mediaAudioEnabled = surfaceAudioPendingEnabled ?? surface?.mediaAudioEnabled === true;
  surfaceAudioControlEl.hidden = !canConfigure;
  surfaceAudioCheckbox.checked = mediaAudioEnabled;
  surfaceAudioCheckbox.disabled = !canConfigure || !roomStateConnected || !surface || surfaceAudioCommandPending;
  debugState.surfaceAudio = {
    surfaceId: surface?.surfaceId ?? selectedMediaSurfaceId,
    mediaAudioEnabled,
    canConfigure,
    pending: surfaceAudioCommandPending,
    subscribedAudioCount: mediaSurfaceAudioNodes.size
  };
  if (!surface) {
    surfaceAudioStatusEl.textContent = "Media surface unavailable";
  } else if (surfaceAudioCommandPending) {
    surfaceAudioStatusEl.textContent = "Updating media surface audio...";
  } else {
    surfaceAudioStatusEl.textContent = surface.mediaAudioEnabled
      ? "Media audio will be requested when a share starts"
      : "Media audio is muted for new media on this surface";
  }
}

function normalizeRemoteBrowserUrlInput(value: string): string {
  const trimmed = value.trim();
  if (!trimmed) {
    return roomMediaPolicy ? "https://example.com/" : new URL("/remote-browser-demo.html", apiBaseUrl).toString();
  }
  return new URL(trimmed, apiBaseUrl).toString();
}

function canUseRemoteBrowserOpenControl(): boolean {
  return runtimeFlags.remoteBrowserEnabled
    && roomStateConnected
    && hasRoomPermission(debugState.access.permissions, "remote-browser.open-url")
    && surfaceAllowsObject(selectedMediaSurfaceId, REMOTE_BROWSER_OBJECT_TYPE);
}

function syncRemoteBrowserControls(): void {
  const activeObject = activeMediaObjectForSurface(selectedMediaSurfaceId);
  const remoteBrowser = activeRemoteBrowserObjectForSurface(selectedMediaSurfaceId);
  const remoteBrowserRuntime = remoteBrowser
    ? getRemoteBrowserRuntime(remoteBrowser.surfaceId)
    : remoteBrowserRuntimes.get(selectedMediaSurfaceId) ?? null;
  const snapshot = remoteBrowserRuntime
    ? remoteBrowserRuntime.createDebugSnapshot(remoteBrowser)
    : createInactiveRemoteBrowserDebugSnapshot({
      surfaceId: selectedMediaSurfaceId,
      permissions: debugState.access.permissions,
      errorCode: debugState.remoteBrowser.errorCode
    });
  debugState.remoteBrowser = { ...debugState.remoteBrowser, ...snapshot, ...createRemoteBrowserExternalVideoDebugSnapshot(remoteBrowser) };
  const canOpen = canUseRemoteBrowserOpenControl();
  const canInput = hasRoomPermission(debugState.access.permissions, "remote-browser.input");
  const hasOtherObject = Boolean(activeObject && activeObject.type !== REMOTE_BROWSER_OBJECT_TYPE);
  const hasControl = snapshot.localHasControl;
  const siteStatus = remoteBrowser ? remoteBrowserSiteStatus(remoteBrowser.state, snapshot.errorCode) : null;
  debugState.remoteBrowser.enabled = runtimeFlags.remoteBrowserEnabled;
  debugState.remoteBrowser.experimental = runtimeFlags.remoteBrowserExperimental;
  remoteBrowserControlEl.hidden = !remoteBrowser
    && (!runtimeFlags.remoteBrowserEnabled || roomMediaPolicy?.modes.remoteBrowser === false || !debugState.access.canCreateRemoteBrowser);
  remoteBrowserUrlInput.disabled = !canOpen || hasOtherObject;
  openRemoteBrowserButton.disabled = !canOpen || hasOtherObject;
  takeRemoteBrowserControlButton.disabled = !remoteBrowser || !canInput || !roomStateConnected || !hasControl || remoteBrowser.state.controllerParticipantId === participantId;
  releaseRemoteBrowserControlButton.disabled = !remoteBrowser || !canInput || !roomStateConnected || remoteBrowser.state.controllerParticipantId !== participantId;
  stopRemoteBrowserButton.disabled = !remoteBrowser || !hasRoomPermission(debugState.access.permissions, "remote-browser.stop") || !roomStateConnected;
  if (!runtimeFlags.remoteBrowserEnabled) {
    remoteBrowserStatusEl.textContent = "Remote browser disabled by operator";
  } else if (hasOtherObject) {
    remoteBrowserStatusEl.textContent = `Surface occupied by ${activeObject?.type ?? "object"}`;
  } else if (!remoteBrowser) {
    remoteBrowserStatusEl.textContent = canOpen ? "Remote browser idle" : "Host role required";
  } else if (siteStatus) {
    remoteBrowserStatusEl.textContent = siteStatus;
  } else if (snapshot.errorCode) {
    remoteBrowserStatusEl.textContent = `Remote browser issue: ${snapshot.errorCode}`;
  } else if (snapshot.frameConnected || snapshot.mediaConnected) {
    remoteBrowserStatusEl.textContent = t("browser.streaming");
  } else if (remoteBrowser.state.executorSessionId) {
    remoteBrowserStatusEl.textContent = "Remote browser waiting for frames";
  } else {
    remoteBrowserStatusEl.textContent = "Remote browser ready for URL";
  }
}

function syncPhysicalMediaSurfaceDebugSnapshots(): void {
  debugState.mediaObjects.surfaces = Array.from(mediaSurfaceViews.values()).map((surface) => {
    const logicalSurface = roomMediaObjects?.surfaces[surface.surfaceId];
    surface.object.visible = surface.visible && logicalSurface?.visible !== false;
    surface.object.updateMatrixWorld(true);
    const worldPosition = surface.object.getWorldPosition(new THREE.Vector3());
    const worldYaw = new THREE.Euler().setFromQuaternion(
      surface.object.getWorldQuaternion(new THREE.Quaternion()),
      "YXZ"
    ).y;
    return {
      surfaceId: surface.surfaceId,
      label: getMediaSurfaceLabel(surface.surfaceId),
      allowedObjectTypes: [...(logicalSurface?.allowedObjectTypes ?? [])],
      activeObjectId: logicalSurface?.activeObjectId ?? null,
      activeObjectType: logicalSurface?.activeObjectId ? roomMediaObjects?.objects[logicalSurface.activeObjectId]?.type ?? null : null,
      inputEnabled: isMediaSurfaceInputEnabled(surface),
      maxDistanceM: surface.maxDistanceM,
      mediaAudioEnabled: logicalSurface?.mediaAudioEnabled ?? false,
      lockedByParticipantId: logicalSurface?.lockedByParticipantId ?? null,
      visible: logicalSurface?.visible ?? surface.visible,
      runtimeVisible: surface.object.visible,
      widthM: surface.widthM,
      heightM: surface.heightM,
      widthPx: surface.widthPx,
      heightPx: surface.heightPx,
      position: { ...surface.position },
      yaw: surface.yaw,
      pitch: surface.pitch,
      roll: surface.roll,
      manifestPosition: surface.manifestPosition ? { ...surface.manifestPosition } : null,
      manifestYaw: surface.manifestYaw,
      manifestFormat: surface.manifestFormat,
      worldPosition: {
        x: roundDebugNumber(worldPosition.x),
        y: roundDebugNumber(worldPosition.y),
        z: roundDebugNumber(worldPosition.z)
      },
      worldYaw: roundDebugNumber(worldYaw),
      textureId: getSurfaceTextureDebugId(surface.surfaceId)
    };
  });
}

function syncMediaObjectsDebugState(): void {
  syncMediaSurfaceSelector();
  syncPhysicalMediaSurfaceDebugSnapshots();
  const objects = roomMediaObjects ? Object.values(roomMediaObjects.objects) : [];
  const mismatches = planMediaSurfaceMismatches({
    physicalSurfaceIds: mediaSurfaceViews.keys(),
    logicalSurfaceIds: roomMediaObjects ? Object.keys(roomMediaObjects.surfaces) : [],
    objects
  });
  debugState.mediaObjects.physicalSurfaceIdsWithoutLogicalState = mismatches.physicalSurfaceIdsWithoutLogicalState;
  debugState.mediaObjects.logicalSurfaceIdsWithoutPhysicalView = mismatches.logicalSurfaceIdsWithoutPhysicalView;
  debugState.mediaObjects.unrenderedObjectIds = mismatches.unrenderedObjectIds;
  debugState.mediaObjects.runtimeResetCount = mediaSurfaceRuntimeResetCount;
  debugState.mediaObjects.lastRuntimeResetSurfaceIds = [...lastMediaSurfaceRuntimeResetIds];
  debugState.mediaObjects.lastRuntimeResetSurfaceIdsWithCachedRuntimes = [...lastMediaSurfaceRuntimeResetIdsWithCachedRuntimes];
  debugState.mediaObjects.objects = objects.map((object) => ({
    objectId: object.objectId,
    type: object.type,
    surfaceId: object.surfaceId,
    ownerParticipantId: object.ownerParticipantId,
    state: object.state,
    revision: object.revision,
    status: object.status
  }));
  debugState.mediaObjects.selectedSurfaceId = selectedMediaSurfaceId;
  debugState.mediaObjects.extensions = getMediaExtensionDebugSnapshot();
  debugState.mediaObjects.availableObjectTypes = (roomMediaObjects?.surfaces[selectedMediaSurfaceId]?.allowedObjectTypes ?? [])
    .filter((objectType) => isMediaObjectTypeAvailable(objectType));
  const activeObject = activeMediaObjectForSurface(selectedMediaSurfaceId);
  debugState.mediaObjects.activeTestCardClickCount = activeObject?.type === SURFACE_TEST_CARD_TYPE
    ? ((activeObject.state as SurfaceTestCardState).clickCount ?? 0)
    : null;
  const mediaCanvasRuntimePlan = planActiveMediaCanvasRuntimes();
  allocateActiveMediaCanvasRuntimes(mediaCanvasRuntimePlan);
  syncWhiteboardSurfaceTextures(mediaCanvasRuntimePlan);
  const activeWhiteboard = currentWhiteboardObject();
  const activeWhiteboardRuntime = activeWhiteboard ? whiteboardRuntimes.get(activeWhiteboard.surfaceId) ?? null : null;
  debugState.whiteboard = {
    ...(activeWhiteboardRuntime
      ? activeWhiteboardRuntime.createDebugSnapshot(activeWhiteboard)
      : createInactiveWhiteboardDebugSnapshot({
        surfaceId: selectedMediaSurfaceId,
        permissions: debugState.access.permissions,
        errorCode: debugState.whiteboard.errorCode
      })),
    drawToolActive: whiteboardDrawToolActive,
    xrPointerActive: xrWhiteboardPointerActive,
    xrPencilVisible: whiteboardPencils.some((pencil) => pencil.visible)
  };
  syncMarkdownBoardSurfaceTextures(mediaCanvasRuntimePlan);
  const activeMarkdownBoard = currentMarkdownBoardObject();
  const activeMarkdownBoardRuntime = activeMarkdownBoard ? markdownBoardRuntimes.get(activeMarkdownBoard.surfaceId) ?? null : null;
  debugState.markdownBoard = activeMarkdownBoardRuntime
    ? activeMarkdownBoardRuntime.createDebugSnapshot(activeMarkdownBoard)
    : createInactiveMarkdownBoardDebugSnapshot({
      surfaceId: selectedMediaSurfaceId,
      permissions: debugState.access.permissions,
      errorCode: debugState.markdownBoard.errorCode
    });
  syncRemoteBrowserSurfaceTextures(mediaCanvasRuntimePlan);
  syncPdfPresentationSurfaceTextures();
  syncDocumentMediaSurfaceTextures();
  renderPresentationControls();
  renderDocumentMediaControls();
  syncScreenShareRuntimeWithObjects();
  const activeScreenShare = activeScreenShareObjectForSurface(selectedMediaSurfaceId);
  const screenShareState = activeScreenShare?.state ?? null;
  const localPublishing = hasLocalScreenSharePublishing();
  const remoteSubscribedTrackCount = remoteScreenShareTrackCount();
  debugState.screenShare = {
    supported: shareMockEnabled || browserMediaCapabilities.screenShare.supported,
    active: screenShareState?.status === "active",
    localPublishing,
    selectedSurfaceId: screenShareState?.surfaceId ?? null,
    publishedTrackSid: screenShareState?.mediaTrackSid ?? null,
    remoteSubscribedTrackCount: resolveScreenShareSubscriptionCount(remoteSubscribedTrackCount, screenShareState, participantId),
    mediaAudioEnabled: shouldPublishMediaSurfaceAudio(roomMediaObjects, activeScreenShare?.surfaceId ?? selectedMediaSurfaceId),
    errorCode: screenShareState?.errorCode ?? null
  };
  if (localPublishing) {
    debugState.screenShareState = "sharing";
  } else if (screenShareState?.status === "active") {
    debugState.screenShareState = "receiving";
  } else if (!screenShareState && lastScreenShareStoppedAtMs > 0 && Date.now() - lastScreenShareStoppedAtMs < 10000) {
    debugState.screenShareState = "stopped";
  } else if (!screenShareState && (debugState.screenShareState === "receiving" || debugState.screenShareState === "active" || debugState.screenShareState === "sharing")) {
    debugState.screenShareState = "idle";
  }
  startShareButton.disabled = !canUseScreenShareControl();
  stopShareButton.disabled = !canStopLocalScreenShare();
  syncWhiteboardControls();
  syncMarkdownBoardControls();
  syncRemoteBrowserControls();
  syncSurfaceAudioControl();
  syncMediaSurfaceObjectIds();
  syncMeetingSurfaceLabels();
  syncDocumentPresentButton();
  meetingActiveShows?.sync();
  meetingNavigation?.requestSync();
}

function routeSurfaceInputToMediaObject(event: SurfaceInputEvent): boolean {
  if (!roomStateClient || !roomStateConnected) {
    return false;
  }
  const object = event.objectId ? roomMediaObjects?.objects[event.objectId] : activeMediaObjectForSurface(event.surfaceId);
  return routeMediaObjectSurfaceInput({
    event,
    object,
    routeWhiteboardInput: (surfaceEvent, whiteboardObject) => getWhiteboardRuntime(whiteboardObject.surfaceId).routeInput(surfaceEvent, whiteboardObject),
    routeRemoteBrowserInput: (surfaceEvent, remoteBrowserObject) => getRemoteBrowserRuntime(remoteBrowserObject.surfaceId).routeInput(surfaceEvent, remoteBrowserObject),
    sendTestCardPatch: (testCardObject, surfaceEvent) => mediaSurfaceCommands.sendPatchObjectState("patch", {
      surfaceId: testCardObject.surfaceId,
      objectId: testCardObject.objectId,
      expectedRevision: testCardObject.revision,
      patch: {
        type: "increment-click-count",
        inputEventId: surfaceEvent.eventId
      }
    })
  });
}

function handleRoomSnapshot(snapshot: RoomStateSnapshot): void {
  const firstSnapshot = !roomStateOccupancySeen;
  roomStateServerOffsetMs = snapshot.serverTimeMs - Date.now();
  roomSeatOccupancy = { ...(snapshot.seatOccupancy ?? {}) };
  roomMediaObjects = snapshot.mediaObjects;
  const previousModes = roomMediaPolicy?.modes;
  roomMediaPolicy = snapshot.mediaPolicy;
  if (!previousModes?.remoteBrowser && roomMediaPolicy?.modes.remoteBrowser && remoteBrowserUrlInput.value === "/remote-browser-demo.html") {
    remoteBrowserUrlInput.value = "https://example.com/";
  }
  if (previousModes?.pdf !== roomMediaPolicy?.modes.pdf || previousModes?.video !== roomMediaPolicy?.modes.video) {
    invalidateDocumentLibrary();
    roomDocuments = [];
    selectedDocumentId = "";
    renderDocumentsUi();
    if (roomDocumentsEnabled()) void loadRoomDocuments();
  }
  sceneSwitches.update(snapshot.sceneEffectSwitches);
  surfaceStopRevisionSupported = snapshot.capabilities?.surfaceStopRevision === true;
  whiteboardResumeSupported = snapshot.capabilities?.whiteboardResume === true;
  seatCommandCorrelationSupported = snapshot.capabilities?.seatCommandCorrelation === true;
  roomStateOccupancySeen = true;
  if (firstSnapshot) void deferredScreenShareStops.flush();
  meetingTools?.sync();
  syncSeatStateFromOccupancy();
  syncMediaObjectsDebugState();
  ensureSurfaceLiveKitRoom();
  syncRemoteBrowserLiveKitTracks();
  syncScreenShareLiveKitTracks();
  reconcileMediaRoomIdleDisconnect(livekitRoom, "room_media_objects_reconciled_idle");
  latestRealtimeParticipants = snapshot.participants;
  observeRealtimePresence(snapshot.participants);
  applyMergedPresenceParticipants();
}

function updatePointerNdcFromClientPosition(clientX: number, clientY: number): void {
  const rect = renderer.domElement.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0) {
    return;
  }
  pointerNdc.x = ((clientX - rect.left) / rect.width) * 2 - 1;
  pointerNdc.y = -(((clientY - rect.top) / rect.height) * 2 - 1);
}

function forceInteractionRayAtWorldPoint(worldPoint: THREE.Vector3): boolean {
  camera.getWorldPosition(cameraWorldPosition);
  forcedInteractionDirection.copy(worldPoint).sub(cameraWorldPosition);
  if (forcedInteractionDirection.lengthSq() <= 1e-6) {
    return false;
  }
  forcedInteractionDirection.normalize();
  forcedTestInteractionRay = new THREE.Ray(cameraWorldPosition.clone(), forcedInteractionDirection.clone());
  pointerHoveringScene = true;
  return true;
}

function applyRoomTransformToTarget(target: { x: number; y: number; z: number } | null): { x: number; y: number; z: number } | null {
  if (!target) {
    return null;
  }
  const pose = localPoseController.getPose();
  return {
    x: target.x * Math.cos(pose.yaw) + target.z * Math.sin(pose.yaw) + pose.position.x,
    y: target.y + pose.position.y,
    z: -target.x * Math.sin(pose.yaw) + target.z * Math.cos(pose.yaw) + pose.position.z
  };
}

function applyYawAroundXrCamera(nextYaw: number): void {
  localPoseController.setYaw(nextYaw, "snap_turn", {
    preserveCameraXz: renderer.xr.isPresenting && !getCurrentSeatId(),
    camera
  });
}

function setPlayerPositionForFloorTeleport(floorPoint: Vector3Like): void {
  lastStandingFloorY = sceneFloorAreas ? floorPoint.y : sceneTeleportFloorY;
  localPoseController.teleportToFloor(floorPoint, lastStandingFloorY, "teleport", {
    preserveCameraOffset: renderer.xr.isPresenting,
    camera
  });
}

function standUpFromCurrentSeat(): void {
  const seatId = getCurrentSeatId();
  const commands = planStandUp({ seatId, exit: sceneSeatAnchorMap.get(seatId ?? "")?.exit ?? sceneEntryPoint });
  if (!commands.length) return;
  // An explicit stand is also this tab's refusal of automatic seating after a reload.
  roomPluginSeatOptOut.set(true);
  forcedTestSeatId = null;
  executeRuntimeCommandList(commands);
}
standUpButton.addEventListener("click", standUpFromCurrentSeat);
const roomPluginSeatOptOut = createRoomPluginSeatOptOut((() => { try { return sessionStorage; } catch { return null; } })(), roomId);
const sceneFrameReadiness = createSceneFrameReadiness();
const roomPluginBootReady = () => runtimeBootReady && sceneFrameReadiness.ready;
const roomPluginSeatingReady = () => roomPluginBootReady() && sceneAnchorsReady && roomStateOccupancySeen;
// Single arrival grant of this page session. Plugins only ask; the server decides and the frame pipeline seats.
const roomPluginSeats = new RoomPluginSeatAdapter({
  world: () => ({ ready: roomPluginSeatingReady(), correlation: seatCommandCorrelationSupported,
    online: navigator.onLine && roomStateConnected, xr: renderer.xr.isPresenting, selfId: participantId,
    seats: sceneSeatAnchors.map(anchor => ({ id: anchor.id, yaw: anchor.yaw })), occupancy: roomSeatOccupancy,
    currentSeatId: getCurrentSeatId(), pendingSeatId: getPendingSeatId() }),
  optedOut: () => roomPluginSeatOptOut.get(),
  claim: (seatId, commandId) => executeRuntimeCommandList([{ type: "request_seat_claim", seatId, commandId }, { type: "send_seat_claim", seatId, commandId }]),
  cancel: (releaseCommandId, claimCommandId) => {
    if (seatingController.getPendingCommandId() !== claimCommandId) return false;
    const cancelled = seatingController.cancelPending(releaseCommandId);
    syncSeatDebugState();
    executeRuntimeCommandList(cancelled.commands);
    return cancelled.commands.length > 0;
  }
});
const executeRuntimeCommandList = createRuntimeCommandExecutor({
  onManualLocomotionIntent: () => roomPluginSeats.manualIntent(),
  seatingController,
  getRoomStateClient: () => roomStateClient,
  isRoomStateConnected: () => roomStateConnected,
  syncSeatDebugState,
  releaseLocalSeat: releaseCurrentSeatLocally,
  lockToSeat(position, reason, options) {
    if (reason === "seat_enter" && sceneSeatAnchorMap.get(getCurrentSeatId() ?? "")?.eyeHeight !== undefined) {
      localPoseController.setPitch(0, reason);
    }
    localPoseController.lockToSeat(position, reason, options);
  },
  moveFlatTo(position, reason) {
    if (sceneFloorAreas) {
      const target = { ...position, y: lastStandingFloorY };
      if (renderer.xr.isPresenting) {
        const eye = camera.getWorldPosition(cameraWorldPosition), rig = localPoseController.getPosition();
        target.x += eye.x - rig.x;
        target.z += eye.z - rig.z;
      }
      if (!isWalkablePoint(sceneFloorAreas, target)) return;
    }
    localPoseController.moveFlatTo(position, reason);
  },
  applySnapTurnYaw: applyYawAroundXrCamera,
  setXrInputProfile(profile) {
    lastAvatarXrInputProfile = profile;
  },
  setDebugXrAxes(axes) {
    debugState.xrAxes = axes;
  },
  setXrRayVisibleLatched(visible) {
    xrRayVisibleLatched = visible;
  },
  setXrTurnCooldown(seconds) {
    xrTurnCooldown = seconds;
  },
  setXrTurnArmed(armed) {
    xrTurnArmed = armed;
  },
  setXrSelectPressedLastFrame(pressed) {
    xrSelectPressedLastFrame = pressed;
  },
  clearXrAvatarDebug() {
    debugState.xrAvatarDebug = null;
  },
  setDebugLocomotionMode(mode) {
    debugState.locomotionMode = mode;
  },
  setLastAppliedSeatLockId(seatId) {
    lastAppliedSeatLockId = seatId;
  },
  setAvatarMovement(move, turnRate) {
    lastAvatarMove = move;
    lastAvatarTurnRate = turnRate;
  },
  updateLocalPositionDebug,
  teleportToFloor(point) {
    setPlayerPositionForFloorTeleport(point);
    updateLocalPositionDebug();
  },
  setStatus,
  markTelemetry: markXrTelemetry
});

const interactionTargetPerformer = createInteractionTargetPerformer({
  planner: interactionCommandPlanner,
  executeCommands: executeRuntimeCommandList,
  activateEffectSwitch: sceneSwitches.activate,
  getContext: () => ({
    currentSeatId: getCurrentSeatId(),
    pendingSeatId: getPendingSeatId(),
    floorY: sceneTeleportFloorY,
    seatingAvailable: runtimeFlags.avatarSeatingEnabled && Boolean(roomStateClient && roomStateConnected),
    nowMs: performance.now()
  })
});

function getInteractionFrameInput(frameContext: RuntimeFrameContext, options: { forceXrAimRay?: boolean } = {}) {
  return {
    frameContext,
    localAvatarHandFrame: getFrameLocalAvatarHandFrame(frameContext),
    forcedRay: forcedTestInteractionRay,
    forceXrAimRay: options.forceXrAimRay,
    forcedSeatId: forcedTestInteractionSeatId,
    avatarVrMockEnabled,
    syntheticXrState,
    xrPresenting: renderer.xr.isPresenting,
    xrControllerGrips,
    xrControllers,
    playerPosition: localPoseController.getPosition(),
    playerYaw: localPoseController.getYaw(),
    pointerHoveringScene,
    pointerNdc,
    camera,
    raycaster: interactionRaycaster,
    seatMarkerHitMeshes: seatMarkerView.hitMeshes,
    seatAnchorMap: sceneSeatAnchorMap,
    seatAnchors: sceneSeatAnchors,
    teleportFloorY: interactionFloorY(),
    floorAreas: sceneFloorAreas,
    pickFloorLink,
    pickEffectSwitch: sceneSwitches.pick,
    maxDistance: 18,
    view: interactionRayView,
    state: debugState.interactionRay,
    markTelemetry: markXrTelemetry,
    updateSeatMarkerVisuals,
    nowSeconds: () => performance.now() / 1000
  };
}

function createFrameLocalAvatarHandFrame(frameContext: RuntimeFrameContext): LocalAvatarHandFrameResult | null {
  if (avatarVrMockEnabled && syntheticXrState) {
    return createSyntheticLocalAvatarHandFrame(syntheticXrState);
  }

  if (frameContext.source !== "xr" || !renderer.xr.isPresenting) {
    return null;
  }

  const pose = localPoseController.getPose();
  return resolveLocalAvatarHandFrame({
    presenting: renderer.xr.isPresenting,
    inputSources: frameContext.xr?.inputSources ?? [],
    grips: xrControllerGrips,
    controllers: xrControllers,
    xrFrame: frameContext.xr?.frame,
    referenceSpace: frameContext.xr?.referenceSpace ?? null,
    playerOffset: {
      x: pose.position.x,
      y: pose.position.y,
      z: pose.position.z
    },
    playerYaw: pose.yaw
  });
}

function getFrameLocalAvatarHandFrame(frameContext: RuntimeFrameContext): LocalAvatarHandFrameResult | null {
  if (localAvatarHandFrameCache.has(frameContext)) {
    return localAvatarHandFrameCache.get(frameContext) ?? null;
  }
  const handFrame = createFrameLocalAvatarHandFrame(frameContext);
  localAvatarHandFrameCache.set(frameContext, handFrame);
  return handFrame;
}

function confirmInteractionTarget(frameContext: RuntimeFrameContext): void {
  const whiteboardXrDrawInput = canUseWhiteboardXrDrawInput(frameContext);
  if (whiteboardXrDrawInput) {
    const hit = resolveDebugSurfaceHitFromXrPencil(frameContext, "xr-controller");
    if (hit) {
      xrWhiteboardPointerActive = commitDebugSurfaceInput({
        hit,
        source: "xr-controller",
        kind: "pointer-down",
        clientTimeMs: frameContext.nowMs,
        button: "primary"
      });
      lastXrWhiteboardHit = xrWhiteboardPointerActive ? hit : null;
      syncWhiteboardPencilVisuals(frameContext, xrWhiteboardPointerActive);
      if (xrWhiteboardPointerActive) {
        return;
      }
    }
  }
  if (resolveRemoteBrowserXrInputTarget(frameContext)) {
    return;
  }
  if (!whiteboardXrDrawInput) {
    commitDebugSurfaceInputFromFrameRay(frameContext, "pointer-down");
  }
  const target = updateInteractionRayState(getInteractionFrameInput(frameContext));
  interactionTargetPerformer.performTarget(target);
  forcedTestInteractionSeatId = null;
}

/** Ends XR drawing without a stroke: the pencil is hidden and an unfinished stroke is dropped. */
function releaseWhiteboardXrDrawInput(frameContext: RuntimeFrameContext): void {
  if (xrWhiteboardPointerActive) {
    cancelWhiteboardPreview();
  }
  xrWhiteboardPointerActive = false;
  lastXrWhiteboardHit = null;
  syncWhiteboardPencilVisuals(frameContext, false);
}

function updateWhiteboardXrDrawInput(frameContext: RuntimeFrameContext): void {
  const canDraw = canUseWhiteboardXrDrawInput(frameContext);
  if (!canDraw) {
    releaseWhiteboardXrDrawInput(frameContext);
    return;
  }
  const hit = resolveDebugSurfaceHitFromXrPencil(frameContext, "xr-controller");
  if (!xrWhiteboardPointerActive) {
    syncWhiteboardPencilVisuals(frameContext, true);
    if (frameContext.xr?.triggerPressed && hit) {
      xrWhiteboardPointerActive = commitDebugSurfaceInput({
        hit,
        source: "xr-controller",
        kind: "pointer-down",
        clientTimeMs: frameContext.nowMs,
        button: "primary"
      });
      lastXrWhiteboardHit = xrWhiteboardPointerActive ? hit : null;
    }
    return;
  }
  if (!frameContext.xr?.triggerPressed) {
    const committed = lastXrWhiteboardHit
      ? commitDebugSurfaceInput({
        hit: hit ?? lastXrWhiteboardHit,
        source: "xr-controller",
        kind: "pointer-up",
        clientTimeMs: frameContext.nowMs,
        button: "primary"
      })
      : false;
    if (!committed) {
      cancelWhiteboardPreview();
    }
    xrWhiteboardPointerActive = false;
    lastXrWhiteboardHit = null;
    syncWhiteboardPencilVisuals(frameContext, true);
    return;
  }
  const moved = hit
    ? commitDebugSurfaceInput({
      hit,
      source: "xr-controller",
      kind: "pointer-move",
      clientTimeMs: frameContext.nowMs,
      button: "primary"
    })
    : false;
  if (!moved) {
    if (lastXrWhiteboardHit) {
      commitDebugSurfaceInput({
        hit: lastXrWhiteboardHit,
        source: "xr-controller",
        kind: "pointer-up",
        clientTimeMs: frameContext.nowMs,
        button: "primary"
      });
    } else {
      cancelWhiteboardPreview();
    }
    xrWhiteboardPointerActive = false;
    lastXrWhiteboardHit = null;
    syncWhiteboardPencilVisuals(frameContext, true);
    return;
  }
  lastXrWhiteboardHit = hit;
  syncWhiteboardPencilVisuals(frameContext, xrWhiteboardPointerActive);
}

function executeFrameRuntimeCommandList(frameContext: RuntimeFrameContext, commands: FrameLocomotionCommand[]): void {
  executeFrameLocomotionCommands(commands, {
    executeRuntimeCommands: executeRuntimeCommandList,
    confirmInteractionTarget() {
      confirmInteractionTarget(frameContext);
    }
  });
}

function resolveNonFrameInteractionContext(): RuntimeFrameContext | null {
  if (renderer.xr.isPresenting || (avatarVrMockEnabled && syntheticXrState)) {
    return lastRuntimeFrameContext?.source === "xr" ? lastRuntimeFrameContext : null;
  }
  return sampleRuntimeFrameContext(0, Date.now());
}

function confirmLatestInteractionTarget(): void {
  const frameContext = resolveNonFrameInteractionContext();
  if (!frameContext) {
    return;
  }
  confirmInteractionTarget(frameContext);
}

function supportsAudioOutputSelection(): boolean {
  const context = audioContext as AudioContext & { setSinkId?: (deviceId: string) => Promise<void> } | null;
  return Boolean(context?.setSinkId) || "setSinkId" in HTMLMediaElement.prototype;
}

function canUseScreenShareControl(): boolean {
  if (meetingToolsCurrent) return !meetingTools?.busy() && planMeetingTool(meetingToolsCurrent(), { kind: "screen" }).kind !== "blocked";
  const activeObject = activeMediaObjectForSurface(selectedMediaSurfaceId);
  return debugState.access.canStartScreenShare
    && roomStateConnected
    && !activeObject
    && surfaceAllowsObject(selectedMediaSurfaceId, SCREEN_SHARE_OBJECT_TYPE)
    && (shareMockEnabled || (runtimeFlags.screenShare && browserMediaCapabilities.screenShare.supported));
}

function canUseWhiteboardControl(): boolean {
  if (meetingToolsCurrent) {
    const decision = planMeetingTool(meetingToolsCurrent(), { kind: "board" });
    return !meetingTools?.busy() && decision.kind !== "blocked"
      && !(decision.plan.previous?.type === WHITEBOARD_OBJECT_TYPE && decision.plan.surfaceId === selectedMediaSurfaceId);
  }
  const activeObject = activeMediaObjectForSurface(selectedMediaSurfaceId);
  return debugState.access.canCreateWhiteboard
    && roomStateConnected
    && !activeObject
    && surfaceAllowsObject(selectedMediaSurfaceId, WHITEBOARD_OBJECT_TYPE);
}

function canClearWhiteboardControl(): boolean {
  return hasRoomPermission(debugState.access.permissions, "whiteboard.clear")
    && roomStateConnected
    && !meetingTools?.busy()
    && Boolean(activeWhiteboardObjectForSurface(selectedMediaSurfaceId));
}

function canStopWhiteboardControl(): boolean {
  const object = activeWhiteboardObjectForSurface(selectedMediaSurfaceId);
  return Boolean(object && !meetingTools?.busy() && canStopOnServer(object));
}

function canUseWhiteboardDrawTool(): boolean {
  return hasRoomPermission(debugState.access.permissions, "whiteboard.draw")
    && roomStateConnected
    && Boolean(currentWhiteboardObject());
}

function canUseMarkdownBoardControl(): boolean {
  if (meetingToolsCurrent) {
    const decision = planMeetingTool(meetingToolsCurrent(), { kind: "sticky" });
    return !meetingTools?.busy() && decision.kind !== "blocked" && decision.plan.previous?.type !== MARKDOWN_BOARD_OBJECT_TYPE;
  }
  const activeObject = activeMediaObjectForSurface(selectedMediaSurfaceId);
  return debugState.access.canCreateMarkdownBoard
    && roomStateConnected
    && !activeObject
    && surfaceAllowsObject(selectedMediaSurfaceId, MARKDOWN_BOARD_OBJECT_TYPE);
}

function canEditMarkdownBoardControl(): boolean {
  return hasRoomPermission(debugState.access.permissions, "markdown-board.edit")
    && roomStateConnected
    && Boolean(currentMarkdownBoardObject());
}

function canStopMarkdownBoardControl(): boolean {
  const object = activeMarkdownBoardObjectForSurface(selectedMediaSurfaceId);
  return Boolean(object && !meetingTools?.busy() && canStopOnServer(object));
}

function latestStickyNoteId(object: MediaObjectInstance<MarkdownBoardState> | null = currentMarkdownBoardObject()): string | null {
  return object?.state.notes[object.state.notes.length - 1]?.noteId ?? null;
}

function syncMarkdownBoardControls(): void {
  const canView = hasRoomPermission(debugState.access.permissions, "markdown-board.view");
  const canEdit = canEditMarkdownBoardControl();
  const board = currentMarkdownBoardObject();
  startMarkdownBoardButton.hidden = !debugState.access.canCreateMarkdownBoard;
  startMarkdownBoardButton.disabled = !canUseMarkdownBoardControl();
  markdownBoardControlEl.hidden = !canView && !debugState.access.canCreateMarkdownBoard;
  markdownBoardNoteText.disabled = !canEdit;
  addStickyNoteButton.disabled = !canEdit;
  updateStickyNoteButton.disabled = !canEdit || !latestStickyNoteId(board);
  moveStickyNoteButton.disabled = !canEdit || !latestStickyNoteId(board);
  deleteStickyNoteButton.disabled = !canEdit || !latestStickyNoteId(board);
  stopMarkdownBoardButton.hidden = !hasRoomPermission(debugState.access.permissions, "surface.stop-object");
  stopMarkdownBoardButton.disabled = !canStopMarkdownBoardControl();
  if (!board) {
    markdownBoardStatusEl.textContent = canView ? t("meeting.board.stickyIdle", { surface: getMediaSurfaceLabel(selectedMediaSurfaceId) }) : "";
  } else if (debugState.markdownBoard.errorCode) {
    markdownBoardStatusEl.textContent = `Sticky board issue: ${debugState.markdownBoard.errorCode}`;
  } else {
    const latest = board.state.notes.at(-1);
    markdownBoardStatusEl.textContent = t("meeting.board.stickyActive", { surface: getMediaSurfaceLabel(board.surfaceId), count: board.state.notes.length })
      + (latest ? ` · ${t("meeting.board.lastSticky", { text: latest.text.slice(0, 80) })}` : "");
  }
}

function syncWhiteboardControls(): void {
  const canDraw = canUseWhiteboardDrawTool();
  if (!canDraw) {
    whiteboardDrawToolActive = false;
    whiteboardPointerActive = false;
    xrWhiteboardPointerActive = false;
    syncWhiteboardPencilVisuals(lastRuntimeFrameContext, false);
  }
  startWhiteboardButton.hidden = !debugState.access.canCreateWhiteboard;
  drawWhiteboardButton.hidden = !hasRoomPermission(debugState.access.permissions, "whiteboard.draw");
  clearWhiteboardButton.hidden = !hasRoomPermission(debugState.access.permissions, "whiteboard.clear");
  stopWhiteboardButton.hidden = !hasRoomPermission(debugState.access.permissions, "surface.stop-object");
  startWhiteboardButton.disabled = !canUseWhiteboardControl();
  drawWhiteboardButton.disabled = !canDraw;
  drawWhiteboardButton.textContent = t(whiteboardDrawToolActive ? "meeting.board.drawing" : "meeting.board.notDrawing");
  drawWhiteboardButton.setAttribute("aria-pressed", whiteboardDrawToolActive ? "true" : "false");
  drawWhiteboardButton.classList.toggle("tool-active", whiteboardDrawToolActive);
  renderer.domElement.style.cursor = whiteboardDrawToolActive ? "crosshair" : "";
  clearWhiteboardButton.disabled = !canClearWhiteboardControl();
  stopWhiteboardButton.disabled = !canStopWhiteboardControl();
  const board = activeWhiteboardObjectForSurface(selectedMediaSurfaceId);
  const status = document.getElementById("meeting-drawing-status");
  if (status) status.textContent = board
    ? t("meeting.board.active", { surface: getMediaSurfaceLabel(board.surfaceId), count: board.state.strokes.length })
    : t("meeting.board.idle", { surface: getMediaSurfaceLabel(selectedMediaSurfaceId) });
}

function canStopLocalScreenShare(): boolean {
  const activeObject = activeScreenShareObjectForSurface(selectedMediaSurfaceId);
  return Boolean(activeObject && activeObject.ownerParticipantId === participantId && canStopMeetingShow(activeObject));
}

function surfaceInputSourceFromPointer(event: PointerEvent): SurfaceInputSource {
  return event.pointerType === "touch" ? "touch" : "mouse";
}

function surfaceInputButtonFromPointer(button: number): SurfaceInputButton | undefined {
  if (button === 0) {
    return "primary";
  }
  if (button === 1) {
    return "middle";
  }
  if (button === 2) {
    return "secondary";
  }
  return undefined;
}

function resolveDebugSurfaceHit(ray: THREE.Ray, source: SurfaceInputSource): ResolvedSurfaceHit | null {
  return resolveSurfaceHitFromRay({
    ray,
    raycaster: surfaceInputRaycaster,
    source,
    surfaces: Array.from(mediaSurfaceViews.values()).map((surface) => ({
      surfaceId: surface.surfaceId,
      objectId: activeMediaObjectIdForSurface(surface.surfaceId),
      object: surface.object,
      widthPx: surface.widthPx,
      heightPx: surface.heightPx,
      inputEnabled: isMediaSurfaceInputEnabled(surface)
    }))
  });
}

function resolveDebugSurfaceHitFromPointer(clientX: number, clientY: number, source: SurfaceInputSource): ResolvedSurfaceHit | null {
  updatePointerNdcFromClientPosition(clientX, clientY);
  surfaceInputRaycaster.setFromCamera(pointerNdc, camera);
  return resolveDebugSurfaceHit(surfaceInputRaycaster.ray.clone(), source);
}

function resolveDebugSurfaceRayHit(frameContext: RuntimeFrameContext, source: SurfaceInputSource, options: { forceXrAimRay?: boolean } = {}): { ray: THREE.Ray; hit: ResolvedSurfaceHit } | null {
  const resolvedRay = resolveRuntimeInteractionRay(getInteractionFrameInput(frameContext, options));
  if (!resolvedRay) {
    return null;
  }
  const hit = resolveDebugSurfaceHit(resolvedRay.ray, source);
  return hit ? { ray: resolvedRay.ray, hit } : null;
}

function resolveDebugSurfaceHitFromFrameRay(frameContext: RuntimeFrameContext, source: SurfaceInputSource, options: { forceXrAimRay?: boolean } = {}): ResolvedSurfaceHit | null {
  return resolveDebugSurfaceRayHit(frameContext, source, options)?.hit ?? null;
}

function resolveWhiteboardPencilPose(frameContext: RuntimeFrameContext): XrPencilPose | null {
  const handFrame = getFrameLocalAvatarHandFrame(frameContext);
  return resolveXrPencilPose({
    handPose: handFrame?.worldHandPoses.rightHand ?? null,
    tipLocalZ: WHITEBOARD_PENCIL_TIP_LOCAL_Z,
    orientationOffset: WHITEBOARD_PENCIL_GRIP_ROTATION
  });
}

function resolveDebugSurfaceHitFromXrPencil(frameContext: RuntimeFrameContext, source: SurfaceInputSource): ResolvedSurfaceHit | null {
  const pencilPose = resolveWhiteboardPencilPose(frameContext);
  if (!pencilPose) {
    return null;
  }
  for (const surface of mediaSurfaceViews.values()) {
    surface.object.updateMatrixWorld(true);
  }
  return resolveSurfaceHitFromPlanePoint({
    point: pencilPose.tipWorld,
    source,
    surfaces: Array.from(mediaSurfaceViews.values()).map((surface) => ({
      surfaceId: surface.surfaceId,
      objectId: activeMediaObjectIdForSurface(surface.surfaceId),
      object: surface.object,
      widthPx: surface.widthPx,
      heightPx: surface.heightPx,
      widthM: surface.widthM,
      heightM: surface.heightM,
      maxDistanceM: surface.maxDistanceM,
      inputEnabled: isMediaSurfaceInputEnabled(surface)
    }))
  });
}

function renderActiveWhiteboardAfterPreviewChange(): void {
  const object = currentWhiteboardObject();
  if (object) {
    getWhiteboardRuntime(object.surfaceId).render(object.state);
  }
}

function cancelWhiteboardPreview(): void {
  for (const runtime of whiteboardRuntimes.values()) {
    runtime.clearPreview();
  }
  renderActiveWhiteboardAfterPreviewChange();
}

function attachWhiteboardPreviewToSurface(surfaceId: string): RuntimeMediaSurfaceView {
  const surface = getMediaSurfaceView(surfaceId);
  if (whiteboardPreviewLine.parent !== surface.object) {
    surface.object.add(whiteboardPreviewLine);
    whiteboardPreviewLine.position.set(0, 0, 0.018);
  }
  return surface;
}

function applyWhiteboardPreviewOverlay(surfaceId: string, stroke: WhiteboardStroke | null): void {
  const points = stroke?.points ?? [];
  if (points.length < 2) {
    whiteboardPreviewGeometry.setDrawRange(0, 0);
    whiteboardPreviewLine.visible = false;
    return;
  }

  const surface = attachWhiteboardPreviewToSurface(surfaceId);
  const count = Math.min(points.length, WHITEBOARD_MAX_POINTS_PER_STROKE);
  for (let index = 0; index < count; index += 1) {
    const point = points[index]!;
    const offset = index * 3;
    whiteboardPreviewPositions[offset] = (point.u - 0.5) * surface.widthM;
    whiteboardPreviewPositions[offset + 1] = (0.5 - point.v) * surface.heightM;
    whiteboardPreviewPositions[offset + 2] = 0;
  }
  whiteboardPreviewPositionAttribute.needsUpdate = true;
  whiteboardPreviewGeometry.setDrawRange(0, count);
  whiteboardPreviewLine.visible = true;
}

function syncWhiteboardPencilVisuals(frameContext: RuntimeFrameContext | null, visible: boolean): void {
  const pencilPose = visible && frameContext ? resolveWhiteboardPencilPose(frameContext) : null;
  for (const [index, pencil] of whiteboardPencils.entries()) {
    const pencilVisible = Boolean(pencilPose && index === pencilPose.sourceIndex);
    pencil.visible = pencilVisible;
    if (pencilVisible && pencilPose) {
      pencil.position.copy(pencilPose.anchorWorld);
      pencil.quaternion.copy(pencilPose.orientationWorld);
    }
  }
  debugState.whiteboard.xrPencilVisible = whiteboardPencils.some((pencil) => pencil.visible);
}

function canUseWhiteboardXrDrawInput(frameContext: RuntimeFrameContext): boolean {
  return frameContext.source === "xr"
    && whiteboardDrawToolActive
    && hasRoomPermission(debugState.access.permissions, "whiteboard.draw")
    && roomStateConnected
    && Boolean(currentWhiteboardObject());
}

function commitDebugSurfaceInput(input: {
  hit: ResolvedSurfaceHit | null;
  source: SurfaceInputSource;
  kind: SurfaceInputKind;
  clientTimeMs: number;
  button?: SurfaceInputButton;
  pressure?: number;
  key?: string;
  text?: string;
  scrollDelta?: SurfaceInputScrollDelta;
  routeMediaObjectInput?: boolean;
}): boolean {
  recordSurfaceInputHit(debugState.surfaceInput, input.hit);
  surfaceInputSeq += 1;
  const target = whiteboardDrawToolActive && input.hit && input.routeMediaObjectInput !== false
    ? activeMediaObjectForSurface(input.hit.surfaceId) : null;
  const resolution = resolveSurfaceInputEvent({
    roomId,
    participantId,
    permissions: debugState.access.permissions,
    hit: input.hit,
    kind: input.kind,
    source: input.source,
    clientTimeMs: input.clientTimeMs,
    seq: surfaceInputSeq,
    focusedSurfaceId: debugState.surfaceInput.focusedSurfaceId,
    drawingOnWhiteboard: target?.type === WHITEBOARD_OBJECT_TYPE && target.status === "active" &&
      (!input.hit?.objectId || input.hit.objectId === target.objectId),
    button: input.button,
    pressure: input.pressure,
    key: input.key,
    text: input.text,
    scrollDelta: input.scrollDelta
  });
  const resolvedEvent = resolution.accepted && !resolution.event.objectId
    ? { ...resolution.event, objectId: activeMediaObjectIdForSurface(resolution.event.surfaceId) }
    : resolution.accepted
      ? resolution.event
      : null;
  applySurfaceInputResolution(debugState.surfaceInput, resolvedEvent ? { accepted: true, event: resolvedEvent } : resolution);
  if (resolvedEvent && input.routeMediaObjectInput !== false) {
    routeSurfaceInputToMediaObject(resolvedEvent);
  }
  const activeObject = resolvedEvent ? activeMediaObjectForSurface(resolvedEvent.surfaceId) : null;
  const shouldFocusSurface = input.kind === "click" || (input.kind === "pointer-down" && activeObject?.type === REMOTE_BROWSER_OBJECT_TYPE);
  if (resolvedEvent && shouldFocusSurface && hasRoomPermission(debugState.access.permissions, "surface.select")) {
    tryFocusSurface({ state: debugState.surfaceInput, permissions: debugState.access.permissions, hit: input.hit });
  }
  return Boolean(resolvedEvent);
}

function commitDebugSurfaceInputFromPointer(event: PointerEvent, kind: SurfaceInputKind): boolean {
  const source = surfaceInputSourceFromPointer(event);
  const hit = resolveDebugSurfaceHitFromPointer(event.clientX, event.clientY, source);
  return commitDebugSurfaceInput({
    hit,
    source,
    kind,
    clientTimeMs: Date.now(),
    button: surfaceInputButtonFromPointer(event.button),
    pressure: event.pressure
  });
}

function commitRemoteBrowserHoverMoveFromPointer(event: PointerEvent): boolean {
  if (event.pointerType === "touch" || renderer.xr.isPresenting) {
    return false;
  }
  const nowMs = Date.now();
  if (nowMs - lastRemoteBrowserHoverMoveAtMs < REMOTE_BROWSER_HOVER_MOVE_INTERVAL_MS) {
    return false;
  }
  const hit = resolveDebugSurfaceHitFromPointer(event.clientX, event.clientY, "mouse");
  if (!hit || !activeRemoteBrowserObjectForSurface(hit.surfaceId)) {
    return false;
  }
  const committed = commitDebugSurfaceInput({
    hit,
    source: "mouse",
    kind: "pointer-move",
    clientTimeMs: nowMs,
    button: surfaceInputButtonFromPointer(event.button),
    pressure: event.pressure
  });
  if (committed) {
    lastRemoteBrowserHoverMoveAtMs = nowMs;
  }
  return committed;
}

function commitDebugSurfaceInputFromFocusedKeyboard(kind: Extract<SurfaceInputKind, "key-down" | "key-up">, event: KeyboardEvent): boolean {
  const focusedSurfaceId = debugState.surfaceInput.focusedSurfaceId;
  if (!focusedSurfaceId) {
    return false;
  }
  const surface = mediaSurfaceViews.get(focusedSurfaceId);
  if (!surface) {
    return false;
  }
  const uv = debugState.surfaceInput.lastHit?.uv ?? { u: 0.5, v: 0.5 };
  const hit = createSyntheticSurfaceHit({
    surfaceId: focusedSurfaceId,
    objectId: activeMediaObjectIdForSurface(focusedSurfaceId),
    source: "keyboard",
    uv,
    widthPx: surface.widthPx,
    heightPx: surface.heightPx,
    inputEnabled: isMediaSurfaceInputEnabled(surface)
  });
  return commitDebugSurfaceInput({
    hit,
    source: "keyboard",
    kind,
    clientTimeMs: Date.now(),
    key: event.key,
    text: event.key.length === 1 ? event.key : undefined
  });
}

function clampScrollDeltaPx(value: number): number {
  if (!Number.isFinite(value)) {
    return 0;
  }
  return Number(Math.max(-1600, Math.min(1600, value)).toFixed(2));
}

function scrollDeltaFromWheelEvent(event: WheelEvent): SurfaceInputScrollDelta {
  const scale = event.deltaMode === WheelEvent.DOM_DELTA_LINE
    ? 40
    : event.deltaMode === WheelEvent.DOM_DELTA_PAGE
      ? DEBUG_SURFACE_HEIGHT_PX
      : 1;
  return {
    x: clampScrollDeltaPx(event.deltaX * scale),
    y: clampScrollDeltaPx(event.deltaY * scale)
  };
}

function commitDebugSurfaceInputFromFrameRay(frameContext: RuntimeFrameContext, kind: SurfaceInputKind): boolean {
  const source: SurfaceInputSource = frameContext.source === "xr" ? "xr-controller" : "mouse";
  const hit = resolveDebugSurfaceHitFromFrameRay(frameContext, source);
  if (!hit) {
    return false;
  }
  const activeObject = activeMediaObjectForSurface(hit.surfaceId);
  const whiteboardXrToolCanDraw = frameContext.source === "xr" && whiteboardDrawToolActive && canUseWhiteboardDrawTool();
  return commitDebugSurfaceInput({
    hit,
    source,
    kind,
    clientTimeMs: frameContext.nowMs,
    button: "primary",
    routeMediaObjectInput: activeObject?.type !== WHITEBOARD_OBJECT_TYPE || whiteboardXrToolCanDraw
  });
}

function isRemoteBrowserXrInputActive(frameContext: RuntimeFrameContext): boolean {
  const remoteBrowser = currentRemoteBrowserObject();
  const surface = remoteBrowser ? mediaSurfaceViews.get(remoteBrowser.surfaceId) : null;
  return frameContext.source === "xr"
    && Boolean(remoteBrowser)
    && Boolean(surface && isMediaSurfaceInputEnabled(surface));
}

function remoteBrowserVrKeyboardTargetDebugId(target: RemoteBrowserVrKeyboardTarget | null): string | null {
  return target?.kind === "toggle" ? "toggle" : target?.keyId ?? null;
}

function syncRemoteBrowserVrKeyboardState(active: boolean): void {
  const remoteBrowser = currentRemoteBrowserObject();
  const surface = remoteBrowser ? mediaSurfaceViews.get(remoteBrowser.surfaceId) : null;
  const keyboardActive = active && Boolean(surface && isMediaSurfaceInputEnabled(surface));
  if (keyboardActive && surface) {
    mountRemoteBrowserVrKeyboard(remoteBrowserVrKeyboardView, surface.object);
  }
  if (!keyboardActive) {
    remoteBrowserVrKeyboardOpen = false;
    remoteBrowserVrKeyboardPress = null;
  }
  setRemoteBrowserVrKeyboardActive(remoteBrowserVrKeyboardView, keyboardActive);
  setRemoteBrowserVrKeyboardOpen(remoteBrowserVrKeyboardView, keyboardActive && remoteBrowserVrKeyboardOpen);
  debugState.remoteBrowser.xrKeyboardToggleVisible = keyboardActive;
  debugState.remoteBrowser.xrKeyboardVisible = keyboardActive && remoteBrowserVrKeyboardOpen;
  debugState.remoteBrowser.xrKeyboardOpen = keyboardActive && remoteBrowserVrKeyboardOpen;
  debugState.remoteBrowser.xrKeyboardLayout = remoteBrowserVrKeyboardView.currentLayoutId;
  if (!active) {
    debugState.remoteBrowser.xrKeyboardHoveredKey = null;
    debugState.remoteBrowser.xrKeyboardHoveredTarget = null;
    debugState.remoteBrowser.xrKeyboardPressedTarget = null;
  }
}

function resolveRemoteBrowserXrRay(frameContext: RuntimeFrameContext): { ray: THREE.Ray } | null {
  if (!isRemoteBrowserXrInputActive(frameContext)) {
    return null;
  }
  return resolveRuntimeInteractionRay(getInteractionFrameInput(frameContext, { forceXrAimRay: true }));
}

function resolveRemoteBrowserXrInputTarget(frameContext: RuntimeFrameContext): {
  ray: THREE.Ray;
  keyboardHit: RemoteBrowserVrKeyboardHit | null;
  surfaceHit: ResolvedSurfaceHit | null;
} | null {
  const browserActive = isRemoteBrowserXrInputActive(frameContext);
  syncRemoteBrowserVrKeyboardState(browserActive);
  if (!browserActive) {
    return null;
  }
  const resolvedRay = resolveRemoteBrowserXrRay(frameContext);
  if (!resolvedRay) {
    return null;
  }
  const keyboardHit = resolveRemoteBrowserVrKeyboardHit({
    view: remoteBrowserVrKeyboardView,
    ray: resolvedRay.ray,
    raycaster: remoteBrowserVrKeyboardRaycaster
  });
  const surfaceHit = keyboardHit ? null : resolveDebugSurfaceHit(resolvedRay.ray, "xr-controller");
  return keyboardHit || surfaceHit
    ? { ray: resolvedRay.ray, keyboardHit, surfaceHit }
    : null;
}

function showRemoteBrowserXrRayPoint(input: { ray: THREE.Ray; point: THREE.Vector3; targetKind: "surface" | "keyboard"; color: number; visualEndOffsetM?: number; showReticle?: boolean }): void {
  showInteractionRayPointView({
    view: interactionRayView,
    state: debugState.interactionRay,
    ray: input.ray,
    point: input.point,
    targetKind: input.targetKind,
    mode: "xr-right-stick",
    color: input.color,
    visualEndOffsetM: input.visualEndOffsetM,
    showReticle: input.showReticle,
    markTelemetry: markXrTelemetry
  });
}

function showRemoteBrowserXrSurfaceRay(ray: THREE.Ray, hit: ResolvedSurfaceHit): void {
  showRemoteBrowserXrRayPoint({
    ray,
    point: typeof hit.distanceM === "number" ? ray.at(hit.distanceM, new THREE.Vector3()) : ray.at(3, new THREE.Vector3()),
    targetKind: "surface",
    color: 0xffc857
  });
}

function showRemoteBrowserVrKeyboardRay(ray: THREE.Ray, hit: RemoteBrowserVrKeyboardHit): void {
  showRemoteBrowserXrRayPoint({
    ray,
    point: hit.point,
    targetKind: "keyboard",
    color: 0xff8c42,
    visualEndOffsetM: XR_REMOTE_BROWSER_KEYBOARD_RAY_END_OFFSET_M,
    showReticle: false
  });
}

function commitRemoteBrowserXrScrollInput(frameContext: RuntimeFrameContext, hit: ResolvedSurfaceHit | null, triggerPressed: boolean): boolean {
  if (!hit || triggerPressed) {
    return false;
  }
  const axis = frameContext.xr?.sanitizedAxes.turnY ?? 0;
  if (Math.abs(axis) < XR_REMOTE_BROWSER_SCROLL_AXIS_THRESHOLD) {
    return false;
  }
  if (frameContext.nowMs - lastXrRemoteBrowserScrollAtMs < XR_REMOTE_BROWSER_SCROLL_INTERVAL_MS) {
    return false;
  }
  lastXrRemoteBrowserScrollAtMs = frameContext.nowMs;
  return commitDebugSurfaceInput({
    hit,
    source: "xr-controller",
    kind: "scroll",
    clientTimeMs: frameContext.nowMs,
    scrollDelta: {
      x: 0,
      y: clampScrollDeltaPx(axis * XR_REMOTE_BROWSER_SCROLL_DELTA_PX)
    }
  });
}

function commitRemoteBrowserVrKeyboardInput(input: { keyId: string | null; key?: string; text?: string }, nowMs: number): boolean {
  if (!input.keyId || (!input.key && !input.text)) {
    return false;
  }
  const remoteBrowser = activeRemoteBrowserObjectForSurface(selectedMediaSurfaceId) ?? findActiveRemoteBrowserObject();
  const surfaceId = remoteBrowser?.surfaceId ?? selectedMediaSurfaceId;
  const surface = mediaSurfaceViews.get(surfaceId);
  if (!surface) {
    return false;
  }
  const uv = debugState.surfaceInput.lastHit?.surfaceId === surfaceId
    ? debugState.surfaceInput.lastHit.uv
    : { u: 0.5, v: 0.5 };
  const hit = createSyntheticSurfaceHit({
    surfaceId,
    objectId: activeMediaObjectIdForSurface(surfaceId),
    source: "keyboard",
    uv,
    widthPx: surface.widthPx,
    heightPx: surface.heightPx,
    inputEnabled: isMediaSurfaceInputEnabled(surface)
  });
  if (debugState.surfaceInput.focusedSurfaceId !== surfaceId) {
    tryFocusSurface({ state: debugState.surfaceInput, permissions: debugState.access.permissions, hit });
  }
  const committed = commitDebugSurfaceInput({
    hit,
    source: "keyboard",
    kind: "key-down",
    clientTimeMs: nowMs,
    key: input.key,
    text: input.text
  });
  if (committed) {
    debugState.remoteBrowser.xrKeyboardLastKey = input.keyId;
  }
  return committed;
}

function handleRemoteBrowserVrKeyboardHit(hit: RemoteBrowserVrKeyboardHit, nowMs: number): boolean {
  const plan = planRemoteBrowserVrKeyboardInput({
    keyboardActive: true,
    confirmInteraction: true,
    hit
  });
  if (plan.toggleKeyboard) {
    remoteBrowserVrKeyboardOpen = !remoteBrowserVrKeyboardOpen;
    syncRemoteBrowserVrKeyboardState(true);
    debugState.remoteBrowser.xrKeyboardLastKey = "toggle";
    return true;
  }
  if (plan.layoutNext) {
    const layoutId = cycleRemoteBrowserVrKeyboardLayout(remoteBrowserVrKeyboardView);
    debugState.remoteBrowser.xrKeyboardLayout = layoutId;
    debugState.remoteBrowser.xrKeyboardLastKey = plan.keyId;
    return true;
  }
  return commitRemoteBrowserVrKeyboardInput(plan, nowMs);
}

function updateRemoteBrowserXrInput(frameContext: RuntimeFrameContext): boolean {
  const pointerWasActive = xrRemoteBrowserPointerActive;
  const browserActive = isRemoteBrowserXrInputActive(frameContext);
  const triggerPressed = Boolean(frameContext.xr?.triggerPressed);
  if (!triggerPressed && remoteBrowserVrKeyboardPress) {
    remoteBrowserVrKeyboardPress = null;
  }
  const target = browserActive ? resolveRemoteBrowserXrInputTarget(frameContext) : null;
  if (!browserActive) {
    syncRemoteBrowserVrKeyboardState(false);
  }
  const keyboardHit = target?.keyboardHit ?? null;
  const visibleKeyboardHit = remoteBrowserVrKeyboardPress ?? keyboardHit;
  const pressedTarget = targetFromRemoteBrowserVrKeyboardHit(remoteBrowserVrKeyboardPress);
  const hoveredTarget = targetFromRemoteBrowserVrKeyboardHit(keyboardHit);
  const surfaceHit = visibleKeyboardHit ? null : target?.surfaceHit ?? null;
  const fallbackRay = !target && remoteBrowserVrKeyboardPress && browserActive ? resolveRemoteBrowserXrRay(frameContext) : null;
  const ray = target?.ray ?? fallbackRay?.ray ?? null;
  setRemoteBrowserVrKeyboardTargets(remoteBrowserVrKeyboardView, hoveredTarget, pressedTarget);
  debugState.remoteBrowser.xrKeyboardHoveredKey = keyboardHit?.kind === "key" ? keyboardHit.key.id : null;
  debugState.remoteBrowser.xrKeyboardHoveredTarget = remoteBrowserVrKeyboardTargetDebugId(hoveredTarget);
  debugState.remoteBrowser.xrKeyboardPressedTarget = remoteBrowserVrKeyboardTargetDebugId(pressedTarget);
  if (ray && visibleKeyboardHit) {
    showRemoteBrowserVrKeyboardRay(ray, visibleKeyboardHit);
  } else if (target && surfaceHit) {
    showRemoteBrowserXrSurfaceRay(target.ray, surfaceHit);
  }
  const scrollCommitted = commitRemoteBrowserXrScrollInput(frameContext, surfaceHit, triggerPressed);
  const plan = planRemoteBrowserXrPointer({
    browserActive,
    pointerActive: xrRemoteBrowserPointerActive,
    triggerPressed,
    confirmInteraction: visibleKeyboardHit ? false : frameContext.intents.confirmInteraction,
    hasHit: Boolean(surfaceHit),
    hasLastHit: Boolean(lastXrRemoteBrowserHit)
  });
  const hit = plan.useLastHit ? lastXrRemoteBrowserHit : surfaceHit;
  const committed = plan.kind
    ? commitDebugSurfaceInput({
      hit,
      source: "xr-controller",
      kind: plan.kind,
      clientTimeMs: frameContext.nowMs,
      button: "primary"
    })
    : false;
  xrRemoteBrowserPointerActive = plan.nextPointerActive && (!plan.kind || committed);
  if (xrRemoteBrowserPointerActive && surfaceHit) {
    lastXrRemoteBrowserHit = surfaceHit;
  } else if (!xrRemoteBrowserPointerActive) {
    lastXrRemoteBrowserHit = null;
  }
  if (!xrRemoteBrowserPointerActive && keyboardHit && frameContext.intents.confirmInteraction && !remoteBrowserVrKeyboardPress) {
    remoteBrowserVrKeyboardPress = keyboardHit;
    handleRemoteBrowserVrKeyboardHit(keyboardHit, frameContext.nowMs);
  }
  return Boolean(visibleKeyboardHit || surfaceHit) || pointerWasActive || xrRemoteBrowserPointerActive || scrollCommitted;
}

function formatDeviceLabel(device: MediaDeviceInfo, fallbackLabel: string, index: number): string {
  return device.label || `${fallbackLabel} ${index + 1}`;
}

function renderAudioDeviceOptions(select: HTMLSelectElement, devices: MediaDeviceInfo[], selectedId: string, fallbackLabel: string): void {
  select.replaceChildren();
  const defaultOption = document.createElement("option");
  defaultOption.value = "default";
  defaultOption.dataset.i18n = fallbackLabel === "Microphone" ? "audio.defaultMicrophone" : "audio.defaultSpeaker";
  defaultOption.textContent = t(defaultOption.dataset.i18n as "audio.defaultMicrophone" | "audio.defaultSpeaker");
  defaultOption.selected = selectedId === "default" || !devices.some((device) => device.deviceId === selectedId);
  select.appendChild(defaultOption);
  devices.forEach((device, index) => {
    const option = document.createElement("option");
    option.value = device.deviceId;
    option.textContent = formatDeviceLabel(device, fallbackLabel, index);
    option.selected = device.deviceId === selectedId;
    select.appendChild(option);
  });
}

function updateAudioMeter(fill: HTMLDivElement, level: number): void {
  fill.style.width = `${Math.round(Math.max(0, Math.min(1, level)) * 100)}%`;
}

function updateAudioDeviceStatus(message: string): void {
  audioDeviceStatusEl.textContent = message;
}

function syncAudioControls(): void {
  const audioUnsupported = runtimeFlags.audioJoin && !audioMockEnabled && !browserMediaCapabilities.audioInput.supported;
  const unavailable = !runtimeFlags.audioJoin || !roomEntered || spaceLeaving || sessionControlBlocked || avatarSandboxEnabled;
  const busy = audioActionInFlight || mediaRoomTransitionInFlight || audioDisabling;
  const reconnecting = audioReconnecting;
  const feedback = audioFeedback ?? (audioConnectionLost ? { key: "audio.connectionLost" } as const : null);
  let label: LocalizedText;
  let title: LocalizedText | undefined;
  if (!runtimeFlags.audioJoin) {
    label = { key: "audio.disabled" };
    title = { key: "audio.disabledTitle" };
  } else if (audioUnsupported) {
    label = { key: "audio.unsupported" };
    title = { key: "audio.unsupportedTitle", params: { reason: describeMediaCapabilityReason(browserMediaCapabilities.audioInput.reason) } };
  } else if (reconnecting || (mediaRoomTransitionInFlight && audioSessionJoined)) {
    label = { key: "audio.reconnecting" };
  } else if (busy) {
    label = { key: audioDisabling ? "audio.leave" : audioSessionJoined ? "audio.changingMic" : "audio.connecting" };
  } else if (audioSessionJoined) {
    label = { key: microphoneEnabled ? "audio.turnOff" : "audio.turnOn" };
    title = { key: microphoneEnabled ? "audio.muteTitle" : "audio.unmuteTitle" };
  } else {
    label = { key: audioConnectionLost ? "audio.reconnect" : joinMutedPreference ? "audio.joinMuted" : "audio.join" };
    title = { key: audioConnectionLost ? "audio.connectionLost" : joinMutedPreference ? "audio.joinMutedTitle" : "audio.joinTitle" };
  }
  joinAudioButton.disabled = unavailable || audioUnsupported;
  joinAudioButton.setAttribute("aria-disabled", String(busy || reconnecting));
  joinAudioButton.textContent = renderText(label);
  joinAudioButton.title = renderText(title ?? label);
  joinAudioButton.dataset.microphone = microphoneEnabled ? "on" : "off";
  leaveAudioButton.disabled = unavailable || audioDisabling || (!audioSessionJoined && !audioActionInFlight && !audioConnectionLost);
  joinMutedCheckbox.disabled = unavailable || audioUnsupported || busy || audioSessionJoined || audioConnectionLost;
  micSelect.disabled = unavailable || busy || reconnecting;
  const status = feedback ? renderText(feedback)
    : reconnecting ? t("audio.reconnecting")
      : audioSessionJoined ? t(microphoneEnabled ? "status.audioLive" : "status.muted")
        : voicePlaybackDisabled ? t("status.audioLeft") : "";
  localAudioStatus.classList.toggle("visually-hidden", !feedback);
  if (localAudioStatus.textContent !== status) localAudioStatus.textContent = status;
}

function syncRemoteMicStatus(): void {
  if (debugState.remoteParticipants.length === 0) {
    remoteMicStatusEl.textContent = t("people.microphonesIdle");
    return;
  }
  const status = debugState.remoteParticipants.map((participant) => {
    const label = participantLabel(participant.participantId);
    const state = !participant.audioJoined
      ? "people.micNotJoined"
      : participant.muted
        ? "people.micMuted"
        : participant.speaking
          ? "people.micSpeaking"
          : "people.micLive";
    return `${label}: ${t(state)}`;
  }).join(" · ");
  remoteMicStatusEl.textContent = t("people.microphones", { status });
}

function applyDisplayTexture(texture: THREE.Texture | null): void {
  applySurfaceTexture(DEBUG_SURFACE_ID, texture);
}

function ensureAudioContext(): AudioContext {
  if (!audioContext) {
    audioContext = new AudioContext();
  }
  return audioContext;
}

function tryEnsureAudioContext(fallbackReason: string): AudioContext | null {
  try {
    return ensureAudioContext();
  } catch (error) {
    spatialAudioFallbackReason = fallbackReason;
    console.warn("AudioContext unavailable; remote audio will use plain element playback", error);
    return null;
  }
}

async function refreshAudioDevices(): Promise<void> {
  if (!navigator.mediaDevices?.enumerateDevices) {
    audioInputDevices = [];
    audioOutputDevices = [];
    renderAudioDevices();
    return;
  }

  try {
    const [inputs, outputs] = await Promise.all([
      Room.getLocalDevices("audioinput", false),
      Room.getLocalDevices("audiooutput", false)
    ]);
    audioInputDevices = inputs;
    audioOutputDevices = outputs;
  } catch {
    const devices = await navigator.mediaDevices.enumerateDevices();
    audioInputDevices = devices.filter((device) => device.kind === "audioinput");
    audioOutputDevices = devices.filter((device) => device.kind === "audiooutput");
  }

  renderAudioDevices();
}

function renderAudioDevices(): void {
  renderAudioDeviceOptions(micSelect, audioInputDevices, preferredMicDeviceId, "Microphone");
  renderAudioDeviceOptions(speakerSelect, audioOutputDevices, preferredSpeakerDeviceId, "Speaker");
  const canEnumerate = typeof navigator.mediaDevices?.enumerateDevices === "function";
  speakerSelect.disabled = !canEnumerate || !supportsAudioOutputSelection();
  const status = [canEnumerate
    ? t("audio.devices", { inputs: audioInputDevices.length || 1, outputs: audioOutputDevices.length || 1 })
    : t("audio.devicesUnavailable")];
  if (!browserMediaCapabilities.audioInput.supported) status.push(t("audio.micUnsupported"));
  if (!browserMediaCapabilities.screenShare.supported) status.push(t("audio.captureUnsupported"));
  if (speakerSelect.disabled) status.push(t("meeting.reason.speakerSelection"));
  updateAudioDeviceStatus(status.join(" · "));
}

function syncMediaCapabilityControls(): void {
  meetingTools?.sync();
  meetingActiveShows?.sync();

  startShareButton.hidden = !debugState.access.canStartScreenShare;
  stopShareButton.hidden = !debugState.access.canStartScreenShare && !canStopLocalScreenShare();
  startWhiteboardButton.hidden = !debugState.access.canCreateWhiteboard;
  startMarkdownBoardButton.hidden = !debugState.access.canCreateMarkdownBoard;
  clearWhiteboardButton.hidden = !hasRoomPermission(debugState.access.permissions, "whiteboard.clear");
  stopWhiteboardButton.hidden = !hasRoomPermission(debugState.access.permissions, "surface.stop-object");
  remoteBrowserControlEl.hidden = !debugState.access.canCreateRemoteBrowser && !activeRemoteBrowserObjectForSurface(selectedMediaSurfaceId);
  if (!debugState.access.canStartScreenShare) {
    startShareButton.disabled = true;
    startShareButton.title = "Presenter or host role required";
    stopShareButton.disabled = true;
  }
  if (!debugState.access.canCreateWhiteboard) {
    startWhiteboardButton.disabled = true;
    startWhiteboardButton.title = "Presenter or host role required";
  }
  if (!debugState.access.canCreateMarkdownBoard) {
    startMarkdownBoardButton.disabled = true;
    startMarkdownBoardButton.title = "Presenter or host role required";
  }
  if (!hasRoomPermission(debugState.access.permissions, "surface.stop-object")) {
    stopWhiteboardButton.disabled = true;
  }

  syncAudioControls();

  if (debugState.access.canStartScreenShare && runtimeFlags.screenShare && !shareMockEnabled && !browserMediaCapabilities.screenShare.supported) {
    startShareButton.disabled = true;
    startShareButton.textContent = "Share Unsupported";
    startShareButton.title = `Screen share unsupported: ${describeMediaCapabilityReason(browserMediaCapabilities.screenShare.reason)}`;
    stopShareButton.disabled = true;
    debugState.screenShareState = "unsupported";
  }
  syncSurfaceAudioControl();
  syncWhiteboardControls();
  syncMarkdownBoardControls();
  syncRemoteBrowserControls();
}

async function applyPreferredAudioDevices(room: Room): Promise<void> {
  if (preferredMicDeviceId !== "default") {
    await room.switchActiveDevice("audioinput", preferredMicDeviceId).catch(() => undefined);
  }
  if (supportsAudioOutputSelection()) {
    const audioOutputId = preferredSpeakerDeviceId === "default" ? "default" : preferredSpeakerDeviceId;
    await room.switchActiveDevice("audiooutput", audioOutputId).catch(() => undefined);
    const context = audioContext as AudioContext & { setSinkId?: (deviceId: string) => Promise<void> } | null;
    if (context?.setSinkId) {
      await context.setSinkId(audioOutputId).catch(() => undefined);
    }
  }
}

async function resumeAudioContext(): Promise<void> {
  const context = ensureAudioContext();
  if (context.state === "suspended") {
    await context.resume();
  }
}

function syncSceneSounds(): void {
  const canPlay = sceneSoundsRequested && !sessionControlBlocked &&
    (document.visibilityState !== "hidden" || renderer.xr.isPresenting) && audioContext?.state === "running";
  activeSceneEffects?.setAudio(canPlay && audioContext ? { context: audioContext, camera } : undefined);
  sceneSoundsButton.setAttribute("aria-pressed", String(sceneSoundsRequested));
}

sceneSoundsButton.addEventListener("click", async () => {
  if (sessionControlBlocked || !activeSceneEffects?.hasAudio()) return;
  sceneSoundsRequested = !sceneSoundsRequested;
  if (sceneSoundsRequested) {
    try {
      await resumeAudioContext();
      await selectSceneSoundOutput();
    } catch {
      sceneSoundsRequested = false;
    }
  }
  syncSceneSounds();
});
document.addEventListener("visibilitychange", syncSceneSounds);

async function selectSceneSoundOutput(): Promise<void> {
  const context = audioContext as (AudioContext & { setSinkId?: (device: string) => Promise<void> }) | null;
  await context?.setSinkId?.(preferredSpeakerDeviceId).catch(() => undefined);
}

function createAudioAnalyser(context: AudioContext): {
  analyser: AnalyserNode;
  sampleBuffer: Uint8Array;
  lipsync: AvatarLipsyncDriver;
} {
  const analyser = context.createAnalyser();
  analyser.fftSize = 512;
  analyser.smoothingTimeConstant = 0.35;
  return {
    analyser,
    sampleBuffer: new Uint8Array(analyser.fftSize),
    lipsync: createAvatarLipsyncDriver()
  };
}

function createMockAudioSource(): MockAudioSource {
  const context = ensureAudioContext();
  const oscillator = context.createOscillator();
  const gain = context.createGain();
  const destination = context.createMediaStreamDestination();
  oscillator.type = "sine";
  oscillator.frequency.value = 440;
  gain.gain.value = 0.08;
  oscillator.connect(gain);
  gain.connect(destination);
  oscillator.start();
  const track = destination.stream.getAudioTracks()[0];
  if (!track) {
    throw createFaultError("NotFoundError", "no_audio_device");
  }
  return { oscillator, gain, destination, track };
}

function getMockAudioSource(): MockAudioSource {
  if (mockAudioSource?.track.readyState === "ended") stopMockAudioSource();
  if (!mockAudioSource) {
    mockAudioSource = createMockAudioSource();
  }
  mockAudioSource.track.enabled = true;
  return mockAudioSource;
}

function stopMockAudioSource(): void {
  if (!mockAudioSource) {
    return;
  }
  mockAudioSource.oscillator.stop();
  mockAudioSource.oscillator.disconnect();
  mockAudioSource.gain.disconnect();
  mockAudioSource.track.stop();
  mockAudioSource = null;
}

function disconnectLocalAudioTrack(): void {
  if (!localAudioNode) {
    return;
  }
  localAudioNode.source.disconnect();
  localAudioNode = null;
}

function bindLocalAudioTrackEnded(room: Room, track: MediaStreamTrack): void {
  if (localAudioTrackEndHandlers.has(track)) {
    return;
  }
  localAudioTrackEndHandlers.add(track);
  track.addEventListener("ended", () => {
    if (!isCurrentAudioRoom(room) || !audioSessionJoined || getLocalMicrophoneMediaTrack(room) !== track) {
      return;
    }
    refreshLocalMicrophone(room);
    handleAudioActionError(createFaultError("NotFoundError", "no_audio_device"), "microphone_track_ended");
  }, { once: true });
}

function getLocalMicrophoneMediaTrack(room: Room): MediaStreamTrack | null {
  return microphonePublication(room)?.track?.mediaStreamTrack ?? null;
}

function connectLocalAudioTrack(room: Room, track: MediaStreamTrack): void {
  if (localAudioNode?.trackId === track.id) {
    return;
  }
  disconnectLocalAudioTrack();
  const context = ensureAudioContext();
  void resumeAudioContext().catch(() => undefined);
  bindLocalAudioTrackEnded(room, track);
  const analyserSetup = createAudioAnalyser(context);
  const source = context.createMediaStreamSource(new MediaStream([track]));
  source.connect(analyserSetup.analyser);
  localAudioNode = {
    source,
    analyser: analyserSetup.analyser,
    sampleBuffer: analyserSetup.sampleBuffer,
    lipsync: analyserSetup.lipsync,
    trackId: track.id
  };
}

function connectRemoteAudioTrack(track: Track, participantId: string, owner: { mediaIdentity: string; trackKey: string }): void {
  const mediaStreamTrack = (track as { mediaStreamTrack?: MediaStreamTrack }).mediaStreamTrack;
  const existing = remoteAudioNodes.get(participantId);
  if (existing && sameMicrophoneOwner(existing, { ...owner, track })) {
    return;
  }
  if (existing) {
    disconnectRemoteAudioElement(participantId);
  }
  // Web Audio source ownership survives detach; never reuse an SDK-recycled element.
  const element = track.attach(document.createElement("audio")) as HTMLMediaElement & { playsInline?: boolean };
  element.autoplay = true;
  element.playsInline = true;
  element.style.display = "none";
  document.body.appendChild(element);
  void element.play().catch(() => undefined);
  const context = tryEnsureAudioContext("audio_context_unavailable");
  let source: MediaElementAudioSourceNode | null = null;
  let gain: GainNode | null = null;
  let analyser: AnalyserNode | null = null;
  let panner: PannerNode | null = null;
  let sampleBuffer: Uint8Array | null = null;
  let lipsync = createAvatarLipsyncDriver();
  let fallbackReason: string | null = context ? null : "audio_context_unavailable";
  if (context) {
    try {
      if (context.state === "suspended") {
        void context.resume().catch(() => undefined);
      }
      const analyserSetup = createAudioAnalyser(context);
      analyser = analyserSetup.analyser;
      sampleBuffer = analyserSetup.sampleBuffer;
      lipsync = analyserSetup.lipsync;
      gain = context.createGain();
      source = context.createMediaElementSource(element);
      source.connect(gain);
      gain.connect(analyser);
      if (runtimeFlags.spatialAudio) {
        try {
          panner = context.createPanner();
          applySpatialSettings(panner, createSpatialAudioSettings());
          analyser.connect(panner);
          panner.connect(context.destination);
        } catch (error) {
          panner?.disconnect();
          panner = null;
          fallbackReason = "panner_node_unavailable";
          spatialAudioFallbackReason = fallbackReason;
          analyser.connect(context.destination);
          console.warn("Spatial panner unavailable; remote audio will use non-spatial Web Audio playback", error);
        }
      } else {
        analyser.connect(context.destination);
      }
      if (!fallbackReason) {
        spatialAudioFallbackReason = null;
      }
    } catch (error) {
      source?.disconnect();
      gain?.disconnect();
      analyser?.disconnect();
      panner?.disconnect();
      source = null;
      gain = null;
      analyser = null;
      panner = null;
      sampleBuffer = null;
      lipsync = createAvatarLipsyncDriver();
      fallbackReason = "web_audio_graph_failed";
      spatialAudioFallbackReason = fallbackReason;
      console.warn("Web Audio graph unavailable; remote audio will use plain element playback", error);
    }
  }
  remoteAudioNodes.set(participantId, {
    participantId,
    mediaIdentity: owner.mediaIdentity,
    trackKey: owner.trackKey,
    track,
    element,
    source,
    gain,
    analyser,
    panner,
    sampleBuffer,
    lipsync,
    trackId: mediaStreamTrack?.id ?? participantId,
    fallbackReason
  });
  debugState.spatialAudioState = panner ? "active" : fallbackReason ? "fallback" : "idle";
}

function getTrackNodeId(track: Track, fallback: string): string {
  return (track as { sid?: string; mediaStreamTrack?: MediaStreamTrack }).sid
    ?? (track as { mediaStreamTrack?: MediaStreamTrack }).mediaStreamTrack?.id
    ?? fallback;
}

function getPublicationTrackSid(publication: unknown, track: Track, fallback: string): string {
  return (publication as { trackSid?: string; sid?: string } | null)?.trackSid
    ?? (publication as { sid?: string } | null)?.sid
    ?? getTrackNodeId(track, fallback);
}

function hasActiveMediaRoomSurfaceConsumer(): boolean {
  return hasMediaRoomSurfaceConsumer({
    screenShare: hasLocalScreenSharePublishing()
      || remoteScreenShareTrackCount() > 0
      || Boolean(findActiveScreenShareObject()),
    remoteBrowser: remoteBrowserVideoByObjectId.size > 0
      || Boolean(findRemoteBrowserObjectNeedingLiveKitRoom()),
    surfaceAudio: mediaSurfaceAudioNodes.size > 0
  });
}

function handleLocalScreenShareTrackEnded(objectId: string, surfaceId: string): void {
  const entry = screenShareRuntimeByObjectId.get(objectId);
  if (!entry || entry.remote || entry.stopping || entry.surfaceId !== surfaceId || entry.ownerParticipantId !== participantId) return;
  const object = activeScreenShareObjectForSurface(surfaceId);
  if (object?.objectId === objectId && object.ownerParticipantId === participantId) {
    void stopMeetingShow({ ...surfaceObjectAddress(object), session: showSession() });
  } else {
    void unpublishScreenShareEntry(entry).catch(() => undefined);
    detachScreenShareEntry(entry);
  }
  void reportDiagnostics("screenshare_track_ended");
}

function bindLocalScreenShareTrackEnd(objectId: string, surfaceId: string, tracks: MediaStreamTrack[]): void {
  for (const track of tracks) {
    track.addEventListener("ended", () => handleLocalScreenShareTrackEnded(objectId, surfaceId), { once: true });
  }
}

function prepareHiddenVideoElement(element: HTMLVideoElement, options: { muted: boolean }): void {
  element.autoplay = true;
  element.muted = options.muted;
  element.playsInline = true;
  element.style.position = "fixed";
  element.style.left = "-1px";
  element.style.top = "-1px";
  element.style.width = "1px";
  element.style.height = "1px";
  element.style.opacity = "0";
  element.style.pointerEvents = "none";
}

function startHiddenVideoPlayback(element: HTMLVideoElement, onError?: (error: string | null) => void): void {
  const play = () => {
    void element.play().then(() => {
      onError?.(null);
    }).catch((error: unknown) => {
      const message = error instanceof Error ? `${error.name}:${error.message}` : "video_play_failed";
      onError?.(message);
    });
  };
  play();
  element.addEventListener("loadedmetadata", play, { once: true });
  element.addEventListener("canplay", play, { once: true });
}

function resolveRemoteBrowserObjectForTrack(participantIdentity: string | null | undefined, publication: unknown, track: Track, kind: "audio" | "video"): MediaObjectInstance<RemoteBrowserObjectState> | null {
  if (activeIdentityProtocolVersion === 2 && (!participantIdentity || !participantIdentity.startsWith("remote-browser:"))) {
    if (kind === "video") mediaLifecycle.verdict(livekitRoom, "remote-browser-binding", false, "identity-kind");
    return null;
  }
  const trackSid = getPublicationTrackSid(publication, track, "");
  const object = physicalRemoteBrowserObjectForMediaTrack(roomMediaObjects, mediaSurfaceViews, participantIdentity, trackSid || null, kind);
  if (kind === "video") mediaLifecycle.verdict(livekitRoom, "remote-browser-binding", Boolean(object), object ? "matched" : "no-physical-object");
  return object;
}

function getPublicationName(publication: unknown): string | null {
  const name = (publication as { trackName?: unknown; name?: unknown } | null)?.trackName
    ?? (publication as { name?: unknown } | null)?.name;
  return typeof name === "string" ? name : null;
}

function resolveScreenShareObjectForTrack(participantIdentity: string | null | undefined, publication: unknown, track: Track, kind: "audio" | "video"): MediaObjectInstance<ScreenShareObjectState> | null {
  if (activeIdentityProtocolVersion === 2) {
    const peer = participantIdentity ? livekitRoom?.remoteParticipants.get(participantIdentity) : null;
    const binding = resolveMediaPeer(peer, livekitRoom?.name ?? "", activeIdentityProtocolVersion);
    if (binding?.kind !== "user" || binding.scope === "m") {
      if (kind === "video") mediaLifecycle.verdict(livekitRoom, "screen-share-binding", false, binding?.kind !== "user" ? "binding-not-user" : "binding-media-only");
      return null;
    }
    participantIdentity = binding.participantId;
  }
  const trackSid = getPublicationTrackSid(publication, track, "");
  const object = physicalScreenShareObjectForMediaTrack(
    roomMediaObjects,
    mediaSurfaceViews,
    participantIdentity,
    trackSid || null,
    kind,
    getPublicationName(publication)
  );
  if (kind === "video") mediaLifecycle.verdict(livekitRoom, "screen-share-binding", Boolean(object), object ? "matched" : "no-physical-object");
  return object;
}

function syncRemoteBrowserLiveKitTracks(): void {
  if (!livekitRoom) {
    return;
  }
  for (const participant of livekitRoom.remoteParticipants.values()) {
    for (const publication of participant.trackPublications.values()) {
      const videoTrack = (publication as { videoTrack?: Track; track?: Track }).videoTrack ?? ((publication as { kind?: unknown }).kind === Track.Kind.Video ? (publication as { track?: Track }).track : undefined);
      if (videoTrack) {
        const object = resolveRemoteBrowserObjectForTrack(participant.identity, publication, videoTrack, "video");
        if (object) {
          attachRemoteBrowserVideoTrack(videoTrack, object, publication);
        }
      }
      const audioTrack = (publication as { audioTrack?: Track; track?: Track }).audioTrack ?? ((publication as { kind?: unknown }).kind === Track.Kind.Audio ? (publication as { track?: Track }).track : undefined);
      if (audioTrack) {
        const object = resolveRemoteBrowserObjectForTrack(participant.identity, publication, audioTrack, "audio");
        if (object) {
          connectMediaSurfaceAudioTrack(audioTrack, object.surfaceId);
          debugState.remoteBrowser.mediaHasAudio = true;
        }
      }
    }
  }
}

function syncScreenShareLiveKitTracks(): void {
  if (!livekitRoom) {
    return;
  }
  for (const participant of livekitRoom.remoteParticipants.values()) {
    for (const publication of participant.trackPublications.values()) {
      const videoTrack = (publication as { videoTrack?: Track; track?: Track }).videoTrack ?? ((publication as { kind?: unknown }).kind === Track.Kind.Video ? (publication as { track?: Track }).track : undefined);
      if (videoTrack && !resolveRemoteBrowserObjectForTrack(participant.identity, publication, videoTrack, "video")) {
        const object = resolveScreenShareObjectForTrack(participant.identity, publication, videoTrack, "video");
        if (object) {
          attachVideoTrack(videoTrack, {
            remote: true,
            objectId: object.objectId,
            surfaceId: object.surfaceId,
            ownerParticipantId: object.ownerParticipantId,
            mediaTrackSid: object.state.mediaTrackSid ?? getPublicationTrackSid(publication, videoTrack, object.objectId)
          });
        }
      }
      const audioTrack = (publication as { audioTrack?: Track; track?: Track }).audioTrack ?? ((publication as { kind?: unknown }).kind === Track.Kind.Audio ? (publication as { track?: Track }).track : undefined);
      if (audioTrack && isScreenShareAudioSource((publication as { source?: unknown }).source)) {
        const object = resolveScreenShareObjectForTrack(participant.identity, publication, audioTrack, "audio");
        if (object) {
          connectMediaSurfaceAudioTrack(audioTrack, object.surfaceId);
        }
      }
    }
  }
}

function ensureSurfaceLiveKitRoom(): void {
  const remoteBrowser = findRemoteBrowserObjectNeedingLiveKitRoom();
  const screenShare = findScreenShareObjectNeedingLiveKitRoom();
  if (!remoteBrowser && !screenShare) {
    return;
  }
  if (livekitRoom) {
    syncRemoteBrowserLiveKitTracks();
    syncScreenShareLiveKitTracks();
    reconcileMediaRoomIdleDisconnect(livekitRoom, "surface_consumer_active");
    return;
  }
  if (surfaceMediaRoomPromise) {
    return;
  }
  surfaceMediaRoomPromise = ensureMediaRoom()
    .then((room) => {
      syncRemoteBrowserLiveKitTracks();
      syncScreenShareLiveKitTracks();
      reconcileMediaRoomIdleDisconnect(room, "surface_pending_resolved_idle");
    })
    .catch((error: unknown) => {
      console.error(error);
      const object = currentRemoteBrowserObject();
      const errorCode = error instanceof Error ? error.message : "remote_browser_livekit_connect_failed";
      if (remoteBrowser && object) {
        remoteBrowserRuntimes.get(object.surfaceId)?.setError(errorCode);
      }
      if (remoteBrowser) debugState.remoteBrowser.errorCode = errorCode;
      if (screenShare) debugState.screenShare.errorCode = getScreenShareErrorCode(error);
    })
    .finally(() => {
      surfaceMediaRoomPromise = null;
    });
}

function disconnectRemoteAudioElement(participantId: string): void {
  const node = remoteAudioNodes.get(participantId);
  if (!node) {
    return;
  }
  node.track.detach(node.element);
  node.element.remove();
  node.source?.disconnect();
  node.gain?.disconnect();
  node.analyser?.disconnect();
  node.panner?.disconnect();
  remoteAvatarRuntime.setParticipantLipsync(participantId, {
    mouthAmount: 0,
    speakingActive: false,
    sourceState: "missing"
  }, debugState);
  remoteAudioNodes.delete(participantId);
  if (remoteAudioNodes.size === 0) {
    spatialAudioFallbackReason = null;
    debugState.spatialAudioState = "idle";
  }
}

function isMicrophonePublication(publication: unknown): boolean {
  return (publication as { source?: unknown }).source === Track.Source.Microphone;
}

function reconcileRemoteAudioTracksWithPresence(excludedTrack?: Track): void {
  if (!livekitRoom) {
    selectedRemoteMicrophones.clear();
    return;
  }
  const activeAudioParticipantIds = new Set(
    debugState.remoteParticipants
      .filter((participant) => participant.activeAudio)
      .map((participant) => participant.participantId)
  );
  selectedRemoteMicrophones = planRemoteMicrophones(voicePlaybackDisabled ? [] : livekitRoom.remoteParticipants.values(),
    peer => resolveMediaPeer(peer, livekitRoom!.name, activeIdentityProtocolVersion), participantId, activeAudioParticipantIds, excludedTrack);
  for (const [id, node] of remoteAudioNodes) {
    const desired = selectedRemoteMicrophones.get(id);
    if (!desired || !sameMicrophoneOwner(node, { ...desired, track: desired.value.track })) disconnectRemoteAudioElement(id);
  }
  for (const [id, desired] of selectedRemoteMicrophones) {
    if (!remoteAudioNodes.has(id)) connectRemoteAudioTrack(desired.value.track, id, desired);
  }
}

function detachMediaRoomRemoteAudioTracks(room: Room): void {
  for (const participant of room.remoteParticipants.values()) {
    for (const publication of participant.trackPublications.values()) {
      const track = (publication as { track?: Track | null }).track;
      if (track?.kind === Track.Kind.Audio) {
        track.detach().forEach((element) => element.remove());
      }
    }
  }
}

function detachMediaRoomScreenShareEntry(entry: ScreenShareRuntimeEntry): void {
  const shouldStopObject = !entry.remote && entry.publishedTracks.length > 0;
  const objectId = entry.objectId;
  const surfaceId = entry.surfaceId;
  detachScreenShareEntry(entry);
  if (shouldStopObject) {
    void queueLocalScreenShareStop(objectId, surfaceId);
  }
}

function queueLocalScreenShareStop(objectId: string, surfaceId: string): Promise<void> {
  deferredScreenShareStops.enqueue(objectId, surfaceId);
  return deferredScreenShareStops.flush();
}

function clearMediaRoomReference(room: Room, diagnosticsReason: string): void {
  mediaLifecycle.invalidate(room, "cleared");
  if (livekitRoom !== room) {
    return;
  }
  clearMediaRoomIdleDisconnect();
  livekitRoom = null;
  mediaRoomReady = false;
  microphonePublicationOperation.invalidate();
  stopMockAudioSource();
  microphoneEnabled = false;
  audioReconnecting = false;
  microphoneAwaitingPublication = false;
  disconnectLocalAudioTrack();
  if (diagnosticsReason === "livekit_disconnected" && audioSessionJoined && !spaceLeaving && !sessionControlBlocked) {
    audioSessionJoined = false;
    audioConnectionLost = true;
    audioFeedback = null;
    debugState.audioState = "disconnected";
    syncLocalAudioPresence();
  }
  syncAudioControls();
  mediaDiagnosticsTransports = [];
  debugState.media.webrtc = createUnavailableWebRtcDiagnostics(diagnosticsReason);
  detachMediaRoomRemoteAudioTracks(room);
  cleanupMediaRoomConsumers({
    screenShares: screenShareRuntimeByObjectId.values(),
    remoteBrowserVideos: remoteBrowserVideoByObjectId.values(),
    surfaceAudioIds: mediaSurfaceAudioNodes.keys(),
    remoteAudioParticipantIds: remoteAudioNodes.keys(),
    detachScreenShare: detachMediaRoomScreenShareEntry,
    detachRemoteBrowserVideo: detachRemoteBrowserVideoEntry,
    disconnectSurfaceAudio: disconnectMediaSurfaceAudioTrack,
    disconnectRemoteAudio: disconnectRemoteAudioElement,
    shouldDetachScreenShare: (entry) => entry.remote || entry.publishedTracks.length > 0
  });
  debugState.remoteBrowser.mediaConnected = false;
  debugState.remoteBrowser.mediaHasVideo = false;
  debugState.remoteBrowser.mediaHasAudio = false;
  Object.assign(debugState.remoteBrowser, createRemoteBrowserExternalVideoDebugSnapshot(currentRemoteBrowserObject()));
  startShareButton.disabled = !canUseScreenShareControl();
}

function clearMediaRoomIdleDisconnect(): void {
  mediaRoomIdleDisconnectScheduler.clear();
}

function reconcileMediaRoomIdleDisconnect(room: Room | null, diagnosticsReason: string): void {
  if (mediaRoomTransitionInFlight) { clearMediaRoomIdleDisconnect(); return; }
  if (!room) {
    return;
  }
  const action = planMediaRoomIdleAction({
    roomIsCurrent: livekitRoom === room,
    audioSessionJoined,
    hasPhysicalConsumer: hasActiveMediaRoomSurfaceConsumer(),
    passiveMediaRequired, pendingPublication: audioActionInFlight || Boolean(meetingTools?.busy())
  });
  mediaRoomIdleDisconnectScheduler.reconcile(room, action, () => {
    if (planMediaRoomIdleAction({
      roomIsCurrent: livekitRoom === room,
      audioSessionJoined,
      hasPhysicalConsumer: hasActiveMediaRoomSurfaceConsumer(),
      passiveMediaRequired, pendingPublication: audioActionInFlight || Boolean(meetingTools?.busy())
    }) !== "schedule-disconnect") {
      return;
    }
    void disconnectMediaRoom(room, diagnosticsReason).catch(() => undefined);
  });
}

async function disconnectMediaRoom(room: Room, diagnosticsReason: string): Promise<void> {
  await disconnectMediaRoomWithCleanup(() => clearMediaRoomReference(room, diagnosticsReason), () => room.disconnect());
}

function getSpatialAudioFallbackReason(): string | null {
  for (const node of remoteAudioNodes.values()) {
    if (node.fallbackReason) {
      return node.fallbackReason;
    }
  }
  return spatialAudioFallbackReason;
}

function updateSpatialAudio(): void {
  const listenerPosition = new THREE.Vector3();
  camera.getWorldPosition(listenerPosition);
  const listenerYaw = getCameraWorldYaw();
  const pannerNodeCount = Array.from(remoteAudioNodes.values()).filter((node) => node.panner).length;
  const modeState = resolveSpatialAudioMode({
    queryEnabled: spatialAudioQueryEnabled,
    featureEnabled: spatialAudioServerEnabled,
    roomEnabled: spatialAudioRoomEnabled,
    audioContextAvailable: Boolean(audioContext),
    pannerNodeCount,
    fallbackReason: getSpatialAudioFallbackReason()
  });
  debugState.spatialAudioState = modeState.mode === "spatial" ? "active" : modeState.mode;
  debugState.spatialAudio = {
    enabled: modeState.enabled,
    fallback: modeState.fallback,
    mode: modeState.mode,
    fallbackReason: modeState.fallbackReason,
    listener: {
      x: roundDebugNumber(listenerPosition.x),
      y: roundDebugNumber(listenerPosition.y),
      z: roundDebugNumber(listenerPosition.z),
      yaw: roundDebugNumber(listenerYaw)
    },
    remoteSources: debugState.remoteParticipants.map((participant) => {
      const target = remoteAvatarRuntime.getAudioTarget(participant.participantId);
      const audioNode = remoteAudioNodes.get(participant.participantId);
      const remoteParticipant = livekitRoom ? selectedRemoteMicrophones.get(participant.participantId)?.value.participant : null;
      return {
        participantId: participant.participantId,
        x: roundDebugNumber(target?.x ?? participant.head.x),
        y: roundDebugNumber(target?.y ?? participant.head.y),
        z: roundDebugNumber(target?.z ?? participant.head.z),
        attachedTo: "head" as const,
        hasAudioNode: Boolean(audioNode),
        pannerActive: Boolean(audioNode?.panner),
        fallbackReason: audioNode?.fallbackReason ?? null,
        audioLevel: roundDebugNumber(remoteParticipant?.audioLevel ?? 0)
      };
    })
  };

  if (!audioContext || !runtimeFlags.spatialAudio) {
    return;
  }
  const listener = audioContext.listener;
  listener.positionX.value = listenerPosition.x;
  listener.positionY.value = listenerPosition.y;
  listener.positionZ.value = listenerPosition.z;

  for (const [participantId, node] of remoteAudioNodes.entries()) {
    const target = remoteAvatarRuntime.getAudioTarget(participantId);
    if (!target || !node.panner) {
      continue;
    }
    node.panner.positionX.value = target.x;
    node.panner.positionY.value = target.y;
    node.panner.positionZ.value = target.z;
  }
}

function updateAudioUi(): void {
  updateAudioMeter(micLevelFill, localMicLevel);
  updateAudioMeter(speakerLevelFill, speakerOutputLevel);
}

function updateAvatarLipsync(deltaSeconds: number): void {
  const localSourceState: AvatarLipsyncSourceState = !livekitRoom
    ? "idle"
    : !microphoneEnabled
      ? "muted"
      : localAudioNode
        ? "active"
        : "missing";
  const localLevel = localAudioNode
    ? sampleAvatarLipsyncLevel(localAudioNode.analyser, localAudioNode.sampleBuffer)
    : 0;
  localMicLevel = localLevel;
  debugState.localMicLevel = Number(localMicLevel.toFixed(3));
  const localLipsync = updateAvatarLipsyncDriver(localAudioNode?.lipsync ?? localAvatarLipsync, {
    deltaSeconds,
    level: localLevel,
    sourceState: localSourceState
  });
  if (localAvatarController) {
    localAvatarController.diagnostics.mouthAmount = Number(localLipsync.mouthAmount.toFixed(3));
    localAvatarController.diagnostics.speakingActive = localLipsync.speakingActive;
    localAvatarController.diagnostics.lipsyncSourceState = localLipsync.sourceState;
  }

  if (!livekitRoom) {
    speakerOutputLevel = 0;
    debugState.speakerOutputLevel = 0;
    return;
  }

  let maxSpeakerLevel = 0;
  for (const selected of selectedRemoteMicrophones.values()) {
    maxSpeakerLevel = Math.max(maxSpeakerLevel, selected.value.participant.audioLevel ?? 0);
  }
  for (const node of mediaSurfaceAudioNodes.values()) {
    if (node.analyser && node.sampleBuffer) {
      maxSpeakerLevel = Math.max(maxSpeakerLevel, sampleAvatarLipsyncLevel(node.analyser, node.sampleBuffer));
    }
  }
  speakerOutputLevel = maxSpeakerLevel;
  debugState.speakerOutputLevel = Number(speakerOutputLevel.toFixed(3));

  for (const [remoteParticipantId, selected] of selectedRemoteMicrophones) {
    const participant = selected.value.participant;
    const node = remoteAudioNodes.get(remoteParticipantId);
    const sourceState: AvatarLipsyncSourceState = node
      ? participant.isMicrophoneEnabled
        ? "active"
        : "muted"
      : "missing";
    const level = participant.audioLevel ?? 0;
    const lipsync = updateAvatarLipsyncDriver(node?.lipsync ?? createAvatarLipsyncDriver(), {
      deltaSeconds,
      level,
      sourceState
    });
    remoteAvatarRuntime.setParticipantLipsync(remoteParticipantId, lipsync, debugState);
  }
}

const debugState = createRuntimeDebugState({
  participantId,
  latestMode,
  displayNameFromQuery,
  joinMutedPreference,
  activeNotesScope: notesState.activeNotesScope,
  notesSaveState: notesState.notesSaveState,
  selectedDocumentId,
  debugSurfaceId: DEBUG_SURFACE_ID,
  shareMockEnabled,
  browserMediaCapabilities,
  clientCompatibility,
  spatialAudioQueryEnabled,
  initialLocalPosition,
  xrSessionDebug,
  botMode,
  runtimeFlags,
  faultConfig
});
Object.defineProperty(debugState.hostControls, "polling", { enumerable: true,
  get: () => ({ timer: sessionControlPoller.diagnostics(), request: refreshDiagnostics() }) });
const roomPluginStatusView = createRoomPluginStatusView({ document,
  root: document.querySelector<HTMLElement>("#room-plugin-statuses")!, list: document.querySelector<HTMLElement>("#room-plugin-status-list")! });
const roomPluginSeatChoice = createRoomPluginSeatChoiceView({ root: document.querySelector<HTMLElement>("#room-plugin-seat-choice")!,
  checkbox: document.querySelector<HTMLInputElement>("#room-plugin-seat-choice-input")!, optOut: roomPluginSeatOptOut,
  veto: () => roomPluginSeats.manualIntent() });
const roomPluginRuntime = new RoomPluginController({ apiBaseUrl, roomId,
  sceneEffects: {
    set: (owner, id, enabled, live) => activeSceneEffects?.set(owner, id, enabled, live) ?? false,
    retire: owner => activeSceneEffects?.retire(owner)
  },
  context: () => ({ active: activeIdentityProtocolVersion === 2 && !sessionControlBlocked && !runtimeSessionGate.reason,
    ready: roomPluginBootReady(), online: navigator.onLine, visible: document.visibilityState !== "hidden",
    connection: roomStateConnected ? "connected" : "reconnecting" }),
  proof: () => roomPluginTokenBound.capture(), render: rows => { roomPluginStatusView.render(rows); roomPluginSeatChoice.render(rows); },
  identityRequired: reason => runtimeSessionGate.require(reason),
  seating: {
    supported: () => seatCommandCorrelationSupported,
    ready: roomPluginSeatingReady,
    activate: () => roomPluginSeats.activate(),
    snapshot: (owner, seating) => roomPluginSeats.snapshot(owner, seating),
    port: owner => ({ claim: seatId => roomPluginSeats.claim(seatId, owner), cancel: () => roomPluginSeats.cancelOwn(owner) }),
    retire: owner => roomPluginSeats.retire(owner)
  },
  start: async (source, config, approved, dispatch, signal) => {
    const { startPluginSandbox } = await import("./plugins/host.js");
    return startPluginSandbox(source, config, approved, undefined, { dispatch, signal });
  }
});
Object.defineProperty(debugState, "plugins", { enumerable: true, get: () => ({ ...roomPluginRuntime.diagnostics(), seating: roomPluginSeats.diagnostics() }) });
Object.defineProperty(debugState, "sceneEffects", { enumerable: true, get: () => activeSceneEffects?.diagnostics() ?? [] });
Object.defineProperty(debugState, "sceneFirstFrameAtMs", { enumerable: true, get: () => sceneFrameReadiness.firstFrameAtMs });
Object.defineProperty(debugState, "mediaLifecycle", { enumerable: true, get: () => mediaLifecycle.snapshot() });
const roomPluginAuthorPanel = createRoomPluginAuthorPanel({ document,
  root: document.querySelector<HTMLElement>("#room-plugin-author")!, list: document.querySelector<HTMLElement>("#room-plugin-author-list")!,
  message: document.querySelector<HTMLElement>("#room-plugin-author-message")!,
  fileInput: document.querySelector<HTMLInputElement>("#room-plugin-upload-input")!, uploadButton: document.querySelector<HTMLButtonElement>("#room-plugin-upload-button")!,
  upload: bytes => roomPluginAuthor.upload(bytes), apply: intent => roomPluginAuthor.apply(intent) });
// Host-facing author library. The API re-checks the proven room identity and current role on every request.
const roomPluginAuthor = new RoomPluginAuthorSession({
  http: createRoomPluginAuthorHttp({ apiBaseUrl, roomId, token: () => roomStateAccessToken || null }),
  context: () => ({ eligible: activeIdentityProtocolVersion === 2 && runtimeBootReady && !sessionControlBlocked && !runtimeSessionGate.reason
    && (debugState.access.role === "host" || debugState.personalRoom.isOwner || isRoomAdministrator()), online: navigator.onLine }),
  render: state => roomPluginAuthorPanel.render(state),
  changed: () => roomPluginRuntime.kick()
});
roomPluginAuthorReady = true;

const {
  screenShareEntries,
  hasLocalScreenSharePublishing,
  remoteScreenShareTrackCount,
  localScreenShareEntryForSurface,
  anyLocalScreenShareEntry,
  screenShareEntryForTrack,
  screenShareEntryForObject,
  createScreenShareVideoTexture,
  moveScreenShareEntryToSurface,
  registerScreenShareEntry,
  detachScreenShareEntry,
  unpublishScreenShareEntry,
  isActiveScreenShareObject,
  syncScreenShareRuntimeWithObjects
} = createScreenShareRuntime({
  screenShareRuntimeByObjectId,
  retainedDisplayTextures,
  mediaSurfaceViews,
  debugState,
  getMediaSurfaceView,
  applySurfaceTexture,
  reconcileMediaRoomIdleDisconnect,
  get roomMediaObjects() { return roomMediaObjects; },
  get livekitRoom() { return livekitRoom; }
});

const floorMaterial = floor.material as THREE.MeshStandardMaterial;

(window as Window & { __VRATA_DEBUG__?: typeof debugState }).__VRATA_DEBUG__ = debugState;
(window as Window & { __NOAH_DEBUG__?: typeof debugState }).__NOAH_DEBUG__ = debugState;

const {
  canViewNotes,
  clearNotesSession,
  changeNotesScope,
  getUnsavedNote,
  syncNotesAccessUi,
  loadActiveNote,
  scheduleNotesAutosave,
  saveActiveNote,
  pauseNotesAutosave,
  saveDepartureNote,
  restoreSelectedNoteVersion,
  exportActiveNote,
  exportRoomNotesJson
} = createNotesRuntime({
  state: notesState,
  apiBaseUrl,
  roomId,
  debugState,
  downloadBlob,
  get runtimeFlags() { return runtimeFlags; },
  get roomStateAccessToken() { return roomStateAccessToken; },
  isSessionBlocked: () => sessionControlBlocked || spaceLeaving || roomPageSuspended,
  preserveDraft: draft => sessionUpgradeUi.preserveDraft(draft),
  savedDraft: draft => sessionUpgradeUi.savedDraft(draft),
  audienceUi: { audience: mustElement("#notes-audience"), history: mustElement("#notes-history-label"),
    warning: mustElement("#meeting-notes-warning") },
  elements: {
    notesPanelEl,
    notesScopeSelect,
    notesEditor,
    notesRetrySaveButton,
    notesStatusEl,
    notesPreviewEl,
    notesVersionSelect,
    notesRestoreVersionButton,
    notesExportMarkdownButton,
    notesExportJsonButton,
    notesExportRoomJsonButton
  },
  api: {
    fetchRoomNote,
    listRoomNoteVersions,
    saveRoomNote,
    restoreRoomNoteVersion,
    exportRoomNote,
    exportRoomNotesArchive
  }
});

function canDepart(): boolean {
  return roomEntered && !spaceLeaving && !roomPageSuspended;
}

const meetingDeparture = createMeetingDeparture({
  document,
  draft: getUnsavedNote,
  captureActive: () => Boolean(meetingTools?.hasLocalCapture()) || screenShareEntries().some(entry =>
    !entry.remote && entry.stream?.getTracks().some(track => track.readyState === "live")),
  pauseAutosave: pauseNotesAutosave,
  save: saveDepartureNote,
  download: ({ scope, content }) => downloadBlob(new Blob([content], { type: "text/markdown;charset=utf-8" }), `note-${scope}.md`),
  restoreFocus: initiator => meetingNavigation?.restoreFocus(initiator)
});

function downloadBlob(blob: Blob, filename: string): void {
  const objectUrl = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = objectUrl;
  link.download = filename;
  document.body.append(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(objectUrl), 1000);
}

const {
  canViewDocuments, canUploadDocuments, canPresentDocuments, selectedDocument, documentErrorCode, setDocumentStatus, syncDocumentPresentButton,
  renderDocumentsUi, loadRoomDocuments, uploadSelectedDocument,
  downloadSelectedDocument, deleteSelectedDocument, invalidate: invalidateDocumentLibrary, clearFeedback: clearDocumentFeedback,
  onPageHide: documentLibraryPageHide, onPageShow: documentLibraryPageShow
} = createDocumentLibraryRuntime({
  apiBaseUrl, roomId, debugState, documentsPanelEl, documentUploadInput,
  documentUploadButton, documentSelect, documentDownloadButton,
  documentSurfaceButton, documentDeleteButton, documentStatusEl, documentUploadPolicyEl, documentOperationProgressEl, documentRefreshButton,
  canStartDocument: () => {
    const intent = meetingDocumentIntent();
    return Boolean(intent && meetingToolsCurrent && planMeetingTool(meetingToolsCurrent(), intent).kind !== "blocked");
  },
  // Surface views are composed next; resolve them only when rendering.
  renderPresentationControls: () => renderPresentationControls(),
  renderDocumentMediaControls: () => renderDocumentMediaControls(),
  listRoomDocuments, uploadRoomDocument, downloadRoomDocument,
  deleteRoomDocument, probeDocumentMedia,
  get runtimeFlags() { return { documentsEnabled: roomDocumentsEnabled() }; },
  get roomStateConnected() { return roomStateConnected; },
  get roomStateAccessToken() { return roomStateAccessToken; },
  get sessionControlBlocked() { return sessionControlBlocked; },
  get presentationActionInFlight() { return presentationActionInFlight || Boolean(meetingTools?.busy()); },
  get roomDocuments() { return roomDocuments; },
  set roomDocuments(value) { roomDocuments = value; meetingTools?.sync(); },
  get selectedDocumentId() { return selectedDocumentId; },
  set selectedDocumentId(value) { selectedDocumentId = value; meetingTools?.sync(); }
});
window.addEventListener("pagehide", documentLibraryPageHide);
window.addEventListener("pageshow", documentLibraryPageShow);

const documentMediaPending = createDocumentMediaPendingPatch();
const {
  presentationInputEventId, documentMediaInputEventId,
  beginDocumentMediaSeek, endDocumentMediaSeek, cancelDocumentMediaSeek, resetCancelledDocumentMediaSeek, readDocumentMediaSeek,
  renderDocumentMediaControls, renderPresentationControls
} = createDocumentSurfaceView({
  get participantId() { return participantId; },
  currentPdfPresentationObject, currentImageViewerObject,
  currentVideoPlayerObject, canPresentDocuments, canStopDocument: canStopMeetingShow, getPdfPresentationRuntime, documentMediaPending,
  // Surface actions are composed after the views, without eager callbacks.
  goToPresentationPage: (page) => goToPresentationPage(page),
  debugState, presentationControlsEl, presentationPrevButton,
  presentationNextButton, presentationPageLabel, presentationLargeButton,
  presentationStopButton, presentationThumbnailsEl, presentationStatusEl,
  documentMediaControlsEl, documentMediaTitleEl, documentMediaPlayButton,
  documentMediaFitButton, documentMediaLoopLabel, documentMediaLoopInput,
  documentMediaStopButton, documentMediaSeekInput, documentMediaTimeEl,
  documentMediaStatusEl,
  get roomStateServerOffsetMs() { return roomStateServerOffsetMs; },
  get selectedMediaSurfaceId() { return selectedMediaSurfaceId; },
  get presentationActionInFlight() { return presentationActionInFlight || Boolean(meetingTools?.busy()); }
});

const {
  patchCurrentPresentation,
  goToPresentationPage,
  togglePresentationDisplayMode,
  stopCurrentPresentation,
  patchCurrentDocumentMedia,
  toggleDocumentMediaPlayback,
  toggleDocumentMediaFit,
  stopCurrentDocumentMedia
} = createDocumentSurfaceActions({
  canPresentDocuments,
  canStopDocument: canStopMeetingShow,
  stopDocument: object => stopMeetingShow({ ...surfaceObjectAddress(object), session: showSession() }, false),
  currentPdfPresentationObject,
  currentImageViewerObject,
  currentVideoPlayerObject,
  mediaSurfaceCommands,
  presentationInputEventId,
  documentMediaInputEventId,
  documentErrorCode,
  renderPresentationControls,
  presentationStatusEl,
  debugState,
  renderDocumentMediaControls,
  documentMediaPending,
  documentMediaStatusEl,
  get presentationActionInFlight() { return presentationActionInFlight; },
  set presentationActionInFlight(value) { presentationActionInFlight = value; }
});

const documentSurfaceTransaction = createDocumentSurfaceTransaction({
  guard: createDocumentSurfaceGuardApi(apiBaseUrl, roomId),
  commands: mediaSurfaceCommands,
  stopObject: stopAddressedObject,
  token: () => roomStateAccessToken,
  participantId: () => participantId,
  current: activeMediaObjectForSurface,
  refreshLibrary: () => loadRoomDocuments(),
  inputEventId: kind => kind === "select-document" ? presentationInputEventId(kind) : documentMediaInputEventId(kind)
});

function showSession(): string {
  return JSON.stringify([roomId, participantId, roomStateConnectionGeneration]);
}

function screenShareStopSession(): string | null {
  return spaceLeaving || sessionControlBlocked || roomPageSuspended || runtimeSessionGate.reason || roomStateRenewal.expired()
    ? null : JSON.stringify([roomId, participantId]);
}

function localShowEntry(address: SurfaceObjectAddress): ScreenShareRuntimeEntry | null {
  if (address.type !== SCREEN_SHARE_OBJECT_TYPE || address.ownerParticipantId !== participantId) return null;
  const entry = screenShareEntryForObject(address.objectId);
  return entry && !entry.remote && entry.surfaceId === address.surfaceId && entry.ownerParticipantId === participantId ? entry : null;
}

function releaseLocalShow(address: SurfaceObjectAddress): boolean {
  const entry = localShowEntry(address);
  if (!entry) return false;
  entry.stopping = true;
  void unpublishScreenShareEntry(entry).catch(() => undefined);
  detachScreenShareEntry(entry);
  return true;
}

function hasStopTransport(): boolean {
  const socket = roomStateClient?.socket;
  return Boolean(socket && socket.readyState === socket.OPEN && roomStateConnected && roomStateOccupancySeen);
}

function hasStopPermission(object: SurfaceObjectAddress): boolean {
  return hasRoomPermission(debugState.access.permissions, "surface.stop-object")
    && (!isDocumentSurfaceType(object.type) || canPresentDocuments())
    && (object.type !== REMOTE_BROWSER_OBJECT_TYPE || hasRoomPermission(debugState.access.permissions, "remote-browser.stop"))
    && (object.type !== SCREEN_SHARE_OBJECT_TYPE || hasRoomPermission(debugState.access.permissions, "screen-share.stop"));
}

function hasStopAuthority(object: SurfaceObjectAddress): boolean {
  return hasStopTransport() && screenShareStopSession() !== null && hasStopPermission(object);
}

function createDocumentUnlinkCheck(address: SurfaceObjectAddress, session = showSession()): () => void {
  const administratorAuthority = roomAdministratorAuthorityKey();
  return () => {
    if (session !== showSession() || administratorAuthority !== roomAdministratorAuthorityKey() || !hasStopAuthority(address)) {
      throw new DocumentSurfaceFailure("surface-changed");
    }
  };
}

function canStopOnServer(object: SurfaceObjectAddress): boolean {
  const uncertain = unconfirmedSurfaceStops.get(object.surfaceId);
  return surfaceStopRevisionSupported && hasStopAuthority(object)
    && (!uncertain || !sameSurfaceObject(uncertain, activeMediaObjectForSurface(object.surfaceId)));
}

async function stopAddressedObject(address: SurfaceObjectAddress, reason: string, commandId?: string): Promise<SurfaceCommandResult> {
  const current = activeMediaObjectForSurface(address.surfaceId);
  if (!sameSurfaceObject(address, current) || !canStopOnServer(address)) throw new DocumentSurfaceFailure("surface-changed");
  let result: SurfaceCommandResult;
  try {
    result = await mediaSurfaceCommands.stopObject(address.objectId, address.surfaceId, reason, address.revision, commandId);
    if (result.accepted && (!result.commandId || result.surfaceId !== address.surfaceId || result.objectId !== address.objectId
      || result.revision !== address.revision)) throw new DocumentSurfaceFailure("stop-unconfirmed");
  } catch (error) {
    unconfirmedSurfaceStops.set(address.surfaceId, address);
    throw error;
  }
  if (result.accepted && releaseLocalShow(address)) lastScreenShareStoppedAtMs = Date.now();
  return result;
}

function canStopMeetingShow(object: MediaObjectInstance): boolean {
  if (pendingShowStops.has(object.surfaceId)) return false;
  if (localShowEntry(object)) return true;
  return !(meetingTools?.busy() && meetingTools.snapshot().plan?.surfaceId === object.surfaceId) && canStopOnServer(object);
}

async function stopMeetingShow(address: ShowAddress, ownOnly = true): Promise<void> {
  const { session, surfaceId, ownerParticipantId } = address;
  const object = activeMediaObjectForSurface(surfaceId);
  if (session !== showSession() || (ownOnly && ownerParticipantId !== participantId)
    || !object || !sameSurfaceObject(address, object) || !canStopMeetingShow(object)) return;
  const label = getMediaSurfaceLabel(surfaceId);
  pendingShowStops.add(surfaceId);
  const authorization = meetingToolsCurrent?.().leaseKey;
  const cleanupSession = screenShareStopSession();
  const releasedLocal = releaseLocalShow(address);
  meetingActiveShows?.sync();
  const check = () => {
    if (session !== showSession() || authorization !== meetingToolsCurrent?.().leaseKey || !surfaceStopRevisionSupported || !hasStopAuthority(address)) {
      throw new DocumentSurfaceFailure("surface-changed");
    }
  };
  try {
    if (!canStopOnServer(address)) {
      if (releasedLocal && cleanupSession && cleanupSession === screenShareStopSession()
        && !hasStopTransport() && hasStopPermission(address)) {
        deferredScreenShareStops.enqueue(address.objectId, surfaceId, { requireRevision: true });
      }
      if (releasedLocal) meetingActiveShows?.report("capture-local-only", label, session);
      return;
    }
    if (isDocumentSurfaceType(address.type)) {
      await documentSurfaceTransaction.stopAndUnlink(object, check, undefined, createDocumentUnlinkCheck(address, session));
    } else {
      const stopped = await stopAddressedObject(address, "show-stop").catch(() => {
        if (releasedLocal && cleanupSession && cleanupSession === screenShareStopSession() && hasStopPermission(address)) {
          deferredScreenShareStops.enqueue(address.objectId, surfaceId, { failedConnection: session, requireRevision: true });
          void deferredScreenShareStops.flush();
        }
        throw new DocumentSurfaceFailure("stop-unconfirmed");
      });
      if (!stopped.accepted) throw new DocumentSurfaceFailure("stop-rejected");
    }
    if (releasedLocal) lastScreenShareStoppedAtMs = Date.now();
    meetingActiveShows?.report("show-stopped", label, session);
  } catch (error) {
    meetingActiveShows?.report(releasedLocal && error instanceof DocumentSurfaceFailure && error.code === "stop-unconfirmed"
      ? "capture-local-only" : error instanceof DocumentSurfaceFailure ? error.code : "stop-unconfirmed", label, session);
  } finally {
    pendingShowStops.delete(surfaceId);
    syncMediaObjectsDebugState();
  }
}

const screenShareActions = createScreenShareActions({
  participantId: () => participantId,
  debugState, connected: () => Boolean(roomStateClient && roomStateConnected),
  canStart: surfaceId => debugState.access.canStartScreenShare && roomStateConnected && !activeMediaObjectForSurface(surfaceId)
    && surfaceAllowsObject(surfaceId, SCREEN_SHARE_OBJECT_TYPE),
  commands: mediaSurfaceCommands,
  stopFailedShare: queueLocalScreenShareStop,
  mediaAudioEnabled: surfaceId => shouldPublishMediaSurfaceAudio(roomMediaObjects, surfaceId),
  attach: (stream, input) => attachScreenShareStream(stream, { ...input, ownerParticipantId: participantId }),
  attachMock: attachMockVideoStream, bindEnded: bindLocalScreenShareTrackEnd,
  cleanup: async (room, objectId, stream, tracks) => {
    const unpublishing = room && Promise.all(tracks.map(track => room.localParticipant.unpublishTrack(track).catch(() => undefined)));
    const entry = screenShareRuntimeByObjectId.get(objectId);
    if (entry?.stream === stream && !entry.remote) detachScreenShareEntry(entry);
    await unpublishing;
  },
  errorCode: getScreenShareErrorCode, setStatus, started: () => { lastScreenShareStoppedAtMs = 0; },
  syncControls: () => { startShareButton.disabled = !canUseScreenShareControl(); stopShareButton.disabled = !canStopLocalScreenShare(); },
  report: note => { void reportDiagnostics(note); }
});
const meetingToolUi = createMeetingToolUi({
  document,
  participantName: id => latestRealtimeParticipants.find(person => person.participantId === id)?.displayName,
  confirm: () => meetingTools?.confirm() ?? Promise.resolve(),
  cancel: () => meetingTools?.cancel(),
  restoreFocus: initiator => meetingNavigation?.restoreFocus(initiator)
});
meetingActiveShows = createMeetingActiveShows({
  document, state: () => sessionControlBlocked ? null : roomMediaObjects,
  visible: surfaceId => mediaSurfaceViews.get(surfaceId)?.object.visible === true,
  participantId: () => participantId, participantName: id => latestRealtimeParticipants.find(person => person.participantId === id)?.displayName,
  session: showSession, canStop: canStopMeetingShow, stop: stopMeetingShow,
  focusFallback: () => meetingNavigation?.restoreFocus(null)
});

function initializeMeetingTools(): void {
  meetingToolsCurrent = () => ({ leaseKey: JSON.stringify([roomId, participantId, roomStateConnectionGeneration,
    sessionControlBlocked, roomStateConnected, authorityRevision(), roomAdministratorAuthorityKey(), roomMediaPolicy?.revision, [...debugState.access.permissions].sort()]),
    blocked: spaceLeaving || sessionControlBlocked || Boolean(runtimeSessionGate.reason) || roomPageSuspended || roomStateRenewal.expired(),
    connected: roomStateConnected && roomStateOccupancySeen,
    participantId, permissions: debugState.access.permissions, screenSupported: shareMockEnabled || browserMediaCapabilities.screenShare.supported,
    screenEnabled: shareMockEnabled || runtimeFlags.screenShare, documentsEnabled: roomDocumentsEnabled(),
    objectAllowed: type => roomAllowsMediaObject(roomMediaPolicy?.modes, type),
    stopRevisionSupported: surfaceStopRevisionSupported, whiteboardResumeSupported, xrActive: renderer.xr.isPresenting,
    selectedSurfaceId: selectedMediaSurfaceId, selectedDocumentId: selectedDocument()?.documentId ?? null,
    selectedDocumentChecksum: selectedDocument()?.checksum ?? null, documents: roomDocuments,
    physicalSurfaceIds: new Set([...mediaSurfaceViews].filter(([, surface]) => surface.object.visible).map(([id]) => id)),
    surfaces: roomMediaObjects?.surfaces ?? null, objects: roomMediaObjects?.objects ?? {} });
  meetingTools = createMeetingToolTransition<{ room: Room; assertActive(): void }>({ current: meetingToolsCurrent,
    capture: plan => shareMockEnabled ? Promise.resolve(createMockShareStream())
      : captureScreenShareStream(shouldPublishMediaSurfaceAudio(roomMediaObjects, plan.surfaceId)),
    prepareScreen: async () => {
      if (shareMockEnabled) return;
      const room = await ensureMediaRoom(true);
      return { room, assertActive: () => {
        if (livekitRoom !== room || room.state !== ConnectionState.Connected || !roomPermitsScreenShare(room)) {
          throw new MeetingToolTransitionError("context-changed");
        }
      } };
    },
    stop: async (plan, check, markStopped) => {
      const previous = plan.previous!;
      const object = activeMediaObjectForSurface(plan.surfaceId);
      if (!object || !sameSurfaceObject(previous, object)) throw new MeetingToolTransitionError("surface-changed");
      if (isDocumentSurfaceType(object.type)) {
        // A confirmed Stop can finish unlinking after the replacement is cancelled.
        await documentSurfaceTransaction.stopAndUnlink(object, check, markStopped, createDocumentUnlinkCheck(previous));
        return { accepted: true };
      }
      return stopAddressedObject(previous, "meeting-replace").catch(() => { throw new MeetingToolTransitionError("stop-unconfirmed"); });
    },
    start: async (plan, stream, check, markStopped, screen) => {
      check();
      if (plan.intent.kind === "document") {
        if (presentationActionInFlight) return false;
        const selected = selectedDocument();
        if (!selected || selected.documentId !== plan.intent.documentId || selected.checksum !== plan.intent.checksum) return false;
        presentationActionInFlight = true;
        try {
          await documentSurfaceTransaction.present({ surfaceId: plan.surfaceId, document: selected, previous: plan.previous, assertActive: check, stopped: markStopped });
        } finally {
          presentationActionInFlight = false;
        }
      } else if (plan.intent.kind === "screen") {
        if (!shareMockEnabled && !screen) throw new MeetingToolTransitionError("context-changed");
        return screenShareActions.start({ surfaceId: plan.surfaceId, stream: stream!, room: screen?.room ?? null, assertActive: check });
      } else if (plan.intent.kind === "clear-board") {
        await clearWhiteboard();
      } else if (plan.intent.kind === "sticky") {
        if (!activeMarkdownBoardObjectForSurface(plan.surfaceId)) await startMarkdownBoardOnSurface(plan.surfaceId);
      } else if (!activeWhiteboardObjectForSurface(plan.surfaceId)) await startWhiteboardOnSurface(plan.surfaceId);
      return true;
    },
    changed: state => {
      roomStateRenewal.sync();
      meetingToolUi.render(state); renderDocumentsUi(); syncMediaCapabilityControls(); syncWhiteboardControls(); syncMarkdownBoardControls();
      startShareButton.disabled = !canUseScreenShareControl(); stopShareButton.disabled = !canStopLocalScreenShare();
      reconcileMediaRoomIdleDisconnect(livekitRoom, "meeting_tool_transition_idle");
    },
    failed: (error, plan) => {
      if (plan.intent.kind === "screen" && meetingTools?.snapshot().phase !== "stopping"
        && !(error instanceof MeetingToolTransitionError)) handleScreenShareActionError(error);
    }
  });
}

async function startScreenShare(): Promise<void> { await meetingTools?.request({ kind: "screen" }); }
async function startWhiteboard(): Promise<void> { await meetingTools?.request({ kind: "board" }); }
function meetingToolReasons(): Partial<Record<"start-share" | "start-whiteboard" | "start-markdown-board" | "document-surface-button", string>> {
  if (!meetingToolsCurrent) return {};
  const context = meetingToolsCurrent(), document = meetingDocumentIntent();
  const actions = [
    ["start-share", { kind: "screen" }], ["start-whiteboard", { kind: "board" }],
    ["start-markdown-board", { kind: "sticky" }], ["document-surface-button", document]
  ] as const;
  return Object.fromEntries(actions.flatMap(([id, intent]) => {
    const decision = intent && planMeetingTool(context, intent);
    return decision?.kind === "blocked" ? [[id, meetingToolMessage(decision.reason)]] : [];
  }));
}
async function requestMeetingDocument(): Promise<void> {
  const intent = meetingDocumentIntent();
  if (intent && !presentationActionInFlight) await meetingTools?.request(intent);
}
function meetingDocumentIntent() {
  const selected = selectedDocument(), objectType = documentSurfaceType(selected);
  return selected && objectType ? { kind: "document" as const, documentId: selected.documentId, checksum: selected.checksum, filename: selected.filename, objectType } : null;
}
function syncMeetingSurfaceLabels(): void {
  const surface = getMediaSurfaceLabel(selectedMediaSurfaceId);
  documentSurfaceButton.textContent = t("meeting.show.presentOn", { surface });
  if (shareMockEnabled || browserMediaCapabilities.screenShare.supported) startShareButton.textContent = t("meeting.show.shareOn", { surface });
}
onLocaleChange(() => {
  syncMeetingSurfaceLabels();
  syncWhiteboardControls();
  syncMarkdownBoardControls();
  renderPresentationControls();
  renderDocumentMediaControls();
});
window.addEventListener("pagehide", () => meetingTools?.invalidate());

function refreshClientCompatibility(): void {
  clientCompatibility = buildClientCompatibility();
  debugState.clientCompatibility = clientCompatibility;
  compatibilityStatusEl.textContent = formatClientCompatibilityStatus(clientCompatibility);
}

function resolveGuestOnboardingMode(): "desktop" | "mobile" | "vr" {
  return presenceXrMockEnabled ? "vr" : resolveJoinMode(navigator.userAgent);
}

// The preflight status keeps its source, so a language switch renders it again.
let guestOnboardingStatus: LocalizedText | string = { key: "onboarding.ready" };
let preflightVrChosen = false;

function setGuestOnboardingStatus(status: LocalizedText | string): void {
  guestOnboardingStatus = status;
  guestOnboardingStatusEl.textContent = renderText(status);
}

function renderGuestOnboarding(): void {
  const mode = resolveGuestOnboardingMode();
  const warnings = formatGuestCompatibilityWarnings({
    webGlAvailable: browserWebGlAvailable,
    webSocketAvailable: browserWebSocketAvailable,
    audioInputSupported: audioMockEnabled || browserMediaCapabilities.audioInput.supported,
    screenShareSupported: shareMockEnabled || browserMediaCapabilities.screenShare.supported
  });
  guestControlsHintEl.textContent = formatGuestControlsHint(mode);
  guestCompatibilityWarningEl.textContent = warnings.length > 0
    ? t("onboarding.compatibilityWarning", { warnings: warnings.join(" ") })
    : t("onboarding.compatibilityOk");
  setGuestOnboardingStatus(guestOnboardingStatus);
  // Direct VR entry is offered only where an immersive session can start; the room flag is checked after boot.
  guestEnterVrButton.hidden = !xrSupport.canEnterVr;
  debugState.guestOnboarding.required = true;
  debugState.guestOnboarding.controlsHint = guestControlsHintEl.textContent;
  debugState.guestOnboarding.warnings = warnings;
  debugState.guestOnboarding.joinMuted = guestJoinMutedCheckbox.checked;
}

// The microphone is asked for only here, on the participant's own action; entering never asks for it.
async function checkGuestMicrophone(): Promise<boolean> {
  guestCheckMicrophoneButton.disabled = true;
  setGuestOnboardingStatus({ key: "onboarding.checkingMicrophone" });
  try {
    if (audioMockEnabled) {
      setGuestOnboardingStatus({ key: "onboarding.microphoneMock" });
      debugState.guestOnboarding.audioMode = "microphone_ok";
      return true;
    }
    if (faultConfig.audio === "mic_denied") {
      throw createFaultError("NotAllowedError", "mic_denied");
    }
    if (!navigator.mediaDevices?.getUserMedia) {
      throw createFaultError("NotSupportedError", "audio_unsupported:mediaDevices_missing");
    }
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    stream.getTracks().forEach((track) => track.stop());
    await refreshAudioDevices();
    setGuestOnboardingStatus({ key: "onboarding.microphoneGranted" });
    debugState.guestOnboarding.audioMode = "microphone_ok";
    return true;
  } catch (error) {
    console.warn("guest_microphone_check_failed", error);
    const failure = classifyMicrophoneCheckError(error);
    setGuestOnboardingStatus({ key: microphoneCheckFailureMessage(failure) });
    // Without a microphone the room is entered muted; the participant can still listen.
    guestJoinMutedCheckbox.checked = true;
    debugState.guestOnboarding.audioMode = "microphone_denied";
    debugState.guestOnboarding.microphoneFailure = failure;
    return false;
  } finally {
    guestCheckMicrophoneButton.disabled = false;
  }
}

function completeGuestOnboarding(options: { withoutAudio: boolean; vr?: boolean; resolve: () => void }): void {
  const validation = validateGuestDisplayName(guestNameInput.value);
  if (!validation.accepted) {
    setGuestOnboardingStatus({ key: validation.errorKey ?? "onboarding.nameTooShort" });
    guestNameInput.focus();
    return;
  }
  displayName = validation.displayName;
  joinMutedPreference = options.withoutAudio ? true : guestJoinMutedCheckbox.checked;
  joinMutedCheckbox.checked = joinMutedPreference;
  guestJoinMutedCheckbox.checked = joinMutedPreference;
  localStorage.setItem("vrata.displayName", displayName);
  templatePreferences.setJoinMuted(joinMutedPreference);
  preflightVrChosen = Boolean(options.vr);
  debugState.guestOnboarding.completed = true;
  debugState.guestOnboarding.displayNameProvided = true;
  debugState.guestOnboarding.joinMuted = joinMutedPreference;
  debugState.guestOnboarding.audioMode = options.withoutAudio ? "without_audio" : debugState.guestOnboarding.audioMode;
  debugState.guestOnboarding.vrChosen = preflightVrChosen;
  guestOnboardingEl.hidden = true;
  options.resolve();
}

async function waitForGuestOnboardingIfNeeded(): Promise<void> {
  const required = shouldShowGuestOnboarding({
    hasInviteToken: Boolean(query.get("invite")) || pendingRoomGrant.code() !== null,
    hasExplicitDisplayName: Boolean(displayNameFromQuery),
    forced: query.get("onboard") === "1",
    disabled: query.get("onboard") === "0" || query.get("prejoin") === "0",
    avatarSandboxEnabled,
    botMode
  });
  debugState.guestOnboarding.required = required;
  if (!required) {
    guestOnboardingEl.hidden = true;
    localStorage.setItem("vrata.displayName", displayName);
    return;
  }

  await resolveRuntimeXrSupport();
  guestNameInput.value = storedDisplayName ?? displayName;
  renderGuestOnboarding();
  guestOnboardingEl.hidden = false;
  setStatus({ key: "status.preJoinReady" });
  await new Promise<void>((resolve) => {
    guestCheckMicrophoneButton.onclick = () => {
      void checkGuestMicrophone();
    };
    guestEnterRoomButton.onclick = () => completeGuestOnboarding({ withoutAudio: false, resolve });
    guestEnterWithoutAudioButton.onclick = () => completeGuestOnboarding({ withoutAudio: true, resolve });
    guestEnterVrButton.onclick = () => completeGuestOnboarding({ withoutAudio: false, vr: true, resolve });
    guestNameInput.onkeydown = (event) => {
      if (event.key === "Enter") {
        completeGuestOnboarding({ withoutAudio: false, resolve });
      }
    };
  });
}

function refreshXrSessionDebug(sessionState?: XrSessionLifecycleState): void {
  xrSessionDebug = createXrRendererWiringDebug({
    featureEnabled: runtimeFlags.enterVr,
    support: xrSupport,
    rendererXrEnabled: renderer.xr.enabled,
    animationLoopConfigured: true,
    presenting: renderer.xr.isPresenting,
    previous: debugState.xrSession,
    sessionState
  });
  debugState.xrSession = xrSessionDebug;
}

function setXrSessionDebug(next: XrRendererWiringDebug): void {
  xrSessionDebug = next;
  debugState.xrSession = next;
}

function updateVrButtonState(): void {
  if (!vrButton) {
    return;
  }

  if (!runtimeFlags.enterVr) {
    vrButton.hidden = true;
    return;
  }

  vrButton.hidden = false;
  if (!getEnterVrVisibility(xrSupport, runtimeFlags.enterVr)) {
    vrButton.disabled = true;
    vrButton.textContent = t("vr.unavailable");
    return;
  }

  vrButton.disabled = debugState.xrSession.sessionState === "entering" || debugState.xrSession.sessionState === "exiting";
  if (debugState.xrSession.sessionState === "entering") {
    vrButton.textContent = t("vr.starting");
  } else if (debugState.xrSession.sessionState === "exiting") {
    vrButton.textContent = t("vr.exiting");
  } else if (currentXrSession || renderer.xr.isPresenting) {
    vrButton.textContent = t("vr.exit");
  } else if (debugState.xrSession.sessionState === "failed") {
    vrButton.textContent = t("vr.retry");
  } else {
    vrButton.textContent = t("vr.enter");
  }
}

function getRuntimeNavigatorXr(): RuntimeNavigatorXr | null {
  if (faultConfig.xrUnavailable) {
    return null;
  }
  return ((navigator as Navigator & { xr?: RuntimeNavigatorXr }).xr ?? null);
}

async function resolveRuntimeXrSupport(): Promise<void> {
  const navigatorXr = getRuntimeNavigatorXr();
  if (!navigatorXr) {
    xrSupport = detectXrSupport({ navigatorXr: undefined, immersiveVrSupported: false });
    refreshClientCompatibility();
    refreshXrSessionDebug();
    return;
  }

  try {
    const immersiveVrSupported = typeof navigatorXr.isSessionSupported === "function"
      ? await navigatorXr.isSessionSupported("immersive-vr")
      : true;
    xrSupport = detectXrSupport({ navigatorXr, immersiveVrSupported });
  } catch (error) {
    console.warn("xr_support_check_failed", error);
    xrSupport = detectXrSupport({ navigatorXr, immersiveVrSupported: false });
    setXrSessionDebug(markXrSessionFailed(debugState.xrSession, error, performance.now()));
  }
  refreshClientCompatibility();
  refreshXrSessionDebug(debugState.xrSession.sessionState === "failed" ? "failed" : undefined);
}

function handleXrEnterFailure(error: unknown): void {
  console.error(error);
  currentXrSession = null;
  latestMode = presenceXrMockEnabled ? "vr" : resolveJoinMode(navigator.userAgent);
  setXrSessionDebug(markXrSessionFailed(debugState.xrSession, error, performance.now()));
  refreshClientCompatibility();
  updateVrButtonState();
  const issue = getRuntimeIssue("xr_enter_failed");
  applyIssue(issue, {
    degradedMode: debugState.degradedMode === "none" ? "xr_disabled" : debugState.degradedMode,
    lastRecoveryAction: "xr_enter_failed",
    updateStatus: false
  });
  void syncPresence(latestMode, Boolean(livekitRoom && microphoneEnabled));
  void reportDiagnostics(issue.diagnosticsNote);
}

async function toggleXrSession(): Promise<void> {
  if (!runtimeFlags.enterVr || !getEnterVrVisibility(xrSupport, runtimeFlags.enterVr)) {
    return;
  }

  if (currentXrSession) {
    setXrSessionDebug({ ...debugState.xrSession, sessionState: "exiting" });
    updateVrButtonState();
    try {
      await currentXrSession.end();
    } catch (error) {
      handleXrEnterFailure(error);
    }
    return;
  }

  const navigatorXr = getRuntimeNavigatorXr();
  if (!navigatorXr || typeof navigatorXr.requestSession !== "function") {
    handleXrEnterFailure(new Error("xr_request_session_unavailable"));
    return;
  }

  setXrSessionDebug(markXrSessionEntering(debugState.xrSession, performance.now()));
  updateVrButtonState();
  try {
    const session = await navigatorXr.requestSession("immersive-vr", XR_SESSION_OPTIONS);
    currentXrSession = session;
    await renderer.xr.setSession(session);
  } catch (error) {
    await currentXrSession?.end().catch(() => undefined);
    handleXrEnterFailure(error);
  }
}

function createControlledVrButton(): HTMLButtonElement {
  const button = document.createElement("button");
  button.id = "VRButton";
  button.type = "button";
  button.classList.add("vr-button");
  button.style.position = "static";
  button.style.marginTop = "10px";
  button.addEventListener("click", () => {
    void toggleXrSession();
  });
  return button;
}

refreshClientCompatibility();
refreshXrSessionDebug();
const mediaObjectTestControls = createMediaObjectTestControls({
  debugSurfaceId: DEBUG_SURFACE_ID,
  get selectedMediaSurfaceId() { return selectedMediaSurfaceId; },
  get permissions() { return debugState.access.permissions; },
  get participantId() { return participantId; },
  mediaSurfaceCommands,
  activeMediaObjectForSurface,
  activeScreenShareObjectForSurface,
  findActiveScreenShareObject,
  activeWhiteboardObjectForSurface,
  getWhiteboardRuntime,
  activeMarkdownBoardObjectForSurface,
  findActiveMarkdownBoardObject,
  getMarkdownBoardRuntime,
  latestStickyNoteId,
  activeRemoteBrowserObjectForSurface,
  findActiveRemoteBrowserObject,
  getRemoteBrowserRuntime
});
const mediaSurfaceTestControls = createMediaSurfaceTestControls({
  debugSurfaceId: DEBUG_SURFACE_ID,
  get selectedMediaSurfaceId() { return selectedMediaSurfaceId; },
  debugState,
  camera,
  displaySurface,
  mediaSurfaceViews,
  whiteboardRuntimes,
  markdownBoardRuntimes,
  remoteBrowserRuntimes,
  remoteBrowserVrKeyboardView,
  selectMediaSurface,
  resolveDebugSurfaceHit,
  activeMediaObjectIdForSurface,
  isMediaSurfaceInputEnabled,
  commitDebugSurfaceInput,
  syncPhysicalMediaSurfaceDebugSnapshots,
  sampleMediaSurfaceTexture
});
(window as Window & {
  __VRATA_TEST__?: RuntimeTestApi;
}).__VRATA_TEST__ = {
  forceRoomStateReconnect: () => {
    roomStateClient?.close();
  },
  aimInteractionAtSeat: (seatId: string) => {
    const seatAnchor = sceneSeatAnchorMap.get(seatId);
    if (!seatAnchor) {
      return false;
    }
    forcedTestInteractionSeatId = null;
    return forceInteractionRayAtWorldPoint(new THREE.Vector3(
      seatAnchor.position.x,
      seatAnchor.position.y + seatAnchor.seatHeight,
      seatAnchor.position.z
    ));
  },
  aimInteractionAtFloor: (x: number, z: number) => {
    forcedTestInteractionSeatId = null;
    return forceInteractionRayAtWorldPoint(new THREE.Vector3(x, interactionFloorY(), z));
  },
  confirmInteraction: () => {
    confirmLatestInteractionTarget();
  },
  claimSeatById: (seatId: string) => {
    const seatAnchor = sceneSeatAnchorMap.get(seatId);
    if (!seatAnchor) {
      return false;
    }
    roomSeatOccupancy = removeParticipantFromSeatOccupancy(roomSeatOccupancy, participantId);
    forcedTestSeatId = seatAnchor.id;
    seatingController.forceSeated(seatAnchor.id);
    syncSeatDebugState();
    syncSeatStateFromOccupancy();
    setStatus({ key: "status.seatedAt", params: { seat: seatAnchor.label ?? seatAnchor.id } });
    return true;
  },
  requestSeatClaimById: (seatId: string) => {
    const seatAnchor = sceneSeatAnchorMap.get(seatId);
    if (!seatAnchor || !roomStateClient || !roomStateConnected) {
      return false;
    }
    executeRuntimeCommandList([
      { type: "request_seat_claim", seatId: seatAnchor.id },
      { type: "send_seat_claim", seatId: seatAnchor.id },
      { type: "status", message: `Claiming seat ${seatAnchor.label ?? seatAnchor.id}` }
    ]);
    return true;
  },
  sendPrivilegedSurfaceCreate: mediaObjectTestControls.sendPrivilegedSurfaceCreate,
  createSurfaceTestCard: mediaObjectTestControls.createSurfaceTestCard,
  createExtensionTestCard: mediaObjectTestControls.createExtensionTestCard,
  createMissingCapabilityExtensionObject: mediaObjectTestControls.createMissingCapabilityExtensionObject,
  createDisabledExtensionObject: mediaObjectTestControls.createDisabledExtensionObject,
  createScreenShareObject: mediaObjectTestControls.createScreenShareObject,
  createWhiteboardObject: mediaObjectTestControls.createWhiteboardObject,
  createMarkdownBoardObject: mediaObjectTestControls.createMarkdownBoardObject,
  createStickyNote: mediaObjectTestControls.createStickyNote,
  updateStickyNote: mediaObjectTestControls.updateStickyNote,
  moveStickyNote: mediaObjectTestControls.moveStickyNote,
  deleteStickyNote: mediaObjectTestControls.deleteStickyNote,
  createRemoteBrowserObject: mediaObjectTestControls.createRemoteBrowserObject,
  selectMediaSurface: mediaSurfaceTestControls.selectMediaSurface,
  getMediaSurfaceRuntimePixelDimensions: mediaSurfaceTestControls.getMediaSurfaceRuntimePixelDimensions,
  getMediaCanvasRuntimeKinds: mediaSurfaceTestControls.getMediaCanvasRuntimeKinds,
  resolveMediaSurfaceRayHit: mediaSurfaceTestControls.resolveMediaSurfaceRayHit,
  openRemoteBrowser: (url = "/remote-browser-demo.html") => {
    void openRemoteBrowser(url).catch((error: unknown) => {
      console.error(error);
    });
    return true;
  },
  takeRemoteBrowserControl: mediaObjectTestControls.takeRemoteBrowserControl,
  releaseRemoteBrowserControl: mediaObjectTestControls.releaseRemoteBrowserControl,
  createUnknownSurfaceObject: mediaObjectTestControls.createUnknownSurfaceObject,
  stopActiveSurfaceObject: mediaObjectTestControls.stopActiveSurfaceObject,
  sendStaleSurfaceTestCardPatch: mediaObjectTestControls.sendStaleSurfaceTestCardPatch,
  sendStaleScreenSharePatch: mediaObjectTestControls.sendStaleScreenSharePatch,
  sendStaleWhiteboardPatch: mediaObjectTestControls.sendStaleWhiteboardPatch,
  sendStaleMarkdownBoardPatch: mediaObjectTestControls.sendStaleMarkdownBoardPatch,
  sendDuplicateMarkdownBoardPatch: mediaObjectTestControls.sendDuplicateMarkdownBoardPatch,
  sendDuplicateWhiteboardPatch: mediaObjectTestControls.sendDuplicateWhiteboardPatch,
  clearWhiteboardObject: mediaObjectTestControls.clearWhiteboardObject,
  setDebugSurfaceMediaAudioEnabled: mediaObjectTestControls.setDebugSurfaceMediaAudioEnabled,
  startScreenShare: () => {
    void startScreenShare().catch((error: unknown) => {
      console.error(error);
    });
    return true;
  },
  sendDebugSurfaceInput: mediaSurfaceTestControls.sendDebugSurfaceInput,
  setDebugSurfaceInputEnabled: mediaSurfaceTestControls.setDebugSurfaceInputEnabled,
  focusDebugSurface: mediaSurfaceTestControls.focusDebugSurface,
  getDebugSurfaceWorldPosition: mediaSurfaceTestControls.getDebugSurfaceWorldPosition,
  getDebugSurfaceClientPosition: mediaSurfaceTestControls.getDebugSurfaceClientPosition,
  getMediaSurfaceWorldPosition: mediaSurfaceTestControls.getMediaSurfaceWorldPosition,
  getMediaSurfaceClientPosition: mediaSurfaceTestControls.getMediaSurfaceClientPosition,
  sampleDebugSurfaceTexture: mediaSurfaceTestControls.sampleDebugSurfaceTexture,
  sampleMediaSurfaceTexture: mediaSurfaceTestControls.sampleMediaSurfaceTexture,
  getRemoteBrowserVrKeyboardTargetWorldPosition: mediaSurfaceTestControls.getRemoteBrowserVrKeyboardTargetWorldPosition,
  getRemoteBrowserVrKeyboardKeyWorldPosition: mediaSurfaceTestControls.getRemoteBrowserVrKeyboardKeyWorldPosition,
  forceXrInteractionAtSeat: (seatId: string) => {
    const seatAnchor = sceneSeatAnchorMap.get(seatId);
    if (!seatAnchor) {
      return false;
    }
    forcedTestInteractionSeatId = seatAnchor.id;
    return forceInteractionRayAtWorldPoint(new THREE.Vector3(
      seatAnchor.position.x,
      seatAnchor.position.y + seatAnchor.seatHeight,
      seatAnchor.position.z
    ));
  },
  getSceneReviewCamera: () => ({
    eye: camera.getWorldPosition(new THREE.Vector3()).toArray(),
    direction: camera.getWorldDirection(new THREE.Vector3()).toArray()
  }),
  getMirrorRenderState: () => roomMirror?.getRenderState() ?? null,
  setSceneReviewPose: (pose) => {
    const values = [
      pose.position.x,
      pose.position.y,
      pose.position.z,
      pose.yaw,
      pose.pitch,
      pose.fovDegrees
    ];
    if (!values.every(Number.isFinite) || pose.fovDegrees <= 0 || pose.fovDegrees >= 180) {
      return false;
    }
    localPoseController.setPose({
      position: pose.position,
      yaw: pose.yaw,
      pitch: pose.pitch
    }, "spawn");
    camera.fov = pose.fovDegrees;
    camera.updateProjectionMatrix();
    updateLocalPositionDebug();
    return true;
  },
  setSceneReviewRendering: (settings) => {
    if (![settings.environmentIntensity, settings.exposure].every(Number.isFinite)
      || settings.environmentIntensity < 0
      || settings.exposure <= 0) {
      return false;
    }
    scene.environmentIntensity = settings.environmentIntensity;
    renderer.toneMappingExposure = settings.exposure;
    return true;
  },
  setSyntheticXrState: (state) => {
    syntheticXrState = state ? {
      ...state,
      rightGrip: state.rightGrip === undefined ? state.rightController : state.rightGrip,
      axes: {
        moveX: state.axes?.moveX ?? 0,
        moveY: state.axes?.moveY ?? 0,
        turnX: state.axes?.turnX ?? 0,
        turnY: state.axes?.turnY ?? 0
      },
      triggerPressed: state.triggerPressed ?? false,
      gripPressed: state.gripPressed ?? false,
      menuPressed: state.menuPressed ?? false,
      rayVisible: state.rayVisible ?? false
    } : null;
    return true;
  },
  teleportToFloor: (x: number, z: number) => {
    forcedTestSeatId = null;
    interactionTargetPerformer.performTarget(
      { kind: "floor", point: new THREE.Vector3(x, sceneTeleportFloorY, z) },
      { debounceMs: 0 }
    );
    return true;
  }
};
(window as Window & { __NOAH_TEST__?: unknown }).__NOAH_TEST__ = (window as Window & { __VRATA_TEST__?: unknown }).__VRATA_TEST__;

function setStatus(message: string | LocalizedText): void {
  statusSource = message;
  const text = runtimeSessionGate.reason ? describeIdentityRequirement(runtimeSessionGate.reason) : renderText(message);
  statusLineEl.textContent = text;
  debugState.statusLine = text;
}

const { renderDebugPanel, reportDiagnostics, reportUnhandledRuntimeError } = createRuntimeDiagnostics({
  fetch, sessionGate: runtimeSessionGate,
  apiBaseUrl, roomId, debugEnabled, camera, renderer,
  get participantId() { return participantId; },
  reportLineEl, debugPanel, xrDebugPanelEl, refreshWebRtcDiagnostics,
  captureCanvasDiagnostics, inspectSceneObject, setStatus,
  get displayName() { return displayName; },
  get roomStateAccessToken() { return roomStateAccessToken; },
  get runtimeFlags() { return runtimeFlags; },
  get activeSceneBundleRoot() { return activeSceneBundleRoot; },
  get debugState() { return debugState; }
});

function setRoomStateStatus(message: string): void {
  roomStateLineEl.textContent = message;
}

let displayedSpaceLink = "";

function renderSpaceSelector(state: "loading" | "ready" | "empty" | "unavailable", spaces: RuntimeSpaceOption[], selectedRoomId: string): void {
  spaceSelect.replaceChildren();
  debugState.spaceSelectorState = state;
  debugState.availableSpaceCount = spaces.length;

  if (state === "loading") {
    const option = document.createElement("option");
    option.value = selectedRoomId;
    option.textContent = "Loading spaces...";
    spaceSelect.appendChild(option);
    spaceSelect.disabled = true;
    spaceSelectStatusEl.textContent = "Loading spaces...";
    return;
  }

  if (state === "unavailable") {
    const option = document.createElement("option");
    option.value = selectedRoomId;
    option.textContent = "Spaces unavailable";
    spaceSelect.appendChild(option);
    spaceSelect.disabled = true;
    spaceSelectStatusEl.textContent = "Spaces unavailable";
    return;
  }

  if (state === "empty") {
    const option = document.createElement("option");
    option.value = selectedRoomId;
    option.textContent = "No spaces available";
    spaceSelect.appendChild(option);
    spaceSelect.disabled = true;
    spaceSelectStatusEl.textContent = "No spaces available";
    return;
  }

  for (const space of spaces) {
    const option = document.createElement("option");
    option.value = space.roomLink;
    option.textContent = space.label;
    option.selected = space.roomId === selectedRoomId;
    spaceSelect.appendChild(option);
  }
  spaceSelect.disabled = spaces.length <= 1;
  displayedSpaceLink = spaceSelect.value;
  spaceSelectStatusEl.textContent = spaces.length <= 1 ? "Only one space available" : "";
}

async function loadAvailableSpaces(currentRoomId: string): Promise<void> {
  renderSpaceSelector("loading", [], currentRoomId);
  try {
    const search = failSpaces ? "?fail=1" : "";
    const spaces = await fetchRuntimeSpaces(apiBaseUrl, currentRoomId, search, roomStateAccessToken ?? undefined);
    availableSpaces = spaces;
    const currentSpace = resolveCurrentSpace(spaces, currentRoomId);
    if (currentSpace?.name.trim()) roomTitleEl.textContent = currentSpace.name;
    if (!currentSpace && spaces.length > 0) {
      renderSpaceSelector("ready", spaces, spaces[0].roomId);
      spaceSelectStatusEl.textContent = "Current space not listed";
      return;
    }
    renderSpaceSelector(spaces.length === 0 ? "empty" : "ready", spaces, currentRoomId);
  } catch (_error: unknown) {
    availableSpaces = [];
    renderSpaceSelector("unavailable", [], currentRoomId);
  }
}

function currentPersonalPoseState(): RuntimePersonalState {
  const pose = localPoseController.getPose();
  const exit = sceneSeatAnchorMap.get(getCurrentSeatId() ?? "")?.exit;
  const standing = exit ?? (sceneFloorAreas && renderer.xr.isPresenting
    ? { ...camera.getWorldPosition(cameraWorldPosition), y: lastStandingFloorY } : pose.position);
  return {
    lastPose: {
      position: {
        x: Number(standing.x.toFixed(3)),
        y: Number(standing.y.toFixed(3)),
        z: Number(standing.z.toFixed(3))
      },
      yaw: Number(pose.yaw.toFixed(4)),
      pitch: Number(pose.pitch.toFixed(4))
    }
  };
}

function personalPoseSignature(state: RuntimePersonalState): string {
  const pose = state.lastPose;
  if (!pose) return "none";
  return [pose.position.x, pose.position.y, pose.position.z, pose.yaw, pose.pitch].map((value) => value.toFixed(3)).join(":");
}

function restorePersonalPose(state: RuntimePersonalState): void {
  const pose = state.lastPose;
  if (!pose) return;
  if (sceneFloorAreas && !isWalkablePoint(sceneFloorAreas, pose.position)) return;
  lastStandingFloorY = pose.position.y;
  localPoseController.setPose({
    position: pose.position,
    yaw: pose.yaw,
    pitch: pose.pitch
  }, "personal_state_restore");
  debugState.personalRoom.lastPoseRestored = true;
  updateLocalPositionDebug();
}

function startPersonalStatePersistence(input: { roomId: string; sessionToken: string; isOwner: boolean; enabled: boolean }): void {
  if (!input.enabled || !input.isOwner || !input.sessionToken) {
    return;
  }
  let lastSavedSignature = personalPoseSignature(debugState.personalRoom.lastPoseRestored ? currentPersonalPoseState() : {});
  const save = async (force = false): Promise<void> => {
    if (sessionControlBlocked) return;
    const state = currentPersonalPoseState();
    const signature = personalPoseSignature(state);
    if (!force && signature === lastSavedSignature) {
      return;
    }
    try {
      const saved = await savePersonalRoomState(apiBaseUrl, input.roomId, input.sessionToken, state);
      lastSavedSignature = signature;
      debugState.personalRoom.lastPoseSavedAt = saved.lastPose?.updatedAt ?? new Date().toISOString();
      debugState.personalRoom.errorCode = null;
    } catch (error: unknown) {
      console.error(error);
      debugState.personalRoom.errorCode = error instanceof Error ? error.message : "personal_state_save_failed";
    }
  };
  window.setInterval(() => {
    void save();
  }, 1500);
  window.addEventListener("pagehide", () => {
    void save(true);
  });
}

function commitRuntimeUiState(nextState: ReturnType<typeof createRuntimeUiState>, updateStatus = true): void {
  runtimeUiState = nextState;
  if (updateStatus) {
    setStatus(nextState.statusLine);
  } else {
    debugState.statusLine = nextState.statusLine;
  }
  debugState.audioState = nextState.audioState;
  debugState.roomStateMode = nextState.roomStateMode;
  debugState.issueCode = nextState.issueCode;
  debugState.issueSeverity = nextState.issueSeverity;
  debugState.degradedMode = nextState.degradedMode;
  debugState.retryCount = nextState.retryCount;
  debugState.lastRecoveryAction = nextState.lastRecoveryAction;
}

function applyIssue(issue: RuntimeIssue, input: {
  degradedMode: string;
  lastRecoveryAction: string;
  audioState?: string;
  roomStateMode?: string;
  incrementRetry?: boolean;
  roomStateLabel?: string;
  updateStatus?: boolean;
}): void {
  // A stopped session (paused, ended, removed, left) keeps its own status: a request that fails late because of the stop
  // must not turn it into "realtime unavailable".
  if (sessionControlBlocked) return;
  if (input.roomStateLabel) {
    setRoomStateStatus(input.roomStateLabel);
  }
  commitRuntimeUiState(applyRuntimeIssueState(runtimeUiState, {
    statusLine: issue.userMessage,
    issueCode: issue.code,
    issueSeverity: issue.severity,
    degradedMode: input.degradedMode,
    audioState: input.audioState,
    roomStateMode: input.roomStateMode,
    lastRecoveryAction: input.lastRecoveryAction,
    incrementRetry: input.incrementRetry
  }), false);
  if (input.updateStatus ?? true) setStatus({ key: issue.messageKey });
}

function clearIssue(statusLine: string | LocalizedText): void {
  commitRuntimeUiState(clearRuntimeIssueState(runtimeUiState, renderText(statusLine)), false);
  setStatus(statusLine);
}

function clearAudioIssue(statusLine: string | LocalizedText): void {
  if (runtimeUiState.issueCode === "mic_denied" || runtimeUiState.issueCode === "no_audio_device" || runtimeUiState.issueCode === "audio_unsupported" || runtimeUiState.issueCode === "livekit_failed" || runtimeUiState.issueCode === "media_network_blocked") {
    clearIssue(statusLine);
  } else {
    setStatus(statusLine);
  }
}

function clearRoomStateReconnect(): void {
  if (roomStateReconnectTimer !== null) {
    window.clearTimeout(roomStateReconnectTimer);
    roomStateReconnectTimer = null;
  }
}

function clearSeatReclaimRetry(): void {
  if (seatReclaimRetryTimer !== null) {
    window.clearTimeout(seatReclaimRetryTimer);
    seatReclaimRetryTimer = null;
  }
}

function connectRoomStateWithRetry(roomStateUrl: string): void {
  if (sessionControlBlocked) return;
  roomStateRenewal.clear();
  clearRoomStateReconnect();
  clearSeatReclaimRetry();
  debugState.roomStateMode = "disconnected";
  setRoomStateStatus("Room-state: connecting");

  if (!runtimeFlags.roomStateRealtime || faultConfig.roomState) {
    const issue = getRuntimeIssue("room_state_failed");
    roomStateConnected = false;
    debugState.roomStateConnected = false;
    applyIssue(issue, {
      degradedMode: "api_fallback",
      roomStateMode: "api_fallback",
      lastRecoveryAction: "fallback_api",
      roomStateLabel: "Room-state: fallback API"
    });
    void reportDiagnostics(issue.diagnosticsNote);
    return;
  }

  const connectionGeneration = ++roomStateConnectionGeneration;
  sceneSwitches.updateGuestAccess();
  surfaceStopRevisionSupported = false;
  whiteboardResumeSupported = false;
  roomMediaPolicy = undefined;
  seatCommandCorrelationSupported = false; roomStateOccupancySeen = false;
  meetingTools?.sync();
  meetingActiveShows?.sync();
  const isCurrentConnection = () => connectionGeneration === roomStateConnectionGeneration;
  const proof = roomPluginTokenBound.capture();
  roomStateSocketDeadlineMs = proof?.token === roomStateAccessToken ? proof.deadlineMs : null;
  roomStateClient = connectRoomState(roomStateUrl, roomId, participantId, {
    onIdentityRequired: (reason) => {
      if (isCurrentConnection()) runtimeSessionGate.require(reason);
    },
    onOpen: () => {
      if (!isCurrentConnection()) return;
      const reopened = debugState.avatarPoseTransport.lastPoseSentAtMs > 0;
      roomStateConnected = true;
      debugState.roomStateConnected = true;
      roomPluginRuntime.connectionChanged();
      debugState.roomStateMode = "colyseus";
      startShareButton.disabled = !canUseScreenShareControl();
      stopShareButton.disabled = !canStopLocalScreenShare();
      setRoomStateStatus("Room-state: connected");
      if (runtimeUiState.issueCode === "room_state_failed") {
        clearIssue(debugState.audioState === "connected-passive" ? { key: "status.joinedAs", params: { name: displayName } } : statusSource);
      }
      void reportDiagnostics("room_state_connected");
      if (reopened) {
        debugState.avatarPoseTransport.reconnectRepublishCount += 1;
      }
      const activeClient = roomStateClient;
      const seatReclaim = planSeatReclaimOnReconnect({
        currentSeatId: getCurrentSeatId(),
        pendingReleaseSeatIds: seatingController.getPendingReleaseSeatIds(),
        pendingCorrelatedReleases: seatingController.getPendingCorrelatedReleases(),
        seatingEnabled: runtimeFlags.avatarSeatingEnabled,
        roomStateClientAvailable: Boolean(activeClient)
      });
      const reclaimSeatId = seatReclaim.seatId;
      if (seatReclaim.commands.length > 0) {
        executeRuntimeCommandList(seatReclaim.commands);
      }
      if (reclaimSeatId && seatReclaim.retryDelayMs !== null) {
        clearSeatReclaimRetry();
        seatReclaimRetryTimer = window.setTimeout(() => {
          if (!shouldRetrySeatReclaim({
            seatId: reclaimSeatId,
            roomStateConnected,
            sameRoomStateClient: roomStateClient === activeClient,
            currentSeatId: getCurrentSeatId(),
            pendingSeatId: getPendingSeatId()
          })) {
            return;
          }
          executeRuntimeCommandList([{ type: "send_seat_claim", seatId: reclaimSeatId }]);
        }, seatReclaim.retryDelayMs);
      }
      void syncPresence(latestMode, Boolean(livekitRoom && microphoneEnabled));
    },
    onRoomState: (snapshot: RoomStateSnapshot) => {
      if (!isCurrentConnection()) return;
      roomStateConnected = true;
      debugState.roomStateConnected = true;
      debugState.roomStateMode = "colyseus";
      handleRoomSnapshot(snapshot);
    },
    onGuestSceneSwitchAccess: access => {
      if (isCurrentConnection()) sceneSwitches.updateGuestAccess(access);
    },
    onAvatarReliableState: (state) => {
      if (!isCurrentConnection()) return;
      remoteAvatarRuntime.ingestReliableState({
        participantId: state.participantId,
        avatarId: state.avatarId,
        inputMode: state.inputMode,
        updatedAt: state.updatedAt,
        audioActive: state.audioActive,
        seated: state.seated,
        seatId: state.seatId
      }, debugState);
    },
    onAvatarPoseFrame: (remoteParticipantId, frame) => {
      if (!isCurrentConnection()) return;
      remoteAvatarRuntime.ingestPoseFrame(remoteParticipantId, frame, debugState);
    },
    onSeatClaimResult: (result) => {
      if (!isCurrentConnection()) return;
      roomPluginSeats.settleClaim(result);
      // A late answer to a cancelled automatic claim never seats or clears anything.
      if (seatingController.isCancelledClaim(result.commandId)) { syncSeatDebugState(); return; }
      if (result.accepted) {
        roomSeatOccupancy = applyAcceptedSeatClaimToOccupancy(roomSeatOccupancy, { result, participantId });
        clearSeatReclaimRetry();
        syncSeatStateFromOccupancy();
        setStatus({ key: "status.seatedAt", params: { seat: result.seatId } });
        return;
      }
      seatingController.settleRejectedClaim(result);
      clearSeatReclaimRetry();
      syncSeatDebugState();
      setStatus(result.occupantId ? { key: "status.seatOccupied", params: { occupant: result.occupantId } } : { key: "status.seatUnavailable" });
      roomPluginRuntime.seatingChanged(Boolean(result.commandId));
    },
    onSeatReleaseResult: (result) => {
      if (!isCurrentConnection()) return;
      seatingController.acknowledgeRelease(result.commandId);
      syncSeatStateFromOccupancy();
    },
    onAccessDenied: (result) => {
      if (!isCurrentConnection()) return;
      const command = result as SurfaceCommandResult;
      const replacementConflict = result.permission === "surface.stop-object" && command.commandId?.includes(":meeting-replace:")
        && ["revision-mismatch", "missing-object", "object-surface-mismatch"].includes(command.blockedReason ?? "");
      debugState.access.lastDeniedPermission = replacementConflict ? null : result.permission;
      debugState.access.lastSurfaceCommandAccepted = false;
      debugState.mediaObjects.lastCommand = result as SurfaceCommandResult;
      debugState.mediaObjects.blockedReason = (result as SurfaceCommandResult).blockedReason ?? null;
      mediaSurfaceCommands.settle(result as SurfaceCommandResult);
      if (!debugState.issueCode) {
        setStatus(replacementConflict ? "Surface content changed. Review it and try again." : `Access denied: ${result.permission}`);
      }
    },
    onSurfaceCommandResult: (result) => {
      if (!isCurrentConnection()) return;
      debugState.access.lastDeniedPermission = null;
      debugState.access.lastSurfaceCommandAccepted = result.accepted;
      debugState.mediaObjects.lastCommand = result;
      debugState.mediaObjects.blockedReason = result.blockedReason ?? null;
      mediaSurfaceCommands.settle(result);
    },
    onError: (error: unknown) => {
      if (!isCurrentConnection()) return;
      if (sessionControlBlocked) {
        return;
      }
      console.error(error);
      const issue = classifyRoomStateError(error);
      roomStateConnected = false;
      roomStateRenewal.clear();
      resetCommandPresence();
      debugState.roomStateConnected = false;
      meetingTools?.sync();
      roomPluginRuntime.connectionChanged();
      roomPluginSeats.stop("offline");
      mediaSurfaceCommands.rejectAll("room_state_error");
      clearSeatReclaimRetry();
      applyIssue(issue, {
        degradedMode: "api_fallback",
        roomStateMode: "api_fallback",
        lastRecoveryAction: "fallback_api",
        roomStateLabel: "Room-state: fallback API"
      });
      void reportDiagnostics(issue.diagnosticsNote);
    },
    onClose: () => {
      if (!isCurrentConnection()) return;
      if (sessionControlBlocked) {
        return;
      }
      const issue = getRuntimeIssue("room_state_failed");
      roomStateConnected = false;
      sceneSwitches.updateGuestAccess();
      roomStateRenewal.clear();
      resetCommandPresence();
      debugState.roomStateConnected = false;
      roomPluginRuntime.connectionChanged();
      roomPluginSeats.stop("offline");
      mediaSurfaceCommands.rejectAll("room_state_closed");
      surfaceStopRevisionSupported = false; whiteboardResumeSupported = false; meetingTools?.sync();
      applyIssue(issue, {
        degradedMode: "api_fallback",
        roomStateMode: "disconnected",
        lastRecoveryAction: "retry_room_state",
        incrementRetry: true,
        roomStateLabel: "Room-state: reconnecting"
      });
      void reportDiagnostics("room_state_disconnected");
      clearRoomStateReconnect();
      if (shouldRetryConnection(issue.code) && canRetry(debugState.retryCount, roomStateReconnectPolicy)) {
        const delayMs = getReconnectDelayMs(debugState.retryCount, roomStateReconnectPolicy);
        roomStateReconnectTimer = window.setTimeout(() => {
          connectRoomStateWithRetry(roomStateUrl);
        }, delayMs);
        return;
      }
      applyIssue(issue, {
        degradedMode: "api_fallback",
        roomStateMode: "api_fallback",
        lastRecoveryAction: "room_state_retry_exhausted",
        roomStateLabel: "Room-state: fallback API"
      });
    }
  }, roomStateAccessToken);
}

function deriveBodyTransform(root: { x: number; z: number }, head: { x: number; z: number }): { x: number; z: number } {
  const deltaX = head.x - root.x;
  const deltaZ = head.z - root.z;
  const distance = Math.hypot(deltaX, deltaZ);
  const maxOffset = 0.35;

  if (distance <= maxOffset || distance === 0) {
    return {
      x: root.x + deltaX * 0.35,
      z: root.z + deltaZ * 0.35
    };
  }

  const scale = maxOffset / distance;
  return {
    x: root.x + deltaX * scale,
    z: root.z + deltaZ * scale
  };
}

window.addEventListener("error", (event) => {
  reportUnhandledRuntimeError(event.error ?? event.message, "runtime_error");
});

window.addEventListener("unhandledrejection", (event) => {
  reportUnhandledRuntimeError(event.reason, "runtime_unhandled_rejection");
});

function attachVideoTrack(track: Track, options: {
  remote: boolean;
  surfaceId: string;
  objectId: string;
  ownerParticipantId: string | null;
  mediaTrackSid: string;
}): void {
  const surfaceId = options.surfaceId;
  const diagnosticRoom = options.remote ? livekitRoom : null;
  if (!mediaSurfaceViews.has(surfaceId) || !roomMediaObjects?.surfaces[surfaceId]) {
    if (options.remote) mediaLifecycle.verdict(diagnosticRoom, "screen-share-attach", false, "missing-surface");
    return;
  }
  const mediaTrackSid = options.mediaTrackSid;
  const objectId = options.objectId;
  const existing = screenShareRuntimeByObjectId.get(objectId);
  if (existing?.track === track && existing.element) {
    moveScreenShareEntryToSurface(existing, surfaceId);
    if (options.remote) mediaLifecycle.verdict(diagnosticRoom, "screen-share-attach", true, "reused");
    return;
  }
  if (existing) {
    detachScreenShareEntry(existing);
  }

  let element: HTMLVideoElement;
  try {
    element = track.attach() as HTMLVideoElement;
  } catch (error) {
    if (options.remote) mediaLifecycle.verdict(diagnosticRoom, "screen-share-sdk-attach", false, "threw");
    throw error;
  }
  if (options.remote) mediaLifecycle.verdict(diagnosticRoom, "screen-share-sdk-attach", true, "returned");
  prepareHiddenVideoElement(element, { muted: true });
  document.body.appendChild(element);
  startHiddenVideoPlayback(element);

  const texture = createScreenShareVideoTexture(element);
  applySurfaceTexture(surfaceId, texture);

  registerScreenShareEntry({
    objectId,
    surfaceId,
    ownerParticipantId: options.ownerParticipantId ?? null,
    mediaTrackSid,
    remote: options.remote,
    track,
    element,
    texture,
    stream: null,
    publishedTracks: [],
    stopping: false
  });
  debugState.screenShare.remoteSubscribedTrackCount = remoteScreenShareTrackCount();
  debugState.screenShareState = options.remote ? "receiving" : debugState.screenShareState;
  if (options.remote) mediaLifecycle.verdict(diagnosticRoom, "screen-share-attach", true, "registered");
}

function attachRemoteBrowserVideoTrack(track: Track, object: MediaObjectInstance<RemoteBrowserObjectState>, publication: unknown): void {
  const diagnosticRoom = livekitRoom;
  if (!mediaSurfaceViews.has(object.surfaceId) || !roomMediaObjects?.surfaces[object.surfaceId]) {
    mediaLifecycle.verdict(diagnosticRoom, "remote-browser-attach", false, "missing-surface");
    return;
  }
  const trackSid = getPublicationTrackSid(publication, track, object.state.mediaTrackSid ?? `${object.objectId}:remote-browser-video`);
  const existing = remoteBrowserVideoByObjectId.get(object.objectId);
  if (existing?.trackSid === trackSid && existing.element) {
    moveRemoteBrowserVideoEntryToSurface(existing, object.surfaceId);
    mediaLifecycle.verdict(diagnosticRoom, "remote-browser-attach", true, "reused");
    return;
  }
  if (existing) {
    detachRemoteBrowserVideoEntry(existing);
  }
  let element: HTMLVideoElement;
  try {
    element = track.attach() as HTMLVideoElement;
  } catch (error) {
    mediaLifecycle.verdict(diagnosticRoom, "remote-browser-sdk-attach", false, "threw");
    throw error;
  }
  mediaLifecycle.verdict(diagnosticRoom, "remote-browser-sdk-attach", true, "returned");
  prepareHiddenVideoElement(element, { muted: true });
  document.body.appendChild(element);

  const texture = createRemoteBrowserVideoTexture(element);
  applySurfaceTexture(object.surfaceId, texture);

  const entry: RemoteBrowserVideoEntry = {
    objectId: object.objectId,
    surfaceId: object.surfaceId,
    track,
    element,
    texture,
    trackSid,
    playError: null,
    frameCount: 0,
    lastFrameAtMs: 0,
    presentedFrames: 0
  };
  remoteBrowserVideoByObjectId.set(object.objectId, entry);
  reconcileMediaRoomIdleDisconnect(livekitRoom, "remote_browser_video_consumer_active");
  startHiddenVideoPlayback(element, (error) => {
    if (remoteBrowserVideoByObjectId.get(object.objectId) === entry) {
      entry.playError = error;
    }
  });
  startRemoteBrowserExternalVideoFrameDiagnostics(entry);
  debugState.remoteBrowser.mediaConnected = true;
  debugState.remoteBrowser.mediaState = "connected";
  debugState.remoteBrowser.mediaHasVideo = true;
  Object.assign(debugState.remoteBrowser, createRemoteBrowserExternalVideoDebugSnapshot(object));
  mediaLifecycle.verdict(diagnosticRoom, "remote-browser-attach", true, "registered");
}

function attachScreenShareStream(stream: MediaStream, options: {
  objectId: string;
  surfaceId: string;
  ownerParticipantId: string;
  mediaTrackSid: string;
  publishedTracks?: MediaStreamTrack[];
}): void {
  if (!mediaSurfaceViews.has(options.surfaceId) || !roomMediaObjects?.surfaces[options.surfaceId]) {
    stream.getTracks().forEach((track) => track.stop());
    return;
  }
  const existing = screenShareRuntimeByObjectId.get(options.objectId);
  if (existing) {
    detachScreenShareEntry(existing);
  }
  const element = document.createElement("video");
  prepareHiddenVideoElement(element, { muted: true });
  element.srcObject = stream;
  document.body.appendChild(element);
  startHiddenVideoPlayback(element);

  const texture = createScreenShareVideoTexture(element);
  applySurfaceTexture(options.surfaceId, texture);

  registerScreenShareEntry({
    objectId: options.objectId,
    surfaceId: options.surfaceId,
    ownerParticipantId: options.ownerParticipantId,
    mediaTrackSid: options.mediaTrackSid,
    remote: false,
    track: null,
    element,
    texture,
    stream,
    publishedTracks: options.publishedTracks ?? [],
    stopping: false
  });
  debugState.screenShareState = "sharing";
}

function attachMockVideoStream(stream: MediaStream, objectId: string, surfaceId: string, mediaTrackSid: string): void {
  attachScreenShareStream(stream, {
    objectId,
    surfaceId,
    ownerParticipantId: participantId,
    mediaTrackSid
  });
}

function detachVideoTrack(track?: Track): void {
  const entry = track
    ? screenShareEntryForTrack(track)
    : localScreenShareEntryForSurface(selectedMediaSurfaceId) ?? anyLocalScreenShareEntry() ?? screenShareEntries()[0] ?? null;
  if (!entry) {
    return;
  }
  detachScreenShareEntry(entry);
}

function detachRemoteBrowserVideoTrack(track?: Track): void {
  const entry = track
    ? remoteBrowserVideoEntryForTrack(track)
    : remoteBrowserVideoEntryForObject(activeRemoteBrowserObjectForSurface(selectedMediaSurfaceId)?.objectId ?? findActiveRemoteBrowserObject()?.objectId);
  if (!entry) {
    return;
  }
  detachRemoteBrowserVideoEntry(entry);
  debugState.remoteBrowser.mediaConnected = false;
  debugState.remoteBrowser.mediaHasVideo = false;
  Object.assign(debugState.remoteBrowser, createRemoteBrowserExternalVideoDebugSnapshot(currentRemoteBrowserObject()));
}

type LiveKitTransportCandidate = {
  getStats?: () => Promise<RTCStatsReport>;
  getConnectionState?: () => RTCPeerConnectionState | null | undefined;
  getICEConnectionState?: () => RTCIceConnectionState | null | undefined;
  getSignallingState?: () => RTCSignalingState | null | undefined;
  getSignalingState?: () => RTCSignalingState | null | undefined;
};

type LiveKitEngineDiagnosticsSource = {
  on?: (eventName: "transportsCreated", callback: (publisher: unknown, subscriber?: unknown) => void) => unknown;
  pcManager?: {
    publisher?: unknown;
    subscriber?: unknown;
  };
};

function createWebRtcStatsTransport(role: WebRtcTransportRole, source: unknown): WebRtcStatsTransport | null {
  const candidate = source as LiveKitTransportCandidate | null | undefined;
  if (!candidate || typeof candidate.getStats !== "function") {
    return null;
  }
  return {
    role,
    getStats: () => candidate.getStats!(),
    getConnectionState: () => candidate.getConnectionState?.() ?? null,
    getIceConnectionState: () => candidate.getICEConnectionState?.() ?? null,
    getSignalingState: () => candidate.getSignalingState?.() ?? candidate.getSignallingState?.() ?? null
  };
}

function setMediaDiagnosticsTransports(publisher: unknown, subscriber?: unknown): void {
  mediaDiagnosticsTransports = [
    createWebRtcStatsTransport("publisher", publisher),
    createWebRtcStatsTransport("subscriber", subscriber)
  ].filter((transport): transport is WebRtcStatsTransport => Boolean(transport));
  void refreshWebRtcDiagnostics().catch(() => undefined);
}

function setupMediaTransportDiagnostics(room: Room): void {
  const engine = (room as { engine?: LiveKitEngineDiagnosticsSource }).engine;
  if (!engine) {
    return;
  }
  if (!mediaTransportDiagnosticsRooms.has(room)) {
    mediaTransportDiagnosticsRooms.add(room);
    engine.on?.("transportsCreated", (publisher, subscriber) => {
      if (shouldHandleMediaRoomEvent(livekitRoom, room)) {
        setMediaDiagnosticsTransports(publisher, subscriber);
      }
    });
  }
  if (shouldHandleMediaRoomEvent(livekitRoom, room) && (engine.pcManager?.publisher || engine.pcManager?.subscriber)) {
    setMediaDiagnosticsTransports(engine.pcManager.publisher, engine.pcManager.subscriber);
  }
}

const mediaRoomConnection = createCoalescedConnection<Room>({
  create: () => { const room = new Room(); mediaLifecycle.created(room); return room; },
  connect: async (room) => {
    if (faultConfig.audio === "livekit_failed") {
      throw createFaultError("FaultInjectedError", "livekit_failed");
    }
    if (faultConfig.audio === "media_network_blocked") {
      throw createFaultError("ConnectionError", "media_network_blocked");
    }

    const proof = roomStateAccessToken;
    const voicePlan = await planBaseMedia({ optionalShare: debugState.access.canStartScreenShare,
      proofStillCurrent: () => proof === roomStateAccessToken && !spaceLeaving && !sessionControlBlocked && !runtimeSessionGate.reason,
      plan: screenShare => planVoiceSession(apiBaseUrl, roomId, participantId, proof,
        { canPublishAudio: true, canPublishVideo: screenShare }) });
    runtimeSessionGate.assertActive();
    if (spaceLeaving || sessionControlBlocked) throw createFaultError("NotAllowedError", "media_room_session_blocked");
    setupAudio(room);
    setupMediaTransportDiagnostics(room);
    const connectExecution = mediaLifecycle.start(room, "connect");
    try {
      await room.connect(voicePlan.livekitUrl, voicePlan.token);
      mediaLifecycle.finish(room, "connect", "succeeded", connectExecution);
    } catch (error) {
      mediaLifecycle.finish(room, "connect", "failed", connectExecution);
      mediaDiagnosticsTransports = [];
      debugState.media.webrtc = createUnavailableWebRtcDiagnostics("livekit_connect_failed");
      throw error;
    }
    runtimeSessionGate.assertActive();
    setupMediaTransportDiagnostics(room);
    const devicesExecution = mediaLifecycle.start(room, "devices");
    try {
      await applyPreferredAudioDevices(room);
      mediaLifecycle.finish(room, "devices", "succeeded", devicesExecution);
    } catch (error) {
      mediaLifecycle.finish(room, "devices", "failed", devicesExecution);
      throw error;
    }
  },
  cleanupFailed: cleanupFailedBaseMediaRoom,
  createInvalidatedError: () => createFaultError("NotAllowedError", "media_room_session_blocked")
});

async function cleanupFailedBaseMediaRoom(room: Room): Promise<void> {
  mediaLifecycle.invalidate(room, "failed");
  if (livekitRoom === room) {
    clearMediaRoomReference(room, "livekit_connect_failed");
  }
  mediaDiagnosticsTransports = [];
  debugState.media.webrtc = createUnavailableWebRtcDiagnostics("livekit_connect_failed");
  await room.disconnect();
}

async function ensureBaseMediaRoom(): Promise<Room> {
  if (sessionControlBlocked || spaceLeaving) {
    throw createFaultError("NotAllowedError", "media_room_session_blocked");
  }
  if (livekitRoom) {
    return livekitRoom;
  }
  const room = await mediaRoomConnection.ensure();
  const ownsRoom = mediaRoomConnection.owns(room);
  mediaRoomConnection.release(room);
  if (sessionControlBlocked || spaceLeaving) {
    mediaLifecycle.invalidate(room, "session-blocked");
    await room.disconnect();
    throw createFaultError("NotAllowedError", "media_room_session_blocked");
  }
  if (livekitRoom && livekitRoom !== room) {
    mediaLifecycle.invalidate(room, "discarded");
    await room.disconnect();
    return livekitRoom;
  }
  try {
    installMediaRoom(room);
  } catch (error) {
    if (ownsRoom && room.state === ConnectionState.Disconnected) {
      await cleanupFailedBaseMediaRoom(room).catch(() => undefined);
    }
    throw error;
  }
  return room;
}

function installMediaRoom(room: Room): void {
  if (room.state === ConnectionState.Disconnected) {
    throw createFaultError("ConnectionError", "livekit_disconnected");
  }
  const installExecution = mediaLifecycle.start(room, "install");
  livekitRoom = room;
  mediaRoomReady = true;
  mediaLifecycle.installed(room);
  mediaLifecycle.finish(room, "install", "succeeded", installExecution);
  setupMediaTransportDiagnostics(room);
  void refreshWebRtcDiagnostics().catch(() => undefined);
  const reconcileExecution = mediaLifecycle.start(room, "reconcile");
  try {
    syncRemoteBrowserLiveKitTracks();
    syncScreenShareLiveKitTracks();
    reconcileRemoteAudioTracksWithPresence();
    mediaLifecycle.finish(room, "reconcile", "succeeded", reconcileExecution);
  } catch (error) {
    mediaLifecycle.finish(room, "reconcile", "failed", reconcileExecution);
    throw error;
  }
  startShareButton.disabled = !canUseScreenShareControl();
}

function liveKitPermissionsAllowScreenShare(permission: Room["localParticipant"]["permissions"]): boolean {
  return permitsScreenShare(permission && { canPublish: permission.canPublish,
    canPublishSources: permission.canPublishSources.map(source => Track.sourceFromProto(source)) });
}

function roomPermitsScreenShare(room: Room): boolean {
  return liveKitPermissionsAllowScreenShare(room.localParticipant.permissions);
}

const mediaSourceUpgrade = createMediaSourceUpgrade<Room, Awaited<ReturnType<typeof planVoiceSession>>>({
  current: () => livekitRoom,
  ensureBase: ensureBaseMediaRoom,
  ownsBase: room => mediaRoomConnection.owns(room),
  connected: room => room.state === ConnectionState.Connected,
  permitsShare: roomPermitsScreenShare,
  assertActive: () => {
    runtimeSessionGate.assertActive();
    if (sessionControlBlocked || spaceLeaving) throw createFaultError("NotAllowedError", "media_room_session_blocked");
  },
  prepare: screenShare => planVoiceSession(apiBaseUrl, roomId, participantId, roomStateAccessToken,
    { canPublishAudio: true, canPublishVideo: screenShare }),
  create: () => { const room = new Room(); mediaLifecycle.created(room); return room; },
  retire: async (room, assertActive) => {
    await mediaAudioAction.settled();
    assertActive();
    if (livekitRoom !== room || sessionControlBlocked) throw createFaultError("NotAllowedError", "media_room_session_blocked");
    if (Array.from(screenShareRuntimeByObjectId.values()).some(entry => !entry.remote && entry.publishedTracks.length > 0)) {
      throw createFaultError("NotAllowedError", "media_upgrade_has_local_screen_share");
    }
    disconnectLocalAudioTrack();
    if (audioMockEnabled) stopMockAudioSource();
    await disconnectMediaRoom(room, "media_room_source_upgrade");
  },
  connect: async (room, plan) => {
    setupAudio(room);
    setupMediaTransportDiagnostics(room);
    const connectExecution = mediaLifecycle.start(room, "connect");
    try {
      await room.connect(plan.livekitUrl, plan.token);
      mediaLifecycle.finish(room, "connect", "succeeded", connectExecution);
    } catch (error) {
      mediaLifecycle.finish(room, "connect", "failed", connectExecution);
      throw error;
    }
    const devicesExecution = mediaLifecycle.start(room, "devices");
    try {
      await applyPreferredAudioDevices(room);
      mediaLifecycle.finish(room, "devices", "succeeded", devicesExecution);
    } catch (error) {
      mediaLifecycle.finish(room, "devices", "failed", devicesExecution);
      throw error;
    }
  },
  install: installMediaRoom,
  dispose: room => disconnectMediaRoom(room, "media_room_source_upgrade_failed"),
  restoreMicrophone: async room => {
    if (!audioSessionJoined || sessionControlBlocked || runtimeSessionGate.reason) return;
    const ticket = microphonePublicationOperation.epoch();
    try { await setLocalMicrophoneEnabled(room, microphoneWanted, ticket); }
    catch (error) {
      if (isCurrentAudioRoom(room) && ticket === microphonePublicationOperation.epoch()) {
        handleAudioActionError(error, "microphone_restore_failed");
      }
    }
  },
  transition: active => {
    mediaRoomTransitionInFlight = active;
    if (active) clearMediaRoomIdleDisconnect();
    else reconcileMediaRoomIdleDisconnect(livekitRoom, "media_room_source_upgrade_idle");
    syncAudioControls();
  },
  recoveryFailed: () => {
    const hadVoice = audioSessionJoined || audioConnectionLost;
    audioSessionJoined = false;
    microphoneEnabled = false;
    audioConnectionLost = hadVoice && !voicePlaybackDisabled && !spaceLeaving && !sessionControlBlocked;
    disconnectLocalAudioTrack();
    syncAudioControls();
    syncLocalAudioPresence();
  },
  invalidatedError: () => createFaultError("NotAllowedError", "media_room_session_blocked")
});

function ensureMediaRoom(screenShare = false): Promise<Room> { return mediaSourceUpgrade.ensure(screenShare); }

function applyBotPose(timeSeconds: number): void {
  if (botMode === "off") {
    return;
  }

  const elapsed = Math.max(0, timeSeconds - botStartedAtSeconds);
  const pose = localPoseController.getPose();
  let x = botInitialPosition.x;
  let z = botInitialPosition.z;
  let yaw = pose.yaw;
  let pitchAngle = presenceXrMockEnabled ? Math.sin(elapsed * botSpeed * 0.7) * 0.25 : pose.pitch;
  let avatarMove = { x: 0, z: 0 };
  let avatarTurnRate = 0;

  if (botMode === "line") {
    const phase = elapsed * botSpeed * 0.7;
    x = botInitialPosition.x;
    z = botInitialPosition.z + Math.sin(phase) * 2;
    yaw = Math.cos(phase) >= 0 ? 0 : Math.PI;
    avatarMove = { x: 0, z: Math.cos(phase) >= 0 ? 1 : -1 };
  } else if (botMode === "turn") {
    yaw = elapsed * botSpeed;
    avatarTurnRate = botSpeed;
  } else if (botMode === "square") {
    const sideLength = 2;
    const perimeter = sideLength * 4;
    const progress = (elapsed * botSpeed) % perimeter;
    const side = Math.floor(progress / sideLength);
    const t = (progress % sideLength) / sideLength;
    if (side === 0) {
      x = botInitialPosition.x - sideLength / 2 + t * sideLength;
      z = botInitialPosition.z - sideLength / 2;
      yaw = Math.PI / 2;
      avatarMove = { x: 1, z: 0 };
    } else if (side === 1) {
      x = botInitialPosition.x + sideLength / 2;
      z = botInitialPosition.z - sideLength / 2 + t * sideLength;
      yaw = 0;
      avatarMove = { x: 0, z: 1 };
    } else if (side === 2) {
      x = botInitialPosition.x + sideLength / 2 - t * sideLength;
      z = botInitialPosition.z + sideLength / 2;
      yaw = -Math.PI / 2;
      avatarMove = { x: -1, z: 0 };
    } else {
      x = botInitialPosition.x - sideLength / 2;
      z = botInitialPosition.z + sideLength / 2 - t * sideLength;
      yaw = Math.PI;
      avatarMove = { x: 0, z: -1 };
    }
  } else if (botMode === "orbit") {
    x = botInitialPosition.x + Math.sin(elapsed * botSpeed * 0.8) * 2;
    z = botInitialPosition.z + Math.cos(elapsed * botSpeed * 0.8) * 2;
    yaw = elapsed * botSpeed * 0.8 + Math.PI / 2;
    avatarMove = { x: Math.cos(elapsed * botSpeed * 0.8), z: -Math.sin(elapsed * botSpeed * 0.8) };
    avatarTurnRate = botSpeed * 0.8;
  }

  if (!presenceXrMockEnabled) {
    pitchAngle = pose.pitch;
  }
  localPoseController.setPose({
    position: { x, y: pose.position.y, z },
    yaw,
    pitch: pitchAngle
  }, "desktop_move");
  currentBotMove = avatarMove;
  lastAvatarMove = avatarMove;
  lastAvatarTurnRate = avatarTurnRate;
  updateLocalPositionDebug();
}

function getCameraWorldYaw(): number {
  const cameraWorldQuaternion = new THREE.Quaternion();
  const cameraWorldEuler = new THREE.Euler(0, 0, 0, "YXZ");
  camera.getWorldQuaternion(cameraWorldQuaternion);
  cameraWorldEuler.setFromQuaternion(cameraWorldQuaternion, "YXZ");
  return cameraWorldEuler.y;
}

function getCameraWorldPitch(): number {
  const cameraWorldQuaternion = new THREE.Quaternion();
  const cameraWorldEuler = new THREE.Euler(0, 0, 0, "YXZ");
  camera.getWorldQuaternion(cameraWorldQuaternion);
  cameraWorldEuler.setFromQuaternion(cameraWorldQuaternion, "YXZ");
  return cameraWorldEuler.x;
}

function getLocalAvatarHandTargets(frameContext: RuntimeFrameContext): { leftHand: { x: number; y: number; z: number } | null; rightHand: { x: number; y: number; z: number } | null } {
  const pose = localPoseController.getPose();
  const handFrame = getFrameLocalAvatarHandFrame(frameContext);
  if (avatarVrMockEnabled && !renderer.xr.isPresenting) {
    if (handFrame) {
      const headWorldPosition = camera.getWorldPosition(new THREE.Vector3());
      debugState.xrAvatarDebug = {
        profile: "synthetic",
        playerRoot: {
          x: pose.position.x,
          y: pose.position.y,
          z: pose.position.z,
          yaw: pose.yaw
        },
        headWorld: {
          x: headWorldPosition.x,
          y: headWorldPosition.y,
          z: headWorldPosition.z
        },
        leftGrip: null,
        rightGrip: handFrame.debug.rightGrip,
        leftController: null,
        rightController: handFrame.debug.rightController,
        leftResolved: null,
        rightResolved: handFrame.debug.rightResolved,
        rightHandWorld: handFrame.worldHands.rightHand,
        rightControllerWorld: handFrame.controllerWorldHands.rightHand
      };
      return handFrame.worldHands;
    }
    const headWorldPosition = camera.getWorldPosition(new THREE.Vector3());
    debugState.xrAvatarDebug = {
      profile: "none",
      playerRoot: {
        x: pose.position.x,
        y: pose.position.y,
        z: pose.position.z,
        yaw: pose.yaw
      },
      headWorld: {
        x: headWorldPosition.x,
        y: headWorldPosition.y,
        z: headWorldPosition.z
      },
      leftGrip: null,
      rightGrip: null,
      leftController: null,
      rightController: null,
      leftResolved: null,
      rightResolved: null,
      rightHandWorld: null,
      rightControllerWorld: null
    };
    return { leftHand: null, rightHand: null };
  }
  if (!renderer.xr.isPresenting) {
    debugState.xrAvatarDebug = null;
    return { leftHand: null, rightHand: null };
  }
  if (!handFrame) {
    debugState.xrAvatarDebug = null;
    return { leftHand: null, rightHand: null };
  }
  const headWorldPosition = camera.getWorldPosition(new THREE.Vector3());
  debugState.xrAvatarDebug = {
    profile: lastAvatarXrInputProfile,
    playerRoot: {
      x: pose.position.x,
      y: pose.position.y,
      z: pose.position.z,
      yaw: pose.yaw
    },
    headWorld: {
      x: headWorldPosition.x,
      y: headWorldPosition.y,
      z: headWorldPosition.z
    },
    leftGrip: handFrame.debug.leftGrip,
    rightGrip: handFrame.debug.rightGrip,
    leftController: handFrame.debug.leftController,
    rightController: handFrame.debug.rightController,
    leftResolved: handFrame.debug.leftResolved,
    rightResolved: handFrame.debug.rightResolved,
    rightHandWorld: handFrame.worldHands.rightHand,
    rightControllerWorld: handFrame.controllerWorldHands.rightHand
  };
  return handFrame.worldHands;
}

function updateLocalAvatar(delta: number, frameContext: RuntimeFrameContext): void {
  const xrPresenting = renderer.xr.isPresenting || avatarVrMockEnabled;
  if (localBodyMesh) {
    localBodyMesh.visible = !runtimeFlags.avatarsEnabled && !xrPresenting;
  }
  if (localHeadMesh) {
    localHeadMesh.visible = !runtimeFlags.avatarsEnabled && debugEnabled && !xrPresenting;
  }
  if (!localAvatarController) {
    return;
  }

  const trackedHead = renderer.xr.isPresenting ? resolveXrViewerPose(pitch, frameContext.xr?.viewerTransform) : null;
  const headWorldPosition = trackedHead?.position ?? camera.getWorldPosition(new THREE.Vector3());
  const handTargets = getLocalAvatarHandTargets(frameContext);
  const grip = getFrameLocalAvatarHandFrame(frameContext)?.worldGripOrientations;
  const lipsyncState = {
    mouthAmount: localAvatarController.diagnostics.mouthAmount,
    speakingActive: localAvatarController.diagnostics.speakingActive,
    lipsyncSourceState: (localAvatarController.diagnostics.lipsyncSourceState ?? "idle") as AvatarLipsyncSourceState
  };
  const xrInputProfile = renderer.xr.isPresenting
    ? lastAvatarXrInputProfile
    : avatarVrMockEnabled
      ? "none"
      : null;
  const inputMode = xrPresenting
    ? "vr-controller"
    : resolveJoinMode(navigator.userAgent);
  const viewProfile = resolveAvatarViewProfile({
    inputMode,
    xrPresenting
  });
  const pose = localPoseController.getPose();
  const useTrackedHead = renderer.xr.isPresenting;
  const avatarRootX = useTrackedHead ? headWorldPosition.x : pose.position.x;
  const avatarRootY = useTrackedHead
    ? headWorldPosition.y - viewProfile.poseProfile.headHeight
    : pose.position.y;
  const avatarRootZ = useTrackedHead ? headWorldPosition.z : pose.position.z;
  const avatarHeadWorldPosition = useTrackedHead
    ? headWorldPosition
    : resolveNonXrHeadWorldPosition(pose, viewProfile.poseProfile.headHeight);
  const headRotation = trackedHead && new THREE.Euler().setFromQuaternion(trackedHead.orientation, "YXZ");
  const headYaw = useTrackedHead ? headRotation?.y ?? getCameraWorldYaw() : pose.yaw;
  const headPitch = useTrackedHead ? headRotation?.x ?? getCameraWorldPitch() : pose.pitch;

  localAvatarController.update({
    deltaSeconds: delta,
    inputMode,
    xrPresenting,
    xrInputProfile,
    rootPosition: {
      x: avatarRootX,
      y: avatarRootY,
      z: avatarRootZ
    },
    yaw: pose.yaw,
    headPosition: {
      x: avatarHeadWorldPosition.x,
      y: avatarHeadWorldPosition.y,
      z: avatarHeadWorldPosition.z
    },
    headYaw,
    headPitch,
    leftHand: handTargets.leftHand,
    rightHand: handTargets.rightHand,
    leftGrip: grip?.left,
    rightGrip: grip?.right,
    moveX: lastAvatarMove.x,
    moveZ: lastAvatarMove.z,
    turnRate: lastAvatarTurnRate,
    mouthAmount: lipsyncState.mouthAmount,
    speakingActive: lipsyncState.speakingActive,
    lipsyncSourceState: lipsyncState.lipsyncSourceState
  });
  debugState.avatarDebug = localAvatarController.diagnostics;
  debugState.avatarSnapshot = localAvatarController.snapshot;
  debugState.avatarTransportPreview = avatarOutboundPublisher.build({
    participantId,
    snapshot: localAvatarController.snapshot,
    muted: !microphoneEnabled,
    audioActive: microphoneEnabled,
    seated: getCurrentSeatId() !== null,
    seatId: getCurrentSeatId() ?? undefined
  });
  debugState.avatarPoseTransport.targetHz = Math.round(1 / getAvatarPoseSendIntervalSeconds(localAvatarController.snapshot));
}

function getAvatarPoseSendIntervalSeconds(snapshot: LocalAvatarSnapshotV1 | null): number {
  if (!snapshot) {
    return 0.1;
  }
  const averageFrameBudgetMs = recentFrameBudgetMs.length === 0
    ? 16
    : recentFrameBudgetMs.reduce((sum, value) => sum + value, 0) / recentFrameBudgetMs.length;
  debugState.avatarPoseTransport.frameBudgetMs = Math.round(averageFrameBudgetMs * 10) / 10;
  if (snapshot.inputMode === "vr-controller" || snapshot.inputMode === "vr-hand") {
    if (averageFrameBudgetMs > 28) {
      return 1 / 20;
    }
    if (averageFrameBudgetMs > 20) {
      return 1 / 24;
    }
    return 1 / 30;
  }
  if (snapshot.inputMode === "desktop" && snapshot.locomotionState !== "idle") {
    if (averageFrameBudgetMs > 35) {
      return 1 / 20;
    }
    return 1 / 24;
  }
  if (averageFrameBudgetMs > 35) {
    return 1 / 8;
  }
  return 1 / 10;
}

function syncAvatarPoseRealtime(nowMs: number): void {
  if (!roomStateClient || !roomStateConnected || !runtimeFlags.avatarsEnabled || !runtimeFlags.avatarPoseBinaryEnabled || !debugState.avatarTransportPreview) {
    return;
  }
  const intervalSeconds = getAvatarPoseSendIntervalSeconds(debugState.avatarSnapshot);
  if (nowMs - lastAvatarPoseSentAtMs < intervalSeconds * 1000) {
    return;
  }
  sendAvatarPoseFrame(roomStateClient, participantId, debugState.avatarTransportPreview.poseFrame);
  lastAvatarPoseSentAtMs = nowMs;
  avatarPoseSendTimestamps.push(nowMs);
  while (avatarPoseSendTimestamps.length > 0 && nowMs - avatarPoseSendTimestamps[0]! > 1000) {
    avatarPoseSendTimestamps.shift();
  }
  debugState.avatarPoseTransport.sendsInLastSecond = avatarPoseSendTimestamps.length;
  debugState.avatarPoseTransport.effectiveHz = avatarPoseSendTimestamps.length;
  debugState.avatarPoseTransport.lastPoseSentAtMs = nowMs;
  debugState.avatarPoseTransport.lastPoseSeq = debugState.avatarTransportPreview.poseFrame.seq;
}

function resetAvatarPoseTransportStats(): void {
  lastAvatarPoseSentAtMs = 0;
  avatarPoseSendTimestamps.length = 0;
  debugState.avatarPoseTransport.targetHz = 0;
  debugState.avatarPoseTransport.effectiveHz = 0;
  debugState.avatarPoseTransport.sendsInLastSecond = 0;
  debugState.avatarPoseTransport.lastPoseSentAtMs = 0;
  debugState.avatarPoseTransport.lastPoseSeq = 0;
  debugState.avatarPoseTransport.frameBudgetMs = 0;
  debugState.avatarPoseTransport.adaptivePlaybackDelayMs = 100;
}

function selectLocalAvatarPreset(avatarId: string): void {
  if (!localAvatarController?.selectAvatar(avatarId)) return;
  debugState.avatarTransportPreview = null;
  resetAvatarPoseTransportStats();
  void reportDiagnostics("local_avatar_preset_changed");
}

async function bootLocalAvatarPresetSession(input: {
  catalogUrl: string;
  preferredAvatarId?: string;
}): Promise<void> {
  disposeLocalAvatarSession();
  const boot = new AbortController();
  localAvatarBoot = boot;
  const localAvatarSession = await startLocalAvatarSession({
    catalogUrl: input.catalogUrl,
    renderer,
    scene,
    storage: window.localStorage,
    preferredAvatarId: input.preferredAvatarId,
    signal: boot.signal
  });
  if (boot.signal.aborted) {
    localAvatarSession.controller?.dispose();
    localAvatarSession.assets?.models.dispose();
    return;
  }
  localAvatarBoot = null;
  localAvatarController = localAvatarSession.controller;
  avatarRoomAssets = localAvatarSession.assets;
  remoteAvatarRuntime.setAssets(avatarRoomAssets);
  debugState.avatarDebug = localAvatarSession.diagnostics;
  debugState.avatarSnapshot = localAvatarSession.controller?.snapshot ?? null;
  debugState.avatarTransportPreview = null;
  resetAvatarPoseTransportStats();
  avatarPicker.setOptions(localAvatarSession.presetOptions);
  await reportDiagnostics(localAvatarSession.note);
}

function disposeLocalAvatarSession(): void {
  localAvatarBoot?.abort();
  localAvatarBoot = null;
  localAvatarController?.dispose();
  localAvatarController = null;
  avatarPicker.setOptions([]);
  remoteAvatarRuntime.setAssets(null);
  avatarRoomAssets?.models.dispose();
  avatarRoomAssets = null;
}

function sampleRuntimeFrameContext(deltaSeconds: number, nowMs: number): RuntimeFrameContext {
  if (renderer.xr.isPresenting || (avatarVrMockEnabled && syntheticXrState)) {
    const selectEventPending = xrSelectEventPending;
    xrSelectEventPending = false;
    if (syntheticXrState) {
      const triggerPressed = syntheticXrState.triggerPressed;
      const confirmInteraction = resolveXrConfirmInteractionIntent({
        triggerPressed,
        triggerPressedLastFrame: xrSelectPressedLastFrame,
        selectEventPending
      });
      const resolved = resolveXrInputIntents({
        axes: syntheticXrState.axes,
        triggerPressed: confirmInteraction,
        rayVisibleLatched: xrRayVisibleLatched
      });
      return {
        deltaSeconds,
        nowMs,
        source: "xr",
        intents: {
          ...resolved.intents,
          aimRay: resolved.intents.aimRay || syntheticXrState.rayVisible
        },
        xr: {
          frame: undefined,
          session: undefined,
          referenceSpace: null,
          inputSources: [],
          profile: "synthetic-right",
          sanitizedAxes: resolved.sanitizedAxes,
          rawAxes: syntheticXrState.axes,
          triggerPressed,
          gripPressed: { left: false, right: syntheticXrState.gripPressed },
          menuPressed: syntheticXrState.menuPressed,
          rayVisibleLatched: resolved.rayVisibleLatched || syntheticXrState.rayVisible
        }
      };
    }

    const xrFrame = renderer.xr.getFrame();
    const session = xrFrame?.session;
    const referenceSpace = renderer.xr.getReferenceSpace();
    const inputSources = Array.from(session?.inputSources ?? []);
    const xrInput = resolveAvatarXrInput(inputSources);
    const rightIndex = inputSources.findIndex((source) => source.handedness === "right");
    const triggerPressed = rightIndex >= 0
      ? Boolean(inputSources[rightIndex]?.gamepad?.buttons?.[0]?.pressed)
      : false;
    const confirmInteraction = resolveXrConfirmInteractionIntent({
      triggerPressed,
      triggerPressedLastFrame: xrSelectPressedLastFrame,
      selectEventPending
    });
    const resolved = resolveXrInputIntents({
      axes: xrInput.axes,
      triggerPressed: confirmInteraction,
      rayVisibleLatched: xrRayVisibleLatched
    });
    return {
      deltaSeconds,
      nowMs,
      source: "xr",
      intents: resolved.intents,
      xr: {
        frame: xrFrame,
        session,
        referenceSpace,
        viewerTransform: xrFrame && referenceSpace ? xrFrame.getViewerPose(referenceSpace)?.transform ?? null : null,
        inputSources,
        profile: xrInput.profile,
        sanitizedAxes: resolved.sanitizedAxes,
        rawAxes: xrInput.axes,
        triggerPressed,
        gripPressed: sampleXrGripPressed(inputSources),
        // B or Y (xr-standard button 5) on either controller.
        menuPressed: inputSources.some((source) => Boolean(source.gamepad?.buttons?.[5]?.pressed)),
        rayVisibleLatched: resolved.rayVisibleLatched
      }
    };
  }

  xrSelectEventPending = false;
  const intents = resolveDesktopTouchInputIntents({
    keys: keyState,
    touchActive: mobileTouchActive,
    touchVector: mobileTouchVector
  });
  return {
    deltaSeconds,
    nowMs,
    source: intents.source,
    intents
  };
}

function createFrameLocomotionHandlers(frameContext: RuntimeFrameContext): FrameLocomotionPipelineHandlers {
  let seatYaw: number | undefined;
  let calibrated = false;
  return {
    getYaw: () => localPoseController.getYaw(),
    getPose: () => localPoseController.getPose(),
    getCurrentSeatId,
    getSeatRootPosition: (seatId) => {
      const seatAnchor = sceneSeatAnchorMap.get(seatId);
      if (!seatAnchor) return null;
      const view = seatView.resolve(seatAnchor, renderer.xr.isPresenting, () => frameContext.xr?.viewerTransform ?? undefined);
      seatYaw = view.yaw;
      calibrated = view.calibrated;
      return view.position;
    },
    getSeatYaw: () => seatYaw,
    getLastAppliedSeatLockId: () => calibrated ? null : lastAppliedSeatLockId,
    getCameraForward: () => {
      const viewForward = camera.getWorldDirection(new THREE.Vector3());
      return { x: viewForward.x, z: viewForward.z };
    },
    getDesktopFastMove: () => Boolean(keyState.ShiftLeft),
    getBotMove: () => botMode !== "off" ? currentBotMove : null,
    executeCommands: (commands) => executeFrameRuntimeCommandList(frameContext, commands)
  };
}

function updateMovement(delta: number, frameContext: RuntimeFrameContext): void {
  if (!getCurrentSeatId()) {
    seatView.reset();
    if (pendingStandingExit) setPlayerPositionForFloorTeleport(pendingStandingExit);
  }
  pendingStandingExit = undefined;
  executeFrameLocomotionPipeline({
    frameContext,
    deltaSeconds: delta,
    floorY: sceneTeleportFloorY,
    turnCooldownSeconds: xrTurnCooldown,
    turnArmed: xrTurnArmed
  }, createFrameLocomotionHandlers(frameContext));
}

async function syncPresence(mode: PresenceState["mode"], audioActive: boolean): Promise<void> {
  if (spaceLeaving) return;
  const pose = localPoseController.getPose();
  const useTrackedHead = renderer.xr.isPresenting && !presenceXrMockEnabled;
  const worldPosition = useTrackedHead ? camera.getWorldPosition(new THREE.Vector3()) : resolveNonXrHeadWorldPosition(pose);
  const effectiveMode = presenceXrMockEnabled ? "vr" : mode;
  const headYaw = useTrackedHead ? getCameraWorldYaw() : pose.yaw;
  const headPitch = useTrackedHead ? getCameraWorldPitch() : pose.pitch;
  const bodyXZ = useTrackedHead
    ? deriveBodyTransform(
      { x: pose.position.x, z: pose.position.z },
      { x: worldPosition.x, z: worldPosition.z }
    )
    : { x: pose.position.x, z: pose.position.z };
  presenceSeq += 1;
  const clientTimeMs = Date.now();

  const presencePayload: PresenceState = {
    participantId,
    displayName,
    role: debugState.access.role,
    permissions: debugState.access.permissions,
    mode: effectiveMode,
    rootTransform: {
      x: pose.position.x,
      y: pose.position.y,
      z: pose.position.z,
      yaw: pose.yaw
    },
    bodyTransform: {
      x: bodyXZ.x,
      y: 0.92,
      z: bodyXZ.z,
      yaw: pose.yaw
    },
    headTransform: {
      x: worldPosition.x,
      y: worldPosition.y,
      z: worldPosition.z,
      yaw: headYaw,
      pitch: headPitch
    },
    audioJoined: audioSessionJoined,
    muted: !microphoneEnabled,
    speaking: Boolean(microphoneEnabled && audioActive && (localAvatarController?.diagnostics.speakingActive || localMicLevel >= 0.04)),
    activeMedia: {
      audio: audioActive,
      screenShare: hasLocalScreenSharePublishing()
    },
    seq: presenceSeq,
    clientTimeMs,
    updatedAt: new Date(clientTimeMs).toISOString()
  };

  let sentRealtimePresence = false;
  if (roomStateClient && roomStateConnected) {
    sendParticipantUpdate(roomStateClient, presencePayload);
    if (runtimeFlags.avatarsEnabled && debugState.avatarTransportPreview) {
      sendAvatarReliableState(roomStateClient, debugState.avatarTransportPreview.reliableState);
    }
    sentRealtimePresence = true;
  }

  const nowMs = Date.now();
  let sentFallbackPresence = false;
  if (!apiPresenceSyncInFlight && nowMs - lastApiPresenceSyncAtMs >= API_PRESENCE_SYNC_INTERVAL_MS) {
    apiPresenceSyncInFlight = true;
    lastApiPresenceSyncAtMs = nowMs;
    try {
      await upsertPresence(apiBaseUrl, roomId, presencePayload, roomStateAccessToken);
      sentFallbackPresence = true;
    } catch (error) {
      console.error(error);
      if (!sentRealtimePresence) {
        const issue = classifyRoomStateError(error);
        applyIssue(issue, {
          degradedMode: "api_fallback",
          roomStateMode: "api_fallback",
          lastRecoveryAction: "presence_sync_failed",
          roomStateLabel: "Room-state: fallback API"
        });
        void reportDiagnostics("presence_sync_issue");
      }
    } finally {
      apiPresenceSyncInFlight = false;
    }
  }

  if (sentRealtimePresence || sentFallbackPresence) {
    debugState.lastPresenceSyncAt = Date.now();
  }
}

async function refreshPresence(): Promise<void> {
  const nowMs = Date.now();
  if (apiPresenceRefreshInFlight || nowMs - lastApiPresenceRefreshAtMs < API_PRESENCE_REFRESH_INTERVAL_MS) {
    return;
  }
  apiPresenceRefreshInFlight = true;
  lastApiPresenceRefreshAtMs = nowMs;
  const apiFallbackRequired = !roomStateConnected;
  const observeFallback = beginFallbackPresence();
  try {
    latestFallbackParticipants = await listPresence(apiBaseUrl, roomId, roomStateAccessToken);
    observeFallback(latestFallbackParticipants);
    if (apiFallbackRequired) {
      latestRealtimeParticipants = [];
    }
    applyMergedPresenceParticipants();
  } catch (error) {
    if (apiFallbackRequired) {
      throw error;
    }
    console.warn("api_presence_refresh_failed", error);
  } finally {
    apiPresenceRefreshInFlight = false;
  }
}

function setupAudio(room: Room): void {
  const sessionActive = () => !spaceLeaving && !sessionControlBlocked && !roomPageSuspended && !runtimeSessionGate.reason;
  const invalidateScreenAttempt = (includeCapture: boolean) => {
    const phase = meetingTools?.snapshot().phase;
    if (!shareMockEnabled && ((includeCapture && phase === "capturing") || phase === "preparing" || phase === "stopping" || phase === "starting")) {
      meetingTools?.invalidateScreen();
    }
  };
  const connectionLost = () => {
    if (sessionActive() && mediaSourceUpgrade.ownsRoom(room)) invalidateScreenAttempt(false);
  };
  room.on(RoomEvent.Disconnected, () => {
    connectionLost();
    mediaLifecycle.invalidate(room, "disconnected");
    clearMediaRoomReference(room, "livekit_disconnected");
  });
  const reconnecting = (republish: boolean) => {
    connectionLost();
    if (!isCurrentAudioRoom(room)) return;
    audioReconnecting = true;
    // A signal resume can retain its publication. A full reconnect must prove it again.
    microphoneAwaitingPublication = republish;
    refreshLocalMicrophone(room);
  };
  room.on(RoomEvent.SignalReconnecting, () => reconnecting(false));
  room.on(RoomEvent.Reconnecting, () => reconnecting(true));
  room.on(RoomEvent.Reconnected, () => {
    if (!isCurrentAudioRoom(room)) return;
    audioReconnecting = false;
    refreshLocalMicrophone(room);
  });
  room.on(RoomEvent.LocalTrackPublished, publication => {
    if (!isMicrophonePublication(publication)) return;
    if (isCurrentAudioRoom(room) && audioSessionJoined) {
      if (microphonePublication(room) !== publication) return;
      microphoneAwaitingPublication = false;
      refreshLocalMicrophone(room);
    } else {
      publication.track?.stop();
    }
  });
  room.on(RoomEvent.LocalTrackUnpublished, publication => {
    if (isCurrentAudioRoom(room) && isMicrophonePublication(publication)) refreshLocalMicrophone(room);
  });
  room.on(RoomEvent.ParticipantPermissionsChanged, (previous, participant) => {
    if (!sessionActive() || participant !== room.localParticipant
      || !mediaSourceUpgrade.noteShareDowngrade(room, liveKitPermissionsAllowScreenShare(previous))) return;
    invalidateScreenAttempt(true);
    if (livekitRoom !== room) return;
    for (const entry of screenShareRuntimeByObjectId.values()) {
      if (entry.remote || entry.stopping || entry.publishedTracks.length === 0) continue;
      entry.stopping = true;
      void unpublishScreenShareEntry(entry).catch(() => undefined);
      lastScreenShareStoppedAtMs = Date.now();
      debugState.screenShareState = "stopped";
      detachMediaRoomScreenShareEntry(entry);
    }
  });
  room.on(RoomEvent.ActiveDeviceChanged, kind => {
    if (kind === "audioinput" && isCurrentAudioRoom(room)) refreshLocalMicrophone(room);
  });

  room.on(RoomEvent.TrackSubscribed, (track, publication, participant) => {
    if (!shouldHandleMediaRoomEvent(livekitRoom, room)) {
      if (track.kind === Track.Kind.Video) mediaLifecycle.verdict(room, "subscription", false, "room-not-current");
      return;
    }
    if (track.kind === Track.Kind.Video) {
      mediaLifecycle.verdict(room, "subscription", true, "current-room");
      const remoteBrowser = resolveRemoteBrowserObjectForTrack(participant?.identity, publication, track, "video");
      if (remoteBrowser) {
        attachRemoteBrowserVideoTrack(track, remoteBrowser, publication);
        return;
      }
      const screenShare = resolveScreenShareObjectForTrack(participant?.identity, publication, track, "video");
      if (!screenShare) {
        return;
      }
      const trackSid = getPublicationTrackSid(publication, track, `${participant?.identity ?? "remote"}:screen-share-video`);
      attachVideoTrack(track, {
        remote: true,
        objectId: screenShare.objectId,
        surfaceId: screenShare.surfaceId,
        ownerParticipantId: screenShare.ownerParticipantId,
        mediaTrackSid: screenShare.state.mediaTrackSid ?? trackSid
      });
      return;
    }
    if (track.kind !== Track.Kind.Audio) return;
    const remoteBrowser = resolveRemoteBrowserObjectForTrack(participant?.identity, publication, track, "audio");
    if (remoteBrowser) {
      connectMediaSurfaceAudioTrack(track, remoteBrowser.surfaceId);
      debugState.remoteBrowser.mediaHasAudio = true;
      debugState.audioState = "remote-track";
      return;
    }
    if (isScreenShareAudioSource((publication as { source?: unknown }).source)) {
      const screenShare = resolveScreenShareObjectForTrack(participant?.identity, publication, track, "audio");
      if (screenShare) {
        connectMediaSurfaceAudioTrack(track, screenShare.surfaceId);
      }
      return;
    }
    reconcileRemoteAudioTracksWithPresence();
    debugState.audioState = "remote-track";
  });

  room.on(RoomEvent.TrackUnsubscribed, (track, publication, participant) => {
    if (!shouldHandleMediaRoomEvent(livekitRoom, room)) {
      return;
    }
    if (track.kind === Track.Kind.Video) {
      if (resolveRemoteBrowserObjectForTrack(participant?.identity, publication, track, "video") || remoteBrowserVideoEntryForTrack(track)) {
        detachRemoteBrowserVideoTrack(track);
        return;
      }
      detachVideoTrack(track);
      return;
    }
    if (track.kind !== Track.Kind.Audio) return;
    if (resolveRemoteBrowserObjectForTrack(participant?.identity, publication, track, "audio")) {
      disconnectMediaSurfaceAudioTrackByTrack(track);
      debugState.remoteBrowser.mediaHasAudio = false;
      track.detach().forEach((element) => element.remove());
      return;
    }
    if (isScreenShareAudioSource((publication as { source?: unknown }).source)) {
      disconnectMediaSurfaceAudioTrackByTrack(track);
      track.detach().forEach((element) => element.remove());
      return;
    }
    // LiveKit emits unsubscribe before clearing publication.track.
    reconcileRemoteAudioTracksWithPresence(track);
    track.detach().forEach((element) => element.remove());
  });

  room.on(RoomEvent.TrackMuted, (publication, participant) => {
    if (!shouldHandleMediaRoomEvent(livekitRoom, room)) {
      return;
    }
    if (!isMicrophonePublication(publication)) {
      return;
    }
    if (participant === room.localParticipant) {
      refreshLocalMicrophone(room);
      return;
    }
    syncRemoteAudioDiagnostics();
  });

  room.on(RoomEvent.TrackUnmuted, (publication, participant) => {
    if (!shouldHandleMediaRoomEvent(livekitRoom, room)) {
      return;
    }
    if (!isMicrophonePublication(publication)) {
      return;
    }
    if (participant === room.localParticipant) {
      refreshLocalMicrophone(room);
      return;
    }
    syncRemoteAudioDiagnostics();
  });
}

async function startWhiteboardOnSurface(surfaceId: string): Promise<void> {
  if (!debugState.access.canCreateWhiteboard) {
    debugState.access.lastDeniedPermission = "surface.create-object";
    throw createFaultError("NotAllowedError", "whiteboard_forbidden");
  }
  if (!roomStateConnected || activeMediaObjectForSurface(surfaceId) || !surfaceAllowsObject(surfaceId, WHITEBOARD_OBJECT_TYPE)) throw createFaultError("NotAllowedError", "whiteboard_control_unavailable");
  const result = await mediaSurfaceCommands.createWhiteboardObjectOnSurface(surfaceId);
  if (!result.accepted) {
    debugState.mediaObjects.blockedReason = result.blockedReason ?? null;
    throw new Error(`whiteboard_create_rejected:${result.blockedReason ?? "unknown"}`);
  }
  debugState.whiteboard.errorCode = null;
  setStatus("Whiteboard started. Select Draw to sketch.");
  syncWhiteboardControls();
}

async function clearWhiteboard(): Promise<void> {
  const object = activeWhiteboardObjectForSurface(selectedMediaSurfaceId);
  if (!object) {
    return;
  }
  if (!hasRoomPermission(debugState.access.permissions, "whiteboard.clear")) {
    debugState.access.lastDeniedPermission = "whiteboard.clear";
    throw createFaultError("NotAllowedError", "whiteboard_clear_forbidden");
  }
  const runtime = getWhiteboardRuntime(object.surfaceId);
  const result = await mediaSurfaceCommands.patchWhiteboardObject(object.objectId, object.surfaceId, object.revision, runtime.createClearPatch());
  if (!result.accepted) {
    debugState.mediaObjects.blockedReason = result.blockedReason ?? null;
    throw new Error(`whiteboard_clear_rejected:${result.blockedReason ?? "unknown"}`);
  }
  runtime.clearPreview();
  runtime.clearError();
  setStatus("Whiteboard cleared");
}

async function stopWhiteboard(): Promise<void> {
  const object = activeWhiteboardObjectForSurface(selectedMediaSurfaceId);
  if (!object) {
    return;
  }
  if (!hasRoomPermission(debugState.access.permissions, "surface.stop-object")) {
    debugState.access.lastDeniedPermission = "surface.stop-object";
    throw createFaultError("NotAllowedError", "whiteboard_stop_forbidden");
  }
  const result = await stopAddressedObject(surfaceObjectAddress(object), "whiteboard-stop");
  if (!result.accepted) {
    debugState.mediaObjects.blockedReason = result.blockedReason ?? null;
    throw new Error(`whiteboard_stop_rejected:${result.blockedReason ?? "unknown"}`);
  }
  whiteboardDrawToolActive = false;
  whiteboardPointerActive = false;
  xrWhiteboardPointerActive = false;
  lastXrWhiteboardHit = null;
  cancelWhiteboardPreview();
  getWhiteboardRuntime(object.surfaceId).clearError();
  syncWhiteboardPencilVisuals(lastRuntimeFrameContext, false);
  setStatus("Whiteboard stopped");
  syncWhiteboardControls();
}

async function startMarkdownBoardOnSurface(surfaceId: string): Promise<void> {
  if (!debugState.access.canCreateMarkdownBoard) {
    debugState.access.lastDeniedPermission = "surface.create-object";
    throw createFaultError("NotAllowedError", "markdown_board_forbidden");
  }
  if (!roomStateConnected || activeMediaObjectForSurface(surfaceId) || !surfaceAllowsObject(surfaceId, MARKDOWN_BOARD_OBJECT_TYPE)) {
    throw createFaultError("NotAllowedError", "markdown_board_control_unavailable");
  }
  const result = await mediaSurfaceCommands.createMarkdownBoardObjectOnSurface(surfaceId);
  if (!result.accepted) {
    debugState.mediaObjects.blockedReason = result.blockedReason ?? null;
    throw new Error(`markdown_board_create_rejected:${result.blockedReason ?? "unknown"}`);
  }
  debugState.markdownBoard.errorCode = null;
  setStatus("Sticky board started. Add Markdown notes from the control panel.");
  syncMarkdownBoardControls();
}

async function patchMarkdownBoard(patchFactory: (object: MediaObjectInstance<MarkdownBoardState>) => MarkdownBoardPatch, status: string): Promise<void> {
  const object = currentMarkdownBoardObject();
  if (!object) {
    return;
  }
  if (!hasRoomPermission(debugState.access.permissions, "markdown-board.edit")) {
    debugState.access.lastDeniedPermission = "markdown-board.edit";
    throw createFaultError("NotAllowedError", "markdown_board_edit_forbidden");
  }
  const runtime = getMarkdownBoardRuntime(object.surfaceId);
  const result = await mediaSurfaceCommands.patchMarkdownBoardObject(object.objectId, object.surfaceId, object.revision, patchFactory(object));
  if (!result.accepted) {
    debugState.mediaObjects.blockedReason = result.blockedReason ?? null;
    throw new Error(`markdown_board_patch_rejected:${result.blockedReason ?? "unknown"}`);
  }
  runtime.clearError();
  setStatus(status);
  syncMarkdownBoardControls();
}

function stickyNoteTextValue(): string {
  return markdownBoardNoteText.value.trim() || "# Note\n- Write Markdown here";
}

async function addStickyNote(): Promise<void> {
  await patchMarkdownBoard((object) => getMarkdownBoardRuntime(object.surfaceId).createNotePatch({
    text: stickyNoteTextValue(),
    x: 0.08 + Math.min(0.48, object.state.notes.length * 0.06),
    y: 0.16 + Math.min(0.34, object.state.notes.length * 0.04)
  }), "Sticky note added");
}

async function updateLatestStickyNote(): Promise<void> {
  await patchMarkdownBoard((object) => {
    const noteId = latestStickyNoteId(object);
    if (!noteId) {
      throw new Error("markdown_board_note_missing");
    }
    return getMarkdownBoardRuntime(object.surfaceId).createUpdateNotePatch(noteId, stickyNoteTextValue());
  }, "Sticky note updated");
}

async function moveLatestStickyNote(): Promise<void> {
  await patchMarkdownBoard((object) => {
    const note = object.state.notes[object.state.notes.length - 1];
    if (!note) {
      throw new Error("markdown_board_note_missing");
    }
    return getMarkdownBoardRuntime(object.surfaceId).createMoveNotePatch(note.noteId, Math.min(0.72, note.x + 0.12), Math.min(0.72, note.y + 0.1));
  }, "Sticky note moved");
}

async function deleteLatestStickyNote(): Promise<void> {
  await patchMarkdownBoard((object) => {
    const noteId = latestStickyNoteId(object);
    if (!noteId) {
      throw new Error("markdown_board_note_missing");
    }
    return getMarkdownBoardRuntime(object.surfaceId).createDeleteNotePatch(noteId);
  }, "Sticky note deleted");
}

async function stopMarkdownBoard(): Promise<void> {
  const object = activeMarkdownBoardObjectForSurface(selectedMediaSurfaceId);
  if (!object) {
    return;
  }
  if (!hasRoomPermission(debugState.access.permissions, "surface.stop-object")) {
    debugState.access.lastDeniedPermission = "surface.stop-object";
    throw createFaultError("NotAllowedError", "markdown_board_stop_forbidden");
  }
  const result = await stopAddressedObject(surfaceObjectAddress(object), "markdown-board-stop");
  if (!result.accepted) {
    debugState.mediaObjects.blockedReason = result.blockedReason ?? null;
    throw new Error(`markdown_board_stop_rejected:${result.blockedReason ?? "unknown"}`);
  }
  getMarkdownBoardRuntime(object.surfaceId).clearError();
  setStatus("Sticky board stopped");
  syncMarkdownBoardControls();
}

async function openRemoteBrowser(rawUrl: string): Promise<void> {
  if (!hasRoomPermission(debugState.access.permissions, "remote-browser.open-url")) {
    debugState.access.lastDeniedPermission = "remote-browser.open-url";
    throw createFaultError("NotAllowedError", "remote_browser_forbidden");
  }
  if (!roomStateClient || !roomStateConnected) {
    throw createFaultError("ConnectionError", "room_state_failed");
  }
  const targetUrl = normalizeRemoteBrowserUrlInput(rawUrl);
  const surfaceId = selectedMediaSurfaceId;
  const session = showSession();
  const activeObject = activeMediaObjectForSurface(surfaceId);
  if (activeObject && activeObject.type !== REMOTE_BROWSER_OBJECT_TYPE) {
    throw new Error(`remote_browser_surface_occupied:${activeObject.type}`);
  }
  let remoteBrowser = activeRemoteBrowserObjectForSurface(surfaceId);
  if (!remoteBrowser) {
    const createResult = await mediaSurfaceCommands.createRemoteBrowserObjectOnSurface(surfaceId);
    if (!createResult.accepted || !createResult.objectId) {
      debugState.mediaObjects.blockedReason = createResult.blockedReason ?? null;
      throw new Error(`remote_browser_create_rejected:${createResult.blockedReason ?? "unknown"}`);
    }
    if (session !== showSession() || surfaceId !== selectedMediaSurfaceId
      || !hasRoomPermission(debugState.access.permissions, "remote-browser.open-url")) return;
    remoteBrowser = activeRemoteBrowserObjectForSurface(surfaceId);
    if (!remoteBrowser || remoteBrowser.objectId !== createResult.objectId || remoteBrowser.revision !== createResult.revision) return;
  }
  const result = await mediaSurfaceCommands.patchRemoteBrowserObject(
    remoteBrowser.objectId,
    remoteBrowser.surfaceId,
    remoteBrowser.revision,
    createRemoteBrowserOpenUrlPatch(participantId, targetUrl)
  );
  if (!result.accepted) {
    debugState.mediaObjects.blockedReason = result.blockedReason ?? null;
    throw new Error(`remote_browser_open_rejected:${result.blockedReason ?? "unknown"}`);
  }
  remoteBrowserRuntimes.get(remoteBrowser.surfaceId)?.clearError();
  debugState.remoteBrowser.errorCode = null;
  remoteBrowserUrlInput.value = targetUrl;
  setStatus("Remote browser opening");
  syncRemoteBrowserControls();
}

async function patchRemoteBrowserControl(patch: RemoteBrowserPatch): Promise<void> {
  const object = activeRemoteBrowserObjectForSurface(selectedMediaSurfaceId);
  if (!object) {
    return;
  }
  const result = await mediaSurfaceCommands.patchRemoteBrowserObject(object.objectId, object.surfaceId, object.revision, patch);
  if (!result.accepted) {
    debugState.mediaObjects.blockedReason = result.blockedReason ?? null;
    throw new Error(`remote_browser_control_rejected:${result.blockedReason ?? "unknown"}`);
  }
  syncRemoteBrowserControls();
}

async function stopRemoteBrowser(): Promise<void> {
  if (!hasRoomPermission(debugState.access.permissions, "remote-browser.stop")) {
    debugState.access.lastDeniedPermission = "remote-browser.stop";
    throw createFaultError("NotAllowedError", "remote_browser_stop_forbidden");
  }
  const object = activeRemoteBrowserObjectForSurface(selectedMediaSurfaceId);
  if (!object) {
    return;
  }
  const result = await stopAddressedObject(surfaceObjectAddress(object), "remote-browser-stop");
  if (!result.accepted) {
    debugState.mediaObjects.blockedReason = result.blockedReason ?? null;
    throw new Error(`remote_browser_stop_rejected:${result.blockedReason ?? "unknown"}`);
  }
  const entry = remoteBrowserVideoEntryForObject(object.objectId);
  if (entry) {
    detachRemoteBrowserVideoEntry(entry);
  }
  remoteBrowserRuntimes.get(object.surfaceId)?.close();
  setStatus("Remote browser stopped");
  syncRemoteBrowserControls();
}

async function stopScreenShare(): Promise<void> {
  const activeObject = activeScreenShareObjectForSurface(selectedMediaSurfaceId);
  if (activeObject) await stopMeetingShow({ ...surfaceObjectAddress(activeObject), session: showSession() });
}

function isCurrentAudioRoom(room: Room): boolean {
  return shouldHandleMediaRoomEvent(livekitRoom, room) && !spaceLeaving && !sessionControlBlocked && !roomPageSuspended;
}

function cancelRoomAudio(): void {
  microphonePublicationOperation.invalidate();
  stopMockAudioSource();
  audioSessionJoined = false;
  microphoneWanted = false;
  microphoneEnabled = false;
  audioConnectionLost = false;
  audioFeedback = null;
  disconnectLocalAudioTrack();
  syncAudioControls();
}

function refreshLocalMicrophone(room: Room): void {
  if (!isCurrentAudioRoom(room)) return;
  const track = audioSessionJoined && !audioReconnecting && !microphoneAwaitingPublication ? enabledMicrophoneTrack(room) : null;
  const wasEnabled = microphoneEnabled;
  microphoneEnabled = Boolean(track);
  if (track) {
    try { connectLocalAudioTrack(room, track); }
    catch (error) { console.warn("microphone_meter_unavailable", error); }
  } else {
    disconnectLocalAudioTrack();
  }
  if (audioSessionJoined) {
    if (audioReconnecting || !audioFeedback) debugState.audioState = audioReconnecting ? "reconnecting" : track ? "live" : "muted";
    if (track && audioFeedback?.key === "audio.micUnconfirmed") audioFeedback = null;
    if (!track && !audioReconnecting && microphoneWanted && !audioActionInFlight && !mediaRoomTransitionInFlight && !audioFeedback) {
      audioFeedback = { key: "audio.micUnconfirmed" };
    }
  }
  syncAudioControls();
  if (wasEnabled !== microphoneEnabled) syncLocalAudioPresence();
}

async function setLocalMicrophoneEnabled(room: Room, enabled: boolean, ticket: number): Promise<void> {
  await microphonePublicationOperation.setEnabled(room, enabled, async () => {
    if (faultConfig.audio === "mic_denied") throw createFaultError("NotAllowedError", "mic_denied");
    if (faultConfig.audio === "no_audio_device") throw createFaultError("NotFoundError", "no_audio_device");
    if (audioMockEnabled) return getMockAudioSource().track;
    const [track] = await room.localParticipant.createTracks({ audio: true });
    if (!track) throw createFaultError("NotFoundError", "no_audio_device");
    return track;
  }, ticket);
  if (ticket === microphonePublicationOperation.epoch()) refreshLocalMicrophone(room);
}

function syncLocalAudioPresence(): void {
  void syncPresence(latestMode, Boolean(livekitRoom && microphoneEnabled));
}

async function performAudioAction(action: (ticket: number) => Promise<void>, failure: string): Promise<void> {
  if (audioActionInFlight || mediaRoomTransitionInFlight || audioDisabling || audioReconnecting ||
    spaceLeaving || sessionControlBlocked || roomPageSuspended) {
    return;
  }
  const ticket = microphonePublicationOperation.epoch();
  audioActionInFlight = true;
  audioFeedback = null;
  syncAudioControls();
  try {
    await mediaAudioAction.run(() => action(ticket));
  } catch (error) {
    if (ticket === microphonePublicationOperation.epoch() && !roomPageSuspended) handleAudioActionError(error, failure);
  } finally {
    audioActionInFlight = false;
    if (livekitRoom) refreshLocalMicrophone(livekitRoom);
    else syncAudioControls();
    reconcileMediaRoomIdleDisconnect(livekitRoom, "audio_action_settled_idle");
  }
}

function handleAudioActionError(error: unknown, lastRecoveryAction: string): void {
  console.error(error);
  const issue = classifyMediaError(error);
  audioFeedback = { key: !audioSessionJoined ? issue.messageKey
    : issue.code === "mic_denied" ? "audio.micDeniedListening"
      : issue.code === "no_audio_device" ? "audio.micMissingListening" : "audio.micUnavailableListening" };
  if (!microphoneEnabled && audioSessionJoined) microphoneWanted = false;
  syncAudioControls();
  applyIssue(issue, {
    degradedMode: "audio_unavailable",
    audioState: issue.code === "audio_unsupported" ? "unsupported" : "degraded",
    lastRecoveryAction,
    updateStatus: !audioSessionJoined
  });
  if (audioSessionJoined) setStatus(audioFeedback);
  syncLocalAudioPresence();
  void reportDiagnostics(issue.diagnosticsNote);
}

async function joinAudio(ticket: number): Promise<void> {
  if (!runtimeFlags.audioJoin) {
    const issue = getRuntimeIssue("livekit_failed");
    applyIssue(issue, {
      degradedMode: "presence_only",
      audioState: "disabled",
      lastRecoveryAction: "audio_join_disabled"
    });
    void reportDiagnostics("audio_join_disabled");
    return;
  }

  if (!audioMockEnabled && !browserMediaCapabilities.audioInput.supported) {
    throw createFaultError("NotSupportedError", `audio_unsupported:${browserMediaCapabilities.audioInput.reason}`);
  }
  // Diagnostic faults can model an unavailable input without requiring a running media server.
  // An existing receive-only connection still follows the regular microphone failure path.
  if (!livekitRoom && faultConfig.audio === "mic_denied") throw createFaultError("NotAllowedError", "mic_denied");
  if (!livekitRoom && faultConfig.audio === "no_audio_device") throw createFaultError("NotFoundError", "no_audio_device");

  clearMediaRoomIdleDisconnect();
  const startMuted = audioConnectionLost ? !microphoneWanted : joinMutedPreference;
  setStatus({ key: "status.joiningAudio" });
  debugState.audioState = "joining";
  // An audio action already admitted before a promotion must settle on the base room before it is retired.
  const room = await ensureBaseMediaRoom();
  if (ticket !== microphonePublicationOperation.epoch() || !isCurrentAudioRoom(room)) return;
  audioSessionJoined = true;
  voicePlaybackDisabled = false;
  audioConnectionLost = false;
  microphoneWanted = !startMuted;
  reconcileRemoteAudioTracksWithPresence();
  await setLocalMicrophoneEnabled(room, microphoneWanted, ticket);
  if (ticket !== microphonePublicationOperation.epoch() || !isCurrentAudioRoom(room)) return;
  void refreshAudioDevices().catch(() => undefined);
  startShareButton.disabled = !canUseScreenShareControl();
  syncWhiteboardControls();
  syncLocalAudioPresence();
  syncAudioControls();
  clearAudioIssue(startMuted ? { key: "status.joinedMuted" } : { key: "status.audioConnected" });
  refreshLocalMicrophone(room);
  void reportDiagnostics(startMuted ? "audio_joined_muted" : "audio_connected");
}

async function leaveAudio(): Promise<void> {
  if (leaveAudioButton.disabled) return;
  audioDisabling = true;
  voicePlaybackDisabled = true;
  const room = livekitRoom;
  const track = room && microphonePublication(room)?.track;
  cancelRoomAudio();
  const ticket = microphonePublicationOperation.epoch();
  reconcileRemoteAudioTracksWithPresence();
  let cleanupFailed = false;
  try {
    if (room && track) {
      track.stop();
      await room.localParticipant.unpublishTrack(track, true);
    }
  } catch (error) {
    cleanupFailed = true;
    console.warn("audio_leave_unpublish_failed", error);
  } finally {
    audioDisabling = false;
    syncAudioControls();
  }
  if (ticket !== microphonePublicationOperation.epoch() || spaceLeaving || sessionControlBlocked || roomPageSuspended) return;
  clearAudioIssue({ key: "status.audioLeft" });
  debugState.audioState = "not_joined";
  reconcileMediaRoomIdleDisconnect(livekitRoom, "audio_left_idle");
  syncLocalAudioPresence();
  void refreshWebRtcDiagnostics().catch(() => undefined);
  void reportDiagnostics(cleanupFailed ? "audio_left_cleanup_failed" : "audio_left");
}

async function toggleLocalMute(ticket: number): Promise<void> {
  const room = livekitRoom;
  if (!room || !audioSessionJoined) return;
  microphoneWanted = !microphoneEnabled;
  await setLocalMicrophoneEnabled(room, microphoneWanted, ticket);
  if (ticket !== microphonePublicationOperation.epoch() || !isCurrentAudioRoom(room) || audioReconnecting) return;
  syncLocalAudioPresence();
  if (microphoneWanted !== microphoneEnabled) return;
  clearAudioIssue(microphoneEnabled ? { key: "status.audioLive" } : { key: "status.muted" });
  void reportDiagnostics(microphoneEnabled ? "audio_unmuted" : "audio_muted");
}

leaveAudioButton.addEventListener("click", () => { void leaveAudio(); });

micSelect.addEventListener("change", () => {
  preferredMicDeviceId = micSelect.value || "default";
  localStorage.setItem("vrata.audioinput", preferredMicDeviceId);
  updateAudioDeviceStatus(t("audio.selectedMic", { device: micSelect.selectedOptions[0]?.textContent ?? t("audio.defaultMicrophone") }));
  if (!livekitRoom || mediaRoomTransitionInFlight) {
    return;
  }
  const room = livekitRoom;
  const ticket = microphonePublicationOperation.epoch();
  void performAudioAction(async () => {
    try {
      if (!await room.switchActiveDevice("audioinput", preferredMicDeviceId)) throw new Error("microphone_switch_failed");
    } catch (error) {
      if (isCurrentAudioRoom(room) && ticket === microphonePublicationOperation.epoch()) {
        console.error(error);
        updateAudioDeviceStatus(t("audio.micSwitchFailed"));
      }
    }
    if (ticket === microphonePublicationOperation.epoch()) refreshLocalMicrophone(room);
  }, "audio_mic_switch_failed");
});

speakerSelect.addEventListener("change", () => {
  preferredSpeakerDeviceId = speakerSelect.value || "default";
  localStorage.setItem("vrata.audiooutput", preferredSpeakerDeviceId);
  updateAudioDeviceStatus(t("audio.selectedSpeaker", { device: speakerSelect.selectedOptions[0]?.textContent ?? t("audio.defaultSpeaker") }));
  if (sceneSoundsRequested && !livekitRoom) void selectSceneSoundOutput();
  if (!livekitRoom || mediaRoomTransitionInFlight || !supportsAudioOutputSelection()) {
    return;
  }
  void applyPreferredAudioDevices(livekitRoom).catch((error: unknown) => {
    console.error(error);
    updateAudioDeviceStatus(t("audio.speakerSwitchFailed"));
  });
});

spaceSelect.addEventListener("change", () => {
  const targetRoomLink = spaceSelect.value;
  spaceSelect.value = displayedSpaceLink;
  const targetSpace = availableSpaces.find((space) => space.roomLink === targetRoomLink);
  if (!targetRoomLink || !targetSpace || targetSpace.roomId === roomId) {
    return;
  }
  void meetingDeparture.request({
    kind: "switch", initiator: spaceSelect,
    isAvailable: () => canDepart() && !sessionControlBlocked && !runtimeSessionGate.reason,
    commit: () => { void leaveSpace(targetRoomLink); }
  });
});

openPersonalRoomButton.addEventListener("click", () => {
  const isAvailable = () => canDepart() && runtimeFlags.personalRoomsEnabled && !sessionControlBlocked && !runtimeSessionGate.reason;
  void meetingDeparture.request({
    kind: "personal", initiator: openPersonalRoomButton, isAvailable,
    async prepare(isCurrent) {
      setPersonalRoomOpening(true);
      try {
        const result = await requestPersonalRoom();
        return () => {
          if (result.identityProtocolVersion === 2) {
            const tab = createRoomIdentityTab(sessionStorage, result.room.roomId);
            tab.rememberIdentity(result.identityCredential!);
            if (tab.identityCredential() !== result.identityCredential) throw new Error("personal_room_identity_storage_unavailable");
            sessionStorage.setItem("vrata.personalRoomId.v2", result.room.roomId);
          }
          sessionStorage.setItem("vrata.participantId", result.participantId ?? result.room.ownerParticipantId ?? personalOwnerId);
          void leaveSpace(result.roomLink);
        };
      } finally {
        if (isCurrent()) setPersonalRoomOpening(false);
      }
    }
  }).catch((error: unknown) => {
    if (!isAvailable()) return;
    console.error(error);
    debugState.personalRoom.openState = "failed";
    debugState.personalRoom.errorCode = error instanceof Error ? error.message : "personal_room_open_failed";
    spaceSelectStatusEl.textContent = t("departure.personalUnavailable");
  });
});

function setPersonalRoomOpening(opening: boolean): void {
  const label = opening ? "departure.personalOpening" : "departure.personalRoom";
  openPersonalRoomButton.disabled = opening || !canDepart() || !runtimeFlags.personalRoomsEnabled || sessionControlBlocked;
  openPersonalRoomButton.dataset.i18n = label;
  openPersonalRoomButton.textContent = t(label);
  debugState.personalRoom.openState = opening ? "opening" : "idle";
}

async function requestPersonalRoom(): ReturnType<typeof openPersonalRoom> {
  if (activeIdentityProtocolVersion !== 2) return openPersonalRoom(apiBaseUrl, { participantId: personalOwnerId, displayName });
  // A room ID is a lookup hint; reopening requires the separate tab-local proof.
  const existingRoomId = sessionStorage.getItem("vrata.personalRoomId.v2");
  const credential = existingRoomId ? createRoomIdentityTab(sessionStorage, existingRoomId).identityCredential() : null;
  if (existingRoomId && !credential) throw new Error("personal_room_identity_recovery_required");
  if (!existingRoomId) {
    sessionStorage.setItem("vrata.identity.v2.storage-check", "1");
    sessionStorage.removeItem("vrata.identity.v2.storage-check");
  }
  const result = await openPersonalRoom(apiBaseUrl, { identityProtocolVersion: 2, displayName,
    ...(existingRoomId && credential ? { roomId: existingRoomId, identityCredential: credential } : {}) });
  if (result.identityProtocolVersion !== 2 || !result.identityCredential || !result.participantId) {
    throw new Error("invalid_personal_room_identity_admission");
  }
  return result;
}

roomRecoverySubmit.addEventListener("click", () => {
  if (roomRecoverySubmit.disabled) return;
  roomRecoverySubmit.disabled = true;
  roomRecoveryStatus.textContent = t("people.recoveryVerifying");
  void (async () => {
    // Never redeem a single-use proof unless the new room identity can survive
    // the required reload in this tab.
    sessionStorage.setItem("vrata.identity.v2.storage-check", "1");
    if (sessionStorage.getItem("vrata.identity.v2.storage-check") !== "1") throw new Error("storage_unavailable");
    sessionStorage.removeItem("vrata.identity.v2.storage-check");
    const restored = await redeemRoomRecovery({ apiBaseUrl, roomId, displayName, credential: roomRecoveryCredential.value });
    roomIdentityTab.rememberIdentity(restored.identityCredential);
    if (sessionStorage.getItem(`vrata.identity.v2.${encodeURIComponent(roomId)}`) !== restored.identityCredential) {
      throw new Error("storage_unavailable");
    }
    sessionStorage.setItem("vrata.participantId", restored.participantId);
    roomRecoveryCredential.value = "";
    runtimeSessionGate.require("identity_recovery_required");
    window.location.reload();
  })().catch(() => {
    roomRecoveryStatus.textContent = t("people.recoveryFailed");
  }).finally(() => { roomRecoverySubmit.disabled = false; });
});

notesScopeSelect.addEventListener("change", () => {
  void changeNotesScope(notesScopeSelect.value === "private" ? "private" : "shared").then(changed => {
    if (changed) templatePreferences.setNotesScope(notesState.activeNotesScope);
  }).catch(() => undefined);
});

notesEditor.addEventListener("input", () => {
  scheduleNotesAutosave();
});

notesRetrySaveButton.addEventListener("click", () => {
  void saveActiveNote();
});

notesRestoreVersionButton.addEventListener("click", () => {
  void restoreSelectedNoteVersion();
});

notesExportMarkdownButton.addEventListener("click", () => {
  void exportActiveNote("markdown");
});

notesExportJsonButton.addEventListener("click", () => {
  void exportActiveNote("json");
});

notesExportRoomJsonButton.addEventListener("click", () => {
  void exportRoomNotesJson();
});

bindDocumentControls({
  roomId, documentSelect, documentUploadButton, documentDownloadButton,
  documentRefreshButton, loadRoomDocuments,
  documentSurfaceButton, documentDeleteButton, presentationPrevButton,
  presentationNextButton, presentationLargeButton, presentationStopButton,
  documentMediaPlayButton, documentMediaFitButton, documentMediaLoopInput,
  documentMediaSeekInput, documentMediaStopButton, renderDocumentsUi,
  uploadSelectedDocument, downloadSelectedDocument, selectDocumentForSurface: requestMeetingDocument,
  deleteSelectedDocument, currentPdfPresentationObject, goToPresentationPage,
  togglePresentationDisplayMode, stopCurrentPresentation,
  toggleDocumentMediaPlayback, toggleDocumentMediaFit,
  patchCurrentDocumentMedia, documentMediaInputEventId, stopCurrentDocumentMedia,
  beginDocumentMediaSeek, endDocumentMediaSeek, cancelDocumentMediaSeek, resetCancelledDocumentMediaSeek, readDocumentMediaSeek,
  get selectedDocumentId() { return selectedDocumentId; },
  set selectedDocumentId(value) { selectedDocumentId = value; meetingTools?.sync(); }
});

mediaSurfaceSelect.addEventListener("change", () => {
  selectMediaSurface(mediaSurfaceSelect.value);
});

surfaceAudioCheckbox.addEventListener("change", () => {
  const enabled = surfaceAudioCheckbox.checked;
  surfaceAudioCommandPending = true;
  surfaceAudioPendingEnabled = enabled;
  syncSurfaceAudioControl();
  const surfaceId = selectedMediaSurfaceId;
  void setMediaSurfaceAudioEnabled(surfaceId, enabled).then((result) => {
    if (!result.accepted) {
      debugState.mediaObjects.blockedReason = result.blockedReason ?? null;
      surfaceAudioStatusEl.textContent = `Surface audio rejected: ${result.blockedReason ?? "unknown"}`;
    }
  }).catch((error: unknown) => {
    console.error(error);
    surfaceAudioStatusEl.textContent = "Surface audio update failed";
  }).finally(() => {
    surfaceAudioCommandPending = false;
    surfaceAudioPendingEnabled = null;
    syncSurfaceAudioControl();
  });
});

hostBindings = bindHostControls({
  apiBaseUrl, roomId, debugState,
  get roomStateAccessToken() { return roomStateAccessToken; },
  lockRoomButton, unlockRoomButton, endSessionButton, commandSnapshot,
  dialog: mustElement<HTMLDialogElement>("#host-action-dialog"), question: mustElement("#host-action-question"),
  cancelButton: mustElement<HTMLButtonElement>("#host-action-cancel"), confirmButton: mustElement<HTMLButtonElement>("#host-action-confirm"),
  restoreFocus: initiator => meetingNavigation?.restoreFocus(initiator),
  findAction: (action, target) => meetingNavigation?.findPersonAction(action, target) ?? null,
  announceInvalidation: () => { mustElement("#meeting-announcement").textContent = t("people.actionInvalidated"); },
  syncRoomStateRenewal: roomStateRenewal.sync,
  runHostControlAction, participantLabel, runRoomSessionControlAction,
  removeRoomParticipant, transferRoomHost, transferRoomOwner, grantRoomPresenter, revokeRoomPresenter, editRoomAdministrators
});

joinAudioButton.addEventListener("click", () => {
  if (joinAudioButton.disabled) return;
  if (audioSessionJoined) void performAudioAction(toggleLocalMute, "audio_mute_toggle_failed");
  else void performAudioAction(joinAudio, "audio_join_failed");
});

joinMutedCheckbox.addEventListener("change", () => {
  joinMutedPreference = joinMutedCheckbox.checked;
  templatePreferences.setJoinMuted(joinMutedPreference);
  syncAudioControls();
});

function handleScreenShareActionError(error: unknown): void {
    console.error(error);
    const issue = classifyScreenShareActionError(error, meetingTools?.snapshot().phase === "capturing");
    if (issue.code === "screen_share_denied" || issue.code === "screen_share_unsupported" || issue.code === "media_network_blocked") {
      if (issue.code === "screen_share_unsupported") {
        recordDisplayCaptureUnsupported(browserMediaCapabilities);
        refreshClientCompatibility();
        startShareButton.disabled = true;
        startShareButton.textContent = "Share Unsupported";
        startShareButton.title = `Screen share unsupported: ${describeMediaCapabilityReason(browserMediaCapabilities.screenShare.reason)}`;
        debugState.screenShareState = "unsupported";
      } else if (issue.code === "media_network_blocked") {
        startShareButton.disabled = !canUseScreenShareControl();
        debugState.screenShareState = "media_network_blocked";
      } else {
        startShareButton.disabled = !canUseScreenShareControl();
        debugState.screenShareState = "denied";
      }
      stopShareButton.disabled = true;
      applyIssue(issue, {
        degradedMode: issue.code === "media_network_blocked" ? "media_transport_unavailable" : "screen_share_unavailable",
        lastRecoveryAction: "screen_share_failed"
      });
      void reportDiagnostics(issue.diagnosticsNote);
      return;
    }
    setStatus("Screen share failed");
    debugState.screenShareState = error instanceof Error ? error.name : "failed";
    void reportDiagnostics("screenshare_failed");
}
startShareButton.addEventListener("click", () => { void startScreenShare().catch(handleScreenShareActionError); });

startWhiteboardButton.addEventListener("click", () => {
  void startWhiteboard().catch((error: unknown) => {
    console.error(error);
    setStatus("Whiteboard start failed");
    const object = currentWhiteboardObject();
    const errorCode = error instanceof Error ? error.message : "failed";
    if (object) {
      whiteboardRuntimes.get(object.surfaceId)?.setError(errorCode);
    }
    debugState.whiteboard.errorCode = errorCode;
  });
});

drawWhiteboardButton.addEventListener("click", () => {
  if (!canUseWhiteboardDrawTool()) {
    return;
  }
  whiteboardDrawToolActive = !whiteboardDrawToolActive;
  if (!whiteboardDrawToolActive) {
    cancelWhiteboardPreview();
    xrWhiteboardPointerActive = false;
    lastXrWhiteboardHit = null;
  }
  whiteboardPointerActive = false;
  syncWhiteboardControls();
  syncWhiteboardPencilVisuals(lastRuntimeFrameContext, whiteboardDrawToolActive);
});

clearWhiteboardButton.addEventListener("click", () => {
  void (meetingTools?.request({ kind: "clear-board" }) ?? Promise.resolve()).catch((error: unknown) => {
    console.error(error);
    setStatus("Whiteboard clear failed");
    const object = currentWhiteboardObject();
    const errorCode = error instanceof Error ? error.message : "clear_failed";
    if (object) {
      whiteboardRuntimes.get(object.surfaceId)?.setError(errorCode);
    }
    debugState.whiteboard.errorCode = errorCode;
  });
});

stopWhiteboardButton.addEventListener("click", () => {
  void stopWhiteboard().catch((error: unknown) => {
    console.error(error);
    setStatus("Whiteboard stop failed");
    const object = currentWhiteboardObject();
    const errorCode = error instanceof Error ? error.message : "stop_failed";
    if (object) {
      whiteboardRuntimes.get(object.surfaceId)?.setError(errorCode);
    }
    debugState.whiteboard.errorCode = errorCode;
    syncWhiteboardControls();
  });
});

startMarkdownBoardButton.addEventListener("click", () => {
  void (meetingTools?.request({ kind: "sticky" }) ?? Promise.resolve()).catch((error: unknown) => {
    console.error(error);
    setStatus("Sticky board start failed");
    const object = currentMarkdownBoardObject();
    const errorCode = error instanceof Error ? error.message : "start_failed";
    if (object) {
      markdownBoardRuntimes.get(object.surfaceId)?.setError(errorCode);
    }
    debugState.markdownBoard.errorCode = errorCode;
  });
});

addStickyNoteButton.addEventListener("click", () => {
  void addStickyNote().catch((error: unknown) => {
    console.error(error);
    setStatus("Sticky note add failed");
  });
});

updateStickyNoteButton.addEventListener("click", () => {
  void updateLatestStickyNote().catch((error: unknown) => {
    console.error(error);
    setStatus("Sticky note update failed");
  });
});

moveStickyNoteButton.addEventListener("click", () => {
  void moveLatestStickyNote().catch((error: unknown) => {
    console.error(error);
    setStatus("Sticky note move failed");
  });
});

deleteStickyNoteButton.addEventListener("click", () => {
  void deleteLatestStickyNote().catch((error: unknown) => {
    console.error(error);
    setStatus("Sticky note delete failed");
  });
});

stopMarkdownBoardButton.addEventListener("click", () => {
  void stopMarkdownBoard().catch((error: unknown) => {
    console.error(error);
    setStatus("Sticky board stop failed");
  });
});

openRemoteBrowserButton.addEventListener("click", () => {
  void openRemoteBrowser(remoteBrowserUrlInput.value).catch((error: unknown) => {
    console.error(error);
    setStatus("Remote browser open failed");
    const object = currentRemoteBrowserObject();
    const errorCode = error instanceof Error ? error.message : "open_failed";
    if (object) {
      remoteBrowserRuntimes.get(object.surfaceId)?.setError(errorCode);
    }
    debugState.remoteBrowser.errorCode = errorCode;
    syncRemoteBrowserControls();
  });
});

takeRemoteBrowserControlButton.addEventListener("click", () => {
  const object = currentRemoteBrowserObject();
  if (!object) {
    return;
  }
  const runtime = getRemoteBrowserRuntime(object.surfaceId);
  void patchRemoteBrowserControl(runtime.createTakeControlPatch()).catch((error: unknown) => {
    console.error(error);
    setStatus("Remote browser control failed");
    runtime.setError(error instanceof Error ? error.message : "control_failed");
    syncRemoteBrowserControls();
  });
});

releaseRemoteBrowserControlButton.addEventListener("click", () => {
  const object = currentRemoteBrowserObject();
  if (!object) {
    return;
  }
  const runtime = getRemoteBrowserRuntime(object.surfaceId);
  void patchRemoteBrowserControl(runtime.createReleaseControlPatch()).catch((error: unknown) => {
    console.error(error);
    setStatus("Remote browser release failed");
    runtime.setError(error instanceof Error ? error.message : "release_failed");
    syncRemoteBrowserControls();
  });
});

stopRemoteBrowserButton.addEventListener("click", () => {
  void stopRemoteBrowser().catch((error: unknown) => {
    console.error(error);
    setStatus("Remote browser stop failed");
    const object = currentRemoteBrowserObject();
    const errorCode = error instanceof Error ? error.message : "stop_failed";
    if (object) {
      remoteBrowserRuntimes.get(object.surfaceId)?.setError(errorCode);
    }
    debugState.remoteBrowser.errorCode = errorCode;
    syncRemoteBrowserControls();
  });
});

stopShareButton.addEventListener("click", () => {
  void stopScreenShare().catch((error: unknown) => {
    console.error(error);
    setStatus("Stop share failed");
    debugState.screenShareState = error instanceof Error ? error.name : "stop_failed";
    void reportDiagnostics("screenshare_stop_failed");
  });
});

window.addEventListener("keydown", (event) => {
  if (collectRuntimeKeyboardSample(keyState, event, true)) {
    commitDebugSurfaceInputFromFocusedKeyboard("key-down", event);
  }
});

window.addEventListener("keyup", (event) => {
  if (collectRuntimeKeyboardSample(keyState, event, false)) {
    commitDebugSurfaceInputFromFocusedKeyboard("key-up", event);
  }
});

window.addEventListener("focusin", event => {
  if (isRuntimeUiKeyboardTarget(event.target)) clearRuntimeKeyboardState(keyState);
});
window.addEventListener("blur", () => clearRuntimeKeyboardState(keyState));
document.addEventListener("visibilitychange", () => {
  if (document.hidden) clearRuntimeKeyboardState(keyState);
});

renderer.domElement.addEventListener("pointerdown", (event) => {
  whiteboardPointerActive = whiteboardDrawToolActive && canUseWhiteboardDrawTool()
    ? commitDebugSurfaceInputFromPointer(event, "pointer-down")
    : false;
  const remoteBrowserHit = !whiteboardPointerActive ? resolveDebugSurfaceHitFromPointer(event.clientX, event.clientY, surfaceInputSourceFromPointer(event)) : null;
  remoteBrowserPointerActive = Boolean(remoteBrowserHit && activeRemoteBrowserObjectForSurface(remoteBrowserHit.surfaceId))
    && commitDebugSurfaceInput({
      hit: remoteBrowserHit,
      source: surfaceInputSourceFromPointer(event),
      kind: "pointer-down",
      clientTimeMs: Date.now(),
      button: surfaceInputButtonFromPointer(event.button),
      pressure: event.pressure
    });
  pointerActive = !remoteBrowserPointerActive;
  pointerMovedSinceDown = false;
  suppressPointerClick = false;
  pointerDownAtMs = performance.now();
  pointerDownClientX = event.clientX;
  pointerDownClientY = event.clientY;
});

window.addEventListener("pointerup", (event) => {
  if (remoteBrowserPointerActive) {
    commitDebugSurfaceInputFromPointer(event, "pointer-up");
    remoteBrowserPointerActive = false;
    pointerActive = false;
    pointerMovedSinceDown = false;
    suppressPointerClick = true;
    return;
  }
  if (whiteboardPointerActive) {
    const committed = commitDebugSurfaceInputFromPointer(event, "pointer-up");
    if (!committed) {
      cancelWhiteboardPreview();
    }
    whiteboardPointerActive = false;
    pointerActive = false;
    pointerMovedSinceDown = false;
    suppressPointerClick = true;
    return;
  }
  pointerActive = false;
  const pointerDistance = Math.hypot(event.clientX - pointerDownClientX, event.clientY - pointerDownClientY);
  const pointerHeldMs = performance.now() - pointerDownAtMs;
  suppressPointerClick = pointerMovedSinceDown || pointerDistance > 4 || pointerHeldMs > 250;
  pointerMovedSinceDown = false;
});

renderer.domElement.addEventListener("click", (event) => {
  if (renderer.xr.isPresenting) {
    return;
  }
  if (suppressPointerClick) {
    suppressPointerClick = false;
    return;
  }
  updatePointerNdcFromClientPosition(event.clientX, event.clientY);
  const hit = resolveDebugSurfaceHitFromPointer(event.clientX, event.clientY, "mouse");
  const activeObject = hit ? activeMediaObjectForSurface(hit.surfaceId) : null;
  const whiteboardClickCanDraw = whiteboardDrawToolActive && canUseWhiteboardDrawTool();
  const clickHandled = commitDebugSurfaceInput({
    hit,
    source: "mouse",
    kind: "click",
    clientTimeMs: Date.now(),
    button: "primary",
    routeMediaObjectInput: activeObject?.type !== WHITEBOARD_OBJECT_TYPE || whiteboardClickCanDraw
  });
  if (clickHandled && activeObject?.type === WHITEBOARD_OBJECT_TYPE && whiteboardClickCanDraw) {
    return;
  }
  pointerHoveringScene = true;
  interactionRaycaster.setFromCamera(pointerNdc, camera);
  interactionTargetPerformer.performDirectRayTarget({
    ray: interactionRaycaster.ray.clone(),
    seatMarkerHitMeshes: seatMarkerView.hitMeshes,
    seatAnchorMap: sceneSeatAnchorMap,
    raycaster: interactionRaycaster,
    seatAnchors: sceneSeatAnchors,
    teleportFloorY: interactionFloorY(),
    floorAreas: sceneFloorAreas,
    pickFloorLink,
    pickEffectSwitch: sceneSwitches.pick,
    maxDistance: 18,
    state: debugState.interactionRay,
    mode: "cursor",
    clearVisuals: clearInteractionVisuals
  });
});

renderer.domElement.addEventListener("wheel", (event) => {
  const hit = resolveDebugSurfaceHitFromPointer(event.clientX, event.clientY, "mouse");
  if (hit && activeRemoteBrowserObjectForSurface(hit.surfaceId)) {
    commitDebugSurfaceInput({
      hit,
      source: "mouse",
      kind: "scroll",
      clientTimeMs: Date.now(),
      scrollDelta: scrollDeltaFromWheelEvent(event)
    });
    event.preventDefault();
  }
}, { passive: false });

window.addEventListener("pointermove", (event) => {
  if (avatarPicker.open) return;
  updatePointerNdcFromClientPosition(event.clientX, event.clientY);
  if (remoteBrowserPointerActive) {
    pointerMovedSinceDown = true;
    commitDebugSurfaceInputFromPointer(event, "pointer-move");
    return;
  }
  if (whiteboardPointerActive) {
    pointerMovedSinceDown = true;
    const moved = commitDebugSurfaceInputFromPointer(event, "pointer-move");
    if (!moved) {
      cancelWhiteboardPreview();
      whiteboardPointerActive = false;
    }
    return;
  }
  if (!pointerActive && commitRemoteBrowserHoverMoveFromPointer(event)) {
    return;
  }
  if (event.pointerType === "touch" || !pointerActive || renderer.xr.isPresenting) {
    return;
  }

  if (event.movementX !== 0 || event.movementY !== 0) {
    pointerMovedSinceDown = true;
  }
  localPoseController.applyPointerLookDelta({ movementX: event.movementX, movementY: event.movementY }, "desktop_move");
});

renderer.domElement.addEventListener("pointerenter", (event) => {
  pointerHoveringScene = true;
  updatePointerNdcFromClientPosition(event.clientX, event.clientY);
});

renderer.domElement.addEventListener("pointerleave", () => {
  pointerHoveringScene = false;
  clearInteractionVisuals();
});

renderer.domElement.addEventListener("touchstart", (event) => {
  if (event.touches.length === 0 || renderer.xr.isPresenting) {
    return;
  }
  const touch = event.touches[0];
  if (!touch) {
    return;
  }
  mobileTouchActive = true;
  mobileTouchIdentifier = touch.identifier;
  mobileTouchZone = resolveTouchControlZone({
    clientX: touch.clientX,
    viewportWidth: window.innerWidth
  });
  mobileTouchMovedSinceStart = false;
  mobileTouchStartClientX = touch.clientX;
  mobileTouchStartClientY = touch.clientY;
  mobileTouchLastClientX = touch.clientX;
  mobileTouchLastClientY = touch.clientY;
  mobileTouchVector.x = 0;
  mobileTouchVector.z = 0;
}, { passive: true });

renderer.domElement.addEventListener("touchmove", (event) => {
  if (!mobileTouchActive || event.touches.length === 0 || renderer.xr.isPresenting) {
    return;
  }
  const touch = Array.from(event.touches).find((candidate) => candidate.identifier === mobileTouchIdentifier) ?? event.touches[0];
  if (!touch) {
    return;
  }
  event.preventDefault();
  const totalDistance = Math.hypot(touch.clientX - mobileTouchStartClientX, touch.clientY - mobileTouchStartClientY);
  if (totalDistance > 4) {
    mobileTouchMovedSinceStart = true;
    pointerMovedSinceDown = true;
  }
  if (mobileTouchZone === "look") {
    localPoseController.applyPointerLookDelta({
      movementX: touch.clientX - mobileTouchLastClientX,
      movementY: touch.clientY - mobileTouchLastClientY
    });
    mobileTouchVector.x = 0;
    mobileTouchVector.z = 0;
  } else {
    const vector = resolveTouchDragMoveVector({
      startClientX: mobileTouchStartClientX,
      startClientY: mobileTouchStartClientY,
      clientX: touch.clientX,
      clientY: touch.clientY
    });
    mobileTouchVector.x = vector.x;
    mobileTouchVector.z = vector.z;
  }
  mobileTouchLastClientX = touch.clientX;
  mobileTouchLastClientY = touch.clientY;
}, { passive: false });

function resetMobileTouchInput(): void {
  if (mobileTouchMovedSinceStart) {
    suppressPointerClick = true;
  }
  mobileTouchActive = false;
  mobileTouchIdentifier = null;
  mobileTouchZone = null;
  mobileTouchMovedSinceStart = false;
  mobileTouchVector.x = 0;
  mobileTouchVector.z = 0;
}

renderer.domElement.addEventListener("touchend", resetMobileTouchInput);
renderer.domElement.addEventListener("touchcancel", resetMobileTouchInput);

window.addEventListener("resize", () => {
  camera.aspect = window.innerWidth / window.innerHeight;
  camera.updateProjectionMatrix();
  renderer.setSize(window.innerWidth, window.innerHeight);
});

window.addEventListener("beforeunload", () => {
  microphonePublicationOperation.invalidate();
  mediaRoomConnection.invalidate();
  mediaSourceUpgrade.invalidate();
  disposeRoomMirror();
  activeSceneEffects?.dispose();
  sceneSwitches.bind(undefined);
  if (!sessionControlBlocked) void removePresence(apiBaseUrl, roomId, participantId, roomStateAccessToken).catch(() => undefined);
  detachVideoTrack();
  for (const surfaceId of Array.from(mediaSurfaceViews.keys())) {
    closeMediaSurfaceRuntimes(surfaceId);
  }
  for (const entry of Array.from(remoteBrowserVideoByObjectId.values())) {
    detachRemoteBrowserVideoEntry(entry);
  }
  for (const runtime of remoteBrowserRuntimes.values()) {
    runtime.close();
  }
  for (const runtime of pdfPresentationRuntimes.values()) {
    void runtime.close();
  }
  for (const runtime of imageViewerRuntimes.values()) runtime.close();
  for (const runtime of videoPlayerRuntimes.values()) runtime.close();
  disconnectLocalAudioTrack();
  disposeLocalAvatarSession();
  clearRoomStateReconnect();
  roomStateClient?.close();
  for (const participantId of remoteAudioNodes.keys()) {
    disconnectRemoteAudioElement(participantId);
  }
  for (const surfaceId of mediaSurfaceAudioNodes.keys()) {
    disconnectMediaSurfaceAudioTrack(surfaceId);
  }
  stopMockAudioSource();
  pbrRoomEnvironment?.dispose();
  pbrRoomEnvironment = null;
  void livekitRoom?.disconnect();
});

function disposeRoomMirror(): void {
  roomMirror?.dispose();
  roomMirror = null;
}

const clock = new THREE.Clock();
let syncAccumulator = 0;
let presenceAccumulator = 0;
let documentMediaUiAccumulator = 0;
let runtimeBootReady = false;
let presenceSeq = 0;

function notifyRoomPluginBootReady(): void {
  if (!roomPluginBootReady()) return;
  roomPluginRuntime.kick();
  roomPluginSeats.observe();
  roomPluginRuntime.seatingChanged();
}

renderer.setAnimationLoop(() => {
  const delta = clock.getDelta();
  activeSceneEffects?.tick(delta);
  const nowMs = Date.now();
  const frameContext = sampleRuntimeFrameContext(delta, nowMs);
  lastRuntimeFrameContext = frameContext;
  recentFrameBudgetMs.push(delta * 1000);
  if (recentFrameBudgetMs.length > 60) {
    recentFrameBudgetMs.splice(0, recentFrameBudgetMs.length - 60);
  }
  // The XR menu takes this frame's input when it is open or opens now: locomotion sees a resting sample, drawing stops.
  const xrMenuOwnsInput = xrMenuOwnsFrame(xrMenuState, { presenting: frameContext.source === "xr", menuPressed: frameContext.xr?.menuPressed ?? false });
  const menuOwnsInput = xrMenuOwnsInput || avatarPicker.open;
  updateMovement(delta, menuOwnsInput ? withoutLocomotionInput(frameContext) : frameContext);
  if (xrMenuOwnsInput) releaseWhiteboardXrDrawInput(frameContext);
  else updateWhiteboardXrDrawInput(frameContext);
  applyBotPose(nowMs / 1000);
  updateLocalPresenceDiagnostics();
  updateAvatarLipsync(delta);
  updateAudioUi();
  updateMediaDiagnostics();
  updateLocalAvatar(delta, frameContext);
  remoteAvatarRuntime.update(delta, debugState);
  // The menu's frames, including the one where a button closes it, reach neither the remote browser nor the room ray.
  const xrMenuOwnsRay = updateXrMenu(frameContext);
  if (activeSceneEffects?.hasHeldProps()) {
    const poses = getFrameLocalAvatarHandFrame(frameContext)?.worldHandPoses;
    const grip = frameContext.xr?.gripPressed;
    activeSceneEffects.updateHeldProps({
      nowMs,
      enabled: frameContext.source === "xr" && !xrMenuOwnsInput && !xrMenuOwnsRay && !sessionControlBlocked,
      head: resolveXrViewerPose(player, frameContext.xr?.viewerTransform,
        avatarVrMockEnabled && syntheticXrState && !renderer.xr.isPresenting ? camera : undefined),
      hands: {
        left: { pressed: grip?.left ?? false, pose: poses?.leftHand ?? null },
        right: { pressed: grip?.right ?? false, pose: poses?.rightHand ?? null }
      }
    });
  }
  if (!menuOwnsInput && !xrMenuOwnsRay && !updateRemoteBrowserXrInput(frameContext)) {
    updateInteractionRayState(getInteractionFrameInput(frameContext));
  }
  updateSeatMarkerVisuals(nowMs / 1000);
  reportXrTelemetry(frameContext);
  debugState.avatarPoseTransport.adaptivePlaybackDelayMs = debugState.remoteAvatarParticipants.length > 0
    ? Math.max(...debugState.remoteAvatarParticipants.map((participant) => participant.playbackDelayMs))
    : 100;
  updateSpatialAudio();
  updateVideoPlayerSurfaces();
  syncRemoteAudioDiagnostics();
  renderDebugPanel();

  syncAccumulator += delta;
  presenceAccumulator += delta;
  documentMediaUiAccumulator += delta;
  if (documentMediaUiAccumulator >= 0.25) {
    documentMediaUiAccumulator = 0;
    renderDocumentMediaControls();
  }

  if (runtimeBootReady) {
    if (syncAccumulator >= 0.08) {
      syncAccumulator = 0;
      latestMode = presenceXrMockEnabled ? "vr" : renderer.xr.isPresenting ? "vr" : resolveJoinMode(navigator.userAgent);
      if (debugState.clientCompatibility.resolvedJoinMode !== latestMode || debugState.clientCompatibility.xr.enterVrVisible !== getEnterVrVisibility(xrSupport, runtimeFlags.enterVr)) {
        refreshClientCompatibility();
      }
      const shouldSyncPresence = latestMode !== "vr" || shouldSyncXrTransform({
        presenting: renderer.xr.isPresenting || presenceXrMockEnabled,
        nowMs,
        lastSyncAtMs: debugState.xrSession.lastTransformSyncAtMs,
        minIntervalMs: debugState.xrSession.transformThrottleMs
      });
      if (shouldSyncPresence) {
        if (latestMode === "vr") {
          setXrSessionDebug(recordXrTransformSync(debugState.xrSession, nowMs));
        }
        void syncPresence(latestMode, Boolean(livekitRoom && microphoneEnabled));
      }
    }

    syncAvatarPoseRealtime(nowMs);

    if (presenceAccumulator >= 0.12) {
      presenceAccumulator = 0;
      void refreshPresence().catch((error: unknown) => {
        console.error(error);
        const issue = classifyRoomStateError(error);
        applyIssue(issue, {
          degradedMode: "api_fallback",
          roomStateMode: "api_fallback",
          lastRecoveryAction: "presence_refresh_failed",
          roomStateLabel: "Room-state: fallback API"
        });
        void reportDiagnostics("presence_sync_issue");
      });
    }
  }

  renderer.render(scene, camera);

  if (runtimeBootReady) {
    diagnosticsAccumulator += delta;
    if (diagnosticsAccumulator >= 2) {
      diagnosticsAccumulator = 0;
      void reportDiagnostics();
    }
  }
  if (!sceneFrameReadiness.ready && sceneFrameReadiness.frameRendered(renderer.getContext().isContextLost())) {
    if (activeSceneBundleRoot) sceneLoadingStatus.finish(true);
    notifyRoomPluginBootReady();
  }
});

/** The XR menu for this frame; true when it owns the controller ray, so no seat or floor target is resolved. */
function updateXrMenu(frameContext: RuntimeFrameContext): boolean {
  const seated = getCurrentSeatId() !== null;
  const avatarOptions = avatarPicker.options;
  const previousPage = xrMenuState.page;
  const changedLayout = xrMenuView.setPage(previousPage, seated, avatarOptions);
  let ray: THREE.Ray | null = null;
  let hit: ReturnType<typeof resolveXrMenuHit> = null;
  if (xrMenuState.open) {
    ray = resolveRuntimeInteractionRay(getInteractionFrameInput(frameContext, { forceXrAimRay: true }))?.ray ?? null;
    hit = ray ? resolveXrMenuHit(ray, interactionRaycaster, xrMenuView.buttons) : null;
  }
  const step = stepXrMenu(xrMenuState, {
    seated,
    presenting: frameContext.source === "xr",
    menuPressed: frameContext.xr?.menuPressed ?? false,
    confirm: frameContext.intents.confirmInteraction,
    hoveredAction: hit?.action ?? null,
    avatarOptions,
    nowMs: frameContext.nowMs
  });
  xrMenuState = step.state;
  const changedPage = xrMenuState.page !== previousPage;
  if (changedPage) xrMenuView.setPage(xrMenuState.page, seated, avatarOptions);
  if (step.opened) {
    xrMenuView.placeInFront(camera);
    clearInteractionVisuals();
    const head = camera.getWorldPosition(new THREE.Vector3());
    debugState.xrMenu.head = { x: Number(head.x.toFixed(3)), y: Number(head.y.toFixed(3)), z: Number(head.z.toFixed(3)) };
  }
  xrMenuView.setVisible(xrMenuState.open);
  if (xrMenuState.open && (step.opened || changedPage || changedLayout)) {
    debugState.xrMenu.buttons = xrMenuView.buttonCenters();
  }
  const hovered = changedPage ? null : hit?.action ?? null;
  if (xrMenuState.open) {
    const audio = { available: runtimeFlags.audioJoin && (audioMockEnabled || browserMediaCapabilities.audioInput.supported), joined: audioSessionJoined, microphoneEnabled };
    const labels = Object.fromEntries(XR_MENU_ACTIONS.map((action) => [action, t(xrMenuButtonLabel(action, xrMenuState, audio))])) as Record<XrRoomMenuAction, string>;
    xrMenuView.render({
      title: t(xrMenuState.page === "avatars" ? "avatar.choose" : "leave.menuTitle"),
      labels,
      hovered,
      selectedAvatarId: localAvatarController?.selectedAvatarId ?? null,
      armed: xrMenuState.leaveArmedUntilMs !== null,
      ray,
      hitDistance: changedPage ? null : hit?.distance ?? null
    });
  }
  debugState.xrMenu.open = xrMenuState.open;
  debugState.xrMenu.hovered = hovered;
  debugState.xrMenu.leaveArmed = xrMenuState.leaveArmedUntilMs !== null;
  if (step.command) executeXrMenuCommand(step.command);
  return xrMenuState.open || step.command !== null;
}

function executeXrMenuCommand(command: XrMenuCommand): void {
  debugState.xrMenu.lastCommand = command.type;
  if (command.type === "stand") {
    standUpFromCurrentSeat();
  } else if (command.type === "select_avatar") {
    selectLocalAvatarPreset(command.avatarId);
  } else if (command.type === "end_xr_session") {
    // Back to the screen only: the session ends, the room, media and presence stay.
    void currentXrSession?.end().catch(() => undefined);
  } else if (command.type === "leave_space") {
    void leaveSpace();
  } else if (runtimeFlags.audioJoin) {
    void performAudioAction(async ticket => {
      if (!audioSessionJoined) {
        await joinAudio(ticket);
        if (ticket === microphonePublicationOperation.epoch() && audioSessionJoined && !microphoneEnabled) await toggleLocalMute(ticket);
      } else {
        await toggleLocalMute(ticket);
      }
    }, "audio_xr_microphone_failed");
  }
}

async function main(): Promise<void> {
  templatePreferences.setTemplate(await fetchPublicTemplateSettings(apiBaseUrl, roomId));
  joinMutedPreference = templatePreferences.joinMuted();
  joinMutedCheckbox.checked = joinMutedPreference;
  guestJoinMutedCheckbox.checked = templatePreferences.joinMuted(true);
  await waitForGuestOnboardingIfNeeded();
  const grantCode = pendingRoomGrant.code();
  if (grantCode) {
    // A new link wins over an identity left in the tab (it may be revoked); a link this tab already spent
    // falls back to the identity it gave.
    const previousIdentity = roomIdentityTab.identityCredential();
    try {
      if (previousIdentity && await pendingRoomGrant.wasSpent(grantCode)) pendingRoomGrant.clear();
      else {
        const exchanged = await exchangeRoomGrant(apiBaseUrl, roomId, grantCode, displayName);
        roomIdentityTab.rememberIdentity(exchanged.identityCredential);
        roomReturnTab.remember(exchanged.returnUrls);
        await pendingRoomGrant.markSpent(grantCode);
        pendingRoomGrant.clear();
      }
    } catch (error) {
      if (!(error instanceof RuntimeAccessError) || !pendingRoomGrant.retryable(error.reason)) pendingRoomGrant.clear();
      if (!(previousIdentity && error instanceof RuntimeAccessError && error.reason === "grant_invalid")) throw error;
    }
  }
  const pluginTokenRequest = roomPluginTokenBound.begin();
  const boot = await bootRuntime(apiBaseUrl, roomId, navigator.userAgent, {
    participantId,
    displayName,
    requestedRole: query.get("role"),
    inviteToken: query.get("invite"),
    identityCredential: roomIdentityTab.identityCredential(),
    waitingCredential: roomIdentityTab.waitingCredential()
  });
  runtimeSessionGate.assertActive();
  if (boot.identityProtocolVersion === 2) {
    if (!boot.participantId || !boot.identityCredential) throw new Error("invalid_room_identity_admission");
    participantId = boot.participantId;
    seatingController.adoptParticipantId(participantId);
    debugState.participantId = participantId;
    roomIdentityTab.rememberIdentity(boot.identityCredential);
    try { sessionStorage.setItem("vrata.participantId", participantId); } catch { /* tab storage may be disabled */ }
  }
  activeIdentityProtocolVersion = boot.identityProtocolVersion ?? null;
  sessionUpgradeUi.admit(boot.identityProtocolVersion === 2 ? participantId : null);
  startIdentitySessionRenewal(boot.access.expiresInSeconds);
  templatePreferences.setTemplate(boot.templateSettings);
  joinMutedPreference = templatePreferences.joinMuted();
  joinMutedCheckbox.checked = joinMutedPreference;
  notesState.activeNotesScope = templatePreferences.notesScope();
  notesScopeSelect.value = notesState.activeNotesScope;
  debugState.template = { id: boot.template, version: boot.templateVersion ?? null, sceneReleaseId: boot.sceneReleaseId ?? null, integrityRequired: Boolean(boot.sceneIntegrity) };
  spatialAudioServerEnabled = boot.envFlags.spatialAudio;
  spatialAudioRoomEnabled = boot.spatialAudioEnabled;
  runtimeFlags = {
    enterVr: boot.envFlags.enterVr,
    audioJoin: boot.envFlags.audioJoin && boot.voiceEnabled,
    screenShare: boot.envFlags.screenShare && boot.screenShareEnabled,
    roomStateRealtime: boot.envFlags.roomStateRealtime,
    remoteDiagnostics: boot.envFlags.remoteDiagnostics,
    sceneBundles: boot.envFlags.sceneBundles,
    hostControlsEnabled: boot.envFlags.hostControlsEnabled,
    documentsEnabled: boot.envFlags.documentsEnabled,
    notesEnabled: boot.envFlags.notesEnabled && (boot.templateSettings?.notes.enabled ?? true),
    personalRoomsEnabled: boot.envFlags.personalRoomsEnabled,
    remoteBrowserEnabled: boot.envFlags.remoteBrowserEnabled,
    remoteBrowserExperimental: boot.envFlags.remoteBrowserExperimental,
    spatialAudio: spatialAudioServerEnabled && spatialAudioRoomEnabled && spatialAudioQueryEnabled,
    ...resolveAvatarRuntimeFlags(boot)
  };
  if (avatarLegIkQueryOverrideEnabled) {
    runtimeFlags.avatarLegIkEnabled = true;
  }
  debugState.featureFlags = runtimeFlags;
  debugState.personalRoom.enabled = runtimeFlags.personalRoomsEnabled;
  debugState.personalRoom.roomType = boot.roomType;
  debugState.personalRoom.ownerParticipantId = boot.ownerParticipantId ?? null;
  debugState.personalRoom.isOwner = boot.roomType === "personal" && (boot.identityProtocolVersion === 2
    ? boot.isOwner === true : boot.ownerParticipantId === participantId);
  openPersonalRoomButton.hidden = !runtimeFlags.personalRoomsEnabled;
  openPersonalRoomButton.disabled = !runtimeFlags.personalRoomsEnabled;
  if (boot.identityProtocolVersion === 2) roomPluginTokenBound.admit(pluginTokenRequest, boot.access.token, boot.access.expiresInSeconds);
  else roomPluginTokenBound.clear();
  roomStateAccessToken = boot.access.token;
  debugState.access = {
    ...boot.access,
    token: boot.access.token ? "[redacted]" : "",
    lastDeniedPermission: null,
    lastSurfaceCommandAccepted: null
  };
  const verifiedAccess = observeAdmissionRevision(boot.authorityRevision, { participantId: boot.participantId, access: boot.access,
    isOwner: boot.isOwner, guestWhiteboardDraw: boot.guestWhiteboardDraw,
    isRoomAdministrator: boot.isRoomAdministrator, roomAdministratorRevision: boot.roomAdministratorRevision });
  if (verifiedAccess) Object.assign(debugState.access, verifiedAccess);
  initializeMeetingTools();
  meetingNavigation?.configureTemplate(boot.templateSurfaces ?? [], boot.templateSettings?.presentation.surfaceId);
  debugState.avatarPresenceMode = runtimeFlags.avatarLegIkEnabled ? "experimental-leg-ik" : "baseline";
  debugState.roomStateUrl = boot.roomStateUrl;
  debugState.sceneBundleUrl = boot.sceneBundleUrl ?? null;
  debugState.sceneDebug.bundleUrl = boot.sceneBundleUrl ?? null;
  if (boot.sceneBundleUrl && runtimeFlags.sceneBundles && !avatarSandboxEnabled) sceneLoadingStatus.start();
  applyRoomShellBootState({
    boot,
    elements: {
      roomNameEl,
      brandingLineEl,
      guestAccessLineEl
    },
    floorMaterial,
    wallMaterial,
    setRoomStateStatus
  });
  // The catalogue below supplies the room's display name, when available.
  roomTitleEl.removeAttribute("data-i18n");
  roomTitleEl.textContent = boot.templateLabel ?? boot.roomId;
  latestMode = presenceXrMockEnabled ? "vr" : boot.joinMode;
  refreshClientCompatibility();
  await syncPresence(boot.joinMode, false);
  await refreshSessionControl(true);
  if (sessionControlBlocked) return;
  if (!runtimeSessionGate.reason) sessionControlPoller.start();
  roomPluginRuntime.start(activeIdentityProtocolVersion);
  await loadAvailableSpaces(boot.roomId);
  syncNotesAccessUi();
  void loadActiveNote();
  renderDocumentsUi();
  void loadRoomDocuments();
  const avatarCatalogUrl = resolveAvatarCatalogUrl(boot);
  const avatarElements = {
    panelEl: avatarSandboxPanel,
    presetSelectEl: avatarPresetSelect,
    statusEl: avatarSandboxStatusEl
  };
  const avatarReset = resetAvatarSession({
    previousRegistry: avatarSandboxRegistry,
    elements: avatarElements,
    sandboxEntryPoint: avatarCatalogUrl
  });
  disposeLocalAvatarSession();
  avatarPresetSelect.onchange = null;
  if (!avatarSandboxEnabled) {
    avatarSandboxPanel.hidden = true;
  }
  remoteAvatarRuntime.reset(debugState);
  avatarSandboxRegistry = avatarReset.registry;
  debugState.avatarDebug = avatarReset.diagnostics;
  debugState.avatarSnapshot = null;
  debugState.avatarTransportPreview = null;
  setSceneSeatAnchors([], 0);
  sceneAnchorsReady = !boot.sceneBundleUrl;
  roomSeatOccupancy = {};
  releaseCurrentSeatLocally();
  resetAvatarPoseTransportStats();
  if (!effectiveCleanSceneMode) {
    defaultSceneFog = new THREE.Fog(new THREE.Color(boot.theme.accentColor).getHex(), 12, 50);
    scene.fog = defaultSceneFog;
  } else {
    applyCleanSceneMode(true);
  }

  try {
    connectRoomStateWithRetry(boot.roomStateUrl);
  } catch (error) {
    console.error(error);
    roomStateConnected = false;
    debugState.roomStateMode = "api_fallback";
    setRoomStateStatus("Room-state: fallback API");
    void reportDiagnostics("room_state_connect_failed");
  }
  // From here the participant is in the room and may leave it. The rest of the boot loads the avatar and the scene
  // locally and stops at the session check below once leaving has stopped the session.
  if (!sessionControlBlocked) {
    roomEntered = true;
    leaveSpaceButton.disabled = false;
    syncAudioControls();
  }

  if (avatarSandboxEnabled) {
    avatarPresetLabel.textContent = "Avatar Sandbox";
    joinAudioButton.disabled = true;
    leaveAudioButton.disabled = true;
    startShareButton.disabled = true;
    stopShareButton.disabled = true;
    setStatus("Avatar sandbox ready");
    setRoomStateStatus("Room-state: sandbox disabled");
    debugState.avatarDebug = createAvatarLoadingDiagnostics(avatarCatalogUrl);
    const sandboxResult = await startAvatarSandboxSession({
      catalogUrl: avatarCatalogUrl,
      renderer,
      scene,
      previousRegistry: avatarSandboxRegistry,
      elements: avatarElements
    });
    avatarSandboxRegistry = sandboxResult.registry;
    localPoseController.setPose({
      position: sandboxResult.position,
      yaw: sandboxResult.yaw,
      pitch: sandboxResult.pitch
    }, "spawn");
    setFallbackEnvironmentVisible(true);
    debugState.avatarDebug = sandboxResult.diagnostics;
    debugState.avatarSnapshot = null;
    debugState.avatarTransportPreview = null;
    resetAvatarPoseTransportStats();
    setAvatarSandboxStatus(avatarSandboxStatusEl, sandboxResult.statusMessage);
    await reportDiagnostics(sandboxResult.note);
    return;
  }

  if (runtimeFlags.avatarsEnabled) {
    await bootLocalAvatarPresetSession({
      catalogUrl: avatarCatalogUrl,
      preferredAvatarId: query.get("avatar") ?? undefined
    });
  }

  if (boot.sceneBundleUrl && runtimeFlags.sceneBundles) {
    const sceneResult = await startSceneBundleSession({
      scene,
      camera,
      renderer,
      bundleUrl: boot.sceneBundleUrl,
      ...(boot.privateScene ? {privateFile:privateSceneSource(boot.sceneBundleUrl,boot.roomId,boot.privateScene,()=>roomStateAccessToken)} : {}),
      integrity: boot.sceneIntegrity,
      requiredSurfaces: boot.templateSurfaces,
      requestedCleanSceneMode,
      sceneFitEnabled,
      previousSceneDebug: debugState.sceneDebug,
      onLoadStage: sceneLoadingStatus.onLoadStage,
      onAssetProgress: sceneLoadingStatus.onAssetProgress,
      applySceneMaterialDebugMode(root) {
        applySceneMaterialDebugMode(root, sceneMaterialDebugMode);
      },
      applySceneRenderProfile,
      applyCleanSceneMode,
      applySceneDebugFit,
      applySpawnPoint(spawnPoint) {
        sceneEntryPoint = { ...spawnPoint.position };
        applySceneSpawnPoint(localPoseController, spawnPoint);
        updateLocalPositionDebug();
      },
      setFallbackEnvironmentVisible
    });
    activeSceneBundleRoot = sceneResult.activeSceneBundleRoot;
    activeSceneEffects?.dispose();
    activeSceneEffects = sceneResult.effects;
    sceneSwitches.bind(activeSceneEffects, boot.privateScene?.bundleVersionId);
    sceneSoundsButton.hidden = !activeSceneEffects?.hasAudio();
    syncSceneSounds();
    if (activeSceneBundleRoot) sceneFrameReadiness.sceneAttached();
    else sceneLoadingStatus.finish(false);
    const anchors = sceneResult.sceneManifest?.anchors;
    if (activeSceneBundleRoot && anchors?.mirror && !sessionControlBlocked && !spaceLeaving) {
      roomMirror = createRoomMirror(scene, anchors.mirror);
    }
    setSceneSeatAnchors(anchors?.seatAnchors ?? [], anchors?.teleportFloorY ?? 0, anchors?.floorAreas, anchors?.floorLinks);
    configureRuntimeMediaSurfaces(sceneResult.sceneManifest?.mediaSurfaces);
    syncSeatStateFromOccupancy();
    effectiveCleanSceneMode = sceneResult.effectiveCleanSceneMode;
    debugState.sceneBundleState = sceneResult.sceneBundleState;
    debugState.sceneDebug = sceneResult.sceneDebug;
    appendBrandingSuffix(brandingLineEl, sceneResult.brandingSuffix);
    renderSceneAttributions({
      panelEl: sceneAttributionsPanelEl,
      listEl: sceneAttributionsListEl,
      attributions: sceneResult.sceneManifest?.attributions
    });
    if (sceneResult.note) {
      void reportDiagnostics(sceneResult.note);
    }
  } else {
    setSceneSeatAnchors([], 0);
    configureRuntimeMediaSurfaces();
    syncSeatStateFromOccupancy();
  }

  if (boot.roomType === "personal" && debugState.personalRoom.isOwner) {
    if (sessionControlBlocked) return;
    restorePersonalPose(boot.personalState);
    startPersonalStatePersistence({
      roomId: boot.roomId,
      sessionToken: boot.access.token,
      isOwner: debugState.personalRoom.isOwner,
      enabled: runtimeFlags.personalRoomsEnabled
    });
  }

  if (sessionControlBlocked) return;
  applyPostBootControls({
    displayName,
    runtimeFlags: {
      audioJoin: runtimeFlags.audioJoin,
      screenShare: runtimeFlags.screenShare
    },
    canStartScreenShare: debugState.access.canStartScreenShare,
    shareMockEnabled,
    elements: {
      joinAudioButton,
      leaveAudioButton,
      startShareButton
    },
    setStatus,
    setAudioStateDisabled() {
      debugState.audioState = "disabled";
    }
  });
  syncMediaCapabilityControls();
  startShareButton.disabled = !canUseScreenShareControl();
  syncWhiteboardControls();
  syncMarkdownBoardControls();
  stopShareButton.disabled = !canStopLocalScreenShare();

  if (browserMediaCapabilities.rtcPeerConnection && shouldStartPassiveMedia({
    audioJoin: runtimeFlags.audioJoin,
    screenShare: runtimeFlags.screenShare,
    joinMuted: joinMutedPreference,
    audioFault: faultConfig.audio ?? undefined
  })) {
    passiveMediaRequired = transitionPassiveMediaOwnership(passiveMediaRequired, "startup-requested");
    clearMediaRoomIdleDisconnect();
    const audioTicket = microphonePublicationOperation.epoch();
    void ensureMediaRoom().then((room) => {
      if (!isCurrentAudioRoom(room)) return;
      passiveMediaRequired = transitionPassiveMediaOwnership(passiveMediaRequired, "startup-succeeded");
      reconcileMediaRoomIdleDisconnect(room, "passive_media_required");
      if (audioTicket !== microphonePublicationOperation.epoch() || audioActionInFlight || audioSessionJoined || voicePlaybackDisabled) return;
      clearAudioIssue({ key: "status.joinedAs", params: { name: displayName } });
      debugState.audioState = "connected-passive";
      void reportDiagnostics("media_connected_passive");
    }).catch((error: unknown) => {
      passiveMediaRequired = transitionPassiveMediaOwnership(passiveMediaRequired, "startup-failed");
      reconcileMediaRoomIdleDisconnect(livekitRoom, "passive_media_startup_failed_idle");
      if (audioTicket !== microphonePublicationOperation.epoch() || spaceLeaving || sessionControlBlocked || audioActionInFlight || audioSessionJoined) return;
      console.error(error);
      const issue = classifyMediaError(error);
      if (runtimeUiState.issueCode === "room_state_failed" || runtimeUiState.issueCode === "xr_enter_failed" || runtimeUiState.roomStateMode === "api_fallback") {
        runtimeUiState = applyPassiveMediaRecovery({ runtimeUiState, issue });
        debugState.audioState = runtimeUiState.audioState;
        debugState.lastRecoveryAction = runtimeUiState.lastRecoveryAction;
        void reportDiagnostics(issue.diagnosticsNote);
        return;
      }
      applyIssue(issue, {
        degradedMode: "presence_only",
        audioState: "degraded",
        lastRecoveryAction: "media_passive_connect_failed",
        updateStatus: false
      });
      void reportDiagnostics(issue.diagnosticsNote);
    });
  }

  await resolveRuntimeXrSupport();
  // A pause or leave during the capability probe has already stopped this session.
  if (sessionControlBlocked) return;
  vrButton = createControlledVrButton();
  renderer.xr.addEventListener("sessionstart", () => {
    avatarPicker.close();
    currentXrSession = renderer.xr.getSession();
    seatView.reset();
    lastAppliedSeatLockId = null;
    pointerActive = false;
    mobileTouchActive = false;
    mobileTouchVector.x = 0;
    mobileTouchVector.z = 0;
    pointerHoveringScene = false;
    localPoseController.setPitch(0, "xr_session_start");
    if (!getCurrentSeatId()) {
      localPoseController.alignFloorY(interactionFloorY(), "xr_session_start");
    }
    clearInteractionVisuals();
    latestMode = "vr";
    setXrSessionDebug(markXrSessionStarted(debugState.xrSession, performance.now()));
    refreshClientCompatibility();
    updateVrButtonState();
    void syncPresence(latestMode, Boolean(livekitRoom && microphoneEnabled));
    void reportDiagnostics("xr_session_started");
  });
  renderer.xr.addEventListener("sessionend", () => {
    currentXrSession = null;
    seatView.reset();
    lastAppliedSeatLockId = null;
    pointerActive = false;
    clearInteractionVisuals();
    latestMode = presenceXrMockEnabled ? "vr" : resolveJoinMode(navigator.userAgent);
    setXrSessionDebug(markXrSessionEnded(debugState.xrSession, performance.now()));
    refreshClientCompatibility();
    updateVrButtonState();
    void syncPresence(latestMode, Boolean(livekitRoom && microphoneEnabled));
    void reportDiagnostics("xr_session_ended");
  });
  updateVrButtonState();
  if (runtimeFlags.enterVr) {
    document.getElementById("meeting-scene-actions")?.appendChild(vrButton);
  }
  if (runtimeFlags.enterVr && !getEnterVrVisibility(xrSupport, runtimeFlags.enterVr)) {
    const issue = getRuntimeIssue("xr_unavailable");
    if (!runtimeUiState.issueCode) {
      applyIssue(issue, {
        degradedMode: debugState.degradedMode === "none" ? "xr_disabled" : debugState.degradedMode,
        lastRecoveryAction: "xr_path_disabled",
        updateStatus: false
      });
    }
  }

  localBodyMesh = new THREE.Mesh(
    bodyGeometry,
    new THREE.MeshStandardMaterial({ color: 0xffd166, roughness: 0.45, metalness: 0.08 })
  );
  localBodyMesh.position.set(0, 0.92, 0);
  player.add(localBodyMesh);

  localHeadMesh = new THREE.Mesh(
    headGeometry,
    new THREE.MeshStandardMaterial({ color: 0xfff4d6, roughness: 0.3, metalness: 0.05 })
  );
  localHeadMesh.position.set(0, 1.58, 0);
  localHeadMesh.visible = debugEnabled;
  player.add(localHeadMesh);

  await refreshPresence();
  syncAccumulator = 0;
  presenceAccumulator = 0;
  diagnosticsAccumulator = 0;
  runtimeBootReady = !sessionControlBlocked;
  if (runtimeBootReady) offerVrEntryIfChosen();
  notifyRoomPluginBootReady();
  roomPluginAuthor.sync();
  reportRuntimeBootDiagnostics(reportDiagnostics);
}

const sessionUpgradeUi = mountSessionUpgradeUi({
  gate: runtimeSessionGate, roomId, buildId: new URL(import.meta.url).pathname,
  document, storage: () => sessionStorage, reload: () => window.location.reload(), download: downloadBlob,
  getUnsavedNote,
  stopSession(reason) {
    try { disableRuntimeForSessionBlock(reason); }
    finally {
      renderer.setAnimationLoop(null);
      void renderer.xr.getSession()?.end().catch(() => undefined);
    }
  },
  confirmDiscard: () => window.confirm(t("notes.updateWithoutDraft"))
});
onLocaleChange(() => { syncNotesAccessUi(); renderHostControls(); syncRemoteMicStatus(); });

meetingNavigation = createMeetingNavigationRuntime({
  document, selectSurface: selectMediaSurface, authority: peopleAuthority, participantCommands, offlinePresenter, roomAdministrators,
  requestHostAction: (action, target, button) => hostBindings?.request(action, target, button),
  handOffSceneInput(destination) {
    clearRuntimeKeyboardState(keyState);
    if (destination === "scene") {
      // A direct pointerdown on a remote browser can set this before the canvas gains DOM focus.
      debugState.surfaceInput.focusedSurfaceId = null;
    }
    if (document.pointerLockElement) document.exitPointerLock();
  },
  context: () => ({
    admitted: Boolean(roomStateAccessToken), blocked: sessionControlBlocked || Boolean(runtimeSessionGate.reason),
    connected: roomStateConnected, permissions: debugState.access.permissions,
    features: { audio: runtimeFlags.audioJoin, screenShare: runtimeFlags.screenShare || shareMockEnabled,
      documents: roomDocumentsEnabled(), notes: runtimeFlags.notesEnabled, hostControls: runtimeFlags.hostControlsEnabled },
    capabilities: { microphone: audioMockEnabled || browserMediaCapabilities.audioInput.supported,
      screenCapture: shareMockEnabled || browserMediaCapabilities.screenShare.supported, speakerSelection: supportsAudioOutputSelection() },
    audioJoined: audioSessionJoined, audioBusy: audioActionInFlight || audioReconnecting || mediaRoomTransitionInFlight || audioDisabling,
    documentSelected: Boolean(selectedDocument()), documentDisplayable: ["pdf", "image", "video"].includes(selectedDocument()?.metadata?.kind ?? ""),
    canManagePeople: canManageHostControls(),
    selectedSurfaceId: selectedMediaSurfaceId, localParticipantId: participantId,
    toolReasons: meetingToolReasons(),
    physicalSurfaceIds: new Set([...mediaSurfaceViews].filter(([, surface]) => surface.object.visible).map(([id]) => id)),
    surfaces: roomMediaObjects?.surfaces ?? null, objects: roomMediaObjects?.objects ?? {}
  })
});

void main().catch((error: unknown) => {
  if (error instanceof SessionUpgradeError || runtimeSessionGate.reason) return;
  console.error(error);
  if (error instanceof RuntimeAccessError) {
    if (error.waitingCredential) {
      try { roomIdentityTab.rememberWaiting(error.waitingCredential); } catch { /* invalid proof is never stored */ }
    }
    const message = describeRoomAccessError(error);
    if (error.initialIdentityRequired && !roomStateAccessToken) {
      showRoomEnded("identity_invitation_required");
      sessionUpgradeUi.mountRecovery(mustElement("#room-access-recovery"), true);
      roomRecoveryCredential.focus();
    } else showRoomEnded(error.reason);
    setStatus(message);
    guestAccessLineEl.textContent = error.accessRequestId
      ? t("access.request", { message, requestId: error.accessRequestId })
      : message;
    debugState.issueCode = "room_access_denied";
    debugState.issueSeverity = error.status === 202 ? "warn" : "error";
    debugState.degradedMode = "access_denied";
    debugState.lastRecoveryAction = error.requestId ? `access_request:${error.requestId}` : "access_denied";
    return;
  }
  setStatus({ key: "status.bootFailed" });
  void reportDiagnostics("runtime_boot_failed");
});
