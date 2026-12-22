# local-llm-monitor

装在推理机器上的网页工具：选推理框架和模型权重，一键开启生产，实时查看每个生产实例的吞吐、延迟和显存。

- 支持 llama.cpp、SGLang、KTransformers、vLLM。
- 每个生产实例是一个独立的 systemd 用户服务，重启或升级本工具不会停掉它们。
- 只有一个可执行文件，网页也打包在里面，机器上不用装 Node 或 Python。

## 环境要求

- 带 systemd 的 Linux，或开启了 systemd 的 WSL2，x86_64 或 arm64。
- 显卡支持 NVIDIA 和 AMD，没有显卡时可以跑 llama.cpp 纯 CPU 版。
- 用平时运行推理服务的普通用户安装，不要加 `sudo`。

## 安装和升级

安装和升级是同一条命令：

```sh
curl -fsSL https://github.com/ArcDent/local-llm-monitor/releases/latest/download/install.sh | sh
```

装好后运行下面的命令，用它给出的地址在浏览器里登录：

```sh
local-llm-monitor open
```

程序默认放在 `~/.local/bin`。以前装在别处的，会在原来的位置更新。

升级时会发生什么：

- 只重启本工具，生产实例继续运行，配置、密钥和数据都保留。
- 正在下载的框架会中断，要重新下载。进行到一半的接管切换会在重启后继续处理，最好等它完成再升级。
- 新版本 60 秒内没有正常运行，会自动换回旧程序和升级前的数据库。
- 已经是最新版本时直接结束，不会重启。

安装指定版本，把地址里的 `latest/download` 换成 `download/版本号`：

```sh
curl -fsSL https://github.com/ArcDent/local-llm-monitor/releases/download/v0.1.0/install.sh | sh
```

## 查看版本

```sh
local-llm-monitor --version
```

这是磁盘上的程序版本。`local-llm-monitor status` 显示正在运行的版本。

## 卸载

```sh
local-llm-monitor uninstall
```

默认保留生产实例、配置和数据。加 `--delete-instances` 会列出全部生产实例，确认后停止并删除；加 `--purge-data` 会清掉登录令牌和数据库。模型权重都会保留。最后删掉程序文件 `~/.local/bin/local-llm-monitor`。

## 从源码构建

需要 Go 1.26 以上和 Node 22 以上：

```sh
npm --prefix web ci
make build
```

## 发版

1. 把要发布的改动合并到 `main` 并推送。
2. 打 tag 并推送，版本号写成 `v1.2.3` 这种格式：

   ```sh
   git tag v1.2.3
   git push origin v1.2.3
   ```

3. GitHub Actions 会跑测试、构建，全部通过后建 Release。失败时不会发布，修好后换一个新版本号重新打 tag。

## 许可证

[GPL-3.0](LICENSE)
