package instance

import (
	"context"
	"errors"
	"net/http"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"testing"
	"time"

	"local-llm-monitor/internal/systemd"
)

func TestAssignPort(t *testing.T) {
	ctx := t.Context()
	d, m, cfg := setup(t)
	d.ReservedListeners = func(context.Context) ([]string, string, error) {
		return []string{"127.0.0.1:18001", "[::1]:18002"}, "0.0.0.0:18003", nil
	}
	probes := map[int]int{}
	d.CheckPortFree = func(host string, port int) (bool, error) {
		probes[port]++
		return port != 18004 && (port != 18006 || probes[port] == 1), nil
	}
	s := NewService(d)
	cfg.ListenHost, cfg.ListenPort = "127.0.0.2", 18000
	_, err := s.Create(ctx, cfg, "占用")
	check(t, err)
	cfg.Name, cfg.ListenPort = "auto", 0
	lease, err := d.Locker.Acquire(ResourceKeys{ListenAddrs: []string{"[::]:18005"}}, "并发保存")
	check(t, err)
	defer lease.Release()
	i, err := s.Create(ctx, cfg, "自动分配")
	check(t, err)
	revs, err := s.ListRevisions(ctx, i.ID)
	check(t, err)
	if i.Config.ListenHost != "127.0.0.1" || i.Config.ListenPort != 18007 || revs[0].Config.ListenPort != 18007 || !strings.Contains(read(t, filepath.Join(m.dir, i.UnitName)), `"--port" "18007"`) {
		t.Fatal(i)
	}
	if probes[18000] != 1 || probes[18001]+probes[18002]+probes[18003] != 0 || probes[18006] != 2 {
		t.Fatal(probes)
	}
	cfg.ListenPort = 18003
	if _, err = s.SaveConfig(ctx, i.ID, cfg, SaveOptions{}); err == nil || !strings.Contains(err.Error(), "和统一端口的地址冲突") {
		t.Fatal(err)
	}
	for _, addr := range []string{"[::]:18001", "[::1]:18002", "127.0.0.2:18000"} {
		if err = s.CheckEntryListen(ctx, addr, ""); err == nil {
			t.Fatal(addr)
		}
	}
	check(t, s.CheckEntryListen(ctx, "127.0.0.1:18000", ""))
}

func TestCheckPortBeforeStart(t *testing.T) {
	ctx := t.Context()
	d, m, cfg := setup(t)
	d.TailLogs = func(context.Context, string) (string, error) { return "", nil }
	free := true
	var group string
	d.CheckPortFreeForCgroup = func(_ string, _ int, cg string) (bool, error) { group = cg; return free, nil }
	s := NewService(d)
	i, err := s.Create(ctx, cfg, "")
	check(t, err)
	free = false
	if _, err = s.Start(ctx, i.ID); !errors.Is(err, ErrPortInUse) {
		t.Fatal(err)
	}
	st, err := s.StartAsync(ctx, i.ID)
	check(t, err)
	if st.State != "failed" || !st.PortInUse {
		t.Fatal(st)
	}
	st, err = s.Status(ctx, i.ID)
	check(t, err)
	if !st.PortInUse {
		t.Fatal("未保留端口被占用的原因")
	}
	m.props[i.UnitName] = systemd.UnitProperties{ActiveState: "active", MainPID: 42, ControlGroup: "/one"}
	if _, err = s.Restart(ctx, i.ID); !errors.Is(err, ErrPortInUse) || group != "/one" || slices.Contains(m.calls, "stop") || slices.Contains(m.calls, "start") {
		t.Fatal(err, group, m.calls)
	}
}

func TestChangePortStartAsync(t *testing.T) {
	for _, state := range []string{"active", "activating", "inactive"} {
		running := state != "inactive"
		ctx := t.Context()
		d, m, cfg := setup(t)
		v, err := d.Registry.Get(ctx, cfg.FrameworkVersionID)
		check(t, err)
		d.LaunchFastFailWindow = 5 * time.Second
		d.HTTPClient = &http.Client{Transport: transport(func(*http.Request) (*http.Response, error) {
			return &http.Response{StatusCode: 200, Body: http.NoBody}, nil
		})}
		var port int
		d.ReadCmdline = func(uint32) ([]string, error) {
			return []string{v.BinaryPath, "--model", cfg.ModelPath, "--host", "127.0.0.1", "--port", strconv.Itoa(port), "--metrics"}, nil
		}
		s := NewService(d)
		i, err := s.Create(ctx, cfg, "")
		check(t, err)
		if running {
			m.props[i.UnitName] = systemd.UnitProperties{ActiveState: state, MainPID: 31, InvocationID: "old"}
		}
		change, err := s.ChangePort(ctx, i)
		check(t, err)
		port = change.Instance.Config.ListenPort
		st, err := change.StartAsync(ctx, i.ID, change.Instance.CurrentRevisionID)
		check(t, err)
		if st.State != "running" || st.InvocationID == "old" || slices.Contains(m.calls, "stop") != running || slices.Contains(m.calls, "restart") || !slices.Contains(m.calls, "start") {
			t.Fatal(running, st, m.calls)
		}
	}
}
