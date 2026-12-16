// Guards run_ts()'s bun-vs-tsx gate in lib/common.sh.
//
// File scripts run under bun since the Playwright CDP bug was fixed upstream
// (oven-sh/bun#31587, merged 2026-06-17, first released in 1.4.0). But bun 1.3.5
// is still widely on PATH and HANGS on connectOverCDP, so the gate must check the
// VERSION, not merely that a bun binary exists. `command -v bun` is not enough.
//
// These tests fail if the gate is ever weakened back to a presence check, or if
// the tsx fallback is dropped so a missing/old bun crashes instead of degrading.

import { test, describe } from "node:test";
import assert from "node:assert";
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync, chmodSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const SKILL_DIR = join(dirname(fileURLToPath(import.meta.url)), "..");
const COMMON = join(SKILL_DIR, "lib", "common.sh");
// Minimal PATH with the core utilities common.sh needs (mkdir, wc, date) but
// deliberately WITHOUT /opt/homebrew/bin, so the real bun is not visible and
// each test controls whether a bun exists.
const BASE_PATH = "/usr/bin:/bin:/usr/sbin:/sbin";

/** Run a snippet with lib/common.sh sourced, under a controlled PATH. */
function sh(snippet: string, opts: { path?: string; env?: Record<string, string> } = {}): string {
  return execFileSync(
    "bash",
    [
      "-c",
      `set -e; DEV_BROWSER_DIR="${SKILL_DIR}"; source "${COMMON}" >/dev/null 2>&1; ${snippet}`,
    ],
    {
      encoding: "utf8",
      env: {
        ...process.env,
        ...(opts.path !== undefined ? { PATH: opts.path } : {}),
        ...(opts.env ?? {}),
      },
    }
  ).trim();
}

/** A directory containing a fake `bun` that reports `version` and logs if run. */
function fakeBun(version: string) {
  const dir = mkdtempSync(join(tmpdir(), "fakebun-"));
  const marker = join(dir, "INVOKED");
  const bin = join(dir, "bun");
  writeFileSync(
    bin,
    `#!/bin/bash\nif [[ "$1" == "--version" ]]; then echo "${version}"; exit 0; fi\necho "$@" >> "${marker}"\nexit 0\n`
  );
  chmodSync(bin, 0o755);
  return { dir, bin, marker };
}

describe("run_ts bun version gate", () => {
  describe("semver comparison", () => {
    const ge = (a: string, b: string) =>
      sh(`_run_ts_semver_ge "${a}" "${b}" && echo yes || echo no`);

    test("equal version is accepted", () => assert.strictEqual(ge("1.4.0", "1.4.0"), "yes"));
    test("1.3.5 is rejected — it hangs on connectOverCDP", () =>
      assert.strictEqual(ge("1.3.5", "1.4.0"), "no"));
    test("newer patch accepted", () => assert.strictEqual(ge("1.4.1", "1.4.0"), "yes"));

    test("compares numerically, not as strings", () => {
      // String comparison would put "1.10.0" below "1.4.0" and needlessly
      // fall back to tsx on a perfectly good bun.
      assert.strictEqual(ge("1.10.0", "1.4.0"), "yes");
      assert.strictEqual(ge("2.0.0", "1.4.0"), "yes");
    });

    test("a -prerelease suffix does not sink an otherwise-new-enough version", () =>
      assert.strictEqual(ge("1.4.0-canary", "1.4.0"), "yes"));

    test("unparseable version fails CLOSED, not open", () => {
      // The dangerous direction: treating garbage as new enough would send every
      // Playwright script to a bun that may hang.
      assert.strictEqual(ge("", "1.4.0"), "no");
      assert.strictEqual(ge("banana", "1.4.0"), "no");
    });
  });

  describe("binary selection", () => {
    test("a too-old bun on PATH is REJECTED (not merely present)", () => {
      const f = fakeBun("1.3.5");
      try {
        // Must resolve to tsx despite `command -v bun` succeeding.
        assert.strictEqual(
          sh(`_run_ts_find_bun && echo USING_BUN || echo USING_TSX`, {
            path: `${f.dir}:${BASE_PATH}`,
          }),
          "USING_TSX"
        );
      } finally {
        rmSync(f.dir, { recursive: true, force: true });
      }
    });

    test("a new-enough bun on PATH is selected", () => {
      const f = fakeBun("1.4.0");
      try {
        assert.strictEqual(
          sh(`_run_ts_find_bun >/dev/null && echo USING_BUN || echo USING_TSX`, {
            path: `${f.dir}:${BASE_PATH}`,
          }),
          "USING_BUN"
        );
      } finally {
        rmSync(f.dir, { recursive: true, force: true });
      }
    });

    test("no bun at all falls back instead of crashing", () => {
      const empty = mkdtempSync(join(tmpdir(), "nobun-"));
      try {
        assert.strictEqual(
          sh(`_run_ts_find_bun && echo USING_BUN || echo USING_TSX`, {
            path: `${empty}:${BASE_PATH}`,
          }),
          "USING_TSX"
        );
      } finally {
        rmSync(empty, { recursive: true, force: true });
      }
    });

    test("DEV_BROWSER_FORCE_TSX=1 is an escape hatch even with a good bun", () => {
      const f = fakeBun("1.4.0");
      try {
        assert.strictEqual(
          sh(`_run_ts_find_bun && echo USING_BUN || echo USING_TSX`, {
            path: `${f.dir}:${BASE_PATH}`,
            env: { DEV_BROWSER_FORCE_TSX: "1" },
          }),
          "USING_TSX"
        );
      } finally {
        rmSync(f.dir, { recursive: true, force: true });
      }
    });
  });

  describe("debug log names the reason", () => {
    // The fallback is deliberately silent on stderr — 0-byte stderr is a hard
    // requirement for this tool. That makes the debug log the ONLY trace, so a
    // vague line there turns "dev-browser got slower" into a bisect months later.
    function fallbackLogLine(opts: { path: string; env?: Record<string, string> }): string {
      const home = mkdtempSync(join(tmpdir(), "dbhome-"));
      try {
        execFileSync(
          "bash",
          [
            "-c",
            `DEV_BROWSER_DIR="${SKILL_DIR}"; source "${COMMON}" >/dev/null 2>&1; _run_ts_find_bun >/dev/null 2>&1 || true`,
          ],
          { env: { ...process.env, PATH: opts.path, DEV_BROWSER_HOME: home, ...(opts.env ?? {}) } }
        );
        return execFileSync(
          "bash",
          ["-c", `grep -o 'run_ts: FALLBACK.*' "${home}/tmp/debug.log" 2>/dev/null | head -1`],
          {
            encoding: "utf8",
          }
        ).trim();
      } finally {
        rmSync(home, { recursive: true, force: true });
      }
    }

    test("too-old bun logs the reason AND the version it saw", () => {
      const f = fakeBun("1.3.5");
      try {
        const line = fallbackLogLine({ path: `${f.dir}:${BASE_PATH}` });
        assert.match(line, /reason=bun-too-old/);
        assert.match(
          line,
          /1\.3\.5/,
          "the version actually seen must be in the log, not just 'too old'"
        );
        assert.match(line, /1\.4\.0/, "the required minimum must be in the log");
      } finally {
        rmSync(f.dir, { recursive: true, force: true });
      }
    });

    test("missing bun logs a distinct reason", () => {
      const empty = mkdtempSync(join(tmpdir(), "nobun-"));
      try {
        assert.match(fallbackLogLine({ path: `${empty}:${BASE_PATH}` }), /reason=bun-not-found/);
      } finally {
        rmSync(empty, { recursive: true, force: true });
      }
    });

    test("forced tsx logs a distinct reason", () => {
      const f = fakeBun("1.4.0");
      try {
        assert.match(
          fallbackLogLine({ path: `${f.dir}:${BASE_PATH}`, env: { DEV_BROWSER_FORCE_TSX: "1" } }),
          /reason=forced/
        );
      } finally {
        rmSync(f.dir, { recursive: true, force: true });
      }
    });
  });

  test("an old bun is never EXECUTED, not just deselected", () => {
    // The strongest form of the guard: prove run_ts did not hand the script to
    // a bun that would hang. The fake records every non---version invocation.
    const f = fakeBun("1.3.5");
    const script = join(f.dir, "probe.ts");
    writeFileSync(script, 'console.log("ok");\n');
    try {
      sh(
        `cd "${SKILL_DIR}"; run_ts "${script}" >/dev/null 2>&1 || true; [[ -f "${f.marker}" ]] && echo BUN_RAN || echo BUN_NOT_RUN`,
        {
          path: `${f.dir}:${process.env.PATH}`,
        }
      );
      const verdict = sh(`[[ -f "${f.marker}" ]] && echo BUN_RAN || echo BUN_NOT_RUN`);
      assert.strictEqual(
        verdict,
        "BUN_NOT_RUN",
        "run_ts executed a bun older than the CDP fix — the version gate is gone"
      );
    } finally {
      rmSync(f.dir, { recursive: true, force: true });
    }
  });
});

describe("scenario runner runtime", () => {
  test("cmd_scenario delegates scenario-runner.ts to run_ts", () => {
    const dir = mkdtempSync(join(tmpdir(), "scenario-runtime-"));
    const scenario = join(dir, "probe.yaml");
    writeFileSync(scenario, "name: probe\nsteps: []\n");
    try {
      const out = sh(
        `cd "${SKILL_DIR}"; source "${SKILL_DIR}/lib/scripts.sh"; ` +
          `start_server(){ return 0; }; ` +
          `run_ts(){ printf 'RUN_TS'; printf ' <%s>' "$@"; printf '\\n'; }; ` +
          `cmd_scenario "${scenario}"`
      );
      assert.match(out, /RUN_TS <src\/scenario-runner\.ts>/);
      assert.ok(out.includes(`<${scenario}>`), `scenario path missing from run_ts argv: ${out}`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("server bun gate", () => {
  test("server.sh uses the side-effect-free gate, not all of common.sh", () => {
    // common.sh initializes default mode ports as a side effect. Sourcing it
    // from server.sh once rewrote an explicit ephemeral CDP_PORT back to 9221.
    const serverSh = readFileSync(join(SKILL_DIR, "server.sh"), "utf8");
    assert.match(serverSh, /source "\$SCRIPT_DIR\/lib\/bun-gate\.sh"/);
    assert.doesNotMatch(serverSh, /source "\$SCRIPT_DIR\/lib\/common\.sh"/);
    assert.match(serverSh, /_run_ts_probe_bun/);
    assert.match(serverSh, /exec "\$SERVER_BUN" run -- builtins\/start-server\.ts/);
    assert.match(serverSh, /node_modules\/\.bin\/tsx builtins\/start-server\.ts/);
  });

  test("probing bun does not overwrite explicit server ports", () => {
    const out = execFileSync(
      "bash",
      [
        "-c",
        `HTTP_PORT=51111; CDP_PORT=52222; source "${join(SKILL_DIR, "lib", "bun-gate.sh")}"; _run_ts_probe_bun >/dev/null 2>&1 || true; printf '%s %s' "$HTTP_PORT" "$CDP_PORT"`,
      ],
      { encoding: "utf8" }
    ).trim();
    assert.strictEqual(out, "51111 52222");
  });

  test("dependency installation uses Bun even when npm is present", () => {
    const serverSh = readFileSync(join(SKILL_DIR, "server.sh"), "utf8");
    assert.match(serverSh, /bun install --frozen-lockfile/);
    assert.doesNotMatch(serverSh, /npm\s+install/);
  });
});
