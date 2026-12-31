# CalCode 远程访问、HTTPS 反向代理与网络隧道配置指南

## 1. 架构与安全原则

CalCode 采用**纯私有自托管远程访问架构**：

- 你的 macOS / Windows 电脑运行 CalCode 桌面端，内置轻量化远程访问服务（`RemoteAccessService`）。
- **默认关闭**，开启后**默认仅监听本机回环地址 `127.0.0.1:18420`**，不直接暴露到公网。
- CalCode **不建设**官方云服务器、账号体系、中继服务或域名分配服务。你通过自己拥有的域名、反向代理（Nginx / Caddy）或私有隧道（Cloudflare Tunnel / Tailscale / FRP）为本机提供 **HTTPS** 加密入口。桌面端 `RemoteAccessService` **仅提供 `/api/*` 纯接口服务**（`/api/health`、`/api/pair/*`、`/api/rpc/*`、`/api/events`、`/api/auth/*`），不托管任何网页静态资源。
- **传输协议策略**：所有公网域名与公网 IP **强制要求 HTTPS**（桌面端校验、移动端 `validateRemoteUrl` 及 Android 原生 `MainActivity.kt` 均会硬性拦截公网 HTTP）；仅回环地址（`localhost`、`127.0.0.1`、`::1`、`10.0.2.2`）、RFC1918 局域网段（`10.0.0.0/8`、`172.16.0.0/12`、`192.168.0.0/16`）以及 Tailscale CGNAT 网段（`100.64.0.0/10`）允许使用 HTTP 直连，且手机端连接页与顶部状态栏会持续展示明显的 **「未启用 HTTPS」** 安全提示。
- Android 手机客户端通过**手动输入一次性 6 位短期配对码**（主流程）或**粘贴 `calcode://pair` 链接**发起配对，不依赖相机扫码 SDK；经桌面端人工确认后获取**每设备独立凭证**，所有远程接口均受严格业务白名单、权限范围、限流、审计日志与敏感操作二次确认保护。
- **主控 + 多 SSH 工作机（Workers）拓扑**：当你有多台开发/编译机器（Linux / macOS / OpenSSH Windows）时，只需在主控电脑的「设置 → 远程工作机」中通过 SSH 挂载这些工作机（主控会自动部署单文件轻量 Worker，无需在远端安装 CalCode 桌面端）。Android 手机端只需连接这 **1 台主控电脑**，即可统一查看、调度、续聊并验收分布在所有工作机上的任务。

---

## 2. 桌面端开启与配对流程

1. 打开桌面端 CalCode → 点击左下角 **设置** → 进入 **远程访问** 标签页。
2. 打开 **启用远程访问服务** 开关，确认监听地址为 `127.0.0.1`、端口为 `18420`（可自定义）。
3. 配置好下方任意一种 HTTPS 反向代理或隧道后，将你的外部地址（如 `https://calcode.example.com`）填入 **外部访问地址**，点击 **测试连接** 确认返回协议版本与延迟正常。
4. 保持 **新设备需在桌面端确认**（推荐开启），点击 **生成一次性配对码**（有效期 5 分钟，同时生成 `calcode://pair` 配对链接与二维码供复制）。
5. 打开 Android 端 CalCode：
   - 填写你的 HTTPS 地址（或受信任私有网段 HTTP 地址）并点击 **测试连接**；
   - 输入桌面端生成的 6 位配对码（或点击「粘贴配对链接」填入 `calcode://pair?...`）发起配对；
   - 在桌面端设置页点击 **批准该设备**，手机即可自动获取独立设备凭证并进入工作台。

---

## 3. 反向代理与隧道配置示例（含 HTTPS & SSE 关键参数）

CalCode 移动端通过 **HTTP JSON-RPC (`/api/rpc/*`)** 与 **SSE 实时事件流 (`/api/events`)** 与桌面端通信。配置代理时务必注意：
- **必须关闭响应缓冲（Buffering）**，否则流式对话与任务状态推送会被代理缓存卡住；
- **必须调大读超时（Read Timeout）**，避免 SSE 长连接在空闲时被代理提前断开（服务端每 20 秒会发送一次 `: ping` 心跳）。

### 方案 A：Nginx（推荐自建服务器 / FRP 落地）

```nginx
server {
    listen 443 ssl http2;
    server_name calcode.example.com;

    ssl_certificate     /etc/letsencrypt/live/calcode.example.com/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/calcode.example.com/privkey.pem;
    ssl_protocols       TLSv1.2 TLSv1.3;

    # 允许上传手机端图片附件
    client_max_body_size 16m;

    # 1. SSE 实时事件流：关闭缓冲、关闭压缩、延长超时
    location = /api/events {
        proxy_pass http://127.0.0.1:18420;
        proxy_http_version 1.1;
        proxy_set_header Connection "";
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;

        proxy_buffering off;
        proxy_cache off;
        gzip off;
        chunked_transfer_encoding on;
        proxy_read_timeout 3600s;
        proxy_send_timeout 3600s;
        add_header X-Accel-Buffering no always;
    }

    # 2. JSON-RPC、健康检查与配对接口
    location /api/ {
        proxy_pass http://127.0.0.1:18420;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;

        proxy_buffering off;
        proxy_read_timeout 120s;
    }
}
```

### 方案 B：Caddy（自动申请 HTTPS 证书，配置最简）

```caddyfile
calcode.example.com {
    reverse_proxy 127.0.0.1:18420 {
        # 立即刷新 SSE 分块，禁止代理缓冲
        flush_interval -1
        transport http {
            read_timeout 1h
            write_timeout 1h
        }
    }
}
```

### 方案 C：Cloudflare Tunnel（无需公网 IP，推荐家庭/办公电脑）

1. 在 Cloudflare Zero Trust 创建 Tunnel 并安装 `cloudflared`。
2. 在 `~/.cloudflared/config.yml` 中添加路由：

```yaml
tunnel: <YOUR-TUNNEL-UUID>
credentials-file: <PATH-TO-TUNNEL-CREDENTIALS.json>

ingress:
  - hostname: calcode.example.com
    service: http://127.0.0.1:18420
    originRequest:
      noTLSVerify: true
      keepAliveTimeout: 90s
      tcpKeepAlive: 30s
  - service: http_status:404
```

3. 启动隧道：`cloudflared tunnel run <YOUR-TUNNEL-NAME>`。
4. 注意：Cloudflare 默认会在约 100 秒无数据时断开空闲 HTTP 流。CalCode 服务端内置 **20 秒 SSE 心跳** 与客户端 **`Last-Event-ID` 自动重连补发机制**，即使隧道切换或短暂中断也能自动恢复且不丢消息。

### 方案 D：Tailscale Serve（零公网暴露，私有 Mesh 网络 + 自动 HTTPS）

在运行 CalCode 的电脑和手机上均登录你自己的 Tailscale 账号，并在 Tailscale 控制台启用 **MagicDNS + HTTPS Certificates**，随后在电脑执行：

```bash
tailscale serve --bg --https=443 http://127.0.0.1:18420
```

查看生成的地址（形如 `https://<your-machine>.<tailnet>.ts.net`），将其填入 CalCode 桌面端「外部访问地址」和手机端即可。仅你的私有 Tailnet 设备可访问，安全性极高。

### 方案 E：FRP + 反向代理

在公网 VPS 运行 `frps` 与 Nginx/Caddy（如方案 A/B，将 `proxy_pass` 指向 `127.0.0.1:18420` 映射端口），在办公/家用电脑配置 `frpc.toml`：

```toml
serverAddr = "your-vps.example.com"
serverPort = 7000
auth.method = "token"
auth.token = "REPLACE_WITH_STRONG_FRP_TOKEN"

[[proxies]]
name = "calcode-remote"
type = "tcp"
localIP = "127.0.0.1"
localPort = 18420
remotePort = 18420
```

> **安全提醒**：请务必在 VPS 侧将 `remotePort` 仅绑定到 `127.0.0.1`，再由 Nginx/Caddy 提供 TLS HTTPS 终止，切勿将明文 HTTP 直接暴露在公网！

---

## 4. 安全检查清单与故障排查

- **默认回环监听**：除非仅在受信任私有内网（RFC1918 / Tailscale CGNAT `100.64.0.0/10`）直连测试，否则保持 CalCode 监听 `127.0.0.1` 并前置 HTTPS；桌面端仅暴露 `/api/*` 纯接口，不提供 Web 界面。
- **手机丢失应急**：在桌面端「设置 → 远程访问 → 已授权设备」点击单个设备的 **撤销/解绑**，或点击 **一键撤销全部（Revoke All）** 一次性断开并吊销所有已授权设备，对应设备的 SSE 连接将立即断开，后续全部请求会立刻返回 `401 DEVICE_REVOKED`。
- **只读访客设备**：生成配对码时或授权后可将设备权限切换为「仅查看（Read-Only）」，禁止远程触发、停止、验收或删除操作。
- **常见排查**：
  1. *测试连接提示协议不匹配*：请将桌面端与 Android 端升级至兼容版本。
  2. *对话流式输出卡顿、结束后一次性出现*：说明反向代理开启了 buffering/gzip，请按上文关闭 `proxy_buffering` 或设置 `flush_interval -1`。
  3. *电脑休眠后手机提示离线*：属于正常行为，手机端会自动展示「电脑离线」横幅并在电脑唤醒后自动重连恢复状态。
