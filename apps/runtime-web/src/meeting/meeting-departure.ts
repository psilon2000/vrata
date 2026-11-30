import { t } from "../i18n/i18n.js";
import type { NoteDraft } from "../notes-runtime.js";

type Destination = "leave" | "switch" | "personal";

type DepartureRequest = {
  kind: Destination;
  initiator: HTMLElement;
  isAvailable(): boolean;
} & (
  { commit(): void; prepare?: never } |
  { prepare(isCurrent: () => boolean): Promise<() => void>; commit?: never }
);

/** One confirmation for personal departures, before making any changes to the room. */
export function createMeetingDeparture(input: {
  document: Document;
  draft(): NoteDraft | null;
  captureActive(): boolean;
  pauseAutosave(): (resume: boolean) => void;
  save(draft: NoteDraft, isCurrent: () => boolean): Promise<boolean>;
  download(draft: NoteDraft): void;
  restoreFocus(initiator: HTMLElement): void;
}) {
  const dialog = input.document.querySelector<HTMLDialogElement>("#meeting-departure")!;
  const title = dialog.querySelector<HTMLElement>("#meeting-departure-title")!;
  const capture = dialog.querySelector<HTMLElement>("#meeting-departure-capture")!;
  const note = dialog.querySelector<HTMLElement>("#meeting-departure-note")!;
  const status = dialog.querySelector<HTMLElement>("#meeting-departure-status")!;
  const cancel = dialog.querySelector<HTMLButtonElement>("#meeting-departure-cancel")!;
  const proceed = dialog.querySelector<HTMLButtonElement>("#meeting-departure-confirm")!;
  const download = dialog.querySelector<HTMLButtonElement>("#meeting-departure-download")!;
  const copyConfirmed = dialog.querySelector<HTMLButtonElement>("#meeting-departure-copy-confirmed")!;

  const matches = (left: NoteDraft | null, right: NoteDraft | null) =>
    Boolean(left && right && left.scope === right.scope && left.content === right.content);
  let active: { invalidate(): void } | null = null;
  let answer: ((approved: boolean) => void) | null = null;

  cancel.onclick = () => answer?.(false);
  dialog.addEventListener("cancel", event => { event.preventDefault(); cancel.click(); });
  dialog.addEventListener("close", () => { if (!dialog.open) answer?.(false); });

  async function request(options: DepartureRequest): Promise<void> {
    if (active || !options.isAvailable() || input.document.querySelector("dialog:modal")) return;
    let copied: NoteDraft | null = null;
    let approvedCopy: NoteDraft | null = null;
    let captureApproved = false;
    let releaseAutosave: ((resume: boolean) => void) | undefined;
    let committed = false;
    const action = { invalidate() {
      active = null;
      answer?.(false);
    } };
    active = action;
    const isCurrent = () => active === action && options.isAvailable();
    const draftToResolve = () => {
      const draft = input.draft();
      return matches(draft, approvedCopy) ? null : draft;
    };
    const captureToResolve = () => !captureApproved && input.captureActive();

    function confirm(): Promise<boolean> {
      releaseAutosave ??= input.pauseAutosave();
      copied = null;
      status.textContent = "";
      title.textContent = t(`departure.${options.kind}`);
      const actionLabel = t(`departure.${options.kind}Action`);
      let warnedAboutCapture = false;
      const render = (saving: boolean, retry = false) => {
        const draft = draftToResolve();
        capture.hidden = !captureToResolve();
        warnedAboutCapture ||= !capture.hidden;
        note.hidden = !draft;
        if (draft) note.textContent = t(draft.scope === "private" ? "departure.privateNote" : "departure.sharedNote");
        dialog.setAttribute("aria-describedby", ["meeting-departure-scope", capture.hidden ? "" : capture.id,
          note.hidden ? "" : note.id].filter(Boolean).join(" "));
        proceed.textContent = draft
          ? t(retry ? "departure.retry" : "departure.save", { action: actionLabel })
          : actionLabel;
        proceed.disabled = saving;
        download.hidden = !draft;
        copyConfirmed.hidden = !matches(copied, draft);
        copyConfirmed.textContent = t("departure.copyConfirmed", { action: actionLabel });
      };
      render(false);
      return new Promise(resolve => {
        const finish = (approved: boolean) => {
          answer = null;
          if (dialog.open) dialog.close();
          resolve(approved);
        };
        const approve = () => {
          captureApproved ||= warnedAboutCapture;
          finish(true);
        };
        answer = finish;
        const isConfirming = () => answer === finish && isCurrent();
        proceed.onclick = async () => {
          if (!isConfirming()) return;
          const draft = draftToResolve();
          if (!draft) { approve(); return; }
          status.textContent = t("departure.saving");
          render(true);
          const saved = await input.save(draft, isConfirming);
          if (!isConfirming()) return;
          if (saved && !draftToResolve()) { approve(); return; }
          status.textContent = t("departure.saveFailed");
          render(false, true);
          proceed.focus();
        };
        download.onclick = () => {
          if (!isConfirming()) return;
          const draft = draftToResolve();
          if (!draft) return;
          try {
            input.download(draft);
            copied = draft;
            status.textContent = t("departure.checkDownload");
          } catch {
            status.textContent = t("departure.downloadFailed");
          }
          render(proceed.disabled);
          if (!copyConfirmed.hidden) copyConfirmed.focus();
        };
        copyConfirmed.onclick = () => {
          if (!isConfirming()) return;
          if (!matches(copied, draftToResolve())) {
            render(proceed.disabled);
            return;
          }
          approvedCopy = copied;
          approve();
        };
        dialog.showModal();
        cancel.focus();
      });
    }

    try {
      if ((draftToResolve() || captureToResolve()) && !await confirm()) return;
      if (!isCurrent()) return;
      const commit = options.prepare ? await options.prepare(isCurrent) : options.commit;
      if (!isCurrent()) return;
      // Opening a personal room is asynchronous. Another edit or capture can appear while it is opening.
      while (draftToResolve() || captureToResolve()) {
        if (!await confirm() || !isCurrent()) return;
      }
      commit();
      committed = true;
    } catch (error) {
      if (isCurrent()) throw error;
    } finally {
      releaseAutosave?.(!committed);
      if (active === action) {
        active = null;
        if (!committed) input.restoreFocus(options.initiator);
      }
    }
  }

  return { request, invalidate: () => active?.invalidate() };
}
