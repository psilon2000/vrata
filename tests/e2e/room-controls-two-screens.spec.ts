import { expect, test, type APIRequestContext, type Browser, type Locator, type Page, type TestInfo } from "@playwright/test";
import { PDFDocument, rgb } from "pdf-lib";
import type { RuntimeTestApi } from "../../apps/runtime-web/src/testing/runtime-test-api";
import { completeGuestEntry } from "./guest-entry";
import { startLocalLiveKitFixture } from "./local-livekit-fixture";
import { chooseMeetingPanel, confirmPersonAction, meetingRequest, personAction } from "./meeting-tools-acceptance";
import { startReferenceTemplateFixture } from "./reference-template-fixture";
import { createLegacyStagingRoom, enterStagingRoomAsHost, releaseLegacyStagingRoom, stagingInvitation } from "./staging-legacy-room";

const main = "debug-main";
const laptop = "laptop-screen";
const sceneViewport = { width: 960, height: 600 };
const portrait = { width: 390, height: 844, visibleHeight: 330 };
const landscape = { width: 844, height: 390, visibleHeight: 240 };
const privateNote = "Keep my private meeting note";
type DocumentRecord = { documentId: string; uploadedBy: string; linkedSurfaceId: string | null };
type ActiveMaterial = {
  objectId: string; surfaceId: string; ownerParticipantId: string; type: string; revision: number;
  state: { documentId: string | null; currentPage?: number };
};
type ViewportPoint = { x: number; y: number };
type Rgb = [number, number, number];

test.use({ trace: "off", screenshot: "off", video: "off" });

async function makePdf() {
  const pdf = await PDFDocument.create();
  for (const [index, color] of [rgb(.87, .10, .10), rgb(.10, .82, .14)].entries()) {
    const page = pdf.addPage([640, 360]);
    page.drawRectangle({ x: 0, y: 0, width: 640, height: 360, color });
    page.drawText(`Room controls baseline: page ${index + 1}`, { x: 32, y: 300, size: 24, color: rgb(1, 1, 1) });
  }
  return Buffer.from(await pdf.save());
}

async function makePng(page: Page, colors: [string, string]) {
  const data = await page.evaluate(([left, right]) => {
    const canvas = document.createElement("canvas");
    canvas.width = 320; canvas.height = 180;
    const context = canvas.getContext("2d")!;
    context.fillStyle = left; context.fillRect(0, 0, 160, 180);
    context.fillStyle = right; context.fillRect(160, 0, 160, 180);
    return canvas.toDataURL("image/png").split(",")[1]!;
  }, colors);
  return Buffer.from(data, "base64");
}

async function upload(page: Page, path: string, ownerParticipantId: string,
  file: { name: string; mimeType: string; buffer: Buffer }): Promise<DocumentRecord> {
  await page.locator("#document-upload-input").setInputFiles(file);
  const uploaded = page.waitForResponse(response => response.request().method() === "POST" && new URL(response.url()).pathname === path);
  void uploaded.catch(() => undefined);
  await page.locator("#document-upload-button").click();
  const response = await uploaded;
  expect(response.status()).toBe(201);
  const { document } = await response.json() as { document: DocumentRecord };
  expect(document).toMatchObject({ uploadedBy: ownerParticipantId, linkedSurfaceId: null });
  await expect(page.locator("#document-select")).toHaveValue(document.documentId);
  return document;
}

async function showSelectedDocument(page: Page, surfaceId: string) {
  await page.locator("#media-surface-select").selectOption(surfaceId);
  await page.locator("#document-surface-button").click();
}

function barrier() {
  let release!: () => void;
  const untilReleased = new Promise<void>(resolve => { release = resolve; });
  return { release, untilReleased };
}

function observeSelect(page: Page, roomId: string) {
  let mode: "pass" | "reject" | "drop" = "pass";
  const commands: Array<{ type: string; surfaceId?: string; commandId?: string; patch?: { type: string; widthPx?: number } }> = [];
  const outcomes: boolean[] = [];
  const replies: Array<{ accepted: boolean; blockedReason?: string; objectId?: string; surfaceId?: string }> = [];
  const ready = page.routeWebSocket(url => url.searchParams.get("roomId") === roomId && url.searchParams.has("accessToken"), socket => {
    const server = socket.connectToServer();
    let intercepted: string | undefined;
    let drop = false;
    socket.onMessage(data => {
      if (typeof data !== "string") { server.send(data); return; }
      const command = JSON.parse(data);
      if (command.type.startsWith("surface_")) commands.push(command);
      if (mode !== "pass" && command.commandId?.startsWith("vrata-bind:")) {
        intercepted = command.commandId;
        drop = mode === "drop";
        if (mode === "reject") command.patch.widthPx = 0; // Real WS rejection, original command ID.
        mode = "pass";
        server.send(JSON.stringify(command));
      } else server.send(data);
    });
    server.onMessage(data => {
      if (typeof data === "string") {
        const reply = JSON.parse(data);
        if (reply.result?.surfaceId) replies.push({ accepted: reply.result.accepted, blockedReason: reply.result.blockedReason,
          objectId: reply.result.objectId, surfaceId: reply.result.surfaceId });
        if (intercepted && reply.result?.commandId === intercepted) {
          outcomes.push(reply.result.accepted);
          intercepted = undefined;
          if (drop) return;
        }
      }
      socket.send(data);
    });
  });
  return { ready, commands, outcomes, replies, next(value: typeof mode) { mode = value; } };
}

async function openInvitation(page: Page, origin: string, link: string) {
  const destination = new URL(link, origin);
  // Playwright includes page.goto URLs in report step titles. Let the browser
  // follow the original link without copying its query into those titles.
  await Promise.all([
    page.waitForEvent("domcontentloaded", { timeout: 15_000 }),
    page.evaluate(url => { window.setTimeout(() => window.location.replace(url), 0); }, destination.href)
  ]);
  const arrived = new URL(page.url());
  if (arrived.origin !== destination.origin || arrived.pathname !== destination.pathname) throw new Error("unexpected_invitation_destination");
}

function hostInvitationPage(page: Page, origin: string): Page {
  return new Proxy(page, {
    get(target, property) {
      if (property === "goto") return (link: string) => openInvitation(target, origin, link);
      const value = Reflect.get(target, property);
      return typeof value === "function" ? value.bind(target) : value;
    }
  });
}

function readScreen(page: Page, surfaceId: string) {
  return page.evaluate(surfaceId => {
    const media = (window as any).__VRATA_DEBUG__?.mediaObjects;
    const surface = media?.surfaces.find((entry: { surfaceId: string }) => entry.surfaceId === surfaceId);
    const object: ActiveMaterial | undefined = media?.objects.find((entry: ActiveMaterial) => entry.objectId === surface?.activeObjectId);
    return { visible: surface?.runtimeVisible === true, worldPosition: surface?.worldPosition ?? null,
      material: object ? { type: object.type, objectId: object.objectId, owner: object.ownerParticipantId,
        surfaceId: object.surfaceId, documentId: object.state.documentId, page: object.state.currentPage ?? null, revision: object.revision } : null };
  }, surfaceId);
}

// Project two interior points per physical mesh. The texture, WebGL canvas
// and composited page are separate observations of those same points.
async function sampleScene(page: Page) {
  return page.evaluate(([main, laptop]) => {
    const api = (window as Window & { __VRATA_TEST__?: RuntimeTestApi }).__VRATA_TEST__!;
    const scene = document.querySelector<HTMLCanvasElement>("#scene > canvas")!;
    const scratch = document.createElement("canvas");
    scratch.width = scratch.height = 1;
    const context = scratch.getContext("2d", { willReadFrequently: true })!;
    return [main, laptop].flatMap(surfaceId => [.25, .75].map(u => {
      const v = .5;
      const texture = api.sampleMediaSurfaceTexture(surfaceId, { u, v }, { width: .01, height: .01 })?.samples[0] ?? null;
      const point = api.getMediaSurfaceClientPosition(surfaceId, u, v);
      if (!point || point.x < 0 || point.x >= innerWidth || point.y < 0 || point.y >= innerHeight) {
        return { surfaceId, u, v, point: null, texture, canvas: null, unobstructed: false };
      }
      context.clearRect(0, 0, 1, 1);
      context.drawImage(scene, Math.floor(point.x * scene.width / innerWidth),
        Math.floor(point.y * scene.height / innerHeight), 1, 1, 0, 0, 1, 1);
      const pixels = context.getImageData(0, 0, 1, 1).data;
      const canvas: Rgb | null = pixels[3] ? [pixels[0]!, pixels[1]!, pixels[2]!] : null;
      return { surfaceId, u, v, point, texture, canvas, unobstructed: document.elementFromPoint(point.x, point.y) === scene };
    }));
  }, [main, laptop] as const);
}

async function sampleComposite(page: Page, points: ViewportPoint[]) {
  const png = await page.screenshot({ type: "png", scale: "css" });
  return page.evaluate(async ({ png, points }) => {
    const bytes = Uint8Array.from(atob(png), character => character.charCodeAt(0));
    const bitmap = await createImageBitmap(new Blob([bytes], { type: "image/png" }));
    try {
      // The projection uses viewport coordinates, so the screenshot must have
      // one image pixel per CSS pixel, irrespective of the scene's backing scale.
      if (bitmap.width !== innerWidth || bitmap.height !== innerHeight) throw new Error("unexpected_composite_dimensions");
      const scratch = document.createElement("canvas");
      scratch.width = scratch.height = 1;
      const context = scratch.getContext("2d", { willReadFrequently: true })!;
      return points.map(({ x, y }): Rgb => {
        context.drawImage(bitmap, Math.floor(x), Math.floor(y), 1, 1, 0, 0, 1, 1);
        const pixel = context.getImageData(0, 0, 1, 1).data;
        return [pixel[0]!, pixel[1]!, pixel[2]!];
      });
    } finally {
      bitmap.close();
    }
  }, { png: png.toString("base64"), points });
}

function colorOf(rgb: Rgb | null) {
  if (!rgb) return null;
  const [r, g, b] = rgb;
  if (g > r + 50 && g > b + 50) return "green";
  if (r > g + 50 && b > g + 50) return "magenta";
  if (g > r + 50 && b > r + 50) return "cyan";
  return "other";
}

async function expectReachableInVisibleViewport(control: Locator) {
  await expect(control).toBeEnabled();
  const geometry = await control.evaluate(button => {
    const viewport = window.visualViewport!;
    const rect = button.getBoundingClientRect();
    const scrollArea = button.closest(".meeting-shows")?.getBoundingClientRect();
    const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
    return { control: button.id || button.tagName, rect: rect.toJSON(),
      scrollArea: scrollArea?.toJSON(),
      viewport: { left: viewport.offsetLeft, top: viewport.offsetTop, width: viewport.width, height: viewport.height },
      receivesPointer: button.contains(hit), hit: hit?.id || hit?.tagName };
  });
  const { rect, scrollArea, viewport, receivesPointer } = geometry;
  expect({
    minimumSize: rect.width >= 48 && rect.height >= 48,
    withinViewport: rect.left >= viewport.left - 1 && rect.right <= viewport.left + viewport.width + 1 &&
      rect.top >= viewport.top - 1 && rect.bottom <= viewport.top + viewport.height + 1,
    withinShows: !scrollArea || (rect.left >= scrollArea.left - 1 && rect.right <= scrollArea.right + 1 &&
      rect.top >= scrollArea.top - 1 && rect.bottom <= scrollArea.bottom + 1),
    receivesPointer
  }, JSON.stringify(geometry)).toEqual({ minimumSize: true, withinViewport: true, withinShows: true, receivesPointer: true });
}

async function expectEditorReachableInVisibleViewport(editor: Locator) {
  const geometry = await editor.evaluate(element => {
    const viewport = window.visualViewport!;
    const editor = element.getBoundingClientRect();
    const scrollRegion = element.closest("#meeting-panel-scroll")!;
    const scroller = scrollRegion.getBoundingClientRect();
    const top = Math.max(editor.top, scroller.top, viewport.offsetTop);
    const bottom = Math.min(editor.bottom, scroller.bottom, viewport.offsetTop + viewport.height);
    const hit = bottom > top && document.elementFromPoint(editor.left + editor.width / 2, (top + bottom) / 2);
    return {
      exposedHeight: bottom - top, receivesPointer: hit === element,
      editor: editor.toJSON(), scroller: scroller.toJSON(), scrollTop: scrollRegion.scrollTop,
      heights: Object.fromEntries([
        ".meeting-header", ".meeting-shows", ".meeting-personal", "#meeting-work-panel > .meeting-panel-header",
        "#meeting-transition-status", "#meeting-to-scene", "#meeting-notes-warning",
      ].map(selector => [selector, document.querySelector(selector)!.getBoundingClientRect().height])),
    };
  });
  expect(geometry.exposedHeight, JSON.stringify(geometry)).toBeGreaterThanOrEqual(24);
  expect(geometry.receivesPointer, JSON.stringify(geometry)).toBe(true);
}

async function setKeyboardViewport(page: Page, viewport: typeof portrait) {
  await page.setViewportSize({ width: viewport.width, height: viewport.height });
  await page.evaluate(visibleHeight => {
    // Emulate the viewport resize caused by a system keyboard, not the keyboard UI.
    const viewport = window.visualViewport!;
    Object.defineProperty(viewport, "height", { configurable: true, value: visibleHeight });
    viewport.dispatchEvent(new Event("resize"));
  }, viewport.visibleHeight);
  const shell = page.locator("#meeting-shell");
  await expect(shell).toHaveAttribute("data-low-viewport", "");
  await expect(shell).toHaveCSS("height", `${viewport.visibleHeight}px`);
}

async function restoreSceneViewport(page: Page) {
  await page.evaluate(() => {
    const viewport = window.visualViewport!;
    Reflect.deleteProperty(viewport, "height");
    viewport.dispatchEvent(new Event("resize"));
  });
  await page.setViewportSize(sceneViewport);
}

test("room controls: addressed stop from Notes on two physical document screens", async ({ browser, playwright }, testInfo) => {
  test.setTimeout(300_000);
  const postgresUrl = process.env.VRATA_TEST_POSTGRES_URL;
  expect(Boolean(postgresUrl), "a dedicated local fixture PostgreSQL is required").toBe(true);
  const livekit = await startLocalLiveKitFixture();
  let fixture: Awaited<ReturnType<typeof startReferenceTemplateFixture>> | undefined;
  let request: APIRequestContext | undefined;
  let runFailed = false;
  try {
    fixture = await startReferenceTemplateFixture(postgresUrl!, { devRoleQuery: false, livekitUrl: livekit.url });
    request = await playwright.request.newContext({ baseURL: fixture.origin });
    await runTwoScreens(browser, request, fixture.origin, fixture.adminToken, testInfo);
  } catch (error) {
    runFailed = true;
    throw error;
  } finally {
    const cleanup = await Promise.allSettled([request?.dispose(), fixture?.close(), livekit.close()]);
    const cleaned = cleanup.every(result => result.status === "fulfilled");
    if (runFailed) {
      if (!cleaned) console.warn("two_screen_fixture_cleanup_unconfirmed");
    } else {
      expect(cleaned, "dispose API context and close isolated fixture").toBe(true);
    }
  }
});

test("room controls: addressed stop from Notes on two physical document screens @staging-extended",
  async ({ browser, request }, testInfo) => {
    test.setTimeout(300_000);
    const base = process.env.BASE_URL, token = process.env.STAGING_ADMIN_TOKEN;
    expect(Boolean(base && token), "the published test needs the staging URL and admin token").toBe(true);
    await runTwoScreens(browser, request, new URL(base!).origin, token!, testInfo);
  });

async function runTwoScreens(browser: Browser, request: APIRequestContext, origin: string, token: string, testInfo: TestInfo) {
      const headers = { "x-vrata-admin-token": token };
      const created = await meetingRequest(() => createLegacyStagingRoom(request, "documents", { headers, data: {
        tenantId: "demo-tenant", templateId: "meeting-room-basic", name: "Two document screens", visibility: "private"
      } }));
      expect(created.ok()).toBe(true);
      const room = await created.json();
      const roomId = room.roomId as string;
      const path = `/api/rooms/${roomId}/documents`;
      const contexts: Array<Awaited<ReturnType<typeof browser.newContext>>> = [];
      const invitations: Array<Awaited<ReturnType<typeof stagingInvitation>>> = [];
      const query = { debug: "1", scenefit: "0", audiomock: "1" };
      const releaseUnlink = barrier();
      async function newPage(mobile = false) {
        const context = await browser.newContext({ baseURL: origin, viewport: sceneViewport, deviceScaleFactor: .5,
          isMobile: mobile, hasTouch: mobile });
        contexts.push(context);
        return context.newPage();
      }
      async function linkedSurface(documentId: string) {
        const response = await meetingRequest(() => request.get(path, { headers }));
        expect(response.ok()).toBe(true);
        const { items } = await response.json() as { items: DocumentRecord[] };
        const record = items.find(item => item.documentId === documentId);
        expect(record).toBeDefined();
        return record!.linkedSurfaceId;
      }
      const role = (page: Page) => page.evaluate(() => (window as any).__VRATA_DEBUG__?.access?.role as string | undefined);
      const participant = (page: Page) => page.evaluate(() => (window as any).__VRATA_DEBUG__?.participantId as string);

      let scenarioFailed = false;
      try {
        // Each local fixture has a separate PostgreSQL schema. Keep the
        // pre-seeded room ID; createLegacyStagingRoom selects the retry slot.
        expect(roomId).toBe(`qa-legacy-documents-${testInfo.retry}`);
        expect(room).toMatchObject({ templateId: "meeting-room-basic", templateVersion: "0.1.0", sceneBundleUrl: null });
        const host = await newPage();
        // The helper already revokes a Host invitation if entry fails.
        try {
          invitations.push(await enterStagingRoomAsHost(hostInvitationPage(host, origin), request, roomId, headers, "Two screens host", query));
        } catch {
          throw new Error("host_invitation_entry_failed");
        }
        const presenter = await newPage(true);
        const wire = observeSelect(presenter, roomId);
        await wire.ready;
        const guards: Array<{ action: string; status: number }> = [];
        presenter.on("response", response => {
          if (new URL(response.url()).pathname.endsWith("/surface-guard")) guards.push({
            action: response.request().method() === "GET" ? "read" : response.request().postDataJSON()?.action,
            status: response.status()
          });
        });
        const memberInvite = await meetingRequest(() => stagingInvitation(request, roomId, headers, "member", query));
        invitations.push(memberInvite);
        // Neither navigation nor incomplete onboarding should report the URL.
        try {
          await openInvitation(presenter, origin, memberInvite.link);
          await completeGuestEntry(presenter, "Two screens presenter");
        } catch {
          throw new Error("member_invitation_entry_failed");
        }
        await expect.poll(() => role(host)).toBe("host");
        await expect.poll(() => role(presenter)).toBe("member");
        const hostId = await participant(host), presenterId = await participant(presenter);
        expect(Boolean(hostId && presenterId && hostId !== presenterId)).toBe(true);
        const clients = [host, presenter];
        async function prepareScreenView(client: Page) {
          const other = client === host ? presenter : host;
          const otherId = client === host ? presenterId : hostId;
          // Both clients use the same camera pose for pixel comparisons. Move
          // the other avatar behind that camera so its mesh cannot cover the screens.
          const behindCamera = { x: .1, y: .25, z: 3.8 };
          await other.bringToFront();
          expect(await other.evaluate(position => (window as Window & { __VRATA_TEST__?: RuntimeTestApi }).__VRATA_TEST__
            ?.setSceneReviewPose({ position, yaw: 0, pitch: 0, fovDegrees: 63 }), behindCamera)).toBe(true);
          await client.bringToFront();
          expect(await client.evaluate(() => (window as Window & { __VRATA_TEST__?: RuntimeTestApi }).__VRATA_TEST__
            ?.setSceneReviewPose({ position: { x: .1, y: .25, z: 2.4 }, yaw: 0, pitch: 0, fovDegrees: 63 }))).toBe(true);
          await expect.poll(() => client.evaluate(id =>
            (window as any).__VRATA_DEBUG__?.remoteParticipants?.find((person: { participantId: string }) =>
              person.participantId === id)?.root.z, otherId), { timeout: 20_000 })
            .toBeGreaterThan(3.5);
        }
        for (const client of clients) {
          await expect.poll(() => client.evaluate(() =>
            (window as any).__VRATA_DEBUG__?.mediaObjects?.surfaces?.filter((surface: { runtimeVisible: boolean }) => surface.runtimeVisible)
              .map((surface: { surfaceId: string }) => surface.surfaceId)), { timeout: 30_000 }).toEqual(expect.arrayContaining([main, laptop]));
        }

        await chooseMeetingPanel(presenter, "present", false);
        await expect(presenter.locator("#document-upload-button")).toHaveCount(1);
        await expect(presenter.locator("#document-upload-button")).toBeVisible();
        await expect(presenter.locator("#document-upload-button")).toBeDisabled();
        await expect(presenter.locator("#host-controls")).toHaveCount(1);
        await expect(presenter.locator("#host-controls")).toHaveAttribute("hidden", "");
        await expect(presenter.locator('[data-host-action="grant-presenter"]')).toHaveCount(0);

        await chooseMeetingPanel(host, "present", false);
        const pdf = await upload(host, path, hostId, { name: "main-screen.pdf", mimeType: "application/pdf", buffer: await makePdf() });
        await showSelectedDocument(host, main);
        await expect(host.locator("#presentation-next")).toBeEnabled();
        const originalPdf = (await readScreen(host, main)).material!;
        const otherPdf = await upload(host, path, hostId, { name: "alternate-main.pdf", mimeType: "application/pdf", buffer: await makePdf() });
        await expect.poll(() => readScreen(presenter, main)).toMatchObject({ material: originalPdf });
        const dialog = host.locator("#meeting-replace-dialog");
        await showSelectedDocument(host, main);
        await expect(dialog).toBeVisible();
        await expect(dialog).toContainText("main-screen.pdf");
        await expect(dialog).toContainText("alternate-main.pdf");
        await expect(host.locator("#meeting-replace-cancel")).toBeFocused();
        await host.keyboard.press("Escape");
        await expect(dialog).toBeHidden();
        await expect(host.locator("#document-surface-button")).toBeFocused();
        expect((await readScreen(host, main)).material).toEqual(originalPdf);
        expect(await linkedSurface(otherPdf.documentId)).toBeNull();
        await showSelectedDocument(host, main);
        await host.locator("#meeting-replace-confirm").click();
        await expect.poll(() => readScreen(presenter, main)).toMatchObject({ material: { objectId: originalPdf.objectId, documentId: otherPdf.documentId } });
        await host.locator("#document-select").selectOption(pdf.documentId);
        await showSelectedDocument(host, main);
        await host.locator("#meeting-replace-confirm").click();
        await expect.poll(() => readScreen(presenter, main)).toMatchObject({ material: { objectId: originalPdf.objectId, documentId: pdf.documentId } });
        await host.locator("#presentation-next").click();

        await chooseMeetingPanel(host, "people", false);
        await expect(personAction(host, presenterId, "grant-presenter")).toBeEnabled();
        const grant = host.waitForResponse(response => response.request().method() === "POST"
          && new URL(response.url()).pathname === `/api/rooms/${roomId}/presenters/${encodeURIComponent(presenterId)}/grant`);
        void grant.catch(() => undefined);
        await confirmPersonAction(host, presenterId, "grant-presenter");
        expect((await grant).status()).toBe(200);
        await expect.poll(() => role(presenter), { timeout: 20_000 }).toBe("presenter");
        await expect(presenter.locator("#document-upload-button")).toBeEnabled();
        const png = await upload(presenter, path, presenterId, { name: "laptop-screen.png", mimeType: "image/png",
          buffer: await makePng(presenter, ["#d824d8", "#24d8d8"]) });
        wire.next("reject");
        await showSelectedDocument(presenter, laptop);
        await expect(presenter.locator("#meeting-transition-status")).toContainText("The selected document was not started.", { timeout: 20_000 }).catch(async error => {
          await testInfo.attach("guarded-selection", { contentType: "application/json", body: JSON.stringify({ guards, replies: wire.replies,
            commands: wire.commands.map(({ type, surfaceId }) => ({ type, surfaceId })), screen: await readScreen(presenter, laptop) }) });
          throw error;
        });
        expect(wire.outcomes).toEqual([false]);
        await expect.poll(() => readScreen(host, laptop)).toMatchObject({ visible: true, material: null });
        await expect.poll(() => linkedSurface(png.documentId)).toBeNull();

        wire.next("drop");
        await showSelectedDocument(presenter, laptop);
        await expect(presenter.locator("#meeting-transition-status")).toContainText("The selected document is currently on this surface", { timeout: 25_000 });
        expect(wire.outcomes).toEqual([false, true]);
        expect(wire.commands.filter(command => command.type === "surface_stop_object" && command.surfaceId === laptop)).toHaveLength(1);
        for (const client of [host, presenter]) {
          await client.locator("#meeting-panel-close").click();
          await expect(client.locator("#meeting-work-panel")).toBeHidden();
        }

        const pdfMaterial = { type: "pdf-presentation", owner: hostId, surfaceId: main, documentId: pdf.documentId, page: 2 };
        const pngMaterial = { type: "image-viewer", owner: presenterId, surfaceId: laptop, documentId: png.documentId, page: null };
        const evidence: Array<{
          client: string | undefined;
          mainScreen: Awaited<ReturnType<typeof readScreen>>;
          laptopScreen: Awaited<ReturnType<typeof readScreen>>;
          samples: Array<Awaited<ReturnType<typeof sampleScene>>[number] & { composite: Rgb }>;
        }> = [];
        for (const client of clients) {
          await expect.poll(() => readScreen(client, main)).toMatchObject({ visible: true, material: pdfMaterial });
          await expect.poll(() => readScreen(client, laptop)).toMatchObject({ visible: true, material: pngMaterial });
          const mainScreen = await readScreen(client, main), laptopScreen = await readScreen(client, laptop);
          expect(mainScreen.worldPosition).not.toEqual(laptopScreen.worldPosition);
          expect(mainScreen.material!.objectId).not.toBe(laptopScreen.material!.objectId);
          await prepareScreenView(client);
          const expectedColors = ["green", "green", "magenta", "cyan"];
          let scene: Awaited<ReturnType<typeof sampleScene>> = [];
          await expect.poll(async () => {
            scene = await sampleScene(client);
            return scene.map(({ texture, canvas, unobstructed }) => ({ texture: colorOf(texture), canvas: colorOf(canvas), unobstructed }));
          }, { timeout: 30_000 }).toEqual(expectedColors.map(color => ({ texture: color, canvas: color, unobstructed: true }))).catch(async error => {
            await testInfo.attach("screen-pixel-samples", { contentType: "application/json", body: JSON.stringify(scene) });
            await testInfo.attach("screen-pixel-composite", { contentType: "image/png", body: await client.screenshot({ type: "png", scale: "css" }) });
            throw error;
          });
          const composite = await sampleComposite(client, scene.map(({ point }) => point!));
          expect(composite.map(colorOf)).toEqual(expectedColors);
          expect(await readScreen(client, main)).toEqual(mainScreen);
          expect(await readScreen(client, laptop)).toEqual(laptopScreen);
          evidence.push({ client: await role(client), mainScreen, laptopScreen,
            samples: scene.map((sample, index) => ({ ...sample, composite: composite[index]! })) });
        }
        expect(evidence[0]!.mainScreen.material).toEqual(evidence[1]!.mainScreen.material);
        expect(evidence[0]!.laptopScreen.material).toEqual(evidence[1]!.laptopScreen.material);
        expect(await linkedSurface(pdf.documentId)).toBe(main);
        expect(await linkedSurface(png.documentId)).toBe(laptop);

        const stops = presenter.locator('#meeting-active-shows-list button[data-stop-surface="laptop-screen"]');
        const microphone = presenter.locator("#join-audio");
        async function showStopFromNotes(viewport?: typeof portrait) {
          const note = viewport ? `${privateNote} (${viewport.width}px).` : privateNote;
          await chooseMeetingPanel(presenter, "present", false);
          await presenter.locator("#media-surface-select").selectOption(main);
          await expect(presenter.locator("#document-media-controls")).toBeHidden();
          await chooseMeetingPanel(presenter, "notes", false);
          await expect(presenter.locator("#notes-scope-select")).toBeEnabled();
          await presenter.locator("#notes-scope-select").selectOption("private");
          const editor = presenter.locator("#notes-editor");
          await expect(editor).toBeEditable();
          const saved = viewport ? presenter.waitForResponse(response => {
            const request = response.request();
            return request.method() === "PUT" && new URL(request.url()).pathname === `/api/rooms/${roomId}/notes/private` &&
              request.postDataJSON().content === note;
          }, { timeout: 45_000 }) : undefined;
          void saved?.catch(() => undefined);
          await editor.fill(viewport ? note.slice(0, -1) : note);
          if (viewport) {
            await setKeyboardViewport(presenter, viewport);
            await expect(presenter.locator("#meeting-panel-scroll > #meeting-transition-status")).toBeAttached();
            await expect(editor).toBeFocused();
            // Send keys to the existing focus; a locator action may refocus and scroll the editor.
            await presenter.keyboard.press("End");
            await presenter.keyboard.press(".");
            await expect(editor).toHaveValue(note);
            await expectEditorReachableInVisibleViewport(editor);
          }
          const summary = presenter.locator("#meeting-active-shows summary");
          if (await presenter.locator("#meeting-active-shows").getAttribute("open") === null) {
            if (viewport) {
              await expectReachableInVisibleViewport(summary);
              await summary.tap();
            } else await summary.click();
          }
          await expect(stops).toBeVisible();
          await expect(presenter.locator('#meeting-active-shows [data-stop-surface="debug-main"]')).toHaveCount(0);
          if (viewport) {
            await stops.scrollIntoViewIfNeeded();
            await expectEditorReachableInVisibleViewport(editor);
            await expectReachableInVisibleViewport(stops);
            await expectReachableInVisibleViewport(microphone);
            await stops.tap();
          } else await stops.click();
          await expect(editor).toHaveValue(note);
          if (saved) {
            const response = await saved;
            expect([200, 201]).toContain(response.status());
            expect((await response.json()).note.content).toBe(note);
          }
          await expect(presenter.locator("#meeting-notes")).toBeVisible();
          await expect(presenter.locator("#join-audio")).toBeEnabled();
          await expect(presenter.locator("#media-surface-select")).toHaveValue(main);
        }
        await expect(microphone).toBeEnabled();
        await microphone.click();
        await expect(microphone).toHaveText("Turn on microphone", { timeout: 25_000 });
        await microphone.click();
        await expect(microphone).toHaveText("Turn off microphone", { timeout: 25_000 });
        async function stopLaptop(documentId: string, viewport: typeof portrait) {
          await showStopFromNotes(viewport);
          // Keep the small viewport until both clients observe the stop.
          for (const [index, client] of clients.entries()) {
            await expect.poll(() => readScreen(client, laptop)).toMatchObject({ visible: true, material: null });
            expect(await readScreen(client, main)).toEqual(evidence[index]!.mainScreen);
          }
          await restoreSceneViewport(presenter);
          await expect(presenter.locator("#meeting-work-panel > #meeting-transition-status")).toBeAttached();
          for (const [index, client] of clients.entries()) {
            expect(await readScreen(client, main)).toEqual(evidence[index]!.mainScreen);
            const shows = client.locator("#meeting-active-shows");
            if (await shows.getAttribute("open") !== null) await shows.locator("summary").click();
            const close = client.locator("#meeting-panel-close");
            if (await close.isVisible()) await close.click();
            await prepareScreenView(client);
            let scene: Awaited<ReturnType<typeof sampleScene>> = [];
            await expect.poll(async () => {
              scene = await sampleScene(client);
              return scene.map(({ texture, canvas, unobstructed }) => [colorOf(texture), colorOf(canvas), unobstructed]);
            }, { timeout: 30_000 }).toEqual([
              ["green", "green", true], ["green", "green", true], [null, "other", true], [null, "other", true]
            ]);
            expect((await sampleComposite(client, scene.map(({ point }) => point!))).map(colorOf)).toEqual(["green", "green", "other", "other"]);
          }
          await expect.poll(() => linkedSurface(documentId)).toBeNull();
        }
        await test.step("Portrait keyboard viewport: stop only the side screen from Notes", () => stopLaptop(png.documentId, portrait));
        await expect(microphone).toHaveText("Turn off microphone");
        await microphone.click();
        await expect(microphone).toHaveText("Turn on microphone");

        // Separate file from the simultaneous-show proof. Re-select the same
        // document for the same surface after stop; the new object is distinct.
        await chooseMeetingPanel(presenter, "present", false);
        const rebind = await upload(presenter, path, presenterId, { name: "rebind-probe.png", mimeType: "image/png",
          buffer: await makePng(presenter, ["#24d8d8", "#d824d8"]) });
        await showSelectedDocument(presenter, laptop);
        const rebindMaterial = { ...pngMaterial, documentId: rebind.documentId };
        async function readBothBindings() {
          await expect.poll(() => readScreen(host, laptop)).toMatchObject({ visible: true, material: rebindMaterial });
          const binding = await readScreen(host, laptop);
          await expect.poll(() => readScreen(presenter, laptop)).toEqual(binding);
          for (const [index, client] of clients.entries()) {
            expect(await readScreen(client, main)).toEqual(evidence[index]!.mainScreen);
          }
          await expect.poll(() => linkedSurface(rebind.documentId)).toBe(laptop);
          return binding.material!;
        }
        const original = await readBothBindings();
        await test.step("Landscape keyboard viewport: stop only the side screen from Notes", () => stopLaptop(rebind.documentId, landscape));
        const stoppedLink = await linkedSurface(rebind.documentId);
        await chooseMeetingPanel(presenter, "present", false);
        await expect(presenter.locator("#document-select")).toHaveValue(rebind.documentId);
        await showSelectedDocument(presenter, laptop);
        const rebound = await readBothBindings();
        expect(rebound.objectId).not.toBe(original.objectId);
        await chooseMeetingPanel(presenter, "room", false);
        await presenter.locator("#language-select").selectOption("ru");
        await expect(presenter.locator("#meeting-active-shows summary")).toHaveText("Активные показы: 2");
        await expect(stops).toHaveText("Остановить мой показ");
        await presenter.locator("#language-select").selectOption("en");
        await expect(presenter.locator("#meeting-active-shows summary")).toHaveText("Active shows: 2");
        let unlinkStatus = 0;
        let unlinks = 0;
        await presenter.route(`**${path}/${rebind.documentId}/surface-guard`, async route => {
          if (route.request().method() !== "POST" || route.request().postDataJSON()?.action !== "unlink") return route.continue();
          unlinks++;
          await releaseUnlink.untilReleased;
          const response = await route.fetch({ maxRetries: 0 });
          unlinkStatus = response.status();
          await route.fulfill({ response });
        });
        await showStopFromNotes();
        await expect.poll(() => unlinks).toBe(1);
        await expect.poll(() => readScreen(host, laptop)).toMatchObject({ visible: true, material: null });
        await chooseMeetingPanel(host, "present", false);
        await host.locator("#document-refresh-button").click();
        await host.locator("#document-select").selectOption(rebind.documentId);
        await showSelectedDocument(host, laptop);
        await expect.poll(() => readScreen(host, laptop)).toMatchObject({ material: { ...rebindMaterial, owner: hostId } });
        const competing = await readScreen(host, laptop);
        releaseUnlink.release();
        await expect(presenter.locator("#meeting-show-stop-status")).toContainText("The library assignment could not be cleared or has since changed.");
        expect(unlinkStatus).toBe(409);
        expect(unlinks).toBe(1);
        expect(wire.commands.filter(command => command.type === "surface_stop_object" && command.surfaceId === laptop)).toHaveLength(4);
        for (const [index, client] of clients.entries()) {
          await expect.poll(() => readScreen(client, laptop)).toEqual(competing);
          expect(await readScreen(client, main)).toEqual(evidence[index]!.mainScreen);
        }
        expect(await linkedSurface(rebind.documentId)).toBe(laptop);
        await expect(stops).toHaveCount(0); // Uploader is not the current WS owner.
        await expect(presenter.locator("#notes-editor")).toHaveValue(privateNote);
        await testInfo.attach("two-screen-baseline", { contentType: "application/json", body: JSON.stringify({
          roomId, templateVersion: room.templateVersion, evidence, rebind: { original, stoppedLink, rebound, competing, unlinkStatus }
        }, null, 2) });
      } catch (error) {
        scenarioFailed = true;
        throw error;
      } finally {
        releaseUnlink.release();
        const [clients, invites] = await Promise.all([
          Promise.allSettled(contexts.map(context => context.close())),
          Promise.allSettled(invitations.map(invitation => meetingRequest(() => invitation.revoke())))
        ]);
        const cleanup = {
          clientsClosed: clients.every(result => result.status === "fulfilled"),
          invitesRevoked: invites.every(result => result.status === "fulfilled"),
          roomReleased: await releaseLegacyStagingRoom(request, roomId, { headers }).then(result => result.ok(), () => false)
        };
        if (scenarioFailed) {
          if (Object.values(cleanup).includes(false)) console.warn("two_screen_room_cleanup_unconfirmed", cleanup);
        } else {
          expect(cleanup).toEqual({ clientsClosed: true, invitesRevoked: true, roomReleased: true });
        }
      }
}
