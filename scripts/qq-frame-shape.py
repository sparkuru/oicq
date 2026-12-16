#!/usr/bin/env python3
"""Summarise kernel frame captures into a version-keyed shape report.

The upgrade contract (see archive/bot/compat.md) needs one question answered
fast: *did the frame shape change between two QQ builds?* Reading 1600 JSONL
lines by hand is how that question gets answered wrongly. This reduces a capture
set to the facts the parser actually depends on — channel names, envelope keys,
`type` / `cmdType` / `promiseStatue` vocabularies, the `cmdName` and `eventName`
sets, and the payload key set per command — then diffs two of those reports.

    qq-frame-shape.py --capture DIR [--newer-than STAMP] [-o shape.json]
    qq-frame-shape.py --capture DIR1 --compare shape-a.json [-o shape-b.json]

Exit status is 0 even when shapes differ (a diff is data, not an error); the
`--strict` flag turns "structural difference" into exit 3 so a check script can
gate on it. Credential-shaped keys never appear here: the capture layer redacts
by key before writing.
"""

from __future__ import annotations

import argparse
import json
import os
import sys
from collections import Counter, defaultdict
from pathlib import Path

ENVELOPE_KEYS = (
    "dir", "ts", "seq", "channel", "senderId", "targetId", "cmdName", "cmdType",
    "eventName", "callbackId", "payloadBytes", "payload",
)

# Commands whose payload the send/receive path depends on. Kept separate from
# the generic key-set diff so a change here is called out by name.
WATCHED = (
    "nodeIKernelMsgService/sendMsg",
    "nodeIKernelMsgService/getMsgsIncludeSelf",
    "nodeIKernelMsgService/getAioFirstViewLatestMsgs",
    "nodeIKernelGroupService/getMemberList",
    "nodeIKernelGroupService/getNextMemberList",
    "nodeIKernelGroupService/getGroupList",
    "nodeIKernelBuddyService/getBuddyList",
    "nodeIKernelLoginService/getQRCodePicture",
    "nodeIKernelLoginService/getLoginList",
    "nodeIKernelLoginService/quickLoginWithUin",
)


def shape_of(value, depth=0):
    """A structural sketch: keys and types, never values."""
    if depth > 3:
        return "..."
    if isinstance(value, dict):
        return {k: shape_of(v, depth + 1) for k, v in sorted(value.items())}
    if isinstance(value, list):
        if not value:
            return []
        return [shape_of(value[0], depth + 1)]
    if isinstance(value, bool):
        return "bool"
    if isinstance(value, (int, float)):
        return "number"
    if value is None:
        return "null"
    text = str(value)
    # Frame field values that matter are short tags ("request", "invoke"); long
    # values are data (uuids, message text) and are summarised, not copied.
    return text if len(text) <= 24 else f"string[{len(text)}]"


def add_keys(bucket, record):
    for key in record:
        bucket[key] += 1


def summarize(files):
    up_type = Counter()
    up_cmd = Counter()
    up_cmdtype = Counter()
    up_event = Counter()
    down_status = Counter()
    down_channel = Counter()
    channels = set()
    env_keys = {"up": Counter(), "down": Counter()}
    payload_shape = defaultdict(dict)
    arg_counts = Counter()
    rpc_down = 0
    parse_errors = 0
    frames = 0

    for path in files:
        with path.open("r", encoding="utf-8", errors="replace") as handle:
            for line in handle:
                line = line.strip()
                if not line:
                    continue
                try:
                    record = json.loads(line)
                except json.JSONDecodeError:
                    parse_errors += 1
                    continue
                if not isinstance(record, dict):
                    parse_errors += 1
                    continue
                frames += 1
                direction = record.get("dir")
                keys = env_keys.get(direction)
                if keys is not None:
                    add_keys(keys, record)
                if record.get("channel"):
                    channels.add(str(record["channel"]))
                payload = record.get("payload")
                if direction == "up":
                    if record.get("frameType"):
                        up_type[str(record["frameType"])] += 1
                    if record.get("cmdType"):
                        up_cmdtype[str(record["cmdType"])] += 1
                    if record.get("eventName"):
                        up_event[str(record["eventName"])] += 1
                    name = str(record.get("cmdName") or "")
                    if name:
                        up_cmd[name] += 1
                        if isinstance(payload, list):
                            arg_counts[f"{name}#{len(payload)}"] += 1
                        if name not in payload_shape or not payload_shape[name]:
                            payload_shape[name] = shape_of(payload)
                elif direction == "down":
                    channel = str(record.get("channel") or "?")
                    down_channel[channel] += 1
                    if record.get("promiseStatue"):
                        down_status[str(record["promiseStatue"])] += 1
                    if record.get("callbackId"):
                        rpc_down += 1
                        if channel not in payload_shape or not payload_shape[channel]:
                            payload_shape[f"down:{channel}"] = shape_of(payload)

    return {
        "files": [p.name for p in files],
        "bytes": sum(p.stat().st_size for p in files),
        "frames": frames,
        "parse_errors": parse_errors,
        "channels": sorted(channels),
        "up": {
            "frameType": dict(sorted(up_type.items())),
            "cmdType": dict(sorted(up_cmdtype.items())),
            "eventName": dict(sorted(up_event.items())),
            "cmds": dict(sorted(up_cmd.items())),
            "envelope_keys": dict(sorted(env_keys["up"].items())),
        },
        "down": {
            "channels": dict(sorted(down_channel.items())),
            "promiseStatue": dict(sorted(down_status.items())),
            "rpc_frames": rpc_down,
            "envelope_keys": dict(sorted(env_keys["down"].items())),
        },
        "watched": {name: payload_shape.get(name, {}) for name in WATCHED if payload_shape.get(name)},
        "arg_counts": dict(sorted(arg_counts.items())),
    }


def walk(path, out, prefix=""):
    if isinstance(path, dict):
        for key, value in path.items():
            walk(value, out, f"{prefix}.{key}" if prefix else key)
    elif isinstance(path, list):
        walk(path[0] if path else None, out, f"{prefix}[]")
    else:
        out[prefix] = path


def diff_shapes(left, right, left_name, right_name):
    """Structural differences, classed by what a maintainer has to do about it."""
    findings = []

    def add(kind, where, detail):
        findings.append({"kind": kind, "where": where, "detail": detail})

    if left.get("channels") != right.get("channels"):
        only_left = sorted(set(left.get("channels", [])) - set(right.get("channels", [])))
        only_right = sorted(set(right.get("channels", [])) - set(left.get("channels", [])))
        add("envelope", "channel", {left_name: only_left, right_name: only_right})

    for direction in ("up", "down"):
        section_left = left.get(direction, {})
        section_right = right.get(direction, {})
        for field in ("frameType", "cmdType", "promiseStatue", "eventName", "channels"):
            a = section_left.get(field, {})
            b = section_right.get(field, {})
            if not a and not b:
                continue
            if set(a) != set(b):
                add("envelope", f"{direction}.{field}", {
                    f"only_{left_name}": sorted(set(a) - set(b)),
                    f"only_{right_name}": sorted(set(b) - set(a)),
                })
        for field in ("cmds",):
            a = section_left.get(field, {})
            b = section_right.get(field, {})
            if field == "cmds" and not (a or b):
                continue
            if field == "events" and not (a or b):
                continue
            only_a = sorted(set(a) - set(b))
            only_b = sorted(set(b) - set(a))
            if only_a or only_b:
                add("vocabulary", f"{direction}.{field}", {
                    f"only_{left_name}": only_a[:40],
                    f"only_{right_name}": only_b[:40],
                    f"count_{left_name}": len(a),
                    f"count_{right_name}": len(b),
                })

    left_watched = left.get("watched", {})
    right_watched = right.get("watched", {})
    for name in sorted(set(left_watched) | set(right_watched)):
        a = left_watched.get(name)
        b = right_watched.get(name)
        if a is None:
            add("payload", name, {"detail": f"not captured in {left_name}"})
            continue
        if b is None:
            add("payload", name, {"detail": f"not captured in {right_name}"})
            continue
        flat_a, flat_b = {}, {}
        walk(a, flat_a)
        walk(b, flat_b)
        changed = {}
        for key in sorted(set(flat_a) | set(flat_b)):
            if flat_a.get(key) != flat_b.get(key):
                changed[key] = {left_name: flat_a.get(key), right_name: flat_b.get(key)}
        if changed:
            add("payload", name, changed)

    return findings


def newest_captures(directory: Path, newer_than: float | None, limit: int):
    files = sorted(
        (p for p in directory.glob("*.jsonl") if p.is_file()),
        key=lambda p: p.stat().st_mtime,
    )
    if newer_than is not None:
        files = [p for p in files if p.stat().st_mtime >= newer_than]
    return files[-limit:]


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--capture", required=True, help="capture directory")
    parser.add_argument("--newer-than", type=float, default=None, help="only files with mtime >= this epoch second")
    parser.add_argument("--limit", type=int, default=6, help="newest N capture files (default 6)")
    parser.add_argument("--compare", help="another shape report to diff against")
    parser.add_argument("--label", default=None, help="name used for this shape in the diff")
    parser.add_argument("-o", "--output", help="write the shape report here")
    parser.add_argument("--strict", action="store_true", help="exit 3 when the shapes differ")
    parser.add_argument("--explain", action="append", default=[], help="print the payload shape of one cmdName")
    args = parser.parse_args(argv)

    directory = Path(args.capture)
    if not directory.is_dir():
        print(f"no such capture directory: {directory}", file=sys.stderr)
        return 2
    files = newest_captures(directory, args.newer_than, args.limit)
    if not files:
        print(f"no capture files under {directory}"
              + (f" newer than {args.newer_than}" if args.newer_than else ""), file=sys.stderr)
        return 2

    shape = summarize(files)
    label = args.label or directory.name
    report = {"label": label, "capture": str(directory), "shape": shape}
    if args.output:
        Path(args.output).write_text(json.dumps(report, indent=2, sort_keys=False) + "\n", encoding="utf-8")

    for name in args.explain:
        print(json.dumps({name: shape["watched"].get(name, "not captured")}, indent=2))

    if args.compare:
        other = json.loads(Path(args.compare).read_text(encoding="utf-8"))
        findings = diff_shapes(other["shape"], shape, other.get("label", "left"), label)
        report["findings"] = findings
        if args.output:
            Path(args.output).write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
        if not findings:
            print(f"frame shape: identical ({other.get('label')} vs {label}); "
                  f"{other['shape']['frames']} vs {shape['frames']} frames")
        else:
            print(f"frame shape: {len(findings)} difference(s) ({other.get('label')} vs {label})")
            for finding in findings:
                print(f"- [{finding['kind']}] {finding['where']}: "
                      + json.dumps(finding["detail"], ensure_ascii=False))
        if args.strict and findings:
            return 3
        return 0

    print(json.dumps(shape, indent=2, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
