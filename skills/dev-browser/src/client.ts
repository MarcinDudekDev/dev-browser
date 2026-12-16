import { chromium, type Browser, type Page, type ElementHandle, type Frame } from "playwright";
import { spawn } from "child_process";
import { dirname, join } from "path";
import { fileURLToPath } from "url";
import type {
  GetPageRequest,
  GetPageResponse,
  ListPagesResponse,
  ServerInfoResponse,
} from "./types";
import { getSnapshotScript } from "./snapshot/browser-script";

/**
 * Options for finding elements in frames
 */
export interface FindInFramesOptions {
  /** Maximum time to wait for element in ms (default: 5000) */
  timeout?: number;
  /** Include main frame in search (default: true) */
  includeMainFrame?: boolean;
}

/**
 * Result of finding an element in frames
 */
export interface FindInFramesResult {
  /** The element handle if found */
  element: ElementHandle | null;
  /** The frame containing the element */
  frame: Frame | null;
  /** Frame name or src for debugging */
  frameInfo: string;
}

/**
 * Options for filling forms
 */
export interface FillFormOptions {
  /** Maximum time to wait for elements in ms (default: 5000) */
  timeout?: number;
  /** Submit form after filling (default: false) */
  submit?: boolean;
  /** Clear fields before filling (default: true) */
  clear?: boolean;
}

/**
 * Result of filling a form
 */
export interface FillFormResult {
  /** Fields that were successfully filled */
  filled: string[];
  /** Fields that could not be found */
  notFound: string[];
  /** Whether form was submitted (if requested) */
  submitted: boolean;
}

/**
 * Options for waiting for page load
 */
export interface WaitForPageLoadOptions {
  /** Maximum time to wait in ms (default: 10000) */
  timeout?: number;
  /** How often to check page state in ms (default: 50) */
  pollInterval?: number;
  /** Minimum time to wait even if page appears ready in ms (default: 100) */
  minimumWait?: number;
  /** Wait for network to be idle (no pending requests) (default: true) */
  waitForNetworkIdle?: boolean;
}

/**
 * Options for waiting for an element
 */
export interface WaitForElementOptions {
  /** Maximum time to wait in ms (default: 10000) */
  timeout?: number;
  /** Element state to wait for (default: 'visible') */
  state?: 'attached' | 'detached' | 'visible' | 'hidden';
}

/**
 * Options for waiting for a condition
 */
export interface WaitForConditionOptions {
  /** Maximum time to wait in ms (default: 10000) */
  timeout?: number;
  /** How often to check the condition in ms (default: 100) */
  pollInterval?: number;
}

/**
 * Result of waiting for page load
 */
export interface WaitForPageLoadResult {
  /** Whether the page is considered loaded */
  success: boolean;
  /** Document ready state when finished */
  readyState: string;
  /** Number of pending network requests when finished */
  pendingRequests: number;
  /** Time spent waiting in ms */
  waitTimeMs: number;
  /** Whether timeout was reached */
  timedOut: boolean;
}

interface PageLoadState {
  documentReadyState: string;
  documentLoading: boolean;
  pendingRequests: PendingRequest[];
}

interface PendingRequest {
  url: string;
  loadingDurationMs: number;
  resourceType: string;
}

/**
 * Wait for a page to finish loading using document.readyState and performance API.
 *
 * Uses browser-use's approach of:
 * - Checking document.readyState for 'complete'
 * - Monitoring pending network requests via Performance API
 * - Filtering out ads, tracking, and non-critical resources
 * - Graceful timeout handling (continues even if timeout reached)
 */
export async function waitForPageLoad(
  page: Page,
  options: WaitForPageLoadOptions = {}
): Promise<WaitForPageLoadResult> {
  const {
    timeout = 10000,
    pollInterval = 50,
    minimumWait = 100,
    waitForNetworkIdle = true,
  } = options;

  const startTime = Date.now();
  let lastState: PageLoadState | null = null;

  // Wait minimum time first
  if (minimumWait > 0) {
    await new Promise((resolve) => setTimeout(resolve, minimumWait));
  }

  // Poll until ready or timeout
  while (Date.now() - startTime < timeout) {
    try {
      lastState = await getPageLoadState(page);

      // Check if document is complete
      const documentReady = lastState.documentReadyState === "complete";

      // Check if network is idle (no pending critical requests)
      const networkIdle = !waitForNetworkIdle || lastState.pendingRequests.length === 0;

      if (documentReady && networkIdle) {
        return {
          success: true,
          readyState: lastState.documentReadyState,
          pendingRequests: lastState.pendingRequests.length,
          waitTimeMs: Date.now() - startTime,
          timedOut: false,
        };
      }
    } catch {
      // Page may be navigating, continue polling
    }

    await new Promise((resolve) => setTimeout(resolve, pollInterval));
  }

  // Timeout reached - return current state
  return {
    success: false,
    readyState: lastState?.documentReadyState ?? "unknown",
    pendingRequests: lastState?.pendingRequests.length ?? 0,
    waitTimeMs: Date.now() - startTime,
    timedOut: true,
  };
}

/**
 * Get the current page load state including document ready state and pending requests.
 * Filters out ads, tracking, and non-critical resources that shouldn't block loading.
 */
async function getPageLoadState(page: Page): Promise<PageLoadState> {
  const result = await page.evaluate(() => {
    // Access browser globals via globalThis for TypeScript compatibility
    /* eslint-disable @typescript-eslint/no-explicit-any */
    const g = globalThis as { document?: any; performance?: any };
    /* eslint-enable @typescript-eslint/no-explicit-any */
    const perf = g.performance!;
    const doc = g.document!;

    const now = perf.now();
    const resources = perf.getEntriesByType("resource");
    const pending: Array<{ url: string; loadingDurationMs: number; resourceType: string }> = [];

    // Common ad/tracking domains and patterns to filter out
    const adPatterns = [
      "doubleclick.net",
      "googlesyndication.com",
      "googletagmanager.com",
      "google-analytics.com",
      "facebook.net",
      "connect.facebook.net",
      "analytics",
      "ads",
      "tracking",
      "pixel",
      "hotjar.com",
      "clarity.ms",
      "mixpanel.com",
      "segment.com",
      "newrelic.com",
      "nr-data.net",
      "/tracker/",
      "/collector/",
      "/beacon/",
      "/telemetry/",
      "/log/",
      "/events/",
      "/track.",
      "/metrics/",
    ];

    // Non-critical resource types
    const nonCriticalTypes = ["img", "image", "icon", "font"];

    for (const entry of resources) {
      // Resources with responseEnd === 0 are still loading
      if (entry.responseEnd === 0) {
        const url = entry.name;

        // Filter out ads and tracking
        const isAd = adPatterns.some((pattern) => url.includes(pattern));
        if (isAd) continue;

        // Filter out data: URLs and very long URLs
        if (url.startsWith("data:") || url.length > 500) continue;

        const loadingDuration = now - entry.startTime;

        // Skip requests loading > 10 seconds (likely stuck/polling)
        if (loadingDuration > 10000) continue;

        const resourceType = entry.initiatorType || "unknown";

        // Filter out non-critical resources loading > 3 seconds
        if (nonCriticalTypes.includes(resourceType) && loadingDuration > 3000) continue;

        // Filter out image URLs even if type is unknown
        const isImageUrl = /\.(jpg|jpeg|png|gif|webp|svg|ico)(\?|$)/i.test(url);
        if (isImageUrl && loadingDuration > 3000) continue;

        pending.push({
          url,
          loadingDurationMs: Math.round(loadingDuration),
          resourceType,
        });
      }
    }

    return {
      documentReadyState: doc.readyState,
      documentLoading: doc.readyState !== "complete",
      pendingRequests: pending,
    };
  });

  return result;
}

/**
 * Wait for an element to appear on the page.
 * Use instead of setTimeout after clicks/navigation.
 *
 * @example
 * await click('#submit');
 * await waitForElement(page, '.success-message');
 */
export async function waitForElement(
  page: Page,
  selector: string,
  options: WaitForElementOptions = {}
): Promise<boolean> {
  const { timeout = 10000, state = 'visible' } = options;
  try {
    await page.locator(selector).waitFor({ state, timeout });
    return true;
  } catch {
    return false;
  }
}

/**
 * Wait for an element to disappear (e.g., loading spinner, modal).
 *
 * @example
 * await click('#submit');
 * await waitForElementGone(page, '.loading-spinner');
 */
export async function waitForElementGone(
  page: Page,
  selector: string,
  options: { timeout?: number } = {}
): Promise<boolean> {
  const { timeout = 10000 } = options;
  try {
    await page.locator(selector).waitFor({ state: 'hidden', timeout });
    return true;
  } catch {
    return false;
  }
}

/**
 * Wait for a JS condition to become true.
 * The condition function runs in the browser context.
 *
 * @example
 * // Wait for app state
 * await waitForCondition(page, () => window.appLoaded === true);
 *
 * // Wait for animation to finish
 * await waitForCondition(page, () => !document.querySelector('.animating'));
 */
export async function waitForCondition(
  page: Page,
  condition: () => boolean | Promise<boolean>,
  options: WaitForConditionOptions = {}
): Promise<boolean> {
  const { timeout = 10000, pollInterval = 100 } = options;
  try {
    await page.waitForFunction(condition, { timeout, polling: pollInterval });
    return true;
  } catch {
    return false;
  }
}

/**
 * Wait for URL to match a pattern.
 *
 * @example
 * await click('#login');
 * await waitForURL(page, '**\/dashboard');
 */
export async function waitForURL(
  page: Page,
  urlPattern: string | RegExp,
  options: { timeout?: number } = {}
): Promise<boolean> {
  const { timeout = 10000 } = options;
  try {
    await page.waitForURL(urlPattern, { timeout });
    return true;
  } catch {
    return false;
  }
}

/**
 * Wait for network to settle (no requests for given duration).
 * Useful after AJAX actions.
 *
 * @example
 * await click('#save');
 * await waitForNetworkIdle(page); // Wait for AJAX to complete
 */
export async function waitForNetworkIdle(
  page: Page,
  options: { timeout?: number } = {}
): Promise<boolean> {
  const { timeout = 10000 } = options;
  try {
    await page.waitForLoadState('networkidle', { timeout });
    return true;
  } catch {
    return false;
  }
}

export interface DevBrowserClient {
  page: (name: string) => Promise<Page>;
  list: () => Promise<string[]>;
  close: (name: string) => Promise<void>;
  disconnect: () => Promise<void>;
  /**
   * Get AI-friendly ARIA snapshot for a page.
   * Returns YAML format with refs like [ref=e1], [ref=e2].
   * Refs are stored on window.__devBrowserRefs for cross-connection persistence.
   */
  getAISnapshot: (name: string) => Promise<string>;
  /**
   * Get an element handle by its ref from the last getAISnapshot call.
   * Refs persist across Playwright connections.
   */
  selectSnapshotRef: (name: string, ref: string) => Promise<ElementHandle | null>;
  /**
   * Find an element across all frames (including iframes like Stripe, PayPal).
   * Searches main frame and all nested iframes for the selector.
   * Useful for payment forms and embedded widgets.
   */
  findInFrames: (
    name: string,
    selector: string,
    options?: FindInFramesOptions
  ) => Promise<FindInFramesResult>;
  /**
   * Smart form filling using field labels, names, or placeholders.
   * Automatically finds fields by matching labels, aria-labels, names, or placeholders.
   * Works across frames (including Stripe iframes).
   */
  fillForm: (
    name: string,
    fields: Record<string, string>,
    options?: FillFormOptions
  ) => Promise<FillFormResult>;
}

type LazyStartMode = "dev" | "stealth" | "user";

// The client library is also a real entry point: a direct connect() after an
// idle shutdown must cold-start the same server a dev-browser.sh command would.
// Only the standard mode ports are auto-started — a custom port belongs to a
// test or embedding application whose lifecycle this library cannot infer.
function lazyStartModeFor(serverUrl: string): LazyStartMode | null {
  if (process.env.DEV_BROWSER_CLIENT_AUTOSTART === "0") return null;
  try {
    const url = new URL(serverUrl);
    if (!["localhost", "127.0.0.1", "::1", "[::1]"].includes(url.hostname)) return null;
    const modes: Record<string, LazyStartMode> = { "9220": "dev", "9224": "stealth", "9226": "user" };
    return modes[url.port] ?? null;
  } catch {
    return null;
  }
}

async function startServerForMode(mode: LazyStartMode): Promise<void> {
  const skillDir = join(dirname(fileURLToPath(import.meta.url)), "..");
  const launcher = join(skillDir, "dev-browser.sh");
  await new Promise<void>((resolve, reject): void => {
    const child = spawn(launcher, [`--${mode}`, "--server"], {
      env: process.env,
      stdio: ["ignore", "ignore", "pipe"],
    });
    let stderr = "";
    child.stderr?.on("data", (chunk: Buffer): void => { stderr += chunk.toString(); });
    child.once("error", reject);
    child.once("exit", (code: number | null): void => {
      if (code === 0) resolve();
      else reject(new Error(`dev-browser ${mode} server failed to start (exit ${String(code)}): ${stderr.trim()}`));
    });
  });
}

export async function connect(serverUrl = `http://localhost:${process.env.SERVER_PORT || "9220"}`): Promise<DevBrowserClient> {
  let browser: Browser | null = null;
  let wsEndpoint: string | null = null;
  let connectingPromise: Promise<Browser> | null = null;

  async function fetchServerInfo(): Promise<Response> {
    try {
      return await fetch(serverUrl);
    } catch (err) {
      const mode = lazyStartModeFor(serverUrl);
      if (!mode) throw err;
      await startServerForMode(mode);
      return fetch(serverUrl);
    }
  }

  async function ensureConnected(): Promise<Browser> {
    // Return existing connection if still active
    if (browser && browser.isConnected()) {
      return browser;
    }

    // If already connecting, wait for that connection (prevents race condition)
    if (connectingPromise) {
      return connectingPromise;
    }

    // Start new connection with mutex
    connectingPromise = (async () => {
      try {
        // Fetch wsEndpoint from server (cold-starting a standard-mode server if needed)
        const res = await fetchServerInfo();
        if (!res.ok) {
          throw new Error(`Server returned ${res.status}: ${await res.text()}`);
        }
        const info = (await res.json()) as ServerInfoResponse;
        wsEndpoint = info.wsEndpoint;

        // Connect to the browser via CDP (10s timeout, fail fast instead of 30s default)
        browser = await chromium.connectOverCDP(wsEndpoint, { timeout: 10000 });
        return browser;
      } finally {
        connectingPromise = null;
      }
    })();

    return connectingPromise;
  }

  // Find page by CDP targetId - more reliable than JS globals
  async function findPageByTargetId(b: Browser, targetId: string): Promise<Page | null> {
    for (const context of b.contexts()) {
      for (const page of context.pages()) {
        let cdpSession;
        try {
          cdpSession = await context.newCDPSession(page);
          const { targetInfo } = await cdpSession.send("Target.getTargetInfo");
          if (targetInfo.targetId === targetId) {
            return page;
          }
        } catch (err) {
          // Only ignore "target closed" errors, log unexpected ones
          const msg = err instanceof Error ? err.message : String(err);
          if (!msg.includes("Target closed") && !msg.includes("Session closed")) {
            console.warn(`Unexpected error checking page target: ${msg}`);
          }
        } finally {
          if (cdpSession) {
            try {
              await cdpSession.detach();
            } catch {
              // Ignore detach errors - session may already be closed
            }
          }
        }
      }
    }
    return null;
  }

  // Helper to get a page by name (used by multiple methods)
  async function getPage(name: string): Promise<Page> {
    // Request the page from server (creates if doesn't exist)
    const res = await fetch(`${serverUrl}/pages`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      // PROJECT_PREFIX is exported by dev-browser.sh; it tells the server which
      // project owns this page so it can enforce the per-project tab cap. The
      // server cannot infer it from the name (prefixes contain hyphens).
      body: JSON.stringify({
        name,
        project: process.env.PROJECT_PREFIX,
      } satisfies GetPageRequest),
    });

    if (!res.ok) {
      const raw = await res.text();
      // The tab-cap refusal carries an actionable multi-line message; surface it
      // as-is instead of burying it in a JSON blob the agent has to decode.
      let structured: string | undefined;
      try {
        structured = (JSON.parse(raw) as { error?: string }).error;
      } catch { /* not JSON — fall back to the raw body below */ }
      throw new Error(structured ?? `Failed to get page: ${raw}`);
    }

    const { targetId } = (await res.json()) as GetPageResponse;

    // Connect to browser
    const b = await ensureConnected();

    // Find the page by targetId
    const page = await findPageByTargetId(b, targetId);
    if (!page) {
      throw new Error(`Page "${name}" not found in browser contexts`);
    }

    return page;
  }

  return {
    page: getPage,

    async list(): Promise<string[]> {
      const res = await fetch(`${serverUrl}/pages`);
      const data = (await res.json()) as ListPagesResponse;
      return data.pages;
    },

    async close(name: string): Promise<void> {
      const res = await fetch(`${serverUrl}/pages/${encodeURIComponent(name)}`, {
        method: "DELETE",
      });

      if (!res.ok) {
        throw new Error(`Failed to close page: ${await res.text()}`);
      }
    },

    async disconnect(): Promise<void> {
      // Just disconnect the CDP connection - pages persist on server
      if (browser) {
        await browser.close();
        browser = null;
      }
    },

    async getAISnapshot(name: string): Promise<string> {
      // Get the page
      const page = await getPage(name);

      // Inject the snapshot script and call getAISnapshot
      const snapshotScript = getSnapshotScript();
      const snapshot = await page.evaluate((script: string) => {
        // Inject script if not already present
        // Note: page.evaluate runs in browser context where window exists
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const w = globalThis as any;
        if (!w.__devBrowser_getAISnapshot) {
          // eslint-disable-next-line no-eval
          eval(script);
        }
        return w.__devBrowser_getAISnapshot();
      }, snapshotScript);

      return snapshot;
    },

    async selectSnapshotRef(name: string, ref: string): Promise<ElementHandle | null> {
      // Get the page
      const page = await getPage(name);

      // Find the element using the stored refs
      const elementHandle = await page.evaluateHandle((refId: string) => {
        // Note: page.evaluateHandle runs in browser context where globalThis is the window
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const w = globalThis as any;
        const refs = w.__devBrowserRefs;
        if (!refs) {
          throw new Error("No snapshot refs found. Call getAISnapshot first.");
        }
        const element = refs[refId];
        if (!element) {
          throw new Error(
            `Ref "${refId}" not found. Available refs: ${Object.keys(refs).join(", ")}`
          );
        }
        return element;
      }, ref);

      // Check if we got an element
      const element = elementHandle.asElement();
      if (!element) {
        await elementHandle.dispose();
        return null;
      }

      return element;
    },

    async findInFrames(
      name: string,
      selector: string,
      options: FindInFramesOptions = {}
    ): Promise<FindInFramesResult> {
      const { timeout = 5000, includeMainFrame = true } = options;
      const page = await getPage(name);

      // Get all frames (including nested)
      const allFrames = page.frames();

      // Try each frame
      for (const frame of allFrames) {
        // Skip main frame if not wanted
        if (!includeMainFrame && frame === page.mainFrame()) {
          continue;
        }

        try {
          // Wait briefly for element in this frame
          const element = await frame.waitForSelector(selector, {
            timeout: Math.min(timeout / allFrames.length, 1000),
            state: "attached",
          });

          if (element) {
            // Build frame info for debugging
            const frameName = frame.name() || "(unnamed)";
            const frameUrl = frame.url();
            const isStripe = frameUrl.includes("stripe");
            const isPaypal = frameUrl.includes("paypal");
            const badge = isStripe ? " [Stripe]" : isPaypal ? " [PayPal]" : "";
            const frameInfo = `${frameName}${badge}: ${frameUrl.substring(0, 60)}`;

            return {
              element,
              frame,
              frameInfo,
            };
          }
        } catch {
          // Element not in this frame, continue
        }
      }

      // Not found in any frame
      return {
        element: null,
        frame: null,
        frameInfo: "Element not found in any frame",
      };
    },

    async fillForm(
      name: string,
      fields: Record<string, string>,
      options: FillFormOptions = {}
    ): Promise<FillFormResult> {
      const { timeout = 5000, submit = false, clear = true } = options;
      const page = await getPage(name);
      const mainFrame = page.mainFrame();
      const iframes = page.frames().filter(f => f !== mainFrame);

      const filled: string[] = [];
      const notFound: string[] = [];

      for (const [fieldLabel, value] of Object.entries(fields)) {
        let found = false;

        // Build selectors to try - from most specific to least
        const normalizedLabel = fieldLabel.toLowerCase().trim();
        const selectors = [
          // Exact matches
          `input[name="${fieldLabel}"]`,
          `input[name="${normalizedLabel}"]`,
          `input[id="${fieldLabel}"]`,
          `input[id="${normalizedLabel}"]`,
          `select[name="${fieldLabel}"]`,
          `select[name="${normalizedLabel}"]`,
          `textarea[name="${fieldLabel}"]`,
          // Placeholder matches
          `input[placeholder*="${fieldLabel}" i]`,
          `input[placeholder*="${normalizedLabel}" i]`,
          // Aria-label matches
          `input[aria-label*="${fieldLabel}" i]`,
          `[aria-label*="${fieldLabel}" i]`,
          // Data attribute matches (common in Stripe)
          `[data-elements-stable-field-name="${normalizedLabel}"]`,
          // Label association
          `label:has-text("${fieldLabel}") + input`,
          `label:has-text("${fieldLabel}") input`,
        ];

        // Phase 1: Try main frame first with instant locator.count() (no timeout wait)
        for (const selector of selectors) {
          try {
            const locator = mainFrame.locator(selector).first();
            if (await locator.count() > 0) {
              const element = await locator.elementHandle();
              if (element) {
                if (clear) {
                  await element.click({ clickCount: 3 });
                  await page.keyboard.press("Backspace");
                }
                await element.fill(value);
                filled.push(fieldLabel);
                found = true;
                break;
              }
            }
          } catch {
            // Selector not found in main frame, continue
          }
        }

        // Phase 2: Only scan iframes if not found in main frame
        if (!found && iframes.length > 0) {
          for (const frame of iframes) {
            if (found) break;
            for (const selector of selectors) {
              try {
                const element = await frame.waitForSelector(selector, {
                  timeout: Math.min(timeout / (iframes.length * selectors.length), 200),
                  state: "attached",
                });
                if (element) {
                  if (clear) {
                    await element.click({ clickCount: 3 });
                    await page.keyboard.press("Backspace");
                  }
                  await element.fill(value);
                  filled.push(fieldLabel);
                  found = true;
                  break;
                }
              } catch {
                // Selector not found in this iframe, continue
              }
            }
          }
        }

        if (!found) {
          notFound.push(fieldLabel);
        }
      }

      // Submit if requested and we filled at least one field
      let submitted = false;
      if (submit && filled.length > 0) {
        try {
          // Try common submit patterns
          const submitSelectors = [
            'button[type="submit"]',
            'input[type="submit"]',
            'button:has-text("Submit")',
            'button:has-text("Pay")',
            'button:has-text("Continue")',
            'button:has-text("Place Order")',
          ];

          for (const selector of submitSelectors) {
            try {
              const btn = await page.waitForSelector(selector, { timeout: 500 });
              if (btn) {
                await btn.click();
                submitted = true;
                break;
              }
            } catch {
              // Continue trying
            }
          }
        } catch {
          // Submit failed
        }
      }

      return { filled, notFound, submitted };
    },
  };
}
