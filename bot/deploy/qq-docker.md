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
