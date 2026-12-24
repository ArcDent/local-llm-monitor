# 推荐配置按张量实账估算，开启后用实测校准

推荐配置要在不同硬件和四个推理框架（llama.cpp、SGLang、KTransformers、vLLM）上算得准，算错了就是启动即 OOM，或者把正在跑的实例挤掉。现在的模型混用 MHA、GQA、MLA、滑窗和混合线性注意力，还有视觉投影、CUDA Graph 和多个实例共用一张卡，只按参数量套公式偏差很大。决定：先从模型权重的张量表按实际字节拆出各部分大小，再交给框架自己的工具或按框架源码里的算法算启动参数；开启后读实测占用，记下固定开销误差用来校准以后的估算。

## Considered Options

- 只按参数量、层数和量化位宽套公式。最快、代码最少，但碰到视觉投影、计算缓冲和各种注意力结构容易偏差两成以上，错了也没有办法发现和纠正。
- 每次推荐前先把框架短暂启动一遍，读实测占用。数值最准，但 SGLang、vLLM 和 KTransformers 加载大模型要几十秒到数分钟，试跑时还会抢走正在运行的实例的显存和锁页内存。

## Consequences

- 模型目录与张量实账（`internal/modelmeta`）：本机模型目录列表存 `settings`，使用 Go `os.Root` 按需只读扫描（拦住路径穿越与逃逸符号链接，不做远程下载），表单兼支持下拉选择和手填绝对路径。纯 Go 只读 GGUF 全部分片与 Hugging Face `config.json`/索引/`safetensors` 头并校验完整性、偏移与重复张量，缺分片拒绝，未知结构只展示已知权重字节并标低置信、绝不判「可放下」。权重按张量拆成非专家权重（含共享专家）、路由专家与配套权重（KTransformers 配套 GGUF 只计实际加载部分）；KV 缓存按 MHA、GQA、MLA、滑窗和混合线性注意力（含每请求固定状态与分页填充）分别计算，同时替换 `internal/telemetry/resource.go` 的固定层数粗估。
- 安全余量与多卡策略：推荐忽略看板监控开关，直接读取全卡实时快照；每张卡留 `max(1 GiB, 5%)` 显存余量，系统 `MemAvailable` 留 `max(4 GiB, 10%)` 余量且不算 swap，Python 框架对激活与计算图做保守预留；SGLang Paged Experts 与 KTransformers 的锁页内存换不出去，全额计入系统内存占用。优先单卡，放不下时同构多卡试张量并行并按稳定标识映射 `CUDA_VISIBLE_DEVICES`（vLLM 下 MLA 压缩缓存每卡各自保存一份不随 TP 卡数缩减），异构多卡仅推荐 llama.cpp；在 WSL2、快照超时（> 6 秒）、内存读数失效或缺显卡读数时绝不把方案标为「可放下」。放不下时基于全卡快照与实例匿名页内存去重算出最少停服实例组合并展示非托管进程占用，停不停由用户决定，工具绝不自动停服。
- 参数能力交集与降级重算：全部推荐参数与框架版本 `Capabilities` 及 `protected` 取交集，缺少可选能力时必须按降级后的实际配置重算显存与内存占用，缺少必要限制参数时禁用该方案。
- llama.cpp：在框架登记/刷新时持久化同安装目录 `llama-fit-params` 的可信 SHA-256 摘要；推荐时优先核对版本摘要与已登记配套工具摘要，在隔离临时目录、干净环境（清除宿主 `LLAMA_ARG_*`）、独立进程组限时 15 秒下调用 `llama-fit-params`，按白名单只解析 `-c`、`-ngl`、`-ts`、`-ot`；它没有 `--mmproj` 参数，视觉投影体积按 1.1 倍向上取整 MiB 并入投影卡 `--fit-target`。无登记摘要、摘要不符、工具缺失或失败时走 Go 回退估算最小 `--n-cpu-moe` 与受最紧卡限制的 `--moe-cache-mib`。结果确认后参数全部写死并固定 `--fit off`（存在 `--fit` 能力却不支持 `off` 时禁用推荐），见 ADR 0004。
- SGLang：普通池按加载前可用显存反推 `--mem-fraction-static ≈ (权重 + KV + 多模态预留) / 加载前可用显存`，再用 `--max-total-tokens` 给 KV 缓存封顶避免先启动实例占满整卡；混合状态池（如 Mamba/混合线性层）不直套普通池公式。单卡 MoE 放不下时仅在兼容量化、单卡且系统可用内存覆盖**全量路由专家锁页**的前提下开启 `--enable-paged-experts`，用 `--paged-experts-host-memory-gb` 限制锁页预算，每层常驻槽数 `--paged-experts-num-resident` 不低于 `top_k`。
- vLLM：上游启动校验按整卡物理总显存计算 `--gpu-memory-utilization`，推荐按含峰值总需求除以整卡总显存且不超过各卡安全空闲比例 `(free - margin) / total`，配合 `--max-model-len`、`--max-num-seqs`、`--kv-cache-dtype` 与同构多卡 `--tensor-parallel-size`；`--cpu-offload-gb` 仅作低速兜底提示，不作为常规三档推荐。
- KTransformers：仅对 MoE 模型、算力 8.0 及以上 NVIDIA 显卡且具备 AVX2 起步指令集的本机开放，不满足条件时置灰并说明原因。按 `sglang-kt` 与 `kt-kernel` 双包版本、CPU 指令集（AMX / AVX512 / AVX2）与权重格式联合选定 `--kt-method`（AVX2 在新版本已支持 `BF16`、`FP8`、`GPTQ_INT4` 与 `LLAMAFILE`，不再强制仅限 LLAMAFILE；GGUF 配套权重走 `LLAMAFILE` 目录路径而非虚构的 `GGUF` 方法，原生权重方法在未另填配套路径时复用主权重目录作为 `--kt-weight-path` 且不重复计费）；`--kt-num-gpu-experts` 按剩余显存除以所有 MoE 层各放 1 个专家的总字节向下取整；`--kt-cpuinfer` 默认取性能核数 `PCores`（全大核取物理核数减 1，后续按 home-linux 实测复核），`--kt-threadpool-count` 取 `NUMANodes`。
- 三档策略与提交复检：速度优先目标 `8192×1` 默认 16 位 KV 尽量全放显卡；长上下文单并发在模型上限内二分搜索，先卸载专家再试兼容 Q8/FP8 KV（SGLang/KT 使用版本支持的 `fp8_e4m3`/`fp8_e5m2`，vLLM 使用 `fp8`）；多并发固定 `4096` 依次尝试 `2/4/8/16`。表单手改参数防抖实时重算共用同一估算函数；推荐结果附带快照时间戳与逐卡空闲基准，提交开启生产前在短锁内先校验快照新鲜度、再逐卡复检最新空闲显存（扣除尚未被新快照吸收的在途并发启动预留），任一卡变化超过 `max(256 MiB, 5%)` 或快照过期时警告并重算。
- 实测校准与 OOM 诊断：实例健康就绪后连续 5 次空闲稳定采样取中位数，按硬件、框架摘要、模型与配套指纹、量化和资源参数记录固定开销差值（不乘整套权重）；满 3 次独立启动后按误差中位数在 `±15%` 限幅内修正后续估算。启动失败按本次 `InvocationID` 查脱敏日志并结合 cgroup `memory.events` 的 `oom_kill` 增量区分显存 OOM、系统内存 OOM 与锁页失败，返回结构化参数差异供前端一键回填。
- 2026-12-24 修订：Strata 直接用控制包自己的估算，不按张量算，也不做实测校准。官方结论对应默认上下文和单并发，放不进显存的部分会算进内存，再不够就从硬盘读。上下文或并发更高时，先从显存预算里扣掉多出来的 KV 缓存，再让官方重新分配。
