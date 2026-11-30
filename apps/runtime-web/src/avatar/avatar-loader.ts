import * as THREE from "three";
import { GLTFLoader, type GLTF } from "three/examples/jsm/loaders/GLTFLoader.js";

import { disposeSceneObject } from "../scene-dispose.js";
import { configureGltfLoader } from "../scene-loader.js";
import { createEmptyAvatarDiagnostics, type AvatarDiagnostics } from "./avatar-debug.js";
import { mergeAvatarCatalogWithRecipes, parseAvatarCatalog, parseAvatarRecipeCatalog } from "./avatar-catalog.js";
import type { AvatarCatalogV1, AvatarRecipeCatalogV1, LoadedAvatarPreset } from "./avatar-types.js";

export interface LoadedAvatarCatalog {
  catalog: AvatarCatalogV1;
  recipes: AvatarRecipeCatalogV1;
  presets: LoadedAvatarPreset[];
  baseUrl: string;
  diagnostics: AvatarDiagnostics;
}

export async function loadAvatarCatalog(input: {
  catalogUrl: string;
  signal?: AbortSignal;
}): Promise<LoadedAvatarCatalog> {
  const diagnostics = createEmptyAvatarDiagnostics();
  diagnostics.state = "loading";
  diagnostics.sandboxEntryPoint = input.catalogUrl;

  const options = { signal: input.signal };
  const catalogResponse = await fetch(input.catalogUrl, options);
  if (!catalogResponse.ok) {
    throw new Error(`failed_to_load_avatar_catalog:${catalogResponse.status}`);
  }
  const catalog = parseAvatarCatalog(await catalogResponse.json());
  const baseUrl = catalogResponse.url || new URL(input.catalogUrl, globalThis.location?.href).href;
  const recipesResponse = await fetch(new URL("avatar-recipes.v1.json", baseUrl), options);
  if (!recipesResponse.ok) {
    throw new Error(`failed_to_load_avatar_recipes:${recipesResponse.status}`);
  }
  const recipes = parseAvatarRecipeCatalog(await recipesResponse.json());
  const presets = mergeAvatarCatalogWithRecipes(catalog, recipes);
  for (const entry of presets) {
    const modelUrl = entry.preset.modelUrl ?? (catalog.packFormat === "glb-v1" ? catalog.packUrl : undefined);
    if (modelUrl) {
      entry.model = {
        url: modelUrl,
        baseUrl,
        packed: entry.preset.modelUrl === undefined
      };
    }
  }

  diagnostics.state = "loaded";
  diagnostics.catalogId = catalog.catalogId;
  diagnostics.packUrl = catalog.packUrl;
  diagnostics.packFormat = catalog.packFormat;
  diagnostics.presetCount = presets.length;
  diagnostics.validatorSummary = presets.map((preset) => `${preset.preset.avatarId}:${preset.preset.validation.triangleCount}`);

  return {
    catalog,
    recipes,
    presets,
    baseUrl,
    diagnostics
  };
}

export interface AvatarModelLoader {
  load(preset: LoadedAvatarPreset): Promise<THREE.Object3D | null>;
  dispose(): void;
}

export function createAvatarModelLoader(input: {
  renderer?: THREE.WebGLRenderer;
  loadGltf?: (url: string) => Promise<Pick<GLTF, "scene" | "scenes">>;
} = {}): AvatarModelLoader {
  let loader: GLTFLoader | undefined;
  const assets = new Map<string, Promise<Pick<GLTF, "scene" | "scenes">>>();
  let disposed = false;
  let pending = 0;

  const loadGltf = input.loadGltf ?? ((url: string) => {
    loader ??= configureGltfLoader(new GLTFLoader(), { renderer: input.renderer });
    return loader.loadAsync(url);
  });

  function disposeDecodersWhenIdle(): void {
    if (!disposed || pending !== 0 || !loader) return;
    loader.dracoLoader?.dispose();
    loader.ktx2Loader?.dispose();
    loader = undefined;
  }

  return {
    async load(preset) {
      if (disposed || !preset.model) return null;
      const { packed } = preset.model;
      const url = new URL(preset.model.url, preset.model.baseUrl).href;
      let asset = assets.get(url);
      if (!asset) {
        pending++;
        asset = Promise.resolve().then(() => loadGltf(url)).catch((error) => {
          assets.delete(url);
          throw error;
        }).finally(() => {
          pending--;
          disposeDecodersWhenIdle();
        });
        assets.set(url, asset);
      }
      const gltf = await asset;
      if (disposed) return null;
      if (!packed) return gltf.scene;
      const { avatarId } = preset.preset;
      const model = gltf.scene.getObjectByName(avatarId)
        ?? gltf.scene.getObjectsByProperty("isGroup", true).find((node) => node.userData.preset === avatarId);
      if (!model) throw new Error(`avatar_preset_missing_from_pack:${avatarId}`);
      return model;
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      for (const asset of assets.values()) {
        void asset.then((gltf) => {
          // Different scenes in one GLB can share GPU resources.
          disposeSceneObject(new THREE.Group().add(...gltf.scenes));
        }, () => {});
      }
      assets.clear();
      disposeDecodersWhenIdle();
    }
  };
}
