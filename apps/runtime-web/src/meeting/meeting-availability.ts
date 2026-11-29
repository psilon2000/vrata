import { hasRoomPermission, type MediaObjectInstance, type MediaSurface, type RoomPermission } from "@vrata/shared-types";
import { t } from "../i18n/i18n.js";

export interface MeetingAvailabilityContext {
  admitted: boolean;
  blocked: boolean;
  connected: boolean;
  permissions: readonly RoomPermission[];
  features: { audio: boolean; screenShare: boolean; documents: boolean; notes: boolean; hostControls: boolean };
  capabilities: { microphone: boolean; screenCapture: boolean; speakerSelection: boolean };
  audioJoined: boolean;
  audioBusy: boolean;
  documentSelected: boolean;
  documentDisplayable: boolean;
  canManagePeople: boolean;
  participantSelected: boolean;
  selectedSurfaceId: string;
  localParticipantId: string;
  physicalSurfaceIds: ReadonlySet<string>;
  surfaces: Readonly<Record<string, MediaSurface>> | null;
  objects: Readonly<Record<string, MediaObjectInstance>>;
  toolReasons?: Partial<Record<"start-share" | "start-whiteboard", string>>;
}

const actions = {
  "join-audio": { permission: "audio.join", feature: "audio", capability: "microphone" },
  "toggle-mute": { permission: "audio.join", feature: "audio", joined: true },
  "speaker-select": { feature: "audio", capability: "speakerSelection" },
  "document-upload-button": { permission: "document.upload", feature: "documents" },
  "document-download-button": { permission: "document.download", feature: "documents", document: "any" },
  "document-surface-button": { permission: "document.present", feature: "documents", document: "display", realtime: true },
  "document-delete-button": { permission: "document.delete", feature: "documents", document: "any" },
  "start-share": { permission: "screen-share.start", feature: "screenShare", capability: "screenCapture", realtime: true, empty: "screen-share" },
  "stop-share": { permission: "screen-share.stop", realtime: true, active: "screen-share", own: true },
  "start-whiteboard": { permission: "surface.create-object", realtime: true, empty: "whiteboard" },
  "draw-whiteboard": { permission: "whiteboard.draw", realtime: true, active: "whiteboard" },
  "clear-whiteboard": { permission: "whiteboard.clear", realtime: true, active: "whiteboard" },
  "stop-whiteboard": { permission: "surface.stop-object", realtime: true, active: "whiteboard" },
  "start-markdown-board": { permission: "surface.create-object", realtime: true, empty: "markdown-board" },
  "notes-editor": { permission: "notes.edit", feature: "notes" },
  "grant-presenter": { feature: "hostControls", manager: true, participant: true },
  "revoke-presenter": { feature: "hostControls", manager: true, participant: true },
  "remove-participant": { feature: "hostControls", manager: true, participant: true },
  "transfer-host": { feature: "hostControls", manager: true, participant: true }
} as const;
export type MeetingAction = keyof typeof actions;
export const MEETING_ACTIONS = Object.freeze(Object.keys(actions) as MeetingAction[]);
type Definition = {
  permission?: RoomPermission;
  feature?: keyof MeetingAvailabilityContext["features"];
  capability?: keyof MeetingAvailabilityContext["capabilities"];
  joined?: boolean; document?: "any" | "display"; realtime?: boolean;
  empty?: string; active?: string; own?: boolean; manager?: boolean; participant?: boolean;
};

/** The existing action producer owns hidden/disabled. This is an explanation, never a permission grant. */
export function meetingActionReason(action: MeetingAction, producer: { disabled: boolean; hidden: boolean }, context: MeetingAvailabilityContext): string | null {
  if (!producer.disabled && !producer.hidden) return null;
  if (context.blocked) return t("nav.surfaceBlocked");
  if (!context.admitted) return t("meeting.reason.join");
  const definition: Definition = actions[action];
  if (definition.feature && !context.features[definition.feature]) return t("meeting.reason.disabled");
  if (definition.manager && !context.canManagePeople) return t("meeting.reason.manager");
  if (definition.permission && !hasRoomPermission(context.permissions, definition.permission)) {
    if (action === "notes-editor") return t("meeting.reason.notesView");
    if (action === "draw-whiteboard") return t("meeting.reason.boardView");
    if (action === "document-download-button") return t("meeting.reason.download");
    if (action === "document-delete-button") return t("meeting.reason.delete");
    return t("meeting.reason.present");
  }
  if (definition.capability && !context.capabilities[definition.capability]) {
    return t(definition.capability === "screenCapture" ? "meeting.reason.screenCapture"
      : definition.capability === "speakerSelection" ? "meeting.reason.speakerSelection" : "meeting.reason.microphone");
  }
  if (definition.realtime && !context.connected) return t("meeting.reason.offline");
  if (definition.joined && !context.audioJoined) return t("meeting.reason.joinAudio");
  if (definition.document && !context.documentSelected) return t("meeting.reason.document");
  if (definition.document === "display" && !context.documentDisplayable) return t("meeting.reason.displayable");
  if ((action === "start-share" || action === "start-whiteboard") && context.toolReasons?.[action]) return context.toolReasons[action]!;
  if (definition.empty || definition.active) {
    const surface = context.surfaces?.[context.selectedSurfaceId];
    if (!surface || !context.physicalSurfaceIds.has(context.selectedSurfaceId)) return t("meeting.reason.loadingSurfaces");
    if (surface.visible === false) return t("meeting.reason.hiddenSurface");
    if (definition.empty && !surface.allowedObjectTypes.includes(definition.empty)) return t("meeting.reason.incompatibleSurface");
    if (definition.empty && surface.lockedByParticipantId && surface.lockedByParticipantId !== context.localParticipantId) return t("meeting.reason.lockedSurface");
    if (definition.empty && surface.activeObjectId) return t("meeting.reason.occupiedSurface");
    const object = surface.activeObjectId ? context.objects[surface.activeObjectId] : null;
    if (definition.active && object?.type !== definition.active) return t(definition.active === "whiteboard" ? "meeting.reason.noBoard" : "meeting.reason.noShare");
    if (definition.own && object?.ownerParticipantId !== context.localParticipantId) return t("meeting.reason.noOwnShare");
  }
  if (definition.participant && !context.participantSelected) return t("meeting.reason.participant");
  if ((definition.feature === "audio" || definition.joined) && context.audioBusy) return t("meeting.reason.audioBusy");
  return t("meeting.reason.busy");
}
