# 用命令和 API 操作

网页上能看的、能改的，用命令和 API 基本都能做。选哪一种看你在哪里用：

- **就在这台机器上**：用 `llmon` 命令，不需要密钥。
- **在别的设备上，或者交给脚本、agent 去做**：开启管理 API，用一把管理密钥调用。

这里说的是管理模型。要和模型对话，请用[统一端口](guide.zh-CN.md#统一端口)，它的地址和密钥是另外一套。

## llmon 命令

安装时会一起装好，是 `local-llm-monitor` 的短名字，两个名字后面能接的命令完全一样。

```sh
llmon ls                  # 列出所有生产实例
llmon show chatbot        # 看详情，启动失败时会写出原因
llmon logs chatbot -n 50  # 看最近 50 行日志，加 -f 会接着显示新的
llmon start chatbot       # 启动，等到能用了才返回
llmon metrics             # 看速度、排队、显存和温度
llmon entry status        # 看统一端口和每个模型标识能不能用
```

`chatbot` 换成你自己的生产实例，写服务名或编号都行。

停止和重启会中断正在处理的请求，所以会先问你一次。写在脚本里时加 `--yes`：

```sh
llmon restart chatbot --yes
llmon stop chatbot --yes
```

命令都可以加 `--json`，得到的内容和下面的 API 一样。`llmon --help` 列出全部命令，想知道其中一条怎么用，在它后面加 `--help`。

### 改生产实例

```sh
llmon instance config chatbot                                   # 看现在的配置
llmon instance set chatbot --arg --ctx-size=32768               # 改一个启动参数，只保存
llmon instance set chatbot --arg --ctx-size=32768 --restart     # 保存后马上重启生效
llmon instance set chatbot --unset --ctx-size                   # 去掉一个启动参数
llmon instance model-id chatbot --add chat                      # 加一个模型标识
llmon instance model-id chatbot --add chat --move               # chat 在别的实例上，换过来
llmon instance change-port chatbot                              # 换一个空闲的直连端口并重启
```

改坏了可以退回去：

```sh
llmon instance revisions chatbot                 # 看改过哪几次
llmon instance rollback chatbot --to 3           # 退回第 3 次，只保存
llmon instance rollback chatbot --last-healthy   # 退回上次能启动的那次，并重启
```

### 新建和删除

照着一个现有的改最省事。先导出来，改掉 `name`、`model_path`，把 `listen_port` 写成 0 让工具自己选端口：

```sh
llmon instance config chatbot > 新的.json
llmon instance create --file 新的.json --model-id 新的标识
llmon instance delete 新的服务名
```

显存可能不够时会停下来说明原因，确认没问题就加 `--ignore-resource-warning` 再运行一次。删除不会动模型权重。

### 其他

```sh
llmon entry enable                            # 开启统一端口
llmon framework releases llama.cpp            # 看有哪些官方版本
llmon framework download llama.cpp b13310     # 下载一个版本，做完才返回
llmon model recommend --framework <编号> --path /srv/models/a.gguf   # 看推荐配置
llmon takeover preview old.service            # 看看接管一个现有服务会有什么不同
llmon takeover switch old.service             # 接管它
llmon task ls                                 # 看下载、准备和接管的进度
llmon alerts                                  # 看现在有哪些异常
```

下载、接管这类要做很久的命令会一直等到做完。按 `Ctrl-C` 只是不等了，事情还在继续，接着看用它提示的 `llmon task show`。

脚本可以按退出码判断结果：

| 退出码 | 意思 |
| ------ | ---- |
| 0 | 成功 |
| 1 | 没有成功，比如启动失败 |
| 2 | 命令写错了，或者在脚本里做会中断请求的操作却没加 `--yes` |
| 3 | 没有权限 |
| 4 | 和现在的状态冲突，比如端口被占用 |
| 5 | 连不上本工具，或者等太久了 |

## 开启管理 API

管理 API 默认是关着的，在网页和命令行里都能开。

### 在网页里

打开「本机与设置」里的「管理 API」。第一次用只有一张表单：选给程序用还是给手机用，选只在本机还是其他设备也能用，给密钥起个名字，点「开启并新建」就好了。密钥只显示这一次，请当场复制。给手机用时会显示二维码，用手机软件扫一下。

以后要再建一把、改权限、加域名、吊销，或者换地址和端口，都在这一页。

### 用命令

先看看这台机器有哪些地址可以用：

```sh
llmon api status
```

「可选地址」里会列出本机、Tailscale 和局域网的地址。只给这台机器上的程序用，开本机地址就够了：

```sh
llmon api enable --address 127.0.0.1
```

别的设备也要用，就把那个网络的地址一起写上：

```sh
llmon api enable --address 127.0.0.1 --address 100.64.0.10
```

每次执行都以这一次写的地址为准，没写的会关掉。端口默认是 8766，要换就加 `--port`。

用 `http` 访问局域网地址时内容没有加密，同一个网络里的人有可能看到你的密钥。不是自己家的网络，请用 Tailscale，或者改用[加密连接](#加密连接)。

## 新建管理密钥

每个设备或程序各用一把密钥，以后不想让它用了，只吊销那一把。可以在上面说的网页里建，也可以用命令：

```sh
llmon api key create --name 我的脚本 --scope operate
```

密钥只显示这一次，之后再也看不到，请马上保存好。丢了就吊销，再建一把。它不会过期，吊销之前一直能用。

`--scope` 决定这把密钥能做什么，不写就是只读：

| 权限 | 能做什么 |
| ---- | -------- |
| `read` 只读 | 看状态、日志和指标 |
| `operate` 看和启停 | 再加上启动、停止和重启生产实例 |
| `full` 完全 | 再加上新建、修改和删除生产实例，管理框架版本、模型和统一端口 |

只是看看或者重启一下，用前两档就够了。`full` 能删掉生产实例，只交给你信得过的程序。

不管哪一档，都不能用来管理密钥、网页的登录令牌和管理 API 自己的设置，这些只能在这台机器上或者登录网页后改。

看有哪些密钥、最近谁在用，以及吊销一把：

```sh
llmon api key ls
llmon api key revoke 我的脚本
```

吊销后马上失效。

## 第一条请求

把地址和密钥放进变量，后面的例子都用它们：

```sh
API=http://127.0.0.1:8766/api/v1
KEY=llmon_换成你的密钥

curl -H "Authorization: Bearer $KEY" $API/info
```

正常会返回版本、这台机器的名字，以及这把密钥的权限：

```json
{"api_version":"v1","hostname":"home-linux","key":{"id":"k3f9a2bc","name":"我的脚本","scope":"operate"},"machine_id":"504699234d7b0c2e88e447635b202fa7","version":"v0.3.0"}
```

### 看生产实例

```sh
curl -H "Authorization: Bearer $KEY" $API/instances
curl -H "Authorization: Bearer $KEY" $API/instances/chatbot
curl -H "Authorization: Bearer $KEY" "$API/instances/chatbot/logs?lines=50"
```

最常看的是 `state`：

| `state` | 意思 |
| ------- | ---- |
| `starting` | 正在加载模型 |
| `running` | 可以用了 |
| `stopped` | 已经停止 |
| `failed` | 启动失败，原因在 `failure` 里 |
| `disconnected`、`unavailable` | 暂时读不到状态，稍后再试 |

### 启动、停止和重启

```sh
curl -X POST -H "Authorization: Bearer $KEY" $API/instances/chatbot/restart
```

把最后的 `restart` 换成 `start` 或 `stop` 就是启动和停止。

加载模型可能要几分钟，所以启动和重启会马上返回，这时 `state` 是 `starting`。之后每隔几秒读一次这个生产实例，变成 `running` 就可以用了，变成 `failed` 就去看 `failure`。

如果担心在你读到状态之后别人又重启过，可以把读到的 `invocation_id` 一起发回去。对不上时不会执行，会返回 409：

```sh
curl -X POST -H "Authorization: Bearer $KEY" -H "Content-Type: application/json" \
  -d '{"invocation_id": "换成刚才读到的值"}' $API/instances/chatbot/stop
```

担心的是配置被改过，就带上读到的 `current_revision_id`，写在 `base_revision_id` 里。两个可以一起带。

### 其他能看的

| 地址 | 内容 |
| ---- | ---- |
| `/metrics/latest` | 现在的速度、排队、延迟、显存、显卡温度和功耗 |
| `/metrics/range?range=1h` | 一段时间的曲线，可以选 `15m`、`1h`、`24h`、`7d`、`30d` |
| `/metrics/breakdown` | 内存和显存分别被谁占着 |
| `/host` | 这台机器的处理器、内存和显卡 |
| `/frameworks` | 装了哪些推理框架 |
| `/forward` | 统一端口的状态和模型标识 |
| `/tasks` | 下载、准备模型和切换这类任务的进度 |
| `/alerts` | 现在有哪些异常，比如启动失败、一直在排队 |

改配置、新建和删除生产实例也有接口，全部接口和字段见[管理 API 接口参考](api-reference.md)。

时间是 Unix 毫秒，大小是字节，比例是 0 到 1。读不到的数是 `null`，不会写成 0。

### 出错的时候

出错时返回的 `error` 是给人看的说明，`code` 给程序判断：

```json
{"code":"forbidden","error":"这把密钥的权限是「只读」，这个操作需要「看和启停」","details":{"need":"operate"}}
```

| 状态码 | 常见原因 |
| ------ | -------- |
| 400 | 参数写错了 |
| 401 | 没带密钥、密钥不对，或者已经吊销 |
| 403 | 密钥的权限不够，或者不能从这个域名用 |
| 404 | 没有这个生产实例，或者地址写错了 |
| 409 | 和现在的状态冲突，比如端口被占用、显存不够、已经被别人重启过 |
| 421 | 用的地址不是管理 API 监听的地址，也不是哪把密钥登记过的域名 |
| 429 | 密钥错得太多次，等一秒再试。正确的密钥不受影响 |
| 503 | 本工具正在启动，或者连不上 systemd |

## 加密连接

同一个端口也能用 `https` 访问，地址里的 `http` 换成 `https` 就行，其他都不变。证书是工具自己生成的，没有机构担保，所以要告诉 `curl` 只认这一张。先开启管理 API，再在这台机器上取一次证书公钥的指纹：

```sh
openssl s_client -connect 127.0.0.1:8766 </dev/null 2>/dev/null \
  | openssl x509 -pubkey -noout | openssl pkey -pubin -outform DER \
  | openssl dgst -sha256 -binary | base64
```

别的设备访问时带上这个指纹。证书换了人，`curl` 会直接拒绝，不会把密钥发出去：

```sh
curl -k --pinnedpubkey "sha256//换成刚才的指纹" \
  -H "Authorization: Bearer $KEY" https://192.168.1.20:8766/api/v1/instances
```

`-k` 不能单独用。只写它的话，内容虽然加密了，却不知道对面是谁。

指纹一直不变，重启和升级都不用重新取。它对应的私钥在 `~/.config/local-llm-monitor/secrets/api-tls.key`，删掉这个文件再重启本工具，才会换成新的，之后手机也要重新核对。

## 经自己的域名从外面用

管理 API 不会直接开在公网上。想在外面用，就让自己的反向代理或 Cloudflare 隧道把一个域名转发进来，由它们负责 HTTPS。

第一步，新建密钥时写上允许的域名，可以写几个 `--domain`：

```sh
llmon api key create --name 手机 --scope operate --domain llm.example.com
```

没写这个域名的密钥，从这个域名进来会被拒绝。

第二步，把域名转发到管理 API。代理和本工具在同一台机器上就转到 `127.0.0.1:8766`；代理在云服务器上，就经 Tailscale 转到这台机器的 Tailscale 地址，并且开启管理 API 时要写上那个地址。

Caddy：

```
llm.example.com {
	reverse_proxy 127.0.0.1:8766
}
```

nginx：

```nginx
server {
    listen 443 ssl;
    server_name llm.example.com;
    ssl_certificate     /path/to/fullchain.pem;
    ssl_certificate_key /path/to/privkey.pem;

    location /api/v1/ {
        proxy_pass http://127.0.0.1:8766;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    }
}
```

nginx 的两行 `proxy_set_header` 不能省。管理 API 靠 `Host` 知道请求是从哪个域名来的，nginx 默认会把它改成转发的目标地址，看起来就像从本机直接访问，密钥的域名限制就不起作用了。Caddy 默认会保留，不用另外写。

Cloudflare 隧道：把域名的服务地址填成 `http://127.0.0.1:8766`，「HTTP Host Header」留空。

最后换成域名试一次：

```sh
curl -H "Authorization: Bearer $KEY" https://llm.example.com/api/v1/info
```

返回 403，并且提示「Host 不是域名」，说明代理改掉了 `Host`，按上面检查代理的配置。
