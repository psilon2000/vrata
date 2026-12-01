import { expect, test, type Page } from "playwright/test";

import type { RemoteAvatarDebugState } from "../../apps/runtime-web/src/avatar/remote-avatar-runtime";
import type { RuntimeTestApi } from "../../apps/runtime-web/src/testing/runtime-test-api";
import { avatarPickerTrigger, chooseAvatar } from "./avatar-picker";
import { startLocalLiveKitFixture } from "./local-livekit-fixture";
import { openMeetingPanel } from "./meeting-tools-acceptance";

type RenderedModel = NonNullable<RemoteAvatarDebugState["remoteAvatarParticipants"][number]["renderedModel"]>;
type Grip = NonNullable<Parameters<RuntimeTestApi["setSyntheticXrState"]>[0]>;
type Debug = RemoteAvatarDebugState & {
  avatarDebug: { visibilityState: string; selectedAvatarId: string };
  avatarPoseTransport: { reconnectRepublishCount: number };
  roomStateConnected: boolean;
};

const debug = (page: Page) => page.evaluate(() => {
  const state = (window as Window & { __VRATA_DEBUG__?: Debug }).__VRATA_DEBUG__;
  return state && {
    remoteAvatarParticipants: state.remoteAvatarParticipants,
    remoteParticipants: state.remoteParticipants,
    visibility: state.avatarDebug.visibilityState,
    selectedAvatarId: state.avatarDebug.selectedAvatarId,
    republished: state.avatarPoseTransport.reconnectRepublishCount,
    connected: state.roomStateConnected
  };
});

function wristAgreement(a: RenderedModel["left"], b: RenderedModel["left"]): number {
  if (!a || !b) return -1;
  return Math.abs(a.reduce((dot, value, index) => dot + value * b[index]!, 0));
}

test("the observer draws the selected GLB, with independent grip turns and live speech after a late join", async ({ browser, request }) => {
  test.setTimeout(120_000);
  const media = await startLocalLiveKitFixture();
  const actor = await browser.newPage({ viewport: { width: 640, height: 400 } });
  const observer = await browser.newPage({ viewport: { width: 640, height: 400 } });
  const received = async () => (await debug(observer))?.remoteAvatarParticipants[0];
  const rendered = async () => (await received())?.renderedModel ?? null;
  const poll = { timeout: 20_000 };
  const setGrip = (grip: Grip) => actor.evaluate((state) => {
    return (window as Window & { __VRATA_TEST__: RuntimeTestApi }).__VRATA_TEST__.setSyntheticXrState(state);
  }, grip);

  try {
    const created = await request.post("/api/rooms", {
      headers: { "x-vrata-admin-token": "test-admin-token" },
      data: {
        tenantId: "demo-tenant", templateId: "meeting-room-basic", name: "Remote avatar model",
        avatarConfig: {
          avatarsEnabled: true, avatarCatalogUrl: "/assets/avatars/catalog.v1.json",
          avatarQualityProfile: "xr", avatarFallbackCapsulesEnabled: true, avatarSeatsEnabled: false
        }
      }
    });
    expect(created.ok()).toBeTruthy();
    const { roomLink } = await created.json() as { roomLink: string };

    // Use the app's actual grants with a local LiveKit instance and a synthetic microphone.
    for (const client of [actor, observer]) {
      await client.route("**/api/tokens/media", async (route) => {
        const response = await route.fetch();
        if (!response.ok()) return route.fulfill({ response });
        const grant = await response.json();
        await route.fulfill({ response, json: { ...grant, livekitUrl: media.url } });
      });
    }

    await actor.goto(`${roomLink}?debug=1&avatarvrmock=1&audiomock=1&onboard=0&avatar=preset-01`);
    await expect(avatarPickerTrigger(actor)).toBeVisible();
    const setPose = (pitch: number) => actor.evaluate((value) => {
      return (window as Window & { __VRATA_TEST__: RuntimeTestApi }).__VRATA_TEST__.setSceneReviewPose({
        position: { x: 0, y: 0, z: -1 }, yaw: 0, pitch: value, fovDegrees: 65
      });
    }, pitch);
    expect(await setPose(0)).toBe(true);
    const identity = { x: 0, y: 0, z: 0, w: 1 };
    const grip: Grip = {
      leftGrip: { x: -0.33, y: 1.13, z: -1.20 },
      rightGrip: { x: 0.29, y: 1.17, z: -1.23 },
      rightController: { x: 0.29, y: 1.17, z: -1.23 },
      rayDirection: { x: 0, y: 0, z: -1 },
      leftGripOrientation: identity,
      rightGripOrientation: identity
    };
    expect(await setGrip(grip)).toBe(true);

    let observerModelRequests = 0;
    observer.on("request", (entry) => {
      if (entry.url().endsWith("/avatars/models/north.v1.glb")) observerModelRequests++;
    });
    await observer.goto(`${roomLink}?debug=1&audiomock=1&onboard=0&avatar=preset-01`);
    await expect.poll(async () => (await rendered())?.avatarId, poll).toBe("preset-01");
    await expect.poll(async () => (await received())?.lastPoseSeq ?? 0, poll).toBeGreaterThan(0);
    expect(await rendered()).toMatchObject({ mouthAmount: 0, left: expect.any(Array), right: expect.any(Array) });
    for (const client of [actor, observer]) {
      await expect.poll(async () => (await debug(client))?.visibility, poll).toBe("hands-only");
    }
    const neutral = (await rendered())!;

    expect(await setPose(0.36)).toBe(true);
    const leftTurn = { x: 0, y: 0, z: Math.SQRT1_2, w: Math.SQRT1_2 };
    expect(await setGrip({ ...grip, leftGripOrientation: leftTurn })).toBe(true);
    await expect.poll(async () => wristAgreement((await rendered())?.left ?? null, neutral.left), poll).toBeLessThan(0.9);
    expect(wristAgreement((await rendered())?.right ?? null, neutral.right)).toBeGreaterThan(0.99);
    await expect.poll(async () => (await debug(observer))?.remoteParticipants[0]?.head.pitch ?? 0, poll).toBeCloseTo(0.36, 2);

    const leftTurned = (await rendered())!.left;
    const rightTurn = { x: Math.SQRT1_2, y: 0, z: 0, w: Math.SQRT1_2 };
    expect(await setGrip({ ...grip, leftGripOrientation: leftTurn, rightGripOrientation: rightTurn })).toBe(true);
    await expect.poll(async () => wristAgreement((await rendered())?.right ?? null, neutral.right), poll).toBeLessThan(0.9);
    expect(wristAgreement((await rendered())?.left ?? null, leftTurned)).toBeGreaterThan(0.98);

    await setGrip({ ...grip, leftGrip: null, rightGripOrientation: rightTurn });
    await expect.poll(async () => {
      const model = await rendered();
      return wristAgreement(model?.left ?? null, neutral.left) > 0.98
        && wristAgreement(model?.right ?? null, neutral.right) < 0.9;
    }, poll).toBe(true);

    await chooseAvatar(actor, "preset-02");
    await expect.poll(async () => (await rendered())?.avatarId, poll).toBe("preset-02");
    expect((await debug(observer))?.selectedAvatarId).toBe("preset-01");
    await chooseAvatar(actor, "preset-01");
    await expect.poll(async () => (await rendered())?.avatarId, poll).toBe("preset-01");
    expect(observerModelRequests).toBe(1);

    const lastSequence = (await received())!.lastPoseSeq!;
    await actor.evaluate(() => (window as Window & { __VRATA_TEST__: RuntimeTestApi }).__VRATA_TEST__.forceRoomStateReconnect());
    await expect.poll(async () => {
      const state = await debug(actor);
      return state?.connected && state.republished > 0;
    }, poll).toBe(true);
    await expect.poll(async () => (await received())?.lastPoseSeq ?? 0, poll).toBeGreaterThan(lastSequence);
    expect((await rendered())?.avatarId).toBe("preset-01");

    await observer.locator("#join-audio").click();
    await expect.poll(() => observer.evaluate(() => (window as any).__VRATA_DEBUG__?.media?.audioJoined), poll).toBe(true);
    await openMeetingPanel(actor, "audio");
    await actor.locator("#join-muted").uncheck();
    await actor.locator("#join-audio").click();
    await expect.poll(async () => {
      const participant = await received();
      return participant?.speakingActive && (participant.renderedModel?.mouthAmount ?? 0) > 0.03;
    }, poll).toBe(true);
    await expect(actor.locator("#join-audio")).toHaveAttribute("data-microphone", "on", poll);
    await actor.locator("#join-audio").click();
    await expect.poll(async () => (await rendered())?.mouthAmount, poll).toBe(0);
  } finally {
    await Promise.all([actor.close(), observer.close()]);
    await media.close();
  }
});
