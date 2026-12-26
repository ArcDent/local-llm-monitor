<div align="center">
  <img src="web/public/favicon.svg" width="76" height="76" alt="local-llm-monitor" />
  <h1>local-llm-monitor</h1>
  <p>Launch, monitor, and manage local LLMs on your Linux machine from a single web UI.</p>
  <p>Size VRAM before launch, serve every model behind one OpenAI-compatible address, and track live performance across llama.cpp, SGLang, KTransformers, vLLM, and Strata.</p>

  <p>
    <a href="https://github.com/ArcDent/local-llm-monitor/releases/latest">
      <img src="https://img.shields.io/github/v/release/ArcDent/local-llm-monitor?style=flat-square&color=5B67F0&label=Release" alt="Latest Release" />
    </a>
    <img src="https://img.shields.io/badge/Linux-x86__64%20%7C%20arm64-1B1632?style=flat-square" alt="Linux x86_64 | arm64" />
    <a href="LICENSE">
      <img src="https://img.shields.io/github/license/ArcDent/local-llm-monitor?style=flat-square&color=475569&label=License" alt="GPL-3.0 License" />
    </a>
  </p>

  <p>
    <strong>English</strong> · <a href="README.zh-CN.md">简体中文</a>
  </p>

  <p>
    <a href="#features">Features</a> ·
    <a href="#quick-start">Quick Start</a> ·
    <a href="#compatibility">Compatibility</a> ·
    <a href="#documentation">Documentation</a> ·
    <a href="#faq">FAQ</a>
  </p>
</div>

<br />

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/dashboard-dark.webp">
  <img alt="Dashboard: total generation throughput, per-model speed and latency, VRAM and RAM usage" src="docs/images/dashboard-light.webp">
</picture>

<p align="center"><sub>Dashboard preview with sample data: live throughput, time to first token, VRAM usage, and alerts. The web UI is currently in Simplified Chinese.</sub></p>

## Features

- **Know if it fits before you launch**: Pick a model and get three ready-to-run configurations tuned for speed, long context, or concurrency, each showing estimated VRAM and RAM usage. When VRAM is tight, it tells you which running model to stop to free enough space, and calibrates estimates from your machine's real runs over time.
- **Live dashboard built for troubleshooting**: Tracks throughput, generation speed, time to first token, queued requests, VRAM, RAM, GPU utilization, power, and temperature every 2 seconds with 30 days of history. Filter charts by symptom ("slow queue", "slow generation", or "tight VRAM") and get parameter suggestions when a launch fails with OOM.
- **Five inference frameworks in one place**: Install, switch, and run multiple versions of llama.cpp, SGLang, KTransformers, vLLM, and Strata side by side from the web UI. Register frameworks already on your machine, or smoothly take over existing systemd-managed llama.cpp services without changing their address or API key.
- **One OpenAI-compatible endpoint for all models**: Point your chat apps and tools to a single fixed address and pick models by ID. Swap a model ID to another running instance in the web UI with zero changes on the client side.
- **Reliable background services**: Managed via user-level systemd with ordered startup on boot, automatic restart on crashes, configuration revision history, and one-click rollback. Restarting, upgrading, or even uninstalling `local-llm-monitor` never stops your running models or unified endpoint.
- **Android app**: Scan a QR code to pair, then check throughput, VRAM, and every running model from your phone. Start, stop, or restart models, and get notified when one fails to launch, keeps crashing, or a GPU overheats. The app is currently in Simplified Chinese.
- **Remote access and automation**: Open the web UI securely from your phone or other computers over Tailscale or TLS. Automate everything locally with the `llmon` CLI or remotely through a scoped management API for scripts and agents.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/launch-dark.webp">
  <img alt="Launch page: pick model weights and framework, inspect three recommended configurations with VRAM estimates" src="docs/images/launch-light.webp">
</picture>

<p align="center"><sub>Launch preview with sample data: three tailored configurations with live VRAM and RAM estimates.</sub></p>

## Quick Start

### 1. Install

Run as the regular user that runs your models, without `sudo`:

```sh
curl -fsSL https://github.com/ArcDent/local-llm-monitor/releases/latest/download/install.sh | sh
```

### 2. Open the web UI

Run the command below on the same machine and open the printed one-time login link in your browser within one minute:

```sh
local-llm-monitor open
```

### 3. Launch your first model

Inside the web UI, follow three steps to start serving:

1. Open **Frameworks** (`框架版本`) to install an inference framework or scan for versions already on your machine.
2. Open **Settings** (`本机与设置`) and add the directories containing your model weights.
3. Open **Launch** (`开启生产`), pick a model, framework, and recommended configuration, enter a name, and click **Launch** (`开启生产`).

To call every model through a single OpenAI-compatible address, enable **Unified Endpoint** (`统一端口`) under **Settings**.

> [!TIP]
> Except for Strata catalog models, which can be prepared directly in the web UI, download model weights into your model directories beforehand. `local-llm-monitor` does not download general model weights.

## Compatibility

Requires Linux with systemd, or WSL2 with systemd enabled, on `x86_64` or `arm64`.

### Inference Frameworks

| Framework | Weight Format | Notes & Prerequisites |
| --- | --- | --- |
| **llama.cpp** | GGUF | Great default; supports NVIDIA, AMD Vulkan, and CPU-only runs |
| **SGLang** | Hugging Face | High-throughput serving; requires [uv](https://docs.astral.sh/uv/) for web UI installs |
| **vLLM** | Hugging Face | Broad ecosystem support; requires [uv](https://docs.astral.sh/uv/) for web UI installs |
| **KTransformers** | Hugging Face | Optimized for MoE models; requires [uv](https://docs.astral.sh/uv/), an RTX 30 series or newer NVIDIA GPU, and an AVX2 CPU |
| **Strata** | Official catalog | Offloads large MoE models to RAM and disk without `uv`; requires one-time preparation in the web UI, `x86_64` Linux, and a discrete GPU |

### Hardware & OS

| Environment | Support |
| --- | --- |
| Linux + NVIDIA GPU | Full feature set, including live VRAM metrics, recommendations, and calibration |
| Linux + AMD GPU | Vulkan llama.cpp and Strata install; GPU and VRAM telemetry is not yet supported, so sizing is manual and Strata on AMD is untested |
| CPU only | CPU builds of llama.cpp; memory sizing is manual |
| WSL2 | Full model lifecycle management; GPU and VRAM telemetry is not yet supported, so sizing is manual |

## Documentation

| Topic | Description |
| --- | --- |
| [Usage Guide · Unified Endpoint](docs/guide.md#unified-endpoint) | Serve all models behind one OpenAI-compatible address, swap models live, or adopt an existing address |
| [Usage Guide · Remote Access](docs/guide.md#remote-access) | Open the web UI from phones and other machines over Tailscale or TLS |
| [Usage Guide · Android App](docs/guide.md#android-app) | Install, pair by QR code, connect from outside, and receive alerts; requires Android 14 or later |
| [Usage Guide · Take Over Existing Services](docs/guide.md#take-over-existing-services) | Bring existing systemd llama.cpp services under management without changing address or API key |
| [CLI & Management API](docs/api.md) | Operate via the local `llmon` CLI or scoped HTTP keys for scripts and agents, plus [API Reference](docs/api-reference.md) (Simplified Chinese) |
| [Building & Releasing](docs/development.md) | For developers: build from source and cut releases (Simplified Chinese) |

## Upgrade & Uninstall

**Upgrade**: Re-run the install command above. Running models and the unified endpoint keep running without interruption, all settings and history stay intact, and failed upgrades roll back automatically. Wait for active framework downloads or service switchovers to finish before upgrading.

<details>
<summary>Install a specific version or uninstall</summary>

<br />

**Install a specific version**

Replace `latest/download` in the install URL with a version tag such as `download/v0.2.1`.

**Uninstall**

```sh
local-llm-monitor uninstall
rm ~/.local/bin/local-llm-monitor
```

By default, only `local-llm-monitor` itself is removed. Running models continue serving, and configs and data are preserved. Optional flags for `uninstall`:

- `--delete-instances`: Lists all managed model services and stops/removes them after confirmation.
- `--purge-data`: Deletes login tokens and the SQLite database, including historical metrics.

Model weights are never deleted under any option.

</details>

## FAQ

- **Models stop when I log out**: Run `loginctl enable-linger $USER` so user services stay active after logout.
- **`local-llm-monitor: command not found`**: Run `~/.local/bin/local-llm-monitor`, or add `~/.local/bin` to your `PATH`.
- **Login link won't open**: Links are single-use and expire after one minute. Run `local-llm-monitor open` to generate a new one.
- **Forgot the remote access token**: Run `local-llm-monitor remote reset-token` on the machine to issue a new token, then sign in again on other devices.

## License

Licensed under [GPL-3.0](LICENSE).
