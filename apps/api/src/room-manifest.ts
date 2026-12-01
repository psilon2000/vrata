import type { IncomingMessage } from "node:http";
import type { RoomRecord, Storage } from "./storage.js";

import { defaultManifest, type RoomManifest } from "./default-room-manifest.js";
import { isDevRoleQueryAllowed } from "./feature-flags.js";
import { getDefaultRoomStateUrl } from "./public-endpoints.js";
import { sanitizeRoomVisibility } from "./room-input.js";
import { privateRoomGuestAccessApproved } from "./private-room-guest-access.js";
import { isRoomDisabled } from "./room-session-control.js";
import { referenceTemplateContract } from "@vrata/templates";

export function createRoomManifestBuilder(storagePromise: Promise<Pick<Storage, "getRoom" | "getTemplateVersion" | "listAssets"> & Partial<Pick<Storage,"getPrivateSceneVersion">>>) {
  async function buildManifest(roomId: string, request?: IncomingMessage, checkedRoom?: RoomRecord | null): Promise<RoomManifest> {
    const storage = await storagePromise;
    // An explicit snapshot (including null) must be the same one whose access
    // was checked; a second read could substitute a newly created private room.
    const room = checkedRoom === undefined ? await storage.getRoom(roomId) : checkedRoom;
    if (!room) {
      const templateVersion = await storage.getTemplateVersion("meeting-room-basic", "0.1.0");
      if (!templateVersion) throw new Error("template_version_not_found:meeting-room-basic");
      return defaultManifest(roomId, request, templateVersion);
    }
    const roomAssets = (await storage.listAssets()).filter((asset) => room.assetIds.includes(asset.assetId));
    const contract = referenceTemplateContract(room.templateSnapshot);
    const privateVersion=room.managed?.kind==="custom" && room.managed.publishedVersionId ?
      await storage.getPrivateSceneVersion?.(room.tenantId,room.managed.publishedVersionId) : null;
    const sceneFile=privateVersion?.files.find(f=>f.path==="scene.json"), modelFile=privateVersion?.files.find(f=>f.path==="scene.glb");
    return {
      schemaVersion: 1,
      tenantId: room.tenantId,
      roomId: room.roomId,
      roomType: room.roomType ?? "standard",
      ownerParticipantId: room.ownerParticipantId ?? null,
      template: room.templateId,
      templateVersion: room.templateVersion,
      templateSnapshot: room.templateSnapshot,
      ...(privateVersion && sceneFile && modelFile ? {privateScene:{bundleVersionId:privateVersion.bundleVersionId,contentHash:privateVersion.contentHash,
        integrity:{manifestSha256:sceneFile.sha256,assetSha256:modelFile.sha256}}} : {}),
      sceneBundle: room.sceneBundleUrl ? { url: room.sceneBundleUrl, ...(contract ? { integrity: { manifestSha256: contract.assetLock.sceneManifest.sha256, assetSha256: contract.assetLock.sceneAsset.sha256 } } : {}) } : undefined,
      realtime: {
        roomStateUrl: getDefaultRoomStateUrl(request)
      },
      theme: room.theme ?? {
        primaryColor: "#5fc8ff",
        accentColor: "#163354"
      },
      assets: roomAssets.map((asset) => ({
        assetId: asset.assetId,
        kind: asset.kind,
        url: asset.url,
        processedUrl: asset.processedUrl,
        validationStatus: asset.validationStatus
      })),
      features: room.features,
      avatars: {
        avatarsEnabled: room.avatarConfig?.avatarsEnabled ?? true,
        avatarCatalogUrl: room.avatarConfig?.avatarCatalogUrl,
        avatarQualityProfile: room.avatarConfig?.avatarQualityProfile ?? "desktop-standard",
        avatarPoseBinaryEnabled: process.env.FEATURE_AVATAR_POSE_BINARY !== "false",
        avatarLipsyncEnabled: process.env.FEATURE_AVATAR_LIPSYNC === "true",
        avatarLegIkEnabled: process.env.FEATURE_AVATAR_LEG_IK === "true",
        avatarFallbackCapsulesEnabled: room.avatarConfig?.avatarFallbackCapsulesEnabled ?? true,
        avatarSeatsEnabled: room.avatarConfig?.avatarSeatsEnabled ?? true,
        avatarCustomizationEnabled: process.env.FEATURE_AVATAR_CUSTOMIZATION === "true"
      },
      quality: { default: "desktop-standard", mobile: "mobile-lite", xr: "xr" },
      access: {
        joinMode: "link",
        guestAllowed: room.managed?.kind === "custom"
          ? privateRoomGuestAccessApproved(room) && ["invite", "public"].includes(room.managed.guestAccess ?? "owner")
          : room.guestAllowed ?? true,
        roleQueryAllowed: isDevRoleQueryAllowed(), visibility: sanitizeRoomVisibility(room.visibility), disabled: isRoomDisabled(room)
      }
    };
  }

  return buildManifest;
}
