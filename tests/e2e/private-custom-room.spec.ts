import { expect, test, type Page } from "@playwright/test";
import { createHash, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { startReferenceTemplateFixture } from "./reference-template-fixture.js";
import { assertPrivateClip, assertPrivateHeldProp, privateClipFixture } from "./private-clip-fixture.js";
import { enterBrowserRoom, openBrowserAddress, readBrowserRoom, waitForBrowserObject } from "./m1-media/remote-browser-room";
import { openMeetingPanel } from "./meeting-tools-acceptance";

test.use({ trace: "off", screenshot: "off", video: "off" });
test("private custom room: same owner can reopen, update and roll back a protected scene", async ({
  browser,
  request
}) => {
  test.setTimeout(240_000);
  const load = (p: string) => import(pathToFileURL(resolve(`apps/api/dist/${p}.js`)).href);
  const { createStoredZip } = await load("stored-zip");
  const { createIntegrationTestKey, integrationKeysEnv, signIntegrationAssertion } = await load("testing/integration-assertions");
  const key = createIntegrationTestKey();
  const tenant = "pt_01JBQ7Z8K3M4N5P6Q7R8S9T0VW",
    subject = "acct_01JBQ7Z8K3M4N5P6Q7R8S9T0VW";
  const { model, manifest, artifact, archive, sound } = await privateClipFixture();
  const authored = JSON.parse(manifest);
  const pack = (scene: string): Buffer => createStoredZip([
    { name: "scene.json", content: scene },
    { name: "scene.glb", content: model },
    ...(sound ? [{ name: sound.path, content: sound.bytes }] : [])
  ]);
  const zip: Buffer = archive ?? pack(manifest);
  const digest = createHash("sha256").update(zip).digest("hex");
  const approval = (version: string, archiveSha256: string, guestAccessRoomId?: string, guestSwitchEffectId?: string) =>
    JSON.stringify({ tenantId: tenant, ownerSubject: subject, bundleId: "mine", version, archiveSha256, guestAccessRoomId, guestSwitchEffectId });
  const files = new Map<string, Buffer>();
  const s3 = createServer(async (req, res) => {
    if (!req.headers.authorization?.startsWith("AWS4-HMAC-SHA256 Credential=fixture/")) {
      res.writeHead(403).end();
      return;
    }
    const path = req.url!;
    if (req.method === "PUT" && req.headers["if-none-match"] === "*") {
      if (files.has(path)) {
        res.writeHead(412).end();
        return;
      }
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(Buffer.from(c));
      files.set(path, Buffer.concat(chunks));
      res.writeHead(200).end();
      return;
    }
    const b = files.get(path);
    res.writeHead(req.method === "GET" && b ? 200 : 404).end(b);
  });
  await new Promise<void>((ok) => s3.listen(0, "127.0.0.1", ok));
  const s3Url = `http://127.0.0.1:${(s3.address() as { port: number }).port}`;
  let fixture: Awaited<ReturnType<typeof startReferenceTemplateFixture>> | undefined;
  try {
    fixture = await startReferenceTemplateFixture(process.env.VRATA_TEST_POSTGRES_URL!, {
      identityProtocol: 2,
      devRoleQuery: false,
      remoteBrowserFixture: !archive,
      extraEnv: (origin) => ({
        VRATA_PORTAL_MANAGED: "true",
        VRATA_ADHOC_ROOMS: "false",
        VRATA_INTEGRATION_KEYS: integrationKeysEnv([key]),
        RUNTIME_BASE_URL: origin,
        VRATA_PRIVATE_ASSET_ORIGIN: origin.replace("127.0.0.1", "localhost"),
        VRATA_PRIVATE_SCENE_APPROVAL: approval("v1", digest),
        VRATA_PRIVATE_SCENE_S3_ENDPOINT: s3Url,
        VRATA_PRIVATE_SCENE_S3_BUCKET: "private-fixture",
        VRATA_PRIVATE_SCENE_S3_ACCESS_KEY: "fixture",
        VRATA_PRIVATE_SCENE_S3_SECRET: randomUUID()
      })
    });
    const { origin, adminToken } = fixture,
      prefix = `${origin}/integration/v1/tenants/${tenant}`;
    const headers = (id = randomUUID()) => ({ authorization: `Bearer ${signIntegrationAssertion(key)}`, "idempotency-key": id });
    const op = (path: string, data: unknown, id?: string) => request.post(prefix + path, { data, headers: headers(id) });
    expect((await request.put(prefix, { data: { displayName: "Assigned" }, headers: headers() })).status()).toBe(200);
    const upload = (version = "v1", buffer = zip) =>
      request.post(prefix + "/bundles/mine/versions", {
        headers: headers(),
        multipart: { version, bundle: { name: "approved.zip", mimeType: "application/zip", buffer } }
      });
    const imported = await upload();
    expect(imported.status(), await imported.text()).toBe(201);
    const v = await imported.json();
    expect((await (await upload()).json()).bundleVersionId).toBe(v.bundleVersionId);
    expect(files.size).toBe(sound ? 3 : 2);
    const result = await op("/rooms", {
      kind: "custom",
      name: "Private fixture",
      ownerSubject: subject,
      bundleVersionId: v.bundleVersionId,
      visibility: "private",
      accessUntil: new Date(Date.now() + 3600_000).toISOString()
    });
    expect(result.status(), await result.text()).toBe(201);
    const id = (await result.json()).roomId,
      path = `/rooms/${id}`;
    const permit = (account: string) => op(path + "/grants", { role: "host", purpose: "visit", subject: account });
    expect((await permit(subject)).status()).toBe(400);
    const body = { bundleVersionId: v.bundleVersionId, expectedPublishedVersionId: null },
      k = randomUUID();
    expect((await op(path + "/publish", body, k)).status()).toBe(200);
    expect((await op(path + "/publish", body, k)).status()).toBe(200);
    expect((await op(path + "/publish", body)).status()).toBe(412);
    expect((await permit("acct_01JBQ7Z8K3M4N5P6Q7R8S9T0VX")).status()).toBe(400);
    expect((await request.post(origin + `/api${path}/delivery-descriptor`)).status()).toBeGreaterThanOrEqual(400);
    const anonManifest = await request.get(origin + `/api${path}/manifest`);
    expect([403, 404, 409]).toContain(anonManifest.status());
    expect((await anonManifest.text()).includes(v.contentHash)).toBe(false);
    expect((await request.get(s3Url + [...files.keys()][0])).status()).toBe(403);
    const lightIsOn = (page: Page) => page.evaluate(() => (window as any).__VRATA_DEBUG__.sceneEffects
      .find((effect: { id: string }) => effect.id === "light")?.playing);
    const toggleLight = async (page: Page, initiallyOn: boolean) => {
      await expect.poll(() => lightIsOn(page)).toBe(initiallyOn);
      const canvas = await page.locator("#scene canvas").boundingBox();
      expect(canvas).not.toBeNull();
      const { x, y, width, height } = canvas!;
      const center = [x + width / 2, y + height / 2] as const;
      await page.mouse.move(...center);
      await expect.poll(() => page.evaluate(() => (window as any).__VRATA_DEBUG__.interactionRay.targetKind)).toBe("effect-switch");
      await page.mouse.click(...center);
      await expect.poll(() => lightIsOn(page)).toBe(!initiallyOn);
    };
    const visit = async (label: string, effectVisit?: number, clockOffsetMs = 0, options: {
      guest?: { revision: number; purpose: "invite" | "visit" };
      inRoom?(page: Page): Promise<void>;
    } = {}) => {
      const client = await browser.newContext();
      try {
        const owner = !options.guest;
        const grant = options.guest ? await op(path + "/grants", {
          role: "guest", purpose: options.guest.purpose, expectedRoomRevision: options.guest.revision
        }) : await permit(subject);
        expect(grant.status()).toBe(201);
        const page = await client.newPage();
        if (clockOffsetMs) await page.addInitScript((offset) => {
          const now = Date.now.bind(Date);
          Date.now = () => now() + offset;
        }, clockOffsetMs);
        if (sound && (effectVisit !== undefined || !owner)) await page.addInitScript(() => {
          const probe = { analysers: [] as AnalyserNode[], microphoneRequests: 0 };
          (window as any).__scenePlaybackProbe = probe;
          const connect = AudioNode.prototype.connect;
          AudioNode.prototype.connect = function(this: AudioNode, destination: unknown, ...args: unknown[]) {
            if (this instanceof GainNode && destination instanceof AudioDestinationNode) {
              const a = this.context.createAnalyser();
              Reflect.apply(connect, this, [a]);
              probe.analysers.push(a);
            }
            return Reflect.apply(connect, this, [destination, ...args]);
          } as typeof AudioNode.prototype.connect;
          const mic = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
          navigator.mediaDevices.getUserMedia = constraints => {
            if (constraints?.audio) probe.microphoneRequests++;
            return mic(constraints);
          };
        });
        const issued = await grant.json();
        if (options.guest?.purpose === "invite") await page.route("**/c/*/scene.glb", async route => {
          await expect(page.locator("#scene-loading-message")).toBeVisible();
          await expect(page.locator("#scene-loading-progress")).toBeVisible();
          await route.continue();
        }, { times: 1 });
        let asset = "", audio = "";
        page.on("response", (r) => {
          if (r.url().includes("/c/") && r.url().endsWith("/scene.glb") && r.status() === 200) asset = r.url();
          if (sound && r.url().includes("/c/") && r.url().endsWith(`/${sound.path}`) && r.status() === 200) audio = r.url();
        });
        await page.goto(issued.entryUrl);
        await page.locator("#guest-name-input").fill(owner ? "Recipient" : "Invited guest");
        await page.locator("#guest-enter-without-audio").click({ noWaitAfter: true });
        await expect
          .poll(
            () =>
              page.evaluate(() => {
                const d = (window as any).__VRATA_DEBUG__;
                return [d?.sceneDebug?.state, d?.sceneDebug?.label, d?.personalRoom?.isOwner];
              }),
            { timeout: 60_000 }
          )
          .toEqual(["loaded", label, owner]);
        await expect(page.locator("#scene-loading")).toBeHidden();
        if (effectVisit !== undefined || !owner) {
          await assertPrivateClip({ page, request, roomId: id, origin, artifact, first: effectVisit === 0, adminToken, sound: !!sound });
        }
        if (!archive && effectVisit !== undefined) {
          await toggleLight(page, effectVisit === 0);
        }
        expect(await page.evaluate(() => JSON.stringify((window as any).__VRATA_DEBUG__.sceneDebug).includes("/c/"))).toBe(false);
        expect(asset).not.toBe("");
        const person = await page.evaluate(() => (window as any).__VRATA_DEBUG__.participantId);
        await options.inRoom?.(page);
        return { person, asset, audio, grantId: issued.grantId };
      } finally {
        await client.close();
      }
    };
    if (!archive) await test.step("the managed room uses the same executor only while its browser is enabled", async () => {
      const roomPath = `${prefix}${path}`;
      const readRoom = async () => {
        const response = await request.get(roomPath, { headers: headers() });
        expect(response.status()).toBe(200);
        return response.json();
      };
      const update = async (fields: Record<string, unknown>) => {
        const current = await readRoom();
        const response = await request.patch(`${roomPath}/access`, {
          headers: headers(), data: { expectedRevision: current.revision, ...fields }
        });
        expect(response.status()).toBe(200);
        return response.json();
      };
      const original = await readRoom();
      const context = await browser.newContext();
      try {
        const disabled = await update({ remoteBrowserUrlPolicy: "public-https" });
        expect(disabled.mediaModes.remoteBrowser).toBe(false);
        const grant = await permit(subject);
        expect(grant.status()).toBe(201);
        const page = await context.newPage();
        await enterBrowserRoom(page, (await grant.json()).entryUrl, "Private owner");
        await expect.poll(async () => (await readBrowserRoom(page))?.access?.role).toBe("host");
        await expect(page.locator("#open-remote-browser")).toBeDisabled();
        await expect(page.locator("#remote-browser-control")).toHaveAttribute("hidden", "");
        expect((await readBrowserRoom(page))?.mediaObjects?.surfaces?.some(surface => surface.activeObjectType === "remote-browser")).toBe(false);
        await update({ mediaModes: { ...disabled.mediaModes, remoteBrowser: true } });
        const controlled = "https://shared-browser.test/control";
        await openBrowserAddress(page, controlled);
        await waitForBrowserObject(page, controlled, "fixture-video:");
        await update({ remoteBrowserUrlPolicy: "allowlist" });
        await expect.poll(async () => (await readBrowserRoom(page))?.remoteBrowser?.status, { timeout: 10_000 }).toBe("failed");
      } finally {
        await context.close();
        await update({ remoteBrowserUrlPolicy: original.remoteBrowserUrlPolicy, mediaModes: original.mediaModes });
      }
    });
    const first = await visit(authored.label, 0, 3_600_000);
    expect(first.person).toBeTruthy();
    const original = await visit(authored.label, 1, -3_600_000);
    expect(original.person).toBe(first.person);
    const head = await request.head(original.asset);
    expect(head.status()).toBe(200);
    expect(head.headers()["cache-control"]).toBe("private, no-store");
    if (sound) {
      expect(original.audio).not.toBe("");
      const header = await request.head(original.audio);
      expect(header.status()).toBe(200);
      expect(header.headers()["content-type"]).toBe("audio/wav");
      expect(header.headers()["cache-control"]).toBe("private, no-store");
      expect((await request.get(new URL(`/${sound.path}`, original.audio).href)).status()).toBe(404);
    }
    if (!archive) await test.step("invited and public guests draw and use the approved shared switch", async () => {
      await fixture.restartApi({ VRATA_PRIVATE_SCENE_APPROVAL: approval("v1", digest, id, "light") });
      const currentRoom = await request.get(prefix + path, { headers: headers() });
      expect(currentRoom.status()).toBe(200);
      const current = await currentRoom.json();
      expect(current.guestAccess).toBe("owner");
      const update = (guestAccess: "invite" | "public" | "owner", expectedRevision: number) => request.patch(prefix + path + "/access", {
        headers: headers(), data: { guestAccess, expectedRevision }
      });
      const opened = await update("invite", current.revision);
      expect(opened.status()).toBe(200);
      const inviteRevision = (await opened.json()).revision;
      const boardStrokes = (page: Page) => page.evaluate(() => (window as any).__VRATA_DEBUG__.whiteboard.strokeCount);
      await visit(authored.label, undefined, 0, { inRoom: async ownerPage => {
        await openMeetingPanel(ownerPage, "board");
        await ownerPage.locator("#start-whiteboard").click();
        const draw = async (page: Page, count: number) => {
          await expect.poll(() => page.evaluate(() => (window as any).__VRATA_DEBUG__.access.role)).toBe("guest");
          await openMeetingPanel(page, "board");
          const tool = page.locator("#draw-whiteboard");
          await expect(tool).toBeEnabled();
          for (const selector of ["#start-whiteboard", "#clear-whiteboard", "#stop-whiteboard"]) {
            await expect(page.locator(selector)).toBeHidden();
          }
          await tool.click();
          const box = await page.locator("#scene canvas").boundingBox();
          expect(box).not.toBeNull();
          const x = box!.x + box!.width / 2, y = box!.y + box!.height / 2;
          await page.mouse.move(x, y);
          await page.mouse.down();
          await page.mouse.move(x + 24, y + 6, { steps: 4 });
          await page.mouse.up();
          await expect.poll(() => boardStrokes(ownerPage)).toBe(count);
        };
        const invited = await visit(authored.label, undefined, 0, {
          guest: { revision: inviteRevision, purpose: "invite" }, inRoom: async page => {
            await toggleLight(page, true);
            await expect.poll(() => lightIsOn(ownerPage)).toBe(false);
            await draw(page, 1);
          }
        });
        expect(invited.person).not.toBe(original.person);
        expect((await request.head(invited.asset)).status()).toBe(200);
        expect(invited.audio).not.toBe("");
        expect((await request.head(invited.audio)).status()).toBe(200);
        const shared = await update("public", inviteRevision);
        expect(shared.status()).toBe(200);
        const publicRevision = (await shared.json()).revision;
        const publicGuest = await visit(authored.label, undefined, 0, {
          guest: { revision: publicRevision, purpose: "visit" }, inRoom: async page => {
            await toggleLight(page, false);
            await expect.poll(() => lightIsOn(ownerPage)).toBe(true);
            await draw(page, 2);
            expect((await update("owner", publicRevision)).status()).toBe(200);
            await expect.poll(() => page.evaluate(() => (window as any).__VRATA_DEBUG__.roomStateConnected)).toBe(false);
            await expect(page.locator("#draw-whiteboard")).toBeDisabled();
          }
        });
        expect((await request.head(publicGuest.asset)).status()).toBe(403);
        expect((await request.head(invited.asset)).status()).toBe(403);
        expect((await request.head(invited.audio)).status()).toBe(403);
        expect(await boardStrokes(ownerPage)).toBe(2);
      } });
      expect((await request.head(original.asset)).status()).toBe(200);
    });
    let current = original;
    if (!archive) {
      const nextLabel = "Private fixture updated";
      const nextZip = pack(JSON.stringify({ ...authored, label: nextLabel }));
      await fixture.restartApi({ VRATA_PRIVATE_SCENE_APPROVAL: approval("v2", createHash("sha256").update(nextZip).digest("hex")) });
      expect((await upload("v2", zip)).status()).toBe(409);
      const next = await upload("v2", nextZip);
      expect(next.status(), await next.text()).toBe(201);
      const updated = await next.json();
      const replacement = { bundleVersionId: updated.bundleVersionId, expectedPublishedVersionId: v.bundleVersionId };
      expect((await op(path + "/publish", { ...replacement, expectedPublishedVersionId: randomUUID() })).status()).toBe(412);
      expect((await request.head(original.asset)).status()).toBe(200);
      const apply = randomUUID();
      const replaced = await op(path + "/publish", replacement, apply);
      expect(replaced.status(), await replaced.text()).toBe(200);
      expect(await replaced.json()).toMatchObject({
        roomId: id, ownerSubject: subject, publishedVersionId: updated.bundleVersionId, scene: { contentHash: updated.contentHash }
      });
      expect((await op(path + "/publish", replacement, apply)).status()).toBe(200);
      expect((await op(path + "/publish", replacement)).status()).toBe(412);
      expect((await request.head(original.asset)).status()).toBe(403);
      if (sound) expect((await request.head(original.audio)).status()).toBe(403);
      const nextVisit = await visit(nextLabel);
      expect(nextVisit.person).toBe(first.person);
      await fixture.restartApi({ VRATA_PRIVATE_SCENE_APPROVAL: approval("v1", digest) });
      const restored = await op(path + "/publish", { bundleVersionId: v.bundleVersionId, expectedPublishedVersionId: updated.bundleVersionId });
      expect(restored.status(), await restored.text()).toBe(200);
      expect((await restored.json()).publishedVersionId).toBe(v.bundleVersionId);
      expect((await request.head(nextVisit.asset)).status()).toBe(403);
      current = await visit(authored.label);
      expect(current.person).toBe(first.person);
    }
    const currentAudio = sound ? new URL(sound.path, current.asset).href : undefined;
    if (currentAudio) expect((await request.head(currentAudio)).status()).toBe(200);
    expect((await op(path + `/grants/${current.grantId}/revoke`, { reason: "review complete" })).status()).toBe(200);
    expect((await request.head(current.asset)).status()).toBe(403);
    if (currentAudio) expect((await request.head(currentAudio)).status()).toBe(403);
    if (!archive) await test.step("grip works in the private room with emulated XR", async () => {
      const client = await browser.newContext();
      try {
        const grant = await permit(subject);
        expect(grant.status()).toBe(201);
        const issued = await grant.json();
        const entry = new URL(issued.entryUrl);
        entry.searchParams.set("debug", "1");
        entry.searchParams.set("scenefit", "0");
        entry.searchParams.set("avatarvrmock", "1");
        const page = await client.newPage();
        await page.goto(entry.href);
        await page.locator("#guest-name-input").fill("Recipient");
        await page.locator("#guest-enter-without-audio").click({ noWaitAfter: true });
        await expect.poll(() => page.evaluate(() => {
          const state = (window as any).__VRATA_DEBUG__;
          return state?.personalRoom?.isOwner && state?.sceneEffects?.some((e: { id: string }) => e.id === "tethered");
        }), { timeout: 60_000 }).toBe(true);
        await assertPrivateHeldProp(page);
      } finally {
        await client.close();
      }
    });
  } finally {
    await fixture?.close();
    await new Promise<void>((done) => s3.close(() => done()));
  }
});
