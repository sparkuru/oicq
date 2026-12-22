# -*- coding: utf-8 -*-
"""Experimental application-side SetuProcessor adapter for the oicq cache.

The oicq protocol side only exposes opaque identifiers.  This adapter maps a
registered identifier plus its exact cache path to an already-open regular file
and hands the binary stream to Kisara's ``SetuFileSaver``.  A caller-supplied
path, URL, unregistered identifier or non-regular file is never accepted.

This file belongs to ``experiments/onebot-interop`` only.  It adds no business
code to the oicq runtime, bot or protocol side.
"""

from __future__ import annotations

import contextlib
import errno
import io
import os
import re
import stat
from typing import BinaryIO, Optional, Tuple, Union

__all__ = [
    "IMAGE_MAX_BYTES",
    "FILE_MAX_BYTES",
    "OicqSetuProcessor",
    "SetuLocalFileUnavailable",
    "SetuSourceError",
]

# Identifiers issued by the oicq runtime.  Lowercase hex only.
IMAGE_TOKEN = re.compile(r"^oicq-image-[0-9a-f]{32}$")
FILE_TOKEN = re.compile(r"^ofile_[0-9a-f]{32}$")
IMAGE_NAME = re.compile(r"^(oicq-image-[0-9a-f]{32})\.([a-z0-9]+)$")

# The image registry writes exactly these extensions.
SAFE_IMAGE_EXTENSIONS = ("png", "jpg", "gif", "webp", "bmp")
# Same caps as the oicq image and file registries.
IMAGE_MAX_BYTES = 16 * 1024 * 1024
FILE_MAX_BYTES = 10 * 1024 * 1024

_NAME_KEYS = ("name", "file_name", "filename")
_SIZE_KEYS = ("size", "file_size")
_CONTROL = re.compile(r"[\x00-\x1f\x7f]")


class SetuSourceError(ValueError):
    """A source that is not a registered, contained, regular oicq cache file.

    ``code`` is a short machine-readable reason.  No filesystem path is ever
    included in the message.
    """

    def __init__(self, code: str, detail: str = "") -> None:
        self.code = code
        self.detail = detail or None
        message = code if not detail else f"{code}: {detail}"
        super().__init__(message)


class SetuLocalFileUnavailable(PermissionError):
    """A registered cache entry is absent, so a controlled download may help.

    It intentionally derives from ``PermissionError``: Kisara reacts to that
    exception on the ``file`` source by downloading through its controlled path
    and calling ``save`` again with a ``SpooledTemporaryFile``.  It is not raised
    for an unregistered identifier, a link, a FIFO or any other unsafe entry.
    """


def _make_saver(config):
    """Build the real saver; tests replace this function with a stand-in."""

    from kisara.infrastructure.persistence.setu_files import SetuFileSaver

    return SetuFileSaver(config)


def _safe_name(value) -> Optional[str]:
    """Return a bounded basename or None; directories and controls are dropped."""

    if not isinstance(value, str):
        return None
    text = value.strip().replace("\\", "/").rsplit("/", 1)[-1]
    text = _CONTROL.sub("", text).strip()
    if not text or text in (".", ".."):
        return None
    return text[:255]


def _source_size(source: dict) -> Optional[int]:
    """Read the optional declared size, rejecting malformed or conflicting values."""

    found = set()
    for key in _SIZE_KEYS:
        if key not in source:
            continue
        raw = source[key]
        if raw is None or raw == "":
            continue
        if isinstance(raw, bool):
            raise SetuSourceError("bad-size", key)
        if isinstance(raw, int):
            number = raw
        elif isinstance(raw, float) and raw.is_integer():
            number = int(raw)
        elif isinstance(raw, str) and re.fullmatch(r"\d+", raw.strip()):
            number = int(raw.strip())
        else:
            raise SetuSourceError("bad-size", key)
        if number < 0:
            raise SetuSourceError("bad-size", key)
        # Zero means "unknown" in the oicq segments; it is not comparable.
        if number > 0:
            found.add(number)
    if len(found) > 1:
        raise SetuSourceError("conflicting-size")
    return found.pop() if found else None


class OicqSetuProcessor:
    """Translate oicq cache identifiers into the stream contract of the saver.

    ``config.local_media_root`` must be an absolute path to the read-only shared
    oicq media cache.  Images live directly under it as
    ``oicq-image-<32 lowercase hex>.<safe image extension>``; ordinary files live
    under ``files/ofile_<32 lowercase hex>``.
    """

    def __init__(self, config) -> None:
        raw_root = getattr(config, "local_media_root", None)
        if not isinstance(raw_root, (str, os.PathLike)):
            raise ValueError("config.local_media_root must be a path")
        root = os.fspath(raw_root)
        if isinstance(root, bytes) or not root or "\x00" in root or not os.path.isabs(root):
            raise ValueError("config.local_media_root must be an absolute path")
        root = os.path.normpath(root)
        # The configured root itself must be a real directory, not a link.
        try:
            info = os.lstat(root)
        except FileNotFoundError:
            pass
        else:
            if stat.S_ISLNK(info.st_mode):
                raise ValueError("config.local_media_root must not be a symbolic link")
        self._config = config
        self._root = root
        self._saver = _make_saver(config)

    # ------------------------------------------------------------------ public
    def save(
        self,
        source: dict,
        location: Union[str, BinaryIO],
        timestamp: float,
        remaining: int,
    ):
        """Validate one oicq source and delegate to ``SetuFileSaver.save``.

        A string ``location`` must be the exact canonical absolute cache path.
        The stream form is accepted only for ordinary files, which is what
        Kisara passes after its controlled download.
        """

        canonical, kind, token = self._canonical_source(source)

        if self._is_stream(location):
            if kind != "file":
                raise SetuSourceError("stream-not-allowed")
            size = self._check_stream(location)
            self._accept_size(canonical, size)
            return self._saver.save(canonical, location, timestamp, remaining)

        if isinstance(location, str):
            name = self._canonical_location(location, kind, token)
            if kind == "image":
                # The saver prefers source["name"] over source["file"], so both
                # must carry the real extension instead of the bare stem.
                canonical["file"] = name
                canonical["name"] = name
            with self._open_cache_entry(kind, name, canonical) as stream:
                return self._saver.save(canonical, stream, timestamp, remaining)

        raise TypeError("location must be a string or a binary stream")

    # ---------------------------------------------------------------- source
    def _canonical_source(self, source: dict) -> Tuple[dict, str, str]:
        if not isinstance(source, dict):
            raise SetuSourceError("source-not-dict")
        value = source.get("file")
        if not isinstance(value, str) or not value or "\x00" in value:
            # A forwarded file without a registered identifier is not a success.
            raise SetuSourceError("unregistered-identifier")

        # source["file"] is the registered stem/token only.  An extension is
        # supplied later from the exact cache path.
        if IMAGE_TOKEN.fullmatch(value):
            kind, token = "image", value
        elif FILE_TOKEN.fullmatch(value):
            kind, token = "file", value
        else:
            raise SetuSourceError("unregistered-identifier")

        # kind follows the token, never the caller.  A conflicting or
        # malformed kind would select the wrong archive handling downstream.
        if "kind" in source:
            declared = source["kind"]
            if not isinstance(declared, str) or declared != kind:
                raise SetuSourceError("kind-mismatch")
        canonical = {"kind": kind, "file": token}
        if kind == "image":
            # Both are replaced with token + real extension before delegation.
            canonical["name"] = token
        else:
            for key in _NAME_KEYS:
                if key in source:
                    name = _safe_name(source[key])
                    if name is not None:
                        canonical[key] = name
        size = _source_size(source)
        if size is not None:
            canonical["size"] = size
            if "file_size" in source:
                canonical["file_size"] = size
        return canonical, kind, token

    @staticmethod
    def _accept_size(canonical: dict, actual: int) -> None:
        declared = canonical.get("size")
        if declared is not None and declared != actual:
            raise SetuSourceError("size-mismatch")
        canonical["size"] = actual
        if "file_size" in canonical:
            canonical["file_size"] = actual

    # ---------------------------------------------------------------- streams
    @staticmethod
    def _is_stream(value) -> bool:
        return not isinstance(value, (str, bytes, bytearray, memoryview)) and callable(
            getattr(value, "read", None)
        )

    def _check_stream(self, stream: BinaryIO) -> int:
        if isinstance(stream, io.TextIOBase):
            raise TypeError("text streams are not accepted")
        if not all(callable(getattr(stream, name, None)) for name in ("read", "seek", "tell")):
            raise TypeError("stream must be readable, seekable and sized")
        try:
            probe = stream.read(0)
        except Exception as error:  # noqa: BLE001 - any failure means unusable
            raise TypeError("stream is not readable") from error
        if not isinstance(probe, (bytes, bytearray)):
            raise TypeError("stream must be binary")
        try:
            stream.seek(0, os.SEEK_END)
            size = stream.tell()
            stream.seek(0)
        except Exception as error:  # noqa: BLE001
            raise SetuSourceError("stream-not-seekable") from error
        if isinstance(size, bool) or not isinstance(size, int) or size <= 0:
            raise SetuSourceError("empty-stream")
        if size > FILE_MAX_BYTES:
            raise SetuSourceError("too-large")
        return size

    # -------------------------------------------------------------- locations
    def _canonical_location(self, location: str, kind: str, token: str) -> str:
        """Require the exact canonical absolute path and return its basename."""

        if not location:
            raise SetuSourceError("unsafe-location")
        if "\x00" in location:
            raise SetuSourceError("unsafe-location")
        if not os.path.isabs(location):
            raise SetuSourceError("unsafe-location")
        normalized = os.path.normpath(location)

        if kind == "image":
            name = os.path.basename(normalized)
            match = IMAGE_NAME.fullmatch(name)
            if match is None or match.group(1) != token:
                raise SetuSourceError("unregistered-identifier")
            if match.group(2) not in SAFE_IMAGE_EXTENSIONS:
                raise SetuSourceError("unsafe-extension")
            expected = os.path.join(self._root, name)
        else:
            name = token
            expected = os.path.join(self._root, "files", token)
            if os.path.basename(normalized) != token:
                raise SetuSourceError("unregistered-identifier")

        # Exact text, not just the normalized result: ".", "..", duplicate or
        # trailing separators can normalize to the right path but are refused.
        if location != expected:
            raise SetuSourceError("unsafe-location")
        return name

    # -------------------------------------------------------------------- open
    def _open_root(self) -> int:
        flags = os.O_RDONLY | os.O_DIRECTORY | getattr(os, "O_CLOEXEC", 0)
        flags |= getattr(os, "O_NOFOLLOW", 0)
        try:
            descriptor = os.open(self._root, flags)
        except OSError as error:
            if error.errno == errno.ELOOP:
                raise SetuSourceError("symlink-root") from error
            raise
        info = os.fstat(descriptor)
        if not stat.S_ISDIR(info.st_mode):
            os.close(descriptor)
            raise SetuSourceError("root-not-directory")
        return descriptor

    def _open_directory(self, parent: int, name: str) -> int:
        flags = os.O_RDONLY | os.O_DIRECTORY | getattr(os, "O_CLOEXEC", 0)
        flags |= getattr(os, "O_NOFOLLOW", 0)
        try:
            descriptor = os.open(name, flags, dir_fd=parent)
        except FileNotFoundError as error:
            raise SetuSourceError("missing-directory") from error
        except PermissionError:
            raise
        except OSError as error:
            if error.errno == errno.ELOOP:
                raise SetuSourceError("symlink-directory") from error
            raise SetuSourceError("directory-error") from error
        info = os.fstat(descriptor)
        if not stat.S_ISDIR(info.st_mode):
            os.close(descriptor)
            raise SetuSourceError("not-a-directory")
        return descriptor

    def _lstat_entry(self, parent: int, name: str) -> os.stat_result:
        try:
            info = os.stat(name, dir_fd=parent, follow_symlinks=False)
        except FileNotFoundError as error:
            raise SetuLocalFileUnavailable("registered entry is not cached") from error
        except PermissionError:
            raise
        except OSError as error:
            raise SetuSourceError("unreadable-entry") from error
        if stat.S_ISLNK(info.st_mode):
            raise SetuSourceError("symlink")
        if not stat.S_ISREG(info.st_mode):
            raise SetuSourceError("not-a-regular-file")
        return info

    def _open_regular(self, parent: int, name: str) -> int:
        flags = os.O_RDONLY | getattr(os, "O_CLOEXEC", 0)
        flags |= getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0)
        try:
            return os.open(name, flags, dir_fd=parent)
        except FileNotFoundError as error:
            raise SetuLocalFileUnavailable("registered entry is not cached") from error
        except PermissionError:
            # Kisara's controlled download handles this case for `file`.
            raise
        except OSError as error:
            if error.errno == errno.ELOOP:
                raise SetuSourceError("symlink") from error
            raise SetuSourceError("open-failed") from error

    def _verify_stat(
        self,
        info: os.stat_result,
        expected: os.stat_result,
        limit: int,
        canonical: dict,
    ) -> None:
        if not stat.S_ISREG(info.st_mode):
            raise SetuSourceError("not-a-regular-file")
        if info.st_nlink != 1:
            raise SetuSourceError("hardlink")
        if info.st_size == 0:
            raise SetuSourceError("empty-file")
        if info.st_size > limit:
            raise SetuSourceError("too-large")
        if (info.st_dev, info.st_ino) != (expected.st_dev, expected.st_ino):
            raise SetuSourceError("entry-changed")
        self._accept_size(canonical, info.st_size)

    @contextlib.contextmanager
    def _open_cache_entry(self, kind: str, name: str, canonical: dict):
        root = self._open_root()
        descriptor = -1
        stream = None
        try:
            if kind == "image":
                expected = self._lstat_entry(root, name)
                descriptor = self._open_regular(root, name)
                limit = IMAGE_MAX_BYTES
            else:
                directory = self._open_directory(root, "files")
                try:
                    expected = self._lstat_entry(directory, name)
                    descriptor = self._open_regular(directory, name)
                finally:
                    os.close(directory)
                limit = FILE_MAX_BYTES

            info = os.fstat(descriptor)
            self._verify_stat(info, expected, limit, canonical)
            stream = os.fdopen(descriptor, "rb")
            descriptor = -1
            yield stream
        finally:
            if stream is not None:
                try:
                    stream.close()
                except OSError:
                    pass
            elif descriptor >= 0:
                os.close(descriptor)
            os.close(root)
