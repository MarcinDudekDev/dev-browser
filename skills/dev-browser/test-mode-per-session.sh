#!/usr/bin/env bash
# The persisted browser mode is PER SESSION, never global.
#
# the-secrets-project, 2026-10-12 (msg#5807): one session ran --stealth, which
# wrote $SKILL_TMP_DIR/browser_mode = stealth for EVERY session. A bare
# `--stop` from another session then stopped the stealth server instead of the
# wedged dev one, and a scan landed in the stealth Chrome, logged out.
#
# Run: bash ~/dev-browser/skills/dev-browser/test-mode-per-session.sh
set -u
DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
fail=0
check() { if [ "$2" = "$3" ]; then echo "  [ok] $1"; else echo "  [FAIL] $1 — got '$2', want '$3'"; fail=1; fi; }

tmp=$(mktemp -d "${TMPDIR:-/tmp}/dbmode.XXXX")
trap 'rm -rf "$tmp"' EXIT

# Each "session" is a fresh shell with its own prefix and the SAME tmp dir.
mode_in() {  # mode_in <prefix> [write-mode]
    env -u TMUX -u TMUX_PANE -u BROWSER_MODE DEV_BROWSER_HOME="$tmp/home" bash -c '
        source "'"$DIR"'/lib/common.sh"
        SKILL_TMP_DIR="'"$tmp"'"
        _cached_project_prefix="$1"
        if [ -n "${2:-}" ]; then echo "$2" > "$(mode_file)"; fi
        get_current_mode' _ "$1" "${2:-}"
}

echo "browser mode is per session"
check "session A sets stealth, A reads stealth" "$(mode_in sessA stealth)" "stealth"
check "session B never set a mode: dev, not A's stealth" "$(mode_in sessB)" "dev"
check "session A still reads its own stealth" "$(mode_in sessA)" "stealth"
echo stealth > "$tmp/browser_mode"
check "a leftover GLOBAL browser_mode file is ignored" "$(mode_in sessC)" "dev"
check "BROWSER_MODE in env still wins" \
    "$(env BROWSER_MODE=user DEV_BROWSER_HOME="$tmp/home" bash -c 'source "'"$DIR"'/lib/common.sh"; SKILL_TMP_DIR="'"$tmp"'"; _cached_project_prefix=sessA; get_current_mode')" "user"
check "a prefix with odd characters cannot escape the tmp dir" \
    "$(env -u BROWSER_MODE DEV_BROWSER_HOME="$tmp/home" bash -c 'source "'"$DIR"'/lib/common.sh"; SKILL_TMP_DIR="'"$tmp"'"; _cached_project_prefix="../../x y"; basename "$(dirname "$(mode_file)")"')" "$(basename "$tmp")"

[ "$fail" -eq 0 ] && echo "all mode-per-session assertions pass"
exit "$fail"
