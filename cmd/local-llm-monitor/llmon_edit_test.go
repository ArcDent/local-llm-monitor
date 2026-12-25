package main

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"sync/atomic"
	"testing"
	"testing/synctest"
	"time"
)

func TestLLMonExamplesAndSuggestions(t *testing.T) {
	for _, d := range commands {
		if d.run != nil {
			c := cli{op: d.fullName()}
			args := strings.Fields(strings.TrimPrefix(d.example, d.fullName()))
			if len(args) > 0 && args[0] == d.short {
				args = args[1:]
			}
			if !c.parse(d, args) {
				t.Errorf("例子不能解析：%s", d.example)
			}
		}
	}
	for typo, want := range map[string]string{"instnce ls": "instance ls", "instnace set x": "instance set", "framework downlaod": "framework download", "task retri": "task retry", "alrets": "alerts", "strat chatbot": "start"} {
		if _, msg := llmon(t, typo, 2); !strings.Contains(msg, "llmon "+want) {
			t.Error(typo, msg)
		}
	}
}

func TestLLMonChangesNeedTerminal(t *testing.T) {
	fakeControl(t, func(_ http.ResponseWriter, r *http.Request) { t.Errorf("未确认就调用了 %s", r.URL) })
	for _, cmd := range []string{
		"instance set x --autostart=true --restart", "instance delete x", "instance change-port x", "instance rollback x --to 1", "instance rollback x --last-healthy",
		"instance model-id x --add chat --move", "instance model-id x --remove chat", "model dirs --remove /a", "takeover switch a.service",
		"takeover restore takeover:a", "entry disable", "entry restart", "entry adopt x", "task cancel download:1",
	} {
		if out, msg := llmon(t, cmd, 2); out != "" || !strings.Contains(msg, "--yes") {
			t.Error(cmd, out, msg)
		}
	}
}

func checkBody(t *testing.T, r *http.Request, want string) {
	t.Helper()
	var a, b record
	if json.NewDecoder(r.Body).Decode(&a) != nil || json.Unmarshal([]byte(want), &b) != nil || !reflect.DeepEqual(a, b) {
		t.Errorf("%s %s: %v，预期 %s", r.Method, r.URL, a, want)
	}
}

const configJSON = `{"base_revision_id":"rev1","config":{"framework_version_id":"v1","args":[{"flag":"--old","value":"x"},{"flag":"--alias","value":"y"},{"flag":"--keep","value":"[已隐藏]"}],"env":[{"key":"KEEP","value":"[已隐藏]"},{"key":"GPU","value":"2"}]}}`

func TestLLMonSet(t *testing.T) {
	var saves, starts, versions atomic.Int32
	fakeControl(t, func(w http.ResponseWriter, r *http.Request) {
		switch r.Method + " " + r.URL.Path {
		case "GET /api/v1/instances/chatbot/config":
			io.WriteString(w, configJSON)
		case "GET /api/v1/frameworks/v1":
			versions.Add(1)
			io.WriteString(w, `{"params":[{"flag":"--numa-bind-nodes","multiple":true},{"flag":"--switch","aliases":["--flag"],"type":"bool"},{"flag":"--flash-attn","type":"enum"},{"flag":"--alias","repeatable":true,"multiple":false}]}`)
		case "PATCH /api/v1/instances/chatbot/config":
			switch saves.Add(1) {
			case 1:
				checkBody(t, r, `{"base_revision_id":"rev1","config":{"args":[{"flag":"--keep","value":"[已隐藏]"},{"flag":"--alias","value":"a=b=c"},{"flag":"--numa-bind-nodes","values":["0","1"]},{"flag":"--flag","value":""},{"flag":"--flash-attn","value":"true"},{"flag":"--alias","value":"second"}],"env":[{"key":"KEEP","value":"[已隐藏]"},{"key":"GPU","value":"0"},{"key":"A","value":"b=c"}],"autostart":false,"model_path":"/a.gguf"}}`)
			case 2:
				checkBody(t, r, `{"base_revision_id":"rev1","config":{"autostart":true}}`)
			case 3:
				checkBody(t, r, `{"base_revision_id":"rev1","config":{"args":[]}}`)
			}
			io.WriteString(w, runningInstance)
		case "POST /api/v1/instances/chatbot/restart":
			starts.Add(1)
			checkBody(t, r, `{"invocation_id":"batch123","base_revision_id":"r18"}`)
			io.WriteString(w, strings.Replace(runningInstance, "batch123", "new", 1))
		default:
			t.Error(r.Method, r.URL)
		}
	})
	out, _ := llmon(t, "instance set chatbot --arg --alias=a=b=c --arg --numa-bind-nodes=0 --arg --flag=true --arg --numa-bind-nodes=1 --arg --flash-attn=true --arg --alias=second --unset --old --env GPU=0 --env A=b=c --autostart=false --model-path /a.gguf --json", 0)
	if out != runningInstance+"\n" {
		t.Fatal(out)
	}
	llmon(t, "instance set chatbot --autostart=true --restart --yes", 0)
	llmon(t, "instance set chatbot --unset --keep --unset --old --unset --alias", 0)
	for args, want := range map[string]string{"": "请写要改什么，用法见 llmon instance set --help", " --unset --nope": "配置里没有 --nope"} {
		if _, msg := llmon(t, "instance set chatbot"+args, 2); msg != want+"\n" {
			t.Error(msg)
		}
	}
	for _, bad := range []string{"--arg --foo", "--env NOVALUE", "--autostart=oops"} {
		llmon(t, "instance set chatbot "+bad, 2)
	}
	if saves.Load() != 3 || starts.Load() != 1 || versions.Load() != 1 {
		t.Error(saves.Load(), starts.Load(), versions.Load())
	}
}

func TestLLMonRevisionConflict(t *testing.T) {
	var requests atomic.Int32
	fakeControl(t, func(w http.ResponseWriter, r *http.Request) {
		switch requests.Add(1) {
		case 1, 4:
			io.WriteString(w, configJSON)
		case 2, 5:
			io.WriteString(w, `{"params":[]}`)
		case 6:
			io.WriteString(w, runningInstance)
		case 3, 7:
			http.Error(w, `{"code":"revision_conflict","error":"修订不一致"}`, 409)
		default:
			t.Error("发生冲突后仍在请求", r.URL)
		}
	})
	for _, count := range []int32{3, 7} {
		out, msg := llmon(t, "instance set chatbot --arg --ctx-size=500 --restart --yes", 4)
		if out != "" || msg != "配置刚被别处改过，请重新运行\n" || requests.Load() != count {
			t.Fatal(out, msg)
		}
	}
}

func TestLLMonCreate(t *testing.T) {
	var warning atomic.Bool
	fakeControl(t, func(w http.ResponseWriter, r *http.Request) {
		if r.Method != "POST" || r.URL.Path != "/api/v1/instances" {
			t.Error(r.Method, r.URL)
		}
		if warning.Load() {
			var body record
			if json.NewDecoder(r.Body).Decode(&body) != nil || body["ignore_resource_warning"] != true {
				http.Error(w, `{"code":"resource_changed","error":"显存不足"}`, 409)
				return
			}
		} else {
			checkBody(t, r, `{"config":{"name":"chatbot"},"model_ids":["a","b"]}`)
		}
		io.WriteString(w, runningInstance)
	})
	file := filepath.Join(t.TempDir(), "create.json")
	for content, args := range map[string]string{`{"name":"chatbot"}`: " --model-id a --model-id b", `{"config":{"name":"chatbot"},"model_ids":["a"]}`: " --model-id b", `{"config":{"name":"chatbot"},"model_ids":["a","b"]}`: ""} {
		if err := os.WriteFile(file, []byte(content), 0600); err != nil {
			t.Fatal(err)
		}
		out, _ := llmon(t, "instance create --no-wait --file "+file+args+" --json", 0)
		if out != runningInstance+"\n" {
			t.Fatal(out)
		}
	}
	warning.Store(true)
	if _, msg := llmon(t, "instance create --file "+file, 4); msg != "显存不足\n确认没问题就加 --ignore-resource-warning 再运行一次\n" {
		t.Error(msg)
	}
	llmon(t, "instance create --file "+file+" --ignore-resource-warning", 0)
	warning.Store(false)
	if err := os.WriteFile(file, []byte("{\n\n bad}"), 0600); err != nil {
		t.Fatal(err)
	}
	if _, msg := llmon(t, "instance create --file "+file, 2); !strings.Contains(msg, "第 3 行") {
		t.Fatal(msg)
	}
	old := os.Stdin
	defer func() { os.Stdin = old }()
	in, w := pipe(t)
	defer in.Close()
	io.WriteString(w, `{"name":"chatbot"}`)
	w.Close()
	os.Stdin = in
	if err := command(t.Context(), strings.Fields("instance create --file - --model-id a --model-id b")); err != nil {
		t.Fatal(err)
	}
}

func TestLLMonInterruptTask(t *testing.T) {
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	fakeControl(t, func(w http.ResponseWriter, r *http.Request) {
		switch r.Method + " " + r.URL.Path {
		case "POST /api/v1/frameworks/downloads":
			io.WriteString(w, `{"id":"download:77","state":"running","step":"正在下载"}`)
		case "GET /api/v1/tasks/download:77":
			cancel()
			<-r.Context().Done()
		default:
			t.Error(r.Method, r.URL)
		}
	})
	err := command(ctx, strings.Fields("framework download vllm 0.35.0"))
	if err == nil || !strings.Contains(err.Error(), "llmon task show download:77") {
		t.Fatal(err)
	}
}

func TestLLMonChangeRequests(t *testing.T) {
	const task = `{"id":"takeover:1","state":"done","extra":"原样<&>","counter":9007199254740993}`
	fakeControl(t, func(w http.ResponseWriter, r *http.Request) {
		switch r.Method + " " + r.RequestURI {
		case "GET /api/v1/instances/chatbot":
			io.WriteString(w, runningInstance)
			return
		case "GET /api/v1/instances/chatbot/revisions":
			io.WriteString(w, `{"revisions":[{"id":"prior","number":2}]}`)
			return
		case "GET /api/v1/forward":
			io.WriteString(w, `{"models":[{"model_id":"MOVE","instance_id":"from","instance_name":"old"}]}`)
			return
		case "PUT /api/v1/instances/chatbot/model-ids":
			checkBody(t, r, `{"base_model_ids":["chat","qwen"],"model_ids":["chat","move"],"move":{"move":"from"}}`)
		case "POST /api/v1/forward/adopt":
			checkBody(t, r, `{"instance":"i1","base_revision_id":"r18","model_ids":["chat","qwen"]}`)
		case "POST /api/v1/instances/chatbot/rollback":
			checkBody(t, r, `{"base_revision_id":"r18","revision_id":"prior"}`)
		case "POST /api/v1/instances/chatbot/change-port":
			checkBody(t, r, `{"start":false}`)
		case "POST /api/v1/takeover/preview":
			checkBody(t, r, `{"unit_name":"old.service"}`)
			io.WriteString(w, `{"preview_id":"p","ignored":["TimeoutStopSec"]}`)
			return
		case "POST /api/v1/takeover/switch":
			checkBody(t, r, `{"preview_id":"p","accept_differences":true}`)
		case "PUT /api/v1/settings/gpus":
			checkBody(t, r, `{"id":"a","note":"","monitored":false}`)
		case "DELETE /api/v1/instances/chatbot?base_revision_id=r18":
			w.WriteHeader(204)
			return
		default:
			t.Error(r.Method, r.URL)
		}
		fmt.Fprintln(w, task)
	})
	for _, cmd := range []string{"instance model-id chatbot --remove qwen --add move --move --yes", "entry adopt chatbot --yes", "instance rollback chatbot --to 2 --yes", "instance change-port chatbot --no-start", "takeover switch old.service --yes", "gpu set a --note= --monitored=false"} {
		out, msg := llmon(t, cmd+" --json", 0)
		if out != task+"\n" || strings.HasPrefix(cmd, "takeover") && !strings.Contains(msg, "TimeoutStopSec") {
			t.Error(cmd, out, msg)
		}
	}
	if out, _ := llmon(t, "instance delete chatbot --yes --json", 0); out != "" {
		t.Error(out)
	}
	if _, msg := llmon(t, "instance rollback chatbot --to 999 --yes", 1); msg != "没有修订 999，请运行 llmon instance revisions chatbot 查看\n" {
		t.Error(msg)
	}
}

func TestLLMonDownloadAndPrepare(t *testing.T) {
	const queued = `{"id":"download:42","state":"queued","step":"等待安装"}`
	const done = `{"id":"download:42","state":"done","step":"已装好并登记"}`
	fakeControl(t, func(w http.ResponseWriter, r *http.Request) {
		switch r.Method + " " + r.RequestURI {
		case "GET /api/v1/frameworks/releases?framework=llama.cpp":
			io.WriteString(w, `{"releases":[{"tag":"b1","assets":[{"id":1,"installable":true},{"id":2,"installable":true,"recommended":true}]}]}`)
		case "POST /api/v1/frameworks/downloads":
			checkBody(t, r, `{"framework":"llama.cpp","tag":"b1","asset_id":2}`)
			io.WriteString(w, queued)
		case "GET /api/v1/tasks/download:42":
			io.WriteString(w, done)
		case "GET /api/v1/frameworks":
			io.WriteString(w, `{"frameworks":[{"framework":"strata","state":"ready","id":"s1"}]}`)
		case "GET /api/v1/strata/models?framework_version_id=s1":
			io.WriteString(w, `{"families":[{"id":"glimmer","models":[{"id":"bf16"}]}]}`)
		case "POST /api/v1/strata/prepare":
			checkBody(t, r, `{"framework_version_id":"s1","family":"glimmer","model":"bf16","target_dir":"/srv/models","mirror":"official"}`)
			io.WriteString(w, `{"id":"prepare:1","state":"done"}`)
		default:
			t.Error(r.Method, r.URL)
		}
	})
	cmd := "framework download llama.cpp b1 --json"
	if out, msg := llmon(t, cmd+" --no-wait", 0); out != queued+"\n" || msg != "" {
		t.Error(out, msg)
	}
	if out, msg := llmon(t, cmd, 0); out != done+"\n" || !strings.Contains(msg, "等待安装") {
		t.Error(out, msg)
	}
	if out, _ := llmon(t, "strata models", 0); !strings.Contains(out, "bf16") {
		t.Error(out)
	}
	llmon(t, "strata prepare --framework s1 --family glimmer --model bf16 --target-dir /srv/models", 0)
}

func TestLLMonRestartWarning(t *testing.T) {
	const warning = "重启没有成功，仍在运行原来的进程：停止超时"
	var requests atomic.Int32
	fakeControl(t, func(w http.ResponseWriter, r *http.Request) {
		text := "原有提示"
		switch requests.Add(1) {
		case 1, 2:
		case 3:
			text = warning
		default:
			t.Error("收到重启失败提示后仍在等待")
			io.WriteString(w, `{"state":"stopped"}`)
			return
		}
		io.WriteString(w, strings.Replace(runningInstance, `"start_warning":""`, `"start_warning":"`+text+`"`, 1))
	})
	if _, msg := llmon(t, "restart chatbot --yes", 1); !strings.Contains(msg, warning) || requests.Load() != 3 {
		t.Fatal(msg)
	}
}

func TestLLMonWaitForNewInvocation(t *testing.T) {
	var restarting atomic.Bool
	fakeControl(t, func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == "POST":
			restarting.Store(true)
		case r.Method == "GET" && restarting.Swap(false):
			io.WriteString(w, strings.Replace(runningInstance, "batch123", "next", 1))
			return
		case strings.HasSuffix(r.URL.Path, "/config") && r.Method == "GET":
			io.WriteString(w, configJSON)
			return
		}
		io.WriteString(w, runningInstance)
	})
	for _, cmd := range []string{"restart chatbot", "instance change-port chatbot", "instance set chatbot --autostart=false --restart", "instance rollback chatbot --last-healthy"} {
		_, msg := llmon(t, cmd+" --yes", 0)
		if restarting.Load() || msg != "chatbot 重启中\nchatbot 运行中\n" {
			t.Fatal(cmd, msg)
		}
	}
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	c := cli{ctx: ctx, id: "x", op: "instance start", timeout: time.Minute}
	err := c.waitInstance(&response{record: record{"state": "starting"}}, nil)
	if err == nil || err.Error() != "已停止等待，没有取消。继续查看请运行 llmon show x" {
		t.Error(err)
	}
}

func TestLLMonEntry(t *testing.T) {
	const ready = `{"state":"listening","listen":"127.0.0.1:8000"}`
	steps := []struct{ method, body, result string }{
		{"GET", "", `{"suggested_listen":"127.0.0.1:8000"}`},
		{"PUT", `{"enabled":true,"listen":"127.0.0.1:8000"}`, `{"state":"starting"}`},
		{"GET", "", ready}, {"GET", "", ready}, {"PUT", `{"enabled":true}`, ready},
		{"PUT", `{"enabled":true,"listen":"127.0.0.1:8001"}`, ready},
		{"POST", "", `{"state":"waiting"}`}, {"GET", "", `{"state":"error","reason":"端口被占"}`}, {"GET", "", `{}`},
	}
	var calls atomic.Int32
	fakeControl(t, func(w http.ResponseWriter, r *http.Request) {
		step := steps[calls.Add(1)-1]
		if r.Method != step.method {
			t.Error(r.Method, step.method)
		}
		if step.body != "" {
			checkBody(t, r, step.body)
		}
		io.WriteString(w, step.result)
	})
	if out, _ := llmon(t, "entry enable --json", 0); out != ready+"\n" {
		t.Error(out)
	}
	llmon(t, "entry enable", 0)
	llmon(t, "entry enable --listen 127.0.0.1:8001", 0)
	if out, _ := llmon(t, "entry restart --yes", 1); !strings.Contains(out, "端口被占") {
		t.Error(out)
	}
	if _, msg := llmon(t, "entry enable", 2); !strings.Contains(msg, "--listen") {
		t.Error(msg)
	}
	done := make(chan struct{})
	fakeControl(t, func(_ http.ResponseWriter, r *http.Request) {
		io.Copy(io.Discard, r.Body)
		select {
		case <-r.Context().Done():
		case <-done:
		}
	})
	t.Cleanup(func() { close(done) })
	for _, cmd := range []string{"entry restart --yes", "entry enable --listen 127.0.0.1:8000"} {
		ctx, cancel := context.WithTimeout(t.Context(), 30*time.Millisecond)
		err := command(ctx, strings.Fields(cmd))
		cancel()
		if e, ok := err.(cliError); !ok || e.code != 5 || !strings.Contains(e.message, "操作可能还在进行") {
			t.Errorf("%s 超时返回 %v", cmd, err)
		}
	}
	synctest.Test(t, func(t *testing.T) {
		c := cli{ctx: t.Context()}
		c.tr.DialContext = func(context.Context, string, string) (net.Conn, error) {
			client, server := net.Pipe()
			go func() {
				defer server.Close()
				io.Copy(io.Discard, server)
			}()
			return client, nil
		}
		defer c.tr.CloseIdleConnections()
		err := c.waitEntry("POST", "/api/v1/forward/restart", nil)
		if e, ok := err.(cliError); !ok || e.code != 5 || !strings.Contains(e.message, "操作可能还在进行") {
			t.Fatal(err)
		}
	})
}
