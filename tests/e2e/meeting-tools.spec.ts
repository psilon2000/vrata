import { test, expect, type BrowserContext, type Page } from "@playwright/test";
import { readFile } from "node:fs/promises";
import { startReferenceTemplateFixture } from "./reference-template-fixture";
import { chooseMeetingPanel as choosePanel, openMeetingPanel, personAction } from "./meeting-tools-acceptance";
import { admitInvitation } from "./staging-identity";

// Keep the CSS viewport while reducing WebGL work in the default software-rendered browser.
test.use({ trace: "off", screenshot: "off", video: "off", actionTimeout: 30_000, deviceScaleFactor: 0.5 });
type Fixture = Awaited<ReturnType<typeof startReferenceTemplateFixture>>;
let fixture: Fixture;
const sections = ["audio", "present", "board", "notes", "room", "people"] as const;
test.beforeAll(async () => {
  test.setTimeout(120_000);
  expect(!!process.env.VRATA_TEST_POSTGRES_URL).toBe(true);
  fixture = await startReferenceTemplateFixture(process.env.VRATA_TEST_POSTGRES_URL!, { devRoleQuery: false,
    stateTokenSecret: "owned-meeting-tools-state-secret-32-bytes" });
});
test.afterAll(async () => { test.setTimeout(120_000); await fixture?.close(); });

async function enter(page: Page, invitation: string, displayName: string) {
  const pageErrors: string[] = [];
  page.on("pageerror", error => {
    if (pageErrors.length < 8) {
      const category = /^missing_meeting_ui_element:[a-z0-9-]+$/.test(error.message) ? error.message
        : ["Error", "TypeError", "ReferenceError", "RangeError", "DOMException"].includes(error.name) ? error.name : "OtherError";
      const property = /Cannot (?:read|set) properties of (?:undefined|null) \((?:reading|setting) '([A-Za-z][A-Za-z0-9_]{0,40})'\)/.exec(error.message)?.[1];
      const frames = [...(error.stack ?? "").matchAll(/\/assets\/([A-Za-z0-9._-]{1,80}):(\d+):(\d+)/g)].slice(0, 4).map(match => `${match[1]}:${match[2]}:${match[3]}`);
      pageErrors.push(JSON.stringify({ category, property, frames }));
    }
  });
  await page.addInitScript(() => {
    const counts = { microphone: 0, screen: 0 }; (window as any).__meetingCaptureCounts = counts;
    for (const [method, key] of [["getUserMedia", "microphone"], ["getDisplayMedia", "screen"]] as const) {
      const original = navigator.mediaDevices?.[method];
      if (!original) continue;
      Object.defineProperty(navigator.mediaDevices, method, { configurable: true, writable: true, value: (...args: any[]) => {
        counts[key]++; return Reflect.apply(original, navigator.mediaDevices, args);
      } });
    }
  });
  const admission = page.waitForResponse(response => new URL(response.url()).pathname === "/api/tokens/state" && response.status() === 200);
  void admission.catch(() => undefined);
  // Normal trusted invitation and onboarding. No role/debug/onboard override.
  try { await page.goto(invitation); }
  catch { void admission.catch(() => undefined); throw new Error("meeting_room_navigation_failed"); }
  try { await expect(page.locator("#guest-onboarding")).toBeVisible(); }
  catch {
    const facts = await page.evaluate(() => {
      const debug = (window as any).__VRATA_DEBUG__, query = new URL(location.href).searchParams;
      return { debugPresent: !!debug, invitePresent: query.has("invite"), onboardDisabled: query.get("onboard") === "0", bot: query.has("bot"),
        onboardingRequired: debug?.guestOnboarding?.required, onboardingCompleted: debug?.guestOnboarding?.completed,
        sceneState: debug?.sceneBundleState, issue: debug?.issueCode, navigationPresent: !!document.getElementById("meeting-nav") };
    });
    throw new Error(`meeting_onboarding_not_ready:${JSON.stringify({ facts, pageErrors })}`);
  }
  await page.locator("#guest-name-input").fill(displayName);
  await page.locator("#guest-enter-without-audio").click({ noWaitAfter: true });
  const issued = await (await admission).json();
  await expect.poll(() => page.evaluate(() => (window as any).__VRATA_DEBUG__?.sceneBundleState), { timeout: 90_000 }).toBe("loaded");
  await expect.poll(() => page.evaluate(() => (window as any).__VRATA_DEBUG__?.roomStateConnected), { timeout: 30_000 }).toBe(true);
  return issued;
}

test("personal departures preserve the newest note and never open a cancelled personal room", async ({ page, request }) => {
  test.setTimeout(150_000);
  await page.setViewportSize({ width: 640, height: 480 });
  const headers = { "x-vrata-admin-token": fixture.adminToken };
  const makeRoom = async (name: string) => {
    const response = await request.post(`${fixture.origin}/api/rooms`, { headers,
      data: { tenantId: "demo-tenant", templateId: "meeting-room-basic", name } });
    expect(response.status()).toBe(201);
    return (await response.json()).roomId as string;
  };
  const room = await makeRoom("Departure original");
  const destination = await makeRoom("Departure destination");
  const invitation = await request.post(`${fixture.origin}/api/rooms/${room}/invites`, { headers, data: { role: "host", expiresInSeconds: 600 } });
  expect(invitation.status()).toBe(201);
  await enter(page, (await invitation.json()).inviteLink, "Notes author");
  const writes: string[] = [];
  let finishFirst!: () => void;
  const firstResponse = new Promise<void>(resolve => { finishFirst = resolve; });
  let firstWasCommitted = false;
  let personalRequests = 0;
  await page.route("**/api/personal-room", async route => { personalRequests++; await route.abort(); });
  await page.route(`**/api/rooms/${room}/notes/*`, async route => {
    if (route.request().method() !== "PUT") { await route.continue(); return; }
    writes.push(route.request().postDataJSON().content);
    if (writes.length === 1) {
      const response = await route.fetch();
      firstWasCommitted = response.ok();
      await firstResponse;
      await route.fulfill({ response });
    } else {
      await route.fulfill({ status: 503, json: { error: "test_save_unavailable" } });
    }
  });
  const dialog = page.locator("#meeting-departure");
  const cancel = page.locator("#meeting-departure-cancel");
  const editor = page.locator("#notes-editor");
  const personal = page.locator("#open-personal-room");
  try {
    await choosePanel(page, "notes", false);
    await page.locator("#notes-scope-select").selectOption("private");
    await expect(editor).toBeEnabled({ timeout: 25_000 });
    await editor.fill("Earlier revision");
    await expect.poll(() => firstWasCommitted, { timeout: 20_000 }).toBe(true);
    await editor.fill("Latest private revision");

    await choosePanel(page, "room", false);
    const selector = page.locator("#space-select");
    const selectedBefore = await selector.inputValue();
    await selector.selectOption({ label: "Departure destination" });
    await expect(dialog).toHaveAccessibleName("Switch rooms?");
    await expect(cancel).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();
    await expect(selector).toHaveValue(selectedBefore);
    await expect(selector).toBeFocused();

    await personal.click();
    await expect(dialog).toHaveAccessibleName("Open your personal room?");
    await cancel.click();
    await expect(personal).toBeFocused();
    expect(personalRequests).toBe(0);
    expect(new URL(page.url()).pathname).toBe(`/rooms/${room}`);
    expect(new URL(page.url()).pathname).not.toBe(`/rooms/${destination}`);

    await page.locator("#leave-space").click();
    await expect(dialog).toHaveAccessibleName("Leave this room?");
    await expect(dialog).toHaveAccessibleDescription(/Only you will leave.*personal note has unsaved changes/);
    const save = page.locator("#meeting-departure-confirm");
    await expect(cancel).toBeFocused();
    await page.keyboard.press("Tab");
    await expect(save).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(save).toBeDisabled();
    expect(writes).toEqual(["Earlier revision"]);
    const refusedSave = page.waitForResponse(response => {
      const request = response.request();
      return request.method() === "PUT" && new URL(request.url()).pathname === `/api/rooms/${room}/notes/private` &&
        request.postDataJSON().content === "Latest private revision";
    }, { timeout: 20_000 });
    finishFirst();
    expect((await refusedSave).status()).toBe(503);
    await expect(page.locator("#meeting-departure-status")).toContainText("not confirmed as saved", { timeout: 15_000 });
    await expect(save).toHaveText(/Retry saving/);
    expect(writes).toEqual(["Earlier revision", "Latest private revision"]);
    await expect(page.locator("#space-left")).toBeHidden();

    await expect(save).toBeFocused();
    await page.keyboard.press("Tab");
    await expect(page.locator("#meeting-departure-download")).toBeFocused();
    const download = page.waitForEvent("download", { timeout: 20_000 });
    void download.catch(() => undefined);
    await page.keyboard.press("Enter");
    const copy = await download;
    expect(copy.suggestedFilename()).toBe("note-private.md");
    expect(await readFile((await copy.path())!, "utf8")).toBe("Latest private revision");
    await expect(dialog).toBeVisible();
    await expect(page.locator("#meeting-departure-copy-confirmed")).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(page.locator("#space-left-rejoin")).toBeFocused();
    expect(writes).toEqual(["Earlier revision", "Latest private revision"]);
    expect(await page.evaluate(room => sessionStorage.getItem(`vrata.session-upgrade.${encodeURIComponent(room)}.drafts`), room)).toBeNull();
  } finally { finishFirst(); }
});

for (const mobile of [false, true]) {
  // Roles differ only in permission texts; the Android viewport keeps one touch pass on the host.
  for (const role of (mobile ? ["host"] : ["host", "member", "guest"]) as ("host" | "member" | "guest")[]) test(`meeting tools ${mobile ? "Android viewport" : "desktop"}: ${role} finds tools without capture or implicit surface changes`, async ({ browser, request }) => {
    // The guest pass loads the reference scene twice to verify actual persistence.
    test.setTimeout(role === "guest" ? 240_000 : 180_000);
    let context: BrowserContext | undefined;
    try {
      // Two software WebGL loads in the guest pass; the assertions use CSS pixels, not the drawing buffer.
      context = await browser.newContext({ viewport: mobile ? { width: 390, height: 844 } : { width: 1280, height: 720 },
        hasTouch: mobile, isMobile: mobile, deviceScaleFactor: role === "guest" ? 0.25 : 0.5 });
      const page = await context.newPage(), headers = { "x-vrata-admin-token": fixture.adminToken };
      const created = await request.post(`${fixture.origin}/api/rooms`, { headers, data: { tenantId: "demo-tenant", templateId: "meeting-room-basic", name: "Owned tools navigation" } });
      expect(created.status()).toBe(201); const room = await created.json();
      const invitation = await request.post(`${fixture.origin}/api/rooms/${room.roomId}/invites`, { headers, data: { role, expiresInSeconds: 600 } });
      expect(invitation.status()).toBe(201);
      const { inviteLink } = await invitation.json();
      const sharedText = "Prior shared decision";
      if (role === "guest") {
        const seeded = await request.put(`${fixture.origin}/api/rooms/${room.roomId}/notes/shared`, { headers, data: { content: sharedText } });
        expect(seeded.status()).toBe(201);
      }
      const issued = await enter(page, inviteLink, `Tools ${role}`);
      expect(issued.access.role).toBe(role);
      await expect(page.getByRole("navigation", { name: "Meeting tools" })).toBeVisible({ visible: !mobile });
      await expect(page.locator("#meeting-work-panel")).toBeHidden();
      await expect(page.locator("#join-audio")).toBeVisible();
      await expect(page.locator(".meeting-personal button:visible")).toHaveCount(mobile ? 4 : 3);
      await expect(page.locator(".meeting-personal #leave-audio")).toHaveCount(0);
      await expect(page.locator("#meeting-nav-audio")).toBeVisible();
      await expect(page.locator("#leave-space")).toBeVisible();
      await expect(page.locator("#media-surface-select")).toHaveValue("debug-main");
      const sockets: string[] = [];
      page.on("websocket", socket => { sockets.push(new URL(socket.url()).pathname); });
      for (const section of sections) {
        await choosePanel(page, section, mobile);
        await expect(page.locator("#media-surface-select")).toHaveValue("debug-main");
      }
      if (!mobile) {
        await page.keyboard.press("Escape"); await expect(page.locator("#meeting-nav-people")).toBeFocused();
        await page.keyboard.press("Shift+Tab"); await expect(page.locator("#meeting-nav-notes")).toBeFocused();
        await page.keyboard.press("Enter"); await expect(page.locator("#meeting-panel-heading")).toBeFocused();
      } else {
        await page.locator("#meeting-panel-back").tap();
        await expect(page.locator("#meeting-nav-people")).toBeFocused();
        await page.locator("#meeting-list-close").tap();
        await expect(page.locator("#meeting-tools-toggle")).toBeFocused();
      }
      expect(sockets).toEqual([]);
      expect(await page.evaluate(() => (window as any).__meetingCaptureCounts)).toEqual({ microphone: 0, screen: 0 });
      expect(await page.evaluate(() => location.hash === "")).toBe(true);
      await choosePanel(page, "board", mobile);
      await expect(page.locator("#meeting-use-board-surface")).toBeVisible();
      if (mobile) await page.locator("#meeting-use-board-surface").tap(); else await page.locator("#meeting-use-board-surface").click();
      await expect(page.locator("#media-surface-select")).toHaveValue("whiteboard-wall");
      await expect(page.locator("#meeting-panel-heading")).toBeFocused();
      await expect(page.locator("#meeting-announcement")).toContainText("for board.");
      await choosePanel(page, "present", mobile);
      await expect(page.locator("#media-surface-select")).toHaveValue("whiteboard-wall");
      await page.locator("#meeting-use-presentation-surface").click();
      await expect(page.locator("#media-surface-select")).toHaveValue("debug-main");
      await expect(page.locator("#meeting-panel-heading")).toBeFocused();
      if (role === "host") {
        await choosePanel(page, "notes", mobile);
        const before = await page.evaluate(() => ({ ...(window as any).__VRATA_DEBUG__.localPose.root }));
        await page.locator("#notes-editor").fill("WASD keyboard notes stay in the editor");
        await page.keyboard.press("ArrowLeft"); await page.keyboard.press("ArrowRight");
        await page.keyboard.press("End"); await page.keyboard.down("w");
        await page.evaluate(() => new Promise<void>(resolve => {
          let frames = 0; const next = () => { if (++frames >= 4) resolve(); else requestAnimationFrame(next); }; requestAnimationFrame(next);
        }));
        await page.keyboard.up("w");
        expect(await page.evaluate(() => ({ ...(window as any).__VRATA_DEBUG__.localPose.root }))).toEqual(before);
        await expect(page.locator("#notes-editor")).toHaveValue("WASD keyboard notes stay in the editorw");
        if (mobile) {
          const editor = page.locator("#notes-editor");
          for (const [width, height, visualHeight] of [[390, 844, 330], [320, 640, 320], [844, 390, 240]]) {
            await page.setViewportSize({ width, height });
            await editor.focus();
            await page.evaluate(visibleHeight => {
              Object.defineProperty(visualViewport!, "height", { configurable: true, value: visibleHeight });
              visualViewport!.dispatchEvent(new Event("resize"));
            }, visualHeight);
            const geometry = await page.evaluate(visibleHeight => {
              const editor = document.getElementById("notes-editor")!.getBoundingClientRect();
              const scroller = document.getElementById("meeting-panel-scroll")!.getBoundingClientRect();
              const personal = [...document.querySelectorAll(".meeting-personal button")].map(button => button.getBoundingClientRect());
              return { fits: personal.every(box => box.width >= 48 && box.height >= 48 && box.bottom <= visibleHeight + 1 && box.right <= innerWidth),
                editorVisible: Math.min(scroller.bottom, editor.bottom) > Math.max(scroller.top, editor.top),
                noOverflow: document.getElementById("meeting-panel-scroll")!.scrollWidth <= scroller.width + 1,
                reducedScene: getComputedStyle(document.querySelector(".meeting-identity")!).display === "none" };
            }, visualHeight);
            expect(geometry).toEqual({ fits: true, editorVisible: true, noOverflow: true, reducedScene: true });
            await expect(editor).toBeFocused();
            await expect(editor).toHaveValue("WASD keyboard notes stay in the editorw");
          }
          await page.evaluate(() => {
            Reflect.deleteProperty(visualViewport!, "height");
            visualViewport!.dispatchEvent(new Event("resize"));
          });
          await page.setViewportSize({ width: 390, height: 844 });
        }
        await choosePanel(page, "board", mobile);
        await page.locator("#meeting-use-board-surface").click();
        await expect(page.locator("#start-whiteboard")).toBeEnabled(); await page.locator("#start-whiteboard").click();
        await expect(page.locator("#start-whiteboard")).toBeDisabled();
        await expect(page.locator("#meeting-board-status")).toContainText("surface is in use");
        await expect(page.locator("#start-whiteboard")).toHaveAttribute("aria-describedby", /meeting-why-start-whiteboard/);
      } else {
        await choosePanel(page, "present", mobile);
        await expect(page.locator("#document-upload-button")).toBeDisabled();
        await expect(page.locator("#meeting-present-status")).toContainText("Host or Presenter");
        await expect(page.locator("#document-upload-button")).toHaveAttribute("aria-describedby", /meeting-why-document-upload-button/);
        if (role === "guest") {
          const editor = page.locator("#notes-editor");
          const scope = page.locator("#notes-scope-select");
          const privateText = "Only this guest can read this";
          await choosePanel(page, "notes", mobile);
          await expect(scope).toHaveValue("private");
          await expect(editor).toBeEnabled();
          await expect(page.locator("#notes-audience")).toContainText("Other participants");
          await editor.fill(privateText);
          await expect(page.locator("#notes-status")).toHaveText("Notes saved");
          await expect(page.locator("#notes-history-label")).toContainText("My private note");
          await expect(page.locator("#notes-export-json")).toHaveText("Export JSON: My private note");
          await enter(page, inviteLink, `Tools ${role}`);
          await openMeetingPanel(page, "notes");
          await expect(editor).toHaveValue(privateText);
          await scope.selectOption("shared");
          await expect(editor).toHaveValue(sharedText);
          await expect(editor).toBeDisabled();
          await expect(page.locator("#notes-status")).toHaveText("Notes read-only");
          await expect(page.locator("#notes-restore-version")).toBeDisabled();
          await expect(page.locator("#notes-history-label")).toHaveText("History and export: Shared room note");
          await choosePanel(page, "room", false);
          await page.locator("#language-select").selectOption("ru");
          await expect(page.locator("#room-recovery-panel summary")).toHaveText("Восстановить доступ к комнате");
          await expect(page.locator("#debug-panel, #xr-debug-panel, #avatar-sandbox-panel")).toHaveCount(3);
          await expect(page.locator("#debug-panel")).toBeHidden();
          await expect(page.locator("#xr-debug-panel")).toBeHidden();
          // The same panel also holds the ordinary Self Avatar selector when the room allows it.
          await expect(page.getByLabel("Avatar Sandbox", { exact: true })).toBeHidden();
          await expect(page.locator("#room-plugin-author")).toBeHidden();
          await choosePanel(page, "notes", false);
          await expect(page.locator("#notes-status")).toHaveText("Заметка только для чтения");
          await expect(page.locator("#notes-history-label")).toHaveText("История и экспорт: Общая заметка комнаты");
          await choosePanel(page, "room", false);
          await page.locator("#language-select").selectOption("en");
        }
      }
      // A normal API-admitted colleague uses the same merged presence source as
      // the avatar/host UI. Their name is text, never HTML or a raw-ID fallback.
      const otherInvite = await request.post(`${fixture.origin}/api/rooms/${room.roomId}/invites`, { headers, data: { role: "member", expiresInSeconds: 600 } });
      expect(otherInvite.status()).toBe(201);
      const other = await admitInvitation(fixture.origin, room.roomId, (await otherInvite.json()).inviteToken, "Colleague"), peerId = other.participantId;
      if (role === "guest") {
        const notesPath = `${fixture.origin}/api/rooms/${room.roomId}/notes`;
        const options = { headers: { authorization: `Bearer ${other.token}` } };
        const shared = await request.get(`${notesPath}/shared`, options);
        const personal = await request.get(`${notesPath}/private`, options);
        const guestId = await page.evaluate(() => (window as any).__VRATA_DEBUG__.participantId as string);
        const privateAsOther = await request.get(`${notesPath}/private?participantId=${encodeURIComponent(guestId)}`, options);
        expect(shared.status()).toBe(200);
        expect((await shared.json()).note.content).toBe(sharedText);
        expect(personal.status()).toBe(200);
        expect((await personal.json()).note.content).toBe("");
        expect(privateAsOther.status()).toBe(403);
      }
      const unsafeName = "<img src=x>";
      expect((await request.put(`${fixture.origin}/api/rooms/${room.roomId}/presence/${peerId}`, {
        headers: { authorization: `Bearer ${other.token}` }, data: { participantId: peerId, displayName: unsafeName, mode: "desktop",
          rootTransform: { x: 2, y: 0, z: 2, yaw: 0 }, bodyTransform: { x: 2, y: 0.92, z: 2, yaw: 0 },
          headTransform: { x: 2, y: 1.6, z: 2, yaw: 0, pitch: 0 }, audioJoined: false, muted: true,
          speaking: false, activeMedia: { audio: false, screenShare: false }, seq: 1, clientTimeMs: Date.now() }
      })).status()).toBe(200);
      await choosePanel(page, "people", mobile);
      await expect(page.locator("#meeting-people-list bdi").filter({ hasText: unsafeName })).toHaveText(unsafeName, { timeout: 10_000 });
      await expect(page.locator("#meeting-people-list img")).toHaveCount(0);
      expect(await page.locator("#meeting-people-list").textContent()).not.toContain(peerId);
      if (role === "host") {
        // HTTP-only presence still has the original actions while this host is connected to WebSocket.
        await expect(personAction(page, peerId, "grant-presenter")).toBeEnabled();
      }
      const vrButton = page.locator(".vr-button");
      if (await vrButton.count()) expect(await vrButton.evaluate(button => button.parentElement?.id)).toBe("meeting-scene-actions");
      await expect(page.locator("#scene canvas")).toHaveAttribute("tabindex", "0");
      await expect(page.locator("#scene canvas")).toHaveAttribute("aria-label", /Room scene/);
    } finally { await context?.close(); }
  });
}

for (const mobile of [false, true]) test(`meeting room ${mobile ? "Android viewport" : "desktop"}: a seated participant can stand while scrolling a tool`, async ({ browser, request }) => {
  test.setTimeout(180_000);
  let context: BrowserContext | undefined;
  try {
    context = await browser.newContext({ viewport: mobile ? { width: 390, height: 520 } : { width: 1280, height: 400 },
      hasTouch: mobile, isMobile: mobile, deviceScaleFactor: 0.5 });
    const page = await context.newPage(), headers = { "x-vrata-admin-token": fixture.adminToken };
    const created = await request.post(`${fixture.origin}/api/rooms`, { headers, data: { tenantId: "demo-tenant", templateId: "meeting-room-basic", name: "Owned stand up placement" } });
    expect(created.status()).toBe(201); const room = await created.json();
    const invitation = await request.post(`${fixture.origin}/api/rooms/${room.roomId}/invites`, { headers, data: { role: "member", expiresInSeconds: 600 } });
    expect(invitation.status()).toBe(201);
    await enter(page, (await invitation.json()).inviteLink, "Seated member");
    const standUp = page.locator("#stand-up");
    await expect(standUp).toBeHidden();
    await choosePanel(page, "room", mobile);
    expect(await page.evaluate(id => (window as any).__VRATA_TEST__.requestSeatClaimById(id), "seat-01")).toBe(true);
    await expect.poll(() => page.evaluate(() => (window as any).__VRATA_DEBUG__?.currentSeatId), { timeout: 15_000 }).toBe("seat-01");
    await expect(page.locator("#status-line")).toContainText("Seated at");
    await expect(standUp).toBeVisible();
    expect(await page.locator("#meeting-panel-scroll").evaluate(panel => {
      panel.scrollTop = panel.scrollHeight;
      return panel.scrollTop > 0 && panel.scrollHeight - panel.clientHeight - panel.scrollTop <= 1;
    })).toBe(true);
    expect(await standUp.evaluate(button => {
      const rect = button.getBoundingClientRect();
      const hit = document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2);
      return { inSceneActions: button.parentElement?.id, inToolPanel: !!button.closest(".meeting-panel"),
        audioHidden: document.getElementById("meeting-audio")?.hidden,
        inViewport: rect.top >= 0 && rect.left >= 0 && rect.bottom <= innerHeight && rect.right <= innerWidth,
        uncovered: hit === button, tallEnough: rect.height >= 48 };
    })).toEqual({ inSceneActions: "meeting-scene-actions", inToolPanel: false, audioHidden: true,
      inViewport: true, uncovered: true, tallEnough: true });
    if (mobile) await standUp.tap(); else await standUp.click();
    await expect.poll(() => page.evaluate(() => (window as any).__VRATA_DEBUG__?.currentSeatId ?? null), { timeout: 15_000 }).toBeNull();
    await expect(standUp).toBeHidden();
    await expect(page.locator("#status-line")).toContainText("You are standing");
  } finally { await context?.close(); }
});

test("meeting tools explain unsupported capture without changing the producer or starting capture", async ({ browser, request }) => {
  test.setTimeout(180_000);
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, deviceScaleFactor: 0.5 });
  try {
    const page = await context.newPage();
    await page.addInitScript(() => { if (navigator.mediaDevices) Object.defineProperty(navigator.mediaDevices, "getDisplayMedia", { configurable: true, writable: true, value: undefined }); });
    const headers = { "x-vrata-admin-token": fixture.adminToken };
    const roomResponse = await request.post(`${fixture.origin}/api/rooms`, { headers, data: { tenantId: "demo-tenant", templateId: "meeting-room-basic", name: "Owned unsupported capture" } }); expect(roomResponse.status()).toBe(201);
    const room = await roomResponse.json(), invite = await request.post(`${fixture.origin}/api/rooms/${room.roomId}/invites`, { headers, data: { role: "host", expiresInSeconds: 600 } }); expect(invite.status()).toBe(201);
    await enter(page, (await invite.json()).inviteLink, "No capture"); await choosePanel(page, "present", true);
    await expect(page.locator("#start-share")).toBeDisabled();
    await expect(page.locator("#meeting-present-status")).toContainText("Screen sharing is unsupported on this device");
    expect(await page.evaluate(() => (window as any).__meetingCaptureCounts)).toEqual({ microphone: 0, screen: 0 });
  } finally { await context.close(); }
});

test("meeting workspace hands held keys and focus back to the scene without changing history", async ({ browser }) => {
  test.setTimeout(60_000);
  const context = await browser.newContext({ viewport: { width: 960, height: 720 }, deviceScaleFactor: 0.5 });
  try {
    const page = await context.newPage();
    await page.goto(new URL("/rooms/demo-room", process.env.BASE_URL ?? "http://127.0.0.1:4000").href);
    await expect.poll(() => page.evaluate(() => (window as any).__VRATA_DEBUG__?.roomStateConnected), { timeout: 30_000 }).toBe(true);
    const canvas = page.locator("#scene canvas");
    const editor = page.locator("#notes-editor");
    const sceneLink = page.locator("#meeting-to-scene");
    const historyLength = await page.evaluate(() => history.length);
    await canvas.focus();
    const pose = () => page.evaluate(() => ({ ...(window as any).__VRATA_DEBUG__.localPose.root }));
    const frames = () => page.evaluate(() => new Promise<void>(resolve => {
      let count = 0; const next = () => { if (++count >= 6) resolve(); else requestAnimationFrame(next); }; requestAnimationFrame(next);
    }));
    const before = await pose(); await page.keyboard.down("w"); await frames();
    const moved = await pose(); expect(Math.abs(moved.x - before.x) + Math.abs(moved.z - before.z)).toBeGreaterThan(0.01);
    await choosePanel(page, "notes", false);
    const stoppedInNotes = await pose();
    await page.locator("#notes-scope-select").selectOption("private");
    await expect(editor).toBeEnabled();
    await editor.fill("draft ");
    await page.keyboard.down("w");
    await frames();
    await expect(editor).toHaveValue("draft w");
    expect(await pose()).toEqual(stoppedInNotes);
    for (const width of [959, 960]) {
      await page.setViewportSize({ width, height: 720 });
      await expect(page.locator("#meeting-work-panel")).toBeVisible();
      await expect(editor).toBeFocused();
      await expect(editor).toHaveValue("draft w");
    }
    await page.evaluate(() => {
      window.dispatchEvent(new PageTransitionEvent("pagehide", { persisted: true }));
      window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true }));
    });
    await expect(editor).toBeFocused();
    for (let steps = 0; steps < 12 && !(await sceneLink.evaluate(link => document.activeElement === link)); steps++) {
      await page.keyboard.press("Tab");
    }
    await expect(sceneLink).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(canvas).toBeFocused();
    await page.keyboard.down("w"); // Chrome treats this as auto-repeat, since it has not received keyup.
    await frames();
    expect(await pose()).toEqual(stoppedInNotes);
    await page.keyboard.up("w");
    await page.keyboard.down("w"); await frames();
    await expect.poll(pose).not.toEqual(stoppedInNotes);
    await page.keyboard.press("Shift+Tab");
    await expect(sceneLink).toBeFocused();
    const stoppedAtSceneLink = await pose();
    await frames();
    expect(await pose()).toEqual(stoppedAtSceneLink);
    await page.keyboard.up("w");
    await expect(editor).toHaveValue("draft w");
    expect(await page.evaluate(() => ({ length: history.length, hash: location.hash }))).toEqual({ length: historyLength, hash: "" });
    await sceneLink.press("Enter");
    await page.keyboard.down("w"); await frames();
    await page.evaluate(() => window.dispatchEvent(new Event("blur"))); const stopped = await pose();
    await frames(); await page.keyboard.up("w"); expect(await pose()).toEqual(stopped);
  } finally { await context.close(); }
});

test("opening a tool releases pointer lock and closing uses a visible focus fallback", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 720 });
  await page.goto("/rooms/demo-room");
  await expect.poll(() => page.evaluate(() => (window as any).__VRATA_DEBUG__?.roomStateConnected), { timeout: 30_000 }).toBe(true);
  const canvas = page.locator("#scene canvas");
  await canvas.evaluate((element: HTMLCanvasElement) => {
    element.addEventListener("click", () => { void element.requestPointerLock(); }, { once: true });
  });
  await canvas.click();
  await expect.poll(() => page.evaluate(() => document.pointerLockElement?.matches("#scene canvas"))).toBe(true);
  await choosePanel(page, "notes", false);
  await expect.poll(() => page.evaluate(() => document.pointerLockElement === null)).toBe(true);

  const initiator = page.locator("#meeting-nav-notes");
  await initiator.evaluate((button: HTMLButtonElement) => { button.disabled = true; });
  await page.keyboard.press("Escape");
  await expect(page.locator("#meeting-work-panel")).toBeHidden();
  await expect(page.locator("#meeting-nav-present")).toBeFocused();
});
