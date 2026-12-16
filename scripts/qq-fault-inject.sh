#!/usr/bin/env bash
# Fault injection for the resident deployment, timed.
#
#   scripts/qq-fault-inject.sh stop-cont      # SIGSTOP the client 60 s, SIGCONT
#   scripts/qq-fault-inject.sh kill-bot       # kill -9 the OneBot process
#   scripts/qq-fault-inject.sh kill-xvfb      # kill -9 the X server (client dies)
#   scripts/qq-fault-inject.sh kill-qq        # kill -9 the QQ main process
#
# Each run prints one line of JSON: what was done, when, how long recovery took,
# and the evidence used (healthz state, cursor, reconnect count). Nothing here is
# destructive beyond the process the fault names: the deploy units restart what
# dies, and the profile is untouched.
#
# Recovery is defined per fault, not as "process exists":
#   stop-cont  the bridge answers an RPC again (the runtime was frozen, not dead)
#   kill-bot   /healthz is ok and login is online
#   kill-xvfb  the session is alive again (pid + X socket) and login is online
#   kill-qq    same as kill-xvfb
set -Eeuo pipefail

SCRIPT_DIR=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)
readonly SCRIPT_DIR

root=${OICQ_LAB_ROOT_DIR:-$HOME/.local/share/oicq-lab}
port=6700
unit=oicq-onebot
lab_unit=oicq-qq-lab
stop_seconds=60
budget=60

die() {
    printf 'Error: %s\n' "$*" >&2
    exit 2
}

usage() {
    cat >&2 <<'EOF'
Usage: qq-fault-inject.sh <fault> [options]

  faults: stop-cont | kill-bot | kill-xvfb | kill-qq | status

  --root DIR        lab root (default $HOME/.local/share/oicq-lab)
  --port N          OneBot HTTP port for /healthz (default 6700)
  --unit NAME       bot unit (default oicq-onebot)
  --lab-unit NAME   client unit (default oicq-qq-lab)
  --seconds N       freeze duration for stop-cont (default 60)
  --budget N        seconds to wait for recovery (default 60)
EOF
}

now_ms() {
    date +%s%3N
}

require_command() {
    command -v "$1" >/dev/null 2>&1 || die "required command not found: $1"
}

health() {
    curl -sS -m 3 "http://127.0.0.1:$port/healthz" 2>/dev/null || true
}

health_ok_online() {
    local body
    body=$(health)
    [[ -n "$body" ]] || return 1
    [[ $(printf '%s' "$body" | jq -r '.ok') == true ]] || return 1
    [[ $(printf '%s' "$body" | jq -r '.login') == online ]]
}

session_alive() {
    local pid display state
    [[ -s "$root/run/session.pid" && -s "$root/run/display" ]] || return 1
    pid=$(<"$root/run/session.pid")
    display=$(<"$root/run/display")
    [[ "$pid" =~ ^[0-9]+$ ]] || return 1
    kill -0 "$pid" 2>/dev/null || return 1
    # `kill -0` still succeeds on a zombie: after kill -9 the pid file points at
    # a process systemd has not reaped yet, which looks like instant recovery.
    state=$(sed -e 's/.*) //' -e 's/ .*//' "/proc/$pid/stat" 2>/dev/null || true)
    [[ -n "$state" && "$state" != Z ]] || return 1
    [[ "$display" =~ ^:[0-9]+$ ]] || return 1
    [[ -S "/tmp/.X11-unix/X${display#:}" ]]
}

bridge_answers() {
    "$SCRIPT_DIR/oicq-bridge-rpc.py" --socket "$root/home/.oicq/bot.sock" \
        --token-file "$root/home/.oicq/bot.token" --timeout 2 --hello state >/dev/null 2>&1
}

cursor_now() {
    "$SCRIPT_DIR/oicq-bridge-rpc.py" --socket "$root/home/.oicq/bot.sock" \
        --token-file "$root/home/.oicq/bot.token" --timeout 2 --hello state 2>/dev/null \
        | jq -r '.hello.cursor // 0' 2>/dev/null || printf '0'
}

reconnects_since() {
    journalctl --user -u "$unit" --since "@$1" --no-pager 2>/dev/null | grep -c 'bridge connected' || true
}

qq_pid() {
    local pid
    for pid in $(pgrep -f -- "$root/client/qq --no-sandbox" 2>/dev/null); do
        tr '\0' ' ' <"/proc/$pid/cmdline" 2>/dev/null | grep -q -- '--type=' && continue
        printf '%s' "$pid"
        return
    done
}

bot_pid() {
    pgrep -f -- "$root/bot/src/index.js" 2>/dev/null | head -1
}

wait_until() {
    # wait_until <seconds> <command...> — returns 0 once the command succeeds
    local seconds=$1
    shift
    local deadline=$(( $(now_ms) + seconds * 1000 ))
    while (( $(now_ms) < deadline )); do
        if "$@" >/dev/null 2>&1; then
            return 0
        fi
        sleep 0.2
    done
    return 1
}

emit() {
    local fault=$1 recovered=$2 ms=$3 detail=$4
    jq -nc --arg fault "$fault" --argjson recovered "$recovered" --argjson ms "$ms" \
        --arg detail "$detail" --arg root "$root" \
        '{fault:$fault, recovered:$recovered, recovery_ms:$ms, detail:$detail, root:$root}'
}

fault_stop_cont() {
    local pid t0 cursor_before
    pid=$(qq_pid)
    [[ -n "$pid" ]] || die "no QQ main process under $root"
    cursor_before=$(cursor_now)
    t0=$(now_ms)
    kill -STOP "$pid"
    sleep "$stop_seconds"
    kill -CONT "$pid"
    local recovered_ms=0
    if wait_until "$budget" bridge_answers; then
        recovered_ms=$(( $(now_ms) - t0 - stop_seconds * 1000 ))
    fi
    # The send slot is single: a frozen client leaves the caller waiting.
    emit stop-cont "$(( recovered_ms > 0 ? 1 : 0 ))" "$recovered_ms" \
        "froze pid=$pid for ${stop_seconds}s; cursor $cursor_before -> $(cursor_now); reconnects=$(reconnects_since $(( t0 / 1000 )))"
}

fault_kill_bot() {
    local pid t0
    pid=$(bot_pid)
    [[ -n "$pid" ]] || die "no OneBot process under $root"
    t0=$(now_ms)
    kill -9 "$pid"
    local recovered_ms=0
    if wait_until "$budget" health_ok_online; then
        recovered_ms=$(( $(now_ms) - t0 ))
    fi
    emit kill-bot "$(( recovered_ms > 0 ? 1 : 0 ))" "$recovered_ms" \
        "killed pid=$pid; cursor=$(cursor_now); reconnects=$(reconnects_since $(( t0 / 1000 )))"
}

fault_kill_xvfb() {
    local pid t0
    pid=$(pgrep -f -- "Xvfb .*-auth $root" | head -1)
    [[ -n "$pid" ]] || die "no Xvfb for $root"
    t0=$(now_ms)
    kill -9 "$pid"
    local recovered_ms=0
    if wait_until "$budget" session_alive && wait_until "$budget" health_ok_online; then
        recovered_ms=$(( $(now_ms) - t0 ))
    fi
    emit kill-xvfb "$(( recovered_ms > 0 ? 1 : 0 ))" "$recovered_ms" \
        "killed Xvfb pid=$pid; unit=$(systemctl --user is-active "$lab_unit" 2>/dev/null); reconnects=$(reconnects_since $(( t0 / 1000 )))"
}

fault_kill_qq() {
    local pid t0
    pid=$(qq_pid)
    [[ -n "$pid" ]] || die "no QQ main process under $root"
    t0=$(now_ms)
    kill -9 "$pid"
    local recovered_ms=0
    if wait_until "$budget" session_alive && wait_until "$budget" health_ok_online; then
        recovered_ms=$(( $(now_ms) - t0 ))
    fi
    emit kill-qq "$(( recovered_ms > 0 ? 1 : 0 ))" "$recovered_ms" \
        "killed pid=$pid; unit=$(systemctl --user is-active "$lab_unit" 2>/dev/null); reconnects=$(reconnects_since $(( t0 / 1000 )))"
}

fault_status() {
    jq -nc --argjson health "$(health | jq -c '.' 2>/dev/null || echo null)" \
        --argjson alive "$(session_alive && echo true || echo false)" \
        --argjson bridge "$(bridge_answers && echo true || echo false)" \
        --arg qq "$(qq_pid)" --arg bot "$(bot_pid)" \
        '{health:$health, session_alive:$alive, bridge_answers:$bridge, qq_pid:$qq, bot_pid:$bot}'
}

main() {
    local fault=${1:-status}
    [[ $# -gt 0 ]] && shift
    while [[ $# -gt 0 ]]; do
        case "$1" in
            --root) root=${2:?}; shift 2 ;;
            --port) port=${2:?}; shift 2 ;;
            --unit) unit=${2:?}; shift 2 ;;
            --lab-unit) lab_unit=${2:?}; shift 2 ;;
            --seconds) stop_seconds=${2:?}; shift 2 ;;
            --budget) budget=${2:?}; shift 2 ;;
            --help | -h) usage; exit 0 ;;
            *) die "unknown option: $1" ;;
        esac
    done
    require_command curl
    require_command jq
    require_command python3
    root=$(realpath -m -- "$root")

    case "$fault" in
        stop-cont) fault_stop_cont ;;
        kill-bot) fault_kill_bot ;;
        kill-xvfb) fault_kill_xvfb ;;
        kill-qq) fault_kill_qq ;;
        status) fault_status ;;
        *) usage; exit 2 ;;
    esac
}

main "$@"
