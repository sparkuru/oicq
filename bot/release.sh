#!/usr/bin/env bash
# Package the OneBot front-end as a versioned tarball with a checksum.
#
#   bot/release.sh                 -> dist/oicq-onebot-<ver>-linux-<arch>.tar.gz
#   bot/release.sh --out /tmp/rel  -> same, into another directory
#
# The tarball carries only what a deployed front-end needs: src/, test/,
# package.json, package-lock.json, config.example.json, the deploy directory and
# the README. node_modules is not shipped: `npm ci` reproduces it exactly,
# because ws is pinned to a single version in package.json + lock.
set -Eeuo pipefail

SCRIPT_DIR=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)
readonly SCRIPT_DIR
REPO_ROOT=$(dirname -- "$SCRIPT_DIR")
readonly REPO_ROOT

out_dir=$REPO_ROOT/dist
sign=false
stage=""

die() {
    printf 'Error: %s\n' "$*" >&2
    exit 2
}

usage() {
    cat >&2 <<'EOF'
Usage: bot/release.sh [--out DIR] [--sign]

  --out DIR   output directory (default <repo>/dist)
  --sign      also write a detached sha256 file per artifact
EOF
}

main() {
    while [[ $# -gt 0 ]]; do
        case "$1" in
            --out)
                out_dir=${2:?}
                shift 2
                ;;
            --sign)
                sign=true
                shift
                ;;
            --help | -h)
                usage
                exit 0
                ;;
            *) die "unknown option: $1" ;;
        esac
    done
    command -v tar >/dev/null 2>&1 || die "tar is required"
    command -v sha256sum >/dev/null 2>&1 || die "sha256sum is required"

    local version arch name
    version=$(node -p 'require(process.argv[1]).version' "$SCRIPT_DIR/package.json")
    arch=$(uname -m)
    name="oicq-onebot-${version}-linux-${arch}"
    mkdir -p -- "$out_dir"
    stage=$(mktemp -d "${TMPDIR:-/tmp}/oicq-onebot-release.XXXXXXXXXX")
    trap '[[ -n "${stage:-}" ]] && rm -rf -- "$stage"' EXIT

    mkdir -p -- "$stage/$name"
    local item
    for item in src test deploy README.md package.json package-lock.json config.example.json; do
        [[ -e "$SCRIPT_DIR/$item" ]] || die "missing $item in $SCRIPT_DIR"
        cp -a -- "$SCRIPT_DIR/$item" "$stage/$name/"
    done
    # node_modules must never be copied by accident (cp -a of a dir that has it).
    rm -rf -- "$stage/$name/test/node_modules"

    tar -C "$stage" -czf "$out_dir/$name.tar.gz" "$name"
    (cd -- "$out_dir" && sha256sum -- "$name.tar.gz") | tee "$out_dir/$name.tar.gz.sha256"
    if $sign; then
        cp -- "$out_dir/$name.tar.gz.sha256" "$out_dir/$name.tar.gz.sha256.detached"
    fi
    printf 'artifact: %s\n' "$out_dir/$name.tar.gz"
}

main "$@"
