import type { Object3D } from "three";

import { createRiggedAvatarInstance, type RiggedAvatarInstance } from "./avatar-instance.js";
import type { AvatarModelLoader } from "./avatar-loader.js";
import type { LoadedAvatarPreset } from "./avatar-types.js";

export interface AvatarRoomAssets {
  presets: LoadedAvatarPreset[];
  models: AvatarModelLoader;
}

/** One participant's instance; the room owns the shared model loader. */
export function createAvatarModelSlot(parent: Object3D) {
  let instance: RiggedAvatarInstance | null = null;
  let request = 0;

  function clear(): void {
    request++;
    instance?.dispose();
    instance = null;
  }

  return {
    get instance() { return instance; },
    clear,
    select(preset: LoadedAvatarPreset | undefined, models?: AvatarModelLoader,
      onState?: (state: "procedural" | "loading" | "loaded" | "failed") => void): void {
      clear();
      if (!preset?.model || !models) {
        onState?.("procedural");
        return;
      }
      const selection = request;
      onState?.("loading");
      void models.load(preset).then((source) => {
        if (selection !== request) return;
        if (!source) throw new Error("avatar_model_unavailable");
        instance = createRiggedAvatarInstance(source);
        instance.group.visible = false;
        parent.add(instance.group);
        onState?.("loaded");
      }).catch(() => {
        if (selection === request) onState?.("failed");
      });
    }
  };
}
