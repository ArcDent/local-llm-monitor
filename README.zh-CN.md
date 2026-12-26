<div align="center">
  <img src="web/public/favicon.svg" width="76" height="76" alt="local-llm-monitor" />
  <h1>local-llm-monitor</h1>
  <p>在自己的 Linux 机器上跑大模型，用网页算清显存、一键启动、统一调用并实时监控。</p>
  <p>支持 llama.cpp、SGLang、KTransformers、vLLM 和 Strata 五种推理框架。</p>

  <p>
    <a href="https://github.com/ArcDent/local-llm-monitor/releases/latest">
      <img src="https://img.shields.io/github/v/release/ArcDent/local-llm-monitor?style=flat-square&color=5B67F0&label=%E6%9C%80%E6%96%B0%E7%89%88%E6%9C%AC" alt="最新版本" />
    </a>
    <img src="https://img.shields.io/badge/Linux-x86__64%20%7C%20arm64-1B1632?style=flat-square" alt="支持平台 Linux x86_64 | arm64" />
    <a href="LICENSE">
      <img src="https://img.shields.io/github/license/ArcDent/local-llm-monitor?style=flat-square&color=475569&label=%E5%BC%80%E6%BA%90%E5%8D%8F%E8%AE%AE" alt="开源协议 GPL-3.0" />
    </a>
  </p>

  <p>
    <a href="README.md">English</a> · <strong>简体中文</strong>
  </p>

  <p>
    <a href="#核心功能">核心功能</a> ·
    <a href="#快速开始">快速开始</a> ·
    <a href="#支持的推理框架与硬件">支持范围</a> ·
    <a href="#更多文档">进阶指南</a> ·
    <a href="#常见问题">常见问题</a>
  </p>
</div>

<br />

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/dashboard-dark.webp">
  <img alt="看板界面：总生成吞吐、每个生产实例的速度与延迟、显存和内存占用" src="docs/images/dashboard-light.webp">
</picture>

<p align="center"><sub>看板界面，图中为演示数据：实时查看每个生产实例的吞吐、首 token 延迟、显存占用与异常提示</sub></p>

## 核心功能

- **启动前先算清显存**：选好模型权重后，自动给出速度优先、长上下文、多并发三档推荐配置，清楚标出放得下还是放不下。显存不够时直接提示停掉哪个正在运行的生产实例可以腾出空间，多跑几次后还会按本机实测自动校准。
- **实时看板与慢因排查**：每 2 秒更新吞吐、生成速度、首 token 延迟、排队请求、显存、内存、GPU 利用率、功耗和温度，可回看 30 天历史。觉得变慢时点「等得久」「生成慢」或「显存紧」直接筛出相关图表，显存不足导致的失败还会给出调参建议。
- **五大推理框架统一管理**：在网页里就能下载安装和切换 llama.cpp、SGLang、KTransformers、vLLM 和 Strata，同一种框架可同时装多个版本互不影响。本机已装好的框架扫一下就能登记，正在用 systemd 运行的 llama.cpp 也能直接接管，直连地址和 API key 不变。
- **一个统一端口调用全部模型**：开启统一端口后，支持 OpenAI 接口的聊天软件和应用只需填一个固定地址，用不同的模型标识调用对应模型。想换模型时在网页里把标识切给另一个生产实例即可，应用那边完全不用改配置。
- **后台稳态运行，互不打扰**：支持按顺序开机自启、异常退出自动重启、配置历史记录和一键回退。重启、升级甚至卸载本工具，都不会中断正在运行的生产实例和统一端口。
- **安卓手机软件**：扫码绑定后，在手机上看吞吐、显存和每个生产实例的状态，可以启动、停止和重启，启动失败、反复崩溃或显卡过热时收到通知。
- **跨设备访问与自动化**：支持经 Tailscale 或 TLS 加密，从手机和其他电脑打开网页。同时提供短命令 `llmon` 和分权限的管理 API，方便脚本或 agent 自动操作。

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/launch-dark.webp">
  <img alt="开启生产界面：选好模型权重和推理框架，查看三档推荐配置与预计显存占用" src="docs/images/launch-light.webp">
</picture>

<p align="center"><sub>开启生产界面，图中为演示数据：自动给出三档推荐配置，并标明预计显存与内存占用</sub></p>

## 快速开始

### 1. 安装

用平时运行模型的普通用户执行，不要加 `sudo`：

```sh
curl -fsSL https://github.com/ArcDent/local-llm-monitor/releases/latest/download/install.sh | sh
```

### 2. 打开网页

在本机执行下面的命令，一分钟内用浏览器打开输出的一次性登录链接：

```sh
local-llm-monitor open
```

### 3. 开启第一个生产实例

进入网页后按顺序完成三步即可运行，网页里把运行中的模型称作 **生产实例**：

1. 打开 **框架版本** 页，安装一个推理框架，或扫描登记本机已经装好的版本。
2. 打开 **本机与设置** 页，添加存放模型权重的模型目录。
3. 打开 **开启生产** 页，选好模型权重、推理框架和一套推荐配置，填个名称后点 **开启生产**。

如果想在应用里用一个固定地址调用所有模型，再到 **本机与设置** 的 **统一端口** 里开启即可。

> [!TIP]
> 除 Strata 官方清单里的模型可在网页内直接准备外，其余框架的模型权重需要提前下载到模型目录里，本工具不负责下载普通模型权重。

## 支持的推理框架与硬件

需要带 systemd 的 Linux，或已开启 systemd 的 WSL2，处理器支持 x86_64 和 arm64。

### 推理框架

| 推理框架 | 模型权重格式 | 说明与前置条件 |
| --- | --- | --- |
| **llama.cpp** | GGUF | 通用首选，支持 NVIDIA、AMD Vulkan 和纯 CPU 运行 |
| **SGLang** | Hugging Face | 适合高并发场景，在网页里安装前需先装好 [uv](https://docs.astral.sh/uv/) |
| **vLLM** | Hugging Face | 生态完善的通用推理框架，在网页里安装前需先装好 [uv](https://docs.astral.sh/uv/) |
| **KTransformers** | Hugging Face | 面向 MoE 模型优化，需先装好 [uv](https://docs.astral.sh/uv/)、RTX 30 系列或更新的 NVIDIA 显卡，且处理器支持 AVX2 |
| **Strata** | 官方清单模型 | 显存放不下的大模型可借用内存和硬盘运行，不用装 uv，首次使用需在网页里准备模型，要求 x86_64 Linux 与独立显卡 |

### 硬件与系统

| 你的机器 | 支持情况 |
| --- | --- |
| Linux + NVIDIA 显卡 | 全部功能 |
| Linux + AMD 显卡 | 可装 Vulkan 版 llama.cpp 及 Strata；目前读不到 GPU 和显存数据，放不放得下要自己判断，Strata 在 AMD 上尚未实测 |
| 没有显卡 | 可跑纯 CPU 版 llama.cpp，内存够不够要自己判断 |
| WSL2 | 生产实例可正常运行和管理；目前读不到 GPU 和显存数据，放不放得下要自己判断 |

## 更多文档

| 主题 | 说明 |
| --- | --- |
| [使用指南 · 统一端口](docs/guide.zh-CN.md#统一端口) | 用一个 OpenAI 兼容地址调用所有模型、无感换模型、接过现有地址 |
| [使用指南 · 远程访问](docs/guide.zh-CN.md#远程访问) | 通过 Tailscale 或 TLS 证书从手机和其他电脑打开网页 |
| [使用指南 · 手机软件](docs/guide.zh-CN.md#手机软件) | 安装、扫码绑定、在外面用、收通知，需要 Android 14 或更新 |
| [使用指南 · 接管已有服务](docs/guide.zh-CN.md#接管已有服务) | 把本机已在运行的 llama.cpp 平滑转入本工具管理 |
| [命令与管理 API](docs/api.md) | 用本机短命令 `llmon` 或 HTTP 接口让脚本和 agent 操作，完整字段见 [接口参考](docs/api-reference.md) |
| [构建与发版](docs/development.md) | 面向开发者：从源码编译与发布新版本 |

## 升级与卸载

**升级**：直接再执行一次上面的安装命令即可。正在运行的生产实例和统一端口不会中断，配置和历史数据全部保留，新版本启动失败会自动回退。升级前建议先等框架下载和接管切换完成。

<details>
<summary>安装指定版本或卸载本工具</summary>

<br />

**安装指定版本**

把安装命令里的 `latest/download` 换成 `download/v0.2.1` 这类版本号即可。

**卸载**

```sh
local-llm-monitor uninstall
rm ~/.local/bin/local-llm-monitor
```

默认只移除本工具，正在运行的生产实例会继续运行，配置和数据也都会保留。需要更彻底清理时，可在 `uninstall` 后按需加上参数：

- `--delete-instances`：列出全部生产实例，确认后停止并删除服务。
- `--purge-data`：删除登录令牌和数据库，包含历史监控数据。

无论加不加参数，模型权重都不会被删除。

</details>

## 常见问题

- **退出登录后，模型也跟着停了**：执行 `loginctl enable-linger $USER`，之后退出登录生产实例也会继续运行。
- **提示找不到 `local-llm-monitor` 命令**：改用完整路径 `~/.local/bin/local-llm-monitor`，或将 `~/.local/bin` 加入 `PATH`。
- **登录链接打不开**：链接只能用一次且一分钟后过期，重新执行 `local-llm-monitor open` 获取新的即可。
- **忘了远程访问令牌**：在本机执行 `local-llm-monitor remote reset-token` 生成新令牌，其他设备重新登录即可。

## 许可证

本项目基于 [GPL-3.0](LICENSE) 协议开源。
