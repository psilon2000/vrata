import assert from "node:assert/strict";
import test from "node:test";
import { type Room } from "livekit-client";
import { createMicrophonePublication, enabledMicrophoneTrack } from "./microphone-publication.js";

function fakeTrack() {
  const media = {
    readyState: "live", enabled: true,
    stop() { this.readyState = "ended"; }
  };
  const track = { mediaStreamTrack: media, stop: () => media.stop() };
  return { media, track };
}

function fixture() {
  const { media, track } = fakeTrack();
  let publication: { track: typeof track; isMuted: boolean } | undefined;
  let confirmPublish!: () => void;
  const publishing = new Promise<void>(resolve => { confirmPublish = resolve; });
  let started = 0, unpublished = 0;
  const room = { localParticipant: {
    getTrackPublication: () => publication,
    async publishTrack() {
      started++;
      await publishing;
      return publication = { track, isMuted: false };
    },
    async unpublishTrack() { unpublished++; publication = undefined; }
  } } as unknown as Room;
  let current: Room | null = room;
  const operation = createMicrophonePublication(() => current);
  return { media, track, room, operation, confirmPublish, publication: () => publication,
    started: () => started, unpublished: () => unpublished, switchRoom: () => { current = {} as Room; } };
}

test("mic enabled requires a current live, enabled, unmuted publication", async () => {
  const f = fixture();
  const pending = f.operation.setEnabled(f.room, true, async () => f.media as unknown as MediaStreamTrack, f.operation.epoch());
  assert.equal(enabledMicrophoneTrack(f.room), null);
  f.confirmPublish();
  await pending;
  assert.equal(enabledMicrophoneTrack(f.room), f.media);
  f.publication()!.isMuted = true;
  assert.equal(enabledMicrophoneTrack(f.room), null);
  f.publication()!.isMuted = false;
  f.media.enabled = false;
  assert.equal(enabledMicrophoneTrack(f.room), null);
  f.media.enabled = true;
  f.media.stop();
  assert.equal(enabledMicrophoneTrack(f.room), null);
});

test("a capture obtained after leaving is stopped before being published", async () => {
  const f = fixture();
  let finishCapture!: (value: MediaStreamTrack) => void;
  const capture = new Promise<MediaStreamTrack>(resolve => { finishCapture = resolve; });
  const pending = f.operation.setEnabled(f.room, true, () => capture, f.operation.epoch());
  f.operation.invalidate();
  finishCapture(f.media as unknown as MediaStreamTrack);
  await pending;
  assert.equal(f.media.readyState, "ended");
  assert.equal(f.started(), 0);
});

for (const abandon of ["disable", "switch"] as const) {
  test(`a publication confirmed after ${abandon} is stopped and removed from its old room`, async () => {
    const f = fixture();
    const pending = f.operation.setEnabled(f.room, true, async () => f.media as unknown as MediaStreamTrack, f.operation.epoch());
    await Promise.resolve();
    assert.equal(f.started(), 1);
    if (abandon === "disable") {
      f.operation.invalidate();
      assert.equal(f.media.readyState, "ended");
    } else {
      f.switchRoom();
    }
    f.confirmPublish();
    await pending;
    assert.equal(f.media.readyState, "ended");
    assert.equal(f.unpublished(), 1);
    assert.equal(enabledMicrophoneTrack(f.room), null);
  });
}
