// Server lifecycle integration tests for the macOS reboot blocker: an idle
// server must exit on its own, must not exit underneath a live page, and a
// SIGTERM must take the whole spawned Chrome tree with it. These run REAL
// server.sh processes on free ports with throwaway DEV_BROWSER_HOME dirs —
// never the shared dev/stealth servers or their fixed ports.

import { test, describe } from "node:test";
import assert from "node:assert";
import { spawn, execFileSync, type ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createServer } from "node:net";
import { chromium, type Browser } from "playwright";

const SKILL_DIR = join(dirname(fileURLToPath(import.meta.url)), "..");
const IDLE_MIN = "0.05"; // 3 seconds — small enough for tests, still minutes-shaped like production.

const sleep = (ms: number): Promise<void> => new Promise((resolve) => { setTimeout(resolve, ms); });

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = createServer();
    s.once("error", reject);
    s.listen(0, "127.0.0.1", () => {
      const port = (s.address() as { port: number }).port;
      s.close(() => { resolve(port); });
    });
  });
}

interface StartedServer {
  child: ChildProcess;
  home: string;
  profileDir: string;
  httpPort: number;
  cdpPort: number;
  output: () => string;
}

async function waitForServer(httpPort: number, child: ChildProcess, output: () => string): Promise<void> {
  // Chromium launches contend with the rest of this suite on a loaded Mac;
  // the 2026-12-16 baseline lost one server at ~22s even though it was healthy.
  const deadline = Date.now() + 30000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null || child.signalCode !== null) {
      throw new Error(`server exited during startup (code ${String(child.exitCode)}, signal ${String(child.signalCode)})\n${output()}`);
    }
    try {
      const r = await fetch(`http://127.0.0.1:${httpPort}/health`, { signal: AbortSignal.timeout(700) });
      if ((await r.text()) === "ok") return;
    } catch { /* not up yet */ }
    await sleep(150);
  }
  throw new Error(`server did not become healthy within 30s\n${output()}`);
}

function waitForExit(child: ChildProcess, timeoutMs: number): Promise<{ code: number | null; signal: NodeJS.Signals | null } | null> {
  if (child.exitCode !== null || child.signalCode !== null) {
    return Promise.resolve({ code: child.exitCode, signal: child.signalCode });
  }
  return new Promise((resolve) => {
    const timer = setTimeout(() => { resolve(null); }, timeoutMs);
    child.once("exit", (code: number | null, signal: NodeJS.Signals | null) => {
      clearTimeout(timer);
      resolve({ code, signal });
    });
  });
}

/** PIDs of any Chrome-for-Testing process carrying this exact throwaway profile. */
function chromePidsForProfile(profileDir: string): number[] {
  let out = "";
  try {
    out = execFileSync("ps", ["-axo", "pid=,command="], { encoding: "utf8" });
  } catch {
    return [];
  }
  return out.split("\n")
    .filter((line) => line.includes(profileDir) && line.includes("Google Chrome for Testing"))
    .map((line) => Number.parseInt(line.trim().split(/\s+/, 1)[0] ?? "", 10))
    .filter((pid) => Number.isInteger(pid) && pid > 0);
}

async function startThrowawayServer(idleMin: string): Promise<StartedServer> {
  const home = mkdtempSync(join(tmpdir(), "dev-browser-server-lifecycle-"));
  const httpPort = await freePort();
  const cdpPort = await freePort();
  let output = "";
  const child = spawn("./server.sh", [], {
    cwd: SKILL_DIR,
    detached: true, // own process group, so test cleanup can never hit the shared servers
    env: {
      ...process.env,
      DEV_BROWSER_HOME: home,
      BROWSER_MODE: "dev",
      HTTP_PORT: String(httpPort),
      CDP_PORT: String(cdpPort),
      DEV_BROWSER_SERVER_IDLE_MIN: idleMin,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout?.on("data", (d: Buffer) => { output += d.toString(); });
  child.stderr?.on("data", (d: Buffer) => { output += d.toString(); });
  const started: StartedServer = {
    child,
    home,
    profileDir: join(home, "profiles", "dev", "browser-data"),
    httpPort,
    cdpPort,
    output: () => output,
  };
  try {
    await waitForServer(httpPort, child, started.output);
  } catch (err) {
    await cleanupThrowawayServer(started);
    throw err;
  }
  return started;
}

async function post(httpPort: number, path: string, body: unknown): Promise<void> {
  const r = await fetch(`http://127.0.0.1:${httpPort}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  assert.strictEqual(r.status, 200, `POST ${path} failed: ${await r.text()}`);
}

async function cleanupThrowawayServer(started: StartedServer): Promise<void> {
  const pid = started.child.pid;
  if (pid && started.child.exitCode === null && started.child.signalCode === null) {
    try { process.kill(-pid, "SIGTERM"); } catch { /* process group already gone */ }
    if ((await waitForExit(started.child, 2500)) === null) {
      try { process.kill(-pid, "SIGKILL"); } catch { /* process group already gone */ }
      await waitForExit(started.child, 1000);
    }
  }
  // The server should have reaped Chrome itself; this is only test cleanup for
  // a regression, and the exact profile dir makes ownership unambiguous.
  for (const chromePid of chromePidsForProfile(started.profileDir)) {
    try { process.kill(chromePid, "SIGKILL"); } catch { /* already gone */ }
  }
  try { rmSync(started.home, { recursive: true, force: true }); } catch { /* best effort */ }
}

describe("server lifecycle (real server.sh child processes)", () => {
  test("exits cleanly after the configured idle timeout when no page exists", async () => {
    const started = await startThrowawayServer(IDLE_MIN);
    try {
      const exit = await waitForExit(started.child, 12000);
      assert.notStrictEqual(exit, null, `server did not idle-exit within 12s\n${started.output()}`);
      assert.strictEqual(exit?.code, 0, `idle exit should be a clean exit 0\n${started.output()}`);
      assert.doesNotMatch(started.output(), /unsettled top-level await/);
      assert.match(started.output(), /\[idle-exit\]/, "idle exit must be logged with its reason");
      assert.deepStrictEqual(chromePidsForProfile(started.profileDir), [], "idle exit must not leave Chrome behind");
    } finally {
      await cleanupThrowawayServer(started);
    }
  });

  test("an unregistered leftover tab does not veto server idle exit", async () => {
    const started = await startThrowawayServer(IDLE_MIN);
    let browser: Browser | null = null;
    try {
      const versionResponse = await fetch(`http://127.0.0.1:${started.cdpPort}/json/version`);
      assert.strictEqual(versionResponse.status, 200);
      const { webSocketDebuggerUrl } = await versionResponse.json() as { webSocketDebuggerUrl: string };
      browser = await chromium.connectOverCDP(webSocketDebuggerUrl);
      const session = await browser.newBrowserCDPSession();
      let targetId = "";
      try {
        const created = await session.send("Target.createTarget", { url: "about:blank", background: true }) as { targetId: string };
        targetId = created.targetId;
      } finally {
        await session.detach().catch(() => undefined);
      }
      assert.ok(targetId, "test setup must create an unregistered CDP tab");
      const tabs = await (await fetch(`http://127.0.0.1:${started.cdpPort}/json/list`)).json() as Array<{ id?: string; type?: string; url?: string }>;
      assert.ok(
        tabs.some((tab) => tab.id === targetId && tab.type === "page"),
        `unregistered target ${targetId} missing from CDP tab list: ${JSON.stringify(tabs)}`,
      );
      const registryResponse = await (await fetch(`http://127.0.0.1:${started.httpPort}/pages`)).json() as { pages?: string[] };
      assert.deepStrictEqual(registryResponse.pages ?? [], [], "the leftover tab must not be registered");

      const exit = await waitForExit(started.child, 12000);
      assert.notStrictEqual(
        exit,
        null,
        `an unregistered tab kept the server alive past its idle deadline\n${started.output()}`,
      );
      assert.strictEqual(exit?.code, 0, `idle exit should be a clean exit 0\n${started.output()}`);
      assert.match(started.output(), /\[idle-exit\]/);
    } finally {
      if (browser) await browser.close().catch(() => undefined);
      await cleanupThrowawayServer(started);
    }
  });

  test("does not idle-exit while a registered page exists", async () => {
    const started = await startThrowawayServer(IDLE_MIN);
    try {
      await post(started.httpPort, "/pages", { name: "lifecycle-page" });
      await sleep(4500); // past the 3s idle timeout
      assert.strictEqual(started.child.exitCode, null, `server exited while a page existed\n${started.output()}`);
      assert.strictEqual(started.child.signalCode, null);
      assert.doesNotMatch(started.output(), /\[idle-exit\]/);

      const r = await fetch(`http://127.0.0.1:${started.httpPort}/pages/lifecycle-page`, { method: "DELETE" });
      assert.strictEqual(r.status, 200);
      const exit = await waitForExit(started.child, 9000);
      assert.notStrictEqual(exit, null, "after the last page closes, the idle timer must be allowed to fire");
    } finally {
      await cleanupThrowawayServer(started);
    }
  });

  test("housekeeping traffic does not reset the server idle clock", async () => {
    const started = await startThrowawayServer(IDLE_MIN);
    try {
      const trafficStartedAt = Date.now();
      const stopTrafficAt = trafficStartedAt + 5600;
      while (Date.now() < stopTrafficAt && started.child.exitCode === null && started.child.signalCode === null) {
        // SessionEnd cleanup and status/diagnostic commands generate exactly
        // this shape of traffic: health probes, registry listing, server info,
        // and page-close calls. None of it is a user driving a browser page.
        await Promise.allSettled([
          fetch(`http://127.0.0.1:${started.httpPort}/health`),
          fetch(`http://127.0.0.1:${started.httpPort}/`),
          fetch(`http://127.0.0.1:${started.httpPort}/pages`),
          fetch(`http://127.0.0.1:${started.httpPort}/pages/not-registered`, { method: "DELETE" }),
        ]);
        await sleep(550);
      }

      const exit = await waitForExit(started.child, 2500);
      assert.notStrictEqual(
        exit,
        null,
        `housekeeping traffic kept the server alive past its idle deadline\n${started.output()}`,
      );
      assert.match(started.output(), /\[idle-exit\]/);
    } finally {
      await cleanupThrowawayServer(started);
    }
  });

  test("a page-action request resets the server idle clock", async () => {
    const started = await startThrowawayServer(IDLE_MIN);
    try {
      const healthyAt = Date.now();
      await sleep(1600); // still inside the 3s idle window measured from startup
      const r = await fetch(`http://127.0.0.1:${started.httpPort}/pages/action-probe/url`);
      assert.strictEqual(r.status, 404, "the probe needs no registered page; the route shape is what marks real use");

      await sleep(1900); // now past the original startup-centered idle deadline
      assert.strictEqual(
        started.child.exitCode,
        null,
        `server exited on the pre-action idle clock; /pages/:name/... did not reset it\n${started.output()}`,
      );
      assert.ok(Date.now() - healthyAt >= 3400, "test timing must pass the original idle deadline before asserting survival");

      const exit = await waitForExit(started.child, 4500);
      assert.notStrictEqual(exit, null, `server did not exit after the action-centered idle timeout\n${started.output()}`);
      assert.match(started.output(), /\[idle-exit\]/);
    } finally {
      await cleanupThrowawayServer(started);
    }
  });

  test("SIGTERM to the server pid leaves no Chrome process for its profile", async () => {
    const started = await startThrowawayServer("0");
    try {
      await post(started.httpPort, "/pages", { name: "sigterm-page" });
      assert.ok(chromePidsForProfile(started.profileDir).length > 0, "test setup must have a real Chrome tree");
      const pid = started.child.pid;
      assert.ok(pid, "spawned server has a pid");
      process.kill(pid, "SIGTERM");
      const exit = await waitForExit(started.child, 10000);
      assert.notStrictEqual(exit, null, `server did not exit on SIGTERM\n${started.output()}`);
      await sleep(1000); // helpers can lag the browser process by a few hundred ms
      assert.deepStrictEqual(chromePidsForProfile(started.profileDir), [], "SIGTERM orphaned part of the Chrome tree");
    } finally {
      await cleanupThrowawayServer(started);
    }
  });
});
