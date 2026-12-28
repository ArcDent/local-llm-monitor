# 管理 API 接口参考

第一次用请先看[用命令和 API 操作](api.md)，那里讲怎么开启、怎么建密钥、怎么发第一条请求。这里列出全部接口，需要时来查。

下面的例子都用这两个变量：

```sh
API=http://127.0.0.1:8766/api/v1
KEY=llmon_换成你的密钥
```

## 通用规则

- 每个请求都要带 `Authorization: Bearer <密钥>`。请求体和返回都是 JSON。
- 时间是 Unix 毫秒，大小是字节，比例是 0 到 1。读不到的数是 `null`，不会写成 0。列表没有内容时是 `[]`。
- 路径里的 `{id}` 写生产实例的编号或服务名都行，比如 `/instances/chatbot`。请求体里叫 `instance` 的字段也一样。
- 请求体里写了不认识的字段会返回 400，免得写错字段名却以为改成功了。
- 同一个端口 `http` 和 `https` 都能用，接口完全一样，只有 [`POST /verify`](#post-verify) 必须走 `https`。证书是工具自己生成的，怎么确认对面是谁见[加密连接](api.md#加密连接)。

### 权限

| 密钥权限 | 能用哪些接口 |
| -------- | ------------ |
| `read` 只读 | 标着「只读」的 |
| `operate` 看和启停 | 再加上标着「看和启停」的 |
| `full` 完全 | 全部 |

### 错误

出错时返回 `error`、`code`，有时还有 `details`。`error` 是给人看的，以后可能改措辞，程序请按 `code` 判断。

| 状态码 | `code` | 意思 |
| ------ | ------ | ---- |
| 400 | `bad_request` | 参数或请求体写错了 |
| 401 | `invalid_key` | 没带密钥、密钥不对，或者已经吊销 |
| 403 | `forbidden` | 权限不够，`details.need` 写着需要哪一档 |
| 403 | `domain_not_allowed` | 这把密钥不能从这个域名用 |
| 403 | `origin_not_allowed` | 请求是网页脚本发出来的，管理 API 不接受 |
| 404 | `not_found` | 没有这个东西，或者路径写错了 |
| 409 | `conflict` | 和现在的状态冲突，比如正在启动，或者启动前检查没过。`error` 写着原因 |
| 409 | `manual_edit` | 有人手工改过生产实例的 systemd 服务文件。有差异时，`details.diff` 给出脱敏后的差异；没有差异文本时不返回 `details` |
| 409 | `busy` | 这个生产实例或统一端口正在接过地址，等它做完再试 |
| 409 | `port_in_use` | 端口被占用 |
| 409 | `resource_changed` | 显存或内存不够，或者刚发生了变化。`error` 写着原因 |
| 409 | `state_changed` | 你带的 `invocation_id` 对不上，说明中间重启过 |
| 409 | `revision_conflict` | 你带的 `base_revision_id` 过期了，说明配置被别处改过。启动、停止、重启时，`details.current_revision_id` 写着现在是哪一次修订 |
| 409 | `model_id_taken` | 模型标识已经归别的生产实例，`details.taken` 写着归谁 |
| 421 | `wrong_host` | 访问的地址不是管理 API 监听的地址，也不是哪把密钥登记过的域名 |
| 428 | `revision_required` | 改配置时没带 `base_revision_id`，或者改模型目录时没带 `base_revision` |
| 429 | `too_many_failures` | 密钥错得太多次，按 `Retry-After` 等一会儿。正确的密钥不受影响 |
| 503 | `unavailable` | 本工具正在启动，或者连不上 systemd |

## 本机信息

### `GET /info`

只读。返回版本、主机名、这台机器的编号，以及当前密钥的名字和权限。

```json
{"version": "v0.3.0", "api_version": "v1", "hostname": "home-linux", "machine_id": "504699234d7b0c2e88e447635b202fa7", "key": {"id": "k3f9a2bc", "name": "手机", "scope": "operate"}}
```

`machine_id` 第一次用到时随机生成，升级和改主机名都不会变，用来认出是不是同一台机器。

### `POST /verify`

不用带 `Authorization`，只能走 `https`，走 `http` 会返回 404。手机软件第一次连一个地址时用它：双方各证明一次自己知道这把密钥，密钥本身不发送。对面要是冒充的，或者中间有人换了证书，核对就过不去。脚本一般用不到，用[公钥指纹](api.md#加密连接)就够了。

请求体三个字段都要写：

| 字段 | 内容 |
| ---- | ---- |
| `key_id` | 密钥的编号，就是 `llmon_` 后面的 8 位 |
| `nonce` | 每次新生成的 32 字节随机数 |
| `proof` | 你的证明，`HMAC-SHA256(H, "llmon-verify-v1:c\n" + key_id + "\n" + fp + "\n" + nonce)` |

`H` 是整把密钥的 SHA-256，32 字节，不是十六进制文字。`fp` 是这次连接里证书公钥的 SHA-256 指纹，公钥取 DER 编码的 SubjectPublicKeyInfo。`nonce`、`proof` 和 `fp` 都写成不带 `=` 的 base64url。

核对通过返回 200：

```json
{"machine_id": "504699234d7b0c2e88e447635b202fa7", "proof": "5R41JkypS-GmYudeH6X6X_lTH-NT9YLzJJJR3QVnQwQ"}
```

返回的 `proof` 要自己再算一次，一样才算数：`HMAC-SHA256(H, "llmon-verify-v1:s\n" + key_id + "\n" + fp + "\n" + nonce + "\n" + machine_id)`。之后只要证书公钥没变，就可以放心把密钥发过去。

核对没通过一律返回 401 `invalid_key`，不说明是编号不存在还是证明不对。错得太多会返回 429。字段少了、多了或格式不对返回 400，比如 `key_id` 不是 8 位小写字母或数字。

### `GET /host`

只读。返回本机处理器、内存和显卡的规格。`gpus[].monitored` 是只读布尔值，`true` 表示这张显卡已开启监控。启动后还没探测完时，读不到的字段是 `null`。

## 看生产实例

### `GET /instances` 和 `GET /instances/{id}`

只读。前一个返回 `{"instances": […]}`，顺序和看板一样；后一个只返回一个，并且多一个 `failure`。

| 字段 | 内容 |
| ---- | ---- |
| `id`、`name`、`display_name` | 编号、服务名、显示名称 |
| `state` | `starting` 正在加载，`running` 可以用了，`stopped` 已停止，`failed` 启动失败，`disconnected` 和 `unavailable` 暂时读不到 |
| `reason` | 状态的补充说明，没有时是空的 |
| `stop_reason` | 只在 `stopped` 时有：`requested` 有人停的，`exited` 自己退出的，`unknown` 说不准 |
| `crash_loop` | 反复启动失败，systemd 已经不再自动重启 |
| `address` | 直连地址 |
| `requires_key` | 直连时要不要这个生产实例自己的密钥 |
| `model_ids` | 在统一端口上用的模型标识 |
| `framework`、`framework_version`、`model` | 推理框架、版本、模型文件名 |
| `current_revision_id`、`revision` | 现在保存的配置是哪一次修订 |
| `revision_pending` | 配置改过，但运行中的还是旧的，重启后才生效 |
| `invocation_id` | 这一次启动的编号，每次启动都不同。启动失败、进程已经清掉时是空的，照样可以原样传回来停止或重启 |
| `started_at`、`restarts` | 这次启动的时间、自动重启了几次 |
| `autostart` | 是否开机自启 |
| `port_in_use`、`start_warning`、`next_start_blocked_reason`、`needs_review` | 端口被占用、启动时的提醒（重启没成功、还在运行原来的进程时也写在这里）、为什么现在不能启动、是否要人工核对 |
| `next_start_action` | 启动受阻时，`resave` 表示原样重新保存配置即可，`edit` 表示要先修改配置。没有限制时是空字符串 `""` |

`failure` 在启动失败时有内容：`summary` 是一句话原因，`kind` 是原因的分类，`log_tail` 是最后几行日志。没失败时是 `null`。

### `GET /instances/{id}/logs`

只读。`lines` 写要多少行，1 到 2000，默认 200。默认给最近一次启动的日志，想看以前某一次的，用 `invocation` 写上那次的 `invocation_id`。

返回 `invocation_id`、`lines` 和 `truncated`。`invocation_id` 是这些日志属于哪一次启动。`truncated` 是 `true` 说明前面还有没给出来的。日志里的密钥会被遮住。

### `GET /alerts`

只读。返回现在有哪些异常，网页看板用的是同一份。适合隔一会儿读一次，有新的就提醒。

```json
{
  "checked_at": 1798157706810,
  "complete": true,
  "alerts": [{"id": "BDXPCK…", "kind": "queue", "instance_id": "…", "instance_name": "chatbot", "since": 1798157495808, "text": "3 个请求正在排队，已持续 3 分钟"}],
  "recent": []
}
```

| `kind` | 什么时候出现 |
| ------ | ------------ |
| `failed` | 启动失败 |
| `crash_loop` | 反复启动失败 |
| `exited` | 没有人停它，进程自己退出了 |
| `queue` | 连续排队满 30 秒 |
| `slow` | 首 token 延迟明显变慢：最近 5 次的中位数超过平时的 2.5 倍，并且多出 1.5 秒以上 |

- 同一次异常的 `id` 一直不变，按它判断有没有提醒过。结束后又出现，会是新的 `id`。
- `recent` 是最近 24 小时内已经结束的，多一个 `ended_at`。
- `complete` 是 `false` 说明这一次没读全，比如刚启动。这时列表里少了东西，不代表异常已经结束。没开指标的实例查不到排队数，不会因此变成 `false`。

## 启动、停止和重启

### `POST /instances/{id}/start`、`POST /instances/{id}/stop`、`POST /instances/{id}/restart`

看和启停。返回这个生产实例，内容和 `GET /instances` 里的一项相同。

启动和重启不等模型加载完，会马上返回，这时 `state` 是 `starting`。之后每隔几秒读一次，变成 `running` 就可以用了，变成 `failed` 就看 `failure`。

请求体可以不写。想确认没有别人动过，可以带上读到的值，对不上时什么也不做：

| 字段 | 填什么 | 对不上时 |
| ---- | ------ | -------- |
| `invocation_id` | 读到的 `invocation_id`，确认中间没有重启过 | 409 `state_changed` |
| `base_revision_id` | 读到的 `current_revision_id`，确认配置没有被改过 | 409 `revision_conflict` |

## 改生产实例

这一节都要完全权限。

改配置用的是「先读，再带着修订号写」：读到的 `base_revision_id` 要原样带回来。如果在你读和写之间，网页或别的程序改过，会返回 409 `revision_conflict`，重新读一次再改就行。没带会返回 428。

### `GET /instances/{id}/config`

返回当前修订的 `base_revision_id`、最近一次成功启动的修订 `last_healthy_revision_id` 和完整的 `config`。两个修订编号相同，表示当前修订就是最近成功启动的修订。没有成功启动记录时，`last_healthy_revision_id` 为空字符串。旧版服务端可能不返回这个字段。

```json
{
  "base_revision_id": "3WYFCWKUSUP2UZOPUPFMU7Z44U",
  "last_healthy_revision_id": "3WYFCWKUSUP2UZOPUPFMU7Z44U",
  "config": {
    "name": "chatbot",
    "framework_version_id": "3L4VI22EEI322E366CVQM2LEP7",
    "model_path": "/srv/models/chatbot.gguf",
    "companion_paths": [],
    "listen_host": "127.0.0.1",
    "listen_port": 18000,
    "api_key_file": "",
    "args": [{"flag": "--ctx-size", "value": "32768"}, {"flag": "--metrics", "value": ""}],
    "env": [{"key": "CUDA_VISIBLE_DEVICES", "value": "0"}],
    "working_dir": "/srv/models",
    "restart_policy": {"restart_sec": 15, "start_limit_interval_sec": 945, "start_limit_burst": 3, "timeout_stop_sec": 60, "health_timeout_sec": 180, "umask": "0077"},
    "autostart": false,
    "start_order": 0,
    "description": "",
    "documentation": []
  }
}
```

- 一个参数能填几个值时用 `values`，比如 `{"flag": "--numa-bind-nodes", "values": ["0", "1"]}`。
- 密钥这类敏感的值会显示成「[已隐藏]」，代理地址里带用户名和密码的也一样。原样传回来表示不改，要换就写新的值。同名的敏感项增减了几条时，不能再传「[已隐藏]」，要写实际的值。

### `PATCH /instances/{id}/config`

只写要改的字段，没写的保持原样。只保存，不重启，要生效请接着调用 `/restart`。

```sh
curl -X PATCH -H "Authorization: Bearer $KEY" -H "Content-Type: application/json" \
  -d '{"base_revision_id": "换成刚才读到的值", "config": {"args": [{"flag": "--ctx-size", "value": "65536"}, {"flag": "--metrics", "value": ""}]}}' \
  $API/instances/chatbot/config
```

- `args`、`env` 这类列表是整个替换的，要连没改的一起写上。`restart_policy` 里没写的项保持原样。
- 清空一个字段写空字符串或 `[]`，写 `null` 会返回 400。
- `summary` 可以写一句这次改了什么，会记在修订里。
- 如果有人手工改过 systemd 服务文件，会返回 409 `manual_edit`。`details.diff` 会一并列出主文件差异和强制覆盖时要停用的 `.conf` 覆盖文件及其差异。密钥、令牌和敏感环境变量值已隐藏。请先核对差异，确认要覆盖时再加 `"overwrite_manual_edit": true` 重新提交。

### `POST /instances`

新建并启动，不等模型加载完就返回。

```sh
curl -X POST -H "Authorization: Bearer $KEY" -H "Content-Type: application/json" \
  -d '{"config": {"name": "coder", "framework_version_id": "从 /frameworks 里取", "model_path": "/srv/models/coder.gguf"}, "model_ids": ["coder"]}' \
  $API/instances
```

- `config` 里 `name`、`framework_version_id`、`model_path` 必须写，其余的不写就用和网页一样的默认值。`listen_port` 不写时自动分配。
- `model_ids` 不写时用服务名，写 `[]` 表示不挂到统一端口。
- 估算出显存或内存不够时会返回 409 `resource_changed`。确定要试，加 `"ignore_resource_warning": true`。

先看看会用什么命令启动，用 `POST /instances/preview`，请求体是 `{"config": {…}}`，只返回 `command`，不会创建。

### 其他操作

| 接口 | 请求体 | 说明 |
| ---- | ------ | ---- |
| `GET /instances/{id}/command` | | 现在的启动命令，密钥会被遮住 |
| `GET /instances/{id}/revisions` | | 全部修订，新的在前，`started_ok` 表示用它启动成功过 |
| `POST /instances/{id}/rollback` | `{"base_revision_id", "revision_id"}` | 回到指定的修订，只保存，不重启 |
| `POST /instances/{id}/rollback` | `{"base_revision_id", "last_healthy": true}` | 回到上次正常运行的修订，**并且重启** |
| `POST /instances/{id}/change-port` | `{"start": true}` | 换一个空闲端口。`start` 写 `true` 会马上启动，正在运行的会重启 |
| `PUT /instances/{id}/display-name` | `{"display_name": "聊天"}` | 改显示名称，空的表示用服务名 |
| `PUT /instances/{id}/model-ids` | `{"model_ids": ["chat"]}` | 换掉这个生产实例的全部模型标识，不用重启，约半秒后生效。可以带上 `base_model_ids`，写你改之前读到的那一组，别处刚改过就返回 409 `revision_conflict`，不会互相覆盖 |
| `PUT /instances/autostart-order` | `{"items": [{"instance", "base_revision_id", "autostart", "start_order"}]}` | 开机自启和启动顺序，数字小的先启动 |
| `DELETE /instances/{id}?base_revision_id=…` | | 删除，正在运行的会先停止。模型文件不删 |

模型标识已经归别人时会返回 409 `model_id_taken`。确定要换过来，在 `move` 里写清现在归谁，写错了不会换：

```json
{"model_ids": ["chat"], "move": {"chat": "chatbot"}}
```

## 指标

都是只读。

### `GET /metrics/latest`

最近一次采样，大约每 2 秒更新一次。

| 字段 | 内容 |
| ---- | ---- |
| `ts` | 采样时间 |
| `instances[]` | 每个生产实例：`generation_tps` 生成吞吐和 `prompt_tps` 提示处理吞吐，单位 token 每秒；`requests_processing`、`requests_queued`；`ttft_ms` 首 token 延迟、`itl_ms` token 间隔；`kv_cache_ratio`；`vram_bytes`、`memory_bytes`；`cpu_cores` 用了几个核 |
| `instances[].generation_speed` | 生成速度，单位为 token 每秒。按单个请求生成回答的时间计算，并发时不相加。优先用采样值，缺少采样值时用请求的生成 token 数除以生成耗时，算不出时为 `null` |
| `gpus[]` | 每张显卡：`id`、`index`、`name`、`monitored` 是否监控、`used_vram_bytes`、`total_vram_bytes`、`utilization`、`power_watts`、`temperature_c`，以及 `instances`，写着哪个生产实例占了多少显存 |
| `memory`、`cpu_utilization` | 整台机器的内存和处理器 |

### `GET /metrics/range`

一段时间的曲线。`range` 可以是 `15m`、`1h`、`24h`、`7d`、`30d`，`max_points` 写每条曲线最多要多少个点，默认 300。

返回 `{"series": […]}`，每条曲线有 `kind`（`instance`、`gpu` 或 `host`）、`id`、`metric` 和 `points`，每个点是 `[时间, 值]`。`metric` 的名字和单位跟 `/metrics/latest` 一样。生产实例的生成速度曲线用 `kind` 为 `instance`、`metric` 为 `generation_speed` 的采样数据。

### `GET /metrics/breakdown`

内存和显存分别被谁占着：每个生产实例用了多少，其他程序用了多少，还剩多少。

## 任务

下载、准备模型、接管这类要做很久的操作，会马上返回 202 和一个任务。拿它的 `id` 隔几秒查一次进度。

| 接口 | 权限 | 说明 |
| ---- | ---- | ---- |
| `GET /tasks` | 只读 | 全部任务，返回 `{"tasks": […]}` |
| `GET /tasks/{id}` | 只读 | 一个任务 |
| `POST /tasks/{id}/cancel` | 完全 | 取消。不能取消的会返回 409，说明为什么 |
| `POST /tasks/{id}/retry` | 完全 | 重试，只有准备模型的任务支持 |

```json
{"id": "download:…", "kind": "download", "title": "llama.cpp b13310", "state": "running", "step": "正在下载", "done_bytes": 0, "total_bytes": 0, "error": "", "created_at": 0, "finished_at": 0}
```

- `kind`：`download` 下载框架，`prepare` 准备模型，`takeover` 接管切换，`restore` 恢复原服务，`adopt` 统一端口接过地址。
- 接过地址做到一半时本工具重启了，会自动退回原来的地址，任务显示 `rolled_back`。恢复原服务做到一半被打断、生产实例还在运行时也是 `rolled_back`，可以再恢复一次。
- `state`：`queued` 在排队，`running` 正在做，`rolling_back` 正在退回。结束时是 `done`、`failed`、`cancelled` 或 `rolled_back`。`interrupted` 表示做到一半时本工具重启了。

## 框架版本

| 接口 | 权限 | 说明 |
| ---- | ---- | ---- |
| `GET /frameworks` | 只读 | 登记过的框架版本，每个有 `id`、`framework`、`version`、`install_kind`、`state`、`problem` |
| `GET /frameworks/{id}` | 完全 | 多给安装路径，和这个版本支持的全部参数 |
| `GET /frameworks/installed?framework=llama.cpp` | 完全 | 在本机找到、还没登记的 |
| `POST /frameworks` | 完全 | 登记一个。llama.cpp 写 `binary_path`，其他框架写 `install_root` |
| `POST /frameworks/{id}/refresh` | 完全 | 重新检查版本和参数，返回多了和少了哪些参数。加 `{"force": true}` 会强制重查 |
| `DELETE /frameworks/{id}` | 完全 | 取消登记，不删文件。还有生产实例在用时返回 409 |
| `GET /frameworks/releases?framework=llama.cpp` | 完全 | 官方发布的版本。结果有缓存，加 `refresh=true` 重新读 |
| `POST /frameworks/downloads` | 完全 | 下载并登记，返回任务 |
| `GET /frameworks/dir`、`PUT /frameworks/dir` | 完全 | 框架装在哪个目录，改的时候写 `{"dir": "/srv/frameworks"}` |

想知道一个参数能填什么，看 `GET /frameworks/{id}` 里的 `params`：

```json
{"flag": "--ctx-size", "aliases": ["-c"], "type": "int", "values": [], "min": 0, "max": null, "multiple": false, "repeatable": false, "editable": true, "description": "…"}
```

`values` 有内容时只能从里面选。`multiple` 表示一个参数后面能跟几个值，`repeatable` 表示这个参数能写几次。`editable` 是 `false` 的由工具管理，不能自己填。

下载要写的内容按框架不同：

| 框架 | 请求体 |
| ---- | ------ |
| llama.cpp | `{"framework": "llama.cpp", "tag": "b13310", "asset_id": 123}`，两个值都从 `/frameworks/releases` 里取 |
| vLLM、SGLang、KTransformers | `{"framework": "vllm", "version": "0.9.2"}`，默认用官方包源，加 `"index_preset": "tuna"` 换成清华镜像 |
| Strata | `{"framework": "strata", "tag": "…"}` |

## 模型

都要完全权限。

| 接口 | 说明 |
| ---- | ---- |
| `GET /models` | 扫描模型目录，每个有 `path`、`name`、`format`、`role`、`size_bytes`。`truncated` 是 `true` 说明太多，没有列全 |
| `GET /models/dirs`、`PUT /models/dirs` | 模型目录。改的时候写 `{"dirs": […], "base_revision": "读到的 revision"}`，列表整个替换。没带 `base_revision` 返回 428 |
| `POST /models/recommend` | 给出三套推荐配置，适合新建之前用 |
| `POST /models/estimate` | 估算一套参数要占多少显存和内存 |

推荐和估算的请求体一样，估算可以再加 `args` 和 `env`：

```sh
curl -X POST -H "Authorization: Bearer $KEY" -H "Content-Type: application/json" \
  -d '{"framework_version_id": "从 /frameworks 里取", "model_path": "/srv/models/coder.gguf"}' \
  $API/models/recommend
```

- 推荐在 `tiers` 里，每套有 `label`、`args`、`env`、`context_length`、`fit` 能不能放下。选好后把 `args` 和 `env` 填进 `POST /instances` 的 `config` 就能新建。
- `usage` 写着权重、KV 缓存和余量各占多少，`per_gpu` 写着每张显卡还差多少。

### Strata

Strata 的模型要先准备。

| 接口 | 说明 |
| ---- | ---- |
| `GET /strata/models?framework_version_id=…` | 能准备哪些模型和规格 |
| `POST /strata/scan` | 看一个目录里有没有能直接用的权重，请求体 `{"framework_version_id", "path"}` |
| `POST /strata/prepare` | 开始准备，返回任务。必须写 `framework_version_id`、`family`、`model`、`target_dir`；用本机已有的权重时加 `source_dir`。同样的任务已经在做时，返回那一个，不会重复下载 |

## 接管已有的服务

都要完全权限。把一个手写的 systemd 用户服务交给本工具管理，步骤和网页一样：先预览，确认没问题再切换。

1. `GET /takeover/services` 列出本机的服务，`eligible` 是 `true` 的才能接管，不能的在 `problem` 里写了原因。
2. `POST /takeover/preview`，请求体 `{"unit_name": "old.service"}`。看 `differences` 和 `ignored`，接管后会有哪些不同。`blockers` 有内容就不能切换。
3. `POST /takeover/switch`，请求体 `{"preview_id": "…", "accept_differences": true}`，返回任务。切换时原来的服务会停一会儿，没成功会自动退回。预览有时限，用过一次就失效。
4. 想换回原来的服务，用 `POST /takeover/restore`，请求体 `{"task_id": "takeover:…"}`，写切换那次的任务编号。只认最近一次切换，已经恢复过或者之后又切换过的返回 409。

## 统一端口

| 接口 | 权限 | 说明 |
| ---- | ---- | ---- |
| `GET /forward` | 只读 | 是否开启、地址、状态、`active` 正在处理的请求数，以及每个模型标识归谁、能不能用 |
| `PUT /forward` | 完全 | 改设置，能写 `enabled`、`listen`、`tls_cert`、`tls_key`、`key_file`，没写的保持原样 |
| `POST /forward/restart` | 完全 | 重启统一端口，正在处理的请求会等它做完 |
| `POST /forward/adopt` | 完全 | 让统一端口接过一个生产实例的地址，请求体 `{"instance": "chatbot", "model_ids": ["chat"]}`，返回任务。会重启这个生产实例。可以带上 `base_revision_id`，配置刚被别处改过就返回 409，不接过 |

`GET /forward` 对所有密钥权限都返回 `outdated`。`true` 表示统一端口正在运行的版本与本工具不同。升级本工具后，要重启统一端口才会用上新版本。

只有完全权限的管理密钥和本机控制连接能在 `GET /forward` 中读到三个路径。`key_file` 是统一端口的密钥文件路径，`tls_cert` 和 `tls_key` 分别是 TLS 证书和私钥的路径。接口不返回文件内容。使用「只读」或「看和启停」权限的管理密钥时，响应里没有这三个字段。

模型标识在每个生产实例上改，见 `PUT /instances/{id}/model-ids`。

## 本机设置

都要完全权限。

| 接口 | 说明 |
| ---- | ---- |
| `POST /host/reprobe` | 重新探测处理器、内存和显卡 |
| `GET /settings/gpus`、`PUT /settings/gpus` | 每张显卡的备注、是否监控、统计哪些进程。改的时候写 `id` 和要改的字段 |
| `GET /settings/dashboard-charts`、`PUT /settings/dashboard-charts` | 看板上隐藏哪些图表，`{"hidden": […]}` |

## 不提供的操作

这些只能登录网页后做，或者在这台机器上用命令做，拿着管理密钥也不行：

- 新建、修改和吊销管理密钥，改管理 API 自己的地址和端口。
- 重置网页的访问令牌，改网页的远程访问设置。

这样就算密钥泄露了，对方也没法给自己再开一把，你吊销后它马上失效。
