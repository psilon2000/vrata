import { randomUUID } from "node:crypto";
import {
  IMAGE_VIEWER_OBJECT_TYPE, PDF_PRESENTATION_OBJECT_TYPE, REMOTE_BROWSER_OBJECT_TYPE,
  SCREEN_SHARE_OBJECT_TYPE, VIDEO_PLAYER_OBJECT_TYPE, type MediaObjectInstance, type RoomPermission, type RoomRole
} from "@vrata/shared-types";
import type { VerifiedRoomSessionV2 } from "./identity-v2-session.js";
import type { RoomState } from "./state.js";

export const surfaceGuardInternalPath = "/api/internal/document-surface-guard";
const initialStamp = "00000000-0000-0000-0000-000000000000";
const maxQueued = 128;

interface TransitionCommand { kind: "create" | "stop"; actorId: string; commandId: string }
interface Transition extends TransitionCommand { objectId: string; documentId: string | null }
interface Selection { actorId: string; objectId: string; documentId: string; checksum: string; assignment: string }
type SelectionAuthority = { legacyRole: RoomRole } | Pick<VerifiedRoomSessionV2, "tenantId" | "identityId" | "authEpoch" | "expiresAtSeconds">;
export interface DelegatedSurfaceEffect {
  actorId: string;
  permission: RoomPermission;
  authority: Exclude<SelectionAuthority, { legacyRole: RoomRole }> & { roomAdministratorAssignmentId: string };
}
interface Mark {
  surfaceId: string; stamp: string; previousStamp: string; transition?: Transition; selection?: Selection; cleanupBinding?: string;
}
interface PendingDocumentChange {
  finish: () => Promise<unknown>;
  retry?: ReturnType<typeof setTimeout>;
}

export class SurfaceHandlerReplaced extends Error {}
export class SurfaceGuardUnavailable extends Error {}
export class SurfaceSelectionChanged extends Error {}
export class SurfaceAdministratorDenied extends Error {}

export function guardedSelectAssignment(commandId: string | undefined): string | null | undefined {
  const command = commandId?.trim();
  if (!command?.startsWith("vrata-bind:")) return undefined;
  return command.match(/^vrata-bind:([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/)?.[1] ?? null;
}

export function guardedStopBinding(commandId: string): string | null | undefined {
  if (!commandId.startsWith("vrata-cleanup:")) return undefined;
  return commandId.match(/^vrata-cleanup:([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/)?.[1] ?? null;
}

function activeObject(room: RoomState | undefined, surfaceId: string): MediaObjectInstance | undefined {
  const id = room?.mediaObjects.surfaces[surfaceId]?.activeObjectId;
  return id ? room?.mediaObjects.objects[id] : undefined;
}

function isDocumentObject(object: MediaObjectInstance): boolean {
  return object.type === PDF_PRESENTATION_OBJECT_TYPE || object.type === IMAGE_VIEWER_OBJECT_TYPE || object.type === VIDEO_PLAYER_OBJECT_TYPE;
}

function documentId(object: MediaObjectInstance): string | null {
  if (!isDocumentObject(object)) return null;
  return (object.state as { documentId?: string | null }).documentId ?? null;
}

function documentChecksum(object: MediaObjectInstance): string | null {
  return documentId(object) ? (object.state as { checksum?: string | null }).checksum ?? null : null;
}

function content(room: RoomState | undefined, surfaceId: string): string {
  const surface = room?.mediaObjects.surfaces[surfaceId];
  if (!surface) return "";
  const object = activeObject(room, surfaceId);
  if (!object) return "empty";
  const state = object.state as Record<string, unknown>;
  const media = object.type === PDF_PRESENTATION_OBJECT_TYPE ? [state.documentId, state.checksum, state.currentPage]
    : object.type === IMAGE_VIEWER_OBJECT_TYPE || object.type === VIDEO_PLAYER_OBJECT_TYPE ? [state.documentId, state.checksum]
    : object.type === SCREEN_SHARE_OBJECT_TYPE ? [state.status, state.mediaTrackSid]
    : object.type === REMOTE_BROWSER_OBJECT_TYPE ? [state.status, state.executorInstanceId, state.mediaTrackSid]
    : [];
  return JSON.stringify([object.objectId, object.type, ...media]);
}

/** One process registration and one ordered queue per room while it has work.
 * The next read can re-stamp a mark that only changes guard metadata. A delegated
 * selection or stop can change a document binding and must settle before later work. */
export function createDocumentSurfaceGuard(options: { baseUrl?: string; token: string | null; fetch?: typeof fetch; onReplaced?: () => void }) {
  const instanceId = randomUUID();
  let observedGeneration: string | undefined;
  let registering: Promise<string | null> | undefined;
  let generation: string | undefined;
  let replaced = false;
  let ordinal = 0n;
  const stamps = new Map<string, Map<string, string>>();
  const dirty = new Map<string, Set<string>>();
  const queues = new Map<string, { tail: Promise<unknown>; size: number }>();
  const pendingDocumentChanges = new Map<string, PendingDocumentChange>();
  const endpoint = options.baseUrl && new URL(surfaceGuardInternalPath, options.baseUrl);

  function clearDocumentChange(roomId: string): void {
    const timer = pendingDocumentChanges.get(roomId)?.retry;
    if (timer) clearTimeout(timer);
    pendingDocumentChanges.delete(roomId);
  }

  function dispose(): void {
    for (const roomId of pendingDocumentChanges.keys()) clearDocumentChange(roomId);
  }

  function superseded(): never {
    replaced = true;
    dispose();
    options.onReplaced?.();
    throw new SurfaceHandlerReplaced();
  }

  async function request(body: Record<string, unknown>): Promise<Response> {
    if (!endpoint) throw new Error("surface_guard_unavailable");
    return (options.fetch ?? fetch)(endpoint, {
      method: "POST", redirect: "error", signal: AbortSignal.timeout(6000),
      headers: { "content-type": "application/json", ...(options.token ? { "x-vrata-internal-token": options.token } : {}) },
      body: JSON.stringify(body)
    });
  }

  async function register(): Promise<string | null> {
    if (observedGeneration === undefined) {
      const observation = await request({ action: "observe" });
      // A legacy API or the development memory store has no guarded route.
      if (observation.status === 404) return null;
      if (observation.status === 409) {
        const denial = await observation.json() as { error?: string; reason?: string };
        if (denial.error === "identity_required" && denial.reason === "identity_upgrade_required") return null;
      }
      if (!observation.ok) throw new Error("surface_guard_registration_unavailable");
      const receipt = await observation.json() as { generation?: string; supported?: boolean };
      if (receipt.supported === false) return null;
      if (typeof receipt.generation !== "string" || !/^(0|[1-9][0-9]{0,18})$/.test(receipt.generation)) {
        throw new Error("invalid_surface_guard_generation");
      }
      // Retain this basis before any write, including after a lost activation
      // response. Re-observing could let this process replace a later winner.
      observedGeneration = receipt.generation;
    }
    const activation = await request({ action: "activate", observedGeneration, instanceId });
    if (activation.status === 409 && (await activation.json() as { error?: string }).error === "surface_handler_replaced") superseded();
    if (!activation.ok) throw new Error("surface_guard_registration_unavailable");
    const receipt = await activation.json() as { generation?: string };
    if (typeof receipt.generation !== "string" || !/^[1-9][0-9]{0,18}$/.test(receipt.generation)) {
      throw new Error("invalid_surface_guard_generation");
    }
    generation = receipt.generation;
    return generation;
  }

  function authority(): Promise<string | null> {
    if (!endpoint) return Promise.resolve(null);
    if (replaced) return Promise.reject(new SurfaceHandlerReplaced());
    if (generation) return Promise.resolve(generation);
    return registering ??= register().finally(() => { registering = undefined; });
  }

  function serial<T>(roomId: string, work: () => T | Promise<T>): Promise<T> {
    const entry = queues.get(roomId) ?? { tail: Promise.resolve(), size: 0 };
    if (entry.size >= maxQueued) return Promise.reject(new SurfaceGuardUnavailable("surface_guard_queue_limit"));
    entry.size += 1;
    queues.set(roomId, entry);
    const result = entry.tail.then(async () => {
      const pending = pendingDocumentChanges.get(roomId);
      if (!pending) return work();
      try {
        await pending.finish();
      } catch (error) {
        if (!(error instanceof SurfaceSelectionChanged || error instanceof SurfaceAdministratorDenied)) throw error;
      }
      return work();
    });
    entry.tail = result.then(() => undefined, () => undefined).finally(() => {
      entry.size -= 1;
      if (entry.size === 0) queues.delete(roomId);
    });
    return result;
  }

  function stamp(roomId: string, surfaceId: string): string {
    return stamps.get(roomId)?.get(surfaceId) ?? initialStamp;
  }

  function unresolved(roomId: string, changes: Mark[]): void {
    const pending = dirty.get(roomId) ?? new Set<string>();
    for (const change of changes) pending.add(change.surfaceId);
    dirty.set(roomId, pending);
  }

  async function sendMark(body: Record<string, unknown>): Promise<boolean> {
    try {
      const result = await request(body);
      const { status, error } = await result.json() as { status?: string; error?: string };
      if (result.status === 409 && status === "stale") superseded();
      if (result.status === 409 && status === "selection_changed") throw new SurfaceSelectionChanged();
      if (result.status === 409 && status === "administrator_denied") throw new SurfaceAdministratorDenied();
      if (result.status === 400 && body.action === "mark-administrator" && error === "invalid_surface_guard") {
        throw new SurfaceAdministratorDenied();
      }
      if (!result.ok) throw new Error("surface_guard_mark_unavailable");
      if (status === "virtual") return false;
      if (status !== "marked") throw new Error("surface_guard_mark_unavailable");
      return true;
    } catch (error) {
      if (error instanceof SurfaceHandlerReplaced || error instanceof SurfaceSelectionChanged || error instanceof SurfaceAdministratorDenied) throw error;
      throw new SurfaceGuardUnavailable("surface_guard_mark_unavailable", { cause: error });
    }
  }

  function markBody(current: string, roomId: string, changes: Mark[], selectionAuthority?: SelectionAuthority, delegatedEffect?: DelegatedSurfaceEffect) {
    return { action: delegatedEffect ? "mark-administrator" : "mark", generation: current, instanceId, roomId, ordinal: String(++ordinal), changes,
      selectionAuthority: delegatedEffect ? undefined : selectionAuthority, delegatedEffect };
  }

  async function mark(roomId: string, changes: Mark[], selectionAuthority?: SelectionAuthority, delegatedEffect?: DelegatedSurfaceEffect): Promise<boolean> {
    try {
      const current = await authority();
      if (!current) return false;
      return await sendMark(markBody(current, roomId, changes, selectionAuthority, delegatedEffect));
    } catch (error) {
      if (error instanceof SurfaceHandlerReplaced || error instanceof SurfaceSelectionChanged || error instanceof SurfaceAdministratorDenied) throw error;
      unresolved(roomId, changes);
      if (error instanceof SurfaceGuardUnavailable) throw error;
      throw new SurfaceGuardUnavailable("surface_guard_mark_unavailable", { cause: error });
    }
  }

  function retryDocumentChange(roomId: string, change: PendingDocumentChange, delay = 1000): void {
    change.retry = setTimeout(() => {
      void serial(roomId, () => undefined).catch(() => {
        if (pendingDocumentChanges.get(roomId) === change) retryDocumentChange(roomId, change, Math.min(delay * 2, 30_000));
      });
    }, delay).unref();
  }

  async function confirmDocumentChange<T>(roomId: string, changes: Mark[], delegated: DelegatedSurfaceEffect, commit: () => T,
    alive?: () => boolean): Promise<T | undefined> {
    const current = await authority().catch(error => {
      if (error instanceof SurfaceHandlerReplaced) throw error;
      throw new SurfaceGuardUnavailable("surface_guard_mark_unavailable", { cause: error });
    });
    if (!current) throw new SurfaceGuardUnavailable("surface_guard_unavailable");
    if (alive?.() === false) return undefined;
    const body = markBody(current, roomId, changes, undefined, delegated);
    const finish = async () => {
      let persisted: boolean;
      try {
        persisted = await sendMark(body);
      } catch (error) {
        if (!(error instanceof SurfaceGuardUnavailable)) clearDocumentChange(roomId);
        throw error;
      }
      clearDocumentChange(roomId);
      if (replaced) throw new SurfaceHandlerReplaced();
      if (!persisted) throw new SurfaceSelectionChanged();
      // The change to the binding is already visible to readers. Finish publication
      // even if the initiating socket closed while the transaction was in flight.
      const result = commit();
      adopt(roomId, changes, true);
      return result;
    };
    try {
      return await finish();
    } catch (error) {
      if (!(error instanceof SurfaceGuardUnavailable)) throw error;
      const pending = { finish };
      pendingDocumentChanges.set(roomId, pending);
      retryDocumentChange(roomId, pending);
      throw error;
    }
  }

  async function authorizeAdministrator(roomId: string, delegatedEffect: DelegatedSurfaceEffect): Promise<void> {
    try {
      const result = await request({ action: "authorize-administrator", roomId, delegatedEffect });
      const { status } = await result.json() as { status?: string };
      if (result.status === 409 && status === "administrator_denied") throw new SurfaceAdministratorDenied();
      if (!result.ok || status !== "authorized") throw new Error("surface_administrator_authority_unavailable");
    } catch (error) {
      if (error instanceof SurfaceAdministratorDenied) throw error;
      throw new SurfaceGuardUnavailable("surface_administrator_authority_unavailable", { cause: error });
    }
  }

  function adopt(roomId: string, changes: Mark[], persisted: boolean): void {
    const roomStamps = stamps.get(roomId) ?? new Map<string, string>();
    const pending = dirty.get(roomId);
    for (const change of changes) {
      if (persisted) roomStamps.set(change.surfaceId, change.stamp);
      else roomStamps.delete(change.surfaceId);
      pending?.delete(change.surfaceId);
    }
    if (roomStamps.size) stamps.set(roomId, roomStamps);
    else stamps.delete(roomId);
    if (pending?.size === 0) dirty.delete(roomId);
  }

  return {
    warmUp: authority,
    dispose,
    authorizeAdministrator,
    mutate<T>(roomId: string, get: () => RoomState | undefined,
      project: (before: RoomState | undefined) => RoomState | undefined,
      commit: () => T, options?: { alive?: () => boolean; command?: TransitionCommand; changedSurface?: string;
        publishAfterReceipt?: boolean;
        deferEmptySurfaceMarks?: boolean;
        delegatedEffect?: () => DelegatedSurfaceEffect | undefined;
        guardedSelection?: { actorId: string; assignment: string; authority: SelectionAuthority };
        guardedCleanup?: { surfaceId: string; binding: string; authority: SelectionAuthority } }): Promise<T | undefined> {
      const guardedEffect = options?.guardedSelection ?? options?.guardedCleanup;
      if (!endpoint && !options?.delegatedEffect) {
        if (guardedEffect) return Promise.reject(new SurfaceGuardUnavailable("surface_guard_unavailable"));
        return Promise.resolve(options?.alive?.() === false ? undefined : commit());
      }
      return serial(roomId, async () => {
        if (replaced) throw new SurfaceHandlerReplaced();
        if (options?.alive?.() === false) return undefined;
        const before = get();
        const after = project(before);
        const delegated = options?.delegatedEffect?.();
        const changes: Mark[] = [];
        if (before !== after) {
          const surfaces = new Set([...Object.keys(before?.mediaObjects.surfaces ?? {}), ...Object.keys(after?.mediaObjects.surfaces ?? {})]);
          for (const surfaceId of surfaces) {
            // Admission may register an empty slot from server-owned scene context.
            // Its first content change can use the initial stamp; room.join only records a room receipt.
            if (options?.deferEmptySurfaceMarks && !Object.hasOwn(before?.mediaObjects.surfaces ?? {}, surfaceId)
              && after?.mediaObjects.surfaces[surfaceId]?.activeObjectId === null && stamp(roomId, surfaceId) === initialStamp) continue;
            const previous = activeObject(before, surfaceId);
            const next = activeObject(after, surfaceId);
            const acceptedChange = options?.changedSurface === surfaceId && previous?.revision !== next?.revision;
            if (!acceptedChange && content(before, surfaceId) === content(after, surfaceId)) continue;
            const command = options?.command;
            const changedObject = command?.kind === "create" && !previous ? next : command?.kind === "stop" && !next ? previous : undefined;
            const document = changedObject ? documentId(changedObject) : null;
            const transition = command && changedObject
              && [command.actorId, command.commandId, changedObject.objectId, document ?? "none"]
                .every(value => value.length <= 512 && !value.includes("\0"))
              ? { ...command, objectId: changedObject.objectId, documentId: document } : undefined;
            if (delegated && command?.kind === "stop" && document && !transition) throw new SurfaceSelectionChanged();
            let selection: Selection | undefined;
            if (acceptedChange && next && options?.guardedSelection) {
              const selected = documentId(next);
              const checksum = documentChecksum(next);
              if (!selected || !checksum) throw new SurfaceSelectionChanged();
              const { actorId, assignment } = options.guardedSelection;
              selection = { actorId, assignment, objectId: next.objectId, documentId: selected, checksum };
            }
            const cleanup = options?.guardedCleanup?.surfaceId === surfaceId ? options.guardedCleanup : undefined;
            if (cleanup && (!changedObject || !isDocumentObject(changedObject) || transition?.kind !== "stop" || document !== null)) {
              throw new SurfaceSelectionChanged();
            }
            changes.push({ surfaceId, stamp: randomUUID(), previousStamp: stamp(roomId, surfaceId), transition, selection, cleanupBinding: cleanup?.binding });
          }
        }
        if (!changes.length && !delegated) return commit();
        if (delegated && changes.some(change => change.selection || (change.transition?.kind === "stop" && change.transition.documentId))) {
          return confirmDocumentChange(roomId, changes, delegated, commit, options?.alive);
        }
        const persisted = await mark(roomId, changes, guardedEffect?.authority, delegated);
        if (replaced) throw new SurfaceHandlerReplaced();
        if (guardedEffect && changes.length > 0 && !persisted) throw new SurfaceGuardUnavailable("surface_guard_unavailable");
        // A memory API has no persisted handler and still checks the current assignment.
        if (delegated && !persisted) await authorizeAdministrator(roomId, delegated);
        if (!(delegated && options?.publishAfterReceipt && persisted) && options?.alive?.() === false) {
          if (persisted) unresolved(roomId, changes);
          return undefined;
        }
        try {
          // No await between the real mutation, its broadcasts and adoption.
          const result = commit();
          adopt(roomId, changes, persisted);
          return result;
        } catch (error) {
          if (persisted) unresolved(roomId, changes);
          throw error;
        }
      });
    },
    snapshot(roomId: string, surfaceId: string, get: () => RoomState | undefined) {
      return serial(roomId, async () => {
        const current = await authority();
        const room = get();
        if (!current || !room || !Object.hasOwn(room.mediaObjects.surfaces, surfaceId)) return null;
        if (dirty.get(roomId)?.has(surfaceId)) {
          const changes = [{ surfaceId, stamp: randomUUID(), previousStamp: stamp(roomId, surfaceId) }];
          adopt(roomId, changes, await mark(roomId, changes));
        }
        const object = activeObject(room, surfaceId);
        return { version: 1, generation: current, stamp: stamp(roomId, surfaceId), object: object
          ? { objectId: object.objectId, type: object.type, revision: object.revision, documentId: documentId(object), checksum: documentChecksum(object) }
          : null };
      });
    }
  };
}
