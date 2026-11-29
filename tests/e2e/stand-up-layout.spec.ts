import { expect, test, type Locator } from "@playwright/test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const runtime = resolve(__dirname, "../../apps/runtime-web");
const html = readFileSync(resolve(runtime, "index.html"), "utf8")
  .replace(/<link rel="stylesheet"[^>]*>/g, "")
  .replace(/<script\b[^>]*>[\s\S]*?<\/script>/g, "");
const css = readFileSync(resolve(runtime, "src/styles.css"), "utf8");

async function expectStandUpReachable(standUp: Locator, when: string) {
  const visibility = await standUp.evaluate(button => {
    const rect = button.getBoundingClientRect();
    const hud = button.closest(".hud")!.getBoundingClientRect();
    const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
    return {
      fullyInHud: rect.width > 0 && rect.height > 0 &&
        rect.left >= Math.max(hud.left, 0) && rect.right <= Math.min(hud.right, innerWidth) &&
        rect.top >= Math.max(hud.top, 0) && rect.bottom <= Math.min(hud.bottom, innerHeight),
      receivesPointer: button.contains(hit)
    };
  });
  expect(visibility, when).toEqual({ fullyInHud: true, receivesPointer: true });
}

for (const { viewport, isMobile } of [
  { viewport: { width: 1280, height: 720 }, isMobile: false },
  { viewport: { width: 390, height: 844 }, isMobile: true }
]) {
  test.describe(`${viewport.width}×${viewport.height}`, () => {
    test.use({ viewport, isMobile, hasTouch: isMobile });

    test("Stand up remains reachable when the HUD scrolls", async ({ page }) => {
      await page.setContent(html);
      await page.addStyleTag({ content: css });

      const summary = page.locator(".hud-summary");
      const content = page.locator(".hud-content");
      const standUp = page.locator("#stand-up");
      await expect(standUp).toBeHidden();
      const gap = await content.evaluate(scrollArea => {
        const header = scrollArea.closest(".hud")!.querySelector(".hud-summary")!;
        return scrollArea.getBoundingClientRect().top - header.getBoundingClientRect().bottom;
      });
      expect(gap).toBeCloseTo(0);

      await standUp.evaluate(button => { button.hidden = false; });
      await expectStandUpReachable(standUp, "before scrolling");

      const scroll = await content.evaluate(scrollArea => {
        const before = scrollArea.scrollTop;
        scrollArea.scrollTop = scrollArea.scrollHeight;
        const lowerTools = scrollArea.querySelector("#meeting-advanced > summary")!;
        const tools = lowerTools.getBoundingClientRect();
        const bounds = scrollArea.getBoundingClientRect();
        const hit = document.elementFromPoint(tools.left + tools.width / 2, tools.top + tools.height / 2);
        return {
          moved: scrollArea.scrollTop > before,
          atEnd: scrollArea.scrollHeight - scrollArea.clientHeight - scrollArea.scrollTop <= 1,
          lowerToolsReachable: tools.top >= bounds.top && tools.bottom <= bounds.bottom && lowerTools.contains(hit)
        };
      });
      expect(scroll).toEqual({ moved: true, atEnd: true, lowerToolsReachable: true });
      await expectStandUpReachable(standUp, "after scrolling to the lower tools");

      const buttonBox = (await standUp.boundingBox())!;
      const contentBox = (await content.boundingBox())!;
      expect(buttonBox.y + buttonBox.height).toBeLessThanOrEqual(contentBox.y);

      const board = content.locator("#meeting-board > summary");
      const reachedBoard = await board.evaluate(tool => {
        const scrollArea = tool.closest(".hud-content")!;
        scrollArea.scrollTop = 0;
        // Mirror the tool navigation's scroll and focus without starting the room.
        tool.scrollIntoView({ block: "start" });
        (tool as HTMLElement).focus({ preventScroll: true });
        const rect = tool.getBoundingClientRect();
        const bounds = scrollArea.getBoundingClientRect();
        const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
        return scrollArea.scrollTop > 0 && rect.top >= bounds.top && rect.bottom <= bounds.bottom && tool.contains(hit);
      });
      expect(reachedBoard).toBe(true);
      await expectStandUpReachable(standUp, "after navigating to a tool");

      await summary.focus();
      await page.keyboard.press("Tab");
      await expect(standUp).toBeFocused();
      await page.keyboard.press("Shift+Tab");
      await expect(summary).toBeFocused();
      await page.keyboard.press("Enter");
      await expect(page.locator(".hud")).toHaveJSProperty("open", false);
      await expect(standUp).toBeHidden();
    });
  });
}
