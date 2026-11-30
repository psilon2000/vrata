import { Track, type LocalTrack, type Room } from "livekit-client";

export const microphonePublication = (room: Room) => room.localParticipant.getTrackPublication(Track.Source.Microphone);

export function enabledMicrophoneTrack(room: Room): MediaStreamTrack | null {
  const publication = microphonePublication(room);
  const media = publication?.track?.mediaStreamTrack;
  return !publication?.isMuted && media?.enabled && media.readyState === "live" ? media : null;
}

type CapturedTrack = LocalTrack | MediaStreamTrack;

export function createMicrophonePublication(currentRoom: () => Room | null) {
  let epoch = 0;
  let owned: CapturedTrack | null = null;

  function invalidate(): void {
    epoch++;
    owned?.stop();
    owned = null;
  }

  async function discard(room: Room, track: CapturedTrack): Promise<void> {
    track.stop();
    await room.localParticipant.unpublishTrack(track, true).catch(() => undefined);
  }

  async function setEnabled(room: Room, enabled: boolean, acquire: () => Promise<CapturedTrack>, ticket: number): Promise<void> {
    const isCurrent = () => currentRoom() === room && epoch === ticket;
    if (!isCurrent()) return;
    const publication = microphonePublication(room);
    const track = publication?.track;
    if (!enabled) {
      await publication?.mute();
      return;
    }
    if (publication && track?.mediaStreamTrack.readyState === "live") {
      await publication.unmute();
      if (!isCurrent()) await discard(room, track);
      return;
    }
    if (track) await discard(room, track);
    if (!isCurrent()) return;
    const acquired = await acquire();
    if (!isCurrent()) {
      acquired.stop();
      return;
    }
    owned = acquired;
    try {
      const published = await room.localParticipant.publishTrack(acquired, { source: Track.Source.Microphone });
      if (!isCurrent()) {
        acquired.stop();
        await discard(room, published.track ?? acquired);
      } else if (published.track) {
        // The SDK may wrap a raw track and later replace its MediaStreamTrack during reconnect or device selection.
        owned = published.track;
      }
    } catch (error) {
      acquired.stop();
      if (owned === acquired) owned = null;
      throw error;
    }
  }

  return { invalidate, epoch: () => epoch, setEnabled };
}
