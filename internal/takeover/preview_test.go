package takeover

import (
	"encoding/json"
	"fmt"
	"os"
	"slices"
	"strings"
	"testing"

	"local-llm-monitor/internal/testutil"
	"local-llm-monitor/internal/testutil/fakellama"
)

func fakeBinary(t *testing.T, root string) {
	help, err := testutil.LoadFixture("llama-b12977-help.txt")
	check(t, err)
	write(t, root+"/llama-server", "#!/bin/sh\ncat <<'END'\n"+string(help)+"\n--image-min-tokens N\n--custom\nEND\n")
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
	write(t, root+"/preset", "[*]\nctx-size = 32\nmetrics = true\n[chatbot]\nmodel=m\nmmproj=vision\nctx-size=64\nparallel=2\n")
	proc(t, d, 20, 1, "old.service",
		[]string{"--models-preset", "preset", "--port", "9000", "--api-key-file", "key", "-c", "128", "--custom"},
		[]string{"EXTRA=" + root + "/real path", "UNRELATED=not-for-export", "LD_LIBRARY_PATH=" + root})
	actual := []string{"--host", "127.0.0.1", "--port", "4444", "--api-key", "hidden", "--alias", "private",
		"-m", "m", "--mmproj", "vision", "--metrics", "-c", "128", "-np", "2", "--custom"}
	proc(t, d, 21, 20, "old.service", actual, nil)
	d.Transport = serve(fakellama.NewServer(fakellama.Config{Model: "chatbot", Args: actual}))
	m := d.Manager.(*manager)
	u := m.units["old.service"]
	u.DropInPaths = []string{root + "/a", root + "/b"}
	m.units[u.Name] = u
	write(t, u.FragmentPath, "[Unit]\nDocumentation=https://example.org\nStartLimitIntervalSec=1min\nStartLimitBurst=3\n[Service]\nWorkingDirectory=%h\nExecStart=%h/llama-server\nRestart=on-failure\nRestartSec=1\n")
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
		!slices.Contains(v.IgnoredDirectives, "Documentation") || c.ModelPath != root+"/m" || c.WorkingDir != root ||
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
