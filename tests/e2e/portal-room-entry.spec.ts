import { expect, test, type APIRequestContext, type BrowserContext, type Page } from "@playwright/test";
import { openMeetingPanel } from "./meeting-tools-acceptance";
import { randomInt, randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { startReferenceTemplateFixture } from "./reference-template-fixture.js";

// Entry from the portal: the room speaks the participant's language, "Leave the space" returns to the page the grant
// came from (the platform's allowlist, never a URL from the grant), and a reload, Back or a language switch keeps the room.
test.use({ trace: "off", screenshot: "off", video: "off" });
test.describe.configure({ mode: "serial" });
const ULID = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const tenantId = `pt_${Array.from({ length: 26 }, () => ULID[randomInt(ULID.length)]).join("")}`;
const key = () => `key_${randomUUID().replaceAll("-", "")}`;
const policy = { policyId: "qa-demo-v1", templates: ["meeting-room-basic"], absoluteLifetimeSeconds: 1800, idleTimeoutSeconds: 600,
  maxParticipants: 4, features: { voice: false, screenShare: false, documents: false, upload: false, remoteBrowser: false } };
const returnTargets = {
  "catalog-entry": { ru: "https://ru.portal.test/demos/{id}", en: "https://en.portal.test/demos/{id}" },
  fallback: { ru: "https://ru.portal.test/", en: "https://en.portal.test/" }
};

let fixture: Awaited<ReturnType<typeof startReferenceTemplateFixture>>;
let sign: () => string;

test.beforeAll(async () => {
  test.setTimeout(240_000);
  expect(!!process.env.VRATA_TEST_POSTGRES_URL).toBe(true);
  const assertions = await import(pathToFileURL(resolve("apps/api/dist/testing/integration-assertions.js")).href);
  const signer = assertions.createIntegrationTestKey("portal-stage-e2e", "portal:stage");
  sign = () => assertions.signIntegrationAssertion(signer);
  fixture = await startReferenceTemplateFixture(process.env.VRATA_TEST_POSTGRES_URL!, {
    identityProtocol: 2, devRoleQuery: false,
    extraEnv: origin => ({
      VRATA_PORTAL_MANAGED: "true", VRATA_ADHOC_ROOMS: "false", VRATA_INTEGRATION_KEYS: assertions.integrationKeysEnv([signer]),
      VRATA_DEMO_POLICIES: JSON.stringify([policy]), VRATA_RETURN_TARGETS: JSON.stringify(returnTargets), RUNTIME_BASE_URL: origin
    })
  });
});
test.afterAll(async () => { await fixture?.close(); });

async function integration(request: APIRequestContext, method: "PUT" | "POST" | "PATCH", path: string, body: unknown) {
  const response = await request.fetch(`${fixture.origin}${path}`, { method, data: body, headers: { authorization: `Bearer ${sign()}`, "idempotency-key": key() } });
  return { status: response.status(), body: await response.json() };
}

let tenantReady = false;
async function demoEntry(request: APIRequestContext, returnContext?: unknown) {
  if (!tenantReady) {
    expect((await integration(request, "PUT", `/integration/v1/tenants/${tenantId}`, { displayName: "Demo" })).status).toBe(200);
    tenantReady = true;
  }
  const room = await integration(request, "POST", `/integration/v1/tenants/${tenantId}/rooms`, {
    kind: "demo-instance", template: { templateId: "meeting-room-basic", version: "2.0.0" }, name: "Demo meeting",
    accessUntil: new Date(Date.now() + 1_200_000).toISOString(), demoPolicyId: "qa-demo-v1" });
  expect(room.status, JSON.stringify(room.body)).toBe(201);
  const grant = await integration(request, "POST", `/integration/v1/tenants/${tenantId}/rooms/${room.body.roomId}/grants`,
    { role: "guest", purpose: "invite", maxUses: 2, ...(returnContext ? { returnContext } : {}) });
  expect(grant.status, JSON.stringify(grant.body)).toBe(201);
  return { roomId: room.body.roomId as string, entryUrl: grant.body.entryUrl as string, roomPath: `/integration/v1/tenants/${tenantId}/rooms/${room.body.roomId}` };
}

// The portal pages are not served here: the browser gets a stub for every portal.test address.
async function portalContext(browser: import("@playwright/test").Browser, cookieLocale?: "ru" | "en"): Promise<BrowserContext> {
  const context = await browser.newContext({ locale: "en-US" });
  await context.route(/^https:\/\/[a-z]+\.portal\.test\//, route => route.fulfill({ status: 200, contentType: "text/html", body: "<!doctype html><title>portal</title><h1 id=\"portal-page\">portal</h1>" }));
  if (cookieLocale) await context.addCookies([{ name: "vrata-locale", value: cookieLocale, url: fixture.origin }]);
  return context;
}

const debug = (page: Page) => page.evaluate(() => {
  const state = (window as any).__VRATA_DEBUG__;
  return { connected: Boolean(state?.roomStateConnected), participantId: state?.participantId as string | undefined };
});

async function enter(page: Page, entryUrl: string, name: string, button = "#guest-enter-without-audio") {
  await page.goto(entryUrl);
  expect(page.url()).not.toContain("grant=");
  await page.locator("#guest-name-input").fill(name);
  await page.locator(button).click({ noWaitAfter: true });
  await expect.poll(async () => (await debug(page)).connected, { timeout: 60_000 }).toBe(true);
}

test("a Russian guest gets the room in Russian, switches language in place, and a reload keeps the room", async ({ browser, request }) => {
  test.setTimeout(180_000);
  const { entryUrl } = await demoEntry(request, { kind: "catalog-entry", id: "meeting-room", locale: "ru" });
  const context = await portalContext(browser, "ru");
  try {
    const page = await context.newPage();
    await page.goto(entryUrl);
    await expect(page.locator("#guest-onboarding-title")).toHaveText("Вход в комнату");
    await expect(page.locator("html")).toHaveAttribute("lang", "ru");
    await expect(page.locator("#guest-enter-without-audio")).toHaveText("Войти без звука");
    await page.locator("#guest-name-input").fill("Аня");
    await page.locator("#guest-enter-without-audio").click({ noWaitAfter: true });
    await expect.poll(async () => (await debug(page)).connected, { timeout: 60_000 }).toBe(true);
    await expect(page.locator("#leave-space")).toHaveText("Выйти");
    await expect(page.locator("#join-audio")).toHaveAccessibleName("Подключить звук без микрофона");
    await expect(page.locator("#meeting-nav-audio")).toHaveAccessibleName("Настроить звук");
    await expect(page.locator("#meeting-nav-people")).toHaveText("Участники");
    const desktop = page.viewportSize()!;
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(page.locator("#meeting-nav-audio")).toHaveAccessibleName("Звук");
    await expect(page.locator(".meeting-personal button:visible")).toHaveCount(4);
    await page.setViewportSize(desktop);
    const roomUrl = page.url();
    const { participantId } = await debug(page);

    await openMeetingPanel(page, "room");
    await page.locator("#language-select").selectOption("en");
    await expect(page.locator("#leave-space")).toHaveText("Leave");
    await expect(page.locator("#meeting-nav-audio")).toHaveAccessibleName("Audio settings");
    await expect(page.locator("html")).toHaveAttribute("lang", "en");
    expect(page.url()).toBe(roomUrl);
    expect(await debug(page)).toEqual({ connected: true, participantId });

    await page.reload();
    await expect.poll(async () => (await debug(page)).connected, { timeout: 60_000 }).toBe(true);
    expect((await debug(page)).participantId).toBe(participantId);
    await expect(page.locator("#guest-onboarding")).toBeHidden();
    await expect(page.locator("#leave-space")).toHaveText("Leave", { timeout: 1000 });
  } finally {
    await context.close();
  }
});

test("leaving the space removes the participant for the others and returns to the card; Back enters the same room again", async ({ browser, request }) => {
  test.setTimeout(180_000);
  const { roomId, entryUrl } = await demoEntry(request, { kind: "catalog-entry", id: "meeting-room", locale: "ru" });
  const context = await portalContext(browser);
  const otherContext = await portalContext(browser);
  try {
    const page = await context.newPage();
    await page.goto(entryUrl);
    // Leaving is offered once the room is entered, not during the preflight or the boot.
    await expect(page.locator("#leave-space")).toBeDisabled();
    await page.locator("#guest-name-input").fill("Guest");
    await page.locator("#guest-enter-without-audio").click({ noWaitAfter: true });
    await expect.poll(async () => (await debug(page)).connected, { timeout: 60_000 }).toBe(true);
    await expect(page.locator("#leave-space")).toBeEnabled({ timeout: 30_000 });
    await expect(page.locator("html")).toHaveAttribute("lang", "en", { timeout: 1000 });
    const { participantId } = await debug(page);
    const other = await otherContext.newPage();
    await enter(other, entryUrl, "Other");
    const seen = () => other.evaluate(() => ((window as any).__VRATA_DEBUG__?.remoteParticipants ?? []).map((participant: { participantId: string }) => participant.participantId));
    await expect.poll(seen, { timeout: 30_000 }).toContain(participantId);

    const presenceRemoved = page.waitForRequest(request => request.method() === "DELETE" && request.url().includes(`/api/rooms/${roomId}/presence/`));
    await page.locator("#leave-space").click();
    await presenceRemoved;
    await expect.poll(seen, { timeout: 30_000 }).not.toContain(participantId);
    // An English browser goes to the English card, whatever language the inviter had.
    await page.waitForURL("https://en.portal.test/demos/meeting-room");
    await expect(page.locator("#portal-page")).toBeVisible();

    await page.goBack();
    await expect.poll(async () => (await debug(page)).connected, { timeout: 60_000 }).toBe(true);
    expect((await debug(page)).participantId).toBe(participantId);
    expect(new URL(page.url()).pathname).toBe(`/rooms/${roomId}`);
  } finally {
    await context.close();
    await otherContext.close();
  }
});

test("without a return context the fallback page is the way back", async ({ browser, request }) => {
  test.setTimeout(180_000);
  const context = await portalContext(browser, "ru");
  try {
    const page = await context.newPage();
    await enter(page, (await demoEntry(request)).entryUrl, "Гость");
    await page.locator("#leave-space").click();
    await page.waitForURL("https://ru.portal.test/");
  } finally {
    await context.close();
  }
});

test("a tab without a way back leaves to the left screen, the boot does not enter again, and the guest can return", async ({ browser, request }) => {
  test.setTimeout(240_000);
  const context = await portalContext(browser, "ru");
  try {
    const page = await context.newPage();
    await enter(page, (await demoEntry(request)).entryUrl, "Гость");
    // The way back removed by hand, as in a tab that lost it.
    await page.evaluate(() => { for (const key of Object.keys(sessionStorage)) if (key.startsWith("vrata.return.")) sessionStorage.removeItem(key); });
    await page.reload();
    await expect.poll(async () => (await debug(page)).connected, { timeout: 60_000 }).toBe(true);
    await page.locator("#leave-space").click();
    await expect(page.locator("#space-left")).toBeVisible();
    await expect(page.locator("#space-left-title")).toHaveText("Вы покинули пространство");
    await expect.poll(async () => (await debug(page)).connected).toBe(false);
    // Leaving may come while the scene still loads: the boot finishes locally and does not enter the room again.
    await expect.poll(() => page.evaluate(() => (window as any).__VRATA_DEBUG__?.sceneDebug?.state), { timeout: 90_000 }).toBe("loaded");
    await page.waitForTimeout(2000);
    expect((await debug(page)).connected).toBe(false);
    await expect(page.locator("#space-left")).toBeVisible();
    await page.locator("#space-left-rejoin").click();
    await expect.poll(async () => (await debug(page)).connected, { timeout: 60_000 }).toBe(true);
  } finally {
    await context.close();
  }
});

test("a room paused by the portal can still be left back to the card", async ({ browser, request }) => {
  test.setTimeout(180_000);
  const { entryUrl, roomId, roomPath } = await demoEntry(request, { kind: "catalog-entry", id: "meeting-room", locale: "ru" });
  const context = await portalContext(browser, "ru");
  try {
    const page = await context.newPage();
    // Pause after entry while the last browser capability check is still pending.
    // Keep the native result and leave the pre-join check alone.
    await page.addInitScript(() => {
      const tab = window as any;
      const xr = navigator.xr!;
      const supported = xr.isSessionSupported.bind(xr);
      xr.isSessionSupported = async mode => {
        const result = await supported(mode);
        if (mode === "immersive-vr" && tab.__VRATA_DEBUG__?.sceneDebug?.state === "loaded" && !tab.releaseBootProbe) {
          await new Promise<void>(resolve => { tab.releaseBootProbe = resolve; });
        }
        return result;
      };
    });
    await enter(page, entryUrl, "Гость");
    await expect(page.locator("#leave-space")).toBeEnabled({ timeout: 60_000 });
    await page.waitForFunction(() => typeof (window as any).releaseBootProbe === "function");
    const paused = await integration(request, "PATCH", `${roomPath}/access`, { expectedRevision: 0, status: "paused" });
    expect(paused.status, JSON.stringify(paused.body)).toBe(200);
    await expect(page.locator("#status-line")).toHaveText("Комната на паузе", { timeout: 60_000 });
    let presenceReadAfterPause = false;
    page.on("request", req => {
      if (req.method() === "GET" && new URL(req.url()).pathname === `/api/rooms/${roomId}/presence`) presenceReadAfterPause = true;
    });
    await page.evaluate(() => (window as any).releaseBootProbe());
    await page.locator("#leave-space").click();
    await page.waitForURL("https://ru.portal.test/demos/meeting-room");
    await expect(page.locator("#portal-page")).toBeVisible();
    expect(presenceReadAfterPause).toBe(false);
  } finally {
    await context.close();
  }
});

test("a refused microphone is explained in the guest's language and the guest still enters", async ({ browser, request }) => {
  test.setTimeout(180_000);
  const context = await portalContext(browser, "ru");
  try {
    const page = await context.newPage();
    await page.addInitScript(() => {
      const devices = navigator.mediaDevices;
      Object.defineProperty(navigator, "mediaDevices", { configurable: true, value: {
        enumerateDevices: devices?.enumerateDevices?.bind(devices) ?? (async () => []),
        getUserMedia: async () => { throw new DOMException("blocked", "NotAllowedError"); }
      } });
    });
    await page.goto((await demoEntry(request, { kind: "catalog-entry", id: "meeting-room", locale: "ru" })).entryUrl);
    await page.locator("#guest-name-input").fill("Без звука");
    await page.locator("#guest-check-microphone").click();
    await expect(page.locator("#guest-onboarding-status")).toHaveText(/Браузер запретил доступ к микрофону/);
    await expect(page.locator("#guest-join-muted")).toBeChecked();
    await page.locator("#guest-enter-room").click({ noWaitAfter: true });
    await expect.poll(async () => (await debug(page)).connected, { timeout: 60_000 }).toBe(true);
    expect(await page.evaluate(() => (window as any).__VRATA_DEBUG__?.media?.publishedAudio)).toBe(false);
  } finally {
    await context.close();
  }
});
