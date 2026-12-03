import { IDENTITY_UPGRADE_CLOSE_CODE } from "@vrata/shared-types";
import type { RawData, WebSocket } from "ws";
import { isAvatarReliableStatePayload } from "./schema.js";

export interface IdentityProtocolPolicy { minimumProtocolVersion: number; roomRequiresV2: boolean }
export type ReadIdentityProtocolPolicy = (roomId: string) => Promise<IdentityProtocolPolicy>;
export interface IdentityBoundaryDenial { code: number; reason: string; queuedMessages: number; queuedBytes: number; errorKind?: string }

export class SocketAuthorityError extends Error {
  constructor(readonly closeCode: number, readonly closeReason: string) { super(closeReason); this.name = "SocketAuthorityError"; }
}

export function createIdentityProtocolReader(input: { baseUrl: string; internalToken?: string | null; fetch?: typeof fetch }): ReadIdentityProtocolPolicy {
  let minimum = 1;
  return async roomId => {
    if (minimum >= 2) return { minimumProtocolVersion: minimum, roomRequiresV2: false };
    const url = new URL("/api/internal/identity-policy", input.baseUrl);
    url.searchParams.set("roomId", roomId);
    const response = await (input.fetch ?? fetch)(url, {
      headers: input.internalToken ? { "x-vrata-internal-token": input.internalToken } : {},
      signal: AbortSignal.timeout(5000), cache: "no-store"
    });
    if (!response.ok) throw new Error("identity_authority_unavailable");
    const policy = await response.json() as IdentityProtocolPolicy;
    if (!policy || !Number.isSafeInteger(policy.minimumProtocolVersion) || policy.minimumProtocolVersion < 1 || typeof policy.roomRequiresV2 !== "boolean") {
      throw new Error("identity_authority_unavailable");
    }
    // A late response from before activation cannot lower the observed floor.
    minimum = Math.max(minimum, policy.minimumProtocolVersion);
    return { minimumProtocolVersion: minimum, roomRequiresV2: policy.roomRequiresV2 };
  };
}

const maxQueuedBytes = 256 * 1024;
const maxQueuedMessages = 128;
const bytes = (raw: RawData) => Array.isArray(raw) ? raw.reduce((sum, buffer) => sum + buffer.byteLength, 0) : raw.byteLength;
type PoseMessage = { type: "participant_update"; participant: Record<string, unknown> | null }
  | { type: "avatar_reliable_state" | "avatar_pose_preview"; replaceable: boolean };
type QueuedMessage = { raw: RawData; size: number; assignmentId?: string; pose?: PoseMessage };

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function readPoseMessage(raw: RawData): PoseMessage | undefined {
  try {
    const payload = JSON.parse(String(raw));
    if (payload?.type === "participant_update") {
      return { type: payload.type, participant: isRecord(payload.participant) ? payload.participant : null };
    }
    if (payload?.type === "avatar_reliable_state") {
      return { type: payload.type, replaceable: isAvatarReliableStatePayload(payload.reliableState) };
    }
    if (payload?.type === "avatar_pose_preview") return { type: payload.type, replaceable: true };
  } catch { /* Let dispatch handle malformed messages. */ }
}

function replacesPose(next: PoseMessage, previous: PoseMessage): boolean {
  if (next.type !== previous.type) return false;
  if (next.type !== "participant_update") return next.replaceable;
  if (previous.type !== "participant_update" || !previous.participant || !next.participant) return false;
  const { participant } = next;
  const { seq } = previous.participant;
  if (typeof seq === "number" && (typeof participant.seq !== "number" || participant.seq < seq)) return false;
  // Presence also accepts partial updates. Keep the earlier update if the newer
  // one would lose any field, including partial transforms and media flags.
  return Object.entries(previous.participant).every(([key, value]) => {
    const nextValue = participant[key];
    if (!Object.hasOwn(participant, key) || nextValue == null) return false;
    return !isRecord(value) || isRecord(nextValue) && Object.keys(value).every(field => Object.hasOwn(nextValue, field) && nextValue[field] != null);
  });
}

/** Keeps a rollback server from accepting legacy writes after activation. */
export function guardLegacySocket(input: {
  socket: WebSocket; roomId: string; readPolicy: ReadIdentityProtocolPolicy;
  admit(): void | Promise<void>; dispatch(raw: RawData, assignmentId?: string): unknown;
  captureAssignment?(): string | undefined; coalescePose?(): boolean;
  pollIntervalMs?: number; onDenied?(event: IdentityBoundaryDenial): void;
}): void {
  const { socket } = input;
  const queue: QueuedMessage[] = [];
  let queuedBytes = 0, admitted = false, disposed = false, draining = false, checkingCommand = false;
  let poll: Promise<boolean> | undefined;
  let timer: ReturnType<typeof setInterval> | undefined;
  const open = () => !disposed && socket.readyState === socket.OPEN;
  const dispose = () => {
    disposed = true; queue.length = 0; queuedBytes = 0;
    if (timer) clearInterval(timer);
  };
  const close = (code: number, reason: string, errorKind?: string) => {
    const event = { code, reason, queuedMessages: queue.length, queuedBytes, ...(errorKind ? { errorKind } : {}) };
    dispose();
    try { input.onDenied?.(event); } catch { /* Logging must not prevent denial. */ }
    if (socket.readyState === socket.OPEN) socket.close(code, reason);
  };
  const check = async () => {
    try {
      const policy = await input.readPolicy(input.roomId);
      if (!open()) return false;
      if (policy.minimumProtocolVersion >= 2 || policy.roomRequiresV2) {
        close(IDENTITY_UPGRADE_CLOSE_CODE, "identity_upgrade_required"); return false;
      }
      return true;
    } catch (error) {
      if (error instanceof SocketAuthorityError) {
        if (open()) close(error.closeCode, error.closeReason);
        return false;
      }
      const name = error instanceof Error ? error.name : "unknown";
      if (open()) close(1013, "identity_authority_unavailable", ["AbortError", "TimeoutError", "TypeError", "Error"].includes(name) ? name : "unknown");
      return false;
    }
  };
  const drain = async () => {
    if (draining || !admitted) return;
    draining = true;
    try {
      while (queue.length && open()) {
        const { raw, assignmentId, size, pose } = queue.shift()!;
        queuedBytes -= size;
        // Pose traffic has a bounded session lease. Every effect-bearing command
        // performs a fresh policy read; it never reuses a cached protocol-1 result.
        if (!pose) {
          // Finish any in-flight poll before sampling fresh authority for this command.
          // An older poll must not overwrite publication or permissions after that sample.
          checkingCommand = true;
          const authorized = (!poll || await poll) && await check();
          checkingCommand = false;
          if (!authorized) break;
        }
        if (open()) {
          const result = input.dispatch(raw, assignmentId);
          if (result instanceof Promise) await result;
        }
      }
    } catch {
      if (open()) close(1011, "room_state_command_failed");
    } finally { draining = false; }
  };
  socket.on("message", raw => {
    if (!open()) return;
    const size = bytes(raw);
    if (size > maxQueuedBytes) {
      close(1009, "room_state_queue_limit"); return;
    }
    const pose = readPoseMessage(raw);
    const assignmentId = input.captureAssignment?.();
    if (pose && input.coalescePose?.()) {
      // Only unsent samples can be replaced. Do not move samples across a
      // queued command or into a different admission generation.
      for (let index = queue.length - 1; index >= 0; index--) {
        const queued = queue[index];
        if (!queued.pose || queued.assignmentId !== assignmentId) break;
        if (replacesPose(pose, queued.pose)) {
          queue.splice(index, 1);
          queuedBytes -= queued.size;
        }
      }
    }
    if (queue.length >= maxQueuedMessages || queuedBytes + size > maxQueuedBytes) {
      close(1009, "room_state_queue_limit"); return;
    }
    queue.push({ raw, size, assignmentId, pose }); queuedBytes += size;
    void drain();
  });
  socket.once("close", dispose);
  void (async () => {
    if (!await check() || !open()) return;
    try { await input.admit(); } catch (error) {
      if (error instanceof SocketAuthorityError) close(error.closeCode, error.closeReason);
      else close(1008, "room_template_context_mismatch");
      return;
    }
    if (!open()) return;
    admitted = true;
    timer = setInterval(() => {
      if (poll || checkingCommand || !open()) return;
      poll = check().finally(() => { poll = undefined; });
    }, input.pollIntervalMs ?? 1000);
    timer.unref();
    await drain();
  })();
}
