#!/usr/bin/env bash
# Install the OneBot front-end and the headless client on a fresh machine.
#
#   bot/deploy/install.sh --root ~/.local/share/oicq-lab --client-home ~
#   bot/deploy/install.sh --help
#
# What it does, in order (safe to re-run):
#   1 checks node >= 18.17 and the lab root
#   2 `npm ci` in <root>/bot            (reproducible: ws is pinned)
#   3 writes <root>/bot/config.json     (only if missing)
#   4 writes ~/.config/oicq/env         (all machine-specific paths, mode 0600)
#   5 installs both user units, daemon-reload, enable --now oicq-onebot
#   6 waits for /healthz and prints it
#
# It never touches an existing config.json or env file without --force, and it
# does not start the QQ client: that needs an interactive login the first time.
set -Eeuo pipefail

SCRIPT_DIR=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)
readonly SCRIPT_DIR

readonly STYLE_RESET=$'\033[0m'
readonly STYLE_TITLE=$'\033[1;36m'
readonly STYLE_SUCCESS=$'\033[0;32m'
readonly STYLE_ERROR=$'\033[1;31m'

root=${OICQ_LAB_ROOT_DIR:-$HOME/.local/share/oicq-lab}
client_home=$HOME
port=6700
# Empty = the historical single-instance install (fixed unit names). A label
# installs/updates one instance of the templates instead: `oicq-onebot@<label>`
# and `oicq-qq-lab@<label>`, with `~/.config/oicq/<label>.env` holding the paths.
instance=""
force=false
skip_npm=false
start_service=true
wait_s=20

color_text() {
    local style=$1 text=$2
    if [[ -n "${NO_COLOR:-}" || ! -t 1 ]]; then
        printf '%s' "$text"
        return 0
    fi
    printf '%s%s%s' "$style" "$text" "$STYLE_RESET"
}

die() {
    printf '%s\n' "$(color_text "$STYLE_ERROR" "Error: $*")" >&2
    exit 2
}

usage() {
    cat >&2 <<'EOF'
Usage: install.sh [options]

  --root DIR         lab root holding bin/client/build/source (default
                     ~/.local/share/oicq-lab)
  --client-home DIR  HOME the QQ client runs with; the bridge socket lives
                     under <DIR>/.oicq (default $HOME)
  --port N           OneBot HTTP/WS port (default 6700)
  --instance LABEL   install/update one account's instance instead of the
                     single fixed unit: writes <label>.env + bot/config.<label>.json,
                     installs oicq-onebot@.service and oicq-qq-lab@.service, and
                     starts oicq-onebot@<label>. LABEL is the account tag
                     ([a-z0-9][a-z0-9_-]*), one label per QQ account, except example.
  --force            overwrite bot/config.json and the env file
  --skip-npm         do not run npm ci (offline box with node_modules present)
  --no-start         install units but do not enable/start oicq-onebot
  --wait N           seconds to wait for /healthz (default 20)
  --help             this text
EOF
}

require_command() {
    command -v "$1" >/dev/null 2>&1 || die "required command not found: $1"
}

step() {
    printf '%s\n' "$(color_text "$STYLE_TITLE" "==> $*")"
}

# A preserved config may use a different port or only reverse WebSockets.
health_port() {
    node - "$1" <<'NODE'
const config = JSON.parse(require('node:fs').readFileSync(process.argv[2], 'utf8'));
const http = config.onebot?.http;
if (http?.enabled !== false) console.log(Number(http?.port) || 6700);
NODE
}

check_service() {
    local config=$1 unit=$2 port
    port=$(health_port "$config")
    if [[ -z "$port" ]]; then
        step "HTTP disabled; checking $unit"
        systemctl --user is-active --quiet "$unit" || die "$unit is not active"
        return 0
    fi
    step "waiting up to ${wait_s}s for /healthz on 127.0.0.1:$port"
    local deadline=$((SECONDS + wait_s))
    while ((SECONDS < deadline)); do
        # First install precedes QQ login. A disconnected bridge returns 503.
        if curl -sS -m 3 "http://127.0.0.1:$port/healthz" 2>/dev/null | node -e '
            let h;
            try { h = JSON.parse(require("node:fs").readFileSync(0, "utf8")); }
            catch { process.exit(1); }
            if (typeof h?.ok !== "boolean" || h.bridge?.connected !== h.ok ||
                typeof h.login_state !== "string" || !Number.isSafeInteger(h.uptime_s) ||
                h.uptime_s < 0) process.exit(1);
            console.log(JSON.stringify({ connected: h.ok, uptime_s: h.uptime_s }));
        '; then
            return 0
        fi
        sleep 1
    done
    die "no valid OneBot /healthz on port $port; check journalctl --user -u $unit -n 50"
}

# One account, one instance. Everything that differs between accounts is
# generated here from the label, so the units stay identical:
#   ~/.config/oicq/<label>.env            all paths, socket, token, port
#   <root>/bot/config.<label>.json        bridge socket/token + OneBot port/state
#   ~/.config/oicq/onebot-run, qq-lab-run shared launchers (installed once)
install_instance() {
    local node_bin=$1
    local label=$instance
    [[ "$label" != example ]] || die "instance example conflicts with config.example.json"
    [[ "$label" =~ ^[a-z0-9][a-z0-9_-]{0,31}$ ]] \
        || die "invalid instance label: $label (use [a-z0-9][a-z0-9_-]*)"

    local env_dir="$HOME/.config/oicq"
    local env_file="$env_dir/$label.env"
    local config="$root/bot/config.$label.json"
    mkdir -p -- "$env_dir" "$root/logs" "$root/run"

    if $skip_npm; then
        step "npm ci skipped"
    else
        step "npm ci in $root/bot"
        (cd "$root/bot" && npm ci --omit=dev --no-audit --no-fund)
    fi

    if [[ -f "$config" && $force == false ]]; then
        step "keeping existing $config"
    else
        step "writing $config"
        node - "$SCRIPT_DIR/../config.example.json" "$config" "$client_home" "$root" "$port" "$label" <<'NODE'
const fs = require('node:fs');
const [example, target, clientHome, root, port, label] = process.argv.slice(2);
const config = JSON.parse(fs.readFileSync(example, 'utf8'));
config.bridge.socket = `${clientHome}/.oicq/bot.sock`;
config.bridge.token = `${clientHome}/.oicq/bot.token`;
// Per-instance state: the short-id table is how a restart keeps answering
// delete_msg/reply correctly, and two accounts must not share one table.
config.onebot.statePath = `${root}/bot/.state.${label}.json`;
config.onebot.http.port = Number(port);
config.onebot.wsForward.port = Number(port);
fs.writeFileSync(target, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
NODE
        chmod 600 -- "$config"
    fi

    if [[ -f "$env_file" && $force == false ]]; then
        step "keeping existing $env_file"
    else
        step "writing $env_file"
        cat >"$env_file" <<EOF
# Written by bot/deploy/install.sh --instance $label. Read by
# oicq-onebot@$label and oicq-qq-lab@$label through EnvironmentFile=.
# One label per account: a second label is a second account, never the same
# account twice (two PC instances of one account are kicked by the server).
OICQ_NODE=$node_bin
OICQ_BOT_DIR=$root/bot
OICQ_ONEBOT_CONFIG=$config
OICQ_LAB_CTL=$root/bin/qqctl
OICQ_CLIENT_HOME=$client_home
OICQ_INSTANCE=$label
EOF
    fi
    chmod 600 -- "$env_file"

    step "installing launchers and instance units"
    install -m 700 -- "$SCRIPT_DIR/onebot-run" "$env_dir/onebot-run"
    install -m 700 -- "$SCRIPT_DIR/qq-lab-run" "$env_dir/qq-lab-run"
    local unit_dir="$HOME/.config/systemd/user"
    mkdir -p -- "$unit_dir"
    install -m 644 -- "$SCRIPT_DIR/oicq-onebot@.service" "$unit_dir/oicq-onebot@.service"
    install -m 644 -- "$SCRIPT_DIR/oicq-qq-lab@.service" "$unit_dir/oicq-qq-lab@.service"
    systemctl --user daemon-reload

    if $start_service; then
        step "enabling oicq-onebot@$label"
        systemctl --user enable --now "oicq-onebot@$label.service"
    else
        step "not starting oicq-onebot@$label (--no-start)"
        return 0
    fi

    check_service "$config" "oicq-onebot@$label.service"
    printf '%s\n' "$(color_text "$STYLE_SUCCESS" "instance $label installed")"
    printf 'next: start its client with systemctl --user enable --now oicq-qq-lab@%s\n' "$label"
}

main() {
    while [[ $# -gt 0 ]]; do
        case "$1" in
            --root)
                root=${2:?}
                shift 2
                ;;
            --client-home)
                client_home=${2:?}
                shift 2
                ;;
            --port)
                port=${2:?}
                shift 2
                ;;
            --instance)
                instance=${2:?}
                shift 2
                ;;
            --force)
                force=true
                shift
                ;;
            --skip-npm)
                skip_npm=true
                shift
                ;;
            --no-start)
                start_service=false
                shift
                ;;
            --wait)
                wait_s=${2:?}
                shift 2
                ;;
            --help | -h)
                usage
                exit 0
                ;;
            *) die "unknown option: $1" ;;
        esac
    done
    root=$(realpath -m -- "$root")
    client_home=$(realpath -m -- "$client_home")

    require_command node
    require_command flock
    require_command systemctl
    require_command install

    local node_bin
    node_bin=$(command -v node)
    node -e 'const [major, minor] = process.versions.node.split(".").map(Number);
        process.exit(major > 18 || (major === 18 && minor >= 17) ? 0 : 1)' \
        || die "node >= 18.17 required, found $(node --version)"

    [[ -d "$root" ]] || die "lab root not found: $root (run qq-lab.sh sync/build first)"
    [[ -d "$root/bot" ]] || die "no bot/ under $root; copy this directory there first"

    if [[ -n "$instance" ]]; then
        install_instance "$node_bin"
        return 0
    fi
    mkdir -p -- "$root/logs" "$root/run"

    if $skip_npm; then
        step "npm ci skipped"
    else
        step "npm ci in $root/bot"
        (cd "$root/bot" && npm ci --omit=dev --no-audit --no-fund)
    fi

    local config="$root/bot/config.json"
    if [[ -f "$config" && $force == false ]]; then
        step "keeping existing $config"
    else
        step "writing $config"
        node - "$SCRIPT_DIR/../config.example.json" "$config" "$client_home" "$root" "$port" <<'NODE'
const fs = require('node:fs');
const [example, target, clientHome, root, port] = process.argv.slice(2);
const config = JSON.parse(fs.readFileSync(example, 'utf8'));
config.bridge.socket = `${clientHome}/.oicq/bot.sock`;
config.bridge.token = `${clientHome}/.oicq/bot.token`;
config.onebot.statePath = `${root}/bot/.state.json`;
config.onebot.http.port = Number(port);
config.onebot.wsForward.port = Number(port);
fs.writeFileSync(target, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
NODE
        chmod 600 -- "$config"
    fi

    local env_dir="$HOME/.config/oicq"
    local env_file="$env_dir/env"
    mkdir -p -- "$env_dir"
    if [[ -f "$env_file" && $force == false ]]; then
        step "keeping existing $env_file"
    else
        step "writing $env_file"
        cat >"$env_file" <<EOF
# Written by bot/deploy/install.sh. Read by oicq-onebot.service and
# oicq-qq-lab.service through EnvironmentFile=; no absolute path or user name
# lives in the unit files themselves.
OICQ_NODE=$node_bin
OICQ_BOT_DIR=$root/bot
OICQ_BOT_CONFIG=$config
OICQ_LAB_CTL=$root/bin/qqctl
OICQ_CLIENT_HOME=$client_home
EOF
    fi
    chmod 600 -- "$env_file"

    local launcher="$env_dir/bot-run"
    step "writing $launcher"
    cat >"$launcher" <<'EOF'
#!/usr/bin/env bash
# Generated by bot/deploy/install.sh; the unit starts this, and the paths come
# from the environment file the same script wrote.
set -euo pipefail
exec "${OICQ_NODE:?OICQ_NODE missing from the env file}" \
    "${OICQ_BOT_DIR:?OICQ_BOT_DIR missing}/src/index.js" \
    "${OICQ_BOT_CONFIG:?OICQ_BOT_CONFIG missing}"
EOF
    chmod 700 -- "$launcher"

    local lab_launcher="$env_dir/qq-lab-run"
    step "writing $lab_launcher"
    cat >"$lab_launcher" <<'EOF'
#!/usr/bin/env bash
# Generated by bot/deploy/install.sh: starts the lab client through its own
# controller, which exports the isolated HOME and runs xvfb + dbus + QQ.
set -euo pipefail
exec "${OICQ_LAB_CTL:?OICQ_LAB_CTL missing from the env file}" _run
EOF
    chmod 700 -- "$lab_launcher"

    local unit_dir="$HOME/.config/systemd/user"
    mkdir -p -- "$unit_dir"
    step "installing units into $unit_dir"
    install -m 644 -- "$SCRIPT_DIR/oicq-onebot.service" "$unit_dir/oicq-onebot.service"
    install -m 644 -- "$SCRIPT_DIR/oicq-qq-lab.service" "$unit_dir/oicq-qq-lab.service"
    systemctl --user daemon-reload

    if $start_service; then
        step "enabling oicq-onebot"
        systemctl --user enable --now oicq-onebot.service
    else
        step "not starting oicq-onebot (--no-start)"
        return 0
    fi

    check_service "$config" "oicq-onebot.service"
    printf '%s\n' "$(color_text "$STYLE_SUCCESS" "installed")"
    printf 'next: start the client (systemctl --user enable --now oicq-qq-lab) and scan the first login\n'
}

main "$@"
