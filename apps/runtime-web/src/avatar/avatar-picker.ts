export interface AvatarPickerOption {
  avatarId: string;
  label: string;
  thumbnailUrl?: string;
}

/** The native modal keeps keyboard focus and pointer/touch input out of the room. */
export function createAvatarPicker(input: {
  trigger: HTMLButtonElement;
  dialog: HTMLDialogElement;
  optionsElement: HTMLElement;
  selectedAvatarId(): string | null;
  onOpen(): void;
  select(avatarId: string): void;
}) {
  const { trigger, dialog, optionsElement } = input;
  let options: readonly AvatarPickerOption[] = [];

  trigger.addEventListener("click", () => {
    if (!options.length || dialog.open) return;
    const selectedAvatarId = input.selectedAvatarId();
    optionsElement.replaceChildren(...options.map(option => {
      const button = document.createElement("button");
      button.type = "button";
      button.className = "avatar-card";
      button.dataset.avatarId = option.avatarId;
      button.setAttribute("aria-pressed", String(option.avatarId === selectedAvatarId));
      const preview = document.createElement("span");
      preview.className = "avatar-card-preview";
      preview.setAttribute("aria-hidden", "true");
      preview.textContent = option.label.slice(0, 1);
      if (option.thumbnailUrl) {
        const image = document.createElement("img");
        image.alt = "";
        image.addEventListener("error", () => image.remove(), { once: true });
        image.src = option.thumbnailUrl;
        preview.append(image);
      }
      button.append(preview, option.label);
      button.addEventListener("click", () => {
        input.select(option.avatarId);
        dialog.close();
      });
      return button;
    }));
    input.onOpen();
    dialog.showModal();
    optionsElement.querySelector<HTMLButtonElement>('.avatar-card[aria-pressed="true"]')?.focus();
  });
  dialog.addEventListener("close", () => {
    if (!trigger.hidden && !dialog.open) trigger.focus();
  });
  dialog.addEventListener("keydown", (event) => {
    if (event.key !== "Escape" || !dialog.open) return;
    event.preventDefault();
    dialog.close();
  });

  return {
    get open() { return dialog.open; },
    get options() { return options; },
    setOptions(next: readonly AvatarPickerOption[]) {
      options = next;
      trigger.hidden = next.length === 0;
      if (!next.length) dialog.close();
    },
    close() { dialog.close(); }
  };
}
