import { expect, test, type Page, type TestInfo } from "@playwright/test";
import type { SceneBundleManifest } from "../../apps/runtime-web/src/scene-bundle";
import type { RuntimeTestApi } from "../../apps/runtime-web/src/testing/runtime-test-api";
import { completeGuestEntry } from "./guest-entry";

const roomPath = "/rooms/avatar-fitting-room";
const scenePath = "/assets/scenes/avatar-fitting-room-v1/scene.json";
const poll = { timeout: 20_000 };
const captureGpuEvidence = process.env.VRATA_E2E_REQUIRE_HARDWARE_RENDERING === "1";

type StudioWindow = Window & {
  __VRATA_TEST__: RuntimeTestApi;
  __VRATA_DEBUG__?: {
    sceneBundleState: string;
    sceneDebug: { spawnPointId: string; spawnApplied: boolean; missingAssets: string[]; failureReason: string | null };
    currentSeatId: string | null;
    seatOccupancy: Record<string, string>;
    interactionRay?: { seatId?: string };
    mediaObjects?: { surfaces?: Array<{ surfaceId: string; activeObjectType?: string }> };
  };
};

function getCamera(page: Page) {
  return page.evaluate(() => (window as StudioWindow).__VRATA_TEST__.getSceneReviewCamera());
}

async function capture(page: Page, testInfo: TestInfo, name: string) {
  // Visual evidence is captured by the GPU suite. Compositor readback across
  // two software-rendered pages can stall the normal functional suite.
  if (!captureGpuEvidence) return;
  const hud = page.locator("details.hud");
  await hud.evaluate(details => { (details as HTMLDetailsElement).open = false; });
  try {
    const body = await page.locator("#scene > canvas").screenshot();
    await testInfo.attach(name, {
      body,
      contentType: "image/png"
    });
    return body;
  } finally {
    await hud.evaluate(details => { (details as HTMLDetailsElement).open = true; });
  }
}

async function setCamera(page: Page, eye: [number, number, number], yaw: number, pitch: number) {
  const moved = await page.evaluate(({ eye, yaw, pitch }) => (window as StudioWindow).__VRATA_TEST__.setSceneReviewPose({
    position: {
      x: eye[0] - Math.sin(yaw) * Math.sin(pitch) * 1.6,
      y: eye[1] - Math.cos(pitch) * 1.6,
      z: eye[2] - Math.cos(yaw) * Math.sin(pitch) * 1.6
    },
    yaw, pitch, fovDegrees: 70
  }), { eye, yaw, pitch });
  expect(moved).toBe(true);
  const actual = await getCamera(page);
  const direction = [-Math.sin(yaw) * Math.cos(pitch), Math.sin(pitch), -Math.cos(yaw) * Math.cos(pitch)];
  for (const axis of [0, 1, 2]) {
    expect(actual.eye[axis]).toBeCloseTo(eye[axis]!);
    expect(actual.direction[axis]).toBeCloseTo(direction[axis]!);
  }
  return actual;
}

test("the direct link opens the studio at its standing spawn and its bench has a seated view", async ({ page, request, browser, baseURL }, testInfo) => {
  test.setTimeout(120_000);
  const manifestResponse = await request.get("/api/rooms/avatar-fitting-room/manifest");
  expect(manifestResponse.ok()).toBe(true);
  expect(await manifestResponse.json()).toMatchObject({
    roomId: "avatar-fitting-room",
    roomType: "standard",
    sceneBundle: { url: scenePath },
    access: { visibility: "unlisted", guestAllowed: true }
  });

  await page.setViewportSize({ width: 960, height: 600 });
  const sceneResponse = page.waitForResponse(response => new URL(response.url()).pathname === scenePath);
  await page.goto(roomPath);
  await completeGuestEntry(page, "Fitting guest");
  const loadedManifest = await sceneResponse;
  const scene = await loadedManifest.json() as SceneBundleManifest;
  const preview = await request.get(new URL(scene.preview!, loadedManifest.url()).href);
  expect(preview.ok()).toBe(true);
  expect(preview.headers()["content-type"]).toBe("image/webp");
  expect(scene.anchors?.mirror).toMatchObject({
    position: { x: -0.24, y: 1.36, z: -2.733 },
    normal: { x: 0, y: 0, z: 1 },
    widthM: 2.38,
    heightM: 1.96
  });
  await expect.poll(() => page.evaluate(() => {
    const state = (window as StudioWindow).__VRATA_DEBUG__;
    return {
      loaded: state?.sceneBundleState,
      spawn: state?.sceneDebug.spawnPointId,
      applied: state?.sceneDebug.spawnApplied,
      missing: state?.sceneDebug.missingAssets,
      failure: state?.sceneDebug.failureReason
    };
  }), poll).toEqual({ loaded: "loaded", spawn: "main", applied: true, missing: [], failure: null });
  const standing = await getCamera(page);
  expect(standing.eye[0]).toBeCloseTo(scene.spawnPoints[0]!.position.x);
  expect(standing.eye[1]).toBeCloseTo(1.6);
  expect(standing.eye[2]).toBeCloseTo(scene.spawnPoints[0]!.position.z);
  expect(standing.direction[2]).toBeCloseTo(-1);
  await capture(page, testInfo, "studio-entry");

  const rear = await setCamera(page, [-0.39, 1.58, -1.16], Math.PI, -0.10);
  await capture(page, testInfo, "studio-rear");
  const bench = await setCamera(page, [-0.55, 1.42, -1.35], -2.43, -0.46);
  await capture(page, testInfo, "studio-bench");
  await setCamera(page, [standing.eye[0]!, standing.eye[1]!, standing.eye[2]!], 0, 0);

  const second = await browser.newPage({ baseURL, viewport: { width: 640, height: 400 } });
  try {
    await second.goto(`${roomPath}?role=host&onboard=0`);
    await completeGuestEntry(second, "Fitting host");
    if (captureGpuEvidence) {
      await expect.poll(() => second.evaluate(() => (window as StudioWindow).__VRATA_DEBUG__?.sceneBundleState), poll).toBe("loaded");
      expect(await getCamera(second)).toEqual(standing);
    }
    await page.bringToFront();
    const seated = await checkBench(page, second, scene, testInfo);
    await testInfo.attach("studio-camera-poses", {
      body: JSON.stringify({ standing, seated, rear, bench }),
      contentType: "application/json"
    });
    await checkReviewScreen(page, second, testInfo);
  } finally {
    await second.close();
  }
});

async function checkBench(page: Page, observer: Page, scene: SceneBundleManifest, testInfo: TestInfo) {
  const seat = scene.anchors!.seatAnchors[0]!;
  const observedOccupant = () => observer.evaluate(id => (window as StudioWindow).__VRATA_DEBUG__?.seatOccupancy[id], seat.id);
  expect(await page.evaluate(seatId => (window as StudioWindow).__VRATA_TEST__.aimInteractionAtSeat(seatId), seat.id)).toBe(true);
  await expect.poll(() => page.evaluate(() => (window as StudioWindow).__VRATA_DEBUG__?.interactionRay?.seatId), poll).toBe(seat.id);
  await page.evaluate(() => (window as StudioWindow).__VRATA_TEST__.confirmInteraction());
  await expect.poll(() => page.evaluate(() => (window as StudioWindow).__VRATA_DEBUG__?.currentSeatId), poll).toBe(seat.id);
  await expect.poll(observedOccupant, poll).toEqual(expect.any(String));
  const seated = await getCamera(page);
  expect(seated.eye[0]).toBeCloseTo(seat.position.x);
  expect(seated.eye[1]).toBeCloseTo(seat.seatHeight + seat.eyeHeight!);
  expect(seated.eye[2]).toBeCloseTo(seat.position.z);
  const mirror = scene.anchors!.mirror!;
  const depth = (mirror.position.z - seated.eye[2]!) / seated.direction[2]!;
  expect(depth).toBeGreaterThan(0);
  expect(Math.abs(seated.eye[0]! + depth * seated.direction[0]! - mirror.position.x)).toBeLessThan(mirror.widthM / 2);
  expect(Math.abs(seated.eye[1]! + depth * seated.direction[1]! - mirror.position.y)).toBeLessThan(mirror.heightM / 2);
  await capture(page, testInfo, "studio-seated");
  await page.locator("#stand-up").click();
  await expect.poll(observedOccupant, poll).toBeUndefined();
  await expect.poll(async () => (await getCamera(page)).eye.map(value => Number(value.toFixed(3))), poll)
    .toEqual([seat.exit!.x, 1.6, seat.exit!.z]);

  return seated;
}

async function checkReviewScreen(viewer: Page, host: Page, testInfo: TestInfo) {
  const surfaceId = "debug-main";
  const screenHit = await viewer.evaluate(() => {
    const runtime = (window as StudioWindow).__VRATA_TEST__;
    return runtime.resolveMediaSurfaceRayHit({ x: 1.16, y: 1.49, z: 1.735 }, { x: 0, y: 0, z: 1 })?.surfaceId;
  });
  expect(screenHit).toBe(surfaceId);
  expect(await host.evaluate(() => (window as StudioWindow).__VRATA_TEST__.createWhiteboardObject())).toBe(true);
  await expect.poll(() => viewer.evaluate(id => {
    const studio = window as StudioWindow;
    const active = studio.__VRATA_DEBUG__?.mediaObjects?.surfaces?.find(surface => surface.surfaceId === id)?.activeObjectType;
    return active === "whiteboard" && studio.__VRATA_TEST__.getMediaCanvasRuntimeKinds(id).includes("whiteboard");
  }, surfaceId), poll).toBe(true);
  await setCamera(viewer, [1.16, 1.49, 1.25], Math.PI, 0);
  const screenshot = await capture(viewer, testInfo, "studio-screen-content");
  if (!screenshot) return;
  const lightestChannel = await viewer.evaluate(async png => {
    const bytes = Uint8Array.from(atob(png), character => character.charCodeAt(0));
    const bitmap = await createImageBitmap(new Blob([bytes], { type: "image/png" }));
    const canvas = new OffscreenCanvas(1, 1);
    const context = canvas.getContext("2d")!;
    context.drawImage(bitmap, Math.floor(bitmap.width / 2), Math.floor(bitmap.height / 2), 1, 1, 0, 0, 1, 1);
    bitmap.close();
    return Math.max(...context.getImageData(0, 0, 1, 1).data.slice(0, 3));
  }, screenshot.toString("base64"));
  expect(lightestChannel, "the whiteboard is visible in front of the display housing").toBeGreaterThan(160);
}

test("the ordinary demo room keeps its scene and entry", async ({ page, request }) => {
  const response = await request.get("/api/rooms/demo-room/manifest");
  expect(response.ok()).toBe(true);
  expect((await response.json()).sceneBundle).toBeUndefined();
  const spaces = await request.get("/api/rooms/demo-room/spaces");
  expect(spaces.ok()).toBe(true);
  expect((await spaces.json()).items).not.toEqual(expect.arrayContaining([expect.objectContaining({ roomId: "avatar-fitting-room" })]));
  await page.goto("/rooms/demo-room");
  await completeGuestEntry(page, "Demo guest");
  await expect(page.locator("#room-name")).toContainText("demo-room");
  expect(await page.evaluate(() => (window as StudioWindow).__VRATA_DEBUG__?.sceneBundleState)).toBe("fallback");
});
