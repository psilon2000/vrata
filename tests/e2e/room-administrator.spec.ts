import { expect, test } from "@playwright/test";
import { confirmPersonAction, openMeetingPanel, personAction, personCard } from "./meeting-tools-acceptance";
import { bearer, privateHttp } from "./plugin-author-scenarios";
import { startReferenceTemplateFixture } from "./reference-template-fixture";

test.use({ trace: "off", screenshot: "off", video: "off" });

test("the personal-room owner can grant, revoke live and revoke after the administrator leaves", async ({ page: owner, browser }) => {
  test.skip(!process.env.VRATA_TEST_POSTGRES_URL, "Requires an isolated PostgreSQL fixture");
  test.setTimeout(120_000);
  const fixture = await startReferenceTemplateFixture(process.env.VRATA_TEST_POSTGRES_URL!, {
    identityProtocol: 2,
    // Keep both real room sessions responsive on software-rendered CI. This scenario exercises
    // room authority and presence, which do not depend on rendering the reference scene or avatars.
    extraEnv: () => ({ FEATURE_SCENE_BUNDLES: "false", FEATURE_AVATARS: "false" })
  });
  const { origin, adminToken } = fixture;
  const member = await browser.newPage();
  try {
    const created = await privateHttp(origin, "/api/personal-room", "POST", {}, { identityProtocolVersion: 2, displayName: "Room owner" });
    expect(created.status).toBe(201);
    const { room: { roomId }, identityCredential, participantId: ownerId } =
      created.json<{ room: { roomId: string }; identityCredential: string; participantId: string }>();
    const resource = `/api/rooms/${roomId}`;
    await owner.addInitScript(({ roomId, identityCredential }) => {
      sessionStorage.setItem(`vrata.identity.v2.${encodeURIComponent(roomId)}`, identityCredential);
    }, { roomId, identityCredential });
    await owner.goto(`${origin}/rooms/${roomId}?onboard=0&lang=en`, { waitUntil: "domcontentloaded" });
    await expect(owner.locator("#leave-space")).toBeEnabled({ timeout: 25_000 });

    const invite = await privateHttp(origin, `${resource}/invites`, "POST", { "x-vrata-admin-token": adminToken },
      { role: "member", expiresInSeconds: 600, waitingRoomEnabled: false });
    expect(invite.status).toBe(201);
    const memberRoom = new URL(invite.json<{ inviteLink: string }>().inviteLink);
    memberRoom.searchParams.set("lang", "ru");
    memberRoom.searchParams.set("name", "Room member");
    memberRoom.searchParams.set("onboard", "0");
    const admitted = member.waitForResponse(response => new URL(response.url()).pathname === "/api/tokens/state" && response.ok());
    void admitted.catch(() => undefined);
    await member.goto(memberRoom.href, { waitUntil: "domcontentloaded" });
    const { participantId: memberId, token } = await (await admitted).json() as { participantId: string; token: string };
    await expect(member.locator("#leave-space")).toBeEnabled({ timeout: 25_000 });
    await openMeetingPanel(member, "people");
    const ownRole = member.locator("#meeting-self-role");
    await expect(ownRole).toHaveText("Участник");

    await owner.bringToFront();
    await openMeetingPanel(owner, "people");
    await confirmPersonAction(owner, memberId, "assign-room-administrator");
    await expect(personCard(owner, memberId)).toContainText("Room administrator", { timeout: 15_000 });

    await member.bringToFront();
    await expect(ownRole).toHaveText("Участник, администратор комнаты", { timeout: 15_000 });
    for (const action of ["assign-room-administrator", "revoke-room-administrator", "transfer-owner", "remove-participant"] as const) {
      await expect(personAction(member, ownerId, action)).toHaveCount(0);
    }
    await expect(personAction(member, memberId, "grant-presenter")).toHaveCount(0);
    await expect(personAction(member, memberId, "transfer-host")).toHaveCount(0);
    await openMeetingPanel(member, "room");
    const locked = member.waitForResponse(response => new URL(response.url()).pathname === `${resource}/session-control/lock`);
    void locked.catch(() => undefined);
    await member.getByRole("button", { name: "Закрыть вход", exact: true }).click();
    expect((await locked).status()).toBe(200);
    await expect(member.locator("#unlock-room")).toBeEnabled();
    await member.locator("#end-session").click();
    await expect(member.locator("#host-action-dialog")).toBeVisible();

    await confirmPersonAction(owner, memberId, "revoke-room-administrator");
    await expect(personCard(owner, memberId)).not.toContainText("Room administrator", { timeout: 15_000 });
    await member.bringToFront();
    await expect(ownRole).toHaveText("Участник", { timeout: 15_000 });
    await expect(member.locator("#host-action-dialog")).toBeHidden();
    await expect(member.locator("#host-controls")).toBeHidden();
    await expect(member.locator("#leave-space")).toBeEnabled();
    expect((await privateHttp(origin, `${resource}/session-control/unlock`, "POST", bearer(token), {})).status).toBe(403);
    expect((await privateHttp(origin, `${resource}/administrators`, "GET", bearer(token))).status).toBe(403);

    await confirmPersonAction(owner, memberId, "assign-room-administrator");
    await member.bringToFront();
    await expect(ownRole).toHaveText("Участник, администратор комнаты", { timeout: 15_000 });
    await member.locator("#leave-space").click();
    await expect(member.locator("#space-left")).toBeVisible({ timeout: 15_000 });

    await owner.bringToFront();
    await expect(owner.locator("#leave-space")).toBeEnabled();
    await expect(personCard(owner, memberId)).toContainText(/Room administrator.*Offline/, { timeout: 20_000 });
    const revokedOffline = owner.waitForResponse(response => new URL(response.url()).pathname.startsWith(`${resource}/administrators/`)
      && response.request().method() === "POST");
    void revokedOffline.catch(() => undefined);
    await confirmPersonAction(owner, memberId, "revoke-room-administrator");
    expect((await revokedOffline).status()).toBe(200);
    await expect(personCard(owner, memberId)).toHaveCount(0, { timeout: 15_000 });
  } finally {
    await member.close();
    await owner.goto("about:blank").catch(() => undefined);
    await fixture.close();
  }
});
