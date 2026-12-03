class MediaUpgradeCleanupError extends Error {
  constructor() { super("media_upgrade_cleanup_failed"); }
}

export function permitsScreenShare(permission: { canPublish?: boolean; canPublishSources?: readonly string[] } | undefined): boolean {
  if (!permission?.canPublish) return false;
  const sources = permission.canPublishSources;
  // LiveKit treats an absent/empty list as unrestricted, including legacy servers.
  return !sources?.length || sources.includes("screen_share") && sources.includes("screen_share_audio");
}

/** A promotion may require a new media connection. Prepare first, retire the old identity before connecting the new one,
 * and never deliver an invalidated connection. Normal Host sharing reuses the sources confirmed at initial connect. */
export function createMediaSourceUpgrade<Room, Plan>(options: {
  current: () => Room | null;
  ensureBase: () => Promise<Room>;
  ownsBase?: (room: Room) => boolean;
  connected: (room: Room) => boolean;
  permitsShare: (room: Room) => boolean;
  assertActive: () => void;
  prepare: (screenShare: boolean) => Promise<Plan>;
  create: () => Room;
  retire: (room: Room, assertActive: () => void) => Promise<void>;
  connect: (room: Room, plan: Plan) => Promise<void>;
  install: (room: Room) => void;
  dispose: (room: Room) => Promise<void>;
  restoreMicrophone: (room: Room) => Promise<void>;
  transition: (active: boolean) => void;
  recoveryFailed: () => void;
  invalidatedError: () => Error;
}) {
  let generation = 0, pending: Promise<Room> | null = null;
  let downgrade = 0, authorizedDowngrade = 0;
  let candidate: { room: Room; ticket: number } | null = null;
  const ownsRoom = (room: Room): boolean => room === options.current() || options.ownsBase?.(room) === true
    || (candidate !== null && candidate.room === room && candidate.ticket === generation);
  const assertActive = (ticket: number) => {
    options.assertActive();
    if (generation !== ticket) throw options.invalidatedError();
  };
  const connect = async (plan: Plan, ticket: number, shareAuthorization?: number): Promise<Room> => {
    assertActive(ticket);
    const room = options.create();
    candidate = { room, ticket };
    try {
      await options.connect(room, plan);
      assertActive(ticket);
      if (shareAuthorization === downgrade && !options.permitsShare(room)) throw new Error("screen_share_source_not_granted");
      // If the server just lowered the candidate, keep its microphone while refusing the share.
      options.install(room);
      await options.restoreMicrophone(room);
      assertActive(ticket);
      return room;
    } catch (error) {
      candidate = null;
      // Cleanup must complete before another same-identity connection is attempted.
      try { await options.dispose(room); }
      catch { throw new MediaUpgradeCleanupError(); }
      throw error;
    } finally {
      candidate = null;
    }
  };
  const upgrade = async (old: Room, ticket: number): Promise<Room> => {
    const shareAuthorization = downgrade;
    const assertShareAuthorization = () => {
      assertActive(ticket);
      if (shareAuthorization !== downgrade) throw new Error("screen_share_source_not_granted");
    };
    let retired = false;
    options.transition(true);
    try {
      const plan = await options.prepare(true);
      assertShareAuthorization();
      if (options.current() !== old) throw options.invalidatedError();
      await options.retire(old, assertShareAuthorization);
      retired = true;
      assertShareAuthorization();
      const room = await connect(plan, ticket, shareAuthorization);
      assertShareAuthorization();
      if (options.current() !== room || !options.connected(room) || !options.permitsShare(room)) {
        throw new Error("screen_share_source_not_granted");
      }
      authorizedDowngrade = shareAuthorization;
      return room;
    } catch (error) {
      if (retired && !options.current() && generation === ticket && !(error instanceof MediaUpgradeCleanupError)) {
        try {
          assertActive(ticket);
          // One fresh microphone-only recovery. The requested share still fails; it is never retried here.
          const plan = await options.prepare(false);
          assertActive(ticket);
          await connect(plan, ticket);
        } catch { options.recoveryFailed(); }
      } else if (!options.current()) options.recoveryFailed();
      throw error;
    } finally { options.transition(false); }
  };
  const wait = async (request: Promise<Room>, screenShare: boolean): Promise<Room> => {
    try { return await request; }
    catch (error) {
      options.assertActive();
      const current = options.current();
      if (!screenShare && current) return current;
      throw error;
    }
  };
  return {
    async ensure(screenShare = false): Promise<Room> {
      if (pending) return wait(pending, screenShare);
      options.assertActive();
      const shareAuthorization = downgrade;
      const room = await options.ensureBase();
      options.assertActive();
      if (screenShare && shareAuthorization !== downgrade) throw new Error("screen_share_source_not_granted");
      if (pending) return wait(pending, screenShare);
      if (!screenShare || (authorizedDowngrade === downgrade && options.permitsShare(room))) return room;
      const ticket = generation;
      const request = upgrade(room, ticket);
      pending = request;
      try { return await request; }
      finally { if (pending === request) pending = null; }
    },
    ownsRoom,
    noteShareDowngrade(room: Room, previouslyPermitted: boolean): boolean {
      if (!ownsRoom(room) || !previouslyPermitted || options.permitsShare(room)) return false;
      downgrade++;
      return true;
    },
    invalidate() { generation += 1; },
    isTransitioning() { return pending !== null; }
  };
}
