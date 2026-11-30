import { onLocaleChange, t, type MessageKey } from "../i18n/i18n.js";

const toolSections = ["present", "board", "notes", "people", "room"] as const;
export type MeetingSection = typeof toolSections[number] | "audio";

const panelTitles: Record<MeetingSection, MessageKey> = {
  present: "nav.present",
  board: "nav.board",
  notes: "nav.notes",
  people: "nav.people",
  room: "nav.room",
  audio: "nav.audioSettings"
};

export function requireMeetingElement<T extends HTMLElement>(document: Document, id: string): T {
  const element = document.getElementById(id);
  if (!element) throw new Error(`missing_meeting_ui_element:${id}`);
  return element as T;
}

/** A producer can sit in a folded workspace and under a hidden permission gate. */
export function isMeetingActionHidden(element: HTMLElement, navigation: ReadonlySet<HTMLElement>): boolean {
  for (let ancestor: HTMLElement | null = element; ancestor; ancestor = ancestor.parentElement) {
    if (ancestor.hidden && !navigation.has(ancestor)) return true;
  }
  return false;
}

function canRestoreFocus(element: HTMLElement | null): element is HTMLElement {
  return Boolean(element?.isConnected && !element.closest("[hidden], [inert]")
    && !element.matches(":disabled, [aria-disabled='true']")
    && element.getClientRects().length && element.ownerDocument.defaultView?.getComputedStyle(element).visibility === "visible");
}

export type HandOffSceneInput = (destination: "workspace" | "scene") => void;

export function createMeetingWorkspace(document: Document, handOffSceneInput: HandOffSceneInput) {
  const get = <T extends HTMLElement = HTMLElement>(id: string) => requireMeetingElement<T>(document, id);
  const view = document.defaultView!;
  const shell = get("meeting-shell");
  const rail = get("meeting-nav");
  const railHeading = get("meeting-nav-heading");
  const panel = get("meeting-work-panel");
  const heading = get("meeting-panel-heading");
  const scroller = get("meeting-panel-scroll");
  const surfacePicker = get("meeting-surface-picker");
  const back = get("meeting-panel-back");
  const toggle = get("meeting-tools-toggle");
  const audio = get("meeting-nav-audio");
  const sceneLink = get("meeting-to-scene");
  const transitionStatus = get("meeting-transition-status");
  const canvas = document.querySelector<HTMLCanvasElement>("#scene canvas")!;
  const wide = view.matchMedia("(min-width: 960px)");
  const buttons = new Map<MeetingSection, HTMLElement>(
    toolSections.map(section => [section, get(`meeting-nav-${section}`)])
  );
  buttons.set("audio", audio);
  const sections = new Map([...buttons].map(([id, button]) => [id, get(button.getAttribute("aria-controls")!)]));
  const navigation = new Set([rail, panel, surfacePicker, ...sections.values()]);
  const listeners = new AbortController();
  const options = { signal: listeners.signal };

  let active: MeetingSection | null = null;
  let listOpen = false;
  let focusBeforeLayout: HTMLElement | null = null;
  let returnToSceneLink = false;

  function revealFocus(element: HTMLElement | null) {
    if (!element) return;
    const container = scroller.contains(element) ? scroller : rail.contains(element) ? rail : null;
    if (!container || !canRestoreFocus(element)) return;
    const control = element.getBoundingClientRect();
    const region = container.getBoundingClientRect();
    if (control.top < region.top + 6 || control.height + 12 > container.clientHeight) {
      container.scrollTop += control.top - region.top - 6;
    } else if (control.bottom > region.bottom - 6) {
      container.scrollTop += control.bottom - region.bottom + 6;
    }
  }

  const focus = (element: HTMLElement | null) => {
    if (!canRestoreFocus(element)) return false;
    element.focus({ preventScroll: true });
    revealFocus(element);
    return document.activeElement === element;
  };
  const modalOpen = () => Boolean(document.querySelector("dialog:modal"));

  function fallback() {
    if (active && focus(heading)) return;
    if (!wide.matches && listOpen && focus(railHeading)) return;
    if (focus(toggle) || [...buttons.values()].some(focus)) return;
    focus(canvas);
  }

  function restoreFocus(initiator: HTMLElement | null) {
    if (!modalOpen() && !focus(initiator)) fallback();
  }

  function updateTitle() {
    if (active) {
      const title = t(panelTitles[active]);
      if (heading.textContent !== title) heading.textContent = title;
    }
    canvas.setAttribute("aria-label", t("nav.sceneLabel"));
    canvas.setAttribute("aria-description", t("nav.sceneHelp"));
  }

  function placeTransitionStatus() {
    // In short Notes layouts, let the earlier surface message scroll with the work.
    if (active === "notes" && !wide.matches && shell.hasAttribute("data-low-viewport")) {
      if (transitionStatus.parentElement !== scroller) scroller.prepend(transitionStatus);
    } else if (transitionStatus.parentElement !== panel) {
      panel.insertBefore(transitionStatus, sceneLink);
    }
  }

  function render() {
    rail.hidden = !wide.matches && (!listOpen || active !== null);
    panel.hidden = active === null;
    toggle.setAttribute("aria-expanded", String(!rail.hidden));
    for (const [id, section] of sections) {
      section.hidden = id !== active;
      buttons.get(id)!.setAttribute("aria-expanded", String(id === active));
    }
    // Audio opens directly from the personal bar, including on compact screens.
    back.hidden = active === "audio";
    surfacePicker.hidden = active !== "present" && active !== "board";
    placeTransitionStatus();
    updateTitle();
  }

  function open(section: MeetingSection) {
    handOffSceneInput("workspace");
    if (active !== section) scroller.scrollTop = 0;
    active = section;
    listOpen = false;
    render();
    restoreFocus(heading);
  }

  function openList(initiator = railHeading) {
    handOffSceneInput("workspace");
    active = null;
    listOpen = true;
    render();
    rail.scrollTop = 0;
    restoreFocus(initiator);
  }

  function close(backToList: boolean) {
    const initiator = active && buttons.get(active);
    if (backToList && !wide.matches && active && active !== "audio") {
      openList(initiator || railHeading);
      return;
    }
    handOffSceneInput("workspace");
    active = null;
    listOpen = false;
    render();
    restoreFocus(initiator || toggle);
  }

  function repairFocus() {
    if (modalOpen() || !focusBeforeLayout || canRestoreFocus(focusBeforeLayout)) return;
    const current = document.activeElement;
    if (current === document.body || current === focusBeforeLayout) fallback();
  }

  function syncViewport() {
    const viewport = view.visualViewport;
    if (!viewport) return;
    shell.style.setProperty("--meeting-viewport-top", `${viewport.offsetTop}px`);
    shell.style.setProperty("--meeting-viewport-bottom", `${Math.max(0, view.innerHeight - viewport.height - viewport.offsetTop)}px`);
    shell.toggleAttribute("data-low-viewport", viewport.height < 420);
  }

  function resizeViewport() {
    syncViewport();
    placeTransitionStatus();
    revealFocus(focusBeforeLayout);
  }

  function syncLayout() {
    render();
    repairFocus();
    resizeViewport();
  }

  canvas.tabIndex = 0;
  for (const [id, button] of buttons) button.addEventListener("click", () => open(id), options);
  toggle.addEventListener("click", () => {
    if (listOpen && !active) close(false);
    else openList();
  }, options);
  get("meeting-list-close").addEventListener("click", () => close(false), options);
  get("meeting-panel-close").addEventListener("click", () => close(false), options);
  back.addEventListener("click", () => close(true), options);
  sceneLink.addEventListener("click", event => {
    if (event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return;
    event.preventDefault();
    handOffSceneInput("scene");
    returnToSceneLink = focus(canvas);
  }, options);
  canvas.addEventListener("keydown", event => {
    if (!returnToSceneLink || event.key !== "Tab" || !event.shiftKey || panel.hidden) return;
    if (focus(sceneLink)) event.preventDefault();
  }, options);
  canvas.addEventListener("blur", () => { returnToSceneLink = false; }, options);
  document.addEventListener("keydown", event => {
    if (event.key !== "Escape" || event.defaultPrevented || modalOpen() || (!active && !listOpen)) return;
    event.preventDefault();
    if (!event.repeat) close(true);
  }, options);
  document.addEventListener("focusin", event => {
    const element = event.target as HTMLElement;
    focusBeforeLayout = shell.contains(element) ? element : null;
  }, options);
  const focusObserver = new MutationObserver(records => {
    if (focusBeforeLayout && records.some(record => record.type === "attributes"
      ? record.target === focusBeforeLayout || record.target.contains(focusBeforeLayout)
      : !focusBeforeLayout!.isConnected)) repairFocus();
  });
  focusObserver.observe(shell, { subtree: true, childList: true, attributes: true, attributeFilter: ["hidden", "disabled", "inert", "open"] });

  wide.addEventListener("change", syncLayout, options);
  view.visualViewport?.addEventListener("resize", resizeViewport, options);
  view.visualViewport?.addEventListener("scroll", syncViewport, options);
  view.addEventListener("pageshow", syncLayout, options);
  const unsubscribe = onLocaleChange(updateTitle);
  syncLayout();
  return { navigation, restoreFocus, dispose() { listeners.abort(); focusObserver.disconnect(); unsubscribe(); } };
}
