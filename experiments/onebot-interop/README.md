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

## P18-B 私聊媒体归档验收

`kisara-setu.py` 在安装了 Kisara 的隔离容器中处理一条已收到的私聊指令。用指定测试好友引用普通文件或合并转发并发送“直接保存”。图片应放入合并转发。记录被测端指令事件的数字 `message_id`，不要使用对端 ID、被引用的消息 ID 或转发标识。请在转发缓存失效前完成对照。

将本目录和 oicq 媒体缓存只读挂载到实验容器。缓存与 OneBot 前端使用相同绝对路径。使用内部网络、独立可写的临时目录和只读令牌文件 `/run/secrets/onebot_token`。容器内需设置 `ONEBOT_WS_URL`、`PROBE_ACCOUNT`（被测号）、`PROBE_USER`（指定好友）、`PROBE_MESSAGE_ID`（指令 ID）、`PROBE_CACHE_ROOT`（缓存根）。保持常驻应用的应答许可关闭。

在本目录中运行以下两条命令，对照原版和应用侧适配版。

```bash
python -B kisara-setu.py
python -B kisara-setu.py --adapted
```

脚本通过只读 OneBot 动作取回消息和媒体。它调用 Kisara 的事件转换、授权、引用解析、归档业务和文件保存器，在内存中收集反馈。每次使用独立的临时状态与归档目录，退出后自动清理。检查 JSON 中的文件数量、扩展名、大小和 SHA-256 是否与测试源一致。失败或部分成功会返回非零退出码，已保存文件仍列在摘要里。脚本不验证真实回复送达、跨重启恢复或定时任务。

适配方式是在构建 `Setu` 时传入 `processor=OicqSetuProcessor(config)`，将 `config.local_media_root` 设为实际缓存根。处理器校验标识、路径、文件类型和大小，把打开的二进制流交给原有 `SetuFileSaver`。只在实验进程中注入。运行 `python -B setu-reader-test.py` 可离线验证读取边界。

## P14 私聊回归

从本机私有说明设置 PROBE_ACCOUNT、PROBE_USER、PROBE_GROUP，在仓库根目录执行
`python3 experiments/onebot-interop/kisara-private.py --send`。
省略 --send 只核验身份、关系和成员。脚本检查本机限定范围，复用容器凭据，按对端新增历史逐条检查 ping、help、roll 和 eat。每项只发一次，收到回复后继续观察至少三秒。异常退出后先查历史，不直接重跑。

仅在确认对端不会自动应答塔罗结果时追加 --include-tarot。当前生产对端会将 Tarot 开头的正文解析为新命令，返回用法提示，故默认排除。图片计数不证明解码成功。完整矩阵见 [Kisara 兼容性](../../bot/kisara-compat.md)。

### P14 群聊窗口

沿用上述三个环境变量，在本机执行
`python3 experiments/onebot-interop/kisara-private.py --send --group`。
脚本先停隔离应用，临时复用原镜像和状态，仅允许指定好友和测试群，核验应用无公开命令、管理员和新闻推送，确认对端群应答关闭。该窗口内指定好友原有私聊权限仍有效。测试期间不要并行操作同一应用或向测试群发其他消息。

对端发送真实 @ 加 /ping，再引用收到的 pong 发送 /help。分别检查对端历史和本端事件、get_msg，引用源须为机器人在该群发送的 pong。对端先核验测试好友仍为管理员。本端不提前查成员，引用事件须带 admin，随后核对本端成员详情。未执行撤回或修改权限。结束时停止临时实例并恢复原服务。若宿主机异常中断，先核对临时实例 oicq-kisara-probe 已退出，再执行 `bot/deploy/stack kisara start`。历史不明时不要补发。

### P14-R 跨重启群引用

沿用上述三个环境变量，用私有临时目录保存两阶段共享状态，并由操作者在两次命令之间重启隔离 QQ：

```sh
state_dir=$(mktemp -d)
python3 experiments/onebot-interop/restart-quote.py --before --send --state "$state_dir/state.json"
# 此处由操作者重启隔离 QQ
python3 experiments/onebot-interop/restart-quote.py --after --send --state "$state_dir/state.json"
```

before 在单群临时窗口由对端真实 @ `/ping`，核对群历史仅新增一次 `pong` 以及本端事件、`get_msg`。after 先核对身份、隔离范围及本端两名成员角色，并在输出 `READY` 接收事件前完成预查，再确认群历史末尾仍为 before 两条且摘要一致，才由对端引用此前 `pong` 发送 `/help`；要求本端事件唯一 `reply`、`get_msg` 为同群自发 `pong`，对端历史一次多行回复。状态文件仅保存加盐摘要和时间，使用同目录独占锁与原子替换；pending 状态拒绝重跑，六小时后过期。任一阶段失败、历史不明或旧快照缺少匹配信息时均不得重发，先人工核对群历史与临时实例。真机结果与限制见 [Kisara 兼容性](../../bot/kisara-compat.md)。

### 引用撤回与群媒体补验

同一脚本支持以下独立模式，仅在本机授权范围内运行。

|参数|操作与判据|
|---|---|
|`--send --group --recall`|对端发送本轮随机标记，隔离 OneBot 主动引用并 @ 对端。对端核对新增历史、方向、正文、引用和唯一提及后，才引用这条新回复执行 /recall。检查真实 group_recall 的目标、作者和操作人，不接受外部指定的撤回 ID。|
|`--send --group --media`|依次发送 /chat 早啊 和 /tarot spread，按隔离词库与当日选牌核对文本、段序、解码像素和牌序。|
|`--verify-media`|不发消息，不替换服务。只核验指定群最后两条恰好是当日牌阵命令及其回复时的媒体。历史已变化时停止。|

本机对端应用用户无法读取 QQ 图片目录。图片比对单独以文件属主 UID/GID 1000 读取对端容器已有的只读挂载，路径仅经标准输入传递。每张须与对应原图同尺寸，在整组中唯一最接近，归一化 RGBA 均方根误差低于 0.03。历史已收到而解码失败时只做只读核验，不重复发牌。

### P14 新闻取稿与投递

使用上述本机 PROBE_ACCOUNT、PROBE_USER、PROBE_GROUP 和隔离实例。三种测试均先核验两端身份、好友关系和测试群成员。先运行一次取稿，再按需选择下表操作。

```bash
bot/deploy/stack kisara run --rm --no-deps news-cache
```

|命令|影响与判据|
|---|---|
|`python3 experiments/onebot-interop/kisara-news.py --send`|只向指定好友定时私聊一次。使用隔离容器内原版 OneBot 适配器的单次连接与定时循环，选择至少 6 秒后的下一整分。验证 SQLite 记账、新进程跳过已记账任务、对端历史只新增一条机器人简报、正文和解码 RGBA 一致。|
|`python3 experiments/onebot-interop/kisara-news.py --verify`|不发送。从持久记录和对端最近 30 条私聊复核当日唯一简报。若当天另有手动私聊简报，不能据此区分来源。|
|`python3 experiments/onebot-interop/kisara-news.py --send --group`|临时启用上文单群窗口，由对端发送 /news，核验一次回复及图文，退出恢复原服务。|

私聊探针在隔离 state/p14-news 保存独立 SQLite 和按日 .started 标记。标记先于连接创建，遇到断线、超时或写库失败也不自动重发。不要删除标记重试。发信使用原版调度器，测试程序限定连接次数并提供与应用相同格式的消息工厂。去重复核使用无网络传输的新调度器进程，未测试生产断线自动重连。图片复核沿用只读 QQ 挂载的媒体属主。不要让生产与隔离调度器同时向同一订阅目标推送。

### P14-N 新闻投递边界离线回归

```bash
docker exec -i kisara-oicq-local-kisara-1 python -B - \
  < experiments/onebot-interop/news-boundaries.py
```

仅模拟，不连接 QQ 或网络。真实 `_run_daily_news` 与真实 `NewsDeliveryStore` 在临时目录 SQLite 上运行；时钟和 `asyncio.sleep` 由测试替换，`_request` 为假实现，WebSocket 保持未连接，配置与目标均为合成值。

Master 已在隔离镜像验证，25 项断言通过：同日成功记账后，新适配器和新 store 实例重连跳过；跨日只发当天，未投递的历史日期不补发。发送结果未知且未记账时，重连会以相同 payload 再发一次，同一连接内经过 `retry_seconds` 也会重发，重复提交风险已复现，未修复。未开启常驻推送。
