package takeover

import (
	"context"
	"database/sql"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"local-llm-monitor/internal/framework"
	"local-llm-monitor/internal/store"
	"local-llm-monitor/internal/systemd"
	"local-llm-monitor/internal/testutil/fakellama"
)

type transport func(*http.Request) (*http.Response, error)

func (f transport) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }
func serve(h http.Handler) transport {
	return func(r *http.Request) (*http.Response, error) {
		w := httptest.NewRecorder()
		h.ServeHTTP(w, r)
		return w.Result(), nil
	}
}

func check(t *testing.T, err error) {
	t.Helper()
	if err != nil {
		t.Fatal(err)
	}
}

func write(t *testing.T, path, s string) {
	t.Helper()
	check(t, os.MkdirAll(filepath.Dir(path), 0700))
	check(t, os.WriteFile(path, []byte(s), 0600))
}

type manager struct {
	systemd.Manager
	units map[string]systemd.UnitProperties
}

func (m *manager) GetUnitProperties(_ context.Context, name string) (systemd.UnitProperties, error) {
	p, ok := m.units[name]
	if !ok {
		return p, os.ErrNotExist
	}
	return p, nil
}

func fixture(t *testing.T) DiscoverDeps {
	root := t.TempDir()
	write(t, root+"/net/tcp", "")
	st, err := store.Open(root + "/db/test.db")
	check(t, err)
	t.Cleanup(func() { st.Close() })
	return DiscoverDeps{ProcRoot: root, CgroupRoot: root + "/groups", Store: st, Manager: &manager{units: map[string]systemd.UnitProperties{}}, Transport: serve(fakellama.NewServer(fakellama.Config{Model: "chatbot"}))}
}

func proc(t *testing.T, d DiscoverDeps, pid, parent int, unit string, argv, env []string) {
	dir := fmt.Sprintf("%s/%d", d.ProcRoot, pid)
	cg := "/user.slice/" + unit
	write(t, dir+"/status", fmt.Sprintf("PPid:\t%d\nUid:\t%d\t%d\n", parent, os.Getuid(), os.Getuid()))
	write(t, dir+"/cmdline", "llama-server\x00"+strings.Join(argv, "\x00")+"\x00")
	write(t, dir+"/environ", strings.Join(env, "\x00")+"\x00")
	write(t, dir+"/cgroup", "0::"+cg+"\n")
	check(t, os.Symlink(d.ProcRoot+"/llama-server", dir+"/exe"))
	check(t, os.Symlink(d.ProcRoot, dir+"/cwd"))
	m := d.Manager.(*manager)
	if _, ok := m.units[unit]; !ok {
		m.units[unit] = systemd.UnitProperties{Name: unit, ControlGroup: cg, FragmentPath: d.ProcRoot + "/" + unit, MainPID: uint32(pid), ActiveState: "active", UnitFileState: "enabled"}
	}
}

func TestScan(t *testing.T) {
	d := fixture(t)
	write(t, d.ProcRoot+"/preset", "[*]\n[chatbot]\nmodel=m.gguf\n")
	proc(t, d, 10, 1, "r.service", []string{"--port=8200", "--host", "100.64.0.10"}, []string{"LLAMA_MODELS_PRESET=preset", "LD_LIBRARY_PATH=/a:/b"})
	proc(t, d, 11, 10, "r.service", []string{"-m", "x"}, nil)
	proc(t, d, 12, 1, "app.scope", []string{"-hf", "repo"}, nil)
	proc(t, d, 13, 1, "other.service", nil, []string{"LLAMA_ARG_MODEL_URL=url"})
	m := d.Manager.(*manager)
	p := m.units["other.service"]
	p.MainPID = 99
	m.units[p.Name] = p
	proc(t, d, 14, 1, "llm-demo.service", nil, nil)
	proc(t, d, 15, 1, "custom.service", nil, nil)
	check(t, d.Store.Write(t.Context(), func(tx *sql.Tx) error {
		_, e := tx.Exec("INSERT INTO instances(id,unit_name) VALUES('id','custom.service')")
		return e
	}))
	proc(t, d, 16, 1, "cache.service", nil, nil)
	proc(t, d, 17, 1, "dir.service", []string{"-mu", "url", "--models-dir", "/dir"}, nil)
	proc(t, d, 18, 1, "direct.service", nil, []string{"LLAMA_ARG_MODEL=m", "LLAMA_ARG_PORT=7777"})
	proc(t, d, 19, 1, "foreign.service", nil, nil)
	write(t, d.ProcRoot+"/19/status", "Uid:\t99999\n")
	got, err := NewDiscoverer(d).Scan(t.Context())
	check(t, err)
	if len(got) != 6 {
		t.Fatalf("扫描结果 %+v", got)
	}
	r := got[0]
	if !r.TakeoverEligible || r.Mode != "router" || r.ListenPort != 8200 || r.ListenHost != "100.64.0.10" || !slices.Equal(r.Models, []string{"chatbot"}) || len(r.LibPaths) != 2 {
		t.Fatal(r)
	}
	for _, s := range got[1:5] {
		if s.TakeoverEligible || s.IneligibleReason == "" || (s.PID >= 16) != (s.Mode == "router") {
			t.Fatal(s)
		}
	}
	if s := got[5]; !s.TakeoverEligible || s.Mode != "direct" || s.ListenPort != 7777 {
		t.Fatal(s)
	}
	write(t, d.ProcRoot+"/preset", "[chatbot]\nctx-size=32\n")
	got, err = NewDiscoverer(d).Scan(t.Context())
	check(t, err)
	if got[0].TakeoverEligible {
		t.Error("没有锁定模型文件的缓存路由不能接管")
	}
	write(t, d.ProcRoot+"/preset", "[chatbot]\nmodel=m\n[extra]\nmodel=y\n")
	got, err = NewDiscoverer(d).Scan(t.Context())
	check(t, err)
	if got[0].TakeoverEligible || !strings.Contains(got[0].IneligibleReason, "多模型") {
		t.Fatal(got[0])
	}
}

func TestScanIgnoresDeletedUnits(t *testing.T) {
	d := direct(t)
	check(t, d.Store.Write(t.Context(), func(tx *sql.Tx) error {
		_, err := tx.Exec("INSERT INTO instances(id,unit_name,deleted_at) VALUES('gone',?,1)", oldUnit)
		return err
	}))
	list, e := NewDiscoverer(d.DiscoverDeps).Scan(t.Context())
	check(t, e)
	if len(list) != 1 || list[0].UnitName != oldUnit {
		t.Fatal(list)
	}
}

func TestScanDuplicateLibraryPath(t *testing.T) {
	d := direct(t)
	ctx, root := t.Context(), d.ProcRoot
	check(t, os.Mkdir(root+"/lib", 0700))
	real, err := filepath.EvalSymlinks(root)
	check(t, err)
	check(t, os.Symlink(real, root+"/current"))
	_, err = d.Registry.Register(ctx, root+"/llama-server", []string{real + "/lib", real})
	check(t, err)
	for _, tc := range []struct {
		raw  string
		want []string
	}{
		{root + "/lib:" + root, []string{root + "/lib", root}},
		{root + "/current/lib:" + root, []string{root + "/current/lib", root}},
		{"$ORIGIN/lib:${ORIGIN}", []string{real + "/lib", real}},
	} {
		write(t, root+"/10/environ", "LD_LIBRARY_PATH="+tc.raw+"\x00LD_LIBRARY_PATH=/ignored\x00")
		services, err := NewDiscoverer(d.DiscoverDeps).Scan(ctx)
		check(t, err)
		if len(services) != 1 || !slices.Equal(services[0].LibPaths, tc.want) {
			t.Errorf("未按首项还原运行库路径: %+v", services)
		}
		p, err := NewSwitcher(d).CreateProposal(ctx, oldUnit)
		check(t, err)
		if v := p.Preview; len(v.Blockers) != 0 || !slices.Equal(v.LibPaths, tc.want) || !strings.Contains(strings.Join(v.IgnoredDirectives, " "), "LD_LIBRARY_PATH") {
			t.Error(v.Blockers, v.IgnoredDirectives)
		}
	}
}

func TestPreviewUsesDiscoveredLibraryPaths(t *testing.T) {
	for _, suffix := range []string{"/", ":"} {
		t.Run(suffix, func(t *testing.T) {
			d := direct(t)
			ctx := t.Context()
			lib := d.ProcRoot + "/opt/llama/lib"
			check(t, os.MkdirAll(lib, 0700))
			write(t, d.ProcRoot+"/10/environ", "LD_LIBRARY_PATH="+lib+suffix+"\x00")
			want := []string{lib}
			if suffix == ":" {
				want = append(want, d.ProcRoot)
			}
			scan := framework.Discoverer{Registry: d.Registry, Dirs: &framework.FrameworkDirManager{Store: d.Store}, ProcRoot: d.ProcRoot}
			result, err := scan.Scan(ctx)
			check(t, err)
			if len(result.Candidates) != 1 || !slices.Equal(result.Candidates[0].LibPaths, want) {
				t.Fatal("框架扫描未还原运行库路径", result.Candidates)
			}
			candidate := result.Candidates[0]
			ver, err := d.Registry.Register(ctx, candidate.BinaryPath, candidate.LibPaths)
			check(t, err)
			p, err := NewSwitcher(d).CreateProposal(ctx, oldUnit)
			check(t, err)
			if !slices.Equal(p.Preview.LibPaths, want) || p.Preview.Config.FrameworkVersionID != ver.ID || len(p.Preview.Blockers) != 0 {
				t.Fatal(p.Preview.LibPaths, p.Preview.Blockers)
			}
		})
	}
}
