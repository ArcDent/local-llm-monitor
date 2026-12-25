# Usage Guide

**English** · [简体中文](guide.zh-CN.md)

This guide covers everyday advanced features: calling models through the unified endpoint, accessing the web UI remotely, taking over existing llama.cpp services, and upgrading or uninstalling.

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

- **Swap models without changing clients**: Reassign `chat` to another running instance in the unified endpoint list. The next request goes straight to the new instance with no restart and no client edits.
- **Adopt an existing address**: If apps already point to a specific instance directly, open that instance's detail page, open **More Actions** (`更多操作`), and pick **Let Unified Endpoint take over this address** (`让统一端口接过这个地址`). Clients keep the same address, key, and model ID; the instance restarts once onto an internal address.
- **Direct access still works**: Every instance also displays its own direct address on its detail page and can still be called directly.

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

If you lose the remote access token, run this on the machine to issue a new one (existing remote sessions will need to sign in again):

```sh
local-llm-monitor remote reset-token
```

## Take Over Existing Services

If you already run llama.cpp as user-level systemd services, open the **Takeover** (`接管`) page in the web UI to bring them under management:

- Scans running llama.cpp user services and previews any configuration differences before switching.
- Keeps the original direct address and API key unchanged.
- Switchover causes a brief interruption while the old service stops and the new managed instance starts and passes health and smoke checks.
- If the new instance fails to start, the old service is automatically restored and verified; original unit files are never deleted.

## Upgrade & Uninstall

### Upgrade

Re-run the install script:

```sh
curl -fsSL https://github.com/ArcDent/local-llm-monitor/releases/latest/download/install.sh | sh
```

- Running models and the unified endpoint stay up; settings and history are kept.
- If the new version fails to start, the installer automatically restores the previous version.
- Wait for active framework downloads or service switchovers to finish before upgrading, as in-progress downloads will be interrupted.
- To install a specific release, replace `latest/download` with `download/v0.2.1` or your target version tag.

### Uninstall

```sh
local-llm-monitor uninstall
rm ~/.local/bin/local-llm-monitor
```

By default, only `local-llm-monitor` is removed. Running models keep serving and all configs and data remain intact. Optional flags:

- `--delete-instances`: Lists all managed model services, then stops and removes them after confirmation.
- `--purge-data`: Removes login tokens and the database, including historical metrics.

Model weights are never deleted.
