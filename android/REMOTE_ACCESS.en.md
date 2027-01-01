# Pair Android with CalCode

[简体中文](REMOTE_ACCESS.md) · [Website](https://qingquanlv.github.io/calcode/#remote-access) · [Downloads](https://github.com/Qingquanlv/calcode/releases)

Use your phone to check progress, answer agents and review deliveries. Tasks run on your computer. Keep it awake, online and running CalCode. Remote access is off by default and requires no CalCode account or relay.

Install the Mac or Windows desktop app and the Android APK from the same preview release. The phone needs Android 8.0 or later.

## 1. Enable the desktop service

Open **Settings → Remote Access**, enable the service and keep desktop approval on for new devices. Keep the default listener at `127.0.0.1:18420`. Click **Apply Remote Config** and check that the service is running.

The listener is local to your computer. On a phone, `127.0.0.1` points to the phone itself. Use the HTTPS address from the next step on both devices. Never expose port 18420 directly to the public internet.

## 2. Set up HTTPS

For private access, install Tailscale on both devices and join the same tailnet. Allow the phone to reach the computer in your access rules. Enable MagicDNS and HTTPS certificates, then run these commands on the computer hosting CalCode.

```sh
tailscale serve --bg --https=443 http://127.0.0.1:18420
tailscale serve status
```

Copy the HTTPS URL printed by [Tailscale Serve](https://tailscale.com/docs/reference/tailscale-cli/serve). Keep Tailscale connected on both devices.

Already have a domain or proxy? Use one of the shared configuration examples in the Chinese guide. Replace sample domains, certificate paths and ports with your own.

- [Caddy](REMOTE_ACCESS.md#caddy) for automatic certificates
- [Nginx](REMOTE_ACCESS.md#nginx) with an existing TLS certificate
- [Cloudflare Tunnel](REMOTE_ACCESS.md#cloudflare) without a public IP
- [FRP](REMOTE_ACCESS.md#frp) with a VPS and HTTPS reverse proxy. Bind the forwarded port to loopback on the VPS and replace both token placeholders with the same strong secret.

## 3. Approve the phone

1. Save the external HTTPS URL on desktop and test the connection. Enter the same URL on Android and test again.
2. On desktop, choose read-only access for monitoring or grant operation rights to act on tasks. Generate a pairing code.
3. On Android, enter the six digits within five minutes or paste the `calcode://pair` link. Keep codes, links and QR images private.
4. Check the device and requested permissions on desktop before approving. The workspace should open on the phone.

For multiple SSH workers, pair only with the desktop that manages them.

## Troubleshooting

| Symptom | What to check |
| --- | --- |
| The phone cannot connect | Check the HTTPS URL, certificate, network permissions and whether the desktop and tunnel are awake and online. |
| A browser shows 404 at the root | The service only exposes APIs. Use the in-app connection test or check `/api/health`. |
| Incompatible protocol | Install matching releases on both devices. |
| Pairing timed out | Generate a fresh code and approve the new request on desktop. |
| Replies appear all at once | Disable buffering and compression for `/api/events` and extend the proxy read timeout. |

If you lose your phone, open **Settings → Remote Access** and revoke that device or all devices. Pair again to restore access.
