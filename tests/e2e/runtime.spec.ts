import { expect, test, type APIRequestContext, type Page, type Route } from "@playwright/test";
import { writeFile } from "node:fs/promises";
import { PDFDocument, rgb } from "pdf-lib";
import type { RuntimePersonalState } from "../../apps/runtime-web/src/index.js";
import { inlineSceneBundleUrl } from "./scene-bundle-fixtures.js";
import { confirmPersonAction, openMeetingPanel, openPersonCard, personAction } from "./meeting-tools-acceptance.js";
import { avatarCard, avatarPickerTrigger, chooseAvatar } from "./avatar-picker";

test.describe.configure({ mode: "serial" });

const e2eRoomStatePublicUrl = process.env.E2E_ROOM_STATE_PUBLIC_URL ?? "ws://127.0.0.1:2567";
const e2eRoomStateHost = new URL(e2eRoomStatePublicUrl).host;
const e2eBaseUrl = process.env.BASE_URL ?? "http://127.0.0.1:4000";
const e2eAdminToken = process.env.STAGING_ADMIN_TOKEN ?? "test-admin-token";

function createStoredZip(files: Record<string, string | Buffer>): Buffer {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;

  for (const [name, rawContent] of Object.entries(files)) {
    const nameBuffer = Buffer.from(name);
    const content = Buffer.isBuffer(rawContent) ? rawContent : Buffer.from(rawContent);
    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(0, 6);
    localHeader.writeUInt16LE(0, 8);
    localHeader.writeUInt32LE(0, 10);
    localHeader.writeUInt32LE(0, 14);
    localHeader.writeUInt32LE(content.byteLength, 18);
    localHeader.writeUInt32LE(content.byteLength, 22);
    localHeader.writeUInt16LE(nameBuffer.byteLength, 26);
    localHeader.writeUInt16LE(0, 28);
    localParts.push(localHeader, nameBuffer, content);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE(20, 4);
    centralHeader.writeUInt16LE(20, 6);
    centralHeader.writeUInt16LE(0, 8);
    centralHeader.writeUInt16LE(0, 10);
    centralHeader.writeUInt32LE(0, 12);
    centralHeader.writeUInt32LE(0, 16);
    centralHeader.writeUInt32LE(content.byteLength, 20);
    centralHeader.writeUInt32LE(content.byteLength, 24);
    centralHeader.writeUInt16LE(nameBuffer.byteLength, 28);
    centralHeader.writeUInt16LE(0, 30);
    centralHeader.writeUInt16LE(0, 32);
    centralHeader.writeUInt16LE(0, 34);
    centralHeader.writeUInt16LE(0, 36);
    centralHeader.writeUInt32LE(0, 38);
    centralHeader.writeUInt32LE(offset, 42);
    centralParts.push(centralHeader, nameBuffer);
    offset += localHeader.byteLength + nameBuffer.byteLength + content.byteLength;
  }

  const centralDirectory = Buffer.concat(centralParts);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(0, 4);
  end.writeUInt16LE(0, 6);
  end.writeUInt16LE(Object.keys(files).length, 8);
  end.writeUInt16LE(Object.keys(files).length, 10);
  end.writeUInt32LE(centralDirectory.byteLength, 12);
  end.writeUInt32LE(offset, 16);
  end.writeUInt16LE(0, 20);
  return Buffer.concat([...localParts, centralDirectory, end]);
}

function e2eUrl(path: string): string {
  return new URL(path, e2eBaseUrl).toString();
}

function e2eRoomLink(roomLink: string): string {
  return roomLink.replace(/^http:\/\/127\.0\.0\.1:4000/, e2eBaseUrl.replace(/\/$/, ""));
}

function e2eRoomStateHealthUrl(): string {
  const url = new URL(e2eRoomStatePublicUrl);
  url.protocol = url.protocol === "wss:" ? "https:" : "http:";
  url.pathname = "/health";
  url.search = "";
  return url.toString();
}

async function createAvatarRoom(request: APIRequestContext, name: string, sceneBundleUrl?: string): Promise<{ roomId: string; roomLink: string }> {
  const createRoomResponse = await request.post("/api/rooms", {
    headers: {
      "x-vrata-admin-token": "test-admin-token"
    },
    data: {
      tenantId: "demo-tenant",
      templateId: "meeting-room-basic",
      name,
      sceneBundleUrl,
      avatarConfig: {
        avatarsEnabled: true,
        avatarCatalogUrl: "/assets/avatars/catalog.v1.json",
        avatarQualityProfile: "desktop-standard",
        avatarFallbackCapsulesEnabled: true,
        avatarSeatsEnabled: true
      }
    }
  });
  expect(createRoomResponse.ok()).toBeTruthy();
  return (await createRoomResponse.json()) as { roomId: string; roomLink: string };
}

async function createPrivateRoom(request: APIRequestContext, name: string): Promise<{ roomId: string; roomLink: string }> {
  const createRoomResponse = await request.post("/api/rooms", {
    headers: {
      "x-vrata-admin-token": e2eAdminToken
    },
    data: {
      tenantId: "demo-tenant",
      templateId: "meeting-room-basic",
      name,
      visibility: "private",
      guestAllowed: false
    }
  });
  expect(createRoomResponse.ok()).toBeTruthy();
  return (await createRoomResponse.json()) as { roomId: string; roomLink: string };
}

async function createRoomInvite(request: APIRequestContext, roomId: string, waitingRoomEnabled = false, role: "guest" | "member" | "presenter" | "host" | "admin" = "guest"): Promise<{ inviteLink: string }> {
  const inviteResponse = await request.post(`/api/rooms/${roomId}/invites`, {
    headers: {
      "x-vrata-admin-token": e2eAdminToken
    },
    data: {
      expiresInSeconds: 300,
      waitingRoomEnabled,
      role
    }
  });
  expect(inviteResponse.ok()).toBeTruthy();
  return (await inviteResponse.json()) as { inviteLink: string };
}

async function createExpiredRoomInvite(request: APIRequestContext, roomId: string): Promise<{ inviteLink: string }> {
  const inviteResponse = await request.post(`/api/rooms/${roomId}/invites`, {
    headers: {
      "x-vrata-admin-token": e2eAdminToken
    },
    data: {
      expiresAt: new Date(Date.now() - 1000).toISOString(),
      role: "guest"
    }
  });
  expect(inviteResponse.ok()).toBeTruthy();
  return (await inviteResponse.json()) as { inviteLink: string };
}

async function completeGuestOnboarding(page: Page, displayName: string, withoutAudio = false): Promise<void> {
  await expect(page.locator("#guest-onboarding")).toBeVisible({ timeout: 10000 });
  await page.fill("#guest-name-input", displayName);
  await page.click(withoutAudio ? "#guest-enter-without-audio" : "#guest-enter-room");
  await expect(page.locator("#guest-onboarding")).toBeHidden({ timeout: 10000 });
}

async function clickEnabledDomButton(page: Page, selector: string): Promise<void> {
  await expect.poll(async () => page.evaluate((targetSelector) => {
    const button = document.querySelector<HTMLButtonElement>(targetSelector);
    if (!button || button.disabled) {
      return false;
    }
    button.click();
    return true;
  }, selector), {
    timeout: 15000,
    intervals: [100, 250, 500, 1000]
  }).toBe(true);
}

async function createAvatarHallRoom(request: APIRequestContext, name: string): Promise<{ roomId: string; roomLink: string }> {
  return createAvatarRoom(request, name, "/assets/scenes/sense-hall2-v1/scene.json");
}

async function readDiagnostics<T>(request: APIRequestContext, roomId: string): Promise<T> {
  const diagnosticsResponse = await request.get(`/api/rooms/${roomId}/diagnostics`, {
    headers: { "x-vrata-admin-token": e2eAdminToken }
  });
  expect(diagnosticsResponse.ok()).toBeTruthy();
  return await diagnosticsResponse.json() as T;
}

async function readInteractionDebug(page: Page) {
  return page.evaluate(() => (window as Window & {
    __VRATA_DEBUG__?: {
      participantId?: string;
      roomStateConnected?: boolean;
      sceneBundleState?: string;
      localPosition?: { x: number; z: number };
      currentSeatId?: string | null;
      pendingSeatId?: string | null;
      seatOccupancy?: Record<string, string>;
      interactionRay?: {
        targetKind?: "none" | "floor" | "seat";
        seatId?: string | null;
      };
      statusLine?: string;
    };
  }).__VRATA_DEBUG__);
}

async function waitForHallInteractionReady(page: Page) {
  await expect.poll(async () => {
    const debug = await readInteractionDebug(page);
    return {
      roomStateConnected: debug?.roomStateConnected ?? false,
      sceneBundleState: debug?.sceneBundleState ?? null
    };
  }, {
    timeout: 20000,
    intervals: [1000, 2000, 3000]
  }).toEqual({
    roomStateConnected: true,
    sceneBundleState: "loaded"
  });
}

function isInactiveLipsyncSourceState(state: string | null): boolean {
  return state === "idle" || state === "muted" || state === "missing";
}

test("room shell loads and presence is registered", async ({ page, request }) => {
  await page.goto("/rooms/demo-room");
  await page.waitForTimeout(3000);

  await expect(page.locator("#room-name")).toContainText("meeting-room-basic - demo-room");
  await expect(page.locator("#status-line")).toContainText("Joined as", { timeout: 10000 });
  await expect(page.locator("#room-state-line")).toContainText(/Room-state:/);
  await expect(page.locator("#start-share")).toHaveAttribute("hidden", "");

  const debug = await page.evaluate(() => (window as Window & { __VRATA_DEBUG__?: unknown }).__VRATA_DEBUG__);
  expect(debug).toBeTruthy();
  const debugState = debug as { roomStateConnected?: boolean; roomStateUrl?: string; access?: { token?: string } };
  expect(debugState.roomStateUrl).toContain(e2eRoomStateHost);
  expect(debugState.access?.token).toBe("[redacted]");

  const presenceResponse = await request.get("/api/rooms/demo-room/presence");
  const presence = (await presenceResponse.json()) as { items: Array<{ participantId: string }> };
  expect(presence.items.length).toBeGreaterThan(0);

  await expect.poll(async () => {
    const diagnostics = await readDiagnostics<{ items: Array<{ note?: string }> }>(request, "demo-room");
    return diagnostics.items.some((item) => item.note === "runtime_booted");
  }, {
    timeout: 15000,
    intervals: [1000, 2000, 3000]
  }).toBeTruthy();
});

test("room shell exposes audio device selectors and level meters", async ({ page }) => {
  await page.goto("/rooms/demo-room");
  await openMeetingPanel(page, "audio");

  await expect(page.locator("#mic-select")).toBeVisible();
  await expect(page.locator("#speaker-select")).toBeVisible();
  await expect(page.locator("#audio-device-status")).toBeVisible();
  await expect(page.locator("#mic-level-fill").locator(".."))
    .toBeVisible();
  await expect(page.locator("#speaker-level-fill").locator(".."))
    .toBeVisible();
  await expect(page.locator("#mic-select option").first()).toContainText("System default microphone");
  await expect(page.locator("#speaker-select option").first()).toContainText("System default speaker");
  await expect(page.locator("#audio-device-status")).not.toHaveText("");
});

test("persistent notes panel autosaves markdown and reloads safely", async ({ page, request }) => {
  const roomResponse = await request.post("/api/rooms", {
    headers: { "x-vrata-admin-token": e2eAdminToken },
    data: {
      tenantId: "demo-tenant",
      templateId: "meeting-room-basic",
      name: `Notes E2E ${Date.now()}`
    }
  });
  expect(roomResponse.ok()).toBeTruthy();
  const room = (await roomResponse.json()) as { roomId: string; roomLink: string };
  const invite = await createRoomInvite(request, room.roomId, false, "member");

  await page.goto(e2eRoomLink(invite.inviteLink));
  await completeGuestOnboarding(page, "Notes Member", true);
  await openMeetingPanel(page, "notes");
  await expect(page.locator("#notes-panel")).toBeVisible();
  await page.selectOption("#notes-scope-select", "private");
  await expect(page.locator("#notes-status")).toContainText(/Notes ready|Notes saved/, { timeout: 10000 });

  const note = "# Sprint notes\n- persisted item\n<script>alert(1)</script>";
  await page.fill("#notes-editor", note);
  await expect(page.locator("#notes-status")).toContainText("Notes saved", { timeout: 10000 });
  await expect(page.locator("#notes-preview")).toContainText("Sprint notes");
  await expect(page.locator("#notes-preview")).toContainText("<script>alert(1)</script>");
  await expect(page.locator("#notes-preview script")).toHaveCount(0);

  const privateNotesEndpoint = `**/api/rooms/${room.roomId}/notes/private`;
  const failPrivateSaves = async (route: Route): Promise<void> => {
    if (route.request().method() !== "PUT") {
      await route.continue();
      return;
    }
    await route.fulfill({
      status: 503,
      contentType: "application/json",
      body: JSON.stringify({ error: "temporary_notes_failure" })
    });
  };
  const retriedNote = `${note}\n- retry after failed save`;
  await page.route(privateNotesEndpoint, failPrivateSaves);
  await page.fill("#notes-editor", retriedNote);
  await expect(page.locator("#notes-status")).toContainText("Notes save failed", { timeout: 10000 });
  await expect(page.locator("#notes-retry-save")).toBeVisible();
  await page.unroute(privateNotesEndpoint, failPrivateSaves);
  await page.click("#notes-retry-save");
  await expect(page.locator("#notes-status")).toContainText("Notes saved", { timeout: 10000 });

  const finalNote = `${retriedNote}\n- history final version`;
  await page.fill("#notes-editor", finalNote);
  await expect(page.locator("#notes-status")).toContainText("Notes saved", { timeout: 10000 });
  await expect.poll(async () => page.evaluate(() => (window as Window & { __VRATA_DEBUG__?: { notes?: { versionCount?: number } } }).__VRATA_DEBUG__?.notes?.versionCount ?? 0), {
    timeout: 10000
  }).toBeGreaterThanOrEqual(3);

  await page.locator("#notes-history-label").click();
  const oldestVersionId = await page.locator("#notes-version-select option").nth(2).getAttribute("value");
  expect(oldestVersionId).toBeTruthy();
  await page.selectOption("#notes-version-select", oldestVersionId!);
  const acceptedRestore = page.waitForEvent("dialog").then(async dialog => {
    const message = dialog.message();
    await dialog.accept();
    return message;
  });
  await page.click("#notes-restore-version");
  expect(await acceptedRestore).toContain("Audience: My private note");
  await expect(page.locator("#notes-status")).toContainText("Notes version restored", { timeout: 10000 });
  await expect(page.locator("#notes-editor")).toHaveValue(note, { timeout: 10000 });

  const markdownDownloadPromise = page.waitForEvent("download");
  await page.click("#notes-export-markdown");
  const markdownDownload = await markdownDownloadPromise;
  expect(markdownDownload.suggestedFilename()).toMatch(/private-notes\.md$/);

  const jsonDownloadPromise = page.waitForEvent("download");
  await page.click("#notes-export-room-json");
  const jsonDownload = await jsonDownloadPromise;
  expect(jsonDownload.suggestedFilename()).toMatch(/room-notes\.json$/);

  await page.reload();
  await completeGuestOnboarding(page, "Notes Member", true);
  await openMeetingPanel(page, "notes");
  await expect(page.locator("#notes-editor")).toHaveValue(note, { timeout: 10000 });
  await expect.poll(async () => page.evaluate(() => (window as Window & { __VRATA_DEBUG__?: { notes?: { contentLength?: number } } }).__VRATA_DEBUG__?.notes?.contentLength ?? 0), {
    timeout: 10000
  }).toBe(note.length);
  await expect.poll(async () => page.evaluate(() => (window as Window & { __VRATA_DEBUG__?: { notes?: { saveState?: string } } }).__VRATA_DEBUG__?.notes?.saveState ?? ""), {
    timeout: 10000
  }).toMatch(/ready|saved/);
});

test("room documents library uploads downloads selects and deletes PDF", async ({ page, request }) => {
  test.setTimeout(120000);
  const roomResponse = await request.post("/api/rooms", {
    headers: { "x-vrata-admin-token": e2eAdminToken },
    data: {
      tenantId: "demo-tenant",
      templateId: "meeting-room-basic",
      name: `Documents E2E ${Date.now()}`
    }
  });
  expect(roomResponse.ok()).toBeTruthy();
  const room = (await roomResponse.json()) as { roomId: string; roomLink: string };
  let backgroundDocumentListRequests = 0;
  page.on("request", (request) => {
    if (request.method() === "GET" && new URL(request.url()).pathname === `/api/rooms/${room.roomId}/documents`) {
      backgroundDocumentListRequests += 1;
    }
  });
  const hostInvite = await createRoomInvite(request, room.roomId, false, "host");
  const memberInvite = await createRoomInvite(request, room.roomId, false, "member");
  const guestInvite = await createRoomInvite(request, room.roomId, false, "guest");

  await page.goto(e2eRoomLink(hostInvite.inviteLink));
  await completeGuestOnboarding(page, "Documents Host", true);
  await openMeetingPanel(page, "present");
  await expect(page.locator("#documents-panel")).toBeVisible();
  await expect(page.locator("#document-upload-button")).toBeEnabled({ timeout: 10000 });
  await expect(page.locator("#document-status")).toContainText(/No room documents yet|Documents ready/, { timeout: 10000 });
  await page.waitForTimeout(2200);
  backgroundDocumentListRequests = 0;
  await page.waitForTimeout(2200);
  expect(backgroundDocumentListRequests).toBe(0);

  const pdf = await PDFDocument.create();
  pdf.setTitle("E2E presentation");
  const firstPage = pdf.addPage([640, 360]);
  firstPage.drawRectangle({ x: 0, y: 0, width: 640, height: 360, color: rgb(0.9, 0.08, 0.08) });
  const secondPage = pdf.addPage([640, 360]);
  secondPage.drawRectangle({ x: 0, y: 0, width: 640, height: 360, color: rgb(0.08, 0.18, 0.9) });
  const pdfBytes = Buffer.from(await pdf.save());
  await page.setInputFiles("#document-upload-input", {
    name: "meeting.pdf",
    mimeType: "application/pdf",
    buffer: pdfBytes
  });
  await expect.poll(async () => page.locator("#document-upload-input").evaluate((input: HTMLInputElement) => input.files?.[0]?.name ?? ""), {
    timeout: 5000
  }).toBe("meeting.pdf");
  await clickEnabledDomButton(page, "#document-upload-button");
  await expect(page.locator("#document-select")).toContainText("meeting.pdf", { timeout: 15000 });

  await clickEnabledDomButton(page, "#document-surface-button");
  await expect(page.locator("#presentation-controls")).toBeVisible({ timeout: 15000 });
  await expect(page.locator("#presentation-page-label")).toHaveText("Page 1 / 2", { timeout: 15000 });
  await expect(page.locator(".presentation-thumbnail")).toHaveCount(2);
  await expect.poll(async () => page.evaluate(async () => {
    const debug = (window as Window & { __VRATA_DEBUG__?: { pdfPresentation?: { renderState?: string; page?: number; errorDetail?: string | null } } }).__VRATA_DEBUG__;
    if (debug?.pdfPresentation?.renderState === "failed") {
      return `failed:${debug.pdfPresentation.page}:${debug.pdfPresentation.errorDetail}`;
    }
    return `${debug?.pdfPresentation?.renderState}:${debug?.pdfPresentation?.page}`;
  }), { timeout: 30000 }).toBe("ready:1");
  await clickEnabledDomButton(page, "#presentation-large");
  await expect(page.locator("#presentation-large")).toHaveAttribute("aria-pressed", "true", { timeout: 10000 });
  await expect.poll(async () => page.evaluate(() => (window as Window & { __VRATA_DEBUG__?: { pdfPresentation?: { displayMode?: string } } }).__VRATA_DEBUG__?.pdfPresentation?.displayMode ?? ""), {
    timeout: 10000
  }).toBe("large");
  await expect.poll(async () => page.evaluate(() => {
    const debug = (window as Window & { __VRATA_DEBUG__?: { documents?: { selectedSurfaceId?: string | null } } }).__VRATA_DEBUG__;
    return debug?.documents?.selectedSurfaceId ?? null;
  }), { timeout: 10000 }).toBe("debug-main");

  const memberPage = await page.context().newPage();
  try {
    await memberPage.goto(e2eRoomLink(memberInvite.inviteLink));
    await completeGuestOnboarding(memberPage, "Documents Member", true);
    await openMeetingPanel(memberPage, "present");
    await expect(memberPage.locator("#documents-panel")).toBeVisible();
    await expect(memberPage.locator("#document-select")).toContainText("meeting.pdf", { timeout: 10000 });
    await expect(memberPage.locator("#presentation-next")).toBeDisabled({ timeout: 10000 });
    await memberPage.evaluate(() => {
      const state = window as Window & {
        __VRATA_DOCUMENT_DOWNLOADS__?: Array<{ filename: string; href: string }>;
        __VRATA_DOCUMENT_DOWNLOAD_CLICK_PATCHED__?: boolean;
      };
      state.__VRATA_DOCUMENT_DOWNLOADS__ = [];
      if (state.__VRATA_DOCUMENT_DOWNLOAD_CLICK_PATCHED__) return;
      state.__VRATA_DOCUMENT_DOWNLOAD_CLICK_PATCHED__ = true;
      const originalClick = HTMLAnchorElement.prototype.click;
      HTMLAnchorElement.prototype.click = function patchedDocumentDownloadClick(this: HTMLAnchorElement): void {
        if (this.download) {
          state.__VRATA_DOCUMENT_DOWNLOADS__?.push({ filename: this.download, href: this.href });
          return;
        }
        originalClick.call(this);
      };
    });
    await clickEnabledDomButton(memberPage, "#document-download-button");
    await expect.poll(async () => memberPage.evaluate(() => (window as Window & { __VRATA_DOCUMENT_DOWNLOADS__?: Array<{ filename: string; href: string }> }).__VRATA_DOCUMENT_DOWNLOADS__?.length ?? 0), {
      timeout: 10000
    }).toBe(1);
    const downloads = await memberPage.evaluate(() => (window as Window & { __VRATA_DOCUMENT_DOWNLOADS__?: Array<{ filename: string; href: string }> }).__VRATA_DOCUMENT_DOWNLOADS__ ?? []);
    expect(downloads[0]?.filename).toBe("meeting.pdf");
    expect(downloads[0]?.href).toContain("blob:");

    const memberParticipantId = await memberPage.evaluate(() => (window as Window & { __VRATA_DEBUG__?: { participantId?: string } }).__VRATA_DEBUG__?.participantId ?? "");
    expect(memberParticipantId).not.toBe("");
    await openMeetingPanel(page, "people");
    await confirmPersonAction(page, memberParticipantId, "grant-presenter");
    await expect(memberPage.locator("#presentation-next")).toBeEnabled({ timeout: 10000 });
    await clickEnabledDomButton(memberPage, "#presentation-next");
    await expect(memberPage.locator("#presentation-page-label")).toHaveText("Page 2 / 2", { timeout: 10000 });
    await expect(page.locator("#presentation-page-label")).toHaveText("Page 2 / 2", { timeout: 10000 });
    await expect.poll(async () => page.evaluate(() => {
      const debug = (window as Window & { __VRATA_DEBUG__?: { pdfPresentation?: { renderState?: string; page?: number } } }).__VRATA_DEBUG__;
      return `${debug?.pdfPresentation?.renderState}:${debug?.pdfPresentation?.page}`;
    }), { timeout: 30000 }).toBe("ready:2");
    await expect(memberPage.locator("#presentation-prev")).toBeEnabled();
    await confirmPersonAction(page, memberParticipantId, "revoke-presenter");
    await expect(memberPage.locator("#presentation-prev")).toBeDisabled({ timeout: 10000 });
  } finally {
    await memberPage.close();
  }

  const guestPage = await page.context().newPage();
  try {
    await guestPage.goto(e2eRoomLink(guestInvite.inviteLink));
    await completeGuestOnboarding(guestPage, "Documents Guest", true);
    await expect(guestPage.locator("#documents-panel")).toHaveAttribute("hidden", "");
    await expect.poll(async () => guestPage.evaluate(() => {
      const debug = (window as Window & { __VRATA_DEBUG__?: { pdfPresentation?: { renderState?: string; page?: number; pageCount?: number; displayMode?: string } } }).__VRATA_DEBUG__;
      return `${debug?.pdfPresentation?.renderState}:${debug?.pdfPresentation?.page}:${debug?.pdfPresentation?.pageCount}:${debug?.pdfPresentation?.displayMode}`;
    }), { timeout: 30000 }).toBe("ready:2:2:large");
  } finally {
    await guestPage.close();
  }

  await openMeetingPanel(page, "present");
  await clickEnabledDomButton(page, "#document-delete-button");
  await expect(page.locator("#document-select")).toContainText("No documents");
  await expect(page.locator("#presentation-controls")).toBeHidden({ timeout: 10000 });
  await expect.poll(async () => page.evaluate(() => {
    const debug = (window as Window & { __VRATA_DEBUG__?: { pdfPresentation?: { documentId?: string | null } } }).__VRATA_DEBUG__;
    return debug?.pdfPresentation?.documentId ?? null;
  }), { timeout: 10000 }).toBeNull();
  await openMeetingPanel(page, "board");
  await clickEnabledDomButton(page, "#start-whiteboard");
  await expect.poll(async () => page.evaluate(() => {
    const debug = (window as Window & { __VRATA_DEBUG__?: { mediaObjects?: { surfaces?: Array<{ surfaceId?: string; activeObjectType?: string | null }> }; whiteboard?: { active?: boolean } } }).__VRATA_DEBUG__;
    const surface = debug?.mediaObjects?.surfaces?.find((item) => item.surfaceId === "debug-main");
    return `${surface?.activeObjectType}:${debug?.whiteboard?.active}`;
  }), { timeout: 10000 }).toBe("whiteboard:true");
});

test("image and video documents render and synchronize playback", async ({ page, request }) => {
  test.setTimeout(120000);
  const roomResponse = await request.post("/api/rooms", {
    headers: { "x-vrata-admin-token": e2eAdminToken },
    data: { tenantId: "demo-tenant", templateId: "meeting-room-basic", name: `Document media E2E ${Date.now()}` }
  });
  expect(roomResponse.ok()).toBeTruthy();
  const room = (await roomResponse.json()) as { roomId: string };
  const hostInvite = await createRoomInvite(request, room.roomId, false, "host");
  const memberInvite = await createRoomInvite(request, room.roomId, false, "member");

  await page.goto(e2eRoomLink(hostInvite.inviteLink));
  await completeGuestOnboarding(page, "Media Host", true);
  await openMeetingPanel(page, "present");
  await expect(page.locator("#document-upload-button")).toBeEnabled({ timeout: 10000 });

  const pngBase64 = await page.evaluate(() => {
    const canvas = document.createElement("canvas");
    canvas.width = 64;
    canvas.height = 32;
    const context = canvas.getContext("2d")!;
    context.fillStyle = "#16a34a";
    context.fillRect(0, 0, canvas.width, canvas.height);
    return canvas.toDataURL("image/png").split(",")[1]!;
  });
  const pngBytes = Buffer.from(pngBase64, "base64");
  await page.setInputFiles("#document-upload-input", { name: "pixel.png", mimeType: "image/png", buffer: pngBytes });
  await clickEnabledDomButton(page, "#document-upload-button");
  await expect(page.locator("#document-select")).toContainText("pixel.png", { timeout: 15000 });
  await clickEnabledDomButton(page, "#document-surface-button");
  await expect(page.locator("#document-media-controls")).toBeVisible({ timeout: 15000 });
  await expect(page.locator("#document-media-title")).toContainText("Image: pixel.png");
  await expect.poll(async () => page.evaluate(() => {
    const media = (window as Window & { __VRATA_DEBUG__?: { documentMedia?: { kind?: string | null; renderState?: string; errorCode?: string | null } } }).__VRATA_DEBUG__?.documentMedia;
    return `${media?.kind}:${media?.renderState}:${media?.errorCode}`;
  }), { timeout: 15000 }).toBe("image:ready:null");
  await clickEnabledDomButton(page, "#document-media-fit");
  await expect(page.locator("#document-media-fit")).toHaveText("Contain", { timeout: 10000 });
  await clickEnabledDomButton(page, "#document-media-stop");
  await expect(page.locator("#document-media-controls")).toBeHidden({ timeout: 10000 });

  const webmBase64 = await page.evaluate(async () => {
    const canvas = document.createElement("canvas");
    canvas.width = 64;
    canvas.height = 64;
    const context = canvas.getContext("2d")!;
    const stream = canvas.captureStream(15);
    const mimeType = MediaRecorder.isTypeSupported("video/webm;codecs=vp8") ? "video/webm;codecs=vp8" : "video/webm";
    const recorder = new MediaRecorder(stream, { mimeType });
    const chunks: BlobPart[] = [];
    recorder.ondataavailable = (event) => { if (event.data.size > 0) chunks.push(event.data); };
    const stopped = new Promise<void>((resolve) => { recorder.onstop = () => resolve(); });
    recorder.start(100);
    for (let frame = 0; frame < 18; frame += 1) {
      context.fillStyle = frame % 2 === 0 ? "#ef4444" : "#2563eb";
      context.fillRect(0, 0, 64, 64);
      await new Promise((resolve) => window.setTimeout(resolve, 60));
    }
    recorder.stop();
    await stopped;
    stream.getTracks().forEach((track) => track.stop());
    const bytes = new Uint8Array(await new Blob(chunks, { type: "video/webm" }).arrayBuffer());
    let binary = "";
    for (let offset = 0; offset < bytes.length; offset += 0x8000) binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000));
    return btoa(binary);
  });
  await page.setInputFiles("#document-upload-input", { name: "clip.webm", mimeType: "video/webm", buffer: Buffer.from(webmBase64, "base64") });
  await clickEnabledDomButton(page, "#document-upload-button");
  await expect(page.locator("#document-select")).toContainText("clip.webm", { timeout: 20000 });
  await clickEnabledDomButton(page, "#document-surface-button");
  await expect(page.locator("#document-media-title")).toContainText("Video: clip.webm", { timeout: 15000 });
  await clickEnabledDomButton(page, "#document-media-play");
  await expect(page.locator("#document-media-play")).toHaveText("Pause", { timeout: 10000 });
  await expect.poll(async () => page.evaluate(() => (window as Window & { __VRATA_DEBUG__?: { documentMedia?: { actualPositionMs?: number } } }).__VRATA_DEBUG__?.documentMedia?.actualPositionMs ?? 0), {
    timeout: 15000
  }).toBeGreaterThan(150);
  const seek = page.locator("#document-media-seek");
  await expect(seek).toBeEnabled();
  await expect.poll(async () => Number(await seek.inputValue())).toBeGreaterThan(0);
  await seek.scrollIntoViewIfNeeded();
  const bounds = (await seek.boundingBox())!;
  const y = bounds.y + bounds.height / 2;
  await page.mouse.move(bounds.x + bounds.width / 2, y);
  await page.mouse.down();
  await page.mouse.move(bounds.x + 1, y);

  // The playback clock is rendered even while the pointer is held down.
  // Observe the next render so the assertion cannot pass before a UI update.
  await page.locator("#document-media-time").evaluate((time) => new Promise<void>((resolve) => {
    const observer = new MutationObserver(() => {
      observer.disconnect();
      resolve();
    });
    observer.observe(time, { childList: true });
  }));
  expect(await seek.inputValue()).toBe("0");
  await page.mouse.up();
  await expect.poll(() => page.evaluate(() => {
    const debug = (window as Window & { __VRATA_DEBUG__?: {
      mediaObjects?: { objects: Array<{ type: string; state: { lastInputEventId?: string; positionMs?: number } }> };
    } }).__VRATA_DEBUG__;
    return debug?.mediaObjects?.objects.find((object) => object.type === "video-player")?.state;
  })).toMatchObject({ lastInputEventId: expect.stringContaining(":document-media:seek:"), positionMs: 0 });
  await page.check("#document-media-loop");
  await expect(page.locator("#document-media-loop")).toBeChecked({ timeout: 10000 });

  const memberPage = await page.context().newPage();
  try {
    await memberPage.goto(e2eRoomLink(memberInvite.inviteLink));
    await completeGuestOnboarding(memberPage, "Media Member", true);
    await expect.poll(async () => memberPage.evaluate(() => {
      const media = (window as Window & { __VRATA_DEBUG__?: { documentMedia?: { kind?: string | null; playbackState?: string; actualPositionMs?: number; errorCode?: string | null } } }).__VRATA_DEBUG__?.documentMedia;
      return { kind: media?.kind ?? null, playbackState: media?.playbackState ?? null, ready: (media?.actualPositionMs ?? 0) > 0, errorCode: media?.errorCode ?? null };
    }), { timeout: 20000 }).toEqual({ kind: "video", playbackState: "playing", ready: true, errorCode: null });
    await expect(memberPage.locator("#document-media-play")).toBeDisabled();
    await expect(memberPage.locator("#document-media-seek")).toBeDisabled();
    await clickEnabledDomButton(page, "#document-media-play");
    await expect.poll(async () => memberPage.evaluate(() => (window as Window & { __VRATA_DEBUG__?: { documentMedia?: { playbackState?: string } } }).__VRATA_DEBUG__?.documentMedia?.playbackState ?? ""), {
      timeout: 10000
    }).toBe("paused");
  } finally {
    await memberPage.close();
  }

  await clickEnabledDomButton(page, "#document-delete-button");
  await expect(page.locator("#document-media-controls")).toBeHidden({ timeout: 10000 });
  await expect.poll(async () => page.evaluate(() => (window as Window & { __VRATA_DEBUG__?: { documentMedia?: { documentId?: string | null } } }).__VRATA_DEBUG__?.documentMedia?.documentId ?? null), {
    timeout: 10000
  }).toBeNull();
});

test("personal room mode opens owner room, restores pose, and allows invite guest", async ({ page, request, browser }) => {
  test.setTimeout(90_000);
  const ownerId = `owner-e2e-${Date.now()}`;
  await page.addInitScript((id) => {
    localStorage.setItem("vrata.personalOwnerId", id);
    sessionStorage.setItem("vrata.participantId", id);
    localStorage.setItem("vrata.displayName", "Personal Owner");
  }, ownerId);

  await page.goto("/rooms/demo-room");
  await openMeetingPanel(page, "room");
  await expect(page.locator("#open-personal-room")).toBeVisible({ timeout: 10000 });
  let started = false;
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  await page.route("**/api/personal-room", async route => { started = true; await wait; await route.continue(); }, { times: 1 });
  try {
    await page.click("#open-personal-room");
    await expect.poll(() => started).toBe(true);
    await page.locator("#leave-space").click();
    await expect(page.locator("#space-left")).toBeHidden();
    await expect(page.locator("#meeting-departure")).toBeHidden();
    expect(new URL(page.url()).pathname).toBe("/rooms/demo-room");
  } finally { release(); }
  await page.waitForURL(/\/rooms\/personal-[a-f0-9]{16}$/,{ timeout: 15000 });
  await expect(page.locator("#status-line")).toContainText("Joined as", { timeout: 10000 });

  const roomId = new URL(page.url()).pathname.split("/").filter(Boolean)[1];
  expect(roomId).toMatch(/^personal-[a-f0-9]{16}$/);
  await expect.poll(async () => page.evaluate(() => {
    const debug = (window as Window & { __VRATA_DEBUG__?: { personalRoom?: { roomType?: string; isOwner?: boolean } } }).__VRATA_DEBUG__;
    return debug?.personalRoom ?? null;
  }), { timeout: 10000 }).toMatchObject({ roomType: "personal", isOwner: true });

  const denied = await request.post("/api/tokens/state", {
    data: { roomId, participantId: `other-${ownerId}`, displayName: "Other" }
  });
  expect(denied.status()).toBe(403);
  expect(((await denied.json()) as { reason?: string }).reason).toBe("invite_required");

  const ownerTokenResponse = await request.post("/api/tokens/state", {
    data: { roomId, participantId: ownerId, displayName: "Personal Owner" }
  });
  expect(ownerTokenResponse.ok()).toBeTruthy();
  const ownerToken = ((await ownerTokenResponse.json()) as { token: string }).token;

  const initialPose = await page.evaluate(() => {
    const root = (window as Window & { __VRATA_DEBUG__?: { localPose?: { root?: { x?: number; z?: number; yaw?: number } } } }).__VRATA_DEBUG__?.localPose?.root;
    return {
      x: root?.x ?? 0,
      z: root?.z ?? 0,
      yaw: root?.yaw ?? 0
    };
  });
  await page.keyboard.down("KeyW");
  await page.waitForTimeout(800);
  await page.keyboard.up("KeyW");
  await expect.poll(async () => page.evaluate((start) => {
    const root = (window as Window & { __VRATA_DEBUG__?: { localPose?: { root?: { x?: number; z?: number } } } }).__VRATA_DEBUG__?.localPose?.root;
    return Math.hypot((root?.x ?? start.x) - start.x, (root?.z ?? start.z) - start.z) > 0.2;
  }, initialPose), { timeout: 10000 }).toBe(true);
  const savedPose = await page.evaluate(() => {
    const root = (window as Window & { __VRATA_DEBUG__?: { localPose?: { root?: { x?: number; z?: number; yaw?: number } } } }).__VRATA_DEBUG__?.localPose?.root;
    return {
      x: Math.round((root?.x ?? 0) * 100) / 100,
      z: Math.round((root?.z ?? 0) * 100) / 100,
      yaw: Math.round((root?.yaw ?? 0) * 10) / 10
    };
  });

  // The periodic save can acknowledge a position sampled while W was held.
  await expect.poll(async () => {
    const response = await request.get(`/api/rooms/${roomId}/personal-state`, {
      headers: { authorization: `Bearer ${ownerToken}` },
    });
    if (!response.ok()) return null;
    const { state } = await response.json() as { state: RuntimePersonalState };
    const pose = state.lastPose;
    return pose ? {
      x: Math.round(pose.position.x * 100) / 100,
      z: Math.round(pose.position.z * 100) / 100,
      yaw: Math.round(pose.yaw * 10) / 10,
    } : null;
  }, { timeout: 10000 }).toEqual(savedPose);

  await page.reload();
  await expect(page.locator("#status-line")).toContainText("Joined as", { timeout: 10000 });
  await expect.poll(async () => page.evaluate(() => {
    const debug = (window as Window & { __VRATA_DEBUG__?: { personalRoom?: { lastPoseRestored?: boolean }; localPose?: { root?: { x?: number; z?: number; yaw?: number } } } }).__VRATA_DEBUG__;
    return {
      restored: debug?.personalRoom?.lastPoseRestored ?? false,
      x: Math.round((debug?.localPose?.root?.x ?? 0) * 100) / 100,
      z: Math.round((debug?.localPose?.root?.z ?? 0) * 100) / 100,
      yaw: Math.round((debug?.localPose?.root?.yaw ?? 0) * 10) / 10
    };
  }), { timeout: 10000 }).toEqual({ restored: true, ...savedPose });

  const inviteResponse = await request.post(`/api/rooms/${roomId}/invites`, {
    headers: { "authorization": `Bearer ${ownerToken}` },
    data: { expiresInSeconds: 300, role: "guest" }
  });
  expect(inviteResponse.ok()).toBeTruthy();
  const invite = (await inviteResponse.json()) as { inviteLink: string };

  const guestContext = await browser.newContext();
  try {
    const guestId = `guest-${ownerId}`;
    await guestContext.addInitScript((id) => {
      sessionStorage.setItem("vrata.participantId", id);
      localStorage.setItem("vrata.displayName", "Personal Guest");
    }, guestId);
    const guestPage = await guestContext.newPage();
    await guestPage.goto(e2eRoomLink(invite.inviteLink));
    await completeGuestOnboarding(guestPage, "Personal Guest");
    await expect(guestPage.locator("#status-line")).toContainText("Joined as", { timeout: 10000 });
    await expect.poll(async () => guestPage.evaluate(() => {
      const debug = (window as Window & { __VRATA_DEBUG__?: { access?: { role?: string }; personalRoom?: { isOwner?: boolean } } }).__VRATA_DEBUG__;
      return { role: debug?.access?.role ?? null, isOwner: debug?.personalRoom?.isOwner ?? true };
    }), { timeout: 10000 }).toEqual({ role: "guest", isOwner: false });
  } finally {
    await guestContext.close();
  }
});

test("private room opens only through a valid invite link", async ({ page, request }) => {
  const room = await createPrivateRoom(request, `Private E2E ${Date.now()}`);

  await page.goto(e2eRoomLink(room.roomLink));
  await expect(page.locator("#status-line")).toContainText("Access denied: private invite required");

  const invite = await createRoomInvite(request, room.roomId);
  await page.goto(e2eRoomLink(invite.inviteLink));
  await expect(page.locator("#guest-onboarding")).toBeVisible();
  await expect(page.locator("#guest-controls-hint")).toContainText("WASD");
  await completeGuestOnboarding(page, "Private Guest");
  await expect(page.locator("#status-line")).toContainText("Joined as Private Guest", { timeout: 10000 });
  await expect(page.locator("#guest-access-line")).toContainText("Guest access: members only");
});

test("guest onboarding supports public join, muted preference, and device hints", async ({ page }) => {
  await page.goto("/rooms/demo-room?onboard=1");

  await expect(page.locator("#guest-onboarding")).toBeVisible();
  await expect(page.locator("#guest-controls-hint")).toContainText("WASD");
  await expect(page.locator("#guest-join-muted")).toBeChecked();
  await completeGuestOnboarding(page, "Onboarded Guest");
  await expect(page.locator("#status-line")).toContainText("Joined as Onboarded Guest", { timeout: 10000 });
  await expect(page.locator("#join-muted")).toBeChecked();
  await expect.poll(async () => page.evaluate(() => {
    const debug = (window as Window & { __VRATA_DEBUG__?: { media?: { audioJoined?: boolean; publishedAudio?: boolean }; guestOnboarding?: { completed?: boolean; joinMuted?: boolean } } }).__VRATA_DEBUG__;
    return {
      completed: debug?.guestOnboarding?.completed ?? false,
      joinMuted: debug?.guestOnboarding?.joinMuted ?? false,
      audioJoined: debug?.media?.audioJoined ?? true,
      publishedAudio: debug?.media?.publishedAudio ?? true
    };
  }), {
    timeout: 10000,
    intervals: [500, 1000, 2000]
  }).toEqual({ completed: true, joinMuted: true, audioJoined: false, publishedAudio: false });
});

test("guest onboarding lets guest enter without audio after microphone denial", async ({ page }) => {
  await page.addInitScript(() => {
    const mediaDevices = navigator.mediaDevices;
    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      value: {
        enumerateDevices: mediaDevices?.enumerateDevices?.bind(mediaDevices) ?? (async () => []),
        getDisplayMedia: mediaDevices?.getDisplayMedia?.bind(mediaDevices),
        getUserMedia: async () => {
          throw new DOMException("Microphone blocked by test", "NotAllowedError");
        }
      }
    });
  });

  await page.goto("/rooms/demo-room?onboard=1");
  await page.fill("#guest-name-input", "No Audio Guest");
  await page.click("#guest-check-microphone");
  await expect(page.locator("#guest-onboarding-status")).toContainText("The browser blocked the microphone");
  await page.click("#guest-enter-without-audio");
  await expect(page.locator("#status-line")).toContainText("Joined as No Audio Guest", { timeout: 10000 });
  await expect.poll(async () => page.evaluate(() => {
    const debug = (window as Window & { __VRATA_DEBUG__?: { media?: { audioJoined?: boolean; publishedAudio?: boolean }; guestOnboarding?: { audioMode?: string } } }).__VRATA_DEBUG__;
    return {
      audioMode: debug?.guestOnboarding?.audioMode ?? null,
      audioJoined: debug?.media?.audioJoined ?? true,
      publishedAudio: debug?.media?.publishedAudio ?? true
    };
  }), {
    timeout: 10000,
    intervals: [500, 1000, 2000]
  }).toEqual({ audioMode: "without_audio", audioJoined: false, publishedAudio: false });
});

test("guest onboarding makes a muted audio join explicit and shows how to speak", async ({ page }) => {
  await page.goto("/rooms/demo-room?onboard=1");
  await expect(page.locator("#guest-join-muted")).toBeChecked();
  await page.locator("#guest-name-input").fill("Muted Audio Guest");
  await page.locator("#guest-enter-without-audio").click();
  await expect(page.locator("#status-line")).toContainText("Joined as Muted Audio Guest");

  await expect(page.locator("#join-muted")).toBeChecked();
  await expect(page.locator("#join-audio")).toHaveText("Connect audio muted");
  await expect(page.locator("#join-audio")).toHaveAttribute("title", /turn it on to speak/);
  await expect.poll(() => page.evaluate(() => {
    const media = (window as any).__VRATA_DEBUG__?.media;
    return { joined: media?.audioJoined ?? false, published: media?.publishedAudio ?? false };
  })).toEqual({ joined: false, published: false });

  await openMeetingPanel(page, "audio");
  await page.locator("#join-muted").uncheck();
  await expect(page.locator("#join-audio")).toHaveText("Connect audio");
  await expect(page.locator("#join-audio")).toHaveAttribute("title", "Connect and publish your microphone");
});

test("guest onboarding shows unsupported media warning without blocking entry", async ({ page }) => {
  await page.addInitScript(() => {
    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      value: {
        enumerateDevices: async () => []
      }
    });
  });

  await page.goto("/rooms/demo-room?onboard=1");
  await expect(page.locator("#guest-compatibility-warning")).toContainText("Microphone unsupported");
  await completeGuestOnboarding(page, "Unsupported Media Guest", true);
  await expect(page.locator("#status-line")).toContainText("Joined as Unsupported Media Guest", { timeout: 10000 });
});

test("guest onboarding shows clear expired invite message", async ({ page, request }) => {
  const room = await createPrivateRoom(request, `Expired Invite E2E ${Date.now()}`);
  const invite = await createExpiredRoomInvite(request, room.roomId);

  await page.goto(e2eRoomLink(invite.inviteLink));
  await completeGuestOnboarding(page, "Expired Guest");
  await expect(page.locator("#status-line")).toContainText("Access denied: invite link expired", { timeout: 10000 });
  await expect(page.locator("#guest-access-line")).toContainText("Access denied: invite link expired");
});

test("guest onboarding controls hint matches mobile and XR modes", async ({ browser }) => {
  const mobileContext = await browser.newContext({
    hasTouch: true,
    isMobile: true,
    viewport: { width: 390, height: 844 },
    userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 16_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/16.0 Mobile/15E148 Safari/604.1"
  });
  const xrContext = await browser.newContext();
  try {
    const mobilePage = await mobileContext.newPage();
    await mobilePage.goto("/rooms/demo-room?onboard=1");
    await expect(mobilePage.locator("#guest-controls-hint")).toContainText("left drag");

    const xrPage = await xrContext.newPage();
    await xrPage.goto("/rooms/demo-room?debug=1&xrmock=1&onboard=1");
    await expect(xrPage.locator("#guest-controls-hint")).toContainText("left stick");
  } finally {
    await xrContext.close();
    await mobileContext.close();
  }
});

test("host controls lock room and remove guest", async ({ page, browser, request }) => {
  test.setTimeout(120000);
  const room = await createPrivateRoom(request, `Host Controls E2E ${Date.now()}`);
  const hostInvite = await createRoomInvite(request, room.roomId, false, "host");
  const guestInvite = await createRoomInvite(request, room.roomId, false, "guest");

  await page.goto(`${e2eRoomLink(hostInvite.inviteLink)}&name=Host`);
  await expect(page.locator("#status-line")).toContainText("Joined as", { timeout: 30000 });
  await openMeetingPanel(page, "room");
  await expect(page.locator("#host-controls")).toBeVisible({ timeout: 30000 });
  await expect(page.locator("#lock-room")).toBeEnabled();

  const guestContext = await browser.newContext();
  const lockedContext = await browser.newContext();
  try {
    const guestPage = await guestContext.newPage();
    await guestPage.goto(`${e2eRoomLink(guestInvite.inviteLink)}&name=Guest`);
    await expect(guestPage.locator("#status-line")).toContainText("Joined as", { timeout: 30000 });
    const guestParticipantId = await guestPage.evaluate(() => (window as Window & { __VRATA_DEBUG__?: { participantId?: string } }).__VRATA_DEBUG__?.participantId ?? "");
    expect(guestParticipantId).not.toBe("");

    await guestPage.route("**/notes/private", route => route.request().method() === "PUT"
      ? route.fulfill({ status: 503 }) : route.continue());
    await openMeetingPanel(guestPage, "notes");
    const guestEditor = guestPage.locator("#notes-editor");
    await guestEditor.fill("Private copy before removal");
    await expect(guestPage.locator("#notes-status")).toContainText("Notes save failed");
    await openMeetingPanel(page, "people");
    await confirmPersonAction(page, guestParticipantId, "remove-participant", 30_000);
    await expect(guestPage.locator("#status-line")).toContainText("Access denied: removed by host", { timeout: 30000 });
    await expect(guestEditor).toHaveValue("");
    const guestDraft = guestPage.locator("#room-access-ended #session-upgrade-draft-private");
    await expect(guestDraft).toBeVisible();
    await expect(guestDraft).toHaveValue("Private copy before removal");

    await openMeetingPanel(page, "room");
    await page.locator("#lock-room").click();
    await expect(page.locator("#host-controls-status")).toContainText("Room locked");
    const lockedInvite = await createRoomInvite(request, room.roomId, false, "guest");
    const lockedPage = await lockedContext.newPage();
    await lockedPage.goto(`${e2eRoomLink(lockedInvite.inviteLink)}&name=LockedGuest`);
    await expect(lockedPage.locator("#status-line")).toContainText("Access denied: room is locked", { timeout: 30000 });

    await page.locator("#unlock-room").click();
    await expect(page.locator("#host-controls-status")).toContainText(/Room (unlocked|open)/);
    const unlockedInvite = await createRoomInvite(request, room.roomId, false, "guest");
    await lockedPage.goto(`${e2eRoomLink(unlockedInvite.inviteLink)}&name=UnlockedGuest`);
    await expect(lockedPage.locator("#status-line")).toContainText("Joined as", { timeout: 30000 });
    await page.locator("#end-session").click();
    await expect(page.locator("#host-action-question")).toContainText("Everyone in this room will be disconnected");
    await expect(page.locator("#host-action-cancel")).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(page.locator("#end-session")).toBeFocused();
    await expect(lockedPage.locator("#status-line")).toContainText("Joined as");
    await page.locator("#end-session").click();
    await page.locator("#host-action-confirm").click();
    await expect(lockedPage.locator("#status-line")).toContainText(/meeting has ended|session ended/i, { timeout: 30_000 });
    await expect(lockedPage.locator("#room-access-ended-title")).toBeVisible();
  } finally {
    await lockedContext.close();
    await guestContext.close();
  }
});

test("host controls grant and revoke presenter role", async ({ page, browser, request }) => {
  test.setTimeout(120000);
  const room = await createPrivateRoom(request, `Presenter Controls E2E ${Date.now()}`);
  const hostInvite = await createRoomInvite(request, room.roomId, false, "host");
  const memberInvite = await createRoomInvite(request, room.roomId, false, "member");

  await page.goto(`${e2eRoomLink(hostInvite.inviteLink)}&name=Host&sharemock=1&debug=1`);
  await expect(page.locator("#status-line")).toContainText("Joined as", { timeout: 30000 });
  await openMeetingPanel(page, "people");
  await expect(page.locator("#presenter-line")).toContainText("Presenter: none");

  const memberContext = await browser.newContext();
  try {
    const memberPage = await memberContext.newPage();
    await memberPage.goto(`${e2eRoomLink(memberInvite.inviteLink)}&name=Member&sharemock=1&debug=1`);
    await expect(memberPage.locator("#status-line")).toContainText("Joined as", { timeout: 30000 });
    await expect(memberPage.locator("#host-controls")).toHaveAttribute("hidden", "");
    await expect(memberPage.locator("#start-share")).toHaveAttribute("hidden", "");
    const memberParticipantId = await memberPage.evaluate(() => (window as Window & { __VRATA_DEBUG__?: { participantId?: string } }).__VRATA_DEBUG__?.participantId ?? "");
    expect(memberParticipantId).not.toBe("");

    await expect(personAction(page, memberParticipantId, "grant-presenter")).toBeEnabled({ timeout: 30_000 });
    await confirmPersonAction(page, memberParticipantId, "grant-presenter");
    await expect(page.locator("#presenter-line")).toContainText("Member", { timeout: 30000 });
    await expect(memberPage.locator("#presenter-line")).toContainText("Member", { timeout: 30000 });
    await expect.poll(async () => memberPage.evaluate(() => (window as Window & { __VRATA_DEBUG__?: { access?: { role?: string; canManageRoomSession?: boolean; canStartScreenShare?: boolean } } }).__VRATA_DEBUG__?.access), {
      timeout: 30000,
      intervals: [500, 1000]
    }).toMatchObject({ role: "presenter", canManageRoomSession: false, canStartScreenShare: true });
    await expect(memberPage.locator("#host-controls")).toHaveAttribute("hidden", "");
    await openMeetingPanel(memberPage, "present");
    await expect(memberPage.locator("#start-share")).toBeVisible({ timeout: 30000 });
    await expect(memberPage.locator("#start-share")).toBeEnabled();

    await expect(personAction(page, memberParticipantId, "revoke-presenter")).toBeEnabled();
    await confirmPersonAction(page, memberParticipantId, "revoke-presenter");
    await expect(memberPage.locator("#presenter-line")).toContainText("Presenter: none", { timeout: 30000 });
    await expect.poll(async () => memberPage.evaluate(() => (window as Window & { __VRATA_DEBUG__?: { access?: { role?: string; canStartScreenShare?: boolean } } }).__VRATA_DEBUG__?.access), {
      timeout: 30000,
      intervals: [500, 1000]
    }).toMatchObject({ role: "member", canStartScreenShare: false });
    await expect(memberPage.locator("#start-share")).toBeHidden({ timeout: 30000 });
  } finally {
    await memberContext.close();
  }
});

test("an open participant confirmation expires on departure and on host-rights loss", async ({ page, browser, request }) => {
  test.setTimeout(120_000);
  const room = await createPrivateRoom(request, `Stale participant confirmation ${Date.now()}`);
  const hostInvite = await createRoomInvite(request, room.roomId, false, "host");
  const memberInvite = await createRoomInvite(request, room.roomId, false, "member");
  const context = await browser.newContext();
  const member = await context.newPage();
  const memberLink = `${e2eRoomLink(memberInvite.inviteLink)}&name=Participant`;
  const dialog = page.locator("#host-action-dialog");
  const focused = page.locator("#meeting-panel-heading");
  let removalRequests = 0;
  page.on("request", item => {
    if (item.method() === "POST" && new URL(item.url()).pathname.endsWith("/remove")) removalRequests++;
  });
  try {
    await page.goto(`${e2eRoomLink(hostInvite.inviteLink)}&name=Host`);
    await member.goto(memberLink);
    const originalHostId = await page.evaluate(() => (window as any).__VRATA_DEBUG__?.participantId as string);
    const memberId = await member.evaluate(() => (window as any).__VRATA_DEBUG__?.participantId as string);
    await openMeetingPanel(page, "people");
    const remove = personAction(page, memberId, "remove-participant");
    await openPersonCard(page, memberId, 30_000);
    await remove.click({ timeout: 30_000 });
    await expect(page.locator("#host-action-cancel")).toBeFocused();
    await member.locator("#leave-space").click();
    await expect(dialog).toBeHidden({ timeout: 20_000 });
    await expect(focused).toBeFocused();
    await member.goto(memberLink);
    await expect(remove).toBeEnabled({ timeout: 30_000 });
    expect(await member.evaluate(() => (window as any).__VRATA_DEBUG__?.participantId)).toBe(memberId);
    await page.locator("#host-action-confirm").evaluate((button: HTMLButtonElement) => button.click());
    expect(removalRequests).toBe(0);
    await openPersonCard(page, memberId);
    await remove.click();
    const transferred = await request.post(`/api/rooms/${room.roomId}/host/transfer`, {
      headers: { "x-vrata-admin-token": "test-admin-token" }, data: { participantId: memberId }
    });
    expect(transferred.status()).toBe(200);
    await expect(dialog).toBeHidden();
    await expect(focused).toBeFocused();
    await expect(remove).toHaveCount(0);
    await page.locator("#host-action-confirm").evaluate((button: HTMLButtonElement) => button.click());
    expect(removalRequests).toBe(0);
    await expect(member.locator("#status-line")).toContainText("Joined as");
    await openMeetingPanel(member, "people");
    await confirmPersonAction(member, originalHostId, "transfer-host");
    await expect.poll(() => page.evaluate(() => (window as any).__VRATA_DEBUG__?.access?.role)).toBe("host");
  } finally { await context.close(); }
});

test("mobile room panel can close and scroll while personal controls stay reachable", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 520 });
  await page.goto("/rooms/demo-room?debug=1");

  const panel = page.locator("#meeting-work-panel");
  await expect(panel).toBeHidden();
  await openMeetingPanel(page, "room");
  const openMetrics = await page.locator("#meeting-panel-scroll").evaluate(content => {
    const rect = content.parentElement!.getBoundingClientRect();
    const bar = document.querySelector(".meeting-personal")!.getBoundingClientRect();
    return {
      panelBottom: rect.bottom,
      barTop: bar.top,
      barBottom: bar.bottom,
      contentClientHeight: content.clientHeight,
      contentOverflowY: getComputedStyle(content).overflowY,
      contentScrollHeight: content.scrollHeight,
      viewportHeight: window.innerHeight
    };
  });

  expect(openMetrics.panelBottom).toBeLessThanOrEqual(openMetrics.barTop);
  expect(openMetrics.barBottom).toBeLessThanOrEqual(openMetrics.viewportHeight);
  expect(openMetrics.contentOverflowY).toBe("auto");
  expect(openMetrics.contentScrollHeight).toBeGreaterThan(openMetrics.contentClientHeight);

  await page.locator("#meeting-panel-close").click();
  await expect(panel).toBeHidden();
  await expect(page.locator("#meeting-tools-toggle")).toBeFocused();
  expect(await page.evaluate(() => document.elementFromPoint(innerWidth / 2, innerHeight / 2)?.matches("#scene canvas"))).toBe(true);
});

test("mobile unsupported media APIs disable audio and share controls with diagnostics", async ({ browser }) => {
  const mobileContext = await browser.newContext({
    hasTouch: true,
    isMobile: true,
    viewport: { width: 390, height: 844 },
    userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 12_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/12.1 Mobile/15E148 Safari/604.1"
  });
  await mobileContext.addInitScript(() => {
    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      value: {
        enumerateDevices: async () => []
      }
    });
  });
  const mobilePage = await mobileContext.newPage();

  try {
    await mobilePage.goto("/rooms/demo-room?role=host&debug=1");

    await expect(mobilePage.locator("#join-audio")).toBeDisabled();
    await expect(mobilePage.locator("#join-audio")).toContainText("Audio Unsupported");
    await expect(mobilePage.locator("#start-share")).toBeDisabled();
    await expect(mobilePage.locator("#start-share")).toContainText("Share Unsupported");
    await expect(mobilePage.locator("#audio-device-status")).toContainText("Microphone unsupported");
    await expect(mobilePage.locator("#audio-device-status")).toContainText("Screen share unsupported");

    const debug = await mobilePage.evaluate(() => (window as Window & {
      __VRATA_DEBUG__?: {
        mediaCapabilities?: {
          audioInput?: { supported?: boolean; reason?: string };
          screenShare?: { supported?: boolean; reason?: string };
        };
        screenShareState?: string;
      };
    }).__VRATA_DEBUG__);
    expect(debug?.mediaCapabilities?.audioInput?.supported).toBe(false);
    expect(debug?.mediaCapabilities?.audioInput?.reason).toBe("get_user_media_missing");
    expect(debug?.mediaCapabilities?.screenShare?.supported).toBe(false);
    expect(debug?.mediaCapabilities?.screenShare?.reason).toBe("get_display_media_missing");
    expect(debug?.screenShareState).toBe("unsupported");
  } finally {
    await mobileContext.close();
  }
});

test("mobile right-side drag turns the camera", async ({ browser }) => {
  const mobileContext = await browser.newContext({
    hasTouch: true,
    isMobile: true,
    viewport: { width: 390, height: 844 },
    userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1"
  });
  const mobilePage = await mobileContext.newPage();

  async function dispatchTouch(type: "touchstart" | "touchmove" | "touchend", clientX: number, clientY: number): Promise<void> {
    await mobilePage.evaluate(({ type, clientX, clientY }) => {
      const canvas = document.querySelector("canvas");
      if (!canvas) {
        throw new Error("canvas missing");
      }
      const touch = new Touch({
        identifier: 1,
        target: canvas,
        clientX,
        clientY
      });
      canvas.dispatchEvent(new TouchEvent(type, {
        bubbles: true,
        cancelable: true,
        touches: type === "touchend" ? [] : [touch],
        targetTouches: type === "touchend" ? [] : [touch],
        changedTouches: [touch]
      }));
    }, { type, clientX, clientY });
  }

  try {
    await mobilePage.goto("/rooms/demo-room?debug=1");
    await mobilePage.locator("canvas").waitFor();

    const yawBefore = await mobilePage.evaluate(() => (window as Window & {
      __VRATA_DEBUG__?: { localPose?: { root?: { yaw?: number } } };
    }).__VRATA_DEBUG__?.localPose?.root?.yaw ?? 0);

    await dispatchTouch("touchstart", 340, 420);
    await dispatchTouch("touchmove", 260, 420);
    await dispatchTouch("touchend", 260, 420);

    await expect.poll(async () => mobilePage.evaluate(() => (window as Window & {
      __VRATA_DEBUG__?: { localPose?: { root?: { yaw?: number } } };
    }).__VRATA_DEBUG__?.localPose?.root?.yaw ?? 0), {
      timeout: 5000,
      intervals: [100, 250, 500]
    }).not.toBe(yawBefore);
  } finally {
    await mobileContext.close();
  }
});

test("room-state service health endpoint responds", async () => {
  const response = await fetch(e2eRoomStateHealthUrl());
  expect(response.ok).toBeTruthy();
  const payload = await response.json();
  expect(payload.service).toBe("room-state");
});

test("two participants can coexist in same room", async ({ browser, request }) => {
  const pageA = await browser.newPage();
  const pageB = await browser.newPage();

  await pageA.goto(e2eUrl("/rooms/demo-room"));
  await pageB.goto(e2eUrl("/rooms/demo-room"));
  await pageA.waitForTimeout(4000);
  await pageB.waitForTimeout(4000);

  const debugA = await pageA.evaluate(() => (window as Window & { __VRATA_DEBUG__?: { remoteAvatarCount: number } }).__VRATA_DEBUG__);
  const debugB = await pageB.evaluate(() => (window as Window & { __VRATA_DEBUG__?: { remoteAvatarCount: number } }).__VRATA_DEBUG__);

  expect(debugA?.remoteAvatarCount).toBeGreaterThanOrEqual(1);
  expect(debugB?.remoteAvatarCount).toBeGreaterThanOrEqual(1);

  const presenceResponse = await request.get(e2eUrl("/api/rooms/demo-room/presence"));
  const presence = (await presenceResponse.json()) as { items: Array<{ participantId: string }> };
  expect(presence.items.length).toBeGreaterThanOrEqual(2);

  await pageA.close();
  await pageB.close();
});

test("API fallback presence stays visible to realtime room-state clients", async ({ browser, request }) => {
  const room = await createAvatarRoom(request, `Mixed Presence ${Date.now()}`);
  const realtimePage = await browser.newPage();
  const fallbackPage = await browser.newPage();

  try {
    await realtimePage.goto(e2eUrl(`/rooms/${room.roomId}?debug=1&bot=line`));
    await fallbackPage.goto(e2eUrl(`/rooms/${room.roomId}?debug=1&failroomstate=1&bot=line`));

    await expect.poll(async () => {
      const realtimeDebug = await realtimePage.evaluate(() => (window as Window & {
        __VRATA_DEBUG__?: {
          roomStateConnected?: boolean;
          remoteAvatarCount?: number;
          remoteAvatarParticipants?: Array<{ presenceSeen?: boolean }>;
        };
      }).__VRATA_DEBUG__);
      const fallbackDebug = await fallbackPage.evaluate(() => (window as Window & {
        __VRATA_DEBUG__?: {
          roomStateConnected?: boolean;
          remoteAvatarCount?: number;
          remoteAvatarParticipants?: Array<{ presenceSeen?: boolean }>;
        };
      }).__VRATA_DEBUG__);

      return {
        realtimeConnected: realtimeDebug?.roomStateConnected ?? false,
        realtimeSeesFallback: (realtimeDebug?.remoteAvatarCount ?? 0) >= 1
          && Boolean(realtimeDebug?.remoteAvatarParticipants?.some((item) => item.presenceSeen)),
        fallbackSeesRealtime: (fallbackDebug?.remoteAvatarCount ?? 0) >= 1
          && Boolean(fallbackDebug?.remoteAvatarParticipants?.some((item) => item.presenceSeen))
      };
    }, {
      timeout: 30000,
      intervals: [1000, 2000, 3000]
    }).toEqual({
      realtimeConnected: true,
      realtimeSeesFallback: true,
      fallbackSeesRealtime: true
    });
  } finally {
    await realtimePage.close();
    await fallbackPage.close();
  }
});

test("bot mode emits movement diagnostics automatically", async ({ page, request }) => {
  await page.goto("/rooms/demo-room?bot=line&botStart=0,0&debug=1");

  await expect.poll(async () => {
    const debug = await page.evaluate(() => (window as Window & { __VRATA_DEBUG__?: { botMode: string; localPosition: { x: number; z: number } } }).__VRATA_DEBUG__);
    expect(debug?.botMode).toBe("line");
    return Math.max(Math.abs(debug?.localPosition.x ?? 0), Math.abs(debug?.localPosition.z ?? 0));
  }, {
    timeout: 10000,
    intervals: [1000, 2000, 3000]
  }).toBeGreaterThan(0.5);

  const debug = await page.evaluate(() => (window as Window & { __VRATA_DEBUG__?: { botMode: string; localPosition: { x: number; z: number } } }).__VRATA_DEBUG__);
  expect(debug?.botMode).toBe("line");

  await expect.poll(async () => {
    const diagnostics = await readDiagnostics<{
      items: Array<{ localPosition: { x: number; z: number } }>;
    }>(request, "demo-room");
    return diagnostics.items.some((item) => Math.abs(item.localPosition.x) + Math.abs(item.localPosition.z) > 0.5);
  }, {
    timeout: 10000,
    intervals: [500, 1000, 2000]
  }).toBeTruthy();
});

test("avatar sandbox exposes avatar diagnostics and persists them via diagnostics API", async ({ page, request }) => {
  await page.goto("/rooms/demo-room?avatarsandbox=1&debug=1");

  await expect.poll(async () => {
    const debug = await page.evaluate(() => (window as Window & {
      __VRATA_DEBUG__?: {
        avatarDebug?: {
          state?: string;
          presetCount?: number;
          selectedAvatarId?: string | null;
          fallbackActive?: boolean;
        };
      };
    }).__VRATA_DEBUG__);

    return {
      state: debug?.avatarDebug?.state,
      presetCount: debug?.avatarDebug?.presetCount ?? 0,
      selectedAvatarId: debug?.avatarDebug?.selectedAvatarId ?? null,
      fallbackActive: debug?.avatarDebug?.fallbackActive ?? true
    };
  }, {
    timeout: 15000,
    intervals: [1000, 2000, 3000]
  }).toEqual({
    state: "loaded",
    presetCount: 10,
    selectedAvatarId: "preset-01",
    fallbackActive: false
  });

  await expect.poll(async () => {
    const diagnostics = await readDiagnostics<{
      items: Array<{
        note?: string;
        avatarDebug?: { state?: string; presetCount?: number; fallbackReason?: string | null };
      }>;
    }>(request, "demo-room");

    return diagnostics.items.some((item) => item.note === "avatar_sandbox_booted"
      && item.avatarDebug?.state === "loaded"
      && item.avatarDebug?.presetCount === 10
      && !item.avatarDebug?.fallbackReason);
  }, {
    timeout: 15000,
    intervals: [1000, 2000, 3000]
  }).toBeTruthy();
});

test("avatar sandbox falls back cleanly on invalid catalog url", async ({ page, request }) => {
  const createRoomResponse = await request.post("/api/rooms", {
    headers: {
      "x-vrata-admin-token": "test-admin-token"
    },
    data: {
      tenantId: "demo-tenant",
      templateId: "meeting-room-basic",
      name: "Avatar Broken Room",
      avatarConfig: {
        avatarsEnabled: true,
        avatarCatalogUrl: "/assets/avatars/missing-catalog.v1.json",
        avatarQualityProfile: "desktop-standard",
        avatarFallbackCapsulesEnabled: true,
        avatarSeatsEnabled: false
      }
    }
  });
  expect(createRoomResponse.ok()).toBeTruthy();
  const room = (await createRoomResponse.json()) as { roomLink: string; roomId: string };

  await page.goto(`${room.roomLink}?avatarsandbox=1&debug=1`);

  await expect.poll(async () => {
    const debug = await page.evaluate(() => (window as Window & {
      __VRATA_DEBUG__?: {
        avatarDebug?: { state?: string; fallbackActive?: boolean; fallbackReason?: string | null };
      };
    }).__VRATA_DEBUG__);
    return {
      state: debug?.avatarDebug?.state,
      fallbackActive: debug?.avatarDebug?.fallbackActive ?? false,
      fallbackReason: debug?.avatarDebug?.fallbackReason ?? null
    };
  }, {
    timeout: 15000,
    intervals: [1000, 2000, 3000]
  }).toEqual({
    state: "failed",
    fallbackActive: true,
    fallbackReason: "failed_to_load_avatar_catalog:404"
  });

  await expect.poll(async () => {
    const diagnostics = await readDiagnostics<{
      items: Array<{ note?: string; avatarDebug?: { fallbackReason?: string | null } }>;
    }>(request, room.roomId);
    return diagnostics.items.some((item) => item.note === "avatar_sandbox_failed" && item.avatarDebug?.fallbackReason === "failed_to_load_avatar_catalog:404");
  }, {
    timeout: 15000,
    intervals: [1000, 2000, 3000]
  }).toBeTruthy();
});

test("avatar-enabled room exposes local self-avatar diagnostics in normal room flow", async ({ page, request }) => {
  const createRoomResponse = await request.post("/api/rooms", {
    headers: {
      "x-vrata-admin-token": "test-admin-token"
    },
    data: {
      tenantId: "demo-tenant",
      templateId: "meeting-room-basic",
      name: "Avatar Runtime Room",
      avatarConfig: {
        avatarsEnabled: true,
        avatarCatalogUrl: "/assets/avatars/catalog.v1.json",
        avatarQualityProfile: "desktop-standard",
        avatarFallbackCapsulesEnabled: true,
        avatarSeatsEnabled: false
      }
    }
  });
  expect(createRoomResponse.ok()).toBeTruthy();
  const room = (await createRoomResponse.json()) as { roomId: string; roomLink: string };

  await page.goto(`${room.roomLink}?debug=1&bot=line`);

  await expect.poll(async () => {
    const debug = await page.evaluate(() => (window as Window & {
      __VRATA_DEBUG__?: {
        avatarDebug?: {
          state?: string;
          selectedAvatarId?: string | null;
          modelState?: string | null;
          visibilityState?: string | null;
          locomotionState?: string | null;
          animationState?: string | null;
          controllerProfile?: string | null;
          inputMode?: string | null;
        };
        avatarSnapshot?: {
          avatarId?: string | null;
          visibilityState?: string | null;
          controllerProfile?: string | null;
          locomotionState?: string | null;
        };
        avatarTransportPreview?: {
          reliableState?: { avatarId?: string | null; inputMode?: string | null };
          poseFrame?: { root?: { x?: number | null }; locomotion?: { mode?: number | null } };
        };
      };
    }).__VRATA_DEBUG__);

    const locomotionState = debug?.avatarDebug?.locomotionState ?? null;
    const snapshotLocomotionState = debug?.avatarSnapshot?.locomotionState ?? null;
    const transportLocomotionMode = debug?.avatarTransportPreview?.poseFrame?.locomotion?.mode ?? null;

    return {
      state: debug?.avatarDebug?.state ?? null,
      selectedAvatarId: debug?.avatarDebug?.selectedAvatarId ?? null,
      modelState: debug?.avatarDebug?.modelState ?? null,
      visibilityState: debug?.avatarDebug?.visibilityState ?? null,
      locomotionMoving: locomotionState === "walk" || locomotionState === "backpedal",
      animationState: debug?.avatarDebug?.animationState ?? null,
      controllerProfile: debug?.avatarDebug?.controllerProfile ?? null,
      inputMode: debug?.avatarDebug?.inputMode ?? null,
      snapshotAvatarId: debug?.avatarSnapshot?.avatarId ?? null,
      snapshotVisibilityState: debug?.avatarSnapshot?.visibilityState ?? null,
      snapshotControllerProfile: debug?.avatarSnapshot?.controllerProfile ?? null,
      snapshotLocomotionMatches: snapshotLocomotionState === locomotionState,
      transportAvatarId: debug?.avatarTransportPreview?.reliableState?.avatarId ?? null,
      transportInputMode: debug?.avatarTransportPreview?.reliableState?.inputMode ?? null,
      transportLocomotionMatches: (locomotionState === "walk" && transportLocomotionMode === 1)
        || (locomotionState === "backpedal" && transportLocomotionMode === 3)
    };
  }, {
    timeout: 15000,
    intervals: [1000, 2000, 3000]
  }).toEqual({
    state: "loaded",
    selectedAvatarId: "preset-01",
    modelState: "loaded",
    visibilityState: "hands-only",
    locomotionMoving: true,
    animationState: "idle",
    controllerProfile: "desktop_no_controllers",
    inputMode: "desktop",
    snapshotAvatarId: "preset-01",
    snapshotVisibilityState: "hands-only",
    snapshotControllerProfile: "desktop_no_controllers",
    snapshotLocomotionMatches: true,
    transportAvatarId: "preset-01",
    transportInputMode: "desktop",
    transportLocomotionMatches: true
  });

  await expect.poll(async () => {
    const diagnostics = await readDiagnostics<{
      items: Array<{
        note?: string;
        avatarDebug?: { state?: string; visibilityState?: string | null; locomotionState?: string | null; animationState?: string | null };
        avatarSnapshot?: { avatarId?: string | null; controllerProfile?: string | null };
        avatarTransportPreview?: {
          reliableState?: { avatarId?: string | null; inputMode?: string | null };
          poseFrame?: { seq?: number | null; locomotion?: { mode?: number | null } };
        };
      }>;
    }>(request, room.roomId);

    return diagnostics.items.some((item) => {
      const locomotionState = item.avatarDebug?.locomotionState;
      const locomotionMode = item.avatarTransportPreview?.poseFrame?.locomotion?.mode;
      const locomotionMatches = (locomotionState === "walk" && locomotionMode === 1)
        || (locomotionState === "backpedal" && locomotionMode === 3);
      return (item.note === "local_avatar_ready" || item.note === undefined)
        && item.avatarDebug?.state === "loaded"
        && item.avatarDebug?.visibilityState === "hands-only"
        && locomotionMatches
        && item.avatarDebug?.animationState === "idle"
        && item.avatarSnapshot?.avatarId === "preset-01"
        && item.avatarSnapshot?.controllerProfile === "desktop_no_controllers"
        && item.avatarTransportPreview?.reliableState?.avatarId === "preset-01"
        && item.avatarTransportPreview?.reliableState?.inputMode === "desktop"
        && item.avatarTransportPreview?.poseFrame?.seq !== undefined;
    });
  }, {
    timeout: 15000,
    intervals: [1000, 2000, 3000]
  }).toBeTruthy();
});

test("avatar-enabled room diagnostics api exposes transport preview payload", async ({ page, request }) => {
  const createRoomResponse = await request.post("/api/rooms", {
    headers: {
      "x-vrata-admin-token": "test-admin-token"
    },
    data: {
      tenantId: "demo-tenant",
      templateId: "meeting-room-basic",
      name: "Avatar Transport Diagnostics Room",
      avatarConfig: {
        avatarsEnabled: true,
        avatarCatalogUrl: "/assets/avatars/catalog.v1.json",
        avatarQualityProfile: "desktop-standard",
        avatarFallbackCapsulesEnabled: true,
        avatarSeatsEnabled: false
      }
    }
  });
  expect(createRoomResponse.ok()).toBeTruthy();
  const room = (await createRoomResponse.json()) as { roomId: string; roomLink: string };

  await page.goto(`${room.roomLink}?debug=1&bot=line`);

  await expect.poll(async () => {
    const diagnostics = await readDiagnostics<{
      items: Array<{
        avatarTransportPreview?: {
          reliableState?: { avatarId?: string | null; inputMode?: string | null };
          poseFrame?: { seq?: number | null; locomotion?: { mode?: number | null } };
        };
      }>;
    }>(request, room.roomId);

    return diagnostics.items.some((item) => {
      const locomotionMode = item.avatarTransportPreview?.poseFrame?.locomotion?.mode;
      return item.avatarTransportPreview?.reliableState?.avatarId === "preset-01"
        && item.avatarTransportPreview?.reliableState?.inputMode === "desktop"
        && (item.avatarTransportPreview?.poseFrame?.seq ?? 0) > 0
        && (locomotionMode === 1 || locomotionMode === 3);
    });
  }, {
    timeout: 15000,
    intervals: [1000, 2000, 3000]
  }).toBeTruthy();
});

test("avatar-enabled room exposes lipsync debug signals for local and remote avatars", async ({ browser, request }) => {
  const createRoomResponse = await request.post("/api/rooms", {
    headers: {
      "x-vrata-admin-token": "test-admin-token"
    },
    data: {
      tenantId: "demo-tenant",
      templateId: "meeting-room-basic",
      name: "Avatar Lipsync Diagnostics Room",
      avatarConfig: {
        avatarsEnabled: true,
        avatarCatalogUrl: "/assets/avatars/catalog.v1.json",
        avatarQualityProfile: "desktop-standard",
        avatarFallbackCapsulesEnabled: true,
        avatarSeatsEnabled: false
      }
    }
  });
  expect(createRoomResponse.ok()).toBeTruthy();
  const room = (await createRoomResponse.json()) as { roomId: string; roomLink: string };

  const pageA = await browser.newPage();
  const pageB = await browser.newPage();

  try {
    await pageA.goto(`${room.roomLink}?debug=1&bot=line`);
    await pageB.goto(`${room.roomLink}?debug=1&bot=line`);

    await expect.poll(async () => {
      const debugA = await pageA.evaluate(() => (window as Window & {
        __VRATA_DEBUG__?: {
          avatarDebug?: {
            mouthAmount?: number;
            speakingActive?: boolean;
            lipsyncSourceState?: string | null;
          };
          remoteAvatarParticipants?: Array<{
            mouthAmount?: number;
            speakingActive?: boolean;
            lipsyncSourceState?: string | null;
            hasReliableState?: boolean;
            hasPoseFrame?: boolean;
          }>;
        };
      }).__VRATA_DEBUG__);

      const localSourceState = debugA?.avatarDebug?.lipsyncSourceState ?? null;
      const remoteSourceState = debugA?.remoteAvatarParticipants?.[0]?.lipsyncSourceState ?? null;
      return {
        localMouthAmount: debugA?.avatarDebug?.mouthAmount ?? null,
        localSpeakingActive: debugA?.avatarDebug?.speakingActive ?? null,
        localSourceState,
        localSourceInactive: isInactiveLipsyncSourceState(localSourceState),
        remoteCount: debugA?.remoteAvatarParticipants?.length ?? 0,
        remoteMouthAmount: debugA?.remoteAvatarParticipants?.[0]?.mouthAmount ?? null,
        remoteSpeakingActive: debugA?.remoteAvatarParticipants?.[0]?.speakingActive ?? null,
        remoteSourceState,
        remoteSourceInactive: isInactiveLipsyncSourceState(remoteSourceState),
        remoteHasReliableState: debugA?.remoteAvatarParticipants?.[0]?.hasReliableState ?? false,
        remoteHasPoseFrame: debugA?.remoteAvatarParticipants?.[0]?.hasPoseFrame ?? false
      };
    }, {
      timeout: 15000,
      intervals: [1000, 2000, 3000]
    }).toEqual(expect.objectContaining({
      localMouthAmount: 0,
      localSpeakingActive: false,
      localSourceInactive: true,
      remoteCount: 1,
      remoteMouthAmount: 0,
      remoteSpeakingActive: false,
      remoteSourceInactive: true,
      remoteHasReliableState: true,
      remoteHasPoseFrame: true
    }));

    await expect.poll(async () => {
      const diagnostics = await readDiagnostics<{
        items: Array<{
          avatarDebug?: {
            mouthAmount?: number;
            speakingActive?: boolean;
            lipsyncSourceState?: string | null;
          };
          remoteAvatarParticipants?: Array<{
            mouthAmount?: number;
            speakingActive?: boolean;
            lipsyncSourceState?: string | null;
          }>;
        }>;
      }>(request, room.roomId);

      return diagnostics.items.some((item) => item.avatarDebug?.mouthAmount === 0
        && item.avatarDebug?.speakingActive === false
        && isInactiveLipsyncSourceState(item.avatarDebug?.lipsyncSourceState ?? null)
        && item.remoteAvatarParticipants?.some((participant) => participant.mouthAmount === 0
          && participant.speakingActive === false
          && isInactiveLipsyncSourceState(participant.lipsyncSourceState ?? null)));
    }, {
      timeout: 15000,
      intervals: [1000, 2000, 3000]
    }).toBeTruthy();
  } finally {
    await pageA.close();
    await pageB.close();
  }
});

test("avatar-enabled room syncs remote reliable state and pose frames between two clients", async ({ browser, request }) => {
  const createRoomResponse = await request.post("/api/rooms", {
    headers: {
      "x-vrata-admin-token": "test-admin-token"
    },
    data: {
      tenantId: "demo-tenant",
      templateId: "meeting-room-basic",
      name: "Avatar Remote Sync Room",
      avatarConfig: {
        avatarsEnabled: true,
        avatarCatalogUrl: "/assets/avatars/catalog.v1.json",
        avatarQualityProfile: "desktop-standard",
        avatarFallbackCapsulesEnabled: true,
        avatarSeatsEnabled: false
      }
    }
  });
  expect(createRoomResponse.ok()).toBeTruthy();
  const room = (await createRoomResponse.json()) as { roomLink: string };

  const pageA = await browser.newPage();
  const pageB = await browser.newPage();

  try {
    await pageA.goto(`${room.roomLink}?debug=1&bot=line`);
    await pageB.goto(`${room.roomLink}?debug=1&bot=line`);

    await expect.poll(async () => {
      const debugA = await pageA.evaluate(() => (window as Window & {
        __VRATA_DEBUG__?: {
          remoteAvatarReliableCount?: number;
          remoteAvatarPoseCount?: number;
          remoteAvatarPoseFrames?: Array<{ seq?: number | null }>;
          remoteAvatarParticipants?: Array<{ hasReliableState?: boolean; hasPoseFrame?: boolean; presenceSeen?: boolean; playbackDelayMs?: number }>;
          avatarPoseTransport?: { targetHz?: number; effectiveHz?: number; adaptivePlaybackDelayMs?: number };
        };
      }).__VRATA_DEBUG__);
      const debugB = await pageB.evaluate(() => (window as Window & {
        __VRATA_DEBUG__?: {
          remoteAvatarReliableCount?: number;
          remoteAvatarPoseCount?: number;
          remoteAvatarPoseFrames?: Array<{ seq?: number | null }>;
          remoteAvatarParticipants?: Array<{ hasReliableState?: boolean; hasPoseFrame?: boolean; presenceSeen?: boolean; playbackDelayMs?: number }>;
          avatarPoseTransport?: { targetHz?: number; effectiveHz?: number; adaptivePlaybackDelayMs?: number };
        };
      }).__VRATA_DEBUG__);

      return {
        aReliable: debugA?.remoteAvatarReliableCount ?? 0,
        aPose: debugA?.remoteAvatarPoseCount ?? 0,
        aSeqReady: (debugA?.remoteAvatarPoseFrames?.[0]?.seq ?? 0) > 0,
        aReady: Boolean(debugA?.remoteAvatarParticipants?.some((item) => item.presenceSeen && item.hasReliableState && item.hasPoseFrame)),
        aAdaptiveRateReady: (debugA?.avatarPoseTransport?.targetHz ?? 0) >= 8 && (debugA?.avatarPoseTransport?.effectiveHz ?? 0) > 0,
        aPlaybackDelayReady: Boolean(debugA?.remoteAvatarParticipants?.every((item) => (item.playbackDelayMs ?? 0) >= 100 && (item.playbackDelayMs ?? 0) <= 140)),
        bReliable: debugB?.remoteAvatarReliableCount ?? 0,
        bPose: debugB?.remoteAvatarPoseCount ?? 0,
        bSeqReady: (debugB?.remoteAvatarPoseFrames?.[0]?.seq ?? 0) > 0,
        bReady: Boolean(debugB?.remoteAvatarParticipants?.some((item) => item.presenceSeen && item.hasReliableState && item.hasPoseFrame)),
        bAdaptiveRateReady: (debugB?.avatarPoseTransport?.targetHz ?? 0) >= 8 && (debugB?.avatarPoseTransport?.effectiveHz ?? 0) > 0,
        bPlaybackDelayReady: Boolean(debugB?.remoteAvatarParticipants?.every((item) => (item.playbackDelayMs ?? 0) >= 100 && (item.playbackDelayMs ?? 0) <= 140))
      };
    }, {
      timeout: 20000,
      intervals: [1000, 2000, 3000]
    }).toEqual({
      aReliable: 1,
      aPose: 1,
      aSeqReady: true,
      aReady: true,
      aAdaptiveRateReady: true,
      aPlaybackDelayReady: true,
      bReliable: 1,
      bPose: 1,
      bSeqReady: true,
      bReady: true,
      bAdaptiveRateReady: true,
      bPlaybackDelayReady: true
    });

    const finalA = await pageA.evaluate(() => (window as Window & {
      __VRATA_DEBUG__?: {
        remoteAvatarPoseFrames?: Array<{ seq?: number | null }>;
      };
    }).__VRATA_DEBUG__);
    const finalB = await pageB.evaluate(() => (window as Window & {
      __VRATA_DEBUG__?: {
        remoteAvatarPoseFrames?: Array<{ seq?: number | null }>;
      };
    }).__VRATA_DEBUG__);

    expect((finalA?.remoteAvatarPoseFrames?.[0]?.seq ?? 0)).toBeGreaterThan(0);
    expect((finalB?.remoteAvatarPoseFrames?.[0]?.seq ?? 0)).toBeGreaterThan(0);
  } finally {
    await pageA.close();
    await pageB.close();
  }
});

test("avatar-enabled room keeps separate identities for same-browser tabs", async ({ browser, request }) => {
  const createRoomResponse = await request.post("/api/rooms", {
    headers: {
      "x-vrata-admin-token": "test-admin-token"
    },
    data: {
      tenantId: "demo-tenant",
      templateId: "meeting-room-basic",
      name: "Avatar Same Browser Tabs Room",
      avatarConfig: {
        avatarsEnabled: true,
        avatarCatalogUrl: "/assets/avatars/catalog.v1.json",
        avatarQualityProfile: "desktop-standard",
        avatarFallbackCapsulesEnabled: true,
        avatarSeatsEnabled: false
      }
    }
  });
  expect(createRoomResponse.ok()).toBeTruthy();
  const room = (await createRoomResponse.json()) as { roomLink: string };

  const context = await browser.newContext();
  const pageA = await context.newPage();
  const pageB = await context.newPage();

  try {
    await pageA.goto(`${room.roomLink}?debug=1&bot=line`);
    await pageB.goto(`${room.roomLink}?debug=1&bot=line`);

    await expect.poll(async () => {
      const [idA, debugA, idB, debugB] = await Promise.all([
        pageA.evaluate(() => sessionStorage.getItem("vrata.participantId")),
        pageA.evaluate(() => (window as Window & {
          __VRATA_DEBUG__?: {
            remoteAvatarReliableCount?: number;
            remoteAvatarPoseCount?: number;
            remoteAvatarParticipants?: Array<{ presenceSeen?: boolean; hasReliableState?: boolean; hasPoseFrame?: boolean }>;
          };
        }).__VRATA_DEBUG__),
        pageB.evaluate(() => sessionStorage.getItem("vrata.participantId")),
        pageB.evaluate(() => (window as Window & {
          __VRATA_DEBUG__?: {
            remoteAvatarReliableCount?: number;
            remoteAvatarPoseCount?: number;
            remoteAvatarParticipants?: Array<{ presenceSeen?: boolean; hasReliableState?: boolean; hasPoseFrame?: boolean }>;
          };
        }).__VRATA_DEBUG__)
      ]);

      return {
        distinctIds: Boolean(idA && idB && idA !== idB),
        aReady: (debugA?.remoteAvatarReliableCount ?? 0) === 1
          && (debugA?.remoteAvatarPoseCount ?? 0) === 1
          && Boolean(debugA?.remoteAvatarParticipants?.some((item) => item.presenceSeen && item.hasReliableState && item.hasPoseFrame)),
        bReady: (debugB?.remoteAvatarReliableCount ?? 0) === 1
          && (debugB?.remoteAvatarPoseCount ?? 0) === 1
          && Boolean(debugB?.remoteAvatarParticipants?.some((item) => item.presenceSeen && item.hasReliableState && item.hasPoseFrame))
      };
    }, {
      timeout: 20000,
      intervals: [1000, 2000, 3000]
    }).toEqual({
      distinctIds: true,
      aReady: true,
      bReady: true
    });
  } finally {
    await context.close();
  }
});

test("avatar-enabled room recovers remote avatar state after late join and forced reconnect", async ({ browser, request }) => {
  const createRoomResponse = await request.post("/api/rooms", {
    headers: {
      "x-vrata-admin-token": "test-admin-token"
    },
    data: {
      tenantId: "demo-tenant",
      templateId: "meeting-room-basic",
      name: "Avatar Reconnect Room",
      avatarConfig: {
        avatarsEnabled: true,
        avatarCatalogUrl: "/assets/avatars/catalog.v1.json",
        avatarQualityProfile: "desktop-standard",
        avatarFallbackCapsulesEnabled: true,
        avatarSeatsEnabled: false
      }
    }
  });
  expect(createRoomResponse.ok()).toBeTruthy();
  const room = (await createRoomResponse.json()) as { roomLink: string };

  const pageA = await browser.newPage();
  const pageB = await browser.newPage();

  try {
    await pageA.goto(`${room.roomLink}?debug=1&bot=line`);

    await pageB.goto(`${room.roomLink}?debug=1&bot=line`);
    await expect.poll(async () => {
      const debugB = await pageB.evaluate(() => (window as Window & {
        __VRATA_DEBUG__?: {
          remoteAvatarParticipants?: Array<{ presenceSeen?: boolean; hasReliableState?: boolean; hasPoseFrame?: boolean }>;
        };
      }).__VRATA_DEBUG__);
      return Boolean(debugB?.remoteAvatarParticipants?.some((item) => item.presenceSeen && item.hasReliableState && item.hasPoseFrame));
    }, {
      timeout: 20000,
      intervals: [1000, 2000, 3000]
    }).toBeTruthy();

    await pageA.evaluate(() => {
      (window as Window & { __VRATA_TEST__?: { forceRoomStateReconnect?: () => void } }).__VRATA_TEST__?.forceRoomStateReconnect?.();
    });

    await expect.poll(async () => {
      const debugA = await pageA.evaluate(() => (window as Window & {
        __VRATA_DEBUG__?: {
          avatarPoseTransport?: { reconnectRepublishCount?: number; effectiveHz?: number };
          roomStateConnected?: boolean;
        };
      }).__VRATA_DEBUG__);
      const debugB = await pageB.evaluate(() => (window as Window & {
        __VRATA_DEBUG__?: {
          remoteAvatarCount?: number;
          remoteAvatarReliableCount?: number;
          remoteAvatarPoseCount?: number;
          remoteAvatarParticipants?: Array<{
            participantId?: string;
            presenceSeen?: boolean;
            hasReliableState?: boolean;
            hasPoseFrame?: boolean;
            poseBufferDepth?: number;
          }>;
        };
      }).__VRATA_DEBUG__);
      return {
        reconnectRepublished: (debugA?.avatarPoseTransport?.reconnectRepublishCount ?? 0) > 0,
        reconnected: debugA?.roomStateConnected ?? false,
        remoteCount: debugB?.remoteAvatarCount ?? 0,
        reliableCount: debugB?.remoteAvatarReliableCount ?? 0,
        poseCount: debugB?.remoteAvatarPoseCount ?? 0,
        participantSlots: debugB?.remoteAvatarParticipants?.length ?? 0,
        remoteReady: Boolean(debugB?.remoteAvatarParticipants?.some((item) => item.presenceSeen && item.hasReliableState && item.hasPoseFrame && (item.poseBufferDepth ?? 0) > 0))
      };
    }, {
      timeout: 20000,
      intervals: [1000, 2000, 3000]
    }).toEqual({
      reconnectRepublished: true,
      reconnected: true,
      remoteCount: 1,
      reliableCount: 1,
      poseCount: 1,
      participantSlots: 1,
      remoteReady: true
    });
  } finally {
    await pageA.close();
    await pageB.close();
  }
});

test("avatar-enabled room keeps mobile self avatar hands-only on mobile user agent", async ({ browser, request }) => {
  const createRoomResponse = await request.post("/api/rooms", {
    headers: {
      "x-vrata-admin-token": "test-admin-token"
    },
    data: {
      tenantId: "demo-tenant",
      templateId: "meeting-room-basic",
      name: "Avatar Mobile Room",
      avatarConfig: {
        avatarsEnabled: true,
        avatarCatalogUrl: "/assets/avatars/catalog.v1.json",
        avatarQualityProfile: "mobile-lite",
        avatarFallbackCapsulesEnabled: true,
        avatarSeatsEnabled: false
      }
    }
  });
  expect(createRoomResponse.ok()).toBeTruthy();
  const room = (await createRoomResponse.json()) as { roomLink: string };

  const mobileContext = await browser.newContext({
    viewport: { width: 390, height: 844 },
    userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1"
  });
  const mobilePage = await mobileContext.newPage();

  try {
    await mobilePage.goto(`${room.roomLink}?debug=1`);
    await expect.poll(async () => {
      const debug = await mobilePage.evaluate(() => (window as Window & {
        __VRATA_DEBUG__?: {
          avatarDebug?: {
            state?: string;
            visibilityState?: string | null;
            controllerProfile?: string | null;
            inputMode?: string | null;
          };
        };
      }).__VRATA_DEBUG__);

      return {
        state: debug?.avatarDebug?.state ?? null,
        visibilityState: debug?.avatarDebug?.visibilityState ?? null,
        controllerProfile: debug?.avatarDebug?.controllerProfile ?? null,
        inputMode: debug?.avatarDebug?.inputMode ?? null
      };
    }, {
      timeout: 15000,
      intervals: [1000, 2000, 3000]
    }).toEqual({
      state: "loaded",
      visibilityState: "hands-only",
      controllerProfile: "mobile_touch_fallback",
      inputMode: "mobile"
    });
  } finally {
    await mobileContext.close();
  }
});

test("avatar-enabled room lets user switch self-avatar preset in normal room flow", async ({ page, request }) => {
  test.setTimeout(60_000);
  const createRoomResponse = await request.post("/api/rooms", {
    headers: {
      "x-vrata-admin-token": "test-admin-token"
    },
    data: {
      tenantId: "demo-tenant",
      templateId: "meeting-room-basic",
      name: "Avatar Switch Room",
      avatarConfig: {
        avatarsEnabled: true,
        avatarCatalogUrl: "/assets/avatars/catalog.v1.json",
        avatarQualityProfile: "desktop-standard",
        avatarFallbackCapsulesEnabled: true,
        avatarSeatsEnabled: false
      }
    }
  });
  expect(createRoomResponse.ok()).toBeTruthy();
  const room = (await createRoomResponse.json()) as { roomLink: string };

  let northRequests = 0;
  let releaseNorth!: () => void;
  const waitForSelection = new Promise<void>((resolve) => { releaseNorth = resolve; });
  await page.route("**/assets/avatars/models/north.v1.glb", async (route) => {
    northRequests++;
    await waitForSelection;
    await route.continue();
  });

  const readAvatar = () => page.evaluate(() => {
    const debug = (window as Window & {
      __VRATA_DEBUG__?: {
        avatarDebug?: {
          state?: string;
          selectedAvatarId?: string | null;
          modelState?: string | null;
        };
        avatarSnapshot?: {
          avatarId?: string | null;
        };
      };
    }).__VRATA_DEBUG__;
    return {
      state: debug?.avatarDebug?.state ?? null,
      selectedAvatarId: debug?.avatarDebug?.selectedAvatarId ?? null,
      modelState: debug?.avatarDebug?.modelState ?? null,
      snapshotAvatarId: debug?.avatarSnapshot?.avatarId ?? null
    };
  });

  try {
    await page.goto(`${room.roomLink}?debug=1`);
    await expect(avatarPickerTrigger(page)).toBeVisible();
    await expect.poll(() => northRequests).toBe(1);
    await chooseAvatar(page, "preset-02");
    const northResponse = page.waitForResponse("**/assets/avatars/models/north.v1.glb");
    releaseNorth();
    expect((await northResponse).ok()).toBeTruthy();
  } finally {
    releaseNorth();
  }

  await expect.poll(readAvatar).toEqual({
    state: "loaded",
    selectedAvatarId: "preset-02",
    modelState: "loaded",
    snapshotAvatarId: "preset-02"
  });
  await chooseAvatar(page, "preset-01");
  await expect.poll(readAvatar).toEqual({
    state: "loaded",
    selectedAvatarId: "preset-01",
    modelState: "loaded",
    snapshotAvatarId: "preset-01"
  });
  expect(northRequests).toBe(1);

  // Re-enter with Orbit saved. North must not be requested on the new page.
  await chooseAvatar(page, "preset-02");
  await page.reload();
  await avatarPickerTrigger(page).click({ timeout: 15_000 });
  await expect(avatarCard(page, "preset-02")).toHaveAttribute("aria-pressed", "true");
  await expect.poll(readAvatar).toMatchObject({ selectedAvatarId: "preset-02", modelState: "loaded" });
  expect(northRequests).toBe(1);
});

test("avatar runtime keeps baseline path by default and exposes experimental leg IK only via query override", async ({ page, request }) => {
  const createRoomResponse = await request.post("/api/rooms", {
    headers: {
      "x-vrata-admin-token": "test-admin-token"
    },
    data: {
      tenantId: "demo-tenant",
      templateId: "meeting-room-basic",
      name: "Avatar Presence Mode Room",
      avatarConfig: {
        avatarsEnabled: true,
        avatarCatalogUrl: "/assets/avatars/catalog.v1.json",
        avatarQualityProfile: "desktop-standard",
        avatarFallbackCapsulesEnabled: true,
        avatarSeatsEnabled: false
      }
    }
  });
  expect(createRoomResponse.ok()).toBeTruthy();
  const room = (await createRoomResponse.json()) as { roomLink: string };

  await page.goto(`${room.roomLink}?debug=1`);
  await expect.poll(async () => {
    const debug = await page.evaluate(() => (window as Window & {
      __VRATA_DEBUG__?: {
        avatarPresenceMode?: string;
        featureFlags?: { avatarLegIkEnabled?: boolean };
      };
    }).__VRATA_DEBUG__);

    return {
      mode: debug?.avatarPresenceMode ?? null,
      avatarLegIkEnabled: debug?.featureFlags?.avatarLegIkEnabled ?? null
    };
  }, {
    timeout: 15000,
    intervals: [1000, 2000, 3000]
  }).toEqual({
    mode: "baseline",
    avatarLegIkEnabled: false
  });

  await page.goto(`${room.roomLink}?debug=1&avatarik=1`);
  await expect.poll(async () => {
    const debug = await page.evaluate(() => (window as Window & {
      __VRATA_DEBUG__?: {
        avatarPresenceMode?: string;
        featureFlags?: { avatarLegIkEnabled?: boolean };
      };
    }).__VRATA_DEBUG__);

    return {
      mode: debug?.avatarPresenceMode ?? null,
      avatarLegIkEnabled: debug?.featureFlags?.avatarLegIkEnabled ?? null
    };
  }, {
    timeout: 15000,
    intervals: [1000, 2000, 3000]
  }).toEqual({
    mode: "experimental-leg-ik",
    avatarLegIkEnabled: true
  });
});

test("room creation API returns a usable room link", async ({ page, request }) => {
  const createRoomResponse = await request.post("/api/rooms", {
    headers: {
      "x-vrata-admin-token": "test-admin-token"
    },
    data: {
      tenantId: "demo-tenant",
      templateId: "showroom-basic",
      name: "E2E Room",
      features: {
        voice: true,
        spatialAudio: true,
        screenShare: false
      }
    }
  });
  expect(createRoomResponse.ok()).toBeTruthy();

  const room = (await createRoomResponse.json()) as { roomId: string; roomLink: string; manifest: { template: string } };
  expect(room.manifest.template).toBe("showroom-basic");

  await page.goto(e2eRoomLink(room.roomLink));
  await page.waitForTimeout(3000);
  await expect(page.locator("#room-name")).toContainText(`showroom-basic - ${room.roomId}`);
});

test("Room space selector lists guest-safe spaces and marks current room", async ({ page, request }) => {
  const uniqueSuffix = Date.now().toString(36);
  const sharedRoomName = `Shared Space Room ${uniqueSuffix}`;
  const privateRoomName = `Private Space Room ${uniqueSuffix}`;
  const sharedRoomResponse = await request.post("/api/rooms", {
    headers: {
      "x-vrata-admin-token": "test-admin-token"
    },
    data: {
      tenantId: "demo-tenant",
      templateId: "meeting-room-basic",
      name: sharedRoomName,
      guestAllowed: true
    }
  });
  expect(sharedRoomResponse.ok()).toBeTruthy();

  const privateRoomResponse = await request.post("/api/rooms", {
    headers: {
      "x-vrata-admin-token": "test-admin-token"
    },
    data: {
      tenantId: "demo-tenant",
      templateId: "meeting-room-basic",
      name: privateRoomName,
      guestAllowed: false
    }
  });
  expect(privateRoomResponse.ok()).toBeTruthy();

  await page.goto("/rooms/demo-room");
  await page.waitForTimeout(3000);

  await openMeetingPanel(page, "room");
  const spaceSelect = page.locator("#space-select");
  await expect(spaceSelect).toBeVisible();
  await expect(spaceSelect).toHaveValue(/\/rooms\/demo-room$/);

  const optionTexts = await spaceSelect.locator("option").allTextContents();
  expect(optionTexts).toContain("Demo Room");
  expect(optionTexts).toContain(sharedRoomName);
  expect(optionTexts).not.toContain(privateRoomName);
});

test("Room space selector saves the current private note before navigating", async ({ page, request }) => {
  const targetRoomResponse = await request.post("/api/rooms", {
    headers: {
      "x-vrata-admin-token": "test-admin-token"
    },
    data: {
      tenantId: "demo-tenant",
      templateId: "showroom-basic",
      name: "Switch Target Room",
      guestAllowed: true
    }
  });
  expect(targetRoomResponse.ok()).toBeTruthy();
  const targetRoom = (await targetRoomResponse.json()) as { roomId: string; roomLink: string };

  await page.goto("/rooms/demo-room");
  await openMeetingPanel(page, "notes");
  await expect(page.locator("#notes-scope-select")).toBeEnabled();
  await page.locator("#notes-scope-select").selectOption("private");
  await expect(page.locator("#notes-editor")).toBeEnabled();
  await openMeetingPanel(page, "room");
  await expect(page.locator("#space-select")).toBeEnabled({ timeout: 15_000 });
  const text = "Save to the original room before switching.";
  await page.locator("#space-select").evaluate((selector: HTMLSelectElement, { text, target }) => {
    const editor = document.querySelector<HTMLTextAreaElement>("#notes-editor")!;
    editor.value = text;
    editor.dispatchEvent(new Event("input", { bubbles: true }));
    selector.value = target;
    selector.dispatchEvent(new Event("change", { bubbles: true }));
  }, { text, target: targetRoom.roomLink });
  await expect(page.locator("#meeting-departure")).toHaveAccessibleName("Switch rooms?");
  const write = page.waitForResponse(response => new URL(response.url()).pathname === "/api/rooms/demo-room/notes/private"
    && response.request().method() === "PUT");
  await page.locator("#meeting-departure-confirm").click();
  const saved = await write;
  expect(saved.ok()).toBe(true);
  expect((await saved.json()).note).toMatchObject({ roomId: "demo-room", scope: "private", content: text });
  await page.waitForURL(`**/rooms/${targetRoom.roomId}`);
  await expect(page.locator("#room-name")).toContainText(`showroom-basic - ${targetRoom.roomId}`);
});

test("runtime keeps current room usable when space selector is unavailable", async ({ page }) => {
  await page.goto("/rooms/demo-room?failspaces=1");
  await page.waitForTimeout(3000);

  await expect(page.locator("#room-name")).toContainText("meeting-room-basic - demo-room");
  await expect(page.locator("#space-select")).toBeDisabled();
  await expect(page.locator("#space-select-status")).toContainText("Spaces unavailable");
  await expect(page.locator("#status-line")).toContainText("Joined as");
});

test("two rooms load two different scene bundles", async ({ browser, request }) => {
  const hallSceneBundleUrl = inlineSceneBundleUrl({
    sceneId: "the-hall-v1",
    label: "The Hall V1",
    color: [0.1, 0.45, 0.9],
    spawn: { x: 1.5, y: 0, z: 5 }
  });
  const officeSceneBundleUrl = inlineSceneBundleUrl({
    sceneId: "the-office-v1",
    label: "The Office V1",
    color: [0.9, 0.45, 0.1],
    spawn: { x: -1.5, y: 0, z: 4 }
  });
  const hallRoomResponse = await request.post("/api/rooms", {
    headers: {
      "x-vrata-admin-token": "test-admin-token"
    },
    data: {
      tenantId: "demo-tenant",
      templateId: "meeting-room-basic",
      name: "Hall Scene Room",
      sceneBundleUrl: hallSceneBundleUrl
    }
  });
  expect(hallRoomResponse.ok()).toBeTruthy();
  const hallRoom = (await hallRoomResponse.json()) as { roomLink: string; roomId: string };

  const officeRoomResponse = await request.post("/api/rooms", {
    headers: {
      "x-vrata-admin-token": "test-admin-token"
    },
    data: {
      tenantId: "demo-tenant",
      templateId: "meeting-room-basic",
      name: "Office Scene Room",
      sceneBundleUrl: officeSceneBundleUrl
    }
  });
  expect(officeRoomResponse.ok()).toBeTruthy();
  const officeRoom = (await officeRoomResponse.json()) as { roomLink: string; roomId: string };

  const hallPage = await browser.newPage();
  const officePage = await browser.newPage();

  await hallPage.goto(hallRoom.roomLink);
  await officePage.goto(officeRoom.roomLink);
  await hallPage.waitForTimeout(3000);
  await officePage.waitForTimeout(3000);

  await expect(hallPage.locator("#branding-line")).toContainText("Scene: The Hall V1");
  await expect(officePage.locator("#branding-line")).toContainText("Scene: The Office V1");

  const hallDebug = await hallPage.evaluate(() => (window as Window & { __VRATA_DEBUG__?: { sceneBundleState?: string; sceneBundleUrl?: string; localPosition?: { x: number; z: number } } }).__VRATA_DEBUG__);
  const officeDebug = await officePage.evaluate(() => (window as Window & { __VRATA_DEBUG__?: { sceneBundleState?: string; sceneBundleUrl?: string; localPosition?: { x: number; z: number } } }).__VRATA_DEBUG__);

  expect(hallDebug?.sceneBundleState).toBe("loaded");
  expect(officeDebug?.sceneBundleState).toBe("loaded");
  expect(hallDebug?.sceneBundleUrl).toBe(hallSceneBundleUrl);
  expect(officeDebug?.sceneBundleUrl).toBe(officeSceneBundleUrl);

  await hallPage.close();
  await officePage.close();
});

test("real uploaded scene bundles drive manifest media surfaces and fallback defaults", async ({ page, request }) => {
  const bundleId = `media-surfaces-${Date.now()}`;
  const version = "v1";
  const gltf = {
    asset: { version: "2.0" },
    scene: 0,
    scenes: [{ nodes: [0] }],
    nodes: [{ mesh: 0 }],
    meshes: [{
      primitives: [{
        attributes: { POSITION: 0 },
        indices: 1
      }]
    }],
    buffers: [{
      uri: "data:application/octet-stream;base64,AACAvwAAAAAAAAAAAACAPwAAAAAAAAAAAAAAAAAAAEAAAAAAAAABAAIAAAA=",
      byteLength: 44
    }],
    bufferViews: [{
      buffer: 0,
      byteOffset: 0,
      byteLength: 36,
      target: 34962
    }, {
      buffer: 0,
      byteOffset: 36,
      byteLength: 6,
      target: 34963
    }],
    accessors: [{
      bufferView: 0,
      componentType: 5126,
      count: 3,
      type: "VEC3",
      min: [-1, 0, 0],
      max: [1, 2, 0]
    }, {
      bufferView: 1,
      componentType: 5123,
      count: 3,
      type: "SCALAR",
      min: [0],
      max: [2]
    }]
  };
  const injectedSurfaces = [{
    surfaceId: "debug-main",
    representation: "platform-runtime-plane",
    position: { x: -3.4, y: 1.55, z: 0.15 },
    yaw: Math.PI / 2,
    widthM: 3.2,
    heightM: 1.8,
    pixelDimensions: { width: 1920, height: 1080 },
    frontFace: "local-positive-z",
    input: { enabled: true, maxDistanceM: 0.05 }
  }, {
    surfaceId: "whiteboard-wall",
    representation: "platform-runtime-plane",
    position: { x: 3.4, y: 1.5, z: 0.5 },
    yaw: -Math.PI / 2,
    widthM: 2.4,
    heightM: 1.25,
    pixelDimensions: { width: 1920, height: 1000 },
    frontFace: "local-positive-z",
    input: { enabled: true, maxDistanceM: 0.05 }
  }];
  const uploadBundle = async (targetBundleId: string, manifest: Record<string, unknown>): Promise<string> => {
    const uploadResponse = await request.post("/api/scene-bundles/uploads", {
      headers: { "x-vrata-admin-token": e2eAdminToken },
      multipart: {
        bundleId: targetBundleId,
        version,
        bundle: {
          name: `${targetBundleId}.zip`,
          mimeType: "application/zip",
          buffer: createStoredZip({
            "scene.json": `${JSON.stringify(manifest, null, 2)}\n`,
            "scene.gltf": `${JSON.stringify(gltf)}\n`
          })
        }
      }
    });
    expect(uploadResponse.status()).toBe(201);
    const uploaded = await uploadResponse.json() as {
      publicUrl: string;
      validation?: { issues?: Array<{ severity: string }> };
    };
    expect(uploaded.validation?.issues?.filter((issue) => issue.severity === "error") ?? []).toEqual([]);
    return e2eRoomLink(uploaded.publicUrl);
  };
  const baseManifest = {
    schemaVersion: 1,
    source: "runtime-e2e",
    glbPath: "scene.gltf",
    spawnPoints: [{ id: "main", position: { x: 0, y: 0, z: 4 } }]
  };
  const fallbackBundleId = `${bundleId}-fallback`;
  const sceneBundleUrl = await uploadBundle(bundleId, {
    ...baseManifest,
    sceneId: bundleId,
    label: "Media Surface Fixture",
    mediaSurfaces: injectedSurfaces
  });
  const fallbackSceneBundleUrl = await uploadBundle(fallbackBundleId, {
    ...baseManifest,
    sceneId: fallbackBundleId,
    label: "Fallback Media Surface Fixture"
  });
  const injectedRoom = await createAvatarRoom(request, "Manifest Media Surface Room", sceneBundleUrl);
  const fallbackRoom = await createAvatarRoom(request, "Default Media Surface Room", fallbackSceneBundleUrl);

  await page.goto(`${e2eRoomLink(injectedRoom.roomLink)}?debug=1&role=host`, { waitUntil: "domcontentloaded" });

  type SurfaceSnapshot = {
    surfaceId: string;
    widthM: number;
    heightM: number;
    widthPx: number;
    heightPx: number;
    inputEnabled: boolean;
    maxDistanceM: number;
    position: { x: number; y: number; z: number };
    yaw: number;
    manifestPosition: { x: number; y: number; z: number } | null;
    manifestYaw: number | null;
    worldPosition: { x: number; y: number; z: number };
    worldYaw: number;
  };
  await expect.poll(async () => page.evaluate(() => {
    const debug = (window as Window & {
      __VRATA_DEBUG__?: {
        sceneBundleState?: string;
        mediaObjects?: {
          surfaces?: SurfaceSnapshot[];
          physicalSurfaceIdsWithoutLogicalState?: string[];
          logicalSurfaceIdsWithoutPhysicalView?: string[];
          unrenderedObjectIds?: string[];
          lastRuntimeResetSurfaceIds?: string[];
          lastRuntimeResetSurfaceIdsWithCachedRuntimes?: string[];
        };
      };
    }).__VRATA_DEBUG__;
    return {
      state: debug?.sceneBundleState ?? null,
      physicalWithoutLogical: debug?.mediaObjects?.physicalSurfaceIdsWithoutLogicalState ?? [],
      logicalWithoutPhysical: debug?.mediaObjects?.logicalSurfaceIdsWithoutPhysicalView ?? [],
      unrenderedObjectIds: debug?.mediaObjects?.unrenderedObjectIds ?? [],
      resetSurfaceIds: debug?.mediaObjects?.lastRuntimeResetSurfaceIds ?? [],
      cachedRuntimeResetSurfaceIds: debug?.mediaObjects?.lastRuntimeResetSurfaceIdsWithCachedRuntimes ?? [],
      surfaces: (debug?.mediaObjects?.surfaces ?? []).map((surface) => ({
        surfaceId: surface.surfaceId,
        widthM: surface.widthM,
        heightM: surface.heightM,
        widthPx: surface.widthPx,
        heightPx: surface.heightPx,
        inputEnabled: surface.inputEnabled,
        maxDistanceM: surface.maxDistanceM,
        position: surface.position,
        yaw: surface.yaw,
        manifestPosition: surface.manifestPosition,
        manifestYaw: surface.manifestYaw,
        worldPosition: surface.worldPosition,
        worldYaw: surface.worldYaw
      }))
    };
  }), {
    timeout: 20000,
    intervals: [250, 500, 1000]
  }).toEqual({
    state: "loaded",
    physicalWithoutLogical: [],
    logicalWithoutPhysical: ["laptop-screen"],
    unrenderedObjectIds: [],
    resetSurfaceIds: ["laptop-screen", "debug-main", "whiteboard-wall"],
    cachedRuntimeResetSurfaceIds: [],
    surfaces: [{
      surfaceId: "debug-main",
      widthM: 3.2,
      heightM: 1.8,
      widthPx: 1920,
      heightPx: 1080,
      inputEnabled: true,
      maxDistanceM: 0.05,
      position: { x: -3.4, y: 1.55, z: 0.15 },
      yaw: Math.PI / 2,
      manifestPosition: { x: -3.4, y: 1.55, z: 0.15 },
      manifestYaw: Math.PI / 2,
      worldPosition: { x: -3.4, y: 1.55, z: 0.15 },
      worldYaw: Number((Math.PI / 2).toFixed(3))
    }, {
      surfaceId: "whiteboard-wall",
      widthM: 2.4,
      heightM: 1.25,
      widthPx: 1920,
      heightPx: 1000,
      inputEnabled: true,
      maxDistanceM: 0.05,
      position: { x: 3.4, y: 1.5, z: 0.5 },
      yaw: -Math.PI / 2,
      manifestPosition: { x: 3.4, y: 1.5, z: 0.5 },
      manifestYaw: -Math.PI / 2,
      worldPosition: { x: 3.4, y: 1.5, z: 0.5 },
      worldYaw: Number((-Math.PI / 2).toFixed(3))
    }]
  });

  const physicalResults = await page.evaluate(() => {
    const api = (window as Window & {
      __VRATA_TEST__?: {
        selectMediaSurface(surfaceId: string): boolean;
        getMediaSurfaceWorldPosition(surfaceId: string, u: number, v: number): { x: number; y: number; z: number } | null;
        resolveMediaSurfaceRayHit(origin: { x: number; y: number; z: number }, direction: { x: number; y: number; z: number }): { surfaceId: string; distanceM: number | null } | null;
      };
    }).__VRATA_TEST__;
    return {
      westCenter: api?.getMediaSurfaceWorldPosition("debug-main", 0.5, 0.5) ?? null,
      eastCenter: api?.getMediaSurfaceWorldPosition("whiteboard-wall", 0.5, 0.5) ?? null,
      laptopCenter: api?.getMediaSurfaceWorldPosition("laptop-screen", 0.5, 0.5) ?? null,
      laptopSelected: api?.selectMediaSurface("laptop-screen") ?? false,
      remoteRayHit: api?.resolveMediaSurfaceRayHit(
        { x: 0, y: 1.55, z: 0.15 },
        { x: -1, y: 0, z: 0 }
      ) ?? null
    };
  });
  expect(physicalResults).toEqual({
    westCenter: { x: -3.4, y: 1.55, z: 0.15 },
    eastCenter: { x: 3.4, y: 1.5, z: 0.5 },
    laptopCenter: null,
    laptopSelected: false,
    remoteRayHit: { surfaceId: "debug-main", distanceM: 3.4 }
  });

  expect(await page.evaluate(() => {
    const api = (window as Window & {
      __VRATA_TEST__?: { getMediaCanvasRuntimeKinds(surfaceId: string): string[] };
    }).__VRATA_TEST__;
    return {
      debugMain: api?.getMediaCanvasRuntimeKinds("debug-main") ?? [],
      whiteboardWall: api?.getMediaCanvasRuntimeKinds("whiteboard-wall") ?? []
    };
  })).toEqual({ debugMain: [], whiteboardWall: [] });

  expect(await page.evaluate(() => (window as Window & {
    __VRATA_TEST__?: { selectMediaSurface(surfaceId: string): boolean };
  }).__VRATA_TEST__?.selectMediaSurface("whiteboard-wall") ?? false)).toBe(true);
  await openMeetingPanel(page, "board");
  await expect(page.locator("#start-whiteboard")).toBeEnabled();
  await page.click("#start-whiteboard");
  await expect.poll(async () => page.evaluate(() => (window as Window & {
    __VRATA_TEST__?: { getMediaSurfaceRuntimePixelDimensions(surfaceId: string): { width: number; height: number } | null };
  }).__VRATA_TEST__?.getMediaSurfaceRuntimePixelDimensions("whiteboard-wall") ?? null), {
    timeout: 10000,
    intervals: [250, 500, 1000]
  }).toEqual({ width: 1920, height: 1000 });
  expect(await page.evaluate(() => (window as Window & {
    __VRATA_TEST__?: { getMediaCanvasRuntimeKinds(surfaceId: string): string[] };
  }).__VRATA_TEST__?.getMediaCanvasRuntimeKinds("whiteboard-wall") ?? [])).toEqual(["whiteboard"]);

  await page.goto(`${e2eRoomLink(fallbackRoom.roomLink)}?debug=1&role=host`);
  await expect.poll(async () => page.evaluate(() => {
    const debug = (window as Window & {
      __VRATA_DEBUG__?: {
        sceneBundleState?: string;
        mediaObjects?: {
          physicalSurfaceIdsWithoutLogicalState?: string[];
          logicalSurfaceIdsWithoutPhysicalView?: string[];
          surfaces?: Array<{
            surfaceId: string;
            widthM: number;
            heightM: number;
            widthPx: number;
            heightPx: number;
            inputEnabled: boolean;
            maxDistanceM: number;
            position: { x: number; y: number; z: number };
            yaw: number;
            manifestFormat: string;
          }>;
        };
      };
    }).__VRATA_DEBUG__;
    return {
      state: debug?.sceneBundleState ?? null,
      physicalWithoutLogical: debug?.mediaObjects?.physicalSurfaceIdsWithoutLogicalState ?? [],
      logicalWithoutPhysical: debug?.mediaObjects?.logicalSurfaceIdsWithoutPhysicalView ?? [],
      surfaces: debug?.mediaObjects?.surfaces?.map((surface) => ({
        surfaceId: surface.surfaceId,
        widthM: surface.widthM,
        heightM: surface.heightM,
        widthPx: surface.widthPx,
        heightPx: surface.heightPx,
        inputEnabled: surface.inputEnabled,
        maxDistanceM: surface.maxDistanceM,
        position: surface.position,
        yaw: surface.yaw,
        manifestFormat: surface.manifestFormat
      })) ?? []
    };
  }), {
    timeout: 20000,
    intervals: [250, 500, 1000]
  }).toEqual({
    state: "loaded",
    physicalWithoutLogical: [],
    logicalWithoutPhysical: [],
    surfaces: [{
      surfaceId: "debug-main",
      widthM: 5.8,
      heightM: 3.3,
      widthPx: 1920,
      heightPx: 1080,
      inputEnabled: true,
      maxDistanceM: 0.06,
      position: { x: 0, y: 2.2, z: -6.6 },
      yaw: 0,
      manifestFormat: "default"
    }, {
      surfaceId: "whiteboard-wall",
      widthM: 3.2,
      heightM: 2,
      widthPx: 1920,
      heightPx: 1080,
      inputEnabled: true,
      maxDistanceM: 0.06,
      position: { x: -4.6, y: 2, z: -5.8 },
      yaw: 0.18,
      manifestFormat: "default"
    }, {
      surfaceId: "laptop-screen",
      widthM: 1.9,
      heightM: 1.1,
      widthPx: 1280,
      heightPx: 720,
      inputEnabled: true,
      maxDistanceM: 0.06,
      position: { x: 3.7, y: 1.45, z: -4.2 },
      yaw: -0.28,
      manifestFormat: "default"
    }]
  });
});

test("@private-assets two rooms load two different real SenseTower scene assets", async ({ browser, request }) => {
  const hallRoomResponse = await request.post("/api/rooms", {
    headers: {
      "x-vrata-admin-token": "test-admin-token"
    },
    data: {
      tenantId: "demo-tenant",
      templateId: "meeting-room-basic",
      name: "Sense Hall Room",
      sceneBundleUrl: "/assets/scenes/sense-hall2-v1/scene.json"
    }
  });
  expect(hallRoomResponse.ok()).toBeTruthy();
  const hallRoom = (await hallRoomResponse.json()) as { roomLink: string };

  const officeRoomResponse = await request.post("/api/rooms", {
    headers: {
      "x-vrata-admin-token": "test-admin-token"
    },
    data: {
      tenantId: "demo-tenant",
      templateId: "meeting-room-basic",
      name: "Sense Office Room",
      sceneBundleUrl: "/assets/scenes/sense-office-v1/scene.json"
    }
  });
  expect(officeRoomResponse.ok()).toBeTruthy();
  const officeRoom = (await officeRoomResponse.json()) as { roomLink: string };

  const hallPage = await browser.newPage();
  const officePage = await browser.newPage();

  await hallPage.goto(hallRoom.roomLink);
  await officePage.goto(officeRoom.roomLink);
  await hallPage.waitForTimeout(5000);
  await officePage.waitForTimeout(5000);

  await expect(hallPage.locator("#branding-line")).toContainText("Scene: SenseTower Hall");
  await expect(officePage.locator("#branding-line")).toContainText("Scene: SenseTower Office");

  const hallDebug = await hallPage.evaluate(() => (window as Window & { __VRATA_DEBUG__?: { sceneBundleState?: string; sceneBundleUrl?: string } }).__VRATA_DEBUG__);
  const officeDebug = await officePage.evaluate(() => (window as Window & { __VRATA_DEBUG__?: { sceneBundleState?: string; sceneBundleUrl?: string } }).__VRATA_DEBUG__);

  expect(hallDebug?.sceneBundleState).toBe("loaded");
  expect(officeDebug?.sceneBundleState).toBe("loaded");
  expect(hallDebug?.sceneBundleUrl).toContain("/assets/scenes/sense-hall2-v1/scene.json");
  expect(officeDebug?.sceneBundleUrl).toContain("/assets/scenes/sense-office-v1/scene.json");

  await hallPage.close();
  await officePage.close();
});

test("@private-assets Livadia Nicholas II office scene loads with readable diagnostics", async ({ page, request }) => {
  const roomResponse = await request.post("/api/rooms", {
    headers: {
      "x-vrata-admin-token": "test-admin-token"
    },
    data: {
      tenantId: "demo-tenant",
      templateId: "meeting-room-basic",
      name: "Livadia Nicholas II Office Room",
      sceneBundleUrl: "/assets/scenes/livadia-nicholas-office-v1/scene.json"
    }
  });
  expect(roomResponse.ok()).toBeTruthy();
  const room = (await roomResponse.json()) as { roomLink: string };

  await page.goto(`${room.roomLink}?debug=1&scenefit=0`);

  const readSceneDebug = async () => {
    return page.evaluate(() => {
      const debug = (window as Window & {
        __VRATA_DEBUG__?: {
          sceneBundleState?: string;
          sceneDebug?: {
            label?: string | null;
            state?: string | null;
            failureReason?: string | null;
            spawnApplied?: boolean;
            meshCount?: number;
            triangleEstimate?: number;
            missingAssets?: string[];
            boundingBox?: { size?: { x?: number; y?: number; z?: number } } | null;
            screenshot?: {
              averageColor?: { r?: number; g?: number; b?: number; a?: number };
              darkPixelRatio?: number;
            } | null;
          };
        };
      }).__VRATA_DEBUG__;
      const scene = debug?.sceneDebug;
      const average = scene?.screenshot?.averageColor;
      const luminance = average ? ((average.r ?? 0) + (average.g ?? 0) + (average.b ?? 0)) / 3 : 0;
      return {
        sceneBundleState: debug?.sceneBundleState ?? null,
        label: scene?.label ?? null,
        state: scene?.state ?? null,
        failureReason: scene?.failureReason ?? null,
        spawnApplied: scene?.spawnApplied ?? false,
        missingAssetCount: scene?.missingAssets?.length ?? -1,
        meshCount: scene?.meshCount ?? 0,
        triangleEstimate: scene?.triangleEstimate ?? 0,
        bounds: scene?.boundingBox?.size ?? null,
        alpha: average?.a ?? 0,
        darkPixelRatio: scene?.screenshot?.darkPixelRatio ?? 1,
        averageLuminance: luminance
      };
    });
  };

  await expect.poll(readSceneDebug, {
    timeout: 20000,
    intervals: [1000, 2000, 3000]
  }).toMatchObject({
    sceneBundleState: "loaded",
    label: "Livadia Nicholas II Office",
    state: "loaded",
    failureReason: null,
    spawnApplied: true,
    missingAssetCount: 0
  });
  await expect.poll(async () => {
    const debug = await readSceneDebug();
    return {
      alphaReady: debug.alpha >= 250,
      brightnessReady: debug.averageLuminance >= 40,
      darkRatioReady: debug.darkPixelRatio <= 0.7
    };
  }, {
    timeout: 10000,
    intervals: [1000, 2000]
  }).toEqual({
    alphaReady: true,
    brightnessReady: true,
    darkRatioReady: true
  });
  const sceneDebug = await readSceneDebug();

  expect(sceneDebug.meshCount).toBeLessThanOrEqual(300);
  expect(sceneDebug.triangleEstimate).toBeLessThan(120000);
  expect(sceneDebug.bounds?.x ?? Number.POSITIVE_INFINITY).toBeLessThan(20);
  expect(sceneDebug.bounds?.y ?? Number.POSITIVE_INFINITY).toBeLessThan(6);
  expect(sceneDebug.bounds?.z ?? Number.POSITIVE_INFINITY).toBeLessThan(20);
  expect(sceneDebug.alpha).toBeGreaterThanOrEqual(250);
  expect(sceneDebug.darkPixelRatio).toBeLessThanOrEqual(0.7);
  expect(sceneDebug.averageLuminance).toBeGreaterThanOrEqual(40);
});

test("scene bundle diagnostics include render and geometry debug info", async ({ page, request }) => {
  const sceneBundleUrl = inlineSceneBundleUrl({
    sceneId: "debug-scene-fixture",
    label: "Debug Scene Fixture",
    color: [0.25, 0.6, 0.95],
    spawnYaw: Math.PI / 2,
    renderProfile: "neutral-pbr"
  });
  const roomResponse = await request.post("/api/rooms", {
    headers: {
      "x-vrata-admin-token": "test-admin-token"
    },
    data: {
      tenantId: "demo-tenant",
      templateId: "meeting-room-basic",
      name: "Debug Scene Room",
      sceneBundleUrl
    }
  });
  expect(roomResponse.ok()).toBeTruthy();
  const room = (await roomResponse.json()) as { roomId: string; roomLink: string };

  await page.goto(`${room.roomLink}?debug=1&scenefit=0`);

  await expect.poll(async () => {
    const diagnostics = await readDiagnostics<{
      items: Array<{
        note?: string;
        sceneDebug?: {
          state?: string;
          renderProfile?: string | null;
          spawnYaw?: number | null;
          renderProfileApplyMs?: number | null;
          meshCount?: number;
          geometryCount?: number;
          screenshot?: {
            width?: number;
            pixelSamples?: Array<unknown>;
            dataUrl?: string;
          };
        };
      }>;
    }>(request, room.roomId);
    const loaded = [...diagnostics.items].reverse().find((item) => item.note === "scene_bundle_loaded");
    return {
      state: loaded?.sceneDebug?.state ?? null,
      renderProfile: loaded?.sceneDebug?.renderProfile ?? null,
      spawnYaw: loaded?.sceneDebug?.spawnYaw ?? null,
      renderProfileApplyMeasured: (loaded?.sceneDebug?.renderProfileApplyMs ?? -1) >= 0,
      hasMeshes: (loaded?.sceneDebug?.meshCount ?? 0) > 0,
      hasGeometry: (loaded?.sceneDebug?.geometryCount ?? 0) > 0,
      hasScreenshot: (loaded?.sceneDebug?.screenshot?.width ?? 0) > 0,
      hasPixelSamples: (loaded?.sceneDebug?.screenshot?.pixelSamples?.length ?? 0) > 0,
      excludesDataUrl: loaded ? loaded.sceneDebug?.screenshot?.dataUrl === undefined : false
    };
  }, {
    timeout: 30000,
    intervals: [500, 1000, 2000]
  }).toEqual({
    state: "loaded",
    renderProfile: "neutral-pbr",
    spawnYaw: Math.PI / 2,
    renderProfileApplyMeasured: true,
    hasMeshes: true,
    hasGeometry: true,
    hasScreenshot: true,
    hasPixelSamples: true,
    excludesDataUrl: true
  });

  const localYaw = await page.evaluate(() => (window as Window & {
    __VRATA_DEBUG__?: { localPose?: { root?: { yaw?: number } } };
  }).__VRATA_DEBUG__?.localPose?.root?.yaw ?? null);
  expect(localYaw).toBeCloseTo(Math.PI / 2, 3);
});

test("@private-assets avatar-enabled hall room supports interaction ray teleport, sit, switch and teleport exit", async ({ page, request }) => {
  const room = await createAvatarHallRoom(request, "Avatar Hall Interaction Room");

  await page.goto(`${room.roomLink}?debug=1`);
  await waitForHallInteractionReady(page);

  expect(await page.evaluate(() => (window as Window & {
    __VRATA_TEST__?: { claimSeatById: (seatId: string) => boolean };
  }).__VRATA_TEST__?.claimSeatById("hall-seat-a") ?? false)).toBeTruthy();

  await expect.poll(async () => {
    const debug = await readInteractionDebug(page);
    return {
      currentSeatId: debug?.currentSeatId ?? null,
      occupiedByLocal: (debug?.seatOccupancy?.["hall-seat-a"] ?? null) === debug?.participantId
    };
  }, {
    timeout: 15000,
    intervals: [1000, 2000, 3000]
  }).toEqual({
    currentSeatId: "hall-seat-a",
    occupiedByLocal: true
  });

  expect(await page.evaluate(() => (window as Window & {
    __VRATA_TEST__?: { claimSeatById: (seatId: string) => boolean };
  }).__VRATA_TEST__?.claimSeatById("hall-seat-b") ?? false)).toBeTruthy();

  await expect.poll(async () => {
    const debug = await readInteractionDebug(page);
    return {
      currentSeatId: debug?.currentSeatId ?? null,
      seatAOccupied: Boolean(debug?.seatOccupancy?.["hall-seat-a"]),
      seatBOccupiedByLocal: (debug?.seatOccupancy?.["hall-seat-b"] ?? null) === debug?.participantId
    };
  }, {
    timeout: 15000,
    intervals: [1000, 2000, 3000]
  }).toEqual({
    currentSeatId: "hall-seat-b",
    seatAOccupied: false,
    seatBOccupiedByLocal: true
  });

  expect(await page.evaluate(() => (window as Window & {
    __VRATA_TEST__?: { teleportToFloor: (x: number, z: number) => boolean };
  }).__VRATA_TEST__?.teleportToFloor(0, -4) ?? false)).toBeTruthy();

  await expect.poll(async () => {
    const debug = await readInteractionDebug(page);
    return {
      currentSeatId: debug?.currentSeatId ?? null,
      seatBOccupied: Boolean(debug?.seatOccupancy?.["hall-seat-b"]),
      localPositionZ: Number((debug?.localPosition?.z ?? 0).toFixed(1))
    };
  }, {
    timeout: 15000,
    intervals: [1000, 2000, 3000]
  }).toEqual({
    currentSeatId: null,
    seatBOccupied: false,
    localPositionZ: -4
  });
});

test.fixme("@private-assets avatar-enabled hall room restores seated state after forced room-state reconnect", async ({ browser, request }) => {
  const room = await createAvatarHallRoom(request, "Avatar Hall Reconnect Seating Room");
  const pageA = await browser.newPage();
  const pageB = await browser.newPage();

  try {
    await pageA.goto(`${room.roomLink}?debug=1&roomstatedelay=100&roomstatemaxdelay=100`);
    await pageB.goto(`${room.roomLink}?debug=1&bot=line&roomstatedelay=100&roomstatemaxdelay=100`);
    await waitForHallInteractionReady(pageA);
    await waitForHallInteractionReady(pageB);

    expect(await pageA.evaluate(() => (window as Window & {
      __VRATA_TEST__?: { claimSeatById: (seatId: string) => boolean };
    }).__VRATA_TEST__?.claimSeatById("hall-seat-a") ?? false)).toBeTruthy();

    await expect.poll(async () => {
      const debugA = await readInteractionDebug(pageA);
      return {
        localSeat: debugA?.currentSeatId ?? null,
        localOccupiedBySelf: (debugA?.seatOccupancy?.["hall-seat-a"] ?? null) === debugA?.participantId
      };
    }, {
      timeout: 15000,
      intervals: [1000, 2000, 3000]
    }).toEqual({
      localSeat: "hall-seat-a",
      localOccupiedBySelf: true
    });

    await pageA.evaluate(() => {
      (window as Window & { __VRATA_TEST__?: { forceRoomStateReconnect?: () => void } }).__VRATA_TEST__?.forceRoomStateReconnect?.();
    });

    await expect.poll(async () => {
      const [debugA, debugB] = await Promise.all([readInteractionDebug(pageA), readInteractionDebug(pageB)]);
      return {
        reconnected: debugA?.roomStateConnected ?? false,
        localSeat: debugA?.currentSeatId ?? null,
        localOccupiedBySelf: (debugA?.seatOccupancy?.["hall-seat-a"] ?? null) === debugA?.participantId,
        remoteSeesSeat: Boolean(debugB?.seatOccupancy?.["hall-seat-a"]),
        remoteMatchesLocalOccupant: (debugA?.seatOccupancy?.["hall-seat-a"] ?? null) === (debugB?.seatOccupancy?.["hall-seat-a"] ?? null)
      };
    }, {
      timeout: 20000,
      intervals: [1000, 2000, 3000]
    }).toEqual({
      reconnected: true,
      localSeat: "hall-seat-a",
      localOccupiedBySelf: true,
      remoteSeesSeat: true,
      remoteMatchesLocalOccupant: true
    });
  } finally {
    await pageA.close();
    await pageB.close();
  }
});

test("room creation API is unauthorized without identity", async ({ request }) => {
  const response = await request.post("/api/rooms", {
    data: {
      tenantId: "demo-tenant",
      templateId: "showroom-basic",
      name: "Forbidden Room"
    }
  });
  expect(response.status()).toBe(401);
  const payload = await response.json();
  expect(payload.reason).toBe("missing_identity");
});

test("room creation API rejects invalid template even with admin token", async ({ request }) => {
  const response = await request.post("/api/rooms", {
    headers: {
      "x-vrata-admin-token": "test-admin-token"
    },
    data: {
      tenantId: "demo-tenant",
      templateId: "bad-template",
      name: "Invalid Room"
    }
  });
  expect(response.status()).toBe(400);
  const payload = await response.json();
  expect(payload.error).toBe("unknown_template");
});

test("diagnostics capture multi-client remote visibility", async ({ browser, request }) => {
  const pageA = await browser.newPage();
  const pageB = await browser.newPage();

  const roomResponse = await request.post("/api/rooms", {
    headers: {
      "x-vrata-admin-token": "test-admin-token"
    },
    data: {
      tenantId: "demo-tenant",
      templateId: "meeting-room-basic",
      name: "Avatar Remote Diagnostics Room",
      avatarConfig: {
        avatarsEnabled: true,
        avatarCatalogUrl: "/assets/avatars/catalog.v1.json",
        avatarQualityProfile: "desktop-standard",
        avatarFallbackCapsulesEnabled: true,
        avatarSeatsEnabled: false
      }
    }
  });
  expect(roomResponse.ok()).toBeTruthy();
  const room = (await roomResponse.json()) as { roomId: string; roomLink: string };

  await pageA.goto(`${room.roomLink}?debug=1`);
  await pageB.goto(`${room.roomLink}?bot=line&debug=1`);
  await pageA.waitForTimeout(5000);
  await pageB.waitForTimeout(5000);

  const diagnostics = await readDiagnostics<{
    items: Array<{
      participantId: string;
      remoteAvatarCount: number;
      remoteAvatarReliableCount?: number;
      remoteAvatarPoseCount?: number;
      remoteTargets: Array<{ id: string }>;
      remoteAvatarReliableStates?: Array<{ participantId: string; avatarId: string }>;
      remoteAvatarPoseFrames?: Array<{ participantId: string; seq: number }>;
      remoteAvatarParticipants?: Array<{
        participantId: string;
        presenceSeen: boolean;
        hasReliableState: boolean;
        hasPoseFrame: boolean;
        leftHandVisible: boolean;
        rightHandVisible: boolean;
      }>;
    }>;
  }>(request, room.roomId);

  expect(diagnostics.items.some((item) => item.remoteAvatarCount >= 1)).toBeTruthy();
  expect(diagnostics.items.some((item) => item.remoteTargets.length >= 1)).toBeTruthy();
  expect(diagnostics.items.some((item) => Array.isArray(item.remoteAvatarReliableStates))).toBeTruthy();
  expect(diagnostics.items.some((item) => Array.isArray(item.remoteAvatarPoseFrames))).toBeTruthy();

  await pageA.close();
  await pageB.close();
});

test("control plane creates a room through the browser UI", async ({ page }) => {
  const roomSlug = `control-plane-room-${Date.now()}`;
  await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
  await page.goto("/control-plane");
  await expect(page.locator("#template-detail")).not.toContainText("Select a template to inspect details");
  await page.fill("#admin-token-input", "test-admin-token");
  await page.fill("#room-name-input", "Control Plane Room");
  await page.fill("#room-slug-input", roomSlug);
  await page.selectOption("#template-select", "showroom-basic");
  await expect(page.locator("#template-detail")).toContainText("showroom-basic");
  await expect(page.locator("#room-preview")).toContainText(roomSlug);
  await expect(page.locator("#room-preview")).toContainText("fallback scene");
  await page.click("#create-room");
  await expect(page.locator("#publish-status")).toContainText("published");
  await expect(page.locator("#room-link")).not.toHaveText("");
  const href = await page.locator("#room-link").getAttribute("href");
  expect(href).toContain(`/rooms/${roomSlug}`);
  await page.click("#copy-room-link");
  await expect(page.locator("#publish-status")).toContainText("room-url-copied");
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toContain(`/rooms/${roomSlug}`);
  await expect(page.locator("#rooms-list li").first()).toContainText("Control Plane Room");
  await page.locator("#rooms-list button").first().click();
  await expect(page.locator("#room-detail")).toContainText("Control Plane Room");
  await expect(page.locator("#room-detail")).toContainText('"manifest"');
  await expect(page.locator("#room-detail")).toContainText('"diagnostics"');
});

test("control plane verifies admin session and toggles disabled room access", async ({ page, request }) => {
  const roomSlug = `disabled-ui-room-${Date.now()}`;
  await page.goto("/control-plane");

  await expect(page.locator("#create-room")).toBeHidden();
  await page.fill("#admin-token-input", "bad-token");
  await page.click("#apply-admin-token");
  await expect(page.locator("#dashboard-auth-status")).toContainText("not verified");
  await expect(page.locator("#create-room")).toBeHidden();

  await page.fill("#admin-token-input", e2eAdminToken);
  await page.click("#apply-admin-token");
  await expect(page.locator("#dashboard-auth-status")).toContainText("authorized");
  await expect(page.locator("#create-room")).toBeVisible();

  await page.fill("#room-name-input", "Disabled UI Room");
  await page.fill("#room-slug-input", roomSlug);
  await page.click("#create-room");
  await expect(page.locator("#publish-status")).toContainText("published");
  const roomHref = await page.locator("#room-link").getAttribute("href");
  expect(roomHref).toBeTruthy();

  await expect(page.locator("#disable-room")).toBeVisible();
  await page.click("#disable-room");
  await expect(page.locator("#publish-status")).toContainText("room-disabled");
  await expect(page.locator("#enable-room")).toBeVisible();
  await expect(page.locator("#rooms-list")).toContainText("Disabled UI Room");
  await expect(page.locator("#rooms-list")).toContainText("status:disabled");
  await expect(page.locator("#room-detail")).toContainText('"status": "disabled"');
  await expect(page.locator("#room-detail")).toContainText('"disabled": true');

  const disabledTokenResponse = await request.post("/api/tokens/state", {
    data: { roomId: roomSlug, participantId: "disabled-ui-guest", displayName: "Disabled UI Guest" }
  });
  expect(disabledTokenResponse.status()).toBe(403);
  expect((await disabledTokenResponse.json()).reason).toBe("room_disabled");

  const disabledManifestResponse = await request.get(`/api/rooms/${roomSlug}/manifest`);
  expect(disabledManifestResponse.status()).toBe(403);
  expect((await disabledManifestResponse.json()).reason).toBe("room_disabled");

  const runtimePage = await page.context().newPage();
  try {
    await runtimePage.goto(e2eRoomLink(String(roomHref)));
    await expect(runtimePage.locator("#status-line")).toContainText("Access denied: room disabled");
  } finally {
    await runtimePage.close();
  }

  await page.click("#enable-room");
  await expect(page.locator("#publish-status")).toContainText("room-enabled");
  await expect(page.locator("#disable-room")).toBeVisible();
  await expect(page.locator("#room-detail")).toContainText('"status": "active"');
  await expect(page.locator("#room-detail")).toContainText('"disabled": false');

  const enabledTokenResponse = await request.post("/api/tokens/state", {
    data: { roomId: roomSlug, participantId: "enabled-ui-guest", displayName: "Enabled UI Guest" }
  });
  expect(enabledTokenResponse.ok()).toBeTruthy();
});

test("control plane shows duplicate room slug validation", async ({ page }) => {
  const roomSlug = `duplicate-room-${Date.now()}`;
  await page.goto("/control-plane");
  await page.fill("#admin-token-input", "test-admin-token");
  await page.fill("#room-name-input", "Duplicate Room One");
  await page.fill("#room-slug-input", roomSlug);
  await page.click("#create-room");
  await expect(page.locator("#publish-status")).toContainText("published");

  await page.click("#new-room");
  await page.fill("#room-name-input", "Duplicate Room Two");
  await page.fill("#room-slug-input", roomSlug);
  await expect(page.locator("#room-validation-message")).toContainText("already exists");
  await page.click("#create-room");
  await expect(page.locator("#publish-status")).toContainText("failed:room_slug_conflict");
});

test("control plane creates a private room and auto-generates an invite", async ({ page }) => {
  const roomSlug = `private-ui-room-${Date.now()}`;
  await page.goto("/control-plane");
  await page.fill("#admin-token-input", "test-admin-token");
  await page.fill("#room-name-input", "Private UI Room");
  await page.fill("#room-slug-input", roomSlug);
  await page.selectOption("#room-visibility-select", "private");
  await expect(page.locator("#room-preview")).toContainText('"visibility": "private"');
  await page.click("#create-room");
  await expect(page.locator("#publish-status")).toContainText("published-invite-created");
  await expect(page.locator("#invite-link")).toContainText(`/rooms/${roomSlug}?invite=`);
  const inviteHref = await page.locator("#invite-link").getAttribute("href");
  expect(inviteHref).toBeTruthy();
  await page.goto(e2eRoomLink(String(inviteHref)));
  await completeGuestOnboarding(page, "Private UI Guest");
  await expect(page.locator("#status-line")).toContainText("Joined as Private UI Guest", { timeout: 30000 });
});

test("control plane remembers admin token locally", async ({ page }) => {
  await page.goto("/control-plane");
  await page.fill("#admin-token-input", "test-admin-token");
  await page.fill("#room-name-input", "Remembered Token Room");
  await page.click("#create-room");
  await expect(page.locator("#publish-status")).toContainText("published");
  await page.reload();
  await expect(page.locator("#admin-token-input")).toHaveValue("test-admin-token");
});

test("control plane can create tenant and use it for new room", async ({ page }) => {
  await page.goto("/control-plane");
  await page.fill("#admin-token-input", "test-admin-token");
  await page.fill("#tenant-name-input", "E2E Tenant");
  await page.click("#create-tenant");
  await expect(page.locator("#publish-status")).toContainText("published");
  await expect(page.locator("#tenants-list")).toContainText("E2E Tenant");
  await expect(page.locator("#tenant-select")).toContainText("E2E Tenant");
  await page.reload();
  await expect(page.locator("#room-filter-tenant")).toContainText("E2E Tenant");
  await page.fill("#admin-token-input", "test-admin-token");
  await page.fill("#room-name-input", "Tenant Room");
  await page.click("#create-room");
  await expect(page.locator("#publish-status")).toContainText("published");
  await expect(page.locator("#room-detail")).toContainText("Tenant Room");
  await expect(page.locator("#rooms-list")).toContainText("Tenant Room");
});

test("control plane can update and delete tenant without dependencies", async ({ page }) => {
  await page.goto("/control-plane");
  await page.fill("#admin-token-input", "test-admin-token");
  await page.fill("#tenant-name-input", "Mutable Tenant");
  await page.click("#create-tenant");
  await expect(page.locator("#publish-status")).toContainText("published");
  await expect(page.locator("#tenants-list")).toContainText("Mutable Tenant");
  await page.fill("#tenant-name-input", "Updated Tenant");
  await page.click("#update-tenant");
  await expect(page.locator("#publish-status")).toContainText("updated");
  await expect(page.locator("#tenants-list")).toContainText("Updated Tenant");
  await page.click("#delete-tenant");
  await expect(page.locator("#publish-status")).toContainText("deleted");
});

test("control plane blocks tenant delete when rooms depend on it", async ({ page }) => {
  await page.goto("/control-plane");
  await page.fill("#admin-token-input", "test-admin-token");
  await page.fill("#tenant-name-input", "Bound Tenant");
  await page.click("#create-tenant");
  await expect(page.locator("#publish-status")).toContainText("published");
  await page.fill("#room-name-input", "Bound Tenant Room");
  await page.click("#create-room");
  await expect(page.locator("#publish-status")).toContainText("published");
  await page.click("#delete-tenant");
  await expect(page.locator("#publish-status")).toContainText("failed");
});

test("control plane uploads asset metadata through the browser UI", async ({ page }) => {
  await page.goto("/control-plane");
  await page.fill("#admin-token-input", "test-admin-token");
  await page.fill("#asset-kind-input", "logo");
  await page.fill("#asset-url-input", "https://example.com/test-logo.glb");
  await page.fill("#asset-processed-url-input", "https://cdn.example.com/test-logo.glb");
  await page.click("#create-asset");
  await expect(page.locator("#publish-status")).toContainText("published");
  await expect(page.locator("#assets-list")).toContainText("https://example.com/test-logo.glb");
  await expect(page.locator("#assets-list")).toContainText("https://cdn.example.com/test-logo.glb");
  await expect(page.locator("#assets-list")).toContainText("validated");
});

test("control plane uploads and creates a room with selected scene bundle through the browser UI", async ({ page }, testInfo) => {
  const bundleId = `ui-upload-${Date.now()}`;
  const roomSlug = `uploaded-room-${Date.now()}`;
  const version = "v1";
  const zipPath = testInfo.outputPath("uploaded-scene-bundle.zip");
  const gltf = {
    asset: { version: "2.0" },
    scene: 0,
    scenes: [{ nodes: [0] }],
    nodes: [{ mesh: 0 }],
    meshes: [{
      primitives: [{
        attributes: { POSITION: 0 },
        indices: 1,
        material: 0
      }]
    }],
    materials: [{
      pbrMetallicRoughness: {
        baseColorFactor: [0.24, 0.55, 0.99, 1],
        metallicFactor: 0,
        roughnessFactor: 1
      },
      doubleSided: true
    }],
    buffers: [{
      uri: "data:application/octet-stream;base64,AACAvwAAAAAAAAAAAACAPwAAAAAAAAAAAAAAAAAAAEAAAAAAAAABAAIAAAA=",
      byteLength: 44
    }],
    bufferViews: [{
      buffer: 0,
      byteOffset: 0,
      byteLength: 36,
      target: 34962
    }, {
      buffer: 0,
      byteOffset: 36,
      byteLength: 6,
      target: 34963
    }],
    accessors: [{
      bufferView: 0,
      componentType: 5126,
      count: 3,
      type: "VEC3",
      min: [-1, 0, 0],
      max: [1, 2, 0]
    }, {
      bufferView: 1,
      componentType: 5123,
      count: 3,
      type: "SCALAR",
      min: [0],
      max: [2]
    }]
  };
  await writeFile(zipPath, createStoredZip({
    "scene.json": `${JSON.stringify({
      schemaVersion: 1,
      sceneId: bundleId,
      label: "UI Uploaded Scene",
      source: "runtime-e2e",
      glbPath: "scene.gltf",
      spawnPoints: [{ id: "main", position: { x: 0, y: 1.6, z: 4 } }],
      bounds: { width: 20, height: 8, depth: 20 },
      preview: "preview.webp",
      renderMode: "clean"
    }, null, 2)}\n`,
    "scene.gltf": `${JSON.stringify(gltf)}\n`,
    "preview.webp": Buffer.from("webp")
  }));

  await page.goto("/control-plane");
  await page.fill("#admin-token-input", "test-admin-token");
  await page.fill("#scene-bundle-id-input", bundleId);
  await page.fill("#scene-bundle-version-input", version);
  await page.setInputFiles("#scene-bundle-file-input", zipPath);
  await page.click("#create-scene-bundle-version");
  await expect(page.locator("#publish-status")).toContainText("scene-bundle-uploaded");
  await expect(page.locator("#scene-bundles-list")).toContainText(bundleId);
  await expect(page.locator("#scene-bundles-list")).toContainText("scene.gltf");

  await page.fill("#room-name-input", "Uploaded Scene Bundle Room");
  await page.fill("#room-slug-input", roomSlug);
  await expect(page.locator("#room-preview")).toContainText(bundleId);
  await page.click("#create-room");
  await expect(page.locator("#publish-status")).toContainText("published");

  const href = await page.locator("#room-link").getAttribute("href");
  expect(href).toBeTruthy();
  const roomUrl = new URL(e2eRoomLink(String(href)));
  roomUrl.searchParams.set("debug", "1");
  await page.goto(roomUrl.toString());
  const loadedDebug = await page.waitForFunction(() => {
    const debug = (window as Window & { __VRATA_DEBUG__?: { sceneBundleState?: string; sceneBundleUrl?: string } }).__VRATA_DEBUG__;
    return debug?.sceneBundleState === "loaded" ? debug : null;
  }, null, { timeout: 30000 });
  const debug = await loadedDebug.jsonValue() as { sceneBundleState?: string; sceneBundleUrl?: string };
  expect(debug.sceneBundleUrl).toContain(`/assets/uploaded-scene-bundles/scenes/${bundleId}/${version}/scene.json`);
});

test("control plane can update and delete asset without room dependencies", async ({ page }) => {
  await page.goto("/control-plane");
  await page.fill("#admin-token-input", "test-admin-token");
  await page.fill("#asset-kind-input", "logo");
  await page.fill("#asset-url-input", "https://example.com/mutable.glb");
  await page.click("#create-asset");
  await expect(page.locator("#publish-status")).toContainText("published");
  await page.locator('#assets-list button').filter({ hasText: 'https://example.com/mutable.glb' }).first().click();
  await page.fill("#asset-url-input", "https://example.com/updated.glb");
  await page.fill("#asset-processed-url-input", "https://cdn.example.com/updated.glb");
  await page.selectOption("#asset-status-select", "pending");
  await page.click("#update-asset");
  await expect(page.locator("#publish-status")).toContainText("updated");
  await expect(page.locator("#assets-list")).toContainText("https://example.com/updated.glb");
  await expect(page.locator("#assets-list")).toContainText("https://cdn.example.com/updated.glb");
  await expect(page.locator("#assets-list")).toContainText("pending");
  await page.click("#delete-asset");
  await expect(page.locator("#publish-status")).toContainText("deleted");
});

test("control plane blocks asset delete when attached to a room", async ({ page }) => {
  await page.goto("/control-plane");
  await page.fill("#admin-token-input", "test-admin-token");
  await page.fill("#asset-kind-input", "wall-graphic");
  await page.fill("#asset-url-input", "https://example.com/bound.glb");
  await page.click("#create-asset");
  await expect(page.locator("#publish-status")).toContainText("published");
  const assetValue = await page.locator('#asset-select option').filter({ hasText: 'wall-graphic: https://example.com/bound.glb' }).first().getAttribute('value');
  expect(assetValue).toBeTruthy();
  await page.selectOption('#asset-select', String(assetValue));
  await page.selectOption('#template-select', 'showroom-basic');
  await page.fill('#room-name-input', 'Room Using Asset');
  await page.click('#create-room');
  await expect(page.locator('#publish-status')).toContainText('published');
  await page.locator('#assets-list button').filter({ hasText: 'https://example.com/bound.glb' }).first().click();
  await page.click('#delete-asset');
  await expect(page.locator('#publish-status')).toContainText('failed');
});

test("control plane rejects invalid asset extension", async ({ page }) => {
  await page.goto("/control-plane");
  await page.fill("#admin-token-input", "test-admin-token");
  await page.fill("#asset-kind-input", "logo");
  await page.fill("#asset-url-input", "https://example.com/invalid.png");
  await page.click("#create-asset");
  await expect(page.locator("#publish-status")).toContainText("failed:unsupported_extension");
});

test("control plane can attach selected assets to a room", async ({ page }) => {
  await page.goto("/control-plane");
  await page.fill("#admin-token-input", "test-admin-token");
  await page.fill("#asset-kind-input", "wall-graphic");
  await page.fill("#asset-url-input", "https://example.com/wall.glb");
  await page.click("#create-asset");
  await expect(page.locator("#publish-status")).toContainText("published");
  const wallAssetValue = await page.locator('#asset-select option').filter({ hasText: 'wall-graphic: https://example.com/wall.glb' }).first().getAttribute('value');
  expect(wallAssetValue).toBeTruthy();
  await page.selectOption("#asset-select", String(wallAssetValue));
  await page.selectOption('#template-select', 'showroom-basic');
  await page.fill("#room-name-input", "Asset Attached Room");
  await page.click("#create-room");
  await expect(page.locator("#publish-status")).toContainText("published");
  await expect(page.locator("#rooms-list")).toContainText("assets:1");
  const href = await page.locator("#room-link").getAttribute("href");
  expect(href).toBeTruthy();
  await page.goto(String(href));
  await page.waitForTimeout(2000);
  await expect(page.locator("#branding-line")).toContainText("Attached assets: wall-graphic [validated]");
});

test("control plane blocks rejected asset attachment to room", async ({ page }) => {
  await page.goto("/control-plane");
  await page.fill("#admin-token-input", "test-admin-token");
  await page.fill("#asset-kind-input", "logo");
  await page.fill("#asset-url-input", "https://example.com/rejected.glb");
  await page.selectOption("#asset-status-select", "rejected");
  await page.click("#create-asset");
  await expect(page.locator("#publish-status")).toContainText("published");
  const rejectedAssetValue = await page.locator('#asset-select option').filter({ hasText: 'logo: https://example.com/rejected.glb' }).first().getAttribute('value');
  expect(rejectedAssetValue).toBeTruthy();
  await page.selectOption('#asset-select', String(rejectedAssetValue));
  await page.fill('#room-name-input', 'Rejected Asset Room');
  await page.click('#create-room');
  await expect(page.locator('#publish-status')).toContainText('failed:rejected_asset_not_attachable');
});

test("control plane blocks asset kinds that do not fit template slots", async ({ page }) => {
  await page.goto('/control-plane');
  await page.fill('#admin-token-input', 'test-admin-token');
  await page.fill('#asset-kind-input', 'hero-screen');
  await page.fill('#asset-url-input', 'https://example.com/hero.glb');
  await page.selectOption('#template-select', 'showroom-basic');
  await page.click('#create-asset');
  await expect(page.locator('#publish-status')).toContainText('published');
  const assetValue = await page.locator('#asset-select option').filter({ hasText: 'hero-screen: https://example.com/hero.glb' }).first().getAttribute('value');
  expect(assetValue).toBeTruthy();
  await page.selectOption('#asset-select', String(assetValue));
  await page.fill('#room-name-input', 'Wrong Slot Room');
  await page.click('#create-room');
  await expect(page.locator('#publish-status')).toContainText('failed:asset_kind_not_supported_by_template');
});

test("control plane can create themed room", async ({ page }) => {
  await page.goto("/control-plane");
  await page.fill("#admin-token-input", "test-admin-token");
  await page.fill("#room-name-input", "Themed Room");
  await page.fill("#primary-color-input", "#ff6b3d");
  await page.fill("#accent-color-input", "#132a46");
  await page.click("#create-room");
  await expect(page.locator("#publish-status")).toContainText("published");
  const href = await page.locator("#room-link").getAttribute("href");
  expect(href).toBeTruthy();
  await page.goto(String(href));
  await page.waitForTimeout(2000);
  await expect(page.locator("#room-name")).not.toHaveText("");
  await expect(page.locator("#branding-line")).toContainText(/Attached assets|No branded assets attached/);
});

test("control plane can disable voice and screen share for a room", async ({ page }) => {
  await page.goto("/control-plane");
  await page.fill("#admin-token-input", "test-admin-token");
  await page.fill("#room-name-input", "Feature Locked Room");
  await page.uncheck("#feature-voice-input");
  await page.uncheck("#feature-share-input");
  await page.click("#create-room");
  await expect(page.locator("#publish-status")).toContainText("published");
  const href = await page.locator("#room-link").getAttribute("href");
  expect(href).toBeTruthy();
  await page.goto(String(href));
  await page.waitForTimeout(2000);
  await expect(page.locator("#join-audio")).toBeDisabled();
  await expect(page.locator("#start-share")).toBeDisabled();
});

test("control plane can disable guest access for a room", async ({ page }) => {
  await page.goto("/control-plane");
  await page.fill("#admin-token-input", "test-admin-token");
  await page.fill("#room-name-input", "Members Only Room");
  await page.uncheck("#guest-access-input");
  await page.click("#create-room");
  await expect(page.locator("#publish-status")).toContainText("published");
  const href = await page.locator("#room-link").getAttribute("href");
  expect(href).toBeTruthy();
  await page.goto(String(href));
  await page.waitForTimeout(2000);
  await expect(page.locator("#guest-access-line")).toContainText("Guest access: members only");
});

test("control plane can update selected room settings", async ({ page }) => {
  await page.goto("/control-plane");
  await page.fill("#admin-token-input", "test-admin-token");
  await page.fill("#room-name-input", "Updatable Room");
  await page.click("#create-room");
  await expect(page.locator("#publish-status")).toContainText("published");
  await page.fill("#room-name-input", "Updated Room");
  await page.fill("#primary-color-input", "#22aa88");
  await page.click("#update-room");
  await expect(page.locator("#publish-status")).toContainText("updated");
  await expect(page.locator("#room-detail")).toContainText("Updated Room");
  await expect(page.locator("#room-detail")).toContainText("#22aa88");
});

test("control plane can create room with avatar config", async ({ page }) => {
  await page.goto("/control-plane");
  await page.fill("#admin-token-input", "test-admin-token");
  await page.fill("#room-name-input", "Avatar Config Room");
  await page.check("#avatar-enabled-input");
  await page.fill("#avatar-catalog-url-input", "/assets/avatars/catalog.v1.json");
  await page.selectOption("#avatar-quality-select", "xr");
  await page.check("#avatar-fallback-input");
  await page.check("#avatar-seats-input");
  await page.click("#create-room");
  await expect(page.locator("#publish-status")).toContainText("published");
  await expect(page.locator("#room-detail")).toContainText("avatarsEnabled");
  await expect(page.locator("#room-detail")).toContainText("catalog.v1.json");
  await expect(page.locator("#room-detail")).toContainText("\"avatarQualityProfile\": \"xr\"");
  const href = await page.locator("#room-link").getAttribute("href");
  expect(href).toBeTruthy();
  await page.goto(`${String(href)}?avatarsandbox=1&debug=1`);
  await page.waitForFunction(() => {
    const debug = (window as Window & {
      __VRATA_DEBUG__?: { avatarDebug?: { state?: string; presetCount?: number } };
    }).__VRATA_DEBUG__;
    return debug?.avatarDebug?.state === "loaded" && debug.avatarDebug?.presetCount === 10;
  });
});

test("control plane can update avatar config for selected room", async ({ page }) => {
  await page.goto("/control-plane");
  await page.fill("#admin-token-input", "test-admin-token");
  await page.fill("#room-name-input", "Avatar Update Room");
  await page.click("#create-room");
  await expect(page.locator("#publish-status")).toContainText("published");
  await page.check("#avatar-enabled-input");
  await page.fill("#avatar-catalog-url-input", "/assets/avatars/catalog.v1.json");
  await page.selectOption("#avatar-quality-select", "mobile-lite");
  await page.uncheck("#avatar-seats-input");
  await page.click("#update-room");
  await expect(page.locator("#publish-status")).toContainText("updated");
  await expect(page.locator("#room-detail")).toContainText("\"avatarsEnabled\": true");
  await expect(page.locator("#room-detail")).toContainText("\"avatarQualityProfile\": \"mobile-lite\"");
});

test("control plane can delete selected room", async ({ page }) => {
  await page.goto("/control-plane");
  await page.fill("#admin-token-input", "test-admin-token");
  await page.fill("#room-name-input", "Delete Me Room");
  await page.click("#create-room");
  await expect(page.locator("#publish-status")).toContainText("published");
  await expect(page.locator("#room-detail")).toContainText("Delete Me Room");
  await page.click("#delete-room");
  await expect(page.locator("#publish-status")).toContainText("deleted");
  await expect(page.locator("#room-detail")).toContainText("Select a room to inspect details");
});

test("mock screen share updates UI and diagnostics", async ({ page, request }) => {
  await page.goto("/rooms/demo-room?role=host&sharemock=1&debug=1");
  await openMeetingPanel(page, "present");
  await page.waitForFunction(() => {
    const button = document.querySelector<HTMLButtonElement>("#start-share");
    return Boolean(button && !button.disabled);
  });
  await page.click("#start-share");
  await page.waitForTimeout(2500);

  await expect(page.locator("#join-audio")).toBeEnabled();

  const debug = await page.evaluate(() => (window as Window & { __VRATA_DEBUG__?: { screenShareState: string } }).__VRATA_DEBUG__);
  expect(debug?.screenShareState).toBe("sharing");

  const diagnostics = await readDiagnostics<{ items: Array<{ note?: string; screenShareState?: string }> }>(request, "demo-room");
  expect(diagnostics.items.some((item) => item.note === "screenshare_mock_started")).toBeTruthy();

  await page.click("#stop-share");
  await page.waitForTimeout(1000);
  const debugAfter = await page.evaluate(() => (window as Window & { __VRATA_DEBUG__?: { screenShareState: string } }).__VRATA_DEBUG__);
  expect(debugAfter?.screenShareState).toBe("stopped");
});

test("fault-injected mic denied keeps room usable without audio", async ({ page, request }) => {
  test.setTimeout(120000);
  await page.goto("/rooms/demo-room?failaudio=mic_denied&debug=1");
  await expect(page.locator("#status-line")).toContainText("Joined as", { timeout: 30000 });
  await page.click("#join-audio");

  await expect(page.locator("#local-audio-status")).toContainText("Microphone blocked", { timeout: 30000 });

  const debug = await page.evaluate(() => (window as Window & {
    __VRATA_DEBUG__?: { issueCode?: string | null; degradedMode?: string; audioState?: string; lastReportId?: string | null; lastReportRequestId?: string | null };
  }).__VRATA_DEBUG__);
  expect(debug?.issueCode).toBe("mic_denied");
  expect(debug?.degradedMode).toBe("audio_unavailable");
  expect(debug?.audioState).toBe("degraded");

  await expect(page.locator("#report-line")).toContainText(/Report ID: rpt_/, { timeout: 30000 });
  await expect.poll(async () => {
    const reportDebug = await page.evaluate(() => (window as Window & {
      __VRATA_DEBUG__?: { lastReportId?: string | null; lastReportRequestId?: string | null };
    }).__VRATA_DEBUG__);
    return {
      reportIdReady: typeof reportDebug?.lastReportId === "string" && reportDebug.lastReportId.startsWith("rpt_"),
      requestIdReady: typeof reportDebug?.lastReportRequestId === "string" && reportDebug.lastReportRequestId.length > 0
    };
  }, {
    timeout: 30000,
    intervals: [500, 1000, 2000]
  }).toEqual({
    reportIdReady: true,
    requestIdReady: true
  });

  const diagnostics = await readDiagnostics<{ items: Array<{ note?: string; issueCode?: string; reportId?: string; requestId?: string }> }>(request, "demo-room");
  expect(diagnostics.items.some((item) => item.note === "mic_denied" && item.issueCode === "mic_denied" && item.reportId?.startsWith("rpt_") && item.requestId)).toBeTruthy();
});

test("fault-injected media network block explains WebRTC can fail while scene loads", async ({ page, request }) => {
  await page.addInitScript(() => {
    const capture = { calls: 0, activated: false, stream: null as MediaStream | null };
    (window as any).__faultNetworkCapture = capture;
    // Control only OS selection: the real action must capture before reaching
    // the intentionally broken media connection, even on headless Chromium.
    Object.defineProperty(navigator.mediaDevices, "getDisplayMedia", { configurable: true, value: async () => {
      capture.calls++; capture.activated = navigator.userActivation.isActive;
      const canvas = document.createElement("canvas"); canvas.width = 160; canvas.height = 90;
      canvas.getContext("2d")!.fillRect(0, 0, 160, 90);
      capture.stream = canvas.captureStream(1); return capture.stream;
    } });
  });
  await page.goto("/rooms/demo-room?role=host&failaudio=connection_failed&debug=1");
  await page.waitForTimeout(2500);
  await openMeetingPanel(page, "present");
  await page.click("#start-share");

  await expect(page.locator("#status-line")).toContainText("Media connection blocked");

  const debug = await page.evaluate(() => (window as Window & {
    __VRATA_DEBUG__?: { issueCode?: string | null; degradedMode?: string; screenShareState?: string; statusLine?: string };
  }).__VRATA_DEBUG__);
  expect(debug?.issueCode).toBe("media_network_blocked");
  expect(debug?.degradedMode).toBe("media_transport_unavailable");
  expect(debug?.screenShareState).toBe("media_network_blocked");
  expect(debug?.statusLine).toContain("scene can load");
  expect(await page.evaluate(() => {
    const capture = (window as any).__faultNetworkCapture;
    return { calls: capture.calls, activated: capture.activated,
      stopped: capture.stream.getTracks().every((track: MediaStreamTrack) => track.readyState === "ended") };
  })).toEqual({ calls: 1, activated: true, stopped: true });

  const diagnostics = await readDiagnostics<{ items: Array<{ note?: string; issueCode?: string }> }>(request, "demo-room");
  expect(diagnostics.items.some((item) => item.note === "media_network_blocked" && item.issueCode === "media_network_blocked")).toBeTruthy();
});

test("fault-injected room-state failure falls back to API mode", async ({ page, request }) => {
  await page.goto("/rooms/demo-room?failroomstate=1&debug=1");
  await page.waitForTimeout(3000);

  await expect(page.locator("#room-state-line")).toContainText("fallback API");

  const debug = await page.evaluate(() => (window as Window & {
    __VRATA_DEBUG__?: { issueCode?: string | null; roomStateMode?: string; degradedMode?: string };
  }).__VRATA_DEBUG__);
  expect(debug?.issueCode).toBe("room_state_failed");
  expect(debug?.roomStateMode).toBe("api_fallback");
  expect(debug?.degradedMode).toBe("api_fallback");

  const presenceResponse = await request.get("/api/rooms/demo-room/presence");
  const presence = (await presenceResponse.json()) as { items: Array<{ participantId: string }> };
  expect(presence.items.length).toBeGreaterThan(0);
  await expect(page.locator("#diagnostics-link")).toHaveAttribute("href", /\/diagnostics\?roomId=demo-room/);
});

test("public diagnostics page creates a redacted success report without media prompts", async ({ page }) => {
  await page.addInitScript(() => {
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: {
        writeText: async (text: string) => {
          (window as Window & { __VRATA_COPIED_DIAGNOSTICS__?: string }).__VRATA_COPIED_DIAGNOSTICS__ = text;
        }
      }
    });
  });
  await page.goto("/diagnostics?roomId=demo-room&autorun=1&skipMic=1&skipMedia=1&timeoutMs=3000");

  await expect.poll(async () => {
    return await page.evaluate(() => (window as Window & {
      __VRATA_CONNECTIVITY_DIAGNOSTICS__?: { summary?: { failed: number }; checks?: Array<{ code: string; status: string }> };
    }).__VRATA_CONNECTIVITY_DIAGNOSTICS__);
  }, {
    timeout: 12000,
    intervals: [500, 1000, 2000]
  }).toMatchObject({ summary: { failed: 0 } });

  const reportText = await page.locator("#diagnostics-json").inputValue();
  expect(reportText).toContain('"api_ok"');
  expect(reportText).toContain('"admin_details_protected"');
  expect(reportText).toContain('"room_state_ws_ok"');
  expect(reportText).toContain('"microphone_skipped"');
  expect(reportText).toContain('"media_skipped"');
  expect(reportText).toContain("accessToken=[redacted]");
  expect(reportText).not.toMatch(/Bearer\s+[A-Za-z0-9._-]+/);

  await expect(page.locator("#diagnostics-copy-status")).toContainText("ready");
  await page.locator("#diagnostics-copy").click();
  await expect(page.locator("#diagnostics-copy-status")).toContainText("copied");
  const copiedText = await page.evaluate(() => (window as Window & { __VRATA_COPIED_DIAGNOSTICS__?: string }).__VRATA_COPIED_DIAGNOSTICS__ ?? "");
  expect(copiedText).toContain('"api_ok"');
  expect(copiedText).toContain("accessToken=[redacted]");
  expect(copiedText).not.toMatch(/Bearer\s+[A-Za-z0-9._-]+/);
});

test("public diagnostics page reports unreachable API with stable code", async ({ page }) => {
  await page.goto("/diagnostics?roomId=demo-room&autorun=1&skipMic=1&skipMedia=1&apiBaseUrl=http://127.0.0.1:9&timeoutMs=1000");

  await expect.poll(async () => {
    return await page.evaluate(() => {
      const report = (window as Window & {
        __VRATA_CONNECTIVITY_DIAGNOSTICS__?: { checks?: Array<{ code: string; status: string; name: string }> };
      }).__VRATA_CONNECTIVITY_DIAGNOSTICS__;
      return report?.checks?.find((check) => check.name === "api") ?? null;
    });
  }, {
    timeout: 12000,
    intervals: [500, 1000, 2000]
  }).toMatchObject({ status: "failed", code: "api_unreachable" });
});

test("public diagnostics page reports denied microphone permission", async ({ page }) => {
  await page.addInitScript(() => {
    const mediaDevices = navigator.mediaDevices;
    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      value: {
        enumerateDevices: mediaDevices?.enumerateDevices?.bind(mediaDevices) ?? (async () => []),
        getDisplayMedia: mediaDevices?.getDisplayMedia?.bind(mediaDevices),
        getUserMedia: async () => {
          throw new DOMException("Microphone blocked by test", "NotAllowedError");
        }
      }
    });
  });
  await page.goto("/diagnostics?roomId=demo-room&autorun=1&skipMedia=1&timeoutMs=3000");

  await expect.poll(async () => {
    return await page.evaluate(() => {
      const report = (window as Window & {
        __VRATA_CONNECTIVITY_DIAGNOSTICS__?: { checks?: Array<{ code: string; status: string; name: string }> };
      }).__VRATA_CONNECTIVITY_DIAGNOSTICS__;
      return report?.checks?.find((check) => check.name === "microphone") ?? null;
    });
  }, {
    timeout: 12000,
    intervals: [500, 1000, 2000]
  }).toMatchObject({ status: "failed", code: "microphone_permission_denied" });
});

test("public diagnostics page reports blocked room-state WebSocket", async ({ page }) => {
  await page.goto("/diagnostics?roomId=demo-room&autorun=1&skipMic=1&skipMedia=1&failwss=1&timeoutMs=1500");

  await expect.poll(async () => {
    return await page.evaluate(() => {
      const report = (window as Window & {
        __VRATA_CONNECTIVITY_DIAGNOSTICS__?: { checks?: Array<{ code: string; status: string; name: string }> };
      }).__VRATA_CONNECTIVITY_DIAGNOSTICS__;
      return report?.checks?.find((check) => check.name === "roomStateWebSocket") ?? null;
    });
  }, {
    timeout: 12000,
    intervals: [500, 1000, 2000]
  }).toMatchObject({ status: "failed", code: "room_state_ws_failed" });
});
