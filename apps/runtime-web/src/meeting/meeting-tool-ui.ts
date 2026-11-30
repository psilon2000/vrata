import type { MeetingToolTransitionState } from "./meeting-tool-transition.js";
import { onLocaleChange, t, type MessageKey } from "../i18n/i18n.js";

const messageKeys: Partial<Record<string, MessageKey>> = {
  "session-unavailable": "meeting.transition.session-unavailable",
  "connection-unavailable": "meeting.transition.connection-unavailable",
  "permission-required": "meeting.transition.permission-required",
  "capture-unsupported": "meeting.transition.capture-unsupported",
  "tool-disabled": "meeting.transition.tool-disabled",
  "document-changed": "meeting.transition.document-changed",
  "surface-unavailable": "meeting.transition.surface-unavailable",
  "surface-locked": "meeting.transition.surface-locked",
  "unsupported-content": "meeting.transition.unsupported-content",
  "replacement-unsupported": "meeting.transition.replacement-unsupported",
  "replacement-unavailable-xr": "meeting.transition.replacement-unavailable-xr",
  "already-sharing": "meeting.transition.already-sharing",
  "context-changed": "meeting.transition.context-changed",
  "surface-changed": "meeting.transition.surface-changed",
  "capture-ended": "meeting.transition.capture-ended",
  "capture-cancelled": "meeting.transition.capture-cancelled",
  "stop-unconfirmed": "meeting.transition.stop-unconfirmed",
  "stop-rejected": "meeting.transition.stop-rejected",
  "guard-unavailable": "meeting.transition.guard-unavailable",
  "file-on-other-surface": "meeting.transition.file-on-other-surface",
  "document-rejected": "meeting.transition.document-rejected",
  "outcome-unknown": "meeting.transition.outcome-unknown",
  "document-current": "meeting.transition.document-current",
  "stopped-binding-unconfirmed": "meeting.transition.stopped-binding-unconfirmed",
  "show-stopped": "meeting.transition.show-stopped",
  "capture-local-only": "meeting.transition.capture-local-only",
  "start-unconfirmed": "meeting.transition.start-unconfirmed",
  cancelled: "meeting.transition.cancelled"
};
const phaseKeys: Record<MeetingToolTransitionState["phase"], MessageKey | null> = {
  idle: null,
  confirm: "meeting.transition.confirm",
  capturing: "meeting.transition.capturing",
  preparing: "meeting.transition.preparing",
  stopping: "meeting.transition.stopping",
  starting: "meeting.transition.starting"
};
const contentNames: Record<string, MessageKey> = {
  "pdf-presentation": "meeting.replace.pdf", "screen-share": "meeting.replace.share", "image-viewer": "meeting.replace.image",
  "video-player": "meeting.replace.video", "whiteboard": "meeting.replace.board", "markdown-board": "meeting.replace.sticky",
  "remote-browser": "meeting.replace.browser"
};
const safeLabel = (value: string) => value.replace(/[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, " ").trim().slice(0, 100);
export function meetingContentLabel(type: string, filename?: string | null): string {
  const kind = t(Object.hasOwn(contentNames, type) ? contentNames[type] : "meeting.replace.content");
  return filename ? `${kind}: ${safeLabel(filename)}` : kind;
}
export function meetingToolMessage(code: string): string {
  const key = Object.hasOwn(messageKeys, code) ? messageKeys[code] : undefined;
  return t(key ?? "meeting.transition.operation-unconfirmed");
}

export function createMeetingToolUi(input: { document: Document; participantName?(id: string): string | undefined;
  confirm(): Promise<void>; cancel(): void; restoreFocus(initiator: HTMLElement | null): void }) {
  const document = input.document;
  const dialog = document.querySelector<HTMLDialogElement>("#meeting-replace-dialog")!;
  const title = document.getElementById("meeting-replace-title")!;
  const explanation = document.getElementById("meeting-replace-explanation")!;
  const confirm = document.querySelector<HTMLButtonElement>("#meeting-replace-confirm")!;
  const cancel = document.querySelector<HTMLButtonElement>("#meeting-replace-cancel")!;
  const status = document.getElementById("meeting-transition-status")!;
  let restoreFocus: HTMLElement | null = null;
  let confirming = false;
  let statusState: MeetingToolTransitionState | null = null;
  const updateStatus = (state: MeetingToolTransitionState) => {
    const key = phaseKeys[state.phase];
    let text = state.message ? meetingToolMessage(state.message) : key ? t(key) : "";
    if (state.messageSurface) {
      text = state.afterStop && state.message !== "document-current" && state.message !== "stopped-binding-unconfirmed"
        ? t("meeting.transition.afterStop", { surface: safeLabel(state.messageSurface), message: text })
        : t("meeting.show.addressed", { surface: safeLabel(state.messageSurface), message: text });
    }
    if (status.textContent !== text) status.textContent = text;
  };
  onLocaleChange(() => {
    if (statusState) updateStatus(statusState);
  });
  const restore = () => {
    input.restoreFocus(restoreFocus);
    restoreFocus = null;
  };
  confirm.addEventListener("click", () => { void input.confirm(); });
  cancel.addEventListener("click", input.cancel);
  dialog.addEventListener("cancel", event => { event.preventDefault(); input.cancel(); });
  dialog.addEventListener("keydown", event => {
    if (event.key !== "Tab") return;
    if (!event.shiftKey && document.activeElement === confirm) { event.preventDefault(); cancel.focus(); }
    else if (event.shiftKey && document.activeElement === cancel) { event.preventDefault(); confirm.focus(); }
  });
  dialog.addEventListener("close", () => {
    if (confirming && !dialog.open) { input.cancel(); restore(); }
  });
  return {
    render(state: MeetingToolTransitionState) {
      confirming = state.phase === "confirm";
      if (state.phase === "confirm" && state.plan) {
        const { intent, previous, label, replace } = state.plan;
        const clear = intent.kind === "clear-board";
        const owner = previous && input.participantName?.(previous.ownerParticipantId);
        const old = meetingContentLabel(previous?.type ?? "", previous?.filename) + (owner ? ` · ${safeLabel(owner)}` : "");
        const next = intent.kind === "document" ? meetingContentLabel(intent.objectType, intent.filename)
          : meetingContentLabel(intent.kind === "sticky" ? "markdown-board" : intent.kind === "screen" ? "screen-share" : "whiteboard");
        const replacesBoard = previous?.type === "markdown-board" || previous?.type === "whiteboard";
        const boardMessage = state.plan.keepsWhiteboardStrokes
          ? t("meeting.replace.keepStrokes")
          : replacesBoard ? t("meeting.replace.removeStrokes") : "";
        const surface = safeLabel(label) || t("nav.surfaceFallback");
        title.textContent = t(clear ? "meeting.board.clearTitle" : "meeting.replace.title");
        explanation.textContent = clear ? t("meeting.board.clearExplanation", { surface })
          : t(replace ? "meeting.replace.question" : "meeting.replace.selectQuestion", { old, next, surface }) + boardMessage;
        confirm.textContent = t(clear ? "meeting.board.clear" : intent.kind === "screen" ? "meeting.replace.chooseScreen"
          : replace ? "meeting.replace.confirm" : "meeting.replace.select");
        if (!dialog.open) { restoreFocus = document.activeElement as HTMLElement | null; dialog.showModal(); cancel.focus(); }
      } else if (dialog.open) { dialog.close(); restore(); }
      statusState = state;
      updateStatus(state);
      status.setAttribute("aria-busy", ["capturing", "preparing", "stopping", "starting"].includes(state.phase) ? "true" : "false");
    }
  };
}
