// Idle-tab TTL (msg#10997): the server closes any tab nobody has touched for
// idleTtlMs. Runs its own headless servers on scratch ports with a tiny TTL so
// the sweep fires within seconds. Never touches the shared dev/stealth servers.
import { describe, test, expect, beforeAll, afterAll } from "../test-shim";
import { serve, type DevBrowserServer } from "../index";
import { chromium, type Browser, type Page } from "playwright";
import { join } from "path";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";

const PORT = 19322;
const CDP_PORT = 19323;
const OFF_PORT = 19324;
const OFF_CDP_PORT = 19325;
const TTL_MS = 2000;
const SWEEP_MS = 200;
// Long enough for several sweeps past the TTL, short of the touch cadence's gap.
const PAST_TTL_MS = TTL_MS + 6 * SWEEP_MS;
const TOUCH_EVERY_MS = 400;

const sleep = (ms: number): Promise<void> => new Promise<void>((r: () => void): void => { setTimeout(r, ms); });

async function api(port: number, method: string, path: string, body?: unknown): Promise<{ status: number; json: () => Promise<any> }> {
  const r = await fetch(`http://localhost:${port}${path}`, {
    method,
    headers: { "Content-Type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: r.status, json: () => r.json() as Promise<any> };
}

async function registeredNames(port: number): Promise<string[]> {
  return (await (await api(port, "GET", "/pages")).json()).pages as string[];
}

/** Touch a page through the HTTP API every TOUCH_EVERY_MS until stopped. */
function keepTouching(port: number, name: string): () => void {
  let on = true;
  void (async (): Promise<void> => {
    while (on) {
      await api(port, "GET", `/pages/${encodeURIComponent(name)}/url`).catch((): void => undefined);
      await sleep(TOUCH_EVERY_MS);
    }
  })();
  return (): void => { on = false; };
}

async function findTarget(browser: Browser, targetId: string): Promise<Page | null> {
  for (const ctx of browser.contexts()) {
    for (const p of ctx.pages()) {
      const s = await ctx.newCDPSession(p);
      try {
        const { targetInfo } = await s.send("Target.getTargetInfo");
        if (targetInfo.targetId === targetId) return p;
      } finally {
        await s.detach();
      }
    }
  }
  return null;
}

/** The attached client sees a new target a few ms after the server creates it. */
async function pageByTarget(browser: Browser, targetId: string): Promise<Page> {
  for (let attempt = 0; attempt < 40; attempt++) {
    const page = await findTarget(browser, targetId);
    if (page) return page;
    await sleep(50);
  }
  throw new Error(`target ${targetId} not found`);
}

let server: DevBrowserServer;
let offServer: DevBrowserServer;
let profileDir: string;
let offProfileDir: string;
let cdp: Browser;

beforeAll(async (): Promise<void> => {
  profileDir = mkdtempSync(join(tmpdir(), "dev-browser-idle-"));
  offProfileDir = mkdtempSync(join(tmpdir(), "dev-browser-idle-off-"));
  server = await serve({ port: PORT, cdpPort: CDP_PORT, headless: true, profileDir, idleTtlMs: TTL_MS, idleSweepIntervalMs: SWEEP_MS });
  offServer = await serve({ port: OFF_PORT, cdpPort: OFF_CDP_PORT, headless: true, profileDir: offProfileDir, idleTtlMs: 0, idleSweepIntervalMs: SWEEP_MS });
  cdp = await chromium.connectOverCDP(server.wsEndpoint);
}, 60000);

afterAll(async (): Promise<void> => {
  try { await cdp?.close(); } catch { void 0; /* already gone */ }
  if (server) await server.stop();
  if (offServer) await offServer.stop();
  for (const d of [profileDir, offProfileDir]) {
    try { rmSync(d, { recursive: true, force: true }); } catch { void 0; /* best effort */ }
  }
}, 30000);

describe("Idle-tab TTL", (): void => {
  test("GET /pages reports the TTL", async (): Promise<void> => {
    expect((await (await api(PORT, "GET", "/pages")).json()).idleTtlMs).toBe(TTL_MS);
    expect((await (await api(OFF_PORT, "GET", "/pages")).json()).idleTtlMs).toBe(0);
  });

  test("closes a stale registered page, keeps one that is being used", async (): Promise<void> => {
    expect((await api(PORT, "POST", "/pages", { name: "ttl-stale" })).status).toBe(200);
    expect((await api(PORT, "POST", "/pages", { name: "ttl-fresh" })).status).toBe(200);
    const stop = keepTouching(PORT, "ttl-fresh");
    try {
      await sleep(PAST_TTL_MS);
      const names = await registeredNames(PORT);
      expect(names.includes("ttl-stale")).toBe(false);
      expect(names.includes("ttl-fresh")).toBe(true);
    } finally {
      stop();
    }
    await api(PORT, "DELETE", "/pages/ttl-fresh");
  }, 30000);

  test("a main-frame navigation over raw CDP counts as activity", async (): Promise<void> => {
    const { targetId } = await (await api(PORT, "POST", "/pages", { name: "ttl-nav" })).json();
    const page = await pageByTarget(cdp, targetId);
    const deadline = Date.now() + PAST_TTL_MS;
    let i = 0;
    while (Date.now() < deadline) {
      // No HTTP call to the server: only the navigation can keep it alive.
      await page.goto(`data:text/html,<p>step ${String(i++)}</p>`);
      await sleep(TOUCH_EVERY_MS);
    }
    expect((await registeredNames(PORT)).includes("ttl-nav")).toBe(true);
    await api(PORT, "DELETE", "/pages/ttl-nav");
  }, 30000);

  test("closes an idle unregistered tab, keeps a navigating one", async (): Promise<void> => {
    const ctx = cdp.contexts()[0]!;
    const idle = await ctx.newPage();
    await idle.goto("data:text/html,<p>orphan</p>");
    const busy = await ctx.newPage();
    const deadline = Date.now() + PAST_TTL_MS;
    let i = 0;
    while (Date.now() < deadline) {
      await busy.goto(`data:text/html,<p>busy ${String(i++)}</p>`);
      await sleep(TOUCH_EVERY_MS);
    }
    expect(idle.isClosed()).toBe(true);
    expect(busy.isClosed()).toBe(false);
    await busy.close();
  }, 30000);

  test("TTL 0 disables the sweep", async (): Promise<void> => {
    expect((await api(OFF_PORT, "POST", "/pages", { name: "ttl-off" })).status).toBe(200);
    await sleep(PAST_TTL_MS);
    expect((await registeredNames(OFF_PORT)).includes("ttl-off")).toBe(true);
  }, 30000);
});
