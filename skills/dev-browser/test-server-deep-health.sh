#!/usr/bin/env bash
# An explicit `--server` restarts a server whose browser is WEDGED.
#
# the-secrets-project, 2026-10-12 (msg#5807): a 13-day-old dev Chrome had every
# tab stuck on loading and new targets hanging, but /health (a cached page list)
# said "ok", so `dev-browser.sh --server` returned at the healthy fast path and
# left it running. Measured on a scratch server with the browser SIGSTOPped:
# /health = ok, /health?deep=1 = browser-wedged after 10 s.
#
# Here start_server runs with every external effect stubbed; the restart path is
# cut off right after the decision by a refusing cooldown.
# Run: bash ~/dev-browser/skills/dev-browser/test-server-deep-health.sh
set -u
DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
fail=0
check() { case "$2" in *"$3"*) echo "  [ok] $1" ;; *) echo "  [FAIL] $1 — wanted '$3' in: $2"; fail=1 ;; esac; }
check_not() { case "$2" in *"$3"*) echo "  [FAIL] $1 — '$3' present in: $2"; fail=1 ;; *) echo "  [ok] $1" ;; esac; }

drive() {  # drive <deep:0|1> <deep_result:ok|fail>
    env -u BROWSER_MODE DEV_BROWSER_HOME="$(mktemp -d)" bash -c '
        DEEP_RESULT="$1"
        source "'"$DIR"'/lib/common.sh"; source "'"$DIR"'/lib/server.sh"
        check_server_health() { return 0; }
        check_server_health_deep() { echo "DEEP_CALLED"; [ "$DEEP_RESULT" = ok ]; }
        is_our_server() { return 0; }
        stop_server() { echo "STOPPED $*"; }
        _is_restart_allowed() { return 1; }
        log_debug() { :; }
        DEV_BROWSER_DEEP_HEALTH="$0" start_server 2>&1; echo "RC=$?"
    ' "$1" "$2"
}
echo "start_server deep health"
out=$(drive 1 fail)
check "explicit --server + wedged browser: deep probe asked" "$out" "DEEP_CALLED"
check "...and the wedged server is stopped (--force)" "$out" "STOPPED --force"
check "...and says why" "$out" "wedged"
out=$(drive 1 ok)
check "explicit --server + healthy browser: probe asked" "$out" "DEEP_CALLED"
check_not "...and nothing is stopped" "$out" "STOPPED"
check "...and returns 0" "$out" "RC=0"
out=$(drive 0 fail)
check_not "ordinary commands (no --server) never pay for the deep probe" "$out" "DEEP_CALLED"
check "...and return at the fast path" "$out" "RC=0"
grep -q 'DEV_BROWSER_DEEP_HEALTH=1 start_server' "$DIR/dev-browser.sh" \
    && echo "  [ok] dev-browser.sh --server sets DEV_BROWSER_DEEP_HEALTH=1" \
    || { echo "  [FAIL] dev-browser.sh --server does not ask for the deep probe"; fail=1; }

[ "$fail" -eq 0 ] && echo "all deep-health assertions pass"
exit "$fail"
