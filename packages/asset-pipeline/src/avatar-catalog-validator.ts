import { createHash } from "node:crypto";
import { readFile, realpath } from "node:fs/promises";
import { basename, dirname, extname, isAbsolute, relative, resolve, sep } from "node:path";

import decodeWebp, { init as initWebp } from "@jsquash/webp/decode.js";
import type { AvatarCatalogV1 } from "@vrata/shared-types";

import { inspectAvatarPreset, openAvatarGlb } from "./avatar-glb.js";
import { validateAvatarBudgets, validateAvatarPack, type AvatarPackValidationResult } from "./validator.js";

const assetBase = new URL("https://local.invalid/assets/avatars/");
const presetIds = Array.from({ length: 10 }, (_, index) => `preset-${String(index + 1).padStart(2, "0")}`);
let webpReady: Promise<void> | undefined;

async function resolveAsset(root: string, catalogUrl: URL, reference: string, extension: string): Promise<string> {
  const url = new URL(reference, catalogUrl);
  const pathname = decodeURIComponent(url.pathname);
  if (url.origin !== assetBase.origin || !pathname.startsWith(assetBase.pathname)
    || extname(pathname) !== extension || url.username || url.password) {
    throw new Error(`expected_local_${extension.slice(1)}_asset`);
  }
  const relativePath = pathname.slice(assetBase.pathname.length);
  const path = await realpath(resolve(root, relativePath));
  const local = relative(root, path);
  if (isAbsolute(local) || local === ".." || local.startsWith(`..${sep}`)) throw new Error("asset_outside_catalog");
  return path;
}

async function inspectPreview(path: string): Promise<string> {
  const bytes = await readFile(path);
  const header = bytes.toString("ascii", 0, 12);
  if (bytes.length < 20 || header.slice(0, 4) !== "RIFF" || header.slice(8) !== "WEBP"
    || bytes.readUInt32LE(4) + 8 !== bytes.length) {
    throw new Error("invalid_webp_container");
  }
  webpReady ??= readFile(new URL(import.meta.resolve("@jsquash/webp/codec/dec/webp_dec.wasm")))
    .then((wasmBinary) => initWebp({ wasmBinary }));
  await webpReady;
  await decodeWebp(Uint8Array.from(bytes).buffer);
  return createHash("sha256").update(bytes).digest("hex");
}

function detail(error: unknown): string {
  if (error instanceof Error) {
    return (error as NodeJS.ErrnoException).code ?? error.message;
  }
  return String(error);
}

export async function validateAvatarCatalog(
  catalogPath: string, recipesPath: string, { requireRelease = false } = {}
): Promise<AvatarPackValidationResult> {
  const reasons: string[] = [];
  try {
    const catalog = JSON.parse(await readFile(catalogPath, "utf8")) as AvatarCatalogV1;
    const recipes = JSON.parse(await readFile(recipesPath, "utf8")) as {
      schemaVersion?: number;
      recipes: Array<{ avatarId: string; rig?: string }>;
    };
    reasons.push(...validateAvatarPack({
      rig: catalog.rig,
      packFormat: catalog.packFormat,
      packUrl: catalog.packUrl,
      presets: (catalog.presets ?? []).map(({ avatarId, validation }) => ({
        ...validation,
        avatarId
      }))
    }).reasons);

    const presets = catalog.presets ?? [];
    const recipeRigs = new Map((recipes.recipes ?? []).map(({ avatarId, rig }) => [avatarId, rig]));
    if (requireRelease) {
      if (catalog.schemaVersion !== 1 || recipes.schemaVersion !== 1
        || !catalog.catalogId?.trim() || !catalog.assetVersion?.trim()) {
        reasons.push("invalid_release_catalog_schema");
      }
      if (recipeRigs.size !== recipes.recipes?.length) reasons.push("duplicate_recipe_id");
      const ids = new Set(presets.map(({ avatarId }) => avatarId));
      for (const id of presetIds) {
        if (!ids.has(id)) reasons.push(`missing_preset:${id}`);
      }
    }

    const root = await realpath(dirname(catalogPath));
    const catalogUrl = new URL(encodeURIComponent(basename(catalogPath)), assetBase);
    const models = new Map<string, Awaited<ReturnType<typeof openAvatarGlb>>>();
    const bindings = new Set<string>();
    const previews = new Set<string>();
    const skeletons = new Set<string>();
    for (const preset of presets) {
      const { avatarId, modelUrl, thumbnailUrl, validation } = preset;
      const recipeId = preset.recipeId ?? (requireRelease ? "" : avatarId);
      if (!recipeRigs.has(recipeId)) reasons.push(`missing_recipe:${avatarId}:${recipeId}`);
      else if ((requireRelease || recipeRigs.get(recipeId) !== undefined) && recipeRigs.get(recipeId) !== catalog.rig) {
        reasons.push(`recipe_rig_mismatch:${avatarId}`);
      }
      if (requireRelease && !preset.label?.trim()) reasons.push(`missing_preset_label:${avatarId}`);

      const packed = modelUrl === undefined && catalog.packFormat === "glb-v1";
      const reference = packed ? catalog.packUrl : modelUrl;
      if (reference === undefined && !requireRelease) continue;
      if (typeof reference !== "string" || !reference.trim()) reasons.push(`missing_model:${avatarId}`);
      else {
        try {
          const path = await resolveAsset(root, catalogUrl, reference, ".glb");
          let model = models.get(path);
          if (!model) {
            model = await openAvatarGlb(await readFile(path));
            models.set(path, model);
          }
          const measured = inspectAvatarPreset(model, avatarId, packed, requireRelease && !packed);
          reasons.push(...validateAvatarBudgets({ avatarId, ...measured }));
          if (bindings.has(measured.binding)) reasons.push(`duplicate_model_binding:${avatarId}`);
          bindings.add(measured.binding);
          skeletons.add(measured.skeletonSignature);
          for (const metric of ["triangleCount", "materialCount", "textureCount"] as const) {
            if (measured[metric] !== validation?.[metric]) {
              reasons.push(`glb_metric_mismatch:${avatarId}:${metric}:${measured[metric]}`);
            }
          }
        } catch (error) {
          reasons.push(`invalid_model:${avatarId}:${detail(error)}`);
        }
      }
      if (typeof thumbnailUrl === "string" && thumbnailUrl.trim()) {
        try {
          const path = await resolveAsset(root, catalogUrl, thumbnailUrl, ".webp");
          const digest = await inspectPreview(path);
          if (requireRelease && previews.has(digest)) reasons.push(`duplicate_preview:${avatarId}`);
          previews.add(digest);
        } catch (error) {
          reasons.push(`invalid_preview:${avatarId}:${detail(error)}`);
        }
      } else if (requireRelease) {
        reasons.push(`missing_preview:${avatarId}`);
      }
    }
    if (skeletons.size > 1) reasons.push("mismatched_glb_skeleton");
  } catch (error) {
    reasons.push(`invalid_avatar_catalog:${detail(error)}`);
  }
  return { ok: reasons.length === 0, reasons: [...new Set(reasons)] };
}
