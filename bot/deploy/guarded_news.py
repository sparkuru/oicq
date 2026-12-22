"""Guarded daily-news push for the OneBot 11 adapter.

Only the scheduled-news loop is replaced in the running process. Every
(day, kind, target) delivery is claimed in the shared state database before the
API request, so a restart, a parallel process, or a reconnect cannot send the
same brief twice.

Inbound automatic answering is also guarded. A message event reaches the
upstream handler only when a one-time permit in the container's tmpfs matches
it exactly; the permit is gone before the upstream handler is awaited. The
permit file is absent by default and looks like this::

    {
        "sender_id": "10001",
        "conversation_kind": "group",
        "conversation_id": "30001",
        "text": "/export-img",
        "expires_at": 1760000000.0
    }

``expires_at`` is a Unix timestamp at most 120 seconds in the future. The file
must be a regular file with a single hard link, owned by the bot user or root,
not writable by group or others, and is read without following links. Extra
fields, links in the instruction text, control characters, and expired permits
are rejected.
"""

import asyncio
import importlib
import json
import logging
import math
import os
import sqlite3
import stat
import time
from datetime import datetime, timedelta, timezone
from typing import Any, Callable, List, Mapping, Optional, Sequence

from kisara.bot.adapters.onebot_v11 import OneBotV11Adapter, _as_api_identifier


_log = logging.getLogger("kisara.onebot")

_CLAIMS_TABLE = "oicq_news_claims"
_KIND_GROUP = "group"
_KIND_PRIVATE = "private"
_CLAIM_LOCK_TIMEOUT_SECONDS = 2.0
_CLAIM_RETENTION_DAYS = 30

_REPLY_PERMIT_PATH = "/tmp/oicq-reply-permit.json"
_REPLY_PERMIT_MAX_BYTES = 4096
_REPLY_PERMIT_MAX_TTL_SECONDS = 120.0
_REPLY_PERMIT_KINDS = frozenset({"group", "private"})
_REPLY_PERMIT_FIELDS = frozenset({
    "sender_id",
    "conversation_kind",
    "conversation_id",
    "text",
    "expires_at",
})
_REPLY_EXPORT_KEYWORD = "/export-img"
_REPLY_TEXT_MAX_LENGTH = 1024
_REPLY_IDENTIFIER_MAX_LENGTH = 128


class GuardedAdapter(OneBotV11Adapter):
    """Add durable news claims and a one-time inbound auto-answer permit."""

    _reply_permit_path = _REPLY_PERMIT_PATH
    _reply_guard_lock: Optional[asyncio.Lock] = None

    async def _process_event(self, event: Any) -> None:
        """Forward at most one explicitly permitted message to upstream.

        Automatic answering is off by default: a message event reaches the
        upstream handler only while a matching one-time permit exists. The
        permit is removed before the upstream handler is awaited, so a failure
        or cancellation never restores it. Upstream authorization still runs
        for the permitted event. The upstream handler only receives message
        events, so a malformed shape is rejected here.
        """

        if not _is_message_event(event):
            return
        async with self._reply_lock():
            permitted = _consume_reply_permit(self._reply_permit_path, event)
        if permitted:
            await super()._process_event(event)

    def _reply_lock(self) -> asyncio.Lock:
        """Return the per-adapter lock that serializes permit consumption."""

        lock = self._reply_guard_lock
        if lock is None:
            lock = asyncio.Lock()
            self._reply_guard_lock = lock
        return lock

    async def _run_daily_news(self) -> None:
        """Push each day's brief at most once per group or user."""

        factory = self._daily_news_factory
        store = self._delivery_store
        if factory is None or store is None:
            return
        zone = timezone(timedelta(hours=8))
        while not self._stop_requested:
            now = datetime.now(zone)
            due = now.replace(
                hour=self._news_push_hour, minute=self._news_push_minute,
                second=0, microsecond=0,
            )
            if now < due:
                await asyncio.sleep((due - now).total_seconds())
                continue
            today = now.date()
            day = today.isoformat()
            cutoff = (today - timedelta(days=_CLAIM_RETENTION_DAYS)).isoformat()
            pending_groups: List[str] = list(self._news_push_groups)
            pending_users: List[str] = list(self._news_push_users)
            connection: Optional[sqlite3.Connection] = None
            try:
                connection = _open_claims(store, cutoff)
                pending_groups = [
                    group for group in self._news_push_groups
                    if not store.was_sent(day, group)
                    and not _claimed(connection, day, _KIND_GROUP, group)
                ]
                pending_users = [
                    user for user in self._news_push_users
                    if not store.was_private_sent(day, user)
                    and not _claimed(connection, day, _KIND_PRIVATE, user)
                ]
                if pending_groups or pending_users:
                    loop = asyncio.get_running_loop()
                    content = await loop.run_in_executor(None, factory)
                    if not _same_day(zone, day):
                        continue
                    encoded = self._encode_message(content)
                    await _deliver_claimed(
                        self, connection, day, zone,
                        _KIND_GROUP, pending_groups, "send_group_msg",
                        lambda target: {
                            "group_id": _as_api_identifier(target),
                            "message": encoded,
                        },
                        store.mark_sent,
                    )
                    if _same_day(zone, day):
                        await _deliver_claimed(
                            self, connection, day, zone,
                            _KIND_PRIVATE, pending_users, "send_private_msg",
                            lambda target: {
                                "user_id": _as_api_identifier(target),
                                "message": encoded,
                            },
                            store.mark_private_sent,
                        )
            except asyncio.CancelledError:
                raise
            except Exception:
                _log.warning(
                    "Daily brief is unavailable; retrying in %ss",
                    self._news_push_retry_seconds,
                )
            finally:
                if connection is not None:
                    connection.close()
            await asyncio.sleep(
                self._news_push_retry_seconds
                if pending_groups or pending_users
                else max(
                    1.0,
                    (due + timedelta(days=1) - datetime.now(zone)).total_seconds(),
                )
            )


def _is_message_event(event: Any) -> bool:
    """Recognize the documented message shape with plain string fields."""

    return all(
        isinstance(getattr(event, field, None), str)
        for field in ("conversation_kind", "sender_id", "conversation_id", "text")
    )


def _consume_reply_permit(path: str, event: Any) -> bool:
    """Remove one permit that exactly matches this event; never restore it."""

    permit = _read_reply_permit(path)
    if permit is None or not _reply_permit_matches(permit, event):
        return False
    try:
        os.unlink(path)
    except FileNotFoundError:
        return False
    except OSError:
        _log.warning("One-time reply permit could not be consumed")
        return False
    return True


def _read_reply_permit(path: str) -> Optional[Mapping[str, Any]]:
    """Read a fresh, strict, regular permit file without following links."""

    flags = (
        os.O_RDONLY
        | getattr(os, "O_CLOEXEC", 0)
        | getattr(os, "O_NOFOLLOW", 0)
        | getattr(os, "O_NONBLOCK", 0)
    )
    try:
        descriptor = os.open(path, flags)
    except (FileNotFoundError, NotADirectoryError):
        return None
    except OSError:
        _log.debug("One-time reply permit was rejected")
        return None
    try:
        info = os.fstat(descriptor)
        if not stat.S_ISREG(info.st_mode):
            return None
        if info.st_nlink != 1:
            return None
        if info.st_uid not in (os.geteuid(), 0):
            return None
        if info.st_mode & 0o022:
            return None
        if not 0 < info.st_size <= _REPLY_PERMIT_MAX_BYTES:
            return None
        raw = _read_bounded(descriptor)
    except OSError:
        return None
    finally:
        os.close(descriptor)
    if len(raw) > _REPLY_PERMIT_MAX_BYTES:
        return None
    try:
        payload = json.loads(raw.decode("utf-8"))
    except (UnicodeDecodeError, RecursionError, json.JSONDecodeError):
        return None
    permit = _validated_reply_permit(payload)
    if permit is None:
        return None
    if not _reply_permit_is_fresh(permit["expires_at"], path):
        return None
    return permit


def _read_bounded(descriptor: int) -> bytes:
    """Read at most one byte past the permit size limit."""

    chunks: List[bytes] = []
    remaining = _REPLY_PERMIT_MAX_BYTES + 1
    while remaining > 0:
        chunk = os.read(descriptor, remaining)
        if not chunk:
            break
        chunks.append(chunk)
        remaining -= len(chunk)
    return b"".join(chunks)


def _validated_reply_permit(payload: Any) -> Optional[Mapping[str, Any]]:
    """Accept exactly the documented fields with safe, usable values."""

    if not isinstance(payload, Mapping) or set(payload) != _REPLY_PERMIT_FIELDS:
        return None
    sender = payload["sender_id"]
    kind = payload["conversation_kind"]
    conversation = payload["conversation_id"]
    text = payload["text"]
    expires = payload["expires_at"]
    if not _clean_identifier(sender) or not _clean_identifier(conversation):
        return None
    if not isinstance(kind, str) or kind not in _REPLY_PERMIT_KINDS:
        return None
    if not _clean_instruction(text) or _looks_like_link(text):
        return None
    if isinstance(expires, bool) or not isinstance(expires, (int, float)):
        return None
    if isinstance(expires, int):
        if not -10 ** 12 <= expires <= 10 ** 12:
            return None
        expires = float(expires)
    elif not math.isfinite(expires):
        return None
    return {
        "sender_id": sender,
        "conversation_kind": kind,
        "conversation_id": conversation,
        "text": text,
        "expires_at": float(expires),
    }


def _clean_identifier(value: Any) -> bool:
    """Accept a short non-empty identifier without control characters."""

    return (
        isinstance(value, str)
        and 0 < len(value) <= _REPLY_IDENTIFIER_MAX_LENGTH
        and not _has_control_characters(value)
    )


def _clean_instruction(value: Any) -> bool:
    """Accept a short single-line instruction without control characters."""

    return (
        isinstance(value, str)
        and 0 < len(value) <= _REPLY_TEXT_MAX_LENGTH
        and not _has_control_characters(value)
    )


def _has_control_characters(value: str) -> bool:
    """Report C0 controls and DEL, including newlines and tabs."""

    return any(ord(character) < 0x20 or ord(character) == 0x7F for character in value)


def _looks_like_link(text: str) -> bool:
    """Reject instructions that carry a URL or a web-style host name."""

    lowered = text.casefold()
    return "://" in text or "www." in lowered or lowered.startswith(("http:", "https:"))


def _reply_permit_is_fresh(expires_at: float, path: str) -> bool:
    """Require a future expiry at most 120 seconds away; drop expired files."""

    now = time.time()
    if expires_at <= now:
        try:
            os.unlink(path)
        except OSError:
            pass
        return False
    return expires_at <= now + _REPLY_PERMIT_MAX_TTL_SECONDS


def _reply_permit_matches(permit: Mapping[str, Any], event: Any) -> bool:
    """Require the exact sender, conversation, and instruction text."""

    if (
        event.sender_id != permit["sender_id"]
        or event.conversation_kind != permit["conversation_kind"]
        or event.conversation_id != permit["conversation_id"]
        or event.text != permit["text"]
    ):
        return False
    if _REPLY_EXPORT_KEYWORD in event.text and not _has_quote(event):
        return False
    return True


def _has_quote(event: Any) -> bool:
    """Report a usable quoted message id in the reply context."""

    context = getattr(event, "reply_context", None)
    if not isinstance(context, Mapping):
        return False
    quoted = context.get("quoted_message_id")
    if isinstance(quoted, bool) or quoted is None:
        return False
    if isinstance(quoted, int):
        return quoted > 0
    if isinstance(quoted, str):
        return quoted.isascii() and quoted.isdigit() and quoted.strip("0") != ""
    return False


async def _deliver_claimed(
    adapter: OneBotV11Adapter,
    connection: sqlite3.Connection,
    day: str,
    zone: Any,
    kind: str,
    targets: Sequence[str],
    action: str,
    build_params: Callable[[str], Mapping[str, Any]],
    mark_success: Callable[[str, str], None],
) -> None:
    """Claim and send each target, keeping the claim on any failure."""

    for target in targets:
        if not _same_day(zone, day):
            _log.info("Daily brief batch stopped at the day boundary")
            return
        try:
            if not _claim(connection, day, kind, target):
                continue
        except Exception:
            _log.warning("Daily brief claim write failed; target skipped")
            continue
        if not _same_day(zone, day):
            _log.info("Daily brief batch stopped at the day boundary")
            return
        try:
            response = await adapter._request(action, build_params(target))
        except asyncio.CancelledError:
            raise
        except Exception:
            _log.warning("Daily brief send failed; delivery claim retained")
            continue
        if not _confirmed_receipt(response):
            _log.warning("Daily brief send was not confirmed; delivery claim retained")
            continue
        try:
            mark_success(day, target)
        except Exception:
            _log.warning("Daily brief receipt write failed; delivery claim retained")
            continue


def _open_claims(store: Any, cutoff: str) -> sqlite3.Connection:
    """Open the shared state database and keep about 30 days of claims."""

    path = getattr(store, "_path", None)
    if not path:
        raise RuntimeError("News delivery store has no database path")
    connection = sqlite3.connect(
        str(path), timeout=_CLAIM_LOCK_TIMEOUT_SECONDS,
    )
    try:
        connection.execute(
            "CREATE TABLE IF NOT EXISTS {} ("
            "day TEXT NOT NULL, kind TEXT NOT NULL, target TEXT NOT NULL, "
            "PRIMARY KEY (day, kind, target))".format(_CLAIMS_TABLE)
        )
        connection.execute(
            "DELETE FROM {} WHERE day < ?".format(_CLAIMS_TABLE),
            (cutoff,),
        )
        connection.commit()
    except Exception:
        connection.close()
        raise
    return connection


def _claimed(
    connection: sqlite3.Connection, day: str, kind: str, target: str,
) -> bool:
    """Return whether this day's group or private delivery is already claimed."""

    row = connection.execute(
        "SELECT 1 FROM {} WHERE day = ? AND kind = ? AND target = ? LIMIT 1".format(
            _CLAIMS_TABLE
        ),
        (day, kind, target),
    ).fetchone()
    return row is not None


def _claim(
    connection: sqlite3.Connection, day: str, kind: str, target: str,
) -> bool:
    """Atomically claim one target and report whether this caller won it."""

    before = connection.total_changes
    connection.execute(
        "INSERT OR IGNORE INTO {} (day, kind, target) VALUES (?, ?, ?)".format(
            _CLAIMS_TABLE
        ),
        (day, kind, target),
    )
    connection.commit()
    return connection.total_changes > before


def _same_day(zone: Any, day: str) -> bool:
    """Report whether the scheduled batch still belongs to the current day."""

    return datetime.now(zone).date().isoformat() == day


def _confirmed_receipt(response: Any) -> bool:
    """Accept only a terminal, identified, confirmed send receipt.

    A positive message id is not enough: the protocol marks undelivered sends
    with ``confirmation == "unconfirmed"`` at the top level or inside ``data``.
    A missing or null ``retcode`` is not an explicit zero.
    """

    if not isinstance(response, Mapping):
        return False
    if response.get("status") != "ok":
        return False
    if response.get("confirmation") == "unconfirmed":
        return False
    if "retcode" not in response:
        return False
    retcode = response["retcode"]
    if retcode is None or isinstance(retcode, bool) or retcode not in (0, "0"):
        return False
    data = response.get("data")
    if not isinstance(data, Mapping):
        return False
    if data.get("confirmation") == "unconfirmed":
        return False
    message_id = data.get("message_id")
    if type(message_id) is not int or message_id <= 0:
        return False
    return True


def main() -> int:
    """Replace the adapter class in this process and run the normal entry point."""

    module = importlib.import_module("kisara.bot.adapters.onebot_v11")
    module.OneBotV11Adapter = GuardedAdapter
    from kisara.bot.main import main as run

    return run()


if __name__ == "__main__":
    raise SystemExit(main())
