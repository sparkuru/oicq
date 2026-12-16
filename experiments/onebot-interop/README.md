# P11.5 · 标准 NoneBot2 业务验收

使用原版 NoneBot2 2.5.0、OneBot V11 Adapter 2.4.6 和 FastAPI。业务仅用 on_command、bot.send、bot.get_msg、Message 和 MessageSegment，底层探针另查标准元事件、身份、状态、版本和能力。需要 Node 18.17+、bot 自己的 ws 依赖（缺失时在仓库根执行 npm ci --prefix bot）、Python 3.11+ 和 uv。

```sh
cd experiments/onebot-interop
uv venv .venv
uv pip install --python .venv/bin/python -r requirements.txt
PATH="$PWD/.venv/bin:$PATH" node run.js
# 仅既有在线 lab，先确认 SSH 别名和路径
PATH="$PWD/.venv/bin:$PATH" node run.js --lab
```

默认在临时目录生成随机 Bearer 和回环端口。只启用反向 WS，先启动前端，450 ms 后启动 fake-bridge.js --interop。假桥重复投递相同入站 ID，模拟提交边界、新增事件、自身回推、图片摘要、msg.get。每轮命令各有预算，连续两个 /ping 需要两个独立回复 ID。保持前端与桥运行，重启框架后再走一轮，每轮上限 25 秒。只输出通过项，缺项非零退出。

--lab 通过 SSH lab-aio 回环转发使用既有 ~/.local/share/oicq-lab/home/.oicq 桥和 bot/node_modules。只传前端 src、package.json 和临时配置，远端临时前端 45 秒超时，退出清理临时目录。不复制 QQ 票据或桥 token，不启动、重启或恢复 QQ，不注册业务 Matcher，不更新线上 runtime。

以下为 P11 历史基线，本轮真机结果见文末。

|步骤|假桥，两轮|lab，只读两轮|
|---|---|---|
|Bearer、反向 WS、lifecycle connect、1000 ms heartbeat|通过|通过|
|get_login_info、get_status、get_version_info、can_send_image / record|通过|通过，能力是前端声明|
|私聊 /ping 两次 → pong 两次|解析、Matcher、API、正 ID 去重、回读通过|未触发|
|私聊 /echo P11 → P11|同上，回读正文一致|未触发|
|群内真实 at 段指向 Bot，后接 /probe|Adapter 标记 to_me，Matcher 检查入站段和群号|未触发|
|群回复 reply + at + P11 + 单张 PNG|API 成功，回读引用 ID、提及对象、正文、图片段一致|未授权发送|
|框架重连|再次通过全部命令|再次通过只读项|
|QQ 实际操作、对端可见|无 QQ|待操作者|

## 真实发送操作卡（仅限已获授权的窗口）

仅在明确授权一个 Bot 账号、一个来源用户、一个群、该用户私聊及以下四次回复后使用。必须使用已部署 P11 的受控前端，停用其他写入者，确认独占后才设置 onebot.exclusiveWriter=true。前端反向 WS 指向本应用的回环地址 /onebot/v11/ws，跨机使用受控隧道。不要为此启动第二个 QQ。共享账号保留默认 false，响应可能为 UNKNOWN，禁止重试。--lab 永远只读。

通过受控进程环境提供 PROBE_ACCOUNT、PROBE_USER、PROBE_GROUP（正整数）、PROBE_PORT 和与前端相同的强随机 PROBE_TOKEN。不要写入仓库、命令行或日志。只在授权窗口内启动以下命令一次，重启会重置预算。

```sh
PROBE_MODE=authorized PROBE_ALLOW=send-four timeout 100s .venv/bin/python app.py
```

应用只接受启动后 90 秒内的指定账号、来源、会话及固定命令，按入站 ID 去重，先扣预算再查消息。让指定真人好友私聊发送两次 /ping、一次 /echo P11，在指定群通过成员选择器 @ Bot 再输入 /probe。群命令需要入站消息恰为 at、text 两段。回复正文均不含命令前缀，不安排第二个 Bot 参与。超时即停止，禁止自动重试。需要真机重启复验时另行授权下一窗口。

按命令类别记录，省略账号、原文、长 ID、token。原始入站及 QQ 操作由操作者独立核对。

|入站|Adapter 与 Matcher|请求|响应|对端实际显示|回读|
|---|---|---|---|---|---|
|来源、会话与次数匹配|STEP matcher|STEP request|STEP response 或 UNKNOWN|逐条核对正文、引用对象、@ 和图像，记录次数|PASS，双 ping 另见 PASS repeat|

STEP response 只证明拿到正 ID，PASS 只证明 get_msg 匹配。若缺少对端可见证据，送达仍待验。出现 UNKNOWN 或超时，保留未确认记录，不补发。

## P11.5 真实业务结果（2026-12-16）

在获批维护窗口内使用一套已登录的好友 B 对端 Bot，通过其现有 OneBot 连接发固定命令。属于真实 QQ 通信，由 Bot 驱动，未登录好友、未模拟真人。原版 Adapter、应用业务代码与 fake 相同，authorized 仅放行一个好友的私聊和指定群。独立测试前端还核对当前登录身份、桥连接数、目标解析与界面名称，限制实际提交次数。没有开放长期自动回复。

|真实入站|Adapter、Matcher|API 与 UI|上报及回读|好友 B 客户端历史|
|---|---|---|---|---|
|/ping ×2|私聊 text，各命中一次|各一次 bot.send，序号 5→6、7→8|两个正 ID，均 get_msg 一致|pong ×2|
|/echo P11|私聊 text，一次|一次，9→10|正 ID，正文一致|P11 ×1|
|群中 @ Bot /probe|at、text，to_me 成立，一次|一次，11→12|入站 get_msg 成功，出站零 ID，无法按发送 ID 回读|一条 reply、at、text、at、text、image 组合|

四条命令、四次提交、四条对端记录，无自身回复循环。最后一条的 store 引用源确为此次指令，两个 @ 均指向 B，图存在。请求只显式指定了一个 @，段序不符，不能判为完全通过。未补发。没有第二个窗口。实验结束已停止 Matcher、临时前端与隧道。以上授权只适用于本轮，后续真实发送重新确认。

### 本地共享模式回归

```sh
PATH="$PWD/.venv/bin:$PATH" node run.js --shared
```

只启动假桥。Adapter 正常返回 message_id=0；get_msg(0)、delete_msg(0) 分别抛 ActionFailed 1404，reply(0) 抛 1403。插件必须检查正 ID，不自动重试。真实共享模式 B 私聊另有一次对端可见的零 ID 记录。详细命中率和局限见[矩阵](../../archive/bot/onebot-compat.md)。

### P12-A 复验（3.2.18）

使用最终构建和独立实验前端完成一次受限窗口。两次 /ping 对应两个不同正 ID，/echo P11 回读一致。群内 /probe 的对端历史只有一条回复，段序为 reply、at、text、image，提及目标正确且只出现一次。本地引用源与本次入站一致，图片由 68 字节变为 82 字节，返回 UNKNOWN，未补发。

实验前端的 TMPDIR 要对 QQ 可读。独立图片曾在默认临时路径返回 empty-image，改为共享可见目录后组合图片可发。两次场景不同，尚不能确定单图失败的原因。测试后需停止临时前端和隧道，核对原服务的应用连接数。

### P12-B 群查询与通知

默认假桥每轮还要求 `PASS recall` 和 `PASS directory`。标准 Adapter 收到一条模拟群撤回，核对原作者和操作人不同，再调用群详情、成员列表及单成员详情，校验容量和群主。真实群查询另在实验前端核实，未触发真实管理撤回。

独立 PNG 在 QQ 无法读取的路径返回 file missing，显式指定共享 TMPDIR 后对端可见。图片重编码后保留 UNKNOWN。
