import { IMAGE_VIEWER_OBJECT_TYPE, PDF_PRESENTATION_OBJECT_TYPE, SCREEN_SHARE_OBJECT_TYPE, VIDEO_PLAYER_OBJECT_TYPE, WHITEBOARD_OBJECT_TYPE, type RoomTemplateSurface } from "@vrata/shared-types";
import { MEETING_ACTIONS, meetingActionReason, type MeetingAction, type MeetingAvailabilityContext } from "./meeting-availability.js";
import { currentLocale, onLocaleChange, t, type MessageKey } from "../i18n/i18n.js";
import type { RuntimeRoomAdministrator } from "../index.js";
import { buildMeetingPeople, meetingDisplayName, meetingPersonRole, meetingRoleLabel, type MeetingPerson, type MeetingPersonInput, type MeetingPeopleAuthority, type HostAction, type ParticipantAction } from "./meeting-people.js";
import { resolveMeetingSurfaceTarget } from "./meeting-surface-target.js";
import { createMeetingWorkspace, isMeetingActionHidden, requireMeetingElement, type HandOffSceneInput } from "./meeting-workspace.js";

const sections = ["audio", "present", "board", "notes", "people"] as const;
type Section = typeof sections[number];
const actionSection = (action: MeetingAction): Section => action === "notes-editor" ? "notes"
  : ["join-audio", "leave-audio", "speaker-select"].includes(action) ? "audio"
    : ["start-whiteboard", "draw-whiteboard", "clear-whiteboard", "stop-whiteboard", "start-markdown-board"].includes(action) ? "board"
      : "present";

const text = (element: HTMLElement, value: string) => { if (element.textContent !== value) element.textContent = value; };
const label = (value = "") => value.replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, 80) || t("nav.surfaceFallback");
const audioLabels: Record<MeetingPerson["audio"], MessageKey> = {
  "Mic on": "nav.audioOn", Muted: "nav.audioMuted", "Audio connected": "nav.audioConnected", "Not in audio": "nav.audioOff"
};

/** Owns navigation and explanations only. Existing action producers retain their
 * disabled/hidden/title attributes and all authoritative network/media behavior. */
export function createMeetingNavigationRuntime(input: {
  document: Document;
  context: () => MeetingAvailabilityContext;
  selectSurface: (surfaceId: string) => boolean;
  handOffSceneInput: HandOffSceneInput;
  authority?: () => MeetingPeopleAuthority;
  participantCommands?: (target: string) => ParticipantAction[];
  offlinePresenter?: () => MeetingPersonInput | null;
  roomAdministrators?: () => readonly RuntimeRoomAdministrator[];
  requestHostAction?: (action: ParticipantAction, target: string, initiator: HTMLElement) => void;
}) {
  const document = input.document;
  const view = document.defaultView;
  const workspace = createMeetingWorkspace(document, input.handOffSceneInput);
  const requireElement = requireMeetingElement;
  const statuses = new Map(sections.map(section => [section, requireElement(document, `meeting-${section}-status`)]));
  const descriptions = requireElement(document, "meeting-action-descriptions");
  const producers = new Map(MEETING_ACTIONS.map(id => [id, requireElement<HTMLElement & { disabled?: boolean }>(document, id)]));
  const reasonElements = new Map<MeetingAction, HTMLElement>();
  const selfRole = requireElement(document, "meeting-self-role");
  const list = requireElement<HTMLUListElement>(document, "meeting-people-list");
  const count = requireElement(document, "meeting-people-count");
  const panelHeading = requireElement(document, "meeting-panel-heading");
  const announcement = requireElement(document, "meeting-announcement");
  const listeners: Array<() => void> = [];
  let disposed = false, scheduled = false;
  let templateSurfaces: readonly RoomTemplateSurface[] = [];
  let preferredPresentationSurfaceId: string | undefined;
  let people: readonly MeetingPersonInput[] = [], lastPeople = "";

  for (const [id, element] of producers) {
    const reason = document.createElement("span"); reason.id = `meeting-why-${id}`; reason.className = "visually-hidden";
    descriptions.appendChild(reason); reasonElements.set(id, reason);
    const ids = new Set((element.getAttribute("aria-describedby") ?? "").split(/\s+/).filter(Boolean));
    ids.add(reason.id); element.setAttribute("aria-describedby", [...ids].join(" "));
  }

  const targets = {
    present: { button: requireElement<HTMLButtonElement>(document, "meeting-use-presentation-surface"), status: requireElement(document, "meeting-presentation-target") },
    board: { button: requireElement<HTMLButtonElement>(document, "meeting-use-board-surface"), status: requireElement(document, "meeting-board-target") }
  };

  function target(section: "present" | "board", context: MeetingAvailabilityContext) {
    return resolveMeetingSurfaceTarget({ purpose: section === "board" ? "collaboration" : "presentation",
      objectType: section === "board" ? WHITEBOARD_OBJECT_TYPE : PDF_PRESENTATION_OBJECT_TYPE,
      alternativeObjectTypes: section === "board" ? [] : [SCREEN_SHARE_OBJECT_TYPE, IMAGE_VIEWER_OBJECT_TYPE, VIDEO_PLAYER_OBJECT_TYPE],
      selectedSurfaceId: context.selectedSurfaceId, surfaces: context.surfaces, physicalSurfaceIds: context.physicalSurfaceIds,
      templateSurfaces, preferredPresentationSurfaceId });
  }

  function sync(): void {
    scheduled = false;
    if (disposed) return;
    const context = input.context(), reasons = new Map<Section, Set<string>>(sections.map(section => [section, new Set<string>()]));
    for (const [id, element] of producers) {
      const reason = meetingActionReason(id, { disabled: element.matches(":disabled, [aria-disabled='true']"), hidden: isMeetingActionHidden(element, workspace.navigation) }, context);
      text(reasonElements.get(id)!, reason ?? "");
      if (reason) reasons.get(actionSection(id))!.add(reason);
    }
    if (!context.blocked && context.admitted && !context.canManagePeople) {
      reasons.get("people")!.add(t(context.features.hostControls ? "meeting.reason.manager" : "meeting.reason.disabled"));
    }
    for (const section of sections) text(statuses.get(section)!, [...reasons.get(section)!].join(" "));
    for (const section of ["present", "board"] as const) {
      const resolved = target(section, context), control = targets[section];
      const current = context.surfaces?.[context.selectedSurfaceId];
      text(control.status, t(context.blocked ? "nav.surfaceBlocked"
        : !context.admitted ? "nav.surfaceWaiting"
          : !context.connected ? "nav.surfaceOffline"
            : resolved ? "nav.surfaceSelected" : "nav.surfaceUnavailable", { surface: label(current?.label) }));
      control.button.hidden = !resolved || resolved.surfaceId === context.selectedSurfaceId;
      control.button.disabled = context.blocked || !context.admitted || !context.connected;
      if (resolved) text(control.button, t(section === "board" ? "nav.surfaceUseBoard" : "nav.surfaceUsePresent", { surface: label(resolved.label) }));
    }
    const authority = input.authority?.();
    const role = authority && meetingPersonRole({ participantId: context.localParticipantId }, context.localParticipantId, authority);
    selfRole.hidden = !context.admitted || context.blocked || !role;
    if (role) text(selfRole, meetingRoleLabel(role, false, authority?.selfIsRoomAdministrator));
    const offline = context.canManagePeople ? input.offlinePresenter?.() : null;
    // Management now lives in the cards, so give managers the entire accepted roster rather than the shorter viewer list.
    const normalized = buildMeetingPeople(context.blocked ? [] : people, context.localParticipantId, context.canManagePeople ? 256 : 64, authority);
    const roster = context.admitted && !context.blocked ? input.roomAdministrators?.() ?? [] : [];
    const administrators = new Set(roster.map(item => item.participantId));
    const cards: Array<MeetingPerson & { offline: boolean; commands: ParticipantAction[] }> = normalized.people.map(person => ({
      ...person, offline: offline?.participantId === person.key,
      roomAdministrator: administrators.has(person.key) || person.self && authority?.selfIsRoomAdministrator === true,
      commands: input.participantCommands?.(person.key) ?? []
    }));
    if (offline && !cards.some(person => person.key === offline.participantId)) {
      cards.push({ key: offline.participantId, name: offline.displayName ?? t("nav.personFallback"), self: false,
        role: "presenter", audio: "Not in audio", offline: true, roomAdministrator: administrators.has(offline.participantId),
        commands: input.participantCommands?.(offline.participantId) ?? [] });
    }
    const listed = new Set(cards.map(person => person.key));
    for (const item of roster) {
      if (listed.has(item.participantId)) continue;
      cards.push({ key: item.participantId, name: meetingDisplayName(item.displayName) ?? t("nav.personFallback"),
        self: item.participantId === context.localParticipantId, audio: "Not in audio", offline: !people.some(person => person.participantId === item.participantId),
        roomAdministrator: true, commands: input.participantCommands?.(item.participantId) ?? [] });
    }
    const signature = JSON.stringify({ cards, total: normalized.people.length, truncated: normalized.truncated, blocked: context.blocked, locale: currentLocale() });
    if (signature !== lastPeople) {
      lastPeople = signature;
      const focused = document.activeElement as HTMLElement | null;
      const focusedTarget = focused?.closest<HTMLElement>("[data-participant-id]")?.dataset.participantId;
      const focusedAction = focused?.dataset.hostAction as HostAction | undefined;
      const focusedSummary = focused?.matches(".meeting-person-summary");
      const expanded = new Set(Array.from(list.querySelectorAll<HTMLElement>("li:has(> details[open])"),
        item => item.dataset.participantId));
      const items = cards.map(person => {
        const item = document.createElement("li"), name = document.createElement("bdi");
        item.dataset.participantId = person.key;
        name.textContent = person.name;
        const heading = document.createElement(person.commands.length ? "summary" : "div");
        heading.className = "meeting-person-summary";
        if (person.role !== undefined || person.roomAdministrator) {
          const role = document.createElement("span");
          role.className = "meeting-person-role";
          role.textContent = `${person.role === undefined && person.roomAdministrator ? t("people.roomAdministrator")
            : meetingRoleLabel(person.role, person.owner, person.roomAdministrator)} — `;
          heading.append(role);
        }
        heading.append(name, document.createTextNode(`${person.self ? t("nav.self") : ""} — ${t(person.offline ? "people.offline" : audioLabels[person.audio])}`));
        if (person.commands.length) {
          const card = document.createElement("details");
          card.open = expanded.has(person.key);
          const controls = document.createElement("div");
          controls.className = "meeting-person-actions";
          for (const action of person.commands) {
            const button = document.createElement("button");
            button.type = "button";
            button.dataset.hostAction = action;
            button.textContent = t(`people.action.${action}`);
            button.setAttribute("aria-label", t("people.namedAction", { action: button.textContent, name: person.name }));
            button.addEventListener("click", () => input.requestHostAction?.(action, person.key, button));
            controls.append(button);
          }
          card.append(heading, controls);
          item.append(card);
        } else item.append(heading);
        return item;
      });
      if (!items.length) { const item = document.createElement("li"); item.textContent = t(context.blocked ? "nav.peopleBlocked" : "nav.peopleWaiting"); items.push(item); }
      list.replaceChildren(...items);
      if (focusedTarget && focusedAction) workspace.restoreFocus(findPersonAction(focusedAction, focusedTarget));
      else if (focusedTarget && focusedSummary) workspace.restoreFocus(list.querySelector(
        `[data-participant-id="${CSS.escape(focusedTarget)}"] summary`));
      text(count, t(normalized.truncated ? "nav.peopleLimited" : "nav.peopleCount", { count: normalized.people.length }));
    }
  }

  function findPersonAction(action: HostAction, target: string): HTMLElement | null {
    return list.querySelector(`[data-participant-id="${CSS.escape(target)}"] [data-host-action="${action}"]`);
  }

  function requestSync(): void {
    if (disposed || scheduled) return;
    scheduled = true; queueMicrotask(sync);
  }

  for (const section of ["present", "board"] as const) {
    const activate = () => {
      const context = input.context();
      if (context.blocked || !context.admitted || !context.connected) return;
      const resolved = target(section, context);
      if (resolved && input.selectSurface(resolved.surfaceId)) {
        if (document.activeElement === targets[section].button) workspace.restoreFocus(panelHeading);
        text(announcement, t(section === "board" ? "nav.surfaceBoardSelected" : "nav.surfacePresentSelected", { surface: label(resolved.label) }));
      }
      requestSync();
    };
    targets[section].button.addEventListener("click", activate);
    listeners.push(() => targets[section].button.removeEventListener("click", activate));
  }
  // Only existing producers are observed. Our own hidden/aria/text updates cannot
  // recursively trigger the observer or create a frame-driven rendering loop.
  const observer = new MutationObserver(requestSync);
  const monitored = new Set<HTMLElement>();
  for (const element of producers.values()) {
    for (let ancestor: HTMLElement | null = element; ancestor; ancestor = ancestor.parentElement) {
      if (!workspace.navigation.has(ancestor)) monitored.add(ancestor);
    }
  }
  for (const element of monitored) observer.observe(element, { attributes: true, attributeFilter: ["hidden", "disabled", "aria-disabled"] });
  listeners.push(onLocaleChange(requestSync));
  const onPageHide = (event: PageTransitionEvent) => { if (!event.persisted) dispose(); };
  const onPageShow = () => requestSync();
  view?.addEventListener("pagehide", onPageHide); view?.addEventListener("pageshow", onPageShow);

  function dispose() {
    if (disposed) return;
    disposed = true; observer.disconnect(); workspace.dispose(); for (const remove of listeners) remove();
    view?.removeEventListener("pagehide", onPageHide); view?.removeEventListener("pageshow", onPageShow);
    for (const [id, element] of producers) {
      const ids = (element.getAttribute("aria-describedby") ?? "").split(/\s+/).filter(value => value && value !== reasonElements.get(id)!.id);
      if (ids.length) element.setAttribute("aria-describedby", ids.join(" ")); else element.removeAttribute("aria-describedby");
      reasonElements.get(id)?.remove();
    }
  }
  requestSync();
  return {
    requestSync,
    restoreFocus: workspace.restoreFocus,
    findPersonAction,
    configureTemplate(surfaces: readonly RoomTemplateSurface[], preferred?: string) {
      templateSurfaces = surfaces.map(surface => ({ ...surface, allowedObjectTypes: [...surface.allowedObjectTypes] }));
      preferredPresentationSurfaceId = preferred; requestSync();
    },
    updatePeople(value: readonly MeetingPersonInput[]) {
      people = value.slice(0, 256).filter(Boolean).map(person => ({ participantId: person.participantId, displayName: person.displayName,
        audioJoined: person.audioJoined, muted: person.muted, role: person.role, activeMedia: { audio: person.activeMedia?.audio } }));
      requestSync();
    },
    dispose
  };
}
