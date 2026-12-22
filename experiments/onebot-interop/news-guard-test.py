"""Offline simulation of the guarded daily-news scheduler.

Run inside the existing isolated Kisara image without network:

    PYTHONPATH=/opt/oicq python -B - < news-guard-test.py

Every input is synthetic: Settings is constructed directly (no environment,
no config files), storage is a temporary SQLite directory, the guarded module's
clock and asyncio.sleep are patched, and _request is a fake. The real
GuardedAdapter, its shared claim table, and the real NewsDeliveryStore are
used. No QQ connection, no network, no production state, no business changes.
"""

import asyncio
import json
import logging
import sys
import tempfile
from datetime import datetime, timedelta, timezone
from pathlib import Path

import guarded_news
from guarded_news import GuardedAdapter
from kisara.bot.contracts import OutgoingMessage
from kisara.config import Settings
from kisara.infrastructure.persistence.news_delivery import NewsDeliveryStore

ZONE = timezone(timedelta(hours=8))
USER = "10001"
GROUP = "10001"
HOUR = 10
MINUTE = 30
RETRY_SECONDS = 60
SUCCESS_ID = 123
PASSED = []


class CheckFailure(Exception):
    """A named expectation did not hold."""


def check(condition, label):
    """Record one passing expectation or stop with its label."""

    if not condition:
        raise CheckFailure(label)
    PASSED.append(label)


class Clock:
    """A single mutable aware datetime shared by the patched guarded module."""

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

    After max_sleeps advances, the next sleep stops every adapter loop, so each
    scenario ends deterministically at a retry or next-day boundary.
    """

    def __init__(self, adapters, clock, max_sleeps):
        self.adapters = list(adapters)
        self.clock = clock
        self.max_sleeps = max_sleeps
        self.sleeps = 0

    def __getattr__(self, name):
        return getattr(asyncio, name)

    async def sleep(self, seconds, *args, **kwargs):
        if self.sleeps >= self.max_sleeps:
            for adapter in self.adapters:
                adapter._stop_requested = True
            await asyncio.sleep(0)
            return
        self.sleeps += 1
        self.clock.now = self.clock.now + timedelta(seconds=seconds)
        await asyncio.sleep(0)


class Transport:
    """Fake _request that records submissions and scripts the receipt."""

    def __init__(self, outcomes=None):
        self.calls = []
        self.outcomes = list(outcomes or [])
        self.started = asyncio.Event()
        self.release = asyncio.Event()

    async def __call__(self, action, params, *args, **kwargs):
        self.calls.append((action, dict(params)))
        self.started.set()
        outcome = self.outcomes.pop(0) if self.outcomes else "ok"
        if outcome == "timeout":
            raise asyncio.TimeoutError("simulated timeout")
        if outcome == "zero":
            return {
                "status": "ok",
                "retcode": 0,
                "data": {
                    "message_id": 0,
                    "confirmation": "unconfirmed",
                    "reason": "shared-writer",
                },
            }
        if outcome == "unconfirmed":
            return {
                "status": "ok",
                "retcode": 0,
                "data": {
                    "message_id": SUCCESS_ID,
                    "confirmation": "unconfirmed",
                    "reason": "shared-writer",
                },
            }
        if outcome == "block":
            await self.release.wait()
            return {"status": "ok", "retcode": 0, "data": {"message_id": SUCCESS_ID}}
        if callable(outcome):
            outcome(self, action, params)
        return {"status": "ok", "retcode": 0, "data": {"message_id": SUCCESS_ID}}


class BriefFactory:
    """Synthetic brief whose text identifies the generation day."""

    def __init__(self, clock, failures=0, cross_to=None):
        self.clock = clock
        self.failures = failures
        self.cross_to = cross_to
        self.texts = []
        self.calls = 0

    def __call__(self):
        self.calls += 1
        if self.calls <= self.failures:
            raise RuntimeError("simulated generation failure")
        text = brief_text(self.clock.now.date().isoformat())
        self.texts.append(text)
        if self.cross_to is not None:
            self.clock.now = self.cross_to
        return OutgoingMessage(text)


def brief_text(day):
    return "synthetic brief " + day


def make_adapter(state_dir, factory, groups=(), users=None):
    """Build the real guarded adapter with synthetic settings and real SQLite."""

    user_ids = frozenset(users or {USER})
    group_ids = frozenset(groups)
    settings = Settings(
        engine="onebot",
        instance_id="guarded-news-simulation",
        allowed_users=user_ids,
        groups_enabled=bool(group_ids),
        allowed_groups=group_ids,
        onebot_ws_url="ws://127.0.0.1:1",
        onebot_access_token="simulated-not-used",
        news_push_enabled=True,
        news_push_users=user_ids,
        news_push_groups=group_ids,
        news_push_hour=HOUR,
        news_push_minute=MINUTE,
        news_push_retry_seconds=RETRY_SECONDS,
        state_dir=str(state_dir),
    )
    return GuardedAdapter(
        settings,
        lambda event: None,
        daily_news_factory=factory,
        delivery_store=NewsDeliveryStore(str(state_dir)),
    )


async def run_loop(adapters, clock, max_sleeps):
    """Run one or more real guarded loops under the patched clock and sleep."""

    shim = LoopAsyncio(adapters, clock, max_sleeps)
    previous_datetime = guarded_news.datetime
    previous_asyncio = guarded_news.asyncio
    ClockDatetime.clock = clock
    guarded_news.datetime = ClockDatetime
    guarded_news.asyncio = shim
    try:
        await asyncio.wait_for(
            asyncio.gather(*(adapter._run_daily_news() for adapter in adapters)),
            timeout=10,
        )
    finally:
        guarded_news.datetime = previous_datetime
        guarded_news.asyncio = previous_asyncio
    return shim.sleeps


async def run_cancelled(adapter, clock, transport):
    """Cancel the loop while its request is in flight; report clean cancellation."""

    shim = LoopAsyncio([adapter], clock, 0)
    previous_datetime = guarded_news.datetime
    previous_asyncio = guarded_news.asyncio
    ClockDatetime.clock = clock
    guarded_news.datetime = ClockDatetime
    guarded_news.asyncio = shim
    task = asyncio.ensure_future(adapter._run_daily_news())
    try:
        await asyncio.wait_for(transport.started.wait(), timeout=5)
        task.cancel()
        try:
            await task
        except asyncio.CancelledError:
            pass
        else:
            raise CheckFailure("cancel_not_propagated")
    finally:
        guarded_news.datetime = previous_datetime
        guarded_news.asyncio = previous_asyncio
        if not task.done():
            task.cancel()
    return task.cancelled()


async def simulate(root):
    """Run every boundary scenario against one temporary state directory."""

    # Confirmed receipt: one send, the original ledger is written, the same-day
    # loop does not resend, and a rebuilt adapter skips the day.
    day = "2026-03-01"
    clock = Clock(datetime(2026, 3, 1, HOUR, MINUTE, tzinfo=ZONE))
    transport = Transport()
    factory = BriefFactory(clock)
    adapter = make_adapter(root, factory)
    check(adapter._websocket is None, "no_live_socket")
    adapter._request = transport
    await run_loop([adapter], clock, 1)
    check(len(transport.calls) == 1, "success_sends_once")
    action, params = transport.calls[0]
    check(action == "send_private_msg" and params["user_id"] == int(USER),
          "success_target")
    check(params["message"] == [{"type": "text", "data": {"text": brief_text(day)}}],
          "success_content")
    check(adapter._delivery_store.was_private_sent(day, USER),
          "success_writes_old_ledger")
    check(factory.texts == [brief_text(day)], "success_generates_once")

    rebuild_transport = Transport()
    rebuild_factory = BriefFactory(clock)
    rebuild = make_adapter(root, rebuild_factory)
    rebuild._request = rebuild_transport
    await run_loop([rebuild], clock, 0)
    check(not rebuild_transport.calls and not rebuild_factory.texts,
          "same_day_rebuild_skips")
    check(rebuild._delivery_store.was_private_sent(day, USER),
          "same_day_rebuild_keeps_ledger")

    # The original store already has the day: no claim and no generation.
    old_day = "2026-03-02"
    old_clock = Clock(datetime(2026, 3, 2, HOUR, MINUTE, tzinfo=ZONE))
    old_store = NewsDeliveryStore(str(root))
    old_store.mark_private_sent(old_day, USER)
    old_transport = Transport()
    old_factory = BriefFactory(old_clock)
    old_adapter = make_adapter(root, old_factory)
    old_adapter._request = old_transport
    await run_loop([old_adapter], old_clock, 0)
    check(not old_transport.calls and not old_factory.texts, "old_ledger_skips")
    check(old_adapter._delivery_store.was_private_sent(old_day, USER),
          "old_ledger_kept")

    # Timeout: the claim is kept, the ledger is not written, and a same-day
    # rebuild does not submit again.
    timeout_day = "2026-03-03"
    timeout_clock = Clock(datetime(2026, 3, 3, HOUR, MINUTE, tzinfo=ZONE))
    timeout_transport = Transport(["timeout"])
    timeout_factory = BriefFactory(timeout_clock)
    timeout_adapter = make_adapter(root, timeout_factory)
    timeout_adapter._request = timeout_transport
    await run_loop([timeout_adapter], timeout_clock, 1)
    check(len(timeout_transport.calls) == 1, "timeout_single_attempt")
    check(not timeout_adapter._delivery_store.was_private_sent(timeout_day, USER),
          "timeout_no_success")
    timeout_rebuild_transport = Transport()
    timeout_rebuild_factory = BriefFactory(timeout_clock)
    timeout_rebuild = make_adapter(root, timeout_rebuild_factory)
    timeout_rebuild._request = timeout_rebuild_transport
    await run_loop([timeout_rebuild], timeout_clock, 0)
    check(not timeout_rebuild_transport.calls and not timeout_rebuild_factory.texts,
          "timeout_no_resubmit")

    # Zero message id: an unconfirmed receipt never writes the ledger and never
    # causes a second submission for the same day.
    zero_day = "2026-03-04"
    zero_clock = Clock(datetime(2026, 3, 4, HOUR, MINUTE, tzinfo=ZONE))
    zero_transport = Transport(["zero"])
    zero_factory = BriefFactory(zero_clock)
    zero_adapter = make_adapter(root, zero_factory)
    zero_adapter._request = zero_transport
    await run_loop([zero_adapter], zero_clock, 1)
    check(len(zero_transport.calls) == 1, "zero_id_single_attempt")
    check(not zero_adapter._delivery_store.was_private_sent(zero_day, USER),
          "zero_id_unconfirmed_not_recorded")
    zero_rebuild_transport = Transport()
    zero_rebuild_factory = BriefFactory(zero_clock)
    zero_rebuild = make_adapter(root, zero_rebuild_factory)
    zero_rebuild._request = zero_rebuild_transport
    await run_loop([zero_rebuild], zero_clock, 0)
    check(not zero_rebuild_transport.calls and not zero_rebuild_factory.texts,
          "zero_id_no_resubmit")

    # A positive id with an explicit unconfirmed confirmation is still not a
    # success and must not cause a same-day resubmission.
    unconfirmed_day = "2026-03-14"
    unconfirmed_clock = Clock(datetime(2026, 3, 14, HOUR, MINUTE, tzinfo=ZONE))
    unconfirmed_transport = Transport(["unconfirmed"])
    unconfirmed_factory = BriefFactory(unconfirmed_clock)
    unconfirmed_adapter = make_adapter(root, unconfirmed_factory)
    unconfirmed_adapter._request = unconfirmed_transport
    await run_loop([unconfirmed_adapter], unconfirmed_clock, 1)
    check(len(unconfirmed_transport.calls) == 1,
          "confirmation_unconfirmed_single_attempt")
    check(not unconfirmed_adapter._delivery_store.was_private_sent(
        unconfirmed_day, USER), "confirmation_unconfirmed_not_recorded")
    unconfirmed_rebuild_transport = Transport()
    unconfirmed_rebuild_factory = BriefFactory(unconfirmed_clock)
    unconfirmed_rebuild = make_adapter(root, unconfirmed_rebuild_factory)
    unconfirmed_rebuild._request = unconfirmed_rebuild_transport
    await run_loop([unconfirmed_rebuild], unconfirmed_clock, 0)
    check(not unconfirmed_rebuild_transport.calls
          and not unconfirmed_rebuild_factory.texts,
          "confirmation_unconfirmed_no_resubmit")

    # Two private targets: the first request fails, the second is still sent,
    # and the failed target's claim prevents a same-day retry.
    other_user = "10002"
    multi_day = "2026-03-15"
    multi_clock = Clock(datetime(2026, 3, 15, HOUR, MINUTE, tzinfo=ZONE))
    multi_transport = Transport(["timeout", "ok"])
    multi_factory = BriefFactory(multi_clock)
    multi_adapter = make_adapter(root, multi_factory, users=(USER, other_user))
    multi_adapter._request = multi_transport
    await run_loop([multi_adapter], multi_clock, 0)
    check(len(multi_transport.calls) == 2, "same_kind_first_failure_continues")
    failed_target = str(multi_transport.calls[0][1]["user_id"])
    sent_target = str(multi_transport.calls[1][1]["user_id"])
    check(failed_target != sent_target, "same_kind_distinct_targets")
    check(not multi_adapter._delivery_store.was_private_sent(
        multi_day, failed_target), "same_kind_failed_not_recorded")
    check(multi_adapter._delivery_store.was_private_sent(
        multi_day, sent_target), "same_kind_second_recorded")
    multi_rebuild_transport = Transport()
    multi_rebuild_factory = BriefFactory(multi_clock)
    multi_rebuild = make_adapter(
        root, multi_rebuild_factory, users=(USER, other_user),
    )
    multi_rebuild._request = multi_rebuild_transport
    await run_loop([multi_rebuild], multi_clock, 0)
    check(not multi_rebuild_transport.calls
          and not multi_rebuild_factory.texts,
          "same_kind_failed_target_not_resubmitted")

    # A confirmed send whose original-ledger write raises keeps the claim, so a
    # same-day rebuild neither resends nor records a false success.
    ledger_day = "2026-03-16"
    ledger_clock = Clock(datetime(2026, 3, 16, HOUR, MINUTE, tzinfo=ZONE))
    ledger_transport = Transport()
    ledger_factory = BriefFactory(ledger_clock)
    ledger_adapter = make_adapter(root, ledger_factory)

    def fail_ledger_write(day, target):
        raise RuntimeError("simulated ledger write failure")

    ledger_adapter._delivery_store.mark_private_sent = fail_ledger_write
    ledger_adapter._request = ledger_transport
    await run_loop([ledger_adapter], ledger_clock, 0)
    check(len(ledger_transport.calls) == 1, "ledger_write_failure_sent_once")
    check(not ledger_adapter._delivery_store.was_private_sent(
        ledger_day, USER), "ledger_write_failure_not_recorded")
    ledger_rebuild_transport = Transport()
    ledger_rebuild_factory = BriefFactory(ledger_clock)
    ledger_rebuild = make_adapter(root, ledger_rebuild_factory)
    ledger_rebuild._request = ledger_rebuild_transport
    await run_loop([ledger_rebuild], ledger_clock, 0)
    check(not ledger_rebuild_transport.calls
          and not ledger_rebuild_factory.texts,
          "ledger_write_failure_no_resubmit")

    # Cancellation after the claim and during the request: no false success and
    # no duplicate on a same-day rebuild.
    cancel_day = "2026-03-05"
    cancel_clock = Clock(datetime(2026, 3, 5, HOUR, MINUTE, tzinfo=ZONE))
    cancel_transport = Transport(["block"])
    cancel_factory = BriefFactory(cancel_clock)
    cancel_adapter = make_adapter(root, cancel_factory)
    cancel_adapter._request = cancel_transport
    cancelled = await run_cancelled(cancel_adapter, cancel_clock, cancel_transport)
    check(cancelled, "cancel_propagates")
    check(len(cancel_transport.calls) == 1, "cancel_request_started")
    check(not cancel_adapter._delivery_store.was_private_sent(cancel_day, USER),
          "cancel_no_success")
    cancel_rebuild_transport = Transport()
    cancel_rebuild_factory = BriefFactory(cancel_clock)
    cancel_rebuild = make_adapter(root, cancel_rebuild_factory)
    cancel_rebuild._request = cancel_rebuild_transport
    await run_loop([cancel_rebuild], cancel_clock, 0)
    check(not cancel_rebuild_transport.calls and not cancel_rebuild_factory.texts,
          "cancel_no_resubmit")

    # Generation failure: the same day is retried and then delivered once.
    retry_day = "2026-03-06"
    retry_clock = Clock(datetime(2026, 3, 6, HOUR, MINUTE, tzinfo=ZONE))
    retry_transport = Transport()
    retry_factory = BriefFactory(retry_clock, failures=1)
    retry_adapter = make_adapter(root, retry_factory)
    retry_adapter._request = retry_transport
    await run_loop([retry_adapter], retry_clock, 1)
    check(retry_factory.calls == 2, "generation_failure_retries")
    check(len(retry_transport.calls) == 1, "generation_retry_sends_once")
    check(retry_adapter._delivery_store.was_private_sent(retry_day, USER),
          "generation_retry_records")
    check(retry_factory.texts == [brief_text(retry_day)],
          "generation_retry_content")

    # Cross day: only the current day is sent, history stays, no backfill.
    first_day = "2026-03-07"
    second_day = "2026-03-08"
    cross_clock = Clock(datetime(2026, 3, 7, HOUR, MINUTE, tzinfo=ZONE))
    cross_transport = Transport()
    cross_factory = BriefFactory(cross_clock)
    cross_adapter = make_adapter(root, cross_factory)
    cross_adapter._request = cross_transport
    await run_loop([cross_adapter], cross_clock, 0)
    check(len(cross_transport.calls) == 1, "cross_day_first_send")
    check(cross_adapter._delivery_store.was_private_sent(first_day, USER),
          "cross_day_first_record")

    cross_clock.now = datetime(2026, 3, 8, HOUR, MINUTE, tzinfo=ZONE)
    next_transport = Transport()
    next_factory = BriefFactory(cross_clock)
    next_adapter = make_adapter(root, next_factory)
    next_adapter._request = next_transport
    await run_loop([next_adapter], cross_clock, 0)
    check(len(next_transport.calls) == 1, "cross_day_next_send")
    check(next_factory.texts == [brief_text(second_day)], "cross_day_today_only")
    check(next_adapter._delivery_store.was_private_sent(second_day, USER),
          "cross_day_next_record")
    check(not next_adapter._delivery_store.was_private_sent("2026-02-28", USER),
          "cross_day_no_backfill")
    check(next_adapter._delivery_store.was_private_sent(first_day, USER),
          "cross_day_keeps_history")

    # Generation crossing midnight: the day-nine brief is dropped before any
    # claim or send, and day ten is delivered normally.
    midnight_day = "2026-03-09"
    next_midnight_day = "2026-03-10"
    midnight_clock = Clock(datetime(2026, 3, 9, 23, 59, 59, 500000, tzinfo=ZONE))
    midnight_transport = Transport()
    midnight_factory = BriefFactory(
        midnight_clock,
        cross_to=datetime(2026, 3, 10, 0, 0, 1, tzinfo=ZONE),
    )
    midnight_adapter = make_adapter(root, midnight_factory)
    midnight_adapter._request = midnight_transport
    await run_loop([midnight_adapter], midnight_clock, 0)
    check(not midnight_transport.calls, "midnight_generation_dropped")
    check(not midnight_adapter._delivery_store.was_private_sent(midnight_day, USER),
          "midnight_generation_not_recorded")
    check(midnight_factory.texts == [brief_text(midnight_day)],
          "midnight_generated_day_nine")

    midnight_clock.now = datetime(2026, 3, 10, HOUR, MINUTE, tzinfo=ZONE)
    next_midnight_transport = Transport()
    next_midnight_factory = BriefFactory(midnight_clock)
    next_midnight_adapter = make_adapter(root, next_midnight_factory)
    next_midnight_adapter._request = next_midnight_transport
    await run_loop([next_midnight_adapter], midnight_clock, 0)
    check(len(next_midnight_transport.calls) == 1, "midnight_next_day_send")
    check(next_midnight_factory.texts == [brief_text(next_midnight_day)],
          "midnight_next_day_content")
    check(next_midnight_adapter._delivery_store.was_private_sent(
        next_midnight_day, USER), "midnight_next_day_recorded")
    check(not next_midnight_adapter._delivery_store.was_private_sent(
        midnight_day, USER), "midnight_no_duplicate_day_nine")

    # The same numeric id as a private user and a group is tracked separately.
    group_day = "2026-03-11"
    group_clock = Clock(datetime(2026, 3, 11, HOUR, MINUTE, tzinfo=ZONE))
    group_store = NewsDeliveryStore(str(root))
    group_store.mark_private_sent(group_day, USER)
    group_transport = Transport()
    group_factory = BriefFactory(group_clock)
    group_adapter = make_adapter(root, group_factory, groups=(GROUP,))
    group_adapter._request = group_transport
    await run_loop([group_adapter], group_clock, 0)
    check(len(group_transport.calls) == 1, "same_id_group_still_sends")
    action, params = group_transport.calls[0]
    check(action == "send_group_msg" and params["group_id"] == int(GROUP),
          "same_id_group_target")
    check(group_adapter._delivery_store.was_sent(group_day, GROUP),
          "same_id_group_recorded")
    check(group_adapter._delivery_store.was_private_sent(group_day, USER),
          "same_id_private_ledger_kept")

    both_day = "2026-03-12"
    both_clock = Clock(datetime(2026, 3, 12, HOUR, MINUTE, tzinfo=ZONE))
    both_transport = Transport()
    both_factory = BriefFactory(both_clock)
    both_adapter = make_adapter(root, both_factory, groups=(GROUP,))
    both_adapter._request = both_transport
    await run_loop([both_adapter], both_clock, 0)
    check(len(both_transport.calls) == 2, "group_private_both_send")
    check([call[0] for call in both_transport.calls]
          == ["send_group_msg", "send_private_msg"], "group_private_order")
    check(both_adapter._delivery_store.was_sent(both_day, GROUP),
          "group_private_group_recorded")
    check(both_adapter._delivery_store.was_private_sent(both_day, USER),
          "group_private_private_recorded")
    check(both_factory.texts == [brief_text(both_day)],
          "group_private_single_generation")

    # Two adapters race on the same state database: the claim lets one send.
    race_day = "2026-03-13"
    race_clock = Clock(datetime(2026, 3, 13, HOUR, MINUTE, tzinfo=ZONE))
    race_transport_a = Transport()
    race_transport_b = Transport()
    race_factory_a = BriefFactory(race_clock)
    race_factory_b = BriefFactory(race_clock)
    race_a = make_adapter(root, race_factory_a)
    race_b = make_adapter(root, race_factory_b)
    race_a._request = race_transport_a
    race_b._request = race_transport_b
    await run_loop([race_a, race_b], race_clock, 1)
    total_calls = len(race_transport_a.calls) + len(race_transport_b.calls)
    check(total_calls == 1, "concurrent_single_delivery")
    check({len(race_transport_a.calls), len(race_transport_b.calls)} == {0, 1},
          "concurrent_winner_only")
    check(race_a._delivery_store.was_private_sent(race_day, USER),
          "concurrent_old_ledger_written")
    check(race_b._delivery_store.was_private_sent(race_day, USER),
          "concurrent_shared_ledger")

    return {
        "success": {"calls": 1, "old_ledger": True, "same_day_resend": 0},
        "old_ledger": {"calls": 0, "generations": 0},
        "timeout": {"calls": 1, "recorded": False, "resubmitted": False},
        "zero_id": {
            "calls": 1,
            "recorded": False,
            "resubmitted": False,
            "confirmation": "unconfirmed",
            "reason": "shared-writer",
        },
        "confirmation_unconfirmed": {
            "calls": 1, "recorded": False, "resubmitted": False,
        },
        "same_kind_targets": {
            "calls": 2, "first_failed": True, "second_recorded": True,
        },
        "ledger_write_failure": {
            "calls": 1, "recorded": False, "resubmitted": False,
        },
        "cancel": {"calls": 1, "recorded": False, "resubmitted": False},
        "generation_retry": {"attempts": 2, "calls": 1, "recorded": True},
        "cross_day": {"days": [first_day, second_day], "backfill": False},
        "midnight": {"generation_day_dropped": True, "next_day_sent": True},
        "group_private": {"same_id": USER == GROUP, "independent": True},
        "concurrency": {"calls": 1, "recorded": True},
    }


def main():
    """Run the simulation and print one machine-readable result."""

    logger = logging.getLogger("kisara.onebot")
    logger.addHandler(logging.NullHandler())
    logger.propagate = False
    try:
        with tempfile.TemporaryDirectory(prefix="guarded-news-") as directory:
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
        "mode": "offline-guarded-news-simulation",
        "checks": PASSED,
        "result": result,
        "simulated": [
            "clock",
            "asyncio.sleep",
            "OneBot transport",
            "settings",
            "SQLite storage and claim table",
        ],
        "not_exercised": [
            "real WebSocket",
            "Settings.from_environment",
            "DailyNews rendering",
            "real process restart",
        ],
    }, ensure_ascii=False, sort_keys=True))
    return 0


if __name__ == "__main__":
    sys.exit(main())
