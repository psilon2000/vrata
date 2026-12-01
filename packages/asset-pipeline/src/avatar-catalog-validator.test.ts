import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import type { GLTF } from "@gltf-transform/core";
import type { AvatarCatalogV1 } from "@vrata/shared-types";

import { validateAvatarCatalog } from "./avatar-catalog-validator.js";
import { inspectAvatarPreset, openAvatarGlb } from "./avatar-glb.js";

const execFileAsync = promisify(execFile);
const assets = fileURLToPath(new URL("../../../apps/runtime-web/public/assets/avatars/", import.meta.url));
const cli = fileURLToPath(new URL("./cli.js", import.meta.url));
const catalogName = "catalog.v1.json";
const recipesName = "avatar-recipes.v1.json";

function editGlb(bytes: Buffer, edit: (json: GLTF.IGLTF) => void): Buffer {
  const endOfJson = 20 + bytes.readUInt32LE(12);
  const gltf = JSON.parse(bytes.toString("utf8", 20, endOfJson)) as GLTF.IGLTF;
  edit(gltf);
  const json = Buffer.from(JSON.stringify(gltf));
  const paddedLength = Math.ceil(json.length / 4) * 4;
  const result = Buffer.concat([bytes.subarray(0, 20), json, Buffer.alloc(paddedLength - json.length, 0x20), bytes.subarray(endOfJson)]);
  result.writeUInt32LE(result.length, 8);
  result.writeUInt32LE(paddedLength, 12);
  return result;
}

test("the avatar release CLI accepts the ten published models and previews", async () => {
  const { stdout } = await execFileAsync(process.execPath, [
    cli, "--avatar-release", "--avatar-catalog", join(assets, catalogName), "--avatar-recipes", join(assets, recipesName)
  ]);
  assert.deepEqual(JSON.parse(stdout), { ok: true, reasons: [] });
});

test("the avatar release CLI rejects broken assets even with valid budget declarations", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "vrata-avatar-release-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await cp(assets, root, { recursive: true });
  const catalogPath = join(root, catalogName);
  const recipesPath = join(root, recipesName);
  const catalog = JSON.parse(await readFile(catalogPath, "utf8")) as AvatarCatalogV1;
  const [north, orbit, beacon, canvas, signal, harbor, pulse, studio] = catalog.presets;
  const originalNorth = await readFile(join(root, north.modelUrl!));
  // Keep the GLB header and JSON readable but cut the data needed by the accessors.
  const truncated = originalNorth.subarray(0, originalNorth.length - 16);
  truncated.writeUInt32LE(truncated.length, 8);
  await writeFile(join(root, north.modelUrl!), truncated);
  const orbitPath = join(root, orbit.modelUrl!);
  await writeFile(orbitPath, editGlb(await readFile(orbitPath), (gltf) => {
    const face = gltf.meshes!.find(({ extras }) => Array.isArray(extras?.targetNames))!;
    face.extras = { ...face.extras, targetNames: ["blink", "smile"] };
  }));
  const beaconPath = join(root, beacon.modelUrl!);
  await writeFile(beaconPath, editGlb(await readFile(beaconPath), (gltf) => {
    const head = gltf.nodes!.find(({ name }) => name === "head")!;
    head.translation![1] += 0.01;
  }));
  const canvasPath = join(root, canvas.modelUrl!);
  await writeFile(canvasPath, editGlb(await readFile(canvasPath), (gltf) => {
    // A second rendered instance shares the mesh, but draws all its triangles again.
    for (const instance of gltf.nodes!.filter(({ mesh }) => mesh !== undefined)) {
      gltf.scenes![0].nodes!.push(gltf.nodes!.push({ ...instance, name: `copy-${instance.name}` }) - 1);
    }
  }));
  const signalPath = join(root, signal.modelUrl!);
  await writeFile(signalPath, editGlb(await readFile(signalPath), (gltf) => {
    gltf.animations!.find(({ name }) => name === "idle")!.name = "other";
  }));
  const harborPath = join(root, harbor.modelUrl!);
  await writeFile(harborPath, editGlb(await readFile(harborPath), (gltf) => {
    gltf.nodes!.find(({ name }) => name === "Palm.right")!.name = "other";
  }));
  await rm(join(root, signal.thumbnailUrl!));
  await writeFile(join(root, harbor.thumbnailUrl!), "not a WebP image");
  delete pulse.modelUrl;
  studio.recipeId = "missing-recipe";
  studio.modelUrl = beacon.modelUrl;
  catalog.presets[9].avatarId = catalog.presets[8].avatarId;
  await writeFile(catalogPath, JSON.stringify(catalog));

  await assert.rejects(execFileAsync(process.execPath, [
    cli, "--avatar-release", "--avatar-catalog", catalogPath, "--avatar-recipes", recipesPath
  ]), (error: { code: number; stdout: string }) => {
    assert.equal(error.code, 1);
    const { ok, reasons } = JSON.parse(error.stdout) as { ok: boolean; reasons: string[] };
    assert.equal(ok, false);
    assert.ok(reasons.some((reason) => reason.startsWith("invalid_model:preset-01:invalid_glb:")), error.stdout);
    for (const reason of [
      "invalid_model:preset-02:missing_glb_face_morphs",
      "mismatched_glb_skeleton",
      "preset_over_triangle_budget:preset-04",
      "invalid_model:preset-05:missing_glb_idle_clip",
      "invalid_preview:preset-05:ENOENT",
      "invalid_model:preset-06:missing_glb_skinned_palm:Palm.right",
      "invalid_preview:preset-06:invalid_webp_container",
      "missing_model:preset-07",
      "missing_recipe:preset-08:missing-recipe",
      "invalid_model:preset-08:invalid_glb_rig_or_preset_tag",
      "duplicate_preset_id:preset-09",
      "missing_preset:preset-10"
    ]) {
      assert.ok(reasons.includes(reason), `${reason}: ${error.stdout}`);
    }
    return true;
  });
});

test("a packed binding measures only the selected subtree of the default scene", async () => {
  const bytes = await readFile(join(assets, "models/north.v1.glb"));
  const packed = await openAvatarGlb(editGlb(bytes, (gltf) => {
    const scene = gltf.scenes![0];
    const group = gltf.nodes!.push({ name: "preset-01", children: scene.nodes }) - 1;
    const material = gltf.materials!.push({ name: "Unselected material" }) - 1;
    const mesh = gltf.meshes!.push({ primitives: [{ ...gltf.meshes![0].primitives[0], material }] }) - 1;
    const otherModel = gltf.nodes!.push({ mesh, name: "unselected" }) - 1;
    const unselectedScene = gltf.nodes!.push({ name: "preset-02" }) - 1;
    scene.nodes = [group, otherModel];
    gltf.scenes!.push({ name: "Unused scene", nodes: [unselectedScene] });
  }));
  const result = inspectAvatarPreset(packed, "preset-01", true, false);
  assert.equal(result.triangleCount, 14_772);
  assert.equal(result.materialCount, 2);
  assert.equal(result.textureCount, 0);
  assert.throws(() => inspectAvatarPreset(packed, "preset-02", true, false), /missing_glb_preset/);
});

test("legacy procedural catalogs can still use recipes without model or preview files", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "vrata-avatar-legacy-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const catalog = JSON.parse(await readFile(join(assets, catalogName), "utf8")) as AvatarCatalogV1;
  for (const preset of catalog.presets) {
    delete preset.modelUrl;
    preset.thumbnailUrl = `/assets/avatars/${preset.thumbnailUrl}`;
  }
  await writeFile(join(root, catalogName), JSON.stringify(catalog));
  await cp(join(assets, recipesName), join(root, recipesName));
  assert.deepEqual(await validateAvatarCatalog(join(root, catalogName), join(root, recipesName)), { ok: true, reasons: [] });
  const strict = await validateAvatarCatalog(join(root, catalogName), join(root, recipesName), { requireRelease: true });
  assert.equal(strict.ok, false);
  assert.ok(strict.reasons.includes("missing_model:preset-01"));
});
