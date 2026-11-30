import type { RuntimeFrameContext } from "../input/runtime-frame-context.js";
import type { MessageKey } from "../i18n/i18n.js";
import type { AvatarPickerOption } from "../avatar/avatar-picker.js";

// While the menu is open, the controller points at the panel and locomotion gets no input.
export const XR_MENU_ACTIONS = ["microphone", "to_screen", "leave", "close", "stand", "avatars"] as const;
export type XrRoomMenuAction = typeof XR_MENU_ACTIONS[number];
export type XrAvatarAction = `avatar:${string}`;
export type XrMenuAction = XrRoomMenuAction | XrAvatarAction;
export type XrMenuPage = "room" | "avatars";
export const XR_LEAVE_CONFIRM_MS = 4000;

export function xrAvatarAction(avatarId: string): XrAvatarAction {
  return `avatar:${avatarId}`;
}

export interface XrMenuState {
  open: boolean;
  page: XrMenuPage;
  leaveArmedUntilMs: number | null;
  menuPressedLastFrame: boolean;
}

export type XrMenuCommand = { type: "toggle_microphone" } | { type: "end_xr_session" } | { type: "leave_space" } | { type: "stand" }
  | { type: "select_avatar"; avatarId: string };

export interface XrMenuStepInput {
  presenting: boolean;
  menuPressed: boolean;
  confirm: boolean;
  hoveredAction: XrMenuAction | null;
  avatarOptions?: readonly AvatarPickerOption[];
  seated?: boolean;
  nowMs: number;
}

export interface XrMenuStep {
  state: XrMenuState;
  command: XrMenuCommand | null;
  opened: boolean;
}

export function createXrMenuState(): XrMenuState {
  return { open: false, page: "room", leaveArmedUntilMs: null, menuPressedLastFrame: false };
}

/** One frame of the menu from one input sample. Leaving needs a second press within a few seconds. */
export function stepXrMenu(state: XrMenuState, input: XrMenuStepInput): XrMenuStep {
  if (!input.presenting) return { state: createXrMenuState(), command: null, opened: false };
  const toggled = input.menuPressed && !state.menuPressedLastFrame;
  const hasAvatars = Boolean(input.avatarOptions?.length);
  let open = (toggled ? !state.open : state.open) && (state.page === "room" || hasAvatars);
  let page = state.page;
  let leaveArmedUntilMs = open && state.leaveArmedUntilMs !== null && input.nowMs <= state.leaveArmedUntilMs ? state.leaveArmedUntilMs : null;
  let command: XrMenuCommand | null = null;
  const action = open && !toggled && input.confirm ? input.hoveredAction : null;
  if (action === "close") {
    open = false;
  } else if (action && page === "avatars") {
    const option = input.avatarOptions?.find(({ avatarId }) => xrAvatarAction(avatarId) === action);
    if (option) {
      open = false;
      command = { type: "select_avatar", avatarId: option.avatarId };
    }
  } else {
    switch (action) {
      case "avatars":
        if (hasAvatars) {
          page = "avatars";
          leaveArmedUntilMs = null;
        }
        break;
      case "stand":
        if (input.seated) { open = false; command = { type: "stand" }; }
        break;
      case "to_screen":
        open = false;
        command = { type: "end_xr_session" };
        break;
      case "microphone":
        command = { type: "toggle_microphone" };
        break;
      case "leave":
        if (leaveArmedUntilMs !== null) {
          open = false;
          command = { type: "leave_space" };
        } else {
          leaveArmedUntilMs = input.nowMs + XR_LEAVE_CONFIRM_MS;
        }
        break;
    }
  }
  if (!open) leaveArmedUntilMs = null;
  return {
    state: { open, page: open ? page : "room", leaveArmedUntilMs, menuPressedLastFrame: input.menuPressed },
    command,
    opened: open && !state.open
  };
}

/**
 * Whether the menu takes this frame's input: it is open, or B/Y opens it right now. Decided before locomotion runs,
 * so a trigger or stick pressed together with B/Y on the opening frame is not a teleport or a turn.
 */
export function xrMenuOwnsFrame(state: XrMenuState, input: { presenting: boolean; menuPressed: boolean }): boolean {
  return input.presenting && (state.open || (input.menuPressed && !state.menuPressedLastFrame));
}

export interface XrMenuAudioState {
  available: boolean;
  joined: boolean;
  microphoneEnabled: boolean;
}

export function xrMenuButtonLabel(action: XrRoomMenuAction, state: XrMenuState, audio: XrMenuAudioState): MessageKey {
  switch (action) {
    case "avatars": return "avatar.choose";
    case "stand": return "audio.standUp";
    case "microphone":
      if (!audio.available) return "audio.unsupported";
      return audio.joined && audio.microphoneEnabled ? "audio.mute" : "audio.unmute";
    case "to_screen":
      return "leave.toScreen";
    case "leave":
      return state.leaveArmedUntilMs !== null ? "leave.confirm" : "leave.button";
    case "close":
      return "leave.close";
  }
}

/**
 * While the menu is open the same input sample drives the menu, so movement, turning, the aim ray and teleport rest.
 * The trigger state itself stays true to the sample: the press that closes the menu must not become a teleport next frame.
 */
export function withoutLocomotionInput(frameContext: RuntimeFrameContext): RuntimeFrameContext {
  return {
    ...frameContext,
    intents: { ...frameContext.intents, move: { x: 0, z: 0 }, snapTurn: { axis: 0 }, aimRay: false, confirmInteraction: false },
    ...(frameContext.xr ? { xr: { ...frameContext.xr, sanitizedAxes: { moveX: 0, moveY: 0, turnX: 0, turnY: 0 }, rayVisibleLatched: false } } : {})
  };
}
