<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/banner-dark.svg">
  <img alt="local-llm-monitor" src="docs/images/banner-light.svg" width="100%">
</picture>

<h3>Run local LLMs on Linux, managed from your browser</h3>

<p>Install five inference frameworks and check VRAM before you launch. Serve every model through one address, and watch speed and hardware live.</p>

<p>
  <a href="https://github.com/ArcDent/local-llm-monitor/releases/latest"><img alt="Release" src="https://img.shields.io/github/v/release/ArcDent/local-llm-monitor?label=release&style=flat-square&labelColor=1B1632&color=5B67F0"></a>
  <img alt="Linux x86_64 | arm64" src="https://img.shields.io/badge/Linux-x86__64%20%7C%20arm64-5B67F0?style=flat-square&labelColor=1B1632&color=5B67F0">
  <a href="https://github.com/ArcDent/local-llm-monitor/releases/latest"><img alt="Android 14+" src="https://img.shields.io/badge/Android-14%2B-5B67F0?style=flat-square&labelColor=1B1632&color=5B67F0"></a>
  <a href="LICENSE"><img alt="License GPL-3.0" src="https://img.shields.io/github/license/ArcDent/local-llm-monitor?label=license&style=flat-square&labelColor=1B1632&color=5B67F0"></a>
</p>

<p><strong>English</strong> · <a href="README.zh-CN.md">简体中文</a></p>

<p>
  <a href="#features">Features</a> ·
  <a href="#quick-start">Quick Start</a> ·
  <a href="#compatibility">Compatibility</a> ·
  <a href="#documentation">Documentation</a> ·
  <a href="#faq">FAQ</a>
</p>

</div>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/hero-dark.webp">
  <img alt="Dashboard screenshot showing total generation throughput, stream charts for three models, VRAM and RAM usage bars, per-model time to first token, and the Android app dashboard overlaid at the bottom right." src="docs/images/hero-light.webp" width="100%">
</picture>

## Features

<table>
  <tr>
    <td width="50%" valign="top">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="docs/images/fit-dark.webp">
        <img alt="Recommended configs screenshot showing Speed, Long Context, and High Concurrency side by side, each with estimated VRAM, RAM, and a fits, check manually, or does not fit status." src="docs/images/fit-light.webp" width="100%">
      </picture>
      <h3>Check VRAM before you launch</h3>
      <p>See how much VRAM each of three configs needs. If one does not fit, it tells you which running model to stop.</p>
    </td>
    <td width="50%" valign="top">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="docs/images/failure-dark.webp">
        <img alt="Launch failure screenshot reporting a 6.2 GiB VRAM shortfall, suggesting lowering --ctx-size from 131072 to 32768, naming a running model to stop for VRAM, and offering Roll Back and Apply Suggested buttons." src="docs/images/failure-light.webp" width="100%">
      </picture>
      <h3>Clear fixes when launches fail</h3>
      <p>See why startup failed, apply the suggested parameters in one click, or roll back to the last working config.</p>
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="docs/images/frameworks-dark.webp">
        <img alt="The launch page lists llama.cpp, SGLang, KTransformers, vLLM, and Strata side by side, with the weight format each one needs." src="docs/images/frameworks-light.webp" width="100%">
      </picture>
      <h3>Five frameworks, side by side</h3>
      <p>Install llama.cpp, SGLang, KTransformers, vLLM, and Strata from the web UI, and keep several versions of each.</p>
    </td>
    <td width="50%" valign="top">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="docs/images/phone-dark.webp">
        <img alt="Two Android screens: the dashboard shows throughput streams and running models, and the GPU page shows temperature, power, and VRAM split." src="docs/images/phone-light.webp" width="100%">
      </picture>
      <h3>Manage it from your phone</h3>
      <p>Pair the arcLLMon Android app by QR code to launch, stop, and reconfigure models, and get alerts when something breaks.</p>
    </td>
  </tr>
</table>

<h3 align="center">From model weights to apps</h3>

<p align="center">One set of weights gives you three configs. Launch one that fits, and it joins your other models behind a single address for every app.</p>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/flow-en-dark.svg">
  <img alt="Flow diagram moving from left to right: a single model weight splits into three recommended configs, with line count showing concurrency. Speed at 19.0 GiB fits, Long context at 24.5 GiB should be checked first, and Concurrency at 31.0 GiB is too big and breaks off midway. The chosen config launches as a running instance alongside two other active models, each drawn as an undulating stream whose width reflects throughput, and all three merge into one unified endpoint serving chat apps, code editors, and agents." src="docs/images/flow-en-light.svg" width="100%">
</picture>

<table>
  <tr>
    <td width="33%" valign="top">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="docs/images/strip-dashboard-dark.svg">
        <img alt="" src="docs/images/strip-dashboard-light.svg" width="100%">
      </picture>
      <h3>Speed and hardware, live</h3>
      <p>Speed, latency, queue, VRAM, and temperature refresh every 2 seconds, with 30 days of history.</p>
    </td>
    <td width="33%" valign="top">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="docs/images/strip-steady-dark.svg">
        <img alt="" src="docs/images/strip-steady-light.svg" width="100%">
      </picture>
      <h3>Models stay up through upgrades</h3>
      <p>Restarting, upgrading, or even uninstalling local-llm-monitor never stops your running models.</p>
    </td>
    <td width="33%" valign="top">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="docs/images/strip-automation-dark.svg">
        <img alt="" src="docs/images/strip-automation-light.svg" width="100%">
      </picture>
      <h3>Made for scripts and agents</h3>
      <p>Use the <code>llmon</code> command on the machine, or scoped API keys from anywhere else.</p>
    </td>
  </tr>
</table>

<p align="center"><sub>Models and numbers in the images are demo data.</sub></p>

## Quick Start

### 1. Install

Run as the regular user that runs your models, without `sudo`:

```sh
curl -fsSL https://github.com/ArcDent/local-llm-monitor/releases/latest/download/install.sh | sh
```

### 2. Open the web UI

Run on the same machine, then open the one-time login link within one minute:

```sh
local-llm-monitor open
```

### 3. Launch your first model

Both the web UI and the Android app are currently in Simplified Chinese. Follow three steps to start serving:

1. Open **Frameworks** (`框架版本`) to install a framework or scan local installs.
2. Open **Settings** (`本机与设置`) and add directories holding your model weights.
3. Open **Launch** (`开启生产`), pick weights, a framework, and a recommended config, enter a name, and click **Launch** (`开启生产`).

To call every model through one fixed address, enable **Unified Endpoint** (`统一端口`) under **Settings**.

> [!TIP]
> Download model weights into your model directories beforehand. `local-llm-monitor` does not download them, except for Strata catalog models, which you can prepare in the web UI.

## Compatibility

Requires Linux with systemd, or WSL2 with systemd enabled, on `x86_64` or `arm64`.

### Inference Frameworks

| Framework | Weight Format | Notes & Prerequisites |
| --- | --- | --- |
| **llama.cpp** | GGUF | Works for most setups. Runs on NVIDIA, AMD Vulkan, or CPU only |
| **SGLang** | Hugging Face | Built for high-throughput serving. Needs [uv](https://docs.astral.sh/uv/) for web UI installs |
| **vLLM** | Hugging Face | Has broad ecosystem support. Needs [uv](https://docs.astral.sh/uv/) for web UI installs |
| **KTransformers** | Hugging Face | Built for MoE models. Needs [uv](https://docs.astral.sh/uv/), an RTX 30 or newer NVIDIA GPU, and an AVX2 CPU |
| **Strata** | Official catalog | Uses RAM and disk when a model does not fit in VRAM. Needs no `uv`, but does need one-time prep in the web UI, `x86_64` Linux, and a discrete GPU |

### Hardware & OS

| Environment | Support |
| --- | --- |
| Linux + NVIDIA GPU | Supports every feature, including VRAM metrics, recommendations, and calibration |
| Linux + AMD GPU | Runs Vulkan llama.cpp and Strata. Can't read GPU or VRAM metrics, so check fit yourself. Strata is untested on AMD |
| CPU only | Runs CPU builds of llama.cpp. Check RAM fit yourself |
| WSL2 | Manages models normally. Can't read GPU or VRAM metrics, so check fit yourself |

## Documentation

| Topic | Description |
| --- | --- |
| [Usage Guide · Unified Endpoint](docs/guide.md#unified-endpoint) | Call models at one OpenAI-compatible address, swap them live, or adopt an existing address |
| [Usage Guide · Remote Access](docs/guide.md#remote-access) | Open the web UI remotely over Tailscale or TLS |
| [Usage Guide · Android App](docs/guide.md#android-app) | Install, pair by QR code, use remotely, and get alerts. Needs Android 14+ |
| [Usage Guide · Take Over Existing Services](docs/guide.md#take-over-existing-services) | Take over existing systemd llama.cpp services without changing addresses |
| [CLI & Management API](docs/api.md) | Use the local `llmon` CLI and management API. See [API Reference](docs/api-reference.md), in Chinese |
| [Building & Releasing](docs/development.md) | Build from source and cut releases, in Chinese |

## Upgrade

Re-run the install command above to upgrade. Wait for active framework downloads or service switchovers to finish first.

- Running models and the unified endpoint stay online, and configs and history are kept.
- Failed upgrades roll back automatically.
- To install a specific version, replace `latest/download` in the install URL with a tag like `download/v0.2.1`.

## Uninstall

```sh
local-llm-monitor uninstall
rm ~/.local/bin/local-llm-monitor
```

By default, only `local-llm-monitor` itself is removed, and configs and data are kept. Model weights are never deleted under any option. Running models keep serving, but the unified endpoint stops, so call each model at its own direct address afterwards.

Add optional flags to `uninstall` for a fuller cleanup:

| Flag | Effect |
| --- | --- |
| `--delete-instances` | Lists all managed model services, then stops and removes them after confirmation |
| `--purge-data` | Deletes login tokens and the database, including historical metrics |

## FAQ

<details>
<summary>Models stop after logging out</summary>

Run `loginctl enable-linger $USER` on the machine so user services stay active after you log out.

</details>

<details>
<summary><code>local-llm-monitor: command not found</code></summary>

Run `~/.local/bin/local-llm-monitor` directly, or add `~/.local/bin` to your `PATH`.

</details>

<details>
<summary>The login link will not open</summary>

Each link works once and expires after one minute, so run `local-llm-monitor open` to get a new one.

</details>

<details>
<summary>Lost remote access token</summary>

Run `local-llm-monitor remote reset-token` on the machine to issue a new token, then sign in again on other devices.

</details>

## Acknowledgments

Thanks go to [llama.cpp](https://github.com/ggml-org/llama.cpp) (MIT), [SGLang](https://github.com/sgl-project/sglang) (Apache-2.0), [KTransformers](https://github.com/kvcache-ai/ktransformers) (Apache-2.0), [vLLM](https://github.com/vllm-project/vllm) (Apache-2.0), and [Strata](https://github.com/Niko1221/Strata) (MIT). Without these five inference frameworks, `local-llm-monitor` would have nothing to manage. The Python ones are installed with [uv](https://github.com/astral-sh/uv) (Apache-2.0 or MIT). None of these are bundled.

These are the main open-source components that do ship with it:

| Used in | Component | License |
| --- | --- | --- |
| Web UI | [Preact](https://github.com/preactjs/preact) | MIT |
| Web UI and Android font | [Hanken Grotesk](https://github.com/marcologous/hanken-grotesk) | OFL-1.1 |
| Server database | [modernc.org/sqlite](https://gitlab.com/cznic/sqlite) | BSD-3-Clause |
| Android app | [Jetpack Compose](https://developer.android.com/compose), [OkHttp](https://github.com/lysine-dev/okhttp), and [ZXing](https://github.com/zxing/zxing) | Apache-2.0 |

The full license texts ship with each new [release](https://github.com/ArcDent/local-llm-monitor/releases/latest) as `THIRD_PARTY_LICENSES.txt`.

## License

This project is licensed under [GPL-3.0](LICENSE).
