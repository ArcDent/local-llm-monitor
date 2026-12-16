package takeover

import (
	"encoding/json"
	"fmt"
	"net/http"
	"os"
	"reflect"
	"slices"
	"strings"
	"testing"

	"local-llm-monitor/internal/framework"
	"local-llm-monitor/internal/testutil"
	"local-llm-monitor/internal/testutil/fakellama"
)

func fakeBinary(t *testing.T, root string) {
	help, err := testutil.LoadFixture("llama-b12977-help.txt")
	check(t, err)
	write(t, root+"/llama-server", "#!/bin/sh\ncat <<'END'\n"+string(help)+"\n--image-min-tokens N\n--control-vector-layer-range START END    layers\n--custom\nEND\n")
	check(t, os.Chmod(root+"/llama-server", 0700))
}

func TestPreview(t *testing.T) {
	sample, err := testutil.LoadFixture("models.ini")
	check(t, err)
	ini, err := ParseModelsINI(sample)
	check(t, err)
	if len(ini.Global) != 5 || len(ini.Models["chatbot"]) != 8 {
		t.Fatal(ini)
	}
	if _, err := ParseModelsINI([]byte("model=oops")); err == nil {
		t.Fatal("接受无段名配置")
	}
	d := fixture(t)
	root := d.ProcRoot
	fakeBinary(t, root)
	for _, name := range []string{"m", "vision", "key"} {
		write(t, root+"/"+name, "fixture")
	}
	write(t, root+"/preset", "[*]\nctx-size = 32\nmetrics = true\nload-on-startup = true\n[chatbot]\nmodel=m\nmmproj=vision\nctx-size=64\nparallel=2\nload-on-startup = true\n")
	proc(t, d, 20, 1, "old.service",
		[]string{"--models-preset", "preset", "--port", "9000", "--api-key-file", "key", "-c", "128", "--custom"},
		[]string{"EXTRA=" + root + "/real path", "UNRELATED=not-for-export", "LD_LIBRARY_PATH=" + root})
	actual := []string{"--host", "127.0.0.1", "--port", "4444", "--api-key", "hidden", "--alias", "private",
		"-m", "m", "--mmproj", "vision", "--metrics", "-c", "128", "-np", "2", "--custom"}
	proc(t, d, 21, 20, "old.service", actual, nil)
	d.Transport = serve(fakellama.NewServer(fakellama.Config{Model: "chatbot", Args: actual}))
	m := d.Manager.(*manager)
	u := m.units["old.service"]
	listener(t, d, u.ControlGroup, 20)
	write(t, root+"/net/tcp", strings.Replace(row("0100007F", 123), ":2008", ":2328", 1))
	u.DropInPaths = []string{root + "/a", root + "/b"}
	m.units[u.Name] = u
	write(t, u.FragmentPath, "[Unit]\nDescription=Chatbot LLM Service\nDocumentation=https://example.org\nDocumentation=man:llama-server(1)\nStartLimitIntervalSec=1min\nStartLimitBurst=3\n[Service]\nWorkingDirectory=%h\nExecStart=%h/llama-server\nRestart=on-failure\nRestartSec=1\n")
	write(t, root+"/a", "[Service]\nRestartSec=4s\nEnvironment=\"EXTRA=%h/real path\"\n")
	write(t, root+"/b", "[Service]\nUMask=0027\n")
	list, err := NewDiscoverer(d).Scan(t.Context())
	check(t, err)
	preview := func() TakeoverPreview {
		t.Helper()
		v, err := BuildPreview(t.Context(), list[0], PreviewDeps{DiscoverDeps: d})
		check(t, err)
		return v
	}
	write(t, root+"/20/status", fmt.Sprintf("Uid:\t%d\nUmask:\t0022\n", os.Getuid()))
	write(t, root+"/b", "")
	if preview().Config.RestartPolicy.UMask != "0022" {
		t.Error("未保留生效的权限掩码")
	}
	write(t, root+"/b", "[Service]\nUMask=0027\n")
	v := preview()
	c := v.Config
	if !v.Equivalent || len(v.ExternalFieldChecks) != 4 || len(v.ModelArgDiffs) != 0 ||
		len(v.IgnoredDirectives) != 0 || c.Description != "Chatbot LLM Service" ||
		!slices.Equal(c.Documentation, []string{"https://example.org", "man:llama-server(1)"}) ||
		c.ModelPath != root+"/m" || c.WorkingDir != root ||
		c.APIKeyFile != root+"/key" || c.ListenPort != 9000 || len(c.Env) != 1 || c.Env[0].Value != root+"/real path" ||
		c.RestartPolicy.RestartSec != 4 || c.RestartPolicy.StartLimitIntervalSec != 60 || c.RestartPolicy.UMask != "0027" {
		t.Fatalf("预览不等价 %+v", v)
	}
	b, _ := json.Marshal(v)
	for _, s := range []string{"hidden", "not-for-export", "--models-preset", "%h"} {
		if strings.Contains(string(b), s) {
			t.Fatal("预览泄露了不应复制的字段")
		}
	}
	write(t, root+"/preset", "[chatbot]\nmodel=m\nmmproj=vision\nparallel=1\nmetrics=true\n")
	v = preview()
	if v.Equivalent || len(v.ModelArgDiffs) != 2 || v.ModelArgDiffs[0].Flag != "--parallel" {
		t.Fatal(v.ModelArgDiffs)
	}
	write(t, root+"/b", "[Service]\nNoNewPrivileges=yes\nExecStartPre=/bin/true\nEnvironmentFile=/etc/demo\nProtectSystem=strict\nMemoryMax=10M\n")
	write(t, root+"/preset", "[chatbot]\nmodel=absent\nunsupported=1\n")
	v = preview()
	for _, k := range []string{"NoNewPrivileges", "ExecStartPre", "EnvironmentFile", "ProtectSystem", "MemoryMax", "--unsupported", "absent"} {
		if !strings.Contains(strings.Join(v.Blockers, ","), k) {
			t.Fatalf("缺 %s: %v", k, v.Blockers)
		}
	}
}

func TestPreviewDependenciesDefaultsAndPortValidation(t *testing.T) {
	d := direct(t, "--host", "localhost")
	s := NewSwitcher(d)
	ctx := t.Context()
	preview := func() TakeoverPreview { p, e := s.CreateProposal(ctx, oldUnit); check(t, e); return p.Preview }
	write(t, d.ProcRoot+"/override", "After=custom.service\nAfter=network-online.target\nWantedBy=multi-user.target\nWantedBy=default.target\n")
	v := preview()
	blocked := strings.Join(v.Blockers, " ")
	if !strings.Contains(blocked, "After") || !strings.Contains(blocked, "WantedBy") {
		t.Fatal(v.Blockers)
	}
	write(t, d.ProcRoot+"/override", "After=custom.service\nAfter=\nAfter=network-online.target network-online.target\nWantedBy=other.target\nWantedBy=\nWantedBy=default.target\n")
	v = preview()
	notes := strings.Join(v.IgnoredDirectives, " ")
	if v.Equivalent || len(v.Blockers) != 0 || !strings.Contains(notes, "Restart=on-failure") || !strings.Contains(notes, "StartLimitBurst=10") || !strings.Contains(notes, "StartLimitIntervalSec=300") {
		t.Fatal(v.Blockers, notes)
	}
	check(t, os.Remove(d.ProcRoot+"/net/tcp"))
	if len(preview().Blockers) == 0 {
		t.Fatal("缺少监听表未阻断")
	}
	d = direct(t, "--host", "unknown.example")
	s = NewSwitcher(d)
	if len(preview().Blockers) == 0 {
		t.Fatal("无法解析的监听地址未阻断")
	}
}

func TestPreviewTimeoutStopFailureModeAndPresetOnlyKeys(t *testing.T) {
	d := direct(t)
	s := NewSwitcher(d)
	ctx := t.Context()
	preview := func() TakeoverPreview { p, e := s.CreateProposal(ctx, oldUnit); check(t, e); return p.Preview }

	write(t, d.ProcRoot+"/override", "[Unit]\nDescription=Orig Service\nDocumentation=https://example.org/a\nDocumentation=https://example.org/b\n[Service]\nRestart=on-failure\nStartLimitIntervalSec=300\nStartLimitBurst=10\nTimeoutStopFailureMode=terminate\n")
	v := preview()
	if !v.Equivalent || len(v.Blockers) != 0 || len(v.IgnoredDirectives) != 0 {
		t.Fatalf("terminate 应静默忽略并保持等价: %+v", v)
	}
	if v.Config.Description != "Orig Service" || !slices.Equal(v.Config.Documentation, []string{"https://example.org/a", "https://example.org/b"}) {
		t.Fatalf("未保留 Description/Documentation: %+v", v.Config)
	}
	write(t, d.ProcRoot+"/override", "[Unit]\nDescription=%u\nDocumentation=file:%h/manual\n")
	if blocked := strings.Join(preview().Blockers, " "); !strings.Contains(blocked, "Description") || !strings.Contains(blocked, "Documentation") {
		t.Fatal("未识别需要 systemd 展开的说明符", blocked)
	}

	for _, mode := range []string{"abort", "kill"} {
		write(t, d.ProcRoot+"/override", "[Service]\nRestart=on-failure\nStartLimitIntervalSec=300\nStartLimitBurst=10\nTimeoutStopFailureMode="+mode+"\n")
		v = preview()
		notes := strings.Join(v.IgnoredDirectives, " ")
		if v.Equivalent || len(v.Blockers) != 0 || !strings.Contains(notes, "TimeoutStopFailureMode="+mode) {
			t.Fatalf("%s 应在预览提示且取消等价: blockers=%v notes=%q eq=%v", mode, v.Blockers, notes, v.Equivalent)
		}
	}

	write(t, d.ProcRoot+"/override", "[Service]\nRestart=on-failure\nStartLimitIntervalSec=300\nStartLimitBurst=10\nTimeoutStopFailureMode=bogus\n")
	v = preview()
	if !strings.Contains(strings.Join(v.Blockers, ","), "TimeoutStopFailureMode") {
		t.Fatalf("非法 TimeoutStopFailureMode 未阻断: %v", v.Blockers)
	}

	// 验证接管切换写出的托管单元保留原文并给 Description 加上托管标注。
	mach, _ := setup(t, false)
	write(t, mach.d.ProcRoot+"/override", "[Unit]\nDescription=GPU 100%%\nDocumentation=https://example.com/a%%20b\nDocumentation=https://example.org/b\n[Service]\nRestart=on-failure\nStartLimitIntervalSec=300\nStartLimitBurst=10\n")
	sw := NewSwitcher(mach.d)
	p, err := sw.CreateProposal(ctx, oldUnit)
	check(t, err)
	j, err := sw.StartSwitch(ctx, ConfirmRequest{ProposalID: p.ID, HealthTimeoutSec: 5})
	check(t, err)
	if j.State != "completed" {
		t.Fatalf("切换未完成: %+v", j)
	}
	unitBytes, err := os.ReadFile(mach.d.ProcRoot + "/" + j.TargetUnit)
	check(t, err)
	unitText := string(unitBytes)
	for _, want := range []string{
		"Description=GPU 100%% (managed by local-llm-monitor)\n",
		"Documentation=https://example.com/a%%20b\n",
		"Documentation=https://example.org/b\n",
	} {
		if !strings.Contains(unitText, want) {
			t.Fatalf("托管单元缺少 %q:\n%s", want, unitText)
		}
	}
	saved, err := mach.d.Instances.Get(ctx, j.InstanceID)
	check(t, err)
	if saved.Config.Description != "GPU 100%" || !slices.Equal(saved.Config.Documentation, []string{"https://example.com/a%20b", "https://example.org/b"}) {
		t.Fatalf("入库实例未保留 Description/Documentation: %+v", saved.Config)
	}

	// 验证 models.ini 里的 load-on-startup 标为预设专用键并在展开时跳过。
	ini, err := ParseModelsINI([]byte("[*]\nload-on-startup = true\nmetrics = true\n[chatbot]\nmodel = m\nload-on-startup = false\nparallel = 2\n"))
	check(t, err)
	for _, list := range [][]string{
		flagNames(ini.Global), flagNames(ini.Models["chatbot"]),
	} {
		if slices.Contains(list, "--load-on-startup") {
			t.Fatalf("load-on-startup 不应展开成命令行参数: %v", list)
		}
	}
	if !slices.Equal(flagNames(ini.Global), []string{"--metrics"}) || !slices.Equal(flagNames(ini.Models["chatbot"]), []string{"--model", "--parallel"}) {
		t.Fatalf("预设展开结果异常: %+v", ini)
	}
}

func flagNames(a args) []string {
	out := make([]string, 0, len(a))
	for _, item := range a {
		out = append(out, item.Flag)
	}
	return out
}

func TestModelsINIBooleanFlags(t *testing.T) {
	for _, tc := range []struct{ line, want string }{
		{"warmup=true", "--warmup"}, {"warmup=false", "--no-warmup"},
		{"warmup=off", "--no-warmup"}, {"warmup=enabled", "--warmup"},
		{"no-warmup=true", "--no-warmup"}, {"no-warmup=false", "--warmup"},
		{"warmup=on", "--warmup"}, {"warmup=disabled", "--no-warmup"},
		{"warmup=yes", "--warmup"}, {"warmup=no", "--no-warmup"},
		{"warmup=1", "--warmup"}, {"warmup=0", "--no-warmup"},
		{"nkvo=false", "--kv-offload"}, {"no-ui=true", "--no-ui"},
	} {
		ini, err := ParseModelsINI([]byte("[demo]\n" + tc.line))
		if err != nil || !reflect.DeepEqual(ini.Models["demo"], args{{Flag: tc.want}}) {
			t.Errorf("%s 解析为 %v，期望 %s，错误 %v", tc.line, ini.Models["demo"], tc.want, err)
		}
	}
	var ver framework.FrameworkVersion
	ver.Capabilities = map[string]framework.ParamDef{"--ui": {}, "--no-ui": {}}
	if supportedFlag(ver, "--webui") != "--ui" || supportedFlag(ver, "--no-webui") != "--no-ui" {
		t.Fatal("未按框架版本选择相同含义的布尔开关")
	}
}

func TestPreviewPresetLogColors(t *testing.T) {
	for _, tc := range []struct {
		value, help, blocker string
		actual               []string
	}{
		{"true", "", "", []string{"--log-colors"}},
		{"false", "", "", nil},
		{"auto", "", "目标框架版本的 --log-colors 为无值开关，无法无损还原预设值 auto", nil},
		{"auto", " [on|off|auto]", "", []string{"--log-colors", "auto"}},
		{"invalid", " [on|off|auto]", "--log-colors", nil},
	} {
		t.Run(tc.value+tc.help, func(t *testing.T) {
			d := direct(t, "--models-preset", "preset")
			root, ctx := d.ProcRoot, t.Context()
			write(t, root+"/llama-server", "#!/bin/sh\ncat <<'EOF'\nversion: 6000\n--model FILE\n--host HOST\n--port PORT\n--alias NAME\n--api-key-file FILE\n--log-colors"+tc.help+"    log colors\nEOF\n")
			write(t, root+"/override", "Restart=on-failure\nStartLimitIntervalSec=300\nStartLimitBurst=10\n")
			write(t, root+"/preset", "[*]\nlog-colors=true\n[demo]\nmodel=m\nlog-colors="+tc.value+"\n")
			d.Transport = serve(fakellama.NewServer(fakellama.Config{Model: "demo", Args: append([]string{"-m", "m"}, tc.actual...)}))
			if tc.value == "false" || tc.help != "" {
				_, err := d.Registry.Register(ctx, root+"/llama-server", []string{root})
				check(t, err)
			}
			s := NewSwitcher(d)
			p, err := s.CreateProposal(ctx, oldUnit)
			check(t, err)
			v := p.Preview
			if tc.blocker != "" {
				if !strings.Contains(strings.Join(v.Blockers, " "), tc.blocker) {
					t.Fatal(v.Blockers)
				}
				return
			}
			if !v.Equivalent || slices.Contains(flagNames(v.Config.Args), "--log-colors") != (len(tc.actual) > 0) {
				t.Fatal(v.Config.Args, v.ModelArgDiffs, v.Blockers)
			}
			_, err = s.VerifyAndCommitProposal(ctx, ConfirmRequest{ProposalID: p.ID})
			check(t, err)
		})
	}
}

func TestUnitLiteralPercent(t *testing.T) {
	path := t.TempDir() + "/example.service"
	for _, tc := range []struct{ raw, want string }{
		{"GPU 100%%", "GPU 100%"}, {"GPU 100%", "GPU 100%"},
		{"GPU 100% ready", "GPU 100% ready"}, {"GPU %%%", "GPU %%"},
		{"GPU %%h", "GPU %h"}, {"GPU %h", ""}, {"GPU %%%h", ""},
	} {
		write(t, path, "[Unit]\nDescription="+tc.raw+"\nDocumentation="+tc.raw+"\n")
		var v TakeoverPreview
		v.auditUnit(process{}, []string{path})
		if tc.want == "" {
			if len(v.Blockers) != 2 {
				t.Errorf("%q 未阻断两个字段的说明符: %v", tc.raw, v.Blockers)
			}
		} else if len(v.Blockers) != 0 || v.Config.Description != tc.want || !slices.Equal(v.Config.Documentation, []string{tc.want}) {
			t.Errorf("%q 未按字面还原: %+v", tc.raw, v)
		}
	}
}

func TestPreviewKeepsLegacyFlags(t *testing.T) {
	d := direct(t, "--model-draft", "draft", "--threads-draft=4", "--draft-p-min", "0.1")
	write(t, d.ProcRoot+"/draft", "")
	write(t, d.ProcRoot+"/llama-server", `#!/bin/sh
cat <<'END'
version: 1234
--model FILE
--host HOST
--port PORT
--alias NAME
--api-key-file FILE
--model-draft FILE
--threads-draft N
--draft-p-min P
END
`)
	s := NewSwitcher(d)
	p, err := s.CreateProposal(t.Context(), oldUnit)
	check(t, err)
	if len(p.Preview.Blockers) != 0 {
		t.Fatal(p.Preview.Blockers)
	}
	v, err := s.VerifyAndCommitProposal(t.Context(), ConfirmRequest{ProposalID: p.ID})
	check(t, err)
	want := args{{Flag: "--model-draft", Value: "draft"}, {Flag: "--threads-draft", Value: "4"}, {Flag: "--draft-p-min", Value: "0.1"}, {Flag: "--alias", Value: "demo"}}
	if !reflect.DeepEqual(v.Config.Args, want) || v.Config.ModelPath != d.ProcRoot+"/m" {
		t.Fatal(v.Config)
	}
}

func TestPreviewBlocksUnsupportedArguments(t *testing.T) {
	d := direct(t, "--api-prefix=/demo", "--ssl-key-file", "key", "--ssl-cert-file", "cert", "--control-vector-layer-range", "2", "15", "--metrics")
	write(t, d.ProcRoot+"/cert", "")
	s := NewSwitcher(d)
	p, err := s.CreateProposal(t.Context(), oldUnit)
	check(t, err)
	blocked := strings.Join(p.Preview.Blockers, " ")
	for _, flag := range []string{"--api-prefix", "--ssl-key-file", "--ssl-cert-file"} {
		if !strings.Contains(blocked, "接管暂不支持 "+flag) {
			t.Errorf("未明确阻断 %s: %s", flag, blocked)
		}
	}
	const flag = "--control-vector-layer-range"
	if a := p.Preview.Config.Args; strings.Contains(blocked, flag) || !slices.Equal(argument(a, flag).Values, []string{"2", "15"}) || !slices.Contains(flagNames(a), "--metrics") {
		t.Fatal(a, blocked)
	}
	if _, err := s.VerifyAndCommitProposal(t.Context(), ConfirmRequest{ProposalID: p.ID, ConfirmDiffs: true}); err == nil {
		t.Fatal("确认差异不应放行不支持的参数")
	}
}

func TestPreviewAndSwitchLayerRange(t *testing.T) {
	const flag = "--control-vector-layer-range"
	m, _ := setup(t, false)
	root, ctx := m.d.ProcRoot, t.Context()
	write(t, root+"/10/cmdline", "llama-server\x00--models-preset\x00preset\x00--port\x008200\x00--api-key-file\x00key\x00"+flag+"\x002\x0018\x00")
	write(t, root+"/preset", "[demo]\nmodel=m\n")
	write(t, root+"/override", "Restart=on-failure\nStartLimitIntervalSec=300\nStartLimitBurst=10\n")
	s := NewSwitcher(m.d)
	preview := func(rest ...string) Proposal {
		models := serve(fakellama.NewServer(fakellama.Config{Model: "demo", Args: append([]string{"-m", "m", flag, "2"}, rest...)}))
		s.Transport = transport(func(r *http.Request) (*http.Response, error) {
			if r.URL.Path == "/models" {
				return models(r)
			}
			return m.RoundTrip(r)
		})
		p, err := s.CreateProposal(ctx, oldUnit)
		check(t, err)
		return p
	}
	if v := preview("15").Preview; len(v.ModelArgDiffs) != 1 || v.ModelArgDiffs[0].Flag != flag || !strings.Contains(v.ModelArgDiffs[0].Actual, "15") {
		t.Fatal(v.ModelArgDiffs, v.Blockers)
	}
	if v := preview(flag, "18").Preview; len(v.ModelArgDiffs) != 1 {
		t.Fatal("两次各缺一个层号不等于一组完整层号", v.ModelArgDiffs)
	}
	p := preview("18")
	if !p.Preview.Equivalent {
		t.Fatal(p.Preview.ModelArgDiffs, p.Preview.Blockers)
	}
	j, err := s.StartSwitch(ctx, ConfirmRequest{ProposalID: p.ID, HealthTimeoutSec: 2})
	check(t, err)
	argv := m.units[j.TargetUnit].ExecStart[0]
	if n := slices.Index(argv, flag); n < 0 || n+2 >= len(argv) || !slices.Equal(argv[n+1:n+3], []string{"2", "18"}) {
		t.Fatal(argv)
	}
}

func TestPreviewBlocksUnsupportedEnvironment(t *testing.T) {
	d := direct(t)
	write(t, d.ProcRoot+"/override", `[Service]
Environment=LLAMA_ARG_API_PREFIX=/llm "LLAMA_ARG_SSL_CERT_FILE=/etc/cert.pem"
Environment=LLAMA_ARG_CONTROL_VECTOR_LAYER_RANGE="1 2"
`)
	write(t, d.ProcRoot+"/10/environ", "LLAMA_ARG_API_PREFIX=/llm\x00LLAMA_ARG_SSL_CERT_FILE=/etc/cert.pem\x00LLAMA_ARG_SSL_KEY_FILE=/etc/key.pem\x00LLAMA_ARG_CONTROL_VECTOR_LAYER_RANGE=\x00")
	s := NewSwitcher(d)
	p, err := s.CreateProposal(t.Context(), oldUnit)
	check(t, err)
	blocked := strings.Join(p.Preview.Blockers, " ")
	for _, key := range []string{"LLAMA_ARG_API_PREFIX", "LLAMA_ARG_SSL_CERT_FILE", "LLAMA_ARG_SSL_KEY_FILE", "LLAMA_ARG_CONTROL_VECTOR_LAYER_RANGE"} {
		if strings.Count(blocked, "接管暂不支持 "+key) != 1 {
			t.Errorf("%s 应有一条明确的阻断提示: %s", key, blocked)
		}
	}
	write(t, d.ProcRoot+"/override", "[Service]\nEnvironment=LLAMA_ARG_API_PREFIX=/llm\nEnvironment=LLAMA_ARG_API_PREFIX=\n")
	write(t, d.ProcRoot+"/10/environ", "LLAMA_ARG_API_PREFIX=\x00")
	p, err = s.CreateProposal(t.Context(), oldUnit)
	check(t, err)
	if len(p.Preview.Blockers) != 0 {
		t.Fatal("已清空的环境变量不应阻断接管", p.Preview.Blockers)
	}
	_, err = s.VerifyAndCommitProposal(t.Context(), ConfirmRequest{ProposalID: p.ID})
	check(t, err)
}

func TestPreviewBlocksAmbiguousLinkLocalPort(t *testing.T) {
	d := direct(t, "--host", "fe80::1%eth0")
	const addr = "000080FE000000000000000001000000"
	write(t, d.ProcRoot+"/net/tcp6", row(addr, 123)+row(addr, 124))
	p, err := NewSwitcher(d).CreateProposal(t.Context(), oldUnit)
	check(t, err)
	if !strings.Contains(strings.Join(p.Preview.Blockers, " "), "多个监听套接字") {
		t.Fatal(p.Preview.Blockers)
	}
}

func TestPreviewPresetLayerRange(t *testing.T) {
	const flag = "--control-vector-layer-range"
	d := direct(t, "--models-preset", "preset")
	d.Transport = serve(fakellama.NewServer(fakellama.Config{Model: "demo", Args: []string{"-m", "m", flag, "2", "18"}}))
	s := NewSwitcher(d)
	for _, text := range []string{"2\t 18", "2", "2 3 4", "two 18", "18 2"} {
		write(t, d.ProcRoot+"/preset", "[demo]\nmodel=m\ncontrol-vector-layer-range="+text+"\n")
		p, err := s.CreateProposal(t.Context(), oldUnit)
		check(t, err)
		if text != "2\t 18" {
			if !strings.Contains(strings.Join(p.Preview.Blockers, " "), flag) {
				t.Fatal(text, p.Preview.Blockers)
			}
			continue
		}
		v, err := s.VerifyAndCommitProposal(t.Context(), ConfirmRequest{ProposalID: p.ID})
		check(t, err)
		a := v.Config.Args[0]
		if a.Flag != flag || a.Value != "" || !slices.Equal(a.Values, []string{"2", "18"}) {
			t.Fatal(a)
		}
	}
}
