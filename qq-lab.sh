#!/usr/bin/env bash
set -Eeuo pipefail

SCRIPT_DIR=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)
readonly SCRIPT_DIR
readonly REMOTE_HOST=${OICQ_LAB_HOST:-lab-aio}
# Lab root on the remote host, relative to that account's HOME. One root per QQ
# build under test: OICQ_LAB_ROOT=.local/share/oicq-lab-3235 drives the 3.2.35
# instance, the default drives the 3.2.18 one.
readonly REMOTE_ROOT=${OICQ_LAB_ROOT:-.local/share/oicq-lab}

die() {
    printf 'Error: %s\n' "$*" >&2
    exit 1
}

usage() {
    cat <<'EOF'
Usage: ./qq-lab.sh COMMAND [ARGS]

  sync              Sync project sources and update the remote controller
  build             Build the current remote sources and X11 input helper
  test NAME         Build and run one named CTest test
  start|stop|restart|status Manage the isolated QQ test session
  logs              Show recent session logs
  shot              Write a PNG screenshot to stdout
  stream            Stream the X11 display as MJPEG to stdout
  vnc               Connect a VNC viewer to the display over stdin/stdout
  move X Y          Move the remote pointer
  click X Y         Click at remote screen coordinates
  key KEY           Press an X11 key, e.g. Return or Ctrl+Shift+o
  type              Type ASCII text read from stdin
  eval              Evaluate JavaScript from stdin in the logged-in UI

Set OICQ_LAB_HOST to use another SSH alias, OICQ_LAB_ROOT to drive another
lab root on that host (one per QQ build). The test session is stored under
~/<OICQ_LAB_ROOT> on that host. The eval command requires a logged-in
main window; it is unavailable on the login screen.
EOF
}

# Runs the stdin script on the remote host with the lab root in the
# environment, so every command addresses the same instance.
remote_script() {
    ssh "${ssh_options[@]}" "$REMOTE_HOST" "OICQ_LAB_ROOT='$REMOTE_ROOT' bash -s"
}

main() {
    local action=${1:---help}
    local config_error ssh_transport remote_command
    local -a ssh_options=(-o BatchMode=yes -o ConnectTimeout=10)

    case "$action" in
    -h | --help | help)
        usage
        return 0
        ;;
    esac
    [[ "$REMOTE_HOST" =~ ^[a-zA-Z0-9_][a-zA-Z0-9_.@:-]*$ ]] || die "invalid SSH host"
    [[ "$REMOTE_ROOT" =~ ^[a-zA-Z0-9_.][a-zA-Z0-9_./-]*$ && "$REMOTE_ROOT" != *..* ]] || die "invalid lab root"
    command -v ssh >/dev/null 2>&1 || die "ssh is required"
    if ! config_error=$(ssh -G "$REMOTE_HOST" 2>&1 >/dev/null); then
        if [[ "$config_error" == *"Bad owner or permissions on /etc/ssh/"* && -r "$HOME/.ssh/config" ]]; then
            ssh_options+=(-F "$HOME/.ssh/config")
        else
            die "SSH configuration failed: $config_error"
        fi
    fi
    shift

    if [[ "$action" == sync ]]; then
        [[ $# == 0 ]] || die "sync takes no arguments"
        command -v rsync >/dev/null 2>&1 || die "rsync is required"
        remote_script <<'EOS'
            set -eu
            umask 077
            base="$HOME/$OICQ_LAB_ROOT"
            [ ! -L "$base" ] || { printf "%s\n" "Refusing symlinked lab directory" >&2; exit 1; }
            mkdir -p "$base/source" "$base/bin" "$base/home" "$base/run" "$base/logs" "$base/build"
EOS
        printf -v ssh_transport '%q ' ssh "${ssh_options[@]}"
        (
            cd "$SCRIPT_DIR"
            rsync -a --relative --exclude=.git --exclude=node_modules --exclude=.env \
                --exclude='.env.*' -e "$ssh_transport" -- \
                CMakeLists.txt src runtime tests scripts plugins \
                "$REMOTE_HOST:$REMOTE_ROOT/source/"
        )
        remote_script <<'EOS'
            set -eu
            umask 077
            base="$HOME/$OICQ_LAB_ROOT"
            temporary=$(mktemp "$base/bin/.qqctl.XXXXXX")
            trap 'rm -f -- "$temporary"' EXIT
            install -m 700 "$base/source/scripts/qq-lab-server.sh" "$temporary"
            mv -f -- "$temporary" "$base/bin/qqctl"
            "$base/bin/qqctl" prepare
EOS
        return
    fi

    case "$action" in
    build | start | stop | restart | status | logs | shot | stream | vnc | eval | type)
        [[ $# == 0 ]] || die "$action takes no arguments"
        remote_command="exec \"\$HOME/$REMOTE_ROOT/bin/qqctl\" $action"
        ;;
    move | click)
        [[ $# == 2 && "$1" =~ ^[0-9]+$ && "$2" =~ ^[0-9]+$ ]] || die "$action requires numeric X and Y coordinates"
        remote_command="exec \"\$HOME/$REMOTE_ROOT/bin/qqctl\" $action $1 $2"
        ;;
    key)
        [[ $# == 1 && "$1" =~ ^[a-zA-Z0-9_+]+$ ]] || die "key requires an X11 key name"
        remote_command="exec \"\$HOME/$REMOTE_ROOT/bin/qqctl\" key $1"
        ;;
    test)
        [[ $# == 1 && "$1" =~ ^[a-zA-Z0-9_]+$ ]] || die "test requires one CTest test name"
        remote_command="exec \"\$HOME/$REMOTE_ROOT/bin/qqctl\" test $1"
        ;;
    *) die "unknown command: $action" ;;
    esac
    exec ssh "${ssh_options[@]}" "$REMOTE_HOST" "$remote_command"
}

main "$@"
