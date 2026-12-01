import test from "node:test";
import assert from "node:assert/strict";

import { loadSceneBundle } from "./scene-loader.js";

test("rejects legacy FBX assets for the baked PBR profile", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => {
    const response = new Response(JSON.stringify({
      schemaVersion: 1,
      sceneId: "baked-fbx",
      label: "Baked FBX",
      source: "runtime-test",
      glbPath: "scene.fbx",
      renderProfile: "baked-pbr-v1",
      spawnPoints: [{ id: "main", position: { x: 0, y: 0, z: 0 } }]
    }), {
      status: 200,
      headers: { "content-type": "application/json" }
    });
    Object.defineProperty(response, "url", { value: "https://example.com/scene.json" });
    return response;
  };

  try {
    await assert.rejects(
      loadSceneBundle({ bundleUrl: "https://example.com/scene.json" }),
      /unsupported_baked_pbr_asset:fbx/
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("GLB progress arrives before the response body finishes and read failures still reject", { timeout: 5000 }, async () => {
  const originalFetch = globalThis.fetch;
  let stream!: ReadableStreamDefaultController<Uint8Array>;
  const asset = new Response(new ReadableStream<Uint8Array>({ start(controller) { stream = controller; } }),
    { headers: { "content-length": "32" } });
  globalThis.fetch = async (input) => {
    if (String(input).endsWith(".glb")) return asset;
    const manifest = Response.json({
      schemaVersion: 1, sceneId: "stream", label: "Stream", source: "test", glbPath: "scene.glb", spawnPoints: []
    });
    Object.defineProperty(manifest, "url", { value: "https://example.com/scene.json" });
    return manifest;
  };
  try {
    let reportProgress!: (progress: [number, number | null]) => void;
    const progress = new Promise<[number, number | null]>(resolve => { reportProgress = resolve; });
    const scene = loadSceneBundle({
      bundleUrl: "https://example.com/scene.json",
      onAssetProgress: (loaded, expected) => reportProgress([loaded, expected])
    });
    const failure = assert.rejects(scene, /stream interrupted/);
    stream.enqueue(new Uint8Array(8));
    assert.deepEqual(await Promise.race([progress, scene]), [8, 32]);
    stream.error(new Error("stream interrupted"));
    await failure;
  } finally {
    globalThis.fetch = originalFetch;
  }
});
