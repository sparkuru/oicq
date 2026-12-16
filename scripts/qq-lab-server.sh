#!/usr/bin/env bash
set -Eeuo pipefail

BIN_DIR=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)
LAB_ROOT=$(dirname -- "$BIN_DIR")
readonly BIN_DIR LAB_ROOT
# One lab root per QQ build under test. The install directory decides the unit
# name, so a second root (qq-appimage-3.2.35, for example) can run next to the
# first one instead of fighting over a single transient unit. The description
# carries the root path: `unit_is_ours` uses it to refuse to touch a unit that
# belongs to something else.
readonly INSTANCE=${LAB_ROOT##*/}
if [[ "$INSTANCE" == "oicq-lab" || "$INSTANCE" == "." || "$INSTANCE" == "/" ]]; then
    readonly UNIT=oicq-lab-qq.service
    readonly LEGACY_DESCRIPTION="Isolated oicq-lab QQ test session"
else
    suffix=$(printf '%s' "${INSTANCE#oicq-lab-}" | tr -c 'a-zA-Z0-9' '-' | sed -e 's/-\{2,\}/-/g' -e 's/^-//' -e 's/-*$//' | cut -c1-24)
    [[ -n "$suffix" ]] || suffix=$(printf '%s' "$LAB_ROOT" | sha256sum | cut -c1-8)
    readonly UNIT="oicq-lab-qq-$suffix.service"
    readonly LEGACY_DESCRIPTION=""
fi
readonly UNIT_DESCRIPTION="Isolated oicq-lab QQ test session ($LAB_ROOT)"
umask 077

die() {
    printf 'Error: %s\n' "$*" >&2
    exit 1
}

usage() {
    printf '%s\n' 'Usage: qqctl prepare|build|test|start|stop|restart|status|logs|shot|stream|vnc|move|click|key|type|eval'
    printf '%s\n' 'Env: OICQ_LAB_PRELOAD=<path to oicq.so> runs the client against that injector'
}

unit_is_ours() {
    local description
    [[ $(systemctl --user show "$UNIT" -p Transient --value 2>/dev/null) == yes ]] || return 1
    description=$(systemctl --user show "$UNIT" -p Description --value 2>/dev/null) || return 1
    [[ "$description" == "$UNIT_DESCRIPTION" ]] && return 0
    # Units started before the root was part of the description stay adoptable.
    [[ -n "$LEGACY_DESCRIPTION" && "$description" == "$LEGACY_DESCRIPTION" ]]
}

# A session is the client this root started, whoever started it: `qqctl start`
# (a transient unit) or a copied deploy unit (oicq-qq-lab.service) both end in
# `_run` → `_client`, which records its pid next to the display files. Keying on
# the unit alone made every UI command fail against the resident deployment.
session_alive() {
    local pid display
    [[ -s "$LAB_ROOT/run/session.pid" && -s "$LAB_ROOT/run/display" && -s "$LAB_ROOT/run/xauthority" ]] || return 1
    pid=$(<"$LAB_ROOT/run/session.pid")
    display=$(<"$LAB_ROOT/run/display")
    [[ "$pid" =~ ^[0-9]+$ ]] || return 1
    kill -0 "$pid" 2>/dev/null || return 1
    [[ "$display" =~ ^:[0-9]+$ ]] || return 1
    [[ -S "/tmp/.X11-unix/X${display#:}" ]]
}

require_session() {
    if ! session_alive; then
        die 'the QQ test session is not running'
    fi
    DISPLAY=$(<"$LAB_ROOT/run/display")
    XAUTHORITY=$(<"$LAB_ROOT/run/xauthority")
    export DISPLAY XAUTHORITY
}

prepare() {
    mkdir -p -- "$LAB_ROOT/home/.oicq" "$LAB_ROOT/run/tmp" "$LAB_ROOT/run/xdg" "$LAB_ROOT/logs"
    python3 - "$LAB_ROOT" <<'PY'
import json
import os
import sys

root = sys.argv[1]
path = os.path.join(root, "home", ".oicq", "config.json")
config = {
    "mode": "common",
    "kernel": {"hooks": True},
    "capture": {"enabled": False},
    "test": {
        "autoLogin": False,
        "dumpLogin": False,
        "uiCmdFile": os.path.join(root, "run", "ui-command.js"),
        "windowBounds": [0, 0, 1100, 700],
    },
}
try:
    with open(path, "x", encoding="utf-8") as output:
        json.dump(config, output, ensure_ascii=False, indent=2)
        output.write("\n")
except FileExistsError:
    pass
PY
    printf 'Lab directory: %s\n' "$LAB_ROOT"
}

build() {
    local temporary
    cmake -S "$LAB_ROOT/source" -B "$LAB_ROOT/build" -DCMAKE_BUILD_TYPE=Release -DBUILD_TESTING=OFF
    cmake --build "$LAB_ROOT/build" --parallel 2
    temporary=$(mktemp "$LAB_ROOT/bin/.x11-input.XXXXXX")
    trap 'rm -f -- "$temporary"' EXIT
    c++ -std=c++17 -O2 -Wall -Wextra "$LAB_ROOT/source/scripts/qq-x11-input.cc" \
        -o "$temporary" -lX11 -Wl,-l:libXtst.so.6
    chmod 700 "$temporary"
    mv -f -- "$temporary" "$LAB_ROOT/bin/qq-x11-input"
    trap - EXIT
    printf '%s\n' 'Build complete.'
}

test_one() {
    local name=${1:-}
    [[ $# == 1 && "$name" =~ ^[a-zA-Z0-9_]+$ ]] || die 'test requires one CTest test name'
    cmake -S "$LAB_ROOT/source" -B "$LAB_ROOT/build" -DCMAKE_BUILD_TYPE=Release -DBUILD_TESTING=ON
    cmake --build "$LAB_ROOT/build" --parallel 2
    ctest --test-dir "$LAB_ROOT/build" --output-on-failure --no-tests=error -R "^${name}$"
}

start() {
    local state attempt
    local required
    local preload=${OICQ_LAB_PRELOAD:-$LAB_ROOT/build/oicq.so}
    for required in "$LAB_ROOT/client/qq" "$preload" "$LAB_ROOT/bin/Xvfb" "$LAB_ROOT/bin/xvfb-run" "$LAB_ROOT/bin/qq-x11-input"; do
        [[ -x "$required" ]] || die "required file not found: $required"
    done
    if unit_is_ours && systemctl --user is-active --quiet "$UNIT"; then
        printf '%s\n' 'QQ test session is already running.'
        return 0
    fi
    state=$(systemctl --user show "$UNIT" -p LoadState --value 2>/dev/null)
    [[ "$state" == not-found ]] || die "unit $UNIT already exists; refusing to replace it"
    rm -f -- "$LAB_ROOT/run/display" "$LAB_ROOT/run/xauthority" "$LAB_ROOT/run/session.pid"
    systemd-run --user --quiet --collect --unit "$UNIT" --description "$UNIT_DESCRIPTION" \
        --property=KillMode=control-group --property=TimeoutStopSec=10 \
        ${OICQ_LAB_PRELOAD:+--setenv=OICQ_LAB_PRELOAD="$OICQ_LAB_PRELOAD"} \
        "$LAB_ROOT/bin/qqctl" _run
    attempt=0
    while ((attempt < 20)); do
        ((attempt += 1))
        if unit_is_ours && systemctl --user is-active --quiet "$UNIT" && [[ -s "$LAB_ROOT/run/display" && -s "$LAB_ROOT/run/xauthority" ]]; then
            printf 'QQ test session started on %s.\n' "$(<"$LAB_ROOT/run/display")"
            return 0
        fi
        sleep 1
    done
    die "session did not become ready; inspect $LAB_ROOT/logs/session.log"
}

stop() {
    if unit_is_ours; then
        systemctl --user stop "$UNIT"
        printf '%s\n' 'QQ test session stopped.'
        return 0
    fi
    if session_alive; then
        die "the session on $LAB_ROOT was not started by qqctl (pid $(<"$LAB_ROOT/run/session.pid")); stop its unit instead"
    fi
    printf '%s\n' 'QQ test session is not running.'
}

status() {
    require_session
    printf 'QQ test session: running (pid %s) on %s\nLogs: %s/logs/session.log\n' \
        "$(<"$LAB_ROOT/run/session.pid")" "$DISPLAY" "$LAB_ROOT"
}

run_session() {
    export PATH="$LAB_ROOT/bin:$PATH"
    export HOME="$LAB_ROOT/home"
    export XDG_CONFIG_HOME="$HOME/.config"
    export XDG_CACHE_HOME="$HOME/.cache"
    export XDG_DATA_HOME="$HOME/.local/share"
    export XDG_RUNTIME_DIR="$LAB_ROOT/run/xdg"
    export TMPDIR="$LAB_ROOT/run/tmp"
    exec >>"$LAB_ROOT/logs/session.log" 2>&1
    exec "$LAB_ROOT/bin/xvfb-run" -a -s '-screen 0 1280x900x24' \
        dbus-run-session -- "$LAB_ROOT/bin/qqctl" _client
}

run_client() {
    printf '%s\n' "$$" >"$LAB_ROOT/run/session.pid"
    printf '%s\n' "$DISPLAY" >"$LAB_ROOT/run/display"
    printf '%s\n' "$XAUTHORITY" >"$LAB_ROOT/run/xauthority"
    cd -- "$LAB_ROOT/client"
    exec env APPDIR="$LAB_ROOT/client" \
        LD_LIBRARY_PATH="$LAB_ROOT/client${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}" \
        LD_PRELOAD="${OICQ_LAB_PRELOAD:-$LAB_ROOT/build/oicq.so}" \
        "$LAB_ROOT/client/qq" --no-sandbox --disable-gpu
}

evaluate_ui() {
    local temporary result attempt
    require_session
    exec 8>"$LAB_ROOT/run/eval.lock"
    flock -x 8
    temporary=$(mktemp "$LAB_ROOT/run/.ui-command.XXXXXX")
    trap 'rm -f -- "$temporary"' EXIT
    cat >"$temporary"
    mv -f -- "$temporary" "$LAB_ROOT/run/ui-command.js"
    attempt=0
    while ((attempt < 20)); do
        ((attempt += 1))
        result=$(find "$LAB_ROOT/run" -maxdepth 1 -type f -name 'ui-command.js.*.result' -newer "$LAB_ROOT/run/ui-command.js" -print -quit)
        if [[ -n "$result" ]]; then
            cat -- "$result"
            trap - EXIT
            return 0
        fi
        sleep 0.5
    done
    die 'no UI result; this command requires the logged-in main window'
}

main() {
    local action=${1:---help}
    case "$action" in
    -h | --help | help)
        usage
        return 0
        ;;
    esac
    shift
    case "$action" in
    prepare) prepare ;;
    build) build ;;
    test) test_one "$@" ;;
    start) start ;;
    stop) stop ;;
    restart)
        stop
        start
        ;;
    status) status ;;
    logs) tail -n 80 -- "$LAB_ROOT/logs/session.log" ;;
    shot)
        require_session
        exec import -window root png:-
        ;;
    stream)
        require_session
        exec ffmpeg -hide_banner -loglevel error -f x11grab -framerate 5 \
            -video_size 1280x900 -i "$DISPLAY" -an -c:v mjpeg -q:v 6 -f mjpeg pipe:1
        ;;
    vnc)
        require_session
        [[ -x "$LAB_ROOT/vendor/usr/bin/x11vnc" ]] || die 'the isolated x11vnc binary is missing'
        export LD_LIBRARY_PATH="$LAB_ROOT/vendor/usr/lib/x86_64-linux-gnu${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}"
        cd -- "$LAB_ROOT/vendor/usr/bin"
        exec socat STDIO 'EXEC:./x11vnc -inetd -nopw -shared -noxdamage -quiet'
        ;;
    move | click | key | type)
        require_session
        exec "$LAB_ROOT/bin/qq-x11-input" "$action" "$@"
        ;;
    eval) evaluate_ui ;;
    _run) run_session ;;
    _client) run_client ;;
    *) die "unknown command: $action" ;;
    esac
}

main "$@"
