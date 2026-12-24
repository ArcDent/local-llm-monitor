# local-llm-monitor

在自己的机器上跑大模型，用网页就能开启、监控和管理。

选好模型，它会先算出显存够不够，给出可以直接用的启动参数，点一下就能跑起来。

每个模型跑得多快、有没有排队、占了多少显存，都在同一个看板上。

支持 llama.cpp、SGLang、KTransformers、vLLM 和 Strata 五种推理框架。

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/dashboard-dark.webp">
  <img alt="看板：总生成吞吐、每个模型的速度和延迟、显存和内存占用" src="docs/images/dashboard-light.webp">
</picture>

<sub>本页截图用的是演示数据。</sub>

## 它能帮你做什么

### 开启之前，先知道放不放得下

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/launch-dark.webp">
  <img alt="开启生产页：选模型和推理框架，三套推荐配置各自标明放得下还是放不下" src="docs/images/launch-light.webp">
</picture>

- 选好模型后，自动给出速度优先、长上下文、多并发三套配置，写明各要多少显存和内存。
- 显存不够时，告诉你停掉哪个正在运行的模型可以腾出多少。
- 参数可以自己改，预计占用会跟着重新计算。
- 同一个模型多启动几次后，会按你这台机器的实际占用修正估算。

### 随时看清每个模型的状态

- 生成速度、首 token 延迟、排队请求、显存、内存、GPU 利用率、功耗和温度，每 2 秒更新一次，可以回看最近 30 天。
- 觉得回答慢时，点「等得久」「生成慢」或「显存紧」，直接看相关的图表。
- 启动失败、反复崩溃、排队或延迟变慢时，看板上会有提示。显存不足导致的启动失败，还会给出建议改哪些参数。

### 让模型稳定地一直运行

- 可以设成开机自启，多个模型按你排的顺序依次启动。
- 模型意外退出后会自动重启。
- 每次改配置都有记录，改坏了可以退回上次能正常启动的配置。
- 重启、升级或卸载本工具，都不会停掉正在运行的模型。

### 在网页里安装推理框架

- 选好版本就能下载安装，同一种框架可以同时装几个版本，互不影响。
- 机器上已经装过的，扫描出来登记一下就能用。

### 接管已经在跑的 llama.cpp

- 之前自己用 systemd 用户服务跑着的 llama.cpp，可以转到这里管理
- 访问地址和 API key 不变
- 切换时会短暂中断
- 新的没有正常启动，就自动换回原来的服务

### 在手机或其他电脑上查看和操作

- 通过 Tailscale 或 TLS 证书加密后，可以从其他设备打开网页

## 开始使用

**1. 安装。** 用平时运行模型的普通用户执行，不要加 `sudo`：

```sh
curl -fsSL https://github.com/ArcDent/local-llm-monitor/releases/latest/download/install.sh | sh
```

**2. 打开网页。** 执行下面的命令，它会给出一个登录链接，一分钟内在这台机器的浏览器里打开：

```sh
local-llm-monitor open
```

**3. 准备推理框架。** 在「框架版本」页安装一个，或者登记已经装好的。

**4. 添加模型目录。** 在「本机与设置」页填上存放模型的文件夹。模型要自己提前下载好，本工具不负责下载。

**5. 开启生产。** 在「开启生产」页选模型和一套推荐配置，填个名称，点「开启生产」。

启动成功后，把它的访问地址填到支持 OpenAI 接口的应用里，就可以用了。网页里把这样一个运行着的模型叫「生产实例」。

## 对机器的要求

要有带 systemd 的 Linux，或开启了 systemd 的 WSL2，处理器是 x86_64 或 arm64。

显卡不同，能用的功能也不同：

| 你的机器             | 能用什么                                                                    |
| -------------------- | --------------------------------------------------------------------------- |
| Linux 加 NVIDIA 显卡 | 全部功能                                                                    |
| Linux 加 AMD 显卡    | 可以装 Vulkan 版 llama.cpp。目前读不到显存和 GPU 数据，放不放得下要自己判断 |
| 没有显卡             | 可以跑 llama.cpp 的纯 CPU 版，内存够不够要自己判断                          |
| WSL2                 | 模型可以正常运行和管理，但看不到显存占用和 GPU 数据，放不放得下要自己判断   |

不同推理框架还有各自的要求：

- **llama.cpp**：用 GGUF 格式的模型。
- **SGLang、vLLM**：用 Hugging Face 格式的模型，在网页里安装前要先装好 [uv](https://docs.astral.sh/uv/)。
- **KTransformers**：同样用 Hugging Face 格式并需要 uv。推荐配置只支持 MoE 模型，需要 RTX 30 系列或更新的 NVIDIA 显卡，处理器要支持 AVX2。
- **Strata**：能让显存放不下的大模型借用内存和硬盘跑起来，不用装 uv。只能跑它官方清单里的 MoE 模型，要先在「开启生产」页里准备一次，可以联网下载，也可以用本机已有的权重。需要 x86_64 的 Linux 和独立显卡，AMD 显卡能安装，但还没有实测过。

## 从其他设备打开

默认只能在本机打开。用 Tailscale 的话，在本机执行下面的命令，把地址换成这台机器的 Tailscale 地址：

```sh
local-llm-monitor remote enable --listen 100.x.x.x:8765
```

第一次开启会显示远程访问令牌，只显示这一次，请保存好。然后在其他设备上打开 `http://100.x.x.x:8765`，用令牌登录。

不用 Tailscale 时，必须加上 `--tls-cert <证书路径> --tls-key <私钥路径>`，再用 `https://` 打开。

## 升级

再执行一次安装命令就是升级。正在运行的模型不会停，配置和数据都保留。新版本启动不起来时，会自动换回旧版本。

升级前最好等框架下载和接管切换完成，正在进行的下载会中断。

需要指定版本时，把安装地址里的 `latest/download` 换成 `download/v0.1.1` 这样的版本号。

## 卸载

```sh
local-llm-monitor uninstall
rm ~/.local/bin/local-llm-monitor
```

默认只移除本工具，正在运行的模型继续运行，配置和数据也保留。想清理得更干净，可以在 `uninstall` 后面加上：

- `--delete-instances`：列出全部生产实例，确认后停止并删除。
- `--purge-data`：删除登录令牌和数据库，包括历史监控数据。

无论加不加，模型权重都不会被删。

## 常见问题

**退出登录后，模型也跟着停了。** 执行 `loginctl enable-linger $USER`，之后退出登录也会继续运行。

**提示找不到 `local-llm-monitor` 命令。** 换成完整路径 `~/.local/bin/local-llm-monitor`。

**登录链接打不开。** 链接只能用一次，一分钟后过期。重新执行 `local-llm-monitor open` 拿一个新的。

**忘了远程访问令牌。** 在本机执行 `local-llm-monitor remote reset-token` 拿新令牌，其他设备要重新登录。

## 许可证

[GPL-3.0](LICENSE)
