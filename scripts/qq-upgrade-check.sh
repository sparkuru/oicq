#!/usr/bin/env bash
# Upgrade check: from "new QQ build installed" to "proven usable".
#
#   scripts/qq-upgrade-check.sh --root ~/.local/share/oicq-lab --group "$AUTHORIZED_TEST_GROUP"
#
# What it proves, in order, with the first failure named:
#   1 preflight   client, injector, bot runtime and node are where they should be
#   2 session     the client starts (or a running one is adopted)
#   3 inject      anchor hit / hook retired / kernel bridge installed in runtime.log
#   4 online      the bridge answers, OneBot reports login=online, with a timer
#   5 identity    get_login_info returns a real self_id
#   6 groups      get_group_list is non-empty and contains the test group
#   7 send        send_group_msg -> message_id -> get_msg round trip
#   8 roundtrip   UI send to the self chat, then the same text back in the store
#   9 dom         the selectors the send path types into still resolve
#  10 frames      frame shape, optionally diffed against a saved baseline
#
# Exit status: 0 all stages passed, 1 first stage failed, 2 usage/precondition.
# Every stage is timed, so "how long after an upgrade" is answerable too.
set -Eeuo pipefail

SCRIPT_DIR=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)
readonly SCRIPT_DIR

readonly STYLE_RESET=$'\033[0m'
readonly STYLE_TITLE=$'\033[1;36m'
readonly STYLE_SUCCESS=$'\033[0;32m'
readonly STYLE_ERROR=$'\033[1;31m'
readonly STYLE_CONTENT=$'\033[1;37m'

root=${OICQ_LAB_ROOT_DIR:-$HOME/.local/share/oicq-lab}
port=6799
group=""
self_chat=""
so_path=""
timeout_s=180
start_session=true
keep=false
json_out=false
baseline=""
shape_out=""
stage_index=0
readonly STAGE_TOTAL=10

color_text() {
    local style=$1 text=$2
    if [[ -n "${NO_COLOR:-}" || ! -t 1 ]]; then
        printf '%s' "$text"
        return 0
    fi
    printf '%s%s%s' "$style" "$text" "$STYLE_RESET"
}

info() {
    printf '%s\n' "$(color_text "$STYLE_CONTENT" "$*")"
}

fail_stage() {
    local where=$1 detail=$2
    printf '\n%s %s\n' "$(color_text "$STYLE_ERROR" "FIRST DIFFERENCE [$where]:")" "$detail" >&2
    exit 1
}

die() {
    printf '%s\n' "$(color_text "$STYLE_ERROR" "Error: $*")" >&2
    exit 2
}

usage() {
    cat >&2 <<'EOF'
Usage: qq-upgrade-check.sh --group ID [options]

  --root DIR        lab root (default $HOME/.local/share/oicq-lab)
  --port N          scratch OneBot port used by this check (default 6799)
  --group ID        required authorized group for one send (exclusive test session)
  --self-chat NAME  optional authorized self chat (default disabled)
  --so PATH         injector under test (default <root>/build/oicq.so)
  --timeout N       seconds allowed for the client to reach online (default 180)
  --no-start        check an already running session instead of starting one
  --baseline FILE   frame-shape report to diff this run against
  --shape-out FILE  write this run's frame-shape report here
  --json            print a single JSON summary as the last line
  --keep            leave the scratch bot and the session running
  --help            this text
EOF
}

require_command() {
    command -v "$1" >/dev/null 2>&1 || die "required command not found: $1"
}

now_ms() {
    date +%s%3N
}

stage() {
    stage_index=$((stage_index + 1))
    STAGE_NAME=$1
    STAGE_T0=$(now_ms)
    printf '[%2d/%2d] %-10s ' "$stage_index" "$STAGE_TOTAL" "$1"
}

stage_ok() {
    local ms=$(($(now_ms) - STAGE_T0))
    printf '%s %sms %s\n' "$(color_text "$STYLE_SUCCESS" ok)" "$ms" "${1:-}"
}

stage_fail() {
    local ms=$(($(now_ms) - STAGE_T0))
    printf '%s %sms %s\n' "$(color_text "$STYLE_ERROR" FAIL)" "$ms" "${1:-}" >&2
    fail_stage "$STAGE_NAME" "${1:-}"
}

json_get() {
    # json_get <json> <jq-filter> <default>
    local payload=$1 filter=$2 fallback=${3:-}
    local out
    out=$(printf '%s' "$payload" | jq -r "$filter // empty" 2>/dev/null) || out=""
    [[ -n "$out" ]] && printf '%s' "$out" || printf '%s' "$fallback"
}

api() {
    # api <action> <json-params> -> response body on stdout
    curl -sS -m "$((timeout_s + 60))" -X POST "http://127.0.0.1:$port/" \
        -H 'content-type: application/json' \
        -d "$(jq -nc --arg action "$1" --argjson params "$2" '{action:$action, params:$params, echo:"check"}')"
}

health() {
    curl -sS -m 5 "http://127.0.0.1:$port/healthz" 2>/dev/null || true
}

# A socket file survives its process: `-S` alone would call a dead bridge alive.
# Connecting is the test, and it is cheap enough to run on every check.
socket_alive() {
    python3 - "$1" <<'PY' 2>/dev/null
import socket
import sys

sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
sock.settimeout(2)
try:
    sock.connect(sys.argv[1])
except OSError:
    raise SystemExit(1)
finally:
    sock.close()
PY
}

log_tail() {
    # Everything appended since the check started, from both logs: the injector
    # writes to stderr (the session log), the runtime writes runtime.log, and the
    # first difference can land in either one.
    tail -c "+$((log_offset + 1))" "$runtime_log" 2>/dev/null || true
    tail -c "+$((session_offset + 1))" "$session_log" 2>/dev/null || true
}

wait_for_log() {
    local pattern=$1 deadline=$((SECONDS + timeout_s))
    while ((SECONDS < deadline)); do
        if log_tail | grep -aqE "$pattern"; then
            return 0
        fi
        sleep 1
    done
    return 1
}

cleanup() {
    if [[ -n "${bot_pid:-}" ]] && kill -0 "$bot_pid" 2>/dev/null; then
        kill -TERM "$bot_pid" 2>/dev/null || true
        wait "$bot_pid" 2>/dev/null || true
    fi
    if $start_session && ! $keep && [[ -n "${started_session:-}" ]]; then
        "$root/bin/qqctl" stop >/dev/null 2>&1 || true
    fi
    if [[ -n "${work_dir:-}" && -d "$work_dir" ]]; then
        case "$work_dir" in
            "${TMPDIR:-/tmp}"/qq-upgrade-check.*) rm -rf -- "$work_dir" ;;
        esac
    fi
}

parse_args() {
    while [[ $# -gt 0 ]]; do
        case "$1" in
            --root)
                root=${2:?}
                shift 2
                ;;
            --port)
                port=${2:?}
                shift 2
                ;;
            --group)
                group=${2:?}
                shift 2
                ;;
            --self-chat)
                self_chat=${2:-}
                shift 2
                ;;
            --so)
                so_path=${2:?}
                shift 2
                ;;
            --timeout)
                timeout_s=${2:?}
                shift 2
                ;;
            --no-start)
                start_session=false
                shift
                ;;
            --baseline)
                baseline=${2:?}
                shift 2
                ;;
            --shape-out)
                shape_out=${2:?}
                shift 2
                ;;
            --json)
                json_out=true
                shift
                ;;
            --keep)
                keep=true
                shift
                ;;
            --help | -h)
                usage
                exit 0
                ;;
            *) die "unknown option: $1" ;;
        esac
    done
    [[ "$port" =~ ^[0-9]+$ ]] || die "port must be numeric"
    [[ "$group" =~ ^[1-9][0-9]{0,11}$ ]] || die "explicit --group with an authorized numeric ID is required"
    root=$(realpath -m -- "$root")
}

stage_preflight() {
    stage preflight
    local missing=()
    local file
    for file in client/qq build/oicq.so bin/qqctl home/.oicq/config.json bot/src/index.js; do
        [[ -e "$root/$file" ]] || missing+=("$root/$file")
    done
    ((${#missing[@]} == 0)) || stage_fail "missing: ${missing[*]}"
    if [[ -n "$so_path" ]]; then
        [[ -r "$so_path" ]] || stage_fail "injector not readable: $so_path"
        export OICQ_LAB_PRELOAD=$so_path
    elif [[ -n "${OICQ_LAB_PRELOAD:-}" ]]; then
        so_path=$OICQ_LAB_PRELOAD
    elif [[ -s "$root/run/session.pid" ]]; then
        # Report the injector the running process actually mapped, so a check
        # against a candidate build names that build and not the installed one.
        live=$(grep -a -o -m1 '/[^ ]*oicq\.so' "/proc/$(<"$root/run/session.pid")/maps" 2>/dev/null || true)
        so_path=${live:-$root/build/oicq.so}
    else
        so_path=$root/build/oicq.so
    fi
    export OICQ_LAB_PRELOAD=$so_path
    runtime_log=$root/home/.oicq/logs/runtime.log
    session_log=$root/logs/session.log
    version=$(jq -r '.version // "unknown"' "$root/client/resources/app/package.json" 2>/dev/null || echo unknown)
    [[ -r "$so_path" ]] || stage_fail "injector not readable: $so_path"
    so_sha=$(sha256sum -- "$so_path" | cut -d' ' -f1)
    stage_ok "client=$version injector=${so_sha:0:12}"
}

stage_start() {
    stage session
    if ! $start_session || "$root/bin/qqctl" status >/dev/null 2>&1; then
        "$root/bin/qqctl" status >/dev/null 2>&1 || stage_fail "--no-start given but no session is running under $root"
        adopted=1
        log_offset=0
        session_offset=0
        stage_ok "adopted running session"
        return
    fi
    log_offset=$(stat -c %s -- "$runtime_log" 2>/dev/null || echo 0)
    # shellcheck disable=SC2034  # read by log_tail, not in this function's body
    session_offset=$(stat -c %s -- "$session_log" 2>/dev/null || echo 0)
    "$root/bin/qqctl" start >"$work_dir/start.log" 2>&1 || {
        stage_fail "qqctl start failed: $(tail -n 3 "$work_dir/start.log" | tr '\n' ' ')"
    }
    started_session=1
    stage_ok "started"
}

stage_inject() {
    stage inject
    if [[ -n "${adopted:-}" ]]; then
        # The log lines belong to whenever the process started, so freshness is
        # not observable here. The live bridge socket is: the runtime creates it
        # only after the hook retired and the bridge installed. A missing socket
        # is therefore the honest verdict, not "probably fine".
        if [[ ! -S "$root/home/.oicq/bot.sock" ]]; then
            stage_fail "no bridge socket at $root/home/.oicq/bot.sock: the injector did not hit (or the runtime never started)"
        fi
        socket_alive "$root/home/.oicq/bot.sock" ||
            stage_fail "bridge socket exists but nothing accepts on it: the runtime died after start (injector=${so_sha:0:12})"
        log_tail | grep -aqE 'anchor .* hit \(' ||
            stage_fail "bridge socket present but no anchor hit in $session_log"
        anchor_line=$(log_tail | grep -am1 'anchor .* hit (' | sed -e 's/.*anchor //' -e 's/;.*//')
        stage_ok "anchor=$anchor_line (adopted session)"
        return
    fi
    wait_for_log 'anchor .* hit \(' || stage_fail "no anchor hit within ${timeout_s}s; last log: $(log_tail | tail -n 3 | tr '\n' ' ')"
    wait_for_log 'hook retired' || stage_fail "anchor hit but the hook never retired"
    wait_for_log 'kernel bridge installed' || stage_fail "hook retired but the bridge never installed"
    anchor_line=$(log_tail | grep -am1 'anchor .* hit (' | sed -e 's/.*anchor //' -e 's/;.*//')
    stage_ok "anchor=$anchor_line"
}

write_bot_config() {
    local socket=$root/home/.oicq/bot.sock token=$root/home/.oicq/bot.token
    cat >"$work_dir/bot.json" <<EOF
{
  "log": "info",
  "bridge": { "socket": "$socket", "token": "$token", "timeoutMs": 10000 },
  "onebot": {
    "accessToken": "",
    "exclusiveWriter": true,
    "statePath": "$work_dir/state.json",
    "http": { "enabled": true, "host": "127.0.0.1", "port": $port },
    "wsForward": { "enabled": true, "host": "127.0.0.1", "port": $port, "path": "/" },
    "wsReverse": { "urls": [] },
    "heartbeatMs": 15000
  }
}
EOF
}

stage_online() {
    stage online
    # A busy port is a precondition failure, not a probe result: pipefail would
    # turn the refused connection into a false "already answering" without this.
    local probe
    probe=$(health)
    if [[ -n "$probe" ]] && printf '%s' "$probe" | jq -e '.ok == true' >/dev/null 2>&1; then
        stage_fail "port $port already answers /healthz; another bot is running there"
    fi
    write_bot_config
    HOME=$root/home node "$root/bot/src/index.js" "$work_dir/bot.json" >"$work_dir/bot.log" 2>&1 &
    bot_pid=$!
    local deadline=$((SECONDS + timeout_s)) state="" resumed=false
    login_t0=$(now_ms)
    while ((SECONDS < deadline)); do
        state=$(health | jq -r '.login // empty' 2>/dev/null || true)
        if [[ "$state" == "online" ]]; then
            break
        fi
        # A permanent hold from an earlier kick outranks auto-login by design, so
        # a lab root that was kicked once never becomes online again on its own.
        # The check is "is this build usable", not "is the account free", so the
        # one manual exit (login.resume) is applied here — once, loudly.
        if [[ "$state" == "kicked" && $resumed == false ]]; then
            resumed=true
            local hold_reason
            hold_reason=$(health | jq -r '.hold.reason // "?"')
            printf 'resuming stale hold (%s) via login.resume\n' "$hold_reason" >&2
            python3 "$SCRIPT_DIR/oicq-bridge-rpc.py" \
                --socket "$(json_get "$(cat "$work_dir/bot.json")" '.bridge.socket')" \
                --token-file "$(json_get "$(cat "$work_dir/bot.json")" '.bridge.token')" \
                login.resume '{}' >&2 || true
        fi
        if ! kill -0 "$bot_pid" 2>/dev/null; then
            stage_fail "scratch bot exited: $(tail -n 3 "$work_dir/bot.log" | tr '\n' ' ')"
        fi
        sleep 1
    done
    [[ "$state" == "online" ]] || stage_fail "login stuck at '${state:-unknown}' after ${timeout_s}s: $(tail -n 3 "$work_dir/bot.log" | tr '\n' ' ')"
    if $resumed; then
        stage_ok "online in $((($(now_ms) - login_t0) / 1000))s (after login.resume of a stale hold)"
    else
        stage_ok "online in $((($(now_ms) - login_t0) / 1000))s"
    fi
}

stage_identity() {
    stage identity
    local body self_id
    body=$(api get_login_info '{}')
    self_id=$(json_get "$body" '.data.user_id')
    [[ -n "$self_id" && "$self_id" != "0" ]] || stage_fail "get_login_info gave no user_id"
    stage_ok "identity resolved"
}

stage_groups() {
    stage groups
    local body count names
    body=$(api get_group_list '{}')
    count=$(printf '%s' "$body" | jq -r '.data | length' 2>/dev/null || echo 0)
    ((count > 0)) || stage_fail "get_group_list returned 0 groups"
    names=$(printf '%s' "$body" | jq -r --arg g "$group" '.data[] | select((.group_id|tostring) == $g) | .group_name' 2>/dev/null | head -1 || true)
    [[ -n "$names" ]] || stage_fail "target is not in get_group_list"
    stage_ok "groups=$count target found"
}

stage_send() {
    stage send
    local body retcode message_id read_back
    send_tag="oicq-upgrade-check $(date +%H%M%S) $$"
    body=$(api send_group_msg "$(jq -nc --arg g "$group" --arg t "$send_tag" '{group_id:($g|tonumber), message:$t}')") ||
        stage_fail "send outcome unknown; do not retry"
    retcode=$(json_get "$body" '.retcode' 'x')
    [[ "$retcode" == "0" ]] || stage_fail "send_group_msg retcode=$retcode"
    message_id=$(json_get "$body" '.data.message_id')
    [[ -n "$message_id" && "$message_id" != "0" ]] || stage_fail "send unconfirmed; do not retry"
    read_back=$(api get_msg "$(jq -nc --arg m "$message_id" '{message_id:($m|tonumber)}')")
    printf '%s' "$read_back" | jq -e --arg t "$send_tag" '.data.raw_message == $t' >/dev/null ||
        stage_fail "get_msg did not return the sent text"
    stage_ok "group send and readback matched"
}

stage_roundtrip() {
    stage roundtrip
    if [[ -z "$self_chat" ]]; then
        stage_ok "skipped (no explicit self chat)"
        return
    fi
    # Self messages are retained in the store but never dispatched to matchers.
    local -a rpc=(python3 "$SCRIPT_DIR/oicq-bridge-rpc.py" --socket "$root/home/.oicq/bot.sock"
        --token-file "$root/home/.oicq/bot.token" --timeout 30)
    local uid text body deadline
    uid=$("${rpc[@]}" peer.self | jq -er '.self.uid // empty') || stage_fail "self unavailable"
    text="oicq-upgrade-check self $(date +%H%M%S) $$"
    body=$("${rpc[@]}" send.text "$(jq -nc --arg c "$self_chat" --arg t "$text" '{chat:$c,text:$t,kind:"private"}')") ||
        stage_fail "self send outcome unknown; do not retry"
    [[ $(json_get "$body" '.ok') == true ]] || stage_fail "self send not confirmed; do not retry"
    deadline=$((SECONDS + 25))
    while ((SECONDS < deadline)); do
        if "${rpc[@]}" msg.recent "$(jq -nc --arg peer "$uid" '{peer:$peer,count:10}')" |
            jq -e --arg uid "$uid" --arg t "$text" 'any(.messages[]; .senderUid==$uid and .peerUid==$uid and .text==$t)' >/dev/null; then
            stage_ok "self message present in store"
            return
        fi
        sleep 1
    done
    stage_fail "self readback unconfirmed; do not retry"
}

stage_dom() {
    stage dom
    local code body value
    # The composer is CKEditor on 3.2.18 and ProseMirror on 3.2.35; both are a
    # laid-out contenteditable, so the probe asks for that and not for a class.
    code='(function(){const vis=e=>{const r=e.getBoundingClientRect();return r.width>0&&r.height>0;};const rows=[...document.querySelectorAll(".recent-contact-item")].filter(vis);const editors=[...document.querySelectorAll(".ck-content, [contenteditable=true]")].filter(e=>{const r=e.getBoundingClientRect();return r.width>100&&r.height>10;});const r=editors[0]?editors[0].getBoundingClientRect():null;return {rows:rows.length,composer:r?Math.round(r.width):0,editor:editors.length,cls:editors[0]?String(editors[0].className||"").slice(0,40):"",hash:String(location.hash)};})()'
    body=$(node "$SCRIPT_DIR/bot-bridge-probe.js" --socket "$root/home/.oicq/bot.sock" \
        --token-file "$root/home/.oicq/bot.token" --wait 30 --rpc ui.eval \
        --params "$(jq -nc --arg c "$code" '{code:$c}')" 2>/dev/null | jq -c '.rpc.result')
    if [[ $(json_get "$body" '.code' '') == "disabled" ]]; then
        stage_ok "ui.eval is disabled in this deployment; selectors not sampled"
        return
    fi
    value=$(printf '%s' "$body" | jq -c '.value' 2>/dev/null || true)
    [[ "$value" != "null" ]] || stage_fail "ui.eval gave nothing: $body"
    local rows composer hash composer_class
    rows=$(json_get "$value" '.rows' '0')
    composer=$(json_get "$value" '.composer' '0')
    hash=$(json_get "$value" '.hash' '')
    composer_class=$(json_get "$value" '.cls' '')
    ((rows > 0)) || stage_fail ".recent-contact-item is empty: $value"
    ((composer > 0)) || stage_fail "no laid-out composer (CKEditor or ProseMirror): $value"
    [[ "$hash" == "#/main/message" ]] || stage_fail "main window is not on the message route: $hash"
    stage_ok "rows=$rows composer=${composer}px ${composer_class}"
}

stage_frames() {
    stage frames
    local capture_dir=$root/home/.oicq/capture
    if [[ ! -d "$capture_dir" ]]; then
        stage_ok "capture disabled; shape not sampled"
        return
    fi
    local fresh
    fresh=$(find "$capture_dir" -maxdepth 1 -name '*.jsonl' -newermt "@$run_epoch" -print -quit 2>/dev/null || true)
    if [[ -z "$fresh" ]]; then
        stage_ok "capture disabled (no frames written this run); shape not sampled"
        return
    fi
    local args=(--capture "$capture_dir" --newer-than "$run_epoch" --label "QQ $version")
    [[ -n "$shape_out" ]] && args+=(-o "$shape_out")
    local report shape_file
    shape_file=$work_dir/shape.json
    args+=(-o "$shape_file")
    if [[ -n "$baseline" && -f "$baseline" ]]; then
        report=$(python3 "$SCRIPT_DIR/qq-frame-shape.py" "${args[@]}" --compare "$baseline" 2>&1) || {
            stage_fail "shape diff failed: $(printf '%s' "$report" | tail -n 2 | tr '\n' ' ')"
        }
    else
        python3 "$SCRIPT_DIR/qq-frame-shape.py" "${args[@]}" >/dev/null 2>&1 ||
            stage_fail "shape sampling failed"
        local frames cmds
        frames=$(jq -r '.shape.frames' "$shape_file")
        cmds=$(jq -r '.shape.up.cmds | length' "$shape_file")
        report="frames=$frames cmds=$cmds (no baseline given)"
    fi
    stage_ok "$(printf '%s' "$report" | head -n 1)"
}

summary() {
    local ms=$(($(now_ms) - run_t0))
    printf '\n%s %s (%s ms)\n' "$(color_text "$STYLE_TITLE" "upgrade check: PASS")" "client $version" "$ms"
    if $json_out; then
        jq -nc --arg client "$version" --arg injector "$so_sha" --argjson ms "$ms" \
            '{ok:true, client:$client, injector:$injector, elapsed_ms:$ms}'
    fi
}

main() {
    parse_args "$@"
    require_command node
    require_command curl
    require_command jq
    require_command python3
    work_dir=$(mktemp -d "${TMPDIR:-/tmp}/qq-upgrade-check.XXXXXXXXXX")
    trap cleanup EXIT
    run_t0=$(now_ms)
    run_epoch=$(date +%s)
    printf '%s\n' "$(color_text "$STYLE_TITLE" "qq-upgrade-check") port=$port"
    stage_preflight
    stage_start
    stage_inject
    stage_online
    stage_identity
    stage_groups
    stage_send
    stage_roundtrip
    stage_dom
    stage_frames
    summary
    # Only stop what this run started: an adopted session (--no-start, or one
    # the deploy unit owns) must stay up, or a check would take production down.
    if ! $keep && [[ -n "${started_session:-}" ]]; then
        "$root/bin/qqctl" stop >/dev/null 2>&1 || true
        started_session=""
    fi
}

main "$@"
