#!/usr/bin/env bash
set -Eeuo pipefail

run_client() {
    printf '%s\n' "$$" >"$XDG_RUNTIME_DIR/qq.pid"
    exec env APPDIR=/opt/qq LD_LIBRARY_PATH=/opt/qq LD_PRELOAD=/opt/native/oicq.so \
        /opt/qq/qq --no-sandbox --disable-gpu
}

stop_services() {
    trap - TERM INT
    kill -TERM "$front" 2>/dev/null || true
    local pid
    if read -r pid <"$XDG_RUNTIME_DIR/qq.pid" && [[ "$pid" =~ ^[1-9][0-9]*$ ]] &&
        [[ $(readlink "/proc/$pid/exe") == /opt/qq/qq ]]; then
        kill -TERM "$pid" 2>/dev/null || true
    else
        kill -TERM "$display" 2>/dev/null || true
    fi
    wait "$display" "$front" 2>/dev/null || true
}

main() {
    umask 077
    mkdir -p "$XDG_RUNTIME_DIR" /data/run
    cd /opt/qq
    if [[ ${1:-} == client ]]; then
        run_client
    fi
    xvfb-run -a -s '-screen 0 1280x900x24 -nolisten tcp' dbus-run-session -- \
        /bin/bash /usr/local/bin/oicq-start client &
    local display=$!
    TMPDIR=/data/run node /opt/bot/src/index.js /data/onebot.json &
    local front=$!
    trap 'stop_services; exit 0' TERM INT
    wait -n "$front" "$display" || true
    stop_services
    return 1
}

main "$@"
