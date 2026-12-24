# 启动命令由内置参数定义生成，直接写进 unit

每个生产实例的启动参数来自推荐配置、用户微调和高级参数三层，要在四个框架（llama.cpp、SGLang、KTransformers、vLLM）的不同版本上都生成得对。决定：工具按推理框架内置参数定义，和每个已装框架版本的 `--help` 实测结果取交集，决定这个版本能用哪些参数；预览、写入 unit、D-Bus 预检与 `/proc/<MainPID>/cmdline` 核对共用同一套命令构造，生成的完整命令行逐个参数转义后，直接写进 unit 的 ExecStart，不经过本工具中转。工具升级出错、被删除或换了位置，实例照常能启动；用户用 `systemctl --user cat` 看到的就是实际运行的命令。

## Considered Options

- ExecStart 统一写成「本工具 exec --instance <id>」，由工具读出实例定义后换成框架进程。没有转义问题，实例定义只有一份；但工具成了所有实例启动路径上的一环，工具升级出错或被删，所有实例下次重启都起不来。
- 只解析 `--help` 判断能力。能知道参数在不在，但不知道参数的含义、类型和取值范围，也不知道参数改名后新旧名字是同一个东西。
- 按框架版本号维护参数表。llama.cpp 几乎每天发版，跟不上。

## Consequences

- 参数定义按框架分文件维护（`llamacpp_params.json`、`sglang_params.json`、`ktransformers_params.json`、`vllm_params.json`），写明含义、别名、类型、取值范围、是否可重复、是否允许远程修改、互斥条件和硬件要求。对每个已装的框架版本限时跑一次 `--help`，按安装路径和文件摘要缓存结果，摘要变了重新探测并展示差异；缺少某个实例必需的参数时阻止它下次启动，不影响正在运行的实例。KTransformers 要同时核对 sglang-kt 和 kt-kernel 两个包的版本。
- 程序路径与虚拟环境入口：llama.cpp 直接以二进制文件作为 `ExecStart=` 的程序路径；SGLang、KTransformers 与 vLLM 等 Python 虚拟环境框架统一以虚拟环境的 `bin/python` 作为 `ExecStart=` 的程序路径并传入入口脚本（如 `bin/sglang serve`、`bin/vllm serve <model_path>`），避免 Linux 内核展开 shebang 导致 D-Bus `ExecStart` 与 `/proc/<MainPID>/cmdline` 不一致。不支持 `serve` 子命令的旧版 SGLang 回退为 `bin/python -I -m sglang.launch_server`，KTransformers 固定用这个模块入口（2026-12-22 修订），因为它自带的 `sglang serve` 启动前会加载图像生成部分，没装那部分的可选依赖就直接退出（仅回退模块方式加 `-I`，直接运行入口脚本不加 `-I` 以免屏蔽用户设置的 `PYTHON*` 环境变量）。
- 转义规则：参数和环境变量里含换行等控制字符直接拒绝。`ExecStart=` 的每个参数加双引号，反斜杠和双引号前加反斜杠，`%` 写成 `%%`，`$` 写成 `$$`（systemd 执行 `ExecStart=` 时会做变量展开，`$$` 还原为字面 `$`）。运行库路径、显卡选择这类环境变量写进 `Environment=`，按 `systemd.exec(5)` 规范只对反斜杠、双引号和 `%` 转义，`$` 不做展开，因此**不**写成 `$$`。
- 地址、端口、鉴权、模型权重、配套权重（llama.cpp 的 `--mmproj` 与 KTransformers 的 `--kt-weight-path`）及 Python 框架运行时 `--config` 只能由专用字段生成；KTransformers 的 `--kt-weight-path` 归为受保护字段并按 `--kt-method` 校验 GGUF 文件或权重目录；高级参数先过对应框架参数定义的解析和重复检查，允许标注为可重复的参数（如 `-ot`、`--lora`、`--override-kv`）按顺序多次出现，其余参数重复则拒绝，且不能覆盖受保护字段。
- 写完 unit 先跑 `systemd-analyze --user verify`，再通过 D-Bus 读回 `ExecStart` 参数数组与「已做 `$`→`$$` 转义的预期参数数组」逐个比对，不一致就不启动；启动后再读 `/proc/<MainPID>/cmdline` 与用户原始字面参数逐个核对。
- unit 文件里写生成标记、修订号和正文摘要，同时把最后一次写入的修订号和全文摘要存进数据库；下次写入前同时核对主文件摘要、数据库最后写入记录以及该 unit 的 systemd drop-in 覆盖文件，发现被手改、整份回滚或加了 drop-in 时先提示用户并展示差异，由用户决定覆盖还是保留。
- 推荐配置确认后，参数全部写死。llama.cpp 的 `--fit` 默认是开的，再加 `--fit off`，保证每次重启的参数和当时确认的一样。
- 设 `Restart=on-failure` 与按框架区分的默认健康检查时限和重启窗口：默认健康检查时限 llama.cpp 180 秒、SGLang 和 vLLM 600 秒、KTransformers 1200 秒，单次 `/health` 探测超时 10 秒；默认重启间隔 15 秒、窗口内最多启动 3 次（含首次启动，对应 systemd `StartLimitBurst=3`），重启统计窗口按 `次数 ×（健康时限 + 停止时限 + 重启间隔 + 60 秒）` 自动计算，避免慢加载框架在限流窗口内误触发或跳过重启保护。
- 开机自启时按用户排好的顺序，只用 `After=` 把自启实例串起来，不写 `Wants=`（避免后续实例把已停用或已切回原服务的实例重新拉起）。服务使用 `Type=exec` 并配一个带 `-` 前缀的可选就绪等待 `ExecStartPost=`（先检查工具可执行文件存在才等待 `/health` 返回 200，工具被卸载或损坏时直接放行，不影响 `ExecStart=` 启动），配合大于模型加载上限的 `TimeoutStartSec=`，让排在后面的实例等前一个模型加载就绪后再启动，避免同时抢显存。
- 实例定义存在工具的数据库里，unit 文件由它生成；改参数等于改定义、重新生成 unit、重启实例。
- 2026-12-24 修订：Strata 的参数定义在 `strata_params.json`，按引擎、服务脚本、模型配置和环境变量分四层。引擎的 `--help` 不全，所以引擎参数以内置定义为准，`--help` 只用来发现新参数；启动后还要核对引擎子进程，见 [ADR 0010](./0010-strata-official-setup-and-run-config.md)。
