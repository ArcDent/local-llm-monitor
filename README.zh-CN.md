<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/banner-dark.svg">
  <img alt="local-llm-monitor" src="docs/images/banner-light.svg" width="100%">
</picture>

<h3>在自己的 Linux 上，在本地跑大模型</h3>

<p>在网页里装推理框架，启动前先算清显存。全部模型用一个地址调用，速度和显卡实时显示。</p>

<p>
  <a href="https://github.com/ArcDent/local-llm-monitor/releases/latest"><img alt="Release" src="https://img.shields.io/github/v/release/ArcDent/local-llm-monitor?label=release&style=flat-square&labelColor=1B1632&color=5B67F0"></a>
  <img alt="Linux x86_64 | arm64" src="https://img.shields.io/badge/Linux-x86__64%20%7C%20arm64-5B67F0?style=flat-square&labelColor=1B1632&color=5B67F0">
  <a href="https://github.com/ArcDent/local-llm-monitor/releases/latest"><img alt="Android 14+" src="https://img.shields.io/badge/Android-14%2B-5B67F0?style=flat-square&labelColor=1B1632&color=5B67F0"></a>
  <a href="LICENSE"><img alt="License GPL-3.0" src="https://img.shields.io/github/license/ArcDent/local-llm-monitor?label=license&style=flat-square&labelColor=1B1632&color=5B67F0"></a>
</p>

<p><a href="README.md">English</a> · <strong>简体中文</strong></p>

<p>
  <a href="#功能">功能</a> ·
  <a href="#快速开始">快速开始</a> ·
  <a href="#支持范围">支持范围</a> ·
  <a href="#更多文档">更多文档</a> ·
  <a href="#常见问题">常见问题</a>
</p>

</div>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/hero-dark.webp">
  <img alt="看板页面：展示总生成吞吐、三个模型的流线图、显存和内存占用条，以及每个模型的首 token 延迟，右下角叠着手机软件的看板界面。" src="docs/images/hero-light.webp" width="100%">
</picture>

## 功能

<table>
  <tr>
    <td width="50%" valign="top">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="docs/images/fit-dark.webp">
        <img alt="推荐配置页面：并排展示速度优先、长上下文、多并发三套配置，各自标明预计显存、内存占用，以及放得下、要再核对、放不下三种状态。" src="docs/images/fit-light.webp" width="100%">
      </picture>
      <h3>启动前先算清显存</h3>
      <p>选好模型就能看到三档配置各要多少显存，放不下时会指出停掉谁能腾出来。</p>
    </td>
    <td width="50%" valign="top">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="docs/images/failure-dark.webp">
        <img alt="启动失败页面：提示显存不足还差 6.2 GiB，建议把 --ctx-size 从 131072 改成 32768，提供回退和应用建议参数两个按钮，并写明停掉哪个模型能腾出显存。" src="docs/images/failure-light.webp" width="100%">
      </picture>
      <h3>启动失败，告诉你怎么改</h3>
      <p>会写明失败原因，建议的参数能一键填入，也能退回上次能启动的配置。</p>
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="docs/images/frameworks-dark.webp">
        <img alt="开启生产页：选好模型权重后，llama.cpp、SGLang、KTransformers、vLLM、Strata 五种推理框架并排可选，各自写明需要哪种权重。" src="docs/images/frameworks-light.webp" width="100%">
      </picture>
      <h3>五种框架多版本并存</h3>
      <p>llama.cpp、SGLang、KTransformers、vLLM 和 Strata 都在网页上安装，多个版本互不影响。</p>
    </td>
    <td width="50%" valign="top">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="docs/images/phone-dark.webp">
        <img alt="手机软件的两页，看板展示吞吐流线和生产实例，显卡页展示温度、功耗和显存分布。" src="docs/images/phone-light.webp" width="100%">
      </picture>
      <h3>手机上也能管</h3>
      <p>安卓软件 arcLLMon 扫码绑定，启停、开启生产、改配置都能做，出问题会发通知。</p>
    </td>
  </tr>
</table>

<h3 align="center">从权重到应用</h3>

<p align="center">一份权重算出三档配置，挑放得下的启动，再和其他模型一起汇进统一端口，供各个应用调用。</p>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/flow-zh-dark.svg">
  <img alt="流程图从左到右展示运行全过程：一份模型权重引出一根线，分成三档推荐配置，速度优先 19.0 GiB 放得下，长上下文 24.5 GiB 要再核对，多并发 31.0 GiB 放不下并在半路断开，线条根数表示并发数。选中的一档启动为生产实例，与另外两个运行中的模型各自形成一束起伏的流线，束越宽表示吞吐越高。三束汇进统一端口这一个地址，再分给聊天软件、代码编辑器和 agent。" src="docs/images/flow-zh-light.svg" width="100%">
</picture>

<table>
  <tr>
    <td width="33%" valign="top">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="docs/images/strip-dashboard-dark.svg">
        <img alt="" src="docs/images/strip-dashboard-light.svg" width="100%">
      </picture>
      <h3>一页看清速度与硬件</h3>
      <p>速度、延迟、排队、显存和温度每 2 秒刷新一次，可回看 30 天。</p>
    </td>
    <td width="33%" valign="top">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="docs/images/strip-steady-dark.svg">
        <img alt="" src="docs/images/strip-steady-light.svg" width="100%">
      </picture>
      <h3>工具升级，模型不停</h3>
      <p>重启、升级或卸载本工具，都不会停掉正在运行的模型。</p>
    </td>
    <td width="33%" valign="top">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="docs/images/strip-automation-dark.svg">
        <img alt="" src="docs/images/strip-automation-light.svg" width="100%">
      </picture>
      <h3>交给脚本和 agent</h3>
      <p>本机用 <code>llmon</code> 命令，其他设备用分权限的管理 API。</p>
    </td>
  </tr>
</table>

<p align="center"><sub>截图和流程图里的模型与数字都是演示数据。</sub></p>

## 快速开始

### 1. 安装

用平时运行模型的普通用户执行，不要加 `sudo`：

```sh
curl -fsSL https://github.com/ArcDent/local-llm-monitor/releases/latest/download/install.sh | sh
```

### 2. 打开网页

在本机执行，一分钟内打开输出的一次性登录链接：

```sh
local-llm-monitor open
```

### 3. 开启第一个生产实例

一直在后台运行、对外提供接口的模型叫生产实例。进网页做三步就能启动：

1. 在 **框架版本** 页安装推理框架，或扫描登记本机已有版本。
2. 在 **本机与设置** 页添加存放模型权重的模型目录。
3. 在 **开启生产** 页选好模型权重、推理框架和推荐配置，填名称后点 **开启生产**。

想用一个固定地址调用全部模型，就到 **本机与设置** 的 **统一端口** 里开启。

> [!TIP]
> 模型权重要提前下载到模型目录，本工具不负责下载。只有 Strata 官方清单里的模型可以在网页上直接准备。

## 支持范围

需要带 systemd 的 Linux，或已开启 systemd 的 WSL2，处理器支持 x86_64 和 arm64。

### 推理框架

| 推理框架 | 模型权重格式 | 说明与前置条件 |
| --- | --- | --- |
| **llama.cpp** | GGUF | 最通用，支持 NVIDIA、AMD Vulkan 和纯 CPU |
| **SGLang** | Hugging Face | 适合高并发，在网页安装要先装 [uv](https://docs.astral.sh/uv/) |
| **vLLM** | Hugging Face | 生态成熟，在网页安装要先装 [uv](https://docs.astral.sh/uv/) |
| **KTransformers** | Hugging Face | 面向 MoE 模型，需要 [uv](https://docs.astral.sh/uv/)、RTX 30 系列或更新的 NVIDIA 显卡和支持 AVX2 的处理器 |
| **Strata** | 官方清单模型 | 显存不够时可借用内存和硬盘，不用装 uv。首次使用要在网页准备模型，只支持 x86_64 Linux 和独立显卡 |

### 硬件与系统

| 运行环境 | 支持情况 |
| --- | --- |
| Linux + NVIDIA 显卡 | 支持全部功能 |
| Linux + AMD 显卡 | 可装 Vulkan 版 llama.cpp 和 Strata，读不到 GPU 和显存数据，放不放得下要自己判断。Strata 还没在 AMD 实测 |
| 没有显卡 | 可跑纯 CPU 版 llama.cpp，内存够不够要自己判断 |
| WSL2 | 生产实例可正常运行和管理，读不到 GPU 和显存数据，放不放得下要自己判断 |

## 更多文档

| 主题 | 说明 |
| --- | --- |
| [使用指南 · 统一端口](docs/guide.zh-CN.md#统一端口) | 用固定地址调用模型，换模型不用改应用 |
| [使用指南 · 远程访问](docs/guide.zh-CN.md#远程访问) | 通过 Tailscale 或 TLS 远程打开网页 |
| [使用指南 · 手机软件](docs/guide.zh-CN.md#手机软件) | 扫码绑定和收通知，需要 Android 14 或更新 |
| [使用指南 · 接管已有服务](docs/guide.zh-CN.md#接管已有服务) | 把本机已在运行的 llama.cpp 服务转给工具管理 |
| [命令与管理 API](docs/api.md) | 用 `llmon` 命令和管理 API 操作工具，详见 [接口参考](docs/api-reference.md) |
| [构建与发版](docs/development.md) | 从源码编译和发布新版本 |

## 升级

重新执行上面的安装命令就能升级，升级前先等框架下载和接管切换完成。

- 运行中的生产实例和统一端口不会中断，配置和历史数据全部保留。
- 新版启动失败会自动回退。
- 要装指定版本，把安装命令里的 `latest/download` 换成 `download/v0.2.1` 这类版本号就行。

## 卸载

```sh
local-llm-monitor uninstall
rm ~/.local/bin/local-llm-monitor
```

默认只移除本工具，配置和数据都会保留，模型权重在任何情况下都不会被删除。运行中的生产实例继续运行，统一端口会停止，之后用各实例的直连地址访问。

要清理得更彻底，在 `uninstall` 后加上参数：

| 参数 | 作用 |
| --- | --- |
| `--delete-instances` | 列出全部生产实例，确认后停止并删除服务 |
| `--purge-data` | 删除登录令牌和数据库，包含历史监控数据 |

## 常见问题

<details>
<summary>退出登录后模型跟着停了</summary>

在本机执行 `loginctl enable-linger $USER`，之后退出登录，生产实例也会继续运行。

</details>

<details>
<summary>提示找不到 <code>local-llm-monitor</code> 命令</summary>

改用完整路径 `~/.local/bin/local-llm-monitor`，或把 `~/.local/bin` 加入 `PATH`。

</details>

<details>
<summary>登录链接打不开</summary>

登录链接只能用一次，一分钟后就会过期。重新执行 `local-llm-monitor open` 就能拿到新链接。

</details>

<details>
<summary>忘了远程访问令牌</summary>

在本机执行 `local-llm-monitor remote reset-token` 生成新令牌，其他设备重新登录就行。

</details>

## 致谢

感谢 [llama.cpp](https://github.com/ggml-org/llama.cpp)（MIT）、[SGLang](https://github.com/sgl-project/sglang)（Apache-2.0）、[KTransformers](https://github.com/kvcache-ai/ktransformers)（Apache-2.0）、[vLLM](https://github.com/vllm-project/vllm)（Apache-2.0）和 [Strata](https://github.com/Niko1221/Strata)（MIT）。没有这五个推理框架，就没有这个工具。其中的 Python 框架用 [uv](https://github.com/astral-sh/uv)（Apache-2.0 或 MIT）安装。这些都不随本工具打包。

工具自带的主要开源组件：

| 用在哪里 | 开源组件 | 许可证 |
| --- | --- | --- |
| 网页 | [Preact](https://github.com/preactjs/preact) | MIT |
| 网页和手机软件的字体 | [Hanken Grotesk](https://github.com/marcologous/hanken-grotesk) | OFL-1.1 |
| 服务端数据库 | [modernc.org/sqlite](https://gitlab.com/cznic/sqlite) | BSD-3-Clause |
| 手机软件 | [Jetpack Compose](https://developer.android.com/compose)、[OkHttp](https://github.com/lysine-dev/okhttp)、[ZXing](https://github.com/zxing/zxing) | Apache-2.0 |

第三方组件的许可证全文都在 `THIRD_PARTY_LICENSES.txt` 里，随每个[新版本](https://github.com/ArcDent/local-llm-monitor/releases/latest)一起发布。

## 许可证

本项目基于 [GPL-3.0](LICENSE) 协议开源。
