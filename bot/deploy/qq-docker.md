# 在已有 Docker 环境开发

从仓库根目录操作。默认数据目录为 `~/.local/share/oicq-pve`，可用 OICQ_DATA 指定。保留目录中的 compose.env、client、instance、kisara 和机器标识。登录数据、令牌和消息状态只保存在仓库外。共享素材挂载为只读。Kisara 通过内部网络访问 OneBot，宿主机无需发布端口。

查看两个服务的状态

```bash
bot/deploy/stack qq ps
bot/deploy/stack kisara ps
```

更新 native 或内嵌 runtime 时，先停止使用动态库的进程。仅修改 bot/src 时跳过构建步骤。依赖锁文件变更时在停机期间执行 `(cd bot && npm ci --ignore-scripts --no-audit --no-fund)`。

```bash
set -e
bot/deploy/stack kisara stop
bot/deploy/stack qq stop
cmake --build build -j4
bot/deploy/stack qq up -d --no-build --wait
bot/deploy/stack kisara up -d --no-build
```

上述流程复用已有镜像。修改 QQ 镜像构建文件后先执行 `bot/deploy/stack qq build`。健康检查失败时查看 `bot/deploy/stack qq logs --tail 50`，核对登录身份、在线状态和 hold。日志可能含私密内容。

回退到旧主机前依次停止 Kisara 和 QQ，确认新实例已退出并保持停机。保留两端独立状态，禁止用旧映射覆盖新状态。随后只在旧主机启动 QQ，确认登录后再启动 OneBot 和所需应用。旧登录可能需要重新扫码。

## 隔离应用单次应答

使用 `guarded_news.py` 入口的隔离应用默认忽略入站消息。定时任务及直接 OneBot API 调用不受此限制。多轮实验需逐条放行，既有自动交互脚本不会自动取得许可。操作前按本机联调说明核对目标及权限。

在宿主机设置 `TEST_SENDER` 为已授权的测试发送者。以下命令允许该用户在私聊中引用图片并发送一次精确的 `/export-img`。在发指令前执行，60 秒内有效。文件只保存在容器的 tmpfs 中。

```bash
bot/deploy/stack kisara exec -T kisara python -B - "${TEST_SENDER:?}" <<'PY'
import json, os, sys, tempfile, time
path = "/tmp/oicq-reply-permit.json"
with tempfile.NamedTemporaryFile(mode="w", dir="/tmp", delete=False) as f:
    json.dump(dict(sender_id=sys.argv[1], conversation_kind="private",
                   conversation_id=sys.argv[1], text="/export-img",
                   expires_at=int(time.time()) + 60), f)
os.replace(f.name, path)
PY
```

群聊需要应用已启用群功能、允许该群和发送者，并将 `conversation_kind` 设为 `group`，`conversation_id` 改为测试群号字符串。许可最长 120 秒，写入新许可会替换旧许可。发送者、会话及文本必须完全匹配，`/export-img` 还需有效引用。匹配后在业务处理前删除许可，原有权限检查继续生效。一次许可只允许处理一个入站事件，业务可能为该事件发送多条消息。结果未知时不要重新授权补发。

## 新闻缓存

从仓库根目录执行 `bot/deploy/stack kisara run --rm --no-deps news-cache`。这个一次性服务复用固定的 Kisara 镜像和默认 60s 提供方，按北京时间生成当天 PNG，已有有效缓存时直接复用。它使用 Docker 默认 bridge 联网，只挂载隔离新闻缓存，没有 OneBot 令牌、QQ 登录目录或投递状态。原应用仍只接入 internal 网络。

服务不会发送消息，也不会随普通 up 自动运行。上游未发布当天内容时退出失败，不把昨日简报当作今日缓存。当前适用于镜像默认提供方、端点和字体，修改这些配置时要同步核对两端。若需要每日更新，应在应用推送前单独调度取稿并检查成功状态。应用内清理缓存后也需要重新运行。未配置常驻计划或生产推送。
