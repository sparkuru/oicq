#!/usr/bin/env bash
set -Eeuo pipefail

SCRIPT_DIR=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)
readonly SCRIPT_DIR
work_dir=
socket=
bridge_pid=

cleanup() {
    if [[ -n "$bridge_pid" ]]; then
        kill "$bridge_pid" 2>/dev/null || :
        wait "$bridge_pid" 2>/dev/null || :
    fi
    if [[ -n "$socket" ]]; then rm -f -- "$socket"; fi
    if [[ -n "$work_dir" && -d "$work_dir" ]]; then rmdir -- "$work_dir"; fi
}

main() {
    local attempt
    case "${1:-}" in
    -h | --help)
        printf '%s\n' 'Usage: ./x11.sh' 'Open the remote QQ test display with mouse and keyboard over SSH.' 'The QQ test session starts automatically when needed.'
        return 0
        ;;
    '') ;;
    *)
        printf 'Error: unknown argument: %s\n' "$1" >&2
        return 1
        ;;
    esac
    command -v vncviewer >/dev/null 2>&1 || {
        printf '%s\n' 'Error: vncviewer is required' >&2
        return 1
    }
    command -v socat >/dev/null 2>&1 || {
        printf '%s\n' 'Error: socat is required' >&2
        return 1
    }
    "$SCRIPT_DIR/qq-lab.sh" start >&2
    umask 077
    work_dir=$(mktemp -d "${TMPDIR:-/tmp}/oicq-vnc.XXXXXXXX")
    socket="$work_dir/view.sock"
    trap cleanup EXIT
    cd -- "$SCRIPT_DIR"
    socat "UNIX-LISTEN:$socket,mode=0600" 'EXEC:./qq-lab.sh vnc' &
    bridge_pid=$!
    attempt=0
    while [[ ! -S "$socket" ]] && ((attempt < 50)); do
        kill -0 "$bridge_pid" 2>/dev/null || {
            printf '%s\n' 'Error: VNC bridge exited' >&2
            return 1
        }
        ((attempt += 1))
        sleep 0.1
    done
    [[ -S "$socket" ]] || {
        printf '%s\n' 'Error: VNC bridge did not start' >&2
        return 1
    }
    vncviewer -SecurityTypes None -Shared=1 -AlertOnFatalError=0 -ReconnectOnError=0 \
        -SendClipboard=0 -AcceptClipboard=0 -SendPrimary=0 -SetPrimary=0 "$socket"
}

main "$@"
