import { SCREEN_SHARE_OBJECT_TYPE, type MediaObjectInstance } from "@vrata/shared-types";

export type MediaRoomIdleAction = "schedule-disconnect" | "keep-room" | "ignore-stale-room";
export type PassiveMediaOwnershipEvent = "startup-requested" | "startup-succeeded" | "startup-failed";

export async function disconnectMediaRoomWithCleanup(cleanup: () => void, disconnect: () => Promise<void>): Promise<void> {
  try { cleanup(); }
  finally { await disconnect(); }
}

export interface MediaRoomIdleScheduler<Room> {
  clear(): void;
  reconcile(room: Room, action: MediaRoomIdleAction, onDeadline: () => void): void;
}

export function createDeferredMediaStopQueue(options: {
  session(): string | null;
  connection(): string;
  connected(): boolean;
  participantId(): string;
  activeObject(surfaceId: string): MediaObjectInstance | null;
  hasStopAuthority(object: MediaObjectInstance): boolean;
  revisionSupported(): boolean;
  send(objectId: string, surfaceId: string, revision?: number): Promise<"done" | "retry">;
  scheduleRetry(callback: () => void): void;
}) {
  type Stop = { surfaceId: string; session: string; inFlight: boolean; retried: boolean; lastConnection?: string; requireRevision: boolean };
  const pending = new Map<string, Stop>();

  function scheduleRetry(objectId: string, stop: Stop, connection: string): void {
    if (stop.retried) return;
    stop.retried = true;
    options.scheduleRetry(() => {
      if (options.connection() === connection && pending.get(objectId) === stop) void send(objectId, stop, true);
    });
  }

  async function send(objectId: string, stop: Stop, retry = false): Promise<void> {
    if (options.session() !== stop.session) {
      pending.delete(objectId);
      return;
    }
    const connection = options.connection();
    if (!options.connected() || stop.inFlight || (!retry && stop.lastConnection === connection)) return;
    const { surfaceId } = stop;
    const object = options.activeObject(surfaceId);
    const revisionSupported = options.revisionSupported();
    // The surface can still point to a failed publication until the addressed stop succeeds.
    if (!object || object.objectId !== objectId || object.surfaceId !== surfaceId
      || object.type !== SCREEN_SHARE_OBJECT_TYPE || object.ownerParticipantId !== options.participantId()
      || !options.hasStopAuthority(object) || (stop.requireRevision && !revisionSupported)) {
      pending.delete(objectId);
      return;
    }

    stop.inFlight = true;
    stop.lastConnection = connection;
    let result: "done" | "retry";
    try {
      result = await options.send(objectId, surfaceId, revisionSupported ? object.revision : undefined);
    } catch {
      result = "retry";
    } finally {
      stop.inFlight = false;
    }
    if (pending.get(objectId) !== stop) return;
    if (result === "done") pending.delete(objectId);
    else if (options.connection() === connection) scheduleRetry(objectId, stop, connection);
    else await send(objectId, stop); // A reconnect snapshot may have arrived while this send was pending.
  }

  return {
    enqueue(objectId: string, surfaceId: string, { failedConnection, requireRevision = false }: {
      failedConnection?: string; requireRevision?: boolean;
    } = {}): void {
      const session = options.session();
      if (!session || pending.has(objectId)) return;
      const stop: Stop = { surfaceId, session, inFlight: false, retried: false,
        lastConnection: failedConnection, requireRevision };
      pending.set(objectId, stop);
      if (failedConnection !== undefined && options.connection() === failedConnection) {
        scheduleRetry(objectId, stop, failedConnection);
      }
    },
    clear: () => pending.clear(),
    size: () => pending.size,
    async flush(): Promise<void> {
      await Promise.all(Array.from(pending, ([objectId, stop]) => send(objectId, stop)));
    }
  };
}

export function cleanupMediaRoomConsumers<ScreenShare, RemoteBrowserVideo>(input: {
  screenShares: Iterable<ScreenShare>;
  remoteBrowserVideos: Iterable<RemoteBrowserVideo>;
  surfaceAudioIds: Iterable<string>;
  remoteAudioParticipantIds: Iterable<string>;
  detachScreenShare: (entry: ScreenShare) => void;
  detachRemoteBrowserVideo: (entry: RemoteBrowserVideo) => void;
  disconnectSurfaceAudio: (surfaceId: string) => void;
  disconnectRemoteAudio: (participantId: string) => void;
  shouldDetachScreenShare?: (entry: ScreenShare) => boolean;
}): void {
  for (const entry of Array.from(input.screenShares)) {
    if (input.shouldDetachScreenShare?.(entry) === false) {
      continue;
    }
    input.detachScreenShare(entry);
  }
  for (const entry of Array.from(input.remoteBrowserVideos)) {
    input.detachRemoteBrowserVideo(entry);
  }
  for (const surfaceId of Array.from(input.surfaceAudioIds)) {
    input.disconnectSurfaceAudio(surfaceId);
  }
  for (const participantId of Array.from(input.remoteAudioParticipantIds)) {
    input.disconnectRemoteAudio(participantId);
  }
}

export function shouldHandleMediaRoomEvent<Room>(currentRoom: Room | null, eventRoom: Room): boolean {
  return currentRoom === eventRoom;
}

export function createMediaRoomIdleScheduler<Room, Timer>(options: {
  delayMs: number;
  setTimer: (callback: () => void, delayMs: number) => Timer;
  clearTimer: (timer: Timer) => void;
}): MediaRoomIdleScheduler<Room> {
  let pendingRoom: Room | null = null;
  let pendingTimer: Timer | null = null;

  const clear = (): void => {
    if (pendingTimer !== null) {
      options.clearTimer(pendingTimer);
    }
    pendingTimer = null;
    pendingRoom = null;
  };

  return {
    clear,
    reconcile(room, action, onDeadline): void {
      if (action === "keep-room") {
        clear();
        return;
      }
      if (action !== "schedule-disconnect") {
        return;
      }
      if (pendingTimer !== null && pendingRoom === room) {
        return;
      }
      clear();
      pendingRoom = room;
      pendingTimer = options.setTimer(() => {
        if (pendingRoom !== room) {
          return;
        }
        pendingTimer = null;
        pendingRoom = null;
        onDeadline();
      }, options.delayMs);
    }
  };
}

export function transitionPassiveMediaOwnership(current: boolean, event: PassiveMediaOwnershipEvent): boolean {
  if (event === "startup-requested") {
    return true;
  }
  if (event === "startup-failed") {
    return false;
  }
  return current;
}

export function hasMediaRoomSurfaceConsumer(input: {
  screenShare: boolean;
  remoteBrowser: boolean;
  surfaceAudio: boolean;
}): boolean {
  return input.screenShare || input.remoteBrowser || input.surfaceAudio;
}

export function planMediaRoomIdleAction(input: {
  roomIsCurrent: boolean;
  audioSessionJoined: boolean;
  hasPhysicalConsumer: boolean;
  passiveMediaRequired: boolean;
  pendingPublication?: boolean;
}): MediaRoomIdleAction {
  if (!input.roomIsCurrent) {
    return "ignore-stale-room";
  }
  return input.passiveMediaRequired || input.audioSessionJoined || input.hasPhysicalConsumer || input.pendingPublication
    ? "keep-room"
    : "schedule-disconnect";
}
