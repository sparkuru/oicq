"""Two-phase group quote acceptance across a QQ restart.

Run once before the restart and once after, sharing one temporary state file:

    python3 experiments/onebot-interop/restart-quote.py --before --send --state /tmp/p14-state.json
    # restart QQ here
    python3 experiments/onebot-interop/restart-quote.py --after --send --state /tmp/p14-state.json

PROBE_ACCOUNT, PROBE_USER and PROBE_GROUP come from the local private notes.
The state file stores only salted digests and timestamps, and expires after six
hours. A failed phase stays pending and refuses to run again: inspect group
history before deleting it. Sends are never retried.
"""
from contextlib import contextmanager
from datetime import datetime, timedelta, timezone
import fcntl
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import secrets
import subprocess
import sys
import tempfile
import time
import uuid


KEYS = ("PROBE_ACCOUNT", "PROBE_USER", "PROBE_GROUP")
PEER_CONTAINER = "kisara-kisara-1"
STATE_VERSION = 1
MAX_STATE_AGE = timedelta(hours=6)


def require(condition, reason):
    if not condition:
        raise SystemExit(reason)


def timestamp():
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def stable(value):
    return json.dumps(value, sort_keys=True, separators=(",", ":"), ensure_ascii=False)


def digest(salt, kind, value):
    return hashlib.sha256((salt + "|" + kind + "|" + stable(value)).encode()).hexdigest()


def scope_summary(salt):
    values = {key: os.environ[key] for key in KEYS}
    return {name: digest(salt, "scope", [key, values[key]])
            for name, key in zip(("account", "peer", "group"), KEYS)}


def segment_fingerprint(part):
    kind = part.get("type")
    data = part.get("data", {})
    if kind == "text":
        return ["text", data.get("text")]
    if kind == "at":
        return ["at", str(data.get("qq"))]
    if kind == "reply":
        return ["reply", str(data.get("id"))]
    return [kind, data]


def row_digest(salt, row):
    fingerprint = {
        "id": str(row.get("message_id")),
        "sender": int(row["sender"]["user_id"]),
        "segments": [segment_fingerprint(part) for part in row["message"]],
    }
    return digest(salt, "row", fingerprint)


def text_of(message):
    return "".join(part["data"]["text"] for part in message["message"]
                   if part["type"] == "text").strip()


def refs(message, kind, field):
    return [str(part["data"][field]) for part in message["message"] if part["type"] == kind]


def content(message):
    parts = message["message"]
    require(all(part["type"] in ("text", "image") for part in parts), "unexpected segment")
    return ("".join(part["data"]["text"] for part in parts if part["type"] == "text"),
            sum(part["type"] == "image" for part in parts))


@contextmanager
def phase_lock(path):
    require(path.parent.is_dir(), "state directory does not exist")
    descriptor = os.open(path.parent, os.O_RDONLY | os.O_DIRECTORY | os.O_CLOEXEC)
    try:
        try:
            fcntl.flock(descriptor, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            raise SystemExit("state directory is busy; another phase is active") from None
        yield
    finally:
        os.close(descriptor)


def write_state(path, data):
    require(path.parent.is_dir(), "state directory does not exist")
    require(not path.is_symlink(), "state path must not be a symlink")
    payload = json.dumps(data, indent=2, sort_keys=True) + "\n"
    descriptor, temporary = tempfile.mkstemp(
        prefix="." + path.name + ".", suffix=".tmp", dir=str(path.parent))
    try:
        with os.fdopen(descriptor, "w", encoding="utf-8") as handle:
            descriptor = -1
            os.fchmod(handle.fileno(), 0o600)
            handle.write(payload)
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(temporary, path)
        temporary = None
    finally:
        if descriptor >= 0:
            os.close(descriptor)
        if temporary is not None:
            try:
                os.unlink(temporary)
            except FileNotFoundError:
                pass


def parse_state_time(value):
    require(isinstance(value, str), "invalid state timestamp")
    try:
        moment = datetime.fromisoformat(value)
    except ValueError:
        raise SystemExit("invalid state timestamp") from None
    require(moment.tzinfo is not None, "state timestamp missing timezone")
    return moment


def read_state(path):
    require(not path.is_symlink(), "state file must not be a symlink")
    require(path.is_file(), "state file missing; run --before first")
    state = json.loads(path.read_text())
    require(isinstance(state, dict) and state.get("version") == STATE_VERSION,
            "state version mismatch")
    now = datetime.now(timezone.utc)
    created = parse_state_time(state.get("created"))
    require(created <= now, "state timestamp is in the future")
    require(now - created <= MAX_STATE_AGE, "state is stale; start a new before phase")
    for name in ("completed", "after_pending", "after_completed"):
        if name in state:
            require(parse_state_time(state[name]) <= now,
                    "state timestamp is in the future")
    return state


def reference_module():
    path = Path(__file__).resolve().with_name("kisara-private.py")
    spec = importlib.util.spec_from_file_location("kisara_private_probe", path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def check_scope(keys):
    notes = Path(__file__).resolve().parents[2] / "archive/bot/local-test-peers.md"
    require(notes.is_file(), "local private notes unavailable")
    scope = notes.read_text()
    for key, label in zip(keys, ("被测 Bot", "好友 B", "测试群")):
        value = os.getenv(key, "")
        require(value.isdecimal() and f"| {label} | {value} |" in scope, key + " outside scope")


def inner_command(role, container, *arguments):
    command = ["docker", "exec", "-i"]
    for key in KEYS:
        command.extend(["-e", key])
    return command + [container, "python", "-u", "-", role, *arguments]


def run_peer(phase, arguments):
    summary = None
    with open(__file__, "rb") as source:
        process = subprocess.run(inner_command("peer", PEER_CONTAINER, "--" + phase, *arguments),
                                 stdin=source, stdout=subprocess.PIPE, text=True)
    for line in process.stdout.splitlines():
        if line.startswith("SUMMARY "):
            summary = json.loads(line[len("SUMMARY "):])
        else:
            print(line)
    require(process.returncode == 0, "peer phase failed")
    require(summary is not None, "peer summary missing")
    return summary


def run_window(isolated, phase, peer_arguments, observer_arguments, on_ready):
    with open(__file__, "rb") as source, subprocess.Popen(
            inner_command("isolated", isolated, "--" + phase, *observer_arguments),
            stdin=source, stdout=subprocess.PIPE, text=True) as observer:
        try:
            for line in observer.stdout:
                if line.strip() == "READY":
                    break
                print(line.strip())
            else:
                raise SystemExit("observer did not start")
            on_ready()
            summary = run_peer(phase, peer_arguments)
            try:
                rest = observer.communicate(timeout=30)[0]
            except subprocess.TimeoutExpired:
                raise SystemExit("observer did not finish") from None
            print(rest.strip())
            require(observer.returncode == 0, "observer evidence incomplete")
            return summary
        finally:
            if observer.poll() is None:
                observer.terminate()
                try:
                    observer.wait(timeout=10)
                except subprocess.TimeoutExpired:
                    observer.kill()
                    observer.wait()


def run_before(reference, path):
    with phase_lock(path):
        require(not path.is_symlink() and not path.exists(),
                "state already exists; refusing to reuse an old record")
        salt = secrets.token_hex(16)
        pending = {
            "version": STATE_VERSION,
            "phase": "before-pending",
            "salt": salt,
            "created": timestamp(),
            "scope": scope_summary(salt),
        }
        with reference.isolated_app(True) as isolated:
            summary = run_window(isolated, "before", ["--salt", salt], [],
                                 lambda: write_state(path, pending))
        write_state(path, dict(pending, phase="before", completed=timestamp(), summary=summary))
    print("STATE before recorded")


def run_after(reference, path):
    with phase_lock(path):
        state = read_state(path)
        require(state.get("phase") == "before", "state is not a completed before phase")
        require(state.get("scope") == scope_summary(state["salt"]),
                "state scope does not match PROBE_*")
        expected = {"salt": state["salt"],
                    "request": state["summary"]["request"],
                    "reply": state["summary"]["reply"]}
        pending = dict(state, phase="after-pending", after_pending=timestamp())
        with reference.isolated_app(True) as isolated:
            summary = run_window(
                isolated, "after",
                ["--expected", json.dumps(expected, sort_keys=True)], [],
                lambda: write_state(path, pending))
        write_state(path, dict(pending, phase="after", after_completed=timestamp(),
                               after_summary=summary))
    print("STATE after recorded")


def parse_host_arguments(arguments):
    phase = None
    path = None
    send = False
    index = 0
    while index < len(arguments):
        argument = arguments[index]
        if argument in ("--before", "--after"):
            require(phase is None, "duplicate phase")
            phase = argument[2:]
        elif argument == "--send":
            require(not send, "duplicate --send")
            send = True
        elif argument == "--state":
            require(path is None and index + 1 < len(arguments), "expected one --state PATH")
            index += 1
            path = Path(arguments[index])
        else:
            require(False, "unexpected argument")
        index += 1
    require(phase is not None and send and path is not None,
            "expected <--before|--after> --send --state PATH")
    return phase, path


def main():
    phase, path = parse_host_arguments(sys.argv[1:])
    reference = reference_module()
    check_scope(reference.KEYS)
    if phase == "before":
        run_before(reference, path)
    else:
        run_after(reference, path)


def parse_inner(arguments):
    require(arguments and arguments[0] in ("isolated", "peer"), "unknown inner role")
    role = arguments[0]
    phase = None
    salt = None
    expected = None
    index = 1
    while index < len(arguments):
        argument = arguments[index]
        if argument in ("--before", "--after"):
            require(phase is None, "duplicate inner phase")
            phase = argument[2:]
        elif argument == "--salt":
            require(salt is None and index + 1 < len(arguments), "missing inner salt")
            index += 1
            salt = arguments[index]
        elif argument == "--expected":
            require(expected is None and index + 1 < len(arguments), "missing inner expectation")
            index += 1
            expected = json.loads(arguments[index])
        else:
            require(False, "unexpected inner argument")
        index += 1
    require(phase is not None, "missing inner phase")
    return role, phase, salt, expected


def run_inside(role, phase, salt, expected):
    from websockets.sync.client import connect

    account, peer, group = (int(os.environ[key]) for key in KEYS)
    local = role == "isolated"
    me, other = (account, peer) if local else (peer, account)
    token = (Path("/run/secrets/onebot_token").read_text().strip() if local
             else os.environ["ONEBOT_ACCESS_TOKEN"])
    with connect(os.environ["ONEBOT_WS_URL"], max_size=8388608,
                 additional_headers={"Authorization": "Bearer " + token}) as ws:
        def call(action, **params):
            echo = uuid.uuid4().hex
            ws.send(json.dumps(dict(action=action, params=params, echo=echo)))
            deadline = time.monotonic() + 20
            while True:
                result = json.loads(ws.recv(timeout=deadline - time.monotonic()))
                if result.get("echo") == echo:
                    require(result.get("status") == "ok" and result.get("retcode") == 0,
                            action + " failed")
                    return result["data"]

        require(int(call("get_login_info")["user_id"]) == me, "wrong identity")
        from kisara.config import Settings
        if local:
            os.environ["ONEBOT_ACCESS_TOKEN"] = token
        settings = Settings.from_environment()
        if local:
            require(settings.groups_enabled and settings.allowed_groups == {str(group)}
                    and settings.allowed_users == {str(peer)} and not settings.public_features
                    and not settings.admin_users and not settings.news_push_enabled,
                    "unsafe group scope")
            print("isolated scope OK")
        else:
            require(not settings.groups_enabled, "peer group replies enabled")
            require(any(int(friend["user_id"]) == other for friend in call("get_friend_list")),
                    "missing friend")
            for uid in (account, peer):
                member = call("get_group_member_info", group_id=group, user_id=uid)
                require(int(member["user_id"]) == uid and int(member["group_id"]) == group,
                        "membership mismatch")
                if uid == peer:
                    require(member.get("role") == "admin", "test peer is no longer an admin")
                    print("peer confirmed admin")
        if local and phase == "after":
            for uid, expected_role in ((account, "member"), (peer, "admin")):
                member = call("get_group_member_info", group_id=group, user_id=uid)
                require(int(member["group_id"]) == group and int(member["user_id"]) == uid
                        and member.get("role") == expected_role, "local role mismatch")
            print("isolated roles OK")
        print(role, "identity OK" if local else "identity and membership OK")
        if local:
            print("READY", flush=True)
            observe(call, ws, phase, account, peer, group)
        else:
            exchange(call, phase, salt, expected, account, peer, group)


def observe(call, ws, phase, account, peer, group):
    def incoming(command):
        deadline = time.monotonic() + 90
        while True:
            event = json.loads(ws.recv(timeout=deadline - time.monotonic()))
            if (event.get("post_type") == "message" and event.get("group_id") == group
                    and event.get("user_id") == peer):
                require(text_of(event) == command, "unexpected group message")
                return event

    if phase == "before":
        event = incoming("/ping")
        require(refs(event, "at", "qq") == [str(account)], "wrong mention")
        cached = call("get_msg", message_id=event["message_id"])
        require(cached["group_id"] == group and cached["message"] == event["message"],
                "cache mismatch")
        print("PASS local at event and get_msg")
        return

    event = incoming("/help")
    ids = refs(event, "reply", "id")
    require(len(ids) == 1, "missing or duplicate local reply")
    require(event.get("sender", {}).get("role") == "admin",
            "quoted event missing verified admin role")
    for uid, expected_role in ((account, "member"), (peer, "admin")):
        member = call("get_group_member_info", group_id=group, user_id=uid)
        require(int(member["group_id"]) == group and int(member["user_id"]) == uid
                and member.get("role") == expected_role, "local role mismatch")
    print("PASS local admin event and member directory")
    quoted = call("get_msg", message_id=int(ids[0]))
    require(quoted["group_id"] == group and int(quoted["sender"]["user_id"]) == account
            and content(quoted) == ("pong", 0), "wrong local quote")
    print("PASS local reply event and self pong quote")


def exchange(call, phase, salt, expected, account, peer, group):
    def history():
        return call("get_group_msg_history", group_id=group, count=30)["messages"]

    salt = salt or expected["salt"]
    if phase == "after":
        rows = history()
        require(len(rows) >= 2, "group history too short")
        request, reply = rows[-2:]
        require(int(request["sender"]["user_id"]) == peer
                and int(reply["sender"]["user_id"]) == account,
                "history tail senders moved")
        require(text_of(request) == "/ping" and refs(request, "at", "qq") == [str(account)],
                "history tail is not the before request")
        require(content(reply) == ("pong", 0), "history tail is not the before pong")
        require([row_digest(expected["salt"], row) for row in (request, reply)]
                == [expected["request"], expected["reply"]], "history moved since before")
        print("PASS before exchange still at history tail")
        target = reply["message_id"]
        baseline = {row["message_id"] for row in rows}
    else:
        baseline = {row["message_id"] for row in history()}
    if phase == "before":
        sent = call("send_group_msg", group_id=group, message=[
            {"type": "at", "data": {"qq": str(account)}},
            {"type": "text", "data": {"text": " /ping"}}])["message_id"]
    else:
        sent = call("send_group_msg", group_id=group, message=[
            {"type": "reply", "data": {"id": str(target)}},
            {"type": "text", "data": {"text": " /help"}}])["message_id"]
    deadline = time.monotonic() + 45
    stable_summary = None
    while time.monotonic() < deadline:
        time.sleep(1)
        added = [row for row in history() if row["message_id"] not in baseline]
        require(len(added) <= 2, "unexpected group traffic")
        if len(added) != 2:
            continue
        request, reply = added
        require(str(request["message_id"]) == str(sent)
                and int(request["sender"]["user_id"]) == peer, "unexpected group request")
        require(int(reply["sender"]["user_id"]) == account, "unexpected group reply sender")
        if phase == "before":
            require(refs(request, "at", "qq") == [str(account)] and text_of(request) == "/ping",
                    "unexpected ping request")
            require(content(reply) == ("pong", 0), "wrong pong")
            summary = {"request": row_digest(salt, request),
                       "reply": row_digest(salt, reply)}
        else:
            require(refs(request, "reply", "id") == [str(target)] and text_of(request) == "/help",
                    "unexpected help request")
            text, images = content(reply)
            require(not images and text.startswith("Available commands:") and "\n/ping" in text
                    and len(text.splitlines()) > 1, "wrong help reply")
            summary = {"request": row_digest(salt, request),
                       "reply": row_digest(salt, reply),
                       "lines": len(text.splitlines())}
        if stable_summary is None:
            stable_summary = (summary, time.monotonic())
            continue
        require(stable_summary[0] == summary, "group exchange changed")
        if time.monotonic() - stable_summary[1] >= 3:
            print("PASS", phase, "exchange replies=1 stable")
            print("SUMMARY", json.dumps(summary, sort_keys=True))
            return
    raise SystemExit("group history inconclusive")


if __name__ == "__main__":
    if sys.argv[0] == "-":
        try:
            run_inside(*parse_inner(sys.argv[1:]))
        except Exception as error:
            raise SystemExit(type(error).__name__ + " (details suppressed)") from None
    else:
        try:
            main()
        except Exception as error:
            raise SystemExit(type(error).__name__ + " (details suppressed)") from None
