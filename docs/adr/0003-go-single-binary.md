# 后端用 Go，发布成单个可执行文件

工具要装到不同人的 Linux 和 WSL2 机器上，直接管理宿主机的 systemd 服务、显卡和进程。决定：后端用 Go 写，网页前端打包进同一个可执行文件，下载即可运行，不依赖 Python 或 Node 运行环境，减少不同发行版之间的兼容问题。

## Considered Options

- Python 包，用 uv tool install 或 pipx 安装。Hugging Face 下载、断点续传、镜像和 GGUF 解析都有官方库，开发更快；但要依赖用户机器上的 Python 环境，版本冲突会更多。
- Docker 镜像。启动简单，但管理宿主机的 systemd 服务、显卡和进程需要大量挂载和特权，和工具的定位冲突。

## Consequences

- Hugging Face 和 ModelScope 的文件列表、下载、断点续传和镜像要按它们的 HTTP 接口自己实现，或选用现成的 Go 库。
- GGUF 和 Hugging Face 配置文件的元数据解析放在 Go 里做，推荐配置的估算也在 Go 里实现。
- 保持不开 CGO，好在各发行版上直接运行：SQLite 用纯 Go 驱动，比如 modernc.org/sqlite；NVIDIA 显卡的数据调 nvidia-smi 查询，不链接 NVML。
- 前端用 Preact、TypeScript 和 Vite，把原型变体 D 的手写 SVG 图表改写成组件，构建产物用 `//go:embed` 打包。没选 ECharts 这类图表库：定稿的线尾标签避让、跨图十字线、聚焦淡化、对数轴和逐请求散点都在手写 SVG 里，换库要重做这些细节，外观也会偏离定稿；点数由后端按图宽降采样，SVG 画得动。
- 界面文案从第一个里程碑起就全部走中英文案表，先出中文，英文随后补齐。
- 发布走 GitHub Release 加安装脚本，推版本 tag 触发。升级必须在原来的位置替换程序，因为生产实例的服务文件里写着这个路径，换位置后就绪检查会被跳过。数据库升级后不保证旧版能用，所以脚本先备份，新版起不来时把程序和数据库一起还原。
