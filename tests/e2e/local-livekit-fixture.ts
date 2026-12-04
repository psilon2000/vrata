import { execFile, spawn, type ChildProcess } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { createSocket } from "node:dgram";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";

const execute = promisify(execFile);
export const localLiveKitCredentials = { LIVEKIT_API_KEY: "devkey", LIVEKIT_API_SECRET: "secret" };
// The version every deployment pins (staging, production, self-host and demo-local compose).
const IMAGES = {
  "1.13.9": "livekit/livekit-server@sha256:d0c04791bf63ca8dcea123571827d56ba9504bd57c8d5de60ee03b5408cc3154"
};
const BINARY_SHA256 = {
  "1.13.9": "53b9630e2e2d179ba7ceab8ba810a8c899eebc1ed5aa0a12633c53461630de77"
};
async function removeFixtureContainer(name: string, createInterrupted: boolean): Promise<void> {
  const cleanup = AbortSignal.timeout(30_000);
  do {
    try {
      await execute("docker", ["rm", name], { signal: cleanup, killSignal: "SIGKILL" });
      return;
    } catch {
      if (!createInterrupted) return;
      // The daemon can register this name after the Docker client was interrupted.
      await delay(250, undefined, { signal: cleanup }).catch(() => undefined);
    }
  } while (!cleanup.aborted);
}
async function tcpPort() {
  const server = createServer(); await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
  const port = (server.address() as { port: number }).port;
  await new Promise<void>(done => server.close(() => done())); return port;
}
async function udpPort() {
  const socket = createSocket("udp4"); await new Promise<void>(done => socket.bind(0, "127.0.0.1", done));
  const port = socket.address().port; await new Promise<void>(done => socket.close(done)); return port;
}
async function stop(child: ChildProcess) {
  if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) return;
  await new Promise<void>(done => {
    const deadline = setTimeout(() => child.kill("SIGKILL"), 5000);
    child.once("exit", () => { clearTimeout(deadline); done(); }); child.kill("SIGTERM");
  });
}

/** Extract the checksum-pinned installed server into an owned test directory. Native loopback RTC works on both Linux CI
 * and WSL without depending on Docker Desktop's host/bridge routing. No deployment credentials or shared services. */
export async function startLocalLiveKitFixture(version: keyof typeof IMAGES = "1.13.9", options: { autoCreate?: boolean } = {}) {
  const IMAGE = IMAGES[version];
  if (!IMAGE) throw new Error("local_livekit_fixture_version_invalid");
  const scratchRoot = resolve(process.env.E2E_RUN_DIR ?? "test-results");
  await mkdir(scratchRoot, { recursive: true });
  const root = await mkdtemp(join(scratchRoot, "livekit-source-"));
  const beganAt = Date.now();
  // Fail inside the fixture, leaving time for cleanup before Playwright's deadline.
  const startup = AbortSignal.timeout(260_000);
  const dockerSetup = { signal: startup, killSignal: "SIGKILL" } as const;
  let container: string | undefined, child: ChildProcess | undefined;
  let phase = "image";
  const close = async () => { if (child) await stop(child); await rm(root, { recursive: true, force: true }); };
  try {
    let binary = join(root, "livekit-server");
    if (process.env.VRATA_TEST_LIVEKIT_BINARIES_DIR) {
      phase = "installed-binary";
      binary = resolve(process.env.VRATA_TEST_LIVEKIT_BINARIES_DIR, `livekit-server-${version}`);
    } else {
      try { await execute("docker", ["image", "inspect", IMAGE], { ...dockerSetup, timeout: 20_000 }); }
      catch {
        startup.throwIfAborted();
        await execute("docker", ["pull", IMAGE], { ...dockerSetup, timeout: 180_000 });
      }
      phase = "create";
      container = `vrata-e2e-livekit-${randomUUID()}`;
      const created = await execute("docker", ["create", "--name", container,
        "--label", "vrata.fixture=source-grants-e2e", IMAGE], { ...dockerSetup, timeout: 30_000 });
      if (!/^[a-f0-9]{64}$/.test(created.stdout.trim())) throw new Error("local_livekit_container_invalid");
      phase = "extract";
      await execute("docker", ["cp", `${container}:/livekit-server`, binary], { ...dockerSetup, timeout: 30_000 });
      await execute("docker", ["rm", container], { ...dockerSetup, timeout: 20_000 }); container = undefined;
    }
    phase = "checksum";
    if (createHash("sha256").update(await readFile(binary, { signal: startup })).digest("hex") !== BINARY_SHA256[version]) throw new Error("local_livekit_binary_checksum_mismatch");
    phase = "config";
    const signal = await tcpPort();
    const rtcUdp = await udpPort();
    const config = join(root, "server.yaml");
    // The ICE/TCP listener binds on all interfaces; local tests use loopback UDP.
    await writeFile(config, `port: ${signal}
bind_addresses: [127.0.0.1]
rtc:
  tcp_port: 0
  udp_port: ${rtcUdp}
  node_ip: 127.0.0.1
  use_external_ip: false
  enable_loopback_candidate: true
  ips:
    includes: [127.0.0.1/32]
keys:
  ${localLiveKitCredentials.LIVEKIT_API_KEY}: ${localLiveKitCredentials.LIVEKIT_API_SECRET}
${options.autoCreate === false ? "room:\n  auto_create: false\n" : ""}`, { signal: startup });
    // The server honors environment overrides even when given --config.
    child = spawn(binary, ["--config", config, "--dev"], { stdio: "ignore", env: {} });
    phase = "ready";
    let spawnFailed = false; child.on("error", () => { spawnFailed = true; });
    const httpUrl = `http://127.0.0.1:${signal}`, url = `ws://127.0.0.1:${signal}`;
    for (let attempt = 0; attempt < 100; attempt++) {
      if (spawnFailed || child.exitCode !== null || child.signalCode !== null) throw new Error("local_livekit_server_exited");
      const probe = AbortSignal.any([startup, AbortSignal.timeout(1000)]);
      if (await fetch(httpUrl, { signal: probe }).then(response => response.ok, () => false)) return { url, httpUrl, close };
      await delay(100, undefined, { signal: startup });
    }
    throw new Error("local_livekit_server_not_ready");
  } catch (error) {
    // Docker can handle SIGINT/SIGTERM itself and return 128 + signal.
    const dockerInterrupted = error instanceof Error && (
      ("signal" in error && typeof error.signal === "string")
      || ("code" in error && (error.code === 130 || error.code === 143))
    );
    const interruptedCreate = phase === "create" && (startup.aborted || dockerInterrupted);
    console.warn("local_livekit_fixture_failure", JSON.stringify({ phase, elapsedMs: Date.now()-beganAt,
      timedOut: startup.aborted || Boolean(error && typeof error === "object" && "killed" in error && error.killed) }));
    try {
      await close();
    } finally {
      if (container) await removeFixtureContainer(container, interruptedCreate);
    }
    throw new Error(`local_livekit_fixture_failed:${phase}`);
  }
}
