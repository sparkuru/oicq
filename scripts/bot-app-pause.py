#!/usr/bin/env python3
"""Pause selected Linux application processes without stopping their systemd units.

Prepare a fresh state directory, schedule an independent 'resume' against it,
then pause. Resume also closes a prepared plan if the timer fires early.
Keep the directory and helper accessible until the timer has completed.
"""
import argparse
import fcntl
import hashlib
import json
import os
from pathlib import Path
import signal
import sys
import time
import traceback


class CLIStyle:
    @staticmethod
    def color(text: str, code: int = 36) -> str:
        return f"\033[{code}m{text}\033[0m" if sys.stderr.isatty() else text


def status(pid: int) -> tuple[str, str, int]:
    """Read state, start ticks and parent, allowing spaces and ')' in comm."""
    fields = Path(f"/proc/{pid}/stat").read_text().rsplit(")", 1)[1].split()
    return fields[0], fields[19], int(fields[1])


def identity(pid: int, argument: str = "") -> dict:
    """Require the same owner and a specific argv entry, without storing argv."""
    proc = Path(f"/proc/{pid}")
    if pid <= 1 or proc.stat().st_uid != os.getuid():
        raise ValueError(f"unsafe pid or uid for {pid}")
    argv = (proc / "cmdline").read_bytes()
    if not argv or (argument and os.fsencode(argument) not in argv.rstrip(b"\0").split(b"\0")):
        raise ValueError(f"command mismatch for {pid}")
    exe = (proc / "exe").stat()
    return dict(pid=pid, start=status(pid)[1], boot=Path("/proc/sys/kernel/random/boot_id").read_text().strip(),
                exe=[exe.st_dev, exe.st_ino], command=hashlib.sha256(argv).hexdigest())


def check_running(pid: int) -> None:
    """Do not suspend the caller or take ownership of an existing stop."""
    ancestor = os.getpid()
    while ancestor > 1:
        if ancestor == pid:
            raise ValueError(f"refusing caller or ancestor {pid}")
        ancestor = status(ancestor)[2]
    if status(pid)[0] not in ("S", "R", "I"):
        raise ValueError(f"not running or already stopped: {pid}")


def prepare(state: Path, targets: list) -> None:
    """Save a single-use plan only after all targets pass inspection."""
    rows = []
    for raw, argument in targets:
        pid = int(raw)
        if not argument or pid <= 1 or any(row["pid"] == pid for row in rows):
            raise ValueError("expected distinct positive application PIDs and nonempty arguments")
        check_running(pid)
        rows.append(identity(pid, argument))
    state.mkdir(mode=0o700)
    (state / "targets").write_text(json.dumps(rows))


def change(row: dict, pending: Path, stop: bool) -> None:
    """Pin the process before checking its identity and signalling it."""
    pid = row["pid"]
    fd = os.pidfd_open(pid)
    try:
        if identity(pid) != row:
            raise ValueError(f"identity changed for {pid}")
        if stop:
            check_running(pid)
            # A killed helper may leave a pending entry before SIGSTOP.
            pending.touch(exist_ok=False)
        signal.pidfd_send_signal(fd, signal.SIGSTOP if stop else signal.SIGCONT)
        deadline = time.monotonic() + 2
        while (status(pid)[0] == "T") != stop:
            if time.monotonic() > deadline:
                raise TimeoutError(f"state transition timeout for {pid}")
            time.sleep(0.02)
        signal.pidfd_send_signal(fd, 0)
        if not stop:
            pending.unlink()
    finally:
        os.close(fd)


def resume(state: Path, rows: list) -> None:
    """Attempt every pending target, retaining failures for a later retry."""
    errors = []
    for row in reversed(rows):
        pending = state / str(row["pid"])
        if not pending.exists():
            continue
        try:
            change(row, pending, False)
        except (OSError, ValueError) as error:
            errors.append(f"{row['pid']} {error}")
    if errors:
        raise RuntimeError(", ".join(errors))


def execute(state: Path, action: str) -> None:
    """Serialize pause and rollback, including a timer firing during pause."""
    if state.is_symlink() or state.stat().st_uid != os.getuid() or state.stat().st_mode & 0o077:
        raise ValueError("expected a private owned state directory")
    with (state / "targets").open() as stream:
        fcntl.flock(stream, fcntl.LOCK_EX)
        rows = json.load(stream)
        if action == "resume":
            if not (state / "closed").exists():
                (state / "closed").touch()
            return resume(state, rows)
        if (state / "closed").exists():
            raise ValueError("plan already used")
        (state / "closed").touch(exist_ok=False)
        try:
            for row in rows:
                change(row, state / str(row["pid"]), True)
        except BaseException:
            resume(state, rows)
            raise


def main() -> int:
    """Run a single maintenance action."""
    parser = argparse.ArgumentParser(description=CLIStyle.color(__doc__))
    parser.add_argument("--log", action="store_true", help="show tracebacks on failure")
    commands = parser.add_subparsers(dest="action", required=True)
    for action in ("prepare", "pause", "resume"):
        example = action + " ./plan" + (" --target 1234 app.py" if action == "prepare" else "")
        cmd = commands.add_parser(action, epilog=CLIStyle.color(f"Example: {example}. Use a fresh plan per maintenance."))
        cmd.add_argument("state", type=Path, help="private single-use state directory")
        if action == "prepare":
            cmd.add_argument("--target", nargs=2, metavar=("PID", "ARG"), action="append",
                             required=True, help="PID and one exact argv entry, repeat for each application")
    args = parser.parse_args()
    try:
        if not hasattr(os, "pidfd_open") or not hasattr(signal, "pidfd_send_signal"):
            raise RuntimeError("Linux pidfd and Python 3.9+ required")
        if args.action == "prepare":
            prepare(args.state, args.target)
        else:
            execute(args.state, args.action)
        return 0
    except Exception as error:
        if args.log:
            traceback.print_exc()
        sys.stderr.write(CLIStyle.color(f"{args.action} failed: {error}\n", 31))
        return 1


if __name__ == "__main__":
    sys.exit(main())
