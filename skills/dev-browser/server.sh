#!/bin/bash

# Get the directory where this script is located
SCRIPT_DIR="$( cd "$( dirname "${BASH_SOURCE[0]}" )" && pwd )"

# Change to the script directory
cd "$SCRIPT_DIR"

# Source ONLY the side-effect-free bun/tsx version gate. server.sh does not use
# run_ts() itself (the server has different failure semantics from one-shot
# scripts), and sourcing all of lib/common.sh here would initialize default
# mode ports before the explicit HTTP_PORT/CDP_PORT environment is read.
source "$SCRIPT_DIR/lib/bun-gate.sh"

# Parse command line arguments
# HEADLESS from the environment is honoured as an OPT-IN (asrowerowy-system
# msg#5532). The default stays headful on purpose: headless WebGL is SwiftShader
# software rendering (3D pages like the-secrets-project's Sirtet need the GPU,
# measured 2026-10-06), and headless is easier for anti-bot to detect in stealth
# mode. Focus theft is handled in the launcher (quiet launch + background tabs),
# not by hiding the browser.
case "${HEADLESS:-false}" in true|1) HEADLESS=true ;; *) HEADLESS=false ;; esac
while [[ "$#" -gt 0 ]]; do
    case $1 in
        --headless) HEADLESS=true ;;
        *) echo "Unknown parameter: $1"; exit 1 ;;
    esac
    shift
done

# Ensure node/homebrew is in PATH when launched via nohup (which strips PATH).
# This must precede dependency installation: bun itself commonly lives in
# /opt/homebrew/bin, so an install triggered by a nohup launch otherwise fails
# before the fallback runtime is even reached.
export PATH="/opt/homebrew/bin:/usr/local/bin:$PATH"

# Only run install if node_modules is missing. bun.lock is the only tracked
# lockfile regardless of script/server runtime.
if [[ ! -d node_modules ]]; then
    echo "Installing dependencies..."
    bun install --frozen-lockfile
fi

echo "Starting dev-browser server..."
export HEADLESS=$HEADLESS
export BROWSER_MODE=${BROWSER_MODE:-dev}
export HTTP_PORT=${HTTP_PORT:-9220}
export CDP_PORT=${CDP_PORT:-9221}
echo "Browser mode: $BROWSER_MODE (HTTP: $HTTP_PORT, CDP: $CDP_PORT)"

# Server runtime: bun 1.4.0+ when present, tsx otherwise. The old bun/CDP
# SIGKILL predates oven-sh/bun#31587; with bun 1.4.2 an isolated server reached
# /health in a 5-run median of 594ms vs 814ms under tsx (2026-12-16). Bun stays
# optional: the shared version gate above rejects missing/old binaries and
# DEV_BROWSER_FORCE_TSX=1 forces the tsx path.
# exec: replace this shell so the PID file points at the real server —
# otherwise `kill <pidfile>` kills only this wrapper and orphans the runtime
# process, which keeps the port bound with a dead browser (zombie state)
SERVER_BUN=""
if _run_ts_probe_bun; then
    SERVER_BUN="$_RUN_TS_PROBE_CAND"
fi
if [[ -n "$SERVER_BUN" ]]; then
    exec "$SERVER_BUN" run -- builtins/start-server.ts
elif [[ -x ./node_modules/.bin/tsx ]]; then
    exec ./node_modules/.bin/tsx builtins/start-server.ts
else
    echo "tsx fallback missing; run bun install --frozen-lockfile" >&2
    exit 1
fi
