# -*- coding: utf-8 -*-
# pip install -r requirements.txt
import base64
import os
import time

import nonebot
from nonebot import on_command, on_metaevent, on_notice
from nonebot.adapters.onebot.v11 import (
    Adapter, Bot, GroupMessageEvent, GroupRecallNoticeEvent, HeartbeatMetaEvent, LifecycleMetaEvent,
    Message, MessageEvent, MessageSegment, PrivateMessageEvent,
)

from nonebot.adapters.onebot.v11.exception import ActionFailed

nonebot.init(driver="~fastapi", host="127.0.0.1", port=int(os.environ["PROBE_PORT"]),
             onebot_access_token=os.environ["PROBE_TOKEN"], log_level="CRITICAL")
nonebot.get_driver().register_adapter(Adapter)
meta = on_metaevent()


@meta.handle()
async def inspect_meta(bot: Bot, event: LifecycleMetaEvent | HeartbeatMetaEvent) -> None:
    assert str(event.self_id) == bot.self_id and event.self_id > 0
    if isinstance(event, HeartbeatMetaEvent):
        assert event.interval == 1000 and event.status.online and event.status.good
        print("PASS heartbeat", flush=True)
    elif event.sub_type == "connect":
        print("PASS lifecycle", flush=True)
        assert (await bot.get_login_info())["user_id"] == event.self_id
        print("PASS login", flush=True)
        status = await bot.get_status()
        assert status["online"] and status["good"]
        print("PASS status", flush=True)
        assert (await bot.get_version_info())["protocol_version"] == "v11"
        print("PASS version", flush=True)
        assert (await bot.can_send_image())["yes"] is True
        assert (await bot.can_send_record())["yes"] is False
        print("PASS capabilities", flush=True)


mode = os.environ.get("PROBE_MODE", "read-only")
if mode == "fake":
    @on_notice().handle()
    async def inspect_recall(bot: Bot, event: GroupRecallNoticeEvent) -> None:
        assert event.group_id == 30001 and event.user_id == 10001
        assert event.operator_id == event.self_id and event.message_id > 0
        print("PASS recall", flush=True)

        group = await bot.get_group_info(group_id=event.group_id)
        members = await bot.get_group_member_list(group_id=event.group_id)
        owner = await bot.get_group_member_info(group_id=event.group_id, user_id=event.user_id)
        assert group["max_member_count"] == 500 and group["member_count"] == len(members) == 2
        assert owner["role"] == "owner" and owner in members
        print("PASS directory", flush=True)


if mode in {"fake", "authorized"}:
    fake = mode == "fake"
    user = 10001 if fake else int(os.environ["PROBE_USER"])
    group = 30001 if fake else int(os.environ["PROBE_GROUP"])
    account = 2000000001 if fake else int(os.environ["PROBE_ACCOUNT"])
    if not fake and (os.environ.get("PROBE_ALLOW") != "send-four" or min(user, group, account) <= 0
                     or user == account or not os.environ["PROBE_TOKEN"]):
        raise ValueError("Explicit test scope required")
    started = int(time.time())
    deadline = time.monotonic() + (25 if fake else 90)
    budget = {"/ping": 2, "/echo P11": 1, "/probe": 1}
    handled: set[int] = set()
    sent_ids: set[int] = set()
    ping_ids: set[int] = set()
    probe = on_command("ping", aliases={"echo", "probe"}, block=True)
    pixel = base64.b64decode(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII="
    )

    @probe.handle()
    async def reply(bot: Bot, event: MessageEvent) -> None:
        if (event.self_id != account or event.user_id != user or event.user_id == event.self_id
                or event.time < started or time.monotonic() >= deadline or event.message_id in handled):
            return
        command = event.get_plaintext().strip()
        if not budget.get(command):
            return
        if isinstance(event, GroupMessageEvent):
            if event.group_id != group or command != "/probe" or not event.is_tome():
                return
            message = MessageSegment.reply(event.message_id) + MessageSegment.at(user) + "P11"
            message += MessageSegment.image(pixel)
            label = "mention"
        elif isinstance(event, PrivateMessageEvent) and event.sub_type == "friend" and command != "/probe":
            label = "ping" if command == "/ping" else "echo"
            message = Message("pong" if label == "ping" else "P11")
        else:
            return
        handled.add(event.message_id)
        budget[command] -= 1
        print(f"STEP {label} matcher", flush=True)
        original = await bot.get_msg(message_id=event.message_id)
        if (original["message_id"] != event.message_id or original["sender"]["user_id"] != user
                or original["message_type"] != event.message_type):
            return
        incoming = Message(MessageSegment(**item) for item in original["message"])
        if label == "mention":
            if (original.get("group_id") != group or [seg.type for seg in incoming] != ["at", "text"]
                    or incoming[0].data["qq"] != str(account)):
                return
        elif [seg.type for seg in incoming] != ["text"]:
            return
        if incoming.extract_plain_text().strip() != command or time.monotonic() >= deadline:
            return
        print(f"STEP {label} request", flush=True)
        result = await bot.send(event, message)
        mid = result["message_id"]
        if not isinstance(mid, int) or mid <= 0:
            print(f"UNKNOWN {label}", flush=True)
            return
        assert mid not in sent_ids and mid != event.message_id
        sent_ids.add(mid)
        print(f"STEP {label} response", flush=True)
        stored = await bot.get_msg(message_id=mid)
        assert stored["message_id"] == mid and stored["sender"]["user_id"] == account
        assert isinstance(stored["real_id"], int) and 0 < stored["real_id"] <= 2147483647
        segments = Message(MessageSegment(**item) for item in stored["message"])
        assert segments.extract_plain_text().strip() == message.extract_plain_text()
        assert [seg.type for seg in segments] == [seg.type for seg in message]
        if label == "mention":
            assert stored["group_id"] == group
            assert segments[0].data["id"] == str(event.message_id)
            assert segments[1].data["qq"] == str(user)
            assert segments[-1].data["file"]
        print(f"PASS {label}", flush=True)
        if label == "ping":
            ping_ids.add(mid)
            if len(ping_ids) == 2:
                print("PASS repeat", flush=True)


if mode == "shared-fake":
    shared_probe = on_command("ping", block=True)
    claimed: set[int] = set()

    @shared_probe.handle()
    async def inspect_zero(bot: Bot, event: PrivateMessageEvent) -> None:
        if claimed or event.user_id != 10001 or event.self_id != 2000000001:
            return
        claimed.add(event.message_id)
        result = await bot.send(event, "pong")
        assert result["message_id"] == 0
        for action, args, code in [
            ("get_msg", {"message_id": 0}, 1404),
            ("delete_msg", {"message_id": 0}, 1404),
            ("send_private_msg", {"user_id": event.user_id,
                                  "message": MessageSegment.reply(0) + "test"}, 1403),
        ]:
            try:
                await bot.call_api(action, **args)
            except ActionFailed as exc:
                assert exc.info["retcode"] == code
            else:
                raise AssertionError("zero id accepted")
        print("PASS shared-zero", flush=True)


if __name__ == "__main__":
    nonebot.run()
