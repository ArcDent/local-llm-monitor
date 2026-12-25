# 使用指南

[English](guide.md) · **简体中文**

这份文档介绍日常高频进阶用法：统一端口调用、从其他设备远程访问、接管本机已有的 llama.cpp 服务，以及升级和卸载细节。

需要用命令行或程序自动化管理本工具，请看 [用命令和 API 操作](api.md)。

## 统一端口

统一端口是一个固定地址，提供 OpenAI 兼容接口。请求里的 `model` 填了哪个模型标识，工具就自动把请求转给对应的生产实例。

### 开启方式

1. 打开网页里的 **本机与设置**，进入 **统一端口**。
2. 勾上要开放的生产实例，给每个填一个模型标识，点击开启。
3. 默认只允许本机访问。想让手机和其他电脑也能调用，勾选 **让其他设备也能用**，会改为监听本机的 Tailscale 地址。

统一端口的密钥保存在 `~/.config/local-llm-monitor/secrets/forward.key`，首次开启时自动生成，网页里不会显示内容。

### 接入应用与测试调用

在支持 OpenAI 接口的聊天软件或应用里，把接口地址填成统一端口地址加上 `/v1`，API 密钥填上面密钥文件里的内容，模型栏填对应的模型标识即可。

假设统一端口监听在 `127.0.0.1:8000`，有一个模型标识叫 `chat`，可以用下面的命令测试调用：

```sh
KEY=$(cat ~/.config/local-llm-monitor/secrets/forward.key)

# 查看当前有哪些模型标识可用
curl http://127.0.0.1:8000/v1/models -H "Authorization: Bearer $KEY"

# 用 chat 对话
curl http://127.0.0.1:8000/v1/chat/completions \
  -H "Authorization: Bearer $KEY" \
  -H "Content-Type: application/json" \
  -d '{"model": "chat", "messages": [{"role": "user", "content": "你好"}]}'
```

### 常用技巧

- **换模型不改应用配置**：在统一端口的清单里把 `chat` 换给另一个生产实例，下一条请求立即由新实例处理，应用那边不用改任何设置。
- **接过现有地址**：如果已经有应用在直连某个生产实例，打开该生产实例详情页的 **更多操作**，选择 **让统一端口接过这个地址**。应用里的地址、密钥和模型标识都不用改，中间只需重启一次这个实例。
- **继续使用直连地址**：每个生产实例在详情页里仍有自己的直连地址，不经过统一端口也照常可以直接调用。

重启或升级本工具时，统一端口不会中断。

## 远程访问

网页默认只能在本机打开。需要从手机或其他电脑打开时，必须经过 Tailscale 或 TLS 加密。

### 使用 Tailscale

在本机执行下面的命令，把地址换成这台机器的 Tailscale 地址：

```sh
local-llm-monitor remote enable --listen 100.x.x.x:8765
```

第一次开启会显示远程访问令牌，且只显示这一次，请保存好。之后在其他设备的浏览器里打开 `http://100.x.x.x:8765`，输入令牌登录即可。

### 使用 TLS 证书

不用 Tailscale 时，必须同时指定证书和私钥，再用 `https://` 打开：

```sh
local-llm-monitor remote enable --listen 0.0.0.0:8765 --tls-cert <证书路径> --tls-key <私钥路径>
```

### 重置令牌

忘了远程访问令牌时，在本机执行下面的命令拿新令牌，其他设备需要重新登录：

```sh
local-llm-monitor remote reset-token
```

## 接管已有服务

如果本机之前已经用 systemd 用户服务跑着 llama.cpp，可以在网页的 **接管** 页里将它转入本工具管理：

- 扫描后会识别出正在运行的 llama.cpp 服务，并预览切换前后的配置差异。
- 切换后原有的直连地址和 API key 保持不变。
- 切换过程会有短暂中断，工具会先停掉旧服务，再启动新的生产实例并做健康与冒烟检查。
- 新生产实例如果没能正常启动，会自动切回原来的服务并确认恢复可用，旧服务的配置文件始终保留不删。

## 升级与卸载

### 升级

再执行一次安装命令就是升级：

```sh
curl -fsSL https://github.com/ArcDent/local-llm-monitor/releases/latest/download/install.sh | sh
```

- 正在运行的生产实例和统一端口不会停，配置和历史数据全部保留。
- 新版本启动不起来时，会自动换回旧版本。
- 升级前建议等框架下载和接管切换完成，正在进行的下载会中断。
- 需要安装指定版本时，把命令里的 `latest/download` 换成 `download/v0.2.1` 这类版本号。

### 卸载

```sh
local-llm-monitor uninstall
rm ~/.local/bin/local-llm-monitor
```

默认只移除本工具，正在运行的生产实例继续运行，配置和数据也都会保留。需要一并清理时，可以在 `uninstall` 后面加上参数：

- `--delete-instances`：列出全部生产实例，确认后停止并删除对应的服务。
- `--purge-data`：删除登录令牌和数据库，包括历史监控数据。

无论是否加参数，模型权重都不会被删除。
