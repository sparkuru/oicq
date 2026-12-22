"""Offline simulation of the one-time inbound reply guard.

Run inside the existing isolated Kisara image without network:

    PYTHONPATH=/opt/oicq python -B - < reply-guard-test.py

Every input is synthetic: the permit is a temporary JSON file, the upstream
handler is a stub, and no settings, QQ connection, network or production state
is used. The real GuardedAdapter._process_event, permit parser and matcher are
exercised.
"""

import asyncio
import json
import logging
import os
import signal
import sys
import tempfile
import time
from pathlib import Path

from guarded_news import GuardedAdapter
from kisara.bot.adapters.onebot_v11 import OneBotV11Adapter

SENDER = "10001"
OTHER_SENDER = "10002"
GROUP = "30001"
OTHER_GROUP = "30002"
PRIVATE = "10001"
TEXT = "/export-img"
QUOTED = "40001"
PASSED = []


class CheckFailure(Exception):
    """A named expectation did not hold."""


class AlarmTimeout(Exception):
    """The guarded open did not return before the alarm."""


def raise_alarm(signum, frame):
    """Interrupt a blocking call so a regression fails instead of hanging."""

    raise AlarmTimeout("guarded open blocked")


async def with_alarm(awaitable, seconds):
    """Await one call under a wall-clock alarm when the platform supports it."""

    if not hasattr(signal, "setitimer"):
        return await awaitable
    previous = signal.signal(signal.SIGALRM, raise_alarm)
    signal.setitimer(signal.ITIMER_REAL, seconds)
    try:
        return await awaitable
    finally:
        signal.setitimer(signal.ITIMER_REAL, 0)
        signal.signal(signal.SIGALRM, previous)


def check(condition, label):
    """Record one passing expectation or stop with its label."""

    if not condition:
        raise CheckFailure(label)
    PASSED.append(label)


class Event:
    """Synthetic message event with the documented string fields."""

    def __init__(self, text=TEXT, sender=SENDER, kind="group",
                 conversation=GROUP, quoted=QUOTED):
        self.conversation_kind = kind
        self.sender_id = sender
        self.conversation_id = conversation
        self.text = text
        self.reply_context = {} if quoted is None else {"quoted_message_id": quoted}


class Upstream:
    """Stub replacing OneBotV11Adapter._process_event during one scenario."""

    def __init__(self):
        self.events = []
        self.started = asyncio.Event()
        self.release = asyncio.Event()
        self.block = False
        self.failure = None

    async def __call__(self, event):
        self.events.append(event)
        self.started.set()
        if self.block:
            await self.release.wait()
        if self.failure is not None:
            raise self.failure


class Guard:
    """Install the upstream stub on the real base class for one scenario."""

    def __init__(self, upstream):
        self.upstream = upstream
        self.previous = None

    def __enter__(self):
        self.previous = OneBotV11Adapter._process_event
        OneBotV11Adapter._process_event = self.upstream
        return self.upstream

    def __exit__(self, *exc_info):
        OneBotV11Adapter._process_event = self.previous
        return False


def make_adapter(root):
    """Build a bare guarded adapter with a temporary permit path."""

    adapter = GuardedAdapter.__new__(GuardedAdapter)
    adapter._reply_permit_path = str(Path(root) / "reply-permit.json")
    adapter._reply_guard_lock = None
    return adapter


def permit_payload(**overrides):
    """Valid permit fields, with optional per-case replacements."""

    payload = {
        "sender_id": SENDER,
        "conversation_kind": "group",
        "conversation_id": GROUP,
        "text": TEXT,
        "expires_at": time.time() + 60,
    }
    payload.update(overrides)
    return payload


def write_permit(path, **overrides):
    """Write one JSON permit and return its path."""

    Path(path).write_text(json.dumps(permit_payload(**overrides)), encoding="utf-8")
    return Path(path)


async def simulate(root):
    """Run every guard scenario against one temporary directory."""

    path = Path(root) / "reply-permit.json"
    adapter = make_adapter(root)

    # Default off: without a permit no message reaches upstream.
    upstream = Upstream()
    with Guard(upstream):
        await adapter._process_event(Event())
    check(upstream.events == [], "default_off_drops_message")
    check(not path.exists(), "default_off_without_permit")

    # One matching permit admits one event. The peer's answer repeats the same
    # instruction and is dropped, so the two ends cannot answer each other.
    write_permit(path)
    upstream = Upstream()
    with Guard(upstream):
        await adapter._process_event(Event())
        await adapter._process_event(Event())
    check(len(upstream.events) == 1, "mutual_answer_single_entry")
    check(not path.exists(), "mutual_answer_permit_consumed")

    # Wrong sender, group, kind or text never consumes the permit, and the
    # exact event still enters afterwards.
    write_permit(path)
    upstream = Upstream()
    with Guard(upstream):
        await adapter._process_event(Event(sender=OTHER_SENDER))
        check(path.exists(), "wrong_sender_keeps_permit")
        await adapter._process_event(Event(conversation=OTHER_GROUP))
        check(path.exists(), "wrong_group_keeps_permit")
        await adapter._process_event(Event(kind="private", conversation=PRIVATE))
        check(path.exists(), "wrong_kind_keeps_permit")
        await adapter._process_event(Event(text="/help"))
        check(path.exists(), "wrong_text_keeps_permit")
        await adapter._process_event(Event())
    check(len(upstream.events) == 1, "wrong_targets_only_correct_enters")

    # /export-img needs a usable quoted message id.
    write_permit(path)
    upstream = Upstream()
    with Guard(upstream):
        await adapter._process_event(Event(quoted=None))
        check(path.exists(), "export_without_quote_keeps_permit")
        await adapter._process_event(Event(quoted="0"))
        check(path.exists(), "export_zero_quote_keeps_permit")
        await adapter._process_event(Event(quoted="abc"))
        check(path.exists(), "export_text_quote_keeps_permit")
        await adapter._process_event(Event(quoted="-1"))
        check(path.exists(), "export_negative_quote_keeps_permit")
        await adapter._process_event(Event(quoted=QUOTED))
    check(len(upstream.events) == 1, "export_with_quote_enters")

    # A non-export instruction does not need a quote.
    write_permit(path, text="/help")
    upstream = Upstream()
    with Guard(upstream):
        await adapter._process_event(Event(text="/help", quoted=None))
    check(len(upstream.events) == 1, "non_export_without_quote_enters")
    check(not path.exists(), "non_export_permit_consumed")

    # Private conversations match when the permit says so.
    write_permit(path, conversation_kind="private", conversation_id=PRIVATE)
    upstream = Upstream()
    with Guard(upstream):
        await adapter._process_event(Event(kind="private", conversation=PRIVATE))
    check(len(upstream.events) == 1, "private_permit_matches")

    # Concurrency: two events race for one permit, only the first enters, and
    # the file is already gone while its upstream handler is still blocked.
    write_permit(path)
    upstream = Upstream()
    upstream.block = True
    with Guard(upstream):
        first = asyncio.ensure_future(adapter._process_event(Event()))
        await asyncio.wait_for(upstream.started.wait(), timeout=5)
        check(not path.exists(), "consume_before_upstream")
        second = asyncio.ensure_future(adapter._process_event(Event()))
        await asyncio.wait_for(second, timeout=5)
        check(len(upstream.events) == 1, "concurrent_single_entry")
        upstream.release.set()
        await asyncio.wait_for(first, timeout=5)
    check(len(upstream.events) == 1, "concurrent_single_handler")

    # An upstream failure does not refund the consumed permit.
    write_permit(path)
    upstream = Upstream()
    upstream.failure = RuntimeError("simulated upstream failure")
    with Guard(upstream):
        try:
            await adapter._process_event(Event())
        except RuntimeError:
            pass
        else:
            raise CheckFailure("upstream_exception_not_propagated")
        check(not path.exists(), "exception_permit_not_refunded")
        await adapter._process_event(Event())
    check(len(upstream.events) == 1, "exception_no_second_entry")

    # Expired permits are rejected and removed.
    write_permit(path, expires_at=time.time() - 1)
    upstream = Upstream()
    with Guard(upstream):
        await adapter._process_event(Event())
    check(upstream.events == [], "expired_dropped")
    check(not path.exists(), "expired_removed")

    # Every malformed, unsafe or over-long permit is rejected without being
    # consumed.
    missing = permit_payload()
    del missing["text"]
    invalid = [
        ("malformed_json", "not json"),
        ("not_an_object", "[]"),
        ("missing_field", json.dumps(missing)),
        ("extra_field", json.dumps(permit_payload(extra="value"))),
        ("bad_kind", json.dumps(permit_payload(conversation_kind="channel"))),
        ("kind_array", json.dumps(permit_payload(conversation_kind=["group"]))),
        ("bool_expiry", json.dumps(permit_payload(expires_at=True))),
        ("huge_expiry", json.dumps(permit_payload(expires_at=10 ** 400))),
        ("deep_json", "[" * 2000 + "]" * 2000),
        ("ttl_over_limit", json.dumps(permit_payload(expires_at=time.time() + 121))),
        ("empty_text", json.dumps(permit_payload(text=""))),
        ("numeric_sender", json.dumps(permit_payload(sender_id=10001))),
        ("link_text", json.dumps(permit_payload(text="open https://example.com"))),
        ("control_text", json.dumps(permit_payload(text="/export-img\nnext"))),
        ("oversized", "x" * 5000),
    ]
    for label, raw in invalid:
        path.write_text(raw, encoding="utf-8")
        upstream = Upstream()
        with Guard(upstream):
            await adapter._process_event(Event())
        check(upstream.events == [], "invalid_" + label + "_rejected")
        check(path.exists(), "invalid_" + label + "_not_consumed")

    # A permit writable by group or others is rejected as well.
    write_permit(path)
    os.chmod(path, 0o666)
    upstream = Upstream()
    with Guard(upstream):
        await adapter._process_event(Event())
    check(upstream.events == [], "writable_permit_rejected")
    check(path.exists(), "writable_permit_not_consumed")

    # A link at the permit path is never followed or consumed.
    target = Path(root) / "permit-target.json"
    write_permit(target)
    path.unlink()
    os.symlink(target, path)
    upstream = Upstream()
    with Guard(upstream):
        await adapter._process_event(Event())
    check(upstream.events == [], "symlink_rejected")
    check(path.is_symlink() and target.exists(), "symlink_target_kept")
    path.unlink()

    # A second hard link is rejected; the file is not consumed.
    target = Path(root) / "hard-target.json"
    write_permit(target)
    os.link(target, path)
    upstream = Upstream()
    with Guard(upstream):
        await adapter._process_event(Event())
    check(upstream.events == [], "hardlink_rejected")
    check(path.exists() and target.exists(), "hardlink_kept")
    path.unlink()
    target.unlink()

    # A FIFO cannot block the open: O_NONBLOCK returns at once and the
    # non-regular file is rejected.
    os.mkfifo(path)
    upstream = Upstream()
    with Guard(upstream):
        try:
            await with_alarm(adapter._process_event(Event()), 5)
        except AlarmTimeout:
            raise CheckFailure("fifo_open_blocks")
    check(upstream.events == [], "fifo_rejected")
    path.unlink()

    # The upstream handler only receives MessageEvent, so a malformed shape is
    # rejected instead of being forwarded.
    class MetaEvent:
        pass

    upstream = Upstream()
    with Guard(upstream):
        await adapter._process_event(MetaEvent())
        await adapter._process_event(Event(sender=10001))
        await adapter._process_event(Event(text=None))
    check(upstream.events == [], "shape_error_rejected")

    # The guard never logs permit or message content.
    collected = []

    class Collector(logging.Handler):
        def emit(self, record):
            collected.append(record.getMessage())

    logger = logging.getLogger("kisara.onebot")
    handler = Collector()
    logger.addHandler(handler)
    previous_level = logger.level
    logger.setLevel(logging.DEBUG)
    marker = "UNIQUE-INSTRUCTION-MARKER"
    try:
        write_permit(path, text=marker)
        upstream = Upstream()
        with Guard(upstream):
            await adapter._process_event(Event(text=marker, quoted=None))
        check(len(upstream.events) == 1, "logged_case_enters")
    finally:
        logger.removeHandler(handler)
        logger.setLevel(previous_level)
    check(not any(marker in message for message in collected),
          "content_not_logged")

    return {
        "default_off": {"entries": 0},
        "mutual_answer": {"entries": 1},
        "mistargeted": {"entries": 0, "permit_kept": True},
        "quote": {
            "without_quote": 0, "zero_quote": 0, "text_quote": 0, "with_quote": 1,
        },
        "concurrency": {"entries": 1, "consume_before_upstream": True},
        "exception": {"entries": 1, "refunded": False},
        "expiry": {"entries": 0, "removed": True},
        "invalid": {"rejected": len(invalid), "consumed": 0},
        "writable_permit": {"rejected": True},
        "symlink": {"rejected": True},
        "hardlink": {"rejected": True},
        "fifo": {"rejected": True},
        "shape_error": {"forwarded": 0},
        "logging": {"content_recorded": False},
    }


def main():
    """Run the simulation and print one machine-readable result."""

    try:
        with tempfile.TemporaryDirectory(prefix="reply-guard-") as directory:
            result = asyncio.run(simulate(Path(directory)))
    except CheckFailure as error:
        print(json.dumps({"ok": False, "failed": str(error), "passed": PASSED}))
        return 1
    except Exception as error:
        print(json.dumps({
            "ok": False,
            "error": type(error).__name__,
            "message": str(error),
            "passed": PASSED,
        }))
        return 1
    print(json.dumps({
        "ok": True,
        "mode": "offline-reply-guard-simulation",
        "checks": PASSED,
        "result": result,
        "simulated": [
            "OneBot upstream _process_event",
            "one-time permit file",
            "synthetic message events",
        ],
        "not_exercised": [
            "real WebSocket",
            "real QQ auto-answer",
            "real Settings authorization",
        ],
    }, ensure_ascii=False, sort_keys=True))
    return 0


if __name__ == "__main__":
    sys.exit(main())
