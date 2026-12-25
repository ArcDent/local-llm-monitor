package takeover

import (
	"context"
	"database/sql"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"image/png"
	"io"
	"math"
	"net/http"
	"os"
	"path/filepath"
	"reflect"
	"slices"
	"strconv"
	"strings"
	"testing"
	"testing/synctest"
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
	uncertain                                 string
	failText, steal, changeSource, skipEnable bool
	wrongCmd, removeFramework, breakPortTable bool
	cmdlineErr                                error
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

func (m *machine) GetUnitProperties(ctx context.Context, name string) (systemd.UnitProperties, error) {
	if m.crash == "inspect"+name {
		m.event("inspect", name)
	}
	return m.manager.GetUnitProperties(ctx, name)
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
func (m *machine) ResetFailedUnit(_ context.Context, name string) error {
	m.event("reset", name)
	return nil
}

func (m *machine) StartUnit(_ context.Context, name string, timeout time.Duration) error {
	m.lastTimeout = timeout
	m.event("start", name)
	if m.uncertain == "start" && name == newUnit {
		return errors.Join(context.DeadlineExceeded, systemd.ErrJobStateUncertain)
	}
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
	if name == newUnit {
		args := p.ExecStart[0]
		port, err := strconv.Atoi(args[slices.Index(args, "--port")+1])
		check(m.t, err)
		write(m.t, m.d.ProcRoot+"/net/tcp", strings.Replace(row("0100007F", 123), ":2008", fmt.Sprintf(":%04X", port), 1))
	}
	return nil
}

func (m *machine) StopUnit(_ context.Context, name string, _ time.Duration) error {
	m.event("stop", name)
	if m.uncertain == "stop" && name == oldUnit {
		return errors.Join(context.DeadlineExceeded, systemd.ErrJobStateUncertain)
	}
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
	if m.uncertain == "enable" && name == newUnit {
		return systemd.ErrJobStateUncertain
	}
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
	d.Instances = instance.NewService(instance.Deps{HTTPClient: &http.Client{Transport: m}, ReadCmdline: func(pid uint32) ([]string, error) {
		if pid != 20 {
			t.Fatal("不应按托管模板检查原服务", pid)
		}
		if m.cmdlineErr != nil {
			return nil, m.cmdlineErr
		}
		if m.wrongCmd {
			return []string{"wrong"}, nil
		}
		return m.units[newUnit].ExecStart[0], nil
	}, Manager: m, Locker: d.Locker, Registry: d.Registry, Store: d.Store, Catalog: catalog, UnitDir: d.ProcRoot})
	m.d = d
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
	var duringSmoke instance.Instance
	s.Transport = transport(func(r *http.Request) (*http.Response, error) {
		if r.Body != nil && duringSmoke.ID == "" {
			var err error
			duringSmoke, err = s.Instances.GetByName(ctx, "old")
			check(t, err)
		}
		return m.RoundTrip(r)
	})
	j, e := s.StartSwitch(ctx, req)
	check(t, e)
	if m.lastTimeout != 32*time.Second || j.State != "completed" || strings.Join(m.events, " ") != "verify:llm-old stop:old reset:llm-old start:llm-old health:llm-old auth:llm-old text:llm-old image:llm-old enable:llm-old disable:old" {
		t.Fatalf("%+v %v", j, m.events)
	}
	i, e := s.Instances.Get(ctx, j.InstanceID)
	check(t, e)
	revs, e := s.Instances.ListRevisions(ctx, i.ID)
	check(t, e)
	if !i.Config.Autostart || i.LastUnitRev != 1 || i.LastUnitSHA256 == "" ||
		i.CurrentRevisionID != i.LastHealthyRevisionID || len(revs) != 2 || !revs[0].StartSucceeded || !reflect.DeepEqual(i.Config.Args, revs[0].Config.Args) ||
		revs[0].ID != i.CurrentRevisionID || !revs[0].Config.Autostart || revs[0].Summary != "接管切换完成并开启开机自启" ||
		revs[1].ID != duringSmoke.CurrentRevisionID || duringSmoke.Config.Autostart || revs[1].Config.Autostart || revs[1].StartSucceeded ||
		revs[0].RevNum != revs[1].RevNum+1 {
		t.Fatal(i, revs)
	}
	duringSmoke.Config.Args = append(duringSmoke.Config.Args, instance.ArgEntry{Flag: "--threads", Value: "4"})
	if _, err := s.Instances.SaveConfig(ctx, i.ID, duringSmoke.Config, instance.SaveOptions{BaseRevisionID: duringSmoke.CurrentRevisionID}); !errors.Is(err, instance.ErrRevisionConflict) {
		t.Fatal("冒烟期间读取的旧修订不应能关闭自启", err)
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
	if j.State != "completed" || m.active != oldUnit || m.units[newUnit].UnitFileState != "disabled" ||
		!strings.Contains(strings.Join(m.events, " "), "stop:llm-old reset:old start:old") {
		t.Fatal(j, m.events)
	}
	data, e = os.ReadFile(path)
	check(t, e)
	if strings.Contains(string(data), newUnit) {
		t.Fatal("未刷新启动顺序")
	}
	current, e := s.Instances.Get(ctx, i.ID)
	check(t, e)
	revs, e = s.Instances.ListRevisions(ctx, i.ID)
	check(t, e)
	if current.CurrentRevisionID == i.CurrentRevisionID || current.Config.Autostart || len(revs) != 3 || revs[0].RevNum != revs[1].RevNum+1 ||
		revs[0].ID != current.CurrentRevisionID || revs[0].Config.Autostart || revs[0].Summary != "恢复原服务后关闭开机自启" || !revs[1].Config.Autostart {
		t.Fatal(current, revs)
	}
	i.Config.Args = append(i.Config.Args, instance.ArgEntry{Flag: "--threads", Value: "4"})
	if _, e := s.Instances.SaveConfig(ctx, i.ID, i.Config, instance.SaveOptions{BaseRevisionID: i.CurrentRevisionID}); !errors.Is(e, instance.ErrRevisionConflict) {
		t.Fatal("旧页面未触发版本冲突", e)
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

func TestRestoreRejectsOldSwitch(t *testing.T) {
	m, req := setup(t, false)
	s := NewSwitcher(m.d)
	ctx := t.Context()
	first, err := s.StartSwitch(ctx, req)
	check(t, err)
	interrupted := operation{Switcher: s, SwitchJob: SwitchJob{ID: "interrupted", Direction: "restore", InstanceID: first.InstanceID,
		SourceUnit: newUnit, TargetUnit: oldUnit, ListenHost: first.ListenHost, ListenPort: first.ListenPort}}
	check(t, interrupted.insert(ctx))
	check(t, interrupted.finish(ctx, "external_restored"))
	_, err = s.Restore(ctx, first.InstanceID, first.ID, nil)
	check(t, err)
	reject := func() {
		t.Helper()
		before := len(m.events)
		_, err := s.Restore(ctx, first.InstanceID, first.ID, nil)
		var conflict *instance.ConflictError
		if !errors.As(err, &conflict) || err.Error() != "这次切换已经恢复过，或者之后又切换过，请选最近一次切换" || len(m.events) != before {
			t.Fatal(err, m.events)
		}
	}
	reject()
	p, err := s.CreateProposal(ctx, oldUnit)
	check(t, err)
	req.ProposalID = p.ID
	second, err := s.StartSwitch(ctx, req)
	check(t, err)
	reject()
	if second.InstanceID != first.InstanceID || m.active != newUnit {
		t.Fatal(second, m.active)
	}
}

func TestRestoreFinishRetriesExpiredAutostartWrite(t *testing.T) {
	m, req := setup(t, false)
	s := NewSwitcher(m.d)
	ctx := t.Context()
	j, err := s.StartSwitch(ctx, req)
	check(t, err)
	i, err := s.Instances.Get(ctx, j.InstanceID)
	check(t, err)
	cfg := i.Config
	cfg.Name, cfg.OriginalUnitName = "later", ""
	cfg.StartOrder++
	cfg.ListenPort++
	later, err := s.Instances.Create(ctx, cfg, "later")
	check(t, err)
	write(t, m.d.ProcRoot+"/"+later.UnitName, "# manual")
	o := operation{Switcher: s, i: i, SwitchJob: SwitchJob{
		ID: "restore-expired", Direction: "restore", InstanceID: i.ID, SourceUnit: newUnit, TargetUnit: oldUnit,
		ListenHost: i.Config.ListenHost, ListenPort: i.Config.ListenPort,
	}}
	check(t, o.lock())
	defer o.lease.Release()
	check(t, o.insert(ctx))
	check(t, o.step(ctx, "refresh_chain"))
	check(t, m.DisableUnit(ctx, newUnit))
	expired, cancel := context.WithTimeout(ctx, 0)
	defer cancel()
	writeErr := o.refreshChain(expired)
	if !errors.Is(writeErr, context.DeadlineExceeded) {
		t.Fatal("应模拟写入自启修订超时", writeErr)
	}
	before, err := s.Instances.Get(ctx, i.ID)
	check(t, err)
	if !before.Config.Autostart || before.CurrentRevisionID != i.CurrentRevisionID {
		t.Fatal("超时事务不应提交", before)
	}
	check(t, o.finishAfterWriteFailure(expired, "completed", writeErr))
	after, err := s.Instances.Get(ctx, i.ID)
	check(t, err)
	revs, err := s.Instances.ListRevisions(ctx, i.ID)
	check(t, err)
	job, err := s.GetJob(ctx, o.ID)
	check(t, err)
	if job.State != "completed" || !strings.Contains(job.ErrorMessage, "刷新自启顺序") || after.Config.Autostart || after.CurrentRevisionID == i.CurrentRevisionID ||
		o.i.CurrentRevisionID != after.CurrentRevisionID || len(revs) != 3 || revs[0].ID != after.CurrentRevisionID || revs[0].Config.Autostart {
		t.Fatal(job, after, revs)
	}
}

func TestRecoverAutostartRefreshAfterCommit(t *testing.T) {
	for _, terminal := range []bool{false, true} {
		t.Run("finished="+strconv.FormatBool(terminal), func(t *testing.T) {
			m, req := setup(t, false)
			s, ctx := NewSwitcher(m.d), t.Context()
			j, err := s.StartSwitch(ctx, req)
			check(t, err)
			i, err := s.Instances.Get(ctx, j.InstanceID)
			check(t, err)
			cfg := i.Config
			cfg.Name, cfg.OriginalUnitName = "later", ""
			cfg.ListenPort++
			cfg.StartOrder++
			later, err := s.Instances.Create(ctx, cfg, "later")
			check(t, err)
			if terminal {
				// 让第一次写入失败，改由终态事务提交自启修订。
				check(t, s.Store.Write(ctx, func(tx *sql.Tx) error {
					_, err := tx.Exec(`CREATE TRIGGER fail_step BEFORE UPDATE OF step ON switch_jobs
 WHEN NEW.step='refresh_chain' AND NEW.finished_at IS NULL BEGIN SELECT RAISE(ABORT, 'timeout'); END`)
					return err
				}))
			}
			m.crash = "inspect" + later.UnitName
			func() {
				defer func() {
					if recover() != "crash" {
						t.Fatal("未在写入后继服务定义之前中断")
					}
				}()
				s.StartRestore(ctx, i.ID)
			}()
			jobs, err := s.ListJobs(ctx)
			check(t, err)
			restored, err := s.Instances.Get(ctx, i.ID)
			check(t, err)
			if restored.Config.Autostart || jobs[0].Direction != "restore" || (jobs[0].FinishedAt != nil) != terminal {
				t.Fatal(restored, jobs)
			}
			key := "pending_autostart_refresh:" + jobs[0].ID
			_, err = s.Store.GetSetting(ctx, key)
			check(t, err)
			path := filepath.Join(m.d.ProcRoot, later.UnitName)
			before, err := os.ReadFile(path)
			check(t, err)
			s = NewSwitcher(m.d)
			if terminal {
				busy, err := s.Locker.Acquire(instance.ResourceKeys{InstanceIDs: []string{later.ID}}, "busy")
				check(t, err)
				_, err = s.RecoverPendingJobs(ctx)
				busy.Release()
				check(t, err)
				_, err = s.Store.GetSetting(ctx, key)
				check(t, err)
				job, err := s.GetJob(ctx, jobs[0].ID)
				check(t, err)
				if !strings.Contains(job.ErrorMessage, "刷新自启顺序") {
					t.Fatal(job)
				}
			}
			_, err = s.RecoverPendingJobs(ctx)
			check(t, err)
			after, err := os.ReadFile(path)
			check(t, err)
			if !strings.Contains(string(before), newUnit) || strings.Contains(string(after), newUnit) {
				t.Fatal("未补做后继服务的 After= 刷新")
			}
			if _, err := s.Store.GetSetting(ctx, key); !errors.Is(err, sql.ErrNoRows) {
				t.Fatal("刷新成功后标记仍在", err)
			}
			m.events = nil
			_, err = s.RecoverPendingJobs(ctx)
			check(t, err)
			if len(m.events) != 0 {
				t.Fatal("重启重复执行切换或刷新", m.events)
			}
		})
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

type slowSwitch struct{ *machine }

func (m slowSwitch) GetUnitProperties(ctx context.Context, name string) (systemd.UnitProperties, error) {
	p, err := m.machine.GetUnitProperties(ctx, name)
	p.TimeoutStopUSec = 180_000_000
	return p, err
}

func (m slowSwitch) StopUnit(ctx context.Context, name string, timeout time.Duration) error {
	if name == newUnit {
		select {
		case <-time.After(140 * time.Second):
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(timeout):
			return context.DeadlineExceeded
		}
	}
	return m.machine.StopUnit(ctx, name, timeout)
}

func (m slowSwitch) StartUnit(ctx context.Context, name string, timeout time.Duration) error {
	deadline, ok := ctx.Deadline()
	if !ok || time.Until(deadline) != 40*time.Second || timeout != 40*time.Second {
		m.t.Errorf("%s 启动作业应有 10 秒健康检查和 30 秒收尾时间，实际为 %v，参数为 %v", name, time.Until(deadline), timeout)
	}
	time.Sleep(8 * time.Second)
	return m.machine.StartUnit(ctx, name, timeout)
}

func TestSwitchTimeoutLimits(t *testing.T) {
	var o operation
	seconds := int64(9223372037)
	o.i.Config.RestartPolicy.HealthTimeoutSec = int(min(seconds, int64(math.MaxInt)))
	if got := o.timeout(); got != 24*time.Hour {
		t.Fatal("健康检查超时越界", got)
	}
	if got := stopBudget(math.MaxUint64); got != 24*time.Hour {
		t.Fatal("停止超时越界", got)
	}
	if got := timeoutBudget(math.MaxInt64-time.Second, portWaitTimeout); got != math.MaxInt64 {
		t.Fatal("累计超时溢出", got)
	}
	m, req := setup(t, false)
	req.HealthTimeoutSec = 86401
	if _, err := NewSwitcher(m.d).StartSwitch(t.Context(), req); err == nil || len(m.events) != 0 {
		t.Fatal("超过上限的超时应在切换前拒绝", err, m.events)
	}
}

func TestRollbackAfterLongStop(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		m, req := setup(t, false)
		req.HealthTimeoutSec = 10
		m.d.Manager = slowSwitch{m}
		m.badAuth = newUnit
		m.d.Transport = transport(func(r *http.Request) (*http.Response, error) {
			if r.URL.Path == "/health" {
				deadline, ok := r.Context().Deadline()
				if !ok || time.Until(deadline) != 2*time.Second {
					t.Errorf("%s 启动耗时 8 秒后，健康检查剩余 %v", m.active, time.Until(deadline))
				}
			} else if m.active == oldUnit {
				// 鉴权与文本冒烟各用 55 秒，不应挤占对方的时间。
				select {
				case <-time.After(55 * time.Second):
				case <-r.Context().Done():
					return nil, r.Context().Err()
				}
			}
			return m.RoundTrip(r)
		})
		j, err := NewSwitcher(m.d).StartSwitch(t.Context(), req)
		if err == nil || j.State != "rolled_back" || m.active != oldUnit || !slices.Contains(m.events, "text:old") {
			t.Fatal(j, m.events, err)
		}
	})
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

func TestFinishAfterDeadlineReleasesSwitch(t *testing.T) {
	m, req := setup(t, false)
	s := NewSwitcher(m.d)
	ctx := t.Context()
	o := operation{Switcher: s, SwitchJob: SwitchJob{ID: "expired", Direction: "switch", SourceUnit: oldUnit, TargetUnit: newUnit, ListenHost: "127.0.0.1", ListenPort: 8200}}
	check(t, o.insert(ctx))
	expired, cancel := context.WithTimeout(ctx, 0)
	defer cancel()
	check(t, o.finish(expired, "rollback_failed"))
	j, err := s.GetJob(ctx, o.ID)
	check(t, err)
	if j.FinishedAt == nil || j.State != "rollback_failed" {
		t.Fatal(j)
	}
	_, err = s.StartSwitch(ctx, req)
	check(t, err)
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
			// 模拟生产实例已按新配置重启，来源端口与恢复目标端口不同。
			check(t, m.StartUnit(ctx, newUnit, time.Second))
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
	for _, scenario := range []string{"unaffected", "edited-successor", "rollback-edited-successor"} {
		t.Run(scenario, func(t *testing.T) {
			changed := scenario != "unaffected"
			rollback := scenario == "rollback-edited-successor"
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
			wantState := "completed"
			if rollback {
				wantState = "rolled_back"
				check(t, m.DisableUnit(ctx, newUnit))
				m.badAuth = oldUnit
			}
			restored, e := s.StartRestore(ctx, i.ID)
			if (e != nil) != rollback || restored.State != wantState || restored.FinishedAt == nil ||
				(restored.ErrorMessage != "") != changed || changed && !strings.Contains(restored.ErrorMessage, "刷新自启顺序") || checked == changed {
				t.Fatal(restored, checked, e)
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

func TestRecoverDeletedInstance(t *testing.T) {
	m, req := setup(t, false)
	s := NewSwitcher(m.d)
	ctx := t.Context()
	j, err := s.StartSwitch(ctx, req)
	check(t, err)
	check(t, s.Store.Write(ctx, func(tx *sql.Tx) error {
		if _, err := tx.ExecContext(ctx, "UPDATE switch_jobs SET state='running',finished_at=NULL WHERE id=?", j.ID); err != nil {
			return err
		}
		_, err := tx.ExecContext(ctx, "UPDATE instances SET deleted_at=1 WHERE id=?", j.InstanceID)
		return err
	}))
	m.events = nil
	jobs, err := s.RecoverPendingJobs(ctx)
	check(t, err)
	stored, err := s.GetJob(ctx, j.ID)
	check(t, err)
	if len(jobs) != 1 || stored.State != "failed" || stored.FinishedAt == nil || !strings.Contains(stored.ErrorMessage, "关联生产实例已删除") || len(m.events) != 0 {
		t.Fatal(jobs, stored, m.events)
	}
}

func TestRestoreRollbackRecordsChangedAutostart(t *testing.T) {
	m, req := setup(t, false)
	s := NewSwitcher(m.d)
	ctx := t.Context()
	p, err := s.proposal(ctx, req.ProposalID)
	check(t, err)
	ver, err := s.Registry.Register(ctx, p.Preview.BinaryPath, p.Preview.LibPaths)
	check(t, err)
	cfg := p.Preview.Config
	cfg.Name, cfg.OriginalUnitName, cfg.FrameworkVersionID = "a", "", ver.ID
	cfg.ListenPort, cfg.Autostart = 8199, true
	first, err := s.Instances.Create(ctx, cfg, "a")
	check(t, err)
	j, err := s.StartSwitch(ctx, req)
	check(t, err)
	before, err := s.Instances.Get(ctx, j.InstanceID)
	check(t, err)
	cfg.Name, cfg.ListenPort, cfg.StartOrder = "c", 8201, before.Config.StartOrder+1
	last, err := s.Instances.Create(ctx, cfg, "c")
	check(t, err)
	checkAfter := func(unit, predecessor string) {
		t.Helper()
		data, err := os.ReadFile(filepath.Join(m.d.ProcRoot, unit))
		check(t, err)
		if !strings.Contains(string(data), "\nAfter=network-online.target "+predecessor+"\n") {
			t.Fatalf("%s 的前驱应为 %s: %s", unit, predecessor, data)
		}
	}
	checkAfter(newUnit, first.UnitName)
	checkAfter(last.UnitName, newUnit)
	// 模拟用户在 systemd 里关掉自启，数据库里的旧配置仍是开启状态。
	check(t, m.DisableUnit(ctx, newUnit))
	check(t, s.Store.Write(ctx, func(tx *sql.Tx) error {
		_, err := tx.ExecContext(ctx, "UPDATE instances SET next_start_blocked_reason='保留' WHERE id=?", before.ID)
		return err
	}))
	m.badAuth = oldUnit
	j, err = s.StartRestore(ctx, before.ID)
	if err == nil || j.State != "rolled_back" {
		t.Fatal(j, err)
	}
	after, err := s.Instances.Get(ctx, before.ID)
	check(t, err)
	if after.Config.Autostart || after.CurrentRevisionID == before.CurrentRevisionID || after.NextStartBlockedReason != "保留" {
		t.Fatal(after)
	}
	checkAfter(last.UnitName, first.UnitName)
}

func TestSwitchUncertainJobDoesNotRollback(t *testing.T) {
	for _, step := range []string{"stop", "start", "enable"} {
		t.Run(step, func(t *testing.T) {
			m, req := setup(t, false)
			m.uncertain = step
			j, err := NewSwitcher(m.d).StartSwitch(t.Context(), req)
			if !errors.Is(err, systemd.ErrJobStateUncertain) || j.State != "failed" || j.FinishedAt == nil || !strings.Contains(j.ErrorMessage, "状态待核对") || j.Step != step || slices.Contains(m.events, "stop:llm-old") || slices.Contains(m.events, "start:old") {
				t.Fatal(j, err, m.events)
			}
		})
	}
}

type interruptedStart struct {
	*machine
	mode string
}

func (m interruptedStart) StartUnit(ctx context.Context, name string, timeout time.Duration) error {
	failed := errors.New("目标服务启动作业 40: failed")
	if name == newUnit && m.mode == "failed" {
		m.event("start", name)
		p := m.units[name]
		p.ActiveState, p.InvocationID = "failed", "current"
		m.units[name] = p
		return failed
	}
	if err := m.machine.StartUnit(ctx, name, timeout); err != nil || name != newUnit {
		return err
	}
	p := m.units[name]
	p.InvocationID = "current"
	switch m.mode {
	case "activating", "replaced", "external-job", "uncertain":
		p.ActiveState = "activating"
	case "missing-id":
		p.InvocationID = ""
	case "same-id":
		p.InvocationID = "previous"
	case "source-restarted":
		source := m.units[oldUnit]
		source.InvocationID = "external"
		m.units[oldUnit] = source
	case "query-error":
		delete(m.units, name)
		return failed
	}
	m.units[name] = p
	switch m.mode {
	case "uncertain", "uncertain-active":
		return errors.Join(context.DeadlineExceeded, systemd.ErrJobStateUncertain)
	case "inferred":
		return errors.Join(errors.New("作业 40"), systemd.ErrJobOutcomeInferred)
	case "not-submitted":
		// 进程由外部启动，本次请求没有提交给 systemd。
		return systemd.ErrJobNotSubmitted
	}
	return failed
}

func (m interruptedStart) ListUnitJobs(_ context.Context, name string) ([]systemd.ActiveJob, error) {
	if name == newUnit && m.mode == "replaced" {
		p := m.units[name]
		p.InvocationID = "external"
		m.units[name] = p
	}
	if name == newUnit && m.mode == "external-job" {
		return []systemd.ActiveJob{{Unit: name, Type: "start", State: "running", ID: 41}}, nil
	}
	return nil, nil
}

func TestSwitchRechecksInterruptedStart(t *testing.T) {
	for _, mode := range []string{
		"activating", "failed", "active", "uncertain", "uncertain-active", "inferred", "external-job",
		"missing-id", "same-id", "source-restarted", "query-error", "replaced", "not-submitted",
	} {
		t.Run(mode, func(t *testing.T) {
			m, req := setup(t, false)
			m.units[newUnit] = systemd.UnitProperties{Name: newUnit, ActiveState: "inactive", ControlGroup: "/user.slice/" + newUnit, InvocationID: "previous"}
			m.d.Manager = interruptedStart{m, mode}
			j, err := NewSwitcher(m.d).StartSwitch(t.Context(), req)
			if err == nil || j.FinishedAt == nil || slices.Contains(m.events, "health:llm-old") {
				t.Fatal(j, err, m.events)
			}
			stopped := slices.Contains(m.events, "stop:llm-old")
			switch mode {
			case "activating", "failed", "active":
				if j.State != "rolled_back" || !stopped || m.active != oldUnit || !slices.Contains(m.events, "text:old") {
					t.Fatal(j, err, m.events)
				}
				return
			case "uncertain", "uncertain-active":
				if !errors.Is(err, systemd.ErrJobStateUncertain) {
					t.Fatal(err)
				}
			case "inferred":
				if !errors.Is(err, systemd.ErrJobOutcomeInferred) {
					t.Fatal(err)
				}
			case "external-job":
				if !strings.Contains(j.ErrorMessage, "41 start running") {
					t.Fatal(j, err, m.events)
				}
			}
			if j.State != "failed" || !strings.Contains(j.ErrorMessage, "核对") || stopped || slices.Contains(m.events, "start:old") {
				t.Fatal(j, err, m.events)
			}
		})
	}
}

type lateStart struct{ *machine }

func (m lateStart) StartUnit(ctx context.Context, name string, timeout time.Duration) error {
	if name == newUnit {
		time.Sleep(11 * time.Second)
	}
	return m.machine.StartUnit(ctx, name, timeout)
}

func (m lateStart) GetUnitProperties(ctx context.Context, name string) (systemd.UnitProperties, error) {
	if name == newUnit && m.active == newUnit {
		time.Sleep(300 * time.Millisecond)
		if err := ctx.Err(); err != nil {
			return systemd.UnitProperties{}, err
		}
	}
	return m.machine.GetUnitProperties(ctx, name)
}

func TestSwitchLateStartProbesOnce(t *testing.T) {
	for _, code := range []int{200, 503} {
		t.Run(strconv.Itoa(code), func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				m, req := setup(t, false)
				req.HealthTimeoutSec = 10
				m.d.Manager = lateStart{m}
				probes := 0
				m.d.Transport = transport(func(r *http.Request) (*http.Response, error) {
					if m.active == newUnit && r.URL.Path == "/health" {
						probes++
						deadline, ok := r.Context().Deadline()
						if !ok || time.Until(deadline) != 2*time.Second {
							t.Errorf("收尾探活期限为 %v", time.Until(deadline))
						}
						return &http.Response{StatusCode: code, Body: http.NoBody}, nil
					}
					return m.RoundTrip(r)
				})
				j, err := NewSwitcher(m.d).StartSwitch(t.Context(), req)
				if probes != 1 {
					t.Fatalf("收尾探活 %d 次: %v %v", probes, j, m.events)
				}
				if code == 200 {
					if err != nil || j.State != "completed" || !slices.Contains(m.events, "text:llm-old") {
						t.Fatal(j, err, m.events)
					}
				} else if err == nil || j.State != "rolled_back" || m.active != oldUnit {
					t.Fatal(j, err, m.events)
				}
			})
		})
	}
}

func TestSwitchRechecksSourcePortBeforeStop(t *testing.T) {
	m, req := setup(t, false)
	m.onVerify = func(string) {
		write(t, m.d.ProcRoot+"/net/tcp", row("0100007F", 123)+row("0100007F", 124))
	}
	j, err := NewSwitcher(m.d).StartSwitch(t.Context(), req)
	if err == nil || j.State != "failed" || m.active != oldUnit || slices.Contains(m.events, "stop:old") || slices.Contains(m.events, "stop:llm-old") {
		t.Fatal(j, err, m.events)
	}
}

func TestRestoreRejectsChangedPortOwner(t *testing.T) {
	m, req := setup(t, false)
	s := NewSwitcher(m.d)
	j, err := s.StartSwitch(t.Context(), req)
	check(t, err)
	write(t, m.d.CgroupRoot+m.units[newUnit].ControlGroup+"/cgroup.procs", "99")
	m.events = nil
	j, err = s.StartRestore(t.Context(), j.InstanceID)
	if err == nil || j.State != "failed" || m.active != newUnit || len(m.events) != 0 {
		t.Fatal(j, err, m.events)
	}
}

func (m *machine) ListUnitJobs(context.Context, string) ([]systemd.ActiveJob, error) { return nil, nil }

type recoveryMachine struct{ *machine }

func (m recoveryMachine) ListUnitJobs(_ context.Context, name string) ([]systemd.ActiveJob, error) {
	if name == newUnit {
		return []systemd.ActiveJob{{Unit: name, Type: "start", State: "running", ID: 41}}, nil
	}
	return nil, nil
}
func TestRecoveryLeavesPendingStartAlone(t *testing.T) {
	m, req := setup(t, false)
	m.crash = "start" + newUnit
	func() {
		defer func() {
			if recover() != "crash" {
				t.Fatal("未中断")
			}
		}()
		NewSwitcher(m.d).StartSwitch(t.Context(), req)
	}()
	p := m.units[newUnit]
	p.ActiveState = "activating"
	m.units[newUnit] = p
	m.events = nil
	m.d.Manager = recoveryMachine{m}
	jobs, err := NewSwitcher(m.d).RecoverPendingJobs(t.Context())
	check(t, err)
	if len(jobs) != 1 || jobs[0].State != "failed" || !strings.Contains(jobs[0].ErrorMessage, "activating") || !strings.Contains(jobs[0].ErrorMessage, "41") || len(m.events) != 0 {
		t.Fatal(jobs, m.events)
	}
}

type recoveryChecks struct {
	*machine
	mode                     string
	sourceReads, targetReads int
	sourceLists, targetLists int
}

func (m *recoveryChecks) GetUnitProperties(ctx context.Context, name string) (systemd.UnitProperties, error) {
	if name == newUnit {
		m.targetReads++
	} else {
		m.sourceReads++
	}
	if m.mode == "target" && m.targetReads == 2 || m.mode == "probe" && m.targetReads == 3 ||
		m.mode == "source" && m.sourceReads == 2 || m.mode == "autostart" && slices.Contains(m.events, "text:llm-old") {
		m.mode = ""
		return systemd.UnitProperties{}, errors.New("临时查询失败")
	}
	p, err := m.machine.GetUnitProperties(ctx, name)
	if name == newUnit && m.targetLists == 2 {
		switch m.mode {
		case "transition":
			p.ActiveState = "activating"
		case "replaced-pid":
			p.MainPID++
		case "replaced-invocation":
			p.InvocationID = "external"
		case "external-start":
			p.ActiveState, p.MainPID, p.InvocationID = "active", 23, "external"
		}
	}
	if name == oldUnit && m.sourceLists == 2 && m.mode == "source-replaced" {
		p.InvocationID = "external"
	}
	return p, err
}

func (m *recoveryChecks) ListUnitJobs(_ context.Context, name string) ([]systemd.ActiveJob, error) {
	if name == newUnit {
		m.targetLists++
		if m.mode == "late-job" && m.targetLists == 2 {
			return []systemd.ActiveJob{{Unit: name, ID: 52, Type: "start", State: "waiting"}}, nil
		}
	} else {
		m.sourceLists++
	}
	return nil, nil
}

func TestRecoveryRechecksBeforeRollback(t *testing.T) {
	for _, mode := range []string{"target", "probe", "source", "autostart", "cgroup", "late-job", "transition", "replaced-pid", "replaced-invocation", "source-replaced", "external-start", "cmdline", "registry"} {
		t.Run(mode, func(t *testing.T) {
			m, req := setup(t, false)
			m.crash = "enable" + newUnit
			func() {
				defer func() {
					if recover() != "crash" {
						t.Fatal("未在目标服务就绪后中断")
					}
				}()
				NewSwitcher(m.d).StartSwitch(t.Context(), req)
			}()
			m.events = nil
			switch mode {
			case "cgroup":
				check(t, os.Remove(m.d.CgroupRoot+m.units[newUnit].ControlGroup+"/cgroup.procs"))
			case "cmdline":
				m.cmdlineErr = os.ErrPermission
			case "registry":
				check(t, m.d.Store.Write(t.Context(), func(tx *sql.Tx) error {
					_, err := tx.Exec("UPDATE framework_versions SET probe_status='removed'")
					return err
				}))
			case "external-start":
				p := m.units[newUnit]
				p.ActiveState, p.MainPID = "inactive", 0
				m.units[newUnit] = p
			case "source", "late-job", "transition", "replaced-pid", "replaced-invocation", "source-replaced":
				m.badAuth = newUnit
			}
			m.d.Manager = &recoveryChecks{machine: m, mode: mode}
			jobs, err := NewSwitcher(m.d).RecoverPendingJobs(t.Context())
			check(t, err)
			if len(jobs) != 1 || jobs[0].State != "failed" || jobs[0].FinishedAt == nil || !strings.Contains(jobs[0].ErrorMessage, "待人工核对") ||
				m.active != newUnit || slices.Contains(m.events, "stop:llm-old") || slices.Contains(m.events, "start:old") {
				t.Fatal(jobs, m.events)
			}
		})
	}
}

type replacedDuringJournal struct {
	*machine
	unit, marker string
}

func (m replacedDuringJournal) GetUnitProperties(ctx context.Context, name string) (systemd.UnitProperties, error) {
	if _, err := os.Stat(m.marker); err == nil && name == m.unit {
		p := m.units[name]
		p.InvocationID = "external"
		m.units[name] = p
	}
	return m.machine.GetUnitProperties(ctx, name)
}

func TestSwitchRechecksBeforeRollback(t *testing.T) {
	for _, unit := range []string{newUnit, oldUnit} {
		t.Run(unit, func(t *testing.T) {
			m, req := setup(t, false)
			m.badAuth = newUnit
			dir := t.TempDir()
			write(t, dir+"/journalctl", "#!/bin/sh\n: > \"$0.marker\"\n")
			check(t, os.Chmod(dir+"/journalctl", 0700))
			t.Setenv("PATH", dir+":"+os.Getenv("PATH"))
			m.d.Manager = replacedDuringJournal{m, unit, dir + "/journalctl.marker"}
			j, err := NewSwitcher(m.d).StartSwitch(t.Context(), req)
			if !errors.Is(err, errBeforeRollback) || j.State != "failed" || j.FinishedAt == nil || !strings.Contains(j.ErrorMessage, "待人工核对") ||
				m.units[unit].InvocationID != "external" || !strings.Contains(j.ErrorMessage, "启动批次") || !slices.Contains(m.events, "auth:llm-old") || m.active != newUnit || slices.Contains(m.events, "stop:llm-old") || slices.Contains(m.events, "start:old") {
				t.Fatal(j, err, m.events)
			}
		})
	}
}

func TestRestoreConflictsWithAsyncLaunch(t *testing.T) {
	ctx := t.Context()
	m, req := setup(t, false)
	s := NewSwitcher(m.d)
	j, err := s.StartSwitch(ctx, req)
	check(t, err)
	probing := make(chan struct{})
	s.Instances = instance.NewService(instance.Deps{
		Manager: m, Locker: s.Locker, Registry: s.Registry, Store: s.Store, UnitDir: s.ProcRoot,
		LaunchFastFailWindow: 10 * time.Millisecond,
		HTTPClient: &http.Client{Transport: transport(func(r *http.Request) (*http.Response, error) {
			close(probing)
			<-r.Context().Done()
			return nil, r.Context().Err()
		})},
	})
	st, err := s.Instances.StartAsync(ctx, j.InstanceID)
	check(t, err)
	defer func() { check(t, s.Instances.Stop(ctx, j.InstanceID)) }()
	select {
	case <-probing:
	case <-time.After(2 * time.Second):
		t.Fatal("异步启动未进入健康检查", st)
	}
	m.events = nil
	_, err = s.StartRestore(ctx, j.InstanceID)
	var conflict *instance.ConflictError
	if !errors.As(err, &conflict) || conflict.Owner != "实例正在启动加载中" || len(m.events) != 0 || !s.Instances.HasActiveLaunch(j.InstanceID) {
		t.Fatal("恢复原服务未拒绝并发启动", err, m.events)
	}
}

func TestRestoreRejectsOccupiedOriginalPort(t *testing.T) {
	m, req := setup(t, false)
	s := NewSwitcher(m.d)
	ctx := t.Context()
	j, err := s.StartSwitch(ctx, req)
	check(t, err)
	i, err := s.Instances.Get(ctx, j.InstanceID)
	check(t, err)
	i.Config.ListenPort = 8300
	_, err = s.Instances.SaveConfig(ctx, i.ID, i.Config, instance.SaveOptions{})
	check(t, err)
	check(t, m.StartUnit(ctx, newUnit, time.Second))
	write(t, m.d.ProcRoot+"/net/tcp", strings.Replace(row("0100007F", 123), ":2008", ":206C", 1)+row("0100007F", 456))
	m.events = nil
	j, err = s.StartRestore(ctx, i.ID)
	if err == nil || j.State != "failed" || m.active != newUnit || len(m.events) != 0 || !strings.Contains(j.ErrorMessage, "8200") {
		t.Fatal(j, err, m.events)
	}
}
func TestMovePreflightDoesNotRollback(t *testing.T) {
	for _, mode := range []string{"empty", "error"} {
		t.Run(mode, func(t *testing.T) {
			m, _ := setup(t, false)
			s := NewSwitcher(m.d)
			p := m.units[oldUnit]
			p.ControlGroup = ""
			m.units[oldUnit] = p
			o := operation{Switcher: s, SwitchJob: SwitchJob{ID: "preflight", SourceUnit: oldUnit, TargetUnit: newUnit, Direction: "switch", ListenHost: "127.0.0.1", ListenPort: 8200}}
			check(t, o.insert(t.Context()))
			if mode == "error" {
				delete(m.units, oldUnit)
			}
			if err := o.run(t.Context(), false); err == nil || o.State != "failed" || len(m.events) != 0 {
				t.Fatal(err, o.SwitchJob, m.events)
			}
		})
	}
}
func TestLibPathsUseServiceWorkingDirectory(t *testing.T) {
	root := t.TempDir()
	exe, wd := root+"/bin/llama-server", root+"/model"
	for _, p := range []string{root + "/bin/lib", wd + "/lib"} {
		check(t, os.MkdirAll(p, 0700))
	}
	match := func(entry, dir string) bool { return equalLibPaths([]string{entry}, []string{dir}, exe, wd) }
	if match("lib", root+"/bin/lib") || !match("lib", wd+"/lib") || !match("$ORIGIN/lib", root+"/bin/lib") {
		t.Fatal("运行库路径的基准目录错误")
	}
}

type unsubmittedStop struct{ *machine }

func (m unsubmittedStop) StopUnit(_ context.Context, name string, _ time.Duration) error {
	m.event("unsubmitted", name)
	return errors.Join(context.DeadlineExceeded, systemd.ErrJobNotSubmitted)
}

func TestSwitchUnsubmittedStopDoesNotRollback(t *testing.T) {
	m, req := setup(t, false)
	m.d.Manager = unsubmittedStop{m}
	j, err := NewSwitcher(m.d).StartSwitch(t.Context(), req)
	if !errors.Is(err, errBeforeStop) || !errors.Is(err, systemd.ErrJobNotSubmitted) || j.State != "failed" || j.FinishedAt == nil ||
		m.active != oldUnit || !slices.Equal(m.events, []string{"verify:llm-old", "unsubmitted:old"}) {
		t.Fatal(j, err, m.events)
	}
	if _, err := m.d.Store.GetSetting(t.Context(), "stop:"+oldUnit); !errors.Is(err, sql.ErrNoRows) {
		t.Fatal("停止作业没有提交，不应留下主动停止记录", err)
	}
}

type uncertainRollbackStart struct{ *machine }

func (m uncertainRollbackStart) StartUnit(ctx context.Context, name string, timeout time.Duration) error {
	if name == oldUnit {
		m.event("uncertain-rollback", name)
		return errors.Join(errors.New("回退启动待核对"), systemd.ErrJobStateUncertain)
	}
	return m.machine.StartUnit(ctx, name, timeout)
}

func TestRollbackPreservesUncertainError(t *testing.T) {
	m, req := setup(t, false)
	m.badAuth = newUnit
	m.d.Manager = uncertainRollbackStart{m}
	j, err := NewSwitcher(m.d).StartSwitch(t.Context(), req)
	if !errors.Is(err, systemd.ErrJobStateUncertain) || j.State != "rollback_failed" ||
		!strings.Contains(j.ErrorMessage, "systemd 作业状态待核对") || strings.Contains(j.ErrorMessage, "systemctl --user disable --now") {
		t.Fatal(j, err)
	}
}

func SwitchFixture(t *testing.T) *Switcher {
	m, _ := setup(t, false)
	return NewSwitcher(m.d)
}
