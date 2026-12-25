package main

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"os"
	"slices"
	"strconv"
	"strings"
	"time"
)

type cliCommand struct {
	group, name, short, params, purpose, example string
	run                                          func(*cli) error
}

const (
	waitFlags    = "<实例> [--no-wait] [--timeout 时长]"
	settingsPath = "/api/settings/api"
	instancePath = "/api/v1/instances/{id}"

	// 第一行是分组帮助里的用法，后面的参数说明只在单条命令的帮助中显示。
	uninstallParams = `[--delete-instances] [--purge-data]
  --delete-instances  确认后停止并删除生产实例的服务，保留模型权重。默认保留生产实例。
  --purge-data        删除数据库、网页登录令牌和统一端口的数据。默认保留这些数据。`
	addParams = `[--lib-path 运行库目录] 程序路径
  程序路径    必填，指定要登记的推理框架可执行文件。
  --lib-path  指定额外的运行库目录，可以重复写。默认不添加目录。`
	remoteParams = `--listen IP:端口 [--allowed-host 主机名] [--tls-cert 证书 --tls-key 私钥]
  --listen        必填，指定网页远程访问的监听 IP 和端口。
  --allowed-host  额外允许用这个主机名访问网页，可以重复写。默认只允许监听 IP。
  --tls-cert      指定 HTTPS 证书文件。只有回环地址和 Tailscale 地址可以不提供证书和私钥。
  --tls-key       指定与证书配套的私钥文件，和 --tls-cert 一起使用。`
	readyParams = `--host 地址 --port 端口 --main-pid 进程号 [--timeout 秒数]
  --host      必填，指定生产实例的健康检查地址。
  --port      必填，指定健康检查的端口。
  --main-pid  必填，指定生产实例的主进程号。主进程退出后不再等待。
  --timeout   指定最长等待秒数，默认 180 秒。`
)

var groupHelp = [][2]string{
	{"instance", "新建、修改、回滚和删除生产实例"}, {"framework", "下载、登记和刷新框架版本"},
	{"model", "扫描模型权重、模型目录和推荐配置"}, {"strata", "准备 Strata 模型"},
	{"takeover", "接管已有的服务"}, {"entry", "统一端口"}, {"task", "下载、准备和接管的进度"},
	{"metrics", "实时指标和历史"}, {"alerts", "生产实例的异常"}, {"host", "本机的处理器、内存和显卡"},
	{"gpu", "显卡备注和监控开关"}, {"api", "管理 API 的开关和管理密钥"},
	{"remote", "网页的远程访问"}, {"local", "网页的本机登录令牌"},
}

var commands = []cliCommand{
	{"", "info", "", "[--json]", "查看本机名称、程序版本和管理 API 版本", "info", query("/api/v1/info", printInfo)},
	{"instance", "list", "ls", "[--json]", "列出生产实例和显存占用", "ls", listInstances},
	{"instance", "show", "show", "<实例> [--json]", "查看生产实例详情和启动失败原因", "show chatbot", query(instancePath, printInstance)},
	{"instance", "logs", "logs", "<实例> [-n 行数] [-f] [--json]", "查看最近一次启动的日志。默认 200 行，-n 可选 1 到 2000 行，-f 每秒读一次新日志", "logs chatbot -n 20 -f", logs},
	{"instance", "start", "start", waitFlags, "启动生产实例，默认等到运行中或启动失败", "start chatbot --timeout 5m", changeInstance},
	{"instance", "stop", "stop", "<实例> [--yes]", "停止生产实例，会中断正在处理的请求", "stop chatbot", changeInstance},
	{"instance", "restart", "restart", waitFlags + " [--yes]", "重启生产实例，会中断正在处理的请求。默认等到运行中或启动失败", "restart chatbot --yes", changeInstance},
	{"", "host", "", "[--json]", "查看本机的处理器、内存和显卡", "host", query("/api/v1/host", printHost)},
	{"metrics", "latest", "metrics", "[--json]", "查看本机和生产实例的最新指标", "metrics latest", query("/api/v1/metrics/latest", printLatest)},
	{"metrics", "range", "", "[--json]", "查看最近 1 小时的指标，每条曲线最多 300 个点", "metrics range --json", query("/api/v1/metrics/range?range=1h&max_points=300", printRange)},
	{"metrics", "breakdown", "", "[--json]", "查看各生产实例、其他程序和空闲的内存与显存", "metrics breakdown", query("/api/v1/metrics/breakdown", printBreakdown)},
	{"framework", "ls", "", "[--json]", "列出已登记的框架版本", "framework ls", query("/api/v1/frameworks", printFrameworks)},
	{"entry", "status", "", "[--json]", "查看统一端口和模型标识", "entry status", query("/api/v1/forward", printEntry)},
	{"task", "ls", "", "[--json]", "列出任务和进度", "task ls", query("/api/v1/tasks", printTasks)},
	{"task", "show", "", "<任务编号> [--json]", "查看任务详情", "task show download:123", query("/api/v1/tasks/{id}", printTask)},
	{"task", "wait", "", "<任务编号> [--json]", "每秒查看一次任务，等到结束", "task wait download:123", waitTask},
	{"api", "status", "", "[--json]", "查看管理 API 的监听状态和可选地址", "api status", query(settingsPath, printSettings)},
	{"api", "enable", "", "[--port 端口] --address IP…", "开启管理 API。默认端口 8766，每个监听地址写一次 --address", "api enable --address 127.0.0.1", configureAPI},
	{"api", "disable", "", "", "关闭管理 API，保留地址、端口和管理密钥", "api disable", configureAPI},
	{"api key", "create", "", "--name 名字 [--scope read|operate|full] [--domain 域名]…", "新建管理密钥。默认 read 只读，operate 看和启停，full 完全。--domain 可重复。明文只输出一次", "api key create --name 手机 --scope operate", createKey},
	{"api key", "ls", "", "[--json]", "列出管理密钥的权限、域名和最近使用记录", "api key ls", query(settingsPath, printKeys)},
	{"api key", "revoke", "", "<编号或名字> [--yes]", "吊销管理密钥，使用它的程序将不能再调用管理 API", "api key revoke 手机", revokeKey},
	{"instance", "config", "", "<实例> [--json]", "用 JSON 打印生产实例配置，--json 同时保留修订编号", "instance config chatbot", query(instancePath+"/config", func(r record) { json.NewEncoder(os.Stdout).Encode(r["config"]) })},
	{"instance", "create", "", "--file 配置.json [--model-id 标识]… [--ignore-resource-warning] [--no-wait] [--json]\n  --file 可填 - 从标准输入读。文件写 config 的内容或含 config 的完整请求。每个 --model-id 追加一个模型标识，未指定时用服务名。\n  --ignore-resource-warning  确认显存和内存够用后，忽略资源提醒继续创建。", "新建并启动生产实例，默认等到模型加载完", "instance create --file 配置.json --model-id chat", editInstance},
	{"instance", "set", "", "<实例> [--arg 参数=值]… [--unset 参数]… [--env 名=值]… [--model-path 路径] [--autostart=true|false] [--restart] [--yes] [--json]\n  --arg 可重复，值能带等号，支持多值的参数写多次会合成一项，其他参数逐项提交。开关写 --arg --flag=true，移除写 --unset --flag。\n  --env 设置环境变量，--model-path 改模型权重路径，--autostart 设置开机自启。", "修改生产实例配置，默认只保存，加 --restart 才重启生效，重启会中断正在处理的请求", "instance set chatbot --arg --ctx-size=32768 --autostart=true", editInstance},
	{"instance", "rename", "", "<实例> <显示名称> [--json]", "修改显示名称，不改服务名。填空字符串恢复服务名", "instance rename chatbot 日常聊天", editInstance},
	{"instance", "model-id", "", "<实例> [--add 标识]… [--remove 标识]… [--move] [--yes] [--json]", "用 --add 添加、--remove 移除模型标识，约半秒后生效。从其他生产实例换过来要加 --move", "instance model-id chatbot --add chat", editList},
	{"instance", "revisions", "", "<实例> [--json]", "列出生产实例的配置修订，最新的在前", "instance revisions chatbot", query(instancePath+"/revisions", columns("revisions", "配置修订 修订编号 说明 创建时间 启动成功", "number id summary created_at started_ok"))},
	{"instance", "rollback", "", "<实例> [--to 修订号 | --last-healthy] [--yes] [--json]", "回滚配置。--to 只保存指定修订，--last-healthy 回到上次启动成功的修订并重启", "instance rollback chatbot --to 2", editInstance},
	{"instance", "command", "", "<实例> [--json]", "查看生产实例按当前配置启动时的命令", "instance command chatbot", query(instancePath+"/command", func(r record) { fmt.Println(r.str("command")) })},
	{"instance", "change-port", "", "<实例> [--no-start] [--yes] [--json]", "更换直连地址的端口，默认会启动或重启，中断正在处理的请求。加 --no-start 只保存", "instance change-port chatbot --no-start", editInstance},
	{"instance", "delete", "", "<实例> [--yes] [--json]", "停止并删除生产实例，中断请求并释放模型标识，不删除模型权重", "instance delete chatbot", editInstance},
	{"framework", "show", "", "<编号> [--json]", "按框架版本编号查看安装位置和支持的参数", "framework show abc123", query("/api/v1/frameworks/{id}", printVersion)},
	{"framework", "installed", "", "<框架> [--json]", "查找本机装好但还没登记的框架版本", "framework installed llama.cpp", frameworksCLI},
	{"framework", "releases", "", "<框架> [--json]", "列出推理框架的官方版本和可安装情况", "framework releases llama.cpp", frameworksCLI},
	{"framework", "download", "", "<框架> <版本> [--no-wait] [--json]", "下载并登记指定版本，默认等到完成。llama.cpp 优先选推荐的可安装包", "framework download llama.cpp b13310", frameworksCLI},
	{"framework", "refresh", "", "<编号> [--json]", "按框架版本编号重新探测版本和参数", "framework refresh abc123", frameworksCLI},
	{"model", "ls", "", "[--json]", "列出模型目录里的模型权重", "model ls", query("/api/v1/models", columns("models", "名称 格式 用途 大小 路径", "name format role size_bytes path"))},
	{"model", "dirs", "", "[--add 目录] [--remove 目录] [--yes] [--json]", "列出模型目录。用 --add 登记目录，--remove 取消登记，不删模型权重", "model dirs --add /srv/models", editList},
	{"model", "recommend", "", "--framework <编号> --path <路径> [--json]", "按框架版本编号和模型权重路径查看推荐配置", "model recommend --framework abc123 --path /srv/models/a.gguf", modelsCLI},
	{"strata", "models", "", "[--json]", "查看首个可用 Strata 框架版本能准备的模型和已准备好的模型配置", "strata models", modelsCLI},
	{"strata", "scan", "", "<目录> [--json]", "用首个可用 Strata 框架版本扫描目录里的模型权重", "strata scan /srv/models", modelsCLI},
	{"strata", "prepare", "", "--framework <编号> --family 系列 --model 规格 --target-dir 目录 [--source-dir 目录] [--json]\n  --framework 填框架版本编号，系列和规格见 strata models。--target-dir 指定存放目录，默认从官方下载，--source-dir 指定已有权重。", "准备 Strata 模型，等到生成模型配置", "strata prepare --framework abc123 --family glimmer --model bf16 --target-dir /srv/models/strata", modelsCLI},
	{"takeover", "ls", "", "[--json]", "列出本机推理服务和不能接管的原因", "takeover ls", query("/api/v1/takeover/services", columns("services", "服务 能接管 地址 模型 问题", "unit_name eligible listen models problem"))},
	{"takeover", "preview", "", "<服务> [--json]", "预览接管指定服务后的配置差异，不停止服务", "takeover preview old.service", operate},
	{"takeover", "switch", "", "<服务> [--yes] [--json]", "先预览，再确认接受差异并切换。停止原服务并启动生产实例，--yes 表示接受差异", "takeover switch old.service", operate},
	{"takeover", "restore", "", "<任务编号> [--yes] [--json]", "按切换任务编号停止生产实例并恢复原服务，正在处理的请求会中断", "takeover restore takeover:123", operate},
	{"entry", "enable", "", "[--listen 地址] [--json]", "开启统一端口，最多等 2 分钟。--listen 指定地址和端口，默认用已保存的地址，首次用建议地址", "entry enable --listen 127.0.0.1:8000", operate},
	{"entry", "disable", "", "[--yes] [--json]", "关闭统一端口，调用方只能通过直连地址访问生产实例", "entry disable", operate},
	{"entry", "restart", "", "[--yes] [--json]", "重启统一端口，暂时不能接收新请求", "entry restart", operate},
	{"entry", "adopt", "", "<实例> [--yes] [--json]", "让统一端口接过地址并重启生产实例，沿用模型标识，没有标识时用服务名", "entry adopt chatbot", operate},
	{"task", "cancel", "", "<任务编号> [--yes] [--json]", "取消指定任务，停止下载框架或准备模型", "task cancel download:123", operate},
	{"task", "retry", "", "<任务编号> [--json]", "重试指定的准备模型任务，默认等到结束", "task retry prepare:123", operate},
	{"", "alerts", "", "[--json]", "查看当前异常和最近 24 小时结束的异常", "alerts", query("/api/v1/alerts", printAlerts)},
	{"gpu", "ls", "", "[--json]", "查看显卡编号、备注和监控设置", "gpu ls", query("/api/v1/settings/gpus", printGPUs)},
	{"gpu", "set", "", "<编号> [--note 备注] [--monitored=true|false] [--json]", "按显卡编号改备注或开关监控，不影响推理框架使用显卡", "gpu set GPU-1 --note 推理 --monitored=true", operate},

	// 原有命令只登记帮助，仍由原来的入口解析和执行。
	{"", "status", "", "", "查看工具状态和版本", "status", nil},
	{"", "version", "", "", "查看程序版本，也可用 --version 或 -v", "version", nil},
	{"", "open", "", "", "获取本机网页的一次性登录地址", "open", nil},
	{"", "install", "", "", "安装并启动工具服务，补上 llmon 软链接", "install", nil},
	{"", "uninstall", "", uninstallParams, "卸载工具服务。默认保留生产实例和数据", "uninstall", nil},
	{"framework", "add", "", addParams, "登记框架版本", "framework add /opt/llama-server", nil},
	{"framework", "list", "", "", "按原格式列出框架版本", "framework list", nil},
	{"framework", "remove", "", "<编号>", "取消登记框架版本", "framework remove abc123", nil},
	{"local", "reset-token", "", "", "重置本机网页登录令牌", "local reset-token", nil},
	{"remote", "status", "", "", "查看网页远程访问状态", "remote status", nil},
	{"remote", "enable", "", remoteParams, "开启网页远程访问", "remote enable --listen 100.64.0.10:8765", nil},
	{"remote", "disable", "", "", "关闭网页远程访问", "remote disable", nil},
	{"remote", "reset-token", "", "", "重置远程访问令牌", "remote reset-token", nil},
	{"", "serve", "", "", "运行工具服务", "serve", nil},
	{"", "forward", "", "", "运行统一端口服务", "forward", nil},
	{"", "wait-ready", "", readyParams, "等待生产实例通过健康检查，默认等 180 秒", "wait-ready --host 127.0.0.1 --port 8000 --main-pid 1234", nil},
}

func (d cliCommand) fullName() string { return strings.TrimSpace(d.group + " " + d.name) }

func commonCommands() {
	fmt.Println(`常用命令
  llmon ls               列出生产实例
  llmon show <实例>      查看详情和启动失败的原因
  llmon logs <实例> -f   看日志，有新的就接着显示
  llmon start <实例>     启动，等到能用为止
  llmon stop <实例>      停止
运行 llmon --help 查看全部命令。`)
}

func printHelp(topic string) bool {
	if topic == "" {
		fmt.Println("用法: llmon <命令> [参数]\n\n常用")
		brief := map[string]string{"ls": "列出生产实例", "show": "查看详情和启动失败原因", "logs": "查看日志", "start": "启动", "stop": "停止", "restart": "重启"}
		var other []string
		for _, d := range commands {
			if d.group == "instance" && d.short != "" {
				param, _, _ := strings.Cut(d.params, "[")
				line := "  llmon " + strings.TrimSpace(d.short+" "+param)
				if d.short == "logs" {
					line += " [-f]"
				}
				fmt.Println(line + strings.Repeat(" ", 30-width(line)) + brief[d.short])
			}
			if d.group == "" && !slices.Contains([]string{"serve", "forward", "wait-ready"}, d.name) && !slices.ContainsFunc(groupHelp, func(g [2]string) bool { return g[0] == d.name }) {
				other = append(other, d.name)
			}
		}
		fmt.Println("\n全部命令，后面加 --help 看用法")
		for _, g := range groupHelp {
			fmt.Printf("  %-12s%s\n", g[0], g[1])
		}
		fmt.Println("  " + strings.Join(other, "、"))
		fmt.Println("\n退出码: 0 成功，1 执行失败，2 用法不对，3 没权限，4 冲突，5 连不上或等待超时。")
		return true
	}
	var matches []cliCommand
	var params string
	for _, d := range commands {
		if topic == d.group || strings.HasPrefix(d.group, topic+" ") || topic == d.short || topic == d.fullName() {
			matches = append(matches, d)
			params += d.params
		}
	}
	if len(matches) == 0 {
		return false
	}
	if len(matches) > 1 {
		fmt.Printf("用法: llmon %s <命令> [参数]\n", topic)
	}
	legacy := false
	for _, d := range matches {
		name := d.fullName()
		if len(matches) == 1 && topic == d.short {
			name = d.short
		}
		syntax, notes, _ := strings.Cut(d.params, "\n")
		line := "llmon " + strings.TrimSpace(name+" "+syntax)
		if len(matches) == 1 {
			fmt.Printf("用法: %s\n%s。\n", line, d.purpose)
			if notes != "" {
				fmt.Println(notes)
			}
			fmt.Printf("例子: llmon %s\n", d.example)
			break
		}
		if !legacy && d.run == nil {
			fmt.Println("\n其他命令")
			legacy = true
		}
		if d.short != "" {
			line += "  简写: llmon " + d.short
		}
		fmt.Printf("%s\n  %s。例子: llmon %s\n", line, d.purpose, d.example)
	}
	fmt.Println()
	if strings.Contains(params, "<实例>") {
		fmt.Println("<实例> 可以写生产实例的服务名或编号。")
	}
	if strings.Contains(params, "--timeout 时长") {
		fmt.Println("--no-wait  提交后就返回，不等模型加载。")
		fmt.Println("--timeout  发出启动或重启请求后最长等多久，默认 20m。超时后操作可能还在进行。")
	} else if strings.Contains(params, "--no-wait") {
		fmt.Println("--no-wait  提交后就返回，不等待操作结束。")
	}
	if strings.Contains(params, "--yes") {
		fmt.Println("--yes      跳过确认。不在终端里运行时必须加上。")
	}
	if strings.Contains(params, "--json") {
		fmt.Println("--json     按原样输出接口返回的 JSON。")
	}
	return true
}

type cli struct {
	ctx                          context.Context
	tr                           http.Transport
	op, id, name, scope          string
	json, yes, follow, noWait    bool
	lines, port                  int
	timeout                      time.Duration
	domains, addresses           []string
	file, to                     string
	add, remove, unset           []string
	args, env                    []record
	restart, move, last, noStart bool
	ignoreResourceWarning        bool
	patch                        record
}

func dispatch(ctx context.Context, args []string) (bool, error) {
	if len(args) >= 2 && args[0] == "instance" && args[1] == "ls" {
		args = args[1:]
	}
	helpAt := slices.IndexFunc(args, func(a string) bool { return a == "--help" || a == "-h" })
	if helpAt == 0 || len(args) == 1 && args[0] == "help" {
		return printHelp(""), nil
	}
	legacyGroup := false
	for _, d := range commands {
		if d.run == nil && d.group == args[0] {
			legacyGroup = true
		}
		words := strings.Fields(d.fullName())
		n := len(words)
		if d.short != "" && args[0] == d.short && (d.short != d.group || len(args) == 1 || strings.HasPrefix(args[1], "-")) {
			n = 1
		} else if !slices.Equal(args[:min(len(args), n)], words) {
			continue
		}
		if helpAt > 0 {
			return printHelp(strings.Join(args[:n], " ")), nil
		}
		if d.run == nil {
			return false, nil
		}
		c := &cli{ctx: ctx, op: d.fullName()}
		if !c.parse(d, args[n:]) {
			return true, cliError{2, "用法: llmon " + strings.TrimSpace(c.op+" "+d.params)}
		}
		if c.op == "instance set" && len(c.patch)+len(c.args)+len(c.env)+len(c.unset) == 0 {
			return true, cliError{2, "请写要改什么，用法见 llmon instance set --help"}
		}
		if err := c.checkConfirmation(d); err != nil {
			return true, err
		}
		c.tr.DialContext = dialControl
		defer c.tr.CloseIdleConnections()
		err := d.run(c)
		if _, ok := err.(*os.PathError); ok {
			return true, fmt.Errorf("无法写入标准输出")
		}
		return true, err
	}
	if helpAt > 0 && printHelp(strings.Join(args[:helpAt], " ")) {
		return true, nil
	}
	best, distance := "", 3
	for _, d := range commands {
		if d.short == "ls" && len(args) > 1 && args[1] == d.short {
			d.name = d.short
		}
		for _, name := range []string{d.fullName(), d.short} {
			words := len(strings.Fields(name))
			if words == 0 || len(args) < words {
				continue
			}
			input := strings.Join(args[:words], " ")
			if n := commandDistance(input, name); n < distance && (n < 2 || len(name) > 4 || len(input) == len(name)) {
				best, distance = name, n
			}
		}
	}
	if best != "" {
		return true, cliError{2, "没有这个命令，你要运行的是 llmon " + best + " 吗？"}
	}
	if legacyGroup || args[0] == "-v" || args[0] == "--version" {
		return false, nil
	}
	if slices.ContainsFunc(commands, func(d cliCommand) bool { return d.group == args[0] }) {
		return true, cliError{2, "请运行 llmon " + args[0] + " --help 查看用法"}
	}
	return true, cliError{2, "没有 " + args[0] + " 这个命令，请运行 llmon --help 查看全部命令"}
}

func commandDistance(input, name string) int {
	row := make([]int, len(name)+1)
	for i := range row {
		row[i] = i
	}
	for i := range len(input) {
		prev := row[0]
		row[0] = i + 1
		for j := range len(name) {
			if input[i] != name[j] {
				prev++
			}
			prev, row[j+1] = row[j+1], min(prev, row[j]+1, row[j+1]+1)
		}
	}
	return row[len(name)]
}

// 需要先读预览、归属或修订的命令在发出写请求前再问。
func (c *cli) checkConfirmation(d cliCommand) error {
	required := strings.Contains(d.params, "--yes") && !c.noStart
	switch c.op {
	case "instance set":
		required = c.restart
	case "instance model-id", "model dirs":
		required = c.move || len(c.remove) > 0
	}
	if c.yes || !required {
		return nil
	}
	if !terminal(os.Stdin) {
		return cliError{2, "不在终端里运行时要加 --yes"}
	}
	switch c.op {
	case "entry disable", "entry restart", "task cancel", "takeover restore":
		return c.confirm(strings.TrimSpace(c.id+" "+d.purpose) + "。")
	case "instance set":
		return c.confirm("保存后将重启生产实例 " + c.id + "，正在处理的请求会中断。")
	case "instance change-port":
		return c.confirm("更换 " + c.id + " 的直连端口后将启动或重启，正在处理的请求会中断。")
	}
	return nil
}

func (c *cli) parse(d cliCommand, args []string) bool {
	f := flags(c.op)
	syntax, _, _ := strings.Cut(d.params, "\n")
	for name, dst := range map[string]*bool{"json": &c.json, "yes": &c.yes, "no-wait": &c.noWait, "restart": &c.restart, "last-healthy": &c.last, "no-start": &c.noStart, "move": &c.move, "ignore-resource-warning": &c.ignoreResourceWarning} {
		if strings.Contains(syntax, "--"+name) {
			f.BoolVar(dst, name, false, "")
		}
	}
	for name, dst := range map[string]*[]string{"model-id": &c.add, "add": &c.add, "remove": &c.remove, "unset": &c.unset, "address": &c.addresses, "domain": &c.domains} {
		if strings.Contains(syntax, "--"+name+" ") {
			f.Func(name, "", func(v string) error { *dst = append(*dst, v); return nil })
		}
	}
	c.patch = record{}
	for name, key := range map[string]string{"model-path": "model_path", "note": "note", "framework": "framework_version_id", "path": "model_path", "family": "family", "model": "model", "target-dir": "target_dir", "source-dir": "source_dir", "listen": "listen"} {
		if strings.Contains(syntax, "--"+name+" ") {
			f.Func(name, "", func(v string) error { c.patch[key] = v; return nil })
		}
	}
	for _, name := range []string{"autostart", "monitored"} {
		if strings.Contains(syntax, "--"+name+"=") {
			f.Func(name, "", func(v string) error { b, err := strconv.ParseBool(v); c.patch[name] = b; return err })
		}
	}
	switch c.op {
	case "instance start", "instance restart":
		f.DurationVar(&c.timeout, "timeout", 20*time.Minute, "")
	case "instance set":
		f.Func("arg", "", assignment("flag", &c.args))
		f.Func("env", "", assignment("key", &c.env))
	case "instance create":
		f.StringVar(&c.file, "file", "", "")
	case "instance rollback":
		f.StringVar(&c.to, "to", "", "")
	case "instance logs":
		f.IntVar(&c.lines, "n", 200, "")
		f.BoolVar(&c.follow, "f", false, "")
	case "api enable":
		f.IntVar(&c.port, "port", 8766, "")
	case "api key create":
		f.StringVar(&c.name, "name", "", "")
		f.StringVar(&c.scope, "scope", "read", "")
	}
	if f.Parse(args) != nil {
		return false
	}
	if strings.HasPrefix(d.params, "<") {
		c.id = f.Arg(0)
		if c.id == "" || f.Parse(f.Args()[1:]) != nil {
			return false
		}
	}
	if c.op == "instance rename" || c.op == "framework download" {
		c.name = f.Arg(0)
		if f.NArg() == 0 || f.Parse(f.Args()[1:]) != nil {
			return false
		}
	}
	if f.NArg() != 0 {
		return false
	}
	switch c.op {
	case "instance create":
		return c.file != ""
	case "instance rollback":
		return c.last != (c.to != "")
	case "model recommend":
		return len(c.patch) == 2
	case "strata prepare":
		return c.patch["framework_version_id"] != nil && c.patch["family"] != nil && c.patch["model"] != nil && c.patch["target_dir"] != nil
	case "instance logs":
		return c.lines >= 1 && c.lines <= 2000
	case "instance start", "instance restart":
		return c.timeout > 0
	case "api enable":
		return len(c.addresses) > 0
	case "api key create":
		return c.name != "" && slices.Contains([]string{"read", "operate", "full"}, c.scope)
	}
	return true
}
