"""One authorized, scheduled private brief. --verify only reads evidence."""
import asyncio
from dataclasses import replace
from datetime import datetime, timedelta, timezone
import hashlib
import json
import os
from pathlib import Path
import subprocess
import sys
import time
import uuid

ZONE = timezone(timedelta(hours=8))
ISOLATED = "kisara-oicq-local-kisara-1"
PEER = "kisara-kisara-1"


def require(condition, reason):
    if not condition:
        raise SystemExit(reason)


def pixels(path):
    from PIL import Image
    with Image.open(path) as img:
        require(img.width * img.height <= 12000000, "oversized brief")
        return [img.width, img.height, hashlib.sha256(img.convert("RGBA").tobytes()).hexdigest()]


def local_settings():
    from kisara.config import Settings
    from kisara.application.services.daily_news import DailyNews
    os.environ["ONEBOT_ACCESS_TOKEN"] = Path("/run/secrets/onebot_token").read_text().strip()
    settings = Settings.from_environment()
    require(settings.allowed_users == {os.environ["PROBE_USER"]} and not settings.groups_enabled
            and not settings.news_push_enabled and not settings.news_push_groups
            and not settings.news_push_users, "unexpected isolated settings")
    brief = DailyNews(cache_dir=Path(settings.news_cache_dir), provider=settings.news_provider,
                      api_url=settings.news_api_url).get()
    require(brief.day == datetime.now(ZONE).date() and brief.image_path and not brief.notice,
            "published cache required")
    return settings, brief


def peer_history(mode, args):
    from websockets.sync.client import connect
    account = int(os.environ["PROBE_ACCOUNT"])
    with connect(os.environ["ONEBOT_WS_URL"], additional_headers={
            "Authorization": "Bearer " + os.environ["ONEBOT_ACCESS_TOKEN"]}) as ws:
        def call(action, **params):
            echo = uuid.uuid4().hex
            ws.send(json.dumps(dict(action=action, params=params, echo=echo)))
            end = time.monotonic() + 25
            while True:
                response = json.loads(ws.recv(timeout=end-time.monotonic()))
                if response.get("echo") == echo:
                    require(response.get("retcode") == 0, action + " failed")
                    return response["data"]

        require(str(call("get_login_info")["user_id"]) == os.environ["PROBE_USER"], "wrong peer")
        if mode == "command":
            from kisara.config import Settings
            group = int(os.environ["PROBE_GROUP"])
            require(not Settings.from_environment().groups_enabled, "peer group replies enabled")
            for uid in (account, int(os.environ["PROBE_USER"])):
                row = call("get_group_member_info", group_id=group, user_id=uid)
                require(int(row["user_id"]) == uid and int(row["group_id"]) == group, "wrong member")
            def history():
                return call("get_group_msg_history", group_id=group, count=30)["messages"]
            before = {m["message_id"] for m in history()}
            sent = call("send_group_msg", group_id=group, message="/news")["message_id"]
            deadline = time.monotonic() + 45
            observed = None
            while time.monotonic() < deadline:
                time.sleep(1)
                added = [m for m in history() if m["message_id"] not in before]
                require(len(added) <= 2, "unexpected group traffic")
                if len(added) != 2:
                    continue
                request, reply = added
                require(request["message_id"] == sent and str(request["sender"]["user_id"]) ==
                        os.environ["PROBE_USER"] and int(reply["sender"]["user_id"]) == account,
                        "wrong group exchange")
                parts = reply["message"]
                require([p["type"] for p in parts] == ["text", "image"]
                        and parts[0]["data"]["text"] == args, "wrong news response")
                if observed is None:
                    observed = time.monotonic()
                elif time.monotonic() - observed >= 3:
                    return call("get_image", file=parts[1]["data"]["file"])["file"]
            raise SystemExit("news command inconclusive")
        rows = call("get_friend_msg_history", user_id=account, count=30)["messages"]
        if mode == "boundary":
            return [row["message_id"] for row in rows]
        before, text = args
        matches = []
        for row in rows:
            if row["message_id"] in before or int(row["sender"]["user_id"]) != account:
                continue
            parts = row["message"]
            if ([p["type"] for p in parts] == ["text", "image"]
                    and parts[0]["data"]["text"] == text):
                matches.append(parts[1]["data"]["file"])
            elif before:
                raise SystemExit("unexpected bot reply")
        require(len(matches) == 1, "expected exactly one current brief")
        return call("get_image", file=matches[0])["file"]


async def schedule(mode):
    from kisara.bot.main import create_adapter
    from kisara.bot.contracts import OutgoingMessage
    settings, result = local_settings()
    user = os.environ["PROBE_USER"]
    now = datetime.now(ZONE)
    due = (now + timedelta(seconds=66)).replace(second=0, microsecond=0) if mode == "send" else now
    require(due.date() == now.date() and (mode != "send" or due.hour < 23 or due.minute < 59),
            "too close to midnight")
    state = Path(settings.state_dir) / "p14-news"
    settings = replace(settings, news_push_enabled=True, news_push_users=frozenset([user]),
                       news_push_hour=due.hour, news_push_minute=due.minute,
                       news_push_retry_seconds=86400, state_dir=str(state))
    generated = []

    def factory():
        generated.append(datetime.now(ZONE))
        return OutgoingMessage(result.text, (result.onebot_image(),))

    adapter = create_adapter(settings, lambda event: None, daily_news_factory=factory)
    store = adapter._delivery_store
    day = now.date().isoformat()
    if mode == "verify":
        require(store.was_private_sent(day, user), "no durable delivery record")
        # Exercise the real due-today branch with no network transport.
        task = asyncio.create_task(adapter._run_daily_news())
        await asyncio.sleep(0.5)
        require(not generated and not task.done(), "scheduler did not skip recorded brief")
        task.cancel()
        await asyncio.gather(task, return_exceptions=True)
        return [result.text, pixels(result.image_path)]
    require(not store.was_private_sent(day, user), "already recorded")
    # Never resubmit an unknown outcome, even after loss of the response or DB write.
    (state / (day + ".started")).touch(mode=0o600, exist_ok=False)
    # One connection only. The normal reconnect loop could resubmit on disconnect.
    task = asyncio.create_task(adapter._run_connection())
    try:
        end = time.monotonic() + (due-now).total_seconds() + 25
        while time.monotonic() < end:
            if task.done():
                await task
                raise SystemExit("session ended")
            if store.was_private_sent(day, user):
                require(len(generated) == 1 and generated[0] >= due, "invalid schedule")
                return due.strftime("%H:%M")
            await asyncio.sleep(0.25)
        raise SystemExit("delivery unrecorded, do not retry")
    finally:
        task.cancel()
        await asyncio.gather(task, return_exceptions=True)


def inside(mode, args):
    if mode == "pixels":
        path = Path(args).resolve()
        require(path.is_relative_to("/app/.config/QQ") and path.is_file(), "missing peer PNG")
        return pixels(path)
    if mode == "scope":
        from kisara.config import Settings
        os.environ["ONEBOT_ACCESS_TOKEN"] = Path("/run/secrets/onebot_token").read_text().strip()
        settings = Settings.from_environment()
        require(settings.allowed_users == {os.environ["PROBE_USER"]} and settings.groups_enabled
                and settings.allowed_groups == {os.environ["PROBE_GROUP"]} and not settings.public_features
                and not settings.news_push_enabled and not settings.admin_users, "unsafe group scope")
        return True
    if mode == "cache":
        _, result = local_settings()
        return [result.text, pixels(result.image_path)]
    if mode in ("boundary", "history", "command"):
        return peer_history(mode, args)
    require(mode in ("send", "verify"), "unknown mode")
    return asyncio.run(schedule(mode))


def run(mode, args=None, container=ISOLATED):
    peer = mode in ("boundary", "history", "pixels", "command")
    cmd = ["docker", "exec", "-i"]
    if mode == "pixels":
        cmd += ["-u", "1000:1000"]
    else:
        cmd += ["-e", "PROBE_USER", "-e", "PROBE_ACCOUNT", "-e", "PROBE_GROUP"]
    cmd += [PEER if peer else container, "python", "-B", "-c", Path(__file__).read_text(), mode]
    result = subprocess.run(cmd, input=json.dumps(args), text=True, stdout=subprocess.PIPE,
                            timeout=110)
    require(result.returncode == 0, mode + " failed")
    return json.loads(result.stdout)


if __name__ == "__main__":
    if sys.argv[0] == "-c":
        try:
            print(json.dumps(inside(sys.argv[1], json.load(sys.stdin))))
        except Exception as error:
            raise SystemExit(type(error).__name__ + " (details suppressed)") from None
    else:
        require(sys.argv[1:] in (["--send"], ["--verify"], ["--send", "--group"]), "expected --send [--group] or --verify")
        subprocess.run([sys.executable, str(Path(__file__).with_name("kisara-private.py"))], check=True)
        if "--group" in sys.argv:
            import runpy
            isolated_app = runpy.run_path(str(Path(__file__).with_name("kisara-private.py")))["isolated_app"]
            text, expected = run("cache")
            with isolated_app(True) as probe:
                run("scope", container=probe)
                image = run("command", text)
            require(run("pixels", image) == expected, "group pixels differ")
            print("PASS /news one group reply, exact text and RGBA", *expected[:2])
            raise SystemExit(0)
        before = []
        if sys.argv[1] == "--send":
            before = run("boundary")
            require(before, "empty history boundary")
            print("Waiting for the next scheduled minute", flush=True)
            print("PASS recorded scheduled invocation", run("send"), flush=True)
            time.sleep(5)
        text, expected = run("verify")
        print("PASS new process skipped recorded delivery", flush=True)
        image = run("history", [before, text])
        require(run("pixels", image) == expected, "peer pixels differ")
        print("PASS one peer brief, exact text and RGBA", *expected[:2])
