// Live GUI check: all dev-browser pages live as TABS in ONE window, and every
// page still renders (dev-browser#5 must not regress).
//
// fd61f81 fixed the background-tab screenshot hang by giving every page its own
// window ({background:true, newWindow:true}) — correct rendering, but N windows
// of chaos. This test is the oracle for the follow-up: a single shared window.
//
// On a throwaway server (spare ports, scratch DEV_BROWSER_HOME — the shared
// dev/stealth servers on 9220/9224 are never touched) it:
//   1. opens 5 pages through POST /pages,
//   2. asks the browser (Browser.getWindowForTarget) for each target's window —
//      all five MUST share one windowId,
//   3. screenshots page #1 (the oldest, NOT the newest) through the server
//      endpoint AND through a client-side Playwright page.screenshot() —
//      each must return in < 5 s,
//   4. counts requestAnimationFrame ticks on a client-attached page — a tab
//      that renders must tick (0 fps was the dev-browser#5 signature),
//   5. samples `lsappinfo front` every ~25 ms for the whole run — the
//      automation browser must never become frontmost.
//
// FAILS on fd61f81..pre-fix main: the five pages land in five different
// windows, so the shared-windowId assertion fails first.
//
// Run: ./node_modules/.bin/tsx test-one-window.ts
import { spawn, execFile, type ChildProcess } from "child_process";
import { mkdtempSync, rmSync, existsSync, statSync } from "fs";
import { join, dirname } from "path";
import { tmpdir } from "os";
import { fileURLToPath } from "url";
import { chromium, type Browser } from "playwright";
import { connect } from "./src/client.js";

const here = dirname(fileURLToPath(import.meta.url));
const HTTP_PORT = 9360;
const CDP_PORT = 9361;
const AUTOMATION_APP_RE = /Chrome for Testing|Chromium/i;
const SAMPLE_MS = 25;
const HEALTH_TIMEOUT_MS = 60_000;
const SCREENSHOT_BUDGET_MS = 5_000;
const PAGE_COUNT = 5;

const sleep = (ms: number): Promise<void> => new Promise((r): void => { setTimeout(r, ms); });

function frontmost(): Promise<string> {
  return new Promise((resolve): void => {
    execFile("lsappinfo", ["front"], (e1, asn): void => {
      if (e1) { resolve("?"); return; }
      execFile("lsappinfo", ["info", "-only", "name", asn.trim()], (e2, out): void => {
        const m = /"LSDisplayName"="([^"]*)"/.exec(out ?? "");
        resolve(e2 || !m ? "?" : m[1]);
      });
    });
  });
}

// Same judge as test-focus-launch.ts: a raise right after a human mouse CLICK
// on the automation window is not a steal. JXA reads CGEventSource without a
// TCC grant (osascript AppleScript answers -1743 from this context).
function humanIdleSeconds(): Promise<number> {
  return new Promise((resolve): void => {
    execFile("osascript", ["-l", "JavaScript", "-e",
      "ObjC.import('CoreGraphics'); Math.min($.CGEventSourceSecondsSinceLastEventType(1, 1), $.CGEventSourceSecondsSinceLastEventType(1, 3))"],
    (e, out): void => { const v = Number(String(out).trim()); resolve(e || !Number.isFinite(v) ? 0 : v); });
  });
}
const HUMAN_QUIET_S = 1.0;

async function post(url: string, body: unknown): Promise<{ ok: boolean; status: number; json: any }> {
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  return { ok: res.ok, status: res.status, json: await res.json().catch(() => null) };
}

class Harness {
  phase = "start";
  readonly seen = new Map<string, number>();
  readonly stolenIn = new Set<string>();
  readonly humanRaised = new Set<string>();
  private prev = "";
  private sampling = true;
  private sampler: Promise<void>;
  private servers: ChildProcess[] = [];
  private browserPids: number[] = [];
  log = "";

  constructor(readonly home: string) {
    this.sampler = this.sample();
  }

  private async sample(): Promise<void> {
    while (this.sampling) {
      const app = await frontmost();
      this.seen.set(app, (this.seen.get(app) ?? 0) + 1);
      if (AUTOMATION_APP_RE.test(app) && !AUTOMATION_APP_RE.test(this.prev)) {
        const idle = await humanIdleSeconds();
        (idle >= HUMAN_QUIET_S ? this.stolenIn : this.humanRaised).add(`${this.phase} (last click ${idle.toFixed(1)}s ago)`);
      }
      this.prev = app;
      await sleep(SAMPLE_MS);
    }
  }

  async startServer(): Promise<void> {
    const server = spawn("./server.sh", [], {
      cwd: here,
      env: { ...process.env, BROWSER_MODE: "dev", HTTP_PORT: String(HTTP_PORT), CDP_PORT: String(CDP_PORT), DEV_BROWSER_HOME: this.home },
      stdio: ["ignore", "pipe", "pipe"],
      detached: true,
    });
    this.servers.push(server);
    server.stdout!.on("data", (d): void => { this.log += d; });
    server.stderr!.on("data", (d): void => { this.log += d; });
    const deadline = Date.now() + HEALTH_TIMEOUT_MS;
    while (Date.now() < deadline) {
      const healthy = await fetch(`http://127.0.0.1:${HTTP_PORT}/health`).then((r) => r.ok, () => false);
      if (healthy) return;
      await sleep(200);
    }
    throw new Error(`server never became healthy\n${this.log}`);
  }

  // Ask the browser which window a target lives in.
  async windowIdFor(browser: Browser, targetId: string): Promise<number> {
    const session = await browser.newBrowserCDPSession();
    try {
      const { windowId } = await session.send("Browser.getWindowForTarget", { targetId }) as { windowId: number };
      return windowId;
    } finally {
      await session.detach().catch(() => undefined);
    }
  }

  // The browser pid behind our CDP port — recorded so cleanup kills a KNOWN
  // pid, never a pattern.
  async recordBrowserPid(): Promise<void> {
    const b = await chromium.connectOverCDP(`http://127.0.0.1:${CDP_PORT}`);
    try {
      const session = await b.newBrowserCDPSession();
      const { processInfo } = await session.send("SystemInfo.getProcessInfo");
      const proc = processInfo.find((p): boolean => p.type === "browser");
      if (proc) this.browserPids.push(proc.id);
      await session.detach().catch(() => undefined);
    } finally {
      await b.close().catch(() => undefined);
    }
  }

  killEverything(): void {
    for (const server of this.servers.splice(0)) {
      try { process.kill(-server.pid!, "SIGKILL"); } catch { /* already gone */ }
    }
    for (const pid of this.browserPids.splice(0)) {
      try { process.kill(pid, "SIGKILL"); } catch { /* already gone */ }
    }
  }

  async stop(): Promise<void> {
    this.sampling = false;
    await this.sampler;
    this.killEverything();
  }
}

async function main(): Promise<number> {
  const before = await frontmost();
  if (AUTOMATION_APP_RE.test(before)) {
    console.error(`precondition: frontmost is already "${before}" - focus another app first`);
    return 2;
  }
  const home = mkdtempSync(join(process.env.DEV_BROWSER_TEST_TMP || tmpdir(), "dbonewin-"));
  const h = new Harness(home);
  const failures: string[] = [];
  let browser: Browser | null = null;
  const pageNames = Array.from({ length: PAGE_COUNT }, (_, i): string => `ow-${i + 1}`);
  try {
    h.phase = "server-start";
    await h.startServer();
    await h.recordBrowserPid();

    // 1. Open 5 pages through the public API.
    h.phase = "create-5-pages";
    const targetIds: Record<string, string> = {};
    for (const name of pageNames) {
      const r = await post(`http://127.0.0.1:${HTTP_PORT}/pages`, { name });
      if (!r.ok) throw new Error(`POST /pages ${name} -> ${r.status}: ${JSON.stringify(r.json)}`);
      targetIds[name] = r.json.targetId;
    }

    // Give ow-1 real content so its screenshot proves a rendered page.
    h.phase = "goto-ow-1";
    const g = await post(`http://127.0.0.1:${HTTP_PORT}/pages/ow-1/goto`, { url: "https://example.com/" });
    if (!g.ok) throw new Error(`goto ow-1 -> ${g.status}: ${JSON.stringify(g.json)}`);

    // 2. Same windowId for all five.
    h.phase = "window-ids";
    browser = await chromium.connectOverCDP(`http://127.0.0.1:${CDP_PORT}`);
    const windowIds = new Map<string, number>();
    for (const name of pageNames) {
      windowIds.set(name, await h.windowIdFor(browser, targetIds[name]));
    }
    const distinct = new Set(windowIds.values());
    console.log(`windowIds: ${JSON.stringify(Object.fromEntries(windowIds))}`);
    if (distinct.size !== 1) {
      failures.push(`pages are spread over ${distinct.size} windows (want 1): ${[...windowIds.entries()].map(([n, w]) => `${n}=${w}`).join(", ")}`);
    }

    // 3a. Server-endpoint screenshot of page #1 — the oldest tab, not the newest.
    h.phase = "server-screenshot-ow-1";
    let t0 = Date.now();
    const s = await post(`http://127.0.0.1:${HTTP_PORT}/pages/ow-1/screenshot`, { path: join(home, "ow-1-server.png"), fullPage: false });
    const serverShotMs = Date.now() - t0;
    const serverShotPath = join(home, "ow-1-server.png");
    if (!s.ok) {
      failures.push(`server screenshot failed: ${JSON.stringify(s.json)}`);
    } else if (serverShotMs >= SCREENSHOT_BUDGET_MS) {
      failures.push(`server screenshot took ${serverShotMs}ms (budget ${SCREENSHOT_BUDGET_MS}ms)`);
    } else if (!existsSync(serverShotPath) || statSync(serverShotPath).size < 1000) {
      failures.push(`server screenshot missing/empty at ${serverShotPath}`);
    }
    console.log(`server screenshot of ow-1: ${serverShotMs}ms`);

    // 3b. Client-side Playwright screenshot of page #1 — the path builtins and
    // user scripts actually take. Attach moves through POST /pages, so the page
    // must be renderable by the time screenshot() asks for a frame.
    h.phase = "client-screenshot-ow-1";
    const client = await connect(`http://127.0.0.1:${HTTP_PORT}`);
    const page = await client.page("ow-1");

    // A page that renders ticks rAF; 0 fps was the dev-browser#5 signature.
    // (string form: tsx/esbuild's __name helper must not leak into the page)
    h.phase = "raf-ow-1";
    const frames = await page.evaluate(`new Promise((resolve) => {
      let n = 0;
      const tick = () => { n += 1; requestAnimationFrame(tick); };
      requestAnimationFrame(tick);
      setTimeout(() => { resolve(n); }, 1000);
    })`) as number;
    console.log(`rAF ticks in 1s on ow-1: ${frames}`);
    if (frames === 0) failures.push("ow-1 ran 0 requestAnimationFrame ticks in 1s — tab is not rendering");

    h.phase = "client-screenshot-ow-1";
    t0 = Date.now();
    const clientShotPath = join(home, "ow-1-client.png");
    await page.screenshot({ path: clientShotPath, timeout: 10_000 }).catch((e: unknown): void => {
      failures.push(`client screenshot threw after ${Date.now() - t0}ms: ${String(e)}`);
    });
    const clientShotMs = Date.now() - t0;
    if (clientShotMs >= SCREENSHOT_BUDGET_MS && !failures.some((f): boolean => f.includes("client screenshot"))) {
      failures.push(`client screenshot took ${clientShotMs}ms (budget ${SCREENSHOT_BUDGET_MS}ms)`);
    } else if (existsSync(clientShotPath) && statSync(clientShotPath).size >= 1000) {
      console.log(`client screenshot of ow-1: ${clientShotMs}ms`);
    } else if (!failures.some((f): boolean => f.includes("client screenshot"))) {
      failures.push(`client screenshot missing/empty at ${clientShotPath}`);
    }
    await client.disconnect();

    h.phase = "settle";
    await sleep(1500);
  } catch (err) {
    console.error(`${h.phase}: ${String(err)}\n--- server log (tail) ---\n${h.log.split("\n").slice(-40).join("\n")}`);
    failures.push(`${h.phase}: ${String(err)}`);
  } finally {
    try { await browser?.close(); } catch { /* disconnect only */ }
    await h.stop();
    rmSync(home, { recursive: true, force: true });
  }

  console.log(`frontmost before: ${before}`);
  console.log(`frontmost samples: ${JSON.stringify(Object.fromEntries(h.seen))}`);
  if (h.humanRaised.size) console.log(`ignored, human click just before: ${[...h.humanRaised].join(", ")}`);
  if (h.stolenIn.size) failures.push(`automation browser took focus during: ${[...h.stolenIn].join(", ")}`);
  if (failures.length) {
    console.log(`FAIL:\n${failures.map((f): string => `  - ${f}`).join("\n")}`);
    return 1;
  }
  console.log(`PASS: ${PAGE_COUNT} pages share one window, page #1 screenshots < ${SCREENSHOT_BUDGET_MS}ms via server AND client, frontmost never moved`);
  return 0;
}

main().then((c): never => process.exit(c), (e): never => { console.error(e); process.exit(1); });
