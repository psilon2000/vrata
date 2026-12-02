import type { GuestSceneSwitchAccess, RoomRole, SceneEffectSwitchState } from "@vrata/shared-types";
import type { Ray } from "three";
import type { SceneEffects } from "../scene-effects.js";

/** Bind the confirmed switch state to the exact scene being displayed. */
export function createSceneSwitchRuntime(input: {
  canActivate(): boolean;
  role(): RoomRole;
  isRoomAdministrator?(): boolean;
  send(command: { versionId: string; effectId: string; enabled: boolean }): void;
}) {
  let effects: SceneEffects | undefined;
  let version: string | undefined;
  let state: SceneEffectSwitchState | undefined;
  let guestAccess: GuestSceneSwitchAccess | undefined;
  let lastActivation = -Infinity;
  const scoped = () => version && version === state?.versionId ? state : undefined;
  const guestEffectId = () => input.role() === "guest" && guestAccess?.versionId === version
    ? guestAccess?.effectId : undefined;
  const canSetAnyEffect = () => input.role() === "host" || input.isRoomAdministrator?.() === true;
  const sync = () => effects?.applySwitchState(scoped());
  return {
    bind(next: SceneEffects | undefined, versionId?: string) {
      effects = next;
      version = versionId;
      lastActivation = -Infinity;
      sync();
    },
    update(next?: SceneEffectSwitchState) { state = next; sync(); },
    updateGuestAccess(next?: GuestSceneSwitchAccess) { guestAccess = next; },
    pick(ray: Ray, max: number) {
      if (!input.canActivate() || !scoped()) return;
      const effectId = guestEffectId();
      if (canSetAnyEffect()) return effects?.pickSwitch(ray, max);
      if (effectId) return effects?.pickSwitch(ray, max, effectId);
    },
    activate(effectId: string, now = performance.now()) {
      const active = scoped();
      const target = active?.switches.find(item => item.id === effectId);
      if (!active || !target || !input.canActivate() || now - lastActivation < 250) return;
      if (!canSetAnyEffect() && guestEffectId() !== effectId) return;
      lastActivation = now;
      input.send({ versionId: active.versionId, effectId, enabled: !target.enabled });
    }
  };
}
