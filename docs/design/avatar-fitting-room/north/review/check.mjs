import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { mkdir, readFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import { avatarPackBudgets as budgets } from "../../../../../packages/asset-pipeline/dist/validator.js";

const runtimeRequire = createRequire(new URL("../../../../../apps/runtime-web/package.json", import.meta.url));
const threeRoot = resolve(dirname(runtimeRequire.resolve("three")), "..");
const glbPath = resolve(process.argv[2] ?? fileURLToPath(new URL("../../../../../apps/runtime-web/public/assets/avatars/models/north.v1.glb", import.meta.url)));
const screenshotDir = process.argv[3];
const preset = process.argv[4] ?? "preset-01";
const glb = await readFile(glbPath);
const html = await readFile(new URL("viewer.html", import.meta.url));

const browser = await chromium.launch({ args: ["--enable-webgl", "--enable-unsafe-swiftshader"] });
try {
  const page = await browser.newPage({ viewport: { width: 1560, height: 1110 } });
  await page.route("http://localhost/**", async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path === "/") {
      await route.fulfill({ body: html, contentType: "text/html" });
    } else if (path === "/avatar.glb") {
      await route.fulfill({ body: glb, contentType: "model/gltf-binary" });
    } else if (/^\/three\/(?:build|examples\/jsm)\/[a-zA-Z0-9/._-]+\.js$/.test(path)) {
      await route.fulfill({
        body: await readFile(join(threeRoot, path.slice("/three/".length))),
        contentType: "text/javascript"
      });
    } else {
      await route.abort();
    }
  });
  await page.goto("http://localhost/");
  const report = await page.evaluate(() => window.inspectAvatar());
  assert.equal(report.revision, "176");
  assert.equal(report.rig, budgets.supportedRig);
  assert.equal(report.preset, preset);
  assert.deepEqual(report.morphs, [...budgets.requiredMorphTargets].sort());
  assert.deepEqual(report.clips, [...budgets.requiredAnimationClips]);
  assert.ok(Math.abs(report.idleDuration - 4) < .05);
  assert.equal(report.skinCount, report.meshCount);
  assert.ok(report.skinCount >= 9);
  assert.ok(report.hierarchy);
  assert.ok(report.triangles > 0 && report.triangles <= budgets.maxTriangles, `triangles: ${report.triangles}`);
  assert.ok(report.materials > 0 && report.materials <= budgets.maxMaterials);
  assert.ok(report.textures <= budgets.maxTextures);
  assert.ok(report.blinkMovement > .025 && report.speechMovement > .014);
  if (["preset-06", "preset-10"].includes(preset)) {
    assert.ok(report.beardSpeechMovement > .018, `The beard for ${preset} follows the opening mouth`);
  }
  assert.ok(report.turnMovement > .025 && report.idleMovement > .005);
  assert.ok(report.headPivot > 1.46 && report.headPivot < 1.48);
  console.log(JSON.stringify(report, null, 2));
  if (screenshotDir) {
    await mkdir(screenshotDir, { recursive: true });
    for (const view of await page.locator("figure").all()) {
      const name = await view.getAttribute("data-view");
      await view.locator("canvas").screenshot({ path: join(screenshotDir, `${name}.png`) });
    }
  }
} finally {
  await browser.close();
}
