#!/bin/bash
# Common variables and functions for dev-browser

# Directories
# DEV_BROWSER_HOME: root directory for user data (screenshots, scripts, tmp)
DEV_BROWSER_HOME="${DEV_BROWSER_HOME:-$HOME/.dev-browser}"
SKILL_TMP_DIR="$DEV_BROWSER_HOME/tmp"
mkdir -p "$SKILL_TMP_DIR"

# Config
MAX_SCREENSHOT_DIM=7500
DEBUG_LOG="$SKILL_TMP_DIR/debug.log"
# Audit log always in canonical home dir (not symlink source dir)
AUDIT_LOG="${HOME}/.dev-browser/audit.log"

# Audit logging — permanent record of every command with input/output
# Rotate at 10K lines (keep 5K)
audit_rotate() {
    if [[ $(wc -l < "$AUDIT_LOG" 2>/dev/null || echo 0) -gt 10000 ]]; then
        tail -5000 "$AUDIT_LOG" > "$AUDIT_LOG.tmp" && mv "$AUDIT_LOG.tmp" "$AUDIT_LOG"
    fi
}

# Multi-server port configuration (each mode gets its own server)
# Format: HTTP_PORT / CDP_PORT
#   dev:     9220 / 9221  (moved off 9222 so it can't clash with a real browser)
#   stealth: 9224 / 9225
#   user:    9226 / (user's Chrome CDP, typically 9222)
# DEV_BROWSER_<MODE>_HTTP_PORT / DEV_BROWSER_<MODE>_CDP_PORT override one pair.
# Integration tests use those overrides to keep every dispatcher probe on
# ephemeral ports and away from the shared dev/stealth servers.
get_mode_ports() {
    local mode="${1:-dev}"
    local default_http default_cdp
    case "$mode" in
        dev)     default_http=9220; default_cdp=9221 ;;
        stealth) default_http=9224; default_cdp=9225 ;;
        user)    default_http=9226; default_cdp=9222 ;;  # HTTP 9226, connects to user's Chrome on 9222
        *)       default_http=9220; default_cdp=9221 ;;  # default to dev
    esac
    local mode_key http_var cdp_var
    mode_key=$(printf '%s' "$mode" | tr '[:lower:]' '[:upper:]' | tr -c 'A-Z0-9' '_')
    http_var="DEV_BROWSER_${mode_key}_HTTP_PORT"
    cdp_var="DEV_BROWSER_${mode_key}_CDP_PORT"
    echo "${!http_var:-$default_http} ${!cdp_var:-$default_cdp}"
}

# The persisted mode is PER SESSION (project prefix), never global.
# the-secrets-project 2026-10-12 (msg#5807): one session's --stealth wrote a single
# shared browser_mode file, so every OTHER session's bare commands followed it — a
# bare --stop hit the stealth server instead of the wedged dev one, and a scan
# landed in the stealth Chrome logged out. A leftover global file is ignored.
mode_file() {
    local p
    p=$(get_project_prefix | tr -c 'A-Za-z0-9._-' '_')
    printf '%s/browser_mode.%s' "$SKILL_TMP_DIR" "${p:-default}"
}

# Get current mode (from env or this session's file)
get_current_mode() {
    local f
    f=$(mode_file)
    if [[ -n "$BROWSER_MODE" ]]; then
        echo "$BROWSER_MODE"
    elif [[ -f "$f" ]]; then
        cat "$f"
    else
        echo "dev"
    fi
}

# Set mode-specific variables (call this after determining mode)
set_mode_vars() {
    local mode="${1:-$(get_current_mode)}"
    local ports=($(get_mode_ports "$mode"))
    SERVER_PORT="${ports[0]}"
    CDP_PORT="${ports[1]}"
    SERVER_PID_FILE="$SKILL_TMP_DIR/server-${mode}.pid"
    SERVER_LOG="$SKILL_TMP_DIR/server-${mode}.log"
    export SERVER_PORT CDP_PORT SERVER_PID_FILE SERVER_LOG
}

# Initialize mode vars only if not already set (dev-browser.sh handles this)
if [[ -z "$SERVER_PORT" ]]; then
    set_mode_vars "dev"
fi
SCREENSHOTS_DIR="${SCREENSHOTS_DIR:-$DEV_BROWSER_HOME/screenshots}"
# Published command surface. Named builtins/ (not scripts/) because for years this
# dir held three unrelated things under one name — published backends, per-client
# scratch, and private tools — and a blanket gitignore over scripts/*.ts silently
# swallowed real backends along with the scratch it was meant to hide.
BUILTIN_SCRIPTS_DIR="$DEV_BROWSER_DIR/builtins"
# Private reusable tools, versioned in their own private repo, never published here.
DEV_BROWSER_PRIVATE="${DEV_BROWSER_PRIVATE:-$HOME/dev-browser-private}"
PRIVATE_SCRIPTS_DIR="$DEV_BROWSER_PRIVATE/scripts"
USER_SCRIPTS_DIR="${USER_SCRIPTS_DIR:-$DEV_BROWSER_HOME/scripts}"

# Translate a legacy .../skills/dev-browser/scripts/foo.ts argument to builtins/.
# A read-only string rewrite: it deliberately does NOT create a scripts/ directory,
# because any writable path named scripts/ re-invites the collision above.
remap_legacy_scripts_path() {
    local p=$1
    case "$p" in
        "$DEV_BROWSER_DIR"/scripts/*)
            local rest=${p#"$DEV_BROWSER_DIR"/scripts/}
            local cand="$DEV_BROWSER_DIR/builtins/$rest"
            if [[ -e "$cand" ]]; then
                # Print the FULL new path: the caller usually wants to paste it into a
                # file read, and only the wrapper does this remapping. A path that keeps
                # working here while failing every direct read is worse than a clean
                # break unless the replacement is spelled out.
                echo "WARNING: deprecated path scripts/$rest -> builtins/$rest" >&2
                echo "         only dev-browser.sh remaps this; to read the file use:" >&2
                echo "         $cand" >&2
                printf '%s\n' "$cand"
                return 0
            fi
            ;;
    esac
    printf '%s\n' "$p"
}
# Scratch scripts (throwaway per-project .ts) live under the global temp root,
# NEVER inside the skill dir or ~/.claude — see get_scratch_dir() below.
CLAUDE_TMP_ROOT="${CLAUDE_TMP_ROOT:-$HOME/claude-tmp}"
VISUAL_DIFF="${VISUAL_DIFF:-$DEV_BROWSER_HOME/visual-diff}"

# TypeScript runner. File scripts go through bun when the installed bun is
# new enough to contain the Playwright CDP fix; everything else stays on tsx.
#
# BUN STATUS
#   oven-sh/bun#9911   Playwright connectOverCDP() broken under Bun.
#                      Opened 2024-04-04, CLOSED 2026-08-07 — fixed.
#   oven-sh/bun#27859  Our fix for the missing 'upgrade' event on 101
#                      responses. Closed 2026-07-31 WITHOUT merge, superseded,
#                      not rejected.
#   oven-sh/bun#31587  What actually fixed it: node:http client rewritten on
#                      net/tls + llhttp. Merged 2026-06-17.
#
# Verified 2026-08-24 against a real dev-browser CDP endpoint, no postinstall
# Playwright patch (that file is gone; do not reintroduce it, do not add `ws`):
#   bun 1.3.5  -> FAILS, hangs at "<ws connecting>" (predates the fix)
#   bun 1.4.0  -> PASSES unaided; fix commit c4a937c is an ancestor of v1.4.0
# Measured on a Playwright-importing script: tsx ~423ms, bun 1.4.0 ~196ms.
#
# Minimum version is 1.4.0, checked by VERSION not by `command -v bun`.
# 1.3.5 is commonly on PATH and would pass a presence check while hanging
# every Playwright script. 1.4.0 is the first tagged release whose ancestry
# includes c4a937c; there is no 1.3.x we can treat as fixed.
#
# Scope (explicit):
#   bun  — file arguments to run_ts(). That includes builtins that fall
#          through run_script() onto a temp .mts (the Playwright path the
#          2.2x number was measured on). Fast-path builtins/*.sh are curl
#          and never reach here.
#   tsx  — stdin/heredoc (inspect.sh, wplogin.sh, --watch-design). bun with
#          no file is a REPL; these callers have always stayed on tsx.
#   tsx  — server.sh / start-server.ts (not run_ts(); different failure
#          mode: SIGKILL in launchPersistentContext).
#   tsx  — scenario-runner.ts (not run_ts(); used to be `bun x tsx`, which
#          never ran under bun — see commit 1d7f2cd).
#   node — npm test and CI. Tests do not go through run_ts(); do not add
#          setup-bun as unused theater.
#
# Always `bun run -- <file>`, never `bun x`. `bun x tsx` only launches the
# tsx binary, which then spawns node.
#
# DEV_BROWSER_FORCE_TSX=1 skips bun (escape hatch if a bun regression lands).
# Fallback to tsx is silent on stderr (0-byte stderr is a hard requirement);
# the reason is in the debug log.

RUN_TS_MIN_BUN=1.4.0

# 0 if $1 >= $2, both dotted versions. Strips a -prerelease suffix so
# 1.4.0-canary compares as 1.4.0. Numeric, not string: 1.10.0 > 1.4.0.
# No `read -a` (zsh-incompatible, and a failed parse compared 0.0.0==0.0.0
# which would treat every bun as new enough — fail closed instead).
_run_ts_semver_ge() {
    local a="${1%%-*}" b="${2%%-*}" rest
    local a1 a2 a3 b1 b2 b3
    a1=${a%%.*}; rest=${a#*.}; [[ "$rest" == "$a" ]] && rest=0.0
    a2=${rest%%.*}; a3=${rest#*.}; [[ "$a3" == "$rest" ]] && a3=0
    a3=${a3%%.*}
    b1=${b%%.*}; rest=${b#*.}; [[ "$rest" == "$b" ]] && rest=0.0
    b2=${rest%%.*}; b3=${rest#*.}; [[ "$b3" == "$rest" ]] && b3=0
    b3=${b3%%.*}
    a1=${a1//[^0-9]/}; a2=${a2//[^0-9]/}; a3=${a3//[^0-9]/}
    b1=${b1//[^0-9]/}; b2=${b2//[^0-9]/}; b3=${b3//[^0-9]/}
    (( 10#${a1:-0} != 10#${b1:-0} )) && { (( 10#${a1:-0} > 10#${b1:-0} )); return; }
    (( 10#${a2:-0} != 10#${b2:-0} )) && { (( 10#${a2:-0} > 10#${b2:-0} )); return; }
    (( 10#${a3:-0} >= 10#${b3:-0} ))
}

# Cached: empty = not yet resolved, "-" = use tsx, otherwise path to bun.
_RUN_TS_BUN=""

_run_ts_find_bun() {
    if [[ -n "$_RUN_TS_BUN" ]]; then
        [[ "$_RUN_TS_BUN" != "-" ]] && { printf '%s' "$_RUN_TS_BUN"; return 0; }
        return 1
    fi
    if [[ "${DEV_BROWSER_FORCE_TSX:-0}" == "1" ]]; then
        log_debug "run_ts: FALLBACK to tsx — reason=forced (DEV_BROWSER_FORCE_TSX=1); bun not probed"
        _RUN_TS_BUN="-"
        return 1
    fi
    local cand ver
    cand=$(command -v bun 2>/dev/null) || {
        log_debug "run_ts: FALLBACK to tsx — reason=bun-not-found; no 'bun' on PATH; expected >= ${RUN_TS_MIN_BUN}"
        _RUN_TS_BUN="-"
        return 1
    }
    ver=$("$cand" --version 2>/dev/null) || {
        log_debug "run_ts: FALLBACK to tsx — reason=version-probe-failed; '${cand} --version' did not run; expected >= ${RUN_TS_MIN_BUN}"
        _RUN_TS_BUN="-"
        return 1
    }
    if _run_ts_semver_ge "$ver" "$RUN_TS_MIN_BUN"; then
        _RUN_TS_BUN="$cand"
        printf '%s' "$cand"
        return 0
    fi
    # Names the reason AND the version actually seen. The fallback is silent on
    # stderr by design (0-byte stderr is a hard requirement), so this line is the
    # only trace. Someone chasing "dev-browser got slower" months from now should
    # find the answer here rather than having to bisect: a too-old bun costs the
    # ~94ms of interpreter startup this migration bought, and nothing announces it.
    log_debug "run_ts: FALLBACK to tsx — reason=bun-too-old; saw ${ver} at ${cand}, need >= ${RUN_TS_MIN_BUN} (oven-sh/bun#31587 fixed the Playwright CDP hang; older bun hangs on connectOverCDP). Fix: brew upgrade bun"
    _RUN_TS_BUN="-"
    return 1
}

run_ts() {
    # stdin/heredoc: always tsx. bun with no file starts a REPL.
    if [[ $# -eq 0 || "$1" == "-" ]]; then
        ./node_modules/.bin/tsx "$@"
        return
    fi
    # Resolve in this shell, not in $() — a subshell would discard the cache
    # and re-run bun --version (and the too-old debug log) on every call.
    if [[ -z "$_RUN_TS_BUN" ]]; then
        _run_ts_find_bun >/dev/null || true
    fi
    if [[ -n "$_RUN_TS_BUN" && "$_RUN_TS_BUN" != "-" ]]; then
        "$_RUN_TS_BUN" run -- "$@"
        return
    fi
    ./node_modules/.bin/tsx "$@"
}

# Debug logging (keeps last 500 lines)
log_debug() {
    local msg="[$(date '+%Y-%m-%d %H:%M:%S')] $*"
    echo "$msg" >> "$DEBUG_LOG"
    if [[ $(wc -l < "$DEBUG_LOG" 2>/dev/null || echo 0) -gt 600 ]]; then
        tail -500 "$DEBUG_LOG" > "$DEBUG_LOG.tmp" && mv "$DEBUG_LOG.tmp" "$DEBUG_LOG"
    fi
}

# Check if server is truly healthy (uses /health endpoint)
check_server_health() {
    local response
    response=$(curl -s --connect-timeout 1 -m 2 "http://localhost:$SERVER_PORT/health" 2>/dev/null)
    [[ "$response" == "ok" ]]
}

# Read-only inspection needs an ALREADY-RUNNING server: after shutdown there is
# no browser page left to inspect, so lazy-starting would only create an empty
# browser and immediately leak it. The caller treats failure as a successful
# no-op (`return 0`) because housekeeping on a stopped server is not an error.
require_running_server() {
    if check_server_health; then
        return 0
    fi
    echo "dev-browser server not running (mode: $(get_current_mode), port $SERVER_PORT) — not starting it for a read-only command" >&2
    return 1
}

# Is the responder on SERVER_PORT one of OUR dev-browser servers (vs a foreign
# process such as the user's real browser)? Our /health returns "ok" (healthy)
# or "browser-dead" (zombie); a foreign CDP/HTTP server returns neither.
is_our_server() {
    local r
    r=$(curl -s --connect-timeout 1 -m 2 "http://localhost:$SERVER_PORT/health" 2>/dev/null)
    [[ "$r" == "ok" || "$r" == "browser-dead" || "$r" == "browser-wedged" ]]
}

# Deep health (explicit --server only): can the browser still open, run and
# close a tab? "ok" | "browser-wedged" | "browser-dead". msg#5807.
check_server_health_deep() {
    local r
    r=$(curl -s --connect-timeout 1 -m 15 "http://localhost:$SERVER_PORT/health?deep=1" 2>/dev/null)
    [[ "$r" == "ok" ]]
}

# Ensure server is healthy, auto-restart once if dead. Exit 1 on failure.
# Requires server.sh to be sourced (start_server/stop_server available).
ensure_server() {
    if check_server_health; then
        return 0
    fi
    # If start_server isn't loaded yet, source it
    if ! type start_server &>/dev/null; then
        source "$DEV_BROWSER_DIR/lib/server.sh"
    fi
    echo "Server not responding, attempting restart..." >&2
    log_debug "ensure_server: health check failed, calling start_server (handles lock+cooldown)"
    # start_server handles zombie detection, stop, lock, and cooldown internally
    if start_server; then
        return 0
    fi
    print_server_error "Auto-restart failed"
    exit 1
}

# Print friendly error with recovery instructions
print_server_error() {
    local reason="$1"
    echo "" >&2
    echo "=== DEV-BROWSER ERROR ===" >&2
    echo "Server not available: $reason" >&2
    echo "" >&2
    echo "Quick fixes:" >&2
    echo "  1. Check status:  dev-browser.sh --status" >&2
    echo "  2. Restart:       dev-browser.sh --stop && dev-browser.sh --server" >&2
    echo "  3. View log:      tail -50 $SERVER_LOG" >&2
    echo "  4. Debug log:     tail -50 $DEBUG_LOG" >&2
    echo "" >&2
    echo "If Chrome crashed, close all Chrome windows and retry." >&2
    echo "=========================" >&2
}

# Get project prefix — uses tmux session name (constant per window),
# falls back to projects.json lookup, then directory basename
get_project_prefix() {
    # Return cached result if available
    if [[ -n "$_cached_project_prefix" ]]; then
        printf '%s' "$_cached_project_prefix"
        return
    fi

    local result=""

    # Priority 1: tmux session name (most reliable — constant per window)
    if [[ -n "$TMUX" ]]; then
        local tmux_session
        # -t $TMUX_PANE: without it tmux may answer with the ACTIVE client's
        # session (somebody else's), same bug class as report-meta session.
        tmux_session=$(tmux display-message -p ${TMUX_PANE:+-t "$TMUX_PANE"} '#S' 2>/dev/null)
        if [[ -n "$tmux_session" ]]; then
            result="$tmux_session"
        fi
    fi

    # Priority 2: projects.json lookup by cwd
    if [[ -z "$result" ]]; then
        local cwd="$PWD"
        if [[ -f "$HOME/.claude/projects.json" ]]; then
            result=$(python3 -c "
import json, os
cwd = '$cwd'
found = None
try:
    with open(os.path.expanduser('~/.claude/projects.json')) as f:
        registry = json.load(f)
    for name, info in registry.items():
        if info.get('path') == cwd:
            found = name
            break
except:
    pass
if found:
    print(found, end='')
" 2>/dev/null)
        fi
    fi

    # Priority 3: directory basename
    if [[ -z "$result" ]]; then
        result=$(basename "$PWD" | tr '[:upper:]' '[:lower:]' | tr ' ' '-' | cut -c1-20 | tr -d '\n')
    fi

    _cached_project_prefix="$result"
    printf '%s' "$result"
}

# Canonical scratch dir for throwaway per-project scripts:
#   ~/claude-tmp/<project-slug>/dev-browser/
# Falls back to ~/claude-tmp/dev-browser-scratch/ when the slug can't be
# resolved. Created on demand. Never write scratch into the skill directory.
get_scratch_dir() {
    local prefix
    prefix=$(get_project_prefix)
    local dir
    if [[ -z "$prefix" || "$prefix" == "." || "$prefix" == "/" ]]; then
        dir="$CLAUDE_TMP_ROOT/dev-browser-scratch"
    else
        dir="$CLAUDE_TMP_ROOT/$prefix/dev-browser"
    fi
    mkdir -p "$dir" 2>/dev/null
    printf '%s' "$dir"
}

# Resolve page name: accepts a page name, prefixed name, or URL.
# Echoes the resolved target_name on success. Prints error and returns 1 on failure.
# Usage: target_name=$(resolve_page_name "$arg" "$pages_json" "$PREFIX") || return 1
resolve_page_name() {
    local arg="$1"
    local pages_json="$2"
    local prefix="${3:-}"

    # Try prefixed name first
    if [[ -n "$prefix" ]]; then
        local full_name="${prefix}-${arg}"
        if echo "$pages_json" | jq -e --arg n "$full_name" '.pages | index($n)' >/dev/null 2>&1; then
            echo "$full_name"
            return 0
        fi
    fi

    # Try raw name
    if echo "$pages_json" | jq -e --arg n "$arg" '.pages | index($n)' >/dev/null 2>&1; then
        echo "$arg"
        return 0
    fi

    # If arg looks like a URL, find page whose current URL matches
    if [[ "$arg" == http://* || "$arg" == https://* ]]; then
        local page found_name=""
        while IFS= read -r page; do
            local encoded_page
            encoded_page=$(printf '%s' "$page" | jq -sRr '@uri')
            local page_url
            page_url=$(curl -s -m 3 "http://localhost:${SERVER_PORT}/pages/${encoded_page}/url" | jq -r '.url // empty' 2>/dev/null)
            local norm_arg="${arg%/}" norm_url="${page_url%/}"
            if [[ "$norm_url" == "$norm_arg" || "$norm_url" == "$norm_arg"* || "$norm_arg" == "$norm_url"* ]]; then
                found_name="$page"
                break
            fi
        done < <(echo "$pages_json" | jq -r '.pages[]' 2>/dev/null)

        if [[ -n "$found_name" ]]; then
            echo "$found_name"
            return 0
        fi
        echo "No open page found matching URL '${arg}'. Available pages:" >&2
        echo "$pages_json" | jq -r '.pages[]' 2>/dev/null | sed 's/^/  - /' >&2
        return 1
    fi

    # Not found
    echo "Page '${arg}' not found. Available pages:" >&2
    echo "$pages_json" | jq -r '.pages[]' 2>/dev/null | sed 's/^/  - /' >&2
    return 1
}

# Get per-project paths for screenshots and temp scripts
get_project_paths() {
    local prefix=$(get_project_prefix)
    PROJECT_SCREENSHOTS_DIR="$SCREENSHOTS_DIR/$prefix"
    PROJECT_TMP_DIR="$SKILL_TMP_DIR/$prefix"
    mkdir -p "$PROJECT_TMP_DIR" "$PROJECT_SCREENSHOTS_DIR"
}

# Resize screenshot if exceeds Claude's limit
resize_screenshot() {
    local img="$1"
    [[ ! -f "$img" ]] && return

    if command -v sips &>/dev/null; then
        local width=$(sips -g pixelWidth "$img" 2>/dev/null | tail -1 | awk '{print $2}')
        local height=$(sips -g pixelHeight "$img" 2>/dev/null | tail -1 | awk '{print $2}')
        if [[ "$width" -gt "$MAX_SCREENSHOT_DIM" ]] 2>/dev/null || [[ "$height" -gt "$MAX_SCREENSHOT_DIM" ]] 2>/dev/null; then
            echo "Resizing screenshot (${width}x${height} -> max ${MAX_SCREENSHOT_DIM}px)..." >&2
            sips --resampleHeightWidthMax "$MAX_SCREENSHOT_DIM" "$img" >/dev/null 2>&1
        fi
    elif command -v convert &>/dev/null; then
        local dims=$(identify -format "%wx%h" "$img" 2>/dev/null)
        local width=${dims%x*}
        local height=${dims#*x}
        if [[ "$width" -gt "$MAX_SCREENSHOT_DIM" ]] 2>/dev/null || [[ "$height" -gt "$MAX_SCREENSHOT_DIM" ]] 2>/dev/null; then
            echo "Resizing screenshot (${width}x${height} -> max ${MAX_SCREENSHOT_DIM}px)..." >&2
            convert "$img" -resize "${MAX_SCREENSHOT_DIM}x${MAX_SCREENSHOT_DIM}>" "$img"
        fi
    fi
}
