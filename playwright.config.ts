import { defineConfig } from "playwright/test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { localLiveKitCredentials } from "./tests/e2e/local-livekit-fixture";

const baseUrlPort = process.env.BASE_URL ? new URL(process.env.BASE_URL).port : "";
const apiPort = (process.env.E2E_API_PORT ?? process.env.API_PORT ?? baseUrlPort) || "4000";
const roomStatePort = process.env.E2E_ROOM_STATE_PORT ?? process.env.ROOM_STATE_PORT ?? "2567";
const remoteBrowserPort = process.env.E2E_REMOTE_BROWSER_PORT ?? process.env.REMOTE_BROWSER_PORT ?? "4010";
const baseURL = process.env.BASE_URL ?? `http://127.0.0.1:${apiPort}`;
const baseUrlOrigin = new URL(baseURL).origin;
const apiInternalUrl = `http://127.0.0.1:${apiPort}`;
const roomStateUrl = process.env.E2E_ROOM_STATE_PUBLIC_URL ?? `ws://127.0.0.1:${roomStatePort}`;
const remoteBrowserUrl = `ws://127.0.0.1:${remoteBrowserPort}`;
const allowedOrigins = `${baseUrlOrigin},http://localhost:${apiPort},http://127.0.0.1:${apiPort}`;
const useWebServer = process.env.PLAYWRIGHT_NO_WEB_SERVER !== "1";
// Local CI must exercise the PostgreSQL fixtures, including specs with local-only
// optional skips. Published suites use their deployed database, not this DSN.
if (process.env.CI && useWebServer && !process.env.VRATA_TEST_POSTGRES_URL) {
  throw new Error("local_ci_requires_VRATA_TEST_POSTGRES_URL");
}
const reportName = process.env.PLAYWRIGHT_REPORT_NAME ?? "e2e";
const shellQuote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
const serverNode = shellQuote(process.execPath);
const serverLogRoot = useWebServer ? mkdtempSync(join(tmpdir(), "vrata-e2e-services-")) : "";
const serviceLog = (name: string) => shellQuote(join(serverLogRoot, `${name}.log`));
const localServerEnv = {
  VRATA_DISABLE_AUTOSTART: "0",
  ...localLiveKitCredentials,
  API_PORT: apiPort,
  ROOM_STATE_PORT: roomStatePort,
  REMOTE_BROWSER_PORT: remoteBrowserPort,
  CONTROL_PLANE_ADMIN_TOKEN: "test-admin-token",
  FEATURE_AVATAR_POSE_BINARY: "true",
  REMOTE_BROWSER_INTERNAL_URL: `http://127.0.0.1:${remoteBrowserPort}`,
  REMOTE_BROWSER_PUBLIC_URL: remoteBrowserUrl,
  VRATA_INTERNAL_SERVICE_TOKEN: "test-internal-token",
  API_INTERNAL_URL: apiInternalUrl,
  ROOM_STATE_INTERNAL_URL: `http://127.0.0.1:${roomStatePort}`,
  ROOM_STATE_PUBLIC_URL: roomStateUrl,
  // The guarded document endpoint requires the dedicated e2e database. Keep
  // the same API/room-state path for the base runtime specs and for staging.
  ...(process.env.VRATA_TEST_POSTGRES_URL ? { POSTGRES_URL: process.env.VRATA_TEST_POSTGRES_URL } : {}),
  DOCUMENT_LOCAL_UPLOAD_ROOT: process.env.DOCUMENT_LOCAL_UPLOAD_ROOT ?? "/tmp/vrata-e2e-documents",
  SCENE_BUNDLE_LOCAL_UPLOAD_ROOT: process.env.SCENE_BUNDLE_LOCAL_UPLOAD_ROOT ?? "/tmp/vrata-e2e-scene-bundles",
  REMOTE_BROWSER_VIEWPORT_MOCK: "1",
  REMOTE_BROWSER_ALLOWED_ORIGINS: allowedOrigins,
  REMOTE_BROWSER_ALLOW_PRIVATE_ALLOWED_ORIGINS: "true"
};
if (useWebServer) {
  // Keep the local API's default URL with the fixture keys, never an inherited server URL.
  delete process.env.LIVEKIT_URL;
  Object.assign(process.env, localLiveKitCredentials);
  console.info(`[e2e] service logs: ${serverLogRoot}`);
}

process.env.E2E_ROOM_STATE_PUBLIC_URL ??= roomStateUrl;

export default defineConfig({
  testDir: "./tests/e2e",
  forbidOnly: !!process.env.CI,
  // Reference-room scenarios each render two live WebGL clients. Avoid running
  // multiple such scenarios on the same software-rendered CI host; this does not
  // serialize the participants inside a scenario or change its assertions/timeouts.
  workers: process.env.CI ? 1 : undefined,
  timeout: 45000,
  outputDir: `test-results/${reportName}`,
  reporter: [
    ["list"],
    ["html", { outputFolder: `playwright-report/${reportName}`, open: "never" }],
    ["json", { outputFile: `test-results/${reportName}.json` }]
  ],
  use: {
    baseURL,
    headless: true,
    screenshot: "only-on-failure",
    trace: process.env.PLAYWRIGHT_TRACE === "1" ? "retain-on-failure" : "off"
  },
  webServer: useWebServer ? [
    { name: "remote-browser", url: `http://127.0.0.1:${remoteBrowserPort}/health` },
    { name: "room-state", url: `http://127.0.0.1:${roomStatePort}/health` },
    { name: "api", url: new URL("/health", baseURL).toString() }
  ].map(({ name, url }) => ({
    name,
    command: `bash -c ${shellQuote(`${serverNode} ${name === "remote-browser"
      ? "tests/e2e/m1-media/remote-browser-fixture.mjs"
      : `apps/${name}/dist/index.js`} >${serviceLog(name)} 2>&1`)}`,
    url,
    reuseExistingServer: false,
    env: localServerEnv
  })) : undefined
});
