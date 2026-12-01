import { expect, test, type Browser, type Page, type TestInfo } from "@playwright/test";
import type { RemoteAvatarDebugState } from "../../apps/runtime-web/src/avatar/remote-avatar-runtime";
import type { SceneBundleManifest } from "../../apps/runtime-web/src/scene-bundle";
import type { RuntimeTestApi } from "../../apps/runtime-web/src/testing/runtime-test-api";
import { avatarCard, avatarPickerTrigger, chooseAvatar } from "./avatar-picker";
import { completeGuestEntry } from "./guest-entry";
import { hardwareRenderingDecision, readWebglRenderer } from "./hardware-rendering";
import { startLocalLiveKitFixture } from "./local-livekit-fixture";
import { openMeetingPanel } from "./meeting-tools-acceptance";
import { startReferenceTemplateFixture } from "./reference-template-fixture.js";

const roomPath = "/rooms/avatar-fitting-room";
const scenePath = "/assets/scenes/avatar-fitting-room-v1/scene.json";
const poll = { timeout: 20_000 };
const captureGpuEvidence = process.env.VRATA_E2E_REQUIRE_HARDWARE_RENDERING === "1";
// Keep the camera aspect ratio and the mirror's fixed render target on software WebGL.
const studioViewport = captureGpuEvidence ? { width: 960, height: 600 } : { width: 640, height: 400 };
const presetGroups = [
  [["preset-01", "North"], ["preset-02", "Orbit"], ["preset-03", "Beacon"]],
  [["preset-04", "Canvas"], ["preset-05", "Signal"], ["preset-06", "Harbor"]],
  [["preset-07", "Pulse"], ["preset-08", "Studio"], ["preset-09", "Summit"], ["preset-10", "Current"]]
] as const;
const allPresets = presetGroups.flat();

type StudioWindow = Window & {
  __VRATA_TEST__: RuntimeTestApi;
  __VRATA_DEBUG__?: RemoteAvatarDebugState & {
    sceneBundleState: string;
    sceneDebug: { spawnPointId: string; spawnApplied: boolean; missingAssets: string[]; failureReason: string | null };
    currentSeatId: string | null;
    seatOccupancy: Record<string, string>;
    interactionRay?: { seatId?: string };
    media?: { audioJoined: boolean };
    avatarDebug?: { selectedAvatarId: string; visibilityState: string; modelState: string; mouthAmount: number };
    avatarSnapshot?: { leftHand: { y: number }; rightHand: { y: number } };
    mediaObjects?: { surfaces?: Array<{ surfaceId: string; activeObjectType?: string }> };
  };
};

function getCamera(page: Page) {
  return page.evaluate(() => (window as StudioWindow).__VRATA_TEST__.getSceneReviewCamera());
}

function getMirror(page: Page) {
  return page.evaluate(() => (window as StudioWindow).__VRATA_TEST__.getMirrorRenderState());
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

async function expectVisibleSpeech(page: Page, talking: Buffer, quiet: Buffer, crop: [number, number, number, number]) {
  const changedPixels = await page.evaluate(async ({ pngs, crop: [x, y, width, height] }) => {
    const context = new OffscreenCanvas(width, height).getContext("2d")!;
    const frames = await Promise.all(pngs.map(async png => {
      const bytes = Uint8Array.from(atob(png), character => character.charCodeAt(0));
      return createImageBitmap(new Blob([bytes], { type: "image/png" }));
    }));
    const [a, b] = frames.map(frame => {
      context.drawImage(frame, x, y, width, height, 0, 0, width, height);
      frame.close();
      return context.getImageData(0, 0, width, height).data;
    });
    let changed = 0;
    for (let i = 0; i < a!.length; i += 4) {
      const difference = Math.abs(a![i]! - b![i]!) + Math.abs(a![i + 1]! - b![i + 1]!) + Math.abs(a![i + 2]! - b![i + 2]!);
      if (difference > 36) changed++;
    }
    return changed;
  }, { pngs: [talking.toString("base64"), quiet.toString("base64")], crop });
  expect(changedPixels, "speech must change pixels around the mouth in the rendered view").toBeGreaterThan(8);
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
  test.setTimeout(240_000);
  const manifestResponse = await request.get("/api/rooms/avatar-fitting-room/manifest");
  expect(manifestResponse.ok()).toBe(true);
  expect(await manifestResponse.json()).toMatchObject({
    roomId: "avatar-fitting-room",
    roomType: "standard",
    sceneBundle: { url: scenePath },
    access: { visibility: "unlisted", guestAllowed: true }
  });

  await page.setViewportSize(studioViewport);
  const sceneResponse = page.waitForResponse(response => new URL(response.url()).pathname === scenePath);
  await page.goto(roomPath);
  await completeGuestEntry(page, "Fitting guest");
  const loadedManifest = await sceneResponse;
  const scene = await loadedManifest.json() as SceneBundleManifest;
  const preview = await request.get(new URL(scene.preview!, loadedManifest.url()).href);
  expect(preview.ok()).toBe(true);
  expect(preview.headers()["content-type"]).toBe("image/webp");
  expect(scene.anchors?.mirror).toMatchObject({
    position: { x: -0.09, y: 1.36, z: -2.733 },
    normal: { x: 0, y: 0, z: 1 },
    widthM: 2.78,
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
  await expect.poll(() => getMirror(page), poll).toMatchObject({ views: 1, targets: 1, width: 768, height: 541 });
  await expect.poll(() => page.evaluate(() => (window as StudioWindow).__VRATA_DEBUG__?.avatarDebug), poll)
    .toMatchObject({ selectedAvatarId: "preset-01", visibilityState: "hands-only", modelState: "loaded" });
  await capture(page, testInfo, "studio-entry");

  const rear = await setCamera(page, [-0.39, 1.58, -1.16], Math.PI, -0.10);
  await expect.poll(() => getMirror(page), poll).toMatchObject({ views: 0, targets: 1 });
  const hidden = await page.evaluate(async () => {
    const runtime = (window as StudioWindow).__VRATA_TEST__;
    const before = runtime.getMirrorRenderState();
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    return [before, runtime.getMirrorRenderState()];
  });
  expect(hidden[0]).toEqual(hidden[1]);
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
  // The gaze can hit the mirror even when the viewer's own reflection is cut off.
  // Check the straight-back sightline with room for half of the reflected arm span.
  expect(mirror.widthM / 2 - Math.abs(seated.eye[0]! - mirror.position.x)).toBeGreaterThan(0.29);
  await expect.poll(() => getMirror(page), poll).toMatchObject({ views: 1, targets: 1 });
  await capture(page, testInfo, "studio-seated");
  await page.locator("#stand-up").click();
  await expect.poll(async () => (await getCamera(page)).eye.map(value => Number(value.toFixed(3))), poll)
    .toEqual([seat.exit!.x, 1.6, seat.exit!.z]);
  // The second renderer may be throttled while it is in the background.
  await observer.bringToFront();
  await expect.poll(observedOccupant, poll).toBeUndefined();
  await page.bringToFront();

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

test("the live mirror follows a near side step and an asymmetric mock XR grip without changing the primary view", async ({ page }, testInfo) => {
  test.setTimeout(150_000);
  await page.setViewportSize(studioViewport);
  const shaderErrors: string[] = [];
  page.on("console", message => {
    if (message.type() === "error" && /THREE\.WebGL/.test(message.text())) shaderErrors.push(message.text());
  });
  if (captureGpuEvidence) {
    const info = await page.evaluate(readWebglRenderer);
    const decision = hardwareRenderingDecision(info, true);
    expect(decision.action, decision.reason ?? undefined).toBe("run");
  }
  await page.goto(`${roomPath}?debug=1&scenefit=0&avatarvrmock=1`);
  await completeGuestEntry(page, "Mirror guest");
  await expect.poll(() => getMirror(page), poll).toMatchObject({ views: 1, targets: 1 });
  await expect.poll(() => page.evaluate(() => (window as StudioWindow).__VRATA_DEBUG__?.avatarDebug?.modelState), poll).toBe("loaded");
  await setCamera(page, [-0.24, 1.60, -1.26], 0, 0);
  const identity = { x: 0, y: 0, z: 0, w: 1 };
  const right = { x: 0.09, y: 1.09, z: -1.43 };
  const grip = {
    rightController: right, rightGrip: right,
    leftGrip: { x: -0.57, y: 1.09, z: -1.43 },
    leftGripOrientation: identity, rightGripOrientation: identity,
    rayDirection: { x: 0, y: 0, z: -1 }
  };
  type SyntheticState = Parameters<RuntimeTestApi["setSyntheticXrState"]>[0];
  const setGrip = (state: SyntheticState) => page.evaluate(value => (window as StudioWindow).__VRATA_TEST__.setSyntheticXrState(value), state);
  const getHands = () => page.evaluate(() => {
    const snapshot = (window as StudioWindow).__VRATA_DEBUG__?.avatarSnapshot;
    return [snapshot?.leftHand.y, snapshot?.rightHand.y];
  });
  await setGrip(grip);
  await expect.poll(getHands, poll).toEqual([1.09, 1.09]);
  const neutral = await capture(page, testInfo, "studio-mirror-neutral");
  await setGrip({ ...grip, leftGrip: { x: -0.6, y: 1.42, z: -1.54 },
    leftGripOrientation: { x: 0, y: 0, z: Math.SQRT1_2, w: Math.SQRT1_2 } });
  await expect.poll(getHands, poll).toEqual([1.42, 1.09]);
  const gesture = await capture(page, testInfo, "studio-mirror-left-palm");
  expect(shaderErrors).toEqual([]);
  if (neutral && gesture) {
    const changed = await page.evaluate(async ([before, after]) => {
      async function pixels(png: string) {
        const bytes = Uint8Array.from(atob(png), character => character.charCodeAt(0));
        const bitmap = await createImageBitmap(new Blob([bytes], { type: "image/png" }));
        // The reflected left wrist moves in this portion of the glass. The direct
        // hand is at the edge of the near field, outside this crop.
        const w = 75, h = 85;
        const ctx = new OffscreenCanvas(w, h).getContext("2d")!;
        ctx.drawImage(bitmap, 360, 304, w, h, 0, 0, w, h);
        bitmap.close();
        return ctx.getImageData(0, 0, w, h).data;
      }
      const a = await pixels(before!);
      const b = await pixels(after!);
      let count = 0;
      for (let i = 0; i < a.length; i += 4) {
        if (Math.abs(a[i]! - b[i]!) + Math.abs(a[i + 1]! - b[i + 1]!) + Math.abs(a[i + 2]! - b[i + 2]!) > 45) count++;
      }
      return count;
    }, [neutral.toString("base64"), gesture.toString("base64")]);
    expect(changed, "the gesture changes pixels inside the glass, away from the first-person hand").toBeGreaterThan(120);
  }

  await setGrip(null);
  await setCamera(page, [0.48, 1.60, -0.92], 0.29, 0);
  await expect.poll(() => getMirror(page), poll).toMatchObject({ views: 1, targets: 1 });
  await capture(page, testInfo, "studio-mirror-side-step");
  expect(await page.evaluate(() => (window as StudioWindow).__VRATA_DEBUG__?.avatarDebug?.visibilityState)).toBe("hands-only");
  await page.locator("#leave-space").click();
  await expect(page.locator("#space-left")).toBeVisible();
  expect(await getMirror(page)).toBeNull();
});

test("North, Orbit and Beacon stay in sync between the mirror and a speaking participant seen by a peer", async ({ browser, baseURL }, testInfo) => {
  test.skip(!captureGpuEvidence, "Comparing two live studio views with voice and pixel readback requires the hardware WebGL suite");
  test.setTimeout(180_000);
  await reviewPresets(browser, baseURL, testInfo, presetGroups[0]);
});

test("Canvas, Signal and Harbor render their own faces and follow a palm turn in the studio", async ({ browser, baseURL }, testInfo) => {
  test.skip(!captureGpuEvidence, "Comparing two live studio views with voice and pixel readback requires the hardware WebGL suite");
  test.setTimeout(180_000);
  await reviewPresets(browser, baseURL, testInfo, presetGroups[1]);
});

test("Pulse, Studio, Summit and Current render their own faces and follow a palm turn in the studio", async ({ browser, baseURL }, testInfo) => {
  test.skip(!captureGpuEvidence, "Comparing two live studio views with voice and pixel readback requires the hardware WebGL suite");
  test.setTimeout(240_000);
  await reviewPresets(browser, baseURL, testInfo, presetGroups[2]);
});

async function reviewPresets(
  browser: Browser, baseURL: string | undefined, testInfo: TestInfo,
  presets: ReadonlyArray<readonly [id: string, name: string]>
) {
  const media = await startLocalLiveKitFixture();
  const actor = await browser.newPage({ baseURL, viewport: studioViewport });
  const peer = await browser.newPage({ baseURL, viewport: studioViewport });
  const actorEye: [number, number, number] = [-.36, 1.60, -1.44];
  try {
    const renderer = hardwareRenderingDecision(await actor.evaluate(readWebglRenderer), true);
    expect(renderer.action, renderer.reason ?? undefined).toBe("run");
    for (const [page, name] of [[actor, "Fitting speaker"], [peer, "Fitting observer"]] as const) {
      await page.bringToFront();
      await page.route("**/api/tokens/media", async route => {
        const response = await route.fetch();
        if (!response.ok()) return route.fulfill({ response });
        const grant = await response.json();
        return route.fulfill({ response, json: { ...grant, livekitUrl: media.url } });
      });
      const mockGrip = page === actor ? "&avatarvrmock=1" : "";
      await page.goto(`${roomPath}?debug=1&scenefit=0&audiomock=1${mockGrip}`);
      await completeGuestEntry(page, name);
      await expect(avatarPickerTrigger(page)).toBeVisible(poll);
      await expect.poll(() => page.evaluate(() => {
        const debug = (window as StudioWindow).__VRATA_DEBUG__;
        return { state: debug?.sceneBundleState, failure: debug?.sceneDebug.failureReason };
      }), { timeout: 45_000, message: `${name} loads the studio` }).toEqual({ state: "loaded", failure: null });
    }
    const own = () => actor.evaluate(() => (window as StudioWindow).__VRATA_DEBUG__?.avatarDebug);
    const observed = () => peer.evaluate(() => (window as StudioWindow).__VRATA_DEBUG__?.remoteAvatarParticipants[0]?.renderedModel);
    const peerYaw = Math.atan2(1.62, -.99);
    const facePeer = () => setCamera(peer, [1.26, 1.56, -2.43], peerYaw, -.13);
    await facePeer();
    await actor.bringToFront();
    await setCamera(actor, actorEye, 0, -.055);
    await expect.poll(() => getMirror(actor), poll).toMatchObject({ views: 1 });

    await openMeetingPanel(peer, "audio");
    await peer.locator("#join-muted").check();
    await peer.locator("#meeting-panel-close").click();
    const peerMic = peer.locator("#join-audio");
    await peerMic.click();
    await expect.poll(() => peer.evaluate(() => (window as StudioWindow).__VRATA_DEBUG__?.media?.audioJoined), poll).toBe(true);
    await openMeetingPanel(actor, "audio");
    await actor.locator("#join-muted").uncheck();
    await actor.locator("#meeting-panel-close").click();
    const mic = actor.locator("#join-audio");
    await mic.click();
    await expect(mic).toHaveAttribute("data-microphone", "on", poll);

    await actor.bringToFront();
    await avatarPickerTrigger(actor).click();
    for (const [id, name] of presets) {
      const card = avatarCard(actor, id);
      await expect(card).toHaveAccessibleName(name);
      await expect.poll(() => card.locator("img").evaluate((image: HTMLImageElement) => image.naturalWidth), poll).toBe(192);
    }
    await actor.keyboard.press("Escape");

    for (const [id, label] of presets) {
      const name = label.toLowerCase();
      await actor.bringToFront();
      await chooseAvatar(actor, id);
      await expect.poll(own, poll).toMatchObject({ selectedAvatarId: id, modelState: "loaded", visibilityState: "hands-only" });
      await expect.poll(observed, poll).toMatchObject({ avatarId: id });
      await expect.poll(async () => (await own())?.mouthAmount ?? 0, poll).toBeGreaterThan(.09);
      await expect.poll(async () => (await observed())?.mouthAmount ?? 0, poll).toBeGreaterThan(.16);
      const mirrorSpeaking = (await capture(actor, testInfo, `${name}-mirror-speaking`))!;
      await peer.bringToFront();
      const peerSpeaking = (await capture(peer, testInfo, `${name}-peer-speaking`))!;

      await actor.bringToFront();
      await mic.click();
      await expect.poll(async () => (await own())?.mouthAmount, poll).toBe(0);
      await expect.poll(async () => (await observed())?.mouthAmount, poll).toBe(0);
      const mirrorQuiet = (await capture(actor, testInfo, `${name}-mirror-neutral`))!;
      await expectVisibleSpeech(actor, mirrorSpeaking, mirrorQuiet, [448, 274, 61, 29]);
      await peer.bringToFront();
      const peerQuiet = (await capture(peer, testInfo, `${name}-peer-neutral`))!;
      await expectVisibleSpeech(peer, peerSpeaking, peerQuiet, [461, 229, 65, 38]);
      await setCamera(peer, [.56, 1.60, actorEye[2]], Math.PI / 2, 0);
      await capture(peer, testInfo, `${name}-peer-profile`);
      await setCamera(peer, [-.53, 1.60, -2.37], Math.atan2(-.17, -.93), .02);
      await capture(peer, testInfo, `${name}-peer-front`);
      await facePeer();
      await capturePalmTurn(actor, peer, observed, name, testInfo);
      await actor.bringToFront();
      await mic.click();
    }
  } finally {
    await Promise.all([actor.close(), peer.close()]);
    await media.close();
  }
}

async function capturePalmTurn(
  actor: Page, peer: Page,
  observed: () => Promise<RemoteAvatarDebugState["remoteAvatarParticipants"][number]["renderedModel"] | undefined>,
  name: string, testInfo: TestInfo
) {
  const setGrip = (turned: boolean) => actor.evaluate(turn => {
    const right = { x: -.08, y: 1.08, z: -1.65 };
    const identity = { x: 0, y: 0, z: 0, w: 1 };
    return (window as StudioWindow).__VRATA_TEST__.setSyntheticXrState({
      rightController: right, rightGrip: right, rightGripOrientation: identity,
      leftGrip: { x: -.66, y: turn ? 1.34 : 1.13, z: -1.64 },
      leftGripOrientation: turn ? { x: 0, y: 0, z: Math.SQRT1_2, w: Math.SQRT1_2 } : identity,
      rayDirection: { x: 0, y: 0, z: -1 }
    });
  }, turned);
  await actor.bringToFront();
  expect(await setGrip(false)).toBe(true);
  await expect.poll(async () => (await observed())?.left, poll).toEqual(expect.any(Array));
  const neutral = (await observed())!.left!;
  expect(await setGrip(true)).toBe(true);
  await expect.poll(async () => {
    const turned = (await observed())?.left;
    return turned ? Math.abs(turned.reduce((dot, value, index) => dot + value*neutral[index]!, 0)) : 1;
  }, poll).toBeLessThan(.9);
  await capture(actor, testInfo, `${name}-mirror-palm`);
  await peer.bringToFront();
  await capture(peer, testInfo, `${name}-peer-palm`);
  expect(await actor.evaluate(() => (window as StudioWindow).__VRATA_TEST__.setSyntheticXrState(null))).toBe(true);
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
  expect(await getMirror(page)).toBeNull();
});

test("the full collection renders across the table in an ordinary meeting room", async ({ browser, request }, testInfo) => {
  test.skip(!captureGpuEvidence, "Two live reference-room clients with canvas readback require hardware WebGL");
  test.setTimeout(240_000);
  const postgresUrl = process.env.VRATA_TEST_POSTGRES_URL;
  expect(postgresUrl, "The pinned reference meeting room requires the isolated PostgreSQL fixture").toBeTruthy();
  const fixture = await startReferenceTemplateFixture(postgresUrl!);
  const actor = await browser.newPage({ viewport: studioViewport });
  const peer = await browser.newPage({ viewport: studioViewport });
  try {
    const response = await request.post(`${fixture.origin}/api/rooms`, {
      headers: { "x-vrata-admin-token": "test-admin-token" },
      data: { tenantId: "demo-tenant", templateId: "meeting-room-basic", name: "Avatars across the table" }
    });
    expect(response.status()).toBe(201);
    const room = await response.json();
    for (const [page, name] of [[actor, "Meeting speaker"], [peer, "Meeting observer"]] as const) {
      await page.bringToFront();
      await page.goto(`${room.roomLink}?debug=1&scenefit=0`);
      await completeGuestEntry(page, name);
      await expect.poll(() => page.evaluate(() => (window as StudioWindow).__VRATA_DEBUG__?.sceneBundleState),
        { timeout: 45_000 }).toBe("loaded");
    }
    // Pinned template 0.3.4: the stance above seat-03 faces the opposite
    // stance at seat-07, with 2.25 m between them across the real table.
    await setCamera(actor, [.05, 1.60, -1.15], Math.PI, 0);
    await setCamera(peer, [.05, 1.60, 1.10], 0, -.14);
    const observed = () => peer.evaluate(() =>
      (window as StudioWindow).__VRATA_DEBUG__?.remoteAvatarParticipants[0]?.renderedModel);
    for (const [id, label] of allPresets) {
      await actor.bringToFront();
      await chooseAvatar(actor, id);
      await peer.bringToFront();
      await expect.poll(observed, poll).toMatchObject({ avatarId: id });
      await capture(peer, testInfo, `${label.toLowerCase()}-across-table`);
    }
  } finally {
    await Promise.all([actor.close(), peer.close()]);
    await fixture.close();
  }
});

test.describe("avatar picker on screen", () => {
  test.use({ hasTouch: true, viewport: { width: 375, height: 620 } });

  test("tap and keyboard switch the avatar, close the picker and restore focus even if a model fails", async ({ page }, testInfo) => {
    test.setTimeout(180_000);
    let northRequests = 0;
    await page.route("**/assets/avatars/models/north.v1.glb", async route => {
      northRequests++;
      await route.fulfill({ status: 503 });
    });
    const readAvatar = () => page.evaluate(() => (window as StudioWindow).__VRATA_DEBUG__?.avatarDebug);
    await page.goto(roomPath);
    await completeGuestEntry(page, "Picker guest");
    await expect.poll(() => getMirror(page), poll).toMatchObject({ views: 1 });

    const trigger = avatarPickerTrigger(page);
    const dialog = page.getByRole("dialog", { name: /Choose avatar|Выбрать аватар/ });
    const north = avatarCard(page, "preset-01");
    const orbit = avatarCard(page, "preset-02");
    const beacon = avatarCard(page, "preset-03");
    const model = { selectedAvatarId: "preset-01", modelState: "failed" };
    await expect.poll(readAvatar, poll).toMatchObject(model);
    const before = await getCamera(page);

    await trigger.tap();
    await expect(dialog).toBeVisible();
    await expect(north).toHaveAccessibleName("North");
    await expect(north).toHaveAttribute("aria-pressed", "true");
    await expect(north).toBeFocused();
    await expect(dialog.locator("button[data-avatar-id]")).toHaveCount(allPresets.length);
    await expect.poll(() => Promise.all(allPresets.map(([id]) =>
      avatarCard(page, id).locator("img").evaluateAll(images => (images[0] as HTMLImageElement | undefined)?.naturalWidth)
    )), poll).toEqual(allPresets.map(() => 192));
    if (captureGpuEvidence) {
      await testInfo.attach("studio-avatar-picker", { body: await page.screenshot(), contentType: "image/png" });
    }
    await north.press("Tab");
    await expect(orbit).toBeFocused();
    await orbit.press("Enter");
    await expect(dialog).not.toBeVisible();
    await expect(trigger).toBeFocused();
    await expect.poll(readAvatar, poll).toMatchObject({ selectedAvatarId: "preset-02", modelState: "loaded" });

    await trigger.tap();
    await expect(orbit).toHaveAttribute("aria-pressed", "true");
    await orbit.tap();
    await expect(dialog).not.toBeVisible();
    expect(northRequests).toBe(1);
    expect(await getCamera(page)).toEqual(before);
    expect(await page.evaluate(() => (window as StudioWindow).__VRATA_DEBUG__?.currentSeatId)).toBeNull();

    await trigger.tap();
    await beacon.tap();
    await expect.poll(readAvatar, poll).toMatchObject({ selectedAvatarId: "preset-03", modelState: "loaded" });
    await page.reload();
    await completeGuestEntry(page, "Picker guest");
    await expect(trigger).toBeVisible(poll);
    await trigger.press("Enter");
    await expect(beacon).toHaveAttribute("aria-pressed", "true");
    await beacon.press("Escape");
    await expect(dialog).not.toBeVisible();
    await expect(trigger).toBeFocused();
    expect(northRequests).toBe(1);
  });
});
