import { onLocaleChange, t } from "./i18n/i18n.js";

export function createSceneLoadingStatus(panel: HTMLElement, message: HTMLElement, progress: HTMLProgressElement) {
  let state: "loading" | "preparing" | "failed" | null = null;
  function render() {
    panel.hidden = state === null;
    progress.hidden = state === "failed";
    const text = state === null ? "" : t(`scene.${state}`);
    if (message.textContent !== text) message.textContent = text;
  }
  onLocaleChange(render);

  return {
    start() {
      state = "loading";
      progress.removeAttribute("value");
      render();
    },
    onLoadStage(stage: string) {
      if (stage !== "asset_buffer_loaded" && stage !== "asset_loaded") return;
      state = "preparing";
      progress.removeAttribute("value");
      render();
    },
    onAssetProgress(loaded: number, expected: number | null) {
      if (expected === null) progress.removeAttribute("value");
      else progress.value = Math.floor(100 * loaded / expected);
    },
    finish(loaded: boolean) {
      state = loaded ? null : "failed";
      render();
    }
  };
}
