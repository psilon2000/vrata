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
  "video-player": "meeting.replace.video", "whiteboard": "meeting.replace.board", "markdown-board": "meeting.replace.sticky"
};
const safeLabel = (value: string) => value.replace(/[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, " ").trim().slice(0, 80) || t("nav.surfaceFallback");
export function meetingToolMessage(code: string): string {
  const key = Object.hasOwn(messageKeys, code) ? messageKeys[code] : undefined;
  return t(key ?? "meeting.transition.operation-unconfirmed");
}

export function createMeetingToolUi(input: { document: Document; confirm(): Promise<void>; cancel(): void; restoreFocus(initiator: HTMLElement | null): void }) {
  const document = input.document;
  const dialog = document.querySelector<HTMLDialogElement>("#meeting-replace-dialog")!;
  const explanation = document.getElementById("meeting-replace-explanation")!;
  const confirm = document.querySelector<HTMLButtonElement>("#meeting-replace-confirm")!;
  const cancel = document.querySelector<HTMLButtonElement>("#meeting-replace-cancel")!;
  const status = document.getElementById("meeting-transition-status")!;
  let restoreFocus: HTMLElement | null = null;
  let confirming = false;
  let statusState: MeetingToolTransitionState | null = null;
  const updateStatus = (state: MeetingToolTransitionState) => {
    const key = phaseKeys[state.phase];
    const text = state.message ? meetingToolMessage(state.message) : key ? t(key) : "";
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
        const old = t(contentNames[state.plan.previous?.type ?? ""] ?? "meeting.replace.content");
        const next = t(state.plan.intent.kind === "board" ? "meeting.replace.board" : state.plan.intent.kind === "screen" ? "meeting.replace.share" : "meeting.replace.document");
        const replacesBoard = state.plan.previous?.type === "markdown-board" || state.plan.previous?.type === "whiteboard";
        const boardMessage = state.plan.keepsWhiteboardStrokes
          ? t("meeting.replace.keepStrokes")
          : replacesBoard ? t("meeting.replace.removeStrokes") : "";
        explanation.textContent = t("meeting.replace.question", { old, next, surface: safeLabel(state.plan.label) }) + boardMessage;
        confirm.textContent = t(state.plan.intent.kind === "screen" ? "meeting.replace.chooseScreen" : "meeting.replace.confirm");
        if (!dialog.open) { restoreFocus = document.activeElement as HTMLElement | null; dialog.showModal(); cancel.focus(); }
      } else if (dialog.open) { dialog.close(); restore(); }
      statusState = state;
      updateStatus(state);
      status.setAttribute("aria-busy", ["capturing", "preparing", "stopping", "starting"].includes(state.phase) ? "true" : "false");
    }
  };
}
