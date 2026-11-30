import { test, expect, request as apiRequest, type APIRequestContext, type Page, type WebSocketRoute } from "@playwright/test";
import { chooseMeetingPanel, openMeetingPanel } from "./meeting-tools-acceptance";
import { createLegacyStagingRoom, releaseLegacyStagingRoom } from "./staging-legacy-room";
import { identityProtocolAt } from "./staging-identity";
import { startReferenceTemplateFixture } from "./reference-template-fixture";
import { readFile } from "node:fs/promises";

// The migration server is deliberately not enabled in S1. Inject only its wire
// denial; exercise the published client shutdown/UI through normal entry.
test.use({ trace: "off", screenshot: "off", video: "off", viewport: { width: 390, height: 844 } });

async function fixture(request: APIRequestContext, staging: boolean) {
  const headers = { "x-vrata-admin-token": staging ? process.env.STAGING_ADMIN_TOKEN! : "test-admin-token" };
  const response = await createLegacyStagingRoom(request, "normal-product", { headers, data: {
    tenantId: "demo-tenant", templateId: "personal-workspace-basic", name: "Session upgrade regression",
    features: { voice: false, screenShare: false, spatialAudio: false }
  } });
  expect(response.ok()).toBe(true);
  const { roomId } = await response.json();
  try {
    const invite = await request.post(`/api/rooms/${roomId}/invites`, { headers, data: { role: "host", expiresInSeconds: 600 } });
    expect(invite.ok()).toBe(true);
    const { inviteId, inviteLink } = await invite.json();
    return { roomId: roomId as string, inviteLink: inviteLink as string, close: async () => {
      expect((await request.post(`/api/rooms/${roomId}/invites/${inviteId}/revoke`, { headers })).ok()).toBe(true);
      expect((await releaseLegacyStagingRoom(request, roomId, { headers })).ok()).toBe(true);
    } };
  } catch (error) {
    await releaseLegacyStagingRoom(request, roomId, { headers });
    throw error;
  }
}

async function enter(page: Page, link: string) {
  try { await page.goto(link, { waitUntil: "domcontentloaded" }); }
  catch { throw new Error("session_upgrade_test_navigation_failed"); }
  await expect(page.locator("#guest-onboarding")).toBeVisible();
  await page.evaluate(() => history.replaceState(null, "", location.pathname));
  await page.locator("#guest-name-input").fill("Migration participant");
  await page.locator("#guest-enter-without-audio").click();
}

const denial = (reason = "identity_upgrade_required") => ({ status: reason === "identity_upgrade_required" ? 426 : 409,
  contentType: "application/json", body: JSON.stringify({ error: "identity_required", reason, detail: "NEVER_RENDER_SERVER_DETAIL" }) });

// Server denials are fulfilled in the browser (route.fulfill), so a staging twin exercised no deployment.
for (const staging of [false]) {
  test.describe(staging ? "@staging session upgrade preparation" : "session upgrade preparation", () => {
    test("boot denial explains rejoin, retains identity and prevents same-build reload loops", async ({ page, request }) => {
      test.setTimeout(90_000);
      const room = await fixture(request, staging);
      try {
        // A floor-two deployment makes the same client adopt v2 before its first admission.
        const protocol = staging && await identityProtocolAt(process.env.BASE_URL!) === 2 ? 2 : undefined;
        expect((await request.get(`/rooms/${room.roomId}`)).headers()["cache-control"]).toBe("no-cache");
        await page.addInitScript(() => {
          sessionStorage.setItem("vrata.participantId", "session-upgrade-tab");
          sessionStorage.setItem("noah.participantId", "session-upgrade-legacy");
          localStorage.setItem("vrata.personalOwnerId", "session-upgrade-owner");
        });
        await page.route("**/api/tokens/state", route => {
          expect(route.request().postDataJSON().identityProtocolVersion).toBe(protocol);
          return route.fulfill(denial());
        });
        await enter(page, room.inviteLink);
        const dialog = page.locator("#session-upgrade-dialog");
        await expect(dialog).toBeVisible();
        await expect(page.locator("#session-upgrade-title")).toHaveText("Update required to rejoin this room");
        await expect(page.locator("#session-upgrade-reload")).toBeFocused();
        await page.keyboard.press("Escape");
        await expect(dialog).toBeVisible();
        await expect(dialog).not.toContainText("NEVER_RENDER_SERVER_DETAIL");
        const bounds = await dialog.boundingBox();
        expect(bounds!.x).toBeGreaterThanOrEqual(0);
        expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(390);
        await Promise.all([page.waitForEvent("load"), page.locator("#session-upgrade-reload").click()]);
        await expect.poll(async () => await dialog.isVisible() || await page.locator("#guest-onboarding").isVisible()).toBe(true);
        if (await page.locator("#guest-onboarding").isVisible()) await page.locator("#guest-enter-without-audio").click();
        await expect(dialog).toBeVisible();
        await expect(page.locator("#session-upgrade-message")).toContainText("Updating did not restore access");
        await expect(page.locator("#session-upgrade-reload")).toBeHidden();
        expect(await page.evaluate(() => ({ id: sessionStorage.getItem("vrata.participantId"),
          legacy: sessionStorage.getItem("noah.participantId"), owner: localStorage.getItem("vrata.personalOwnerId") })))
          .toEqual({ id: "session-upgrade-tab", legacy: "session-upgrade-legacy", owner: "session-upgrade-owner" });
      } finally { await page.goto("about:blank"); await room.close(); }
    });

    test("live v1 denial preserves a current copy without trusting the requested ID or legacy draft after rejoin", async ({ page, request }) => {
      test.setTimeout(120_000);
      const room = await fixture(request, staging);
      const legacy = JSON.stringify([{ scope: "private", content: "Unowned legacy draft" }]);
      await page.addInitScript(({ id, legacy }) => {
        if (sessionStorage.getItem("test.legacyDraftsSeeded")) return;
        sessionStorage.setItem("test.legacyDraftsSeeded", "1");
        sessionStorage.setItem("vrata.participantId", "legacy-requested-id");
        sessionStorage.setItem(`vrata.session-upgrade.${encodeURIComponent(id)}.drafts`, legacy);
        sessionStorage.setItem(`vrata.note-draft.v2:${encodeURIComponent(id)}:legacy-requested-id:private`, "Untrusted v2-like copy");
      }, { id: room.roomId, legacy });
      let releasePoll: (() => void) | undefined;
      try {
        await enter(page, room.inviteLink);
        await expect(page.locator("#notes-editor")).toBeEnabled({ timeout: 30_000 });
        await expect.poll(() => page.evaluate(() => (window as any).__VRATA_DEBUG__?.roomStateConnected)).toBe(true);
        const before = await page.locator("#notes-editor").inputValue();
        const scope = await page.locator("#notes-scope-select").inputValue();
        await expect(page.locator("#session-upgrade-drafts")).toBeHidden();
        let writes = 0;
        await page.route(`**/api/rooms/${room.roomId}/notes/*`, async route => {
          if (route.request().method() !== "PUT") return route.continue();
          writes++;
          return route.fulfill(denial());
        });
        // Hold a valid response issued before the denial, then deliver it late.
        let pollStarted!: () => void;
        const started = new Promise<void>(resolve => { pollStarted = resolve; });
        const delayed = new Promise<void>(resolve => { releasePoll = resolve; });
        await page.route(`**/api/rooms/${room.roomId}/session-control`, async route => {
          const response = await route.fetch();
          pollStarted();
          await delayed;
          await route.fulfill({ response }).catch(() => undefined);
        }, { times: 1 });
        await started;
        const draft = `Local-only migration draft ${Date.now()} <script>not HTML</script>`;
        await openMeetingPanel(page, "notes");
        await page.locator("#notes-editor").fill(draft);
        await expect(page.locator("#session-upgrade-dialog")).toBeVisible();
        await expect(page.locator(`#session-upgrade-draft-${scope}`)).toHaveValue(draft);
        await expect(page.locator("#notes-editor")).toHaveValue("");
        await expect(page.locator("#session-upgrade-draft-status")).toContainText("until you leave or reload");
        const copy = page.waitForEvent("download");
        await page.locator("#session-upgrade-draft-list button").click();
        const downloaded = await copy;
        expect(downloaded.suggestedFilename()).toBe(`notes-draft-${scope}.md`);
        expect(await readFile((await downloaded.path())!, "utf8")).toBe(draft);
        releasePoll();
        await page.waitForTimeout(1500);
        const requests: string[] = [];
        page.on("request", request => { if (new URL(request.url()).pathname.startsWith("/api/")) requests.push(request.method()); });
        await page.waitForTimeout(1500);
        expect(requests).toEqual([]);
        expect(writes).toBe(1);
        expect(await page.evaluate(() => (window as any).__VRATA_DEBUG__?.roomStateConnected)).toBe(false);
        await page.unroute(`**/api/rooms/${room.roomId}/notes/*`);
        page.once("dialog", dialog => dialog.accept());
        await Promise.all([page.waitForEvent("load"), page.locator("#session-upgrade-reload").click()]);
        // Re-open the invitation, since test URLs deliberately redact its query.
        await enter(page, room.inviteLink);
        await openMeetingPanel(page, "notes");
        await expect(page.locator("#notes-editor")).toBeEnabled({ timeout: 30_000 });
        await expect(page.locator("#notes-editor")).toHaveValue(before);
        await expect(page.locator("#session-upgrade-dialog")).not.toBeVisible();
        await expect(page.locator("#session-upgrade-drafts")).toBeHidden();
        await expect(page.locator("#session-upgrade-draft-list button")).toHaveCount(0);
        expect(await page.evaluate(id => ({
          legacy: sessionStorage.getItem(`vrata.session-upgrade.${encodeURIComponent(id)}.drafts`),
          v2: sessionStorage.getItem(`vrata.note-draft.v2:${encodeURIComponent(id)}:legacy-requested-id:private`)
        }), room.roomId)).toEqual({ legacy, v2: "Untrusted v2-like copy" });
      } finally { releasePoll?.(); await page.goto("about:blank"); await room.close(); }
    });

    test("room-state recovery close stops reconnect and explains administrator recovery", async ({ page, request }) => {
      test.setTimeout(90_000);
      const room = await fixture(request, staging);
      const sockets: WebSocketRoute[] = [];
      try {
        await page.routeWebSocket(/.*[?&]roomId=/, route => { sockets.push(route); route.connectToServer(); });
        await enter(page, room.inviteLink);
        await expect.poll(() => page.evaluate(() => (window as any).__VRATA_DEBUG__?.roomStateConnected)).toBe(true);
        expect(sockets.length).toBeGreaterThan(0);
        const count = sockets.length;
        await sockets.at(-1)!.close({ code: 4409, reason: "identity_recovery_required" });
        await expect(page.locator("#session-upgrade-dialog")).toBeVisible();
        await expect(page.locator("#session-upgrade-title")).toHaveText("Room access needs recovery");
        await expect(page.locator("#session-upgrade-message")).toContainText("Contact the room administrator");
        await expect(page.locator("#session-upgrade-reload")).toBeHidden();
        await page.waitForTimeout(2500);
        expect(sockets.length).toBe(count);
        expect(await page.evaluate(() => (window as any).__VRATA_DEBUG__?.roomStateConnected)).toBe(false);
      } finally { await page.goto("about:blank"); await room.close(); }
    });
  });
}

test("a v2 draft follows the admitted author and original scope across accounts with the same name in one tab", async ({ page }) => {
  test.setTimeout(150_000);
  const fixture = await test.step("start a disposable v2 fixture", () =>
    startReferenceTemplateFixture(process.env.VRATA_TEST_POSTGRES_URL!, { identityProtocol: 2 }));
  const request = await apiRequest.newContext({ baseURL: fixture.origin });
  const headers = { "x-vrata-admin-token": fixture.adminToken };
  try {
    const created = await createLegacyStagingRoom(request, "normal-product", { headers, data: {
      tenantId: "demo-tenant", templateId: "personal-workspace-basic", name: "Draft audience isolation",
      features: { voice: false, screenShare: false, spatialAudio: false }
    } });
    expect(created.ok()).toBe(true);
    const { roomId } = await created.json() as { roomId: string };
    const path = `${fixture.origin}/api/rooms/${roomId}`;
    const invite = async (role: "host" | "guest") => {
      const result = await request.post(`${path}/invites`, { headers, data: { role, expiresInSeconds: 600 } });
      expect(result.status()).toBe(201);
      return (await result.json()).inviteLink as string;
    };
    const authorLink = await invite("host"), otherLink = await invite("guest");
    const identityKey = `vrata.identity.v2.${encodeURIComponent(roomId)}`;
    const legacyKey = `vrata.session-upgrade.${encodeURIComponent(roomId)}.drafts`;
    const authorDraft = "Only the original author should see this draft";
    const legacyRecord = JSON.stringify([{ scope: "private", content: "Legacy with unknown author" }]);
    const openNotes = () => openMeetingPanel(page, "notes");
    const editor = page.locator("#notes-editor");
    const copy = page.locator("#session-upgrade-draft-private");
    const requestBodies: string[] = [];
    page.on("request", req => {
      if (req.method() === "PUT" && new URL(req.url()).pathname.startsWith(`/api/rooms/${roomId}/notes/`)) {
        requestBodies.push(req.postDataJSON().content);
      }
    });
    await test.step("admit the author and open the private editor", async () => {
      await enter(page, authorLink);
      await openNotes();
      await expect(editor).toBeEnabled();
    });
    const author = await page.evaluate(key => ({
      id: (window as any).__VRATA_DEBUG__.participantId as string, credential: sessionStorage.getItem(key)
    }), identityKey);
    expect(Boolean(author.credential)).toBe(true);
    await page.evaluate(({ key, value }) => sessionStorage.setItem(key, value), { key: legacyKey, value: legacyRecord });
    await page.route("**/notes/private", async route => {
      if (route.request().method() !== "PUT") return route.continue();
      await route.fulfill({ status: 403, json: { reason: "permission_denied" } });
    });
    await test.step("refuse the save and keep the original text and scope", async () => {
      await editor.fill(authorDraft);
      await expect(page.locator("#notes-status")).toHaveText("Notes save failed; retry available");
      await expect(editor).toHaveValue(authorDraft);
      await expect(page.locator("#notes-scope-select")).toHaveValue("private");
      await openMeetingPanel(page, "room");
      await expect(page.locator("#meeting-notes-warning")).toHaveText("Not saved: My private note.");
    });
    expect(requestBodies).toEqual([authorDraft]);
    await page.unroute("**/notes/private");
    // A query invitation alone renews the existing v2 identity. Change the proof in this same tab,
    // keeping its public ID, preferences and drafts so they cannot stand in for the new admission.
    await page.evaluate(({ roomId, identityKey }) => {
      localStorage.setItem(`vrata.notes.scope.${roomId}`, "shared");
      sessionStorage.removeItem(identityKey);
    }, { roomId, identityKey });
    const withoutDisclosure = async () => {
      await expect(editor).toHaveValue("");
      await expect(copy).toHaveCount(0);
      await expect(page.locator("#session-upgrade-draft-list button")).toHaveCount(0);
    };
    await test.step("admit a different participant under the same display name", async () => {
      await page.goto(otherLink, { waitUntil: "domcontentloaded" });
      await expect(page.locator("#guest-onboarding")).toBeVisible();
      await withoutDisclosure();
      await page.locator("#guest-name-input").fill("Migration participant");
      await page.locator("#guest-enter-without-audio").click();
      await openNotes();
      await expect(page.locator("#notes-scope-select")).toHaveValue("shared");
      await expect.poll(() => page.evaluate(() => (window as any).__VRATA_DEBUG__.access.role)).toBe("guest");
      await expect(page.locator("#notes-status")).toHaveText("Notes read-only");
      await withoutDisclosure();
      const otherId = await page.evaluate(() => (window as any).__VRATA_DEBUG__.participantId as string);
      expect(otherId).not.toBe(author.id);
      await page.locator("#notes-scope-select").selectOption("private");
      await expect(editor).toBeEnabled();
      await withoutDisclosure();
    });
    expect(requestBodies).toEqual([authorDraft]);
    await page.evaluate(({ key, credential, roomId }) => {
      sessionStorage.setItem(key, credential!);
      localStorage.setItem(`vrata.notes.scope.${roomId}`, "shared");
    }, { key: identityKey, credential: author.credential, roomId });
    await test.step("readmit the author and recover only the original scope", async () => {
      await enter(page, authorLink);
      await openNotes();
      await expect(page.locator("#notes-scope-select")).toHaveValue("shared");
      await expect(editor).toHaveValue("");
      await expect(copy).toHaveValue(authorDraft);
      await expect(page.getByText("Draft: My private note", { exact: true })).toBeVisible();
      await expect(copy).toHaveAttribute("readonly", "");
      expect(await page.evaluate(() => (window as any).__VRATA_DEBUG__.participantId)).toBe(author.id);
      await page.locator("#session-upgrade-discard-drafts").click();
      await expect(page.locator("#session-upgrade-drafts")).toBeHidden();
    });
    await test.step("recover the current unsaved text after a native reload", async () => {
      const reloadDraft = "Reload before autosave";
      await page.locator("#notes-scope-select").selectOption("private");
      await expect(editor).toBeEnabled();
      const tokenRequest = page.waitForRequest(`${fixture.origin}/api/tokens/state`);
      const admission = page.waitForResponse(`${fixture.origin}/api/tokens/state`);
      void tokenRequest.catch(() => undefined);
      void admission.catch(() => undefined);
      let releaseAdmission!: () => void;
      const held = new Promise<void>(resolve => { releaseAdmission = resolve; });
      await page.route("**/api/tokens/state", async route => {
        await held;
        await route.continue();
      }, { times: 1 });
      try {
        await Promise.all([
          page.waitForEvent("framenavigated", frame => frame === page.mainFrame()),
          editor.evaluate((field: HTMLTextAreaElement, text) => {
            field.value = text;
            field.dispatchEvent(new Event("input", { bubbles: true }));
            location.reload();
          }, reloadDraft)
        ]);
        await tokenRequest;
        await withoutDisclosure();
      } finally {
        releaseAdmission();
      }
      expect((await admission).status()).toBe(200);
      await openNotes();
      await expect(editor).toHaveValue("");
      await expect(copy).toHaveValue(reloadDraft);
      expect(await page.evaluate(() => (window as any).__VRATA_DEBUG__.participantId)).toBe(author.id);
    });
    await test.step("a cached page with the same stored credential still requires admission", async () => {
      const admission = page.waitForResponse(`${fixture.origin}/api/tokens/state`, { timeout: 25_000 });
      void admission.catch(() => undefined);
      const oldDocument = await page.evaluate(() => {
        const root = document.documentElement;
        root.setAttribute("data-room-notes-suspended", "");
        window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true }));
        return {
          stillMasked: root.hasAttribute("data-room-notes-suspended"),
          copyPresent: Boolean(document.getElementById("session-upgrade-draft-private")),
          timeOrigin: performance.timeOrigin,
        };
      });
      expect(oldDocument).toMatchObject({ stillMasked: true, copyPresent: false });
      expect((await admission).status()).toBe(200);
      expect(await page.evaluate(() => performance.timeOrigin)).not.toBe(oldDocument.timeOrigin);
      // This checks access to the draft, not rendering throughput during a second scene reload.
      await chooseMeetingPanel(page, "notes", false);
      await expect(copy).toHaveValue("Reload before autosave");
    });
    expect(await page.evaluate(key => sessionStorage.getItem(key), legacyKey)).toBe(legacyRecord);
    expect(requestBodies).toEqual([authorDraft]);
  } finally {
    await Promise.allSettled([page.close(), request.dispose()]);
    await fixture.close();
  }
});
