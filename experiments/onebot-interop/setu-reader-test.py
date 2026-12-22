# -*- coding: utf-8 -*-
"""Offline tests for the experimental oicq SetuProcessor adapter.

The real Kisara ``SetuFileSaver`` is replaced by a stand-in, so this runs on the
host without Kisara, QQ, network or a shared media mount.  Only synthetic files
in a temporary directory are used.

    python3 experiments/onebot-interop/setu-reader-test.py
"""

from __future__ import annotations

import io
import json
import os
import sys
import tempfile
from pathlib import Path
from types import SimpleNamespace

sys.path.insert(0, str(Path(__file__).resolve().parent))

import oicq_setu  # noqa: E402

IMG_A = "oicq-image-" + "a" * 32
IMG_B = "oicq-image-" + "b" * 32
IMG_D = "oicq-image-" + "d" * 32
IMG_E = "oicq-image-" + "e" * 32
IMG_F = "oicq-image-" + "f" * 32
IMG_H = "oicq-image-" + "1" * 32
IMG_O = "oicq-image-" + "2" * 32
IMG_S = "oicq-image-" + "3" * 32
IMG_X = "oicq-image-" + "4" * 32
FILE_A = "ofile_" + "5" * 32
FILE_B = "ofile_" + "6" * 32
FILE_C = "ofile_" + "7" * 32
FILE_D = "ofile_" + "8" * 32
PNG = b"\x89PNG\r\n\x1a\n" + b"synthetic-png-body"

PASSED = []


class CheckFailure(Exception):
    """One named expectation did not hold."""


def check(label, condition):
    if not condition:
        raise CheckFailure(label)
    PASSED.append(label)


def expect_raises(label, exception, action):
    try:
        action()
    except exception as error:
        PASSED.append(label)
        return error
    except Exception as error:  # noqa: BLE001 - report the unexpected type
        raise CheckFailure(f"{label}: got {type(error).__name__}: {error}") from error
    raise CheckFailure(f"{label}: call was accepted")


class FakeSaver:
    """Stand-in for SetuFileSaver that records the delegated call."""

    def __init__(self, result=None):
        self.calls = []
        self.result = {"ok": True} if result is None else result

    def save(self, source, location, timestamp, remaining):
        data = location.read()
        self.calls.append({
            "source": dict(source),
            "data": data,
            "timestamp": timestamp,
            "remaining": remaining,
        })
        return self.result


class FailingSaver:
    def save(self, source, location, timestamp, remaining):
        raise RuntimeError("simulated saver failure")


def make_processor(root, saver):
    """Construct a processor with the saver factory replaced for this call."""

    original = oicq_setu._make_saver
    oicq_setu._make_saver = lambda config: saver
    try:
        return oicq_setu.OicqSetuProcessor(SimpleNamespace(local_media_root=str(root)))
    finally:
        oicq_setu._make_saver = original


def run_save(root, saver, source, location, timestamp=123.5, remaining=4):
    return make_processor(root, saver).save(source, location, timestamp, remaining)


def write(path, data):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(data)
    return path


def temp_parent():
    candidate = "/tmp/opencode"
    return candidate if os.path.isdir(candidate) and os.access(candidate, os.W_OK) else None


def no_calls(label, saver):
    check(label + "_saver_not_called", saver.calls == [])


def reject(label, exception, saver, action):
    expect_raises(label, exception, action)
    no_calls(label, saver)


def test_config(root):
    saver = FakeSaver()
    for label, config in [
        ("relative_root", SimpleNamespace(local_media_root="relative/path")),
        ("missing_root", SimpleNamespace()),
        ("bytes_root", SimpleNamespace(local_media_root=b"/tmp")),
        ("nul_root", SimpleNamespace(local_media_root="/tmp/\x00x")),
    ]:
        expect_raises("config_" + label, ValueError,
                      lambda config=config: make_processor_config(config, saver))

    link = root / "root-link"
    os.symlink(root, link)
    expect_raises("config_symlink_root", ValueError,
                  lambda: make_processor_config(SimpleNamespace(local_media_root=str(link)), saver))


def make_processor_config(config, saver):
    original = oicq_setu._make_saver
    oicq_setu._make_saver = lambda _: saver
    try:
        return oicq_setu.OicqSetuProcessor(config)
    finally:
        oicq_setu._make_saver = original


def test_images(root):
    image = write(root / f"{IMG_A}.png", PNG)
    real_source = {"kind": "image", "file": IMG_A, "name": IMG_A, "size": "", "url": ""}
    snapshot = dict(real_source)
    saver = FakeSaver({"ok": True, "stored": "a"})
    result = run_save(root, saver, real_source, str(image))
    check("image_result_passthrough", result == {"ok": True, "stored": "a"})
    check("image_saver_called_once", len(saver.calls) == 1)
    call = saver.calls[0]
    check("image_kind", call["source"]["kind"] == "image")
    check("image_file_real_extension", call["source"]["file"] == f"{IMG_A}.png")
    check("image_name_real_extension", call["source"]["name"] == f"{IMG_A}.png")
    check("image_bytes", call["data"] == PNG)
    check("image_timestamp", call["timestamp"] == 123.5)
    check("image_remaining", call["remaining"] == 4)
    check("image_source_not_mutated", real_source == snapshot)

    saver = FakeSaver()
    run_save(root, saver, {"file": IMG_A}, str(image))
    check("image_kind_inferred", saver.calls[0]["source"]["kind"] == "image")

    saver = FakeSaver()
    run_save(root, saver, {"kind": "image", "file": IMG_A}, str(image))
    check("image_kind_agrees", saver.calls[0]["source"]["kind"] == "image")

    # kind follows the token; a caller-supplied conflict must not select a
    # different archive path downstream.
    for label, kind in [("file", "file"), ("unknown", "video"), ("number", 1)]:
        saver = FakeSaver()
        reject("image_kind_conflict_" + label, oicq_setu.SetuSourceError, saver,
               lambda kind=kind, saver=saver: run_save(
                   root, saver, {"kind": kind, "file": IMG_A}, str(image)))

    # The string location is the exact canonical absolute path, nothing else.
    bad_locations = [
        ("empty", ""),
        ("token", IMG_A),
        ("relative_name", f"{IMG_A}.png"),
        ("dot_relative", f"./{IMG_A}.png"),
        ("dot_path", f"{root}/./{IMG_A}.png"),
        ("parent_traversal", str(root / "sub" / ".." / f"{IMG_A}.png")),
        ("trailing_separator", str(image) + "/"),
        ("double_separator", str(root) + "//" + f"{IMG_A}.png"),
        ("other_directory", str(root.parent / f"{IMG_A}.png")),
        ("url", f"https://example.com/{IMG_A}.png"),
        ("file_url", f"file://{image}"),
        ("windows", f"C:\\cache\\{IMG_A}.png"),
        ("wrong_token", str(root / f"{IMG_B}.png")),
    ]
    for label, location in bad_locations:
        saver = FakeSaver()
        reject("location_" + label, oicq_setu.SetuSourceError, saver,
               lambda location=location, saver=saver: run_save(
                   root, saver, {"file": IMG_A}, location))

    saver = FakeSaver()
    error = expect_raises("image_missing_is_permission", PermissionError,
                          lambda: run_save(root, saver, {"file": IMG_B}, str(root / f"{IMG_B}.png")))
    check("image_missing_is_download_signal", isinstance(error, oicq_setu.SetuLocalFileUnavailable))
    no_calls("image_missing", saver)

    for label, source in [
        ("with_extension", {"file": f"{IMG_A}.png"}),
        ("uppercase_token", {"file": "oicq-image-" + "A" * 32}),
        ("traversal", {"file": f"../{IMG_A}"}),
        ("absolute", {"file": str(image)}),
        ("no_file", {}),
        ("number", {"file": 42}),
    ]:
        saver = FakeSaver()
        reject("image_source_" + label, oicq_setu.SetuSourceError, saver,
               lambda source=source, saver=saver: run_save(root, saver, source, str(image)))

    # The exact path is used as given; the directory is not scanned for other
    # extensions of the same token.
    write(root / f"{IMG_A}.jpg", b"\xff\xd8\xff" + b"synthetic")
    saver = FakeSaver()
    run_save(root, saver, {"file": IMG_A}, str(image))
    check("image_no_directory_scan", saver.calls[0]["data"] == PNG)

    outside = write(root / "sub" / "outside.png", PNG)
    os.symlink(outside, root / f"{IMG_S}.png")
    saver = FakeSaver()
    reject("image_symlink", oicq_setu.SetuSourceError, saver,
           lambda: run_save(root, saver, {"file": IMG_S}, str(root / f"{IMG_S}.png")))

    write(root / f"{IMG_H}.png", PNG)
    os.link(root / f"{IMG_H}.png", root / "hard-target.png")
    saver = FakeSaver()
    reject("image_hardlink", oicq_setu.SetuSourceError, saver,
           lambda: run_save(root, saver, {"file": IMG_H}, str(root / f"{IMG_H}.png")))

    os.mkfifo(root / f"{IMG_F}.png")
    saver = FakeSaver()
    reject("image_fifo", oicq_setu.SetuSourceError, saver,
           lambda: run_save(root, saver, {"file": IMG_F}, str(root / f"{IMG_F}.png")))

    write(root / f"{IMG_E}.png", b"")
    saver = FakeSaver()
    reject("image_empty", oicq_setu.SetuSourceError, saver,
           lambda: run_save(root, saver, {"file": IMG_E}, str(root / f"{IMG_E}.png")))

    write(root / f"{IMG_O}.png", b"")
    with open(root / f"{IMG_O}.png", "r+b") as file:
        file.truncate(oicq_setu.IMAGE_MAX_BYTES + 1)
    saver = FakeSaver()
    reject("image_oversize", oicq_setu.SetuSourceError, saver,
           lambda: run_save(root, saver, {"file": IMG_O}, str(root / f"{IMG_O}.png")))

    (root / f"{IMG_D}.png").mkdir()
    saver = FakeSaver()
    reject("image_directory", oicq_setu.SetuSourceError, saver,
           lambda: run_save(root, saver, {"file": IMG_D}, str(root / f"{IMG_D}.png")))

    write(root / f"{IMG_X}.svg", b"<svg/>")
    saver = FakeSaver()
    reject("image_unsafe_extension", oicq_setu.SetuSourceError, saver,
           lambda: run_save(root, saver, {"file": IMG_X}, str(root / f"{IMG_X}.svg")))


def test_files(root):
    body = b"synthetic file body"
    path = write(root / "files" / FILE_A, body)
    real_source = {"kind": "file", "file": FILE_A, "name": "报告.pdf", "size": len(body)}
    snapshot = dict(real_source)
    saver = FakeSaver({"ok": True, "stored": "file"})
    result = run_save(root, saver, real_source, str(path))
    check("file_result_passthrough", result == {"ok": True, "stored": "file"})
    call = saver.calls[0]
    check("file_kind", call["source"]["kind"] == "file")
    check("file_token_kept", call["source"]["file"] == FILE_A)
    check("file_name_preserved", call["source"]["name"] == "报告.pdf")
    check("file_size_verified", call["source"]["size"] == len(body))
    check("file_bytes", call["data"] == body)
    check("file_source_not_mutated", real_source == snapshot)

    saver = FakeSaver()
    run_save(root, saver, {"file": FILE_A, "file_size": str(len(body))}, str(path))
    check("file_kind_inferred", saver.calls[0]["source"]["kind"] == "file")
    check("file_string_size", saver.calls[0]["source"]["size"] == len(body))

    for label, kind in [("image", "image"), ("unknown", "video"), ("number", 1)]:
        saver = FakeSaver()
        reject("file_kind_conflict_" + label, oicq_setu.SetuSourceError, saver,
               lambda kind=kind, saver=saver: run_save(
                   root, saver, {"kind": kind, "file": FILE_A}, str(path)))

    for label, location in [
        ("empty", ""),
        ("token", FILE_A),
        ("relative_path", f"files/{FILE_A}"),
        ("wrong_directory", str(root / FILE_A)),
        ("dot_path", f"{root}/files/./{FILE_A}"),
        ("parent_traversal", str(root / "sub" / ".." / "files" / FILE_A)),
        ("trailing_separator", str(path) + "/"),
        ("double_separator", str(root) + "//files/" + FILE_A),
    ]:
        saver = FakeSaver()
        reject("file_location_" + label, oicq_setu.SetuSourceError, saver,
               lambda location=location, saver=saver: run_save(
                   root, saver, {"file": FILE_A}, location))

    saver = FakeSaver()
    expect_raises("file_missing_is_permission", PermissionError,
                  lambda: run_save(root, saver, {"file": FILE_B}, str(root / "files" / FILE_B)))
    no_calls("file_missing", saver)

    saver = FakeSaver()
    reject("file_size_mismatch", oicq_setu.SetuSourceError, saver,
           lambda: run_save(root, saver, {"file": FILE_A, "size": len(body) + 1}, str(path)))

    saver = FakeSaver()
    reject("file_conflicting_size", oicq_setu.SetuSourceError, saver,
           lambda: run_save(root, saver, {"file": FILE_A, "size": 3, "file_size": 4}, str(path)))

    saver = FakeSaver()
    reject("file_bad_size", oicq_setu.SetuSourceError, saver,
           lambda: run_save(root, saver, {"file": FILE_A, "size": True}, str(path)))

    saver = FakeSaver()
    run_save(root, saver, {"file": FILE_A, "name": "../../evil.sh"}, str(path))
    stored = saver.calls[0]["source"]["name"]
    check("file_unsafe_name_sanitized", stored == "evil.sh")
    check("file_no_separator_in_name", "/" not in stored and "\\" not in stored)

    write(root / "files" / FILE_C, b"")
    saver = FakeSaver()
    reject("file_empty", oicq_setu.SetuSourceError, saver,
           lambda: run_save(root, saver, {"file": FILE_C}, str(root / "files" / FILE_C)))

    write(root / "files" / FILE_B, b"linked")
    os.link(root / "files" / FILE_B, root / "files" / "hard-target")
    saver = FakeSaver()
    reject("file_hardlink", oicq_setu.SetuSourceError, saver,
           lambda: run_save(root, saver, {"file": FILE_B}, str(root / "files" / FILE_B)))

    os.symlink(root / "files" / FILE_A, root / "files" / FILE_D)
    saver = FakeSaver()
    reject("file_symlink", oicq_setu.SetuSourceError, saver,
           lambda: run_save(root, saver, {"file": FILE_D}, str(root / "files" / FILE_D)))


def test_streams(root):
    with tempfile.SpooledTemporaryFile(max_size=1024) as stream:
        stream.write(b"downloaded file")
        stream.seek(0)
        saver = FakeSaver()
        run_save(root, saver, {"kind": "file", "file": FILE_A, "name": "a.txt"}, stream)
        check("stream_file_accepted", saver.calls[0]["data"] == b"downloaded file")
        check("stream_file_kind", saver.calls[0]["source"]["kind"] == "file")
        check("stream_file_name", saver.calls[0]["source"]["name"] == "a.txt")

    saver = FakeSaver()
    run_save(root, saver, {"file": FILE_A}, io.BytesIO(b"bytes io"))
    check("stream_bytesio_accepted", saver.calls[0]["data"] == b"bytes io")

    # Images are read from the exact cache path, never from a stream.
    with tempfile.SpooledTemporaryFile(max_size=1024) as stream:
        stream.write(PNG)
        stream.seek(0)
        saver = FakeSaver()
        reject("stream_image_rejected", oicq_setu.SetuSourceError, saver,
               lambda stream=stream, saver=saver: run_save(
                   root, saver, {"kind": "image", "file": IMG_A}, stream))

    saver = FakeSaver()
    reject("stream_text_rejected", TypeError, saver,
           lambda: run_save(root, saver, {"file": FILE_A}, io.StringIO("text")))

    saver = FakeSaver()
    reject("stream_empty_rejected", oicq_setu.SetuSourceError, saver,
           lambda: run_save(root, saver, {"file": FILE_A}, io.BytesIO(b"")))

    saver = FakeSaver()
    reject("stream_oversize_rejected", oicq_setu.SetuSourceError, saver,
           lambda: run_save(root, saver, {"file": FILE_A},
                            io.BytesIO(b"x" * (oicq_setu.FILE_MAX_BYTES + 1))))

    class ReadOnly:
        def read(self, size=-1):
            return b"x"

    saver = FakeSaver()
    reject("stream_nonseekable_rejected", TypeError, saver,
           lambda: run_save(root, saver, {"file": FILE_A}, ReadOnly()))

    saver = FakeSaver()
    reject("stream_object_rejected", TypeError, saver,
           lambda: run_save(root, saver, {"file": FILE_A}, object()))

    # A forwarded file without a registered identifier never fakes success.
    saver = FakeSaver()
    reject("stream_without_identifier", oicq_setu.SetuSourceError, saver,
           lambda: run_save(root, saver, {"file": "report.pdf"}, io.BytesIO(b"data")))

    saver = FakeSaver()
    reject("stream_without_file", oicq_setu.SetuSourceError, saver,
           lambda: run_save(root, saver, {}, io.BytesIO(b"data")))


def test_saver_failure(root):
    expect_raises("saver_exception_propagates", RuntimeError,
                  lambda: run_save(root, FailingSaver(), {"file": FILE_A},
                                   str(root / "files" / FILE_A)))


def run():
    with tempfile.TemporaryDirectory(prefix="setu-reader-", dir=temp_parent()) as directory:
        root = Path(directory)
        (root / "files").mkdir()
        test_config(root)
        test_images(root)
        test_files(root)
        test_streams(root)
        test_saver_failure(root)
    return len(PASSED)


def main():
    try:
        count = run()
    except CheckFailure as error:
        print(json.dumps({"ok": False, "failed": str(error), "passed": PASSED}, ensure_ascii=False))
        return 1
    except Exception as error:  # noqa: BLE001
        print(json.dumps({
            "ok": False,
            "error": type(error).__name__,
            "message": str(error),
            "passed": PASSED,
        }, ensure_ascii=False))
        return 1
    print(json.dumps({"ok": True, "checks": count, "mode": "offline-fake-saver"}, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    sys.exit(main())
