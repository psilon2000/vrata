import type { PresenceState, RuntimeRoomAdministratorRoster, RuntimeSessionControlResponse, fetchRoomAdministrators, fetchRoomSessionControl } from "./index.js";
import type { createRuntimeDebugState } from "./runtime-debug-state.js";
import { mergePresenceSources } from "./presence-sources.js";
import { canManageRoomControls, canTransferRoomOwnership, staleAuthorityResponse } from "./room-owner-controls.js";
import { parseAuthorityRevision, parseAuthoritySlots, parseParticipantAuthority, participantAuthorityKey, type AuthoritySlots, type ParticipantAuthorityProjection } from "./participant-authority.js";
import type { RoomAccessDebugState, RoomPermission, RoomRole } from "@vrata/shared-types";
import { meetingDisplayName, participantActions, type HostAction, type MeetingPeopleAuthority } from "./meeting/meeting-people.js";
import { renderText, t, type LocalizedText } from "./i18n/i18n.js";

type RuntimeDebugState = ReturnType<typeof createRuntimeDebugState>;
type Button = Pick<HTMLButtonElement, "disabled" | "hidden" | "addEventListener">;

const MANAGED_ROOM_BLOCKS = new Set(["room_closed", "access_expired", "room_paused"]);

function isManagedRoomBlock(error: unknown): error is { reason: string } {
  return typeof error === "object" && error !== null && error instanceof Error && error.name === "RuntimeAccessError"
    && MANAGED_ROOM_BLOCKS.has((error as { reason?: string }).reason ?? "");
}

export interface HostControlElements {
  hostControlsEl: Pick<HTMLElement, "hidden">;
  hostControlsStatusEl: Pick<HTMLElement, "textContent">;
  hostPeopleStatusEl?: Pick<HTMLElement, "textContent">;
  presenterLineEl: Pick<HTMLElement, "textContent">;
  lockRoomButton: Button;
  unlockRoomButton: Button;
  endSessionButton: Button;
}

export interface HostControlsContext extends HostControlElements {
  apiBaseUrl: string;
  roomId: string;
  readonly participantId: string;
  readonly roomStateAccessToken: string;
  readonly runtimeFlags: { hostControlsEnabled: boolean };
  readonly latestRealtimeParticipants: PresenceState[];
  readonly latestFallbackParticipants: PresenceState[];
  readonly controlsActive?: boolean;
  readonly sessionControlBlocked: boolean;
  readonly activeIdentityProtocolVersion: 2 | null;
  debugState: {
    access: Pick<RuntimeDebugState["access"], "canManageRoomSession"> & { role?: RoomRole; permissions?: RoomPermission[] };
    hostControls: RuntimeDebugState["hostControls"];
    personalRoom: Pick<RuntimeDebugState["personalRoom"], "roomType" | "isOwner" | "ownerParticipantId">;
  };
  fetchRoomSessionControl: typeof fetchRoomSessionControl;
  fetchRoomAdministrators?: typeof fetchRoomAdministrators;
  applyAccessDebug(access: NonNullable<RuntimeSessionControlResponse["access"]>, token: string, expiresInSeconds?: number): void;
  applyAuthorityAccess(access: RoomAccessDebugState): void;
  disableRuntimeForSessionBlock(reason: string): void;
  onAuthorityChanged?(): void;
  /** Unverified change hint for the plugin runtime refresh; never plugin authority. */
  onPluginBindingsRevision?(revision: unknown): void;
}

export const SESSION_CONTROL_REFRESH_INTERVAL_MS = 1000;

export function createHostControlsRuntime(context: HostControlsContext) {
  const {
    apiBaseUrl, roomId, hostControlsEl,
    hostControlsStatusEl, presenterLineEl,
    lockRoomButton, unlockRoomButton, endSessionButton,
    fetchRoomSessionControl, applyAccessDebug, applyAuthorityAccess, disableRuntimeForSessionBlock
  } = context;
  // These values belong to this session controller. External runtime
  // state stays live through context getters, including across awaits.
  let latestSessionControl: RuntimeSessionControlResponse["state"] | null = null;
  let blockedRemovalTargets = new Set<string>();
  let ownerTransferAvailable = true;
  let hostControlActionInFlight = false;
  let sessionControlRefreshInFlight = false;
  let lastSessionControlRefreshAtMs = 0;
  let latestIdentityAuthorityRevision: number | null = null;
  let latestAuthoritySlots: AuthoritySlots | undefined;
  let latestAccessKey: string | null = null;
  let latestAccessRevision: number | null = null;
  let latestAdministratorRevision: number | null = null;
  let latestAccessAdministratorRevision: number | null = null;
  let isRoomAdministrator = false;
  let rosterAvailable = false;
  let administratorRoster: RuntimeRoomAdministratorRoster | null = null;
  let rosterRefreshInFlight = false;
  let controlEpoch = 0;
  let refreshAfterAction = false;
  let notification: string | LocalizedText | null = null;
  const knownNames = new Map<string, string>();
  let latestControlKey: string | null = null;
  let ownerProjectionKnown = false;
  let mediaSynchronizationPending = false;
  let refreshStarted = 0, refreshFinished = 0, lastRefreshStartedAtMs = 0, lastRefreshFinishedAtMs = 0;
  let lastRefreshOutcome: "idle" | "pending" | "applied" | "ignored" | "failed" = "idle";
  let realtimePresence = new Set<string>();
  let fallbackPresence = new Set<string>();
  // Local observation order only. Neither source identifies a connection generation for a participant.
  let presenceRevision = 0;

  function beginFallbackPresence() {
    const revision = presenceRevision;
    return (people: readonly PresenceState[]) => {
      if (revision === presenceRevision) fallbackPresence = new Set(people.map(person => person.participantId));
    };
  }

  function invalidateFallbackPresence() {
    presenceRevision++;
    fallbackPresence.clear();
  }

  function observeRealtimePresence(people: readonly PresenceState[]) {
    const next = new Set(people.map(person => person.participantId));
    if ([...realtimePresence].some(id => !next.has(id))) invalidateFallbackPresence();
    realtimePresence = next;
  }

  function resetCommandPresence() {
    realtimePresence.clear();
    invalidateFallbackPresence();
    renderHostControls();
  }

  const sameBinding = (participantId: string, protocol: 2 | null) => !context.sessionControlBlocked
    && context.controlsActive !== false
    && context.participantId === participantId && context.activeIdentityProtocolVersion === protocol;

  function projectOwner(payload: RuntimeSessionControlResponse, projection?: ParticipantAuthorityProjection): void {
    if (context.activeIdentityProtocolVersion !== 2 || context.debugState.personalRoom.roomType !== "personal") return;
    if ("ownerParticipantId" in payload) {
      ownerProjectionKnown = true;
      context.debugState.personalRoom.ownerParticipantId = payload.ownerParticipantId ?? null;
      context.debugState.personalRoom.isOwner = payload.ownerParticipantId === context.participantId;
    } else if (projection) {
      context.debugState.personalRoom.isOwner = projection.isOwner;
      if (projection.isOwner) { context.debugState.personalRoom.ownerParticipantId = projection.participantId; ownerProjectionKnown = true; }
      else if (context.debugState.personalRoom.ownerParticipantId === projection.participantId) context.debugState.personalRoom.ownerParticipantId = null;
    }
  }

  function canManageHostControls(): boolean {
    return !context.sessionControlBlocked && context.controlsActive !== false && canManageRoomControls({ enabled: context.runtimeFlags.hostControlsEnabled,
      canManageSession: context.debugState.access.canManageRoomSession === true || isRoomAdministrator,
      identityProtocolVersion: context.activeIdentityProtocolVersion,
      roomType: context.debugState.personalRoom.roomType, isOwner: context.debugState.personalRoom.isOwner });
  }

  function currentVisibleParticipants(): PresenceState[] {
    return mergePresenceSources(context.latestRealtimeParticipants, context.latestFallbackParticipants)
      .sort((left, right) => (meetingDisplayName(left.displayName) ?? t("nav.personFallback")).localeCompare(meetingDisplayName(right.displayName) ?? t("nav.personFallback")));
  }

  function peopleAuthority(): MeetingPeopleAuthority {
    return { identityProtocolVersion: context.activeIdentityProtocolVersion, stateKnown: latestSessionControl !== null,
      selfRole: context.debugState.access.role ?? null,
      selfIsRoomAdministrator: isRoomAdministrator,
      hostParticipantId: latestSessionControl?.hostParticipantId ?? null,
      presenterParticipantId: latestSessionControl?.presenterParticipantId ?? null,
      ownerParticipantId: context.activeIdentityProtocolVersion === 2 && context.debugState.personalRoom.roomType === "personal" && ownerProjectionKnown ? context.debugState.personalRoom.ownerParticipantId ?? null : null,
      slots: latestAuthoritySlots };
  }

  function participantName(participantId: string, participants: PresenceState[]): string {
    const slot = latestAuthoritySlots && Object.values(latestAuthoritySlots).find(slot => slot?.participantId === participantId);
    return meetingDisplayName(slot?.displayName) ?? meetingDisplayName(participants.find(person => person.participantId === participantId)?.displayName)
      ?? meetingDisplayName(currentRoster()?.items.find(item => item.participantId === participantId)?.displayName)
      ?? knownNames.get(participantId) ?? t("nav.personFallback");
  }

  function presenceSource(target: string) {
    if (realtimePresence.has(target)) return "realtime";
    return fallbackPresence.has(target) ? "fallback" : null;
  }

  function canViewRoster(): boolean {
    return rosterAvailable && canManageHostControls() && context.debugState.personalRoom.isOwner
      && !latestSessionControl?.endedAt && Boolean(context.roomStateAccessToken);
  }

  function currentRoster() {
    return canViewRoster() && administratorRoster && !staleAuthorityResponse(latestAdministratorRevision, administratorRoster.revision)
      ? administratorRoster : null;
  }

  function canEndSession(): boolean {
    return context.activeIdentityProtocolVersion !== 2 || context.debugState.personalRoom.roomType !== "personal"
      || context.debugState.personalRoom.isOwner || isRoomAdministrator;
  }

  function canRunCommand(action: HostAction, target: string | null): boolean {
    const state = latestSessionControl;
    if (!state || !canManageHostControls() || state.endedAt || hostControlActionInFlight || !context.roomStateAccessToken) return false;
    const self = context.participantId;
    const present = target !== null && presenceSource(target) !== null;
    const mayGiveRole = !(target && isRoomAdministrator && context.debugState.access.role !== "host"
      && !context.debugState.personalRoom.isOwner && (target === self || blockedRemovalTargets.has(target)));
    switch (action) {
      case "lock": return !state.lockedAt;
      case "unlock": return Boolean(state.lockedAt);
      case "end": return canEndSession();
      case "remove-participant": return present && target !== self
        && (context.activeIdentityProtocolVersion !== 2 || target !== context.debugState.personalRoom.ownerParticipantId
          && !blockedRemovalTargets.has(target));
      case "transfer-host": return present && mayGiveRole && target !== state.hostParticipantId;
      case "transfer-owner":
        return canTransferRoomOwnership({ controlsVisible: ownerTransferAvailable, identityProtocolVersion: context.activeIdentityProtocolVersion,
          roomType: context.debugState.personalRoom.roomType, isOwner: context.debugState.personalRoom.isOwner,
          selectedParticipantId: target ?? "", localParticipantId: self, selectedIsPresent: present,
          authorityRevision: latestIdentityAuthorityRevision, actionInFlight: false });
      case "grant-presenter": return present && mayGiveRole && target !== state.presenterParticipantId
        && (context.activeIdentityProtocolVersion !== 2 || target !== state.hostParticipantId);
      case "revoke-presenter": return target !== null && target === state.presenterParticipantId;
      case "assign-room-administrator": {
        const roster = currentRoster();
        return Boolean(roster && present && target !== self && !roster.items.some(item => item.participantId === target));
      }
      case "revoke-room-administrator": return currentRoster()?.items.some(item => item.participantId === target) === true;
    }
  }

  function commandSnapshot(action: HostAction, target: string | null) {
    if (!canRunCommand(action, target)) return null;
    const authorityRevision = latestIdentityAuthorityRevision;
    const roster = action === "assign-room-administrator" || action === "revoke-room-administrator" ? currentRoster() : null;
    const assignmentId = roster?.items.find(item => item.participantId === target)?.assignmentId;
    const key = JSON.stringify([roomId, context.participantId, context.activeIdentityProtocolVersion, action, target, authorityRevision,
      context.debugState.access.role, context.debugState.access.canManageRoomSession,
      [...(context.debugState.access.permissions ?? [])].sort(), context.debugState.personalRoom.isOwner, latestControlKey,
      action !== "revoke-room-administrator" && target !== null ? presenceSource(target) : null,
      isRoomAdministrator, isRoomAdministrator || roster ? latestAdministratorRevision : null, roster?.revision, assignmentId]);
    return { key, authorityRevision, administratorRevision: roster?.revision, assignmentId, presenterId: latestSessionControl?.presenterParticipantId ?? null };
  }

  function participantCommands(target: string) {
    return participantActions.filter(action => canRunCommand(action, target));
  }

  function offlinePresenter() {
    const target = latestSessionControl?.presenterParticipantId;
    return target && !presenceSource(target) ? { participantId: target, displayName: participantName(target, currentVisibleParticipants()) } : null;
  }

  function renderHostControls(statusMessage?: string | LocalizedText): void {
    if (statusMessage !== undefined) notification = statusMessage;
    const participantId = context.participantId;
    const participants = currentVisibleParticipants();
    for (const person of participants) {
      const name = meetingDisplayName(person.displayName);
      if (name) { knownNames.delete(person.participantId); knownNames.set(person.participantId, name); }
    }
    while (knownNames.size > 256) knownNames.delete(knownNames.keys().next().value!);
    const visible = canManageHostControls() && latestSessionControl?.endedAt == null;
    hostControlsEl.hidden = !visible;
    context.debugState.hostControls.enabled = context.runtimeFlags.hostControlsEnabled;
    context.debugState.hostControls.visible = visible;
    context.debugState.hostControls.locked = Boolean(latestSessionControl?.lockedAt);
    context.debugState.hostControls.ended = Boolean(latestSessionControl?.endedAt);
    context.debugState.hostControls.hostParticipantId = latestSessionControl?.hostParticipantId ?? null;
    context.debugState.hostControls.presenterParticipantId = latestSessionControl?.presenterParticipantId ?? null;
    const presenterParticipantId = latestSessionControl?.presenterParticipantId ?? null;
    presenterLineEl.textContent = presenterParticipantId
      ? t(presenceSource(presenterParticipantId) ? "people.presenter" : "people.presenterOffline", { name: participantName(presenterParticipantId, participants) })
      : t("people.noPresenter");
    if (notification !== null || visible) {
      const text = notification === null ? t(latestSessionControl?.lockedAt ? "people.roomLocked" : "people.roomOpen") : renderText(notification);
      const status = text + (mediaSynchronizationPending ? ` ${t("people.syncPending")}` : "");
      if (hostControlsStatusEl.textContent !== status) hostControlsStatusEl.textContent = status;
      context.debugState.hostControls.status = status;
    }
    const peopleStatus = notification === null ? "" : hostControlsStatusEl.textContent;
    if (context.hostPeopleStatusEl && context.hostPeopleStatusEl.textContent !== peopleStatus) context.hostPeopleStatusEl.textContent = peopleStatus;
    lockRoomButton.disabled = !canRunCommand("lock", null);
    unlockRoomButton.disabled = !canRunCommand("unlock", null);
    endSessionButton.hidden = !canEndSession();
    endSessionButton.disabled = !canRunCommand("end", null);
    context.onAuthorityChanged?.();
  }

  function applySessionControlResponse(payload: RuntimeSessionControlResponse, statusMessage?: string | LocalizedText): boolean {
    if (context.sessionControlBlocked) return false;
    const v2 = context.activeIdentityProtocolVersion === 2;
    const revision = payload.authorityRevision ?? payload.revision;
    if (v2 && parseAuthorityRevision(revision) === null) return false;
    if (v2 && payload.participant && payload.participant.participantId !== context.participantId) return false;
    if (payload.participant?.status === "blocked" && payload.participant.reason) {
      latestSessionControl = payload.state;
      disableRuntimeForSessionBlock(payload.participant.reason);
      return true;
    }
    if (staleAuthorityResponse(latestIdentityAuthorityRevision, revision)) return false;
    const projection = v2 && payload.participant ? parseParticipantAuthority(payload.participant, revision, context.participantId) : null;
    const administratorRevision = parseAuthorityRevision(payload.roomAdministratorRevision);
    const slots = v2 ? parseAuthoritySlots(payload.slots) : undefined;
    if (v2 && (payload.participant && !projection || slots === null
      || "ownerParticipantId" in payload && payload.ownerParticipantId !== null
        && (typeof payload.ownerParticipantId !== "string" || !payload.ownerParticipantId.length || payload.ownerParticipantId.length > 200))) return false;
    if (projection && "ownerParticipantId" in payload && projection.isOwner !== (payload.ownerParticipantId === projection.participantId)) return false;
    if (projection && !canAcceptAccess(projection, administratorRevision)) return false;
    const controlKey = JSON.stringify([Boolean(payload.state.lockedAt), Boolean(payload.state.endedAt), payload.state.hostParticipantId ?? null,
      payload.state.presenterParticipantId ?? null, "ownerParticipantId" in payload ? payload.ownerParticipantId : context.debugState.personalRoom.ownerParticipantId ?? null]);
    if (statusMessage === undefined && !hostControlActionInFlight && latestControlKey !== controlKey) notification = null;
    latestControlKey = controlKey;
    if (payload.mediaScreenReconciliation) {
      mediaSynchronizationPending = payload.mediaScreenReconciliation.state !== "observed"
        || payload.mediaScreenReconciliation.desiredVersion?.authorityRevision !== revision;
    }
    if (revision !== undefined && Number.isSafeInteger(revision) && revision >= 0) latestIdentityAuthorityRevision = revision;
    latestSessionControl = payload.state;
    if (slots) latestAuthoritySlots = slots;
    projectOwner(payload, projection ?? undefined);
    if (projection) {
      blockedRemovalTargets = new Set(Array.isArray(payload.removeProtectedParticipantIds) ? payload.removeProtectedParticipantIds : []);
      ownerTransferAvailable = payload.canTransferRoomOwnership !== false;
      const changed = acceptAccess(projection, administratorRevision);
      rosterAvailable = payload.canManageRoomAdministrators === true && projection.isOwner && administratorRevision !== null;
      if (changed) applyAuthorityAccess(projection.access);
    } else if (!v2 && payload.access && payload.token) {
      applyAccessDebug(payload.access, payload.token, payload.expiresInSeconds);
    }
    if (v2 && context.onPluginBindingsRevision) {
      try { context.onPluginBindingsRevision(payload.pluginBindingsRevision); } catch { /* A plugin hint never blocks session control. */ }
    }
    if (!canViewRoster()) administratorRoster = null;
    renderHostControls(statusMessage);
    return true;
  }

  function canAcceptAccess(projection: ParticipantAuthorityProjection, administratorRevision: number | null): boolean {
    if (administratorRevision === null ? latestAdministratorRevision !== null || projection.isRoomAdministrator
      : staleAuthorityResponse(latestAdministratorRevision, administratorRevision)) return false;
    return latestAccessRevision !== projection.revision || latestAccessAdministratorRevision !== administratorRevision
      || latestAccessKey === null || latestAccessKey === participantAuthorityKey(projection);
  }

  function acceptAccess(projection: ParticipantAuthorityProjection, administratorRevision: number | null): boolean {
    const key = participantAuthorityKey(projection);
    const changed = key !== latestAccessKey;
    latestAccessRevision = projection.revision;
    latestAccessAdministratorRevision = latestAdministratorRevision = administratorRevision;
    latestAccessKey = key;
    isRoomAdministrator = projection.isRoomAdministrator;
    return changed;
  }

  async function refreshAdministratorRoster(): Promise<void> {
    const list = context.fetchRoomAdministrators;
    if (!list || rosterRefreshInFlight || !canViewRoster() || currentRoster()) return;
    rosterRefreshInFlight = true;
    const participantId = context.participantId, protocol = context.activeIdentityProtocolVersion, epoch = controlEpoch;
    try {
      const roster = await list(apiBaseUrl, roomId, context.roomStateAccessToken);
      if (sameBinding(participantId, protocol) && epoch === controlEpoch && canViewRoster()
        && !staleAuthorityResponse(latestAdministratorRevision, roster.revision)) {
        administratorRoster = roster;
        renderHostControls();
      }
    } catch (error) {
      console.warn("room_administrator_roster_refresh_failed", error);
    } finally {
      rosterRefreshInFlight = false;
    }
  }

  async function refreshSessionControl(force = false): Promise<void> {
    const nowMs = Date.now();
    if (context.sessionControlBlocked || (!context.runtimeFlags.hostControlsEnabled && context.activeIdentityProtocolVersion !== 2) || !context.roomStateAccessToken || sessionControlRefreshInFlight || (!force && nowMs - lastSessionControlRefreshAtMs < SESSION_CONTROL_REFRESH_INTERVAL_MS)) {
      return;
    }
    sessionControlRefreshInFlight = true;
    refreshStarted++; lastRefreshStartedAtMs = nowMs; lastRefreshOutcome = "pending";
    lastSessionControlRefreshAtMs = nowMs;
    const participantId = context.participantId, protocol = context.activeIdentityProtocolVersion, epoch = controlEpoch;
    try {
      const payload = await fetchRoomSessionControl(apiBaseUrl, roomId, context.roomStateAccessToken);
      lastRefreshOutcome = sameBinding(participantId, protocol) && epoch === controlEpoch && applySessionControlResponse(payload) ? "applied" : "ignored";
      if (lastRefreshOutcome === "applied") void refreshAdministratorRoster();
    } catch (error) {
      lastRefreshOutcome = "failed";
      if (isManagedRoomBlock(error) && sameBinding(participantId, protocol)) {
        lastRefreshOutcome = "applied";
        disableRuntimeForSessionBlock(error.reason);
      } else console.warn("session_control_refresh_failed", error);
    } finally {
      sessionControlRefreshInFlight = false;
      refreshFinished++; lastRefreshFinishedAtMs = Date.now();
      if (refreshAfterAction && !context.sessionControlBlocked) { refreshAfterAction = false; void refreshSessionControl(true); }
    }
  }

  async function runHostControlAction(action: () => Promise<RuntimeSessionControlResponse | { roomAdministratorRevision: number }>,
    statusMessage: string | LocalizedText): Promise<void> {
    if (hostControlActionInFlight || context.sessionControlBlocked) {
      return;
    }
    hostControlActionInFlight = true;
    controlEpoch++;
    const participantId = context.participantId, protocol = context.activeIdentityProtocolVersion;
    let refreshNeeded = false;
    renderHostControls({ key: "people.applying" });
    try {
      const payload = await action();
      if (sameBinding(participantId, protocol)) {
        if ("state" in payload) {
          if (!applySessionControlResponse(payload, statusMessage) && !context.sessionControlBlocked) renderHostControls({ key: "people.verifying" });
        } else {
          latestAdministratorRevision = Math.max(latestAdministratorRevision ?? 0, payload.roomAdministratorRevision);
          administratorRoster = null;
          renderHostControls(statusMessage);
        }
        refreshNeeded = protocol === 2;
      }
    } catch (error) {
      if (!sameBinding(participantId, protocol)) return;
      console.error(error);
      renderHostControls({ key: "people.unconfirmed" });
      refreshNeeded = protocol === 2 && sameBinding(participantId, protocol);
    } finally {
      controlEpoch++;
      hostControlActionInFlight = false;
      renderHostControls();
      if (refreshNeeded && sameBinding(participantId, protocol)) {
        if (sessionControlRefreshInFlight) refreshAfterAction = true;
        else void refreshSessionControl(true);
      }
    }
  }

  function observeAdmissionRevision(revision: unknown, source: {
    participantId?: string; access: RoomAccessDebugState; isOwner?: boolean; guestWhiteboardDraw?: boolean;
    isRoomAdministrator?: boolean; roomAdministratorRevision?: number;
  }): RoomAccessDebugState | undefined {
    const parsed = parseAuthorityRevision(revision);
    if (parsed === null || !source.access.role) return;
    return acceptRenewedAuthority({ participantId: source.participantId, role: source.access.role,
      permissions: source.access.permissions, guestWhiteboardDraw: source.guestWhiteboardDraw,
      isOwner: source.isOwner === true, isRoomAdministrator: source.isRoomAdministrator,
      roomAdministratorRevision: source.roomAdministratorRevision, authorityRevision: parsed }) ?? undefined;
  }

  function acceptRenewedAuthority(value: { participantId?: string; role: RoomRole; permissions: RoomPermission[];
    isOwner?: boolean; authorityRevision?: number; guestWhiteboardDraw?: boolean;
    isRoomAdministrator?: boolean; roomAdministratorRevision?: number }): RoomAccessDebugState | null {
    if (context.activeIdentityProtocolVersion !== 2 || context.sessionControlBlocked) return null;
    const projection = parseParticipantAuthority({ ...value, status: "active" }, value.authorityRevision, context.participantId);
    const administratorRevision = parseAuthorityRevision(value.roomAdministratorRevision);
    if (!projection || staleAuthorityResponse(latestIdentityAuthorityRevision, projection.revision) || !canAcceptAccess(projection, administratorRevision)) return null;
    latestIdentityAuthorityRevision = projection.revision;
    acceptAccess(projection, administratorRevision);
    projectOwner({ state: latestSessionControl ?? {} }, projection);
    return projection.access;
  }

  return { renderHostControls, refreshSessionControl, runHostControlAction, canManageHostControls,
    refreshDiagnostics: () => ({ started: refreshStarted, finished: refreshFinished, inFlight: sessionControlRefreshInFlight,
      lastStartedAtMs: lastRefreshStartedAtMs, lastFinishedAtMs: lastRefreshFinishedAtMs, outcome: lastRefreshOutcome,
      enabled: context.runtimeFlags.hostControlsEnabled, blocked: context.sessionControlBlocked, hasCredential: Boolean(context.roomStateAccessToken) }),
    authorityRevision: () => latestIdentityAuthorityRevision, authoritySlots: () => latestAuthoritySlots, peopleAuthority,
    commandSnapshot, participantCommands, offlinePresenter, beginFallbackPresence, observeRealtimePresence, resetCommandPresence,
    isRoomAdministrator: () => isRoomAdministrator,
    roomAdministratorAuthorityKey: () => isRoomAdministrator ? latestAdministratorRevision : null,
    roomAdministrators: () => currentRoster()?.items ?? [],
    participantLabel: (participantId: string) => participantName(participantId, currentVisibleParticipants()),
    observeAdmissionRevision, acceptRenewedAuthority };
}
