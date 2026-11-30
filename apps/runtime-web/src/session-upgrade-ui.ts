import type { IdentityRequirementReason } from "@vrata/shared-types";
import { describeIdentityRequirement, type createSessionUpgradeGate } from "./session-upgrade.js";
import { createSessionUpgradeStorage, type SessionNoteDraft } from "./session-upgrade-drafts.js";
import { onLocaleChange, t } from "./i18n/i18n.js";

export function mountSessionUpgradeUi(input: {
  gate: ReturnType<typeof createSessionUpgradeGate>;
  roomId: string;
  buildId: string;
  document: Document;
  storage: () => Pick<Storage, "getItem" | "setItem" | "removeItem">;
  getUnsavedNote: () => SessionNoteDraft | null;
  stopSession: (reason: IdentityRequirementReason) => void;
  reload: () => void;
  download: (blob: Blob, filename: string) => void;
  confirmDiscard: () => boolean;
}) {
  const element = <T extends HTMLElement>(id: string) => input.document.getElementById(id) as T;
  const dialog = element<HTMLDialogElement>("session-upgrade-dialog");
  const title = element("session-upgrade-title");
  const message = element("session-upgrade-message");
  const reloadButton = element<HTMLButtonElement>("session-upgrade-reload");
  const draftPanel = element("session-upgrade-drafts");
  const recoveryPanel = input.document.getElementById("room-recovery-panel") as HTMLDetailsElement | null;
  const recoveryHome = recoveryPanel?.parentElement;
  const draftList = element("session-upgrade-draft-list");
  const draftStatus = element("session-upgrade-draft-status");
  const discardButton = element<HTMLButtonElement>("session-upgrade-discard-drafts");
  const draftHome = draftPanel.parentElement!;
  const store = createSessionUpgradeStorage(input.storage, input.roomId, input.buildId);
  let admitted = false;
  let author: string | null = null;
  let drafts: SessionNoteDraft[] = [];
  const memoryOnly = new Set<SessionNoteDraft["scope"]>();
  const renderedCopies: Array<{ editor: HTMLTextAreaElement; download: HTMLButtonElement }> = [];
  let stopped = false;
  let shutdownFailed = false;

  function clearRenderedCopies() {
    for (const { editor, download } of renderedCopies) {
      editor.value = "";
      download.onclick = null;
    }
    renderedCopies.length = 0;
    draftList.replaceChildren();
  }

  function renderDrafts() {
    draftPanel.hidden = drafts.length === 0;
    draftStatus.textContent = drafts.length === 0 ? "" : t(memoryOnly.size ? "notes.draftMemory" : "notes.draftStored");
    clearRenderedCopies();
    for (const draft of drafts) {
      const label = input.document.createElement("label");
      const editor = input.document.createElement("textarea");
      editor.id = `session-upgrade-draft-${draft.scope}`;
      label.htmlFor = editor.id;
      const scope = t(draft.scope === "shared" ? "nav.notesShared" : "nav.notesPrivate");
      label.textContent = t("notes.draftLabel", { scope });
      editor.readOnly = true;
      editor.rows = 4;
      editor.value = draft.content;
      const download = input.document.createElement("button");
      download.type = "button";
      download.textContent = t("notes.draftDownload", { scope });
      download.onclick = () => {
        if (drafts.includes(draft)) input.download(new Blob([draft.content], { type: "text/markdown;charset=utf-8" }), `notes-draft-${draft.scope}.md`);
      };
      renderedCopies.push({ editor, download });
      draftList.append(label, editor, download);
    }
  }

  function onRequired(reason: IdentityRequirementReason) {
    if (!stopped) {
      stopped = true;
      // Capture before shutdown invalidates pending note loads/saves.
      const draft = input.getUnsavedNote();
      if (draft) preserveDraft(draft);
      try { input.stopSession(reason); }
      catch { shutdownFailed = true; }
    }
    title.textContent = describeIdentityRequirement(reason);
    const recovery = reason === "identity_recovery_required";
    const repeated = store.alreadyReloaded();
    message.textContent = recovery
      ? t("upgrade.recoveryMessage")
      : repeated
        ? t("upgrade.repeatedMessage")
        : t("upgrade.message");
    if (shutdownFailed) message.textContent += ` ${t("upgrade.cleanupFailed")}`;
    reloadButton.hidden = recovery || repeated;
    mountDrafts(dialog);
    mountRecovery(dialog, recovery);
    renderDrafts();
    if (!dialog.open) dialog.showModal();
    (reloadButton.hidden ? title : reloadButton).focus();
  }

  reloadButton.onclick = () => {
    if (input.gate.reason !== "identity_upgrade_required" || store.alreadyReloaded() || reloadButton.disabled) return;
    if (memoryOnly.size && !input.confirmDiscard()) return;
    store.recordReload();
    reloadButton.disabled = true;
    // Reload updates the bundle. v2 issuance/adoption is responsible for the
    // identity transition; S1 must not destroy legacy owner/private-note IDs.
    input.reload();
  };
  discardButton.onclick = () => {
    drafts = drafts.filter(draft => {
      const persisted = author && store.readDrafts(author).find(item => item.scope === draft.scope);
      if (author && persisted && !store.discardDraft(author, persisted)) return true;
      memoryOnly.delete(draft.scope);
      return false;
    });
    renderDrafts();
  };
  const preventDismiss = (event: Event) => event.preventDefault();
  dialog.addEventListener("cancel", preventDismiss);
  renderDrafts();
  const uninstall = input.gate.install(onRequired);
  const unsubscribe = onLocaleChange(() => {
    if (input.gate.reason) onRequired(input.gate.reason);
    else renderDrafts();
  });
  function endAdmission() {
    admitted = false;
    author = null;
    drafts = [];
    memoryOnly.clear();
    renderDrafts();
  }
  function admit(confirmedV2ParticipantId: string | null) {
    endAdmission();
    admitted = true;
    author = confirmedV2ParticipantId;
    if (author) drafts = store.readDrafts(author);
    renderDrafts();
  }
  function preserveDraft(draft: SessionNoteDraft): boolean {
    if (!admitted) return false;
    const unchanged = drafts.some(item => item.scope === draft.scope && item.content === draft.content);
    if (unchanged && !memoryOnly.has(draft.scope)) return true;
    if (author && store.saveDraft(author, draft)) memoryOnly.delete(draft.scope);
    else memoryOnly.add(draft.scope);
    if (!unchanged) drafts = [...drafts.filter(item => item.scope !== draft.scope), draft];
    renderDrafts();
    return true;
  }
  function savedDraft(saved: SessionNoteDraft) {
    if (!admitted) return;
    if (author && !store.discardDraft(author, saved)) return;
    const remaining = drafts.filter(draft => draft.scope !== saved.scope || draft.content !== saved.content);
    if (remaining.length === drafts.length) return;
    drafts = remaining;
    memoryOnly.delete(saved.scope);
    renderDrafts();
  }
  function mountRecovery(container: HTMLElement, open: boolean) {
    if (!recoveryPanel) return;
    container.append(recoveryPanel);
    recoveryPanel.open = open;
  }
  function mountDrafts(container: HTMLElement) {
    container.append(draftPanel);
  }
  function dispose() {
    uninstall();
    unsubscribe();
    endAdmission();
    dialog.removeEventListener("cancel", preventDismiss);
    reloadButton.onclick = null;
    discardButton.onclick = null;
    if (dialog.open) dialog.close();
    draftHome.append(draftPanel);
    if (recoveryPanel && recoveryHome) recoveryHome.append(recoveryPanel);
  }
  return { dispose, preserveDraft, savedDraft, admit, endAdmission, mountRecovery, mountDrafts };
}
