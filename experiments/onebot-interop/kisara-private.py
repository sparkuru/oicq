"""Run locally with PROBE_ACCOUNT, PROBE_USER and PROBE_GROUP from local-test-peers.md.
Default checks identities, friendship and membership. --verify-media reads history only. Never retry a failed send.
--send --group temporarily replaces the isolated app with a single-group instance.
--send runs private text commands. Use --include-tarot only with a non-responding peer:
Kisara can parse the first word of a reading as a new command.
"""
from contextlib import contextmanager
import json
import os
from pathlib import Path
import subprocess
import sys
import time
import uuid


def require(condition, reason):
    if not condition:
        raise SystemExit(reason)


def run_inside(role, send):
    from websockets.sync.client import connect

    account, peer, group = (int(os.environ[k]) for k in KEYS)
    local = role == "isolated"
    me, other = (account, peer) if local else (peer, account)
    token = (Path("/run/secrets/onebot_token").read_text().strip() if local
             else os.environ["ONEBOT_ACCESS_TOKEN"])
    with connect(os.environ["ONEBOT_WS_URL"], max_size=8388608,
                 additional_headers={"Authorization": "Bearer " + token}) as ws:
        notices = []

        def call(action, **params):
            echo = uuid.uuid4().hex
            ws.send(json.dumps(dict(action=action, params=params, echo=echo)))
            deadline = time.monotonic() + 20
            while True:
                result = json.loads(ws.recv(timeout=deadline - time.monotonic()))
                if result.get("notice_type") == "group_recall":
                    notices.append(result)
                if result.get("echo") == echo:
                    require(result.get("status") == "ok" and result.get("retcode") == 0,
                            action + " failed")
                    return result["data"]

        require(int(call("get_login_info")["user_id"]) == me, "wrong identity")
        if "--verify-media" in sys.argv and local:
            from kisara.config import Settings
            os.environ["ONEBOT_ACCESS_TOKEN"] = token
            media_expectations(Settings.from_environment(), peer)
            print("READY")
            return
        if "--group" in sys.argv:
            from kisara.config import Settings
            if local:
                os.environ["ONEBOT_ACCESS_TOKEN"] = token
            settings = Settings.from_environment()
            if local:
                require(settings.groups_enabled and settings.allowed_groups == {str(group)}
                        and settings.allowed_users == {str(peer)} and not settings.public_features
                        and not settings.admin_users and not settings.news_push_enabled,
                        "unsafe group scope")
            else:
                require(not settings.groups_enabled, "peer group replies enabled")
        if local and "--group" not in sys.argv:
            print(role, "peer listed", any(int(f["user_id"]) == other for f in call("get_friend_list")))
            print(role, "identity OK")
            return
        if not local:
            require(any(int(f["user_id"]) == other for f in call("get_friend_list")), "missing friend")
        # Only the peer checks membership before sending. A local directory
        # query here would mask missing role evidence after a cold start.
        for uid in (() if local else (account, peer)):
            member = call("get_group_member_info", group_id=group, user_id=uid)
            require(int(member["user_id"]) == uid and int(member["group_id"]) == group,
                    "membership mismatch")
            if uid == peer and "--group" in sys.argv:
                require(member.get("role") == "admin", "test peer is no longer an admin")
                print("peer confirmed admin")
        print(role, "identity OK" if local else "identity and membership OK")
        if "--verify-media" in sys.argv:
            rows = call("get_group_msg_history", group_id=group, count=10)["messages"]
            request, reply = rows[-2:]
            text_hash, cards, _ = json.loads(sys.argv[-1])
            require(int(request["sender"]["user_id"]) == peer
                    and content(request) == ("/tarot spread", 0)
                    and int(reply["sender"]["user_id"]) == account
                    and digest(content(reply)[0]) == text_hash
                    and [p["type"] for p in reply["message"]] == ["text"] + ["image"] * len(cards),
                    "latest exchange does not match today's spread")
            return collect_cards(call, reply, cards)
        if "--media" in sys.argv:
            if local:
                media_expectations(settings, peer)
                print("READY")
                return
            return media_regress(call, account, peer, group)
        if "--recall" in sys.argv:
            return recall_probe(call, ws, local, account, peer, group, notices)
        if local:
            print("READY")
            deadline = time.monotonic() + 105
            for expected, kind in (("/ping", "at"), ("/help", "reply")):
                while True:
                    event = json.loads(ws.recv(timeout=deadline - time.monotonic()))
                    if (event.get("post_type") == "message" and event.get("group_id") == group
                            and event.get("user_id") == peer):
                        break
                parts = event["message"]
                require("".join(p["data"]["text"] for p in parts if p["type"] == "text").strip()
                        == expected, "unexpected incoming command")
                refs = [p["data"] for p in parts if p["type"] == kind]
                require(len(refs) == 1, "missing or duplicate local " + kind)
                cached = call("get_msg", message_id=event["message_id"])
                require(cached["message"] == parts and cached["group_id"] == group, "cache mismatch")
                if kind == "at":
                    require(str(refs[0]["qq"]) == str(account), "wrong mention")
                else:
                    require(event.get("sender", {}).get("role") == "admin",
                            "quoted event missing verified admin role")
                    for uid, expected_role in ((account, "member"), (peer, "admin")):
                        member = call("get_group_member_info", group_id=group, user_id=uid)
                        require(int(member["group_id"]) == group and int(member["user_id"]) == uid
                                and member.get("role") == expected_role, "local role mismatch")
                    print("PASS local admin event and member directory")
                    quoted = call("get_msg", message_id=int(refs[0]["id"]))
                    require(quoted["group_id"] == group and quoted["sender"]["user_id"] == account
                            and content(quoted) == ("pong", 0), "wrong local quote")
                print("PASS local", kind, "event and get_msg")
            return
        if send and not local and "--group" in sys.argv:
            return group_regress(call, account, peer, group)
        if send and not local:
            regress(call, account, peer)


def media_expectations(settings, peer):
    from kisara.application.services.tarot import TarotReader
    from kisara.application.services.chat import ChatPolicy, ChatResponder

    text, images = TarotReader(image_dir=settings.tarot_image_dir).reading_with_images(
        str(peer), settings.instance_id, "spread")
    require(3 <= len(images) <= 7 and len(images) == len(text.splitlines()) - 1,
            "incomplete local card set")
    chat = ChatResponder(ChatPolicy(library=settings.chat_library))
    replies = chat._responses["早啊"]
    require(all("{" not in reply for reply in replies), "dynamic chat template")
    print("EXPECT", json.dumps([digest(text), [digest(uri) for uri in images],
                                [digest(reply) for reply in replies]]))


def digest(value):
    import hashlib
    return hashlib.sha256(value.encode()).hexdigest()


def collect_cards(call, reply, expected):
    paths = [call("get_image", file=p["data"]["file"])["file"] for p in reply["message"][1:]]
    print("CARDS", json.dumps([expected, paths]))


def verify_cards(expected, paths):
    from PIL import Image, ImageChops, ImageStat

    cards = {digest(p.resolve().as_uri()): p for p in Path("/app/tarot-cards").glob("*/*.png")}
    def pixels(path):
        with Image.open(path) as image:
            require(image.width * image.height <= 12000000, "oversized card")
            return image.convert("RGBA")

    originals = [pixels(cards[key]) for key in expected]
    errors = []
    require(len(paths) == len(originals) and 3 <= len(paths) <= 7, "card count mismatch")
    for index, filename in enumerate(paths):
        path = Path(filename).resolve()
        require(path.is_relative_to("/app/.config/QQ") and path.is_file(), "peer image unavailable")
        image = pixels(path)
        require(image.size == originals[index].size, "card size mismatch")
        scores = []
        for original in originals:
            if original.size != image.size:
                scores.append(float("inf"))
                continue
            rms = ImageStat.Stat(ImageChops.difference(image, original)).rms
            scores.append((sum(x*x for x in rms) / 4) ** 0.5 / 255)
        require(scores[index] < 0.03 and scores.count(min(scores)) == 1
                and scores.index(min(scores)) == index, "card pixel or order mismatch")
        errors.append(scores[index])
    print("PASS decoded peer cards in order", len(errors), "max RMSE", round(max(errors), 5))


def media_regress(call, account, peer, group):
    text_hash, cards, replies = json.loads(sys.argv[-1])
    def history():
        return call("get_group_msg_history", group_id=group, count=30)["messages"]

    for command in ("/chat 早啊", "/tarot spread"):
        before = {m["message_id"] for m in history()}
        sent = call("send_group_msg", group_id=group, message=command)["message_id"]
        deadline = time.monotonic() + 55
        observed = None
        while time.monotonic() < deadline:
            time.sleep(1)
            added = [m for m in history() if m["message_id"] not in before]
            require(len(added) <= 2, "extra group traffic")
            if len(added) != 2:
                continue
            request, reply = added
            require(request["message_id"] == sent and int(request["sender"]["user_id"]) == peer
                    and content(request) == (command, 0) and int(reply["sender"]["user_id"]) == account,
                    "wrong group exchange")
            text, images = content(reply)
            if command.startswith("/chat"):
                require(not images and digest(text) in replies, "unexpected phrasebook reply")
            else:
                require(digest(text) == text_hash and
                        [p["type"] for p in reply["message"]] == ["text"] + ["image"] * len(cards),
                        "wrong spread text or segments")
            if observed is None:
                observed = time.monotonic()
            elif time.monotonic() - observed >= 3:
                print("PASS", command, "replies=1 chars=", len(text), "images=", images)
                if images:
                    collect_cards(call, reply, cards)
                break
        else:
            raise SystemExit("group media history inconclusive")


def recall_probe(call, ws, local, account, peer, group, notices):
    marker = "P14 " + sys.argv[-1]
    answer = marker + " OK"

    def incoming(text):
        deadline = time.monotonic() + 60
        while time.monotonic() < deadline:
            event = json.loads(ws.recv(timeout=deadline - time.monotonic()))
            if (event.get("post_type") == "message" and event.get("group_id") == group
                    and event.get("user_id") == peer):
                require(body(event) == text, "unexpected group message")
                return event
        raise SystemExit("missing group message")

    def body(row):
        return "".join(p["data"]["text"] for p in row["message"] if p["type"] == "text").strip()

    def refs(row, kind, field):
        return [str(p["data"][field]) for p in row["message"] if p["type"] == kind]

    def history():
        return call("get_group_msg_history", group_id=group, count=30)["messages"]

    if local:
        print("READY")
        event = incoming(marker)
        source = event["message_id"]
        cached = call("get_msg", message_id=source)
        require(cached["group_id"] == group and cached["sender"]["user_id"] == peer
                and content(cached) == (marker, 0), "wrong source")
        result = call("send_group_msg", group_id=group, message=[
            {"type": "reply", "data": {"id": str(source)}},
            {"type": "at", "data": {"qq": str(peer)}},
            {"type": "text", "data": {"text": answer}}])
        print("local submission", "positive ID" if result["message_id"] else "unconfirmed")
        command = incoming("/recall")
        ids = refs(command, "reply", "id")
        require(command["sender"].get("role") == "admin" and len(ids) == 1,
                "missing local admin role or reply")
        print("PASS local admin command with quote")
        return

    before = {m["message_id"] for m in history()}
    source = call("send_group_msg", group_id=group, message=marker)["message_id"]
    deadline = time.monotonic() + 45
    stable = None
    while time.monotonic() < deadline:
        time.sleep(1)
        added = [m for m in history() if m["message_id"] not in before]
        require(len(added) <= 2, "unexpected group traffic")
        if len(added) != 2:
            continue
        request, reply = added
        require(request["message_id"] == source and int(request["sender"]["user_id"]) == peer
                and content(request) == (marker, 0) and int(reply["sender"]["user_id"]) == account
                and body(reply) == answer and refs(reply, "reply", "id") == [str(source)]
                and refs(reply, "at", "qq") == [str(peer)]
                and all(p["type"] in ("text", "reply", "at") for p in reply["message"]),
                "wrong outbound reference, mention or body")
        target = reply["message_id"]
        require(target and target != source and target not in before, "invalid new target")
        if stable is None:
            stable = target
            continue
        require(stable == target, "target changed")
        break
    else:
        raise SystemExit("outbound group history inconclusive")
    print("PASS peer verified one new reply with one mention")
    command = call("send_group_msg", group_id=group, message=[
        {"type": "reply", "data": {"id": str(target)}},
        {"type": "text", "data": {"text": " /recall"}}])["message_id"]
    deadline = time.monotonic() + 30
    while time.monotonic() < deadline:
        time.sleep(1)
        rows = history()
        added = [m for m in rows if m["message_id"] not in before]
        matches = [n for n in notices if n.get("group_id") == group and n.get("message_id") == target
                   and n.get("user_id") == account and n.get("operator_id") == account]
        if matches:
            require(len(matches) == 1, "duplicate recall notice")
            require(any(m["message_id"] == source and body(m) == marker for m in added),
                    "original marker missing")
            require(any(m["message_id"] == command and int(m["sender"]["user_id"]) == peer
                        and body(m) == "/recall" for m in added), "missing recall command")
            print("PASS peer group_recall matched target, author and operator")
            return
    raise SystemExit("peer recall notice inconclusive")


def group_regress(call, account, peer, group):
    def history():
        return call("get_group_msg_history", group_id=group, count=30)["messages"]

    for command in ("/ping", "/help"):
        before = {m["message_id"] for m in history()}
        if command == "/ping":
            prefix = {"type": "at", "data": {"qq": str(account)}}
        else:
            prefix = {"type": "reply", "data": {"id": str(pong_id)}}
        sent = call("send_group_msg", group_id=group, message=[
            prefix, {"type": "text", "data": {"text": " " + command}}])["message_id"]
        deadline = time.monotonic() + 45
        observed = None
        while time.monotonic() < deadline:
            time.sleep(1)
            added = [m for m in history() if m["message_id"] not in before]
            require(len(added) <= 2, "unexpected group traffic")
            if len(added) != 2:
                continue
            request, reply = added
            require(request["message_id"] == sent and int(request["sender"]["user_id"]) == peer
                    and int(reply["sender"]["user_id"]) == account, "unexpected group senders")
            parts = request["message"]
            require([p for p in parts if p["type"] == prefix["type"]] == [prefix]
                    and "".join(p["data"]["text"] for p in parts if p["type"] == "text").strip()
                    == command, "unexpected group command or reference")
            text, images = content(reply)
            require(not images and (text == "pong" if command == "/ping" else
                    text.startswith("Available commands:") and "\n/ping" in text), "wrong reply")
            if observed is None:
                observed = time.monotonic()
            elif time.monotonic() - observed >= 3:
                print("PASS", command, prefix["type"], "replies=1 lines=", len(text.splitlines()))
                pong_id = reply["message_id"]
                break
        else:
            raise SystemExit("group history inconclusive")


def content(message):
    parts = message["message"]
    require(all(p["type"] in ("text", "image") for p in parts), "unexpected segment")
    return ("".join(p["data"]["text"] for p in parts if p["type"] == "text"),
            sum(p["type"] == "image" for p in parts))


def regress(call, account, peer):
    def history():
        return call("get_friend_msg_history", user_id=account, count=30)["messages"]

    checks = {
        "/ping": lambda t: t == "pong",
        "/help": lambda t: t.startswith("Available commands:") and "\n/ping" in t and "\n/tarot" in t,
        "/roll 9 9 4": lambda t: t == "Rolled 4 values (range: 9 to 9): 9, 9, 9, 9.",
        "/eat": lambda t: t.startswith("Try one of these: ") and t.count(" | ") == 4,
        "/tarot single": lambda t: t.startswith("Tarot for ") and len(t.splitlines()) == 2,
        "/tarot spread": lambda t: t.startswith("Tarot for ") and len(t.splitlines()) > 2,
    }
    for command, check in checks.items():
        if command.startswith("/tarot") and "--include-tarot" not in sys.argv:
            continue
        before = {m["message_id"] for m in history()}
        print("Sending once", command)
        sent = call("send_private_msg", user_id=account, message=command)["message_id"]
        deadline = time.monotonic() + 45
        observed = None
        while time.monotonic() < deadline:
            time.sleep(1)
            added = [m for m in history() if m["message_id"] not in before]
            if len(added) > 2:
                if any(int(m["sender"]["user_id"]) == peer and
                       content(m) == ("Usage: /tarot [single|spread]", 0) for m in added[2:]):
                    raise SystemExit("peer sent tarot usage response, stopping")
                raise SystemExit("extra history entries")
            if len(added) == 2:
                request, reply = added
                require(request["message_id"] == sent and int(request["sender"]["user_id"]) == peer
                        and content(request) == (command, 0)
                        and int(reply["sender"]["user_id"]) == account, "unexpected history")
                text, images = content(reply)
                lines = len(text.splitlines())
                require(check(text) and images == (lines - 1 if command.startswith("/tarot") else 0),
                        f"unexpected response chars={len(text)} lines={lines} images={images}")
                if observed is None:
                    observed = time.monotonic()
                elif time.monotonic() - observed >= 3:
                    print(f"PASS {command} replies=1 chars={len(text)} lines={lines} images={images}")
                    break
        else:
            raise SystemExit("history inconclusive")


@contextmanager
def isolated_app(group_mode):
    normal = "kisara-oicq-local-kisara-1"
    if not group_mode:
        yield normal
        return
    stack = [str(Path(__file__).resolve().parents[2] / "bot/deploy/stack"), "kisara"]
    active = subprocess.check_output(["docker", "inspect", "-f", "{{.State.Running}}", normal],
                                     text=True).strip()
    require(active == "true", "isolated app is not running")
    probe = None
    try:
        subprocess.run(stack + ["stop"], check=True)
        probe = subprocess.check_output(stack + [
            "run", "--rm", "--no-deps", "-d", "--name", "oicq-kisara-probe",
            "-e", "ONEBOT_GROUPS_ENABLED=true", "-e", "ONEBOT_ALLOWED_GROUPS=" + os.environ["PROBE_GROUP"],
            "kisara"], text=True).strip()
        for _ in range(30):
            logs = subprocess.check_output(["docker", "logs", probe], stderr=subprocess.STDOUT)
            if b"OneBot WebSocket connected" in logs:
                break
            time.sleep(1)
        else:
            raise SystemExit("group app did not connect")
        yield probe
    finally:
        if probe:
            subprocess.run(["docker", "stop", probe], check=True, stdout=subprocess.DEVNULL)
        subprocess.run(stack + ["start"], check=True)


KEYS = ("PROBE_ACCOUNT", "PROBE_USER", "PROBE_GROUP")
if __name__ == "__main__":
    if sys.argv[0] == "-":
        try:
            if sys.argv[1] == "pixels":
                verify_cards(*json.loads(CARD_INPUT))
            else:
                run_inside(sys.argv[1], "--send" in sys.argv)
        except Exception as error:
            raise SystemExit(type(error).__name__ + " (details suppressed)") from None
    else:
        require(sys.argv[1:] in ([], ["--verify-media"], ["--send"], ["--send", "--include-tarot"], ["--send", "--group"],
                                 ["--send", "--group", "--recall"], ["--send", "--group", "--media"]),
                "expected --verify-media or [--send [--include-tarot|--group [--recall|--media]]]")
        scope = (Path(__file__).resolve().parents[2] / "archive/bot/local-test-peers.md").read_text()
        for key, label in zip(KEYS, ("被测 Bot", "好友 B", "测试群")):
            value = os.getenv(key, "")
            require(value.isdecimal() and f"| {label} | {value} |" in scope, key + " outside scope")
        nonce = [uuid.uuid4().hex[:12]] if "--recall" in sys.argv else []
        with isolated_app("--group" in sys.argv) as isolated:
            def command(role, container):
                args = ["docker", "exec", "-i"]
                for key in KEYS:
                    args.extend(["-e", key])
                return args + [container, "python", "-u", "-", role, *sys.argv[1:], *nonce]

            def run(role, container):
                if "--media" in sys.argv or "--verify-media" in sys.argv:
                    source = Path(__file__).read_bytes()
                    proc = subprocess.run(command(role, container), input=source, stdout=subprocess.PIPE)
                    payload = None
                    for line in proc.stdout.decode().splitlines():
                        if line.startswith("CARDS "):
                            payload = line[6:]
                        else:
                            print(line)
                    require(proc.returncode == 0 and payload, "media history failed")
                    # Use the media owner's UID on the read-only QQ mount.
                    # File names travel over stdin only, never to terminal or argv.
                    data = ("CARD_INPUT = " + repr(payload) + "\n").encode() + source
                    subprocess.run(["docker", "exec", "-i", "-u", "1000:1000", container,
                                    "python", "-B", "-", "pixels"], input=data, check=True)
                    return
                with open(__file__, "rb") as source:
                    require(subprocess.run(command(role, container), stdin=source).returncode == 0,
                            role + " stopped")

            if "--group" in sys.argv or "--verify-media" in sys.argv:
                with open(__file__, "rb") as source, subprocess.Popen(
                        command("isolated", isolated), stdin=source,
                        stdout=subprocess.PIPE, text=True) as observer:
                    try:
                        for line in observer.stdout:
                            if line.strip() == "READY":
                                break
                            if line.startswith("EXPECT "):
                                nonce.append(line.strip().split(" ", 1)[1])
                            else:
                                print(line.strip())
                        else:
                            raise SystemExit("observer did not start")
                        require(not {"--media", "--verify-media"}.intersection(sys.argv) or len(nonce) == 1, "missing media expectations")
                        run("peer", "kisara-kisara-1")
                        print(observer.communicate(timeout=15)[0].strip())
                        require(observer.returncode == 0, "local evidence incomplete")
                    finally:
                        if observer.poll() is None:
                            observer.terminate()
            else:
                run("isolated", isolated)
                run("peer", "kisara-kisara-1")
