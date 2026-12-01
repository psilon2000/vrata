import test from "node:test";
import assert from "node:assert/strict";
import * as THREE from "three";

import { createAvatarModelLoader, loadAvatarCatalog } from "./avatar-loader.js";
import type { LoadedAvatarPreset } from "./avatar-types.js";

test("loadAvatarCatalog loads procedural technical assets without pack fetch", async () => {
  const originalFetch = globalThis.fetch;
  let fetchCount = 0;
  globalThis.fetch = async (input) => {
    fetchCount += 1;
    const url = String(input);
    if (url.endsWith("catalog.v1.json")) {
      return new Response(JSON.stringify({
        schemaVersion: 1,
        catalogId: "technical-v1",
        assetVersion: "v1",
        rig: "humanoid-v1",
        packUrl: "/assets/avatars/avatar-pack.v1.glb",
        packFormat: "procedural-debug-v1",
        presets: Array.from({ length: 10 }, (_, index) => ({
          avatarId: `preset-${String(index + 1).padStart(2, "0")}`,
          label: `Preset ${index + 1}`,
          recipeId: `preset-${String(index + 1).padStart(2, "0")}`,
          validation: {
            triangleCount: 12000,
            materialCount: 1,
            textureCount: 1,
            morphTargets: ["blink", "viseme-aa"],
            animationClips: ["idle"],
            skeletonSignature: "humanoid-v1/base"
          }
        }))
      }), { status: 200, headers: { "content-type": "application/json" } });
    }
    if (url.endsWith("avatar-recipes.v1.json")) {
      return new Response(JSON.stringify({
        schemaVersion: 1,
        recipes: Array.from({ length: 10 }, (_, index) => ({
          schemaVersion: 1,
          avatarId: `preset-${String(index + 1).padStart(2, "0")}`,
          rig: "humanoid-v1",
          bodyVariant: "base",
          headVariant: "round",
          hairVariant: "short",
          outfitVariant: "hoodie",
          palette: { skin: "#f2d1b3", primary: "#355c7d", accent: "#f67280" },
          accessories: []
        }))
      }), { status: 200, headers: { "content-type": "application/json" } });
    }
    return new Response("not found", { status: 404 });
  };

  try {
    const loaded = await loadAvatarCatalog({ catalogUrl: "https://example.com/assets/avatars/catalog.v1.json" });
    assert.equal(loaded.presets.length, 10);
    assert.equal(loaded.diagnostics.packFormat, "procedural-debug-v1");
    assert.equal(fetchCount, 2);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("loadAvatarCatalog fails on missing recipe payload", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input) => {
    const url = String(input);
    if (url.endsWith("catalog.v1.json")) {
      return new Response(JSON.stringify({
        schemaVersion: 1,
        catalogId: "technical-v1",
        assetVersion: "v1",
        rig: "humanoid-v1",
        packUrl: "/assets/avatars/avatar-pack.v1.glb",
        packFormat: "procedural-debug-v1",
        presets: [{
          avatarId: "preset-01",
          label: "Preset 1",
          recipeId: "preset-01",
          validation: {
            triangleCount: 12000,
            materialCount: 1,
            textureCount: 1,
            morphTargets: ["blink", "viseme-aa"],
            animationClips: ["idle"],
            skeletonSignature: "humanoid-v1/base"
          }
        }]
      }), { status: 200, headers: { "content-type": "application/json" } });
    }
    if (url.endsWith("avatar-recipes.v1.json")) {
      return new Response(JSON.stringify({ schemaVersion: 1, recipes: [] }), {
        status: 200,
        headers: { "content-type": "application/json" }
      });
    }
    return new Response("not found", { status: 404 });
  };

  try {
    await assert.rejects(
      () => loadAvatarCatalog({ catalogUrl: "https://example.com/assets/avatars/catalog.v1.json" }),
      /missing_avatar_recipe:preset-01/
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("model loader retries a failed request and cleans up a response after room exit", async () => {
  type Model = { scene: THREE.Group; scenes: THREE.Group[] };
  let finish!: (model: Model) => void;
  let attempts = 0;
  const models = createAvatarModelLoader({
    loadGltf: (url) => {
      attempts++;
      assert.equal(url, "https://example.com/assets/avatars/models/north.v1.glb");
      if (attempts === 1) return Promise.reject(new Error("offline"));
      return new Promise((resolve) => { finish = resolve; });
    }
  });
  const preset = {
    model: { url: "models/north.v1.glb", baseUrl: "https://example.com/assets/avatars/catalog.v1.json", packed: false }
  } as LoadedAvatarPreset;
  await assert.rejects(models.load(preset), /offline/);

  let disposed = false;
  const mesh = new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshBasicMaterial());
  mesh.geometry.addEventListener("dispose", () => { disposed = true; });
  const scene = new THREE.Group().add(mesh);
  const load = models.load(preset);
  await Promise.resolve();
  models.dispose();
  finish({ scene, scenes: [scene] });
  assert.equal(await load, null);
  assert.equal(disposed, true);
  assert.equal(attempts, 2);
});
