// Housekeeping commands must be observational only. In particular SessionEnd
// cleanup must never resurrect a server that already idle-exited: that would
// make idle shutdown pointless. These tests run the real dispatcher with every
// mode's HTTP/CDP pair overridden to free ephemeral ports, so the shared
// 9220/9224 servers and their browsers are never touched.

import { test, describe } from "node:test";
import assert from "node:assert";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { connect as connectTcp, createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const SKILL_DIR = join(dirname(fileURLToPath(import.meta.url)), "..");
const DISPATCHER = join(SKILL_DIR, "dev-browser.sh");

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

async function freePorts(count: number): Promise<number[]> {
  const ports: number[] = [];
  while (ports.length < count) {
    const port = await freePort();
    if (!ports.includes(port)) ports.push(port);
  }
  return ports;
}

function canConnect(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connectTcp({ host: "127.0.0.1", port });
    const done = (yes: boolean): void => {
      socket.removeAllListeners();
      socket.destroy();
      resolve(yes);
    };
    socket.once("connect", () => { done(true); });
    socket.once("error", () => { done(false); });
    socket.setTimeout(350, () => { done(false); });
  });
}

/** Waits briefly because a cold-start regression can lag the dispatcher child. */
async function firstListener(ports: number[], timeoutMs = 500): Promise<number | null> {
  const deadline = Date.now() + timeoutMs;
  do {
    for (const port of ports) {
      if (await canConnect(port)) return port;
    }
    await sleep(150);
  } while (Date.now() < deadline);
  return null;
}

interface CommandResult {
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
}

function runDispatcher(args: string[], env: NodeJS.ProcessEnv, cwd: string): Promise<CommandResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(DISPATCHER, args, {
      cwd,
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d: Buffer) => { stdout += d.toString(); });
    child.stderr.on("data", (d: Buffer) => { stderr += d.toString(); });
    child.once("error", reject);
    child.once("exit", (code, signal) => { resolve({ code, signal, stdout, stderr }); });
  });
}

interface HousekeepingFixture {
  root: string;
  cwd: string;
  env: NodeJS.ProcessEnv;
  httpPorts: number[];
}

async function makeFixture(): Promise<HousekeepingFixture> {
  const root = mkdtempSync(join(tmpdir(), "dev-browser-housekeeping-"));
  const home = join(root, "home");
  const cwd = join(root, "project");
  mkdirSync(home, { recursive: true });
  mkdirSync(cwd, { recursive: true });
  // HOME is isolated so the audit log cannot leak into the user's real log,
  // but Playwright also keys its browser cache off HOME. Link the real cache
  // in: a regression that does cold-start then fails fast instead of spending
  // 30s downloading Chromium into a throwaway HOME.
  const realHome = process.env.HOME;
  if (realHome) {
    const cacheParts = process.platform === "darwin" ? ["Library", "Caches", "ms-playwright"] : [".cache", "ms-playwright"];
    const realCache = join(realHome, ...cacheParts);
    if (existsSync(realCache)) {
      mkdirSync(join(home, ...cacheParts.slice(0, -1)), { recursive: true });
      try { symlinkSync(realCache, join(home, ...cacheParts), "dir"); } catch { /* best effort */ }
    }
  }
  const [devHttp, devCdp, stealthHttp, stealthCdp, userHttp, userCdp] = (await freePorts(6)) as [number, number, number, number, number, number];
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: home,
    DEV_BROWSER_HOME: join(root, "dev-browser-home"),
    CLAUDE_TMP_ROOT: join(root, "claude-tmp"),
    DEV_BROWSER_DEV_HTTP_PORT: String(devHttp),
    DEV_BROWSER_DEV_CDP_PORT: String(devCdp),
    DEV_BROWSER_STEALTH_HTTP_PORT: String(stealthHttp),
    DEV_BROWSER_STEALTH_CDP_PORT: String(stealthCdp),
    DEV_BROWSER_USER_HTTP_PORT: String(userHttp),
    DEV_BROWSER_USER_CDP_PORT: String(userCdp),
    TMUX: "",
    TMUX_PANE: "",
  };
  return { root, cwd, env, httpPorts: [devHttp, stealthHttp, userHttp] };
}

async function cleanupFixture(fixture: HousekeepingFixture): Promise<void> {
  // If a regression DID cold-start a throwaway server, stop it through the same
  // exact-port dispatcher logic. All ports here belong to this fixture.
  await runDispatcher(["--dev", "--stop", "--force"], fixture.env, fixture.cwd).catch(() => undefined);
  await runDispatcher(["--stealth", "--stop", "--force"], fixture.env, fixture.cwd).catch(() => undefined);
  try { rmSync(fixture.root, { recursive: true, force: true }); } catch { /* best effort */ }
}

describe("housekeeping commands never cold-start a stopped server", () => {
  const cases = [
    {
      label: "--cleanup --mine",
      args: ["--cleanup", "--mine"],
      outputPattern: /nothing to clean up/i,
    },
    {
      label: "--status",
      args: ["--status"],
      outputPattern: /NOT RUNNING/,
    },
    {
      label: "--tabs",
      args: ["--tabs"],
      outputPattern: /server not running/i,
    },
    {
      label: "--stop",
      args: ["--dev", "--stop"],
      outputPattern: /not running/i,
    },
  ];

  for (const { label, args, outputPattern } of cases) {
    test(`${label} reports not running and leaves every ephemeral port closed`, async () => {
      const fixture = await makeFixture();
      try {
        const result = await runDispatcher(args, fixture.env, fixture.cwd);
        assert.strictEqual(result.code, 0, `${label} exited ${String(result.code)}\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}`);
        assert.match(
          `${result.stdout}\n${result.stderr}`,
          outputPattern,
          `${label} must report that the server is not running\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}`,
        );
        const listener = await firstListener(fixture.httpPorts);
        assert.strictEqual(
          listener,
          null,
          `${label} cold-started a server on ephemeral port ${String(listener)}\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}`,
        );
      } finally {
        await cleanupFixture(fixture);
      }
    });
  }

  test("read-only page inspection commands report not running instead of cold-starting", async () => {
    const inspectionCommands = [
      ["--inspect", "main"],
      ["--console-snapshot", "main"],
      ["--screenshot", "main"],
    ];

    for (const args of inspectionCommands) {
      const label = args.join(" ");
      const fixture = await makeFixture();
      try {
        const result = await runDispatcher(args, fixture.env, fixture.cwd);
        assert.strictEqual(result.code, 0, `${label} exited ${String(result.code)}\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}`);
        assert.match(
          `${result.stdout}\n${result.stderr}`,
          /not running/i,
          `${label} must report that the server is not running\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}`,
        );
        const listener = await firstListener(fixture.httpPorts);
        assert.strictEqual(
          listener,
          null,
          `${label} cold-started a server on ephemeral port ${String(listener)}\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}`,
        );
      } finally {
        await cleanupFixture(fixture);
      }
    }
  });
});
