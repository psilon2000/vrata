import type { MediaObjectInstance, PdfPresentationPatch, ImageViewerPatch, VideoPlayerPatch } from "@vrata/shared-types";
import type { DocumentMediaPendingPatch } from "./document-media-pending.js";
import type { createMediaObjectQueries } from "./media/media-object-queries.js";
import type { MediaSurfaceCommandClient } from "./media/media-surface-commands.js";
import { t } from "./i18n/i18n.js";

type DocumentObjectQueries = Pick<ReturnType<typeof createMediaObjectQueries>,
  "currentPdfPresentationObject" | "currentImageViewerObject" | "currentVideoPlayerObject"
>;

export interface DocumentSurfaceActionsContext extends DocumentObjectQueries {
  presentationActionInFlight: boolean;
  canPresentDocuments: () => boolean;
  canStopDocument: (object: MediaObjectInstance) => boolean;
  stopDocument: (object: MediaObjectInstance) => Promise<void>;
  documentErrorCode: (error: unknown) => string;
  presentationInputEventId: (kind: string) => string;
  documentMediaInputEventId: (kind: string) => string;
  renderPresentationControls: () => void;
  renderDocumentMediaControls: () => void;
  documentMediaPending: Pick<DocumentMediaPendingPatch, "begin" | "accept" | "discard">;
  presentationStatusEl: Pick<HTMLElement, "textContent">;
  documentMediaStatusEl: Pick<HTMLElement, "textContent">;
  debugState: { pdfPresentation: { errorCode: string | null } };
  mediaSurfaceCommands: Pick<MediaSurfaceCommandClient, "patchPdfPresentationObject" | "patchImageViewerObject" | "patchVideoPlayerObject">;
}

export function createDocumentSurfaceActions(context: DocumentSurfaceActionsContext) {
  const {
    canPresentDocuments, canStopDocument, stopDocument, currentPdfPresentationObject,
    currentImageViewerObject, currentVideoPlayerObject, mediaSurfaceCommands,
    presentationInputEventId, documentMediaInputEventId, documentErrorCode, renderPresentationControls,
    presentationStatusEl, debugState, renderDocumentMediaControls, documentMediaPending, documentMediaStatusEl
  } = context;

  async function patchCurrentPresentation(patch: PdfPresentationPatch, expected = currentPdfPresentationObject()): Promise<void> {
    const object = currentPdfPresentationObject();
    if (!object || object.objectId !== expected?.objectId || object.revision !== expected.revision
      || !canPresentDocuments() || context.presentationActionInFlight) return;
    context.presentationActionInFlight = true;
    renderPresentationControls();
    try {
      const result = await mediaSurfaceCommands.patchPdfPresentationObject(object.objectId, object.surfaceId, object.revision, patch);
      if (!result.accepted) throw new Error(result.blockedReason ?? "presentation_patch_rejected");
    } catch (error) {
      if (currentPdfPresentationObject()?.objectId === object.objectId) {
        presentationStatusEl.textContent = t("meeting.media.controlFailed");
        debugState.pdfPresentation.errorCode = documentErrorCode(error);
      }
    } finally {
      context.presentationActionInFlight = false;
      renderPresentationControls();
    }
  }

  async function goToPresentationPage(page: number, expected?: NonNullable<ReturnType<DocumentObjectQueries["currentPdfPresentationObject"]>>): Promise<void> {
    await patchCurrentPresentation({ type: "go-to-page", page, inputEventId: presentationInputEventId("page") }, expected);
  }

  async function togglePresentationDisplayMode(): Promise<void> {
    const object = currentPdfPresentationObject();
    if (!object) return;
    await patchCurrentPresentation({
      type: "set-display-mode",
      displayMode: object.state.displayMode === "large" ? "normal" : "large",
      inputEventId: presentationInputEventId("display-mode")
    }, object);
  }

  async function patchCurrentDocumentMedia(patch: ImageViewerPatch | VideoPlayerPatch): Promise<void> {
    const video = currentVideoPlayerObject();
    const image = video ? null : currentImageViewerObject();
    const object = video ?? image;
    if (!object || !canPresentDocuments() || context.presentationActionInFlight) return;
    context.presentationActionInFlight = true;
    documentMediaPending.begin(object, patch);
    renderDocumentMediaControls();
    try {
      const result = video
        ? await mediaSurfaceCommands.patchVideoPlayerObject(video.objectId, video.surfaceId, video.revision, patch as VideoPlayerPatch)
        : await mediaSurfaceCommands.patchImageViewerObject(image!.objectId, image!.surfaceId, image!.revision, patch as ImageViewerPatch);
      if (!result.accepted) throw new Error(result.blockedReason ?? "document_media_patch_rejected");
      documentMediaPending.accept();
    } catch {
      documentMediaPending.discard();
      if ((currentVideoPlayerObject() ?? currentImageViewerObject())?.objectId === object.objectId) {
        documentMediaStatusEl.textContent = t("meeting.media.controlFailed");
      }
    } finally {
      context.presentationActionInFlight = false;
      renderDocumentMediaControls();
    }
  }

  async function toggleDocumentMediaPlayback(): Promise<void> {
    const video = currentVideoPlayerObject();
    if (!video) return;
    await patchCurrentDocumentMedia({
      type: video.state.playbackState === "playing" ? "pause" : "play",
      inputEventId: documentMediaInputEventId("playback")
    });
  }

  async function toggleDocumentMediaFit(): Promise<void> {
    const object = currentVideoPlayerObject() ?? currentImageViewerObject();
    if (!object) return;
    await patchCurrentDocumentMedia({
      type: "set-fit-mode",
      fitMode: object.state.fitMode === "contain" ? "cover" : "contain",
      inputEventId: documentMediaInputEventId("fit")
    });
  }

  async function stopCurrent(object: MediaObjectInstance | null): Promise<void> {
    if (object && canStopDocument(object) && !context.presentationActionInFlight) await stopDocument(object);
  }

  return {
    patchCurrentPresentation, goToPresentationPage, togglePresentationDisplayMode,
    stopCurrentPresentation: () => stopCurrent(currentPdfPresentationObject()),
    patchCurrentDocumentMedia, toggleDocumentMediaPlayback, toggleDocumentMediaFit,
    stopCurrentDocumentMedia: () => stopCurrent(currentVideoPlayerObject() ?? currentImageViewerObject())
  };
}
