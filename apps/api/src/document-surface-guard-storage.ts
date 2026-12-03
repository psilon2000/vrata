import { randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { roomFenceTransaction } from "./identity/fence-transaction.js";
import type { RoomDocumentRecord } from "./storage-contracts.js";
import { documentAssignmentKey, mapRoomDocumentRow } from "./storage-row-mappers.js";

export const initialSurfaceStamp = "00000000-0000-0000-0000-000000000000";

export class DocumentSurfaceCleanupPending extends Error {}

export interface PublishedSurface {
  generation: string;
  stamp: string;
  object: { objectId: string; type: string; revision: number; documentId: string | null; checksum: string | null } | null;
}

interface Transition {
  kind: "create" | "stop";
  actorId: string;
  commandId: string;
  objectId: string;
  documentId: string | null;
  previousStamp: string;
  unlinkedDocument?: { previousAssignment: string | null; assignment: string };
}

export interface SurfaceMark {
  surfaceId: string;
  stamp: string;
  previousStamp: string;
  transition?: Omit<Transition, "previousStamp">;
  selection?: { actorId: string; objectId: string; documentId: string; checksum: string; assignment: string };
  cleanupBinding?: string;
}

export interface SurfaceMarkBatch {
  generation: string;
  instanceId: string;
  roomId: string;
  ordinal: string;
  changes: SurfaceMark[];
  roomAdministratorAssignmentId?: string;
}

export type SurfaceGuardRequest =
  | { action: "read" }
  | { action: "bind"; generation: string; stamp: string; binding: string; assignment: string | null; objectId: string; revision: number;
      createCommandId?: string; stopCommandId?: string }
  | { action: "unlink"; generation: string; stamp: string; binding: string; assignment: string | null; stopCommandId: string }
  | { action: "rollback"; assignment: string; stopCommandId?: string };

export interface SurfaceGuardInput {
  roomId: string;
  documentId: string;
  surfaceId: string;
  actorId: string;
  published: PublishedSurface;
  request: SurfaceGuardRequest;
  roomAdministratorAssignmentId?: string;
  canRestore?: (document: RoomDocumentRecord) => boolean;
}

interface UndoBinding {
  actorId: string;
  documentId: string;
  assignment: string;
  stamp: string;
  objectId: string;
  created: boolean;
  displaced: { documentId: string; assignment: string } | null;
  pendingAdministrator?: { assignmentId: string; documentAssignment: string | null };
}

interface GuardRow {
  generation: string;
  ordinal: string;
  stamp: string;
  transition: Transition | null;
  preceding: Transition | null;
  binding: string;
  undo: UndoBinding | null;
}

type DocumentRow = Parameters<typeof mapRoomDocumentRow>[0] & { assignment: string | null };
export type SurfaceGuardResult =
  | { kind: "unavailable" | "changed" | "missing" }
  | { kind: "snapshot"; binding: string; assignment: string | null; linkedSurfaceId: string | null }
  | { kind: "applied"; document: RoomDocumentRecord; binding: string; assignment: string; restored: RoomDocumentRecord | null;
      pendingSurfaceId?: string };

export async function installDocumentSurfaceGuards(client: PoolClient): Promise<void> {
  await client.query(`
    create table if not exists room_surface_handler (
      singleton boolean primary key check (singleton),
      generation bigint not null check (generation > 0),
      instance_id uuid not null
    );
    create table if not exists room_surface_guards (
      room_id text not null references rooms(room_id) on delete cascade,
      surface_id text not null,
      generation bigint not null check (generation > 0),
      ordinal bigint not null check (ordinal >= 0),
      stamp uuid not null,
      transition jsonb,
      preceding jsonb,
      binding uuid not null,
      undo jsonb,
      primary key (room_id, surface_id)
    );
  `);
}

export function lockRoomDocumentAssignments(database: PoolClient, roomId: string) {
  return database.query("select pg_advisory_xact_lock(hashtextextended('vrata:room-document-surface:' || $1, 0))", [roomId]);
}

export async function readSurfaceHandlerGeneration(pool: Pool): Promise<string> {
  const result = await pool.query<{ generation: string }>("select generation from room_surface_handler where singleton");
  return result.rows[0]?.generation ?? "0";
}

export async function activateSurfaceHandler(pool: Pool, observedGeneration: string, instanceId: string): Promise<string | null> {
  return roomFenceTransaction(pool, {}, async client => {
    if (observedGeneration === "0") {
      await client.query(`insert into room_surface_handler (singleton, generation, instance_id)
        values (true, 1, $1) on conflict (singleton) do nothing`, [instanceId]);
    } else {
      await client.query(`update room_surface_handler set generation = generation + 1, instance_id = $2
        where singleton and generation = $1 and instance_id <> $2`, [observedGeneration, instanceId]);
    }
    // Read the same process's receipt after either a successful write or a
    // retry with a lost reply. A different winner cannot renew this receipt.
    const result = await client.query<{ generation: string }>(`select generation from room_surface_handler
      where singleton and instance_id = $1 for share`, [instanceId]);
    return result.rows[0]?.generation ?? null;
  });
}

async function isCurrentHandler(client: PoolClient, generation: string, instanceId?: string): Promise<boolean> {
  // Take the lock even when the generation may be stale. A successful read
  // and any dependent write commit on the same side of handler replacement.
  const { rows } = await client.query<{ generation: string; instance_id: string }>(
    "select generation, instance_id from room_surface_handler where singleton for share");
  return rows[0]?.generation === generation && (!instanceId || rows[0].instance_id === instanceId);
}

export type SurfaceMarkResult = "marked" | "virtual" | "stale" | "selection_changed";

type StoredMark = GuardRow & { surface_id: string };

async function readSurfaceMarks(client: PoolClient, { roomId, generation, changes }: SurfaceMarkBatch) {
  return (await client.query<StoredMark>(`select * from room_surface_guards
    where room_id = $1 and surface_id = any($2::text[]) and generation = $3`,
  [roomId, changes.map(change => change.surfaceId), generation])).rows;
}

export function changesDocumentBinding({ selection, transition }: SurfaceMark): boolean {
  return selection !== undefined || (transition?.kind === "stop" && transition.documentId !== null);
}

function matchesDocumentReceipt(input: SurfaceMarkBatch, rows: StoredMark[]): boolean {
  return rows.length === input.changes.length
    && input.changes.every(change => rows.some(row =>
      row.surface_id === change.surfaceId && row.ordinal === input.ordinal && row.stamp === change.stamp));
}

/** Recover a committed document change even if its initiating assignment is no longer valid. */
export function readSurfaceDocumentReceipt(pool: Pool, input: SurfaceMarkBatch): Promise<boolean> {
  return roomFenceTransaction(pool, {}, async client => {
    const room = await client.query("select 1 from rooms where room_id = $1 for key share", [input.roomId]);
    if (!room.rowCount) return false;
    await lockRoomDocumentAssignments(client, input.roomId);
    if (!await isCurrentHandler(client, input.generation, input.instanceId)) return false;
    return matchesDocumentReceipt(input, await readSurfaceMarks(client, input));
  });
}

export async function markSurfaceChanges(pool: Pool, input: SurfaceMarkBatch, effectClient?: PoolClient): Promise<SurfaceMarkResult> {
  const { generation, instanceId, roomId, ordinal, changes, roomAdministratorAssignmentId } = input;
  const apply = async (client: PoolClient) => {
    // Match the document effect's lock order: parent, assignments, handler.
    const persisted = await client.query("select 1 from rooms where room_id = $1 for key share", [roomId]);
    await lockRoomDocumentAssignments(client, roomId);
    if (!await isCurrentHandler(client, generation, instanceId)) return "stale";
    if (!persisted.rowCount) return "virtual";
    if (!changes.length) {
      // The empty surface id cannot come from a surface request. It records
      // acceptance of a room-state mutation that does not change a document binding.
      const stamp = randomUUID();
      const accepted = await client.query(`
        insert into room_surface_guards (room_id, surface_id, generation, ordinal, stamp, binding)
        values ($1,'',$2,$3,$4,$4)
        on conflict (room_id, surface_id) do update
          set generation=excluded.generation, ordinal=excluded.ordinal, stamp=excluded.stamp
          where room_surface_guards.generation < excluded.generation
             or (room_surface_guards.generation = excluded.generation and room_surface_guards.ordinal < excluded.ordinal)`,
      [roomId, generation, ordinal, stamp]);
      return accepted.rowCount === 1 ? "marked" : "stale";
    }
    // Reject an entire delayed batch before touching any slot.
    const stored = await readSurfaceMarks(client, input);
    if (roomAdministratorAssignmentId && changes.some(changesDocumentBinding) && matchesDocumentReceipt(input, stored)) return "marked";
    if (stored.some(row => BigInt(row.ordinal) >= BigInt(ordinal))) return "stale";
    const bySurface = new Map(stored.map(row => [row.surface_id, row]));
    let pendingSelection: { surfaceId: string; selection: NonNullable<SurfaceMark["selection"]> } | undefined;
    const pendingUnlinks = new Map<string, NonNullable<Transition["unlinkedDocument"]>>();
    for (const { surfaceId, previousStamp, transition, selection, cleanupBinding } of changes) {
      const current = bySurface.get(surfaceId);
      if (cleanupBinding) {
        const created = current?.transition;
        if (current?.stamp !== previousStamp || current.binding !== cleanupBinding || created?.kind !== "create"
          || created.actorId !== transition?.actorId || created.objectId !== transition?.objectId) {
          return "selection_changed";
        }
      }
      if (roomAdministratorAssignmentId && transition?.kind === "stop" && transition.documentId !== null) {
        if ((current?.stamp ?? initialSurfaceStamp) !== previousStamp) return "selection_changed";
        const document = await readDocument(client, roomId, transition.documentId);
        if (document?.linked_surface_id === surfaceId) {
          pendingUnlinks.set(surfaceId, { previousAssignment: document.assignment, assignment: randomUUID() });
        }
      }
      if (!selection) continue;
      const undo = current?.undo;
      if (current?.stamp !== previousStamp || undo?.stamp !== previousStamp || undo.assignment !== selection.assignment
        || undo.actorId !== selection.actorId || undo.objectId !== selection.objectId || undo.documentId !== selection.documentId) {
        return "selection_changed";
      }
      const document = await readDocument(client, roomId, selection.documentId);
      if (!document || document.checksum !== selection.checksum) return "selection_changed";
      if (undo.pendingAdministrator) {
        if (undo.pendingAdministrator.assignmentId !== roomAdministratorAssignmentId
          || undo.pendingAdministrator.documentAssignment !== document.assignment
          || document.linked_surface_id && document.linked_surface_id !== surfaceId) return "selection_changed";
        pendingSelection = { surfaceId, selection };
      } else if (document.linked_surface_id !== surfaceId || document.assignment !== selection.assignment) {
        return "selection_changed";
      }
    }
    if (pendingSelection) {
      const { surfaceId, selection } = pendingSelection;
      const previous = await boundDocuments(client, roomId, surfaceId);
      if (previous.length > 1) return "selection_changed";
      if (previous[0] && previous[0].document_id !== selection.documentId) {
        await writeBinding(client, roomId, previous[0].document_id, null, randomUUID());
      }
      await writeBinding(client, roomId, selection.documentId, surfaceId, selection.assignment);
    }
    for (const change of changes) {
      const { surfaceId, stamp, previousStamp } = change;
      const current = bySurface.get(surfaceId);
      const transition: Transition | null = change.transition && (current?.stamp ?? initialSurfaceStamp) === previousStamp
        ? { ...change.transition, previousStamp } : null;
      const unlink = pendingUnlinks.get(surfaceId);
      if (transition?.documentId && unlink) {
        // The document stops being public in the same commit that accepts the stop.
        await writeBinding(client, roomId, transition.documentId, null, unlink.assignment);
        transition.unlinkedDocument = unlink;
      }
      const preceding = transition ? current?.transition ?? null : null;
      await client.query(`
        insert into room_surface_guards (room_id, surface_id, generation, ordinal, stamp, transition, preceding, binding)
        values ($1,$2,$3,$4,$5,$6,$7,$8)
        on conflict (room_id, surface_id) do update set
          generation = excluded.generation, ordinal = excluded.ordinal, stamp = excluded.stamp,
          transition = excluded.transition, preceding = excluded.preceding,
          undo = case when room_surface_guards.generation = $3 and not $9 then room_surface_guards.undo end
      `, [roomId, surfaceId, generation, ordinal, stamp, transition, preceding, randomUUID(), Boolean(change.selection || unlink)]);
    }
    return "marked";
  };
  return effectClient ? apply(effectClient) : roomFenceTransaction(pool, {}, apply);
}

/** A legacy operation may use arbitrary valid IDs. Only bump already tracked slots. */
export async function advanceDocumentBinding(client: PoolClient, roomId: string, ...surfaceIds: (string | null)[]): Promise<void> {
  const targets = surfaceIds.filter((surfaceId): surfaceId is string => surfaceId !== null);
  if (targets.length) await client.query(`update room_surface_guards set binding = $3, undo = null
    where room_id = $1 and surface_id = any($2::text[])`, [roomId, targets, randomUUID()]);
}

/** Called under the assignment lock. The old client creates or observes an
 * object before binding; a guarded stop already marked that object retired. */
export async function rejectLegacyBindAfterCleanup(client: PoolClient, roomId: string, surfaceId: string): Promise<void> {
  const result = await client.query(`select 1 from room_surface_guards g
    join room_surface_handler h on h.singleton and h.generation = g.generation
    where g.room_id = $1 and g.surface_id = $2
      and g.transition ->> 'kind' = 'stop' and g.transition ->> 'commandId' like 'vrata-cleanup:%'`,
  [roomId, surfaceId]);
  if (result.rowCount) throw new DocumentSurfaceCleanupPending();
}

async function readDocument(client: PoolClient, roomId: string, documentId: string): Promise<DocumentRow | undefined> {
  return (await client.query<DocumentRow>(`select *, metadata ->> $3 as assignment from room_documents
    where room_id = $1 and document_id = $2 and deleted_at is null for update`,
  [roomId, documentId, documentAssignmentKey])).rows[0];
}

async function writeBinding(client: PoolClient, roomId: string, documentId: string, surfaceId: string | null, assignment: string) {
  const { rows } = await client.query<DocumentRow>(`update room_documents
    set linked_surface_id = $3, metadata = metadata || jsonb_build_object($4::text, $5::text)
    where room_id = $1 and document_id = $2 returning *`,
  [roomId, documentId, surfaceId, documentAssignmentKey, assignment]);
  return mapRoomDocumentRow(rows[0]);
}

async function boundDocuments(client: PoolClient, roomId: string, surfaceId: string) {
  return (await client.query<{ document_id: string }>(`select document_id from room_documents
    where room_id = $1 and linked_surface_id = $2 and deleted_at is null`, [roomId, surfaceId])).rows;
}

function stoppedBy(transition: Transition | null, stamp: string, actorId: string, commandId: string) {
  return transition?.kind === "stop" && transition.previousStamp === stamp && transition.actorId === actorId && transition.commandId === commandId
    ? transition : null;
}

function bindingTargetUnchanged(row: GuardRow, stamp: string, actorId: string, request: Extract<SurfaceGuardRequest, { action: "bind" }>): boolean {
  if (!request.createCommandId) return request.stamp === stamp;
  const step = row.transition;
  if (row.generation !== request.generation || step?.kind !== "create" || step.actorId !== actorId
    || step.commandId !== request.createCommandId || step.objectId !== request.objectId) return false;
  return request.stopCommandId
    ? Boolean(stoppedBy(row.preceding, request.stamp, actorId, request.stopCommandId))
    : step.previousStamp === request.stamp;
}

export async function applyDocumentSurfaceGuard(client: PoolClient, input: SurfaceGuardInput): Promise<SurfaceGuardResult> {
  const { roomId, surfaceId, documentId, actorId, published, request, roomAdministratorAssignmentId } = input;
  await client.query("select 1 from rooms where room_id = $1 for key share", [roomId]);
  await lockRoomDocumentAssignments(client, roomId);
  if (!await isCurrentHandler(client, published.generation)) return { kind: "changed" };
  if (request.action === "read") {
    await client.query(`insert into room_surface_guards (room_id, surface_id, generation, ordinal, stamp, binding)
      values ($1,$2,$3,0,$4,$5) on conflict (room_id,surface_id) do nothing`,
    [roomId, surfaceId, published.generation, initialSurfaceStamp, randomUUID()]);
  }
  const row = (await client.query<GuardRow>("select * from room_surface_guards where room_id = $1 and surface_id = $2",
    [roomId, surfaceId])).rows[0];
  if (!row) return { kind: "changed" };
  const stamp = row.generation === published.generation ? row.stamp : initialSurfaceStamp;
  if (stamp !== published.stamp) return { kind: "changed" };
  const document = await readDocument(client, roomId, documentId);
  if (!document) return { kind: "missing" };
  if (request.action === "read") {
    return { kind: "snapshot", binding: row.binding, assignment: document.assignment, linkedSurfaceId: document.linked_surface_id ?? null };
  }
  if ("generation" in request && request.generation !== published.generation) return { kind: "changed" };
  if (request.action === "unlink" && row.generation === published.generation && published.object === null
    && request.binding === row.binding) {
    const stop = stoppedBy(row.transition, request.stamp, actorId, request.stopCommandId);
    const receipt = stop?.unlinkedDocument;
    if (stop?.documentId === documentId && receipt && receipt.previousAssignment === request.assignment
      && receipt.assignment === document.assignment && !document.linked_surface_id) {
      return { kind: "applied", document: mapRoomDocumentRow(document), binding: row.binding, assignment: receipt.assignment, restored: null };
    }
  }
  const pending = request.action === "rollback" ? row.undo?.pendingAdministrator : undefined;
  if (pending ? pending.documentAssignment !== document.assignment : request.assignment !== document.assignment) return { kind: "changed" };

  let destination: string | null = null;
  let restore: UndoBinding["displaced"] = null;
  let undo: UndoBinding | null = null;
  let assignment: string = randomUUID();
  let updateDocument = true;
  if (request.action === "bind") {
    const object = published.object;
    if (request.binding !== row.binding || !bindingTargetUnchanged(row, stamp, actorId, request) || object?.objectId !== request.objectId
      || object.revision !== request.revision || (document.linked_surface_id && document.linked_surface_id !== surfaceId)) {
      return { kind: "changed" };
    }
    const kinds: Record<string, string> = { pdf: "pdf-presentation", image: "image-viewer", video: "video-player" };
    if (!document.metadata?.kind || kinds[document.metadata.kind] !== object.type) return { kind: "changed" };
    const previous = await boundDocuments(client, roomId, surfaceId);
    if (previous.length > 1) return { kind: "changed" };
    let displaced: UndoBinding["displaced"] = null;
    if (roomAdministratorAssignmentId) {
      // Only the confirmed selection may expose the bytes or displace the active document.
      updateDocument = false;
    } else if (previous[0]) {
      const previousId = previous[0].document_id;
      const displacement = previousId === documentId ? assignment : randomUUID();
      if (previousId !== documentId) await writeBinding(client, roomId, previousId, null, displacement);
      displaced = { documentId: previousId, assignment: displacement };
    }
    destination = surfaceId;
    undo = { actorId, documentId, assignment, stamp, objectId: object.objectId, created: Boolean(request.createCommandId), displaced };
    if (roomAdministratorAssignmentId) {
      undo.pendingAdministrator = { assignmentId: roomAdministratorAssignmentId, documentAssignment: document.assignment };
    }
  } else {
    if ((!pending && document.linked_surface_id !== surfaceId) || row.generation !== published.generation) return { kind: "changed" };
    if (request.action === "unlink") {
      const stop = stoppedBy(row.transition, request.stamp, actorId, request.stopCommandId);
      if (request.binding !== row.binding || published.object !== null || stop?.documentId !== documentId) return { kind: "changed" };
    } else {
      const previous = row.undo;
      if (!previous || previous.actorId !== actorId || previous.documentId !== documentId || previous.assignment !== request.assignment
        || pending && pending.assignmentId !== roomAdministratorAssignmentId) {
        return { kind: "changed" };
      }
      const stop = request.stopCommandId ? stoppedBy(row.transition, previous.stamp, actorId, request.stopCommandId) : null;
      const untouched = !previous.created && !request.stopCommandId && previous.stamp === stamp && published.object?.objectId === previous.objectId;
      const stoppedBlank = previous.created && published.object === null && stop?.objectId === previous.objectId && stop?.documentId === null;
      if (!untouched && !stoppedBlank) return { kind: "changed" };
      if (pending) {
        updateDocument = false;
        assignment = previous.assignment;
      } else {
        restore = previous.displaced;
        if (restore?.documentId === documentId) destination = surfaceId;
      }
    }
  }

  const updated = updateDocument ? await writeBinding(client, roomId, documentId, destination, assignment) : mapRoomDocumentRow(document);
  let restored: RoomDocumentRecord | null = null;
  if (restore) {
    if (restore.documentId === documentId) restored = updated;
    else {
      const candidate = await readDocument(client, roomId, restore.documentId);
      if (candidate && !candidate.linked_surface_id && candidate.assignment === restore.assignment && input.canRestore?.(mapRoomDocumentRow(candidate))) {
        restored = await writeBinding(client, roomId, restore.documentId, surfaceId, randomUUID());
      }
    }
  }
  const binding = randomUUID();
  await client.query(`update room_surface_guards set generation = $3, ordinal = case when generation = $3 then ordinal else 0 end,
    stamp = $4, binding = $5, undo = $6, transition = case when generation = $3 then transition end,
    preceding = case when generation = $3 then preceding end where room_id = $1 and surface_id = $2`,
  [roomId, surfaceId, published.generation, stamp, binding, undo]);
  return { kind: "applied", document: updated, binding, assignment, restored,
    pendingSurfaceId: undo?.pendingAdministrator ? surfaceId : undefined };
}
