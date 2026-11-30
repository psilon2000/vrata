import { hasRoomPermission } from "@vrata/shared-types";
import type * as RuntimeApi from "./index.js";
import { nextNotesSaveState, parseSafeMarkdown, type NotesSaveState } from "./notes.js";
import type { createRuntimeDebugState } from "./runtime-debug-state.js";
import { t, renderText, type LocalizedText, type MessageKey } from "./i18n/i18n.js";

export interface NotesRuntimeState {
  activeNotesScope: RuntimeApi.RuntimeNoteScope;
  notesSaveState: NotesSaveState;
  notesLastSavedContent: string;
  notesLastUpdatedAt: string | null;
  notesLoadSeq: number;
  notesSaveSeq: number;
  notesAutosaveTimer: number | null;
  notesVersions: RuntimeApi.RuntimeNoteVersionRecord[];
  notesHistoryLoading: boolean;
  notesExportInFlight: boolean;
}

export function createNotesRuntimeState(activeNotesScope: RuntimeApi.RuntimeNoteScope): NotesRuntimeState {
  return {
    activeNotesScope,
    notesSaveState: "idle",
    notesLastSavedContent: "",
    notesLastUpdatedAt: null,
    notesLoadSeq: 0,
    notesSaveSeq: 0,
    notesAutosaveTimer: null,
    notesVersions: [],
    notesHistoryLoading: false,
    notesExportInFlight: false
  };
}

export interface NotesRuntimeElements {
  notesPanelEl: HTMLDivElement;
  notesScopeSelect: HTMLSelectElement;
  notesEditor: HTMLTextAreaElement;
  notesRetrySaveButton: HTMLButtonElement;
  notesStatusEl: HTMLDivElement;
  notesPreviewEl: HTMLDivElement;
  notesVersionSelect: HTMLSelectElement;
  notesRestoreVersionButton: HTMLButtonElement;
  notesExportMarkdownButton: HTMLButtonElement;
  notesExportJsonButton: HTMLButtonElement;
  notesExportRoomJsonButton: HTMLButtonElement;
}

export interface NotesRuntimeContext {
  state: NotesRuntimeState;
  elements: NotesRuntimeElements;
  api: Pick<typeof RuntimeApi,
    | "fetchRoomNote"
    | "listRoomNoteVersions"
    | "saveRoomNote"
    | "restoreRoomNoteVersion"
    | "exportRoomNote"
    | "exportRoomNotesArchive"
  >;
  apiBaseUrl: string;
  roomId: string;
  readonly roomStateAccessToken: string;
  isSessionBlocked?: () => boolean;
  preserveDraft?: (draft: { scope: RuntimeApi.RuntimeNoteScope; content: string }) => boolean;
  savedDraft?: (draft: NoteDraft) => void;
  audienceUi?: { audience: HTMLElement; history: HTMLElement; warning: HTMLElement };
  readonly runtimeFlags: { notesEnabled: boolean };
  debugState: {
    access: Pick<ReturnType<typeof createRuntimeDebugState>["access"], "permissions">;
    notes: ReturnType<typeof createRuntimeDebugState>["notes"];
  };
  downloadBlob: (blob: Blob, filename: string) => void;
}

export interface NoteDraft {
  scope: RuntimeApi.RuntimeNoteScope;
  content: string;
}

// Read replaceable permissions, feature flags and session tokens when each operation runs.
export function createNotesRuntime(context: NotesRuntimeContext) {
  const { state, apiBaseUrl, roomId, debugState, downloadBlob } = context;
  const {
    notesPanelEl,
    notesScopeSelect,
    notesEditor,
    notesRetrySaveButton,
    notesStatusEl,
    notesPreviewEl,
    notesVersionSelect,
    notesRestoreVersionButton,
    notesExportMarkdownButton,
    notesExportJsonButton,
    notesExportRoomJsonButton
  } = context.elements;
  const {
    fetchRoomNote,
    listRoomNoteVersions,
    saveRoomNote,
    restoreRoomNoteVersion,
    exportRoomNote,
    exportRoomNotesArchive
  } = context.api;
  let generation = 0;
  let editorScope: RuntimeApi.RuntimeNoteScope | null = null;
  let changingScope = false;
  let saving: { draft: NoteDraft; finished: Promise<void> } | null = null;
  let saveUnconfirmed = false;
  let autosavePaused = false;
  let autosaveDeferred = false;
  let status: LocalizedText = { key: "notes.loading" };
  const unsavedFailures = new Set<NoteDraft["scope"]>();
  const scopeLabel = (scope: NoteDraft["scope"]) => t(scope === "private" ? "nav.notesPrivate" : "nav.notesShared");

  function showStatus(message: MessageKey, params?: LocalizedText["params"]) {
    status = { key: message, params };
    setStatusText(renderText(status));
  }

  function setStatusText(message: string) {
    if (notesStatusEl.textContent !== message) notesStatusEl.textContent = message;
  }

  function renderWarning() {
    const warning = context.audienceUi?.warning;
    if (!warning) return;
    const message = [...unsavedFailures].map(scope => t("notes.notSaved", { scope: scopeLabel(scope) })).join(" ");
    if (warning.textContent !== message) warning.textContent = message;
    warning.hidden = !message;
  }

  function currentDraft(): NoteDraft {
    return { scope: editorScope ?? state.activeNotesScope, content: notesEditor.value };
  }

  function matchesDraft(left: NoteDraft, right: NoteDraft): boolean {
    return left.scope === right.scope && left.content === right.content;
  }

  function getUnsavedNote(): NoteDraft | null {
    const draft = currentDraft();
    // The editor may have reverted to the last saved text while a different write is in flight.
    return saveUnconfirmed || draft.content !== state.notesLastSavedContent || (saving && !matchesDraft(saving.draft, draft)) ? draft : null;
  }

  function pauseNotesAutosave(): (resume: boolean) => void {
    autosavePaused = true;
    autosaveDeferred = state.notesAutosaveTimer !== null;
    if (state.notesAutosaveTimer !== null) window.clearTimeout(state.notesAutosaveTimer);
    state.notesAutosaveTimer = null;
    return resume => {
      autosavePaused = false;
      if (resume && autosaveDeferred && getUnsavedNote()) scheduleNotesAutosave();
      autosaveDeferred = false;
    };
  }

  async function changeNotesScope(scope: RuntimeApi.RuntimeNoteScope): Promise<boolean> {
    if (changingScope || !canViewNotes()) return false;
    changingScope = true;
    notesScopeSelect.disabled = true;
    notesScopeSelect.value = state.activeNotesScope;
    const currentGeneration = generation;
    try {
      // Settle edits under the editor's original scope before loading another.
      // A denied save leaves the original editor available for draft recovery.
      if (state.notesAutosaveTimer !== null) window.clearTimeout(state.notesAutosaveTimer);
      state.notesAutosaveTimer = null;
      if (getUnsavedNote() && canEditNotes()) await saveActiveNote();
      if (currentGeneration !== generation || !canViewNotes()) return false;
      const unsaved = getUnsavedNote();
      if (unsaved && !context.preserveDraft?.(unsaved)) {
        setNotesSaveState("save_failed", "notes.switchFailed", "unsaved_scope_changes");
        return false;
      }
      cancelPendingNotes();
      state.activeNotesScope = scope;
      notesScopeSelect.value = scope;
      state.notesVersions = [];
      notesEditor.value = "";
      editorScope = null;
      state.notesLastSavedContent = "";
      state.notesLastUpdatedAt = null;
      saveUnconfirmed = false;
      notesPreviewEl.replaceChildren();
      await loadActiveNote();
      return editorScope === scope && state.activeNotesScope === scope;
    } finally {
      changingScope = false;
      notesScopeSelect.value = state.activeNotesScope;
      syncNotesAccessUi();
    }
  }

  function cancelPendingNotes(): void {
    generation++;
    state.notesLoadSeq++;
    state.notesSaveSeq++;
    if (state.notesAutosaveTimer !== null) window.clearTimeout(state.notesAutosaveTimer);
    state.notesAutosaveTimer = null;
    state.notesHistoryLoading = false;
    state.notesExportInFlight = false;
  }

  function clearNotesSession(): void {
    cancelPendingNotes();
    saving = null;
    editorScope = null;
    saveUnconfirmed = false;
    unsavedFailures.clear();
    notesEditor.value = "";
    notesPreviewEl.replaceChildren();
    Object.assign(state, { notesSaveState: "idle", notesLastSavedContent: "", notesLastUpdatedAt: null, notesVersions: [] });
    debugState.notes.contentLength = 0;
    debugState.notes.updatedAt = null;
    notesRetrySaveButton.hidden = true;
    showStatus("notes.loading");
    syncNotesAccessUi();
  }

  function canViewNotes(): boolean {
    return !context.isSessionBlocked?.() && context.runtimeFlags.notesEnabled && hasRoomPermission(debugState.access.permissions, "notes.view");
  }

  function canEditNotes(): boolean {
    if (!canViewNotes() || (editorScope !== null && editorScope !== state.activeNotesScope)) return false;
    return state.activeNotesScope === "private" || hasRoomPermission(debugState.access.permissions, "notes.edit");
  }

  function setNotesSaveState(event: Parameters<typeof nextNotesSaveState>[1], message: MessageKey, errorCode: string | null = null): void {
    state.notesSaveState = nextNotesSaveState(state.notesSaveState, event);
    showStatus(message);
    notesRetrySaveButton.hidden = state.notesSaveState !== "failed";
    debugState.notes = {
      enabled: context.runtimeFlags.notesEnabled,
      scope: state.activeNotesScope,
      saveState: state.notesSaveState,
      canEdit: canEditNotes(),
      contentLength: notesEditor.value.length,
      versionCount: state.notesVersions.length,
      exportInFlight: state.notesExportInFlight,
      updatedAt: state.notesLastUpdatedAt,
      errorCode
    };
  }

  function renderNotesPreview(): void {
    const blocks = parseSafeMarkdown(notesEditor.value);
    const children: Node[] = [];
    let list: HTMLUListElement | null = null;

    const flushList = (): void => {
      if (list) {
        children.push(list);
        list = null;
      }
    };

    for (const block of blocks) {
      if (block.type !== "listItem") flushList();
      if (block.type === "heading") {
        const heading = document.createElement(`h${block.level}`);
        heading.textContent = block.text;
        children.push(heading);
      } else if (block.type === "paragraph") {
        const paragraph = document.createElement("p");
        paragraph.textContent = block.text;
        children.push(paragraph);
      } else if (block.type === "listItem") {
        list ??= document.createElement("ul");
        const item = document.createElement("li");
        item.textContent = block.text;
        list.append(item);
      } else {
        const code = document.createElement("pre");
        code.textContent = block.text;
        children.push(code);
      }
    }
    flushList();

    if (children.length === 0) {
      const placeholder = document.createElement("p");
      placeholder.setAttribute("data-i18n", "notes.empty");
      placeholder.textContent = t("notes.empty");
      children.push(placeholder);
    }
    notesPreviewEl.replaceChildren(...children);
    debugState.notes.contentLength = notesEditor.value.length;
  }

  function renderNotesHistoryUi(): void {
    const visible = context.runtimeFlags.notesEnabled && canViewNotes();
    const selectedVersionId = notesVersionSelect.value;
    notesVersionSelect.replaceChildren(
      ...(state.notesVersions.length > 0
        ? state.notesVersions.map((version, index) => {
          const option = document.createElement("option");
          option.value = version.versionId;
          const action = { restore: "notes.restored", save: "notes.changed", delete: "notes.deleted" } as const;
          option.textContent = `${t(index === 0 ? "notes.current" : "notes.version", { number: state.notesVersions.length - index })} - ${t(action[version.action] ?? "notes.changed")} - ${new Date(version.createdAt).toLocaleString()}`;
          option.selected = version.versionId === selectedVersionId;
          return option;
        })
        : [new Option(t("notes.noVersions"), "")])
    );
    if (selectedVersionId && state.notesVersions.some((version) => version.versionId === selectedVersionId)) {
      notesVersionSelect.value = selectedVersionId;
    }
    notesVersionSelect.disabled = !visible || state.notesHistoryLoading || state.notesVersions.length === 0;
    notesRestoreVersionButton.disabled = !visible || !canEditNotes() || state.notesHistoryLoading || state.notesVersions.length === 0;
    notesExportMarkdownButton.disabled = !visible || state.notesExportInFlight;
    notesExportJsonButton.disabled = !visible || state.notesExportInFlight;
    notesExportRoomJsonButton.disabled = !visible || state.notesExportInFlight;
    debugState.notes.versionCount = state.notesVersions.length;
    debugState.notes.exportInFlight = state.notesExportInFlight;
  }

  function syncNotesAccessUi(): void {
    const visible = context.runtimeFlags.notesEnabled && canViewNotes();
    const draft = getUnsavedNote();
    if (!canEditNotes() && draft && !context.isSessionBlocked?.() && !unsavedFailures.has(draft.scope)) {
      unsavedFailures.add(draft.scope);
      context.preserveDraft?.(draft);
    }
    notesPanelEl.hidden = !visible;
    notesEditor.disabled = !visible || !canEditNotes() || state.notesSaveState === "loading" || editorScope === null;
    notesScopeSelect.disabled = changingScope || !visible || state.notesSaveState === "loading";
    setStatusText(!visible ? t(context.runtimeFlags.notesEnabled ? "notes.permission" : "notes.disabled")
      : !canEditNotes() && state.notesSaveState !== "failed" ? t("notes.readOnly") : renderText(status));
    if (context.audienceUi) {
      const scope = scopeLabel(state.activeNotesScope);
      context.audienceUi.audience.textContent = t(state.activeNotesScope === "private" ? "notes.privateAudience" : "notes.sharedAudience");
      context.audienceUi.history.textContent = t("notes.history", { scope });
      notesRestoreVersionButton.textContent = t("notes.restore", { scope });
      notesExportMarkdownButton.textContent = t("notes.export", { scope, format: "Markdown" });
      notesExportJsonButton.textContent = t("notes.export", { scope, format: "JSON" });
    }
    renderWarning();
    debugState.notes.enabled = context.runtimeFlags.notesEnabled;
    debugState.notes.canEdit = canEditNotes();
    renderNotesHistoryUi();
  }

  function notesErrorCode(error: unknown): string {
    const message = error instanceof Error ? error.message : String(error);
    return message.split(":").slice(0, 3).join(":") || "notes_error";
  }

  async function loadActiveNote(): Promise<void> {
    if (!context.runtimeFlags.notesEnabled || !canViewNotes()) {
      syncNotesAccessUi();
      return;
    }
    const loadSeq = ++state.notesLoadSeq;
    const loadingScope = state.activeNotesScope;
    setNotesSaveState("load", "notes.loading");
    syncNotesAccessUi();
    try {
      const note = await fetchRoomNote(apiBaseUrl, roomId, state.activeNotesScope, context.roomStateAccessToken);
      if (loadSeq !== state.notesLoadSeq || loadingScope !== state.activeNotesScope) return;
      if (!canViewNotes()) {
        state.notesVersions = [];
        state.notesSaveState = "idle";
        syncNotesAccessUi();
        return;
      }
      notesEditor.value = note.content;
      editorScope = loadingScope;
      saveUnconfirmed = false;
      state.notesLastSavedContent = note.content;
      state.notesLastUpdatedAt = note.updatedAt;
      setNotesSaveState("load_ok", note.updatedAt ? "notes.saved" : "notes.ready");
      renderNotesPreview();
      syncNotesAccessUi();
      await loadActiveNoteVersions();
    } catch (error) {
      if (loadSeq !== state.notesLoadSeq) return;
      const code = notesErrorCode(error);
      console.warn("notes_load_failed", error);
      setNotesSaveState("save_failed", "notes.unavailable", code);
      syncNotesAccessUi();
    }
  }

  async function loadActiveNoteVersions(): Promise<void> {
    const currentGeneration = generation;
    if (!context.runtimeFlags.notesEnabled || !canViewNotes()) {
      state.notesVersions = [];
      renderNotesHistoryUi();
      return;
    }
    state.notesHistoryLoading = true;
    renderNotesHistoryUi();
    try {
      const versions = await listRoomNoteVersions(apiBaseUrl, roomId, state.activeNotesScope, context.roomStateAccessToken);
      if (currentGeneration !== generation || !canViewNotes()) return;
      state.notesVersions = versions;
    } catch (error) {
      if (currentGeneration !== generation) return;
      console.warn("notes_versions_load_failed", error);
      state.notesVersions = [];
    } finally {
      if (currentGeneration === generation) {
        state.notesHistoryLoading = false;
        renderNotesHistoryUi();
      }
    }
  }

  function scheduleNotesAutosave(delayMs = 650): void {
    if (!context.runtimeFlags.notesEnabled || !canEditNotes()) {
      syncNotesAccessUi();
      return;
    }
    if (state.notesAutosaveTimer !== null) {
      window.clearTimeout(state.notesAutosaveTimer);
    }
    setNotesSaveState("edit", "notes.pending");
    renderNotesPreview();
    if (autosavePaused) {
      autosaveDeferred = true;
      return;
    }
    state.notesAutosaveTimer = window.setTimeout(() => {
      state.notesAutosaveTimer = null;
      void saveActiveNote();
    }, delayMs);
  }

  async function saveActiveNote(): Promise<void> {
    if (editorScope === null && !getUnsavedNote() && state.notesSaveState === "failed") {
      await loadActiveNote();
      return;
    }
    await saveDraft(currentDraft(), generation);
  }

  async function saveDepartureNote(draft: NoteDraft, isCurrent: () => boolean): Promise<boolean> {
    const originalGeneration = generation;
    await saveDraft(draft, originalGeneration, isCurrent);
    return isCurrent() && originalGeneration === generation && matchesDraft(currentDraft(), draft) && !getUnsavedNote();
  }

  async function saveDraft(draft: NoteDraft, originalGeneration: number, isCurrent: () => boolean = () => !autosavePaused): Promise<void> {
    while (saving) {
      const priorWrite = saving;
      await priorWrite.finished;
      // A retry of the same write is an explicit action after this one has settled.
      if (matchesDraft(priorWrite.draft, draft)) return;
    }
    if (!isCurrent() || originalGeneration !== generation || !matchesDraft(currentDraft(), draft)) return;
    if (!context.runtimeFlags.notesEnabled || !canEditNotes()) {
      syncNotesAccessUi();
      return;
    }
    const { content } = draft;
    if (!saveUnconfirmed && content === state.notesLastSavedContent) {
      setNotesSaveState("save_ok", state.notesLastUpdatedAt ? "notes.saved" : "notes.ready");
      return;
    }
    const finished = publishNote(draft);
    const operation = { draft, finished };
    saving = operation;
    try {
      await finished;
    } finally {
      if (saving === operation) saving = null;
    }
  }

  async function publishNote({ scope: savingScope, content }: NoteDraft): Promise<void> {
    const saveSeq = ++state.notesSaveSeq;
    setNotesSaveState("save_start", "notes.saving");
    try {
      const note = await saveRoomNote(apiBaseUrl, roomId, savingScope, context.roomStateAccessToken, content);
      if (saveSeq !== state.notesSaveSeq) return;
      if (note.roomId !== roomId || note.scope !== savingScope || note.content !== content) throw new Error("notes_write_unconfirmed");
      saveUnconfirmed = false;
      editorScope = savingScope;
      state.notesLastSavedContent = content;
      state.notesLastUpdatedAt = note.updatedAt;
      if (matchesDraft(currentDraft(), { scope: savingScope, content })) {
        unsavedFailures.delete(savingScope);
        renderWarning();
      }
      context.savedDraft?.({ scope: savingScope, content });
      void loadActiveNoteVersions();
      if (notesEditor.value !== content) {
        scheduleNotesAutosave();
      } else {
        setNotesSaveState("save_ok", "notes.saved");
      }
    } catch (error) {
      if (saveSeq !== state.notesSaveSeq) return;
      saveUnconfirmed = true;
      if (!context.isSessionBlocked?.()) context.preserveDraft?.(currentDraft());
      unsavedFailures.add(savingScope);
      renderWarning();
      const code = notesErrorCode(error);
      console.warn("notes_save_failed", error);
      setNotesSaveState("save_failed", "notes.saveFailed", code);
    }
  }

  async function restoreSelectedNoteVersion(): Promise<void> {
    const currentGeneration = generation;
    const versionId = notesVersionSelect.value;
    if (!versionId || !canEditNotes()) return;
    const selected = state.notesVersions.find((version) => version.versionId === versionId);
    if (!selected) return;
    if (!window.confirm(t("notes.restoreQuestion", { scope: scopeLabel(state.activeNotesScope), date: new Date(selected.createdAt).toLocaleString() }))) return;
    try {
      setNotesSaveState("save_start", "notes.restoring");
      const note = await restoreRoomNoteVersion(apiBaseUrl, roomId, state.activeNotesScope, context.roomStateAccessToken, versionId);
      if (currentGeneration !== generation || !canViewNotes()) return;
      notesEditor.value = note.content;
      state.notesLastSavedContent = note.content;
      state.notesLastUpdatedAt = note.updatedAt;
      renderNotesPreview();
      setNotesSaveState("save_ok", "notes.restoreDone");
      await loadActiveNoteVersions();
    } catch (error) {
      if (currentGeneration !== generation) return;
      console.warn("notes_restore_failed", error);
      setNotesSaveState("save_failed", "notes.restoreFailed", notesErrorCode(error));
    }
  }

  async function exportNotes(format: "markdown" | "json" | "archive"): Promise<void> {
    if (!canViewNotes() || state.notesExportInFlight) return;
    const currentGeneration = generation, scope = state.activeNotesScope;
    const current = () => currentGeneration === generation && canViewNotes();
    state.notesExportInFlight = true;
    renderNotesHistoryUi();
    try {
      if (!unsavedFailures.size) showStatus("notes.exporting");
      const download = format === "archive"
        ? await exportRoomNotesArchive(apiBaseUrl, roomId, context.roomStateAccessToken, "json")
        : await exportRoomNote(apiBaseUrl, roomId, scope, context.roomStateAccessToken, format);
      if (!current()) return;
      downloadBlob(download.blob, download.filename);
      if (!unsavedFailures.size) showStatus(format === "archive" ? "notes.archiveDone" : "notes.exportDone", { filename: download.filename });
    } catch (error) {
      if (!current()) return;
      console.warn("notes_export_failed", error);
      setNotesSaveState("save_failed", "notes.exportFailed", notesErrorCode(error));
    } finally {
      if (currentGeneration === generation) {
        state.notesExportInFlight = false;
        renderNotesHistoryUi();
      }
    }
  }

  return {
    canViewNotes,
    getUnsavedNote,
    changeNotesScope,
    cancelPendingNotes,
    clearNotesSession,
    syncNotesAccessUi,
    loadActiveNote,
    scheduleNotesAutosave,
    saveActiveNote,
    saveDepartureNote,
    pauseNotesAutosave,
    restoreSelectedNoteVersion,
    exportActiveNote: (format: "markdown" | "json") => exportNotes(format),
    exportRoomNotesJson: () => exportNotes("archive")
  };
}
