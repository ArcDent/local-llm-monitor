# 多框架版本管理与 Python 框架的 uv 隔离安装边界

工具需要在框架版本管理层同时支持 `llama.cpp`、`SGLang`、`KTransformers` 与 `vLLM` 四种推理框架。其中后三者属于 Python 生态包，不像 `llama.cpp` 提供独立预编译二进制压缩包，且存在 CUDA 依赖匹配、虚拟环境路径绑定与包索引源选择问题。决定：保留 `framework_versions` 原有 12 列主表并新增 1:1 附表 `framework_version_meta` 记录安装形态与组件版本；`llama.cpp` 维持 ADR 0007 的 GitHub 白名单与官方 SHA-256 校验规则；三个 Python 框架在框架目录下按版本建独立虚拟环境，网页在线安装强制依赖本机 `uv` 且不回退系统 `pip`，采用隔离环境与严格二进制参数实时安装，并由独立风险提示界定包源信任模型。

## Considered Options

- 为三个 Python 框架维护全量传递依赖的预审核 SHA-256 锁定清单，由 Go 统一下载校验后再交 `uv --offline --require-hashes` 安装。完整性保证最强，自定义镜像无法替换依赖内容；但 SGLang、KTransformers、vLLM 依赖树庞大且迭代频繁，个人单机工具缺乏独立持续签名发布基础设施，会导致上游新版本长期“看得见装不了”。
- 在 Go 后端起一次性本机回环 CONNECT 代理拦截 `uv` 出站连接。可按目标主机端口阻断非公网拨号，但 CONNECT 隧道无法审查加密 TLS 内的包名与内容，且环境变量代理不构成操作系统级强制网络隔离，额外增加端口与进程管理复杂度。
- 未检测到 `uv` 时回退本机 `python3 -m venv` 加 `pip` 安装。降低本机前置条件，但容易触发发行版 PEP 668 限制、系统环境污染及慢速源码构建。

## Consequences

- 四框架在 `internal/framework` 内以固定适配器分派版本发现、安装、探测、参数目录与文件指纹：`llama.cpp` 沿用二进制下载与 `llama-server --help`；`SGLang` 探测 `sglang serve --help`（旧版兼容 `python -I -m sglang.launch_server --help`）；`KTransformers` 将 `sglang-kt` 与 `kt-kernel` 共同记为一个框架版本并在 `components_json` 分别保存两包版本，禁止与普通 `sglang` 混装，固定用 `python -I -m sglang.launch_server --help` 探测（2026-12-22 修订，原先用 `sglang serve --help`，0.7.3 会因缺少图像生成部分的可选依赖 `remote_pdb` 退出）；`vLLM` 探测 `vllm serve --help=all`。本阶段仅 `llama.cpp` 允许创建、运行或接管生产实例，后端接口对非 `llama.cpp` 版本独立拦截。
- 网页端发起 Python 框架在线安装前必须先检测到可信绝对路径的本机 `uv` 与兼容 Python 解释器；缺 `uv` 时仅展示安装指引并禁止触发下载，不影响手工登记和 `llama.cpp` 下载。
- `uv` 执行一律由后端构造固定参数数组直调，不经过 shell，固定 `--no-config --no-python-downloads --index-strategy first-index --only-binary :all:`，清洗宿主 `PIP_*`、`UV_*` 及代理环境变量，隔离 `HOME`，并将 `UV_CACHE_DIR` 与 `TMPDIR` 显式指向框架目录下的 `.uv-cache/`，避免撑爆 Fedora 等系统的内存盘 `/tmp`。临时 `HOME` 和工作目录放在同级的 `.uv-home/`，因为 `uv` 拒绝在自己的缓存目录里运行。
- 包索引默认只用官方 PyPI（2026-12-22 修订，原先还附加 PyTorch 的 CUDA wheel 源）。那个源里也有 `torchao`、`flashinfer-python` 等包的副本，在 `first-index` 下会挡掉 PyPI 上的正确版本，KTransformers 0.7.3 因此解不出依赖；放宽成 `unsafe-best-match` 又会失去对依赖混淆的防护。PyPI 的 `torch` 自带 CUDA 运行库，代价是驱动太旧的机器可能装上用不了的版本。同时提供内置可信镜像预设与可选自定义 HTTPS 索引地址。索引 URL 强制使用 `https`，拒绝携带 `userinfo`、查询串、片段、非法端口或字面回环/私网地址；自定义索引须在界面展示常驻风险提示与显式确认，由操作者自行承担所选包源的内容信任责任，凭据与完整签名链接不得进入命令行参数、日志、数据库或事件流。
- Python 虚拟环境入口脚本会写入解释器绝对路径，不可先建暂存目录再改名，必须直接在框架目录下的最终唯一代次路径创建，通过父目录任务标记与静态扫描隔离，直到探测就绪并在同一数据库事务中提交后才对外可见；下载与安装任务改为逐条持久化并保留独立的 `cleanup_pending` 标记，不受近期任务裁剪上限影响，取消和重启恢复均在确认工作进程组退出后幂等清理。
- 本机静态扫描仅读取受限目录下的入口文件、`pyvenv.cfg` 与 `site-packages/*.dist-info/METADATA`，绝不运行陌生候选程序，按 `(framework, 虚拟环境真实根目录)` 去重；长耗时安装与 Python `--help` 探测不得持有全局路径写锁，仅在预留目标与发布提交时短暂加锁。
- 2026-12-24 修订：Strata 自带 Python，不用 `uv`，也不建虚拟环境，安装形态记为 `bundle`，见 [ADR 0010](./0010-strata-official-setup-and-run-config.md)。
