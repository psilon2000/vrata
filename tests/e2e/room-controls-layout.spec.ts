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
    const header = button.closest(".meeting-header")!.getBoundingClientRect();
    const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
    return {
      fullyInHeader: rect.width >= 48 && rect.height >= 48 &&
        rect.left >= Math.max(header.left, 0) && rect.right <= Math.min(header.right, innerWidth) &&
        rect.top >= Math.max(header.top, 0) && rect.bottom <= Math.min(header.bottom, innerHeight),
      receivesPointer: button.contains(hit)
    };
  });
  expect(visibility, when).toEqual({ fullyInHeader: true, receivesPointer: true });
}

for (const { viewport, isMobile } of [
  { viewport: { width: 1280, height: 720 }, isMobile: false },
  { viewport: { width: 390, height: 844 }, isMobile: true }
]) {
  test.describe(`${viewport.width}×${viewport.height}`, () => {
    test.use({ viewport, isMobile, hasTouch: isMobile });

    test("Stand up remains reachable when the room panel scrolls", async ({ page }) => {
      await page.setContent(html);
      await page.addStyleTag({ content: css });

      const panel = page.locator("#meeting-work-panel");
      const content = page.locator("#meeting-panel-scroll");
      const standUp = page.locator("#stand-up");
      await expect(standUp).toBeHidden();
      await standUp.evaluate(button => { button.hidden = false; });
      await expectStandUpReachable(standUp, "with the panel closed");

      // Exercise the layout in the open room section without starting a scene.
      await panel.evaluate(element => element.removeAttribute("hidden"));
      await page.locator("#meeting-advanced").evaluate(section => section.removeAttribute("hidden"));
      await expectStandUpReachable(standUp, "before scrolling");
      const scroll = await content.evaluate(scrollArea => {
        scrollArea.scrollTop = scrollArea.scrollHeight;
        return {
          moved: scrollArea.scrollTop > 0,
          atEnd: scrollArea.scrollHeight - scrollArea.clientHeight - scrollArea.scrollTop <= 1
        };
      });
      expect(scroll).toEqual({ moved: true, atEnd: true });
      await expectStandUpReachable(standUp, "after scrolling");
    });
  });
}

test.describe("Touch layout with a keyboard-sized visible viewport", () => {
  test.use({ isMobile: true, hasTouch: true });

  test("a long show list scrolls without covering personal controls", async ({ page }) => {
    await page.setContent(html);
    await page.addStyleTag({ content: css });
    await page.evaluate(() => {
      document.querySelector<HTMLElement>("#meeting-nav")!.hidden = true;
      document.querySelector<HTMLButtonElement>("#stand-up")!.hidden = false;
      document.querySelector("#meeting-transition-status")!.textContent =
        "Показ на главном экране уже запущен. Выберите другую поверхность, чтобы запустить ещё один показ.";
      const shows = document.querySelector<HTMLDetailsElement>("#meeting-active-shows")!;
      shows.hidden = false;
      shows.open = true;
      shows.querySelector("summary")!.textContent = "Активные показы: 8";
      const list = shows.querySelector("ul")!;
      for (let index = 0; index < 8; index++) {
        const row = document.createElement("li");
        const title = document.createElement("strong");
        title.textContent = "ДлинноеНазваниеДокументаБезПробелов.pdf";
        const stop = document.createElement("button");
        stop.textContent = "Остановить мой показ";
        row.append(title, stop);
        list.append(row);
      }
    });
    const shell = page.locator("#meeting-shell");
    const shows = page.locator(".meeting-shows");
    for (const { width, height, visibleHeight } of [
      { width: 390, height: 844, visibleHeight: 330 },
      { width: 480, height: 390, visibleHeight: 240 },
      { width: 600, height: 390, visibleHeight: 240 },
      { width: 844, height: 390, visibleHeight: 240 },
    ]) {
      await test.step(`${width}px wide, ${visibleHeight}px visible`, async () => {
        await page.setViewportSize({ width, height });
        await shell.evaluate((element, visible) => {
          element.setAttribute("data-low-viewport", "");
          element.style.setProperty("--meeting-viewport-bottom", `${innerHeight - visible}px`);
        }, visibleHeight);
        await expect(shell).toHaveCSS("height", `${visibleHeight}px`);
        for (const notesOpen of [true, false]) {
          await shell.evaluate((element, open) => {
            const panel = element.querySelector<HTMLElement>("#meeting-work-panel")!;
            panel.hidden = !open;
            element.querySelector<HTMLElement>("#meeting-notes")!.hidden = !open;
            const status = element.querySelector("#meeting-transition-status")!;
            if (open) {
              panel.querySelector("#meeting-panel-scroll")!.prepend(status);
              const editor = element.querySelector<HTMLTextAreaElement>("#notes-editor")!;
              editor.disabled = false;
              editor.scrollIntoView({ block: "center" });
            } else {
              panel.insertBefore(status, panel.querySelector("#meeting-to-scene"));
            }
          }, notesOpen);
          const layout = await shows.evaluate((element, { visibleHeight, notesOpen }) => {
            element.scrollTop = element.scrollHeight;
            const scroll = element.getBoundingClientRect();
            const button = element.querySelector<HTMLButtonElement>("li:last-child button")!;
            const stop = button.getBoundingClientRect();
            const microphone = document.querySelector<HTMLButtonElement>("#join-audio")!;
            const standUp = document.querySelector<HTMLButtonElement>("#stand-up")!;
            const targetVisible = (target: HTMLElement, box = target.getBoundingClientRect()) =>
              box.width >= 48 && box.height >= 48 && box.top >= -1 && box.bottom <= visibleHeight + 1 &&
              box.left >= -1 && box.right <= innerWidth + 1 &&
              target.contains(document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2));
            const editor = document.querySelector<HTMLTextAreaElement>("#notes-editor")!;
            const field = editor.getBoundingClientRect();
            const content = document.querySelector("#meeting-panel-scroll")!.getBoundingClientRect();
            const top = Math.max(field.top, content.top, 0);
            const bottom = Math.min(field.bottom, content.bottom, visibleHeight);
            return {
              scrollsVertically: element.scrollTop > 0,
              noHorizontalOverflow: element.scrollWidth <= element.clientWidth,
              lastStopVisible: stop.top >= scroll.top - 1 &&
                stop.bottom <= scroll.bottom + 1 && stop.left >= scroll.left - 1 && stop.right <= scroll.right + 1 &&
                targetVisible(button, stop),
              microphoneVisible: targetVisible(microphone),
              standUpVisible: targetVisible(standUp),
              notesEditorVisible: !notesOpen || (bottom - top >= 24 &&
                document.elementFromPoint(field.left + field.width / 2, (top + bottom) / 2) === editor)
            };
          }, { visibleHeight, notesOpen });
          expect(layout, notesOpen ? "with Notes" : "after closing Notes").toEqual({
            scrollsVertically: true, noHorizontalOverflow: true, lastStopVisible: true, microphoneVisible: true,
            standUpVisible: true, notesEditorVisible: true
          });
        }
      });
    }
  });
});
