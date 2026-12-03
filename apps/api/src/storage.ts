import { initPostgresStorageWithRetry } from "./storage-init-retry.js";
import { Pool, type PoolClient } from "pg";
import { RoomPluginStorageError } from "./plugins/contracts.js";
import { expectedReferenceCatalog, getTemplateVersion as getSeedTemplateVersion, listReferenceTemplateVersionContracts, listTemplateDefinitions, planReferenceCatalogTransition, PRODUCT_ROOM_TEMPLATE_IDS, PRODUCT_ROOM_TEMPLATE_VERSION, type ReferenceCatalogState, type TemplateCatalogPointer } from "@vrata/templates";
import { DEFAULT_PRIVATE_ROOM_MEDIA_MODES, type RoomTemplateStatus, type RoomTemplateVersionSnapshotV1 } from "@vrata/shared-types";

import type { SceneBundleCreateInput, SceneBundleRecord } from "./scene-bundle-storage.js";
import type { PrivateSceneVersion } from "./private-scene-release.js";
import {
  bindRoomTemplateMetadata,
  defaultAvatarConfig,
  defaultGuestAllowed,
  defaultPersonalState,
  defaultRoomStatus,
  defaultRoomType,
  defaultRoomVisibility,
  defaultSessionControl,
  mapRoomRow,
  parseStoredTemplateVersion,
  stableJson,
  templateVersionContentHash,
  type RoomRecordWithoutTemplateMetadata,
  type StoredTemplateVersionRow
} from "./storage-room-records.js";
import {
  documentAssignmentKey,
  isoString,
  mapRoomDocumentRow,
  mapRoomInviteRow,
  mapRoomNoteRow,
  mapRoomNoteVersionRow,
  mapWaitingRoomRequestRow
} from "./storage-row-mappers.js";
import { activateSurfaceHandler, advanceDocumentBinding, applyDocumentSurfaceGuard, lockRoomDocumentAssignments, markSurfaceChanges,
  readSurfaceHandlerGeneration, rejectLegacyBindAfterCleanup, type SurfaceGuardInput, type SurfaceGuardResult } from "./document-surface-guard-storage.js";

import type {
  AssetRecord,
  ExpectedRoomTemplateBinding,
  IntegrationOperationOutcome,
  IntegrationOperationRecord,
  IntegrationOperationStart,
  IntegrationTenantRecord,
  ManagedRoomAccessPatch,
  ManagedRoomActivity,
  ManagedRoomBlockReason,
  ManagedRoomCreateInput,
  ManagedRoomEnforcementRecord,
  ManagedRoomGrantConsumeResult,
  ManagedRoomGrantInput,
  ManagedRoomGrantIssueResult,
  ManagedRoomGrantRecord,
  RoomDocumentRecord,
  RoomInviteRecord,
  RoomNoteRecord,
  RoomNoteScope,
  RoomNoteVersionAction,
  RoomNoteVersionRecord,
  RoomPersonalState,
  RoomRecord,
  RoomSessionControlState,
  RuntimeDiagnosticRecord,
  SceneBundleUpdateInput,
  Storage,
  TemplateRecord,
  TenantRecord,
  WaitingRoomRequestRecord,
  XrTelemetryEventRecord
} from "./storage-contracts.js";

import { initializePostgresStorage } from "./storage-postgres-init.js";
import { DEFAULT_SESSION_CONTROL_JSON, DEFAULT_PERSONAL_STATE_JSON } from "./storage-postgres-schema.js";
import { assertRoomTemplatePatch, materializeStoredRoomInput } from "./room-template-policy.js";
import { roomSupportsRemoteBrowserUrlPolicy } from "./room-browser-url-policy.js";
import { transitionPostgresReferenceCatalog } from "./storage-template-catalog.js";
import { createMemoryRoomIdentities } from "./identity/memory.js";
import { createPostgresRoomIdentities, assertPostgresEffect, loadPostgresPersonalOwner, loadPostgresRoomAdministratorAssignments } from "./identity/postgres.js";
import { assertPersonalOwnerResponse } from "./identity/personal-owner-response.js";
import type { RoomIdentityCredential } from "@vrata/shared-types/identity-credential";
import { createMemoryAdmissionBudget, createPostgresAdmissionBudget } from "./identity/admission-budget.js";
import { assertCurrentEffect, assertMediaGrantPin, type MediaGrantPin, type RoomEffectGuard, type RoomEffectActor } from "./identity/effect-write-guard.js";
import type { RoomIdentityEffectStorage } from "./storage-contracts.js";
import type { LegacyAdmissionWriteInput, LegacyAdmissionWriteReceipt, LegacyRoomControlReceipt, LegacyRoomCredentialSelector,
  LegacyRoomCredentialSnapshot, LegacyRoomEffectOptions, VirtualRoomEffectOptions, VirtualRoomEffectStorage } from "./storage-contracts.js";
import { captureLegacyCredentialRelease, legacyCredentialSnapshot } from "./identity/legacy-credential-release.js";
import {
  assertLegacyWriteLeases, captureLegacyAdmissionWrite, decideLegacyWrite, effectiveLegacyLeases, LEGACY_HOST_READY, LEGACY_WRITE_CHANGED,
  legacyHostSeat, legacyPendingReceipt, legacyWritePins, rawLegacyHostSeat, unwrittenLegacyReceipt
} from "./identity/legacy-admission-mutation.js";
import {
  assertLegacyControlLease, captureLegacyRoomControl, reduceLegacyRoomControl, type LegacyRoomControlInput, type LegacyRoomControlOptions
} from "./identity/legacy-room-control.js";
import { sanitizeSessionControlState } from "./room-session-control.js";
import { createRoomEffectFacade } from "./identity/effect-facade.js";
import { createMemoryTelemetryStage, type MemoryTelemetrySink } from "./identity/memory-telemetry-stage.js";
import { assertVirtualRoomDeadline, captureVirtualRoomGuard, runVirtualRoomEffect } from "./identity/virtual-effect-facade.js";
import { roomFenceTransaction, confirmedRoomWriteRejection, RoomFenceCommitUncertain } from "./identity/fence-transaction.js";
import { IdentityBoundaryError } from "./identity/legacy-boundary.js";
import { installRoomIdentitySchema } from "./identity/postgres-schema.js";
import { createPostgresRoomAdministrators } from "./identity/room-administrators-postgres.js";
import { assertRoomAdministratorPin } from "./identity/room-administrators.js";
import { identityLifecycleChanged, IDENTITY_LIFECYCLE_REQUIRES_V2 } from "./identity/lifecycle.js";
import { identityLifecycle } from "./identity/authority.js";
import { assertV2InviteInput } from "./identity/invite-policy.js";
import { assertActorSession } from "./identity/authority.js";
import { IdentityStorageError, type RoomIdentityRecord } from "./identity/contracts.js";
import { createMemoryIdentityProtocol, createPostgresIdentityProtocol } from "./identity/protocol.js";
import { createMemoryRoomPlugins } from "./plugins/memory.js";
import { createPostgresRoomPluginAdapter, preparePostgresRoomPluginRemoval } from "./plugins/postgres.js";
import { installRoomPluginSchema } from "./plugins/postgres-schema.js";
import { assertPluginAuthor, pluginSessionGuard } from "./plugins/access-policy.js";
import { MemoryIntegrationOperations, PostgresIntegrationOperations } from "./storage-integration-operations.js";
import { MemoryManagedRooms, PostgresManagedRooms } from "./storage-managed-rooms.js";
import { createPostgresManagedRoomAdministrators } from "./storage-managed-room-administrators.js";

export { initPostgresStorageWithRetry } from "./storage-init-retry.js";

export type {
  AssetRecord,
  ExpectedRoomTemplateBinding,
  IntegrationErrorObject,
  IntegrationOperationRecord,
  IntegrationTenantRecord,
  ManagedRoomAccessPatch,
  ManagedRoomBlockReason,
  ManagedRoomEnforcementRecord,
  ManagedRoomFeatures,
  ManagedRoomGrantRecord,
  ManagedRoomGrantRole,
  ManagedRoomKind,
  ManagedRoomState,
  ManagedRoomStatus,
  RoomAvatarConfig,
  RoomDocumentMetadata,
  RoomDocumentRecord,
  RoomFeatures,
  RoomInviteRecord,
  RoomNoteRecord,
  RoomNoteScope,
  RoomNoteVersionAction,
  RoomNoteVersionRecord,
  RoomPersonalPoseState,
  RoomPersonalState,
  RoomRecord,
  RoomSessionControlState,
  RoomStatus,
  RoomType,
  RoomVisibility,
  RuntimeDiagnosticRecord,
  SceneBundleUpdateInput,
  Storage,
  TemplateRecord,
  TenantRecord,
  WaitingRoomRequestRecord,
  XrTelemetryEventRecord
} from "./storage-contracts.js";

function roomNoteId(roomId: string, scope: RoomNoteScope, ownerParticipantId?: string | null): string {
  return scope === "shared" ? `${roomId}:shared` : `${roomId}:private:${ownerParticipantId ?? ""}`;
}

function assertAdministrativeRoomSeed(minimumProtocol: unknown, input: Partial<RoomRecord>): 1 | 2 {
  if (minimumProtocol !== 1 && minimumProtocol !== 2) throw new IdentityBoundaryError(503, "identity_authority_unavailable");
  const control = input.sessionControl;
  if (minimumProtocol === 2 && (input.ownerParticipantId != null || control?.hostParticipantId != null
    || control?.presenterParticipantId != null)) throw new IdentityBoundaryError(409, "identity_upgrade_required");
  return minimumProtocol;
}

const XR_TELEMETRY_EVENT_LIMIT = 1000;
const LEGACY_CONTROL_CHANGED: LegacyRoomControlReceipt = Object.freeze({ kind: "changed" } as const);
/** Sanitized from the column as written; spare raw keys stay in the row, never in the receipt. */
const appliedLegacyControl = (stored: RoomSessionControlState): LegacyRoomControlReceipt =>
  Object.freeze({ kind: "applied" as const, state: sanitizeSessionControlState(stored) });

const seedTemplateDefinitions = listTemplateDefinitions();
const defaultTemplates: TemplateRecord[] = seedTemplateDefinitions.map((definition) => ({
  templateId: definition.id,
  label: definition.label,
  assetSlots: [...definition.assetSlots],
  currentVersion: definition.version,
  status: definition.status
}));
// A storage-format parent for the room FK and rollback readers, never a selectable reference template.
const customFormat: RoomTemplateVersionSnapshotV1 = { schemaVersion:1, templateId:"managed-personal-import", version:"1.0.0", label:"Private custom room", assetSlots:[] };
function customRoomMetadata(input: Partial<RoomRecord>, managed: ManagedRoomCreateInput) {
  if (managed.kind !== "custom" || !managed.customVersion || !managed.ownerSubject || !input.roomId || !input.name ||
      input.tenantId !== managed.customVersion.tenantId || input.sceneBundleUrl !== undefined || input.templateId !== undefined) throw new Error("invalid_custom_binding");
  return bindRoomTemplateMetadata({roomId:input.roomId,tenantId:input.tenantId,templateId:customFormat.templateId,name:input.name,
    roomType:"personal",ownerParticipantId:null,status:"active",visibility:"private",guestAllowed:false,features:{voice:true,spatialAudio:true,screenShare:false},
    assetIds:[],theme:{primaryColor:"#5fc8ff",accentColor:"#163354"},avatarConfig:defaultAvatarConfig(),sessionControl:defaultSessionControl(),personalState:{}},customFormat);
}
const defaultTemplateVersions = seedTemplateDefinitions.map((definition) => {
  const snapshot = getSeedTemplateVersion(definition.id, definition.version);
  if (!snapshot) throw new Error(`missing_seed_template_version:${definition.id}@${definition.version}`);
  return snapshot;
});
const referenceTemplateVersions = listReferenceTemplateVersionContracts();
const referenceParents = referenceTemplateVersions.filter(version => version.version === PRODUCT_ROOM_TEMPLATE_VERSION && !defaultTemplates.some(template => template.templateId === version.templateId))
  .map(version => ({ templateId: version.templateId, label: version.label, assetSlots: [...version.assetSlots], currentVersion: version.version, status: "deprecated" as const }));
const seedTemplateOrder = new Map([...PRODUCT_ROOM_TEMPLATE_IDS, ...seedTemplateDefinitions.map(definition => definition.id).filter(id => !PRODUCT_ROOM_TEMPLATE_IDS.includes(id as typeof PRODUCT_ROOM_TEMPLATE_IDS[number]))].map((id, index) => [id, index]));

function sortTemplateRecords<T extends { templateId: string }>(records: T[]): T[] {
  return records.sort((left, right) => {
    const leftIndex = seedTemplateOrder.get(left.templateId) ?? Number.MAX_SAFE_INTEGER;
    const rightIndex = seedTemplateOrder.get(right.templateId) ?? Number.MAX_SAFE_INTEGER;
    if (leftIndex !== rightIndex) return leftIndex - rightIndex;
    return left.templateId < right.templateId ? -1 : left.templateId > right.templateId ? 1 : 0;
  });
}

function normalizeStoredTemplateStatus(templateId: string, status: string | null): RoomTemplateStatus {
  if (status === null || status === "active") return "active";
  if (status === "deprecated") return "deprecated";
  throw new Error(`unsupported_template_status:${templateId}:${status}`);
}

function templateVersionKey(templateId: string, version: string): string {
  return `${templateId}::${version}`;
}

function createBuiltInRoom(roomId: string, name: string, options?: Pick<RoomRecord, "sceneBundleUrl" | "visibility">): RoomRecord {
  const versionSnapshot = defaultTemplateVersions.find((snapshot) => snapshot.templateId === "meeting-room-basic");
  if (!versionSnapshot) throw new Error("missing_seed_template_version:meeting-room-basic@0.1.0");
  return bindRoomTemplateMetadata({
    roomId,
    tenantId: "demo-tenant",
    templateId: "meeting-room-basic",
    name,
    roomType: "standard",
    ownerParticipantId: null,
    status: "active",
    disabledAt: null,
    disabledBy: null,
    visibility: options?.visibility ?? "public",
    sceneBundleUrl: options?.sceneBundleUrl,
    features: { voice: true, spatialAudio: true, screenShare: true },
    assetIds: [],
    theme: {
      primaryColor: "#5fc8ff",
      accentColor: "#163354"
    },
    guestAllowed: true,
    avatarConfig: defaultAvatarConfig(),
    sessionControl: defaultSessionControl(),
    personalState: defaultPersonalState()
  }, versionSnapshot);
}

function builtInRooms(): RoomRecord[] {
  return [
    createBuiltInRoom("demo-room", "Demo Room"),
    createBuiltInRoom("avatar-fitting-room", "Avatar Fitting Room", {
      visibility: "unlisted",
      sceneBundleUrl: "/assets/scenes/avatar-fitting-room-v1/scene.json"
    })
  ];
}

export class MemoryStorage implements Storage {
  private tenants = new Map<string, TenantRecord>([["demo-tenant", { tenantId: "demo-tenant", name: "Demo Tenant" }]]);
  private templates = new Map<string, TemplateRecord>([...defaultTemplates, ...referenceParents].map((item) => [item.templateId, structuredClone(item)]));
  private templateVersions = new Map<string, RoomTemplateVersionSnapshotV1>([...defaultTemplateVersions, ...referenceTemplateVersions].map((item) => [templateVersionKey(item.templateId, item.version), structuredClone(item)]));
  private assets = new Map<string, AssetRecord>();
  private roomDocuments = new Map<string, RoomDocumentRecord>();
  private rooms = new Map(builtInRooms().map(room => [room.roomId, room]));
  private diagnostics = new Map<string, RuntimeDiagnosticRecord[]>();
  private xrTelemetry = new Map<string, XrTelemetryEventRecord[]>();
  private sceneBundles = new Map<string, SceneBundleRecord>();
  private roomInvites = new Map<string, RoomInviteRecord>();
  private waitingRoomRequests = new Map<string, WaitingRoomRequestRecord>();
  private roomNotes = new Map<string, RoomNoteRecord>();
  private roomNoteVersions = new Map<string, RoomNoteVersionRecord[]>();
  private readonly identityAdapter: ReturnType<typeof createMemoryRoomIdentities>;
  /** Durable per-record media generation: replaced on create, dropped on delete, kept by updates. */
  private readonly mediaIncarnations = new Map<string, string>();
  private readonly remoteBrowserPolicyRevisions = new Map<string, string>();
  private readonly identityPolicy = createMemoryIdentityProtocol();
  readonly identityProtocol: Storage["identityProtocol"] = this.identityPolicy;
  readonly roomIdentities: Storage["roomIdentities"];
  readonly roomAdministrators: Storage["roomAdministrators"];
  readonly reserveIdentityAdmission: Storage["reserveIdentityAdmission"];
  private readonly pluginAdapter: ReturnType<typeof createMemoryRoomPlugins>;
  readonly roomPlugins: Storage["roomPlugins"];
  readonly roomPluginAccess: Storage["roomPluginAccess"];
  constructor(private readonly identityNow = Date.now) {
    this.reserveIdentityAdmission = createMemoryAdmissionBudget(identityNow);
    this.identityAdapter = createMemoryRoomIdentities(roomId => this.rooms.get(roomId), identityNow,
      hash => [...this.roomInvites.values()].find(invite => invite.tokenHash === hash), () => this.identityPolicy.current(),
      id => this.roomInvites.get(id), id => this.waitingRoomRequests.get(id), request => { this.waitingRoomRequests.set(request.requestId, request); },
      roomId => this.mediaIncarnation(roomId));
    this.roomIdentities = this.identityAdapter.storage;
    this.roomAdministrators = this.identityAdapter.administrators;
    this.pluginAdapter = createMemoryRoomPlugins(roomId => this.rooms.get(roomId), {
      minimum: () => this.identityPolicy.current(), now: identityNow,
      check: (actor, author) => {
        const scope = actor.actorType === "room-session" ? actor.proof : actor.scope;
        const room = this.rooms.get(scope.roomId);
        if (!room || room.tenantId !== scope.tenantId) throw new IdentityStorageError("room_not_found");
        if (actor.actorType === "room-session") {
          const current = this.identityAdapter.assertCurrentEffect(pluginSessionGuard(actor, author));
          if (author) assertPluginAuthor(current, room.roomType);
        } else {
          if (!author) throw new IdentityStorageError("identity_forbidden");
          // Reuse the adapter's synchronous admin lifecycle admission, without creating an invite.
          // It observes the canonical authority lifecycle, including end transitions during await.
          this.identityAdapter.authorizeInvite(scope.roomId, { actorType: "admin-token", actorId: "plugin-administrator", role: "admin" }, () => null!);
        }
      }
    });
    this.roomPlugins = this.pluginAdapter.storage;
    this.roomPluginAccess = this.pluginAdapter.access;
  }

  async hasRoomIdentityAuthority(roomId: string): Promise<boolean> { return this.identityAdapter.hasRoomBindings(roomId); }
  async releasePersonalRoomOwnerResponse(proof: RoomIdentityCredential, send: (room: RoomRecord, identity: RoomIdentityRecord) => undefined): Promise<void> {
    const identity = this.identityAdapter.assertPersonalOwnerResponse(proof);
    send({ ...structuredClone(this.rooms.get(proof.roomId)!), ownerParticipantId: identity.participantId }, identity);
  }
  async releaseLegacyRoomCredential(selector: LegacyRoomCredentialSelector, options: Pick<LegacyRoomEffectOptions, "lockTimeoutMs" | "idleTimeoutMs">,
    send: (fresh: LegacyRoomCredentialSnapshot) => undefined): Promise<void> {
    const guard = captureLegacyCredentialRelease(selector, options, send);
    // One synchronous turn: every check and map read precedes the only release.
    const room = this.rooms.get(guard.roomId);
    if (!room || room.tenantId !== guard.tenantId) throw new IdentityStorageError("room_not_found");
    const floor = this.identityPolicy.current();
    if (!Number.isSafeInteger(floor) || floor < 1) throw new IdentityBoundaryError(503, "identity_authority_unavailable");
    if (floor !== 1 || this.identityAdapter.hasRoomBindings(guard.roomId)) throw new IdentityBoundaryError(409, "identity_upgrade_required");
    const invite = guard.inviteTokenHash === null ? undefined : [...this.roomInvites.values()]
      .find(item => item.roomId === guard.roomId && item.tokenHash === guard.inviteTokenHash);
    const waiting = invite && [...this.waitingRoomRequests.values()]
      .find(item => item.roomId === guard.roomId && item.inviteId === invite.inviteId && item.participantId === guard.participantId);
    send(legacyCredentialSnapshot(structuredClone(room), invite ? structuredClone(invite) : null, waiting ? structuredClone(waiting) : null));
  }
  async writeLegacyAdmission(input: LegacyAdmissionWriteInput, options: Pick<LegacyRoomEffectOptions, "lockTimeoutMs" | "idleTimeoutMs">):
    Promise<LegacyAdmissionWriteReceipt> {
    const guard = captureLegacyAdmissionWrite(input, options);
    // One synchronous turn: checks, the decision, the single staged mutation and the last lease check precede the receipt.
    const room = this.rooms.get(guard.roomId);
    if (!room || room.tenantId !== guard.tenantId) throw new IdentityStorageError("room_not_found");
    const floor = this.identityPolicy.current();
    if (!Number.isSafeInteger(floor) || floor < 1) throw new IdentityBoundaryError(503, "identity_authority_unavailable");
    if (floor !== 1 || this.identityAdapter.hasRoomBindings(guard.roomId)) throw new IdentityBoundaryError(409, "identity_upgrade_required");
    const invite = guard.inviteTokenHash === null ? undefined : [...this.roomInvites.values()]
      .find(item => item.roomId === guard.roomId && item.tokenHash === guard.inviteTokenHash);
    const waiting = invite && [...this.waitingRoomRequests.values()]
      .find(item => item.roomId === guard.roomId && item.inviteId === invite.inviteId && item.participantId === guard.participantId);
    const fresh = () => legacyCredentialSnapshot(structuredClone(room), invite ? structuredClone(invite) : null, waiting ? structuredClone(waiting) : null);
    const pins = legacyWritePins(rawLegacyHostSeat(room.sessionControl, guard.participantId), invite ?? null, waiting ?? null);
    const at = this.identityNow();
    assertLegacyWriteLeases(guard.leases, at);
    const intent = decideLegacyWrite(guard, fresh(), at, pins, false);
    const leases = effectiveLegacyLeases(guard, intent, pins);
    let publish = () => {};
    let receipt: LegacyAdmissionWriteReceipt;
    if (intent.kind === "set_host") {
      // Only the host key; every other raw control key and room field is kept.
      const next: RoomRecord = { ...room, sessionControl: { ...room.sessionControl, hostParticipantId: guard.participantId } };
      publish = () => { this.rooms.set(guard.roomId, next); };
      receipt = LEGACY_HOST_READY;
    } else if (intent.kind === "insert_pending") {
      // The natural key spans every room, as SQL unique (invite_id, participant_id) does; an alias is drift.
      const taken = [...this.waitingRoomRequests.values()].some(item => item.inviteId === intent.inviteId && item.participantId === guard.participantId);
      const request: WaitingRoomRequestRecord = { requestId: crypto.randomUUID(), roomId: guard.roomId, inviteId: intent.inviteId,
        participantId: guard.participantId, displayName: guard.displayName!, status: "pending", createdAt: new Date(at).toISOString(),
        decidedAt: null, decidedBy: null };
      if (!taken) publish = () => { this.waitingRoomRequests.set(request.requestId, request); };
      receipt = taken ? LEGACY_WRITE_CHANGED : legacyPendingReceipt(request.requestId, true);
    } else receipt = unwrittenLegacyReceipt(intent, fresh);
    assertLegacyWriteLeases(leases, this.identityNow());
    publish();
    return receipt;
  }
  async applyLegacyRoomControl(input: LegacyRoomControlInput, options: LegacyRoomControlOptions): Promise<LegacyRoomControlReceipt> {
    const guard = captureLegacyRoomControl(input, options);
    // One synchronous turn: scope, floor, the decision on the raw row, the staged merge and the last lease check precede the publish.
    const room = this.rooms.get(guard.roomId);
    if (!room || room.tenantId !== guard.tenantId) throw new IdentityStorageError("room_not_found");
    const floor = this.identityPolicy.current();
    if (!Number.isSafeInteger(floor) || floor < 1) throw new IdentityBoundaryError(503, "identity_authority_unavailable");
    if (floor !== 1 || this.identityAdapter.hasRoomBindings(guard.roomId)) throw new IdentityBoundaryError(409, "identity_upgrade_required");
    const decision = reduceLegacyRoomControl(guard, { tenantId: room.tenantId, roomId: room.roomId, status: room.status ?? null,
      disabledAt: room.disabledAt, rawControl: structuredClone(room.sessionControl) }, this.identityNow());
    let publish = () => {};
    let receipt: LegacyRoomControlReceipt = decision.kind === "apply" ? LEGACY_CONTROL_CHANGED : decision;
    // The row read is the CAS: a row swapped during the presence sample writes nothing.
    if (decision.kind === "apply" && this.rooms.get(guard.roomId) === room) {
      // Only the patch keys over the current raw control; spare keys and every other room field are kept.
      const sessionControl = structuredClone({ ...room.sessionControl, ...decision.patch });
      publish = () => {
        if (room.sessionControl?.endedAt !== sessionControl.endedAt) this.remoteBrowserPolicyRevisions.delete(guard.roomId);
        this.rooms.set(guard.roomId, { ...room, sessionControl });
      };
      receipt = appliedLegacyControl(structuredClone(sessionControl));
    }
    assertLegacyControlLease(guard, this.identityNow());
    publish();
    return receipt;
  }
  async withRoomIdentityEffect<T>(guard: RoomEffectGuard, effect: (scoped: RoomIdentityEffectStorage, current: RoomEffectActor) => Promise<T>): Promise<T> {
    let active = true;
    const media = () => assertMediaGrantPin(guard.media, { codec: this.identityPolicy.currentMediaCodec(),
      namespace: this.identityPolicy.currentMediaNamespace(), incarnation: this.mediaIncarnation(guard.roomId),
      accessEpoch: this.rooms.get(guard.roomId)?.managed?.accessEpoch });
    const current = this.identityAdapter.assertCurrentEffect(guard);
    media();
    const check = () => {
      if (!active) throw new Error("room_effect_scope_closed");
      this.identityAdapter.assertCurrentEffect(guard);
      media();
    };
    const stage = createMemoryTelemetryStage(guard.roomId);
    try {
      const result = await effect(createRoomEffectFacade(this, { roomWrite: guard.roomWrite, check, telemetry: stage.database }), current);
      stage.commit(check, this.telemetrySink);
      return result;
    } finally { active = false; }
  }
  async releaseMediaGrant(scope: { tenantId: string; roomId: string }, media: MediaGrantPin, release: () => void): Promise<void> {
    const room = this.rooms.get(scope.roomId);
    if (!room || room.tenantId !== scope.tenantId) throw new IdentityStorageError("room_not_found");
    assertMediaGrantPin(media, { codec: this.identityPolicy.currentMediaCodec(), namespace: this.identityPolicy.currentMediaNamespace(),
      incarnation: this.mediaIncarnation(scope.roomId), accessEpoch: room.managed?.accessEpoch });
    release();
  }
  async withLegacyRoomEffect<T>(scope: { tenantId: string; roomId: string }, options: LegacyRoomEffectOptions,
    effect: (scoped: RoomIdentityEffectStorage) => Promise<T>): Promise<T> {
    let active = true;
    const check = () => {
      if (!active) throw new Error("room_effect_scope_closed");
      const room = this.rooms.get(scope.roomId);
      if (!room || room.tenantId !== scope.tenantId) throw new IdentityStorageError("room_not_found");
      if (this.identityPolicy.current() !== 1 || this.identityAdapter.hasRoomBindings(scope.roomId)) {
        throw new IdentityBoundaryError(409, "identity_upgrade_required");
      }
    };
    check();
    const stage = createMemoryTelemetryStage(scope.roomId);
    try {
      const result = await effect(createRoomEffectFacade(this, { roomWrite: options.roomWrite, check, telemetry: stage.database }));
      stage.commit(check, this.telemetrySink);
      return result;
    } finally { active = false; }
  }
  async withLegacyVirtualRoomEffect<T>(roomId: string, options: VirtualRoomEffectOptions,
    effect: (scoped: VirtualRoomEffectStorage) => Promise<T>): Promise<T> {
    const guard = captureVirtualRoomGuard(roomId, options);
    let active = true;
    const check = () => {
      if (!active) throw new Error("room_effect_scope_closed");
      if (this.identityPolicy.current() !== 1) throw new IdentityBoundaryError(409, "identity_upgrade_required");
      if (this.rooms.has(guard.roomId)) throw new IdentityBoundaryError(409, "room_state_changed");
      if (this.identityAdapter.hasRoomBindings(guard.roomId)) throw new IdentityBoundaryError(409, "identity_upgrade_required");
      assertVirtualRoomDeadline(guard, this.identityNow());
    };
    check();
    const stage = createMemoryTelemetryStage(guard.roomId);
    try {
      const result = await runVirtualRoomEffect(stage.database, guard, check, effect);
      stage.commit(check, this.telemetrySink);
      return result;
    } finally { active = false; }
  }
  async getPersonalRoomState(tenantId: string, roomId: string): Promise<RoomPersonalState | null> {
    const room = this.rooms.get(roomId);
    return room?.tenantId === tenantId && room.roomType === "personal" ? structuredClone(room.personalState ?? {}) : null;
  }
  async updatePersonalRoomState(tenantId: string, roomId: string, state: RoomPersonalState): Promise<RoomPersonalState | null> {
    const room = this.rooms.get(roomId);
    if (!room || room.tenantId !== tenantId || room.roomType !== "personal") return null;
    const value = structuredClone(state);
    this.rooms.set(roomId, { ...room, personalState: value });
    return structuredClone(value);
  }
  async setRoomSceneBundleUrl(tenantId: string, roomId: string, sceneBundleUrl: string): Promise<RoomRecord | null> {
    const room = this.rooms.get(roomId);
    if (!room || room.tenantId !== tenantId) return null;
    assertRoomTemplatePatch(room, { sceneBundleUrl });
    const updated = { ...room, sceneBundleUrl, templateSnapshot: {
      ...room.templateSnapshot, roomConfig: { ...room.templateSnapshot.roomConfig, sceneBundleUrl }
    } };
    this.rooms.set(roomId, updated);
    return updated;
  }
  private integrationTenants = new Map<string, IntegrationTenantRecord>();
  private integrationOperations = new MemoryIntegrationOperations();
  private managedRooms = new MemoryManagedRooms(this.rooms);
  private privateVersions = new Map<string, PrivateSceneVersion>();
  async registerPrivateSceneVersion(v: PrivateSceneVersion) {
    const existing = [...this.privateVersions.values()].find(x=> x.tenantId===v.tenantId && x.bundleId===v.bundleId && x.version===v.version);
    if (existing) return existing.contentHash===v.contentHash ? structuredClone(existing) : null;
    this.privateVersions.set(v.bundleVersionId,structuredClone(v)); return structuredClone(v);
  }
  async getPrivateSceneVersion(tenantId:string,id:string) {
    const v=this.privateVersions.get(id); return v?.tenantId===tenantId ? structuredClone(v) : null;
  }
  private privatePublications = new Map<string,string>();
  async publishPrivateScene(roomId: string, id: string, expected: string | null, op: string) {
    const room = this.rooms.get(roomId), m = room?.managed;
    if (!room || !m || m.kind !== "custom" || m.status !== "active") return false;
    if (m.publishedVersionId === id && this.privatePublications.get(roomId) === op) return true;
    const active = this.privateVersions.get(m.bundleVersionId ?? ""), version = this.privateVersions.get(id);
    if (!active || !version || version.tenantId !== room.tenantId || active.bundleId !== version.bundleId ||
      (m.publishedVersionId ?? null) !== expected || (expected === null ? m.bundleVersionId !== id : m.bundleVersionId !== expected) ||
      [...this.rooms.values()].some(other => other.roomId !== roomId && other.managed?.bundleVersionId === id)) return false;
    this.privatePublications.set(roomId, op);
    m.bundleVersionId = id;
    m.bundleContentHash = version.contentHash;
    m.publishedVersionId = id;
    return true;
  }

  private sceneBundleKey(bundleId: string, version: string): string {
    return `${bundleId}::${version}`;
  }

  private requireTemplateVersion(templateId: string, version?: string): RoomTemplateVersionSnapshotV1 {
    const template = this.templates.get(templateId);
    const resolvedVersion = version ?? template?.currentVersion;
    const snapshot = resolvedVersion ? this.templateVersions.get(templateVersionKey(templateId, resolvedVersion)) : undefined;
    if (!snapshot) throw new Error(`template_version_not_found:${templateId}`);
    return structuredClone(snapshot);
  }

  private requireActiveTemplateVersion(templateId: string): RoomTemplateVersionSnapshotV1 {
    const template = this.templates.get(templateId);
    if (template?.status === "deprecated") throw new Error(`template_deprecated:${templateId}`);
    return this.requireTemplateVersion(templateId);
  }

  async listTenants(): Promise<TenantRecord[]> { return Array.from(this.tenants.values()); }
  async createTenant(input: Partial<TenantRecord>): Promise<TenantRecord> {
    const tenant = { tenantId: input.tenantId ?? crypto.randomUUID(), name: input.name ?? "New Tenant" };
    this.tenants.set(tenant.tenantId, tenant);
    return tenant;
  }
  async updateTenant(tenantId: string, input: Partial<TenantRecord>): Promise<TenantRecord | null> {
    const existing = this.tenants.get(tenantId);
    if (!existing) return null;
    const updated = { ...existing, ...input, tenantId };
    this.tenants.set(tenantId, updated);
    return updated;
  }
  async deleteTenant(tenantId: string): Promise<boolean> {
    for (const room of this.rooms.values()) {
      if (room.tenantId === tenantId) return false;
    }
    for (const asset of this.assets.values()) {
      if (asset.tenantId === tenantId) return false;
    }
    return this.tenants.delete(tenantId);
  }
  async listTemplates(): Promise<TemplateRecord[]> {
    return sortTemplateRecords(Array.from(this.templates.values(), (template) => {
      const snapshot = this.requireTemplateVersion(template.templateId, template.currentVersion);
      return {
        ...structuredClone(template),
        label: snapshot.label,
        assetSlots: [...snapshot.assetSlots]
      };
    }).filter((template) => template.status === "active"));
  }
  async getTemplateVersion(templateId: string, version?: string): Promise<RoomTemplateVersionSnapshotV1 | null> {
    const resolvedVersion = version ?? this.templates.get(templateId)?.currentVersion;
    if (!resolvedVersion) return null;
    const snapshot = this.templateVersions.get(templateVersionKey(templateId, resolvedVersion));
    return snapshot ? structuredClone(snapshot) : null;
  }
  async transitionReferenceTemplateCatalog(target: ReferenceCatalogState): Promise<TemplateCatalogPointer[]> {
    const catalog = [...this.templates.values()].map(({ templateId, currentVersion, status }) => ({ templateId, currentVersion, status }));
    const changes = planReferenceCatalogTransition(catalog, target);
    for (const pointer of expectedReferenceCatalog(target)) {
      const expected = pointer.currentVersion === "0.1.0" ? getSeedTemplateVersion(pointer.templateId, pointer.currentVersion)
        : referenceTemplateVersions.find(version => version.templateId === pointer.templateId && version.version === pointer.currentVersion);
      if (!expected || stableJson(this.requireTemplateVersion(pointer.templateId, pointer.currentVersion)) !== stableJson(expected)) throw new Error("template_catalog_definition_mismatch");
    }
    for (const pointer of changes) this.templates.set(pointer.templateId, { ...this.templates.get(pointer.templateId)!, ...pointer });
    return [...this.templates.values()].map(({ templateId, currentVersion, status }) => ({ templateId, currentVersion, status }));
  }
  async listAssets(): Promise<AssetRecord[]> { return Array.from(this.assets.values()); }
  async listRooms(): Promise<RoomRecord[]> { return Array.from(this.rooms.values(), (room) => structuredClone(room)); }
  async getRoom(roomId: string): Promise<RoomRecord | null> {
    const room = this.rooms.get(roomId);
    return room ? structuredClone(room) : null;
  }
  async getRoomForRemoteBrowser(roomId: string): Promise<{ room: RoomRecord; policyRevision: string } | null> {
    const room = this.rooms.get(roomId);
    if (!room) return null;
    const policyRevision = this.remoteBrowserPolicyRevisions.get(roomId) ?? crypto.randomUUID();
    this.remoteBrowserPolicyRevisions.set(roomId, policyRevision);
    return { room: structuredClone(room), policyRevision };
  }
  private createRoomSync(input: Partial<RoomRecord>, options?: { allowUnownedPersonal?: boolean }): RoomRecord {
    const templateId = input.templateId ?? (input.roomType === "personal" ? "personal-workspace-basic" : "meeting-room-basic");
    const versionSnapshot = this.requireActiveTemplateVersion(templateId);
    input = materializeStoredRoomInput(versionSnapshot, input, options);
    const roomType = defaultRoomType(input.roomType);
    const roomWithoutTemplateMetadata: RoomRecordWithoutTemplateMetadata = {
      roomId: input.roomId ?? crypto.randomUUID(),
      tenantId: input.tenantId ?? "demo-tenant",
      templateId: input.templateId ?? (roomType === "personal" ? "personal-workspace-basic" : "meeting-room-basic"),
      name: input.name ?? "New Room",
      roomType,
      ownerParticipantId: input.ownerParticipantId ?? null,
      status: defaultRoomStatus(input.status),
      disabledAt: input.disabledAt ?? null,
      disabledBy: input.disabledBy ?? null,
      visibility: defaultRoomVisibility(input.visibility, roomType),
      sceneBundleUrl: input.sceneBundleUrl,
      features: {
        voice: input.features?.voice ?? true,
        spatialAudio: input.features?.spatialAudio ?? true,
        screenShare: input.features?.screenShare ?? true
      },
      assetIds: input.assetIds ?? [],
      theme: input.theme ?? {
        primaryColor: "#5fc8ff",
        accentColor: "#163354"
      },
      guestAllowed: defaultGuestAllowed(input.guestAllowed, roomType),
      avatarConfig: defaultAvatarConfig(input.avatarConfig),
      sessionControl: defaultSessionControl(input.sessionControl),
      personalState: defaultPersonalState(input.personalState)
    };
    const room = bindRoomTemplateMetadata(roomWithoutTemplateMetadata, versionSnapshot);
    if (this.identityAdapter.hasRoomBindings(room.roomId) || (this.identityPolicy.current() >= 2 && this.rooms.has(room.roomId))) throw new Error(IDENTITY_LIFECYCLE_REQUIRES_V2);
    this.rooms.set(room.roomId, structuredClone(room));
    this.mediaIncarnations.set(room.roomId, crypto.randomUUID().replaceAll("-", ""));
    return structuredClone(room);
  }
  private mediaIncarnation(roomId: string): string | undefined {
    if (!this.rooms.has(roomId)) return undefined;
    // Seeded records predate any create call; they get their generation on first use.
    let incarnation = this.mediaIncarnations.get(roomId);
    if (!incarnation) { incarnation = crypto.randomUUID().replaceAll("-", ""); this.mediaIncarnations.set(roomId, incarnation); }
    return incarnation;
  }
  async createRoom(input: Partial<RoomRecord>): Promise<RoomRecord> { return this.createRoomSync(input); }
  async createAdministrativeRoom(input: Partial<RoomRecord>): Promise<RoomRecord> {
    input = structuredClone(input);
    const floor = assertAdministrativeRoomSeed(this.identityPolicy.current(), input);
    if (input.roomId != null && this.rooms.has(input.roomId)) throw new Error("room_slug_conflict");
    return this.createRoomSync(input, { allowUnownedPersonal: floor >= 2 });
  }
  async createLegacyPersonalRoom(input: Parameters<Storage["createLegacyPersonalRoom"]>[0]) {
    if (this.identityPolicy.current() !== 1) throw new IdentityBoundaryError(409, "identity_upgrade_required");
    const existing = [...this.rooms.values()].find(room => room.tenantId === input.tenantId
      && room.roomType === "personal" && room.ownerParticipantId === input.ownerParticipantId);
    if (existing) {
      if (this.identityAdapter.hasRoomBindings(existing.roomId)) throw new IdentityBoundaryError(409, "identity_upgrade_required");
      return { room: structuredClone(existing), created: false };
    }
    if (this.rooms.has(input.roomId)) throw new Error("room_slug_conflict");
    return { room: this.createRoomSync({ ...input, roomType: "personal" }), created: true };
  }
  async createPersonalOwnedRoom(input: Parameters<Storage["createPersonalOwnedRoom"]>[0]) {
    if (this.identityPolicy.current() < 2 || typeof input.displayName !== "string" || input.displayName.length > 80) throw new Error("identity_upgrade_required");
    const participantId = crypto.randomUUID();
    const room = this.createRoomSync({ ...input, roomId: crypto.randomUUID(), roomType: "personal",
      ownerParticipantId: participantId, visibility: "private", guestAllowed: false, sessionControl: { hostParticipantId: participantId } });
    try { return { room, identity: this.identityAdapter.bootstrapOwner(room, participantId, input.displayName) }; }
    catch (error) { this.rooms.delete(room.roomId); this.mediaIncarnations.delete(room.roomId); throw error; }
  }
  async updateRoom(roomId: string, input: Partial<RoomRecord>, expectedTemplateBinding?: ExpectedRoomTemplateBinding): Promise<RoomRecord | null> {
    const existing = this.rooms.get(roomId);
    if (!existing) {
      return null;
    }
    assertRoomTemplatePatch(existing, input);
    if (
      expectedTemplateBinding
      && (existing.templateId !== expectedTemplateBinding.templateId || existing.templateVersion !== expectedTemplateBinding.templateVersion)
    ) {
      throw new Error("room_template_binding_changed");
    }
    if (input.templateId !== undefined && input.templateId !== existing.templateId) {
      throw new Error("room_template_binding_changed");
    }
    const { templateId: _inputTemplateId, templateVersion: _inputTemplateVersion, templateSnapshot: _inputTemplateSnapshot, managed: _inputManaged,
      remoteBrowserUrlPolicy, ...safeInput } = input;
    const { templateVersion: _existingTemplateVersion, templateSnapshot: _existingTemplateSnapshot, ...existingWithoutTemplateMetadata } = existing;
    const updatedWithoutTemplateMetadata: RoomRecordWithoutTemplateMetadata = {
      ...existingWithoutTemplateMetadata,
      ...safeInput,
      roomType: defaultRoomType(input.roomType ?? existing.roomType),
      ownerParticipantId: input.ownerParticipantId !== undefined ? input.ownerParticipantId : existing.ownerParticipantId ?? null,
      status: defaultRoomStatus(input.status ?? existing.status),
      disabledAt: input.disabledAt !== undefined ? input.disabledAt : existing.disabledAt ?? null,
      disabledBy: input.disabledBy !== undefined ? input.disabledBy : existing.disabledBy ?? null,
      features: {
        ...existing.features,
        ...input.features
      },
      theme: {
        primaryColor: input.theme?.primaryColor ?? existing.theme?.primaryColor ?? "#5fc8ff",
        accentColor: input.theme?.accentColor ?? existing.theme?.accentColor ?? "#163354"
      },
      assetIds: input.assetIds ?? existing.assetIds,
      visibility: defaultRoomVisibility(input.visibility ?? existing.visibility, input.roomType ?? existing.roomType),
      guestAllowed: defaultGuestAllowed(input.guestAllowed ?? existing.guestAllowed, input.roomType ?? existing.roomType),
      avatarConfig: defaultAvatarConfig({
        ...existing.avatarConfig,
        ...input.avatarConfig
      }),
      sessionControl: defaultSessionControl(input.sessionControl ?? existing.sessionControl),
      personalState: defaultPersonalState(input.personalState ?? existing.personalState)
    };
    if (remoteBrowserUrlPolicy !== undefined
      && (existing.managed || !roomSupportsRemoteBrowserUrlPolicy(existing, updatedWithoutTemplateMetadata.visibility))) {
      throw new Error("room_remote_browser_url_policy_not_supported");
    }
    if (updatedWithoutTemplateMetadata.visibility !== "private" || remoteBrowserUrlPolicy === "allowlist") {
      delete updatedWithoutTemplateMetadata.remoteBrowserUrlPolicy;
    } else if (remoteBrowserUrlPolicy === "public-https") {
      updatedWithoutTemplateMetadata.remoteBrowserUrlPolicy = remoteBrowserUrlPolicy;
    }
    const updated = bindRoomTemplateMetadata(
      updatedWithoutTemplateMetadata,
      this.requireTemplateVersion(existing.templateId, existing.templateVersion)
    );
    if ((this.identityPolicy.current() >= 2 || this.identityAdapter.hasRoomBindings(roomId)) && identityLifecycleChanged(existing, updated)) {
      throw new Error(IDENTITY_LIFECYCLE_REQUIRES_V2);
    }
    if (existing.remoteBrowserUrlPolicy !== updated.remoteBrowserUrlPolicy || existing.visibility !== updated.visibility
      || existing.status !== updated.status || existing.disabledAt !== updated.disabledAt
      || existing.sessionControl?.endedAt !== updated.sessionControl?.endedAt) {
      this.remoteBrowserPolicyRevisions.delete(roomId);
    }
    this.rooms.set(roomId, structuredClone(updated));
    return structuredClone(updated);
  }
  async deleteRoom(roomId: string, pluginDeletion?: { tenantId: string; deletionId: string; cleanedDocumentKeys?: readonly string[] }, documentStorageKeys?: string[]): Promise<boolean> {
    const room = this.rooms.get(roomId);
    if (room && pluginDeletion && room.tenantId !== pluginDeletion.tenantId) return false;
    if (pluginDeletion?.cleanedDocumentKeys && [...this.roomDocuments.values()].some(document =>
      document.roomId === roomId && !pluginDeletion.cleanedDocumentKeys!.includes(document.storageKey))) {
      throw new RoomPluginStorageError("room_plugin_cleanup_pending");
    }
    if (room) this.pluginAdapter.assertRoomDeletable({ tenantId: room.tenantId, roomId }, pluginDeletion?.deletionId);
    if (room) documentStorageKeys?.push(...[...this.roomDocuments.values()].filter(document => document.roomId === roomId).map(document => document.storageKey));
    this.identityAdapter.deleteRoom(roomId);
    this.mediaIncarnations.delete(roomId);
    this.remoteBrowserPolicyRevisions.delete(roomId);
    // The room's notes, their versions and its documents go with it, as the Postgres foreign keys cascade:
    // a recreated room with the same ID starts empty.
    for (const note of [...this.roomNotes.values()].filter(note => note.roomId === roomId)) {
      this.roomNotes.delete(note.noteId); this.roomNoteVersions.delete(note.noteId);
    }
    for (const document of [...this.roomDocuments.values()].filter(document => document.roomId === roomId)) this.roomDocuments.delete(document.documentId);
    return this.rooms.delete(roomId);
  }
  async prepareRoomDocumentCleanup(roomId: string, tenantId: string, deletionId: string): Promise<RoomDocumentRecord[]> {
    this.pluginAdapter.assertDeletionIntent({ tenantId, roomId }, deletionId);
    const documents = [...this.roomDocuments.values()].filter(document => document.roomId === roomId);
    for (const document of documents) { if (!document.deletedAt) document.deletedAt = new Date().toISOString(); document.linkedSurfaceId = null; }
    return structuredClone(documents);
  }
  private createRoomInviteSync(input: Parameters<Storage["createRoomInvite"]>[0]): RoomInviteRecord {
    if (input.protocolVersion === 2 && this.identityPolicy.current() < 2) throw new Error("identity_upgrade_required");
    const invite: RoomInviteRecord = {
      inviteId: input.inviteId ?? crypto.randomUUID(),
      roomId: input.roomId,
      tokenHash: input.tokenHash,
      role: input.role,
      protocolVersion: input.protocolVersion ?? 1,
      waitingRoomEnabled: input.waitingRoomEnabled,
      createdAt: input.createdAt ?? new Date().toISOString(),
      expiresAt: input.expiresAt,
      revokedAt: null,
      createdBy: input.createdBy ?? null,
      revokedBy: null
    };
    this.roomInvites.set(invite.inviteId, invite);
    return structuredClone(invite);
  }
  async createRoomInvite(input: Parameters<Storage["createRoomInvite"]>[0]): Promise<RoomInviteRecord> {
    if (input.protocolVersion === 2) throw new IdentityStorageError("identity_forbidden");
    return this.createRoomInviteSync(input);
  }
  async createRoomInviteV2(input: Parameters<Storage["createRoomInviteV2"]>[0]): Promise<RoomInviteRecord> {
    assertV2InviteInput(input, this.identityNow);
    const { actor, ...invite } = input;
    return this.identityAdapter.authorizeInvite(input.roomId, actor,
      at => {
        assertV2InviteInput(input, () => at);
        return this.createRoomInviteSync({ ...invite, createdAt: new Date(at).toISOString(),
          createdBy: actor.actorType === "admin-token" ? actor.actorId : actor.proof.participantId, protocolVersion: 2 });
      });
  }
  async listRoomInvites(roomId: string): Promise<RoomInviteRecord[]> {
    return Array.from(this.roomInvites.values()).filter((invite) => invite.roomId === roomId).map(invite => structuredClone(invite));
  }
  async getRoomInvite(inviteId: string): Promise<RoomInviteRecord | null> {
    const invite = this.roomInvites.get(inviteId);
    return invite ? structuredClone(invite) : null;
  }
  async getRoomInviteByTokenHash(tokenHash: string): Promise<RoomInviteRecord | null> {
    const invite = Array.from(this.roomInvites.values()).find((item) => item.tokenHash === tokenHash);
    return invite ? structuredClone(invite) : null;
  }
  async revokeRoomInvite(roomId: string, inviteId: string, revokedAt: string, revokedBy?: string | null): Promise<RoomInviteRecord | null> {
    const invite = this.roomInvites.get(inviteId);
    if (!invite || invite.roomId !== roomId) return null;
    if (invite.revokedAt) return structuredClone(invite);
    const updated = { ...invite, revokedAt, revokedBy: revokedBy ?? null };
    this.roomInvites.set(inviteId, updated);
    return structuredClone(updated);
  }
  async createWaitingRoomRequest(input: Omit<WaitingRoomRequestRecord, "requestId" | "createdAt" | "status" | "decidedAt" | "decidedBy"> & { requestId?: string; createdAt?: string; status?: WaitingRoomRequestRecord["status"] }): Promise<WaitingRoomRequestRecord> {
    const request: WaitingRoomRequestRecord = {
      requestId: input.requestId ?? crypto.randomUUID(),
      roomId: input.roomId,
      inviteId: input.inviteId,
      participantId: input.participantId,
      displayName: input.displayName,
      status: input.status ?? "pending",
      createdAt: input.createdAt ?? new Date().toISOString(),
      decidedAt: null,
      decidedBy: null
    };
    this.waitingRoomRequests.set(request.requestId, request);
    return structuredClone(request);
  }
  async listWaitingRoomRequests(roomId: string): Promise<WaitingRoomRequestRecord[]> {
    return Array.from(this.waitingRoomRequests.values()).filter((request) => request.roomId === roomId).map(request => structuredClone(request));
  }
  async getWaitingRoomRequest(requestId: string): Promise<WaitingRoomRequestRecord | null> {
    const request = this.waitingRoomRequests.get(requestId);
    return request ? structuredClone(request) : null;
  }
  async getWaitingRoomRequestForInviteParticipant(inviteId: string, participantId: string): Promise<WaitingRoomRequestRecord | null> {
    const request = Array.from(this.waitingRoomRequests.values()).find((item) => item.inviteId === inviteId && item.participantId === participantId);
    return request ? structuredClone(request) : null;
  }
  async updateWaitingRoomRequest(roomId: string, requestId: string, input: Partial<Pick<WaitingRoomRequestRecord, "status" | "decidedAt" | "decidedBy">>): Promise<WaitingRoomRequestRecord | null> {
    const existing = this.waitingRoomRequests.get(requestId);
    if (!existing || existing.roomId !== roomId) return null;
    if (this.identityPolicy.current() >= 2 && existing.status !== "pending") {
      if (input.status === existing.status) return structuredClone(existing);
      throw new Error("waiting_decision_finalized");
    }
    const updated = { ...existing, ...input };
    this.waitingRoomRequests.set(requestId, updated);
    return structuredClone(updated);
  }
  async getRoomNote(roomId: string, scope: RoomNoteScope, ownerParticipantId?: string | null): Promise<RoomNoteRecord | null> {
    const note = this.roomNotes.get(roomNoteId(roomId, scope, ownerParticipantId));
    return note ? structuredClone(note) : null;
  }
  async upsertRoomNote(input: Pick<RoomNoteRecord, "roomId" | "scope" | "content"> & { ownerParticipantId?: string | null; updatedBy?: string | null }): Promise<RoomNoteRecord> {
    const note: RoomNoteRecord = {
      noteId: roomNoteId(input.roomId, input.scope, input.ownerParticipantId),
      roomId: input.roomId,
      scope: input.scope,
      ownerParticipantId: input.scope === "private" ? input.ownerParticipantId ?? null : null,
      content: input.content,
      updatedAt: new Date().toISOString(),
      updatedBy: input.updatedBy ?? null,
      deletedAt: null,
      deletedBy: null
    };
    this.roomNotes.set(note.noteId, note);
    this.appendRoomNoteVersion(note, "save", input.updatedBy ?? null);
    return structuredClone(note);
  }
  async deleteRoomNote(roomId: string, scope: RoomNoteScope, ownerParticipantId?: string | null, deletedBy?: string | null): Promise<RoomNoteRecord | null> {
    const existing = this.roomNotes.get(roomNoteId(roomId, scope, ownerParticipantId));
    if (!existing || existing.deletedAt) return null;
    const deleted: RoomNoteRecord = {
      ...existing,
      updatedAt: new Date().toISOString(),
      updatedBy: deletedBy ?? null,
      deletedAt: new Date().toISOString(),
      deletedBy: deletedBy ?? null
    };
    this.roomNotes.set(deleted.noteId, deleted);
    this.appendRoomNoteVersion(deleted, "delete", deletedBy ?? null);
    return structuredClone(deleted);
  }
  async listRoomNotes(roomId: string, includeDeleted = false): Promise<RoomNoteRecord[]> {
    return Array.from(this.roomNotes.values())
      .filter((note) => note.roomId === roomId && (includeDeleted || !note.deletedAt))
      .sort((left, right) => (right.updatedAt ?? "").localeCompare(left.updatedAt ?? ""))
      .map((note) => structuredClone(note));
  }
  async listRoomNoteVersions(roomId: string, scope: RoomNoteScope, ownerParticipantId?: string | null, limit = 20): Promise<RoomNoteVersionRecord[]> {
    const noteId = roomNoteId(roomId, scope, ownerParticipantId);
    return (this.roomNoteVersions.get(noteId) ?? [])
      .slice(0, Math.max(1, Math.min(100, Math.floor(limit))))
      .map((version) => structuredClone(version));
  }
  async restoreRoomNoteVersion(roomId: string, scope: RoomNoteScope, ownerParticipantId: string | null | undefined, versionId: string, updatedBy?: string | null): Promise<{ note: RoomNoteRecord; version: RoomNoteVersionRecord } | null> {
    const noteId = roomNoteId(roomId, scope, ownerParticipantId);
    const source = (this.roomNoteVersions.get(noteId) ?? []).find((version) => version.versionId === versionId);
    if (!source) return null;
    const note: RoomNoteRecord = {
      noteId,
      roomId,
      scope,
      ownerParticipantId: scope === "private" ? ownerParticipantId ?? null : null,
      content: source.content,
      updatedAt: new Date().toISOString(),
      updatedBy: updatedBy ?? null,
      deletedAt: null,
      deletedBy: null
    };
    this.roomNotes.set(noteId, note);
    const version = this.appendRoomNoteVersion(note, "restore", updatedBy ?? null, source.versionId);
    return { note: structuredClone(note), version: structuredClone(version) };
  }
  private appendRoomNoteVersion(note: RoomNoteRecord, action: RoomNoteVersionAction, createdBy?: string | null, restoredFromVersionId?: string | null): RoomNoteVersionRecord {
    const version: RoomNoteVersionRecord = {
      versionId: crypto.randomUUID(),
      noteId: note.noteId,
      roomId: note.roomId,
      scope: note.scope,
      ownerParticipantId: note.ownerParticipantId ?? null,
      content: note.content,
      action,
      restoredFromVersionId: restoredFromVersionId ?? null,
      createdAt: new Date().toISOString(),
      createdBy: createdBy ?? null
    };
    this.roomNoteVersions.set(note.noteId, [version, ...(this.roomNoteVersions.get(note.noteId) ?? [])]);
    return version;
  }
  async listRoomDocuments(roomId: string, includeDeleted = false): Promise<RoomDocumentRecord[]> {
    return Array.from(this.roomDocuments.values())
      .filter((document) => document.roomId === roomId && (includeDeleted || !document.deletedAt))
      .sort((left, right) => right.uploadedAt.localeCompare(left.uploadedAt))
      .map((document) => structuredClone(document));
  }
  async getRoomDocument(roomId: string, documentId: string): Promise<RoomDocumentRecord | null> {
    const document = this.roomDocuments.get(documentId);
    return document && document.roomId === roomId ? structuredClone(document) : null;
  }
  async createRoomDocument(input: Omit<RoomDocumentRecord, "uploadedAt" | "deletedAt" | "deletedBy" | "linkedSurfaceId"> & { uploadedAt?: string; linkedSurfaceId?: string | null }): Promise<RoomDocumentRecord> {
    const document: RoomDocumentRecord = {
      ...input,
      uploadedAt: input.uploadedAt ?? new Date().toISOString(),
      deletedAt: null,
      deletedBy: null,
      linkedSurfaceId: input.linkedSurfaceId ?? null,
      metadata: structuredClone(input.metadata ?? {})
    };
    this.roomDocuments.set(document.documentId, document);
    return structuredClone(document);
  }
  async markRoomDocumentDeleted(roomId: string, documentId: string, deletedAt: string, deletedBy?: string | null): Promise<RoomDocumentRecord | null> {
    const existing = this.roomDocuments.get(documentId);
    if (!existing || existing.roomId !== roomId || existing.deletedAt) return null;
    const updated = { ...existing, deletedAt, deletedBy: deletedBy ?? null, linkedSurfaceId: null };
    this.roomDocuments.set(documentId, updated);
    return structuredClone(updated);
  }
  async updateRoomDocumentSurface(roomId: string, documentId: string, linkedSurfaceId: string | null): Promise<RoomDocumentRecord | null> {
    const existing = this.roomDocuments.get(documentId);
    if (!existing || existing.roomId !== roomId || existing.deletedAt) return null;
    if (linkedSurfaceId) {
      for (const [otherDocumentId, document] of this.roomDocuments.entries()) {
        if (otherDocumentId !== documentId && document.roomId === roomId && !document.deletedAt && document.linkedSurfaceId === linkedSurfaceId) {
          this.roomDocuments.set(otherDocumentId, { ...document, linkedSurfaceId: null });
        }
      }
    }
    const updated = { ...existing, linkedSurfaceId };
    this.roomDocuments.set(documentId, updated);
    return structuredClone(updated);
  }
  async applyDocumentSurfaceGuard(_input: SurfaceGuardInput): Promise<SurfaceGuardResult> {
    return { kind: "unavailable" };
  }
  async markSurfaceChanges(): Promise<"virtual"> { return "virtual"; }
  async createAsset(input: Partial<AssetRecord>): Promise<AssetRecord> {
    const asset = {
      assetId: input.assetId ?? crypto.randomUUID(),
      tenantId: input.tenantId ?? "demo-tenant",
      kind: input.kind ?? "logo",
      url: input.url ?? "/assets/demo/placeholder.glb",
      validationStatus: input.validationStatus ?? "validated",
      processedUrl: input.processedUrl ?? input.url ?? "/assets/demo/placeholder.glb"
    };
    this.assets.set(asset.assetId, asset);
    return asset;
  }
  async updateAsset(assetId: string, input: Partial<AssetRecord>): Promise<AssetRecord | null> {
    const existing = this.assets.get(assetId);
    if (!existing) return null;
    const updated = {
      ...existing,
      ...input,
      assetId,
      validationStatus: input.validationStatus ?? existing.validationStatus ?? "validated",
      processedUrl: input.processedUrl ?? existing.processedUrl ?? input.url ?? existing.url
    };
    this.assets.set(assetId, updated);
    return updated;
  }
  async deleteAsset(assetId: string): Promise<boolean> {
    for (const room of this.rooms.values()) {
      if (room.assetIds.includes(assetId)) return false;
    }
    return this.assets.delete(assetId);
  }
  private readonly telemetrySink: MemoryTelemetrySink = {
    appendDiagnostic: (roomId, payload) => {
      const entries = this.diagnostics.get(roomId) ?? [];
      entries.push(payload);
      while (entries.length > 200) entries.shift();
      this.diagnostics.set(roomId, entries);
    },
    appendXrTelemetry: (roomId, entry) => {
      const entries = this.xrTelemetry.get(roomId) ?? [];
      entries.push(entry);
      while (entries.length > XR_TELEMETRY_EVENT_LIMIT) entries.shift();
      this.xrTelemetry.set(roomId, entries);
    }
  };
  async addDiagnostic(roomId: string, payload: RuntimeDiagnosticRecord): Promise<void> {
    this.telemetrySink.appendDiagnostic(roomId, payload);
  }
  async getDiagnostics(roomId: string): Promise<RuntimeDiagnosticRecord[]> { return this.diagnostics.get(roomId) ?? []; }
  async addXrTelemetry(roomId: string, participantId: string, payload: Record<string, unknown>): Promise<void> {
    this.telemetrySink.appendXrTelemetry(roomId, {
      participantId,
      payload: structuredClone(payload),
      createdAt: new Date().toISOString()
    });
  }
  async getXrTelemetry(roomId: string): Promise<XrTelemetryEventRecord[]> {
    return (this.xrTelemetry.get(roomId) ?? []).map((entry) => structuredClone(entry));
  }
  async listSceneBundles(): Promise<SceneBundleRecord[]> {
    const latest = new Map<string, SceneBundleRecord>();
    for (const item of this.sceneBundles.values()) {
      const existing = latest.get(item.bundleId);
      if (!existing || item.isCurrent || item.createdAt > existing.createdAt) {
        latest.set(item.bundleId, item);
      }
    }
    return Array.from(latest.values());
  }
  async getSceneBundle(bundleId: string): Promise<SceneBundleRecord | null> {
    return (await this.listSceneBundleVersions(bundleId)).find((item) => item.isCurrent) ?? null;
  }
  async createSceneBundle(input: SceneBundleCreateInput & { publicUrl: string; provider: SceneBundleRecord["provider"] }): Promise<SceneBundleRecord> {
    const bundleId = input.bundleId ?? crypto.randomUUID();
    const version = input.version ?? "v1";
    if (this.sceneBundles.has(this.sceneBundleKey(bundleId, version))) {
      throw new Error("scene_bundle_version_conflict");
    }
    const record: SceneBundleRecord = {
      bundleId,
      storageKey: input.storageKey,
      publicUrl: input.publicUrl,
      checksum: input.checksum,
      sizeBytes: input.sizeBytes,
      schemaVersion: input.schemaVersion,
      entryScene: input.entryScene,
      previewUrl: input.previewUrl,
      createdBy: input.createdBy,
      contentType: input.contentType ?? "application/json",
      provider: input.provider,
      version,
      status: "active",
      isCurrent: true,
      createdAt: new Date().toISOString()
    };
    for (const item of this.sceneBundles.values()) {
      if (item.bundleId === record.bundleId) item.isCurrent = false;
    }
    this.sceneBundles.set(this.sceneBundleKey(record.bundleId, record.version), record);
    return record;
  }
  async updateSceneBundle(bundleId: string, input: SceneBundleUpdateInput): Promise<SceneBundleRecord | null> {
    const existing = (await this.listSceneBundleVersions(bundleId)).find((item) => item.version === input.version) ?? await this.getSceneBundle(bundleId);
    if (!existing) return null;
    const updated: SceneBundleRecord = {
      ...existing,
      storageKey: input.storageKey ?? existing.storageKey,
      publicUrl: input.publicUrl ?? existing.publicUrl,
      checksum: input.checksum ?? existing.checksum,
      sizeBytes: input.sizeBytes ?? existing.sizeBytes,
      schemaVersion: input.schemaVersion ?? existing.schemaVersion,
      entryScene: input.entryScene ?? existing.entryScene,
      previewUrl: input.previewUrl ?? existing.previewUrl,
      createdBy: input.createdBy ?? existing.createdBy,
      contentType: input.contentType ?? existing.contentType,
      provider: input.provider ?? existing.provider,
      version: input.version ?? existing.version,
      status: input.status ?? existing.status ?? "active",
      isCurrent: input.isCurrent ?? existing.isCurrent ?? true
    };
    if (updated.isCurrent) {
      for (const item of this.sceneBundles.values()) {
        if (item.bundleId === bundleId && item.version !== updated.version) {
          item.isCurrent = false;
        }
      }
    }
    this.sceneBundles.set(this.sceneBundleKey(bundleId, updated.version), updated);
    return updated;
  }
  async listSceneBundleVersions(bundleId: string): Promise<SceneBundleRecord[]> {
    return Array.from(this.sceneBundles.values())
      .filter((item) => item.bundleId === bundleId)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }
  async setCurrentSceneBundleVersion(bundleId: string, version: string): Promise<SceneBundleRecord | null> {
    let target: SceneBundleRecord | undefined;
    for (const item of this.sceneBundles.values()) {
      if (item.bundleId === bundleId) {
        item.isCurrent = item.version === version;
        if (item.version === version) target = item;
      }
    }
    return target ?? null;
  }
  async getIntegrationTenant(tenantId: string): Promise<IntegrationTenantRecord | null> {
    const tenant = this.integrationTenants.get(tenantId);
    return tenant ? structuredClone(tenant) : null;
  }
  async upsertIntegrationTenant(input: { tenantId: string; managedBy: string; displayName: string }): Promise<IntegrationTenantRecord | "tenant_mismatch"> {
    const existing = this.integrationTenants.get(input.tenantId);
    if (this.tenants.has(input.tenantId) && existing?.managedBy !== input.managedBy) return "tenant_mismatch";
    const timestamp = new Date().toISOString();
    if (!existing) {
      const tenant = { tenantId: input.tenantId, managedBy: input.managedBy, displayName: input.displayName, revision: 0, createdAt: timestamp, updatedAt: timestamp };
      this.tenants.set(input.tenantId, { tenantId: input.tenantId, name: input.displayName });
      this.integrationTenants.set(input.tenantId, tenant);
      return structuredClone(tenant);
    }
    if (existing.displayName !== input.displayName) {
      Object.assign(existing, { displayName: input.displayName, revision: existing.revision + 1, updatedAt: timestamp });
      this.tenants.set(input.tenantId, { tenantId: input.tenantId, name: input.displayName });
    }
    return structuredClone(existing);
  }
  async createManagedRoom(input: Partial<RoomRecord>, managed: ManagedRoomCreateInput): Promise<RoomRecord> {
    if (input.roomId && this.rooms.has(input.roomId)) throw new Error("managed_room_exists");
    // A managed personal room is owned by managed.ownerSubject through grants, never by a participant id string.
    const room = managed.kind==="custom" ? customRoomMetadata(input,managed) : this.createRoomSync(input, { allowUnownedPersonal: managed.ownerSubject != null });
    if (managed.kind==="custom") {
      const v=this.privateVersions.get(managed.customVersion!.bundleVersionId);
      if (!v || v.tenantId!==input.tenantId || [...this.rooms.values()].some(r=>r.managed?.bundleVersionId===v.bundleVersionId)) throw new Error("private_version_already_bound");
      this.rooms.set(room.roomId,room);
      this.mediaIncarnations.set(room.roomId,crypto.randomUUID().replaceAll("-",""));
    }
    const timestamp = new Date().toISOString();
    const stored = this.rooms.get(room.roomId)!;
    stored.managed = {
      managedBy: managed.managedBy,
      kind: managed.kind,
      ...(managed.customVersion ? { bundleVersionId:managed.customVersion.bundleVersionId,bundleContentHash:managed.customVersion.contentHash } : {}),
      status: "active",
      accessUntil: managed.accessUntil,
      graceSeconds: managed.graceSeconds,
      revision: 0,
      ownerSubject: managed.ownerSubject ?? null,
      lastOperationId: managed.operationId,
      createdAt: timestamp,
      updatedAt: timestamp,
      accessEpoch: crypto.randomUUID(),
      closedAt: null,
      closeReason: null,
      demoPolicyId: managed.demoPolicyId ?? null,
      maxParticipants: managed.maxParticipants ?? null,
      idleTimeoutSeconds: managed.idleTimeoutSeconds ?? null,
      features: managed.features ?? null,
      ...(managed.kind === "custom" ? { mediaModes: { ...DEFAULT_PRIVATE_ROOM_MEDIA_MODES } } : {})
    };
    return structuredClone(stored);
  }
  async updateManagedRoomAccess(roomId: string, expectedRevision: number, patch: ManagedRoomAccessPatch, operationId: string): Promise<RoomRecord | "revision_mismatch" | "room_closed" | null> {
    const room = this.rooms.get(roomId);
    if (!room?.managed) return null;
    if (room.managed.status === "closed") return "room_closed";
    if (room.managed.revision !== expectedRevision) return "revision_mismatch";
    if (patch.guestAccess !== undefined && room.managed.kind !== "custom") {
      throw new Error("room_guest_access_not_supported");
    }
    if (patch.remoteBrowserUrlPolicy !== undefined && !roomSupportsRemoteBrowserUrlPolicy(room)) {
      throw new Error("room_remote_browser_url_policy_not_supported");
    }
    const previousMode = room.remoteBrowserUrlPolicy;
    const previousAccess = room.managed;
    if (patch.accessUntil !== undefined || patch.graceSeconds !== undefined || patch.status !== undefined) {
      this.managedRooms.noteManagedRoomAccessChange(room, patch.status ?? room.managed.status);
    }
    room.managed = {
      ...room.managed,
      accessUntil: patch.accessUntil ?? room.managed.accessUntil,
      graceSeconds: patch.graceSeconds ?? room.managed.graceSeconds,
      status: patch.status ?? room.managed.status,
      ...(patch.mediaModes ? { mediaModes: structuredClone(patch.mediaModes) } : {}),
      ...(patch.guestAccess !== undefined ? { guestAccess: patch.guestAccess } : {}),
      revision: room.managed.revision + 1,
      lastOperationId: operationId,
      updatedAt: new Date().toISOString()
    };
    if (patch.guestAccess !== undefined && patch.guestAccess !== (previousAccess.guestAccess ?? "owner")) {
      this.managedRooms.revokeGuestsOutsideMode(roomId, patch.guestAccess, operationId);
    }
    if (patch.remoteBrowserUrlPolicy === "public-https") room.remoteBrowserUrlPolicy = patch.remoteBrowserUrlPolicy;
    if (patch.remoteBrowserUrlPolicy === "allowlist") delete room.remoteBrowserUrlPolicy;
    if (previousMode !== room.remoteBrowserUrlPolicy || previousAccess.status !== room.managed.status
      || (previousAccess.mediaModes?.remoteBrowser ?? false) !== (room.managed.mediaModes?.remoteBrowser ?? false)
      || ((patch.accessUntil !== undefined || patch.graceSeconds !== undefined || patch.status !== undefined)
        && Date.parse(previousAccess.accessUntil) + previousAccess.graceSeconds * 1000 <= this.identityNow())) {
      this.remoteBrowserPolicyRevisions.delete(roomId);
    }
    return structuredClone(room);
  }
  beginIntegrationOperation(input: IntegrationOperationStart): Promise<{ created: boolean; operation: IntegrationOperationRecord }> { return this.integrationOperations.begin(input); }
  claimIntegrationOperation(operationId: string, leaseSeconds: number): Promise<IntegrationOperationRecord | null> { return this.integrationOperations.claim(operationId, leaseSeconds); }
  completeIntegrationOperation(operationId: string, outcome: IntegrationOperationOutcome): Promise<IntegrationOperationRecord | null> { return this.integrationOperations.complete(operationId, outcome); }
  releaseIntegrationOperation(operationId: string): Promise<void> { return this.integrationOperations.release(operationId); }
  getIntegrationOperation(principal: string, operationId: string): Promise<IntegrationOperationRecord | null> { return this.integrationOperations.get(principal, operationId); }
  findIntegrationOperation(principal: string, idempotencyKey: string): Promise<IntegrationOperationRecord | null> { return this.integrationOperations.find(principal, idempotencyKey); }
  recordIntegrationAssertion(principal: string, jti: string, expiresAt: string): Promise<boolean> { return this.integrationOperations.recordAssertion(principal, jti, expiresAt); }
  closeManagedRoom(roomId: string, expectedRevision: number, reason: string | null, operationId: string | null): Promise<RoomRecord | "revision_mismatch" | null> { return this.managedRooms.closeManagedRoom(roomId, expectedRevision, reason, operationId); }
  issueManagedRoomGrant(input: ManagedRoomGrantInput): Promise<ManagedRoomGrantIssueResult> { return this.managedRooms.issueManagedRoomGrant(input); }
  getManagedRoomGrant(grantId: string): Promise<ManagedRoomGrantRecord | null> { return this.managedRooms.getManagedRoomGrant(grantId); }
  revokeManagedRoomGrant(grantId: string, reason: string | null, operationId: string): Promise<ManagedRoomGrantRecord | null> { return this.managedRooms.revokeManagedRoomGrant(grantId, reason, operationId); }
  consumeManagedRoomGrant(roomId: string, codeHash: string): Promise<ManagedRoomGrantConsumeResult> { return this.managedRooms.consumeManagedRoomGrant(roomId, codeHash); }
  releaseManagedRoomGrantUse(grantId: string): Promise<void> { return this.managedRooms.releaseManagedRoomGrantUse(grantId); }
  recordManagedRoomGrantIdentity(grantId: string, identityId: string): Promise<void> { return this.managedRooms.recordManagedRoomGrantIdentity(grantId, identityId); }
  requestManagedRoomRotation(roomId: string): Promise<void> { return this.managedRooms.requestManagedRoomRotation(roomId); }
  listIncompleteManagedGrantRevocations(): Promise<ManagedRoomGrantRecord[]> { return this.managedRooms.listIncompleteManagedGrantRevocations(); }
  listIncompleteManagedAccountRevocations(roomId: string, subject: string): Promise<ManagedRoomGrantRecord[]> { return this.managedRooms.listIncompleteManagedAccountRevocations(roomId, subject); }
  completeManagedGrantRevocation(grantId: string): Promise<void> { return this.managedRooms.completeManagedGrantRevocation(grantId); }
  listManagedRoomGrantIdentities(grantId: string): Promise<string[]> { return this.managedRooms.listManagedRoomGrantIdentities(grantId); }
  listManagedRoomsForEnforcement(): Promise<ManagedRoomEnforcementRecord[]> { return this.managedRooms.listManagedRoomsForEnforcement(); }
  rotateManagedRoomEpoch(roomId: string, expectedEpoch: string, enforcedBlock: ManagedRoomBlockReason | null): Promise<string | null> { return this.managedRooms.rotateManagedRoomEpoch(roomId, expectedEpoch, enforcedBlock); }
  setManagedRoomEnforcedBlock(roomId: string, enforcedBlock: ManagedRoomBlockReason | null): Promise<void> { return this.managedRooms.setManagedRoomEnforcedBlock(roomId, enforcedBlock); }
  completeRetiredManagedRoomEpoch(roomId: string, epoch: string): Promise<void> { return this.managedRooms.completeRetiredManagedRoomEpoch(roomId, epoch); }
  recordManagedRoomActivity(activity: ManagedRoomActivity[]): Promise<void> { return this.managedRooms.recordManagedRoomActivity(activity); }
  getIntegrationUsage(tenantId: string, day: string): Promise<{ participantSeconds: number; updatedAt: string | null }> { return this.managedRooms.getIntegrationUsage(tenantId, day); }
  withManagedRoomEnforcerLock(fn: () => Promise<void>): Promise<boolean> { return this.managedRooms.withManagedRoomEnforcerLock(fn); }
}

const MANAGED_ROOM_COLUMNS_SQL = `ir.managed_by, ir.kind as managed_kind, ir.status as managed_status, ir.access_until as managed_access_until,
             ir.grace_seconds as managed_grace_seconds, ir.revision as managed_revision, ir.owner_subject as managed_owner_subject,
             ir.last_operation_id as managed_last_operation_id, ir.created_at as managed_created_at, ir.updated_at as managed_updated_at,
             ir.access_epoch::text as managed_access_epoch, ir.closed_at as managed_closed_at, ir.close_reason as managed_close_reason,
             ir.demo_policy_id as managed_demo_policy_id, ir.max_participants as managed_max_participants,
             ir.idle_timeout_seconds as managed_idle_timeout_seconds, ir.features as managed_features, ir.media_modes as managed_media_modes,
             ir.guest_access as managed_guest_access,
             pv.version_id::text as private_version_id,pv.content_hash as private_content_hash,pv.published as private_published`;

function isUniqueViolation(error: unknown): boolean {
  return typeof error === "object" && error !== null && (error as { code?: unknown }).code === "23505";
}

export class PostgresStorage implements Storage {
  readonly roomPlugins: Storage["roomPlugins"];
  readonly roomPluginAccess: Storage["roomPluginAccess"];
  readonly roomIdentities: Storage["roomIdentities"];
  readonly roomAdministrators: Storage["roomAdministrators"];
  readonly managedRoomAdministrators: NonNullable<Storage["managedRoomAdministrators"]>;
  readonly identityProtocol: Storage["identityProtocol"];
  readonly reserveIdentityAdmission: Storage["reserveIdentityAdmission"];
  private readonly integrationOperations: PostgresIntegrationOperations;
  private readonly managedRooms: PostgresManagedRooms;
  constructor(private readonly pool: Pool, private readonly identityNow = Date.now, private readonly effectClient?: PoolClient,
    private readonly effectRoomWrite = false, private readonly effectMode: "v2" | "legacy" = "v2") {
    this.reserveIdentityAdmission = createPostgresAdmissionBudget(pool, identityNow);
    this.integrationOperations = new PostgresIntegrationOperations(pool);
    this.managedRooms = new PostgresManagedRooms(pool, roomId => this.getRoom(roomId));
    this.roomIdentities = createPostgresRoomIdentities(pool, identityNow);
    this.roomAdministrators = createPostgresRoomAdministrators(pool, identityNow);
    this.managedRoomAdministrators = createPostgresManagedRoomAdministrators(pool, {
      getRoom: (client, roomId) => this.getRoomFrom(client, roomId),
      updateGuestAccess: (client, roomId, revision, guestAccess, operationId) =>
        this.applyManagedRoomAccess(client, roomId, revision, { guestAccess }, operationId)
    });
    this.identityProtocol = createPostgresIdentityProtocol(pool);
    const plugins = createPostgresRoomPluginAdapter(pool, identityNow);
    this.roomPlugins = plugins.storage;
    this.roomPluginAccess = plugins.access;
  }
  private get effectDatabase(): Pool | PoolClient { return this.effectClient ?? this.pool; }
  async releasePersonalRoomOwnerResponse(proof: RoomIdentityCredential, send: (room: RoomRecord, identity: RoomIdentityRecord) => undefined): Promise<void> {
    await roomFenceTransaction(this.pool, {}, async (client, checkAlive) => {
      const held = await client.query("select 1 from rooms where tenant_id=$1 and room_id=$2 for share", [proof.tenantId, proof.roomId]);
      if (!held.rowCount) throw new IdentityStorageError("room_not_found");
      const room = await this.getRoomFrom(client, proof.roomId);
      const state = await loadPostgresPersonalOwner(client, proof);
      checkAlive();
      const identity = assertPersonalOwnerResponse(state, proof, this.identityNow());
      if (!room) throw new IdentityStorageError("room_not_found");
      send({ ...room, ownerParticipantId: identity.participantId }, identity);
    });
  }
  async releaseLegacyRoomCredential(selector: LegacyRoomCredentialSelector, options: Pick<LegacyRoomEffectOptions, "lockTimeoutMs" | "idleTimeoutMs">,
    send: (fresh: LegacyRoomCredentialSnapshot) => undefined): Promise<void> {
    const guard = captureLegacyCredentialRelease(selector, options, send);
    await roomFenceTransaction(this.pool, guard, async (client, checkAlive) => {
      // Parent before policy, matching schema init. Room FOR SHARE admits concurrent
      // releases; child FOR SHARE holds revoke/decision autocommit writes until COMMIT.
      const held = await client.query("select 1 from rooms where tenant_id=$1 and room_id=$2 for share", [guard.tenantId, guard.roomId]);
      if (!held.rowCount) throw new IdentityStorageError("room_not_found");
      const policy = (await client.query("select minimum_protocol from room_identity_protocol_policy where singleton=true for share")).rows[0];
      if (!policy || !Number.isSafeInteger(policy.minimum_protocol) || policy.minimum_protocol < 1) {
        throw new IdentityBoundaryError(503, "identity_authority_unavailable");
      }
      const bound = (await client.query("select 1 from room_identity_authority_v2 where tenant_id=$1 and room_id=$2",
        [guard.tenantId, guard.roomId])).rowCount;
      if (policy.minimum_protocol !== 1 || bound) throw new IdentityBoundaryError(409, "identity_upgrade_required");
      // Every read stays on the borrowed client; this.pool methods would borrow a second connection.
      const room = await new PostgresStorage(this.pool, this.identityNow, client, false, "legacy").getRoom(guard.roomId);
      if (!room || room.tenantId !== guard.tenantId) throw new IdentityStorageError("room_not_found");
      const invite = guard.inviteTokenHash === null ? undefined : (await client.query(`select invite_id, room_id, token_hash, role, protocol_version,
        waiting_room_enabled, created_at, expires_at, revoked_at, created_by, revoked_by from room_invites
        where room_id=$1 and token_hash=$2 for share`, [guard.roomId, guard.inviteTokenHash])).rows[0];
      const waiting = invite === undefined ? undefined : (await client.query(`select request_id, room_id, invite_id, participant_id,
        display_name, status, created_at, decided_at, decided_by from room_waiting_requests
        where room_id=$1 and invite_id=$2 and participant_id=$3 for share`, [guard.roomId, invite.invite_id, guard.participantId])).rows[0];
      checkAlive();
      // The release is the final authorized operation: read-only COMMIT follows with no recheck.
      send(legacyCredentialSnapshot(room, invite ? mapRoomInviteRow(invite) : null, waiting ? mapWaitingRoomRequestRow(waiting) : null));
    });
  }
  async writeLegacyAdmission(input: LegacyAdmissionWriteInput, options: Pick<LegacyRoomEffectOptions, "lockTimeoutMs" | "idleTimeoutMs">):
    Promise<LegacyAdmissionWriteReceipt> {
    const guard = captureLegacyAdmissionWrite(input, options);
    // The last effective pair, frozen store copies, rechecked on a fresh store instant just before COMMIT.
    let leases = guard.leases;
    return roomFenceTransaction(this.pool, guard, async (client, checkAlive) => {
      // Parent before policy, matching schema init. A host claim holds NO KEY UPDATE so the seat cannot move; a pending
      // insert never touches the parent, so SHARE suffices. Child FOR SHARE holds revoke/decision autocommit writes until COMMIT.
      const held = (await client.query(`select jsonb_typeof(session_control) as control_type, session_control->>'hostParticipantId' as host
        from rooms where tenant_id=$1 and room_id=$2 ${guard.mode === "claim_host" ? "for no key update" : "for share"}`,
        [guard.tenantId, guard.roomId])).rows[0];
      if (!held) throw new IdentityStorageError("room_not_found");
      const policy = (await client.query("select minimum_protocol from room_identity_protocol_policy where singleton=true for share")).rows[0];
      if (!policy || !Number.isSafeInteger(policy.minimum_protocol) || policy.minimum_protocol < 1) {
        throw new IdentityBoundaryError(503, "identity_authority_unavailable");
      }
      const bound = (await client.query("select 1 from room_identity_authority_v2 where tenant_id=$1 and room_id=$2",
        [guard.tenantId, guard.roomId])).rowCount;
      if (policy.minimum_protocol !== 1 || bound) throw new IdentityBoundaryError(409, "identity_upgrade_required");
      // Every read stays on the borrowed client; this.pool methods would borrow a second connection.
      const room = await new PostgresStorage(this.pool, this.identityNow, client, false, "legacy").getRoom(guard.roomId);
      if (!room || room.tenantId !== guard.tenantId) throw new IdentityStorageError("room_not_found");
      const inviteRow = guard.inviteTokenHash === null ? undefined : (await client.query(`select invite_id, room_id, token_hash, role, protocol_version,
        waiting_room_enabled, created_at, expires_at, revoked_at, created_by, revoked_by from room_invites
        where room_id=$1 and token_hash=$2 for share`, [guard.roomId, guard.inviteTokenHash])).rows[0];
      const invite = inviteRow ? mapRoomInviteRow(inviteRow) : null;
      const readWaiting = async () => {
        const row = invite && (await client.query(`select request_id, room_id, invite_id, participant_id,
          display_name, status, created_at, decided_at, decided_by from room_waiting_requests
          where room_id=$1 and invite_id=$2 and participant_id=$3 for share`, [guard.roomId, invite.inviteId, guard.participantId])).rows[0];
        return row ? mapWaitingRoomRequestRow(row) : null;
      };
      let waiting = await readWaiting();
      const seat = legacyHostSeat(held.control_type === "object", held.host, guard.participantId);
      const fresh = () => legacyCredentialSnapshot(structuredClone(room), invite && structuredClone(invite), waiting && structuredClone(waiting));
      const recheck = () => { checkAlive(); assertLegacyWriteLeases(leases, this.identityNow()); };
      const decideNow = (redecided: boolean) => {
        checkAlive();
        const at = this.identityNow();
        assertLegacyWriteLeases(guard.leases, at);
        const pins = legacyWritePins(seat, invite, waiting);
        const intent = decideLegacyWrite(guard, fresh(), at, pins, redecided);
        leases = effectiveLegacyLeases(guard, intent, pins);
        recheck();
        return { at, intent };
      };
      const first = decideNow(false);
      if (first.intent.kind === "set_host") {
        // Only the host key, only while the raw control is an object with no host: drift writes nothing.
        const seated = await client.query(`update rooms set session_control = session_control || jsonb_build_object('hostParticipantId', $3::text)
          where tenant_id=$1 and room_id=$2 and jsonb_typeof(session_control)='object' and coalesce(session_control->>'hostParticipantId','')=''`,
          [guard.tenantId, guard.roomId, guard.participantId]);
        recheck();
        return seated.rowCount === 1 ? LEGACY_HOST_READY : LEGACY_WRITE_CHANGED;
      }
      if (first.intent.kind !== "insert_pending") return unwrittenLegacyReceipt(first.intent, fresh);
      // status is fixed pending, never inherited from a DB default
      const requestId = crypto.randomUUID();
      const inserted = await client.query(`insert into room_waiting_requests (request_id, room_id, invite_id, participant_id, display_name, status, created_at)
        values ($1,$2,$3,$4,$5,'pending',$6) on conflict (invite_id, participant_id) do nothing returning request_id`,
        [requestId, guard.roomId, first.intent.inviteId, guard.participantId, guard.displayName, new Date(first.at).toISOString()]);
      recheck();
      if (inserted.rows[0]?.request_id === requestId) return legacyPendingReceipt(requestId, true);
      // A concurrent request took the natural key: re-read it under SHARE and decide once more, never inserting again.
      waiting = await readWaiting();
      return unwrittenLegacyReceipt(decideNow(true).intent, fresh);
    }, () => { assertLegacyWriteLeases(leases, this.identityNow()); return undefined; });
  }
  async applyLegacyRoomControl(input: LegacyRoomControlInput, options: LegacyRoomControlOptions): Promise<LegacyRoomControlReceipt> {
    const guard = captureLegacyRoomControl(input, options);
    return roomFenceTransaction(this.pool, guard, async (client, checkAlive) => {
      // Parent before policy, matching schema init. NO KEY UPDATE holds the raw control column until COMMIT.
      const row = (await client.query(`select tenant_id, room_id, status, disabled_at, session_control
        from rooms where tenant_id=$1 and room_id=$2 for no key update`, [guard.tenantId, guard.roomId])).rows[0];
      if (!row) throw new IdentityStorageError("room_not_found");
      const policy = (await client.query("select minimum_protocol from room_identity_protocol_policy where singleton=true for share")).rows[0];
      if (!policy || !Number.isSafeInteger(policy.minimum_protocol) || policy.minimum_protocol < 1) {
        throw new IdentityBoundaryError(503, "identity_authority_unavailable");
      }
      const bound = (await client.query("select 1 from room_identity_authority_v2 where tenant_id=$1 and room_id=$2",
        [guard.tenantId, guard.roomId])).rowCount;
      if (policy.minimum_protocol !== 1 || bound) throw new IdentityBoundaryError(409, "identity_upgrade_required");
      const recheck = () => { checkAlive(); assertLegacyControlLease(guard, this.identityNow()); };
      checkAlive();
      const at = this.identityNow();
      assertLegacyControlLease(guard, at);
      // Raw row as stored: a null or non-object column is drift (changed), never defaults; presence is sampled only in here.
      const decision = reduceLegacyRoomControl(guard, { tenantId: row.tenant_id, roomId: row.room_id, status: row.status,
        disabledAt: row.disabled_at, rawControl: row.session_control }, at);
      if (decision.kind !== "apply") return decision;
      recheck();
      // Only the control column, only while it is still the exact object read: drift writes nothing.
      const updated = await client.query(`update rooms set session_control = session_control || $3::jsonb
        where tenant_id=$1 and room_id=$2 and jsonb_typeof(session_control)='object' and session_control = $4::jsonb
        returning session_control`, [guard.tenantId, guard.roomId, JSON.stringify(decision.patch), JSON.stringify(row.session_control)]);
      recheck();
      return updated.rowCount === 1 ? appliedLegacyControl(updated.rows[0].session_control) : LEGACY_CONTROL_CHANGED;
    }, () => { assertLegacyControlLease(guard, this.identityNow()); return undefined; });
  }
  async withRoomIdentityEffect<T>(guard: RoomEffectGuard, effect: (scoped: RoomIdentityEffectStorage, current: RoomEffectActor) => Promise<T>): Promise<T> {
    return roomFenceTransaction(this.pool, {}, async (client, checkAlive) => {
      // Every v2 transfer/revoke locks this parent room FOR UPDATE. Keep only
      // the DB mutation (never S3 or a room-state RPC) behind this short fence.
      const room = await client.query(guard.roomWrite
        ? "select 1 from rooms where tenant_id=$1 and room_id=$2 for no key update"
        : "select 1 from rooms where tenant_id=$1 and room_id=$2 for share",
        [guard.tenantId, guard.roomId]);
      if (!room.rowCount) throw new IdentityStorageError("room_not_found");
      if (guard.roomAdministratorAssignmentId) {
        // The managed access window can change without updating the parent room.
        await client.query("select 1 from integration_rooms where room_id=$1 for share", [guard.roomId]);
      }
      if (guard.media) {
        // The locked row's generation; then policy FOR SHARE (rooms before policy, as in every
        // fence), so a concurrent codec raise waits for this release or refuses it afterwards.
        const incarnation = (await client.query("select media_incarnation from rooms where tenant_id=$1 and room_id=$2", [guard.tenantId, guard.roomId])).rows[0]?.media_incarnation;
        const policy = (await client.query("select media_codec, coalesce(rotated_media_namespace, media_namespace) as media_namespace from room_identity_protocol_policy where singleton=true for share")).rows[0];
        assertMediaGrantPin(guard.media, { codec: policy?.media_codec, namespace: policy?.media_namespace, incarnation,
          accessEpoch: await this.lockedAccessEpoch(client, guard.roomId) });
      }
      const current = await assertPostgresEffect(client, guard, this.identityNow);
      // The parent lock pins role/epoch, but awaited SQL can outlive the original
      // session deadline: recheck it before each operation and before COMMIT.
      const check = () => { checkAlive(); assertCurrentEffect(guard, current, this.identityNow()); };
      const scoped = createRoomEffectFacade(new PostgresStorage(this.pool, this.identityNow, client, guard.roomWrite === true),
        { roomWrite: guard.roomWrite, check });
      let released = false;
      const result = await effect({ ...scoped, releaseResponse: send => scoped.releaseResponse(() => { released = true; send(); }) }, current);
      // A released response was the final authorized operation; the facade rejects any later one.
      if (!released) check();
      return result;
    });
  }
  async releaseMediaGrant(scope: { tenantId: string; roomId: string }, media: MediaGrantPin, release: () => void): Promise<void> {
    await roomFenceTransaction(this.pool, {}, async (client, checkAlive) => {
      // Rooms before policy, as in every fence; SHARE on both excludes a delete/recreate and a codec raise until COMMIT.
      const room = (await client.query("select media_incarnation from rooms where tenant_id=$1 and room_id=$2 for share", [scope.tenantId, scope.roomId])).rows[0];
      if (!room) throw new IdentityStorageError("room_not_found");
      const policy = (await client.query("select media_codec, coalesce(rotated_media_namespace, media_namespace) as media_namespace from room_identity_protocol_policy where singleton=true for share")).rows[0];
      assertMediaGrantPin(media, { codec: policy?.media_codec, namespace: policy?.media_namespace, incarnation: room.media_incarnation,
        accessEpoch: await this.lockedAccessEpoch(client, scope.roomId) });
      checkAlive();
      release();
    });
  }
  /** A managed room's epoch row FOR SHARE: a rotation (an UPDATE of that row) waits for the release or is seen by it. */
  private async lockedAccessEpoch(client: PoolClient, roomId: string): Promise<string | null> {
    return (await client.query("select access_epoch::text as access_epoch from integration_rooms where room_id=$1 for share", [roomId])).rows[0]?.access_epoch ?? null;
  }
  async withLegacyRoomEffect<T>(scope: { tenantId: string; roomId: string }, options: LegacyRoomEffectOptions,
    effect: (scoped: RoomIdentityEffectStorage) => Promise<T>): Promise<T> {
    return roomFenceTransaction(this.pool, options, async (client, checkAlive) => {
      const room = await client.query(options.roomWrite
        ? "select 1 from rooms where tenant_id=$1 and room_id=$2 for no key update"
        : "select 1 from rooms where tenant_id=$1 and room_id=$2 for share", [scope.tenantId, scope.roomId]);
      if (!room.rowCount) throw new IdentityStorageError("room_not_found");
      const policy = (await client.query("select minimum_protocol from room_identity_protocol_policy where singleton=true for share")).rows[0];
      if (!policy || !Number.isSafeInteger(policy.minimum_protocol) || policy.minimum_protocol < 1) {
        throw new IdentityBoundaryError(503, "identity_authority_unavailable");
      }
      const bound = (await client.query("select 1 from room_identity_authority_v2 where tenant_id=$1 and room_id=$2",
        [scope.tenantId, scope.roomId])).rowCount;
      if (policy.minimum_protocol !== 1 || bound) throw new IdentityBoundaryError(409, "identity_upgrade_required");
      return effect(createRoomEffectFacade(new PostgresStorage(this.pool, this.identityNow, client, options.roomWrite === true, "legacy"),
        { roomWrite: options.roomWrite, check: checkAlive }));
    });
  }
  async withLegacyVirtualRoomEffect<T>(roomId: string, options: VirtualRoomEffectOptions,
    effect: (scoped: VirtualRoomEffectStorage) => Promise<T>): Promise<T> {
    const guard = captureVirtualRoomGuard(roomId, options);
    assertVirtualRoomDeadline(guard, this.identityNow());
    return roomFenceTransaction(this.pool, guard, async (client, checkAlive) => {
      // Every mode acquires rooms before policy, matching schema init's order.
      // Write and issuance-pin modes take SHARE, excluding INSERTs in every tenant
      // until release/COMMIT; keep these broad locks short. Ordinary read takes
      // ACCESS SHARE and may expose only separate virtual state: it admits writes
      // and does not pin absence. Policy FOR SHARE pins the floor in every mode.
      await client.query(guard.roomWrite || guard.pinAbsence ? "lock table rooms in share mode" : "lock table rooms in access share mode");
      const policy = (await client.query("select minimum_protocol from room_identity_protocol_policy where singleton=true for share")).rows[0];
      if (!policy || !Number.isSafeInteger(policy.minimum_protocol) || policy.minimum_protocol < 1) {
        throw new IdentityBoundaryError(503, "identity_authority_unavailable");
      }
      if (policy.minimum_protocol !== 1) throw new IdentityBoundaryError(409, "identity_upgrade_required");
      if ((await client.query("select 1 from rooms where room_id=$1", [guard.roomId])).rowCount) {
        throw new IdentityBoundaryError(409, "room_state_changed");
      }
      if ((await client.query("select 1 from room_identity_authority_v2 where room_id=$1", [guard.roomId])).rowCount) {
        throw new IdentityBoundaryError(409, "identity_upgrade_required");
      }
      const check = () => { checkAlive(); assertVirtualRoomDeadline(guard, this.identityNow()); };
      check();
      const scoped = new PostgresStorage(this.pool, this.identityNow, client, guard.roomWrite, "legacy");
      let serialized: Promise<unknown> | undefined;
      const serialize = async () => {
        await (serialized ??= client.query("select pg_advisory_xact_lock(hashtextextended('vrata:virtual-room-telemetry:'||$1,0))", [guard.roomId]));
        check();
      };
      return runVirtualRoomEffect({
        addDiagnostic: async (target, payload) => { await serialize(); await scoped.addDiagnostic(target, payload); },
        addXrTelemetry: async (target, participantId, payload) => { await serialize(); await scoped.addXrTelemetry(target, participantId, payload); }
      }, guard, check, effect);
    });
  }
  async getPersonalRoomState(tenantId: string, roomId: string): Promise<RoomPersonalState | null> {
    const result = await this.effectDatabase.query("select personal_state from rooms where tenant_id=$1 and room_id=$2 and room_type='personal'",
      [tenantId, roomId]);
    return result.rows[0] ? result.rows[0].personal_state ?? {} : null;
  }
  async updatePersonalRoomState(tenantId: string, roomId: string, state: RoomPersonalState): Promise<RoomPersonalState | null> {
    if (this.effectClient && !this.effectRoomWrite) throw new Error("personal_state_requires_room_write_fence");
    const result = await this.effectDatabase.query("update rooms set personal_state=$3::jsonb where tenant_id=$1 and room_id=$2 and room_type='personal' returning personal_state",
      [tenantId, roomId, JSON.stringify(state)]);
    return result.rows[0] ? result.rows[0].personal_state ?? {} : null;
  }
  async setRoomSceneBundleUrl(tenantId: string, roomId: string, sceneBundleUrl: string): Promise<RoomRecord | null> {
    if (this.effectClient && !this.effectRoomWrite) throw new Error("scene_binding_requires_room_write_fence");
    const room = await this.getRoom(roomId);
    if (!room || room.tenantId !== tenantId) return null;
    assertRoomTemplatePatch(room, { sceneBundleUrl });
    const result = await this.effectDatabase.query(`update rooms set scene_bundle_url=$3,
      template_snapshot=jsonb_set(coalesce(template_snapshot,$6::jsonb),'{roomConfig,sceneBundleUrl}',to_jsonb($3::text),true)
      where tenant_id=$1 and room_id=$2 and template_id=$4
        and coalesce(template_version,(select t.current_version from templates t where t.template_id=rooms.template_id))=$5
      returning room_id`, [tenantId, roomId, sceneBundleUrl, room.templateId, room.templateVersion, JSON.stringify(room.templateSnapshot)]);
    if (!result.rowCount) {
      if (await this.getRoom(roomId)) throw new Error("room_template_binding_changed");
      return null;
    }
    return this.getRoom(roomId);
  }
  async hasRoomIdentityAuthority(roomId: string): Promise<boolean> {
    return (await this.pool.query(`select exists(select 1 from rooms r join room_identity_authority_v2 a using (tenant_id,room_id) where r.room_id=$1) as bound`, [roomId])).rows[0].bound;
  }

  async init(): Promise<void> {
    await initializePostgresStorage(this.pool, {
      installRoomExtensions: async (client) => { await installRoomIdentitySchema(client); await installRoomPluginSchema(client); },
      seed: (client) => this.seed(client),
      validateStoredTemplateVersions: (client) => this.validateStoredTemplateVersions(client),
      synchronizeTemplateCatalog: (client) => this.synchronizeTemplateCatalog(client)
    });
  }

  private async seed(client: PoolClient): Promise<void> {
    await client.query(`insert into tenants (tenant_id, name) values ('demo-tenant','Demo Tenant') on conflict do nothing`);
    for (const template of defaultTemplates) {
      await client.query(
        `insert into templates (template_id, label, asset_slots) values ($1,$2,$3::jsonb) on conflict do nothing`,
        [template.templateId, template.label, JSON.stringify(template.assetSlots)]
      );
    }
    for (const template of referenceParents) {
      await client.query("insert into templates (template_id, label, asset_slots, status) values ($1,$2,$3::jsonb,'deprecated') on conflict do nothing", [template.templateId, template.label, JSON.stringify(template.assetSlots)]);
    }
    for (const version of referenceTemplateVersions) await this.ensureTemplateVersion(client, version);
    for (const template of referenceParents) await client.query("update templates set current_version = coalesce(current_version, $2) where template_id = $1", [template.templateId, template.currentVersion]);
    const templateRows = await client.query(`select template_id, label, asset_slots, current_version, status from templates order by template_id`);
    const seedVersionsByTemplateId = new Map(defaultTemplateVersions.map((snapshot) => [snapshot.templateId, snapshot]));
    for (const row of templateRows.rows as Array<{ template_id: string; label: string; asset_slots: string[]; current_version: string | null; status: string | null }>) {
      normalizeStoredTemplateStatus(row.template_id, row.status);
      const seedVersion = seedVersionsByTemplateId.get(row.template_id);
      let versionSnapshot = seedVersion;
      if (!versionSnapshot && row.current_version) {
        versionSnapshot = await this.readStoredTemplateVersion(client, row.template_id, row.current_version) ?? undefined;
        if (!versionSnapshot) {
          throw new Error(`template_version_not_found:${row.template_id}@${row.current_version}`);
        }
      }
      if (!versionSnapshot) {
        versionSnapshot = await this.readStoredTemplateVersion(client, row.template_id, "0.1.0") ?? {
          schemaVersion: 1,
          templateId: row.template_id,
          version: "0.1.0",
          label: row.label,
          assetSlots: [...row.asset_slots]
        };
      }
      await this.ensureTemplateVersion(client, versionSnapshot);
      await client.query(
        `update templates set current_version = coalesce(current_version, $2), status = coalesce(status, $3) where template_id = $1`,
        [row.template_id, versionSnapshot.version, "active"]
      );
    }
    for (const room of builtInRooms()) {
      // Built-in links are available independently of the active template
      // catalog. Never replace a room that already occupies the slug.
      await client.query(
        `insert into rooms (room_id, tenant_id, template_id, name, room_type, owner_participant_id, status, disabled_at, disabled_by, visibility, scene_bundle_url, features, asset_ids, theme, guest_allowed, avatar_config, session_control, personal_state, template_version, template_snapshot)
         values ($1,$2,$3,$4,$5,null,$6,null,null,$7,$8,$9::jsonb,'[]'::jsonb,$10::jsonb,$11,$12::jsonb,$13::jsonb,$14::jsonb,$15,$16::jsonb)
         on conflict (room_id) do nothing`,
        [room.roomId, room.tenantId, room.templateId, room.name, room.roomType, room.status, room.visibility, room.sceneBundleUrl ?? null,
          JSON.stringify(room.features), JSON.stringify(room.theme), room.guestAllowed, JSON.stringify(room.avatarConfig),
          DEFAULT_SESSION_CONTROL_JSON, DEFAULT_PERSONAL_STATE_JSON, room.templateVersion, JSON.stringify(room.templateSnapshot)]
      );
    }
  }

  private async readStoredTemplateVersion(client: PoolClient, templateId: string, version: string): Promise<RoomTemplateVersionSnapshotV1 | null> {
    const result = await client.query(
      `select template_id, version, snapshot, content_hash from template_versions where template_id = $1 and version = $2`,
      [templateId, version]
    );
    const row = result.rows[0] as StoredTemplateVersionRow | undefined;
    return row ? parseStoredTemplateVersion(row) : null;
  }

  private async validateStoredTemplateVersions(client: PoolClient): Promise<void> {
    const result = await client.query(
      `select template_id, version, snapshot, content_hash from template_versions order by template_id, version`
    );
    for (const row of result.rows as StoredTemplateVersionRow[]) {
      parseStoredTemplateVersion(row);
    }
  }

  private async ensureTemplateVersion(client: PoolClient, snapshot: RoomTemplateVersionSnapshotV1): Promise<void> {
    const contentHash = templateVersionContentHash(snapshot);
    await client.query(
      `insert into template_versions (template_id, version, snapshot, content_hash)
       values ($1,$2,$3::jsonb,$4)
       on conflict (template_id, version) do nothing`,
      [snapshot.templateId, snapshot.version, JSON.stringify(snapshot), contentHash]
    );
    let existingSnapshot: RoomTemplateVersionSnapshotV1 | undefined;
    try {
      existingSnapshot = await this.readStoredTemplateVersion(client, snapshot.templateId, snapshot.version) ?? undefined;
    } catch (error) {
      if (
        error instanceof Error
        && /^(invalid_template_version_snapshot|template_version_identity_mismatch|template_version_content_hash_mismatch):/.test(error.message)
      ) {
        throw new Error(`template_version_seed_conflict:${snapshot.templateId}@${snapshot.version}`);
      }
      throw error;
    }
    if (!existingSnapshot || stableJson(existingSnapshot) !== stableJson(snapshot)) {
      throw new Error(`template_version_seed_conflict:${snapshot.templateId}@${snapshot.version}`);
    }
  }

  private async synchronizeTemplateCatalog(client: PoolClient): Promise<void> {
    const result = await client.query(`
      select t.template_id, t.current_version, t.status,
             tv.template_id as version_template_id, tv.version, tv.snapshot, tv.content_hash
      from templates t
      left join template_versions tv
        on tv.template_id = t.template_id and tv.version = t.current_version
      order by t.template_id
    `);
    for (const row of result.rows as Array<{
      template_id: string;
      current_version: string | null;
      status: string | null;
      version_template_id: string | null;
      version: string | null;
      snapshot: unknown;
      content_hash: string | null;
    }>) {
      normalizeStoredTemplateStatus(row.template_id, row.status);
      if (!row.current_version || !row.version_template_id || !row.version || !row.content_hash) {
        throw new Error(`template_version_not_found:${row.template_id}`);
      }
      const snapshot = parseStoredTemplateVersion({
        template_id: row.version_template_id,
        version: row.version,
        snapshot: row.snapshot,
        content_hash: row.content_hash
      });
      await client.query(
        `update templates set label = $2, asset_slots = $3::jsonb where template_id = $1`,
        [row.template_id, snapshot.label, JSON.stringify(snapshot.assetSlots)]
      );
    }
  }

  async listTenants(): Promise<TenantRecord[]> {
    const result = await this.pool.query(`select tenant_id, name from tenants order by tenant_id`);
    return result.rows.map((row: { tenant_id: string; name: string }) => ({ tenantId: row.tenant_id, name: row.name }));
  }
  async createTenant(input: Partial<TenantRecord>): Promise<TenantRecord> {
    const tenant = { tenantId: input.tenantId ?? crypto.randomUUID(), name: input.name ?? "New Tenant" };
    await this.pool.query(`insert into tenants (tenant_id, name) values ($1,$2)`, [tenant.tenantId, tenant.name]);
    return tenant;
  }
  async updateTenant(tenantId: string, input: Partial<TenantRecord>): Promise<TenantRecord | null> {
    const existing = await this.pool.query(`select tenant_id, name from tenants where tenant_id = $1`, [tenantId]);
    if (!existing.rows[0]) return null;
    const name = input.name ?? existing.rows[0].name;
    await this.pool.query(`update tenants set name = $2 where tenant_id = $1`, [tenantId, name]);
    return { tenantId, name };
  }
  async deleteTenant(tenantId: string): Promise<boolean> {
    const rooms = await this.pool.query(`select 1 from rooms where tenant_id = $1 limit 1`, [tenantId]);
    const assets = await this.pool.query(`select 1 from assets where tenant_id = $1 limit 1`, [tenantId]);
    if (rooms.rows[0] || assets.rows[0]) return false;
    const result = await this.pool.query(`delete from tenants where tenant_id = $1`, [tenantId]);
    return (result.rowCount ?? 0) > 0;
  }
  async listTemplates(): Promise<TemplateRecord[]> {
    const result = await this.pool.query(`
      select t.template_id, t.current_version, t.status,
             tv.template_id as version_template_id, tv.version, tv.snapshot, tv.content_hash
      from templates t
      left join template_versions tv
        on tv.template_id = t.template_id and tv.version = t.current_version
    `);
    return sortTemplateRecords(result.rows.map((row: {
      template_id: string;
      current_version: string | null;
      status: string | null;
      version_template_id: string | null;
      version: string | null;
      snapshot: unknown;
      content_hash: string | null;
    }) => {
      if (!row.current_version || !row.version_template_id || !row.version || !row.content_hash) {
        throw new Error(`template_version_not_found:${row.template_id}`);
      }
      const snapshot = parseStoredTemplateVersion({
        template_id: row.version_template_id,
        version: row.version,
        snapshot: row.snapshot,
        content_hash: row.content_hash
      });
      return {
        templateId: row.template_id,
        label: snapshot.label,
        assetSlots: [...snapshot.assetSlots],
        currentVersion: row.current_version,
        status: normalizeStoredTemplateStatus(row.template_id, row.status)
      };
    }).filter((template) => template.status === "active"));
  }
  async getTemplateVersion(templateId: string, version?: string): Promise<RoomTemplateVersionSnapshotV1 | null> {
    const result = await this.pool.query(
      `select tv.template_id, tv.version, tv.snapshot, tv.content_hash
       from templates t
       join template_versions tv on tv.template_id = t.template_id and tv.version = coalesce($2, t.current_version)
       where t.template_id = $1`,
      [templateId, version ?? null]
    );
    const row = result.rows[0] as StoredTemplateVersionRow | undefined;
    return row ? parseStoredTemplateVersion(row) : null;
  }
  // Inside a transaction the caller passes its client: asking the pool for a second connection there can deadlock.
  private async requireActiveTemplateVersion(templateId: string, executor: Pick<PoolClient, "query"> = this.pool): Promise<RoomTemplateVersionSnapshotV1> {
    const result = await executor.query(
      `select t.status, t.current_version, tv.template_id, tv.version, tv.snapshot, tv.content_hash
       from templates t
       left join template_versions tv on tv.template_id = t.template_id and tv.version = t.current_version
       where t.template_id = $1`,
      [templateId]
    );
    const row = result.rows[0] as (StoredTemplateVersionRow & { status: string | null; current_version: string | null }) | undefined;
    if (!row) throw new Error(`template_version_not_found:${templateId}`);
    if (normalizeStoredTemplateStatus(templateId, row.status) === "deprecated") {
      throw new Error(`template_deprecated:${templateId}`);
    }
    if (!row.current_version || !row.template_id || !row.version || !row.content_hash) {
      throw new Error(`template_version_not_found:${templateId}`);
    }
    return parseStoredTemplateVersion(row);
  }
  async transitionReferenceTemplateCatalog(target: ReferenceCatalogState): Promise<TemplateCatalogPointer[]> {
    return transitionPostgresReferenceCatalog(this.pool, target);
  }
  async listAssets(): Promise<AssetRecord[]> {
    const result = await this.pool.query(`select asset_id, tenant_id, kind, url, validation_status, processed_url from assets order by asset_id desc`);
    return result.rows.map((row: { asset_id: string; tenant_id: string; kind: string; url: string; validation_status: "pending" | "validated" | "rejected"; processed_url: string | null }) => ({
      assetId: row.asset_id,
      tenantId: row.tenant_id,
      kind: row.kind,
      url: row.url,
      validationStatus: row.validation_status,
      processedUrl: row.processed_url ?? row.url
    }));
  }
  async listRooms(): Promise<RoomRecord[]> {
    const result = await this.pool.query(`
      select r.room_id, r.tenant_id, r.template_id, r.template_version, r.template_snapshot,
             tv.template_id as template_version_template_id, tv.version as template_version_resolved,
             tv.snapshot as template_version_snapshot, tv.content_hash as template_version_content_hash,
             r.name, r.room_type, r.owner_participant_id,
             r.status, r.disabled_at, r.disabled_by, r.visibility, r.remote_browser_url_policy, r.scene_bundle_url, r.features,
             r.asset_ids, r.theme, r.guest_allowed, r.avatar_config, r.session_control, r.personal_state,
             ${MANAGED_ROOM_COLUMNS_SQL}
      from rooms r
      left join templates t on t.template_id = r.template_id
      left join integration_rooms ir on ir.room_id = r.room_id
      left join integration_private_room_versions pv on pv.room_id = ir.room_id
      left join template_versions tv on tv.template_id = r.template_id and tv.version = coalesce(r.template_version, t.current_version)
      order by r.room_id
    `);
    return result.rows.map(mapRoomRow);
  }
  async getRoom(roomId: string): Promise<RoomRecord | null> {
    return this.getRoomFrom(this.effectDatabase, roomId);
  }
  private async getRoomFrom(database: Pool | PoolClient, roomId: string): Promise<RoomRecord | null> {
    const row = await this.readRoomRow(roomId, database);
    return row ? mapRoomRow(row) : null;
  }
  async getRoomForRemoteBrowser(roomId: string): Promise<{ room: RoomRecord; policyRevision: string } | null> {
    const row = await this.readRoomRow(roomId);
    return row ? { room: mapRoomRow(row), policyRevision: row.managed_browser_policy_revision
      ? `${row.remote_browser_policy_revision}:${row.managed_browser_policy_revision}` : row.remote_browser_policy_revision } : null;
  }
  private async readRoomRow(roomId: string, database = this.effectDatabase) {
    const result = await database.query<Parameters<typeof mapRoomRow>[0] & {
      remote_browser_policy_revision: string; managed_browser_policy_revision: string | null;
    }>(`
      select r.room_id, r.tenant_id, r.template_id, r.template_version, r.template_snapshot,
             tv.template_id as template_version_template_id, tv.version as template_version_resolved,
             tv.snapshot as template_version_snapshot, tv.content_hash as template_version_content_hash,
             r.name, r.room_type, r.owner_participant_id,
             r.status, r.disabled_at, r.disabled_by, r.visibility, r.remote_browser_url_policy, r.scene_bundle_url, r.features,
             r.asset_ids, r.theme, r.guest_allowed, r.avatar_config, r.session_control, r.personal_state,
             r.remote_browser_policy_revision, ir.remote_browser_policy_revision as managed_browser_policy_revision,
             ${MANAGED_ROOM_COLUMNS_SQL}
      from rooms r
      left join templates t on t.template_id = r.template_id
      left join integration_rooms ir on ir.room_id = r.room_id
      left join integration_private_room_versions pv on pv.room_id = ir.room_id
      left join template_versions tv on tv.template_id = r.template_id and tv.version = coalesce(r.template_version, t.current_version)
      where r.room_id = $1
    `, [roomId]);
    return result.rows[0];
  }
  private async insertRoom(input: Partial<RoomRecord>, executor: Pick<PoolClient, "query">, options?: { allowUnownedPersonal?: boolean }): Promise<RoomRecord> {
    const templateId = input.templateId ?? (input.roomType === "personal" ? "personal-workspace-basic" : "meeting-room-basic");
    const versionSnapshot = await this.requireActiveTemplateVersion(templateId, executor);
    input = materializeStoredRoomInput(versionSnapshot, input, options);
    const roomType = defaultRoomType(input.roomType);
    const roomWithoutTemplateMetadata: RoomRecordWithoutTemplateMetadata = {
      roomId: input.roomId ?? crypto.randomUUID(),
      tenantId: input.tenantId ?? "demo-tenant",
      templateId: input.templateId ?? (roomType === "personal" ? "personal-workspace-basic" : "meeting-room-basic"),
      name: input.name ?? "New Room",
      roomType,
      ownerParticipantId: input.ownerParticipantId ?? null,
      status: defaultRoomStatus(input.status),
      disabledAt: input.disabledAt ?? null,
      disabledBy: input.disabledBy ?? null,
      visibility: defaultRoomVisibility(input.visibility, roomType),
      sceneBundleUrl: input.sceneBundleUrl,
      features: {
        voice: input.features?.voice ?? true,
        spatialAudio: input.features?.spatialAudio ?? true,
        screenShare: input.features?.screenShare ?? true
      },
      assetIds: input.assetIds ?? [],
      theme: input.theme ?? {
        primaryColor: "#5fc8ff",
        accentColor: "#163354"
      },
      guestAllowed: defaultGuestAllowed(input.guestAllowed, roomType),
      avatarConfig: defaultAvatarConfig(input.avatarConfig),
      sessionControl: defaultSessionControl(input.sessionControl),
      personalState: defaultPersonalState(input.personalState)
    };
    const room = bindRoomTemplateMetadata(roomWithoutTemplateMetadata, versionSnapshot);
    const result = await executor.query(
      `insert into rooms (room_id, tenant_id, template_id, name, room_type, owner_participant_id, status, disabled_at, disabled_by, visibility, scene_bundle_url, features, asset_ids, theme, guest_allowed, avatar_config, session_control, personal_state, template_version, template_snapshot)
       select $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12::jsonb,$13::jsonb,$14::jsonb,$15,$16::jsonb,$17::jsonb,$18::jsonb,$19,$20::jsonb
       where exists (
         select 1 from templates t
          where t.template_id = $3 and coalesce(t.status, 'active') = 'active' and t.current_version = $19
          for share
       )`,
      [room.roomId, room.tenantId, room.templateId, room.name, room.roomType, room.ownerParticipantId ?? null, room.status, room.disabledAt ?? null, room.disabledBy ?? null, room.visibility, room.sceneBundleUrl ?? null, JSON.stringify(room.features), JSON.stringify(room.assetIds), JSON.stringify(room.theme), room.guestAllowed, JSON.stringify(room.avatarConfig), JSON.stringify(room.sessionControl), JSON.stringify(room.personalState), room.templateVersion, JSON.stringify(room.templateSnapshot)]
    );
    if ((result.rowCount ?? 0) === 0) throw new Error(`template_deprecated:${room.templateId}`);
    return room;
  }
  async createRoom(input: Partial<RoomRecord>): Promise<RoomRecord> { return this.insertRoom(input, this.pool); }
  async createAdministrativeRoom(input: Partial<RoomRecord>): Promise<RoomRecord> {
    input = structuredClone(input);
    return this.roomCreationTransaction("admin", async (client, minimumProtocol) => {
      const floor = assertAdministrativeRoomSeed(minimumProtocol, input);
      return this.insertRoom(input, client, { allowUnownedPersonal: floor >= 2 });
    });
  }
  private async roomCreationTransaction<T>(version: "legacy" | "v2" | "admin", effect: (client: PoolClient, minimumProtocol: number) => Promise<T>): Promise<T> {
    return roomFenceTransaction(this.pool, {}, async client => {
      await client.query("lock table rooms in row exclusive mode");
      const policy = (await client.query("select minimum_protocol from room_identity_protocol_policy where singleton=true for share")).rows[0];
      if (!policy || !Number.isSafeInteger(policy.minimum_protocol) || policy.minimum_protocol < 1) throw new IdentityBoundaryError(503, "identity_authority_unavailable");
      if (version !== "admin" && (version === "legacy" ? policy.minimum_protocol !== 1 : policy.minimum_protocol < 2)) throw new IdentityBoundaryError(409, "identity_upgrade_required");
      return effect(client, policy.minimum_protocol);
    });
  }
  async createLegacyPersonalRoom(input: Parameters<Storage["createLegacyPersonalRoom"]>[0]) {
    return this.roomCreationTransaction("legacy", async client => {
      const existing = (await client.query("select room_id from rooms where tenant_id=$1 and room_type='personal' and owner_participant_id=$2 order by room_id limit 1",
        [input.tenantId, input.ownerParticipantId])).rows[0];
      const scoped = new PostgresStorage(this.pool, this.identityNow, client, true, "legacy");
      const reopen = async (roomId: string) => {
        const room = await scoped.getRoom(roomId);
        if (!room || room.tenantId !== input.tenantId || room.roomType !== "personal" || room.ownerParticipantId !== input.ownerParticipantId) throw new Error("room_slug_conflict");
        const bound = await client.query("select 1 from room_identity_authority_v2 where tenant_id=$1 and room_id=$2", [input.tenantId, roomId]);
        if (bound.rowCount) throw new IdentityBoundaryError(409, "identity_upgrade_required");
        return { room, created: false };
      };
      if (existing) return reopen(existing.room_id);
      await client.query("savepoint legacy_personal_insert");
      try { return { room: await this.insertRoom({ ...input, roomType: "personal" }, client), created: true }; }
      catch (error) {
        if ((error as { code?: string }).code !== "23505") throw error;
        await client.query("rollback to savepoint legacy_personal_insert");
        return reopen(input.roomId);
      }
    });
  }
  async createPersonalOwnedRoom(input: Parameters<Storage["createPersonalOwnedRoom"]>[0]) {
    if (typeof input.displayName !== "string" || input.displayName.length > 80) throw new Error("invalid_identity_input");
    const participantId = crypto.randomUUID();
    return this.roomCreationTransaction("v2", async client => {
      const room = await this.insertRoom({ ...input, roomId: crypto.randomUUID(), roomType: "personal",
        ownerParticipantId: participantId, visibility: "private", guestAllowed: false, sessionControl: { hostParticipantId: participantId } }, client);
      const identity: import("./identity/contracts.js").RoomIdentityRecord = {
        tenantId: room.tenantId, roomId: room.roomId, identityId: crypto.randomUUID(), participantId,
        displayName: input.displayName, baseRole: "member", provenance: { kind: "personal-owner" }, authEpoch: 1,
        createdAt: new Date().toISOString(), revokedAt: null
      };
      await client.query(`insert into room_identities_v2
        (tenant_id,room_id,identity_id,participant_id,display_name,base_role,provenance,auth_epoch,created_at)
        values ($1,$2,$3,$4,$5,$6,$7::jsonb,$8,$9)`, [identity.tenantId, identity.roomId, identity.identityId,
        identity.participantId, identity.displayName, identity.baseRole, JSON.stringify(identity.provenance), identity.authEpoch, identity.createdAt]);
      const lifecycle = identityLifecycle(room.sessionControl);
      await client.query(`insert into room_identity_authority_v2
        (tenant_id,room_id,revision,host_identity_id,owner_identity_id,presenter_identity_id,lifecycle)
        values ($1,$2,1,$3,$3,null,$4::jsonb)`, [room.tenantId, room.roomId, identity.identityId, JSON.stringify(lifecycle)]);
      return { room, identity };
    });
  }
  async updateRoom(roomId: string, input: Partial<RoomRecord>, expectedTemplateBinding?: ExpectedRoomTemplateBinding): Promise<RoomRecord | null> {
    const snapshot = await this.getRoom(roomId);
    if (!snapshot) return null;
    if (
      expectedTemplateBinding
      && (snapshot.templateId !== expectedTemplateBinding.templateId || snapshot.templateVersion !== expectedTemplateBinding.templateVersion)
    ) {
      throw new Error("room_template_binding_changed");
    }
    const versionSnapshot = await this.getTemplateVersion(snapshot.templateId, snapshot.templateVersion);
    if (!versionSnapshot) throw new Error(`template_version_not_found:${snapshot.templateId}`);
    return roomFenceTransaction(this.pool, {}, async client => {
      const locked = await client.query("select 1 from rooms where room_id=$1 for update", [roomId]);
      if (!locked.rowCount) return null;
      // Merge the patch into the latest record under the lock, so a policy-only
      // update cannot restore old lifecycle settings or participant access.
      const existing = await new PostgresStorage(this.pool, this.identityNow, client).getRoom(roomId);
      if (!existing) return null;
      if (existing.templateId !== snapshot.templateId || existing.templateVersion !== snapshot.templateVersion
        || existing.roomType !== snapshot.roomType || existing.tenantId !== snapshot.tenantId) {
        throw new Error("room_template_binding_changed");
      }
      if (existing.visibility !== snapshot.visibility) throw new Error("room_visibility_changed");
      return this.updateLockedRoom(client, existing, input, versionSnapshot);
    });
  }
  private async updateLockedRoom(client: PoolClient, existing: RoomRecord, input: Partial<RoomRecord>,
    versionSnapshot: RoomTemplateVersionSnapshotV1): Promise<RoomRecord> {
    const roomId = existing.roomId;
    if (input.tenantId !== undefined && input.tenantId !== existing.tenantId) {
      const bindings = await client.query(`select 1 from room_identity_authority_v2 where tenant_id=$1 and room_id=$2`, [existing.tenantId, roomId]);
      if (bindings.rowCount) throw new Error(IDENTITY_LIFECYCLE_REQUIRES_V2);
    }
    assertRoomTemplatePatch(existing, input);
    if (input.templateId !== undefined && input.templateId !== existing.templateId) {
      throw new Error("room_template_binding_changed");
    }
    const { templateId: _inputTemplateId, templateVersion: _inputTemplateVersion, templateSnapshot: _inputTemplateSnapshot, managed: _inputManaged, ...safeInput } = input;
    const { templateVersion: _existingTemplateVersion, templateSnapshot: _existingTemplateSnapshot, ...existingWithoutTemplateMetadata } = existing;
    const updatedWithoutTemplateMetadata: RoomRecordWithoutTemplateMetadata = {
      ...existingWithoutTemplateMetadata,
      ...safeInput,
      roomType: defaultRoomType(input.roomType ?? existing.roomType),
      ownerParticipantId: input.ownerParticipantId !== undefined ? input.ownerParticipantId : existing.ownerParticipantId ?? null,
      status: defaultRoomStatus(input.status ?? existing.status),
      disabledAt: input.disabledAt !== undefined ? input.disabledAt : existing.disabledAt ?? null,
      disabledBy: input.disabledBy !== undefined ? input.disabledBy : existing.disabledBy ?? null,
      features: {
        ...existing.features,
        ...input.features
      },
      theme: {
        primaryColor: input.theme?.primaryColor ?? existing.theme?.primaryColor ?? "#5fc8ff",
        accentColor: input.theme?.accentColor ?? existing.theme?.accentColor ?? "#163354"
      },
      assetIds: input.assetIds ?? existing.assetIds,
      visibility: defaultRoomVisibility(input.visibility ?? existing.visibility, input.roomType ?? existing.roomType),
      guestAllowed: defaultGuestAllowed(input.guestAllowed ?? existing.guestAllowed, input.roomType ?? existing.roomType),
      avatarConfig: defaultAvatarConfig({
        ...existing.avatarConfig,
        ...input.avatarConfig
      }),
      sessionControl: defaultSessionControl(input.sessionControl ?? existing.sessionControl),
      personalState: defaultPersonalState(input.personalState ?? existing.personalState)
    };
    const updated = bindRoomTemplateMetadata(updatedWithoutTemplateMetadata, versionSnapshot);
    if (input.remoteBrowserUrlPolicy !== undefined
      && (existing.managed || !roomSupportsRemoteBrowserUrlPolicy(existing, updated.visibility))) {
      throw new Error("room_remote_browser_url_policy_not_supported");
    }
    const result = await client.query(
      `update rooms set name = $2, room_type = case when $22::boolean then $3 else room_type end,
        owner_participant_id = case when $23::boolean then $4 else owner_participant_id end, status = $5, disabled_at = $6,
        disabled_by = $7, visibility = $8, scene_bundle_url = $9, features = $10::jsonb, asset_ids = $11::jsonb,
        theme = $12::jsonb, guest_allowed = $13, avatar_config = $14::jsonb,
        session_control = case when $24::boolean then $15::jsonb else session_control end,
        personal_state = case when $21::boolean then $16::jsonb else personal_state end,
        template_version = $17, template_snapshot = $18::jsonb,
        remote_browser_url_policy = case
          when $8 <> 'private' or $26 = 'allowlist' then null
          when $26 = 'public-https' then 'public-https'
          else remote_browser_url_policy end
      where room_id = $1 and template_id = $19
        and coalesce(template_version, (select t.current_version from templates t where t.template_id = rooms.template_id)) = $20
        and (case when room_type = 'personal' then 'personal' else 'standard' end) = $25
      returning room_type, owner_participant_id, session_control, personal_state, remote_browser_url_policy`,
      [
        roomId, updated.name, updated.roomType, updated.ownerParticipantId ?? null, updated.status,
        updated.disabledAt ?? null, updated.disabledBy ?? null, updated.visibility, updated.sceneBundleUrl ?? null,
        JSON.stringify(updated.features), JSON.stringify(updated.assetIds), JSON.stringify(updated.theme), updated.guestAllowed,
        JSON.stringify(updated.avatarConfig), JSON.stringify(updated.sessionControl), JSON.stringify(updated.personalState),
        updated.templateVersion, JSON.stringify(updated.templateSnapshot), existing.templateId, existing.templateVersion,
        input.personalState != null, input.roomType != null, input.ownerParticipantId !== undefined, input.sessionControl != null,
        defaultRoomType(existing.roomType), input.remoteBrowserUrlPolicy ?? null
      ]
    );
    if (!result.rowCount) throw new Error("room_template_binding_changed");
    const row = result.rows[0];
    updated.roomType = defaultRoomType(row.room_type ?? undefined);
    updated.ownerParticipantId = row.owner_participant_id ?? null;
    updated.sessionControl = defaultSessionControl(row.session_control);
    updated.personalState = defaultPersonalState(row.personal_state ?? updated.personalState);
    if (row.remote_browser_url_policy === "public-https") updated.remoteBrowserUrlPolicy = row.remote_browser_url_policy;
    else delete updated.remoteBrowserUrlPolicy;
    return updated;
  }
  async deleteRoom(roomId: string, pluginDeletion?: { tenantId: string; deletionId: string; cleanedDocumentKeys?: readonly string[] }, documentStorageKeys?: string[]): Promise<boolean> {
    return roomFenceTransaction(this.pool, {}, async client => {
      const room = (await client.query("select tenant_id from rooms where room_id=$1 for update", [roomId])).rows[0];
      if (!room) return false;
      if (pluginDeletion && room.tenant_id !== pluginDeletion.tenantId) return false;
      if (pluginDeletion?.cleanedDocumentKeys) {
        const documents = await client.query("select storage_key from room_documents where room_id=$1", [roomId]);
        if (documents.rows.some(row => !pluginDeletion.cleanedDocumentKeys!.includes(row.storage_key))) {
          throw new RoomPluginStorageError("room_plugin_cleanup_pending");
        }
      }
      await preparePostgresRoomPluginRemoval(client, { tenantId: room.tenant_id, roomId }, pluginDeletion?.deletionId);
      // Under the room's FOR UPDATE: a fenced upload has either inserted its row already or will find no room.
      if (documentStorageKeys) documentStorageKeys.push(...(await client.query("select storage_key from room_documents where room_id=$1",
        [roomId])).rows.map(row => row.storage_key as string));
      const result = await client.query("delete from rooms where room_id=$1", [roomId]);
      return (result.rowCount ?? 0) > 0;
    });
  }
  async prepareRoomDocumentCleanup(roomId: string, tenantId: string, deletionId: string): Promise<RoomDocumentRecord[]> {
    return roomFenceTransaction(this.pool, {}, async client => {
      const parent = (await client.query("select tenant_id from rooms where room_id=$1 for update", [roomId])).rows[0];
      if (!parent || parent.tenant_id !== tenantId) throw new RoomPluginStorageError("room_not_found");
      const intent = (await client.query("select deletion_id from room_plugin_state where room_id=$1 and tenant_id=$2", [roomId, tenantId])).rows[0];
      if (intent?.deletion_id !== deletionId) throw new RoomPluginStorageError("room_plugin_cleanup_pending");
      await lockRoomDocumentAssignments(client, roomId);
      const links = await client.query<{ linked_surface_id: string }>("select distinct linked_surface_id from room_documents where room_id=$1 and linked_surface_id is not null", [roomId]);
      await client.query("update room_documents set deleted_at=coalesce(deleted_at,now()),linked_surface_id=null where room_id=$1", [roomId]);
      await advanceDocumentBinding(client, roomId, ...links.rows.map(row => row.linked_surface_id));
      return (await client.query("select * from room_documents where room_id=$1 order by uploaded_at,document_id", [roomId])).rows.map(mapRoomDocumentRow);
    });
  }
  async createRoomInvite(input: Omit<RoomInviteRecord, "inviteId" | "createdAt" | "revokedAt" | "revokedBy"> & { inviteId?: string; createdAt?: string }): Promise<RoomInviteRecord> {
    if (input.protocolVersion === 2) throw new IdentityStorageError("identity_forbidden");
    const invite: RoomInviteRecord = {
      inviteId: input.inviteId ?? crypto.randomUUID(),
      roomId: input.roomId,
      tokenHash: input.tokenHash,
      role: input.role,
      protocolVersion: input.protocolVersion ?? 1,
      waitingRoomEnabled: input.waitingRoomEnabled,
      createdAt: input.createdAt ?? new Date().toISOString(),
      expiresAt: input.expiresAt,
      revokedAt: null,
      createdBy: input.createdBy ?? null,
      revokedBy: null
    };
    await this.pool.query(
      `insert into room_invites (invite_id, room_id, token_hash, role, protocol_version, waiting_room_enabled, created_at, expires_at, created_by) values ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
      [invite.inviteId, invite.roomId, invite.tokenHash, invite.role, invite.protocolVersion, invite.waitingRoomEnabled, invite.createdAt, invite.expiresAt, invite.createdBy]
    );
    return invite;
  }
  async createRoomInviteV2(input: Parameters<Storage["createRoomInviteV2"]>[0]): Promise<RoomInviteRecord> {
    assertV2InviteInput(input, this.identityNow);
    const client = await this.pool.connect();
    try {
      await client.query("begin");
      const room = (await client.query(`select tenant_id,room_id,room_type,status,disabled_at from rooms where room_id=$1 for update`, [input.roomId])).rows[0];
      if (!room || room.status === "disabled" || room.disabled_at) throw new IdentityStorageError("room_blocked");
      const floor = (await client.query("select minimum_protocol from room_identity_protocol_policy where singleton=true for share")).rows[0];
      if (!floor || floor.minimum_protocol < 2) throw new IdentityStorageError("identity_forbidden");
      const authority = (await client.query(`select host_identity_id,owner_identity_id,lifecycle from room_identity_authority_v2
        where tenant_id=$1 and room_id=$2`, [room.tenant_id, input.roomId])).rows[0];
      if (authority?.lifecycle?.endedAt) throw new IdentityStorageError("room_blocked");
      let authorized = input.actor.actorType === "admin-token" && input.actor.role === "admin" && Boolean(input.actor.actorId);
      let currentAssignmentId: string | undefined;
      if (input.actor.actorType === "room-session") {
        const proof = input.actor.proof;
        const identity = (await client.query(`select identity_id,participant_id,auth_epoch,revoked_at from room_identities_v2
          where tenant_id=$1 and room_id=$2 and identity_id=$3`, [room.tenant_id, input.roomId, proof.identityId])).rows[0];
        const active = proof.tenantId === room.tenant_id && proof.roomId === room.room_id && Boolean(identity) && !identity.revoked_at
          && identity.participant_id === proof.participantId && identity.auth_epoch === proof.authEpoch;
        if (active && input.actor.roomAdministratorAssignmentId !== undefined && room.room_type === "personal") {
          currentAssignmentId = (await loadPostgresRoomAdministratorAssignments(client, proof, [proof.identityId])).get(proof.identityId);
        }
        authorized = active && (input.actor.roomAdministratorAssignmentId !== undefined
          || [authority?.host_identity_id, authority?.owner_identity_id].includes(proof.identityId));
      }
      // All waits and authority reads precede the one mutation-time clock sample.
      const at = this.identityNow();
      assertActorSession(input.actor, at);
      if (!authorized) throw new IdentityStorageError("identity_forbidden");
      if (input.actor.actorType === "room-session") assertRoomAdministratorPin(input.actor.roomAdministratorAssignmentId, currentAssignmentId);
      assertV2InviteInput(input, () => at);
      const invite: RoomInviteRecord = {
        inviteId: crypto.randomUUID(), roomId: input.roomId, tokenHash: input.tokenHash, role: input.role,
        protocolVersion: 2, waitingRoomEnabled: input.waitingRoomEnabled, expiresAt: input.expiresAt,
        createdAt: new Date(at).toISOString(), createdBy: input.actor.actorType === "admin-token" ? input.actor.actorId : input.actor.proof.participantId,
        revokedAt: null, revokedBy: null
      };
      await client.query(`insert into room_invites
        (invite_id,room_id,token_hash,role,protocol_version,waiting_room_enabled,created_at,expires_at,created_by)
        values ($1,$2,$3,$4,2,$5,$6,$7,$8)`, [invite.inviteId, invite.roomId, invite.tokenHash,
        invite.role, invite.waitingRoomEnabled, invite.createdAt, invite.expiresAt, invite.createdBy]);
      await client.query("commit");
      return invite;
    } catch (error) { await client.query("rollback"); throw error; }
    finally { client.release(); }
  }
  async listRoomInvites(roomId: string): Promise<RoomInviteRecord[]> {
    const result = await this.effectDatabase.query(`select invite_id, room_id, token_hash, role, protocol_version, waiting_room_enabled, created_at, expires_at, revoked_at, created_by, revoked_by from room_invites where room_id = $1 order by created_at desc`, [roomId]);
    return result.rows.map(mapRoomInviteRow);
  }
  async getRoomInvite(inviteId: string): Promise<RoomInviteRecord | null> {
    const result = await this.pool.query(`select invite_id, room_id, token_hash, role, protocol_version, waiting_room_enabled, created_at, expires_at, revoked_at, created_by, revoked_by from room_invites where invite_id = $1`, [inviteId]);
    return result.rows[0] ? mapRoomInviteRow(result.rows[0]) : null;
  }
  async getRoomInviteByTokenHash(tokenHash: string): Promise<RoomInviteRecord | null> {
    const result = await this.pool.query(`select invite_id, room_id, token_hash, role, protocol_version, waiting_room_enabled, created_at, expires_at, revoked_at, created_by, revoked_by from room_invites where token_hash = $1`, [tokenHash]);
    return result.rows[0] ? mapRoomInviteRow(result.rows[0]) : null;
  }
  async revokeRoomInvite(roomId: string, inviteId: string, revokedAt: string, revokedBy?: string | null): Promise<RoomInviteRecord | null> {
    const result = await this.effectDatabase.query(
      `update room_invites set revoked_by = case when revoked_at is null then $4 else revoked_by end,
        revoked_at = coalesce(revoked_at,$3) where room_id = $1 and invite_id = $2 returning invite_id, room_id, token_hash, role, protocol_version, waiting_room_enabled, created_at, expires_at, revoked_at, created_by, revoked_by`,
      [roomId, inviteId, revokedAt, revokedBy ?? null]
    );
    return result.rows[0] ? mapRoomInviteRow(result.rows[0]) : null;
  }
  async createWaitingRoomRequest(input: Omit<WaitingRoomRequestRecord, "requestId" | "createdAt" | "status" | "decidedAt" | "decidedBy"> & { requestId?: string; createdAt?: string; status?: WaitingRoomRequestRecord["status"] }): Promise<WaitingRoomRequestRecord> {
    const waitingRequest: WaitingRoomRequestRecord = {
      requestId: input.requestId ?? crypto.randomUUID(),
      roomId: input.roomId,
      inviteId: input.inviteId,
      participantId: input.participantId,
      displayName: input.displayName,
      status: input.status ?? "pending",
      createdAt: input.createdAt ?? new Date().toISOString(),
      decidedAt: null,
      decidedBy: null
    };
    const result = await this.pool.query(
      `insert into room_waiting_requests (request_id, room_id, invite_id, participant_id, display_name, status, created_at) values ($1,$2,$3,$4,$5,$6,$7)
       on conflict (invite_id, participant_id) do update set display_name = excluded.display_name
       returning request_id, room_id, invite_id, participant_id, display_name, status, created_at, decided_at, decided_by`,
      [waitingRequest.requestId, waitingRequest.roomId, waitingRequest.inviteId, waitingRequest.participantId, waitingRequest.displayName, waitingRequest.status, waitingRequest.createdAt]
    );
    return mapWaitingRoomRequestRow(result.rows[0]);
  }
  async listWaitingRoomRequests(roomId: string): Promise<WaitingRoomRequestRecord[]> {
    const result = await this.effectDatabase.query(`select request_id, room_id, invite_id, participant_id, display_name, status, created_at, decided_at, decided_by from room_waiting_requests where room_id = $1 order by created_at desc`, [roomId]);
    return result.rows.map(mapWaitingRoomRequestRow);
  }
  async getWaitingRoomRequest(requestId: string): Promise<WaitingRoomRequestRecord | null> {
    const result = await this.effectDatabase.query(`select request_id, room_id, invite_id, participant_id, display_name, status, created_at, decided_at, decided_by from room_waiting_requests where request_id = $1`, [requestId]);
    return result.rows[0] ? mapWaitingRoomRequestRow(result.rows[0]) : null;
  }
  async getWaitingRoomRequestForInviteParticipant(inviteId: string, participantId: string): Promise<WaitingRoomRequestRecord | null> {
    const result = await this.pool.query(`select request_id, room_id, invite_id, participant_id, display_name, status, created_at, decided_at, decided_by from room_waiting_requests where invite_id = $1 and participant_id = $2`, [inviteId, participantId]);
    return result.rows[0] ? mapWaitingRoomRequestRow(result.rows[0]) : null;
  }
  async updateWaitingRoomRequest(roomId: string, requestId: string, input: Partial<Pick<WaitingRoomRequestRecord, "status" | "decidedAt" | "decidedBy">>): Promise<WaitingRoomRequestRecord | null> {
    const v2 = this.effectClient ? this.effectMode === "v2" : await this.identityProtocol.minimum() >= 2;
    const result = await this.effectDatabase.query(
      `update room_waiting_requests set status = coalesce($3, status), decided_at = coalesce($4, decided_at), decided_by = coalesce($5, decided_by) where room_id = $1 and request_id = $2 ${v2 ? "and status='pending'" : ""} returning request_id, room_id, invite_id, participant_id, display_name, status, created_at, decided_at, decided_by`,
      [roomId, requestId, input.status ?? null, input.decidedAt ?? null, input.decidedBy ?? null]
    );
    if (v2 && !result.rows[0]) {
      const current = await this.getWaitingRoomRequest(requestId);
      if (current?.roomId === roomId && current.status !== "pending") {
        if (input.status === current.status) return current;
        throw new Error("waiting_decision_finalized");
      }
    }
    return result.rows[0] ? mapWaitingRoomRequestRow(result.rows[0]) : null;
  }
  async getRoomNote(roomId: string, scope: RoomNoteScope, ownerParticipantId?: string | null): Promise<RoomNoteRecord | null> {
    const result = await this.pool.query(
      `select note_id, room_id, scope, owner_participant_id, content, updated_at, updated_by, deleted_at, deleted_by from room_notes where room_id = $1 and scope = $2 and coalesce(owner_participant_id, '') = coalesce($3, '') limit 1`,
      [roomId, scope, scope === "private" ? ownerParticipantId ?? "" : ""]
    );
    return result.rows[0] ? mapRoomNoteRow(result.rows[0]) : null;
  }
  async upsertRoomNote(input: Pick<RoomNoteRecord, "roomId" | "scope" | "content"> & { ownerParticipantId?: string | null; updatedBy?: string | null }): Promise<RoomNoteRecord> {
    const noteId = roomNoteId(input.roomId, input.scope, input.ownerParticipantId);
    const versionId = crypto.randomUUID();
    const client = this.effectClient ?? await this.pool.connect();
    try {
      if (!this.effectClient) await client.query("begin");
      const result = await client.query(
        `insert into room_notes (note_id, room_id, scope, owner_participant_id, content, updated_at, updated_by, deleted_at, deleted_by)
         values ($1,$2,$3,$4,$5,now(),$6,null,null)
         on conflict (note_id) do update set content = excluded.content, updated_at = now(), updated_by = excluded.updated_by, deleted_at = null, deleted_by = null
         returning note_id, room_id, scope, owner_participant_id, content, updated_at, updated_by, deleted_at, deleted_by`,
        [noteId, input.roomId, input.scope, input.scope === "private" ? input.ownerParticipantId ?? null : null, input.content, input.updatedBy ?? null]
      );
      await client.query(
        `insert into room_note_versions (version_id, note_id, room_id, scope, owner_participant_id, content, action, restored_from_version_id, created_at, created_by)
         values ($1,$2,$3,$4,$5,$6,'save',null,now(),$7)`,
        [versionId, noteId, input.roomId, input.scope, input.scope === "private" ? input.ownerParticipantId ?? null : null, input.content, input.updatedBy ?? null]
      );
      if (!this.effectClient) await client.query("commit");
      return mapRoomNoteRow(result.rows[0]);
    } catch (error) {
      if (!this.effectClient) await client.query("rollback").catch(() => undefined);
      throw error;
    } finally {
      if (!this.effectClient) client.release();
    }
  }
  async deleteRoomNote(roomId: string, scope: RoomNoteScope, ownerParticipantId?: string | null, deletedBy?: string | null): Promise<RoomNoteRecord | null> {
    const noteId = roomNoteId(roomId, scope, ownerParticipantId);
    const versionId = crypto.randomUUID();
    const client = this.effectClient ?? await this.pool.connect();
    try {
      if (!this.effectClient) await client.query("begin");
      const result = await client.query(
        `update room_notes set updated_at = now(), updated_by = $4, deleted_at = now(), deleted_by = $4
         where note_id = $1 and room_id = $2 and scope = $3 and deleted_at is null
         returning note_id, room_id, scope, owner_participant_id, content, updated_at, updated_by, deleted_at, deleted_by`,
        [noteId, roomId, scope, deletedBy ?? null]
      );
      if (!result.rows[0]) {
        if (!this.effectClient) await client.query("rollback");
        return null;
      }
      const note = mapRoomNoteRow(result.rows[0]);
      await client.query(
        `insert into room_note_versions (version_id, note_id, room_id, scope, owner_participant_id, content, action, restored_from_version_id, created_at, created_by)
         values ($1,$2,$3,$4,$5,$6,'delete',null,now(),$7)`,
        [versionId, note.noteId, note.roomId, note.scope, note.ownerParticipantId ?? null, note.content, deletedBy ?? null]
      );
      if (!this.effectClient) await client.query("commit");
      return note;
    } catch (error) {
      if (!this.effectClient) await client.query("rollback").catch(() => undefined);
      throw error;
    } finally {
      if (!this.effectClient) client.release();
    }
  }
  async listRoomNotes(roomId: string, includeDeleted = false): Promise<RoomNoteRecord[]> {
    const result = await this.pool.query(
      `select note_id, room_id, scope, owner_participant_id, content, updated_at, updated_by, deleted_at, deleted_by
       from room_notes
       where room_id = $1 and ($2 = true or deleted_at is null)
       order by updated_at desc`,
      [roomId, includeDeleted]
    );
    return result.rows.map(mapRoomNoteRow);
  }
  async listRoomNoteVersions(roomId: string, scope: RoomNoteScope, ownerParticipantId?: string | null, limit = 20): Promise<RoomNoteVersionRecord[]> {
    const safeLimit = Math.max(1, Math.min(100, Math.floor(limit)));
    const result = await this.pool.query(
      `select version_id, note_id, room_id, scope, owner_participant_id, content, action, restored_from_version_id, created_at, created_by
       from room_note_versions
       where room_id = $1 and scope = $2 and coalesce(owner_participant_id, '') = coalesce($3, '')
       order by created_at desc
       limit $4`,
      [roomId, scope, scope === "private" ? ownerParticipantId ?? "" : "", safeLimit]
    );
    return result.rows.map(mapRoomNoteVersionRow);
  }
  async restoreRoomNoteVersion(roomId: string, scope: RoomNoteScope, ownerParticipantId: string | null | undefined, versionId: string, updatedBy?: string | null): Promise<{ note: RoomNoteRecord; version: RoomNoteVersionRecord } | null> {
    const noteId = roomNoteId(roomId, scope, ownerParticipantId);
    const restoreVersionId = crypto.randomUUID();
    const client = this.effectClient ?? await this.pool.connect();
    try {
      if (!this.effectClient) await client.query("begin");
      const versionResult = await client.query(
        `select version_id, note_id, room_id, scope, owner_participant_id, content, action, restored_from_version_id, created_at, created_by
         from room_note_versions
         where version_id = $1 and room_id = $2 and scope = $3 and coalesce(owner_participant_id, '') = coalesce($4, '')
         limit 1`,
        [versionId, roomId, scope, scope === "private" ? ownerParticipantId ?? "" : ""]
      );
      const source = versionResult.rows[0] ? mapRoomNoteVersionRow(versionResult.rows[0]) : null;
      if (!source) {
        if (!this.effectClient) await client.query("rollback");
        return null;
      }
      const noteResult = await client.query(
        `insert into room_notes (note_id, room_id, scope, owner_participant_id, content, updated_at, updated_by, deleted_at, deleted_by)
         values ($1,$2,$3,$4,$5,now(),$6,null,null)
         on conflict (note_id) do update set content = excluded.content, updated_at = now(), updated_by = excluded.updated_by, deleted_at = null, deleted_by = null
         returning note_id, room_id, scope, owner_participant_id, content, updated_at, updated_by, deleted_at, deleted_by`,
        [noteId, roomId, scope, scope === "private" ? ownerParticipantId ?? null : null, source.content, updatedBy ?? null]
      );
      const restoreResult = await client.query(
        `insert into room_note_versions (version_id, note_id, room_id, scope, owner_participant_id, content, action, restored_from_version_id, created_at, created_by)
         values ($1,$2,$3,$4,$5,$6,'restore',$7,now(),$8)
         returning version_id, note_id, room_id, scope, owner_participant_id, content, action, restored_from_version_id, created_at, created_by`,
        [restoreVersionId, noteId, roomId, scope, scope === "private" ? ownerParticipantId ?? null : null, source.content, source.versionId, updatedBy ?? null]
      );
      if (!this.effectClient) await client.query("commit");
      return { note: mapRoomNoteRow(noteResult.rows[0]), version: mapRoomNoteVersionRow(restoreResult.rows[0]) };
    } catch (error) {
      if (!this.effectClient) await client.query("rollback").catch(() => undefined);
      throw error;
    } finally {
      if (!this.effectClient) client.release();
    }
  }
  async listRoomDocuments(roomId: string, includeDeleted = false): Promise<RoomDocumentRecord[]> {
    const result = await this.pool.query(
      `select document_id, room_id, tenant_id, filename, content_type, size_bytes, storage_key, checksum, uploaded_by, uploaded_at, deleted_at, deleted_by, linked_surface_id, metadata from room_documents where room_id = $1 and ($2 = true or deleted_at is null) order by uploaded_at desc`,
      [roomId, includeDeleted]
    );
    return result.rows.map(mapRoomDocumentRow);
  }
  async getRoomDocument(roomId: string, documentId: string): Promise<RoomDocumentRecord | null> {
    // Inside a room fence the row stays as read until the fence ends: a tombstone or surface change commits only
    // after bytes released on this reading have been sent.
    const result = await this.effectDatabase.query(
      `select document_id, room_id, tenant_id, filename, content_type, size_bytes, storage_key, checksum, uploaded_by, uploaded_at, deleted_at, deleted_by, linked_surface_id, metadata from room_documents where room_id = $1 and document_id = $2 limit 1${this.effectClient ? " for share" : ""}`,
      [roomId, documentId]
    );
    return result.rows[0] ? mapRoomDocumentRow(result.rows[0]) : null;
  }
  async createRoomDocument(input: Omit<RoomDocumentRecord, "uploadedAt" | "deletedAt" | "deletedBy" | "linkedSurfaceId"> & { uploadedAt?: string; linkedSurfaceId?: string | null }): Promise<RoomDocumentRecord> {
    let result;
    const insert = (database: Pool | PoolClient) => database.query(
      `insert into room_documents (document_id, room_id, tenant_id, filename, content_type, size_bytes, storage_key, checksum, uploaded_by, uploaded_at, linked_surface_id, metadata)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,coalesce($10::timestamptz, now()),$11,$12)
       returning document_id, room_id, tenant_id, filename, content_type, size_bytes, storage_key, checksum, uploaded_by, uploaded_at, deleted_at, deleted_by, linked_surface_id, metadata`,
      [input.documentId, input.roomId, input.tenantId, input.filename, input.contentType, input.sizeBytes, input.storageKey, input.checksum, input.uploadedBy ?? null, input.uploadedAt ?? null, input.linkedSurfaceId ?? null, input.metadata ?? {}]
    );
    try {
      result = input.linkedSurfaceId ? await this.inEffectTransaction(async database => {
        await database.query("select 1 from rooms where room_id = $1 for key share", [input.roomId]);
        await lockRoomDocumentAssignments(database, input.roomId);
        const written = await insert(database);
        await advanceDocumentBinding(database, input.roomId, input.linkedSurfaceId!);
        return written;
      }) : await insert(this.effectDatabase);
    } catch (error) {
      // Root/admin calls use implicit autocommit. An unknown write result may
      // already have published the row, just like a lost explicit COMMIT ack.
      if (!this.effectClient && !confirmedRoomWriteRejection(error)) throw new RoomFenceCommitUncertain(error);
      throw error;
    }
    return mapRoomDocumentRow(result.rows[0]);
  }
  async markRoomDocumentDeleted(roomId: string, documentId: string, deletedAt: string, deletedBy?: string | null): Promise<RoomDocumentRecord | null> {
    return this.inEffectTransaction(async database => {
      await database.query("select 1 from rooms where room_id = $1 for key share", [roomId]);
      await lockRoomDocumentAssignments(database, roomId);
      const target = (await database.query(`select linked_surface_id from room_documents
        where room_id = $1 and document_id = $2 and deleted_at is null for update`, [roomId, documentId])).rows[0];
      if (!target) return null;
      const result = await database.query(
        `update room_documents set deleted_at = $3, deleted_by = $4, linked_surface_id = null where room_id = $1 and document_id = $2 and deleted_at is null returning *`,
        [roomId, documentId, deletedAt, deletedBy ?? null]
      );
      await advanceDocumentBinding(database, roomId, target.linked_surface_id);
      return result.rows[0] ? mapRoomDocumentRow(result.rows[0]) : null;
    });
  }
  async updateRoomDocumentSurface(roomId: string, documentId: string, linkedSurfaceId: string | null): Promise<RoomDocumentRecord | null> {
    return this.inEffectTransaction(async database => {
      // Assignments in one room serialize, so two documents never share a surface. As in Memory, a missing or deleted
      // target changes nothing; locking it orders a concurrent tombstone, which must not unlink the document being shown.
      await database.query("select 1 from rooms where room_id = $1 for key share", [roomId]);
      await lockRoomDocumentAssignments(database, roomId);
      const target = await database.query("select linked_surface_id from room_documents where room_id = $1 and document_id = $2 and deleted_at is null for update",
        [roomId, documentId]);
      if (!target.rowCount) return null;
      if (linkedSurfaceId) await rejectLegacyBindAfterCleanup(database, roomId, linkedSurfaceId);
      const result = await database.query(
        `with cleared as (
           update room_documents set linked_surface_id = null, metadata = metadata || jsonb_build_object($4::text, $5::text)
           where room_id = $1 and document_id <> $2 and linked_surface_id = $3 and $3 is not null
         )
         update room_documents set linked_surface_id = $3, metadata = metadata || jsonb_build_object($4::text, $6::text)
         where room_id = $1 and document_id = $2 and deleted_at is null returning *`,
        [roomId, documentId, linkedSurfaceId, documentAssignmentKey, crypto.randomUUID(), crypto.randomUUID()]
      );
      await advanceDocumentBinding(database, roomId, target.rows[0].linked_surface_id, linkedSurfaceId);
      return result.rows[0] ? mapRoomDocumentRow(result.rows[0]) : null;
    });
  }
  applyDocumentSurfaceGuard(input: SurfaceGuardInput): Promise<SurfaceGuardResult> {
    return this.effectClient
      ? applyDocumentSurfaceGuard(this.effectClient, input)
      : roomFenceTransaction(this.pool, {}, client => applyDocumentSurfaceGuard(client, input));
  }
  readSurfaceHandlerGeneration() { return readSurfaceHandlerGeneration(this.pool); }
  activateSurfaceHandler(observedGeneration: string, instanceId: string) {
    return activateSurfaceHandler(this.pool, observedGeneration, instanceId);
  }
  markSurfaceChanges(input: Parameters<typeof markSurfaceChanges>[1]) { return markSurfaceChanges(this.pool, input, this.effectClient); }
  /** The fence's transaction, or a short own one for an administrator's unfenced effect. */
  private async inEffectTransaction<T>(work: (database: PoolClient) => Promise<T>): Promise<T> {
    if (this.effectClient) return work(this.effectClient);
    const client = await this.pool.connect();
    try {
      await client.query("begin");
      const result = await work(client);
      await client.query("commit");
      return result;
    } catch (error) { await client.query("rollback").catch(() => undefined); throw error; }
    finally { client.release(); }
  }
  async createAsset(input: Partial<AssetRecord>): Promise<AssetRecord> {
    const asset = {
      assetId: input.assetId ?? crypto.randomUUID(),
      tenantId: input.tenantId ?? "demo-tenant",
      kind: input.kind ?? "logo",
      url: input.url ?? "/assets/demo/placeholder.glb",
      validationStatus: input.validationStatus ?? "validated",
      processedUrl: input.processedUrl ?? input.url ?? "/assets/demo/placeholder.glb"
    };
    await this.pool.query(`insert into assets (asset_id, tenant_id, kind, url, validation_status, processed_url) values ($1,$2,$3,$4,$5,$6)`, [asset.assetId, asset.tenantId, asset.kind, asset.url, asset.validationStatus, asset.processedUrl]);
    return asset;
  }
  async updateAsset(assetId: string, input: Partial<AssetRecord>): Promise<AssetRecord | null> {
    const existing = await this.pool.query(`select asset_id, tenant_id, kind, url, validation_status, processed_url from assets where asset_id = $1`, [assetId]);
    const row = existing.rows[0];
    if (!row) return null;
    const updated = {
      assetId,
      tenantId: input.tenantId ?? row.tenant_id,
      kind: input.kind ?? row.kind,
      url: input.url ?? row.url,
      validationStatus: input.validationStatus ?? row.validation_status,
      processedUrl: input.processedUrl ?? row.processed_url ?? row.url
    };
    await this.pool.query(`update assets set tenant_id = $2, kind = $3, url = $4, validation_status = $5, processed_url = $6 where asset_id = $1`, [assetId, updated.tenantId, updated.kind, updated.url, updated.validationStatus, updated.processedUrl]);
    return updated;
  }
  async deleteAsset(assetId: string): Promise<boolean> {
    const rooms = await this.pool.query(`select 1 from rooms where asset_ids @> $1::jsonb limit 1`, [JSON.stringify([assetId])]);
    if (rooms.rows[0]) return false;
    const result = await this.pool.query(`delete from assets where asset_id = $1`, [assetId]);
    return (result.rowCount ?? 0) > 0;
  }
  async addDiagnostic(roomId: string, payload: RuntimeDiagnosticRecord): Promise<void> {
    await this.effectDatabase.query(`insert into runtime_diagnostics (room_id, payload) values ($1,$2::jsonb)`, [roomId, JSON.stringify(payload)]);
    await this.effectDatabase.query(`delete from runtime_diagnostics where id in (select id from runtime_diagnostics where room_id = $1 order by id desc offset 200)`, [roomId]);
  }
  async getDiagnostics(roomId: string): Promise<RuntimeDiagnosticRecord[]> {
    const result = await this.pool.query(`select payload from runtime_diagnostics where room_id = $1 order by id asc`, [roomId]);
    return result.rows.map((row: { payload: RuntimeDiagnosticRecord }) => row.payload);
  }
  async addXrTelemetry(roomId: string, participantId: string, payload: Record<string, unknown>): Promise<void> {
    await this.effectDatabase.query(`insert into xr_telemetry (room_id, participant_id, payload) values ($1,$2,$3::jsonb)`, [roomId, participantId, JSON.stringify(payload)]);
    await this.effectDatabase.query(`delete from xr_telemetry where id in (select id from xr_telemetry where room_id = $1 order by id desc offset ${XR_TELEMETRY_EVENT_LIMIT})`, [roomId]);
  }
  async getXrTelemetry(roomId: string): Promise<XrTelemetryEventRecord[]> {
    const result = await this.pool.query(`select participant_id, payload, created_at from xr_telemetry where room_id = $1 order by id asc`, [roomId]);
    return result.rows.map((row: { participant_id: string; payload: Record<string, unknown>; created_at: string }) => ({
      participantId: row.participant_id,
      payload: row.payload,
      createdAt: new Date(row.created_at).toISOString()
    }));
  }
  async listSceneBundles(): Promise<SceneBundleRecord[]> {
    const result = await this.pool.query(`select distinct on (bundle_id) bundle_id, storage_key, public_url, checksum, size_bytes, schema_version, entry_scene, preview_url, created_by, content_type, provider, version, status, is_current, created_at from scene_bundles order by bundle_id, is_current desc, created_at desc`);
    return result.rows.map((row: { bundle_id: string; storage_key: string; public_url: string; checksum: string | null; size_bytes: string | number | null; schema_version: number | null; entry_scene: string | null; preview_url: string | null; created_by: string | null; content_type: string; provider: SceneBundleRecord["provider"]; version: string; status: SceneBundleRecord["status"]; is_current: boolean; created_at: string }) => ({
      bundleId: row.bundle_id,
      storageKey: row.storage_key,
      publicUrl: row.public_url,
      checksum: row.checksum ?? undefined,
      sizeBytes: row.size_bytes == null ? undefined : Number(row.size_bytes),
      schemaVersion: row.schema_version ?? undefined,
      entryScene: row.entry_scene ?? undefined,
      previewUrl: row.preview_url ?? undefined,
      createdBy: row.created_by ?? undefined,
      contentType: row.content_type,
      provider: row.provider,
      version: row.version,
      status: row.status,
      isCurrent: row.is_current,
      createdAt: new Date(row.created_at).toISOString()
    }));
  }
  async getSceneBundle(bundleId: string): Promise<SceneBundleRecord | null> {
    const result = await this.pool.query(`select bundle_id, storage_key, public_url, checksum, size_bytes, schema_version, entry_scene, preview_url, created_by, content_type, provider, version, status, is_current, created_at from scene_bundles where bundle_id = $1 order by is_current desc, created_at desc limit 1`, [bundleId]);
    const row = result.rows[0];
    return row ? {
      bundleId: row.bundle_id,
      storageKey: row.storage_key,
      publicUrl: row.public_url,
      checksum: row.checksum ?? undefined,
      sizeBytes: row.size_bytes == null ? undefined : Number(row.size_bytes),
      schemaVersion: row.schema_version ?? undefined,
      entryScene: row.entry_scene ?? undefined,
      previewUrl: row.preview_url ?? undefined,
      createdBy: row.created_by ?? undefined,
      contentType: row.content_type,
      provider: row.provider,
      version: row.version,
      status: row.status,
      isCurrent: row.is_current,
      createdAt: new Date(row.created_at).toISOString()
    } : null;
  }
  async createSceneBundle(input: SceneBundleCreateInput & { publicUrl: string; provider: SceneBundleRecord["provider"] }): Promise<SceneBundleRecord> {
    const existingVersion = await this.pool.query(`select 1 from scene_bundles where bundle_id = $1 and version = $2 limit 1`, [input.bundleId ?? null, input.version ?? "v1"]);
    if (existingVersion.rows[0] && input.bundleId) {
      throw new Error("scene_bundle_version_conflict");
    }
    const record: SceneBundleRecord = {
      bundleId: input.bundleId ?? crypto.randomUUID(),
      storageKey: input.storageKey,
      publicUrl: input.publicUrl,
      checksum: input.checksum,
      sizeBytes: input.sizeBytes,
      schemaVersion: input.schemaVersion,
      entryScene: input.entryScene,
      previewUrl: input.previewUrl,
      createdBy: input.createdBy,
      contentType: input.contentType ?? "application/json",
      provider: input.provider,
      version: input.version ?? "v1",
      status: "active",
      isCurrent: true,
      createdAt: new Date().toISOString()
    };
    await this.pool.query(`update scene_bundles set is_current = false where bundle_id = $1`, [record.bundleId]);
    await this.pool.query(
      `insert into scene_bundles (bundle_id, storage_key, public_url, checksum, size_bytes, schema_version, entry_scene, preview_url, created_by, content_type, provider, version, status, is_current, created_at) values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)` ,
      [record.bundleId, record.storageKey, record.publicUrl, record.checksum ?? null, record.sizeBytes ?? null, record.schemaVersion ?? null, record.entryScene ?? null, record.previewUrl ?? null, record.createdBy ?? null, record.contentType, record.provider, record.version, record.status, record.isCurrent, record.createdAt]
    );
    return record;
  }
  async updateSceneBundle(bundleId: string, input: SceneBundleUpdateInput): Promise<SceneBundleRecord | null> {
    const existing = input.version
      ? (await this.listSceneBundleVersions(bundleId)).find((item) => item.version === input.version) ?? null
      : await this.getSceneBundle(bundleId);
    if (!existing) return null;
    const updated: SceneBundleRecord = {
      ...existing,
      storageKey: input.storageKey ?? existing.storageKey,
      publicUrl: input.publicUrl ?? existing.publicUrl,
      checksum: input.checksum ?? existing.checksum,
      sizeBytes: input.sizeBytes ?? existing.sizeBytes,
      schemaVersion: input.schemaVersion ?? existing.schemaVersion,
      entryScene: input.entryScene ?? existing.entryScene,
      previewUrl: input.previewUrl ?? existing.previewUrl,
      createdBy: input.createdBy ?? existing.createdBy,
      contentType: input.contentType ?? existing.contentType,
      provider: input.provider ?? existing.provider,
      version: input.version ?? existing.version,
      status: input.status ?? existing.status ?? "active",
      isCurrent: input.isCurrent ?? existing.isCurrent ?? true
    };
    if (updated.isCurrent) {
      await this.pool.query(`update scene_bundles set is_current = false where bundle_id = $1 and version <> $2`, [bundleId, existing.version]);
    }
    await this.pool.query(
      `update scene_bundles set storage_key = $3, public_url = $4, checksum = $5, size_bytes = $6, schema_version = $7, entry_scene = $8, preview_url = $9, created_by = $10, content_type = $11, provider = $12, status = $13, is_current = $14 where bundle_id = $1 and version = $2`,
      [bundleId, existing.version, updated.storageKey, updated.publicUrl, updated.checksum ?? null, updated.sizeBytes ?? null, updated.schemaVersion ?? null, updated.entryScene ?? null, updated.previewUrl ?? null, updated.createdBy ?? null, updated.contentType, updated.provider, updated.status ?? "active", updated.isCurrent ?? true]
    );
    return updated;
  }
  async listSceneBundleVersions(bundleId: string): Promise<SceneBundleRecord[]> {
    const result = await this.pool.query(`select bundle_id, storage_key, public_url, checksum, size_bytes, schema_version, entry_scene, preview_url, created_by, content_type, provider, version, status, is_current, created_at from scene_bundles where bundle_id = $1 order by created_at desc`, [bundleId]);
    return result.rows.map((row: { bundle_id: string; storage_key: string; public_url: string; checksum: string | null; size_bytes: string | number | null; schema_version: number | null; entry_scene: string | null; preview_url: string | null; created_by: string | null; content_type: string; provider: SceneBundleRecord["provider"]; version: string; status: SceneBundleRecord["status"]; is_current: boolean; created_at: string }) => ({
      bundleId: row.bundle_id,
      storageKey: row.storage_key,
      publicUrl: row.public_url,
      checksum: row.checksum ?? undefined,
      sizeBytes: row.size_bytes == null ? undefined : Number(row.size_bytes),
      schemaVersion: row.schema_version ?? undefined,
      entryScene: row.entry_scene ?? undefined,
      previewUrl: row.preview_url ?? undefined,
      createdBy: row.created_by ?? undefined,
      contentType: row.content_type,
      provider: row.provider,
      version: row.version,
      status: row.status,
      isCurrent: row.is_current,
      createdAt: new Date(row.created_at).toISOString()
    }));
  }
  async setCurrentSceneBundleVersion(bundleId: string, version: string): Promise<SceneBundleRecord | null> {
    const target = await this.pool.query(`select public_url from scene_bundles where bundle_id = $1 and version = $2`, [bundleId, version]);
    if (!target.rows[0]) return null;
    await this.pool.query(`update scene_bundles set is_current = (version = $2) where bundle_id = $1`, [bundleId, version]);
    return this.getSceneBundle(bundleId);
  }
  async getIntegrationTenant(tenantId: string): Promise<IntegrationTenantRecord | null> {
    const result = await this.pool.query(`select tenant_id, managed_by, display_name, revision, created_at, updated_at from integration_tenants where tenant_id = $1`, [tenantId]);
    const row = result.rows[0];
    return row ? { tenantId: row.tenant_id, managedBy: row.managed_by, displayName: row.display_name, revision: row.revision, createdAt: isoString(row.created_at)!, updatedAt: isoString(row.updated_at)! } : null;
  }
  async upsertIntegrationTenant(input: { tenantId: string; managedBy: string; displayName: string }): Promise<IntegrationTenantRecord | "tenant_mismatch"> {
    for (let attempt = 0; ; attempt += 1) {
      const client = await this.pool.connect();
      try {
        await client.query("begin");
        const tenant = await client.query(`select 1 from tenants where tenant_id = $1 for update`, [input.tenantId]);
        const managed = await client.query(`select managed_by, display_name from integration_tenants where tenant_id = $1 for update`, [input.tenantId]);
        if (tenant.rows[0] && managed.rows[0]?.managed_by !== input.managedBy) {
          await client.query("rollback");
          return "tenant_mismatch";
        }
        if (!tenant.rows[0]) {
          await client.query(`insert into tenants (tenant_id, name) values ($1,$2)`, [input.tenantId, input.displayName]);
          await client.query(`insert into integration_tenants (tenant_id, managed_by, display_name) values ($1,$2,$3)`, [input.tenantId, input.managedBy, input.displayName]);
        } else if (managed.rows[0].display_name !== input.displayName) {
          await client.query(`update tenants set name = $2 where tenant_id = $1`, [input.tenantId, input.displayName]);
          await client.query(`update integration_tenants set display_name = $2, revision = revision + 1, updated_at = now() where tenant_id = $1`, [input.tenantId, input.displayName]);
        }
        await client.query("commit");
      } catch (error) {
        await client.query("rollback").catch(() => undefined);
        // A concurrent first upsert inserted the tenant; the retry sees it under the row lock.
        if (isUniqueViolation(error) && attempt === 0) continue;
        throw error;
      } finally {
        client.release();
      }
      return (await this.getIntegrationTenant(input.tenantId))!;
    }
  }
  async registerPrivateSceneVersion(v: PrivateSceneVersion) {
    const {rows}=await this.pool.query(`insert into integration_private_versions(tenant_id,bundle_id,version,version_id,record)
      values ($1,$2,$3,$4,$5::jsonb) on conflict (tenant_id,bundle_id,version) do nothing returning record`,
      [v.tenantId,v.bundleId,v.version,v.bundleVersionId,JSON.stringify(v)]);
    if (rows[0]) return rows[0].record as PrivateSceneVersion;
    const existing=await this.pool.query("select record from integration_private_versions where tenant_id=$1 and bundle_id=$2 and version=$3",[v.tenantId,v.bundleId,v.version]);
    const record=existing.rows[0]?.record as PrivateSceneVersion|undefined;
    return record?.contentHash===v.contentHash ? record : null;
  }
  async getPrivateSceneVersion(tenantId:string,id:string) {
    return (await this.pool.query("select record from integration_private_versions where tenant_id=$1 and version_id=$2",[tenantId,id])).rows[0]?.record as PrivateSceneVersion ?? null;
  }
  async publishPrivateScene(roomId: string, id: string, expected: string | null, op: string) {
    try {
      const result = await this.pool.query(`with active_room as materialized (
        select room_id,tenant_id from integration_rooms where room_id=$1 and status='active' and kind='custom' for update
      )
      update integration_private_room_versions binding
        set version_id=next.version_id, content_hash=next.record->>'contentHash', published=true, publish_operation=$4
      from active_room r, integration_private_versions next, integration_private_versions previous
      where binding.room_id=r.room_id and next.tenant_id=r.tenant_id and next.version_id=$2
        and previous.tenant_id=r.tenant_id and previous.version_id=binding.version_id and previous.bundle_id=next.bundle_id
        and ((binding.published and binding.version_id=$2 and binding.publish_operation=$4)
          or ($3::uuid is null and not binding.published and binding.version_id=$2)
          or ($3::uuid is not null and binding.published and binding.version_id=$3))`,
      [roomId,id,expected,op]);
      return result.rowCount === 1;
    } catch (error) {
      // The binding is unique within the tenant, including concurrent creates.
      if (isUniqueViolation(error)) return false;
      throw error;
    }
  }
  private async insertPrivateRoom(client:PoolClient,input:Partial<RoomRecord>,managed:ManagedRoomCreateInput) {
    const r=customRoomMetadata(input,managed);
    // This parent is deliberately not active in the public catalogue. Custom room creation is authorized
    // against a tenant version, not by selecting or overriding any template from that catalogue.
    await client.query(`insert into templates(template_id,label,asset_slots,status) values($1,$2,'[]','deprecated') on conflict do nothing`,[r.templateId,customFormat.label]);
    await this.ensureTemplateVersion(client,customFormat);
    await client.query("update templates set current_version=$2 where template_id=$1 and current_version is null",[r.templateId,r.templateVersion]);
    const result=await client.query(`insert into rooms(room_id,tenant_id,template_id,template_version,template_snapshot,name,room_type,visibility,
      guest_allowed,features,asset_ids,theme,avatar_config,session_control,personal_state)
      select $1,$2,$3,$4,$5,$6,'personal','private',false,$7,'[]',$8,$9,$10,'{}'
      from integration_private_versions v join templates t on t.template_id=$3
      where v.tenant_id=$2 and v.version_id=$11 and t.status='deprecated' and t.current_version=$4`,
      [r.roomId,r.tenantId,r.templateId,r.templateVersion,r.templateSnapshot,r.name,r.features,r.theme,r.avatarConfig,r.sessionControl,managed.customVersion!.bundleVersionId]);
    if (result.rowCount!==1) throw new Error("invalid_custom_binding");
    return r;
  }
  async createManagedRoom(input: Partial<RoomRecord>, managed: ManagedRoomCreateInput): Promise<RoomRecord> {
    const client = await this.pool.connect();
    let roomId: string;
    try {
      await client.query("begin");
      // A managed personal room is owned by managed.ownerSubject through grants, never by a participant id string.
      const room = managed.kind==="custom" ? await this.insertPrivateRoom(client,input,managed) : await this.insertRoom(input, client, { allowUnownedPersonal: managed.ownerSubject != null });
      roomId = room.roomId;
      await client.query(
        `insert into integration_rooms (room_id, tenant_id, managed_by, kind, status, access_until, grace_seconds, revision, owner_subject, last_operation_id,
                                        demo_policy_id, max_participants, idle_timeout_seconds, features, media_modes)
         values ($1,$2,$3,$4,'active',$5,$6,0,$7,$8,$9,$10,$11,$12::jsonb,$13::jsonb)`,
        [room.roomId, room.tenantId, managed.managedBy, managed.kind, managed.accessUntil, managed.graceSeconds, managed.ownerSubject ?? null, managed.operationId,
          managed.demoPolicyId ?? null, managed.maxParticipants ?? null, managed.idleTimeoutSeconds ?? null,
          managed.features ? JSON.stringify(managed.features) : null,
          managed.kind === "custom" ? JSON.stringify(DEFAULT_PRIVATE_ROOM_MEDIA_MODES) : null]
      );
      if (managed.customVersion) await client.query(`insert into integration_private_room_versions(room_id,tenant_id,version_id,content_hash)
        values($1,$2,$3,$4)`,[roomId,room.tenantId,managed.customVersion.bundleVersionId,managed.customVersion.contentHash]);
      await client.query("commit");
    } catch (error) {
      await client.query("rollback").catch(() => undefined);
      if (isUniqueViolation(error)) throw new Error("managed_room_exists");
      throw error;
    } finally {
      client.release();
    }
    const created = await this.getRoom(roomId);
    if (!created) throw new Error("managed_room_not_found_after_commit");
    return created;
  }
  async updateManagedRoomAccess(roomId: string, expectedRevision: number, patch: ManagedRoomAccessPatch, operationId: string): Promise<RoomRecord | "revision_mismatch" | "room_closed" | null> {
    return roomFenceTransaction(this.pool, {}, async client => {
      if (patch.mediaModes || patch.remoteBrowserUrlPolicy !== undefined || patch.guestAccess !== undefined) {
        // Serialize with document effects and keep visibility stable through a browser policy update.
        await client.query("select 1 from rooms where room_id=$1 for update", [roomId]);
      }
      return this.applyManagedRoomAccess(client, roomId, expectedRevision, patch, operationId);
    });
  }

  private async applyManagedRoomAccess(client: PoolClient, roomId: string, expectedRevision: number, patch: ManagedRoomAccessPatch,
    operationId: string): Promise<RoomRecord | "revision_mismatch" | "room_closed" | null> {
    const result = await client.query(
      `update integration_rooms
            set access_until = coalesce($3::timestamptz, access_until), grace_seconds = coalesce($4::integer, grace_seconds),
                status = coalesce($5::text, status), media_modes = coalesce($7::jsonb, media_modes),
                guest_access = coalesce($8::text, guest_access),
                revision = revision + 1, last_operation_id = $6, updated_at = now(),
                -- A pause or access renewal after expiration opens a new media epoch.
                rotate_requested_at = case
                  when ($3::timestamptz is not null or $4::integer is not null or $5::text is not null)
                    and (coalesce($5::text, status) = 'paused' or access_until + grace_seconds * interval '1 second' <= now())
                  then now() else rotate_requested_at end
          where room_id = $1 and revision = $2 and status <> 'closed'`,
      [roomId, expectedRevision, patch.accessUntil ?? null, patch.graceSeconds ?? null, patch.status ?? null, operationId,
        patch.mediaModes ? JSON.stringify(patch.mediaModes) : null, patch.guestAccess ?? null]
    );
    if ((result.rowCount ?? 0) === 0) {
      const existing = await client.query<{ status: string }>("select status from integration_rooms where room_id = $1", [roomId]);
      if (!existing.rows[0]) return null;
      return existing.rows[0].status === "closed" ? "room_closed" : "revision_mismatch";
    }
    const room = await this.getRoomFrom(client, roomId);
    if (patch.guestAccess !== undefined) {
      if (room?.managed?.kind !== "custom") throw new Error("room_guest_access_not_supported");
      // The same integration room lock is held by issue and exchange. The durable enforcer finishes
      // revoking the guest identities and retiring their media access after the transaction commits.
      await client.query(
        `update integration_grants
              set revoked_at = now(), revoke_reason = 'guest_access_changed', revision = revision + 1,
                  last_operation_id = $3, updated_at = now()
            where room_id = $1 and role = 'guest' and revoked_at is null
              and not (($2 in ('invite', 'public') and purpose = 'invite') or ($2 = 'public' and purpose = 'visit'))`,
        [roomId, patch.guestAccess, operationId]
      );
    }
    if (patch.remoteBrowserUrlPolicy === undefined) return room;
    if (!room || !roomSupportsRemoteBrowserUrlPolicy(room)) throw new Error("room_remote_browser_url_policy_not_supported");
    const policy = patch.remoteBrowserUrlPolicy === "public-https" ? patch.remoteBrowserUrlPolicy : null;
    await client.query("update rooms set remote_browser_url_policy = $2 where room_id = $1", [roomId, policy]);
    if (policy) room.remoteBrowserUrlPolicy = policy;
    else delete room.remoteBrowserUrlPolicy;
    return room;
  }
  beginIntegrationOperation(input: IntegrationOperationStart): Promise<{ created: boolean; operation: IntegrationOperationRecord }> { return this.integrationOperations.begin(input); }
  claimIntegrationOperation(operationId: string, leaseSeconds: number): Promise<IntegrationOperationRecord | null> { return this.integrationOperations.claim(operationId, leaseSeconds); }
  completeIntegrationOperation(operationId: string, outcome: IntegrationOperationOutcome): Promise<IntegrationOperationRecord | null> { return this.integrationOperations.complete(operationId, outcome); }
  releaseIntegrationOperation(operationId: string): Promise<void> { return this.integrationOperations.release(operationId); }
  getIntegrationOperation(principal: string, operationId: string): Promise<IntegrationOperationRecord | null> { return this.integrationOperations.get(principal, operationId); }
  findIntegrationOperation(principal: string, idempotencyKey: string): Promise<IntegrationOperationRecord | null> { return this.integrationOperations.find(principal, idempotencyKey); }
  recordIntegrationAssertion(principal: string, jti: string, expiresAt: string): Promise<boolean> { return this.integrationOperations.recordAssertion(principal, jti, expiresAt); }
  closeManagedRoom(roomId: string, expectedRevision: number, reason: string | null, operationId: string | null): Promise<RoomRecord | "revision_mismatch" | null> { return this.managedRooms.closeManagedRoom(roomId, expectedRevision, reason, operationId); }
  issueManagedRoomGrant(input: ManagedRoomGrantInput): Promise<ManagedRoomGrantIssueResult> { return this.managedRooms.issueManagedRoomGrant(input); }
  getManagedRoomGrant(grantId: string): Promise<ManagedRoomGrantRecord | null> { return this.managedRooms.getManagedRoomGrant(grantId); }
  revokeManagedRoomGrant(grantId: string, reason: string | null, operationId: string): Promise<ManagedRoomGrantRecord | null> { return this.managedRooms.revokeManagedRoomGrant(grantId, reason, operationId); }
  consumeManagedRoomGrant(roomId: string, codeHash: string, administratorCodeHash?: string): Promise<ManagedRoomGrantConsumeResult> {
    return this.managedRooms.consumeManagedRoomGrant(roomId, codeHash, administratorCodeHash);
  }
  releaseManagedRoomGrantUse(grantId: string): Promise<void> { return this.managedRooms.releaseManagedRoomGrantUse(grantId); }
  recordManagedRoomGrantIdentity(grantId: string, identityId: string): Promise<void> { return this.managedRooms.recordManagedRoomGrantIdentity(grantId, identityId); }
  requestManagedRoomRotation(roomId: string): Promise<void> { return this.managedRooms.requestManagedRoomRotation(roomId); }
  listIncompleteManagedGrantRevocations(): Promise<ManagedRoomGrantRecord[]> { return this.managedRooms.listIncompleteManagedGrantRevocations(); }
  listIncompleteManagedAccountRevocations(roomId: string, subject: string): Promise<ManagedRoomGrantRecord[]> { return this.managedRooms.listIncompleteManagedAccountRevocations(roomId, subject); }
  completeManagedGrantRevocation(grantId: string): Promise<void> { return this.managedRooms.completeManagedGrantRevocation(grantId); }
  listManagedRoomGrantIdentities(grantId: string): Promise<string[]> { return this.managedRooms.listManagedRoomGrantIdentities(grantId); }
  listManagedRoomsForEnforcement(): Promise<ManagedRoomEnforcementRecord[]> { return this.managedRooms.listManagedRoomsForEnforcement(); }
  rotateManagedRoomEpoch(roomId: string, expectedEpoch: string, enforcedBlock: ManagedRoomBlockReason | null): Promise<string | null> { return this.managedRooms.rotateManagedRoomEpoch(roomId, expectedEpoch, enforcedBlock); }
  setManagedRoomEnforcedBlock(roomId: string, enforcedBlock: ManagedRoomBlockReason | null): Promise<void> { return this.managedRooms.setManagedRoomEnforcedBlock(roomId, enforcedBlock); }
  completeRetiredManagedRoomEpoch(roomId: string, epoch: string): Promise<void> { return this.managedRooms.completeRetiredManagedRoomEpoch(roomId, epoch); }
  recordManagedRoomActivity(activity: ManagedRoomActivity[]): Promise<void> { return this.managedRooms.recordManagedRoomActivity(activity); }
  getIntegrationUsage(tenantId: string, day: string): Promise<{ participantSeconds: number; updatedAt: string | null }> { return this.managedRooms.getIntegrationUsage(tenantId, day); }
  withManagedRoomEnforcerLock(fn: () => Promise<void>): Promise<boolean> { return this.managedRooms.withManagedRoomEnforcerLock(fn); }
}

export async function createStorage(): Promise<Storage> {
  if (!process.env.POSTGRES_URL) {
    return new MemoryStorage();
  }

  const pool = new Pool({ connectionString: process.env.POSTGRES_URL });
  const storage = new PostgresStorage(pool);
  await initPostgresStorageWithRetry(storage, {
    onRetry: (error, attempt, maxAttempts, retryDelayMs) => {
      const message = error instanceof Error ? error.message : String(error);
      console.warn(`postgres storage init failed on attempt ${attempt}/${maxAttempts}; retrying in ${retryDelayMs}ms: ${message}`);
    }
  });
  return storage;
}
