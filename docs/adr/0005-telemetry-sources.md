# 吞吐、延迟和资源的采集口径

看板要在三个框架之间可比，但各框架给出的数据不一样：llama.cpp 的计数要等请求结束才累加，SGLang 只给直方图，WSL2 上连每个进程的显存都拿不到。决定：工具自己每 2 秒采一次，按下面的口径把各框架的数据换算成同一套指标；某项拿不到时显示不可用或标成估算，不拿别的数凑。秒级数据留 1 天，每分钟合并一次留 30 天，不依赖 Prometheus。

## Considered Options

- 每秒采一次。原型 15 分钟视图按 2 秒一个点设计，每次采样都要调一次 nvidia-smi，每秒一次开销偏大，看板也看不出差别。
- 生成速度按几个并发请求生成区间的并集算。算出来的是忙时的总吞吐，不是模型本身的快慢；SGLang 也不给逐请求的生成区间。
- 所有实例都经过工具的转发层，统一测首 token 延迟。口径最一致，但每个请求多一跳，工具出问题会影响所有调用，第一版不做。

## Consequences

- llama.cpp：
  - 吞吐用 `/metrics` 里 `llamacpp:` 前缀计数器的增量除以真实时间。b12977 的生成计数要到请求结束、槽释放时才累加，所以有请求在处理时，要再读 `/slots`，加上活动槽 `next_token` 里的 `n_decoded`，才能画出实时吞吐。先读 `/metrics` 再读 `/slots`，按 systemd 的 `InvocationID` 判断实例是否重启；若未重启且 `/metrics` 计数未减但「累计计数加活动槽生成量」低于上一周期有效总量，先补读一次 `/metrics` 并做单调钳位，防止请求恰好在两次接口读取之间结束导致短暂跌落、误判重启或下一周期尖峰。
  - `/slots` 读取分两种情况，兼顾空闲提示缓存准确性和不唤醒休眠实例：未配置 `--sleep-idle-seconds` 的实例每周期可正常读取 `/slots`，及时反映空闲时的 KV 缓存占用、短请求结束后的缓存变化以及实例重启后的归零；配置了 `--sleep-idle-seconds` 的实例不在纯空闲期轮询 `/slots`，只在 `requests_processing` 大于 0、或本周期 `tokens_predicted_total` / `prompt_tokens_total` 相对上周期有增长（捕捉周期内结束的短请求和刚结束的长请求）、或检测到刚启动时读取一次 `/slots` 并刷新快照，纯空闲期沿用最新快照，不打断空闲休眠计时。
  - KV 缓存占用用各槽的 `n_prompt_tokens` 加 `n_decoded`，除以各槽的 `n_ctx`。这一版的 `/slots` 没有 `n_past` 字段。
  - 逐请求的提示处理耗时和 token 间隔来自日志里的 print_timing 行，token 间隔取 eval time 除以生成 token 数。日志跟随持久化 `__CURSOR` 并在重启后用 `--after-cursor` 续读，按 `(_SYSTEMD_USER_UNIT, _SYSTEMD_INVOCATION_ID, task_id)` 配对请求，避免重读、漏读或跨重启错配。日志格式按版本留样本做回归测试，解析失败时这一项显示不可用。
  - 首 token 延迟要在 M1 实测：默认日志里能拿到请求到达时间就算完整的延迟，拿不到就用提示处理耗时并标成不含排队。
- SGLang 和 KTransformers 启动时加 `--enable-metrics`，读 `sglang:` 前缀的指标：`realtime_tokens_total` 按 `mode` 标签分出 decode 和 prefill_compute，没有它时用 `generation_tokens_total` 和 `prompt_tokens_total`；负载读 `num_running_reqs`、`num_queue_reqs`、`token_usage`；延迟读 `time_to_first_token_seconds` 和 `inter_token_latency_seconds` 两个直方图。
- 计数器变小视为实例重启，重新建基准，不画负值。
- 生成速度：llama.cpp 用 `tokens_predicted_total` 的增量除以 `tokens_predicted_seconds_total` 的增量；SGLang 和 KTransformers 用 token 间隔直方图的平均值取倒数。
- 延迟图：有逐请求记录的画散点，只有直方图的画 P50 和 P95 线，两种都没有就显示不可用。
- 资源：
  - 实例的显存、内存和 CPU 按 systemd 服务的控制组汇总，见 ADR 0001。
  - GPU 利用率、功耗和温度没法分到实例，只按卡显示。
  - NVIDIA 调 nvidia-smi 查询，计算进程和图形进程都要查，显存悬停明细里的桌面程序才不会漏。
  - AMD 读 `/proc/<pid>/fdinfo` 里的 `drm-resident-vram`，按 `drm-client-id` 去重；`drm-memory-vram` 是废弃的旧名字。
  - WSL2 上 NVIDIA 驱动不支持按进程查询，也不给 GPU 利用率：实例显存改用估算并标 ≈，GPU 利用率显示不可用，整卡总量仍用实测值。
  - 显存和内存的悬停明细里，各部分拆分是估算值，另加一项「其他开销」，让各项之和等于实测总量。
- SQLite 分秒表和分钟表，按对象和时间建联合主键，单个写入队列批量提交。分钟表存累计 token、有效秒数和直方图的桶计数，瞬时值存平均和峰值，查询时再算百分位。分钟数据写成功后才删超过 1 天的秒级数据。
- 实时数据用 SSE 推给前端，历史数据走普通 HTTP 查询；断线重连时按时间补查。
