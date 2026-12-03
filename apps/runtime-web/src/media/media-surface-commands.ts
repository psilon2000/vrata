import {
  REMOTE_BROWSER_OBJECT_TYPE,
  PDF_PRESENTATION_OBJECT_TYPE,
  IMAGE_VIEWER_OBJECT_TYPE,
  VIDEO_PLAYER_OBJECT_TYPE,
  SCREEN_SHARE_OBJECT_TYPE,
  MARKDOWN_BOARD_OBJECT_TYPE,
  WHITEBOARD_OBJECT_TYPE,
  type MarkdownBoardPatch,
  type PdfPresentationPatch,
  type ImageViewerPatch,
  type VideoPlayerPatch,
  type RemoteBrowserPatch,
  type ScreenSharePatch,
  type WhiteboardPatch
} from "@vrata/shared-types";

import {
  sendSurfaceCreateObjectCommand,
  sendSurfaceMediaAudioCommand,
  sendSurfacePatchObjectStateCommand,
  sendSurfaceStopObjectCommand,
  type RoomStateClient,
  type SurfaceCommandResult
} from "../room-state-client.js";

export interface MediaSurfaceCommandClientOptions {
  participantId: string;
  getClient: () => RoomStateClient | null;
  isConnected: () => boolean;
  createConnectionError: () => Error;
}

interface PendingSurfaceCommand {
  resolve: (result: SurfaceCommandResult) => void;
  reject: (error: Error) => void;
  timeoutId: number;
}

export class MediaSurfaceCommandClient {
  private readonly pending = new Map<string, PendingSurfaceCommand>();

  constructor(private readonly options: MediaSurfaceCommandClientOptions) {}

  createCommandId(kind: string): string {
    return `${this.options.participantId}:${kind}:${Date.now()}:${Math.random().toString(16).slice(2)}`;
  }

  settle(result: SurfaceCommandResult): void {
    if (!result.commandId) {
      return;
    }
    const pending = this.pending.get(result.commandId);
    if (!pending) {
      return;
    }
    window.clearTimeout(pending.timeoutId);
    this.pending.delete(result.commandId);
    pending.resolve(result);
  }

  rejectAll(reason: string): void {
    for (const [commandId, pending] of this.pending.entries()) {
      window.clearTimeout(pending.timeoutId);
      pending.reject(new Error(`${reason}:${commandId}`));
    }
    this.pending.clear();
  }

  async sendAndWait(commandId: string, send: (client: RoomStateClient) => void): Promise<SurfaceCommandResult> {
    const client = this.requireClient();
    return new Promise((resolve, reject) => {
      const timeoutId = window.setTimeout(() => {
        this.pending.delete(commandId);
        reject(new Error(`surface_command_timeout:${commandId}`));
      }, 10000);
      this.pending.set(commandId, { resolve, reject, timeoutId });
      try {
        send(client);
      } catch (error) {
        window.clearTimeout(timeoutId);
        this.pending.delete(commandId);
        reject(error instanceof Error ? error : new Error("surface_command_send_failed"));
      }
    });
  }

  sendPatchObjectState(kind: string, input: {
    surfaceId: string;
    objectId: string;
    expectedRevision: number;
    patch: unknown;
  }): boolean {
    const client = this.getClientIfConnected();
    if (!client) {
      return false;
    }
    sendSurfacePatchObjectStateCommand(client, {
      commandId: this.createCommandId(kind),
      surfaceId: input.surfaceId,
      objectId: input.objectId,
      expectedRevision: input.expectedRevision,
      patch: input.patch
    });
    return true;
  }

  sendCreateObject(input: {
    commandId?: string;
    surfaceId?: string;
    objectType?: string;
    probeOnly?: boolean;
  } = {}): boolean {
    const client = this.getClientIfConnected();
    if (!client) {
      return false;
    }
    sendSurfaceCreateObjectCommand(client, input);
    return true;
  }

  sendStopObject(input: {
    commandId?: string;
    surfaceId: string;
    objectId: string;
  }): boolean {
    const client = this.getClientIfConnected();
    if (!client) {
      return false;
    }
    sendSurfaceStopObjectCommand(client, input);
    return true;
  }

  sendMediaAudio(input: {
    commandId?: string;
    surfaceId: string;
    enabled: boolean;
  }): boolean {
    const client = this.getClientIfConnected();
    if (!client) {
      return false;
    }
    sendSurfaceMediaAudioCommand(client, input);
    return true;
  }

  createObjectOnSurface(surfaceId: string, objectType: string, kind = "create"): Promise<SurfaceCommandResult> {
    const commandId = this.createCommandId(kind);
    return this.sendAndWait(commandId, (client) => {
      sendSurfaceCreateObjectCommand(client, {
        commandId,
        surfaceId,
        objectType,
        probeOnly: false
      });
    });
  }

  patchObjectState(objectId: string, surfaceId: string, expectedRevision: number, patch: unknown, kind = "patch", commandId = this.createCommandId(kind)): Promise<SurfaceCommandResult> {
    return this.sendAndWait(commandId, (client) => {
      sendSurfacePatchObjectStateCommand(client, {
        commandId,
        surfaceId,
        objectId,
        expectedRevision,
        patch
      });
    });
  }

  stopObject(objectId: string, surfaceId: string, kind = "stop", expectedRevision?: number, commandId = this.createCommandId(kind)): Promise<SurfaceCommandResult> {
    return this.sendAndWait(commandId, (client) => {
      sendSurfaceStopObjectCommand(client, {
        commandId,
        surfaceId,
        objectId,
        ...(expectedRevision !== undefined ? { expectedRevision } : {})
      });
    });
  }

  createScreenShareObjectOnSurface(surfaceId: string): Promise<SurfaceCommandResult> {
    return this.createObjectOnSurface(surfaceId, SCREEN_SHARE_OBJECT_TYPE, "screen-share-create");
  }

  patchScreenShareObject(objectId: string, surfaceId: string, expectedRevision: number, patch: ScreenSharePatch): Promise<SurfaceCommandResult> {
    return this.patchObjectState(objectId, surfaceId, expectedRevision, patch, `screen-share-${patch.type}`);
  }

  stopScreenShareObject(objectId: string, surfaceId: string, expectedRevision?: number): Promise<SurfaceCommandResult> {
    return this.stopObject(objectId, surfaceId, "screen-share-stop", expectedRevision);
  }

  createWhiteboardObjectOnSurface(surfaceId: string): Promise<SurfaceCommandResult> {
    return this.createObjectOnSurface(surfaceId, WHITEBOARD_OBJECT_TYPE, "whiteboard-create");
  }

  patchWhiteboardObject(objectId: string, surfaceId: string, expectedRevision: number, patch: WhiteboardPatch): Promise<SurfaceCommandResult> {
    return this.patchObjectState(objectId, surfaceId, expectedRevision, patch, `whiteboard-${patch.type}`);
  }

  stopWhiteboardObject(objectId: string, surfaceId: string): Promise<SurfaceCommandResult> {
    return this.stopObject(objectId, surfaceId, "whiteboard-stop");
  }

  createMarkdownBoardObjectOnSurface(surfaceId: string): Promise<SurfaceCommandResult> {
    return this.createObjectOnSurface(surfaceId, MARKDOWN_BOARD_OBJECT_TYPE, "markdown-board-create");
  }

  patchMarkdownBoardObject(objectId: string, surfaceId: string, expectedRevision: number, patch: MarkdownBoardPatch): Promise<SurfaceCommandResult> {
    return this.patchObjectState(objectId, surfaceId, expectedRevision, patch, `markdown-board-${patch.type}`);
  }

  stopMarkdownBoardObject(objectId: string, surfaceId: string): Promise<SurfaceCommandResult> {
    return this.stopObject(objectId, surfaceId, "markdown-board-stop");
  }

  createRemoteBrowserObjectOnSurface(surfaceId: string): Promise<SurfaceCommandResult> {
    return this.createObjectOnSurface(surfaceId, REMOTE_BROWSER_OBJECT_TYPE, "remote-browser-create");
  }

  patchRemoteBrowserObject(objectId: string, surfaceId: string, expectedRevision: number, patch: RemoteBrowserPatch): Promise<SurfaceCommandResult> {
    return this.patchObjectState(objectId, surfaceId, expectedRevision, patch, `remote-browser-${patch.type}`);
  }

  stopRemoteBrowserObject(objectId: string, surfaceId: string): Promise<SurfaceCommandResult> {
    return this.stopObject(objectId, surfaceId, "remote-browser-stop");
  }

  createPdfPresentationObjectOnSurface(surfaceId: string): Promise<SurfaceCommandResult> {
    return this.createObjectOnSurface(surfaceId, PDF_PRESENTATION_OBJECT_TYPE, "pdf-presentation-create");
  }

  patchPdfPresentationObject(objectId: string, surfaceId: string, expectedRevision: number, patch: PdfPresentationPatch): Promise<SurfaceCommandResult> {
    return this.patchObjectState(objectId, surfaceId, expectedRevision, patch, `pdf-presentation-${patch.type}`);
  }

  stopPdfPresentationObject(objectId: string, surfaceId: string): Promise<SurfaceCommandResult> {
    return this.stopObject(objectId, surfaceId, "pdf-presentation-stop");
  }

  createImageViewerObjectOnSurface(surfaceId: string): Promise<SurfaceCommandResult> {
    return this.createObjectOnSurface(surfaceId, IMAGE_VIEWER_OBJECT_TYPE, "image-viewer-create");
  }

  patchImageViewerObject(objectId: string, surfaceId: string, expectedRevision: number, patch: ImageViewerPatch): Promise<SurfaceCommandResult> {
    return this.patchObjectState(objectId, surfaceId, expectedRevision, patch, `image-viewer-${patch.type}`);
  }

  stopImageViewerObject(objectId: string, surfaceId: string): Promise<SurfaceCommandResult> {
    return this.stopObject(objectId, surfaceId, "image-viewer-stop");
  }

  createVideoPlayerObjectOnSurface(surfaceId: string): Promise<SurfaceCommandResult> {
    return this.createObjectOnSurface(surfaceId, VIDEO_PLAYER_OBJECT_TYPE, "video-player-create");
  }

  patchVideoPlayerObject(objectId: string, surfaceId: string, expectedRevision: number, patch: VideoPlayerPatch): Promise<SurfaceCommandResult> {
    return this.patchObjectState(objectId, surfaceId, expectedRevision, patch, `video-player-${patch.type}`);
  }

  stopVideoPlayerObject(objectId: string, surfaceId: string): Promise<SurfaceCommandResult> {
    return this.stopObject(objectId, surfaceId, "video-player-stop");
  }

  setMediaSurfaceAudioEnabled(surfaceId: string, enabled: boolean): Promise<SurfaceCommandResult> {
    const commandId = this.createCommandId("surface-audio");
    return this.sendAndWait(commandId, (client) => {
      sendSurfaceMediaAudioCommand(client, {
        commandId,
        surfaceId,
        enabled
      });
    });
  }

  private requireClient(): RoomStateClient {
    const client = this.getClientIfConnected();
    if (!client) {
      throw this.options.createConnectionError();
    }
    return client;
  }

  private getClientIfConnected(): RoomStateClient | null {
    const client = this.options.getClient();
    return client && this.options.isConnected() ? client : null;
  }
}

export function createMediaSurfaceCommandClient(options: MediaSurfaceCommandClientOptions): MediaSurfaceCommandClient {
  return new MediaSurfaceCommandClient(options);
}
