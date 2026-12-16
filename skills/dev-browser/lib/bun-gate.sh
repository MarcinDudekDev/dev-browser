#!/bin/bash
# Shared bun capability probe for one-shot TypeScript runners and server.sh.
# No side effects: this file must stay safe for server.sh to source before
# port variables are initialized (sourcing lib/common.sh there once clobbered
# CDP_PORT back to the default).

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

# Probe bun in the current shell. Success returns 0 and leaves the path in
# _RUN_TS_PROBE_CAND. Failure returns 1 with _RUN_TS_PROBE_REASON one of:
# forced, bun-not-found, version-probe-failed, bun-too-old. Version/candidate
# are exposed separately so callers can decide how (or whether) to log them.
_RUN_TS_PROBE_CAND=""
_RUN_TS_PROBE_VER=""
_RUN_TS_PROBE_REASON=""
_run_ts_probe_bun() {
    _RUN_TS_PROBE_CAND=""
    _RUN_TS_PROBE_VER=""
    _RUN_TS_PROBE_REASON=""
    if [[ "${DEV_BROWSER_FORCE_TSX:-0}" == "1" ]]; then
        _RUN_TS_PROBE_REASON="forced"
        return 1
    fi
    local cand ver
    cand=$(command -v bun 2>/dev/null) || {
        _RUN_TS_PROBE_REASON="bun-not-found"
        return 1
    }
    _RUN_TS_PROBE_CAND="$cand"
    ver=$("$cand" --version 2>/dev/null) || {
        _RUN_TS_PROBE_REASON="version-probe-failed"
        return 1
    }
    _RUN_TS_PROBE_VER="$ver"
    if _run_ts_semver_ge "$ver" "$RUN_TS_MIN_BUN"; then
        return 0
    fi
    _RUN_TS_PROBE_REASON="bun-too-old"
    return 1
}
