import { test, expect } from "@playwright/test";
import { openMeetingPanel } from "./meeting-tools-acceptance";
import { randomUUID } from "node:crypto";
import { bearer, createExternalAuthorProject, downloadPublicSdk, nativeMarker, pluginPath, privateHttp } from "./plugin-author-scenarios";
import { enterOwnedPluginRoom, enterPluginRoom, expectPluginStatus, startRoomPluginFixture, useOwnedActor } from "./room-plugin-fixture";
import { uploadThroughUi, chooseVersion, act } from "./plugin-author-ui";
import { observeFunctionalClient, writeFunctionalDiagnostics, type FunctionalObservation } from "./functional-diagnostics";

// Room invitations, RS2 and private config must never enter trace/video/snapshots.
test.use({ trace: "off", screenshot: "off", video: "off" });

const statusBody = (suffix: string) =>
  `export function init(context: RoomPluginContext) { return context.sdk.status.set(String(context.config.greeting) + ${JSON.stringify(suffix)}); }`;

test("isolated v2 Host installs, updates, rolls back, disables and deletes external behaviors in the room UI; a Member sees them live", async ({ browser }) => {
  test.setTimeout(480_000); const value = await startRoomPluginFixture(2);
  let author: Awaited<ReturnType<typeof createExternalAuthorProject>> | undefined;
  const diagnostics: FunctionalObservation[] = [];
  try {
    // External SDK compilation is setup, not room interaction. Do it before
    // opening real 3D clients; no engine rebuild, lease/VM guard or budget changes.
    author = await createExternalAuthorProject(await downloadPublicSdk(value.origin));
    const id = `external.t08-${randomUUID().replaceAll("-", "")}`;
    const secondId = `external.t08b-${randomUUID().replaceAll("-", "")}`;
    const v1 = await author.build(id, "1.0.0", ["status.set"], statusBody(" v1"));
    const v2 = await author.build(id, "1.0.1", ["status.set"], statusBody(" v2"));
    const secondArtifact = await author.build(secondId, "1.0.0", ["status.set"], statusBody(" second"));
    const prepare = async (_context: unknown, page: Parameters<typeof observeFunctionalClient>[0]) => { diagnostics.push(await observeFunctionalClient(page)); };
    const host = await enterOwnedPluginRoom(browser, value, prepare);
    await useOwnedActor(host, async () => {
      const member = await enterPluginRoom(browser, value, host.roomId, "member", "Owned plugin runtime Member", prepare);
      try {
        const panel = host.page.locator("#room-plugin-author"), message = host.page.locator("#room-plugin-author-message");
        await openMeetingPanel(host.page, "room");
        await expect(panel).toBeVisible({ timeout: 15_000 }); await expect(panel).toContainText("No packages uploaded");
        await expect(member.page.locator("#room-plugin-author")).toHaveAttribute("hidden", "");
        expect(member.requests.workers).toBe(0); expect(member.requests.wasm).toBe(0);

        await uploadThroughUi(host.page, v1);
        const entry = host.page.locator(`[data-plugin-id="${id}"]`);
        await expect(entry).toContainText("Not enabled in this room"); await expect(entry).toContainText("status.set");
        await expect(entry.locator('[data-capability="status.set"]')).not.toBeChecked();

        // Missing required settings and unconfirmed permissions never reach a binding write.
        await act(host.page, entry, "enable", "Check the settings");
        await entry.locator('[data-config-key="greeting"]').fill("<b>Hello</b>");
        await entry.locator('[data-capability="status.set"]').check();
        for (const observation of diagnostics) observation.mark("first-enable-click");
        await act(host.page, entry, "enable", "Behavior enabled");
        for (const observation of diagnostics) observation.mark("first-enable-ui-ack");
        await expectPluginStatus(member.page, "member-first-enable", "<b>Hello</b> v1", 45_000);
        await expectPluginStatus(host.page, "host-first-enable", "<b>Hello</b> v1");
        await writeFunctionalDiagnostics("F4-first-enable", await Promise.all(diagnostics.map(value => value.snapshot())));
        expect(await member.page.locator("#room-plugin-status-list b").count()).toBe(0);
        expect(member.requests.workers).toBeGreaterThan(0);

        await uploadThroughUi(host.page, v2);
        await chooseVersion(entry, "1.0.1");
        await expect(entry.locator('[data-capability="status.set"]')).toBeChecked();
        await expect(entry.locator('[data-config-key="greeting"]')).toHaveValue("<b>Hello</b>");
        await act(host.page, entry, "enable", "Behavior enabled");
        await expectPluginStatus(member.page, "member-update", "<b>Hello</b> v2");
        await chooseVersion(entry, "1.0.0");
        await act(host.page, entry, "enable", "Behavior enabled");
        await expectPluginStatus(member.page, "member-rollback", "<b>Hello</b> v1");
        await expect(entry).toContainText("Enabled, version 1.0.0");

        // A write made elsewhere replaces stale typed values instead of being overwritten by them.
        await entry.locator('[data-config-key="greeting"]').fill("typed but not saved");
        const library = (await privateHttp(value.origin, pluginPath(host.roomId, "packages"), "GET", bearer(host.session.token)))
          .json<{ revision: number; bindings: Array<{ pluginId: string; packageId: string; version: string; artifactSha256: string }> }>();
        const current = library.bindings.find(binding => binding.pluginId === id)!;
        const external = await privateHttp(value.origin, pluginPath(host.roomId, `bindings/${id}`), "PUT", bearer(host.session.token), {
          expectedRevision: library.revision, packageId: current.packageId, version: current.version, artifactSha256: current.artifactSha256,
          enabled: true, config: { greeting: "Changed elsewhere" }, approvedCapabilities: ["status.set"] });
        expect(external.status).toBe(200);
        await expect(entry.locator('[data-config-key="greeting"]')).toHaveValue("Changed elsewhere", { timeout: 15_000 });
        await expectPluginStatus(member.page, "member-external-write", "Changed elsewhere v1");

        await chooseVersion(entry, "1.0.1");
        await act(host.page, entry, "delete", "Package version deleted");
        await expect(entry.locator('[data-role="version"] option')).toHaveCount(1);
        await expect(entry.locator('[data-action="delete"]')).toHaveCount(0);

        await host.context.setOffline(true);
        await expect(message).toContainText("Offline", { timeout: 10_000 });
        await expect(entry.locator('[data-action="disable"]')).toBeDisabled();
        await host.context.setOffline(false);
        await expect(host.page.locator(`[data-plugin-id="${id}"] [data-action="disable"]`)).toBeEnabled({ timeout: 30_000 });

        await act(host.page, entry, "disable", "Behavior disabled");
        await expect(member.page.locator("#room-plugin-status-list")).not.toContainText("Changed elsewhere", { timeout: 15_000 });
        await expect(entry).toContainText("Disabled, version 1.0.0");

        // A second external package ID runs through the same SDK without any platform build.
        await uploadThroughUi(host.page, secondArtifact);
        const second = host.page.locator(`[data-plugin-id="${secondId}"]`);
        await second.locator('[data-config-key="greeting"]').fill("Second");
        await second.locator('[data-capability="status.set"]').check();
        await act(host.page, second, "enable", "Behavior enabled");
        await expectPluginStatus(member.page, "member-second-package", "Second second");

        await act(host.page, entry, "unbind", "Behavior removed");
        await expect(entry).toContainText("Not enabled in this room");
        await act(host.page, entry, "delete", "Package version deleted");
        await expect(entry).toHaveCount(0);
        await expect(member.page.locator("#room-plugin-status-list")).toContainText("Second second");
        for (const page of [host.page, member.page]) expect(await page.evaluate(marker => Reflect.has(window, marker), nativeMarker)).toBe(false);
        await author!.assertNotExecuted();
      } catch (error) {
        await writeFunctionalDiagnostics("F4-before-cleanup", await Promise.all(diagnostics.map(value => value.snapshot())));
        throw error;
      } finally { await member.context.close(); }
    });
  } finally {
    await Promise.allSettled(diagnostics.map(value => value.close()));
    await author?.close(); await value.close();
  }
});
