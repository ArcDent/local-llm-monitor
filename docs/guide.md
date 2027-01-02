# Usage Guide

**English** · [简体中文](guide.zh-CN.md)

Once `local-llm-monitor` is installed, you can call models through the unified endpoint, open the web UI remotely, take over existing llama.cpp services, and upgrade or uninstall at any time.

For local CLI automation and the HTTP management API, see [CLI & Management API](api.md) (Simplified Chinese).

## Unified Endpoint

The unified endpoint exposes a single fixed OpenAI-compatible address. Requests are forwarded to the matching running instance based on the `model` ID in the request body.

### Setup

1. Open **Settings** (`本机与设置`) in the web UI and go to **Unified Endpoint** (`统一端口`).
2. Select the instances you want to expose, assign each a model ID, and enable the endpoint.
3. By default, it only listens on localhost. To allow access from phones and other devices, enable **Allow other devices** (`让其他设备也能用`), which binds to your machine's Tailscale address.

The API key is automatically generated at `~/.config/local-llm-monitor/secrets/forward.key` on first enable and is never shown in the web UI.

### Connect Apps & Test

In any OpenAI-compatible client, set the base URL to your unified endpoint address plus `/v1`, paste the key from `forward.key`, and enter one of your assigned model IDs.

Assuming the endpoint listens on `127.0.0.1:8000` with a model ID named `chat`:

```sh
KEY=$(cat ~/.config/local-llm-monitor/secrets/forward.key)

# List currently available model IDs
curl http://127.0.0.1:8000/v1/models -H "Authorization: Bearer $KEY"

# Send a chat request to "chat"
curl http://127.0.0.1:8000/v1/chat/completions \
  -H "Authorization: Bearer $KEY" \
  -H "Content-Type: application/json" \
  -d '{"model": "chat", "messages": [{"role": "user", "content": "Hello"}]}'
```

### Common Workflows

- To swap models without changing clients, reassign `chat` to another running instance in the unified endpoint list. The next request goes straight to the new instance with no restart and no client edits.
- If apps already point to a specific instance directly, open its detail page, open **More Actions** (`更多操作`), and pick **Let Unified Endpoint take over this address** (`让统一端口接过这个地址`). Clients keep the same address, key, and model ID. The instance restarts once onto a new direct address.
- Every instance still displays its own direct address on its detail page and can still be called directly.

Restarting or upgrading `local-llm-monitor` does not interrupt the unified endpoint.

## Remote Access

By default, the web UI is only reachable from localhost. Remote access requires encryption over Tailscale or TLS.

### Over Tailscale

Run the following on the machine, replacing the IP with your machine's Tailscale address:

```sh
local-llm-monitor remote enable --listen 100.x.x.x:8765
```

On first enable, a remote access token is printed once. Save it, then open `http://100.x.x.x:8765` from another device and sign in with that token.

### With TLS Certificates

Without Tailscale, provide both `--tls-cert` and `--tls-key`, then open the web UI over `https://`:

```sh
local-llm-monitor remote enable --listen 0.0.0.0:8765 --tls-cert <cert-path> --tls-key <key-path>
```

### Reset the Token

If you lose the remote access token, run this on the machine to issue a new one. Existing remote sessions will need to sign in again:

```sh
local-llm-monitor remote reset-token
```

## Android App

Check on your models from an Android phone, start, stop, or restart them, and get notified when something goes wrong. You can also launch new models, edit configs, and manage frameworks and the unified endpoint. Those actions need a management key with **Full** (`完全`) permission.

Requires Android 14 or later, and a `local-llm-monitor` version on your machine that includes the management API. The app is currently in Simplified Chinese.

### Install and Update

Open the [latest release](https://github.com/ArcDent/local-llm-monitor/releases/latest) in your phone's browser, download `local-llm-monitor-android.apk`, and open it to install. Android asks once whether your browser may install apps.

Later updates are one tap away under **检查更新** (Check for updates) in the app's **设置** (Settings) tab. Paired machines and settings are kept.

### Pair a Machine

1. In the web UI, open **本机与设置** (Settings) → **管理 API** (Management API). Choose **给手机用** (For a phone) and **其他设备也能用** (Other devices too), select the addresses your phone can reach, and click **开启并新建** (Enable and create). A QR code appears.
2. In the app, tap **扫码绑定** (Scan to pair) and point the camera at the code.
3. Check the machine name and permission, then tap **绑定** (Pair).

If you can't scan, tap **手动填写** (Enter manually) and type the address and management key shown in the web UI. Addresses are either `http://private-ip:port` or `https://your-domain`.

Traffic between the phone and your machine is always encrypted, even for `http` private addresses. The key is stored encrypted on the phone, so you need to pair again after switching phones.

### Use It Away from Home

A LAN address only works at home. To connect from elsewhere, open the machine in the app's **设置** (Settings) tab, tap **添加地址** (Add address), and use one of these:

- With Tailscale, sign in to the same Tailscale account on both devices, enable the Tailscale address for the management API in the web UI, and add that address.
- With your own domain, set up forwarding as described in the [management API guide](api.md#经自己的域名从外面用) (Simplified Chinese), allow the domain on the key, and add the `https://` address.

With several addresses saved, the app picks one that works.

### Notifications

After pairing, tap **开启通知** (Turn on notifications). Android asks about notifications and then about running in the background. Allow both, or checks may not run on time.

While the app is closed, it checks about every 15 minutes, so alerts can arrive late, especially when the phone has been idle. Models you stop yourself never trigger an alert.

### Lost Your Phone?

Revoke its key under **管理 API** in the web UI. It stops working immediately, and your models keep running.

## Take Over Existing Services

If you already run llama.cpp as user-level systemd services, open the **Takeover** (`接管`) page in the web UI to bring them under management:

- Scans running llama.cpp user services and previews any configuration differences before switching.
- Keeps the original direct address and API key unchanged.
- Switchover causes a brief interruption while the old service stops and the new managed instance starts and passes health and smoke checks.
- If the new instance fails to start, the old service is automatically restored and verified. Original unit files are never deleted.

## Upgrade & Uninstall

### Upgrade

Re-run the install script:

```sh
curl -fsSL https://github.com/ArcDent/local-llm-monitor/releases/latest/download/install.sh | sh
```

- Running models and the unified endpoint stay up, and settings and history are kept.
- If the new version fails to start, the installer automatically restores the previous version.
- Wait for active framework downloads or service switchovers to finish before upgrading, as in-progress downloads will be interrupted.
- To install a specific release, replace `latest/download` with `download/v0.2.1` or your target version tag.

### Uninstall

```sh
local-llm-monitor uninstall
rm ~/.local/bin/local-llm-monitor
```

By default, only `local-llm-monitor` is removed. Running models keep serving and all configs and data remain intact. The unified endpoint stops, so call each model at its own direct address afterwards. Optional flags:

- Pass `--delete-instances` to list all managed model services, then stop and remove them after confirmation.
- Pass `--purge-data` to remove login tokens and the database, including historical metrics.

Model weights are never deleted.
