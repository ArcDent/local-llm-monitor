package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"golang.org/x/sys/unix"
	"local-llm-monitor/internal/platform"
)

func pipe(t *testing.T) (*os.File, *os.File) {
	t.Helper()
	r, w, err := os.Pipe()
	if err != nil {
		t.Fatal(err)
	}
	return r, w
}

// 和脚本调用一样，标准输入不是终端，两个输出流分别收集。
func invoke(t *testing.T, name string, args ...string) (int, string, string) {
	t.Helper()
	oldIn, oldOut, oldErr, oldName := os.Stdin, os.Stdout, os.Stderr, os.Args[0]
	defer func() { os.Stdin, os.Stdout, os.Stderr, os.Args[0] = oldIn, oldOut, oldErr, oldName }()
	in, w := pipe(t)
	w.Close()
	defer in.Close()
	capture := func() (*os.File, func() string) {
		r, w := pipe(t)
		result := make(chan string, 1)
		go func() { defer r.Close(); b, _ := io.ReadAll(r); result <- string(b) }()
		return w, func() string { w.Close(); return <-result }
	}
	out, stdout := capture()
	stderr, diagnostics := capture()
	os.Stdin, os.Stdout, os.Stderr, os.Args[0] = in, out, stderr, "/opt/bin/"+name
	return run(args), stdout(), diagnostics()
}

func llmon(t *testing.T, command string, want int) (string, string) {
	t.Helper()
	code, out, stderr := invoke(t, "llmon", strings.Fields(command)...)
	if code != want {
		t.Fatalf("llmon %s 退出码 %d，预期 %d，标准输出 %q，标准错误 %q", command, code, want, out, stderr)
	}
	return out, stderr
}

// 有些 macOS 沙箱禁止绑定套接字文件，改用已连接的 Unix 套接字对。
type pairListener struct {
	ch   chan net.Conn
	once sync.Once
}

func (l *pairListener) Accept() (net.Conn, error) {
	c, ok := <-l.ch
	if !ok {
		return nil, net.ErrClosed
	}
	return c, nil
}
func (l *pairListener) Addr() net.Addr { return &net.UnixAddr{Name: "ctl", Net: "unix"} }
func (l *pairListener) Close() error   { l.once.Do(func() { close(l.ch) }); return nil }

func (l *pairListener) dial(ctx context.Context, network, path string) (net.Conn, error) {
	fds, err := unix.Socketpair(unix.AF_UNIX, unix.SOCK_STREAM, 0)
	if err != nil {
		return nil, err
	}
	var pair [2]net.Conn
	for j, fd := range fds {
		f := os.NewFile(uintptr(fd), path)
		pair[j], err = net.FileConn(f)
		f.Close()
		if err != nil {
			return nil, err
		}
	}
	l.ch <- pair[0]
	return pair[1], nil
}

func fakeControl(t *testing.T, h http.HandlerFunc) bool {
	t.Helper()
	// macOS 的默认测试目录加上套接字文件名会超过路径长度上限。
	root, err := os.MkdirTemp("", "llmon-")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { os.RemoveAll(root) })
	t.Setenv("XDG_RUNTIME_DIR", root)
	p, err := platform.ResolvePaths()
	if err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Dir(p.ControlSocketPath), 0700); err != nil {
		t.Fatal(err)
	}
	listener, err := net.Listen("unix", p.ControlSocketPath)
	named := err == nil
	if runtime.GOOS == "darwin" && errors.Is(err, unix.EPERM) {
		pairs := &pairListener{ch: make(chan net.Conn)}
		listener = pairs
		original := dialUnix
		dialUnix = pairs.dial
		t.Cleanup(func() { dialUnix = original })
	} else if err != nil {
		t.Fatal(err)
	}
	srv := &httptest.Server{Listener: listener, Config: &http.Server{Handler: h}}
	srv.Start()
	t.Cleanup(srv.Close)
	return named
}

func TestLLMonHelp(t *testing.T) {
	t.Setenv("XDG_RUNTIME_DIR", "")
	total, errOut := llmon(t, "--help", 0)
	if errOut != "" || !strings.HasPrefix(total, "用法: llmon <命令> [参数]\n\n常用\n") || !strings.Contains(total, "info、status、version、open、install、uninstall") || !strings.Contains(total, "\n退出码: 0 成功") || strings.Count(total, "\n") > 30 {
		t.Fatal(total, errOut)
	}
	if strings.Contains(total, "serve") || strings.Contains(total, "forward") || strings.Contains(total, "wait-ready") {
		t.Error(total)
	}
	t.Log("llmon --help\n" + total)
	for _, binary := range []string{"llmon", "local-llm-monitor"} {
		for _, arg := range []string{"help", "-h", "--help"} {
			code, out, stderr := invoke(t, binary, arg)
			if code != 0 || stderr != "" || out != total {
				t.Fatalf("%s %s 与总帮助不一致: %d %q %q", binary, arg, code, out, stderr)
			}
		}
		code, out, stderr := invoke(t, binary, "bogus")
		if code != 2 || out != "" || stderr != "没有 bogus 这个命令，请运行 llmon --help 查看全部命令\n" {
			t.Fatalf("%s bogus: %d %q %q", binary, code, out, stderr)
		}
	}
	for _, d := range commands {
		if d.example == "" || d.purpose == "" || d.group != "" && !strings.Contains(total, "\n  "+strings.Fields(d.group)[0]+" ") {
			t.Fatalf("缺命令组、用途或例子: %s", d.fullName())
		}
		if d.group != "" {
			out, _ := llmon(t, d.group+" --help", 0)
			if !strings.Contains(out, d.fullName()) {
				t.Fatal(out)
			}
		}
		for _, name := range []string{d.fullName(), d.short} {
			if name == "" {
				continue
			}
			out, stderr := llmon(t, name+" --help", 0)
			syntax, notes, _ := strings.Cut(d.params, "\n")
			if stderr != "" || !strings.HasPrefix(out, "用法: llmon "+name) || !strings.Contains(out, d.purpose) || !strings.Contains(out, syntax) || !strings.Contains(out, notes) || !strings.Contains(out, "llmon "+d.example) {
				t.Fatalf("llmon %s --help: %q %q", name, out, stderr)
			}
			code, short, stderr := invoke(t, "local-llm-monitor", strings.Fields(name+" -h")...)
			if code != 0 || short != out || stderr != "" {
				t.Fatalf("local-llm-monitor %s -h 与 --help 不一致: %d %q %q", name, code, short, stderr)
			}
		}
	}
	start, _ := llmon(t, "start --help", 0)
	if !strings.Contains(start, "20m") || !strings.Contains(start, "--no-wait") {
		t.Fatal(start)
	}
	t.Log("llmon start --help\n" + start)
	brief, stderr := llmon(t, "", 0)
	if stderr != "" || brief != `常用命令
  llmon ls               列出生产实例
  llmon show <实例>      查看详情和启动失败的原因
  llmon logs <实例> -f   看日志，有新的就接着显示
  llmon start <实例>     启动，等到能用为止
  llmon stop <实例>      停止
运行 llmon --help 查看全部命令。
` {
		t.Fatal(brief, stderr)
	}
}

func TestLLMonHelpWithArguments(t *testing.T) {
	t.Setenv("XDG_RUNTIME_DIR", "")
	for cmd, want := range map[string]string{
		"uninstall --delete-instances -h":          "默认保留生产实例",
		"framework add /opt/llama-server --help":   "默认不添加目录",
		"remote enable -h --listen 127.0.0.1:8765": "默认只允许监听 IP",
		"wait-ready --host 127.0.0.1 --help":       "默认 180 秒",
	} {
		out, stderr := llmon(t, cmd, 0)
		if stderr != "" || !strings.Contains(out, want) {
			t.Errorf("%s: %q %q", cmd, out, stderr)
		}
	}
}

func TestLLMonLegacySocket(t *testing.T) {
	const status = `{"local_port":8765,"remote":{"enabled":false},"version":"v0.2.1"}` + "\n"
	results := map[string]string{"/status": status, "/framework-list": "[]\n", "/open": "http://127.0.0.1:8765/#code=example\n"}
	named := fakeControl(t, func(w http.ResponseWriter, r *http.Request) {
		if r.Method != "POST" || results[r.URL.Path] == "" {
			t.Error(r.Method, r.URL)
			w.WriteHeader(400)
			return
		}
		io.WriteString(w, results[r.URL.Path])
	})
	if !named {
		t.Skip("当前沙箱不允许绑定套接字文件，原有命令的成功响应在 Linux 核对")
	}
	for _, name := range []string{"local-llm-monitor", "llmon"} {
		for cmd, path := range map[string]string{"status": "/status", "framework list": "/framework-list", "open": "/open"} {
			code, out, stderr := invoke(t, name, strings.Fields(cmd)...)
			if code != 0 || out != results[path] || stderr != "" {
				t.Errorf("%s %s: %d %q %q", name, cmd, code, out, stderr)
			}
		}
	}
}

func TestLLMonLegacy(t *testing.T) {
	t.Setenv("XDG_RUNTIME_DIR", t.TempDir())
	for _, name := range []string{"local-llm-monitor", "llmon"} {
		for _, tc := range []struct {
			cmd         string
			code        int
			out, stderr string
		}{
			{"status", 1, "", "无法连接控制套接字，请先启动 local-llm-monitor serve\n"},
			{"--version", 0, "local-llm-monitor " + version + "\n", ""},
			{"status --json", 2, "", usage.Error() + "\n"}, {"framework add", 1, "", "请运行 framework add [--lib-path 运行库目录] 程序路径\n"},
		} {
			code, out, stderr := invoke(t, name, strings.Fields(tc.cmd)...)
			if code != tc.code || out != tc.out || stderr != tc.stderr {
				t.Errorf("%s %s: %d %q %q", name, tc.cmd, code, out, stderr)
			}
		}
	}
	if code, out, stderr := invoke(t, "local-llm-monitor"); code != 2 || out != "" || stderr != usage.Error()+"\n" {
		t.Fatal(code, out, stderr)
	}
}

const runningInstance = `{"name":"chatbot","display_name":"日常聊天","id":"i1","state":"running","framework":"llama.cpp","framework_version":"b13302","model":"Qwen3-30B-A3B-Q4_K_M.gguf","address":"127.0.0.1:8200","model_ids":["chat","qwen"],"requires_key":true,"autostart":true,"current_revision_id":"r18","revision":18,"revision_pending":false,"invocation_id":"batch123","started_at":1798120800000,"restarts":0,"needs_review":false,"crash_loop":false,"port_in_use":false,"start_warning":"","next_start_blocked_reason":"","reason":"","failure":null}`
const instanceList = `{"instances":[` + runningInstance + `,{"id":"i2","name":"coder","state":"stopped","framework":"vLLM","model_ids":[],"address":"127.0.0.1:8201"}]}`
const latest = `{"ts":1798120800000,"cpu_utilization":0.12,"instances":[{"id":"i1","name":"chatbot","requests_processing":2,"kv_cache_ratio":0.31,"vram_bytes":17179869184,"cpu_cores":0.0005775},{"id":"i2","vram_bytes":null}]}`

func TestLLMonInstances(t *testing.T) {
	var metrics atomic.Int32
	fakeControl(t, func(w http.ResponseWriter, r *http.Request) {
		if r.Method != "GET" {
			t.Error(r.Method)
		}
		switch r.URL.Path {
		case "/api/v1/instances":
			io.WriteString(w, instanceList)
		case "/api/v1/instances/chatbot":
			io.WriteString(w, runningInstance)
		case "/api/v1/metrics/latest":
			if metrics.Add(1) > 1 {
				http.Error(w, `{"error":"指标暂时不可用"}`, 503)
				return
			}
			io.WriteString(w, latest)
		default:
			t.Error(r.URL)
		}
	})
	out, stderr := llmon(t, "instance list --json", 0)
	if strings.TrimSpace(out) != instanceList || stderr != "" || metrics.Load() != 0 {
		t.Fatal(out, stderr)
	}
	out, _ = llmon(t, "ls", 0)
	t.Log("llmon ls\n" + out)
	want := "名称                 状态    框架       直连地址        模型标识    显存\n" +
		"日常聊天（chatbot）  运行中  llama.cpp  127.0.0.1:8200  chat, qwen  16.00 GiB\n" +
		"coder                已停止  vLLM       127.0.0.1:8201  -           -\n"
	if out != want {
		t.Errorf("中文列未对齐:\n%q\n%q", out, want)
	}
	out, stderr = llmon(t, "ls", 0)
	if out != strings.Replace(want, "16.00 GiB", "-", 1) || stderr != "指标暂时不可用\n" {
		t.Error(out, stderr)
	}
	out, _ = llmon(t, "show chatbot", 0)
	t.Log("llmon show chatbot\n" + out)
	for _, s := range []string{"名称", "日常聊天（chatbot）", "启动时间", time.UnixMilli(1798120800000).Local().Format(time.DateTime), "运行中", "模型标识", "chat, qwen"} {
		if !strings.Contains(out, s) {
			t.Error(s, out)
		}
	}
	code, out, stderr := invoke(t, "local-llm-monitor", "instance", "show", "chatbot", "--json")
	if code != 0 || stderr != "" || strings.TrimSpace(out) != runningInstance {
		t.Fatal(code, out, stderr)
	}
}

func TestLLMonConnectionAndErrors(t *testing.T) {
	t.Setenv("XDG_RUNTIME_DIR", t.TempDir())
	out, stderr := llmon(t, "ls --json", 5)
	if out != "" || stderr != "连不上 local-llm-monitor，请先运行 systemctl --user start local-llm-monitor\n" {
		t.Fatal(out, stderr)
	}
	fakeControl(t, func(w http.ResponseWriter, r *http.Request) {
		var status int
		fmt.Sscanf(filepath.Base(r.URL.Path), "%d", &status)
		http.Error(w, `{"error":"接口返回的原文。","code":"test"}`, status)
	})
	for status, want := range map[int]int{400: 2, 401: 3, 403: 3, 404: 1, 409: 4, 503: 5} {
		out, stderr = llmon(t, fmt.Sprintf("show %d --json", status), want)
		if out != "" || stderr != "接口返回的原文。\n" {
			t.Error(status, out, stderr)
		}
	}
}

func TestLLMonConfirmation(t *testing.T) {
	fakeControl(t, func(w http.ResponseWriter, r *http.Request) { t.Errorf("没有 --yes 就调用了 %s", r.URL) })
	for _, cmd := range []string{"stop chatbot", "instance restart chatbot --no-wait", "api key revoke 手机"} {
		out, stderr := llmon(t, cmd, 2)
		if out != "" || stderr != "不在终端里运行时要加 --yes\n" {
			t.Fatal(out, stderr)
		}
	}
}

func TestLLMonCancelInput(t *testing.T) {
	fakeControl(t, func(_ http.ResponseWriter, r *http.Request) { t.Error("取消后仍然提交了操作", r.URL) })
	old := os.Stdin
	defer func() { os.Stdin = old }()
	for _, confirm := range []bool{true, false} {
		in, writer := pipe(t)
		os.Stdin = in
		ctx, cancel := context.WithCancel(t.Context())
		done := make(chan error, 1)
		go func() {
			if confirm {
				done <- (&cli{ctx: ctx}).confirm("停止生产实例。")
			} else {
				done <- command(ctx, strings.Fields("instance create --file -"))
			}
		}()
		cancel()
		select {
		case err := <-done:
			if err == nil || err.Error() != "已取消" {
				t.Error(err)
			}
		case <-time.After(time.Second):
			t.Error("取消后还在等待标准输入")
		}
		writer.Close()
		in.Close()
	}
}

func TestLLMonInterruptRequest(t *testing.T) {
	self, err := os.FindProcess(os.Getpid())
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { self.Release() })
	fakeControl(t, func(w http.ResponseWriter, r *http.Request) {
		if strings.HasSuffix(r.URL.Path, "/logs") {
			w.WriteHeader(200)
			w.(http.Flusher).Flush()
		}
		if err := self.Signal(os.Interrupt); err != nil {
			t.Error(err)
			return
		}
		<-r.Context().Done()
	})
	if _, msg := llmon(t, "show demo", 1); msg != "已取消\n" {
		t.Error(msg)
	}
	if out, msg := llmon(t, "logs demo -f", 0); out != "" || msg != "" {
		t.Error(out, msg)
	}
}

func TestLLMonInvocation(t *testing.T) {
	var posts atomic.Int32
	fakeControl(t, func(w http.ResponseWriter, r *http.Request) {
		if r.Method == "GET" && r.URL.Path == "/api/v1/instances/chatbot" {
			io.WriteString(w, runningInstance)
			return
		}
		body, _ := io.ReadAll(r.Body)
		if r.Method != "POST" || string(body) != `{"invocation_id":"batch123"}` {
			t.Errorf("%s %s: %s", r.Method, r.URL, body)
		}
		posts.Add(1)
		switch r.URL.Path {
		case "/api/v1/instances/chatbot/stop":
			io.WriteString(w, `{"state":"stopped"}`)
		case "/api/v1/instances/chatbot/restart":
			io.WriteString(w, `{"state":"starting"}`)
		default:
			t.Error(r.URL)
		}
	})
	if out, _ := llmon(t, "instance stop chatbot --yes", 0); !strings.Contains(out, "已停止") {
		t.Error(out)
	}
	if out, _ := llmon(t, "restart --yes chatbot --no-wait", 0); !strings.Contains(out, "加载中") {
		t.Error(out)
	}
	if posts.Load() != 2 {
		t.Error(posts.Load())
	}
}

func TestLLMonStart(t *testing.T) {
	var tail strings.Builder
	for i := 1; i <= 23; i++ {
		fmt.Fprintf(&tail, "第%d行\n", i)
	}
	failed := fmt.Sprintf(`{"state":"failed","reason":"无法加载","failure":{"summary":"显存不足","log_tail":%q}}`, tail.String())
	var polls atomic.Int32
	done := make(chan struct{})
	fakeControl(t, func(w http.ResponseWriter, r *http.Request) {
		if r.Method == "POST" && r.URL.Path == "/api/v1/instances/hang/start" {
			io.Copy(io.Discard, r.Body)
			select {
			case <-r.Context().Done():
			case <-done:
			}
			return
		}
		if r.Method == "POST" && strings.HasSuffix(r.URL.Path, "/start") {
			io.WriteString(w, `{"state":"starting"}`)
			return
		}
		switch r.URL.Path {
		case "/api/v1/instances/chatbot":
			if polls.Add(1) == 1 {
				io.WriteString(w, `{"state":"starting"}`)
				return
			}
			io.WriteString(w, runningInstance)
		case "/api/v1/instances/bad":
			io.WriteString(w, failed)
		case "/api/v1/instances/stopped":
			io.WriteString(w, `{"state":"stopped"}`)
		default:
			t.Error(r.URL)
		}
	})
	t.Cleanup(func() { close(done) })
	_, stderr := llmon(t, "start chatbot --timeout 5s", 0)
	if stderr != "chatbot 加载中\nchatbot 运行中\n" {
		t.Error(stderr)
	}
	_, stderr = llmon(t, "instance start slow --timeout 10ms", 5)
	if !strings.Contains(stderr, "等待超时，操作可能还在进行，请用 llmon show slow 查看") {
		t.Error(stderr)
	}
	for _, cmd := range []string{"instance start hang --timeout 30ms", "instance start hang --no-wait --timeout 30ms"} {
		if _, stderr = llmon(t, cmd, 5); !strings.Contains(stderr, "操作可能还在进行") {
			t.Error(cmd, stderr)
		}
	}
	if _, msg := llmon(t, "start stopped --timeout 3s", 1); !strings.HasSuffix(msg, "stopped 已停止，没有启动完成\n") {
		t.Error(msg)
	}
	_, stderr = llmon(t, "start bad", 1)
	out, _ := llmon(t, "show bad", 0)
	for _, text := range []string{stderr, out} {
		if !strings.Contains(text, "启动失败") || !strings.Contains(text, "无法加载 显存不足") || !strings.HasSuffix(text, "第23行\n") || strings.Count(text, "行\n") != 20 || strings.Contains(text, "第3行\n") {
			t.Error(text)
		}
	}
}

const settings = `{"config":{"enabled":true,"addresses":["127.0.0.1","100.64.0.10"],"port":8766},"keys":[{"id":"abcd1234","name":"手机","scope":"operate","domains":["a.example.com"]}]}`

func TestLLMonCellDecimals(t *testing.T) {
	for v, want := range map[float64]string{0.0005775: "0", 41.2345: "41.23", 2.5: "2.5", 3: "3"} {
		if got := (record{"cpu_cores": v}).cell("cpu_cores"); got != want {
			t.Errorf("处理器核数 %v 显示为 %q，预期 %q", v, got, want)
		}
	}
}

func TestLLMonQueries(t *testing.T) {
	const task = `{"id":"download:123","kind":"download","title":"llama.cpp","state":"done","done_bytes":1073741824}`
	cases := []struct{ cmd, path, response, contains string }{
		{"info", "/api/v1/info", `{"hostname":"本机甲","key":null}`, "本机甲"},
		{"host", "/api/v1/host", `{"memory_bytes":34359738368}`, "32.00 GiB"},
		{"metrics", "/api/v1/metrics/latest", latest, "31.0%"},
		{"metrics latest", "/api/v1/metrics/latest", latest, "12.0%"},
		{"metrics range", "/api/v1/metrics/range?range=1h&max_points=300", `{"series":[{"kind":"host","metric":"cpu_utilization","points":[[1798120800000,0.5]]}]}`, "50.0%"},
		{"metrics breakdown", "/api/v1/metrics/breakdown", `{"free_memory_bytes":2147483648}`, "2.00 GiB"},
		{"framework ls", "/api/v1/frameworks", `{"frameworks":[{"framework":"vLLM","state":"ready"}]}`, "可用"},
		{"entry status", "/api/v1/forward", `{"models":[{"model_id":"chat"}]}`, "chat"},
		{"task ls", "/api/v1/tasks", `{"tasks":[` + task + `]}`, "已完成"},
		{"task show download:123", "/api/v1/tasks/download:123", task, "1.00 GiB"},
		{"task wait download:123", "/api/v1/tasks/download:123", task, "已完成"},
		{"api status", settingsPath, settings, "8766"},
		{"api key ls", settingsPath, settings, "看和启停"},
		{"instance logs chatbot -n 10", "/api/v1/instances/chatbot/logs?lines=10&invocation=current", `{"lines":["日志一","日志二"]}`, "日志一\n日志二\n"},
	}
	responses := map[string]string{}
	for _, tc := range cases {
		responses[tc.path] = tc.response
	}
	fakeControl(t, func(w http.ResponseWriter, r *http.Request) {
		if r.Method != "GET" || responses[r.RequestURI] == "" {
			t.Error(r.Method, r.RequestURI)
		}
		io.WriteString(w, responses[r.RequestURI])
	})
	for _, tc := range cases {
		out, stderr := llmon(t, tc.cmd+" --json", 0)
		if !json.Valid([]byte(out)) || strings.TrimSpace(out) != tc.response || stderr != "" {
			t.Errorf("%s: %s %s", tc.cmd, out, stderr)
		}
		out, _ = llmon(t, tc.cmd, 0)
		if !strings.Contains(out, tc.contains) {
			t.Errorf("%s: %s", tc.cmd, out)
		}
	}
}

func TestLLMonFollow(t *testing.T) {
	var n atomic.Int32
	fakeControl(t, func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Query().Get("lines") != "200" {
			t.Error(r.URL)
		}
		switch n.Add(1) {
		case 1:
			io.WriteString(w, `{"invocation_id":"one","lines":["甲","乙"]}`)
		case 2:
			io.WriteString(w, `{"invocation_id":"one","lines":["乙","丙"]}`)
		case 3:
			io.WriteString(w, `{"invocation_id":"two","lines":["丙","丁"]}`)
		default:
			http.Error(w, `{"error":"日志不可用"}`, 503)
		}
	})
	out, stderr := llmon(t, "logs -f chatbot", 5)
	if out != "甲\n乙\n丙\n丙\n丁\n" || stderr != "日志不可用\n" {
		t.Fatal(out, stderr)
	}
}

func TestLLMonKeysAndSettings(t *testing.T) {
	var updates, revokes atomic.Int32
	fakeControl(t, func(w http.ResponseWriter, r *http.Request) {
		switch r.Method + " " + r.URL.Path {
		case "GET " + settingsPath:
			io.WriteString(w, settings)
		case "PUT " + settingsPath:
			var in struct {
				Config struct {
					Enabled   bool
					Port      int
					Addresses []string
				}
			}
			if err := json.NewDecoder(r.Body).Decode(&in); err != nil {
				t.Error(err)
			}
			cfg := in.Config
			if cfg.Enabled != (updates.Add(1) == 1) || cfg.Port != 8766 || strings.Join(cfg.Addresses, ",") != "127.0.0.1,100.64.0.10" {
				t.Error(cfg)
			}
			json.NewEncoder(w).Encode(record{"config": record{"enabled": cfg.Enabled, "port": cfg.Port, "addresses": cfg.Addresses}})
		case "POST " + settingsPath + "/keys":
			var in struct {
				Name, Scope string
				Domains     []string
			}
			if err := json.NewDecoder(r.Body).Decode(&in); err != nil {
				t.Error(err)
			}
			if in.Name != "手机" || in.Scope != "read" || strings.Join(in.Domains, ",") != "a.example.com,b.example.com" {
				t.Error(in)
			}
			io.WriteString(w, `{"secret":"仅供测试"}`)
		case "DELETE " + settingsPath + "/keys/abcd1234":
			revokes.Add(1)
			w.WriteHeader(204)
		default:
			t.Error(r.Method, r.URL)
		}
	})
	llmon(t, "api enable --address 127.0.0.1 --address 100.64.0.10", 0)
	llmon(t, "api disable", 0)
	out, stderr := llmon(t, "api key create --name 手机 --domain a.example.com --domain b.example.com", 0)
	if out != "仅供测试\n" || stderr != "这把密钥只显示这一次\n" {
		t.Fatal(out, stderr)
	}
	llmon(t, "api key revoke 手机 --yes", 0)
	llmon(t, "api key revoke abcd1234 --yes", 0)
	if revokes.Load() != 2 || updates.Load() != 2 {
		t.Error(revokes.Load(), updates.Load())
	}
}

func TestLLMonInstallLink(t *testing.T) {
	for _, existing := range []string{"空", "普通文件", "其他链接", "自己的链接"} {
		t.Run(existing, func(t *testing.T) {
			dir := t.TempDir()
			link := filepath.Join(dir, "llmon")
			var err error
			switch existing {
			case "普通文件":
				err = os.WriteFile(link, []byte("保留"), 0600)
			case "其他链接":
				err = os.Symlink("other", link)
			case "自己的链接":
				err = os.Symlink("local-llm-monitor", link)
			}
			if err != nil {
				t.Fatal(err)
			}
			p, _ := platform.ResolvePathsWithEnv(func(k string) string { return filepath.Join(dir, k) }, dir)
			var out bytes.Buffer
			tool := toolService{paths: p, name: serviceName, manager: &managerStub{}, binary: filepath.Join(dir, "local-llm-monitor"), out: &out}
			if err := tool.install(t.Context(), "alice", true); err != nil {
				t.Fatal(err)
			}
			ours := existing == "空" || existing == "自己的链接"
			if ours {
				if target, err := os.Readlink(link); err != nil || target != "local-llm-monitor" {
					t.Fatal(target, err)
				}
			} else if !strings.Contains(out.String(), "没有覆盖") {
				t.Fatal(out.String())
			}
			if err := tool.uninstall(t.Context(), nil, strings.NewReader("")); err != nil {
				t.Fatal(err)
			}
			switch existing {
			case "普通文件":
				if b, err := os.ReadFile(link); err != nil || string(b) != "保留" {
					t.Fatal(string(b), err)
				}
			case "其他链接":
				if target, err := os.Readlink(link); err != nil || target != "other" {
					t.Fatal(target, err)
				}
			default:
				if _, err := os.Lstat(link); !os.IsNotExist(err) {
					t.Fatal("卸载后还留着 llmon")
				}
			}
		})
	}
}
