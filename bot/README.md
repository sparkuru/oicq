# oicq OneBot 11 front-end

当前进度、职责边界和下一步验收见 [协议端路线图](roadmap.md)。

现有 Docker 环境的开发和回退见 [部署操作说明](deploy/qq-docker.md)。

QQ 主进程里的 `oicq.so` 只做桥：`runtime/builtin/bot-bridge.js` 在 unix socket 上
说 NDJSON。这个进程是桥外面的 OneBot 11 服务端，独立于客户端，崩了不影响 QQ。

## 支持的 QQ 版本

| 版本 | 注入/帧层 | 文本收发 | `@` 真提及 | 依据 |
| --- | --- | --- | --- | --- |
| 3.2.18-37012 | 已验证 | 已验证 | 已验证 | 日常运行版本 |
| 3.2.35-54395 | 已验证（同一锚点指纹） | 已验证（UI 适配后） | 已验证（2026-12-14） | `archive/bot/compat.md` |

两版帧 envelope 相同；差异集中在 UI 层（composer 从 CKEditor 换成 ProseMirror、
会话行不再接受合成鼠标事件、更新弹窗进了主窗 DOM），`runtime/main.js` 已按版本自适应。
版本表记录历史通过结果。3.2.35 最新复验受票据阻塞。升级检查需要显式 --group，按独占写入执行一次群发送，仅在已授权测试群和独立维护窗口执行，避免与同号实例并行。文内账号与群号均为示例。

```bash
scripts/qq-upgrade-check.sh --root ~/.local/share/oicq-lab-<ver> \
    --group "$AUTHORIZED_TEST_GROUP" --baseline ~/.local/share/oicq-lab-shapes/shape-<old>.json
# 10 个阶段，打印第一处差异，exit 1 表示不可用；细节见 archive/bot/compat.md §4
```

## 运行

Linux 前端启用持久化时依赖 util-linux 的 `flock`。启动前会锁定 `<statePath>.lock`，竞争失败则退出。进程退出即释放锁，运行中不要删除锁文件。这个锁只协调使用同一路径的新版 CLI，无法约束其他设备、旧进程或直连 bridge 的发送者。每个实例仍需单独的状态文件。

```bash
cd bot
npm ci                      # 安装 WebSocket 和 SILK 解码依赖
cp config.example.json config.json
node src/index.js config.json
```

`config.json` 默认读 `~/.oicq/bot.sock` 与 `~/.oicq/bot.token`（与桥一致）。
`OICQ_ONEBOT_CONFIG` 可以指定另一个配置文件。

## 传输

| 方式 | 默认 | 说明 |
| --- | --- | --- |
| HTTP | `127.0.0.1:6700` | `POST /` `{"action","params","echo"}`；也支持 `GET /get_group_list?…` 与 `POST /动作`（JSON 或表单） |
| 正向 WS | `127.0.0.1:6700` | 同一个端口，`Upgrade` 到同一个路径；服务端推事件、收动作 |
| 反向 WS | `onebot.wsReverse.urls` | 主动拨号到 NoneBot2 / AstrBot 的 reverse 服务 |

鉴权：`onebot.accessToken` 非空时，HTTP 要 `Authorization: Bearer <token>` 或
`?access_token=`，WS 在握手时校验；不通过直接 401 / 1008。

断线：桥客户端按 1s→15s 退避重连，并把上次 `cursor` 带进 `hello.since`；
桥回 `gap` 时只记日志（更早的消息仍在 store 里，可用 `get_msg` 取）。

### 独立 WSS 端口

在 onebot 下配置 wsForward，并单独设置非空 accessToken。证书 SAN 要匹配客户端连接的主机名或 IP。客户端应信任签发 CA，私钥只保留在服务端。

```json
{
  "wsForward": {
    "enabled": true, "host": "192.0.2.10", "port": 7443, "path": "/onebot",
    "tls": {
      "cert": "/etc/oicq/fullchain.pem", "key": "/etc/oicq/server.key",
      "allowFrom": ["192.0.2.20"]
    }
  }
}
```

配置 tls 时，正向 WS 只在独立 WSS 端口接受 Bearer 请求头，拒绝仅带查询令牌的握手。allowFrom 精确匹配服务端所见来源 IP，使用隧道时填隧道出口。该端口不提供 HTTP 动作或健康检查。原 HTTP 端口建议只绑定回环地址。省略 tls 即沿用原 HTTP 升级方式。

Kisara 保留 KISARA_ENGINE=onebot，设置 ONEBOT_WS_URL、ONEBOT_ACCESS_TOKEN 和独立 ONEBOT_INSTANCE_ID、ONEBOT_STATE_DIR、ONEBOT_NEWS_CACHE_DIR。素材目录映射仅做路径转换，需要另行同步文件。请明确限制用户、群聊与推送范围。当前测试镜像关闭聊天模块后会回显未匹配文字，已有机器人对端时应避免双向回显。

## 动作

`send_msg`、`send_private_msg`、`send_group_msg`、`get_group_list`、`get_friend_list`、
`get_group_member_list`、`get_msg`、`delete_msg`、`set_group_ban`、`get_login_info`、
`get_status`、`get_version_info`、`get_group_info`、`get_group_member_info`、`can_send_image`、`can_send_record`、`get_record`、`get_image`、`get_forward_msg`。

另提供两个文件扩展动作 `get_file` 和 `download_file_stream`，不计入下方 OneBot 11 清单。

公开动作 19/38 有实现，其中 13 项受限。群和成员详情从列表查找，仅返回已知字段。已知群上限时返回 max_member_count。同群 ownerUid 与成员 UID 相符时返回 role=owner，缺少证据时省略 role，不能将缺失值当作普通成员或管理员。强制刷新返回 1403，列表未命中返回 1404。字符串发送支持 auto_escape。未知动作、_async 和 _rate_limited 返回失败。无好友/入群请求处理，无反向 HTTP 上报，撤回通知依赖客户端回写。get_msg 依赖缓存，real_id 为 int32 代理，原始十进制串在 raw_message_id。get_image 只读取本实例登记过的入站原图，见下节。

### 好友目录（P16-A）

`get_friend_list` 只登记明确的好友名单证据。`onBuddyListChange` 的分类树（`buddyCategory[].buddyUids[]`）和扁平好友列表都算好友；最近联系人和群成员不算。`categoryId` 只是客户端分组，不能用来判定本人：自身按 UID/UIN 在读取时过滤，所以自身资料后到也会立即生效；自身未知时不做分类猜测，不丢真实好友。好友标记随目录持久化，并在 TTL 内随新的好友名单事件续期，过期后不再返回。当前不根据名单缺失推断删除好友。

OneBot 的 `get_friend_list` 在自身身份未知时先刷新一次；仍未知则明确失败（1500 `identity unavailable`），不返回可能含本人的列表。返回前按本人 UID/QQ 号兜底过滤，丢弃无效编号，并按有效的正整数 `user_id` 去重，保持桥返回顺序。

`identity.summary()`（经 `state` RPC 可读）带一个只读的 `buddy` 计数，不含 UID、QQ 号或昵称：`uids` 是本次启动见过的好友名单去重 UID 总数，`category9` 是其中分类 9 的去重人数，`category9NonSelf` 是已知自身后其中非本人数量（自身未知时为 0，不代表其余都是本人），`unmapped` 是尚无 UID→QQ 号映射（或已过期）的数量。重启后计数从零开始，已持久化的好友仍可通过 `get_friend_list` 返回。

### NoneBot2 反向 WS

将 `onebot.wsReverse.urls` 设为 `["ws://127.0.0.1:8080/onebot/v11/ws"]`，端口匹配框架监听地址，accessToken 与 ONEBOT_ACCESS_TOKEN 一致。前端等待账号身份后以 Universal 连接，发送 X-Self-ID、X-Client-Role 和 Bearer，断线自动重拨。heartbeat.interval 使用毫秒。/healthz 包含账号 ID 且免鉴权，应限制访问。

[复现步骤](../experiments/onebot-interop/README.md)与[能力矩阵](../archive/bot/onebot-compat.md)位于项目工作区。原版 Adapter 在 3.2.18 真机完成双 ping、echo 和群 @ 指令。群组合发出一条，但产生两次提及且未确认，不能依赖其发送 ID。

`set_group_ban` 的时长**按秒透传**，不做换算：内核返回 `result: 0` 与权限无关（非管理员
同样 `success`），所以 `status: ok` 只代表客户端接受了调用。成功响应带
`wording: "shutupTime=<n>s applied as seconds (unverified: …)"`，调用方据此自查，
不要把 `ok` 当成"已生效"。

事件：`message.private` / `message.group`、`notice.group_recall` / `notice.friend_recall`、
`meta_event.lifecycle` / `meta_event.heartbeat`。

### 群资料与撤回（P12-B）

成员缺少可用 QQ 号时会被过滤。列表不完整或少于已知人数时，响应顶层标注 `truncated: true`。群主身份可来自目录快照。部分旧版桥可通过同群列表补查群主。

3.2.18 的成员详情支持 member、admin、owner。群消息事件仅在近期成员资料与同群发送人的 UID、QQ 号一致时附带 sender.role，群主还须匹配 ownerUid。角色证据最多缓存 60 秒，不写入磁盘。群发送成功后异步查询该群成员，结果不改变发送确认。首次入站、刷新未完成、资料冲突、超时或重启后可能缺少角色。get_msg 不重建历史权限。短期缓存可能滞后于权限变动，敏感操作仍需独立核验。

群撤回通知分开解析原作者和操作人。操作人无法确认时跳过该通知，后续同消息的完整记录仍可投递。好友撤回不带群号或操作人。未知灰条不作为撤回事件。

### 图片与会话定位（P12-B）

Base64 图片在私有子目录下创建。优先使用显式 `TMPDIR`，系统服务默认用 `OICQ_BOT_DIR` 的同级 `run/`，独立启动时回退到系统临时目录。前端和 QQ 必须能以相同路径读取文件。请求完成后清理，RPC 中断时延迟清理。仅删除前端生成的文件。若出现 `empty-image: file missing`，核对双方目录可见性。若出现 `nativeImage empty`，核对输入编码。不要自动重发未确认图片。

3.2.18 上按会话标题匹配，忽略其他会话的消息预览，再核对打开后的联系人标题。标题不符时拒绝输入。其他版本的标题结构仍需复验。

### 入站原图与 get_image（P15）

入站图片段优先暴露本实例登记的标识 `oicq-image-<32 位十六进制>`，不携带 QQ 的 `sourcePath`。事件和 `get_msg` 读同一条 store 记录，所以同一元素的标识相同；多图按元素顺序分别登记，同名文件不会合并。默认 `bot.image.roots` 为空、旧 runtime 或尚未登记时，`image.file` 保留安全的非路径旧标识：先用 `fileId`，其次 `fileName`。旧标识会过滤路径分隔符、盘符、URL scheme、`..`、控制字符和 `oicq-image-` 前缀，不会伪装成登记标识。`get_image` 仍只接受登记标识，旧标识只用于展示或去重，不能取图。

`get_image` 只接受这个标识，返回 QQ 进程写入共享缓存目录的绝对路径。默认缓存是 `<data root>/images`，可用客户端侧配置 `bot.image.cacheDir` 指定。QQ 进程、OneBot 前端和实际读图的应用必须以**相同绝对路径**看到该目录，并有读权限（最简单是同一 UID）。Docker 下把同一卷按同一路径挂进各容器；只共享图片缓存，不要把 QQ profile 整目录交给应用容器。只在前端容器看到路径、应用容器看不到时，读图会失败。`cacheDir` 每实例独立，不要多个实例共用；进程重启会清理本实例遗留的缓存文件。

客户端侧 `<data>/config.json` 的图片配置：

```json
"bot": {
  "image": {
    "enabled": true,
    "roots": ["/path/to/QQ/nt_data/Pic"],
    "cacheDir": "/shared/oicq/images",
    "maxBytes": 16777216,
    "maxEntries": 128,
    "maxTotalBytes": 268435456,
    "ttlMs": 86400000
  }
}
```

`roots` 为空时什么都不登记。来源必须是这些目录内的普通文件；解析 `..` 或符号链接后越界、目录、空文件或超大文件都拒绝。登记时核对 picElement 的 `fileSize`、`md5HexStr`、`picWidth`/`picHeight`；不符（典型是缩略图）返回 `metadata-mismatch`，不把缩略图当原图。条目数、总字节或 TTL 到期后旧标识返回 `expired` 并删除缓存文件；重启后未重新收到的消息也取不到原图。

当已登记的入站原图其 `sourcePath` 位于允许目录内、但文件尚不存在时，`get_image` 会请求内核下载原图：`nodeIKernelMsgService/downloadRichMedia`，参数是单元素数组 `[{ getReq: request }]`。`request` 保留 `msgId`、`chatType`、`peerUid`、`elementId`、`fileModelId: "0"`、`thumbSize: 0`、`downloadType: 1`、`downSourceType: 0`、`downloadSourceType: 0`、`triggerType: 1`、`filePath: ""`。真机 renderer 以 `{ getReq: ... }` 包装调用，裸对象返回 `promiseStatue: fail`；`downloadType: 2` 也未写出文件。这些字段全部取自本实例登记的消息元素，不接受调用方提供。入站方向只由发送者 UID 与实例自身 UID 判定：两者都已知且不相等才算入站，`sendType` 不作依据（实测他人入站图片为 0，本号自发有 1 和 2）。`elementId` 必须是非空字符串或安全整数，否则不请求。越界路径、未知或伪造标识、非入站记录、缺少 `sourcePath` 或有效 `elementId` 的条目都不会发起请求。不打开或切换会话、不发送消息、不访问外部 URL。

下载请求之后以实际文件为准：在默认 15 秒内每 100 毫秒重读，并按原图元数据重新校验；内核调用失败或超时不能绕过校验，只有文件出现且匹配才返回缓存副本。同一标识的并发请求合并为一次下载。等待期间条目若已被淘汰，不再写出缓存副本。超时返回 `timeout`，条目保持可重查，再次 `get_image` 会先看文件、必要时重新请求。缩略图、尺寸或摘要不符仍返回 `metadata-mismatch`，不会以缩略图冒充成功。

失败码与 retcode：`unknown` / `expired` / `not-downloaded` / `missing` → 1404；`denied` / `permission-denied` / `metadata-mismatch` / `too-large` / `unsupported-format` / `invalid` / `disabled` → 1403；`cache-error` / `unreadable` / `timeout` → 1500。返回路径只指向缓存副本，不会出现 QQ 目录。

### 读取入站语音（P19-B）

在 QQ 运行时的 `bot.record.roots` 中填写 QQ 的 `nt_data/Ptt` 绝对目录。默认列表为空。不要把整个账号目录加到图片白名单。重启 QQ 后，使用入站 `record` 段的 `data.file` 标识调用 `get_record`。调用方不能指定 QQ 源路径。

| out_format | 返回文件 |
| --- | --- |
| 省略或 `wav` | 24 kHz 单声道 16 位 PCM WAV |
| `silk` | 原始 SILK，按文件头识别，即使 QQ 文件名以 .amr 结尾 |

响应中的 `data.file` 是缓存文件绝对路径。跨容器使用时，将 `bot.image.cacheDir` 同路径只读挂载给应用，语音使用其 `records` 子目录。单份源文件上限 2 MiB。原生语音发送已延后，`can_send_record` 返回 `yes=false`。

### 读取 JSON 卡片（P19-A）

QQ 的 Ark 卡片在消息事件、`get_msg` 和 `get_forward_msg` 节点中使用 OneBot `json` 段。以下是一个简化的入站示例。

```json
{"type":"json","data":{"data":"{\"app\":\"example.card\",\"prompt\":\"示例\"}"}}
```

读取 `segment.data.data` 并按 JSON 解析一次。这里保留 QQ 交给客户端的字符串，包括数字原文、空白和字段顺序。`raw_message` 使用 CQ 转义，优先使用消息段数组。应用需要自己识别卡片来源、验证链接并决定是否访问。收到卡片不会自动访问链接或发送回复。

只接受顶层为对象的有效 JSON，单张上限为 65536 个 UTF-8 字节。每条消息或每个转发节点的卡片正文累计上限为 256 KiB。超出预算的卡片整体回退为文本 `[ark]`。格式错误、数组及仅有摘要的历史记录也使用这一占位符。缓存会保存符合条件的卡片原文，可能包含分享参数，请限制缓存和日志访问。发送 `json` 段仍返回 1403 `json-unsupported`。

### 读取合并转发（P18）

入站合并转发在事件和 `get_msg` 中表示为 `forward` 段。用该段的 `data.id` 查询，示例如下。

```json
{"action":"get_forward_msg","params":{"id":"<forward 段的 data.id>"},"echo":"read-1"}
```

也可用 `message_id` 传递同一个字符串标识。两个参数同时传入时必须一致。外层事件的数字消息 ID 和 QQ 原始资源 ID 均不能用于展开。标识仅在当前实例中有效，可能因重启、过期或缓存淘汰而失效。

结果 `data.messages` 按原顺序列出节点，每个节点包含 `sender`、`time` 和消息段数组 `message`。遇到下一层 `forward` 时，用它自己的 `data.id` 再调用一次。默认每次最多展开 200 个节点，顶层深度为 0，最深为 4，标识有效期为 10 分钟。调用方也应限制累计节点数，遇到重复标识停止递归。节点的作者信息仅供展示，不能据此授予当前会话的权限。历史节点没有可供 `delete_msg` 或引用使用的独立消息 ID。

图片使用已登记的 `image.data.file` 调用 `get_image`。普通文件须有 `file.data.file_id` 才能下载。部分转发只提供文件名，缺少大小或摘要，此时不发放下载标识。无法展开的卡片可能显示为 `[multiForward]`。尚不支持主动构造或发送合并转发。

### 入站文件读取（P17-C）

沿用入站原图的配置。启用 `bot.image` 且 `roots` 非空时，符合条件的私聊和群聊入站普通文件会登记到独立的文件缓存。开启图片读取的实例升级后也会获得此能力，请检查 OneBot 访问权限。文件下载只写入 `<cacheDir>/files`，应用可以只读挂载整个缓存目录。

事件和 `get_msg` 的 `file` 段中，`data.file` 是显示名，`data.file_id` 是本实例生成的读取标识。请原样传递标识。只有文件名时无法下载。不要把路径、URL、QQ 内部 ID 或显示名当作读取标识。缓存过期、淘汰或 QQ 进程重启后，旧标识可能失效。

两个动作均接受 `{"file_id":"<收到的标识>"}`，也可用 `file` 传标识，同时提供时必须相同。首次读取会请求 QQ 下载，按大小及 MD5 校验。单文件上限 10 MiB。仅有前 10 MB 的摘要时，最多接受 10,000,000 字节。

- `get_file` 返回 `data.file` 绝对路径。QQ、前端和应用须能按同一路径读取该文件。
- `download_file_stream` 仅支持正向和反向 WebSocket，应用无需挂载缓存。每次请求使用独立的 `echo`，按相同 `echo` 接收 `file_info`、从 0 开始的 `file_chunk` 和 `file_complete`。默认每块 65536 字节，`data.data` 是 Base64。收到完成帧并核对分块数与总字节数后再使用文件。失败、超时或断线时丢弃未完成的数据。

### 文件发送与视频限制（P17）

默认关闭。`onebot.attachmentRoots` 是允许读取的本地目录白名单（绝对路径），为空时 `file`/`video` 段返回 1403 `attachment-disabled`。同一消息只能有一个附件段，不能与文本、提及、图片或引用混发。`file` 段的 `data.file` 是本地绝对路径或 `file://` URL，可选 `data.name` 作为发送名；`video` 段只接受 `.mp4`，并核对 MP4 文件头。

Linux QQ 私聊已验证文本文件、MP4 和 PNG 通过 `file` 段以可下载附件到达。PNG 等常见图片按发送名的扩展名走 QQ 文件选择器，不占用剪贴板。只有确认文件模式和文件名后才提交，失败时不回退到粘贴。需要在聊天中直接显示图片时使用 `image` 段。

群聊已验证单个 PNG 和文本文件。对端均能按发送名下载，内容与源文件一致。共享写入下两次均返回 `message_id=0`、`unconfirmed`，不能根据这个结果自动补发。

其他附件走隔离桌面剪贴板，会覆盖其原内容。本机 QQ 粘贴 MP4 只出现文件发送框，`video` 段返回 1403 `video-unsupported`。调用方不能把附件能力标志当成原生视频支持。

文件必须在白名单目录内、是普通文件、非空且不超过 `attachmentMaxBytes`（默认 100 MiB）。目录、设备、FIFO、空文件、超限文件、相对路径、带 `..` 的路径、HTTP(S) 或其他 scheme、指向白名单外的链接都会被拒绝；最后一段符号链接一律不跟随。

```json
"onebot": {
  "attachmentRoots": ["/srv/oicq/outbox"],
  "attachmentMaxBytes": 104857600
}
```

前端在发送前把文件复制到 `attachmentTmpDir`（未设置时沿用图片的运行目录规则：显式 `TMPDIR` → `OICQ_BOT_DIR` 同级 `run/` → 系统临时目录）下新建的 0700 私有目录，快照文件为 0600、basename 等于 `name`，边复制边计算 MD5 和字节数；桥只收到快照的绝对路径、名称、大小和 32 位小写十六进制 MD5，不会收到源路径。前端和 QQ 进程必须能以相同绝对路径看到该目录。应用容器可将独立发件目录挂载到前端可读的同一路径。不要把整个用户目录加入白名单。

发送前先查询桥的 `state`：只有 `attachment: true` 才发送，旧桥或不报告该能力时返回 1403。`send.attachment` 的参数是 `{chat, kind, steps:[{type, path, name, size, md5}]}`，成功、失败、`boundary` 和 `uncertain` 的语义与 `send.rich` 相同，并沿用同一会话发送队列。共享写入模式仍返回未确认。独占模式只接受同一会话、同一自身 UID、边界后唯一新增、元素类型明确为 `file` 或 `video`，且大小与 MD5 都与快照一致的消息；文件名不构成证据。回读 `msg.get` 也必须通过同样的字节核对。无法确认时 `message_id` 为 0，不自动重发。桥返回 `video-unsupported` / `file-unsupported` 映射为 1403，`attachment-invalid` 映射为 1400；带 boundary 或 `uncertain` 的结果仍先按未确认处理。

只有明确的提交前失败（负结果、无 boundary，且没有观察到该会话的自身消息）才立即删除快照。共享写入、已确认、boundary 后未匹配、`uncertain`、超时或断线都可能已经提交：QQ 编辑框清空不等于上传完成，因此快照保留到 `attachmentRetentionMs`（默认 5 分钟）后清理。清理定时器在进程内运行，进程提前退出可能遗留快照。拒绝信息只返回固定错误码与说明，底层路径和异常只写入本地日志。

## 发送结果（P11）

|情况|OneBot 返回|调用方处理|
|---|---|---|
|参数、会话、引用、排队或提交前操作明确失败|failed、非零 retcode、data=null|先排查原因|
|已提交未能确认，或 RPC 超时、断线后执行情况未知|ok、retcode=0、data.message_id=0、confirmation=unconfirmed、reason、顶层 wording|保留未知状态，人工核查，不自动重发，不用 0 查询、引用或撤回|
|独占条件下唯一新增消息与 store 一致|ok、retcode=0、正 message_id、confirmation=confirmed|用短 ID 查询或引用。对端送达需另证|

**默认 onebot.exclusiveWriter=false**。同一账号的手工发送与机器人发送可能完全相同，QQ 未返回可绑定单次 UI 调用的 ID。共享模式仍会执行发送，但响应为 shared-writer 未确认。保留 ok/0 是为了兼容既有调用方，不能仅据此判定成功。confirmation 和 reason 为扩展字段，标准应用检查 message_id 是否为正即可。

只有能保证账号没有其他发送源时才配置 `"exclusiveWriter": true`。需要同时升级前端和 bot runtime。每个会话按提交和回读串行。runtime 在提交前记录本地事件序号与毫秒时间。前端从调用开始收集事件，RPC 返回后再观察 4 秒，不扫描旧消息。要求边界后同一会话、同一自身 UID 只有一个新增候选，来源为 onAddSendMsg，时间、ID、段序、正文空白、全部提及、引用源、图片摘要均通过并再次 msg.get 核对。QQ 重新编码图片、插入空格、缺失事件来源或出现 gap 均可能无法确认。仅有独占声明无法防止实际手工并发。

独占模式在调用前记录会话和内容的 SHA-256 摘要。未确认后不会自动补发。再次显式发送同样内容仍会执行，但返回 previous-unconfirmed，避免误认迟到事件。摘要随状态文件保留，不自动过期。未决摘要达 20000 时拒绝新的不同内容。排查时不要直接删除状态文件，否则旧短 ID 可能被复用。旧 runtime 缺少边界时也不能取得可信 ID。

### P13-E 图片确认

独占模式先比对原文件摘要。若 QQ 重编码，新桥可核验 8 位 RGB 或完全不透明的 RGBA 静态 PNG。发送前按 SHA-256 校验输入文件。读取唯一候选时，用消息 MD5 核验 QQ 本地 Ori 原图，再逐张比对尺寸和完整解码位图的 SHA-256，正文、顺序和其余确认条件仍须通过。没有相似度阈值。

仅在单个 QQ 资料目录、当月原图可读且摘要一致时启用此补充校验。单文件上限 16 MiB，像素数上限 16,777,216，图片输入限制另见下文。透明图、其他格式、多资料目录及旧桥仍可按文件摘要确认。共享写入模式继续返回零 ID。正 ID 表示本地记录匹配，不保证送达。

可核验的 PNG 消息同时登记文件与像素两个摘要，避免不同编码认领迟到事件。容量与未决数按摘要计数。旧状态只保留当时记录的摘要，无法从旧摘要还原像素。

### P12-A 未确认记录与发送保护

查看 `/healthz` 的 `uncertain`。其中 `count` 和 `capacity` 是已占用和最大摘要数，`oldest_at`、`latest_at` 是已知首次登记时间的范围（Unix 毫秒，无时间时为 null）。`reasons` 只给出分组计数。`legacy` 表示没有明细的旧记录，`in-flight` 也可能来自上次异常退出。共享模式不登记独占摘要。重启、断线、摘要变旧都无法排除迟到消息，因此不自动核销。

旧状态在下一次保存时写为 v3。升级前先停写并保留原文件。旧版程序重写 v3 时可能丢失统计明细。不要回滚到更早的 ID 映射继续发号。

3.2.18 群引用时从 CKEditor 模型读取原始消息 ID，确认自动提及是正文段内唯一非空内容后，仅清除该段内容，复核引用再按请求顺序输入。引用或提及数无法核对时以 `reply-composer-mismatch` 拒绝提交。提及身份仍由发送记录回读核对。引用与多行正文组合继续返回 1403。图片重编码后的核验见下文。3.2.18 已实测引用后只提及原作者、只提及另一人及不提及。P12-A 群组合图当时返回零 ID。3.2.35 待复验。

### P11.5 部署建议

3.2.18 实验中，独占写入的 14 次实际提交有 8 次确认，另一次共享发送返回零 ID 但对端可见。统计含修复前样本，详见[协议矩阵](../archive/bot/onebot-compat.md)。默认值仍为 false。只有能够排除其他前端、直连桥写入、其他应用与手工发送，且单独保管状态文件的实例才适合启用独占。状态文件锁不保证账号独占。共享模式下普通回复仍可用；需要再次引用或撤回刚发消息的插件要处理零 ID。可以引用已知有效的入站消息 ID。

- 多行支持一个文本段，可在其后附最多七张图片。仅允许 LF 换行且首尾无空白。新桥通过 send.multiline 写入 CKEditor softBreak 节点，写入后和提交前均逐字核对模型。旧桥、无法核验的编辑器、其他混合段、引用、CR 及 Unicode 行段分隔符返回 1403。不要自动拆分补发。
- 多行加单图要求桥报告 `multilineImage`。3.2.18 CKEditor 提交前检查正文、末尾唯一的 `msg-img` 和图片加载状态。无法确认时禁止自动重发。
- 多图用 `send.album` 一次提交。每次粘贴等待新增图片加载，核对正文和已有节点顺序。任一图片未通过检查时不提交。Base64、目录映射和 HTTPS 单图上限 8 MiB，HTTP 请求体另有 1 MiB 上限，较大的请求请用 WS 或目录映射。
- 跨主机素材可设置 `onebot.imagePathMap`，例如 `{"/app/tarot-cards":"/srv/qq/cards"}`。请先将目录同步至前端主机，保持相对路径和版本一致。支持 URI 解码和最长目录匹配，映射路径禁止符号链接，依赖 Linux /proc。映射不负责同步，未映射路径仍按原本地文件规则处理，仅向可信应用开放。
- `onebot.imageOrigins` 默认为空。需要下载远程图片时，按来源配置，例如 `["https://static.example.org"]`。仅允许 HTTPS，禁止重定向，超时 10 秒。映射文件及下载内容限 8 MiB，检查图片文件头。两者与 `base64://` 共用临时文件流程，前端与 QQ 需共享可读的运行目录。
- 在 host 事件时间及序号均通过提交边界检查时，容许 QQ 秒值早 1 秒。真 @ 后只兼容已观察到的一个额外 ASCII 分隔空格。多候选、图片证据不足或提及数量变化仍不确认。
- 群回复对方消息时，QQ 可能附带提及。旧版本曾重复提及，P12-A 已在 3.2.18 修复。图片可能被重新编码，零 ID 不代表未发出。
- v3 状态新增 SHA-256 校验，兼容结构有效的 v1/v2，下一次保存升级。读取失败应停止该实例并核实最新完整备份，不能删除后重新编号。缺文件、恢复过期备份、多个写入者和突然断电仍有风险。摘要上限 20000，无自动核销或安全在线核销接口。不要手改摘要或删除整份映射。

## 出站能力表（历史真机证据及 P11.5 限制）

| 段 | 能力 | 行为 |
| --- | --- | --- |
| `text` | 单行支持，多行限 CKEditor 文本及可选尾图 | 3.2.18 用 `insertText` 落到 composer；3.2.35 的 ProseMirror 会丢弃 `insertText`，自动改用 DOM `insertText` 命令。bot 模式按编辑器选择一次提交动作（CKEditor Return、ProseMirror DOM Enter），提交结果不明时不再点击发送或重跑整个计划 |
| `at`（群） | 两版都支持（3.2.35 自 2026-12-14） | 真 @：composer 输入 `@` → 成员弹层（`.editor-at-panel`，两版相同）→ 用 QQ 号过滤 → Enter 选中 → 插入提及节点（3.2.18 `msg-at`；3.2.35 `span.editor-el__at`，无 `data-*`，身份只在 ProseMirror node attrs 里）→ 再写正文。提交前无法插入返回 1403，提交后若无法验证则未确认 |
| `at`（私聊） | 1403 | `at-unsupported`：私聊没有 @ 概念，不会退化成字面量 |
| `image` | 支持（两版 2026-12-14 复测） | 剪贴板粘贴（`clipboard.writeImage` + `webContents.paste()`）；涉及引用或提及时最多一张，多图见下行。粘贴检测用版本无关的 editor root（3.2.18 `.ck-content`、3.2.35 `.ProseMirror`），旧实现只查 `.ck-content`，在 3.2.35 上会把成功误报成 `paste-not-landed`。**图片路径必须是客户端进程能看到的文件**：实测 `/tmp/xxx.png` 在客户端视角 `existsSync` 为 false（`/tmp` 目录本身可见），放 HOME 下正常 |
| `text` + `image` | 支持 | **同一条消息**：按段序先粘贴再输入正文（或先文后图），不拆成两条 |
| `text` + `at` + `image` | 支持（一条消息） | 段序保留：先粘贴图片、再 @、再正文（或调用方给的顺序）。上限仍是「一张图 + 任意个 @ + 任意文本」 |
| `image` × 2–7 | 限 CKEditor | 需桥报告 `album`。允许在所有图片前加一个文本段，可含 LF。存在引用、提及、图文交错或超过七张时返回 1403，不拆分 |
| `reply` | 支持（3.2.18 实测；3.2.35 待验证） | 真引用：靠 `.ml-item` 的 **DOM id 就是 msgId** 定位消息行 → 右键菜单点「引用」进回复态 → 输入正文 → 发送后回读 store 的 `replyElement.sourceMsgId` 校验。可与 `text`、`at`、`image` 同条（引用 + @ 已在群 30001 实测 `at_verified:true` + `reply.verified:true`） |
| `face` / `record` / `json` | 1403 | `<type>-unsupported` |
| `file` / `video` | 见 P17 | 私聊文本文件和 MP4 文件已验证。当前客户端拒绝原生视频和图片文件附件。默认关闭，需 `attachmentRoots` 且桥报告 `state.attachment`。不与其他段混发 |

### `reply`（引用）怎么做的，以及它的边界

早期结论是"消息行 DOM 里没有 msgId，只能保持 1403"。2026-12-14 复核推翻了这一条：

```
<div class="ml-item" id="8000000000000000001">        ← 行 id == store 里的 msgId
  <div class="message-content"><span element-id="…602"> ← 元素 id 是 msgId+1（差一）
```

所以定位是精确的，不是按文本/顺序猜。流程（`runtime/main.js` 的 `enterReplyState()`）：

1. 先将 `data.id` 解析为长 ID，查 store 验证原消息 ID、会话类型、目标 peer 和非撤回状态；
2. `div.ml-item[id="<msgId>"]` → `scrollIntoView`（虚拟列表只保留窗口内的行）；
3. 在 `.msg-content-container` 上派发 `pointerdown/mousedown/contextmenu/pointerup/mouseup` 打开右键菜单
   （3.2.18 的消息行 **hover 不出操作条**，唯一的引用入口是右键菜单里的「引用」）；
4. 按**文案**「引用」找到 `.q-context-menu-item` 并点击（菜单按消息类型拼装，顺序不固定，不能按下标）；
5. 等 composer 长出引用块 `.editor-el__reply`，重新聚焦，再走原来的输入/提交路径；
6. 提交后按 sourceMsgId 校验，无法验证返回未确认。

边界（都是这条路的真实代价）：

- **只能引用虚拟列表窗口内的消息**。滚出窗口的 msgId 返回 1404（`msg-row-not-found`，`detail: msgId not in
  the visible list`），不猜别的行。
- 一条消息只能有一个引用；`[CQ:reply]` 出现两次 → 1403。
- 校验字段是 `sourceMsgId`，不是 `replayMsgSeq`：lab 实测 `replayMsgSeq` 记的是**新消息**自己的 seq
  （引用 586 的消息，回读得到 `sourceMsgId=…601`、`sourceSeq=587`），拿它校验会错。
- 入站引用映射成 `[CQ:reply,id=<短 message_id>]`，客户端原样回传即可（短 id ↔ 真实 id 由 `IdTable` 维护）。
- 3.2.35 未验证：其 composer 是 ProseMirror，引用块的类名（`editor-el__reply`）与聚焦时机需要复跑一次；
  右键菜单项同样是文案匹配。判据：`send_group_msg` 带 `reply` 段返回 `reply.verified:true`。

提交前的 at-panel-missing、at-member-not-found、at-ambiguous、at-select-failed 等映射为 1403。提交后适用上面的未确认语义。

## 登录与「顶号让位」（2026-12-14）

登录态是**五态**，不是"在线/离线"：

| 状态 | 含义 | 会自己登录吗 |
| --- | --- | --- |
| `offline` | 没有会话，也没有 hold | 会（监管器按退避重试） |
| `logging-in` | 一次快速登录在飞 | — |
| `online` | 主窗会话已建立 | — |
| `kicked` | 账号在**另一台设备**登录，本端让位 | **默认不会**；`relogin` 模式下到点登录一次 |
| `failed` | 监管器放弃（5 次退避用完 / 账号簿拿不到） | 不会 |

默认策略是**让位**：同一账号在别的设备登录后，本进程停在登录页，不提交快速登录。旧行为会在
被踢后立刻 `quickLoginWithUin` 把对方踢回去，两端来回抢——这就是"登录拉锯"。

### 配置（`<data>/config.json` 的 `bot.login`）

| 键 | 默认 | 说明 |
| --- | --- | --- |
| `kickPolicy` | `stay` | `stay` = 被顶号后不再登录；`relogin` = 延迟后登录一次 |
| `reloginDelaySec` | `0` | `relogin` 模式的等待秒数；**0 表示不重登**（等同 `stay`） |
| `reloginWindowSec` | `600` | 窗口内**再次**被踢 → 永久 hold，不再自动重登 |
| `autoLoginOnStart` | `true` | 进程冷启动是否快速登录；**hold 优先于它** |
| `deferPolicy` | `login` | 启动时顶号 flag **读失败**怎么处理：`login` = 照样登录；`hold` = 写 `reason=unknown-probe` 的 hold，不登录。见下 |
| `probeTimeoutMs` | `4000` | 一次 `getLoginMiscData` 的预算（诊断用，1–30000） |
| `replayKick` | `false` | 仅 lab：允许 `login.kickReplay` 回放一条录制帧 |

`relogin` 只对"白名单 reason"生效：`kickedType: 0`（另一台终端登录）、`securityKickedType: 0`、
`sameDevice: false`。安全类顶号（冻结/风控）永远是永久 hold。

#### `deferPolicy`：读不到 flag 时要不要赌

启动时的顶号判定有三种输入：基线与当前 flag（决定了 `record` / `none` / `cleared` / `hold`），
还有第三种——**flag 根本读不到**（登录服务没起、renderer 不在、RPC 超时）。读不到时没有任何证据，
两种处理都不是"错"的，取决于这台机器上"猜错"的代价：

| 值 | 行为 | 适合 |
| --- | --- | --- |
| `login`（默认） | 这是历史行为：不写 hold，继续走 `autoLoginOnStart`，本次运行只认顶号帧 | 单实例、独占账号。flag 只是兜底，帧才是主证据；读不到就当没证据，别把一次探针失败变成一个永远不登录的 bot |
| `hold` | 写 `login-hold.json`（`reason: "unknown-probe"`、`permanent: true`）并停在 `kicked`，**不提交 quickLogin**；出 hold 只能 `login.resume` | 同一账号还有**另一个 PC 实例**在跑（人工备用、灰度机）。此时一次猜错的快速登录会把对方踢下线，而"少登录一次"只损失可用时间 |

`unknown-probe` 是**独立 reason**，不是顶号：`kickedType` / `sameDevice` 都是 `null`，日志记
`login probe hold policy=hold reason=unknown-probe`，`login.state` 的 `policy.deferPolicy` 会回
当前值。它无视 `kickPolicy=relogin`——`relogin` 是为"已知且安全的顶号"设计的，探针什么都没说时
没有可抢回的东西，所以永远是永久 hold。

判据（`tests/login_policy_test.js`）：`deferPolicy=login` 下失败探针 → `action=defer`、不写 hold、
`allowLogin()` 放行；`deferPolicy=hold` 下失败探针 → `action=hold reason=unknown-probe`、hold 落盘
`0600`、`allowLogin()` 回 `held`、重启后仍是 `kicked`、`resume` 之后才放行。

lab 实测（2026-12-14，lab-aio）：

| 场景 | 结果 |
| --- | --- |
| `deferPolicy=hold` + 探针正常 | `action=none reason=same probe=ok deferPolicy=hold` → `login supervisor start boot` → 8 s `online`。策略不改变正常启动 |
| `deferPolicy=hold` + 预置 `unknown-probe` hold 后重启 | `login hold active at boot reason=unknown-probe permanent=true`；`/healthz` `login_state=kicked`、`hold.reason=unknown-probe`；新 capture 里 `quickLoginWithUin` **0** 次 |
| 探针真的读失败 | 重启后约 200 ms 内会拿到 `ENOLISTENER`（登录窗已建、channel 未绑定），按"peer 未就绪"重试到 `probeTimeoutMs`/20 s，不直接判失败 |

排障提示：boot 日志现在是 `login kick boot check action=… reason=… baseline=… current=… probe=<code>:<detail> deferPolicy=…`；
`login.state` 的 `policy.deferPolicy` 回当前取值，所以"到底按哪条策略走的"不需要猜。

### 跨启动的顶号判定

客户端的 `KICKED_OFF_SETTING_FLAG` 是**黏**的（2026-12-07 的顶号，12-10 冷启动仍能读到），
所以"看到 flag 就 hold"一定误判，而"启动时把当前 flag 当基线"又会漏掉最该防的场景：

> bot 停着或刚重启时，另一台 **PC** 登录同一账号 → flag 已经是"被顶" → 启动时的内存基线
> 直接等于它 → 判定"没有新顶号" → `autoLoginOnStart` 照样 quickLogin → 把对方踢下线。

基线因此落盘：`<data>/login-kick-baseline.json`（`0600`）保存上一次"已经处理过"的 flag
（`raw` + `sha256` + `at` + `instanceId`/`sameDevice`/`kickedType`）。开机时按下面的表判定，
判定在任何登录之前完成：

| 基线 | 当前 flag | 结果 |
| --- | --- | --- |
| 不存在（首次） | 任意 | 只记录，不 hold，继续 `autoLoginOnStart` |
| 相同 | 相同 | 不动作 |
| 非空 → 空 | 被 resume/客户端清掉 | 只更新基线 |
| 不同 | 非空且能解析成 `onKickedOffLine` 记录 | **hold，reason=`kicked-elsewhere`**（不 quick login） |
| 不同 | 非空但**不是**顶号记录（例如 SSO 失败的 `onMSFSsoError` / w21） | 只更新基线（日志 `reason=flag-not-kick`），不 hold |
| 任意 | 读失败/超时 | 由 `bot.login.deferPolicy` 决定：`login` = 本次运行只认顶号帧、照常登录；`hold` = 写 `reason=unknown-probe` 的 hold、不登录 |

任何已观测的顶号与 `login.resume` 之后都会更新基线，所以 resume 之后的第一次重启不会再 hold。
flag 读失败时**不会**拿空字符串兜底——这是旧实现的误判来源（几个月前的旧 flag 会被当成新鲜顶号）。
"值变了"也**不等于**"被顶号"：`KICKED_OFF_SETTING_FLAG` 这个槽位同时存 SSO 失败
（`{"type":"onMSFSsoError","info":"身份验证失败…(w21)"}`），2026-12-14 lab 就因此误 hold 了 4.8 h。
所以判定要求**能解析成 `onKickedOffLine` 记录**；解析不出来只记基线，不写 hold。

### 待操作者：手机反向回归

判据（还没跑，需要一台能登录同一账号的手机）：bot `online` 时手机登录 → `/healthz` 的 `login_state`
仍是 `online`、`hold` 仍是 `null`、`login-kick-baseline.json` 的 `sha256` 不变、capture 里没有
`onKickedOffLine`。这条与"同账号第二个 PC 实例会互踢"是一对：手机不该顶号，PC 实例会。

`scripts/qq-upgrade-check.sh` 的 `online` 阶段会先自动 `login.resume` 一次陈旧 hold（否则一个被踢过的 lab root
永远停在 `kicked`，检查只能报"卡住"）；3.2.35 本轮因此报出真因：`quick-login-failed 140022016`
（`你的用户身份已失效`）——单账号下 3.2.18 的登录轮换了服务端票据，另一个 root 的旧票据随之作废。要两版都绿
必须给 3.2.35 一份新票据（复制主实例 profile 或扫码），这一步需要人。

### hold 文件

`<data>/login-hold.json`，`0600`，由 `runtime/login-policy.js` 读写：

```json
{"version":1,"reason":"kicked","since":1797214153255,"until":null,"permanent":true,
 "kickedType":0,"securityKickedType":0,"sameDevice":false,"tipsTitle":"下线通知",
 "instanceId":10001,"uin":"1******798","kicks":1,"windowStart":null,"source":"frame"}
```

它的存在就是为了让 **`systemd Restart=always` 拉起来的进程不要登回去**：进程重启只恢复
"我在 hold 里"，不代表"可以重新登录"。systemd 负责进程存活，登录由策略决定，两者不混用。

### 唯一的人工出口：`login.resume`

```bash
python3 scripts/oicq-bridge-rpc.py --socket ~/.oicq/bot.sock \
    --token-file ~/.oicq/bot.token login.resume '{}'
# → {"ok":true,"code":"submitted","uin":…}；会踢掉对方设备（属预期）

# 只看状态
python3 scripts/oicq-bridge-rpc.py … login.state
# → {"ok":true,"state":"kicked","hold":{…},"policy":{…}}
```

桥是 `0600` 的 unix socket，每条连接都要先过 `bot.token`，所以 `login.resume` 天然只对
本机操作员开放；除此之外**没有**别的自动/远程恢复路径。

### 状态去哪看

- `/healthz`：`login_state`（五态之一）+ `hold{reason,since,until,permanent}`；`ok` 仍只表示桥存活。
- OneBot：`meta_event.lifecycle`，`online → sub_type=connect`；`kicked → disable + wording=kicked`；
  `failed → disable + wording=network`；`offline → disable + wording=offline`。客户端不会在
  `kicked` 时以为还连着。
- 日志：每次迁移一行，例如
  `login state kicked reason=kicked since=1797214153255 permanent=true kickedType=0 sameDevice=false`。

### 顶号 vs 网络掉线（怎么区分）

| 现象 | 判定 |
| --- | --- |
| 有 `nodeIKernelMsgListener/onKickedOffLine`（`kickedInfo`） | 顶号 → hold |
| 没有顶号帧，但 `KICKED_OFF_SETTING_FLAG` 的 `value` 与启动基线不同 | 顶号 → hold（兜底） |
| 只有 `onMSFStatusChange{status,disconnectReason}`、没有顶号帧 | 网络 → 照旧重连 |
| 主窗消失、进程被杀 | 网络/进程故障 → 照旧重连 |

两类登录要分开看：

| 登录来源 | 会不会顶掉本机 bot |
| --- | --- |
| **手机 QQ** | 不会。手机与 Linux 客户端是**多端登录**，可以同时在线；不产生 `onKickedOffLine`，flag 不变 |
| **另一个 PC 实例**（Windows / macOS / 另一台 Linux，或本机第二个 profile 副本） | **会互踢**。2026-12-14 实测两次（`sameDevice:false`、`kickedType:0`），见 `archive/bot/kernel-api.md` §12.5 / §12.9 |

所以"手机登录把 bot 踢下线"是错的；反过来，**同账号的第二个 PC 实例不是合法多端**——两个实例
刚起来时几分钟内可能都 `online`，服务端随后双双下发顶号。早前文档写的"同账号第二实例并存不互踢"
是采样窗口太短的结论，已纠正。

后果有两条，直接决定部署方式：

1. **同一账号只跑一个实例**。想跑多个 bot 就用**不同账号**，一账号一实例（模板见
   `deploy/oicq-onebot@.service`）。
2. 判定"是否被顶"只认帧与 flag 变化，不要用"另一个实例还活着"推断"我没被顶"。

真顶号需要"另一个 PC 客户端 + 有效票据"，headless lab 没有第二台 PC，所以单元/演练用
`login.kickReplay` 回放 12-07 的真实帧；真实顶号样本见 `archive/bot/kernel-api.md` §12.9。

## 安装（新机器，一条命令）

```bash
# 1) 客户端与注入器先就位（lab root 里有 bin/qqctl、client/、build/oicq.so）
# 2) 前端与 unit 一次装好：npm ci、config.json、env 文件、两个 unit、healthz 自检
bot/deploy/install.sh --root ~/.local/share/oicq-lab --client-home ~
# 已有配置不会被动；要覆盖加 --force；只想装不启动加 --no-start
```

`install.sh` 把机器相关的路径全部写进 `~/.config/oicq/env`（0600），unit 本身只有
`%h` 与 `${VAR}` 引用，并通过生成的 `~/.config/oicq/bot-run`、`qq-lab-run` 启动——
**unit 里没有用户名，也没有绝对路径**。实测：全新 HOME 从零到 `/healthz` `ok:true` 约 1 s
（npm ci 命中缓存 0.4 s），WS 客户端（NoneBot2 同一路径）能连上并收到 lifecycle。

## 多账号（一个账号一个实例）

前提只有一条：**多账号必须是不同账号**。同账号的第二个 PC 实例会被服务端互踢（见上），所以
"同一账号双开"既不是多账号，也不能当验收场景。

一个实例 = 一个账号标签（`%i`），标签决定它用哪套 HOME / socket / token / 端口 / 状态文件：

| 项 | 由谁决定 | 落在哪 |
| --- | --- | --- |
| 实例标签 | `install.sh --instance <label>` | `oicq-onebot@<label>`、`oicq-qq-lab@<label>` |
| 环境文件 | 同上（0600） | `~/.config/oicq/<label>.env`（`OICQ_NODE` / `OICQ_BOT_DIR` / `OICQ_ONEBOT_CONFIG` / `OICQ_LAB_CTL` / `OICQ_CLIENT_HOME`） |
| 前端配置 | 同上（0600） | `<root>/bot/config.<label>.json`（各自 `bridge.socket` / `bridge.token` / `onebot.http.port` / `statePath`） |
| 短 id 表 | 前端 | `<root>/bot/.state.<label>.json`（两个账号绝不能共用，否则 `delete_msg`/`reply` 会串号） |
| 客户端 HOME | `<label>.env` 的 `OICQ_CLIENT_HOME` | 该账号自己的 profile + `.oicq/bot.sock` |
| 显示 | 每个客户端一份 | 一个实例一个 `xvfb`（display 不能共享：两个客户端都要当"前台窗口"） |

```bash
# 账号 A（例如主号），端口 6700
bot/deploy/install.sh --instance main --root ~/.local/share/oicq-lab \
    --client-home ~/.local/share/oicq-lab/home --port 6700
# 账号 B，另一个 HOME（另一个账号的 profile），端口 6800
bot/deploy/install.sh --instance alt --root ~/.local/share/oicq-lab-alt \
    --client-home ~/.local/share/oicq-lab-alt/home --port 6800

systemctl --user enable --now oicq-qq-lab@main oicq-qq-lab@alt   # 两个客户端
systemctl --user status 'oicq-onebot@*'                          # 两个前端
journalctl --user -u oicq-onebot@alt -f                          # 实例名可区分
```

`SyslogIdentifier` 是 `oicq-onebot-<label>` / `oicq-qq-lab-<label>`，`/healthz` 的 `self_id` 是各自账号——
这两个是"我连到了哪个实例"的判据，不要靠端口猜。

### 没有第二个账号时怎么验

`bot/test/fake-bridge.js` 是一个假桥：同样的 unix socket + NDJSON 协议（`hello`/`event`/`rpc`），
同样的 token 文件布局，只是没有 QQ。它足够验证**实例之间互不串**：

```bash
# 一个真实例（main，6700）+ 一个假实例（fake，6800）
mkdir -p /tmp/oicq-fake-home
bot/deploy/install.sh --instance fake --root <root> \
    --client-home /tmp/oicq-fake-home --port 6800 --no-start
node bot/test/fake-bridge.js --socket /tmp/oicq-fake-home/.oicq/bot.sock \
    --token-file /tmp/oicq-fake-home/.oicq/bot.token --uin 2000000001 --state online &
systemctl --user start oicq-onebot@fake
```

2026-12-14 实测（lab-aio，真实例 = 3.2.18 + 1000000798，假实例 = fake:2000000001）：

| 判据 | 结果 |
| --- | --- |
| 两个实例同时在线，`get_login_info` 不同 | `1000000798 / 测试账号` vs `2000000001 / 假机器人` |
| 端口、token 互不串 | 6700 与 6800 各自答；假实例的 token 与真实例不同，未带 token 的请求 401 |
| 游标/事件不串 | 真实例发消息后，假实例的 `counters.messages` 仍是 1（它自己那条），`last_message_at` 不变 |
| RPC 打到各自的桥 | `get_group_list` 46（真） vs 0（假）；假实例 `peer.resolve` 能解析出"假对端"，真实例解析不到 |
| kill 一个不影响另一个 | `stop oicq-onebot@fake` 后真实例仍 `ok:true / online` 且能应答 `get_login_info`；反向 `stop oicq-onebot@main` 后假实例仍 `ok:true` |
| 登录策略每实例独立 | 假桥以 `--state kicked` 重启后，假实例 `login_state=kicked`、`hold.reason=kicked`、`permanent=true`；同刻真实例 `online`、`hold=null` |
| 实例名可区分 | `journalctl --user -u oicq-onebot@fake` 的标识是 `oicq-onebot-fake` |

假桥能证明"隔离"，证明不了"两个真账号能同时在线"——那需要第二个账号，见下面的待办。

### 资源（2026-12-14 实测，3.2.18 + xvfb，单实例）

| 组件 | 进程数 | 求和 RSS | PSS |
| --- | --- | --- | --- |
| QQ 客户端 | 8（main 389 MB / 2 renderer 429 MB / gpu 160 MB / 2 utility 142 MB / 2 zygote 109 MB） | 1228 MB | 674 MB |
| OneBot 前端（node） | 1 | 57 MB | — |
| Xvfb | 1 | 68 MB | — |

- 早期文档里的 "QQ RSS 414 MB" 是**主进程**一个数，不是整套客户端。多实例预算按 **0.6–0.7 GB PSS / 实例**
  （求和 RSS 会重复计共享页，别用它算容量）。
- 每实例还要一份 profile 磁盘：lab profile 约 0.5 GB，桌面 profile 可达 30 GB（别复制桌面 profile，重新登录一次）。
- 一个实例 = 一个 socket（0600）+ 一个 xvfb display + 一个 HTTP/WS 端口 + 一个短 id 表文件。

### 一个实例被踢，另一个不受影响

hold 文件在**各自账号 HOME** 的 `<root>/data/login-hold.json` 下，跨启动判定也按各自基线；前端只把
`login.state`/`hold` 转给 OneBot。所以 `kickPolicy=stay` 只停住被踢的那个账号。反过来说：**不要把两个账号
的 `OICQ_CLIENT_HOME` 指到同一目录**——那会共用 profile、socket 和 hold，等于自己制造串号。

## 运维

```bash
# bot：Restart=always / RestartSec=5 / 日志进 journald
systemctl --user enable --now oicq-onebot
# QQ 侧（xvfb + 客户端）：同样 Restart=always，由 deploy/oicq-qq-lab.service 托管
systemctl --user enable --now oicq-qq-lab

curl -s http://127.0.0.1:6700/healthz
{"ok":true,
 "bridge":{"connected":true,"cursor":2,"last_event_at":...,"age_ms":...,
           "last_bridge_frame_at":...},
 "login":"online","login_state":"online","hold":null,
 "last_message_at":...,"self_id":...,"counters":{...},"uptime_s":...}
```

`/healthz` 不校验 token（监管器拿不到 token），只暴露布尔与计数；`ok:false` 表示**桥断了**。

两个时间戳分工（2026-12-14 拆开，之前只有一个 `last_event_at`，空闲账号会把 22 h 前的
旧值当成"桥死了"）：

| 字段 | 含义 | 用途 |
| --- | --- | --- |
| `bridge.last_bridge_frame_at` | 最近一次**任何**桥事件（状态、撤回、消息、gap） | 桥活着的判据 |
| `last_message_at` | 最近一条**消息**事件 | 账号是否真的在收消息 |

`counters`/`store.duplicates` 都是**进程内累计值**：`/state` 里的 `duplicates` 从进程启动算起，
重启清零，看长稳要取增量而不是绝对值。

`login` 每次心跳（默认 15 s）向桥重新取一次 `login.state`：桥只在状态**变化**时推事件，
一个在客户端上线之后才重连的前端否则会一直报旧值（实测：客户端已 online，`login` 仍停在
`failed`，把监管器骗过去）。前端重启后 `login` 的恢复时间 = 一个心跳周期。

## 日志

| 日志 | 位置 | 内容 |
| --- | --- | --- |
| 本进程 | journald（`SyslogIdentifier=oicq-onebot`） | 桥连接/断开、动作失败、gap |
| 客户端会话 | `<lab root>/logs/session.log` | 注入器（`anchor … hit`、`hook retired`）、QQ 自身 stdout |
| 运行时 | `<lab root>/home/.oicq/logs/runtime.log` | 登录监督器、内置件、发送路径诊断 |
| 帧录制 | `<lab root>/home/.oicq/capture/*.jsonl` | `capture.enabled` 开启时；写盘前按键名脱敏 |

## 客户端侧配置（`<lab root>/home/.oicq/config.json`）

前端自己的 `config.json` 只管 OneBot；**发送与登录的行为在客户端这一侧**：

```json
{
  "mode": "bot",
  "kernel": { "hooks": true },
  "test": { "autoLogin": true },
  "bot": {
    "ui": {
      "bounds": [0, 0, 1100, 700],
      "queueTimeoutMs": 5000,
      "queueMax": 16,
      "composerTimeoutMs": 15000,
      "chatLookupMs": 8000,
      "chatMissTtlMs": 60000,
      "eval": false
    },
    "rate": { "privatePerSecond": 1, "groupPerMinute": 20, "burst": 3 },
    "image": {
      "roots": ["/path/to/QQ/nt_data/Pic"],
      "cacheDir": null,
      "maxBytes": 16777216,
      "maxEntries": 128,
      "maxTotalBytes": 268435456,
      "ttlMs": 86400000
    }
  }
}
```

`chatLookupMs` 是**一次**「按名字找会话行并打开」的预算（旧版是写死的 40 s）；找不到就记一个
`chatMissTtlMs` 的负缓存，重试的调用方会立刻拿到 1404，而不是把唯一的发送槽占满——三天里
所有发送都失败就是这个槽被 40 s 查找和退避重试堵死。`queueMax` 是等待队列上限，满了直接
回 1406 `busy`。`eval` 关掉时桥拒绝 `ui.eval`，生产别开。

## 长稳与故障注入

```bash
# 每分钟一行 CSV：bot/QQ/Xvfb RSS、store/identity 文件大小、bridge 事件与 dropped、
# 重连次数、登录翻转、事件延迟；--probe-every 30 每半小时发一条自聊并计时
scripts/soak.sh --root ~/.local/share/oicq-lab --duration 8
# 仅在明确授权时追加 --probe-every 30 --self-chat "$AUTHORIZED_SELF_CHAT"。P11 后测 store 回读，旧 WS 探针结果仅作历史参考。

# 四种进程级故障，各自输出恢复耗时（JSON）
scripts/qq-fault-inject.sh stop-cont --seconds 60   # SIGSTOP → SIGCONT
scripts/qq-fault-inject.sh kill-bot                # kill -9 前端
scripts/qq-fault-inject.sh kill-qq                 # kill -9 客户端主进程
scripts/qq-fault-inject.sh kill-xvfb               # kill -9 X server
scripts/qq-fault-inject.sh status
```

2026-12-11 实测（lab-aio，单账号空闲负载）：冻结 60 s 后恢复 36 ms（不断连、无 gap）；
`kill -9` bot 5.5 s；`kill -9` QQ 11.6 s；`kill -9` Xvfb 11.7 s。四个都 <30 s。
注意 `stop-cont`/`kill-qq` 的判据是「桥重新应答 + 会话存活 + 在线」，单纯 `kill -0` 会被
僵尸进程骗过去（`qq-fault-inject.sh` 已按 `/proc/<pid>/stat` 的状态位排除）。

### 8 h 长稳结论（2026-12-11 16:13 → 12-12 00:13，480 个样本 / 28808 s）

| 项 | 结果 |
| --- | --- |
| healthz | 480/480 行 `ok:true` 且 `login:online`；登录翻转 0 |
| 桥 | 重连 0、`dropped` 0、`store.gaps` 0、`store.duplicates` 0 |
| 事件 | 27 条 `message`；16 条合成自聊探针**每条恰好回 1 次**（p50 1 s / p95 2 s / max 3 s）；另有 11 条真人消息（其中两句各出现两次，msgId 不同，是本人连发，不是重复事件） |
| 内存 | bot 60.4 → 67.7 MB（全程 +12.1%，**后半程 +2.1%**：前几小时是堆预热，之后趋平）；QQ 406 → 401 MB（−1.2%，峰值 407 MB） |
| 文件 | `bot-store.json` 87.4 → 100.1 KB（+12.7 KB，2000 条上限）；`identity.json` 249.6 → 249.5 KB（持平）；`.state.json` 3.0 → 3.7 KB |

长稳之后继续无人值守到 **64.7 h**（2 天 16 小时）：**0 次重启、0 次重连**，`ok:true/online`
不变；bot 71.7 MB（较 8 h 末 +5.9%）、QQ 414 MB（+3.3%）、store 116 KB。即稳态增长约
60 KB/h（bot），无重启必要，但要按周看。

那 8 h 里还有 52 次 `action ... failed`，全部来自外部 NoneBot2 对一个**不在最近会话里的
昵称**反复发送；`chatLookupMs`/`chatMissTtlMs` 之后它们变成秒回的 1404，不再占住发送槽
（12-12 之后为 0 次）。

## 离线状态维护

先停止使用同一状态的所有写入者，包括不会申请文件锁的旧版本。下列命令从前端目录运行。`STATE` 指向配置中的实际状态文件，`BACKUP` 是私有备份目录内尚不存在的文件名。备份目录需支持硬链接。

```bash
node src/state-tool.js check "$STATE"
node src/state-tool.js backup "$STATE" "$BACKUP"
```

仅在当前文件是 v1 或 v2 时使用 `node src/state-tool.js migrate "$STATE" "$PRE_UPGRADE"`。此命令自行创建独立的 0600 备份，请为 `PRE_UPGRADE` 指定另一个新文件名。校验新版内容后才原子替换原文件。命令失败时先排查写入进程、文件权限和完整性，不要删除原状态。

检查结果仅包含版本、映射数、去重计数及未确认记录统计。旧快照无法证明上次发号位置，也无法排除迟到消息。工具不导入旧状态，不按时间清除未确认记录。升级回退时先停写并保留最新完整状态，不要以旧映射覆盖新映射。

## 交付物与安装路径

| 交付物 | 位置 | 说明 |
| --- | --- | --- |
| 注入器 + 内嵌运行时 | `build/oicq.so`（`runtime/**` 经 `scripts/embed_runtime.py` 嵌入） | `runtime/` 无 npm 依赖 |
| 桥内置插件 | `runtime/builtin/bot-bridge.js` | 只暴露 NDJSON socket + 白名单 RPC |
| OneBot 前端 | `bot/src/{index,bridge,onebot,cq,attachment}.js` + `bot/src/transport/*` | `ws`（8.23.1）和 `silk-wasm`（3.7.1） |
| 假桥 / 测试 | `bot/test/fake-bridge.js`、`bot/test/run.js`、`bot/test/{deploy,image-path}.js` | 零外部服务 |
| 部署 | `bot/deploy/{oicq-onebot@,oicq-qq-lab@}.service`、`onebot-run`、`qq-lab-run`、`install.sh` | 单实例与 `--instance <label>` 两用 |
| 升级演练 | `scripts/qq-upgrade-check.sh`、`scripts/qq-frame-shape.py` | 10 阶段，第一处差异即结论 |
| 文档 | `bot/README.md`、`archive/bot/{handoff-oicq-bot,compat,kernel-api,todo}.md` | `archive/` 不进版本库 |

安装（全新机器，单账号）：`bot/deploy/install.sh --root <lab root> --client-home <HOME> --port 6700`；
多账号：同一命令加 `--instance <label>`，再 `systemctl --user enable --now oicq-qq-lab@<label>`。
装完的路径分布：unit 在 `~/.config/systemd/user/`，机器相关配置在 `~/.config/oicq/`（`<label>.env` + 两个 launcher），
前端配置在 `<lab root>/bot/config[.<label>].json`，客户端 profile 在 `OICQ_CLIENT_HOME` 下。

## 发布

```bash
bot/release.sh                 # dist/oicq-onebot-<ver>-linux-<arch>.tar.gz + .sha256
bot/release.sh --out /tmp/rel   # 指定输出目录
```

产物只含 `src/ test/ deploy/ README.md package.json package-lock.json config.example.json`；
`node_modules` 不打包，`npm ci` 可复现。`ws` 在 `package.json` 与 lock 里都**锁定到单一版本**
（当前 8.23.1），`engines.node >= 18.17`。

## 已知边界（都是桥的，不是这一层的）

- **发送**走 UI 键入（D11），目标用「最近会话里显示的名字」定位。`resolvePeer` 把
  `uin`/`uid`/`group_id` 翻成这个名字；翻不到或重名返回 1404 / 1405，不猜。
- **事件与回读**：自身消息仍入库并进入确认观察器，按 UID 或 UIN 识别后不作为 message 交给业务。缺有效 senderUin 的消息也不上报。撤回走 notice。消息与撤回分开去重，各事件共用最多 20000 个去重键。桥重连按已消费游标回放，不能保证离线应用补收。
- **短 ID**：每实例单独使用 onebot.statePath（默认 bot/.state.json，空串关闭）。新 ID 对外使用前同步写 0600 临时文件并原子替换，最多 20000 对。状态文件不可混用，损坏时停止加载。重启后 store 和映射都要存在。进程恢复不保证突然断电时的数据完整性。
- **get_msg**：按 store 回读，缺失 1404。real_id 与 message_id 使用同一正 int32 代理。需要原生 QQ ID 的旧调用方改读 raw_message_id 字符串。发送结果里的扩展 real_id 仍为长串或 null。不得将长 ID 转为 JS Number。reply 还需原消息行在 UI 虚拟列表内。
- **一个实例只服务一个账号**：同账号双开会被服务端互踢；多账号用多个 `<label>` 实例（见上一节）。

## 测试

```bash
node test/run.js              # 协议、状态、群资料和撤回
node --test test/image-source.js  # 图片镜像与 HTTPS 来源
node test/image-path.js       # 临时图片路径及清理
node test/deploy.js           # 隔离 HOME，模拟 systemctl 和健康检查
node test/fake-bridge.js ...  # 假桥本体，多实例隔离验证用（见「多账号」一节）
```

`ctest` 里的 `onebot_test` 跑的就是它。

Kisara 实际启用功能、部署差异和回归范围见 [兼容性矩阵](kisara-compat.md)。私聊 get_msg 在能核实接收方时附带 target_id，身份解析失败时省略。
