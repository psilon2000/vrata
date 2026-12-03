import assert from "node:assert/strict";
import test from "node:test";
import type { MediaObjectInstance } from "@vrata/shared-types";
import { DocumentSurfaceGuardRejection, type DocumentSurfaceGuard, type DocumentSurfaceWrite } from "./document-surface-guard.js";
import { createDocumentSurfaceTransaction, documentSurfaceType } from "./document-surface-transaction.js";
import type { RuntimeDocumentRecord } from "./index.js";
import { surfaceObjectAddress } from "./meeting/meeting-surface-object.js";
import type { SurfaceCommandResult } from "./room-state-client.js";
import { accepted, deferred, kinds, makeDocument, makeObject, type DocumentKind } from "./testing/document-surface-actions-harness.js";

function fixture(kind: DocumentKind = "pdf", initial: MediaObjectInstance | null = null) {
  const document = makeDocument(kind);
  const state = { object: initial, token: "token", allowed: true, assignment: null as string | null, library: [document] };
  const calls: Array<[string, ...unknown[]]> = [];
  const bound = { ...document, linkedSurfaceId: "screen" };
  const hooks = {
    read: async (): Promise<DocumentSurfaceGuard> => {
      const object = state.object;
      const content = object?.state as { documentId?: string; checksum?: string } | undefined;
      return { version: 1, surfaceId: "screen", generation: "2", stamp: "original-stamp", binding: "original-binding",
        assignment: state.assignment, linkedSurfaceId: state.library[0].linkedSurfaceId ?? null,
        object: object ? { objectId: object.objectId, type: object.type, revision: object.revision,
          documentId: content?.documentId ?? null, checksum: content?.checksum ?? null } : null };
    },
    write: async (request: DocumentSurfaceWrite) => {
      if (request.action === "bind") {
        state.assignment = "bound-assignment";
        state.library = [bound];
      } else {
        state.assignment = "new-assignment";
        state.library = [document];
      }
      return { version: 1 as const, binding: "new-binding", assignment: state.assignment, document: state.library[0], restored: null };
    },
    select: async (address: Partial<SurfaceCommandResult>): Promise<SurfaceCommandResult> => {
      state.object = { ...state.object!, revision: state.object!.revision + 1, state: { documentId: document.documentId, checksum: document.checksum } };
      return accepted(address);
    },
    stop: async (_commandId?: string): Promise<boolean> => { state.object = null; return true; }
  };
  let stopId = 0;
  const actions = createDocumentSurfaceTransaction({
    current: () => state.object, participantId: () => "participant", token: () => state.token, inputEventId: kind => `event:${kind}`,
    refreshLibrary: async () => { calls.push(["refresh"]); return state.library; },
    guard: {
      read: async (...args) => { calls.push(["read", ...args]); return hooks.read(); },
      write: async (...args) => { calls.push(["write", ...args]); return hooks.write(args[3]); }
    },
    commands: {
      async createObjectOnSurface(surfaceId, objectType, reason) {
        calls.push(["create", surfaceId, objectType, reason]);
        state.object = { ...makeObject(kind, null), state: { documentId: null, checksum: null }, objectId: "created", surfaceId,
          ownerParticipantId: "participant", revision: 3 };
        return accepted({ commandId: "create-1", objectId: "created", objectType, surfaceId, revision: 3 });
      },
      async patchObjectState(objectId, surfaceId, revision, patch, reason, commandId) {
        calls.push(["select", objectId, surfaceId, revision, patch, reason, commandId]);
        return hooks.select({ objectId, surfaceId, revision: revision + 1, commandId });
      }
    },
    async stopObject(address, reason, commandId) {
      calls.push(commandId === undefined ? ["stop", address, reason] : ["stop", address, reason, commandId]);
      return accepted({ ...address, accepted: await hooks.stop(commandId), commandId: commandId ?? `stop-${++stopId}` });
    }
  });
  const assertActive = () => { if (!state.allowed) throw new Error("context-changed"); };
  const present = (previous = initial && surfaceObjectAddress(initial)) => actions.present({
    document, surfaceId: "screen", previous, assertActive, stopped: () => calls.push(["previous-stopped"])
  });
  return { document, bound, state, hooks, calls, actions, present, assertActive, names: () => calls.map(([name]) => name),
    writes: () => calls.filter(([name]) => name === "write").map(call => call[4] as DocumentSurfaceWrite) };
}

function previous(kind: DocumentKind = "pdf", id = "previous"): MediaObjectInstance {
  return { ...makeObject(kind, id), surfaceId: "screen" };
}

for (const kind of kinds) test(`${kind}: GET fences creation, bind and addressed select with the original data`, async () => {
  const h = fixture(kind);
  await h.present();
  assert.deepEqual(h.names(), ["read", "create", "write", "select", "refresh"]);
  assert.deepEqual(h.calls[1], ["create", "screen", documentSurfaceType(h.document), "document-create"]);
  assert.deepEqual(h.writes(), [{
    action: "bind", generation: "2", stamp: "original-stamp", binding: "original-binding", assignment: null,
    objectId: "created", revision: 3, createCommandId: "create-1", stopCommandId: undefined
  }]);
  const select = h.calls[3];
  assert.deepEqual(select.slice(1, 4), ["created", "screen", 3]);
  assert.equal(select[6], "vrata-bind:bound-assignment");
  const patch = select[4] as Record<string, unknown>;
  const common = { documentId: "selected", filename: h.document.filename, checksum: h.document.checksum };
  const media = { ...common, contentType: h.document.contentType, widthPx: 640, heightPx: 480 };
  assert.deepEqual(patch, kind === "pdf"
    ? { ...common, type: "select-document", pageCount: 7, inputEventId: "event:select-document" }
    : kind === "image" ? { ...media, type: "select-image", inputEventId: "event:select-image" }
      : { ...media, type: "select-video", durationMs: 9000, inputEventId: "event:select-video" });
});

test("cross-type replacement passes both confirmed commands and the GET before stop", async () => {
  const old = previous("image");
  const h = fixture("pdf", old);
  h.state.assignment = "initial-assignment";
  await h.present();
  assert.deepEqual(h.names(), ["read", "stop", "previous-stopped", "create", "write", "select", "refresh"]);
  assert.deepEqual(h.calls[1], ["stop", surfaceObjectAddress(old), "meeting-replace"]);
  assert.deepEqual(h.writes(), [{
    action: "bind", generation: "2", stamp: "original-stamp", binding: "original-binding", assignment: "initial-assignment",
    objectId: "created", revision: 3, stopCommandId: "stop-1", createCommandId: "create-1"
  }]);
});

for (const existing of [false, true]) test(`ordinary explicit select rejection rolls back only its bind (existing: ${existing})`, async () => {
  const h = fixture("pdf", existing ? previous() : null);
  h.hooks.select = async address => accepted({ ...address, accepted: false, blockedReason: "missing-permission" });
  await assert.rejects(h.present(), { message: "document-rejected" });
  assert.deepEqual(h.names(), existing ? ["read", "write", "select", "write", "refresh"]
    : ["read", "create", "write", "select", "stop", "write", "refresh"]);
  assert.deepEqual(h.writes()[1], { action: "rollback", assignment: "bound-assignment",
    stopCommandId: existing ? undefined : "vrata-cleanup:new-binding" });
  const stop = h.calls.find(([name]) => name === "stop");
  if (stop) assert.deepEqual(stop[1], { objectId: "created", roomId: "room", surfaceId: "screen", type: "pdf-presentation", revision: 3, ownerParticipantId: "participant" });
  assert.equal(h.state.library[0].linkedSurfaceId, null);
});

for (const rejected of [false, true]) test(`only definitive bind rejection can stop a created empty object (${rejected})`, async () => {
  const h = fixture();
  h.hooks.write = async () => {
    if (rejected) throw new DocumentSurfaceGuardRejection(409, "surface_guard_changed");
    throw new Error("lost bind response");
  };
  await assert.rejects(h.present(), { message: rejected ? "surface-changed" : "outcome-unknown" });
  assert.deepEqual(h.names(), rejected ? ["read", "create", "write", "stop", "refresh"] : ["read", "create", "write", "read", "refresh"]);
  if (rejected) assert.equal(h.calls.find(([name]) => name === "stop")?.[3], "vrata-cleanup:original-binding");
});

for (const during of ["bind", "select"] as const) test(`refused cleanup cannot undo a newer bind on the still-empty object (${during})`, async () => {
  const h = fixture();
  if (during === "bind") {
    h.hooks.write = async () => { throw new DocumentSurfaceGuardRejection(409, "surface_guard_changed"); };
  } else {
    h.hooks.select = async address => accepted({ ...address, accepted: false, blockedReason: "revision-mismatch" });
  }
  h.hooks.stop = async commandId => {
    assert.equal(commandId, during === "bind" ? "vrata-cleanup:original-binding" : "vrata-cleanup:new-binding");
    h.state.assignment = "competing-assignment";
    return false;
  };
  await assert.rejects(h.present(), { message: "outcome-unknown" });
  assert.equal(h.state.assignment, "competing-assignment");
  assert.equal(h.state.object?.objectId, "created");
  assert.deepEqual(h.writes().map(write => write.action), ["bind"]);
});

test("unavailable guard makes both presentation and document stop fail before mutating", async () => {
  const object = previous("pdf");
  const h = fixture("pdf", object);
  h.hooks.read = async () => { throw new DocumentSurfaceGuardRejection(404, "unsupported"); };
  await assert.rejects(h.present(), { message: "guard-unavailable" });
  await assert.rejects(h.actions.stopAndUnlink(object, h.assertActive), { message: "guard-unavailable" });
  assert.deepEqual(h.names(), ["read", "read"]);
});

test("a blank document object does not permit an unguarded stop or cross-type replacement", async () => {
  const object = { ...makeObject("image", null), surfaceId: "screen" };
  const h = fixture("pdf", object);
  await assert.rejects(h.actions.stopAndUnlink(object, h.assertActive), { message: "guard-unavailable" });
  await assert.rejects(h.present(), { message: "guard-unavailable" });
  assert.deepEqual(h.names(), ["read"]);
});

test("lost successful select reads the actual show and library without writing again", async () => {
  const h = fixture();
  const select = h.hooks.select;
  h.hooks.select = async address => { await select(address); throw new Error("lost select response"); };
  await assert.rejects(h.present(), { message: "document-current" });
  assert.deepEqual(h.names(), ["read", "create", "write", "select", "read", "refresh"]);
  assert.equal(h.state.library[0], h.bound);
  assert.equal(h.state.object?.objectId, "created");
});

for (const reuse of ["same-object", "same-file", "new-binding"] as const) test(`late refusal does not undo a competing show: ${reuse}`, async () => {
  const h = fixture("pdf", reuse === "same-object" ? null : previous());
  const seen = deferred<Partial<SurfaceCommandResult>>(), release = deferred<SurfaceCommandResult>();
  h.hooks.select = async address => { seen.resolve(address); return release.promise; };
  const attempt = h.present();
  const address = await seen.promise;
  const original = h.state.object!;
  h.state.assignment = "newer-assignment";
  const displaced: RuntimeDocumentRecord = { ...makeDocument("pdf", "previous"), linkedSurfaceId: null };
  h.state.library = [{ ...h.bound }, displaced];
  const competing = reuse === "new-binding" ? original
    : { ...original, objectId: reuse === "same-file" ? "another-object" : original.objectId,
      revision: original.revision + 1, state: { documentId: "selected", checksum: h.document.checksum } };
  h.state.object = competing;
  const library = h.state.library;
  const write = h.hooks.write;
  h.hooks.write = request => request.action === "rollback" && request.assignment !== h.state.assignment
    ? Promise.reject(new DocumentSurfaceGuardRejection(409, "surface_guard_changed")) : write(request);
  release.resolve(accepted({ ...address, accepted: false, blockedReason: "revision-mismatch" }));
  await assert.rejects(attempt, { message: "outcome-unknown" });
  assert.equal(h.names().includes("stop"), false);
  assert.deepEqual(h.writes().slice(1), reuse === "new-binding" ? [{ action: "rollback", assignment: "bound-assignment", stopCommandId: undefined }] : []);
  assert.equal(h.state.object, competing);
  assert.equal(h.state.library, library);
  assert.equal(displaced.linkedSurfaceId, null);
});

test("stale session during GET and revoked rights after bind send no further mutation", async () => {
  const h = fixture();
  const read = h.hooks.read;
  h.hooks.read = async () => { const next = await read(); h.state.allowed = false; return next; };
  await assert.rejects(h.present(), { message: "context-changed" });
  assert.deepEqual(h.names(), ["read"]);
  const revoked = fixture();
  const write = revoked.hooks.write;
  revoked.hooks.write = async input => { const result = await write(input); revoked.state.allowed = false; return result; };
  await assert.rejects(revoked.present(), { message: "outcome-unknown" });
  assert.deepEqual(revoked.names(), ["read", "create", "write"]);
});

test("a bearer refresh within the same session cannot change the proof for this bind", async () => {
  const h = fixture();
  const read = h.hooks.read;
  h.hooks.read = async () => { const next = await read(); h.state.token = "refreshed"; return next; };
  await h.present();
  assert.equal(h.calls.find(([name]) => name === "write")?.[3], "token");
});

for (const lost of [false, true]) test(`unlink uses the guard before an exact confirmed stop (response lost: ${lost})`, async () => {
  const object = previous("image", "selected");
  const h = fixture("image", object);
  h.state.library = [h.bound];
  if (lost) h.hooks.stop = async () => { h.state.object = null; throw new Error("lost stop response"); };
  const attempt = h.actions.stopAndUnlink(object, h.assertActive);
  if (lost) await assert.rejects(attempt, { message: "stop-unconfirmed" });
  else await attempt;
  assert.deepEqual(h.calls[1], ["stop", surfaceObjectAddress(object), "document-stop"]);
  assert.deepEqual(h.writes(), lost ? [] : [{ action: "unlink", generation: "2", stamp: "original-stamp",
    binding: "original-binding", assignment: null, stopCommandId: "stop-1" }]);
});

for (const outcome of ["lost-before-stop", "lost-after-stop", "rights-revoked", "binding-changed"] as const) {
  test(`document Stop completion is fenced separately from screen preparation (${outcome})`, async () => {
    const object = previous("image", "selected"), h = fixture("image", object);
    h.state.library = [h.bound];
    h.state.assignment = "original-assignment";
    let mediaConnected = true;
    const assertPrepared = () => { h.assertActive(); if (!mediaConnected) throw new Error("media-disconnected"); };
    const read = h.hooks.read, write = h.hooks.write;
    h.hooks.read = async () => {
      const guard = await read();
      if (outcome === "lost-before-stop") mediaConnected = false;
      return guard;
    };
    h.hooks.stop = async () => {
      mediaConnected = false;
      h.state.object = null;
      if (outcome === "rights-revoked") h.state.allowed = false;
      if (outcome === "binding-changed") h.state.assignment = "newer-assignment";
      return true;
    };
    h.hooks.write = request => request.action === "unlink" && request.assignment !== h.state.assignment
      ? Promise.reject(new DocumentSurfaceGuardRejection(409, "surface_guard_changed")) : write(request);
    const pending = h.actions.stopAndUnlink(object, assertPrepared, () => h.calls.push(["previous-stopped"]), h.assertActive);
    if (outcome === "lost-after-stop") await pending;
    else await assert.rejects(pending, { message: outcome === "lost-before-stop" ? "media-disconnected" : "stopped-binding-unconfirmed" });
    assert.equal(h.names().includes("stop"), outcome !== "lost-before-stop");
    const writes = outcome === "lost-after-stop" || outcome === "binding-changed";
    assert.deepEqual(h.writes(), writes ? [{ action: "unlink", generation: "2", stamp: "original-stamp",
      binding: "original-binding", assignment: "original-assignment", stopCommandId: "stop-1" }] : []);
    assert.equal(h.state.library[0].linkedSurfaceId, outcome === "lost-after-stop" ? null : "screen");
  });
}
