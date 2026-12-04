import {
  IMAGE_VIEWER_OBJECT_TYPE, PDF_PRESENTATION_OBJECT_TYPE, VIDEO_PLAYER_OBJECT_TYPE,
  type MediaObjectInstance, type ImageViewerState, type PdfPresentationState, type VideoPlayerState
} from "@vrata/shared-types";
import type { RuntimeDocumentRecord } from "./index.js";
import { DocumentSurfaceGuardRejection, type createDocumentSurfaceGuardApi, type DocumentSurfaceGuard } from "./document-surface-guard.js";
import type { SurfaceCommandResult } from "./room-state-client.js";
import type { MediaSurfaceCommandClient } from "./media/media-surface-commands.js";
import { sameSurfaceObject, surfaceObjectAddress, type SurfaceObjectAddress } from "./meeting/meeting-surface-object.js";

export function documentSurfaceType(document: RuntimeDocumentRecord | null): string | null {
  switch (document?.metadata?.kind) {
    case "pdf": return PDF_PRESENTATION_OBJECT_TYPE;
    case "image": return IMAGE_VIEWER_OBJECT_TYPE;
    case "video": return VIDEO_PLAYER_OBJECT_TYPE;
    default: return null;
  }
}

export function isDocumentSurfaceType(type: string): boolean {
  return type === PDF_PRESENTATION_OBJECT_TYPE || type === IMAGE_VIEWER_OBJECT_TYPE || type === VIDEO_PLAYER_OBJECT_TYPE;
}

function content(object: MediaObjectInstance | null) {
  return object && isDocumentSurfaceType(object.type) ? object.state as PdfPresentationState | ImageViewerState | VideoPlayerState : null;
}

function guardMatches(snapshot: DocumentSurfaceGuard, object: MediaObjectInstance | null): boolean {
  if (object === null) return snapshot.object === null;
  const document = content(object);
  return snapshot.object?.objectId === object.objectId && snapshot.object.type === object.type
    && snapshot.object.revision === object.revision && snapshot.object.documentId === (document?.documentId ?? null)
    && snapshot.object.checksum === (document?.checksum ?? null);
}

function documentPatch(document: RuntimeDocumentRecord, eventId: (kind: string) => string) {
  const { documentId, filename, checksum, contentType, metadata } = document;
  const common = { documentId, filename, checksum };
  if (metadata?.kind === "pdf") return { ...common, type: "select-document", pageCount: metadata.pageCount ?? 0, inputEventId: eventId("select-document") };
  const media = { ...common, contentType, widthPx: metadata?.widthPx ?? 0, heightPx: metadata?.heightPx ?? 0 };
  if (metadata?.kind === "image") return { ...media, type: "select-image", inputEventId: eventId("select-image") };
  return { ...media, type: "select-video", durationMs: metadata?.durationMs ?? 0, inputEventId: eventId("select-video") };
}

export class DocumentSurfaceFailure extends Error {
  constructor(readonly code: "surface-changed" | "guard-unavailable" | "file-on-other-surface" | "document-rejected"
    | "outcome-unknown" | "document-current" | "stop-rejected" | "stop-unconfirmed" | "stopped-binding-unconfirmed") {
    super(code);
  }
}

interface DocumentSurfaceTransactionContext {
  guard: ReturnType<typeof createDocumentSurfaceGuardApi>;
  commands: Pick<MediaSurfaceCommandClient, "createObjectOnSurface" | "patchObjectState">;
  stopObject(address: SurfaceObjectAddress, reason: string, commandId?: string): Promise<SurfaceCommandResult>;
  token(): string;
  participantId(): string;
  current(surfaceId: string): MediaObjectInstance | null;
  refreshLibrary(): Promise<RuntimeDocumentRecord[] | undefined>;
  inputEventId(kind: string): string;
}

/** A document assignment and a room-state object are independent pieces of state.
 * Never rebase a conditional write onto a later read. */
export function createDocumentSurfaceTransaction(context: DocumentSurfaceTransactionContext) {
  async function readBefore(documentId: string, surfaceId: string, token: string): Promise<DocumentSurfaceGuard> {
    try {
      return await context.guard.read(documentId, surfaceId, token);
    } catch (error) {
      if (error instanceof DocumentSurfaceGuardRejection && error.status === 409) throw new DocumentSurfaceFailure("surface-changed");
      throw new DocumentSurfaceFailure("guard-unavailable");
    }
  }

  function checkObject(surfaceId: string, expected: SurfaceObjectAddress | null): MediaObjectInstance | null {
    const current = context.current(surfaceId);
    if (!sameSurfaceObject(expected, current)) throw new DocumentSurfaceFailure("surface-changed");
    return current;
  }

  async function stop(address: SurfaceObjectAddress, reason: string, commandId?: string) {
    const pending = commandId === undefined ? context.stopObject(address, reason) : context.stopObject(address, reason, commandId);
    const result = await pending.catch(error => {
      if (error instanceof DocumentSurfaceFailure) throw error;
      throw new DocumentSurfaceFailure("stop-unconfirmed");
    });
    if (!result.accepted) throw new DocumentSurfaceFailure("stop-rejected");
    if (!result.commandId || (commandId !== undefined && result.commandId !== commandId)
      || result.surfaceId !== address.surfaceId || result.objectId !== address.objectId
      || result.revision !== address.revision) throw new DocumentSurfaceFailure("stop-unconfirmed");
    return result.commandId;
  }

  async function observeStopFailure(error: unknown, documentId: string | null | undefined, surfaceId: string, token: string, check: () => void): Promise<never> {
    if (error instanceof DocumentSurfaceFailure && error.code === "stop-unconfirmed" && documentId) {
      try {
        check();
        await Promise.allSettled([context.guard.read(documentId, surfaceId, token), context.refreshLibrary()]);
      } catch { /* A failed observation cannot settle the original command. */ }
    }
    throw error;
  }

  async function present(input: {
    surfaceId: string; document: RuntimeDocumentRecord; previous: SurfaceObjectAddress | null;
    assertActive(): void; stopped(): void;
  }): Promise<void> {
    const { surfaceId, document, previous, assertActive } = input;
    const type = documentSurfaceType(document);
    if (!type) throw new DocumentSurfaceFailure("document-rejected");
    const token = context.token(), owner = context.participantId();
    const check = () => {
      assertActive();
      // A refreshed bearer for the same live session does not rebase this
      // operation. Keep the original proof; the session check owns cutover.
      if (context.participantId() !== owner) throw new DocumentSurfaceFailure("surface-changed");
    };
    const readCurrent = async (original: DocumentSurfaceGuard, target: SurfaceObjectAddress, assignment?: string) => {
      try {
        check();
        const now = await context.guard.read(document.documentId, surfaceId, token);
        check();
        const library = await context.refreshLibrary();
        check();
        if (assignment && now.generation === original.generation && now.assignment === assignment && now.linkedSurfaceId === surfaceId
          && now.object?.objectId === target.objectId && now.object.documentId === document.documentId
          && now.object.checksum === document.checksum && guardMatches(now, context.current(surfaceId))
          && library?.some(item => item.documentId === document.documentId && item.checksum === document.checksum && item.linkedSurfaceId === surfaceId)) {
          return new DocumentSurfaceFailure("document-current");
        }
      } catch { /* Observation can fail independently of the operation. */ }
      return new DocumentSurfaceFailure("outcome-unknown");
    };
    check();
    const guard = await readBefore(document.documentId, surfaceId, token);
    check();
    if (!guardMatches(guard, checkObject(surfaceId, previous))) throw new DocumentSurfaceFailure("surface-changed");
    if (guard.linkedSurfaceId && guard.linkedSurfaceId !== surfaceId) throw new DocumentSurfaceFailure("file-on-other-surface");
    const { generation, stamp, binding, assignment } = guard;
    let stopCommandId: string | undefined;
    let createCommandId: string | undefined;
    let address = previous;
    if (previous && previous.type !== type) {
      if (isDocumentSurfaceType(previous.type) && guard.object?.documentId === null) {
        throw new DocumentSurfaceFailure("guard-unavailable");
      }
      stopCommandId = await stop(previous, "meeting-replace")
        .catch(error => observeStopFailure(error, document.documentId, surfaceId, token, check));
      input.stopped();
      check();
      checkObject(surfaceId, null);
      address = null;
    }
    if (!address) {
      const created = await context.commands.createObjectOnSurface(surfaceId, type, "document-create")
        .catch(() => { throw new DocumentSurfaceFailure("outcome-unknown"); });
      if (!created.accepted) throw new DocumentSurfaceFailure("document-rejected");
      if (!created.commandId || !created.objectId || created.surfaceId !== surfaceId || created.objectType !== type
        || created.revision == null || !Number.isSafeInteger(created.revision)) throw new DocumentSurfaceFailure("outcome-unknown");
      address = { roomId: document.roomId, surfaceId, objectId: created.objectId, type, revision: created.revision, ownerParticipantId: owner };
      createCommandId = created.commandId;
    }
    const target = address;
    check();
    checkObject(surfaceId, target);
    const stopCreated = async (expectedBinding: string) => {
      check();
      const current = checkObject(surfaceId, target);
      if (current?.ownerParticipantId !== owner || content(current)?.documentId !== null) throw new DocumentSurfaceFailure("surface-changed");
      return stop(target, "document-cleanup", `vrata-cleanup:${expectedBinding}`);
    };
    let bound;
    try {
      bound = await context.guard.write(document.documentId, surfaceId, token, {
        action: "bind", generation, stamp, binding, assignment, objectId: target.objectId, revision: target.revision,
        createCommandId, stopCommandId
      });
    } catch (error) {
      if (!(error instanceof DocumentSurfaceGuardRejection)) throw await readCurrent(guard, target);
      try {
        if (createCommandId) await stopCreated(binding);
      } catch {
        throw await readCurrent(guard, target);
      }
      await refresh();
      throw new DocumentSurfaceFailure(error.status === 409 ? "surface-changed" : "document-rejected");
    }
    try {
      check();
      checkObject(surfaceId, target);
    } catch {
      // Do not use an obsolete confirmation to start or undo a show.
      throw await readCurrent(guard, target, bound.assignment);
    }
    if (bound.document.checksum !== document.checksum || documentSurfaceType(bound.document) !== type) {
      throw await readCurrent(guard, target, bound.assignment);
    }
    const commandId = `vrata-bind:${bound.assignment}`;
    let selected: SurfaceCommandResult;
    try {
      selected = await context.commands.patchObjectState(target.objectId, surfaceId, target.revision,
        documentPatch(bound.document, context.inputEventId), "document-select", commandId);
      if (selected.commandId !== commandId || selected.surfaceId !== surfaceId || selected.objectId !== target.objectId) {
        throw new DocumentSurfaceFailure("outcome-unknown");
      }
    } catch {
      throw await readCurrent(guard, target, bound.assignment);
    }
    if (selected.accepted) {
      try { check(); await refresh(); } catch { /* The acknowledged operation already committed. */ }
      return;
    }
    try {
      check();
      checkObject(surfaceId, target);
      const cleanupCommandId = createCommandId ? await stopCreated(bound.binding) : undefined;
      check();
      await context.guard.write(document.documentId, surfaceId, token, { action: "rollback", assignment: bound.assignment, stopCommandId: cleanupCommandId });
    } catch {
      throw await readCurrent(guard, target, bound.assignment);
    }
    await refresh();
    throw new DocumentSurfaceFailure("document-rejected");
  }

  async function refresh() {
    await context.refreshLibrary().catch(() => undefined);
  }

  async function stopAndUnlink(
    object: MediaObjectInstance, assertActive: () => void, stopped: () => void = () => {},
    assertCanUnlink = assertActive
  ): Promise<void> {
    const address = surfaceObjectAddress(object);
    const { documentId } = content(object) ?? {};
    const { surfaceId } = address, token = context.token();
    const check = assertActive;
    check();
    if (!documentId) throw new DocumentSurfaceFailure("guard-unavailable");
    const guard = await readBefore(documentId, surfaceId, token);
    check();
    if (!guardMatches(guard, checkObject(surfaceId, address))) throw new DocumentSurfaceFailure("surface-changed");
    const stopCommandId = await stop(address, "document-stop")
      .catch(error => observeStopFailure(error, documentId, surfaceId, token, check));
    stopped();
    if (guard.linkedSurfaceId === surfaceId) {
      try {
        assertCanUnlink();
        const { generation, stamp, binding, assignment } = guard;
        await context.guard.write(documentId, surfaceId, token, { action: "unlink", generation, stamp, binding, assignment, stopCommandId });
      } catch {
        try { assertCanUnlink(); await refresh(); } catch { /* No library refresh under an obsolete session. */ }
        throw new DocumentSurfaceFailure("stopped-binding-unconfirmed");
      }
    }
    try { assertCanUnlink(); await refresh(); } catch { /* A stop receipt applies only to this operation. */ }
  }

  return { present, stopAndUnlink };
}
