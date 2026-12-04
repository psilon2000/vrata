import { expect, test, type BrowserContext, type Page } from "@playwright/test";
import { startLocalLiveKitFixture } from "../local-livekit-fixture";
import { openMeetingPanel } from "../meeting-tools-acceptance";
import { enterBrowserRoom, openBrowserAddress, waitForBrowserObject } from "./remote-browser-room";

type RemoteBrowserDebug = {
  roomStateConnected?: boolean;
  access?: { role?: string; canCreateRemoteBrowser?: boolean };
  remoteBrowser?: {
    active?: boolean;
    status?: string;
    currentUrl?: string | null;
    frameConnected?: boolean;
    lastFrameAtMs?: number;
    mediaParticipantId?: string | null;
    mediaTrackSid?: string | null;
    audioTrackSid?: string | null;
    lastInputSeq?: number;
    mediaState?: string;
    mediaConnected?: boolean;
    mediaHasVideo?: boolean;
    mediaHasAudio?: boolean;
    mediaPeerConnectionState?: string | null;
    mediaErrorCode?: string | null;
    mediaSourceRect?: { x: number; y: number; width: number; height: number; viewportWidth: number; viewportHeight: number } | null;
    localCanOpen?: boolean;
    localCanInput?: boolean;
    xrKeyboardToggleVisible?: boolean;
    xrKeyboardVisible?: boolean;
    xrKeyboardOpen?: boolean;
    xrKeyboardLayout?: string | null;
    xrKeyboardHoveredKey?: string | null;
    xrKeyboardHoveredTarget?: string | null;
    xrKeyboardPressedTarget?: string | null;
    xrKeyboardLastKey?: string | null;
    errorCode?: string | null;
  };
  mediaObjects?: {
    selectedSurfaceId?: string;
    surfaces?: Array<{
      surfaceId?: string;
      activeObjectId?: string | null;
      activeObjectType?: string | null;
    }>;
    blockedReason?: string | null;
  };
  surfaceInput?: {
    acceptedEventCount?: number;
    focusedSurfaceId?: string | null;
    lastEvent?: {
      kind?: string;
      key?: string;
      surfaceId?: string;
      seq?: number;
      scrollDelta?: { x: number; y: number };
    } | null;
  };
  interactionRay?: { targetKind?: string | null };
};

async function readDebug(page: Page): Promise<RemoteBrowserDebug | undefined> {
  return page.evaluate(() => (window as Window & { __VRATA_DEBUG__?: RemoteBrowserDebug }).__VRATA_DEBUG__);
}

async function waitForKernel(page: Page) {
  await expect.poll(async () => {
    const debug = await readDebug(page);
    return {
      connected: debug?.roomStateConnected ?? false,
      role: debug?.access?.role ?? null,
      canCreateRemoteBrowser: debug?.access?.canCreateRemoteBrowser ?? false,
      hasSurface: debug?.mediaObjects?.surfaces?.some((surface) => surface.surfaceId === "debug-main") ?? false
    };
  }, {
    timeout: 15000,
    intervals: [500, 1000, 2000]
  }).toEqual({
    connected: true,
    role: "host",
    canCreateRemoteBrowser: true,
    hasSurface: true
  });
}

async function sendSurfaceInput(page: Page, input: { kind: string; u?: number; v?: number; scrollDelta?: { x: number; y: number } }) {
  const sent = await page.evaluate((value) => (window as Window & {
    __VRATA_TEST__?: { sendDebugSurfaceInput: (input?: { kind?: string; u?: number; v?: number; scrollDelta?: { x: number; y: number } }) => boolean };
  }).__VRATA_TEST__?.sendDebugSurfaceInput(value) ?? false, input);
  expect(sent).toBe(true);
}

async function setSyntheticXrState(page: Page, input: {
  rightController: { x: number; y: number; z: number };
  rayDirection: { x: number; y: number; z: number };
  triggerPressed: boolean;
  axes?: { moveX?: number; moveY?: number; turnX?: number; turnY?: number };
  rayVisible?: boolean;
}) {
  const sent = await page.evaluate((value) => (window as Window & {
    __VRATA_TEST__?: {
      setSyntheticXrState: (state: {
        rightController: { x: number; y: number; z: number };
        rayDirection: { x: number; y: number; z: number };
        axes?: { moveX?: number; moveY?: number; turnX?: number; turnY?: number };
        triggerPressed?: boolean;
        rayVisible?: boolean;
      } | null) => boolean;
    };
  }).__VRATA_TEST__?.setSyntheticXrState(value) ?? false, input);
  expect(sent).toBe(true);
}

async function getDebugSurfaceWorldPosition(page: Page, u: number, v: number): Promise<{ x: number; y: number; z: number }> {
  const position = await page.evaluate((value) => (window as Window & {
    __VRATA_TEST__?: { getDebugSurfaceWorldPosition: (u: number, v: number) => { x: number; y: number; z: number } | null };
  }).__VRATA_TEST__?.getDebugSurfaceWorldPosition(value.u, value.v) ?? null, { u, v });
  expect(position).not.toBeNull();
  return position!;
}

async function getDebugSurfaceClientPosition(page: Page, u: number, v: number): Promise<{ x: number; y: number }> {
  const position = await page.evaluate((value) => (window as Window & {
    __VRATA_TEST__?: { getDebugSurfaceClientPosition: (u: number, v: number) => { x: number; y: number } | null };
  }).__VRATA_TEST__?.getDebugSurfaceClientPosition(value.u, value.v) ?? null, { u, v });
  expect(position).not.toBeNull();
  return position!;
}

async function getKeyboardTargetWorldPosition(page: Page, targetId: string): Promise<{ x: number; y: number; z: number }> {
  const position = await page.evaluate((id) => (window as Window & {
    __VRATA_TEST__?: { getRemoteBrowserVrKeyboardTargetWorldPosition: (targetId: string) => { x: number; y: number; z: number } | null };
  }).__VRATA_TEST__?.getRemoteBrowserVrKeyboardTargetWorldPosition(id) ?? null, targetId);
  expect(position).not.toBeNull();
  return position!;
}

function directionTo(origin: { x: number; y: number; z: number }, target: { x: number; y: number; z: number }) {
  const x = target.x - origin.x;
  const y = target.y - origin.y;
  const z = target.z - origin.z;
  const length = Math.hypot(x, y, z);
  return { x: x / length, y: y / length, z: z / length };
}

test("M1.7 host opens remote browser and routes input through room-state", async ({ page }) => {
  test.setTimeout(60000);
  const roomId = `m1-remote-browser-${Date.now()}`;
  await page.goto(`/rooms/${roomId}?role=host&debug=1`);
  await waitForKernel(page);

  await openMeetingPanel(page, "present");
  await expect(page.locator("#remote-browser-control")).toBeVisible();
  await expect(page.locator("#remote-browser-experimental-badge")).toHaveText("Experimental");
  await expect(page.locator("#open-remote-browser")).toBeEnabled();
  await page.fill("#remote-browser-url", "/remote-browser-demo.html");
  await page.click("#open-remote-browser");

  await expect.poll(async () => {
    const debug = await readDebug(page);
    return {
      activeObjectType: debug?.mediaObjects?.surfaces?.find((surface) => surface.surfaceId === "debug-main")?.activeObjectType ?? null,
      active: debug?.remoteBrowser?.active ?? false,
      status: debug?.remoteBrowser?.status ?? null,
      hasMediaParticipant: Boolean(debug?.remoteBrowser?.mediaParticipantId),
      hasVideoTrackState: Boolean(debug?.remoteBrowser?.mediaTrackSid),
      hasAudioTrackState: Boolean(debug?.remoteBrowser?.audioTrackSid),
      errorCode: debug?.remoteBrowser?.errorCode ?? null
    };
  }, {
    timeout: 30000,
    intervals: [500, 1000, 2000]
  }).toEqual({
    activeObjectType: "remote-browser",
    active: true,
    status: "active",
    hasMediaParticipant: true,
    hasVideoTrackState: true,
    hasAudioTrackState: true,
    errorCode: null
  });

  const previousMoveSeq = (await readDebug(page))?.remoteBrowser?.lastInputSeq ?? 0;
  const hoverPoint = await getDebugSurfaceClientPosition(page, 0.5, 0.5);
  await page.mouse.move(hoverPoint.x, hoverPoint.y);
  await expect.poll(async () => {
    const debug = await readDebug(page);
    return {
      advanced: (debug?.remoteBrowser?.lastInputSeq ?? 0) > previousMoveSeq,
      eventKind: debug?.surfaceInput?.lastEvent?.kind ?? null
    };
  }, {
    timeout: 10000,
    intervals: [100, 250, 500]
  }).toEqual({ advanced: true, eventKind: "pointer-move" });

  await sendSurfaceInput(page, { kind: "click", u: 0.17, v: 0.2 });
  await expect.poll(async () => (await readDebug(page))?.remoteBrowser?.lastInputSeq ?? 0, {
    timeout: 10000,
    intervals: [500, 1000]
  }).toBeGreaterThan(0);

  const previousSeq = (await readDebug(page))?.remoteBrowser?.lastInputSeq ?? 0;
  await sendSurfaceInput(page, { kind: "scroll", u: 0.5, v: 0.5, scrollDelta: { x: 0, y: -480 } });
  await expect.poll(async () => {
    const debug = await readDebug(page);
    return {
      advanced: (debug?.remoteBrowser?.lastInputSeq ?? 0) > previousSeq,
      eventKind: debug?.surfaceInput?.lastEvent?.kind ?? null,
      scrollDelta: debug?.surfaceInput?.lastEvent?.scrollDelta ?? null
    };
  }, {
    timeout: 10000,
    intervals: [500, 1000]
  }).toEqual({ advanced: true, eventKind: "scroll", scrollDelta: { x: 0, y: -480 } });

  const canvas = page.locator("#scene canvas");
  const stopButton = page.locator("#stop-remote-browser");
  await expect(stopButton).toBeEnabled();
  await stopButton.focus();
  await page.mouse.click(hoverPoint.x, hoverPoint.y);
  await expect(canvas).toBeFocused();
  await page.keyboard.press("x");
  const keyEvent = (await readDebug(page))?.surfaceInput?.lastEvent;
  expect(keyEvent).toMatchObject({ kind: "key-up", key: "x", surfaceId: "debug-main" });
  await expect.poll(async () => (await readDebug(page))?.remoteBrowser?.lastInputSeq).toBe(keyEvent?.seq);

  await openMeetingPanel(page, "notes");
  const beforeHandoff = await readDebug(page);
  await page.locator("#meeting-to-scene").press("Enter");
  await expect(canvas).toBeFocused();
  await page.keyboard.press("w");
  const afterHandoff = await readDebug(page);
  expect(afterHandoff?.surfaceInput?.acceptedEventCount).toBe(beforeHandoff?.surfaceInput?.acceptedEventCount);
  expect(afterHandoff?.surfaceInput?.focusedSurfaceId).toBeNull();
  expect(afterHandoff?.mediaObjects?.selectedSurfaceId).toBe(beforeHandoff?.mediaObjects?.selectedSurfaceId);

  await openMeetingPanel(page, "present");
  await stopButton.click();
  await expect.poll(async () => (await readDebug(page))?.remoteBrowser?.active ?? true, {
    timeout: 10000,
    intervals: [500, 1000]
  }).toBe(false);
});

test("M1.7 VR surface click and stick scroll route to the remote browser", async ({ page }) => {
  test.setTimeout(60000);
  const roomId = `m1-remote-browser-vr-surface-${Date.now()}`;
  await page.goto(`/rooms/${roomId}?role=host&debug=1&avatarvrmock=1`);
  await waitForKernel(page);

  await openMeetingPanel(page, "present");
  await expect(page.locator("#open-remote-browser")).toBeEnabled();
  await page.fill("#remote-browser-url", "/remote-browser-demo.html");
  await page.click("#open-remote-browser");

  await expect.poll(async () => {
      const debug = await readDebug(page);
      return {
        active: debug?.remoteBrowser?.active ?? false,
        status: debug?.remoteBrowser?.status ?? null,
        hasMediaParticipant: Boolean(debug?.remoteBrowser?.mediaParticipantId),
        hasVideoTrackState: Boolean(debug?.remoteBrowser?.mediaTrackSid),
        hasAudioTrackState: Boolean(debug?.remoteBrowser?.audioTrackSid)
      };
  }, {
    timeout: 30000,
    intervals: [500, 1000, 2000]
  }).toEqual({
    active: true,
    status: "active",
    hasMediaParticipant: true,
    hasVideoTrackState: true,
    hasAudioTrackState: true
  });

  const origin = { x: 0, y: 2.2, z: 0 };
  const incrementTarget = await getDebugSurfaceWorldPosition(page, 0.1, 0.78);
  const incrementRayDirection = directionTo(origin, incrementTarget);
  await setSyntheticXrState(page, {
    rightController: origin,
    rayDirection: incrementRayDirection,
    triggerPressed: false,
    rayVisible: true
  });

  await expect.poll(async () => (await readDebug(page))?.interactionRay?.targetKind ?? null, {
    timeout: 10000,
    intervals: [100, 250, 500]
  }).toBe("surface");

  const previousClickSeq = (await readDebug(page))?.remoteBrowser?.lastInputSeq ?? 0;
  await setSyntheticXrState(page, {
    rightController: origin,
    rayDirection: incrementRayDirection,
    triggerPressed: true,
    rayVisible: true
  });

  await expect.poll(async () => {
    const debug = await readDebug(page);
    return {
      advanced: (debug?.remoteBrowser?.lastInputSeq ?? 0) > previousClickSeq,
      eventKind: debug?.surfaceInput?.lastEvent?.kind ?? null,
      target: debug?.interactionRay?.targetKind ?? null
    };
  }, {
    timeout: 10000,
    intervals: [100, 250, 500]
  }).toEqual({ advanced: true, eventKind: "click", target: "surface" });

  const scrollTarget = await getDebugSurfaceWorldPosition(page, 0.5, 0.5);
  const scrollRayDirection = directionTo(origin, scrollTarget);
  await setSyntheticXrState(page, {
    rightController: origin,
    rayDirection: scrollRayDirection,
    triggerPressed: false,
    rayVisible: true
  });

  const previousScrollSeq = (await readDebug(page))?.remoteBrowser?.lastInputSeq ?? 0;
  await setSyntheticXrState(page, {
    rightController: origin,
    rayDirection: scrollRayDirection,
    triggerPressed: false,
    axes: { turnY: 0.8 },
    rayVisible: true
  });

  await expect.poll(async () => {
    const debug = await readDebug(page);
    const delta = debug?.surfaceInput?.lastEvent?.scrollDelta ?? null;
    return {
      advanced: (debug?.remoteBrowser?.lastInputSeq ?? 0) > previousScrollSeq,
      eventKind: debug?.surfaceInput?.lastEvent?.kind ?? null,
      scrollsDown: typeof delta?.y === "number" && delta.y > 0
    };
  }, {
    timeout: 10000,
    intervals: [100, 250, 500]
  }).toEqual({ advanced: true, eventKind: "scroll", scrollsDown: true });
});

test("M1.7 VR keyboard toggles, switches layout, and sends remote browser key input", async ({ page }) => {
  test.setTimeout(60000);
  const roomId = `m1-remote-browser-vr-keyboard-${Date.now()}`;
  await page.goto(`/rooms/${roomId}?role=host&debug=1&avatarvrmock=1`);
  await waitForKernel(page);

  await openMeetingPanel(page, "present");
  await expect(page.locator("#open-remote-browser")).toBeEnabled();
  await page.fill("#remote-browser-url", "/remote-browser-demo.html");
  await page.click("#open-remote-browser");

  await expect.poll(async () => {
    const debug = await readDebug(page);
    return {
      active: debug?.remoteBrowser?.active ?? false,
      status: debug?.remoteBrowser?.status ?? null,
      hasMediaParticipant: Boolean(debug?.remoteBrowser?.mediaParticipantId),
      hasVideoTrackState: Boolean(debug?.remoteBrowser?.mediaTrackSid),
      hasAudioTrackState: Boolean(debug?.remoteBrowser?.audioTrackSid)
    };
  }, {
    timeout: 30000,
    intervals: [500, 1000, 2000]
  }).toEqual({
    active: true,
    status: "active",
    hasMediaParticipant: true,
    hasVideoTrackState: true,
    hasAudioTrackState: true
  });

  const origin = { x: 0, y: 2.2, z: 0 };
  await setSyntheticXrState(page, {
    rightController: origin,
    rayDirection: { x: 0, y: 0, z: -1 },
    triggerPressed: false,
    rayVisible: false
  });

  await expect.poll(async () => {
    const debug = await readDebug(page);
    return {
      toggleVisible: debug?.remoteBrowser?.xrKeyboardToggleVisible ?? false,
      keyboardVisible: debug?.remoteBrowser?.xrKeyboardVisible ?? true,
      keyboardOpen: debug?.remoteBrowser?.xrKeyboardOpen ?? true,
      layout: debug?.remoteBrowser?.xrKeyboardLayout ?? null
    };
  }, {
    timeout: 10000,
    intervals: [100, 250, 500]
  }).toEqual({ toggleVisible: true, keyboardVisible: false, keyboardOpen: false, layout: "en-US" });

  let target = await getKeyboardTargetWorldPosition(page, "toggle");
  let rayDirection = directionTo(origin, target);
  await setSyntheticXrState(page, {
    rightController: origin,
    rayDirection,
    triggerPressed: false,
    rayVisible: true
  });

  await expect.poll(async () => {
    const debug = await readDebug(page);
    return {
      hovered: debug?.remoteBrowser?.xrKeyboardHoveredTarget ?? null,
      target: debug?.interactionRay?.targetKind ?? null
    };
  }, {
    timeout: 10000,
    intervals: [100, 250, 500]
  }).toEqual({ hovered: "toggle", target: "keyboard" });

  await setSyntheticXrState(page, {
    rightController: origin,
    rayDirection,
    triggerPressed: true,
    rayVisible: true
  });

  await expect.poll(async () => {
    const debug = await readDebug(page);
    return {
      visible: debug?.remoteBrowser?.xrKeyboardVisible ?? false,
      open: debug?.remoteBrowser?.xrKeyboardOpen ?? false,
      pressed: debug?.remoteBrowser?.xrKeyboardPressedTarget ?? null,
      lastKey: debug?.remoteBrowser?.xrKeyboardLastKey ?? null
    };
  }, {
    timeout: 10000,
    intervals: [100, 250, 500]
  }).toEqual({ visible: true, open: true, pressed: "toggle", lastKey: "toggle" });

  await setSyntheticXrState(page, {
    rightController: origin,
    rayDirection,
    triggerPressed: false,
    rayVisible: true
  });

  target = await getKeyboardTargetWorldPosition(page, "key-layout-next");
  rayDirection = directionTo(origin, target);
  await setSyntheticXrState(page, {
    rightController: origin,
    rayDirection,
    triggerPressed: false,
    rayVisible: true
  });

  await expect.poll(async () => (await readDebug(page))?.remoteBrowser?.xrKeyboardHoveredTarget ?? null, {
    timeout: 10000,
    intervals: [100, 250, 500]
  }).toBe("key-layout-next");

  await setSyntheticXrState(page, {
    rightController: origin,
    rayDirection,
    triggerPressed: true,
    rayVisible: true
  });

  await expect.poll(async () => (await readDebug(page))?.remoteBrowser?.xrKeyboardLayout ?? null, {
    timeout: 10000,
    intervals: [100, 250, 500]
  }).toBe("ru-RU");

  await setSyntheticXrState(page, {
    rightController: origin,
    rayDirection,
    triggerPressed: false,
    rayVisible: true
  });

  const previousSeq = (await readDebug(page))?.remoteBrowser?.lastInputSeq ?? 0;
  target = await getKeyboardTargetWorldPosition(page, "key-ru-ef");
  rayDirection = directionTo(origin, target);
  await setSyntheticXrState(page, {
    rightController: origin,
    rayDirection,
    triggerPressed: false,
    rayVisible: true
  });

  await expect.poll(async () => (await readDebug(page))?.remoteBrowser?.xrKeyboardHoveredTarget ?? null, {
    timeout: 10000,
    intervals: [100, 250, 500]
  }).toBe("key-ru-ef");

  await setSyntheticXrState(page, {
    rightController: origin,
    rayDirection,
    triggerPressed: true,
    rayVisible: true
  });

  await expect.poll(async () => {
    const debug = await readDebug(page);
    return {
      lastKey: debug?.remoteBrowser?.xrKeyboardLastKey ?? null,
      pressed: debug?.remoteBrowser?.xrKeyboardPressedTarget ?? null,
      advanced: (debug?.remoteBrowser?.lastInputSeq ?? 0) > previousSeq
    };
  }, {
    timeout: 10000,
    intervals: [250, 500, 1000]
  }).toEqual({ lastKey: "key-ru-ef", pressed: "key-ru-ef", advanced: true });
});

test("M1.7 remote browser publishes required viewport video and audio track state", async ({ page }) => {
  test.setTimeout(90000);
  const roomId = `m1-remote-browser-media-${Date.now()}`;
  await page.goto(`/rooms/${roomId}?role=host&debug=1`);
  await waitForKernel(page);

  await openMeetingPanel(page, "present");
  await expect(page.locator("#open-remote-browser")).toBeEnabled();
  await page.fill("#remote-browser-url", "/remote-browser-media-demo.html");
  await page.click("#open-remote-browser");

  await expect.poll(async () => {
    const debug = await readDebug(page);
    return {
      active: debug?.remoteBrowser?.active ?? false,
      status: debug?.remoteBrowser?.status ?? null,
      hasMediaParticipant: Boolean(debug?.remoteBrowser?.mediaParticipantId),
      hasVideoTrackState: Boolean(debug?.remoteBrowser?.mediaTrackSid),
      hasAudioTrackState: Boolean(debug?.remoteBrowser?.audioTrackSid),
      mediaHasAudio: debug?.remoteBrowser?.mediaHasAudio ?? false
    };
  }, {
    timeout: 45000,
    intervals: [500, 1000, 2000]
  }).toEqual({
    active: true,
    status: "active",
    hasMediaParticipant: true,
    hasVideoTrackState: true,
    hasAudioTrackState: true,
    mediaHasAudio: true
  });
});

const testWithLocalLiveKit = test.extend<{ media: Awaited<ReturnType<typeof startLocalLiveKitFixture>> }>({
  // A cold Docker pull and binary extraction have their own budget.
  media: [async ({}, use) => {
    const media = await startLocalLiveKitFixture();
    try {
      await use(media);
    } finally {
      await media.close();
    }
  }, { timeout: 330_000 }]
});

testWithLocalLiveKit("a saved private room uses its browser URL rule without changing its neighbour", {
  annotation: { type: "fixture", description: "Extended executor simulates publication state; network and captured media are tested separately." }
}, async ({ browser, request, media }) => {
  test.setTimeout(120_000);
  const headers = { "x-vrata-admin-token": "test-admin-token" };
  const fixtureOrigin = "https://shared-browser.test";
  const rooms: string[] = [];
  const contexts: BrowserContext[] = [];
  const createHostPage = async () => {
    const context = await browser.newContext({ locale: "en-US" });
    contexts.push(context);
    // The executor simulates publication, but the client still joins LiveKit.
    // Keep the API grant and use this test's server instead of the default address.
    await context.route("**/api/tokens/media", async route => {
      const response = await route.fetch();
      if (!response.ok()) return route.fulfill({ response });
      const grant = await response.json();
      return route.fulfill({ response, json: { ...grant, livekitUrl: media.url } });
    });
    return context.newPage();
  };
  const createRoom = async () => {
    const response = await request.post("/api/rooms", { headers, data: {
      tenantId: "demo-tenant", name: "Browser policy fixture", templateId: "meeting-room-basic", visibility: "private"
    } });
    expect(response.status()).toBe(201);
    const { roomId } = await response.json();
    rooms.push(roomId);
    const grant = await request.post(`/api/rooms/${roomId}/invites`, { headers, data: { role: "host", expiresInSeconds: 600 } });
    expect(grant.status()).toBe(201);
    return { roomId, entryUrl: (await grant.json()).inviteLink as string };
  };
  try {
    const selected = await createRoom();
    const neighbour = await createRoom();
    const response = await request.patch(`/api/rooms/${selected.roomId}`, { headers, data: { remoteBrowserUrlPolicy: "public-https" } });
    expect(response.status()).toBe(200);
    const host = await createHostPage();
    const otherHost = await createHostPage();
    await Promise.all([
      enterBrowserRoom(host, selected.entryUrl, "Selected host"),
      enterBrowserRoom(otherHost, neighbour.entryUrl, "Neighbour host")
    ]);

    const status = host.locator("#remote-browser-status");
    await openBrowserAddress(host, `${fixtureOrigin}/restricted`);
    await expect(status).toHaveText("The browser cannot connect to a private or restricted destination.");
    await openBrowserAddress(host, `${fixtureOrigin}/unavailable`);
    await expect(status).toHaveText("The browser could not reach this site.");
    await openBrowserAddress(host, `${fixtureOrigin}/resource-error`);
    // A subresource warning belongs to an active page, unlike a navigation failure.
    await waitForBrowserObject(host, `${fixtureOrigin}/resource-error`, "fixture-video:");
    await expect(status).toHaveText("A page resource could not load. The browser cannot connect to a private or restricted destination.");
    await openBrowserAddress(host, `${fixtureOrigin}/control`);
    await waitForBrowserObject(host, `${fixtureOrigin}/control`, "fixture-video:");
    await expect(status).not.toContainText("A page resource could not load");

    await openBrowserAddress(otherHost, `${fixtureOrigin}/control`);
    await expect(otherHost.locator("#remote-browser-status")).toHaveText("This address is blocked by the room's browser policy.");
    await openBrowserAddress(otherHost, "/remote-browser-demo.html");
    await waitForBrowserObject(otherHost, new URL("/remote-browser-demo.html", otherHost.url()).href, "mock-remote-browser-video:");
  } finally {
    try {
      await Promise.all(contexts.map(context => context.close()));
    } finally {
      await Promise.all(rooms.map(async roomId => {
        expect((await request.delete(`/api/rooms/${roomId}`, { headers })).ok()).toBe(true);
      }));
    }
  }
});
