import { expect, test, type Page } from "@playwright/test";
import { PDFDocument, rgb } from "pdf-lib";
import type { RuntimeTestApi } from "../../apps/runtime-web/src/testing/runtime-test-api";
import { completeGuestEntry } from "./guest-entry";
import { chooseMeetingPanel, confirmPersonAction, meetingRequest, personAction } from "./meeting-tools-acceptance";
import { startReferenceTemplateFixture } from "./reference-template-fixture";
import { createLegacyStagingRoom, enterStagingRoomAsHost, releaseLegacyStagingRoom, stagingInvitation } from "./staging-legacy-room";

const main = "debug-main";
const laptop = "laptop-screen";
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

test("room controls: two physical document screens and same-file rebind after stop", async ({ browser, playwright }, testInfo) => {
  test.setTimeout(240_000);
  const postgresUrl = process.env.VRATA_TEST_POSTGRES_URL;
  expect(Boolean(postgresUrl), "a dedicated local fixture PostgreSQL is required").toBe(true);
  const fixture = await startReferenceTemplateFixture(postgresUrl!, { devRoleQuery: false });
  let disposeRequest: (() => Promise<void>) | undefined;
  let runFailed = false;
  try {
    const request = await playwright.request.newContext({ baseURL: fixture.origin });
    disposeRequest = () => request.dispose();
    await runTwoScreens();

    async function runTwoScreens() {
      const headers = { "x-vrata-admin-token": fixture.adminToken };
      const created = await meetingRequest(() => createLegacyStagingRoom(request, "documents", { headers, data: {
        tenantId: "demo-tenant", templateId: "meeting-room-basic", name: "Two document screens", visibility: "private"
      } }));
      expect(created.ok()).toBe(true);
      const room = await created.json();
      const roomId = room.roomId as string;
      const path = `/api/rooms/${roomId}/documents`;
      const contexts: Array<Awaited<ReturnType<typeof browser.newContext>>> = [];
      const invitations: Array<Awaited<ReturnType<typeof stagingInvitation>>> = [];
      const query = { debug: "1", scenefit: "0" };
      async function newPage() {
        const context = await browser.newContext({ baseURL: fixture.origin, viewport: { width: 960, height: 600 }, deviceScaleFactor: .5 });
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
          invitations.push(await enterStagingRoomAsHost(hostInvitationPage(host, fixture.origin), request, roomId, headers, "Two screens host", query));
        } catch {
          throw new Error("host_invitation_entry_failed");
        }
        const presenter = await newPage();
        const memberInvite = await meetingRequest(() => stagingInvitation(request, roomId, headers, "member", query));
        invitations.push(memberInvite);
        // Neither navigation nor incomplete onboarding should report the URL.
        try {
          await openInvitation(presenter, fixture.origin, memberInvite.link);
          await completeGuestEntry(presenter, "Two screens presenter");
        } catch {
          throw new Error("member_invitation_entry_failed");
        }
        await expect.poll(() => role(host)).toBe("host");
        await expect.poll(() => role(presenter)).toBe("member");
        const hostId = await participant(host), presenterId = await participant(presenter);
        expect(Boolean(hostId && presenterId && hostId !== presenterId)).toBe(true);
        const clients = [host, presenter];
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
        await showSelectedDocument(presenter, laptop);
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
          expect(await client.evaluate(() => (window as Window & { __VRATA_TEST__?: RuntimeTestApi }).__VRATA_TEST__
            ?.setSceneReviewPose({ position: { x: .1, y: .25, z: 2.4 }, yaw: 0, pitch: 0, fovDegrees: 63 }))).toBe(true);
          const expectedColors = ["green", "green", "magenta", "cyan"];
          let scene: Awaited<ReturnType<typeof sampleScene>> = [];
          await expect.poll(async () => {
            scene = await sampleScene(client);
            return scene.map(({ texture, canvas, unobstructed }) => ({ texture: colorOf(texture), canvas: colorOf(canvas), unobstructed }));
          }, { timeout: 30_000 }).toEqual(expectedColors.map(color => ({ texture: color, canvas: color, unobstructed: true })));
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

        async function stopLaptop(documentId: string) {
          await chooseMeetingPanel(presenter, "present", false);
          await presenter.locator("#document-media-stop").click();
          for (const [index, client] of clients.entries()) {
            await expect.poll(() => readScreen(client, laptop)).toMatchObject({ visible: true, material: null });
            expect(await readScreen(client, main)).toEqual(evidence[index]!.mainScreen);
          }
          await expect.poll(() => linkedSurface(documentId)).toBeNull();
        }
        await stopLaptop(png.documentId);

        // Separate file from the simultaneous-show proof. Re-select the same
        // document for the same surface after stop; the new object is distinct.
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
        await stopLaptop(rebind.documentId);
        const stoppedLink = await linkedSurface(rebind.documentId);
        await expect(presenter.locator("#document-select")).toHaveValue(rebind.documentId);
        await showSelectedDocument(presenter, laptop);
        const rebound = await readBothBindings();
        expect(rebound.objectId).not.toBe(original.objectId);
        await testInfo.attach("two-screen-baseline", { contentType: "application/json", body: JSON.stringify({
          roomId, templateVersion: room.templateVersion, evidence, rebind: { original, stoppedLink, rebound }
        }, null, 2) });
      } catch (error) {
        scenarioFailed = true;
        throw error;
      } finally {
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
  } catch (error) {
    runFailed = true;
    throw error;
  } finally {
    const cleanup = await Promise.allSettled([disposeRequest?.(), fixture.close()]);
    const cleaned = cleanup.every(result => result.status === "fulfilled");
    if (runFailed) {
      if (!cleaned) console.warn("two_screen_fixture_cleanup_unconfirmed");
    } else {
      expect(cleaned, "dispose API context and close isolated fixture").toBe(true);
    }
  }
});
