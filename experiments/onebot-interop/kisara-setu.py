#!/usr/bin/env python3
"""Isolated acceptance probe for one Kisara Setu direct-save command.

Run this inside a container that already has Kisara installed. It uses the real
OneBotV11Adapter and Setu code paths against a live read-only OneBot WebSocket,
but it never starts the adapter loop, the Setu scheduler, or an automatic reply
workflow. Exactly one already-received command is processed, and every outgoing
private message is captured in memory instead of being sent.

Environment:
    PROBE_ACCOUNT       Bot account under test.
    PROBE_USER          Authorized friend that sent the command.
    PROBE_MESSAGE_ID    Local ID of the private "直接保存" command. The command
                        must quote a file or merged-forward message.
    PROBE_CACHE_ROOT    Existing shared cache root allowed for local media.
    ONEBOT_WS_URL       OneBot 11 forward WebSocket URL.
    /run/secrets/onebot_token
                        Bearer token, read directly from the secret file.

The default mode runs the unmodified Setu file saver. --adapted instead loads
OicqSetuProcessor from the adjacent oicq_setu module.

Only get_login_info, get_msg, get_forward_msg, get_image, get_file and
download_file_stream may reach the wire. The final JSON summary deliberately
omits accounts, tokens, paths, message text and file names.
"""

from __future__ import annotations

import argparse
import asyncio
import contextlib
import hashlib
import io
import json
import logging
import os
import re
import sys
import tempfile
import time
import uuid
from pathlib import Path
from types import SimpleNamespace
from typing import Any, Callable, Dict, List, Mapping, Optional
from urllib.parse import urlsplit

_KISARA_IMPORT_ERROR: Optional[BaseException] = None
try:
    from kisara.application.services.setu import Setu
    from kisara.bot.adapters.onebot_v11 import OneBotError, OneBotV11Adapter
    from kisara.config.setu import SetuConfig
except ImportError as error:  # The probe only runs in the prepared container.
    _KISARA_IMPORT_ERROR = error
    Setu = None
    OneBotV11Adapter = None
    SetuConfig = None

    class OneBotError(RuntimeError):
        """Fallback error type for an environment without Kisara."""


ALLOWED_ACTIONS = frozenset({
    "get_login_info", "get_msg", "get_forward_msg", "get_image", "get_file",
    "download_file_stream",
})
ARCHIVE_SUFFIXES = (
    ".tar.bz2", ".tar.zst", ".tar.gz", ".tar.xz", ".tbz2", ".tzst",
    ".tar", ".tgz", ".zip", ".7z", ".rar", ".txz",
)
SAFE_SUFFIXES = frozenset({
    ".7z", ".amr", ".avi", ".bin", ".bmp", ".bz2", ".csv", ".doc", ".docx",
    ".flac", ".gif", ".gz", ".heic", ".html", ".jpeg", ".jpg", ".json", ".m4a",
    ".md", ".mkv", ".mov", ".mp3", ".mp4", ".ogg", ".opus", ".pdf", ".png",
    ".ppt", ".pptx", ".rar", ".tar", ".tgz", ".txt", ".wav", ".webm",
    ".webp", ".xls", ".xlsx", ".xml", ".xz", ".zip", ".zst",
})
DIRECT_WORD = "直接保存"
TOKEN_PATH = Path("/run/secrets/onebot_token")
MAX_FRAME_BYTES = 32 * 1024 * 1024
DEFAULT_REQUEST_SECONDS = 20.0
MAX_REQUEST_SECONDS = 600.0
OVERALL_SECONDS = 900.0


class ProbeError(RuntimeError):
    """A safe, machine-readable probe failure without private details."""

    def __init__(self, code: str) -> None:
        """Keep only a short code that is safe to print."""
        self.code = code
        super().__init__(code)


def _required_env(name: str) -> str:
    """Read one nonempty probe variable without echoing its value."""
    value = os.environ.get(name, "").strip()
    if not value or any(ord(character) < 0x20 for character in value):
        raise ProbeError("invalid_environment")
    return value


def _read_token() -> str:
    """Read the bearer token from the mounted secret file."""
    try:
        token = TOKEN_PATH.read_text(encoding="utf-8").strip()
    except (OSError, UnicodeError):
        raise ProbeError("token_unavailable") from None
    if not token or any(character.isspace() for character in token):
        raise ProbeError("token_unavailable")
    return token


def _cache_root(value: str) -> Path:
    """Resolve the one allowed local-media root and reject broad paths."""
    path = Path(value).expanduser()
    if not path.is_absolute():
        raise ProbeError("cache_root_invalid")
    try:
        root = path.resolve(strict=True)
    except OSError:
        raise ProbeError("cache_root_invalid") from None
    if not root.is_dir() or root == Path("/"):
        raise ProbeError("cache_root_invalid")
    return root


def _ws_url(value: str) -> str:
    """Validate the forward WebSocket URL without printing it."""
    parsed = urlsplit(value)
    try:
        host = parsed.hostname
        parsed.port
    except ValueError:
        raise ProbeError("ws_url_invalid") from None
    if parsed.scheme not in {"ws", "wss"} or not host or parsed.username or parsed.password:
        raise ProbeError("ws_url_invalid")
    return value


def _wire_id(value: str) -> Any:
    """Use numeric IDs on the wire while preserving string IDs."""
    return int(value) if value.isdigit() else value


def _file_sha256(path: Path) -> str:
    """Hash one archive without retaining its name."""
    digest = hashlib.sha256()
    with path.open("rb") as stream:
        for chunk in iter(lambda: stream.read(65536), b""):
            digest.update(chunk)
    return digest.hexdigest()


def _archive_suffix(path: Path) -> str:
    """Report only a canonical suffix from fixed allowlists."""
    name = path.name.lower()
    for suffix in ARCHIVE_SUFFIXES:
        if name.endswith(suffix):
            return suffix
    suffix = path.suffix.lower()
    return suffix if suffix in SAFE_SUFFIXES else ""


def _validate_location(location: object, cache_root: Path) -> None:
    """Allow only a regular, non-symlinked file under the cache root."""
    if not isinstance(location, str) or not location:
        raise ProbeError("media_location_rejected")
    parsed = urlsplit(location)
    if parsed.scheme or parsed.netloc:
        raise ProbeError("media_location_rejected")
    path = Path(location)
    if not path.is_absolute() or ".." in path.parts:
        raise ProbeError("media_location_rejected")
    if cache_root not in path.parents:
        raise ProbeError("media_location_rejected")
    current = path
    while cache_root in current.parents:
        if current.is_symlink():
            raise ProbeError("media_location_rejected")
        current = current.parent
    try:
        resolved = path.resolve(strict=True)
    except OSError:
        raise ProbeError("media_location_rejected") from None
    if (resolved != path or cache_root not in resolved.parents or
            not resolved.is_file()):
        raise ProbeError("media_location_rejected")


def _connect(url: str, token: str) -> Any:
    """Open the forward WebSocket with a bounded handshake."""
    try:
        from websockets.sync.client import connect
    except Exception:
        raise ProbeError("websocket_unavailable") from None
    headers = {"Authorization": "Bearer " + token}
    options = {
        "open_timeout": 10,
        "close_timeout": 5,
        "max_size": MAX_FRAME_BYTES,
    }
    try:
        return connect(url, additional_headers=headers, **options)
    except TypeError:
        return connect(url, extra_headers=headers, **options)


class _Transport:
    """Correlate OneBot echoes and expose only read-only actions."""

    def __init__(self, websocket: Any) -> None:
        """Keep the live connection and a per-run deadline."""
        self._websocket = websocket
        self.actions: Dict[str, int] = {}
        self.violations: List[str] = []
        self.errors: List[str] = []
        self._deadline = time.monotonic() + OVERALL_SECONDS

    async def request(
        self,
        action: str,
        params: Mapping[str, Any],
        timeout_seconds: Optional[float] = None,
        stream_handler: Optional[Callable[[Mapping[str, Any]], bool]] = None,
    ) -> Mapping[str, Any]:
        """Reject writes and run one correlated read request."""
        if action not in ALLOWED_ACTIONS:
            self.violations.append(action)
            raise OneBotError("OneBot action is not allowed by this probe")
        return self._call(action, params, timeout_seconds, stream_handler)

    def _limit(self, timeout_seconds: Optional[float]) -> float:
        """Clamp a request to the remaining overall probe budget."""
        remaining = self._deadline - time.monotonic()
        if remaining <= 0:
            self.errors.append("Deadline")
            raise OneBotError("Probe deadline exceeded")
        try:
            requested = (DEFAULT_REQUEST_SECONDS if timeout_seconds is None
                         else float(timeout_seconds))
        except (TypeError, ValueError):
            requested = DEFAULT_REQUEST_SECONDS
        if requested <= 0:
            requested = 1.0
        return max(1.0, min(requested, MAX_REQUEST_SECONDS, remaining))

    def _call(
        self,
        action: str,
        params: Mapping[str, Any],
        timeout_seconds: Optional[float],
        stream_handler: Optional[Callable[[Mapping[str, Any]], bool]],
    ) -> Mapping[str, Any]:
        """Send one request and wait for its echo, including stream chunks."""
        limit = self._limit(timeout_seconds)
        echo = uuid.uuid4().hex
        try:
            payload = json.dumps(
                {"action": action, "params": dict(params), "echo": echo},
                ensure_ascii=False,
            )
        except (TypeError, ValueError):
            self.errors.append("Encoding")
            raise OneBotError("OneBot request could not be encoded") from None
        self.actions[action] = self.actions.get(action, 0) + 1
        try:
            self._websocket.send(payload)
        except Exception as error:
            self.errors.append(type(error).__name__)
            raise OneBotError("OneBot request could not be sent") from None

        deadline = time.monotonic() + limit
        while True:
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                self.errors.append("Timeout")
                raise OneBotError("OneBot request timed out")
            try:
                raw = self._websocket.recv(timeout=remaining)
            except TimeoutError:
                self.errors.append("Timeout")
                raise OneBotError("OneBot request timed out") from None
            except Exception as error:
                self.errors.append(type(error).__name__)
                raise OneBotError("OneBot connection failed") from None
            if isinstance(raw, bytes):
                try:
                    raw = raw.decode("utf-8")
                except UnicodeDecodeError:
                    continue
            try:
                packet = json.loads(raw)
            except (TypeError, ValueError):
                continue
            if not isinstance(packet, dict) or str(packet.get("echo", "")) != echo:
                continue
            if stream_handler is not None:
                try:
                    terminal = bool(stream_handler(packet))
                except Exception as error:
                    self.errors.append(type(error).__name__)
                    raise OneBotError("OneBot stream was rejected") from None
                if not terminal:
                    continue
            status = str(packet.get("status", "ok"))
            try:
                retcode = int(packet.get("retcode", 0) or 0)
            except (TypeError, ValueError, OverflowError):
                self.errors.append("Retcode")
                raise OneBotError("OneBot response was malformed") from None
            if status == "failed" or retcode != 0:
                raise OneBotError("OneBot request was rejected")
            return packet


class _Probe:
    """Collect a safe summary while driving one real Setu event."""

    def __init__(self, adapted: bool) -> None:
        """Start with an empty, failure-biased summary."""
        self.adapted = adapted
        self.summary: Dict[str, Any] = {
            "mode": "adapted" if adapted else "original",
            "actions": {},
            "archives": [],
            "feedback": {"start": 0, "result": 0, "other": 0},
            "problems": [],
            "failed": True,
        }
        self.problems: List[str] = []
        self.transport: Optional[_Transport] = None
        self.archive_root: Optional[Path] = None
        self.archives: List[Dict[str, Any]] = []
        self.captured_private: List[str] = []
        self.probe_user = ""
        self.private_target_ok = True
        self.reply_count = 0
        self.handler_called = False
        self.location_rejected = False
        self.processed = False

    def _message_handler(self, event: Any) -> None:
        """Record an unhandled event without producing a reply."""
        self.handler_called = True
        return None

    async def _capture_private(self, user_id: str, text: str, quote_id: str = "") -> str:
        """Keep a Setu reply in memory instead of sending it."""
        if str(user_id) != self.probe_user:
            self.private_target_ok = False
        self.captured_private.append(str(text))
        return ""

    async def _capture_reply(self, event: Any, content: Any) -> None:
        """Count any non-Setu outgoing reply without sending it."""
        self.reply_count += 1

    def _collect_archives(self) -> None:
        """Snapshot actual archive files before the temporary tree is removed."""
        archives: List[Dict[str, Any]] = []
        if self.archive_root is not None and self.archive_root.is_dir():
            try:
                entries = list(self.archive_root.rglob("*"))
            except OSError:
                entries = []
                self.problems.append("archive_scan_failed")
            for path in entries:
                try:
                    if path.is_symlink():
                        self.problems.append("archive_symlink")
                        continue
                    if not path.is_file():
                        continue
                    if path.name.startswith(".incoming-"):
                        self.problems.append("temporary_leftover")
                        continue
                    archives.append({
                        "sha256": _file_sha256(path),
                        "size": path.stat().st_size,
                        "suffix": _archive_suffix(path),
                    })
                except OSError:
                    self.problems.append("archive_read_failed")
        self.archives = sorted(
            archives, key=lambda item: (item["suffix"], item["sha256"]),
        )

    async def run(self) -> None:
        """Verify the command context, then process it exactly once."""
        if _KISARA_IMPORT_ERROR is not None:
            raise ProbeError("kisara_unavailable")
        account = _required_env("PROBE_ACCOUNT")
        user = _required_env("PROBE_USER")
        message_id = _required_env("PROBE_MESSAGE_ID")
        cache_root = _cache_root(_required_env("PROBE_CACHE_ROOT"))
        ws_url = _ws_url(_required_env("ONEBOT_WS_URL"))
        token = _read_token()
        if user == account:
            raise ProbeError("invalid_environment")
        self.probe_user = user

        with tempfile.TemporaryDirectory(prefix="setu-probe-") as workspace:
            archive_root = Path(workspace) / "archive"
            state_dir = Path(workspace) / "state"
            archive_root.mkdir()
            state_dir.mkdir()
            self.archive_root = archive_root

            config = SetuConfig(
                enabled=True,
                allowed_users=frozenset({user}),
                confirm_timeout_seconds=60,
                confirm_words=("保存",),
                direct_confirm_words=(DIRECT_WORD,),
                save_root=archive_root,
                save_mode="date_original",
                max_file_bytes=104857600,
                max_batch_bytes=1073741824,
                max_depth=5,
                max_nodes=500,
                local_media_root=cache_root,
            )
            if self.adapted:
                try:
                    from oicq_setu import OicqSetuProcessor
                except Exception:
                    raise ProbeError("adapted_import_failed") from None
                setu = Setu(
                    config, str(state_dir), processor=OicqSetuProcessor(config),
                )
            else:
                setu = Setu(config, str(state_dir))

            settings = SimpleNamespace(
                instance_id="setu-probe",
                onebot_ws_url=ws_url,
                onebot_access_token=token,
                news_push_enabled=False,
                news_push_groups=(),
                news_push_users=(),
                news_push_hour=0,
                news_push_minute=0,
                news_push_retry_seconds=60,
                allowed_users=frozenset({user}),
                allowed_groups=frozenset(),
                groups_enabled=False,
            )
            adapter = OneBotV11Adapter(settings, self._message_handler, setu=setu)
            adapter._allowed_users = frozenset({user})
            adapter._allowed_groups = frozenset()
            adapter._groups_enabled = False

            try:
                connection = _connect(ws_url, token)
            except Exception:
                raise ProbeError("websocket_unavailable") from None
            try:
                transport = _Transport(connection)
                self.transport = transport
                adapter._request = transport.request
                adapter.send_private = self._capture_private
                adapter.send_reply = self._capture_reply
                original_media_location = adapter.media_location

                async def guarded_media_location(
                    media: Mapping[str, Any], refresh: bool = False,
                ) -> str:
                    """Validate every location before it can reach a saver."""
                    location = await original_media_location(media, refresh=refresh)
                    try:
                        _validate_location(location, cache_root)
                    except ProbeError:
                        self.location_rejected = True
                        raise
                    return location

                adapter.media_location = guarded_media_location
                await self._verify_and_process(
                    adapter, setu, account, user, message_id,
                )
            finally:
                try:
                    connection.close()
                except Exception:
                    pass
                self._collect_archives()

    async def _verify_and_process(
        self,
        adapter: Any,
        setu: Any,
        account: str,
        user: str,
        message_id: str,
    ) -> None:
        """Check identity, scope, quote ownership and the exact command."""
        login = await adapter._request("get_login_info", {})
        login_data = login.get("data")
        if not isinstance(login_data, dict) or str(login_data.get("user_id", "")) != account:
            raise ProbeError("identity_mismatch")

        response = await adapter._request(
            "get_msg", {"message_id": _wire_id(message_id)},
        )
        data = response.get("data")
        if not isinstance(data, dict):
            raise ProbeError("message_unavailable")
        sender = data.get("sender") if isinstance(data.get("sender"), dict) else {}
        sender_id = str(data.get("user_id") or sender.get("user_id") or "")
        if (str(data.get("message_type", "")) != "private" or
                data.get("group_id") not in (None, "", 0, "0")):
            raise ProbeError("message_not_private")
        if sender_id != user or str(sender.get("user_id") or sender_id) != user:
            raise ProbeError("sender_mismatch")
        target_id = data.get("target_id")
        if target_id not in (None, "") and str(target_id) != account:
            raise ProbeError("message_target_mismatch")
        returned_id = data.get("message_id")
        if returned_id is not None and str(returned_id) != message_id:
            raise ProbeError("message_id_mismatch")

        packet = dict(data)
        if not packet.get("self_id"):
            packet["self_id"] = account
        event = adapter._to_event(packet)
        if event is None:
            raise ProbeError("event_unavailable")
        if (event.conversation_kind != "private" or event.conversation_id != user or
                event.sender_id != user):
            raise ProbeError("event_scope_mismatch")
        if str(event.reply_context.get("self_id", "")) != account:
            raise ProbeError("self_mismatch")

        command_text = "".join(
            str(segment.data.get("text", ""))
            for segment in event.segments if segment.kind == "text"
        )
        if event.text.strip() != DIRECT_WORD or command_text.strip() != DIRECT_WORD:
            raise ProbeError("command_mismatch")
        kinds = [segment.kind for segment in event.segments]
        if kinds.count("reply") != 1 or any(kind not in {"reply", "text"} for kind in kinds):
            raise ProbeError("command_shape_mismatch")

        quoted_id = str(event.reply_context.get("quoted_message_id") or "")
        if not quoted_id:
            raise ProbeError("quote_missing")
        quoted_response = await adapter._request(
            "get_msg", {"message_id": _wire_id(quoted_id)},
        )
        quoted_data = quoted_response.get("data")
        if not isinstance(quoted_data, dict):
            raise ProbeError("quote_unavailable")
        quoted_sender_data = (quoted_data.get("sender")
                              if isinstance(quoted_data.get("sender"), dict) else {})
        quoted_user = str(quoted_data.get("user_id") or
                          quoted_sender_data.get("user_id") or "")
        if (str(quoted_data.get("message_type", "")) != "private" or
                quoted_data.get("group_id") not in (None, "", 0, "0")):
            raise ProbeError("quote_session_mismatch")
        if quoted_user != user:
            raise ProbeError("quote_ownership_mismatch")
        quoted_target = quoted_data.get("target_id")
        if quoted_target not in (None, "") and str(quoted_target) != account:
            raise ProbeError("quote_session_mismatch")
        participants = {quoted_user, str(quoted_data.get("target_id") or "")} - {""}
        if not participants or not participants.issubset({user, account}):
            raise ProbeError("quote_session_mismatch")
        quoted_segments, quoted_sender = await adapter.quoted_message(event)
        if not quoted_segments:
            raise ProbeError("quote_unavailable")
        if quoted_sender != user:
            raise ProbeError("quote_ownership_mismatch")
        if not any(segment.kind in {"file", "forward"} for segment in quoted_segments):
            raise ProbeError("quote_source_missing")
        if not adapter._is_authorized(event) or not setu.is_authorized(event):
            raise ProbeError("scope_not_authorized")

        self.processed = True
        with contextlib.redirect_stdout(io.StringIO()), \
                contextlib.redirect_stderr(io.StringIO()):
            await adapter._process_event(event)

    def finalize(self) -> None:
        """Build the safe JSON summary from the collected facts."""
        summary = self.summary
        if self.transport is not None:
            summary["actions"] = dict(sorted(self.transport.actions.items()))
            if self.transport.violations:
                self.problems.append("forbidden_action")
            if self.transport.errors:
                self.problems.append("transport_error")
        summary["archives"] = self.archives

        start = result = other = 0
        reported_saved: Optional[int] = None
        reported_failed: Optional[int] = None
        for text in self.captured_private:
            stripped = text.strip()
            if stripped.startswith("正在保存"):
                start += 1
            elif stripped.startswith("归档完成"):
                result += 1
                saved = re.search(r"已保存\s*(\d+)\s*项", stripped)
                failed = re.search(r"失败\s*(\d+)\s*项", stripped)
                if saved:
                    value = int(saved.group(1))
                    reported_saved = (value if reported_saved is None
                                      else max(reported_saved, value))
                if failed:
                    value = int(failed.group(1))
                    reported_failed = (value if reported_failed is None
                                       else max(reported_failed, value))
            else:
                other += 1
        summary["feedback"] = {"start": start, "result": result, "other": other}

        if self.processed:
            if self.handler_called:
                self.problems.append("handler_called")
            if self.reply_count:
                self.problems.append("unexpected_reply")
            if not self.private_target_ok:
                self.problems.append("private_target_mismatch")
            if self.location_rejected:
                self.problems.append("media_location_rejected")
            if start != 1:
                self.problems.append("start_feedback_count")
            if result != 1:
                self.problems.append("result_feedback_count")
            if other:
                self.problems.append("other_feedback")
            if result and reported_failed is None:
                self.problems.append("result_unparsed")
            if reported_failed:
                self.problems.append("reported_failures")
            if not self.archives:
                self.problems.append("no_archive")
            if reported_saved is not None and reported_saved != len(self.archives):
                self.problems.append("saved_count_mismatch")

        summary["problems"] = sorted(set(self.problems))
        summary["failed"] = bool(summary["problems"]) or "error" in summary


def main(argv: Optional[List[str]] = None) -> int:
    """Run the probe and always print one summary JSON object."""
    logging.disable(logging.CRITICAL)
    parser = argparse.ArgumentParser(
        description="Isolated Kisara Setu direct-save acceptance probe.",
    )
    parser.add_argument(
        "--adapted", action="store_true",
        help="load OicqSetuProcessor from the adjacent oicq_setu module",
    )
    args = parser.parse_args(argv)
    probe = _Probe(adapted=args.adapted)
    try:
        asyncio.run(probe.run())
    except ProbeError as error:
        probe.summary["error"] = error.code
    except Exception as error:
        probe.summary["error"] = type(error).__name__
    finally:
        try:
            probe.finalize()
        except Exception:
            probe.summary["failed"] = True
            probe.summary.setdefault("problems", []).append("summary_failed")
        print(json.dumps(probe.summary, ensure_ascii=False, sort_keys=True))
    if "error" in probe.summary:
        return 2
    return 1 if probe.summary["failed"] else 0


if __name__ == "__main__":
    sys.exit(main())
