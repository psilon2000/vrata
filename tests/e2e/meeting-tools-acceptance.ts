import { expect, type Page } from "@playwright/test";
import { observeMeetingPanelPoll } from "./functional-diagnostics";
import type { ParticipantAction } from "../../apps/runtime-web/src/meeting/meeting-people";

export type MeetingSection = "audio" | "present" | "board" | "notes" | "people" | "room";
export type { ParticipantAction };

export function personCard(page: Page, participantId: string) {
  return page.locator(`#meeting-people-list [data-participant-id=${JSON.stringify(participantId)}]`);
}

export function personAction(page: Page, participantId: string, action: ParticipantAction) {
  return personCard(page, participantId).locator(`[data-host-action="${action}"]`);
}

export async function openPersonCard(page: Page, participantId: string, timeout = 15_000) {
  const card = personCard(page, participantId).locator("details");
  if (await card.getAttribute("open", { timeout }) === null) await card.locator("summary").press("Enter", { timeout });
}

export async function openPersonActionDialog(page: Page, participantId: string, action: ParticipantAction, timeout = 30_000) {
  const deadline = performance.now() + timeout;
  const deadlineError = () => new Error(`Confirmation dialog for ${action} was not ready within ${timeout} ms`);
  const remainingTime = () => {
    const remaining = deadline - performance.now();
    if (remaining <= 0) throw deadlineError();
    return remaining;
  };
  const dialog = page.locator("#host-action-dialog[open]");
  const actionSelector = `[data-host-action="${action}"]`;
  // The list can recreate a closed card after briefly removing its commands.
  // Resolve the current summary or action again before each pointer attempt.
  const control = personCard(page, participantId).locator(
    `details:not([open]):has(${actionSelector}) > summary, details[open] ${actionSelector}`
  );
  let timer: ReturnType<typeof setTimeout> | undefined;
  // Locator.count() has no Playwright timeout. Cap the entire opening sequence.
  const expired = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(deadlineError()), remainingTime());
  });
  const open = async () => {
    await page.bringToFront();
    while (await dialog.count() === 0) {
      await control.click({ timeout: remainingTime() });
    }
    await expect(dialog.locator("#host-action-cancel")).toBeFocused({ timeout: remainingTime() });
    remainingTime();
  };
  try {
    await Promise.race([open(), expired]);
  } finally {
    clearTimeout(timer);
  }
}

export async function confirmPersonAction(page: Page, participantId: string, action: ParticipantAction, timeout = 15_000) {
  await page.bringToFront();
  await openPersonCard(page, participantId, timeout);
  const button = personAction(page, participantId, action);
  await expect(button).toBeVisible({ timeout });
  await expect(button).toBeEnabled({ timeout });
  await button.press("Enter", { timeout });
  await expect(page.locator("#host-action-cancel")).toBeFocused();
  await page.locator("#host-action-confirm").press("Enter", { timeout });
}

/** Transport failures must not copy authenticated request headers into reports. */
export async function meetingRequest<T>(operation: () => Promise<T>): Promise<T> {
  try { return await operation(); } catch { throw new Error("meeting_request_failed"); }
}

/** Passive timing observation; never replaces render/input/media work. */
export async function installMeetingPerformanceObservation(page: Pick<Page, "addInitScript">) {
  await page.addInitScript(() => {
    const state = { frames: [] as number[], longTasks: [] as Array<{ at: number; ms: number }>,
      statsStarted: 0, statsPending: 0, statsPeak: 0, statsMaxMs: 0, diagnosticRequests: 0, diagnosticMaxMs: 0 };
    (window as any).__meetingPerformance = state;
    const frame = (now: number) => { state.frames.push(now); if (state.frames.length > 120) state.frames.shift(); requestAnimationFrame(frame); };
    requestAnimationFrame(frame);
    if (window.PerformanceObserver) {
      try { new PerformanceObserver(list => {
        for (const entry of list.getEntries()) { state.longTasks.push({ at: entry.startTime, ms: entry.duration }); if (state.longTasks.length > 32) state.longTasks.shift(); }
      }).observe({ type: "longtask", buffered: true }); } catch { /* Unsupported observation is not fabricated as an app failure. */ }
      try { new PerformanceObserver(list => {
        for (const entry of list.getEntries()) try {
          if (new URL(entry.name).pathname.endsWith("/diagnostics")) { state.diagnosticRequests++; state.diagnosticMaxMs = Math.max(state.diagnosticMaxMs, entry.duration); }
        } catch { /* Ignore non-URL resource labels. */ }
      }).observe({ type: "resource", buffered: true }); } catch { /* The renderer may not expose this observation. */ }
    }
    const original = window.RTCPeerConnection?.prototype.getStats;
    if (original) RTCPeerConnection.prototype.getStats = function (...args) {
      const beganAt = performance.now(); state.statsStarted++; state.statsPending++; state.statsPeak = Math.max(state.statsPeak, state.statsPending);
      const finish = () => { state.statsPending--; state.statsMaxMs = Math.max(state.statsMaxMs, performance.now()-beganAt); };
      try { const result = original.apply(this, args); void result.then(finish, finish); return result; }
      catch (error) { finish(); throw error; }
    };
  });
}

export async function readMeetingPerformance(page: Page): Promise<unknown> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([page.evaluate(() => {
      const state = (window as any).__meetingPerformance, now = performance.now();
      if (!state) return { unavailable: true };
      const debug = (window as any).__VRATA_DEBUG__;
      return { visibility: document.visibilityState, frameAgeMs: state.frames.length ? now-state.frames.at(-1) : null,
        lastFrameGapsMs: state.frames.slice(-8).map((at: number, index: number, values: number[]) => index ? at-values[index-1] : 0).slice(1),
        recentLongTasks: state.longTasks.filter((entry: { at: number }) => now-entry.at < 60_000),
        statsStarted: state.statsStarted, statsPending: state.statsPending, statsPeak: state.statsPeak, statsMaxMs: state.statsMaxMs,
        diagnosticRequests: state.diagnosticRequests, diagnosticMaxMs: state.diagnosticMaxMs,
        scene: debug?.sceneBundleState, meshes: debug?.sceneDebug?.meshCount, materials: debug?.sceneDebug?.materialCount,
        connected: debug?.roomStateConnected, role: ["host","member","presenter","guest","admin"].includes(debug?.access?.role) ? debug.access.role : "other",
        boardDisabled: document.querySelector<HTMLButtonElement>("#start-whiteboard")?.disabled,
        selectedMain: document.querySelector<HTMLSelectElement>("#media-surface-select")?.value === "debug-main",
        stopCapabilityMissing: document.getElementById("meeting-board-status")?.textContent?.includes("newer room server"),
        dialogs: [...document.querySelectorAll<HTMLDialogElement>("dialog[open]")].map(dialog => dialog.id) };
    }).catch(() => ({ unavailable: true })), new Promise(resolve => { timer = setTimeout(() => resolve({ unavailable: true }), 5000); })]);
  } finally { if (timer) clearTimeout(timer); }
}

async function activatePanel(page: Page, section: MeetingSection, touch = false, byKeyboard = false) {
  const button = page.locator(`#meeting-nav-${section}`);
  if (section !== "audio" && !(await button.isVisible())) {
    const tools = page.locator("#meeting-tools-toggle");
    if (touch) await tools.tap();
    else if (byKeyboard) await tools.press("Enter");
    else await tools.click();
  }
  if (touch) await button.tap();
  else if (byKeyboard) await button.press("Enter");
  else await button.click();
}

export async function openMeetingPanel(page: Page, section: MeetingSection) {
  const button = page.locator(`#meeting-nav-${section}`);
  if (await button.getAttribute("aria-expanded") !== "true") await activatePanel(page, section);
}

export async function chooseMeetingPanel(page: Page, section: MeetingSection, touch: boolean, actor?: "host" | "member-1" | "member-2" | "guest") {
  await activatePanel(page, section, touch, !touch);
  // Read the same layout/focus assertions in one renderer round trip. Separate
  // boundingBox calls each cross several protocol boundaries while the real
  // reference scene renders in software; they can consume the whole test budget.
  // Viewport, DPR, scene rendering, actions and acceptance thresholds stay intact.
  const observation = observeMeetingPanelPoll({ actor, section, touch });
  try {
    await expect.poll(() => observation.sample(() => page.evaluate(id => {
      const button = document.getElementById(`meeting-nav-${id}`)!;
      const panel = document.getElementById(button.getAttribute("aria-controls")!)!;
      const heading = document.getElementById("meeting-panel-heading")!;
      const nav = document.getElementById("meeting-nav")!;
      const box = heading.getBoundingClientRect();
      const target = document.getElementById("meeting-panel-close")!.getBoundingClientRect();
      return { open: !panel.hidden && Boolean(panel.getClientRects().length),
        onlyPanelOpen: document.querySelectorAll(".meeting-panel:not([hidden])").length === 1,
        expanded: button.getAttribute("aria-expanded"),
        focused: document.activeElement === heading,
        correctlyPlaced: box.width > 0 && (nav.hidden || box.left > nav.getBoundingClientRect().right),
        targetWideEnough: target.width >= 48, targetTallEnough: target.height >= 48 };
    }, section))).toEqual({ open: true, onlyPanelOpen: true, expanded: "true", focused: true, correctlyPlaced: true,
      targetWideEnough: true, targetTallEnough: true });
  } catch (error) { observation.finish(false); throw error; }
  observation.finish(true);
}
