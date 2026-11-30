import type { Page } from "@playwright/test";

export function avatarPickerTrigger(page: Page) {
  return page.locator("#open-avatar-picker");
}

export function avatarCard(page: Page, avatarId: string) {
  return page.locator(`#avatar-picker button[data-avatar-id="${avatarId}"]`);
}

export async function chooseAvatar(page: Page, avatarId: string): Promise<void> {
  await avatarPickerTrigger(page).click();
  await avatarCard(page, avatarId).click();
}
