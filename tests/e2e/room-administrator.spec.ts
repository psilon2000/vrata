import { expect, test as base, type Page } from "@playwright/test";
import { confirmPersonAction, openMeetingPanel, personAction, personCard } from "./meeting-tools-acceptance";
import { bearer, privateHttp } from "./plugin-author-scenarios";
import { startReferenceTemplateFixture } from "./reference-template-fixture";

// Both clients render the real room. Reduce the WebGL buffer on software-rendered
// CI while keeping the desktop layout and interactions unchanged.
const deviceScaleFactor = 0.25;

type PersonalRoom = {
  owner: Page;
  member: Page;
  origin: string;
  resource: string;
  ownerId: string;
  ownerToken: string;
  memberId: string;
  token: string;
};

async function enterRoom(page: Page, url: string): Promise<{ participantId: string; token: string }> {
  const admitted = page.waitForResponse(response => new URL(response.url()).pathname === "/api/tokens/state" && response.ok());
  void admitted.catch(() => undefined);
  await page.goto(url, { waitUntil: "domcontentloaded" });
  const session = await (await admitted).json() as { participantId: string; token: string };
  await expect(page.locator("#leave-space")).toBeEnabled({ timeout: 25_000 });
  return session;
}

const test = base.extend<{ personalRoom: PersonalRoom }>({
  personalRoom: async ({ page: owner, browser }, use) => {
    test.skip(!process.env.VRATA_TEST_POSTGRES_URL, "Requires an isolated PostgreSQL fixture");
    const fixture = await startReferenceTemplateFixture(process.env.VRATA_TEST_POSTGRES_URL!, {
      identityProtocol: 2,
      // Load the real presentation surface without rendering avatars.
      extraEnv: () => ({ FEATURE_AVATARS: "false" })
    });
    const { origin, adminToken } = fixture;
    let member: Page | undefined;
    try {
      const created = await privateHttp(origin, "/api/personal-room", "POST", {}, {
        identityProtocolVersion: 2, displayName: "Room owner"
      });
      expect(created.status).toBe(201);
      const { room: { roomId }, identityCredential, participantId: ownerId } =
        created.json<{ room: { roomId: string }; identityCredential: string; participantId: string }>();
      const resource = `/api/rooms/${roomId}`;
      await owner.addInitScript(({ roomId, identityCredential }) => {
        sessionStorage.setItem(`vrata.identity.v2.${encodeURIComponent(roomId)}`, identityCredential);
      }, { roomId, identityCredential });
      const { token: ownerToken } = await enterRoom(owner, `${origin}/rooms/${roomId}?onboard=0&lang=en`);

      const invite = await privateHttp(origin, `${resource}/invites`, "POST", { "x-vrata-admin-token": adminToken },
        { role: "member", expiresInSeconds: 600, waitingRoomEnabled: false });
      expect(invite.status).toBe(201);
      const memberRoom = new URL(invite.json<{ inviteLink: string }>().inviteLink);
      memberRoom.searchParams.set("lang", "ru");
      memberRoom.searchParams.set("name", "Room member");
      memberRoom.searchParams.set("onboard", "0");
      member = await browser.newPage({ deviceScaleFactor });
      const { participantId: memberId, token } = await enterRoom(member, memberRoom.href);
      await use({ owner, member, origin, resource, ownerId, ownerToken, memberId, token });
    } finally {
      try {
        await Promise.all([member?.close(), owner.goto("about:blank").catch(() => undefined)]);
      } finally {
        await fixture.close();
      }
    }
  }
});

test.use({ trace: "off", screenshot: "off", video: "off", deviceScaleFactor });
test.describe.configure({ timeout: 120_000 });

async function grantAdministrator({ owner, memberId }: PersonalRoom): Promise<void> {
  await owner.bringToFront();
  await openMeetingPanel(owner, "people");
  await confirmPersonAction(owner, memberId, "assign-room-administrator");
  await expect(personCard(owner, memberId)).toContainText("Room administrator", { timeout: 15_000 });
}

test("the personal-room owner can grant and revoke administrator access live", async ({ personalRoom }) => {
  const { owner, member, origin, resource, ownerId, memberId, token } = personalRoom;
  await openMeetingPanel(member, "people");
  const ownRole = member.locator("#meeting-self-role");
  await expect(ownRole).toHaveText("Участник");

  await grantAdministrator(personalRoom);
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
});

test("a personal-room administrator can present and stop a document", async ({ personalRoom }) => {
  const { member, origin, resource, token } = personalRoom;
  await grantAdministrator(personalRoom);
  await member.bringToFront();
  await openMeetingPanel(member, "present");
  const png = await member.evaluate(() => {
    const canvas = document.createElement("canvas");
    canvas.width = 32;
    canvas.height = 18;
    const drawing = canvas.getContext("2d")!;
    drawing.fillStyle = "#145eac";
    drawing.fillRect(0, 0, canvas.width, canvas.height);
    return canvas.toDataURL("image/png").split(",")[1];
  });
  const uploadButton = member.locator("#document-upload-button");
  await expect(uploadButton).toBeEnabled();
  await member.locator("#document-upload-input").setInputFiles({
    name: "administrator.png", mimeType: "image/png", buffer: Buffer.from(png, "base64")
  });
  const documents = `${resource}/documents`;
  const uploaded = member.waitForResponse(response => response.request().method() === "POST" && new URL(response.url()).pathname === documents);
  void uploaded.catch(() => undefined);
  await uploadButton.click();
  const upload = await uploaded;
  expect(upload.status()).toBe(201);
  const { document } = await upload.json() as { document: { documentId: string; linkedSurfaceId: string | null } };
  expect(document.linkedSurfaceId).toBeNull();
  await expect(member.locator("#document-select")).toHaveValue(document.documentId);
  await expect(member.locator("#media-surface-select")).toHaveValue("workspace-main");
  const show = member.locator("#document-surface-button");
  await expect(show).toBeEnabled();
  const file = `${documents}/${document.documentId}`;
  const bound = member.waitForResponse(response => response.request().method() === "POST"
    && new URL(response.url()).pathname === `${file}/surface-guard`);
  void bound.catch(() => undefined);
  await show.click();
  const receipt = await bound;
  expect(receipt.status()).toBe(200);
  expect((await receipt.json()).document.linkedSurfaceId).toBeNull();
  await expect.poll(async () => (await privateHttp(origin, `${file}/content`, "GET", bearer(token))).status).toBe(200);

  const activeShows = member.locator("#meeting-active-shows");
  if (await activeShows.getAttribute("open") === null) await activeShows.locator("summary").click();
  const unlink = member.waitForResponse(response => response.request().method() === "POST"
    && new URL(response.url()).pathname === `${file}/surface-guard`
    && response.request().postDataJSON().action === "unlink");
  void unlink.catch(() => undefined);
  await activeShows.locator('button[data-stop-surface="workspace-main"]').click();
  const stopped = await unlink;
  expect(stopped.status()).toBe(200);
  expect((await stopped.json()).document.linkedSurfaceId).toBeNull();
  expect((await privateHttp(origin, `${file}/content`, "GET", bearer(token))).status).toBe(404);
});

test("the personal-room owner can revoke a renewed assignment after the administrator leaves", async ({ personalRoom }) => {
  const { owner, member, origin, resource, ownerToken, memberId } = personalRoom;
  await owner.bringToFront();
  await openMeetingPanel(owner, "people");
  await member.bringToFront();
  await openMeetingPanel(member, "people");
  const ownRole = member.locator("#meeting-self-role");
  const memberCard = personCard(owner, memberId);

  // Both clients must observe the old assignment before the owner can renew it.
  const roster = `${resource}/administrators`;
  const previous = await privateHttp(origin, roster, "POST", bearer(ownerToken), { participantId: memberId, expectedRevision: 0 });
  expect(previous.status).toBe(201);
  await expect(ownRole).toHaveText("Участник, администратор комнаты", { timeout: 15_000 });
  await expect(memberCard).toContainText("Room administrator", { timeout: 15_000 });

  const { assignment: { assignmentId }, revision } = previous.json<{ assignment: { assignmentId: string }; revision: number }>();
  const revoked = await privateHttp(origin, `${roster}/${assignmentId}/revoke`, "POST", bearer(ownerToken), { expectedRevision: revision });
  expect(revoked.status).toBe(200);
  await expect(ownRole).toHaveText("Участник", { timeout: 15_000 });
  await expect(memberCard).not.toContainText("Room administrator", { timeout: 15_000 });

  await grantAdministrator(personalRoom);
  await member.bringToFront();
  await expect(ownRole).toHaveText("Участник, администратор комнаты", { timeout: 15_000 });
  await member.locator("#leave-space").click();
  await expect(member.locator("#space-left")).toBeVisible({ timeout: 15_000 });

  await owner.bringToFront();
  await expect(owner.locator("#leave-space")).toBeEnabled();
  await expect(memberCard).toContainText(/Room administrator.*Offline/, { timeout: 20_000 });
  const revokedOffline = owner.waitForResponse(response => new URL(response.url()).pathname.startsWith(`${roster}/`)
    && response.request().method() === "POST");
  void revokedOffline.catch(() => undefined);
  await confirmPersonAction(owner, memberId, "revoke-room-administrator");
  expect((await revokedOffline).status()).toBe(200);
  await expect(memberCard).toHaveCount(0, { timeout: 15_000 });
});
