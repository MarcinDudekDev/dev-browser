import express, { type Express, type Request, type Response, type NextFunction } from "express";
import {
  chromium,
  type Browser,
  type BrowserContext,
  type CDPSession,
  type Frame,
  type Page,
} from "playwright";
import { mkdirSync, existsSync, readFileSync, writeFileSync } from "fs";
import { execFile, spawn, type ChildProcess } from "child_process";
import { join, isAbsolute, resolve } from "path";
import type { Socket } from "net";
import type {
  ServeOptions,
  GetPageRequest,
  GetPageResponse,
  ListPagesResponse,
  ServerInfoResponse,
} from "./types";
import {
  humanMouseMove,
  getElementCenter,
  startIdleMovement,
  stopIdleMovement,
} from "./mouse-human";
import { resolveField, smartFill } from "./resolve-field.js";
import { getSnapshotScript } from "./snapshot/browser-script";
import { CDPConnection, makeUserContext } from "./cdp-page.js";
import { freeCdpPort, resolveSingletonLock } from "./chrome-profile.js";
import { fetchWithRetry } from "./fetch-retry.js";

export type { ServeOptions, GetPageResponse, ListPagesResponse, ServerInfoResponse };

export interface DevBrowserServer {
  wsEndpoint: string;
  port: number;
  pageNames: () => string[];
  stop: () => Promise<void>;
}

// ── Module-scope constants ──────────────────────────────────────
const HTTP = {
  OK: 200,
  BAD_REQUEST: 400,
  NOT_FOUND: 404,
  TIMEOUT: 408,
  GONE: 410,
  TOO_MANY_REQUESTS: 429,
  SERVER_ERROR: 500,
  BAD_GATEWAY: 502,
  SERVICE_UNAVAILABLE: 503,
} as const;

const TIMEOUTS = {
  STALE_PROCESS_KILL: 1000,
  SETTLE: 2000,
  NAVIGATION: 3000,
  SHORT: 5000,
  MEDIUM: 10000,
  LONG: 30000,
  // Per-attempt bound for DevTools HTTP probes (fetch-retry.ts) — covers
  // connect + headers + body. Bare fetch() let a spawned Chrome that accepts
  // TCP but never answers park each attempt on undici's ~300s timeout; x30
  // retries meant launchBrowserContext never returned, relaunchInFlight never
  // settled, and POST /pages hung with no 503 (issue #4 follow-up, 2026-09-29).
  FETCH_ATTEMPT: 2000,
} as const;

// Idle-tab TTL (msg#10997, 2026-12-01): sessions open tabs in the shared
// browser and never close them, and long-running sessions never reach the
// SessionEnd hook that would. See sweepIdlePages().
const DEFAULT_IDLE_TTL_MIN = 30;
const DEFAULT_IDLE_SWEEP_SEC = 60;
// Server-level idle shutdown (msg#12554, 2026-12-16): an unused automation
// browser is a macOS GUI app whose native Quit is held open by Chromium's
// remote-debugging keepalive, so it must not sit around until reboot.
const DEFAULT_SERVER_IDLE_MIN = 1;
const SERVER_IDLE_CHECK_MS = 1000;
const MS_PER_SEC = 1000;
const MS_PER_MIN = 60 * MS_PER_SEC;

/** A non-negative number from the environment, or the fallback when unset/garbage. */
function envNumber(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === "") return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

const LIMITS = {
  SMALL_STEP: 5,
  CLICK_PADDING: 8,
  MEDIUM_STEP: 10,
  MOVE_STEP: 15,
  LARGE_STEP: 20,
  CAPTCHA_OFFSET: 28,
  SCROLL_STEP: 30,
  MOUSE_IDLE: 50,
  MOUSE_RANGE: 60,
  MOUSE_JITTER: 100,
  MAX_PAGE_NAME: 256,
  // Open tabs cost ~85 MB of browser RSS EACH (measured: 0 tabs = 101 MB,
  // 65 tabs = 5488 MB). Tabs also linger — sessions reuse names but rarely close
  // pages, so a sweep that opens a tab per URL can leave GBs resident in the
  // SHARED browser, hurting every other session. Cap what one project can hold.
  // Override per-server with DEV_BROWSER_MAX_PAGES.
  MAX_PAGES_PER_PROJECT: Number(process.env.DEV_BROWSER_MAX_PAGES ?? 5),
  RETRY_DELAY: 500,
  MAX_TEXT_LENGTH: 30,
  MAX_VALUE_LENGTH: 20,
  MAX_SRC_LENGTH: 60,
  MAX_IFRAMES: 5,
  MAX_BUTTONS: 8,
  MAX_INPUTS: 10,
  MAX_LINKS: 15,
} as const;

const DEFAULT_CDP_PORT = 9223;
const DEFAULT_USER_CDP_PORT = 9222;
const MAX_PORT = 65535;
const DEFAULT_MAX_RETRIES = 5;
const DEFAULT_RETRY_DELAY = 500;

// ── Focus preservation (macOS, headful only) ────────────────────
// Creating a tab in a HEADFUL Chromium activates the app and yanks focus away
// from whatever the human is typing into. Measured on macOS: reusing an existing
// page steals nothing, creating a tab makes "Google Chrome for Testing"
// frontmost. Nothing in this codebase calls bringToFront() — Chromium does it on
// its own, and there is no flag to disable it.
//
// A SINGLE restore right after newPage() is not enough, and the first cut of this
// fix shipped exactly that. Measured with a high-frequency frontmost sampler:
// Chromium raises its window a beat AFTER newPage() resolves, so one restore fires
// too early, loses the race, and the browser sits frontmost for ~100ms — long
// enough to swallow a keystroke or flash the window. So we REASSERT: for a short
// window after create, whenever the automation browser is frontmost, hand focus
// back to whoever had it, until it stays put.
//
// We only ever reclaim FROM the automation browser (matched by name), never from
// an app the human deliberately switched to mid-window. Best-effort throughout:
// never blocks or fails page creation, tolerates missing automation permission.
const isMac = process.platform === "darwin";

// The macOS process name of our own headful automation browser — the only app we
// steal focus back from. Playwright's bundled Chromium reports "Google Chrome for
// Testing"; a system Chromium channel reports "Chromium".
const AUTOMATION_APP_RE = /Chrome for Testing|Chromium/i;
const FOCUS_REASSERT_WINDOW_MS = 800;
const FOCUS_REASSERT_POLL_MS = 80;

async function frontmostApp(): Promise<string | undefined> {
  if (!isMac) return undefined;
  return new Promise<string | undefined>((resolve): void => {
    execFile(
      "osascript",
      [
        "-e",
        'tell application "System Events" to get name of first application process whose frontmost is true',
      ],
      (err: unknown, stdout: string): void => {
        resolve(err ? undefined : stdout.trim() || undefined);
      }
    );
  });
}

function activateApp(appName: string): Promise<void> {
  return new Promise<void>((resolve): void => {
    execFile(
      "osascript",
      ["-e", `tell application "${appName.replace(/"/g, "")}" to activate`],
      (): void => {
        // best-effort: the app may have quit, or lack automation permission
        resolve();
      }
    );
  });
}

// Fire-and-forget from the caller (do not await — it must not delay the API
// response). Reasserts focus for up to FOCUS_REASSERT_WINDOW_MS, giving up once
// the target has stayed frontmost across two consecutive polls.
async function restoreFocus(appName: string | undefined): Promise<void> {
  // If the human was already in the automation browser, there is nothing to
  // restore — leave them there.
  if (!isMac || !appName || AUTOMATION_APP_RE.test(appName)) return;
  const deadline = Date.now() + FOCUS_REASSERT_WINDOW_MS;
  let stableChecks = 0;
  while (Date.now() < deadline) {
    const now = await frontmostApp();
    if (now !== undefined && AUTOMATION_APP_RE.test(now)) {
      await activateApp(appName); // the browser grabbed focus — take it back
      stableChecks = 0;
    } else if (++stableChecks >= 2) {
      return; // frontmost is no longer the browser, twice running — settled
    }
    await new Promise<void>((resolve: () => void): void => {
      setTimeout(resolve, FOCUS_REASSERT_POLL_MS);
    });
  }
}

// Helper to add timeout to promises. The timer is cleared when the wrapped
// promise settles first — otherwise every fast operation leaves a live timer
// behind, and a server that has fully cleaned up still cannot exit until the
// slowest timeout (page.close is 10s) happens to expire.
function withTimeout<T>(promise: Promise<T>, milliseconds: number, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeoutPromise = new Promise<never>((_: unknown, reject: (reason: Error) => void): void => {
    timer = setTimeout((): void => {
      reject(new Error(`Timeout: ${message}`));
    }, milliseconds);
  });
  return Promise.race([promise, timeoutPromise]).finally((): void => {
    if (timer) clearTimeout(timer);
  });
}

/**
 * Fix Chrome preferences to prevent crash recovery dialog and auto-restore sessions.
 * Must be called BEFORE launching browser.
 */
function fixChromePreferences(userDataDir: string): void {
  const prefsPath = join(userDataDir, "Default", "Preferences");
  const prefsDir = join(userDataDir, "Default");

  // Ensure Default directory exists
  mkdirSync(prefsDir, { recursive: true });

  let prefs: Record<string, unknown> = {};

  // Load existing preferences if they exist
  if (existsSync(prefsPath)) {
    try {
      const content = readFileSync(prefsPath, "utf-8");
      prefs = JSON.parse(content);
      console.log("Loaded existing Chrome preferences");
    } catch (err) {
      console.warn("Could not parse Chrome preferences, creating new:", err);
      prefs = {};
    }
  }

  // Initialize nested objects if they don't exist
  if (!prefs.profile || typeof prefs.profile !== "object") {
    prefs.profile = {};
  }
  if (!prefs.session || typeof prefs.session !== "object") {
    prefs.session = {};
  }

  const profile = prefs.profile as Record<string, unknown>;
  const session = prefs.session as Record<string, unknown>;

  // Check if this was a crash
  const wasCrashed = profile.exit_type === "Crashed";
  if (wasCrashed) {
    console.log("Detected previous crash - fixing preferences for auto-restore");
  }

  // Fix settings to prevent crash dialog and enable auto-restore:
  // 1. exit_type = "Normal" prevents "Chrome didn't shut down correctly" dialog
  profile.exit_type = "Normal";

  // 2. exited_cleanly = true also helps prevent the dialog
  profile.exited_cleanly = true;

  // 3. restore_on_startup = 1 means "Continue where you left off"
  //    (0 = New Tab, 4 = specific URLs, 5 = reopen last open)
  session.restore_on_startup = 1;

  // Write back the fixed preferences
  try {
    writeFileSync(prefsPath, JSON.stringify(prefs, null, 2));
    console.log("Chrome preferences fixed: exit_type=Normal, restore_on_startup=1");
  } catch (err) {
    console.error("Failed to write Chrome preferences:", err);
  }
}

// Stealth script to mask automation indicators
const STEALTH_SCRIPT = `
  // Mask webdriver property
  Object.defineProperty(navigator, 'webdriver', {
    get: () => undefined,
  });

  // Mask automation-controlled property
  delete window.cdc_adoQpoasnfa76pfcZLmcfl_Array;
  delete document.$cdc_asdjflasutopfhvcZLmcfl_;

  // Fix permissions API (headless detection)
  const originalQuery = window.navigator.permissions.query;
  window.navigator.permissions.query = (parameters) => (
    parameters.name === 'notifications' ?
      Promise.resolve({ state: Notification.permission }) :
      originalQuery(parameters)
  );

  // Add plugins (headless has 0)
  Object.defineProperty(navigator, 'plugins', {
    get: () => [1, 2, 3, 4, 5],
  });

  // Fix chrome runtime (missing in automation)
  if (!window.chrome) window.chrome = {};
  if (!window.chrome.runtime) window.chrome.runtime = {};
`;

export async function serve(options: ServeOptions = {}): Promise<DevBrowserServer> {
  const port = options.port ?? DEFAULT_USER_CDP_PORT;
  const headless = options.headless ?? false;
  const cdpPort = options.cdpPort ?? DEFAULT_CDP_PORT;
  const profileDir = options.profileDir;
  const browserMode = options.browserMode ?? "dev";
  const userCdpPort = options.userCdpPort ?? DEFAULT_USER_CDP_PORT; // Default user Chrome CDP port
  const idleTtlMs =
    options.idleTtlMs ?? envNumber("DEV_BROWSER_IDLE_TTL_MIN", DEFAULT_IDLE_TTL_MIN) * MS_PER_MIN;
  const idleSweepIntervalMs =
    options.idleSweepIntervalMs ??
    envNumber("DEV_BROWSER_IDLE_SWEEP_SEC", DEFAULT_IDLE_SWEEP_SEC) * MS_PER_SEC;
  const serverIdleMs =
    options.serverIdleMs ??
    envNumber("DEV_BROWSER_SERVER_IDLE_MIN", DEFAULT_SERVER_IDLE_MIN) * MS_PER_MIN;

  console.log(`Browser mode: ${browserMode}`);

  // Validate port numbers
  if (port < 1 || port > MAX_PORT) {
    throw new Error(`Invalid port: ${port}. Must be between 1 and 65535`);
  }
  if (browserMode !== "user" && (cdpPort < 1 || cdpPort > MAX_PORT)) {
    throw new Error(`Invalid cdpPort: ${cdpPort}. Must be between 1 and 65535`);
  }
  if (browserMode !== "user" && port === cdpPort) {
    throw new Error("port and cdpPort must be different");
  }

  let context: BrowserContext;
  let wsEndpoint: string;
  let browser: Awaited<ReturnType<typeof chromium.connectOverCDP>> | null = null;
  let userConn: CDPConnection | null = null;

  // ── Quiet launch (headful macOS, dev/stealth) ─────────────────────
  // launchPersistentContext() makes Chromium open a startup window, and on macOS
  // the app ACTIVATES with it: measured 2026-09-23, a fresh launch put "Google
  // Chrome for Testing" frontmost and it stayed there until a human clicked away.
  // The background-tab fix (createPageQuietly) never covered this, because it
  // only runs once the browser is up — and while the browser stayed alive for
  // days the launch simply never happened. The first crash/reboot relaunch
  // (2026-09-23 11:42) brought the theft back.
  //
  // So on macOS we spawn Chromium ourselves with --no-startup-window: no window,
  // no activation. Playwright's persistent launch can't take that flag (it waits
  // forever for the initial page), so we attach over CDP instead, and pages are
  // then created as background tabs by createPageQuietly. Measured in isolation:
  // spawn + attach + background create + goto + screenshot, 0 of 67 frontmost
  // samples on the automation browser. test-focus-launch.ts is the live check.
  const quietLaunch = isMac && !headless && browserMode !== "user";
  const QUIET_VIEWPORT = { width: 1280, height: 720 }; // launchPersistentContext's default
  let quietBrowser: Browser | null = null;
  let quietChild: ChildProcess | null = null;

  async function launchQuietly(): Promise<void> {
    const child = spawn(
      chromium.executablePath(),
      [
        "--no-startup-window",
        `--remote-debugging-port=${cdpPort}`,
        `--user-data-dir=${userDataDir}`,
        "--use-mock-keychain", // silence macOS keychain noise (userCanceledErr -128)
        "--restore-last-session",
        "--disable-session-crashed-bubble",
        "--no-first-run",
        "--no-default-browser-check",
        // A background tab in an occluded window must still render for screenshots.
        "--disable-background-timer-throttling",
        "--disable-backgrounding-occluded-windows",
        "--disable-renderer-backgrounding",
        ...(browserMode === "stealth" ? ["--disable-blink-features=AutomationControlled"] : []),
      ],
      { stdio: "ignore" }
    );
    quietChild = child;
    // A spawn 'error' (e.g. ENOENT on a missing Chromium binary) with no
    // listener is an uncaught exception that crashes the whole server — race it
    // against the endpoint probe so it becomes a clean launch failure instead
    // (review 2026-09-29).
    const spawnError = new Promise<never>((_: unknown, reject: (reason: Error) => void): void => {
      child.once("error", reject);
    });
    // If the spawn succeeds the error never fires and this rejection must not
    // linger as an unhandled rejection.
    void spawnError.catch((): void => {
      void 0;
    });
    const cdpInfo = await Promise.race([
      fetchWithRetry<{ webSocketDebuggerUrl: string }>(
        `http://127.0.0.1:${cdpPort}/json/version`,
        30,
        100,
        TIMEOUTS.FETCH_ATTEMPT
      ),
      spawnError,
    ]);
    wsEndpoint = cdpInfo.webSocketDebuggerUrl;
    // Attach into a LOCAL first and only assign quietBrowser once identity is
    // proven: cleanup() → closeQuietBrowser() fires on SIGINT/SIGTERM and sends
    // Browser.close to whatever quietBrowser points at. An unverified attach
    // can be a FOREIGN browser (the 2026-09-29 split-stack shape), so a signal
    // landing inside the verify window used to close someone else's browser
    // entirely (issue #4, round-2 review SHOULD-FIX 2).
    const candidate = await chromium.connectOverCDP(wsEndpoint);
    // If our child already exited, the endpoint that answered belongs to a
    // DIFFERENT browser — the old Chrome can hold 127.0.0.1 while a relaunched
    // one only binds ::1, so a fetch on 127.0.0.1 silently attaches to the
    // stale browser and orphans ours (the 2026-09-29 duplicate-Chrome bug).
    // exitCode alone cannot see the collision: Chrome stays ALIVE when its
    // port is taken (measured 2026-09-29, binds ::1 while the old browser
    // keeps 127.0.0.1), so the identity check below is the real guard.
    if (child.exitCode !== null || child.signalCode !== null) {
      try {
        await candidate.close();
      } catch {
        void 0; /* close() on a CDP attach only disconnects — the foreign browser keeps running */
      }
      quietBrowser = null;
      quietChild = null; // child already exited — drop the dead reference
      console.error(
        `REFUSING foreign attach on CDP port ${cdpPort}: spawned Chromium exited (code ${child.exitCode ?? child.signalCode}) before attach`
      );
      throw new Error(
        `Quiet launch: spawned Chromium exited (code ${child.exitCode ?? child.signalCode}) before attach — ` +
          `port ${cdpPort} is served by another browser, refusing to attach to it`
      );
    }
    await verifyAttachedBrowserIsOurs(candidate, child);
    quietBrowser = candidate;
    const defaultContext = quietBrowser.contexts()[0];
    if (!defaultContext) throw new Error("Quiet launch: attached browser has no default context");
    context = defaultContext;
  }

  // The endpoint that answered connectOverCDP may belong to a DIFFERENT
  // browser than the child we spawned — that is exactly how the 2026-09-29
  // duplicate-Chromium incident worked: child bound ::1 while the stale
  // browser kept 127.0.0.1, and fetch/connect on 127.0.0.1 attached us to the
  // stale one. Verify identity: SystemInfo.getProcessInfo must name our
  // child's pid as the "browser" process. On a definitive mismatch: disconnect
  // (close() only detaches on a CDP attach), SIGKILL our orphaned child so it
  // can't claim the profile later, and refuse.
  async function verifyAttachedBrowserIsOurs(browser: Browser, child: ChildProcess): Promise<void> {
    // tri-state: true = proven ours, false = proven foreign, null = couldn't tell
    let ours: boolean | null = null;
    try {
      // A wedged endpoint can accept the socket but never answer — an
      // unbounded wait here stalls the single-flight relaunch for EVERY
      // caller, so each CDP call is capped (issue #4 nit, 2026-09-29).
      // A timeout lands in the catch like any other failure: ours stays null
      // and the guid fallback below decides.
      const session = await withTimeout(
        browser.newBrowserCDPSession(),
        TIMEOUTS.SHORT,
        "newBrowserCDPSession timed out"
      );
      try {
        const { processInfo } = await withTimeout(
          session.send("SystemInfo.getProcessInfo"),
          TIMEOUTS.SHORT,
          "SystemInfo.getProcessInfo timed out"
        );
        const browserProc = processInfo.find((p): boolean => p.type === "browser");
        if (browserProc) ours = browserProc.id === child.pid;
      } finally {
        try {
          await withTimeout(session.detach(), TIMEOUTS.SHORT, "session detach timed out");
        } catch {
          void 0; /* browser may be gone */
        }
      }
    } catch {
      void 0; /* method unsupported, timed out, or session failed — fall back below */
    }

    if (ours === null) {
      // Fallback: compare the browser GUID each stack serves on /json/version.
      // The port-collision shape is child-on-::1 + foreign-on-127.0.0.1; a
      // DIFFERENT guid behind [::1] than behind 127.0.0.1 proves the split.
      const guidOn = async (host: string): Promise<string | null> => {
        try {
          const r = await fetch(`http://${host}:${cdpPort}/json/version`, {
            signal: AbortSignal.timeout(1500),
          });
          const j = (await r.json()) as { webSocketDebuggerUrl?: string };
          return j.webSocketDebuggerUrl?.split("/devtools/browser/")[1] ?? null;
        } catch {
          return null;
        }
      };
      const [v4, v6] = await Promise.all([guidOn("127.0.0.1"), guidOn("[::1]")]);
      if (v4 !== null && v6 !== null && v4 !== v6) ours = false;
    }

    if (ours === false) {
      console.error(
        `REFUSING foreign attach on CDP port ${cdpPort}: attached browser is not our spawned child (pid ${child.pid ?? "?"})`
      );
      try {
        await browser.close();
      } catch {
        void 0; /* disconnect only */
      }
      try {
        child.kill("SIGKILL");
      } catch {
        void 0; /* orphan already gone */
      }
      quietBrowser = null;
      quietChild = null;
      throw new Error(
        `Quiet launch refused: CDP port ${cdpPort} answered from a browser that is not our spawned child ` +
          `(pid ${child.pid ?? "?"}) — a foreign/stale browser holds the port`
      );
    }
  }

  function quietChildExited(child: ChildProcess): boolean {
    return child.exitCode !== null || child.signalCode !== null;
  }

  async function waitForQuietChildExit(child: ChildProcess, timeoutMs: number): Promise<boolean> {
    if (quietChildExited(child)) return true;
    await new Promise<void>((resolve): void => {
      const timer = setTimeout((): void => {
        resolve();
      }, timeoutMs);
      child.once("exit", (): void => {
        clearTimeout(timer);
        resolve();
      });
    });
    return quietChildExited(child);
  }

  // Stops the quietly launched Chromium — connectOverCDP's close() only disconnects.
  // Browser.close is the clean path, but shutdown must not merely fire-and-forget:
  // the server process can exit immediately after cleanup, so a browser that ignored
  // the close used to be left behind as the macOS-reboot-blocking orphan. Wait for
  // the child, then escalate TERM → KILL on the exact pid this server spawned.
  async function closeQuietBrowser(): Promise<void> {
    const child = quietChild;
    try {
      if (quietBrowser) {
        await withTimeout(
          (async (): Promise<void> => {
            const session = await quietBrowser!.newBrowserCDPSession();
            await session.send("Browser.close");
          })(),
          TIMEOUTS.SETTLE,
          "Browser.close timed out during shutdown"
        );
      }
    } catch {
      void 0; /* cleanup: browser already gone or unresponsive — signal the child below */
    }
    if (child && !quietChildExited(child)) {
      if (!(await waitForQuietChildExit(child, 1500))) {
        try {
          child.kill("SIGTERM");
        } catch {
          void 0; /* child already gone */
        }
        if (!(await waitForQuietChildExit(child, 1500))) {
          try {
            child.kill("SIGKILL");
          } catch {
            void 0; /* child already gone */
          }
          await waitForQuietChildExit(child, 1000);
        }
      }
    }
    // Browser.close asks Chromium to exit; it does not close Playwright's local
    // CDP websocket. On a server that had pages attached, that websocket handle
    // can keep node alive after Chromium is gone — so the idle cleanup ran but
    // the process never exited. close() on a CDP attach only disconnects locally.
    try {
      await quietBrowser?.close();
    } catch {
      void 0; /* cleanup: local connection may already be closed */
    }
  }

  // Reusable launcher for dev/stealth modes — called on startup and after browser crash
  // Never fall back to process.cwd() — that scatters .browser-data (and stale
  // Singleton locks) into whatever project dir the server was launched from.
  // Default to the canonical DEV_BROWSER_HOME/profiles/<mode> instead.
  const userDataDir =
    browserMode !== "user"
      ? profileDir
        ? join(profileDir, "browser-data")
        : join(
            process.env.DEV_BROWSER_HOME || join(process.env.HOME || "/tmp", ".dev-browser"),
            "profiles",
            browserMode,
            "browser-data"
          )
      : "";

  async function launchBrowserContext(): Promise<void> {
    if (browserMode !== "user") {
      mkdirSync(userDataDir, { recursive: true });
      // Resolve the CDP port and profile lock BEFORE touching the profile at
      // all — fixChromePreferences used to run first and rewrote a foreign
      // owner's Preferences on the refuse paths (review SHOULD-FIX 7).
      //
      // Port classification runs FIRST (issue #4, round-2 review SHOULD-FIX
      // 3): freeCdpPort can REFUSE on a foreign holder while
      // resolveSingletonLock can SIGKILL our own stale browser — probing the
      // port first means a refuse hasn't already destroyed the lock owner.
      // freeCdpPort: SIGKILL only listeners whose argv carries BOTH our
      // --remote-debugging-port and our exact --user-data-dir; a foreign
      // holder refuses the launch with a clear error instead of letting us
      // spawn into a held port and attach to the wrong browser (BLOCKER 2).
      // Runs on first start AND on relaunch via ensureContext.
      await freeCdpPort(cdpPort, userDataDir);
      // resolveSingletonLock (2026-09-29, round 2): stale-lock policy with no
      // permanent-wedge outcome. Lock naming another hostname, a dead pid, or
      // a live pid whose argv lacks our exact --user-data-dir (recycled pid —
      // the old code threw on that forever) is stale and gets cleared. Only an
      // owner provably carrying our --user-data-dir gets killed.
      await resolveSingletonLock(userDataDir);
      fixChromePreferences(userDataDir);
      if (quietLaunch) {
        console.log("Launching browser quietly (no startup window, background tabs)...");
        await launchQuietly();
        console.log("Browser launched with persistent profile...");
        return;
      }
      console.log("Launching browser with persistent context...");
      context = await chromium.launchPersistentContext(userDataDir, {
        headless,
        args: [
          `--remote-debugging-port=${cdpPort}`,
          "--use-mock-keychain", // silence macOS keychain noise (userCanceledErr -128)
          "--restore-last-session",
          "--disable-session-crashed-bubble",
          ...(browserMode === "stealth" ? ["--disable-blink-features=AutomationControlled"] : []),
        ],
      });
      console.log("Browser launched with persistent profile...");
      const cdpInfo = await fetchWithRetry<{ webSocketDebuggerUrl: string }>(
        `http://127.0.0.1:${cdpPort}/json/version`,
        DEFAULT_MAX_RETRIES,
        DEFAULT_RETRY_DELAY,
        TIMEOUTS.FETCH_ATTEMPT
      );
      wsEndpoint = cdpInfo.webSocketDebuggerUrl;
    }
  }

  // Check if context is alive; if dead, kill stale Chrome and relaunch (dev/stealth only)
  // Single-flight (review NIT, 2026-09-29): two concurrent requests used to run
  // the relaunch in parallel, and the port/lock kills made each one murder the
  // other's fresh Chrome. Every concurrent caller now awaits the FIRST
  // caller's relaunch promise; a caller arriving after it settles re-checks
  // and (normally) finds a healthy context.
  let relaunchInFlight: Promise<void> | null = null;
  function ensureContext(): Promise<void> {
    if (browserMode === "user") return Promise.resolve();
    relaunchInFlight ??= ensureContextOnce().finally((): void => {
      relaunchInFlight = null;
    });
    return relaunchInFlight;
  }
  async function ensureContextOnce(): Promise<void> {
    try {
      // Quick liveness check — if context is closed this throws. A CDP-attached
      // context survives its browser's death, so ask the connection too.
      if (quietBrowser && !quietBrowser.isConnected()) throw new Error("browser disconnected");
      await context.pages();
    } catch {
      void 0; /* best-effort: browser context dead, relaunching below */
      console.log("Browser context is dead — relaunching...");
      registry.clear();
      // Kill our tracked stale child, then free the CDP port — the old
      // `kill -9 $(fuser PORT/tcp)` never worked on macOS (its fuser has no
      // port syntax), the old Chrome kept the port, and the relaunch became a
      // DUPLICATE browser on the same profile (measured 2026-09-29).
      // freeCdpPort only SIGKILLs listeners whose argv carries our exact
      // --remote-debugging-port AND --user-data-dir; a foreign holder refuses
      // instead of letting us attach to it, and a port we cannot probe is
      // treated as held until the deadline rather than read as free.
      try {
        quietChild?.kill("SIGKILL");
      } catch {
        void 0; /* child already gone */
      }
      await freeCdpPort(cdpPort, userDataDir);
      await launchBrowserContext();
      // Verify the relaunched browser is actually functional before declaring
      // success — never advertise "ready" with a dead/zero-process context.
      // context.pages() throws if Chromium died immediately after launch.
      await context.pages();
      console.log("Browser relaunched successfully");
    }
  }

  // ensureContext can REFUSE a relaunch (a foreign holder on the CDP port) —
  // and Express 4 never routes async handler rejections to an error handler,
  // so an uncaught throw here would leave the request hanging until the
  // caller's own timeout (issue #4, round-2 review SHOULD-FIX 5). Every route
  // that needs the browser goes through this one helper: the refusal becomes
  // a 503 carrying the REFUSING message instead of a silent hang.
  async function ensureContextOr503(res: Response): Promise<boolean> {
    try {
      await ensureContext();
      return true;
    } catch (err) {
      res.status(HTTP.SERVICE_UNAVAILABLE).json({
        error: err instanceof Error ? err.message : String(err),
      });
      return false;
    }
  }

  if (browserMode === "user") {
    // HARD SAFETY GATE: --user attaches to the user's REAL Brave on :9222. After
    // repeated accidental tab/window loss, attaching to the primary browser is OFF
    // by default and requires an EXPLICIT opt-in (--allow-primary / env). This is
    // the single chokepoint for every attach path (wrapper OR direct tsx).
    if (process.env.DEV_BROWSER_ALLOW_PRIMARY !== "1") {
      console.error("\n=== USER MODE BLOCKED (safety) ===");
      console.error("--user drives your REAL Brave on port 9222. To prevent accidental");
      console.error("tab loss it is now OFF unless you explicitly ask for it:");
      console.error("");
      console.error("    dev-browser.sh --user --allow-primary --server");
      console.error("    (or set DEV_BROWSER_ALLOW_PRIMARY=1)");
      console.error("");
      console.error("Even when enabled, dev-browser only ever closes tabs IT created.");
      console.error("==================================\n");
      throw new Error(
        "user mode is disabled by default — pass --allow-primary (DEV_BROWSER_ALLOW_PRIMARY=1) to opt in"
      );
    }

    // USER MODE: Connect to user's existing Chrome browser
    console.log(`Connecting to user's Chrome on CDP port ${userCdpPort}...`);
    console.log("(Make sure Chrome is running with: --remote-debugging-port=9222)");

    try {
      const cdpInfo = await fetchWithRetry<{ webSocketDebuggerUrl: string }>(
        `http://127.0.0.1:${userCdpPort}/json/version`,
        DEFAULT_MAX_RETRIES,
        DEFAULT_RETRY_DELAY,
        TIMEOUTS.FETCH_ATTEMPT
      );
      wsEndpoint = cdpInfo.webSocketDebuggerUrl;

      // Raw CDP single-target driver — NOT Playwright's connectOverCDP, which
      // force-attaches to every target in the user's heavy live profile and
      // hangs forever (see cdp-page.ts header). We attach only to tabs we create.
      userConn = await CDPConnection.connect(wsEndpoint);
      context = makeUserContext(userConn) as unknown as BrowserContext;
      console.log(
        "Connected to user's browser via raw CDP (single-target mode — your existing tabs are untouched)"
      );
    } catch (err) {
      console.error("\n=== USER MODE SETUP REQUIRED ===");
      console.error("To use --user mode, start your browser with remote debugging:");
      console.error("");
      console.error("  Chrome:");
      console.error("    open -a 'Google Chrome' --args --remote-debugging-port=9222");
      console.error("");
      console.error("  Brave:");
      console.error("    open -a 'Brave Browser' --args --remote-debugging-port=9222");
      console.error("");
      console.error("  Run setup helper: ./builtins/setup-brave-debug.sh");
      console.error("================================\n");
      throw err;
    }
  } else {
    console.log(`Using persistent browser profile: ${userDataDir}`);
    await launchBrowserContext();

    // Close all pre-existing pages from session restore — registry is empty,
    // so these are orphans from previous server runs. Sessions will create fresh pages.
    try {
      const restoredPages = context.pages();
      if (restoredPages.length > 0) {
        console.log(`Closing ${restoredPages.length} restored tab(s) from previous session...`);
        for (const restoredPage of restoredPages) {
          try {
            await restoredPage.close();
          } catch {
            void 0; /* cleanup: page already closed */
          }
        }
      }
    } catch {
      void 0; /* best-effort: context may not support pages() yet */
    }
  }

  console.log(`CDP WebSocket endpoint: ${wsEndpoint}`);

  // Helper to inject stealth scripts (for stealth mode)
  async function injectStealthScripts(page: Page): Promise<void> {
    if (browserMode !== "stealth") return;

    try {
      const cdpSession = await context.newCDPSession(page);
      await cdpSession.send("Page.addScriptToEvaluateOnNewDocument", {
        source: STEALTH_SCRIPT,
      });
      // Also inject on current page
      await page.evaluate(STEALTH_SCRIPT);
      await cdpSession.detach();
    } catch (err) {
      console.warn("Failed to inject stealth scripts:", err);
    }
  }

  // Registry entry type for page tracking
  interface PageEntry {
    page: Page;
    targetId: string;
    /** ms epoch when the page was registered. */
    createdAt: number;
    /** ms epoch of the last request that touched this page. Drives the stale sweep. */
    lastUsed: number;
  }

  // Registry: name -> PageEntry
  const registry = new Map<string, PageEntry>();

  /**
   * Mark a page as active. The scheduled tab reaper closes registered pages only
   * when their owning session is gone AND they have been idle past a threshold,
   * so an under-reported lastUsed would mean closing a page someone still wants.
   * Every route that acts on a named page calls this.
   */
  function touchPage(name: string): void {
    const entry = registry.get(name);
    if (entry) entry.lastUsed = Date.now();
  }

  // ── Idle-tab TTL ──────────────────────────────────────────────────
  // Closes any tab nobody has touched for idleTtlMs (default 30 min), so a
  // session that forgets its tabs, or never ends, stops holding ~85 MB of
  // renderer per tab in the SHARED browser. "Touched" means:
  //   - registered page: any HTTP request under /pages/:name (touchPage), or a
  //     main-frame navigation (a script driving the page over CDP directly
  //     never calls the HTTP API, but a working script navigates);
  //   - unregistered tab (popups, tabs opened by hand or by a stray script):
  //     first seen by the sweep, or its last main-frame navigation.
  // A page with no navigation and no HTTP call for the whole TTL looks idle
  // even if a human is typing into it; that is the accepted trade-off.
  // NEVER runs in user mode: there the browser is the human's real Brave.
  const unownedSeen = new WeakMap<Page, number>();
  let sweepRunning = false;

  function trackUnowned(page: Page, now: number): number {
    const seen = unownedSeen.get(page);
    if (seen !== undefined) return seen;
    unownedSeen.set(page, now);
    page.on("framenavigated", (frame: Frame): void => {
      if (frame === page.mainFrame()) unownedSeen.set(page, Date.now());
    });
    return now;
  }

  async function closeIdle(page: Page, label: string, idleMs: number): Promise<void> {
    console.log(
      `[idle-ttl] closing ${label} — idle ${Math.round(idleMs / MS_PER_SEC)}s > ${Math.round(idleTtlMs / MS_PER_SEC)}s, url=${page.url()}`
    );
    try {
      await withTimeout(page.close(), TIMEOUTS.MEDIUM, "page.close() timed out after 10s");
    } catch (err) {
      console.warn(`[idle-ttl] close of ${label} failed: ${String(err)}`);
    }
  }

  /** One pass of the idle sweep. Returns what it closed (registered names, unregistered URLs). */
  async function sweepIdlePages(): Promise<{ registered: string[]; unowned: string[] }> {
    const closed = { registered: [] as string[], unowned: [] as string[] };
    if (browserMode === "user" || idleTtlMs <= 0 || sweepRunning) return closed;
    sweepRunning = true;
    try {
      const now = Date.now();
      const registeredPages = new Set<Page>();
      for (const [name, entry] of Array.from(registry.entries())) {
        registeredPages.add(entry.page);
        const idle = now - entry.lastUsed;
        if (idle <= idleTtlMs) continue;
        await closeIdle(entry.page, `registered page "${name}"`, idle);
        // The page's own "close" listener also deletes it; only drop the entry
        // if it still points at this page (a re-create may have replaced it).
        if (registry.get(name) === entry) registry.delete(name);
        closed.registered.push(name);
      }
      let pages: Page[] = [];
      try {
        pages = context.pages();
      } catch {
        void 0; /* context dead — ensureContext relaunches on next request */
      }
      for (const page of pages) {
        if (registeredPages.has(page) || page.isClosed()) continue;
        // Re-check: a POST /pages may have registered it since the snapshot.
        if (Array.from(registry.values()).some((e: PageEntry): boolean => e.page === page))
          continue;
        const idle = now - trackUnowned(page, now);
        if (idle <= idleTtlMs) continue;
        const url = page.url();
        await closeIdle(page, "unregistered tab", idle);
        closed.unowned.push(url);
      }
    } finally {
      sweepRunning = false;
    }
    return closed;
  }

  const idleSweepTimer =
    browserMode !== "user" && idleTtlMs > 0
      ? setInterval((): void => {
          void sweepIdlePages().catch((err: unknown): void => {
            console.warn(`[idle-ttl] sweep failed: ${String(err)}`);
          });
        }, idleSweepIntervalMs)
      : null;
  idleSweepTimer?.unref();
  console.log(
    idleSweepTimer
      ? `Idle-tab TTL: ${String(Math.round(idleTtlMs / MS_PER_SEC))}s (sweep every ${String(idleSweepIntervalMs / MS_PER_SEC)}s)`
      : `Idle-tab TTL: off${browserMode === "user" ? " (user mode)" : ""}`
  );

  // Helper to get CDP targetId for a page (with timeout to prevent hangs)
  async function getTargetId(page: Page): Promise<string> {
    // User mode: CDPPage already knows its targetId (it created the tab).
    if (browserMode === "user") return (page as unknown as { targetId: string }).targetId;
    return withTimeout(
      (async (): Promise<string> => {
        const cdpSession = await context.newCDPSession(page);
        try {
          const { targetInfo } = await cdpSession.send("Target.getTargetInfo");
          return targetInfo.targetId;
        } finally {
          await cdpSession.detach();
        }
      })(),
      TIMEOUTS.MEDIUM,
      "getTargetId timed out after 10s"
    );
  }

  // ── Quiet page creation (headful dev/stealth only) ───────────────
  // Playwright's context.newPage() sends Target.createTarget WITHOUT `background`,
  // which Chromium opens as a FOREGROUND tab: the app activates and yanks keyboard
  // focus from whatever the human is typing into. Measured 2026-09-21 with a 10ms
  // frontmost sampler: plain createTarget -> "Google Chrome for Testing" frontmost
  // within 28ms; createTarget {background: true} -> the frontmost app never
  // changes, even when the tab needs a brand-new window. Playwright still sees
  // the page (browser-level auto-attach). `background` is documented as
  // Mac/Android-only, which is exactly where the theft happens.
  //
  // All quiet pages are TABS IN ONE SHARED WINDOW (2026-10-16). fd61f81 gave
  // every page its own window because, on the then-running Chromium, only a
  // window's ACTIVE tab rendered: background tabs ran 0 rAF ticks and
  // Page.captureScreenshot hung, taking every --screenshot and Playwright
  // "stable"/font wait with it (dev-browser#5, kiedy msg#5872). Re-measured on
  // Chrome for Testing 151.0.7922.34 (raw CDP on a scratch browser, plus a
  // probe tab inside the live dev server's window): a background tab in the
  // shared window reports visibilityState=visible, ticks ~60 rAF/s and
  // screenshots in ~50ms — even inside a MINIMIZED window (~30fps). This CfT
  // build does not hide background tabs at all, so a window per page was pure
  // clutter. First create on a zero-window browser: bare {background:true}
  // auto-materializes a normal visible window — newWindow is never needed.
  //
  // Alternatives measured and rejected (2026-10-16 raw-CDP probes, harness in
  // test-one-window.ts):
  //  - Target.activateTarget makes the tab render but ACTIVATES the app on
  //    macOS (frontmost sampler: Brave -> "Google Chrome for Testing" in
  //    <100ms, reproduced twice) — a focus steal, the thing we exist to avoid.
  //  - createTarget's windowId parameter is silently IGNORED: the tab lands in
  //    the app's front window regardless (measured twice, incl. on the live
  //    dev server). Fine in practice — we only ever have one window.
  //  - Emulation.setFocusEmulationEnabled is moot: nothing is hidden anyway.
  //
  // Safety valve: if a future Chromium DOES hide shared-window background tabs
  // (visibilityState !== "visible" right after create), that page — and all
  // later ones — fall back to the fd61f81 shape (own window), trading window
  // sprawl for never-hanging screenshots. /health?deep still probes rAF +
  // captureScreenshot and would flag a wedged browser.
  //
  // The osascript restoreFocus() path stays as a FALLBACK only: it needs the
  // Automation -> System Events TCC grant, which this launch context does not
  // have (osascript answers -1743; no osascript child ever appeared under the
  // server during a create), so on its own it never fired.
  let quietSession: CDPSession | null = null;
  let quietSessionContext: BrowserContext | null = null; // invalidated on relaunch
  // The shared automation window + a measured regime flag (hidden tabs freeze).
  let quietWindowId: number | null = null;
  let quietTabsThrottle = false;

  async function createPageQuietly(): Promise<Page> {
    if (browserMode === "user" || headless) return context.newPage();
    const parent = context.browser();
    if (!parent) return context.newPage();
    if (quietSessionContext !== context || !quietSession) {
      quietSession = await parent.newBrowserCDPSession();
      quietSessionContext = context;
      quietWindowId = null;
      quietTabsThrottle = false;
    }
    const session = quietSession;

    const create = async (newWindow: boolean): Promise<{ page: Page; targetId: string }> => {
      const before = new Set<Page>(context.pages());
      const { targetId } = await session.send("Target.createTarget", {
        url: "about:blank",
        background: true,
        ...(newWindow ? { newWindow: true } : {}),
      });
      // Playwright surfaces the new target in context.pages() a few ms later; pick
      // it out by targetId so a concurrent create from another session can't be
      // mistaken for ours.
      const deadline = Date.now() + TIMEOUTS.MEDIUM;
      while (Date.now() < deadline) {
        for (const candidate of context.pages()) {
          if (before.has(candidate)) continue;
          before.add(candidate);
          if ((await getTargetId(candidate)) === targetId) return { page: candidate, targetId };
        }
        await new Promise<void>((resolve: () => void): void => {
          setTimeout(resolve, 25);
        });
      }
      throw new Error(`Quiet page creation: target ${targetId} never surfaced in the context`);
    };

    let { page, targetId } = await create(quietTabsThrottle);

    if (!quietTabsThrottle) {
      // Track the shared window: tabs are expected to land in it because a
      // bare {background:true} create goes to the app's front window and we
      // only ever keep one. If a tab lands elsewhere while a registered page
      // still sits in our window, that's cosmetic drift — warn, keep going;
      // the tab still renders. If no page remains in the recorded window it
      // died (its last tab closed) — adopt the new one.
      try {
        const { windowId } = await session.send("Browser.getWindowForTarget", { targetId });
        if (quietWindowId === null) {
          quietWindowId = windowId;
        } else if (windowId !== quietWindowId) {
          let sharedWindowAlive = false;
          for (const entry of registry.values()) {
            try {
              const { windowId: w } = await session.send("Browser.getWindowForTarget", {
                targetId: entry.targetId,
              });
              if (w === quietWindowId) {
                sharedWindowAlive = true;
                break;
              }
            } catch {
              void 0; /* entry's target may be gone — check the next */
            }
          }
          if (sharedWindowAlive) {
            console.warn(
              `Quiet page ${targetId} landed in window ${windowId}, expected shared window ${quietWindowId} — harmless but untidy`
            );
          } else {
            quietWindowId = windowId;
          }
        }
      } catch {
        void 0; /* bookkeeping only — never fail a create over it */
      }

      // Rendering check (see header): on a Chromium that hides background
      // tabs this answers "hidden" and we re-create the page as its own
      // window instead — the fd61f81 shape. ~15ms per create.
      const visibility = await page
        .evaluate("document.visibilityState")
        .catch((): string => "visible");
      if (visibility !== "visible") {
        console.warn(
          `Quiet page ${targetId} reports visibilityState=${visibility} — this Chromium throttles background tabs, falling back to per-page windows`
        );
        quietTabsThrottle = true;
        try {
          await page.close();
        } catch {
          void 0; /* already gone */
        }
        ({ page, targetId } = await create(true));
      }
    }

    return page;
  }

  // Express server for page management
  const app: Express = express();

  // Server-level idleness means no registered pages AND no real browser use.
  // This is deliberately an allowlist, not "any HTTP byte": SessionEnd cleanup,
  // --status/--tabs, health probes, registry listings and exact page DELETEs are
  // housekeeping; counting them keeps an otherwise unused server alive forever.
  // Real use is creating/reusing a page (POST /pages) or driving a named page
  // (/pages/:name/...). Exact DELETE /pages/:name is cleanup and does not count.
  // In-flight requests of ANY kind still veto exit so shutdown cannot fire
  // underneath a request that is still being handled.
  function countsAsServerActivity(method: string, path: string): boolean {
    if (method === "POST" && /^\/pages\/?$/.test(path)) return true;
    return /^\/pages\/[^/]+\//.test(path);
  }

  let lastRealUseAt = Date.now();
  let activeRequests = 0;
  app.use((req: Request, res: Response, next: NextFunction): void => {
    if (countsAsServerActivity(req.method, req.path)) lastRealUseAt = Date.now();
    activeRequests += 1;
    let finished = false;
    const finish = (): void => {
      if (finished) return;
      finished = true;
      activeRequests -= 1;
    };
    res.once("finish", finish);
    res.once("close", finish);
    next();
  });
  app.use(express.json());
  // Express 5 leaves req.body undefined when a request carries no JSON body;
  // the handlers destructure it, so keep Express 4's empty-object default.
  app.use((req: Request, _res: Response, next: NextFunction): void => {
    req.body ??= {};
    next();
  });

  // Any request under /pages/:name counts as activity on that page.
  app.use(
    "/pages/:name",
    (req: Request<{ name: string }>, _res: Response, next: NextFunction): void => {
      touchPage(req.params.name);
      next();
    }
  );

  // GET / - server info
  app.get("/", (_req: Request, res: Response): void => {
    const response: ServerInfoResponse = { wsEndpoint };
    res.json(response);
  });

  // GET /health - quick health check (verifies browser context is alive)
  app.get("/health", async (req: Request, res: Response): Promise<void> => {
    try {
      // Verify context is actually functional, not just that Express is running
      await context.pages();
    } catch {
      void 0; /* best-effort: browser context is dead */
      res.status(HTTP.SERVICE_UNAVAILABLE).send("browser-dead");
      return;
    }
    // ?deep=1 — prove the BROWSER still works, not just the cached page list.
    // the-secrets-project 2026-10-12 (msg#5807): a 13-day-old dev Chrome had
    // every tab stuck on loading and new targets hanging, yet context.pages()
    // (a cached list) kept /health at "ok", so `--server` called it healthy and
    // did nothing. Only the explicit --server path asks for this; it creates one
    // background window (no focus steal), evaluates in it, waits for one animation
    // frame, takes an 8x8 screenshot and closes it.
    if (req.query.deep !== "1") {
      res.status(HTTP.OK).send("ok");
      return;
    }
    let probe: Page | null = null;
    const work = (async (): Promise<boolean> => {
      probe = await createPageQuietly();
      if ((await probe.evaluate((): number => 1 + 1)) !== 2) return false;
      // A Chrome that evaluates but never RENDERS is wedged too (dev-browser#5):
      // every screenshot and every Playwright "stable" wait hangs. Require one
      // animation frame and a tiny screenshot inside the same 10 s budget.
      const ticked = await probe.evaluate(
        (): Promise<boolean> =>
          new Promise((resolve: (v: boolean) => void): void => {
            (
              globalThis as unknown as { requestAnimationFrame: (cb: () => void) => number }
            ).requestAnimationFrame((): void => {
              resolve(true);
            });
            setTimeout((): void => {
              resolve(false);
            }, 2000);
          })
      );
      if (!ticked) return false;
      await probe.screenshot({ clip: { x: 0, y: 0, width: 8, height: 8 }, timeout: 4000 });
      return true;
    })();
    const timeout = new Promise<boolean>((resolve: (v: boolean) => void): void => {
      setTimeout((): void => {
        resolve(false);
      }, 10_000);
    });
    let ok = false;
    try {
      ok = await Promise.race([work, timeout]);
    } catch {
      ok = false;
    }
    const toClose: Page | null = probe;
    if (toClose) {
      void (toClose as Page).close().catch((): void => {
        void 0;
      });
    }
    res.status(ok ? HTTP.OK : HTTP.SERVICE_UNAVAILABLE).send(ok ? "ok" : "browser-wedged");
  });

  // GET /pages - list all pages
  app.get("/pages", (_req: Request, res: Response): void => {
    const response: ListPagesResponse = {
      pages: Array.from(registry.keys()),
    };
    // Include target IDs for cleanup cross-referencing, and activity timestamps
    // (ms epoch) so the scheduled reaper can judge which pages are idle.
    const targets: Record<string, string> = {};
    const activity: Record<string, { createdAt: number; lastUsed: number }> = {};
    for (const [name, entry] of registry.entries()) {
      targets[name] = entry.targetId;
      activity[name] = { createdAt: entry.createdAt, lastUsed: entry.lastUsed };
    }
    res.json({ ...response, targets, activity, idleTtlMs: idleSweepTimer ? idleTtlMs : 0 });
  });

  // POST /pages - get or create page
  app.post("/pages", async (req: Request, res: Response): Promise<void> => {
    const body = req.body as GetPageRequest;
    const { name } = body;

    if (!name || typeof name !== "string") {
      res.status(HTTP.BAD_REQUEST).json({ error: "name is required and must be a string" });
      return;
    }

    if (name.length === 0) {
      res.status(HTTP.BAD_REQUEST).json({ error: "name cannot be empty" });
      return;
    }

    if (name.length > LIMITS.MAX_PAGE_NAME) {
      res.status(HTTP.BAD_REQUEST).json({ error: "name must be 256 characters or less" });
      return;
    }

    // Check if page already exists and is still alive
    let entry = registry.get(name);
    if (entry) {
      // Reusing a page is activity: POST /pages is how every command reattaches,
      // so without this a busy session would still look idle to the stale sweep.
      touchPage(name);
      try {
        // Verify the page is still open — use isClosed() first (no network call),
        // then evaluate only if needed. This avoids false positives during navigation.
        if (entry.page.isClosed()) {
          throw new Error("page closed");
        }
        await entry.page
          .evaluate((): boolean => true)
          .catch(async (): Promise<void> => {
            // Page might be mid-navigation — wait briefly and retry once
            await new Promise<void>((resolve: () => void): void => {
              setTimeout(resolve, LIMITS.RETRY_DELAY);
            });
            if (entry!.page.isClosed()) throw new Error("page closed");
            await entry!.page.evaluate((): boolean => true);
          });
      } catch {
        void 0; /* selector: page is stale, will recreate below */
        // Page is truly dead/closed — remove stale entry and recreate
        console.log(`Page "${name}" was stale, recreating...`);
        registry.delete(name);
        entry = undefined;
      }
    }
    if (!entry) {
      // TAB CAP — only on the CREATE path. Reusing an existing page is never
      // blocked, so a capped project can still work indefinitely with the tabs
      // it already holds; only *growing* the footprint is refused.
      // Refuse rather than evict: closing someone's oldest tab could destroy
      // work in flight. A refusal is recoverable, a wrong eviction is not.
      const { project } = body;
      if (project) {
        const owned = Array.from(registry.keys()).filter((n: string): boolean =>
          n.startsWith(`${project}-`)
        );
        if (owned.length >= LIMITS.MAX_PAGES_PER_PROJECT) {
          res.status(HTTP.TOO_MANY_REQUESTS).json({
            error:
              `Tab limit reached: project "${project}" already holds ${String(owned.length)} pages ` +
              `(limit ${String(LIMITS.MAX_PAGES_PER_PROJECT)}): ${owned.join(", ")}. ` +
              `Each open tab costs ~85MB in the SHARED browser, so close what you finished with:\n` +
              `  dev-browser.sh --cleanup --mine        # close this project's pages\n` +
              `  dev-browser.sh --cleanup --only <page> # close just one (use this from a tool)\n` +
              `  await client.close("<name>")           # close one from a script\n` +
              `Reuse an existing page name instead of opening another, or raise the cap with ` +
              `DEV_BROWSER_MAX_PAGES=N when starting the server.`,
            pages: owned,
            limit: LIMITS.MAX_PAGES_PER_PROJECT,
          });
          return;
        }
      }
      // Ensure browser context is alive (auto-relaunch if crashed); a refused
      // relaunch answers 503 with the reason instead of hanging the request.
      if (!(await ensureContextOr503(res))) return;
      // Note who has focus BEFORE the tab exists — creating it will steal focus
      // in headful mode (see frontmostApp/restoreFocus). Headless steals nothing,
      // so don't pay for the check.
      const focusedBefore = headless ? undefined : await frontmostApp();
      // Create new page in the persistent context (with timeout to prevent hangs)
      const page = await withTimeout(
        createPageQuietly().catch((err: unknown): Promise<Page> => {
          console.warn(`Quiet page creation failed, falling back to newPage(): ${String(err)}`);
          return context.newPage();
        }),
        TIMEOUTS.LONG,
        "Page creation timed out after 30s"
      );
      // A CDP-attached context has no default viewport; keep the size a
      // persistent launch would have given the page.
      if (quietLaunch) await page.setViewportSize(QUIET_VIEWPORT);
      // Fire-and-forget: reasserts focus in the background over the next ~800ms so
      // Chromium's late window-raise can't keep the human's focus (see restoreFocus).
      void restoreFocus(focusedBefore);

      // Register early to protect from cleanup_orphaned_tabs race:
      // the cleanup checks registry before closing any tab, so we must
      // register before doing any async work (stealth injection, etc.)
      const targetId = await getTargetId(page);
      const now = Date.now();
      entry = { page, targetId, createdAt: now, lastUsed: now };
      registry.set(name, entry);

      // Clean up registry when page is closed (e.g., user clicks X)
      page.on("close", (): void => {
        stopIdleMovement(page);
        registry.delete(name);
      });
      // A main-frame navigation is activity too (scripts drive pages over CDP,
      // bypassing the HTTP routes) — keeps a busy page clear of the idle TTL.
      page.on("framenavigated", (frame: Frame): void => {
        if (frame === page.mainFrame() && registry.get(name)?.page === page) touchPage(name);
      });

      // Inject stealth scripts for stealth mode (after registration)
      await injectStealthScripts(page);

      // Start idle mouse jitter in stealth mode
      if (browserMode === "stealth") {
        startIdleMovement(page);
      }
    }

    // Debug: log what we're returning
    try {
      const url = entry.page.url();
      console.log(`POST /pages "${name}" → targetId=${entry.targetId}, url=${url}`);
    } catch {
      void 0; /* best-effort: page may have been closed during logging */
    }

    const response: GetPageResponse = { wsEndpoint, name, targetId: entry.targetId };
    res.json(response);
  });

  // DELETE /pages/:name - close a page
  app.delete(
    "/pages/:name",
    async (req: Request<{ name: string }>, res: Response): Promise<void> => {
      const name = decodeURIComponent(req.params.name);
      const entry = registry.get(name);

      if (entry) {
        try {
          await withTimeout(
            entry.page.close(),
            TIMEOUTS.MEDIUM,
            "page.close() timed out after 10s"
          );
        } catch {
          void 0; /* cleanup: force-remove from registry even if close hangs */
        }
        registry.delete(name);
        res.json({ success: true });
        return;
      }

      res.status(HTTP.NOT_FOUND).json({ error: "page not found" });
    }
  );

  // Screenshot paths arrive from shell callers, so they arrive broken in two
  // ways that both used to litter the server's cwd (the skill repo) with junk
  // directories, because Playwright happily mkdir -p's any relative path:
  //   - a misparsed flag becomes the path       -> ./--url/<shot>.png
  //   - a single-quoted var is never expanded   -> ./${process.env.HOME}/...
  // Reject both loudly, and anchor any other relative path under the canonical
  // screenshots dir instead of process.cwd().
  function resolveScreenshotPath(savePath: string): string {
    if (/\$\{|\$\(/.test(savePath)) {
      throw new Error(
        `Unexpanded variable in screenshot path: "${savePath}" — use double quotes in the shell, or pass an absolute path`
      );
    }
    if (savePath.startsWith("-")) {
      throw new Error(`Screenshot path looks like a flag, not a path: "${savePath}"`);
    }
    if (isAbsolute(savePath)) return savePath;
    const screenshotsRoot =
      process.env.SCREENSHOTS_DIR ||
      join(
        process.env.DEV_BROWSER_HOME || join(process.env.HOME || "/tmp", ".dev-browser"),
        "screenshots"
      );
    return resolve(screenshotsRoot, savePath);
  }

  // POST /pages/:name/screenshot - take screenshot using server's Page object
  // This avoids stale CDP reconnection issues
  app.post(
    "/pages/:name/screenshot",
    async (req: Request<{ name: string }>, res: Response): Promise<void> => {
      const name = decodeURIComponent(req.params.name);
      const entry = registry.get(name);

      if (!entry) {
        res.status(HTTP.NOT_FOUND).json({ error: `Page "${name}" not found` });
        return;
      }

      try {
        const {
          path: savePath,
          fullPage,
          selector,
        } = req.body as { path?: string; fullPage?: boolean; selector?: string };
        const screenshotPath = savePath
          ? resolveScreenshotPath(savePath)
          : `/tmp/screenshot-${Date.now()}.png`;
        if (selector) {
          // Element-level screenshot: scroll into view + clip to element bounds
          const locator = entry.page.locator(selector).first();
          await locator.scrollIntoViewIfNeeded({ timeout: TIMEOUTS.SHORT });
          await locator.screenshot({ path: screenshotPath });
        } else {
          await entry.page.screenshot({ path: screenshotPath, fullPage: fullPage !== false });
        }
        const url = entry.page.url();
        const viewport =
          entry.page.viewportSize() ??
          (await entry.page
            .evaluate((): { width: number; height: number } => ({
              width: window.innerWidth,
              height: window.innerHeight,
            }))
            .catch((): null => null));
        const vpStr = viewport ? `${viewport.width}x${viewport.height}` : "unknown";
        console.log(
          `Screenshot "${name}" → ${screenshotPath} (url=${url}${selector ? `, selector=${selector}` : ""})`
        );
        res.json({ success: true, path: screenshotPath, url, viewport: vpStr });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        res.status(HTTP.SERVER_ERROR).json({ error: msg });
      }
    }
  );

  // POST /pages/:name/aria - get ARIA accessibility snapshot using server's Page object
  // This avoids client-side connectOverCDP which can timeout on heavy pages
  app.post(
    "/pages/:name/aria",
    async (req: Request<{ name: string }>, res: Response): Promise<void> => {
      const name = decodeURIComponent(req.params.name);
      const entry = registry.get(name);

      if (!entry) {
        res.status(HTTP.NOT_FOUND).json({ error: `Page "${name}" not found` });
        return;
      }

      try {
        const snapshotScript = getSnapshotScript();
        const snapshot = await withTimeout(
          entry.page.evaluate((script: string): any => {
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            const globals = globalThis as any;
            if (!globals.__devBrowser_getAISnapshot) {
              // eslint-disable-next-line no-eval
              eval(script);
            }
            return globals.__devBrowser_getAISnapshot();
          }, snapshotScript),
          TIMEOUTS.LONG,
          "ARIA snapshot timed out after 30s"
        );
        res.json({ success: true, snapshot });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        res.status(HTTP.SERVER_ERROR).json({ error: msg });
      }
    }
  );

  // POST /pages/:name/evaluate - evaluate JS using server's Page object
  app.post(
    "/pages/:name/evaluate",
    async (req: Request<{ name: string }>, res: Response): Promise<void> => {
      const name = decodeURIComponent(req.params.name);
      const entry = registry.get(name);

      if (!entry) {
        res.status(HTTP.NOT_FOUND).json({ error: `Page "${name}" not found` });
        return;
      }

      try {
        const { code } = req.body as { code: string };
        const result = await withTimeout(
          entry.page.evaluate((script: string): any => {
            try {
              const fn = new Function(`return (${script})`);
              const fnResult = fn();
              if (fnResult && typeof fnResult.then === "function") {
                return fnResult.then(
                  (resolved: unknown): { success: boolean; result: unknown } => ({
                    success: true,
                    result: resolved,
                  })
                );
              }
              return { success: true, result: fnResult };
            } catch {
              void 0; /* selector: expression failed, try as statement */
              try {
                const fn = new Function(script);
                fn();
                return { success: true, result: undefined };
              } catch (execError: unknown) {
                return {
                  success: false,
                  error: execError instanceof Error ? execError.message : String(execError),
                };
              }
            }
          }, code),
          TIMEOUTS.LONG,
          "page.evaluate() timed out after 30s"
        );
        res.json(result);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        res.status(HTTP.SERVER_ERROR).json({ success: false, error: msg });
      }
    }
  );

  // POST /pages/:name/resize - resize viewport using server's Page object
  app.post(
    "/pages/:name/resize",
    async (req: Request<{ name: string }>, res: Response): Promise<void> => {
      const name = decodeURIComponent(req.params.name);
      const entry = registry.get(name);

      if (!entry) {
        res.status(HTTP.NOT_FOUND).json({ error: `Page "${name}" not found` });
        return;
      }

      try {
        const { width, height } = req.body as { width: number; height: number };
        if (!width || !height) {
          res.status(HTTP.BAD_REQUEST).json({ error: "width and height are required" });
          return;
        }
        await entry.page.setViewportSize({ width, height });
        const viewport = entry.page.viewportSize();
        console.log(`Resize "${name}" → ${viewport?.width}x${viewport?.height}`);
        res.json({ success: true, width: viewport?.width, height: viewport?.height });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        res.status(HTTP.SERVER_ERROR).json({ error: msg });
      }
    }
  );

  // POST /cookies - inject cookies into browser context via Playwright addCookies()
  // Uses context-level API which properly handles domain matching, secure flags, httpOnly
  app.post("/cookies", async (req: Request, res: Response): Promise<void> => {
    try {
      const { cookies } = req.body as { cookies: Array<Record<string, unknown>> };
      if (!cookies || !Array.isArray(cookies) || cookies.length === 0) {
        res
          .status(HTTP.BAD_REQUEST)
          .json({ error: "cookies array is required and must not be empty" });
        return;
      }

      // Convert Chrome extension cookie format to Playwright format
      const playwrightCookies = cookies.map(
        (cookieData: Record<string, unknown>): Record<string, unknown> => {
          const cookie: Record<string, unknown> = {
            name: String(cookieData.name || ""),
            value: String(cookieData.value || ""),
            domain: String(cookieData.domain || ""),
            path: String(cookieData.path || "/"),
          };
          if (cookieData.expirationDate && Number(cookieData.expirationDate) > 0) {
            cookie.expires = Number(cookieData.expirationDate);
          }
          if (cookieData.httpOnly !== undefined) cookie.httpOnly = Boolean(cookieData.httpOnly);
          if (cookieData.secure !== undefined) cookie.secure = Boolean(cookieData.secure);
          if (cookieData.sameSite) {
            // Chrome reports "no_restriction" for SameSite=None; Playwright wants "None".
            // Unmapped no_restriction falls through to Playwright's default Lax and breaks
            // exactly the cross-site OAuth cookies Cookie Bridge exists to carry.
            const sameSite = String(cookieData.sameSite).toLowerCase();
            if (sameSite === "strict") cookie.sameSite = "Strict";
            else if (sameSite === "lax") cookie.sameSite = "Lax";
            else if (sameSite === "none" || sameSite === "no_restriction") cookie.sameSite = "None";
          }
          return cookie;
        }
      );

      await context.addCookies(playwrightCookies as Parameters<typeof context.addCookies>[0]);
      console.log(
        `Injected ${playwrightCookies.length} cookies (domains: ${[...new Set(playwrightCookies.map((cookieData: Record<string, unknown>): unknown => cookieData.domain))].join(", ")})`
      );
      res.json({ success: true, count: playwrightCookies.length });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      res.status(HTTP.SERVER_ERROR).json({ error: msg });
    }
  });

  // GET /pages/:name/url - get current page URL from server's Page object
  app.get("/pages/:name/url", (req: Request<{ name: string }>, res: Response): void => {
    const name = decodeURIComponent(req.params.name);
    const entry = registry.get(name);

    if (!entry) {
      res.status(HTTP.NOT_FOUND).json({ error: `Page "${name}" not found` });
      return;
    }

    try {
      res.json({ url: entry.page.url(), name });
    } catch {
      void 0; /* navigation: page may have been closed */
      registry.delete(name);
      res.status(HTTP.GONE).json({ error: `Page "${name}" was closed` });
    }
  });

  // ── Fast-path endpoints (skip tsx) ──────────────────────────────

  // Helper: get page entry or 404
  const getPageEntry = (
    req: Request<{ name: string }>,
    res: Response
  ): { name: string; entry: PageEntry } | null => {
    const name = decodeURIComponent(req.params.name);
    const entry = registry.get(name);
    if (!entry) {
      res.status(HTTP.NOT_FOUND).json({ error: `Page "${name}" not found` });
      return null;
    }
    return { name, entry };
  };

  // POST /pages/:name/goto - navigate to URL
  app.post(
    "/pages/:name/goto",
    async (req: Request<{ name: string }>, res: Response): Promise<void> => {
      const pageEntry = getPageEntry(req, res);
      if (!pageEntry) return;
      const { entry } = pageEntry;
      try {
        let { url, cachebust } = req.body as { url: string; cachebust?: boolean };
        if (!url) {
          res.status(HTTP.BAD_REQUEST).json({ error: "url is required" });
          return;
        }
        if (cachebust && url !== "about:blank") {
          const sep = url.includes("?") ? "&" : "?";
          url = `${url}${sep}v=${Date.now()}`;
        }
        try {
          await entry.page.goto(url, { waitUntil: "domcontentloaded", timeout: TIMEOUTS.LONG });
        } catch (navigationError: unknown) {
          // Fail fast on connection errors instead of waiting for full timeout
          const msg =
            navigationError instanceof Error ? navigationError.message : String(navigationError);
          if (
            msg.includes("ERR_CONNECTION_REFUSED") ||
            msg.includes("ERR_CONNECTION_RESET") ||
            msg.includes("ERR_NAME_NOT_RESOLVED") ||
            msg.includes("ERR_ADDRESS_UNREACHABLE")
          ) {
            res.status(HTTP.BAD_GATEWAY).json({ error: msg.split("\n")[0] });
            return;
          }
          throw navigationError;
        }
        try {
          await entry.page.waitForLoadState("networkidle", { timeout: TIMEOUTS.MEDIUM });
        } catch {
          void 0; /* best-effort: proceed if network idle times out */
        }

        const pageState = await entry.page.evaluate(
          (limits: any): string => {
            const doc = document;
            const lines: string[] = [];
            // Forms summary
            doc.querySelectorAll("form").forEach((form: any): void => {
              const id = form.id || form.getAttribute("name") || "(unnamed)";
              const fields: string[] = [];
              form.querySelectorAll("input, select, textarea").forEach((element: any): void => {
                const inp = element as HTMLInputElement;
                const name = inp.name || inp.id || inp.placeholder || inp.type;
                if (name && inp.type !== "hidden")
                  fields.push(`${name}[${inp.type || element.tagName.toLowerCase()}]`);
              });
              if (fields.length > 0) lines.push(`Form #${id}: ${fields.join(", ")}`);
            });
            // Standalone inputs
            const standalone: string[] = [];
            doc
              .querySelectorAll(
                "input:not(form input), select:not(form select), textarea:not(form textarea)"
              )
              .forEach((element: any): void => {
                const inp = element as HTMLInputElement;
                const name = inp.name || inp.id || inp.placeholder || inp.type;
                if (name && inp.type !== "hidden")
                  standalone.push(`${name}[${inp.type || element.tagName.toLowerCase()}]`);
              });
            if (standalone.length > 0)
              lines.push(`Inputs: ${standalone.slice(0, limits.maxInputs).join(", ")}`);
            // Buttons
            const buttons: string[] = [];
            doc
              .querySelectorAll('button, input[type="submit"], [role="button"]')
              .forEach((element: any): void => {
                const text = (element.textContent || (element as HTMLInputElement).value || "")
                  .trim()
                  .substring(0, limits.maxText);
                if (text && !buttons.includes(text)) buttons.push(text);
              });
            if (buttons.length > 0)
              lines.push(`Buttons: ${buttons.slice(0, limits.maxButtons).join(", ")}`);
            // Iframes
            const iframes = doc.querySelectorAll("iframe");
            if (iframes.length > 0) {
              const info = Array.from(iframes)
                .slice(0, limits.maxIframes)
                .map((frame: any): string => {
                  const name = frame.name || frame.id || "";
                  const src = frame.src?.substring(0, limits.maxSrc) || "";
                  return name ? `${name}(${src})` : src;
                })
                .filter(Boolean);
              if (info.length > 0) lines.push(`Iframes: ${info.join(", ")}`);
            }
            // Links
            const links: string[] = [];
            const seen = new Set<string>();
            doc.querySelectorAll("a[href]").forEach((element: any): void => {
              const text = (element.textContent || "").trim().substring(0, limits.maxText);
              const href = element.getAttribute("href") || "";
              if (
                text &&
                !seen.has(text) &&
                href !== "#" &&
                !href.startsWith("javascript:") &&
                !href.startsWith("mailto:")
              ) {
                seen.add(text);
                links.push(text);
              }
            });
            if (links.length > 0)
              lines.push(`Links: ${links.slice(0, limits.maxLinks).join(", ")}`);
            return lines.join("\n");
          },
          {
            maxText: LIMITS.MAX_TEXT_LENGTH,
            maxInputs: LIMITS.MAX_INPUTS,
            maxButtons: LIMITS.MAX_BUTTONS,
            maxIframes: LIMITS.MAX_IFRAMES,
            maxSrc: LIMITS.MAX_SRC_LENGTH,
            maxLinks: LIMITS.MAX_LINKS,
          }
        );
        res.json({ url: entry.page.url(), title: await entry.page.title(), state: pageState });
      } catch (err) {
        res
          .status(HTTP.SERVER_ERROR)
          .json({ error: err instanceof Error ? err.message : String(err) });
      }
    }
  );

  // POST /pages/:name/click - click element by text, ARIA ref, or CSS selector
  app.post(
    "/pages/:name/click",
    async (req: Request<{ name: string }>, res: Response): Promise<void> => {
      const pageEntry = getPageEntry(req, res);
      if (!pageEntry) return;
      const { entry } = pageEntry;
      try {
        const { target, force } = req.body as { target: string; force?: boolean };
        if (!target) {
          res.status(HTTP.BAD_REQUEST).json({ error: "target is required" });
          return;
        }

        let clickedType = "";
        let clicked = false;

        // Force click helper - dispatches JS events directly (bypasses actionability)
        const forceClickHandle = async (
          handle: import("playwright").ElementHandle
        ): Promise<void> => {
          await handle.evaluate((node: any): void => {
            node.dispatchEvent(
              new MouseEvent("mousedown", { bubbles: true, cancelable: true, view: window })
            );
            node.dispatchEvent(
              new MouseEvent("mouseup", { bubbles: true, cancelable: true, view: window })
            );
            node.dispatchEvent(
              new MouseEvent("click", { bubbles: true, cancelable: true, view: window })
            );
            if (typeof node.click === "function") node.click();
          });
        };

        // ARIA ref click (e.g., e1, e5, e123) — uses server-side page object, no connectOverCDP
        if (/^e\d+$/.test(target)) {
          const elementHandle = await entry.page.evaluateHandle((refId: string): any => {
            const globals = globalThis as any;
            const refs = globals.__devBrowserRefs;
            if (!refs) throw new Error("No snapshot refs found. Run 'aria' first.");
            const element = refs[refId];
            if (!element)
              throw new Error(
                `Ref "${refId}" not found. Available: ${Object.keys(refs).join(", ")}`
              );
            return element;
          }, target);
          const element = elementHandle.asElement();
          if (!element) {
            await elementHandle.dispose();
            res
              .status(HTTP.NOT_FOUND)
              .json({
                error: `Ref '${target}' did not resolve to an element. Run 'aria' to refresh.`,
              });
            return;
          }
          if (force) {
            await forceClickHandle(element);
          } else {
            await element.click();
          }
          await elementHandle.dispose();
          clickedType = "ref";
          clicked = true;
          // Wait for navigation/load
          try {
            await entry.page.waitForLoadState("domcontentloaded", { timeout: TIMEOUTS.SHORT });
          } catch {
            void 0; /* best-effort: proceed if load state times out */
          }
          const clickState = await entry.page.evaluate(
            (limits: any): string => {
              const doc = document;
              const lines: string[] = [];
              doc.querySelectorAll("form").forEach((form: any): void => {
                const id = form.id || form.getAttribute("name") || "(unnamed)";
                const fields: string[] = [];
                form.querySelectorAll("input, select, textarea").forEach((element: any): void => {
                  const inp = element as HTMLInputElement;
                  const name = inp.name || inp.id || inp.placeholder || inp.type;
                  if (name && inp.type !== "hidden")
                    fields.push(`${name}[${inp.type || element.tagName.toLowerCase()}]`);
                });
                if (fields.length > 0) lines.push(`Form #${id}: ${fields.join(", ")}`);
              });
              const buttons: string[] = [];
              doc
                .querySelectorAll('button, input[type="submit"], [role="button"]')
                .forEach((element: any): void => {
                  const text = (element.textContent || (element as HTMLInputElement).value || "")
                    .trim()
                    .substring(0, limits.maxText);
                  if (text && !buttons.includes(text)) buttons.push(text);
                });
              if (buttons.length > 0)
                lines.push(`Buttons: ${buttons.slice(0, limits.maxButtons).join(", ")}`);
              return lines.join("\n");
            },
            { maxText: LIMITS.MAX_TEXT_LENGTH, maxButtons: LIMITS.MAX_BUTTONS }
          );
          res.json({
            clicked: target,
            type: clickedType,
            url: entry.page.url(),
            title: await entry.page.title(),
            state: clickState,
          });
          return;
        }

        // Human mouse movement helper for stealth mode
        const stealthMoveToLocator = async (
          locator: import("playwright").Locator
        ): Promise<void> => {
          if (browserMode !== "stealth") return;
          try {
            const center = await getElementCenter(locator);
            await humanMouseMove(entry.page, center.x, center.y);
            await new Promise<void>((resolve: () => void): void => {
              setTimeout(resolve, LIMITS.MOUSE_IDLE + Math.random() * LIMITS.MOUSE_JITTER);
            });
          } catch {
            void 0; /* best-effort: element may not be visible yet */
          }
        };

        // A target that can only be a CSS/Playwright selector ("#ean-cancel", ".btn",
        // "[data-x]", "css=…") goes straight to the selector click. Walking it through
        // the role/frame/iframe chain first cost ~10s of timeouts before the real click,
        // which outlived the CLI's reply window: the caller was told "Clicked" while the
        // click had not happened yet (asrowerowy-system #181).
        // Selector FIRST, not selector ONLY: a label such as "#1 item" or ".NET" also starts this
        // way, so a failed selector click falls through to the name-based strategies below.
        const looksLikeSelector = /^[#.[]|^(css|xpath|text|id|data-testid)=|^\/\//.test(target);
        if (looksLikeSelector) {
          try {
            const loc = entry.page.locator(target).first();
            await stealthMoveToLocator(loc);
            await loc.click({ timeout: TIMEOUTS.SHORT });
            clickedType = "selector";
            clicked = true;
          } catch {
            void 0; /* not a clickable selector: try it as an accessible name */
          }
        }
        // Try button role — exact accessible name first. Playwright's default name match is a
        // case-insensitive substring, so "Anuluj" also matches "Anuluj zlecenie", the locator
        // resolves to two elements, strict mode throws, and the intended button is never clicked.
        if (!clicked) {
          try {
            const loc = entry.page.getByRole("button", { name: target, exact: true });
            await stealthMoveToLocator(loc);
            await loc.click({ timeout: TIMEOUTS.NAVIGATION });
            clickedType = "button";
            clicked = true;
          } catch {
            void 0; /* selector: try next matching strategy */
          }
        }
        if (!clicked) {
          try {
            const loc = entry.page.getByRole("button", { name: target });
            await stealthMoveToLocator(loc);
            await loc.click({ timeout: TIMEOUTS.NAVIGATION });
            clickedType = "button";
            clicked = true;
          } catch {
            void 0; /* selector: try next matching strategy */
          }
        }
        // Try link role
        if (!clicked) {
          try {
            const loc = entry.page.getByRole("link", { name: target, exact: true });
            await stealthMoveToLocator(loc);
            await loc.click({ timeout: TIMEOUTS.NAVIGATION });
            clickedType = "link";
            clicked = true;
          } catch {
            void 0; /* selector: try next matching strategy */
          }
        }
        if (!clicked) {
          try {
            const loc = entry.page.getByRole("link", { name: target });
            await stealthMoveToLocator(loc);
            await loc.click({ timeout: TIMEOUTS.NAVIGATION });
            clickedType = "link";
            clicked = true;
          } catch {
            void 0; /* selector: try next matching strategy */
          }
        }
        // Try child frames (the main frame was already searched above)
        if (!clicked) {
          for (const frame of entry.page.frames()) {
            if (clicked) break;
            if (frame === entry.page.mainFrame()) continue;
            try {
              const loc = frame.getByRole("button", { name: target });
              await loc.click({ timeout: TIMEOUTS.SETTLE });
              clickedType = "button (frame)";
              clicked = true;
            } catch {
              void 0; /* selector: try next matching strategy */
              try {
                const loc = frame.getByRole("link", { name: target });
                await loc.click({ timeout: TIMEOUTS.SETTLE });
                clickedType = "link (frame)";
                clicked = true;
              } catch {
                void 0; /* selector: try next matching strategy */
              }
            }
          }
        }
        // Iframe coordinate-based click fallback (for reCAPTCHA/Turnstile checkboxes)
        if (!clicked) {
          try {
            // Find iframes that contain matching text
            for (const frame of entry.page.frames()) {
              if (clicked) break;
              try {
                const hasText = await frame.locator(`text=${target}`).count();
                if (hasText > 0) {
                  // Get the iframe element's bounding box from the parent page
                  const frameUrl = frame.url();
                  const iframeLoc = entry.page
                    .locator(`iframe[src*="${new URL(frameUrl).hostname}"]`)
                    .first();
                  const iframeBox = await Promise.race([
                    iframeLoc.boundingBox(),
                    new Promise<null>((resolve: (value: null) => void): void => {
                      setTimeout((): void => {
                        resolve(null);
                      }, TIMEOUTS.SETTLE);
                    }),
                  ]);
                  if (iframeBox) {
                    // Click near the checkbox area (typically ~28px from left, center vertically, capped at 28px from top)
                    const clickX = iframeBox.x + LIMITS.CAPTCHA_OFFSET;
                    const clickY =
                      iframeBox.y + Math.min(iframeBox.height / 2, LIMITS.CAPTCHA_OFFSET);
                    if (browserMode === "stealth") {
                      await humanMouseMove(entry.page, clickX, clickY);
                      await new Promise<void>((resolve: () => void): void => {
                        setTimeout(
                          resolve,
                          LIMITS.MOUSE_IDLE + Math.random() * LIMITS.MOUSE_JITTER
                        );
                      });
                    }
                    await entry.page.mouse.click(clickX, clickY);
                    clickedType = "iframe-coordinates";
                    clicked = true;
                  }
                }
              } catch {
                void 0; /* best-effort: frame may be detached */
              }
            }
          } catch {
            void 0; /* best-effort: iframe coordinate click failed */
          }
        }
        // CSS selector fallback
        if (!clicked) {
          const loc = entry.page.locator(target).first();
          await stealthMoveToLocator(loc);
          await loc.click({ timeout: TIMEOUTS.SHORT });
          clickedType = "selector";
        }

        try {
          await entry.page.waitForLoadState("domcontentloaded", { timeout: TIMEOUTS.SHORT });
        } catch {
          void 0; /* best-effort: proceed if load state times out */
        }
        const clickState = await entry.page.evaluate(
          (limits: any): string => {
            const doc = document;
            const lines: string[] = [];
            doc.querySelectorAll("form").forEach((form: any): void => {
              const id = form.id || form.getAttribute("name") || "(unnamed)";
              const fields: string[] = [];
              form.querySelectorAll("input, select, textarea").forEach((element: any): void => {
                const inp = element as HTMLInputElement;
                const name = inp.name || inp.id || inp.placeholder || inp.type;
                if (name && inp.type !== "hidden")
                  fields.push(`${name}[${inp.type || element.tagName.toLowerCase()}]`);
              });
              if (fields.length > 0) lines.push(`Form #${id}: ${fields.join(", ")}`);
            });
            const buttons: string[] = [];
            doc
              .querySelectorAll('button, input[type="submit"], [role="button"]')
              .forEach((element: any): void => {
                const text = (element.textContent || (element as HTMLInputElement).value || "")
                  .trim()
                  .substring(0, limits.maxText);
                if (text && !buttons.includes(text)) buttons.push(text);
              });
            if (buttons.length > 0)
              lines.push(`Buttons: ${buttons.slice(0, limits.maxButtons).join(", ")}`);
            return lines.join("\n");
          },
          { maxText: LIMITS.MAX_TEXT_LENGTH, maxButtons: LIMITS.MAX_BUTTONS }
        );
        res.json({
          clicked: target,
          type: clickedType,
          url: entry.page.url(),
          title: await entry.page.title(),
          state: clickState,
        });
      } catch (err) {
        res
          .status(HTTP.SERVER_ERROR)
          .json({ error: err instanceof Error ? err.message : String(err) });
      }
    }
  );

  // POST /pages/:name/mouse-click - click at viewport coordinates (for iframe content like CAPTCHAs)
  app.post(
    "/pages/:name/mouse-click",
    async (req: Request<{ name: string }>, res: Response): Promise<void> => {
      const pageEntry = getPageEntry(req, res);
      if (!pageEntry) return;
      const { entry } = pageEntry;
      try {
        const { x, y } = req.body as { x: number; y: number };
        if (typeof x !== "number" || typeof y !== "number") {
          res.status(HTTP.BAD_REQUEST).json({ error: "x and y coordinates are required" });
          return;
        }
        if (browserMode === "stealth") {
          await humanMouseMove(entry.page, x, y);
          await new Promise<void>((resolve: () => void): void => {
            setTimeout(resolve, LIMITS.MOUSE_IDLE + Math.random() * LIMITS.MOUSE_JITTER);
          });
        }
        await entry.page.mouse.click(x, y);
        res.json({ clicked: { x, y }, url: entry.page.url() });
      } catch (err) {
        res
          .status(HTTP.SERVER_ERROR)
          .json({ error: err instanceof Error ? err.message : String(err) });
      }
    }
  );

  // POST /pages/:name/fill - fill form field by name/id/label/selector/ARIA ref
  app.post(
    "/pages/:name/fill",
    async (req: Request<{ name: string }>, res: Response): Promise<void> => {
      const pageEntry = getPageEntry(req, res);
      if (!pageEntry) return;
      const { entry } = pageEntry;
      try {
        const { target, value } = req.body as { target: string; value: string };
        if (!target || value === undefined) {
          res.status(HTTP.BAD_REQUEST).json({ error: "target and value are required" });
          return;
        }

        let filled = false;
        let filledWith = "";

        // ARIA ref fill (e.g., e1, e5) — uses server-side page object, no connectOverCDP
        if (/^e\d+$/.test(target)) {
          const elementHandle = await entry.page.evaluateHandle((refId: string): any => {
            const globals = globalThis as any;
            const refs = globals.__devBrowserRefs;
            if (!refs) throw new Error("No snapshot refs found. Run 'aria' first.");
            const element = refs[refId];
            if (!element)
              throw new Error(
                `Ref "${refId}" not found. Available: ${Object.keys(refs).join(", ")}`
              );
            return element;
          }, target);
          const element = elementHandle.asElement();
          if (!element) {
            await elementHandle.dispose();
            res
              .status(HTTP.NOT_FOUND)
              .json({
                error: `Ref '${target}' did not resolve to an element. Run 'aria' to refresh.`,
              });
            return;
          }
          // Determine element type and fill appropriately
          const tagInfo = await element.evaluate(
            (node: any): { tag: string; type: string; isContentEditable: boolean } => ({
              tag: node.tagName.toLowerCase(),
              type: node.type?.toLowerCase() || "",
              isContentEditable: node.isContentEditable,
            })
          );
          if (tagInfo.tag === "select") {
            await element.evaluate((node: any, val: string): void => {
              // Try by value first, then by visible text
              const byValue: any = Array.from(node.options).find(
                (option: any): boolean => option.value === val
              );
              const byText: any = Array.from(node.options).find(
                (option: any): boolean => option.textContent?.trim() === val
              );
              const option: any = byValue || byText;
              if (option) {
                node.value = option.value;
                node.dispatchEvent(new Event("change", { bubbles: true }));
              }
            }, value);
            filledWith = "ref (select)";
          } else if (tagInfo.type === "checkbox" || tagInfo.type === "radio") {
            const shouldCheck =
              value === "true" || value === "1" || value === "on" || value === "yes";
            await element.evaluate((node: any, check: boolean): void => {
              if (node.checked !== check) {
                node.click();
              }
            }, shouldCheck);
            filledWith = `ref (${tagInfo.type})`;
          } else if (tagInfo.type === "range") {
            // A range ignores typed characters, and clicking one lands on the
            // track — at the element centre, i.e. the midpoint of min..max.
            // The text path below therefore used to set every slider to its
            // midpoint and still report success: `fill e52=50` on a 20..250
            // range produced 135. Set the value and fire the events the page
            // listens for, exactly as the select branch does.
            await element.evaluate((node: any, val: string): void => {
              node.value = val;
              node.dispatchEvent(new Event("input", { bubbles: true }));
              node.dispatchEvent(new Event("change", { bubbles: true }));
            }, value);
            filledWith = "ref (range)";
          } else {
            // Text input / textarea / contenteditable
            await element.click();
            await element.evaluate((node: any): void => {
              node.value = "";
              node.dispatchEvent(new Event("input", { bubbles: true }));
            });
            await element.type(value);
            filledWith = "ref (type)";
          }
          await elementHandle.dispose();
          filled = true;
          const fillState = await entry.page.evaluate(
            (limits: any): string => {
              const doc = document;
              const lines: string[] = [];
              doc.querySelectorAll("form").forEach((form: any): void => {
                const id = form.id || form.getAttribute("name") || "(unnamed)";
                const fields: string[] = [];
                form.querySelectorAll("input, select, textarea").forEach((element: any): void => {
                  const inp = element as HTMLInputElement;
                  const name = inp.name || inp.id || inp.placeholder || inp.type;
                  if (name && inp.type !== "hidden") {
                    // Never echo a password field's actual value — it may be a live
                    // credential that was substituted from credstore and never
                    // appeared in the command itself, only reached this transcript
                    // via this echo (reported 2026-08-21, msg#1608).
                    const val = inp.value
                      ? inp.type === "password"
                        ? ` ="***"`
                        : ` ="${inp.value.substring(0, limits.maxValue)}"`
                      : "";
                    fields.push(`${name}[${inp.type || element.tagName.toLowerCase()}]${val}`);
                  }
                });
                if (fields.length > 0) lines.push(`Form #${id}: ${fields.join(", ")}`);
              });
              const buttons: string[] = [];
              doc
                .querySelectorAll('button, input[type="submit"], [role="button"]')
                .forEach((element: any): void => {
                  const text = (element.textContent || (element as HTMLInputElement).value || "")
                    .trim()
                    .substring(0, limits.maxText);
                  if (text && !buttons.includes(text)) buttons.push(text);
                });
              if (buttons.length > 0)
                lines.push(`Buttons: ${buttons.slice(0, limits.maxButtons).join(", ")}`);
              return lines.join("\n");
            },
            {
              maxText: LIMITS.MAX_TEXT_LENGTH,
              maxButtons: LIMITS.MAX_BUTTONS,
              maxValue: LIMITS.MAX_VALUE_LENGTH,
            }
          );
          res.json({ filled: target, value, selector: filledWith, state: fillState });
          return;
        }

        // Human mouse movement helper for stealth mode
        const stealthMoveToElement = async (
          locator: import("playwright").Locator
        ): Promise<void> => {
          if (browserMode !== "stealth") return;
          try {
            const center = await getElementCenter(locator);
            await humanMouseMove(entry.page, center.x, center.y);
            await new Promise<void>((resolve: () => void): void => {
              setTimeout(resolve, LIMITS.MOUSE_IDLE + Math.random() * LIMITS.MOUSE_JITTER);
            });
          } catch {
            void 0; /* best-effort: element may not be visible */
          }
        };

        const resolved = await resolveField(entry.page, target);
        if (!resolved) {
          res.status(HTTP.NOT_FOUND).json({ error: `Field '${target}' not found` });
          return;
        }
        await stealthMoveToElement(resolved.locator);
        const action = await smartFill(resolved, value);
        filledWith = `${resolved.matchedBy} (${action})`;
        filled = true;

        // Include current form values in response
        const fillState = await entry.page.evaluate(
          (limits: any): string => {
            const doc = document;
            const lines: string[] = [];
            doc.querySelectorAll("form").forEach((form: any): void => {
              const id = form.id || form.getAttribute("name") || "(unnamed)";
              const fields: string[] = [];
              form.querySelectorAll("input, select, textarea").forEach((element: any): void => {
                const inp = element as HTMLInputElement;
                const name = inp.name || inp.id || inp.placeholder || inp.type;
                if (name && inp.type !== "hidden") {
                  // Never echo a password field's actual value (see the other fill
                  // handler above for why — msg#1608).
                  const val = inp.value
                    ? inp.type === "password"
                      ? ` ="***"`
                      : ` ="${inp.value.substring(0, limits.maxValue)}"`
                    : "";
                  fields.push(`${name}[${inp.type || element.tagName.toLowerCase()}]${val}`);
                }
              });
              if (fields.length > 0) lines.push(`Form #${id}: ${fields.join(", ")}`);
            });
            const buttons: string[] = [];
            doc
              .querySelectorAll('button, input[type="submit"], [role="button"]')
              .forEach((element: any): void => {
                const text = (element.textContent || (element as HTMLInputElement).value || "")
                  .trim()
                  .substring(0, limits.maxText);
                if (text && !buttons.includes(text)) buttons.push(text);
              });
            if (buttons.length > 0)
              lines.push(`Buttons: ${buttons.slice(0, limits.maxButtons).join(", ")}`);
            return lines.join("\n");
          },
          {
            maxText: LIMITS.MAX_TEXT_LENGTH,
            maxButtons: LIMITS.MAX_BUTTONS,
            maxValue: LIMITS.MAX_VALUE_LENGTH,
          }
        );
        res.json({ filled: target, value, selector: filledWith, state: fillState });
      } catch (err) {
        res
          .status(HTTP.SERVER_ERROR)
          .json({ error: err instanceof Error ? err.message : String(err) });
      }
    }
  );

  // POST /pages/:name/select - select option by value/ARIA ref
  app.post(
    "/pages/:name/select",
    async (req: Request<{ name: string }>, res: Response): Promise<void> => {
      const pageEntry = getPageEntry(req, res);
      if (!pageEntry) return;
      const { entry } = pageEntry;
      try {
        const { target, value } = req.body as { target: string; value: string };
        if (!target || !value) {
          res.status(HTTP.BAD_REQUEST).json({ error: "target and value are required" });
          return;
        }

        let selected = false;
        let selectedWith = "";

        // ARIA ref select (e.g., e1, e5)
        if (/^e\d+$/.test(target)) {
          const elementHandle = await entry.page.evaluateHandle((refId: string): any => {
            const globals = globalThis as any;
            const refs = globals.__devBrowserRefs;
            if (!refs) throw new Error("No snapshot refs found. Run 'aria' first.");
            const element = refs[refId];
            if (!element)
              throw new Error(
                `Ref "${refId}" not found. Available: ${Object.keys(refs).join(", ")}`
              );
            return element;
          }, target);
          const element = elementHandle.asElement();
          if (!element) {
            await elementHandle.dispose();
            res
              .status(HTTP.NOT_FOUND)
              .json({ error: `Ref '${target}' did not resolve to an element.` });
            return;
          }
          await element.evaluate((node: any, val: string): void => {
            const byValue: any = Array.from(node.options).find(
              (option: any): boolean => option.value === val
            );
            const byText: any = Array.from(node.options).find(
              (option: any): boolean => option.textContent?.trim() === val
            );
            const option: any = byValue || byText;
            if (option) {
              node.value = option.value;
              node.dispatchEvent(new Event("change", { bubbles: true }));
            } else {
              throw new Error(`Option "${val}" not found in select`);
            }
          }, value);
          await elementHandle.dispose();
          res.json({ selected: target, value, selector: "ref" });
          return;
        }

        // Try select-specific CSS selectors first
        if (/^[.#\[]/.test(target)) {
          try {
            const locator = entry.page.locator(target).first();
            if ((await locator.count()) > 0) {
              await locator.selectOption(value);
              selectedWith = target;
              selected = true;
            }
          } catch {
            void 0; /* selector: try next matching strategy */
          }
        }
        if (!selected) {
          for (const sel of [`select[name="${target}"]`, `select#${target}`]) {
            try {
              const locator = entry.page.locator(sel).first();
              if ((await locator.count()) > 0) {
                await locator.selectOption(value);
                selectedWith = sel;
                selected = true;
                break;
              }
            } catch {
              void 0; /* selector: try next matching strategy */
            }
          }
        }
        if (!selected) {
          const resolved = await resolveField(entry.page, target);
          if (resolved) {
            await resolved.locator.selectOption(value);
            selectedWith = resolved.matchedBy;
            selected = true;
          }
        }
        if (!selected) {
          res.status(HTTP.NOT_FOUND).json({ error: `Select element '${target}' not found` });
          return;
        }

        res.json({ selected: target, value, selector: selectedWith });
      } catch (err) {
        res
          .status(HTTP.SERVER_ERROR)
          .json({ error: err instanceof Error ? err.message : String(err) });
      }
    }
  );

  // POST /pages/:name/text - get text content of element or ARIA ref
  app.post(
    "/pages/:name/text",
    async (req: Request<{ name: string }>, res: Response): Promise<void> => {
      const pageEntry = getPageEntry(req, res);
      if (!pageEntry) return;
      const { entry } = pageEntry;
      try {
        const { target } = req.body as { target: string };
        if (!target) {
          res.status(HTTP.BAD_REQUEST).json({ error: "target is required" });
          return;
        }

        // ARIA ref text (e.g., e1, e5)
        if (/^e\d+$/.test(target)) {
          const text = await entry.page.evaluate((refId: string): string => {
            const globals = globalThis as any;
            const refs = globals.__devBrowserRefs;
            if (!refs) throw new Error("No snapshot refs found. Run 'aria' first.");
            const element = refs[refId];
            if (!element)
              throw new Error(
                `Ref "${refId}" not found. Available: ${Object.keys(refs).join(", ")}`
              );
            return (element.textContent || "").trim();
          }, target);
          res.json({ text });
          return;
        }

        const locator = entry.page.locator(target).first();
        if ((await locator.count()) === 0) {
          res.status(HTTP.NOT_FOUND).json({ error: `Selector '${target}' not found` });
          return;
        }
        const text = await locator.textContent();
        res.json({ text: text?.trim() || "" });
      } catch (err) {
        res
          .status(HTTP.SERVER_ERROR)
          .json({ error: err instanceof Error ? err.message : String(err) });
      }
    }
  );

  // POST /pages/:name/keys - send keyboard input (type text or press special keys)
  app.post(
    "/pages/:name/keys",
    async (req: Request<{ name: string }>, res: Response): Promise<void> => {
      const pageEntry = getPageEntry(req, res);
      if (!pageEntry) return;
      const { entry } = pageEntry;
      try {
        const { keys } = req.body as { keys: string };
        if (!keys) {
          res.status(HTTP.BAD_REQUEST).json({ error: "keys is required" });
          return;
        }

        // Special key names that should use press() instead of type()
        const SPECIAL_KEYS = new Set([
          "Enter",
          "Tab",
          "Escape",
          "Backspace",
          "Delete",
          "Space",
          "ArrowUp",
          "ArrowDown",
          "ArrowLeft",
          "ArrowRight",
          "Home",
          "End",
          "PageUp",
          "PageDown",
          "Insert",
          "F1",
          "F2",
          "F3",
          "F4",
          "F5",
          "F6",
          "F7",
          "F8",
          "F9",
          "F10",
          "F11",
          "F12",
        ]);
        const isPress = SPECIAL_KEYS.has(keys) || /^(Control|Alt|Meta|Shift)\+/.test(keys);

        let action: string;
        if (isPress) {
          await entry.page.keyboard.press(keys);
          action = "pressed";
        } else {
          await entry.page.keyboard.type(keys);
          action = "typed";
        }

        res.json({ success: true, action, keys });
      } catch (err) {
        res
          .status(HTTP.SERVER_ERROR)
          .json({ error: err instanceof Error ? err.message : String(err) });
      }
    }
  );

  // POST /pages/:name/jsclick - dispatch JS click events (mousedown/mouseup/click)
  // Use when Playwright's click() doesn't trigger JS event handlers
  app.post(
    "/pages/:name/jsclick",
    async (req: Request<{ name: string }>, res: Response): Promise<void> => {
      const pageEntry = getPageEntry(req, res);
      if (!pageEntry) return;
      const { entry } = pageEntry;
      try {
        const { target } = req.body as { target: string };
        if (!target) {
          res.status(HTTP.BAD_REQUEST).json({ error: "target is required" });
          return;
        }

        let clickedType = "";
        let elementHandle: import("playwright").ElementHandle | null = null;

        // ARIA ref (e.g., e1, e5)
        if (/^e\d+$/.test(target)) {
          const handle = await entry.page.evaluateHandle((refId: string): any => {
            const globals = globalThis as any;
            const refs = globals.__devBrowserRefs;
            if (!refs) throw new Error("No snapshot refs found. Run 'aria' first.");
            const element = refs[refId];
            if (!element) throw new Error(`Ref "${refId}" not found.`);
            return element;
          }, target);
          elementHandle = handle.asElement();
          if (!elementHandle) {
            await handle.dispose();
            res.status(HTTP.NOT_FOUND).json({ error: `Ref '${target}' not found` });
            return;
          }
          clickedType = "ref";
        }

        // CSS selector
        if (!elementHandle && /^[#.\[]/.test(target)) {
          try {
            const loc = entry.page.locator(target).first();
            if ((await loc.count()) > 0) {
              elementHandle = await loc.elementHandle();
              clickedType = "selector";
            }
          } catch {
            void 0; /* selector: try next matching strategy */
          }
        }

        // Button by text
        if (!elementHandle) {
          try {
            const loc = entry.page.getByRole("button", { name: target });
            if ((await loc.count()) > 0) {
              elementHandle = await loc.first().elementHandle();
              clickedType = "button";
            }
          } catch {
            void 0; /* selector: try next matching strategy */
          }
        }

        // Link by text
        if (!elementHandle) {
          try {
            const loc = entry.page.getByRole("link", { name: target });
            if ((await loc.count()) > 0) {
              elementHandle = await loc.first().elementHandle();
              clickedType = "link";
            }
          } catch {
            void 0; /* selector: try next matching strategy */
          }
        }

        // Text content
        if (!elementHandle) {
          try {
            const loc = entry.page.locator(`text="${target}"`).first();
            if ((await loc.count()) > 0) {
              elementHandle = await loc.elementHandle();
              clickedType = "text";
            }
          } catch {
            void 0; /* selector: try next matching strategy */
          }
        }

        if (!elementHandle) {
          res.status(HTTP.NOT_FOUND).json({ error: `Element '${target}' not found` });
          return;
        }

        // Dispatch JS click events
        await elementHandle.evaluate((node: any): void => {
          node.dispatchEvent(
            new MouseEvent("mousedown", { bubbles: true, cancelable: true, view: window })
          );
          node.dispatchEvent(
            new MouseEvent("mouseup", { bubbles: true, cancelable: true, view: window })
          );
          node.dispatchEvent(
            new MouseEvent("click", { bubbles: true, cancelable: true, view: window })
          );
          if (typeof node.click === "function") node.click();
        });

        try {
          await entry.page.waitForLoadState("domcontentloaded", { timeout: TIMEOUTS.SHORT });
        } catch {
          void 0; /* best-effort: proceed if load state times out */
        }

        res.json({ jsclicked: target, type: clickedType, url: entry.page.url() });
      } catch (err) {
        res
          .status(HTTP.SERVER_ERROR)
          .json({ error: err instanceof Error ? err.message : String(err) });
      }
    }
  );

  // POST /pages/:name/wait - wait for selector or text to appear
  app.post(
    "/pages/:name/wait",
    async (req: Request<{ name: string }>, res: Response): Promise<void> => {
      const pageEntry = getPageEntry(req, res);
      if (!pageEntry) return;
      const { entry } = pageEntry;
      try {
        const { target, timeout = TIMEOUTS.LONG } = req.body as {
          target: string;
          timeout?: number;
        };
        if (!target) {
          res.status(HTTP.BAD_REQUEST).json({ error: "target is required" });
          return;
        }

        let found = "";
        const looksLikeSelector = /^[#.\[]/.test(target) || /^[a-z][a-z0-9-]*$/i.test(target);

        if (looksLikeSelector) {
          // Try as CSS selector first
          try {
            await entry.page.locator(target).first().waitFor({ timeout });
            found = `selector: ${target}`;
          } catch {
            void 0; /* selector: fall through to text matching */
          }
        }

        if (!found) {
          // Try as text
          try {
            await entry.page.getByText(target).first().waitFor({ timeout });
            found = `text: ${target}`;
          } catch {
            void 0; /* selector: target not found within timeout */
            res.status(HTTP.TIMEOUT).json({ error: `'${target}' not found within ${timeout}ms` });
            return;
          }
        }

        res.json({ success: true, found, url: entry.page.url() });
      } catch (err) {
        res
          .status(HTTP.SERVER_ERROR)
          .json({ error: err instanceof Error ? err.message : String(err) });
      }
    }
  );

  // POST /pages/:name/upload - upload file to a file input element
  app.post(
    "/pages/:name/upload",
    async (req: Request<{ name: string }>, res: Response): Promise<void> => {
      const pageEntry = getPageEntry(req, res);
      if (!pageEntry) return;
      const { entry } = pageEntry;
      try {
        const { target, filepath } = req.body as { target: string; filepath: string };
        if (!target) {
          res.status(HTTP.BAD_REQUEST).json({ error: "target is required" });
          return;
        }
        if (!filepath) {
          res.status(HTTP.BAD_REQUEST).json({ error: "filepath is required" });
          return;
        }

        const fs = await import("fs");
        if (!fs.existsSync(filepath)) {
          res.status(HTTP.BAD_REQUEST).json({ error: `File not found: ${filepath}` });
          return;
        }

        const isRef = /^e\d+$/.test(target);
        const looksLikeSelector = /^[a-z]+\[|^\[|^#|^\./.test(target);

        // ARIA ref
        if (isRef) {
          const handle = await entry.page.evaluateHandle((refId: string): any => {
            const globals = globalThis as any;
            const refs = globals.__devBrowserRefs;
            if (!refs) throw new Error("No snapshot refs found. Run 'aria' first.");
            const element = refs[refId];
            if (!element) throw new Error(`Ref "${refId}" not found.`);
            return element;
          }, target);
          const element = handle.asElement();
          if (!element) {
            await handle.dispose();
            res
              .status(HTTP.NOT_FOUND)
              .json({ error: `Ref '${target}' not found or not a file input` });
            return;
          }
          await element.setInputFiles(filepath);
          res.json({ uploaded: filepath, target, type: "ref" });
          return;
        }

        // CSS selector
        if (looksLikeSelector) {
          const locator = entry.page.locator(target).first();
          if ((await locator.count()) > 0) {
            await locator.setInputFiles(filepath);
            res.json({ uploaded: filepath, target, type: "selector" });
            return;
          }
        }

        // By name or id attribute
        const selectors = [`input[type="file"][name="${target}"]`, `input[type="file"]#${target}`];
        // Generic fallback for "file" or "upload" target
        if (/^(file|upload)$/i.test(target)) {
          selectors.push('input[type="file"]');
        }
        for (const sel of selectors) {
          const locator = entry.page.locator(sel).first();
          if ((await locator.count()) > 0) {
            await locator.setInputFiles(filepath);
            res.json({ uploaded: filepath, target, selector: sel, type: "name" });
            return;
          }
        }

        // Search iframes
        const frames = entry.page.frames();
        for (const frame of frames) {
          if (frame === entry.page.mainFrame()) continue;
          try {
            const sel = looksLikeSelector ? target : `input[type="file"][name="${target}"]`;
            const locator = frame.locator(sel).first();
            if ((await locator.count()) > 0) {
              await locator.setInputFiles(filepath);
              res.json({ uploaded: filepath, target, selector: sel, type: "iframe" });
              return;
            }
            const generic = frame.locator('input[type="file"]').first();
            if ((await generic.count()) > 0) {
              await generic.setInputFiles(filepath);
              res.json({ uploaded: filepath, target: 'input[type="file"]', type: "iframe" });
              return;
            }
          } catch {
            void 0; /* selector: iframe may be detached */
          }
        }

        res
          .status(HTTP.NOT_FOUND)
          .json({ error: `File input '${target}' not found (checked page and iframes)` });
      } catch (err) {
        res
          .status(HTTP.SERVER_ERROR)
          .json({ error: err instanceof Error ? err.message : String(err) });
      }
    }
  );

  // Start the server. Loopback only: this API drives a logged-in browser, and
  // an all-interfaces bind let anyone on the same Wi-Fi drive it too.
  // Express 5 hands a bind failure (EADDRINUSE) to this callback instead of
  // emitting an unhandled 'error'; rethrow so the process still dies loudly.
  const server = app.listen(port, "127.0.0.1", (err?: Error): void => {
    if (err) throw err;
    console.log(`HTTP API server running on port ${port}`);
  });

  // Track active connections for clean shutdown
  const connections = new Set<Socket>();
  server.on("connection", (socket: Socket): void => {
    connections.add(socket);
    socket.on("close", (): void => {
      connections.delete(socket);
    });
  });

  // Track if cleanup has been called to avoid double cleanup
  let cleaningUp = false;
  let serverIdleTimer: ReturnType<typeof setInterval> | null = null;

  // Cleanup function
  const cleanup = async (): Promise<void> => {
    if (cleaningUp) return;
    cleaningUp = true;
    if (idleSweepTimer) clearInterval(idleSweepTimer);
    if (serverIdleTimer) clearInterval(serverIdleTimer);

    console.log("\nShutting down...");

    // Stop accepting new API requests first. Without this a request landing in
    // the middle of shutdown could slip between the idle check and socket teardown.
    server.close();

    // Close all active HTTP connections
    for (const socket of connections) {
      socket.destroy();
    }
    connections.clear();

    // Close all pages
    for (const entry of registry.values()) {
      try {
        await entry.page.close();
      } catch {
        void 0; /* cleanup: page might already be closed */
      }
    }
    registry.clear();

    // Close context (this also closes the browser) - but NOT in user mode
    if (browserMode !== "user") {
      try {
        if (quietBrowser) await closeQuietBrowser();
        else await context.close();
      } catch {
        void 0; /* cleanup: context might already be closed */
      }
    } else {
      // In user mode, just disconnect our CDP client (NEVER close the user's browser)
      if (userConn) {
        try {
          userConn.close();
        } catch {
          void 0; /* cleanup: CDP connection might already be closed */
        }
      }
    }

    console.log("Server stopped.");
  };

  // Server-level idle shutdown. Registered pages veto it outright (a page is
  // live session state); real use restarts the clock; activeRequests is a hard
  // in-flight veto for every endpoint, including housekeeping. The page TTL
  // reaper still runs first for forgotten tabs, so the common leftover-tab
  // shape exits after TTL + this timeout.
  let serverIdleCheckRunning = false;
  const checkServerIdle = async (): Promise<void> => {
    if (serverIdleMs <= 0 || cleaningUp || serverIdleCheckRunning) return;
    if (registry.size > 0 || activeRequests > 0) return;
    const idleForMs = Date.now() - lastRealUseAt;
    if (idleForMs < serverIdleMs) return;
    serverIdleCheckRunning = true;
    try {
      if (registry.size > 0 || activeRequests > 0) return;
      console.log(
        `[idle-exit] no registered pages and no real browser use for ` +
          `${String(Math.round(idleForMs / MS_PER_SEC))}s (limit ${String(Math.round(serverIdleMs / MS_PER_SEC))}s); shutting down`
      );
      await cleanup();
    } finally {
      serverIdleCheckRunning = false;
    }
  };

  if (serverIdleMs > 0) {
    serverIdleTimer = setInterval((): void => {
      void checkServerIdle().catch((err: unknown): void => {
        console.warn(`[idle-exit] check failed: ${String(err)}`);
      });
    }, SERVER_IDLE_CHECK_MS);
    serverIdleTimer.unref();
  }

  // Synchronous cleanup for forced exits
  const syncCleanup = (): void => {
    try {
      if (quietChild) quietChild.kill();
      else void context.close();
    } catch {
      void 0; /* cleanup: best effort on forced exit */
    }
  };

  // Signal handlers (consolidated to reduce duplication)
  const signals = ["SIGINT", "SIGTERM", "SIGHUP"] as const;

  const signalHandler = async (): Promise<void> => {
    await cleanup();
    process.exit(0);
  };

  // Error handler - log but DON'T exit for recoverable errors
  const errorHandler = (err: unknown, type: string): void => {
    const timestamp = new Date().toISOString();
    const errMsg = err instanceof Error ? err.stack || err.message : String(err);
    console.error(`[${timestamp}] ${type}: ${errMsg}`);

    // Only exit on truly fatal errors
    const errStr = String(err).toLowerCase();
    const fatalPatterns = [
      "cannot find module",
      "eaddrinuse",
      "out of memory",
      "heap out of memory",
    ];

    const isFatal = fatalPatterns.some((pattern: string): boolean => errStr.includes(pattern));
    if (isFatal) {
      console.error(`[${timestamp}] FATAL ERROR - server will exit`);
      cleanup().finally((): never => process.exit(1));
    } else {
      console.error(`[${timestamp}] Recoverable error - server continues`);
    }
  };

  // Wrapped error handlers for removal
  const uncaughtHandler = (err: unknown): void => {
    errorHandler(err, "uncaughtException");
  };
  const rejectionHandler = (err: unknown): void => {
    errorHandler(err, "unhandledRejection");
  };

  // Register handlers (once each)
  signals.forEach((signal: (typeof signals)[number]): void => {
    process.on(signal, signalHandler);
  });
  process.on("uncaughtException", uncaughtHandler);
  process.on("unhandledRejection", rejectionHandler);
  process.on("exit", syncCleanup);

  // Helper to remove all handlers
  const removeHandlers = (): void => {
    signals.forEach((signal: (typeof signals)[number]): void => {
      process.off(signal, signalHandler);
    });
    process.off("uncaughtException", uncaughtHandler);
    process.off("unhandledRejection", rejectionHandler);
    process.off("exit", syncCleanup);
  };

  return {
    wsEndpoint,
    port,
    pageNames: (): string[] => Array.from(registry.keys()),
    async stop(): Promise<void> {
      removeHandlers();
      await cleanup();
    },
  };
}
