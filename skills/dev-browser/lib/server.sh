#!/bin/bash
# Server management functions - multi-server support (one per mode)

# Cleanup ALL orphaned tabs not tracked by the server registry (runs in background)
cleanup_orphaned_tabs() {
    # NEVER in user mode: CDP_PORT there is the user's REAL browser (9222) and the
    # registry is (near) empty, so "close all unregistered tabs" = close ALL the
    # user's tabs. Catastrophic. User mode only ever touches tabs it created.
    if [[ "${BROWSER_MODE:-}" == "user" ]]; then
        log_debug "cleanup_orphaned_tabs: skipped (user mode — never touch the user's tabs)"
        return 0
    fi
    {
    # Wait for any pending page creation to complete
    sleep 2

    # Get CDP tab list and server registry
    cdp_json=$(curl -s --connect-timeout 1 -m 3 "http://localhost:$CDP_PORT/json/list" 2>/dev/null) || exit 0
    registry_json=$(curl -s --connect-timeout 1 -m 3 "http://localhost:$SERVER_PORT/pages" 2>/dev/null) || exit 0

    # Close ALL tabs not in registry (not just about:blank)
    # Re-checks registry before each close to avoid race with page creation
    python3 -c "
import sys, json, urllib.request

try:
    tabs = json.loads('''$cdp_json''')
except:
    sys.exit(0)

server_port = '$SERVER_PORT'
cdp_port = '$CDP_PORT'

def get_registered_targets():
    try:
        data = urllib.request.urlopen(f'http://localhost:{server_port}/pages', timeout=2).read()
        registry = json.loads(data)
        return set(registry.get('targets', {}).values())
    except:
        return None  # server unreachable, abort cleanup

closed = 0
for t in tabs:
    tid = t.get('id', '')
    if not tid:
        continue
    # Re-check registry before EACH close (prevents race with page creation)
    protected = get_registered_targets()
    if protected is None:
        break  # server gone, stop
    if tid in protected:
        continue
    try:
        urllib.request.urlopen(f'http://localhost:{cdp_port}/json/close/{tid}', timeout=1)
        closed += 1
    except:
        pass

if closed > 0:
    print(f'Cleaned up {closed} orphaned tab(s)', file=sys.stderr)
" 2>&1
    } &
}

# --- Restart lock & cooldown (prevents multiple sessions from restart-storming) ---
RESTART_COOLDOWN=45  # seconds between restarts

_restart_lock_dir() {
    echo "$SKILL_TMP_DIR/restart-${BROWSER_MODE:-dev}.lock"
}

_acquire_restart_lock() {
    local lock_dir=$(_restart_lock_dir)
    if mkdir "$lock_dir" 2>/dev/null; then
        echo $$ > "$lock_dir/pid"
        return 0
    fi
    # Stale lock? (owner process dead)
    local lock_pid
    lock_pid=$(cat "$lock_dir/pid" 2>/dev/null)
    if [[ -n "$lock_pid" ]] && ! kill -0 "$lock_pid" 2>/dev/null; then
        log_debug "Breaking stale restart lock (PID $lock_pid dead)"
        rm -rf "$lock_dir"
        if mkdir "$lock_dir" 2>/dev/null; then
            echo $$ > "$lock_dir/pid"
            return 0
        fi
    fi
    # Ancient lock? (>60s old — macOS stat -f %m = mtime epoch)
    if [[ -d "$lock_dir" ]]; then
        local lock_mtime now
        lock_mtime=$(stat -f %m "$lock_dir" 2>/dev/null || echo 0)
        now=$(date +%s)
        if [[ $((now - lock_mtime)) -gt 60 ]]; then
            log_debug "Breaking ancient restart lock ($(( now - lock_mtime ))s old)"
            rm -rf "$lock_dir"
            if mkdir "$lock_dir" 2>/dev/null; then
                echo $$ > "$lock_dir/pid"
                return 0
            fi
        fi
    fi
    return 1  # lock held by another live session
}

_release_restart_lock() {
    rm -rf "$(_restart_lock_dir)"
}

_wait_for_restart() {
    local lock_dir=$(_restart_lock_dir)
    local count=0
    log_debug "Waiting for another session to finish restarting..."
    echo "Another session is restarting dev-browser, waiting..." >&2
    while [[ -d "$lock_dir" ]]; do
        sleep 0.5
        count=$((count + 1))
        if [[ $count -ge 70 ]]; then  # 35s timeout
            log_debug "Timed out waiting for restart lock, breaking"
            rm -rf "$lock_dir"
            break
        fi
    done
}

_is_restart_allowed() {
    local ts_file="$SKILL_TMP_DIR/restart-${BROWSER_MODE:-dev}.timestamp"
    [[ ! -f "$ts_file" ]] && return 0
    local last_restart now elapsed
    last_restart=$(cat "$ts_file" 2>/dev/null || echo 0)
    now=$(date +%s)
    elapsed=$((now - last_restart))
    [[ $elapsed -ge $RESTART_COOLDOWN ]]
}

_record_restart() {
    date +%s > "$SKILL_TMP_DIR/restart-${BROWSER_MODE:-dev}.timestamp"
}

start_server() {
    # Determine mode from the single source of truth: env BROWSER_MODE > persisted
    # browser_mode file > dev. Pin BROWSER_MODE so every restart-lock/cooldown
    # helper below (_restart_lock_dir, _is_restart_allowed, _record_restart) and
    # any nested stop_server resolve the SAME mode — prevents the dev/stealth
    # split where start defaulted to dev/9222 while stop targeted the file's mode.
    BROWSER_MODE="$(get_current_mode)"
    local mode="$BROWSER_MODE"
    set_mode_vars "$mode"

    log_debug "start_server called for mode=$mode (port=$SERVER_PORT)"

    # Fast path: already healthy (no lock needed). An explicit `--server`
    # (DEV_BROWSER_DEEP_HEALTH=1) also proves the browser can still open a tab:
    # a wedged Chrome passes the shallow check forever (msg#5807).
    if check_server_health; then
        if [[ "${DEV_BROWSER_DEEP_HEALTH:-0}" != 1 ]] || check_server_health_deep; then
            log_debug "Server already healthy for mode $mode"
            return 0
        fi
        echo "Server answers but its browser cannot open a tab (wedged) - restarting it..." >&2
        if is_our_server; then
            # Wedged: every session's tabs are stuck already, as with a dead
            # browser, so the shared-session guard must not block the recovery.
            stop_server --force
        fi
    fi

    # Cooldown throttles RESTARTS of a live/wedged server, never a cold start.
    # After an idle shutdown the pidfile is stale and the HTTP port is free; a
    # caller seconds later must cold-start immediately instead of waiting out a
    # 45s restart-storm cooldown for a server that no longer exists.
    local cold_start=1
    if [[ -n "$(_port_listen_pids "$SERVER_PORT")" ]]; then
        cold_start=0
    elif [[ -f "$SERVER_PID_FILE" ]]; then
        local existing_pid
        existing_pid=$(cat "$SERVER_PID_FILE" 2>/dev/null)
        if [[ -n "$existing_pid" ]] && kill -0 "$existing_pid" 2>/dev/null; then
            cold_start=0
        fi
    fi
    if [[ $cold_start -eq 0 ]] && ! _is_restart_allowed; then
        local ts_file="$SKILL_TMP_DIR/restart-${mode}.timestamp"
        local last_restart=$(cat "$ts_file" 2>/dev/null || echo 0)
        local remaining=$(( RESTART_COOLDOWN - ($(date +%s) - last_restart) ))
        log_debug "Restart cooldown active (${remaining}s remaining)"
        echo "Server restart cooldown: ${remaining}s remaining (prevents restart storms)" >&2
        echo "Wait or force: dev-browser.sh --stop && dev-browser.sh --server" >&2
        return 1
    fi

    # Acquire lock (prevents multiple sessions from restarting simultaneously)
    if ! _acquire_restart_lock; then
        _wait_for_restart
        # Another session may have fixed it
        if check_server_health; then
            echo "Server recovered by another session" >&2
            return 0
        fi
        # Try lock once more
        if ! _acquire_restart_lock; then
            echo "Could not acquire restart lock, server still unhealthy" >&2
            return 1
        fi
    fi

    # Re-check health (may have been fixed while acquiring lock)
    if check_server_health; then
        log_debug "Server became healthy while acquiring lock"
        _release_restart_lock
        return 0
    fi

    # Port responds but /health != "ok". Distinguish OUR zombie (Express alive,
    # browser dead → /health == "browser-dead") from a FOREIGN process holding
    # the port (e.g. the user's real browser on 9222 → /health empty/404).
    if curl -s --connect-timeout 2 "http://localhost:$SERVER_PORT" &>/dev/null; then
        if is_our_server; then
            log_debug "Port responds, /health not ok - our zombie, restarting"
            echo "Server in bad state (browser likely crashed), restarting..." >&2
            # --force: browser is dead, every session's pages are gone already —
            # the shared-session guard must not block crash recovery
            stop_server --force
            sleep 1
        else
            # Foreign holder — NEVER kill it (could be the user's real browser).
            log_debug "Port $SERVER_PORT held by FOREIGN process (not our /health) - aborting without kill"
            print_server_error "Port $SERVER_PORT is held by another process (likely your real browser). Use --stealth, or free the port / pick another mode."
            _release_restart_lock
            return 1
        fi
    fi

    # Kill any orphaned Chrome holding the CDP port (handles dead server + live browser)
    if [[ "$mode" != "user" ]]; then
        _kill_cdp_browser "$CDP_PORT" "$mode"
    fi

    echo "Starting dev-browser server (mode: $mode, port: $SERVER_PORT)..." >&2
    log_debug "Starting server from $DEV_BROWSER_DIR"
    cd "$DEV_BROWSER_DIR" || { _release_restart_lock; exit 1; }

    # Pass browser mode and ports to server. DEV_BROWSER_ALLOW_PRIMARY gates user
    # mode (the node server refuses to attach to the real Brave without it).
    nohup env BROWSER_MODE="$mode" HTTP_PORT="$SERVER_PORT" CDP_PORT="$CDP_PORT" DEV_BROWSER_HOME="$DEV_BROWSER_HOME" DEV_BROWSER_ALLOW_PRIMARY="${DEV_BROWSER_ALLOW_PRIMARY:-}" ./server.sh > "$SERVER_LOG" 2>&1 &
    local pid=$!
    echo $pid > "$SERVER_PID_FILE"
    log_debug "Server started with PID $pid"

    local count=0
    while ! check_server_health; do
        sleep 0.3
        count=$((count + 1))
        if [[ $count -ge 100 ]]; then
            log_debug "Server startup timeout after 30s"
            print_server_error "Startup timeout (30s)"
            echo "Last 10 lines of server log:" >&2
            tail -10 "$SERVER_LOG" >&2
            _release_restart_lock
            return 1
        fi
        if ! kill -0 "$pid" 2>/dev/null; then
            log_debug "Server process $pid died during startup"
            print_server_error "Process died during startup"
            echo "Last 10 lines of server log:" >&2
            tail -10 "$SERVER_LOG" >&2
            _release_restart_lock
            return 1
        fi
    done

    log_debug "Server ready after ~$((count * 3 / 10))s"
    echo "Server ready on port $SERVER_PORT" >&2

    # Record restart time for cooldown & release lock
    _record_restart
    # Orphan-tab cleanup is fatal in user mode (would close the user's real tabs) — dev/stealth only.
    [[ "$mode" != "user" ]] && cleanup_orphaned_tabs
    _release_restart_lock
    return 0
}

# Kill a PID and ALL its descendants (server.sh → bun/tsx runtime chain).
# Killing only the top PID orphans the server runtime: it keeps the HTTP port
# bound while its browser is gone — the classic "browser-dead" zombie.
_kill_tree() {
    local pid="$1" p
    [[ -z "$pid" ]] && return
    local kids
    kids=$(pgrep -P "$pid" 2>/dev/null)
    for p in $kids; do
        _kill_tree "$p"
    done
    kill "$pid" 2>/dev/null
    sleep 0.2
    kill -0 "$pid" 2>/dev/null && kill -9 "$pid" 2>/dev/null
}

# PIDs listening on a TCP port, without pattern-scanning the process table.
# macOS: netstat -anv carries the pid in field 11. Linux: ss carries pid=N.
_port_listen_pids() {
    local port="$1"
    [[ -n "$port" ]] || return 0
    if [[ "$OSTYPE" == darwin* ]]; then
        netstat -anv -p tcp 2>/dev/null | awk -v suffix=".$port" '
            $6 == "LISTEN" {
                n = length($4)
                if (substr($4, n - length(suffix) + 1) == suffix && !seen[$11]++) print $11
            }
        '
    elif command -v ss >/dev/null 2>&1; then
        ss -ltnp 2>/dev/null | awk -v suffix=":$port" '
            /LISTEN/ {
                for (i = 1; i <= NF; i++) {
                    if ($i ~ (suffix "$")) {
                        if (match($0, /pid=[0-9]+/)) print substr($0, RSTART + 4, RLENGTH - 4)
                        break
                    }
                }
            }
        ' | awk '!seen[$1]++'
    fi
}

# PIDs of OUR dev-browser servers listening on one exact HTTP port. Unlike a
# pidfile, this also sees an orphaned node server whose wrapper pid is gone.
_dev_browser_server_pids_on_port() {
    local port="$1" pid cmd
    for pid in $(_port_listen_pids "$port"); do
        cmd=$(ps -o command= -p "$pid" 2>/dev/null)
        [[ "$cmd" == *"start-server.ts"* ]] && echo "$pid"
    done
}

# True when this mode either has a live pidfile process or an orphaned server
# still holding its HTTP port. Foreign listeners do not count as our server.
_server_running_for_mode() {
    local mode="$1" pid
    set_mode_vars "$mode"
    if [[ -f "$SERVER_PID_FILE" ]]; then
        pid=$(cat "$SERVER_PID_FILE" 2>/dev/null)
        [[ -n "$pid" ]] && kill -0 "$pid" 2>/dev/null && return 0
    fi
    [[ -n "$(_dev_browser_server_pids_on_port "$SERVER_PORT")" ]]
}

# Kill the dev-browser server listening on one exact HTTP port. The port is the
# identity: a foreign listener is never killed just because its command line
# happens to contain a dev-browser-looking string.
_kill_server_on_port() {
    local port="$1" pid cmd
    for pid in $(_port_listen_pids "$port"); do
        cmd=$(ps -o command= -p "$pid" 2>/dev/null)
        if [[ "$cmd" == *"start-server.ts"* ]]; then
            echo "  Reaping server PID $pid on port $port..." >&2
            _kill_tree "$pid"
        else
            log_debug "_kill_server_on_port: pid $pid on port $port is foreign (${cmd:-unreadable}) — leaving it alone"
        fi
    done
}

# List registry pages on $SERVER_PORT that do NOT belong to this session's
# project prefix. Empty output = safe to stop. Empty also when the server is
# unreachable (it's dead — nothing to protect).
_other_sessions_pages() {
    local me
    me=$(get_project_prefix)
    curl -s -m 3 "http://localhost:$SERVER_PORT/pages" 2>/dev/null | python3 -c "
import sys, json
try:
    pages = json.load(sys.stdin).get('pages', [])
except Exception:
    sys.exit(0)
me = '$me'
for p in pages:
    if not p.startswith(me + '-') and p != me:
        print(p)
"
}

stop_server() {
    # Stop server for current mode (or all if --all passed). Resolve via the same
    # single source of truth as start_server and pin BROWSER_MODE so the lock/
    # timestamp helpers below act on this exact mode (no cross-mode kills).
    local mode="$(get_current_mode)"
    BROWSER_MODE="$mode"

    # Parse args: --all (every mode), --force (skip shared-session guard)
    local _all=0 _force=0 a
    for a in "$@"; do
        case "$a" in
            --all) _all=1 ;;
            --force) _force=1 ;;
        esac
    done

    # Remember whether anything was running BEFORE reaping orphans. Housekeeping
    # must be honest on an already-stopped server: reporting "Server stopped"
    # makes a no-op look like it intentionally terminated something.
    local _any_running=0 m
    if [[ $_all -eq 1 ]]; then
        for m in dev stealth user; do
            _server_running_for_mode "$m" && { _any_running=1; break; }
        done
    else
        _server_running_for_mode "$mode" && _any_running=1
    fi
    set_mode_vars "$mode"

    # SHARED-SESSION GUARD: the server (and its browser tabs) is shared by ALL
    # Claude sessions. If another project still has registered pages, killing
    # the server destroys their work. Refuse unless --force.
    if [[ $_force -eq 0 ]]; then
        local _others=""
        if [[ $_all -eq 1 ]]; then
            for m in dev stealth user; do
                set_mode_vars "$m"
                _others+=$(_other_sessions_pages)
            done
            set_mode_vars "$mode"
        else
            set_mode_vars "$mode"
            _others=$(_other_sessions_pages)
        fi
        if [[ -n "$_others" ]]; then
            echo "REFUSED: other sessions still have open pages on this shared server:" >&2
            echo "$_others" | sed 's/^/  - /' >&2
            echo "" >&2
            echo "Close only YOUR tabs instead:  dev-browser.sh --cleanup --mine" >&2
            echo "Kill everything anyway:        dev-browser.sh --stop --force" >&2
            return 1
        fi
    fi

    # Clear restart cooldown so --stop && --server works as force-restart
    rm -f "$SKILL_TMP_DIR/restart-${mode}.timestamp"
    _release_restart_lock 2>/dev/null

    if [[ $_all -eq 1 ]]; then
        echo "Stopping all dev-browser servers..." >&2
        for m in dev stealth user; do
            set_mode_vars "$m"
            if [[ -f "$SERVER_PID_FILE" ]]; then
                local pid=$(cat "$SERVER_PID_FILE")
                if kill -0 "$pid" 2>/dev/null; then
                    echo "  Stopping $m server (PID $pid)..." >&2
                    _kill_tree "$pid"
                fi
                rm -f "$SERVER_PID_FILE"
            fi
            # Reap an orphaned server by the exact HTTP port it still holds,
            # then kill orphaned Chromium on this mode's CDP port (not user mode).
            _kill_server_on_port "$SERVER_PORT"
            if [[ "$m" != "user" ]]; then
                _kill_cdp_browser "$CDP_PORT" "$m"
            fi
        done
        log_debug "All servers stopped"
        if [[ $_any_running -eq 1 ]]; then
            echo "All servers stopped" >&2
        else
            echo "dev-browser servers: not running" >&2
        fi
    else
        set_mode_vars "$mode"
        log_debug "stop_server called for mode=$mode"
        if [[ -f "$SERVER_PID_FILE" ]]; then
            local pid=$(cat "$SERVER_PID_FILE")
            if kill -0 "$pid" 2>/dev/null; then
                echo "Stopping $mode server (PID $pid)..." >&2
                log_debug "Killing PID $pid (and descendants)"
                _kill_tree "$pid"
            fi
            rm -f "$SERVER_PID_FILE"
        fi
        # Reap orphaned node servers still holding THIS mode's HTTP port. The
        # port is the identity — no process-table pattern kill.
        _kill_server_on_port "$SERVER_PORT"
        # Kill orphaned Chromium on this mode's CDP port (not for user mode)
        if [[ "$mode" != "user" ]]; then
            _kill_cdp_browser "$CDP_PORT" "$mode"
        fi
        log_debug "Server stopped"
        if [[ $_any_running -eq 1 ]]; then
            echo "Server stopped" >&2
        else
            echo "dev-browser server not running (mode: $mode)" >&2
        fi
    fi
}

# Kill Chromium processes launched with a specific CDP port (cleanup orphans after server stop)
# Finds Chrome by its --remote-debugging-port arg — no lsof (hangs on macOS) or fuser (missing on macOS)
# Also removes SingletonLock to prevent "profile already in use" errors on next launch
#
# Only OUR browser processes are killed (issue #4, 2026-09-29): the pgrep
# pattern matches browser + helpers alike (measured live: 3 pids per Chrome —
# helpers inherit both --remote-debugging-port and --user-data-dir), and the
# old `| head -1` kept whichever pid sorted first, which could be a renderer —
# killing a helper leaves the real browser orphaned on the port. Worse, a
# FOREIGN-profile Chrome on the same port was SIGKILLed outright. So: match
# every pid, keep only argv carrying THIS mode's --user-data-dir as a whole
# argument with no --type= (helpers alone carry --type=), kill all of those,
# and never touch anything else.
_kill_cdp_browser() {
    local port="$1"
    [[ -z "$port" ]] && return
    # Mode selects which profile dir is "ours". Callers pass it explicitly:
    # stop_server --all iterates modes via set_mode_vars but BROWSER_MODE stays
    # pinned to the outer mode, so the env alone cannot be trusted here.
    local mode="${2:-${BROWSER_MODE:-dev}}"
    local dir_arg="--user-data-dir=$DEV_BROWSER_HOME/profiles/$mode/browser-data"
    local pid cmd
    local -a ours=()
    # Anchor the pattern: an unanchored "remote-debugging-port=9221" also
    # substring-matches 92215 (review 2026-09-29). pgrep -f uses ERE.
    for pid in $(pgrep -f "remote-debugging-port=${port}( |$)" 2>/dev/null); do
        cmd=$(ps -o command= -p "$pid" 2>/dev/null)
        # Whole-argument match: pad both sides with spaces so the arg must be
        # bounded by whitespace — browser-data must not match a longer
        # browser-data-backup (same rule as argvContainsArg on the node side).
        if [[ " $cmd " == *" $dir_arg "* && " $cmd " != *" --type="* ]]; then
            ours+=("$pid")
        else
            log_debug "_kill_cdp_browser: pid $pid on port $port is not ours (no '$dir_arg', or has --type=) — leaving it alone"
        fi
    done
    if [[ ${#ours[@]} -gt 0 ]]; then
        log_debug "Killing orphaned browser on CDP port $port (PIDs ${ours[*]})"
        echo "  Killing orphaned browser (PIDs ${ours[*]} on port $port)..." >&2
        kill "${ours[@]}" 2>/dev/null
        sleep 0.5
        for pid in "${ours[@]}"; do
            kill -0 "$pid" 2>/dev/null && kill -9 "$pid" 2>/dev/null
        done
    fi

    # Clean up SingletonLock files left behind by force-killed Chromium — but
    # ONLY when the pid the lock names is actually dead. The old code rm -f'd
    # every profile's lock unconditionally, which measured live (2026-09-29):
    # a still-running stealth Chrome lost its SingletonLock to a dev-mode
    # _kill_cdp_browser, and the next launch saw "no lock" and spawned a
    # duplicate on the in-use profile. A live pid in the target means the
    # owner may still be there — leave its lock alone.
    for mode_dir in "$DEV_BROWSER_HOME"/profiles/*/browser-data; do
        local lock="$mode_dir/SingletonLock"
        # -e misses a DANGLING symlink, and Chrome's lock target ("host-pid")
        # is never a real file — test the link itself with -L too.
        [[ -e "$lock" || -L "$lock" ]] || continue
        local target lock_pid
        target=$(readlink "$lock" 2>/dev/null)
        [[ -z "$target" ]] && target=$(cat "$lock" 2>/dev/null)
        # Lock format is "<hostname>-<pid>"; hostnames carry dashes, so the
        # pid is after the LAST dash.
        lock_pid="${target##*-}"
        if [[ "$lock_pid" =~ ^[0-9]+$ ]] && kill -0 "$lock_pid" 2>/dev/null; then
            log_debug "Leaving SingletonLock in $mode_dir — owner pid $lock_pid still alive"
        else
            rm -f "$lock" && log_debug "Removed stale SingletonLock in $mode_dir (owner pid ${lock_pid:-?} dead or unparseable)"
        fi
    done
}

server_status() {
    echo "=== DEV-BROWSER STATUS (Multi-Server) ==="
    echo ""

    # Show status of all modes
    for mode in dev stealth user; do
        set_mode_vars "$mode"
        local status="NOT RUNNING"
        local pages=""

        if check_server_health; then
            local pid=$(cat "$SERVER_PID_FILE" 2>/dev/null)
            status="RUNNING (PID ${pid:-?}, port $SERVER_PORT)"
            pages=$(curl -s -m 2 "http://localhost:$SERVER_PORT/pages" 2>/dev/null | python3 -c "import sys,json; d=json.load(sys.stdin); pages=d.get('pages',[]); print(f'{len(pages)} pages')" 2>/dev/null)
        elif [[ -f "$SERVER_PID_FILE" ]]; then
            local pid=$(cat "$SERVER_PID_FILE")
            if kill -0 "$pid" 2>/dev/null; then
                status="UNHEALTHY (PID $pid)"
            fi
        fi

        printf "  %-8s %s" "$mode:" "$status"
        [[ -n "$pages" ]] && printf " - %s" "$pages"
        echo ""
    done

    echo ""
    echo "Tip: Use --stealth or --user flag to select mode"
    echo "     Use --stop to stop current mode, --stop --all to stop all"
}
