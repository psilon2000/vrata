import test from "node:test";
import assert from "node:assert/strict";

import { getRuntimeIssue } from "./runtime-errors.js";
import { renderText, type LocalizedText } from "./i18n/i18n.js";
import { createRuntimeUiState } from "./runtime-state.js";
import { applyPassiveMediaRecovery, applyPostBootControls, shouldStartPassiveMedia } from "./runtime-startup.js";

test("applyPostBootControls sets joined status and disables controls by flags", () => {
  const joinAudioButton = { disabled: false } as HTMLButtonElement;
  const leaveAudioButton = { disabled: false } as HTMLButtonElement;
  const startShareButton = { disabled: false } as HTMLButtonElement;
  let status: LocalizedText | null = null;
  let audioDisabled = false;

  applyPostBootControls({
    displayName: "Tester",
    runtimeFlags: { audioJoin: false, screenShare: false },
    canStartScreenShare: true,
    shareMockEnabled: false,
    elements: { joinAudioButton, leaveAudioButton, startShareButton },
    setStatus(message) {
      status = message;
    },
    setAudioStateDisabled() {
      audioDisabled = true;
    }
  });

  assert.deepEqual(status, { key: "status.joinedAs", params: { name: "Tester" } }, "the status keeps its key for a language switch");
  assert.equal(renderText(status!), "Joined as Tester");
  assert.equal(joinAudioButton.disabled, true);
  assert.equal(startShareButton.disabled, true);
  assert.equal(leaveAudioButton.disabled, true);
  assert.equal(audioDisabled, true);
});

test("shouldStartPassiveMedia rejects mic-denied path", () => {
  assert.equal(shouldStartPassiveMedia({ audioJoin: true, screenShare: false, joinMuted: false, audioFault: "mic_denied" }), false);
  assert.equal(shouldStartPassiveMedia({ audioJoin: true, screenShare: false, joinMuted: true, audioFault: "none" }), false);
  assert.equal(shouldStartPassiveMedia({ audioJoin: false, screenShare: true, joinMuted: false, audioFault: "none" }), true);
});

test("applyPassiveMediaRecovery marks degraded audio state", () => {
  const next = applyPassiveMediaRecovery({
    runtimeUiState: createRuntimeUiState(),
    issue: getRuntimeIssue("livekit_failed")
  });
  assert.equal(next.audioState, "degraded");
  assert.equal(next.lastRecoveryAction, "media_passive_connect_failed");
});
