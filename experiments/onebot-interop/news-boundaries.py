"""Offline simulation of daily-news delivery boundaries.

Run inside the existing isolated Kisara image without network:

    docker exec -i kisara-oicq-local-kisara-1 python -B - < news-boundaries.py

Every input is synthetic: Settings is constructed directly (no environment,
no config files), storage is a temporary SQLite directory, the adapter module's
clock and asyncio.sleep are patched, and _request is a fake. The real
OneBotV11Adapter._run_daily_news loop and the real NewsDeliveryStore are used.
No QQ connection, no network, no production state, no business changes.
"""

import asyncio
import json
import logging
import sys
import tempfile
from datetime import datetime, timedelta, timezone
from pathlib import Path

import kisara.bot.adapters.onebot_v11 as adapter_module
from kisara.bot.adapters.onebot_v11 import OneBotError, OneBotV11Adapter
from kisara.bot.contracts import OutgoingMessage
from kisara.config import Settings
from kisara.infrastructure.persistence.news_delivery import NewsDeliveryStore

ZONE = timezone(timedelta(hours=8))
USER = "10001"
HOUR = 10
MINUTE = 30
RETRY_SECONDS = 60
PASSED = []


class CheckFailure(Exception):
    """A named expectation did not hold."""


def check(condition, label):
    """Record one passing expectation or stop with its label."""

    if not condition:
        raise CheckFailure(label)
    PASSED.append(label)


class Clock:
    """A single mutable aware datetime shared by the patched adapter module."""

    def __init__(self, value):
        self.now = value


class ClockDatetime(datetime):
    """datetime whose now() follows the test clock; other behavior is real."""

    clock = None

    @classmethod
    def now(cls, tz=None):
        value = cls.clock.now
        return value if tz is None else value.astimezone(tz)


class LoopAsyncio:
    """Delegate to asyncio while replacing sleep with clock advancement.

    After max_sleeps advances, the next sleep stops the adapter loop, so each
    scenario ends deterministically at a connection or retry boundary.
    """

    def __init__(self, adapter, clock, max_sleeps):
        self.adapter = adapter
        self.clock = clock
        self.max_sleeps = max_sleeps
        self.sleeps = 0

    def __getattr__(self, name):
        return getattr(asyncio, name)

    async def sleep(self, seconds, *args, **kwargs):
        if self.sleeps >= self.max_sleeps:
            self.adapter._stop_requested = True
            await asyncio.sleep(0)
            return
        self.sleeps += 1
        self.clock.now = self.clock.now + timedelta(seconds=seconds)
        await asyncio.sleep(0)


class Transport:
    """Fake _request that records submissions and simulates loss."""

    def __init__(self):
        self.calls = []
        self.outcomes = []

    async def __call__(self, action, params, timeout_seconds=None, stream_handler=None):
        self.calls.append((action, dict(params)))
        outcome = self.outcomes.pop(0) if self.outcomes else "ok"
        if outcome == "unknown":
            raise OneBotError("simulated loss after submit", uncertain=True)
        return {"status": "ok", "retcode": 0, "data": {"message_id": "1"}}


class BriefFactory:
    """Synthetic brief whose text identifies the current simulated day."""

    def __init__(self, clock):
        self.clock = clock
        self.texts = []

    def __call__(self):
        text = "synthetic brief " + self.clock.now.date().isoformat()
        self.texts.append(text)
        return OutgoingMessage(text)


def make_adapter(state_dir, factory):
    """Build the real adapter with synthetic settings and real SQLite store."""

    settings = Settings(
        engine="onebot",
        instance_id="p14n-simulation",
        allowed_users=frozenset({USER}),
        groups_enabled=False,
        allowed_groups=frozenset(),
        onebot_ws_url="ws://127.0.0.1:1",
        onebot_access_token="simulated-not-used",
        news_push_enabled=True,
        news_push_users=frozenset({USER}),
        news_push_hour=HOUR,
        news_push_minute=MINUTE,
        news_push_retry_seconds=RETRY_SECONDS,
        state_dir=str(state_dir),
    )
    return OneBotV11Adapter(
        settings,
        lambda event: None,
        daily_news_factory=factory,
        delivery_store=NewsDeliveryStore(str(state_dir)),
    )


async def run_loop(adapter, clock, max_sleeps):
    """Run the real daily-news loop under the patched clock and sleep."""

    shim = LoopAsyncio(adapter, clock, max_sleeps)
    previous_datetime = adapter_module.datetime
    previous_asyncio = adapter_module.asyncio
    ClockDatetime.clock = clock
    adapter_module.datetime = ClockDatetime
    adapter_module.asyncio = shim
    try:
        await asyncio.wait_for(adapter._run_daily_news(), timeout=10)
    finally:
        adapter_module.datetime = previous_datetime
        adapter_module.asyncio = previous_asyncio
    return shim.sleeps


async def check_no_transport(adapter):
    """Prove the untouched real _request fails before any network access."""

    try:
        await OneBotV11Adapter._request(adapter, "send_private_msg", {})
    except OneBotError as error:
        check(error.uncertain is False, "no_transport")
    else:
        raise CheckFailure("real_transport_available")


def brief_text(day):
    return "synthetic brief " + day


async def simulate(root):
    """Run all scenarios sequentially against one temporary state directory."""

    # Same day: one recorded send, then a new adapter/store instance skips it.
    clock = Clock(datetime(2026, 1, 5, HOUR, MINUTE, tzinfo=ZONE))
    transport = Transport()
    factory = BriefFactory(clock)
    adapter = make_adapter(root, factory)
    await check_no_transport(adapter)
    adapter._request = transport
    await run_loop(adapter, clock, 0)
    check(len(transport.calls) == 1, "same_day_first_send")
    action, params = transport.calls[0]
    check(action == "send_private_msg" and params["user_id"] == int(USER), "same_day_target")
    check(params["message"] == [{"type": "text", "data": {"text": brief_text("2026-01-05")}}],
          "same_day_content")
    check(adapter._delivery_store.was_private_sent("2026-01-05", USER), "same_day_recorded")
    check(adapter._websocket is None, "websocket_absent")

    reconnect_transport = Transport()
    reconnect_factory = BriefFactory(clock)
    reconnect = make_adapter(root, reconnect_factory)
    reconnect._request = reconnect_transport
    await run_loop(reconnect, clock, 0)
    check(not reconnect_transport.calls and not reconnect_factory.texts,
          "same_day_reconnect_skips")
    check(reconnect._delivery_store.was_private_sent("2026-01-05", USER),
          "same_day_reconnect_record")

    # Cross day: day 6 was never delivered; day 7 sends only day 7.
    clock.now = datetime(2026, 1, 7, HOUR, MINUTE, tzinfo=ZONE)
    next_transport = Transport()
    next_factory = BriefFactory(clock)
    next_adapter = make_adapter(root, next_factory)
    next_adapter._request = next_transport
    await run_loop(next_adapter, clock, 0)
    check(len(next_transport.calls) == 1, "cross_day_single_send")
    check(next_factory.texts == [brief_text("2026-01-07")], "cross_day_today_only")
    check(next_adapter._delivery_store.was_private_sent("2026-01-07", USER),
          "cross_day_recorded")
    check(not next_adapter._delivery_store.was_private_sent("2026-01-06", USER),
          "cross_day_no_backfill")
    check(next_adapter._delivery_store.was_private_sent("2026-01-05", USER),
          "cross_day_keeps_history")

    # Unknown outcome: submitted but unrecorded, then reconnect resubmits.
    clock.now = datetime(2026, 1, 8, HOUR, MINUTE, tzinfo=ZONE)
    lost_transport = Transport()
    lost_transport.outcomes = ["unknown"]
    lost_factory = BriefFactory(clock)
    lost = make_adapter(root, lost_factory)
    lost._request = lost_transport
    await run_loop(lost, clock, 0)
    check(len(lost_transport.calls) == 1, "unknown_submitted_once")
    check(lost_factory.texts == [brief_text("2026-01-08")], "unknown_generated_once")
    check(not lost._delivery_store.was_private_sent("2026-01-08", USER),
          "unknown_not_recorded")

    repeat_transport = Transport()
    repeat_factory = BriefFactory(clock)
    repeat = make_adapter(root, repeat_factory)
    repeat._request = repeat_transport
    await run_loop(repeat, clock, 0)
    check(len(repeat_transport.calls) == 1, "reconnect_resends_once")
    check(repeat_transport.calls[0][1] == lost_transport.calls[0][1],
          "reconnect_identical_payload")
    check(repeat_factory.texts == [brief_text("2026-01-08")], "reconnect_regenerates")
    check(repeat._delivery_store.was_private_sent("2026-01-08", USER),
          "reconnect_then_recorded")

    # Same connection: one retry sleep also resubmits the unknown send.
    clock.now = datetime(2026, 1, 9, HOUR, MINUTE, tzinfo=ZONE)
    retry_transport = Transport()
    retry_transport.outcomes = ["unknown"]
    retry_factory = BriefFactory(clock)
    retry = make_adapter(root, retry_factory)
    retry._request = retry_transport
    sleeps = await run_loop(retry, clock, 1)
    check(sleeps == 1, "retry_slept_once")
    check(len(retry_transport.calls) == 2, "retry_resends")
    check(retry_transport.calls[0][1] == retry_transport.calls[1][1],
          "retry_identical_payload")
    check(len(retry_factory.texts) == 2, "retry_regenerates")
    check(retry._delivery_store.was_private_sent("2026-01-09", USER),
          "retry_then_recorded")

    return {
        "same_day": {"first_sends": 1, "reconnect_sends": 0},
        "cross_day": {"sent_day": "2026-01-07", "backfilled_day_06": False},
        "unknown_outcome": {
            "first_attempts": 1,
            "recorded_after_first": False,
            "reconnect_sends": 1,
            "identical_payload": True,
            "duplicate_risk": True,
        },
        "in_loop_retry": {"attempts": 2, "duplicate_risk": True},
    }


def main():
    """Run the simulation and print one machine-readable result."""

    logger = logging.getLogger("kisara.onebot")
    logger.addHandler(logging.NullHandler())
    logger.propagate = False
    try:
        with tempfile.TemporaryDirectory(prefix="p14n-news-") as directory:
            result = asyncio.run(simulate(Path(directory)))
    except CheckFailure as error:
        print(json.dumps({"ok": False, "failed": str(error), "passed": PASSED}))
        return 1
    except Exception as error:
        print(json.dumps({"ok": False, "error": type(error).__name__, "passed": PASSED}))
        return 1
    print(json.dumps({
        "ok": True,
        "mode": "offline-simulation",
        "checks": PASSED,
        "result": result,
        "simulated": ["clock", "asyncio.sleep", "OneBot transport", "settings", "storage"],
        "not_exercised": ["real WebSocket", "Settings.from_environment", "DailyNews rendering"],
    }, ensure_ascii=False, sort_keys=True))
    return 0


if __name__ == "__main__":
    sys.exit(main())
