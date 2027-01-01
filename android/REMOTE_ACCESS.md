# 用 Android 连接 CalCode 桌面端

[English](REMOTE_ACCESS.en.md) · [返回官网](https://qingquanlv.github.io/calcode/zh-CN/#remote-access) · [下载安装包](https://github.com/Qingquanlv/calcode/releases) · [故障排查](#help)

手机可以查看进度、回复 Agent 和验收任务。任务仍在电脑上执行，请保持电脑联网、唤醒并运行 CalCode。远程访问默认关闭，无需 CalCode 云账号或官方中继。

**准备好两端。** 在 Mac 或 Windows 上安装桌面端，在运行 Android 8.0 或更高版本的手机上安装同一预览版的 APK。已有可用的 HTTPS 地址？直接跳到[配对手机](#pair)。

## 1. 在电脑上启用服务

打开 **设置 → 远程访问**，开启 **Android 远程访问服务**。保留 **新设备需桌面确认**，点击 **应用远程服务配置**，确认状态为「运行中」。

| 地址 | 填在哪里 |
| --- | --- |
| `127.0.0.1:18420` | 电脑的默认监听地址。同机代理或隧道转发到 `http://127.0.0.1:18420`。 |
| `https://calcode.example.com` | 示例地址。请换成下一步获得的真实 HTTPS 地址，填入电脑和手机两端。 |

手机上的 `127.0.0.1` 指向手机自己。请勿将电脑的 HTTP 端口直接开放到公网。

## 2. 选择一种连接方式

| 使用场景 | 配置 |
| --- | --- |
| 只让自己私有网络内的设备连接 | [Tailscale Serve](#tailscale) |
| 有域名，想自动申请证书 | [Caddy](#caddy) |
| 已运行 Nginx 并备好证书 | [Nginx](#nginx) |
| 没有公网 IP，已有 Cloudflare 域名 | [Cloudflare Tunnel](#cloudflare) |
| 有公网 VPS，需要转发到内网电脑 | [FRP + HTTPS 反向代理](#frp) |

<a id="tailscale"></a>

### 使用 Tailscale Serve

1. 在电脑和手机上安装 Tailscale，加入同一私有网络，确认访问规则允许手机连接电脑。
2. 在管理后台启用 MagicDNS 和 HTTPS 证书，在运行 CalCode 的电脑上执行以下命令。若端口已修改，请同步替换。

```sh
tailscale serve --bg --https=443 http://127.0.0.1:18420
tailscale serve status
```

3. 复制输出中以 `https://` 开头的地址。手机连接时保持 Tailscale 在线。详见 [Tailscale Serve 文档](https://tailscale.com/docs/reference/tailscale-cli/serve)。

<a id="pair"></a>

## 3. 配对手机

1. **电脑** · 在「外部 HTTPS 访问地址」填入上一步的地址，应用配置并点击「测试连接」。确认显示协议版本和延迟。
2. **手机** · 输入相同地址并测试连接。服务只提供 API，无需在浏览器里打开网页。
3. **电脑** · 选择「授予只读权限」或「授予操作权限」，点击「生成配对码」。只查看进度时选只读。
4. **手机** · 5 分钟内输入 6 位一次性配对码并发起配对，也可以粘贴电脑复制的 `calcode://pair` 链接。请勿公开分享配对码、链接或二维码。
5. **电脑** · 核对设备和请求权限后点击「批准」。手机进入工作台即表示配对成功。

如需连接多台开发机，在主控电脑的「设置 → 远程工作机」中添加 SSH 工作机。手机只需与主控电脑配对。

## 4. 其他 HTTPS 配置示例

以下方案任选一种。将示例域名、端口和证书路径换成实际值，完成后[返回配对步骤](#pair)。公网域名和公网 IP 必须使用 HTTPS。

对 `/api/events` 的 SSE 事件流关闭代理缓冲并延长读取超时，以便对话和任务进度实时更新。

<a id="nginx"></a>

### Nginx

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

<a id="caddy"></a>

### Caddy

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

<a id="cloudflare"></a>

### Cloudflare Tunnel

1. 在 Cloudflare Zero Trust 创建 Tunnel 并安装 `cloudflared`。
2. 在 `~/.cloudflared/config.yml` 中添加路由：

```yaml
tunnel: <YOUR-TUNNEL-UUID>
credentials-file: <PATH-TO-TUNNEL-CREDENTIALS.json>

ingress:
  - hostname: calcode.example.com
    service: http://127.0.0.1:18420
    originRequest:
      keepAliveTimeout: 90s
      tcpKeepAlive: 30s
  - service: http_status:404
```

3. 将域名路由到该隧道，运行 `cloudflared tunnel run <YOUR-TUNNEL-NAME>`，再从手机测试连接。

<a id="frp"></a>

### FRP + HTTPS 反向代理

在 VPS 上运行专用的 `frps`，通过 [proxyBindAddr](https://gofrp.org/en/docs/reference/server-configures/) 将代理端口限制在回环地址。此项影响该实例的所有代理。将以下配置写入 `frps.toml`，两端使用同一个随机生成的强令牌。

```toml
bindPort = 7000
proxyBindAddr = "127.0.0.1"
auth.method = "token"
auth.token = "REPLACE_WITH_STRONG_FRP_TOKEN"
```

在同一台 VPS 上使用上面的 Nginx 或 Caddy 配置，将 HTTPS 请求转发到 `127.0.0.1:18420`。在运行 CalCode 的电脑上配置 `frpc.toml`：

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

<a id="help"></a>

## 5. 故障排查与设备管理

| 现象 | 检查方法 |
| --- | --- |
| 电脑测试成功，手机连不上 | 核对手机填写的 HTTPS 地址、证书和网络访问权限。使用 Tailscale 时检查两端是否在线。 |
| 浏览器打开首页返回 404 | 服务只提供 `/api/*` 接口。请用应用内「测试连接」或访问 `/api/health`。 |
| 提示协议不匹配 | 从[同一版本](https://github.com/Qingquanlv/calcode/releases)安装桌面端和手机端。 |
| 配对码失效或等待超时 | 重新生成配对码，在电脑上及时批准本次请求。 |
| 对话结束后才一次性显示 | 检查 `/api/events` 的缓冲、压缩和超时，参照上面的 Nginx 或 Caddy 配置。 |
| 手机提示电脑离线 | 唤醒电脑，确认服务与隧道仍在运行。 |

在 **设置 → 远程访问 → 已授权设备** 中，可把权限改为「仅查看」。手机丢失时立即点击「解绑」，或用「一键撤销全部」断开所有设备。重新连接需要再次配对。

仅在受信任的私有网络中测试 HTTP 直连。选择 `0.0.0.0` 会在所有 IPv4 接口监听，请用防火墙限制来源，测试后恢复回环地址。手机应填写电脑的实际局域网 IP。HTTP 本身不加密，应用会显示「未启用 HTTPS」提示。

[返回配对步骤](#pair) · [返回官网](https://qingquanlv.github.io/calcode/zh-CN/)
