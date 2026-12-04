import type {
  editRoomAdministrators, grantRoomPresenter, removeRoomParticipant, revokeRoomPresenter,
  runRoomSessionControlAction, transferRoomHost, transferRoomOwner
} from "./index.js";
import { t, type MessageKey } from "./i18n/i18n.js";
import type { HostAction } from "./meeting/meeting-people.js";
import type { HostControlElements, HostControlsContext, createHostControlsRuntime } from "./host-controls-runtime.js";

type HostControlsRuntime = ReturnType<typeof createHostControlsRuntime>;

export interface HostControlBindingsContext extends Pick<HostControlElements, "lockRoomButton" | "unlockRoomButton" | "endSessionButton">,
  Pick<HostControlsRuntime, "commandSnapshot" | "runHostControlAction" | "participantLabel"> {
  apiBaseUrl: string;
  roomId: string;
  readonly roomStateAccessToken: string;
  debugState: Pick<HostControlsContext["debugState"], "hostControls">;
  dialog: HTMLDialogElement;
  question: HTMLElement;
  cancelButton: HTMLButtonElement;
  confirmButton: HTMLButtonElement;
  restoreFocus: (initiator: HTMLElement | null) => void;
  findAction: (action: HostAction, target: string) => HTMLElement | null;
  announceInvalidation: () => void;
  syncRoomStateRenewal: () => void;
  runRoomSessionControlAction: typeof runRoomSessionControlAction;
  removeRoomParticipant: typeof removeRoomParticipant;
  transferRoomHost: typeof transferRoomHost;
  transferRoomOwner: typeof transferRoomOwner;
  grantRoomPresenter: typeof grantRoomPresenter;
  revokeRoomPresenter: typeof revokeRoomPresenter;
  editRoomAdministrators: typeof editRoomAdministrators;
}

type PendingAction = {
  action: HostAction;
  target: string | null;
  initiator: HTMLElement;
  snapshot: NonNullable<ReturnType<HostControlsRuntime["commandSnapshot"]>>;
};

export function bindHostControls(context: HostControlBindingsContext) {
  const { apiBaseUrl, roomId, dialog, question, cancelButton, confirmButton, commandSnapshot, participantLabel, runHostControlAction } = context;
  const commands = {
    "remove-participant": context.removeRoomParticipant,
    "transfer-host": context.transferRoomHost,
    "grant-presenter": context.grantRoomPresenter,
    "revoke-presenter": context.revokeRoomPresenter
  };
  // One page admission owns this confirmation. Main invalidates it on leaving or suspending the page.
  let pending: PendingAction | null = null;

  function close(restore: boolean) {
    const request = pending;
    pending = null;
    if (dialog.open) dialog.close();
    if (request && restore) {
      context.restoreFocus(request.target === null ? request.initiator : context.findAction(request.action, request.target));
    }
  }

  function isCurrent(request: PendingAction) {
    return commandSnapshot(request.action, request.target)?.key === request.snapshot.key;
  }

  function sync() {
    if (!pending) return;
    if (!isCurrent(pending)) {
      close(false);
      context.restoreFocus(null);
      context.announceInvalidation();
    }
  }

  function cancel() {
    close(true);
    context.syncRoomStateRenewal();
  }

  function send(request: PendingAction) {
    const { action, target, snapshot } = request;
    const name = target === null ? "" : participantLabel(target);
    const status = { key: `people.success.${action}` as const, params: { name } };
    context.debugState.hostControls.selectedParticipantId = target;
    void runHostControlAction(() => {
      const token = context.roomStateAccessToken;
      if (action === "end" || action === "lock" || action === "unlock") {
        const { runRoomSessionControlAction } = context;
        return runRoomSessionControlAction(apiBaseUrl, roomId, token, action);
      }
      if (!target) throw new Error("missing_host_action_target");
      if (action === "transfer-owner") {
        const { transferRoomOwner } = context;
        return transferRoomOwner(apiBaseUrl, roomId, token, target, snapshot.authorityRevision!);
      }
      if (action === "assign-room-administrator" || action === "revoke-room-administrator") {
        const { administratorRevision: expectedRevision, assignmentId } = snapshot;
        if (expectedRevision === undefined) throw new Error("missing_room_administrator_revision");
        if (action === "assign-room-administrator") {
          return context.editRoomAdministrators(apiBaseUrl, roomId, token, { type: "assign", participantId: target, expectedRevision });
        }
        if (!assignmentId) throw new Error("missing_room_administrator_assignment");
        return context.editRoomAdministrators(apiBaseUrl, roomId, token, { type: "revoke", assignmentId, expectedRevision });
      }
      const command = commands[action];
      return command(apiBaseUrl, roomId, token, target);
    }, status);
  }

  function request(action: HostAction, target: string | null, initiator: HTMLElement) {
    if (pending || dialog.ownerDocument.querySelector("dialog:modal")) return;
    const snapshot = commandSnapshot(action, target);
    if (!snapshot) return;
    const command = { action, target, initiator, snapshot };
    if (action === "lock" || action === "unlock") { send(command); return; }
    const oldPresenter = snapshot.presenterId;
    const key: MessageKey = action === "grant-presenter" && oldPresenter
      ? "people.question.replace-presenter" : `people.question.${action}`;
    question.textContent = t(key, { name: target === null ? "" : participantLabel(target), previous: oldPresenter ? participantLabel(oldPresenter) : "" });
    confirmButton.textContent = t(`people.action.${action}`);
    pending = command;
    dialog.showModal();
    cancelButton.focus();
  }

  context.lockRoomButton.addEventListener("click", event => request("lock", null, event.currentTarget as HTMLElement));
  context.unlockRoomButton.addEventListener("click", event => request("unlock", null, event.currentTarget as HTMLElement));
  context.endSessionButton.addEventListener("click", event => request("end", null, event.currentTarget as HTMLElement));
  cancelButton.addEventListener("click", cancel);
  dialog.addEventListener("cancel", event => { event.preventDefault(); cancel(); });
  confirmButton.addEventListener("click", () => {
    // A delayed timer must not let a confirmation outlive the socket it depends on.
    context.syncRoomStateRenewal();
    const command = pending;
    if (!command) return;
    if (!isCurrent(command)) {
      sync();
      context.syncRoomStateRenewal();
      return;
    }
    close(true);
    send(command);
    context.syncRoomStateRenewal();
  });
  return {
    request, sync, invalidate: () => close(false),
    participantConfirmation: () => pending && pending.target !== null ? pending : null
  };
}
