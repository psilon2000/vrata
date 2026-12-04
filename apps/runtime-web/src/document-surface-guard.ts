import type { RuntimeDocumentRecord } from "./index.js";

interface AssignmentGuard {
  generation: string;
  stamp: string;
  binding: string;
  assignment: string | null;
}

export interface DocumentSurfaceGuard extends AssignmentGuard {
  version: 1;
  surfaceId: string;
  linkedSurfaceId: string | null;
  object: {
    objectId: string;
    type: string;
    revision: number;
    documentId: string | null;
    checksum: string | null;
  } | null;
}

export type DocumentSurfaceWrite = (AssignmentGuard & ({
  action: "bind";
  objectId: string;
  revision: number;
  createCommandId?: string;
  stopCommandId?: string;
} | {
  action: "unlink";
  stopCommandId: string;
})) | {
  action: "rollback";
  assignment: string;
  stopCommandId?: string;
};

interface DocumentSurfaceReceipt {
  version: 1;
  binding: string;
  assignment: string;
  document: RuntimeDocumentRecord;
  restored: RuntimeDocumentRecord | null;
  pendingSurfaceId?: string;
}

export class DocumentSurfaceGuardRejection extends Error {
  constructor(readonly status: number, code: string) {
    super(code);
  }
}

const token = (value: unknown): value is string => typeof value === "string" && value.length > 0;
const optionalToken = (value: unknown): boolean => value === null || token(value);

export function createDocumentSurfaceGuardApi(apiBaseUrl: string, roomId: string) {
  async function request(documentId: string, surfaceId: string, sessionToken: string, write?: DocumentSurfaceWrite): Promise<unknown> {
    const url = new URL(`/api/rooms/${encodeURIComponent(roomId)}/documents/${encodeURIComponent(documentId)}/surface-guard`, apiBaseUrl);
    if (!write) url.searchParams.set("surfaceId", surfaceId);
    const response = await fetch(url, {
      cache: "no-store", redirect: "error", signal: AbortSignal.timeout(12_000),
      method: write ? "POST" : "GET",
      headers: { authorization: `Bearer ${sessionToken}`, ...(write ? { "content-type": "application/json" } : {}) },
      body: write ? JSON.stringify({ ...write, surfaceId }) : undefined
    });
    if (!response.ok) {
      const body = await response.json().catch(() => null) as { reason?: unknown; error?: unknown } | null;
      const code = body?.reason ?? body?.error;
      // Only explicit, structured application refusals establish non-commit.
      if ([400, 401, 403, 404, 409, 410, 422, 426].includes(response.status) && token(code)) {
        throw new DocumentSurfaceGuardRejection(response.status, code);
      }
      throw new Error("surface_guard_unconfirmed");
    }
    return response.json();
  }

  return {
    async read(documentId: string, surfaceId: string, sessionToken: string): Promise<DocumentSurfaceGuard> {
      const snapshot = await request(documentId, surfaceId, sessionToken) as DocumentSurfaceGuard | null;
      const object = snapshot?.object;
      if (snapshot?.version !== 1 || snapshot.surfaceId !== surfaceId || !token(snapshot.generation)
        || !token(snapshot.stamp) || !token(snapshot.binding) || !optionalToken(snapshot.assignment)
        || !optionalToken(snapshot.linkedSurfaceId) || (object !== null && (!object || !token(object.objectId)
          || !token(object.type) || !Number.isSafeInteger(object.revision) || object.revision < 0
          || !optionalToken(object.documentId) || !optionalToken(object.checksum)))) {
        throw new Error("invalid_surface_guard_response");
      }
      return snapshot;
    },

    async write(documentId: string, surfaceId: string, sessionToken: string, write: DocumentSurfaceWrite): Promise<DocumentSurfaceReceipt> {
      const receipt = await request(documentId, surfaceId, sessionToken, write) as DocumentSurfaceReceipt | null;
      const linkedSurfaceId = receipt?.document?.linkedSurfaceId;
      const pendingSurfaceId = receipt?.pendingSurfaceId;
      if (receipt?.version !== 1 || !token(receipt.binding) || !token(receipt.assignment)
        || receipt.document?.documentId !== documentId || receipt.document.roomId !== roomId
        || !token(receipt.document.checksum) || !token(receipt.document.filename)
        || (pendingSurfaceId !== undefined && (write.action !== "bind" || pendingSurfaceId !== surfaceId))
        || (write.action === "bind" && linkedSurfaceId !== surfaceId
          && !(pendingSurfaceId === surfaceId && linkedSurfaceId === null))) {
        throw new Error("invalid_surface_guard_receipt");
      }
      return receipt;
    }
  };
}
