# Kisara 独立实例与回环 WSS

拓扑为 QQ 主机主动连接应用主机的 SSH 端口。Kisara 访问本机回环端口，SSH 把 TCP 连接送到 QQ 主机回环 WSS。两端都不需要新增公网监听。此部署独立于 install.sh，安装 OneBot 不会自动添加 SSH 授权或启动应用。

## QQ 主机

1. 使用同一账号的单个 QQ 主实例。保留原运行时、前端、配置和状态路径，切换前明确谁负责回滚。新旧前端不能共用一份状态文件同时运行。先验证 get_login_info、会话发送权限以及现有应用是否已经处理相同命令。
2. 参照 README 的独立 WSS 示例，把 wsForward.host 和 tls.allowFrom 改为 127.0.0.1 和仅含该地址的数组，路径为 /onebot。示例端口为 7443。HTTP 仅监听回环。证书 SAN 包含 IP 127.0.0.1；客户端信任相应 CA。使用专用随机令牌。不要将私钥、令牌或运行配置存入仓库。
3. 把 oicq-link@.service 安装到用户 systemd 目录。将 link.ssh.example 复制到 ~/.config/oicq/links/main/ssh_config，配置目标 SSH 主机、用户、端口和 RemoteForward。每个实例单独保管 id_ed25519 与 known_hosts，目录权限 0700，私钥权限 0600。使用可信管理通道读取目标主机公钥，known_hosts 首列为 onebot-peer。不要关闭主机密钥验证。
4. 服务通过 systemctl --user daemon-reload 和 systemctl --user enable --now oicq-link@main 启用。若未启用 linger，用户管理器可能等登录才启动，不能据此承诺冷启动恢复。

## 应用主机

- SSH 账号应只允许指定回环远端监听，禁止交互命令、PTY、代理转发和任意目标直连。优先使用已有受限隧道账号。SSH 公钥的 restrict,port-forwarding 会重新开放转发能力，单独使用 permitlisten 无法限制本地转发。新建授权时应另行限制 permitopen 和会话命令。确认目标 sshd 不会把回环监听改为通配地址。
- 把 kisara.compose.yaml 放在独立私有目录。用 .env 设置 KISARA_IMAGE、BOT_UID、BOT_GID、WSS_PORT、TAROT_DIR。镜像使用本机已经安装的不可变 ID，TAROT_DIR 为绝对路径。创建相应 UID 可写的 state 和 cache，放入可读的签发 CA 文件 wss.crt。使用 host 网络以访问回环监听；只运行可信镜像。
- 独立 bot.env 必须设置 ONEBOT_INSTANCE_ID、ONEBOT_ALLOWED_USERS、ONEBOT_ACCESS_TOKEN。禁止复用生产环境文件。只向测试对象开放，确认群聊和定时推送关闭。默认聊天模块开启且随机触发率为零。未处理命令仍可能触发回显，机器人互相可见时要验证双方行为。
- 部署前将素材按相对路径同步到 QQ 主机的只读镜像，核对文件清单及摘要。将 /app/tarot-cards 映射到该目录。素材更新必须同步；隧道只承载 WSS，不自动同步文件。
- 使用独立项目名运行 docker compose -p kisara-oicq -f kisara.compose.yaml up -d。不要与原项目共用 Compose 项目名。不要在共用的 SSH 会话或日志中打印完整容器环境。

## 验收和回退

先确认两端只监听回环地址、证书和账号正确，验证应用收到 lifecycle 和心跳。用限定会话核对一次命令只产生一次回复。检查连接中断、SSH 进程重启、前端重启后的恢复，分别记录容器重启与主机冷启动证据。

回退时先在独立目录执行 docker compose -p kisara-oicq -f kisara.compose.yaml down。再在 QQ 主机执行 systemctl --user disable --now oicq-link@main。确认回环转发已消失，按记录恢复原前端和应用。撤销专用 SSH 公钥时仅移除本次添加的完整条目。保留短 ID 状态和业务数据。
