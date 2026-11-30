import { SCREEN_SHARE_OBJECT_TYPE, REMOTE_BROWSER_OBJECT_TYPE, type MediaObjectInstance, type RoomMediaObjectsState } from "@vrata/shared-types";
import { isDocumentSurfaceType } from "../document-surface-transaction.js";
import { currentLocale, onLocaleChange, t } from "../i18n/i18n.js";
import { surfaceObjectAddress, type SurfaceObjectAddress } from "./meeting-surface-object.js";
import { meetingContentLabel, meetingToolMessage } from "./meeting-tool-ui.js";

export interface ShowAddress extends SurfaceObjectAddress {
  session: string;
}

export function isRoomShow(object: MediaObjectInstance): boolean {
  return isDocumentSurfaceType(object.type) || object.type === SCREEN_SHARE_OBJECT_TYPE || object.type === REMOTE_BROWSER_OBJECT_TYPE;
}

export function createMeetingActiveShows(input: {
  document: Document;
  state(): RoomMediaObjectsState | null;
  visible(surfaceId: string): boolean;
  participantId(): string;
  participantName(participantId: string): string | undefined;
  session(): string;
  canStop(object: MediaObjectInstance): boolean;
  stop(address: ShowAddress): Promise<void>;
  focusFallback(): void;
}) {
  const root = input.document.querySelector<HTMLDetailsElement>("#meeting-active-shows")!;
  const summary = root.querySelector("summary")!;
  const list = input.document.getElementById("meeting-active-shows-list")!;
  const status = input.document.getElementById("meeting-show-stop-status")!;
  let last = "", lastStatus: { code: string; label: string } | null = null;
  let statusSession: string | null = null;
  const refreshStatus = () => {
    status.textContent = lastStatus ? t("meeting.show.addressed", { surface: lastStatus.label, message: meetingToolMessage(lastStatus.code) }) : "";
  };
  const unsubscribe = onLocaleChange(() => { sync(); refreshStatus(); });
  function sync() {
    const snapshot = input.state(), session = input.session();
    if (statusSession !== session && lastStatus) {
      lastStatus = null;
      refreshStatus();
    }
    const shows = Object.values(snapshot?.surfaces ?? {}).flatMap(surface => {
      if (!surface.activeObjectId || surface.visible === false || !input.visible(surface.surfaceId)) return [];
      const object = snapshot?.objects[surface.activeObjectId];
      if (!object || object.surfaceId !== surface.surfaceId || !isRoomShow(object) || object.status !== "active") return [];
      const own = object.ownerParticipantId === input.participantId();
      const title = meetingContentLabel(object.type, (object.state as { filename?: string | null }).filename);
      return [{ address: { ...surfaceObjectAddress(object), session }, label: surface.label ?? surface.surfaceId, title,
        owner: own ? t("meeting.show.mine") : input.participantName(object.ownerParticipantId) ?? t("meeting.show.other"),
        stop: own && input.canStop(object) }];
    });
    const signature = JSON.stringify([currentLocale(), shows]);
    if (signature === last) return;
    last = signature;
    const focusSurface = (input.document.activeElement as HTMLElement | null)?.dataset.stopSurface;
    const focusInside = root.contains(input.document.activeElement);
    root.hidden = shows.length === 0;
    summary.textContent = t("meeting.show.count", { count: shows.length });
    list.replaceChildren(...shows.map(({ address, label, title, owner, stop }) => {
      const row = input.document.createElement("li");
      row.dataset.surfaceId = address.surfaceId;
      const heading = input.document.createElement("strong");
      heading.textContent = label;
      const description = input.document.createElement("span");
      description.textContent = `${title} · ${owner}`;
      row.append(heading, description);
      if (stop) {
        const button = input.document.createElement("button");
        button.type = "button";
        button.dataset.stopSurface = address.surfaceId;
        button.textContent = t("meeting.show.stopMine");
        button.setAttribute("aria-label", t("meeting.show.stopOn", { surface: label }));
        button.addEventListener("click", () => { void input.stop(address); });
        row.append(button);
      }
      return row;
    }));
    if (root.hidden && focusInside) input.focusFallback();
    else if (focusSurface) {
      const next = Array.from(list.querySelectorAll("button")).find(button => button.dataset.stopSurface === focusSurface);
      (next ?? summary).focus({ preventScroll: true });
    }
  }
  return {
    sync,
    report(code: string, label: string, session: string) {
      if (input.session() !== session) return;
      lastStatus = { code, label };
      statusSession = session;
      refreshStatus();
    },
    dispose: unsubscribe
  };
}
