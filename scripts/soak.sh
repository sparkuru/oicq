#!/usr/bin/env bash
# Soak sampler: one CSV row per interval for a long run, plus a verdict.
#
#   scripts/soak.sh --root ~/.local/share/oicq-lab --duration 8 --out soak.csv
#
# Answers the three questions an "runs unattended" claim needs:
#   leak        RSS, store and identity file slope over the whole window
#   duplicates  store duplicate counter, and (with --probe-every) an injected
#               message that must come back exactly once
#   gap         store gap counter, bridge event counter, login flips, reconnects
#
# It only reads: /healthz, one `state` RPC per sample, /proc for RSS, and the
# journal for bridge reconnects. The optional round trip sends one message to
# the self chat every N samples and times store readback.
set -Eeuo pipefail

SCRIPT_DIR=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)
readonly SCRIPT_DIR

readonly STYLE_RESET=$'\033[0m'
readonly STYLE_TITLE=$'\033[1;36m'
readonly STYLE_SUCCESS=$'\033[0;32m'
readonly STYLE_ERROR=$'\033[1;31m'

root=${OICQ_LAB_ROOT_DIR:-$HOME/.local/share/oicq-lab}
port=6700
duration_h=8
interval_s=60
out=""
probe_every=0
unit=oicq-onebot
self_chat=""

start_epoch=0
login_flips=0
prev_login=""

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
Usage: soak.sh [options]

  --root DIR        lab root (default $HOME/.local/share/oicq-lab)
  --port N          OneBot HTTP port used for /healthz (default 6700)
  --duration HOURS  how long to sample (default 8; fractions allowed)
  --interval SEC    sample interval (default 60)
  --out FILE        CSV path (default <root>/logs/soak-<stamp>.csv)
  --probe-every N   send one self message every N samples and time store readback
                    (0 = off, default; 30 = one per half hour at 60 s)
  --self-chat NAME  required authorized target when probing
  --unit NAME       bot systemd unit, counted for reconnects (default oicq-onebot)
  --help            this text
EOF
}

require_command() {
    command -v "$1" >/dev/null 2>&1 || die "required command not found: $1"
}

now() {
    date +%s
}

rss_kb() {
    local pid=$1
    if [[ -z "$pid" || ! -r "/proc/$pid/status" ]]; then
        printf '0'
        return
    fi
    awk '/^VmRSS:/ { print $2; found = 1; exit } END { if (!found) print 0 }' "/proc/$pid/status"
}

find_pid() {
    pgrep -f -- "$1" 2>/dev/null | head -1
}

qq_pid() {
    local pid
    for pid in $(pgrep -f -- "$root/client/qq --no-sandbox" 2>/dev/null); do
        tr '\0' ' ' <"/proc/$pid/cmdline" 2>/dev/null | grep -q -- '--type=' && continue
        printf '%s' "$pid"
        return
    done
}

file_bytes() {
    stat -c %s -- "$1" 2>/dev/null || printf '0'
}

reconnects() {
    journalctl --user -u "$unit" --since "@$start_epoch" --no-pager 2>/dev/null |
        grep -c 'bridge connected' || true
}

# Prints the fixed part of a CSV row (25 fields, no newline) and keeps the
# login-flip counter up to date.
sample_prefix() {
    local health state ok login age msgs_total actions_total failed_total
    local cursor events dropped connections msgs dups gaps
    local bot_r qq_r xvfb_r store_b id_b state_b uptime

    health=$(curl -sS -m 5 "http://127.0.0.1:$port/healthz" 2>/dev/null || true)
    if [[ -n "$health" ]]; then
        ok=$(printf '%s' "$health" | jq -r '.ok // false')
        login=$(printf '%s' "$health" | jq -r '.login // "unknown"')
        age=$(printf '%s' "$health" | jq -r '.bridge.age_ms // ""')
        msgs_total=$(printf '%s' "$health" | jq -r '.counters.messages // ""')
        actions_total=$(printf '%s' "$health" | jq -r '.counters.actions // ""')
        failed_total=$(printf '%s' "$health" | jq -r '.counters.failed // ""')
        uptime=$(printf '%s' "$health" | jq -r '.uptime_s // ""')
    else
        ok=false
        login=no-http
        age=""
        msgs_total=""
        actions_total=""
        failed_total=""
        uptime=""
    fi

    state=$("$SCRIPT_DIR/oicq-bridge-rpc.py" --socket "$root/home/.oicq/bot.sock" \
        --token-file "$root/home/.oicq/bot.token" --hello state 2>/dev/null || true)
    if [[ -n "$state" ]]; then
        cursor=$(printf '%s' "$state" | jq -r '.hello.cursor // 0')
        events=$(printf '%s' "$state" | jq -r '.stats.events // 0')
        dropped=$(printf '%s' "$state" | jq -r '.stats.dropped // 0')
        connections=$(printf '%s' "$state" | jq -r '.stats.connections // 0')
        msgs=$(printf '%s' "$state" | jq -r '.store.messages // 0')
        dups=$(printf '%s' "$state" | jq -r '.store.stats.duplicates // 0')
        gaps=$(printf '%s' "$state" | jq -r '.store.stats.gaps // 0')
    else
        cursor=""
        events=""
        dropped=""
        connections=""
        msgs=""
        dups=""
        gaps=""
    fi

    if [[ -n "$prev_login" && "$login" != "$prev_login" ]]; then
        login_flips=$((login_flips + 1))
    fi
    prev_login=$login

    bot_r=$(rss_kb "$(find_pid "$root/bot/src/index.js")")
    qq_r=$(rss_kb "$(qq_pid)")
    # Xvfb is exec'd from PATH, so its command line carries the auth file rather
    # than the binary path: match on that instead.
    xvfb_r=$(rss_kb "$(find_pid "Xvfb .*-auth $root")")
    store_b=$(file_bytes "$root/home/.oicq/data/bot-store.json")
    id_b=$(file_bytes "$root/home/.oicq/data/identity.json")
    state_b=$(file_bytes "$root/bot/.state.json")

    printf '%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s' \
        "$(date +%Y-%m-%dT%H:%M:%S)" "$(now)" "$(($(now) - start_epoch))" "$uptime" \
        "$bot_r" "$qq_r" "$xvfb_r" "$store_b" "$id_b" "$state_b" \
        "$ok" "$login" "$cursor" "$events" "$dropped" "$connections" "$msgs" "$dups" "$gaps" \
        "$(reconnects)" "$msgs_total" "$actions_total" "$failed_total" "$age" "$login_flips"
}

# Prints exactly two comma-prefixed fields: round-trip ms and copies seen.
probe_roundtrip() {
    local tag=$1 sent_at deadline uid sent copies
    local -a rpc=(python3 "$SCRIPT_DIR/oicq-bridge-rpc.py" --socket "$root/home/.oicq/bot.sock"
        --token-file "$root/home/.oicq/bot.token" --timeout 30)
    uid=$("${rpc[@]}" peer.self | jq -er '.self.uid // empty') || {
        printf ',no-identity,0'
        return
    }
    sent_at=$(now)
    sent=$("${rpc[@]}" send.text "$(jq -nc --arg c "$self_chat" --arg t "$tag" '{chat:$c,text:$t,kind:"private"}')" 2>/dev/null || true)
    if [[ $(jq -r '.ok // false' <<<"$sent" 2>/dev/null) != true ]]; then
        printf ',unconfirmed,0'
        return
    fi
    deadline=$((sent_at + 30))
    while (($(now) < deadline)); do
        copies=$("${rpc[@]}" msg.recent "$(jq -nc --arg peer "$uid" '{peer:$peer,count:10}')" |
            jq -r --arg uid "$uid" --arg t "$tag" '[.messages[] | select(.peerUid==$uid and .senderUid==$uid and .text==$t)] | length' || true)
        if [[ "$copies" =~ ^[1-9][0-9]*$ ]]; then
            printf ',%s,%s' "$((($(now) - sent_at) * 1000))" "$copies"
            return
        fi
        sleep 1
    done
    printf ',timeout,0'
}

summary() {
    local samples rss_slope store_slope p95 dup_max gap_max recon_max first_rss
    samples=$(awk 'END { print NR - 1 }' "$out")
    rss_slope=$(awk -F, 'NR == 2 { first = $5; t0 = $2 } END { if (NR > 2 && $2 > t0) printf "%.1f", ($5 - first) / (($2 - t0) / 3600); else print "0" }' "$out")
    store_slope=$(awk -F, 'NR == 2 { first = $8; t0 = $2 } END { if (NR > 2 && $2 > t0) printf "%.0f", ($8 - first) / (($2 - t0) / 3600); else print "0" }' "$out")
    p95=$(awk -F, 'NR > 1 && $26 ~ /^[0-9]+$/ { print $26 }' "$out" | sort -n |
        awk '{ v[NR] = $1 } END { if (NR == 0) print "n/a"; else print v[int(NR * 0.95) ? int(NR * 0.95) : 1] }')
    dup_max=$(awk -F, 'NR > 1 && $18 ~ /^[0-9]+$/ { if ($18 > m) m = $18 } END { print m + 0 }' "$out")
    gap_max=$(awk -F, 'NR > 1 && $19 ~ /^[0-9]+$/ { if ($19 > m) m = $19 } END { print m + 0 }' "$out")
    recon_max=$(awk -F, 'NR > 1 && $20 ~ /^[0-9]+$/ { if ($20 > m) m = $20 } END { print m + 0 }' "$out")
    first_rss=$(awk -F, 'NR == 2 { print $5 }' "$out")
    {
        printf 'samples=%s window_s=%s csv=%s\n' "$samples" "$(($(now) - start_epoch))" "$out"
        printf 'bot_rss_first_kb=%s bot_rss_slope_kb_per_h=%s\n' "$first_rss" "$rss_slope"
        printf 'store_bytes_slope_per_h=%s\n' "$store_slope"
        printf 'store_duplicates_max=%s store_gaps_max=%s bridge_reconnects=%s login_flips=%s\n' \
            "$dup_max" "$gap_max" "$recon_max" "$login_flips"
        printf 'probe_roundtrip_p95_ms=%s\n' "$p95"
    } | tee "${out%.csv}.summary.txt"
}

main() {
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
            --duration)
                duration_h=${2:?}
                shift 2
                ;;
            --interval)
                interval_s=${2:?}
                shift 2
                ;;
            --out)
                out=${2:?}
                shift 2
                ;;
            --probe-every)
                probe_every=${2:?}
                shift 2
                ;;
            --self-chat)
                self_chat=${2:?}
                shift 2
                ;;
            --unit)
                unit=${2:?}
                shift 2
                ;;
            --help | -h)
                usage
                exit 0
                ;;
            *) die "unknown option: $1" ;;
        esac
    done
    [[ "$probe_every" =~ ^(0|[1-9][0-9]*)$ ]] || die "invalid --probe-every"
    [[ "$probe_every" == 0 || -n "$self_chat" ]] || die "probes require an explicit --self-chat"
    require_command curl
    require_command jq
    require_command python3
    require_command journalctl
    require_command awk
    root=$(realpath -m -- "$root")
    [[ -r "$root/home/.oicq/bot.token" ]] || die "no bridge token at $root/home/.oicq/bot.token"
    if [[ -z "$out" ]]; then
        mkdir -p -- "$root/logs"
        out="$root/logs/soak-$(date +%Y%m%dT%H%M%S).csv"
    fi

    start_epoch=$(now)
    local total_s end_epoch
    total_s=$(awk -v h="$duration_h" 'BEGIN { printf "%d", h * 3600 }')
    end_epoch=$((start_epoch + total_s))

    printf '%s\n' 'ts,epoch,elapsed_s,uptime_s,bot_rss_kb,qq_rss_kb,xvfb_rss_kb,store_bytes,identity_bytes,state_bytes,healthz_ok,login,bridge_cursor,bridge_events,dropped,connections,store_messages,store_dups,store_gaps,reconnects,msgs_total,actions_total,failed_total,last_event_age_ms,login_flips,probe_ms,probe_dups' >"$out"

    trap 'summary; exit 0' INT TERM

    printf '%s\n' "$(color_text "$STYLE_TITLE" "soak") root=$root duration=${duration_h}h interval=${interval_s}s csv=$out"
    local i=0 sample_t0 sleep_for prefix probe
    while (($(now) < end_epoch)); do
        i=$((i + 1))
        sample_t0=$(now)
        prefix=$(sample_prefix)
        probe=",,"
        if ((probe_every > 0 && i % probe_every == 1)); then
            probe=$(probe_roundtrip "soak-probe $(date +%H%M%S) $$-$i")
        fi
        printf '%s%s\n' "$prefix" "$probe" >>"$out"
        sleep_for=$((interval_s - ($(now) - sample_t0)))
        ((sleep_for > 0)) && sleep "$sleep_for"
        if ((i % 30 == 0)); then
            printf '  %s samples, %ss elapsed\n' "$i" "$(($(now) - start_epoch))"
        fi
    done
    summary
    printf '%s\n' "$(color_text "$STYLE_SUCCESS" "soak finished")"
}

main "$@"
