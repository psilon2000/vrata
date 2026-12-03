import { hasRoomPermission, type MediaObjectInstance, type MediaSurface, type RoomPermission } from "@vrata/shared-types";
import { sameSurfaceObject, surfaceObjectAddress, type SurfaceObjectAddress } from "./meeting-surface-object.js";
import { DocumentSurfaceFailure } from "../document-surface-transaction.js";

export type MeetingToolIntent = { kind: "board" | "sticky" | "clear-board" | "screen" }
  | { kind: "document"; documentId: string; checksum: string; filename?: string; objectType: string };
export interface MeetingToolContext {
  leaseKey: string;
  blocked: boolean;
  connected: boolean;
  participantId: string;
  permissions: readonly RoomPermission[];
  screenSupported: boolean;
  screenEnabled: boolean;
  documentsEnabled: boolean;
  objectAllowed?(type: string): boolean;
  stopRevisionSupported: boolean;
  whiteboardResumeSupported?: boolean;
  xrActive: boolean;
  selectedSurfaceId: string;
  selectedDocumentId: string | null;
  selectedDocumentChecksum: string | null;
  documents: readonly { documentId: string; checksum: string }[];
  physicalSurfaceIds: ReadonlySet<string>;
  surfaces: Readonly<Record<string, MediaSurface>> | null;
  objects: Readonly<Record<string, MediaObjectInstance>>;
}
export type MeetingToolBlock = "session-unavailable" | "connection-unavailable" | "permission-required" | "capture-unsupported"
  | "tool-disabled" | "document-changed" | "surface-unavailable" | "surface-locked" | "unsupported-content" | "replacement-unsupported" | "already-sharing" | "replacement-unavailable-xr";
export interface MeetingToolPlan {
  intent: MeetingToolIntent;
  leaseKey: string;
  surfaceId: string;
  label: string;
  previous: (SurfaceObjectAddress & { filename?: string }) | null;
  replace: boolean;
  keepsWhiteboardStrokes: boolean;
}
export type MeetingToolDecision = { kind: "blocked"; reason: MeetingToolBlock } | { kind: "ready" | "confirm"; plan: MeetingToolPlan };
const replaceable = new Set(["pdf-presentation", "image-viewer", "video-player", "screen-share", "whiteboard", "markdown-board"]);

function authorize(context: MeetingToolContext, intent: MeetingToolIntent): MeetingToolBlock | null {
  if (context.blocked) return "session-unavailable";
  if (!context.connected) return "connection-unavailable";
  const needed: RoomPermission[] = intent.kind === "board" ? ["surface.create-object", "whiteboard.draw"]
    : intent.kind === "sticky" ? ["surface.create-object", "markdown-board.edit"]
    : intent.kind === "clear-board" ? ["whiteboard.clear"]
    : intent.kind === "screen" ? ["screen-share.start", "surface.create-object"] : ["document.present"];
  if (needed.some(permission => !hasRoomPermission(context.permissions, permission))) return "permission-required";
  if (intent.kind === "screen" && !context.screenSupported) return "capture-unsupported";
  if (intent.kind === "screen" && !context.screenEnabled || intent.kind === "document" && !context.documentsEnabled) return "tool-disabled";
  if (intent.kind === "document" && !context.documents.some(document => document.documentId === intent.documentId && document.checksum === intent.checksum)) return "document-changed";
  return null;
}

function intentType(intent: MeetingToolIntent): string {
  if (intent.kind === "document") return intent.objectType;
  if (intent.kind === "screen") return "screen-share";
  return intent.kind === "sticky" ? "markdown-board" : "whiteboard";
}

export function planMeetingTool(context: MeetingToolContext, intent: MeetingToolIntent): MeetingToolDecision {
  const denial = authorize(context, intent); if (denial) return { kind: "blocked", reason: denial };
  if (intent.kind === "document" && (context.selectedDocumentId !== intent.documentId || context.selectedDocumentChecksum !== intent.checksum)) return { kind: "blocked", reason: "document-changed" };
  const objectType = intentType(intent);
  if (context.objectAllowed?.(objectType) === false) return { kind: "blocked", reason: "tool-disabled" };
  const surface = context.surfaces?.[context.selectedSurfaceId];
  if (!surface || !context.physicalSurfaceIds.has(context.selectedSurfaceId) || surface.visible === false
    || !surface.allowedObjectTypes.includes(objectType)) return { kind: "blocked", reason: "surface-unavailable" };
  if (surface.lockedByParticipantId && surface.lockedByParticipantId !== context.participantId) return { kind: "blocked", reason: "surface-locked" };
  const previous = surface.activeObjectId ? context.objects[surface.activeObjectId] : null;
  if (surface.activeObjectId && (!previous || previous.surfaceId !== surface.surfaceId)) return { kind: "blocked", reason: "surface-unavailable" };
  if (previous && !replaceable.has(previous.type)) return { kind: "blocked", reason: "unsupported-content" };
  if (previous?.type === "screen-share" && intent.kind === "screen" && previous.ownerParticipantId === context.participantId) return { kind: "blocked", reason: "already-sharing" };
  if (intent.kind === "clear-board" && previous?.type !== objectType) return { kind: "blocked", reason: "surface-unavailable" };
  const replace = Boolean(previous && (previous.type !== objectType || intent.kind === "screen"));
  if ((!previous || replace) && !hasRoomPermission(context.permissions, "surface.create-object")) return { kind: "blocked", reason: "permission-required" };
  if (replace && !hasRoomPermission(context.permissions, "surface.stop-object")) return { kind: "blocked", reason: "permission-required" };
  if (replace && !context.stopRevisionSupported) return { kind: "blocked", reason: "replacement-unsupported" };
  if (replace && context.xrActive) return { kind: "blocked", reason: "replacement-unavailable-xr" };
  const state = previous?.state as { filename?: string } | null;
  const named = state?.filename ?? undefined;
  if (replace && previous && (
    (previous.type === "screen-share" && !hasRoomPermission(context.permissions, "screen-share.stop"))
    || (["pdf-presentation", "image-viewer", "video-player"].includes(previous.type) && !hasRoomPermission(context.permissions, "document.present"))
  )) return { kind: "blocked", reason: "permission-required" };
  const plan: MeetingToolPlan = { intent: { ...intent }, leaseKey: context.leaseKey, surfaceId: surface.surfaceId,
    label: surface.label ?? surface.surfaceId, replace, keepsWhiteboardStrokes: previous?.type === "whiteboard" && context.whiteboardResumeSupported === true,
    previous: previous ? { ...surfaceObjectAddress(previous), filename: named } : null };
  return { kind: replace || intent.kind === "clear-board" || Boolean(previous && intent.kind === "document") ? "confirm" : "ready", plan };
}

export interface MeetingToolTransitionState {
  phase: "idle" | "confirm" | "capturing" | "preparing" | "stopping" | "starting";
  plan: MeetingToolPlan | null;
  message: string | null;
  messageSurface?: string;
  afterStop?: boolean;
}
export class MeetingToolTransitionError extends Error {
  constructor(readonly code: "context-changed" | "surface-changed" | "capture-ended" | "stop-unconfirmed" | "start-unconfirmed") {
    super(code); this.name = "MeetingToolTransitionError";
  }
}

/** Owns only tool intent/confirmation/capture lifetime. Existing action owners
 * retain network publication, document compensation and scene rendering. */
export function createMeetingToolTransition<Screen extends { assertActive(): void }>(input: {
  current(): MeetingToolContext;
  capture(plan: MeetingToolPlan): Promise<MediaStream>;
  prepareScreen?(plan: MeetingToolPlan, stream: MediaStream): Promise<Screen | void>;
  stop(plan: MeetingToolPlan, assertActive: () => void, markStopped: () => void, assertContext: () => void): Promise<{ accepted: boolean; blockedReason?: string | null }>;
  start(plan: MeetingToolPlan, stream: MediaStream | undefined, assertActive: () => void, markStopped: () => void, screen: Screen | void): Promise<boolean>;
  changed(state: MeetingToolTransitionState): void;
  failed?(error: unknown, plan: MeetingToolPlan): void;
}) {
  let generation = 0, running = false, captured: MediaStream | undefined;
  let leaseKey: string | undefined;
  let state: MeetingToolTransitionState = { phase: "idle", plan: null, message: null };
  const publish = (phase: MeetingToolTransitionState["phase"], plan: MeetingToolPlan | null, message: string | null = null, messageSurface?: string, afterStop?: boolean) => {
    state = { phase, plan, message, ...(messageSurface ? { messageSurface, afterStop } : {}) }; input.changed(state);
  };
  const dispose = (stream: MediaStream | undefined) => {
    for (const track of stream?.getTracks() ?? []) try { track.stop(); } catch { /* Finish stopping the rest of this owned capture. */ }
  };
  function invalidate(message = "context-changed"): void {
    generation++; dispose(captured); captured = undefined;
    if (!running && state.phase === "confirm") publish("idle", null, message);
  }
  function sync(): void {
    const current = input.current();
    const next = JSON.stringify([current.leaseKey, current.selectedSurfaceId, current.selectedDocumentId, current.selectedDocumentChecksum]);
    const previous = leaseKey; leaseKey = next;
    if (previous !== undefined && next !== previous && (state.plan || running)) invalidate();
    if (!running && state.phase === "confirm" && state.plan) {
      const plan = state.plan;
      try { checkPrevious(plan); } catch { invalidate("surface-changed"); }
    }
  }
  function checkContext(plan: MeetingToolPlan, current: MeetingToolContext): void {
    if (plan.leaseKey !== current.leaseKey || plan.surfaceId !== current.selectedSurfaceId
      || authorize(current, plan.intent)) throw new MeetingToolTransitionError("context-changed");
    if (plan.replace && (!current.stopRevisionSupported || current.xrActive)) throw new MeetingToolTransitionError("context-changed");
    if (plan.keepsWhiteboardStrokes && !current.whiteboardResumeSupported) throw new MeetingToolTransitionError("context-changed");
    const surface = current.surfaces?.[plan.surfaceId];
    const type = intentType(plan.intent);
    if (current.objectAllowed?.(type) === false) throw new MeetingToolTransitionError("context-changed");
    if (!surface || !current.physicalSurfaceIds.has(plan.surfaceId) || surface.visible === false || !surface.allowedObjectTypes.includes(type)
      || surface.lockedByParticipantId && surface.lockedByParticipantId !== current.participantId) throw new MeetingToolTransitionError("surface-changed");
  }
  function checkPrevious(plan: MeetingToolPlan): void {
    const current = input.current(), id = current.surfaces?.[plan.surfaceId]?.activeObjectId ?? null;
    const previous = id ? current.objects[id] : null;
    if (id !== (plan.previous?.objectId ?? null) || !sameSurfaceObject(plan.previous, previous ?? null)) throw new MeetingToolTransitionError("surface-changed");
  }
  async function execute(plan: MeetingToolPlan): Promise<void> {
    if (running) return;
    running = true; const ticket = generation;
    let owned: MediaStream | undefined, transferred = false;
    let screen: Screen | void = undefined;
    let stoppedPrevious = false;
    const markStopped = () => { stoppedPrevious = true; };
    const assertContext = () => checkContext(plan, input.current());
    const assertActive = () => {
      sync();
      if (ticket !== generation) throw new MeetingToolTransitionError("context-changed");
      assertContext();
      if (captured && !captured.getVideoTracks().some(track => track.readyState === "live")) throw new MeetingToolTransitionError("capture-ended");
      screen?.assertActive();
    };
    try {
      assertActive(); checkPrevious(plan);
      if (plan.intent.kind === "screen") {
        publish("capturing", plan);
        // No network await may precede this call from the user's click.
        owned = await input.capture(plan); captured = owned;
        assertActive(); checkPrevious(plan);
        if (input.prepareScreen) {
          publish("preparing", plan); assertActive();
          screen = await input.prepareScreen(plan, owned);
          assertActive(); checkPrevious(plan);
        }
      }
      if (plan.replace && plan.intent.kind !== "document") {
        publish("stopping", plan); assertActive(); checkPrevious(plan);
        const stopped = await input.stop(plan, assertActive, markStopped, assertContext);
        if (!stopped.accepted) throw new MeetingToolTransitionError(["revision-mismatch", "missing-object", "object-surface-mismatch"].includes(stopped.blockedReason ?? "") ? "surface-changed" : "stop-unconfirmed");
        markStopped();
        assertActive();
        if (input.current().surfaces?.[plan.surfaceId]?.activeObjectId) throw new MeetingToolTransitionError("surface-changed");
      }
      publish("starting", plan); assertActive();
      if (!plan.replace || plan.intent.kind === "document") checkPrevious(plan);
      const started = await input.start(plan, owned, assertActive, markStopped, screen);
      if (!started) { assertActive(); throw new MeetingToolTransitionError("start-unconfirmed"); }
      // A successful owner has committed the operation and owns its lifecycle.
      // Later room changes must not turn that commit into a capture rollback.
      transferred = true;
      if (captured === owned) captured = undefined;
      publish("idle", null);
    } catch (error) {
      input.failed?.(error, plan);
      const name = error && typeof error === "object" && "name" in error ? error.name : null;
      const message = error instanceof MeetingToolTransitionError || error instanceof DocumentSurfaceFailure ? error.code
        : state.phase === "capturing" && (name === "NotAllowedError" || name === "AbortError") ? "capture-cancelled" : "operation-unconfirmed";
      publish("idle", null, message, plan.label, stoppedPrevious);
    } finally {
      if (!transferred) dispose(owned);
      if (captured === owned) captured = undefined;
      running = false;
      input.changed(state);
    }
  }
  function request(intent: MeetingToolIntent): Promise<void> {
    sync(); if (running || state.phase === "confirm") return Promise.resolve();
    const decision = planMeetingTool(input.current(), intent);
    if (decision.kind === "blocked") { publish("idle", null, decision.reason); return Promise.resolve(); }
    if (decision.kind === "confirm") { publish("confirm", decision.plan); return Promise.resolve(); }
    return execute(decision.plan);
  }
  function confirm(): Promise<void> {
    const plan = state.phase === "confirm" ? state.plan : null;
    if (!plan) return Promise.resolve();
    return execute(plan);
  }
  const invalidateScreen = () => { if (state.plan?.intent.kind === "screen") invalidate(); };
  return { request, confirm, sync, invalidate, invalidateScreen, cancel: () => invalidate("cancelled"),
    hasLocalCapture: () => Boolean(captured?.getTracks().some(track => track.readyState === "live")),
    busy: () => running, snapshot: () => state };
}
