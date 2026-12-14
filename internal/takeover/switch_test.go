package takeover

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"image/png"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"testing"
	"time"

	"local-llm-monitor/internal/instance"
	"local-llm-monitor/internal/systemd"
	"local-llm-monitor/internal/testutil/fakellama"
)

const oldUnit = "old.service"
const newUnit = "llm-old.service"

type machine struct {
	*manager
	t                                         *testing.T
	d                                         SwitchDeps
	events                                    []string
	active, badAuth, crash                    string
	failText, steal, changeSource, skipEnable bool
	wrongCmd, removeFramework, breakPortTable bool
	onVerify                                  func(string)
	lastTimeout                               time.Duration
}

func (m *machine) event(action, unit string) {
	if action+unit == m.crash {
		m.crash = ""
		panic("crash")
	}
	m.events = append(m.events, action+":"+strings.TrimSuffix(unit, ".service"))
}

func (m *machine) VerifyUnit(_ context.Context, path string) error {
	data, err := os.ReadFile(path)
	if err != nil {
		return err
	}
	name := filepath.Base(path)
	m.event("verify", name)
	if m.onVerify != nil {
		m.onVerify(name)
	}
	if m.removeFramework {
		list, e := m.d.Registry.List(m.t.Context())
		check(m.t, e)
		check(m.t, m.d.Registry.Remove(m.t.Context(), list[0].ID))
	}
	if m.changeSource {
		write(m.t, m.d.ProcRoot+"/override", "[Service]\nExecStartPre=/bin/false\n")
	}
	_, cmd, _ := strings.Cut(string(data), "\nExecStart=")
	cmd, _, _ = strings.Cut(cmd, "\n")
	var argv []string
	for _, word := range strings.Fields(cmd) {
		v, e := strconv.Unquote(word)
		if e != nil {
			return e
		}
		argv = append(argv, v)
	}
	p, ok := m.units[name]
	if !ok {
		p = systemd.UnitProperties{Name: name, ControlGroup: "/user.slice/" + name, FragmentPath: path, UnitFileState: "disabled", ActiveState: "inactive"}
	}
	p.ExecStart = [][]string{argv}
	m.units[name] = p
	return nil
}

func (m *machine) DaemonReload(context.Context) error { return nil }
func (m *machine) StartUnit(_ context.Context, name string, timeout time.Duration) error {
	m.lastTimeout = timeout
	m.event("start", name)
	if m.active != "" && m.active != name {
		return errors.New("端口冲突")
	}
	m.active = name
	p := m.units[name]
	p.MainPID = 10
	if name == newUnit {
		p.MainPID = 20
	}
	p.ActiveState = "active"
	m.units[name] = p
	listener(m.t, m.d.DiscoverDeps, p.ControlGroup, int(p.MainPID))
	if name == newUnit && slices.Contains(p.ExecStart[0], "8300") {
		write(m.t, m.d.ProcRoot+"/net/tcp", strings.Replace(row("0100007F", 123), ":2008", ":206C", 1))
	}
	return nil
}

func (m *machine) StopUnit(_ context.Context, name string, _ time.Duration) error {
	m.event("stop", name)
	if name != m.active {
		return nil
	}
	m.active = ""
	p := m.units[name]
	check(m.t, os.Remove(m.d.ProcRoot+"/"+strconv.Itoa(int(p.MainPID))+"/fd/5"))
	write(m.t, m.d.ProcRoot+"/net/tcp", "")
	if m.breakPortTable {
		check(m.t, os.Remove(m.d.ProcRoot+"/net/tcp"))
	}
	p.ActiveState = "inactive"
	p.MainPID = 0
	m.units[name] = p
	return nil
}

func (m *machine) EnableUnit(_ context.Context, name string) error {
	m.event("enable", name)
	if m.skipEnable && name == newUnit {
		return nil
	}
	p := m.units[name]
	p.UnitFileState = "enabled"
	m.units[name] = p
	return nil
}

func (m *machine) DisableUnit(_ context.Context, name string) error {
	m.event("disable", name)
	p := m.units[name]
	p.UnitFileState = "disabled"
	m.units[name] = p
	return nil
}

func (m *machine) RoundTrip(r *http.Request) (*http.Response, error) {
	t := m.t
	name := m.active
	action := "health"
	if r.URL.Path != "/health" {
		action = "auth"
		b, e := io.ReadAll(r.Body)
		check(t, e)
		r.Body = io.NopCloser(strings.NewReader(string(b)))
		if r.Header.Get("Authorization") != "" {
			if !strings.Contains(string(b), `"max_tokens":1`) {
				t.Fatal("冒烟长度错误")
			}
			action = "text"
			if _, img, ok := strings.Cut(string(b), "data:image/png;base64,"); ok {
				action = "image"
				img, _, _ = strings.Cut(img, `"`)
				cfg, e := png.DecodeConfig(base64.NewDecoder(base64.StdEncoding, strings.NewReader(img)))
				check(t, e)
				if cfg.Width < 448 || cfg.Height != cfg.Width {
					t.Fatal(cfg)
				}
			}
		} else if m.steal && name == newUnit {
			write(t, m.d.CgroupRoot+m.units[name].ControlGroup+"/cgroup.procs", "99")
		}
	}
	m.event(action, name)
	if action == "text" && m.failText {
		return nil, errors.New("fake-secret")
	}
	key := "fake-secret"
	if m.badAuth == name {
		key = ""
	}
	return serve(fakellama.NewServer(fakellama.Config{APIKey: key, MMProj: "vision", TokenInterval: 1, PromptDelay: 1}))(r)
}

func setup(t *testing.T, vision bool) (*machine, ConfirmRequest) {
	var extra []string
	if vision {
		extra = []string{"--mmproj", "proj", "--image-min-tokens", "256"}
	}
	d := direct(t, extra...)
	write(t, d.ProcRoot+"/proj", "")
	m := &machine{manager: d.Manager.(*manager), t: t, active: oldUnit}
	d.Manager = m
	d.Transport = m
	d.Instances = instance.NewService(instance.Deps{ReadCmdline: func(pid uint32) ([]string, error) {
		if pid != 20 {
			t.Fatal("不应按托管模板检查原服务", pid)
		}
		if m.wrongCmd {
			return []string{"wrong"}, nil
		}
		return m.units[newUnit].ExecStart[0], nil
	}, Manager: m, Locker: d.Locker, Registry: d.Registry, Store: d.Store, Catalog: catalog, UnitDir: d.ProcRoot})
	m.d = d
	listener(t, d.DiscoverDeps, m.units[oldUnit].ControlGroup, 10)
	p, e := NewSwitcher(d).CreateProposal(t.Context(), oldUnit)
	check(t, e)
	return m, ConfirmRequest{ProposalID: p.ID, HealthTimeoutSec: 2}
}

func TestSwitchRestore(t *testing.T) {
	m, req := setup(t, true)
	s := NewSwitcher(m.d)
	ctx := t.Context()
	lease, e := s.Locker.Acquire(instance.ResourceKeys{Units: []string{oldUnit}}, "busy")
	check(t, e)
	if _, e = s.StartSwitch(ctx, req); e == nil {
		t.Fatal("未互斥")
	}
	lease.Release()
	j, e := s.StartSwitch(ctx, req)
	check(t, e)
	if m.lastTimeout != 32*time.Second || j.State != "completed" || strings.Join(m.events, " ") != "verify:llm-old stop:old start:llm-old health:llm-old auth:llm-old text:llm-old image:llm-old enable:llm-old disable:old" {
		t.Fatalf("%+v %v", j, m.events)
	}
	i, e := s.Instances.Get(ctx, j.InstanceID)
	check(t, e)
	revs, e := s.Instances.ListRevisions(ctx, i.ID)
	check(t, e)
	if !i.Config.Autostart || i.LastUnitRev != 1 || i.LastUnitSHA256 == "" ||
		i.CurrentRevisionID != i.LastHealthyRevisionID || len(revs) != 1 || !revs[0].StartSucceeded || !slices.Equal(i.Config.Args, revs[0].Config.Args) {
		t.Fatal(i)
	}
	cfg := i.Config
	cfg.Name = "later"
	cfg.StartOrder = 10
	cfg.ListenPort++
	cfg.OriginalUnitName = ""
	later, e := s.Instances.Create(ctx, cfg, "later")
	check(t, e)
	path := m.d.ProcRoot + "/" + later.UnitName
	data, e := os.ReadFile(path)
	check(t, e)
	if !strings.Contains(string(data), newUnit) {
		t.Fatal("前驱缺失")
	}
	j, e = s.StartRestore(ctx, i.ID)
	check(t, e)
	if j.State != "completed" || m.active != oldUnit || m.units[newUnit].UnitFileState != "disabled" {
		t.Fatal(j, m.events)
	}
	data, e = os.ReadFile(path)
	check(t, e)
	if strings.Contains(string(data), newUnit) {
		t.Fatal("未刷新启动顺序")
	}
	before := len(m.events)
	short, cancel := context.WithTimeout(ctx, 200*time.Millisecond)
	defer cancel()
	if _, err := s.StartRestore(short, i.ID); err == nil || len(m.events) != before {
		t.Fatal("重复恢复不应停止已恢复的原服务", m.events)
	}
	all, e := s.ListJobs(ctx)
	check(t, e)
	if len(all) != 2 {
		t.Fatal(all)
	}
}

func TestRollback(t *testing.T) {
	for _, name := range []string{"auth", "stolen", "both-failed", "restore", "restore-cmdline", "static"} {
		t.Run(name, func(t *testing.T) {
			m, r := setup(t, false)
			s := NewSwitcher(m.d)
			ctx := t.Context()
			m.badAuth = newUnit
			if name == "stolen" {
				m.badAuth = ""
				m.steal = true
			}
			if name == "both-failed" {
				m.failText = true
			}
			if name == "static" {
				p := m.units[oldUnit]
				p.UnitFileState = "static"
				m.units[oldUnit] = p
			}
			if strings.HasPrefix(name, "restore") {
				m.badAuth = oldUnit
			}
			j, _ := s.StartSwitch(ctx, r)
			want := oldUnit
			if strings.HasPrefix(name, "restore") {
				m.wrongCmd = name == "restore-cmdline"
				want = newUnit
				j, _ = s.StartRestore(ctx, j.InstanceID)
			}
			stored, e := s.GetJob(ctx, j.ID)
			check(t, e)
			b, _ := json.Marshal(stored)
			if strings.Contains(string(b), "fake-secret") || slices.Contains(m.events, "image:llm-old") {
				t.Fatal("泄密或纯文本模型发送图片")
			}
			if name == "restore-cmdline" {
				if stored.State != "rollback_failed" || !strings.Contains(stored.ErrorMessage, "rollback_cmdline") {
					t.Fatal(stored)
				}
				return
			}
			if name == "static" {
				if stored.State != "rolled_back" || m.active != oldUnit || m.units[oldUnit].UnitFileState != "static" {
					t.Fatal(stored, m.events)
				}
				return
			}
			if name == "both-failed" {
				if stored.State != "rollback_failed" || !strings.Contains(stored.ErrorMessage, "systemctl --user") {
					t.Fatal(stored)
				}
				return
			}
			if stored.State != "rolled_back" || m.active != want || m.units[want].UnitFileState != "enabled" ||
				!slices.Contains(m.events, "text:"+strings.TrimSuffix(want, ".service")) || want == oldUnit && slices.Contains(m.events, "text:llm-old") {
				t.Fatal(stored, m.events)
			}
		})
	}
}

func TestRecover(t *testing.T) {
	for _, state := range []string{"completed", "external_restored", "rolled_back", "rollback_failed"} {
		t.Run(state, func(t *testing.T) {
			m, r := setup(t, false)
			ctx := t.Context()
			m.crash = "enable" + newUnit
			if state != "completed" {
				m.crash = "start" + newUnit
			}
			func() {
				defer func() {
					if recover() != "crash" {
						t.Fatal("未模拟中断")
					}
				}()
				NewSwitcher(m.d).StartSwitch(ctx, r)
			}()
			if state == "external_restored" {
				check(t, m.StartUnit(ctx, oldUnit, time.Second))
			}
			m.events = nil
			m.failText = state == "rollback_failed"
			s := NewSwitcher(m.d)
			jobs, e := s.RecoverPendingJobs(ctx)
			check(t, e)
			if len(jobs) != 1 || jobs[0].State != state || m.active == "" {
				t.Fatal(jobs, m.events)
			}
			if state == "external_restored" && strings.Join(m.events, " ") != "health:old auth:old text:old" {
				t.Fatal(m.events)
			}
			jobs, e = s.RecoverPendingJobs(ctx)
			check(t, e)
			if len(jobs) != 0 {
				t.Fatal(jobs)
			}
		})
	}
}

func TestReloadDriftKeepsOriginalRunning(t *testing.T) {
	m, req := setup(t, false)
	m.changeSource = true
	s := NewSwitcher(m.d)
	j, err := s.StartSwitch(t.Context(), req)
	if _, e := os.Stat(m.d.ProcRoot + "/" + newUnit); !os.IsNotExist(e) {
		t.Fatal("残留未提交的 unit", e)
	}
	if err == nil || j.State != "failed" || m.active != oldUnit || slices.Contains(m.events, "stop:old") {
		t.Fatal(j, m.events)
	}
}

func TestAutostartMustTakeEffectBeforeDisablingSource(t *testing.T) {
	m, req := setup(t, false)
	m.skipEnable = true
	j, _ := NewSwitcher(m.d).StartSwitch(t.Context(), req)
	if j.State != "rolled_back" || m.active != oldUnit || slices.Contains(m.events, "disable:old") {
		t.Fatal(j, m.events)
	}
}

func TestPrepareRollbackAndCrashCleanup(t *testing.T) {
	for _, scenario := range []string{"removed", "crash", "edited"} {
		t.Run(scenario, func(t *testing.T) {
			m, req := setup(t, false)
			s := NewSwitcher(m.d)
			ctx := t.Context()
			path := filepath.Join(m.d.ProcRoot, newUnit)
			if scenario == "removed" {
				m.removeFramework = true
				j, e := s.StartSwitch(ctx, req)
				if e == nil || j.State != "failed" {
					t.Fatal(j, e)
				}
			} else {
				m.crash = "verify" + newUnit
				func() {
					defer func() {
						if recover() != "crash" {
							t.Fatal("模拟中断失败")
						}
					}()
					s.StartSwitch(ctx, req)
				}()
				if _, e := os.Stat(path); e != nil {
					t.Fatal(e)
				}
				if scenario == "edited" {
					write(t, path, "# manually replaced")
				}
				jobs, e := s.RecoverPendingJobs(ctx)
				check(t, e)
				if len(jobs) != 1 || jobs[0].FinishedAt == nil {
					t.Fatal(jobs)
				}
			}
			if m.active != oldUnit || slices.Contains(m.events, "stop:old") {
				t.Fatal(m.events)
			}
			if data, e := os.ReadFile(path); scenario == "edited" && string(data) != "# manually replaced" || scenario != "edited" && !os.IsNotExist(e) {
				t.Fatal("孤儿文件处理不符", e)
			}
		})
	}
}

func TestOriginalAutostartAndRetake(t *testing.T) {
	for _, state := range []string{"static", "disabled"} {
		t.Run(state, func(t *testing.T) {
			ctx := t.Context()
			m, r := setup(t, false)
			s := NewSwitcher(m.d)
			p := m.units[oldUnit]
			p.UnitFileState = state
			m.units[oldUnit] = p
			j, e := s.StartSwitch(ctx, r)
			check(t, e)
			_, e = s.StartRestore(ctx, j.InstanceID)
			check(t, e)
			if m.units[oldUnit].UnitFileState != state || slices.Contains(m.events, "enable:old") || slices.Contains(m.events, "disable:old") {
				t.Fatal(m.events)
			}
			check(t, s.Instances.Delete(ctx, j.InstanceID))
			proposal, e := s.CreateProposal(ctx, oldUnit)
			check(t, e)
			r.ProposalID = proposal.ID
			next, e := s.StartSwitch(ctx, r)
			check(t, e)
			if next.InstanceID == j.InstanceID || next.State != "completed" {
				t.Fatal(next)
			}
		})
	}
}

func TestRestoreDifferentPortsAndRollback(t *testing.T) {
	for _, rollback := range []bool{false, true} {
		t.Run(strconv.FormatBool(rollback), func(t *testing.T) {
			m, r := setup(t, false)
			s := NewSwitcher(m.d)
			ctx := t.Context()
			j, e := s.StartSwitch(ctx, r)
			check(t, e)
			i, e := s.Instances.Get(ctx, j.InstanceID)
			check(t, e)
			i.Config.ListenPort = 8300
			i.Config.Autostart = false
			i.Config.Args = []instance.ArgEntry{{Flag: "--alias", Value: "updated"}}
			i.Config.APIKeyFile = m.d.ProcRoot + "/updated-key"
			write(t, i.Config.APIKeyFile, "test-updated")
			i, e = s.Instances.SaveConfig(ctx, i.ID, i.Config, instance.SaveOptions{})
			check(t, e)
			revs, e := s.Instances.ListRevisions(ctx, i.ID)
			check(t, e)
			if rollback {
				m.badAuth = oldUnit
			}
			s.Transport = transport(func(r *http.Request) (*http.Response, error) {
				want, alias := "8200", "demo"
				if m.active == newUnit {
					want, alias = "8300", "updated"
				}
				if r.URL.Port() != want {
					t.Fatal("错误的探测端口", r.URL)
				}
				for _, addr := range []string{"127.0.0.1:8200", "127.0.0.1:8300"} {
					if lease, e := s.Locker.Acquire(instance.ResourceKeys{ListenAddrs: []string{addr}}, "test"); e == nil {
						lease.Release()
						t.Fatal("切换期间端口未锁定", addr)
					}
				}
				if r.Body != nil {
					b, e := io.ReadAll(r.Body)
					check(t, e)
					if !strings.Contains(string(b), `"model":"`+alias+`"`) {
						t.Fatal("错误的探测模型")
					}
					r.Body = io.NopCloser(strings.NewReader(string(b)))
				}
				if m.active == newUnit && r.Header.Get("Authorization") != "" {
					if r.Header.Get("Authorization") != "Bearer test-updated" {
						t.Fatal("未使用托管配置")
					}
					r.Header.Set("Authorization", "Bearer fake-secret")
				}
				return m.RoundTrip(r)
			})
			j, e = s.StartRestore(ctx, i.ID)
			if !rollback {
				check(t, e)
				if m.active != oldUnit || m.units[oldUnit].UnitFileState != "disabled" {
					t.Fatal(j)
				}
				return
			}
			if e == nil || j.State != "rolled_back" || m.active != newUnit || m.units[newUnit].UnitFileState != "disabled" {
				t.Fatal(j, m.events)
			}
			current, e := s.Instances.Get(ctx, i.ID)
			check(t, e)
			after, e := s.Instances.ListRevisions(ctx, i.ID)
			check(t, e)
			if current.Config.Autostart || encoded(revs) != encoded(after) {
				t.Fatal("回退改写了自启或历史修订")
			}
		})
	}
}

func TestRestoreChainWarningsAndLocks(t *testing.T) {
	for _, changed := range []bool{false, true} {
		t.Run(strconv.FormatBool(changed), func(t *testing.T) {
			m, r := setup(t, false)
			s := NewSwitcher(m.d)
			ctx := t.Context()
			j, e := s.StartSwitch(ctx, r)
			check(t, e)
			i, e := s.Instances.Get(ctx, j.InstanceID)
			check(t, e)
			cfg := i.Config
			cfg.OriginalUnitName = ""
			cfg.Name = "later"
			cfg.StartOrder = 2
			cfg.ListenPort++
			later, e := s.Instances.Create(ctx, cfg, "later")
			check(t, e)
			cfg.Name = "other"
			cfg.StartOrder++
			cfg.ListenPort++
			other, e := s.Instances.Create(ctx, cfg, "other")
			check(t, e)
			edit := other.UnitName
			if changed {
				edit = later.UnitName
			}
			write(t, m.d.ProcRoot+"/"+edit, "# manual")
			checked := false
			m.onVerify = func(name string) {
				checked = true
				if name != later.UnitName {
					t.Fatal(name)
				}
				if l, e := s.Locker.Acquire(instance.ResourceKeys{InstanceIDs: []string{i.ID}}, "test"); e == nil {
					l.Release()
					t.Fatal("任务提前释放实例锁")
				}
			}
			restored, e := s.StartRestore(ctx, i.ID)
			check(t, e)
			if restored.State != "completed" || restored.FinishedAt == nil || (restored.ErrorMessage != "") != changed || checked == changed {
				t.Fatal(restored, checked)
			}
			current, e := s.Instances.Get(ctx, i.ID)
			check(t, e)
			if current.Config.Autostart {
				t.Fatal("仍自启")
			}
			jobs, e := s.RecoverPendingJobs(ctx)
			check(t, e)
			if len(jobs) != 0 {
				t.Fatal(jobs)
			}
		})
	}
}

func TestManagedCmdlineAndPortErrors(t *testing.T) {
	m, r := setup(t, false)
	m.wrongCmd = true
	s := NewSwitcher(m.d)
	j, e := s.StartSwitch(t.Context(), r)
	if e == nil || j.State != "rolled_back" || m.active != oldUnit || !strings.Contains(j.ErrorMessage, "cmdline") {
		t.Fatal(j, m.events)
	}
	m, r = setup(t, false)
	check(t, os.Remove(m.d.ProcRoot+"/net/tcp"))
	j, e = NewSwitcher(m.d).StartSwitch(t.Context(), r)
	if e == nil || slices.Contains(m.events, "stop:old") {
		t.Fatal(j, m.events)
	}
	m, r = setup(t, false)
	m.breakPortTable = true
	ctx, cancel := context.WithTimeout(t.Context(), 3*time.Second)
	defer cancel()
	j, e = NewSwitcher(m.d).StartSwitch(ctx, r)
	if e == nil || ctx.Err() != nil || j.FinishedAt == nil {
		t.Fatal(j, e)
	}
}

func TestJournalKeepsScrubbedMessage(t *testing.T) {
	dir := t.TempDir()
	write(t, dir+"/journalctl", `#!/bin/sh
case "$*" in *--output-fields=_PID,PRIORITY,MESSAGE*) echo '{"_PID":"22","MESSAGE":"load error: Bearer case1 API_KEY=case2 --hf-token case3 password: case4 secret=case5"}' ;; esac
`)
	check(t, os.Chmod(dir+"/journalctl", 0700))
	t.Setenv("PATH", dir)
	got := journal(t.Context(), newUnit)
	if !strings.Contains(got, "load error") || strings.Contains(got, "case") {
		t.Fatal(got)
	}
}
