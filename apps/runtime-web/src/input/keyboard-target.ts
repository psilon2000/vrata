const uiTargets = "#meeting-shell, .guest-onboarding, dialog, button, a, summary, input, textarea, select, [contenteditable]:not([contenteditable='false'])";

function closest(target: EventTarget | null, selector: string): boolean {
  const element = target as (EventTarget & { closest?: (selector: string) => Element | null }) | null;
  return typeof element?.closest === "function" && Boolean(element.closest(selector));
}

export function isRuntimeUiKeyboardTarget(target: EventTarget | null): boolean {
  return closest(target, uiTargets);
}

export function clearRuntimeKeyboardState(keys: Record<string, boolean>): void {
  for (const code of Object.keys(keys)) keys[code] = false;
}

export function collectRuntimeKeyboardSample(keys: Record<string, boolean>, event: {
  code: string; target: EventTarget | null; repeat?: boolean; defaultPrevented?: boolean;
}, pressed: boolean): boolean {
  if (isRuntimeUiKeyboardTarget(event.target)) {
    clearRuntimeKeyboardState(keys);
    return false;
  }
  if (event.defaultPrevented) {
    if (!pressed && event.code) keys[event.code] = false;
    return false;
  }
  // A held key doesn't become a new scene input after a focus or visibility
  // handoff. Only a fresh physical keydown can start it again.
  if (event.code && !keys[event.code] && (event.repeat || !pressed)) return false;
  if (event.code) keys[event.code] = pressed;
  return true;
}
