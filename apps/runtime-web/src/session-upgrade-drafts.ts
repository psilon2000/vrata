export interface SessionNoteDraft {
  scope: "shared" | "private";
  content: string;
}

type TabStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">;

// No tokens, identity proof, or private-note authorisation are stored here.
// These are editable-text copies in the same tab, never automatically published.
export function createSessionUpgradeStorage(storage: () => TabStorage, roomId: string, buildId: string) {
  const prefix = `vrata.session-upgrade.${encodeURIComponent(roomId)}`;
  const reloadKey = `${prefix}.reload`;
  const scopes = ["private", "shared"] as const;
  const key = (participantId: string, scope: SessionNoteDraft["scope"]) =>
    `vrata.note-draft.v2:${encodeURIComponent(roomId)}:${encodeURIComponent(participantId)}:${scope}`;
  function readDraft(participantId: string, scope: SessionNoteDraft["scope"]): SessionNoteDraft[] {
    try {
      const content = storage().getItem(key(participantId, scope));
      return content !== null && content.length <= 20_000 ? [{ scope, content }] : [];
    } catch { return []; }
  }
  return {
    readDrafts(participantId: string): SessionNoteDraft[] {
      return scopes.flatMap(scope => readDraft(participantId, scope));
    },
    saveDraft(participantId: string, draft: SessionNoteDraft): boolean {
      if (draft.content.length > 20_000) return false;
      try {
        storage().setItem(key(participantId, draft.scope), draft.content);
        return true;
      } catch { return false; }
    },
    discardDraft(participantId: string, draft: SessionNoteDraft): boolean {
      try {
        const storageArea = storage(), draftKey = key(participantId, draft.scope);
        if (storageArea.getItem(draftKey) === draft.content) storageArea.removeItem(draftKey);
        return true;
      } catch { return false; }
    },
    alreadyReloaded(): boolean {
      try { return storage().getItem(reloadKey) === buildId; } catch { return false; }
    },
    recordReload(): void {
      try { storage().setItem(reloadKey, buildId); } catch { /* UI still prevents a double click. */ }
    }
  };
}
