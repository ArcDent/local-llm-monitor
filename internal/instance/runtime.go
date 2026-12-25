package instance

import (
	"bytes"
	"cmp"
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"local-llm-monitor/internal/auth"
	"local-llm-monitor/internal/framework"
	"local-llm-monitor/internal/systemd"
	"local-llm-monitor/internal/unitgen"
)

type RuntimeStatus struct {
	systemd.UnitProperties
	State, Reason, TailLogs string
	StopReason              string          `json:"-"`
	StopInvocationID        string          `json:"-"`
	StartWarning            string          `json:"start_warning,omitempty"`
	TailLogsFromInvocation  bool            `json:"-"`
	FailedInvocationID      string          `json:"failed_invocation_id,omitempty"`
	FailedRevisionID        string          `json:"failed_revision_id,omitempty"`
	FailedConfig            *InstanceConfig `json:"-"`
	NeedsReview             bool            `json:"needs_review,omitempty"`
	PortInUse               bool            `json:"port_in_use,omitempty"`
	CrashLoop               bool
	OOMKillDelta            uint64 `json:"OOMKillDelta,omitempty"`
	OOMDiagnosis            any    `json:"OOMDiagnosis,omitempty"`
}

type startWarning struct{ invocationID, text string }

func (cfg InstanceConfig) snapshot() *InstanceConfig {
	cfg.Args = slices.Clone(cfg.Args)
	for n := range cfg.Args {
		cfg.Args[n].Values = slices.Clone(cfg.Args[n].Values)
	}
	cfg.CompanionPaths = slices.Clone(cfg.CompanionPaths)
	cfg.Env = slices.Clone(cfg.Env)
	cfg.Documentation = slices.Clone(cfg.Documentation)
	return &cfg
}

func (s *Service) saveFailure(ctx context.Context, i Instance, st *RuntimeStatus) {
	st.FailedInvocationID, st.FailedRevisionID = st.InvocationID, i.CurrentRevisionID
	// 作业没提交时记住当时的批次；自动停服后则不能把已卸载的批次返回给启停操作。
	if st.InvocationID == "" || st.MainPID != 0 {
		if p, err := s.d.Manager.GetUnitProperties(ctx, i.UnitName); err == nil {
			st.InvocationID = p.InvocationID
		}
	}
	st.FailedConfig = &i.Config
	cached := *st
	cached.FailedConfig = i.Config.snapshot()
	s.failures.Store(i.ID, &cached)
}

func readCmdline(pid uint32) ([]string, error) {
	b, err := os.ReadFile(fmt.Sprintf("/proc/%d/cmdline", pid))
	if err != nil {
		return nil, err
	}
	return strings.Split(strings.TrimSuffix(string(b), "\x00"), "\x00"), nil
}

func journalTail(ctx context.Context, name string) (string, error) {
	b, err := exec.CommandContext(ctx, "journalctl", "--user", "-u", name, "-n", "30", "--no-pager", "-o", "cat").Output()
	return strings.TrimSpace(string(b)), err
}

func journalInvocationTail(ctx context.Context, name, invocationID string) (string, error) {
	b, err := exec.CommandContext(ctx, "journalctl", "--user", "-u", name, "_SYSTEMD_INVOCATION_ID="+invocationID, "-n", "60", "--no-pager", "-o", "cat").Output()
	return strings.TrimSpace(string(b)), err
}

func (s *Service) tail(ctx context.Context, name string) string {
	ctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 3*time.Second)
	defer cancel()
	logs, err := s.d.TailLogs(ctx, name)
	if err != nil {
		logs = "读取日志失败: " + err.Error()
	}
	return auth.ScrubText(logs + s.engineTail(ctx, name, ""))
}

// InvocationLogsStrict 只返回指定启动批次的日志，不能用历史日志推断本次内存不足。
func (s *Service) InvocationLogsStrict(ctx context.Context, unitName, invocationID string) (string, bool) {
	if invocationID == "" || s.d.TailInvocationLogs == nil {
		return "", false
	}
	ctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 3*time.Second)
	defer cancel()
	logs, err := s.d.TailInvocationLogs(ctx, unitName, invocationID)
	engine := s.engineTail(ctx, unitName, invocationID)
	if err != nil {
		return auth.ScrubText(engine), engine != ""
	}
	return auth.ScrubText(logs + engine), true
}

func (s *Service) InvocationLogs(ctx context.Context, unitName, invocationID string) string {
	logs, _ := s.launchLogs(ctx, unitName, invocationID)
	return logs
}

func (s *Service) launchLogs(ctx context.Context, unitName, invocationID string) (string, bool) {
	if strings.Trim(invocationID, "0") != "" {
		if logs, ok := s.InvocationLogsStrict(ctx, unitName, invocationID); ok {
			return logs, true
		}
	}
	return s.tail(ctx, unitName), false
}

func (s *Service) Status(ctx context.Context, id string) (RuntimeStatus, error) {
	i, err := s.Get(ctx, id)
	if err != nil {
		return RuntimeStatus{}, err
	}
	if i.DeletedAt != nil {
		return RuntimeStatus{State: "stopped"}, nil
	}
	return s.status(ctx, i, false)
}

// 判断异常时即使正在启动也要报告读取错误，不能据此结束其他生产实例的异常。
func (s *Service) AlertStatuses(ctx context.Context, list []Instance) (map[string]RuntimeStatus, bool) {
	states := make(map[string]RuntimeStatus, len(list))
	if len(list) == 0 {
		if m, ok := s.d.Manager.(systemd.JobInspector); ok {
			_, err := m.ListUnitJobs(ctx, "")
			return states, err == nil
		}
	}
	for _, i := range list {
		if st, err := s.status(ctx, i, true); err == nil && st.ActiveState != "" {
			states[i.ID] = st
		}
	}
	return states, len(states) == len(list)
}

func (s *Service) status(ctx context.Context, i Instance, alerts bool) (RuntimeStatus, error) {
	id := i.ID
	p, err := s.d.Manager.GetUnitProperties(ctx, i.UnitName)
	if s.hasActiveLaunch(id) && (!alerts || err == nil) {
		return RuntimeStatus{UnitProperties: p, State: "starting"}, nil
	}
	if err != nil {
		return RuntimeStatus{}, err
	}
	st := RuntimeStatus{UnitProperties: p, State: "stopped"}
	switch p.ActiveState {
	case "active", "reloading":
		st.State = "running"
		if v, ok := s.warnings.Load(id); ok {
			if w := v.(startWarning); w.invocationID == p.InvocationID && strings.Trim(p.InvocationID, "0") != "" {
				st.StartWarning = w.text
			}
		}
	case "activating":
		st.State = "starting"
	case "failed":
		st.State = "failed"
		st.FailedInvocationID = p.InvocationID
		st.CrashLoop = int(p.NRestarts) >= s.policyFor(ctx, i.Config).StartLimitBurst
	}
	if f, ok := s.failures.Load(id); ok {
		failed := *f.(*RuntimeStatus)
		validBatch := strings.Trim(p.InvocationID, "0") != ""
		sameLaunch := failed.FailedInvocationID == p.InvocationID || !validBatch
		if failed.FailedInvocationID == "" {
			sameLaunch = failed.InvocationID == p.InvocationID
		}
		if validBatch && !sameLaunch && !failed.NeedsReview {
			s.failures.CompareAndDelete(id, f)
		}
		stopped := st.State == "stopped" || st.State == "failed"
		if failed.NeedsReview && !unitStopped(p) || stopped && sameLaunch {
			// 保留当前进程状态，但日志和配置只指向失败的那次启动。
			failed.UnitProperties = p
			failed.CrashLoop = st.CrashLoop && failed.FailedInvocationID != ""
			failed.FailedConfig = failed.FailedConfig.snapshot()
			return failed, nil
		}
	}
	// 定时判断只在首次诊断这个启动批次时按批次读日志。
	if st.State == "failed" && !alerts {
		st.TailLogs, st.TailLogsFromInvocation = s.launchLogs(ctx, i.UnitName, st.FailedInvocationID)
	}
	if st.State == "stopped" {
		st.StopReason, st.StopInvocationID, err = s.stopReason(ctx, i.UnitName, p.InvocationID)
	}
	return st, err
}

// settings 的 updated_at 记录提交时间，批次不同就不能沿用上次的停止原因。
func (s *Service) RecordStop(ctx context.Context, unit, invocation string) error {
	return s.d.Store.SetSetting(ctx, "stop:"+unit, "requested:"+invocation)
}

func (s *Service) ForgetStop(ctx context.Context, unit, invocation string) error {
	return s.d.Store.Write(context.WithoutCancel(ctx), func(tx *sql.Tx) error {
		_, err := tx.Exec(`DELETE FROM settings WHERE key=? AND value=?`, "stop:"+unit, "requested:"+invocation)
		return err
	})
}

// 新批次运行时先写 unknown 作废旧记录，同一批次主动停止的记录优先于信号。
func (s *Service) observedStop(unit, invocation, reason string) {
	err := s.d.Store.Write(context.Background(), func(tx *sql.Tx) error {
		_, err := tx.Exec(`INSERT INTO settings(key,value,updated_at) VALUES(?,?,?)
 ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at
 WHERE value<>? AND value<>excluded.value`, "stop:"+unit, reason+":"+invocation, time.Now().UnixMilli(), "requested:"+invocation)
		return err
	})
	if err != nil {
		slog.Warn("记录停止原因失败", "错误", auth.ScrubText(err.Error()))
	}
}

func (s *Service) stopReason(ctx context.Context, unit, invocation string) (string, string, error) {
	last, err := s.d.Store.GetSetting(ctx, "stop:"+unit)
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		return "", "", err
	}
	reason, batch, _ := strings.Cut(last, ":")
	if reason == "" || strings.Trim(invocation, "0") != "" && invocation != batch {
		return "unknown", "", nil
	}
	return reason, batch, nil
}

// 资源预留遇到 ErrRevisionConflict 会重试，调用方指定的修订不允许重试。
type StaleRevision string

func (r StaleRevision) Error() string { return ErrRevisionConflict.Error() }

func (s *Service) lockInstance(ctx context.Context, id, op, expectedRevisionID string, base *string) (Instance, *OpLease, error) {
	i, err := s.Get(ctx, id)
	if err != nil {
		return i, nil, err
	}
	var keys ResourceKeys
	keys.add(i)
	lease, err := s.d.Locker.Acquire(keys, op+" "+i.Label())
	if err != nil {
		return i, nil, err
	}
	current, err := s.Get(ctx, id)
	switch {
	case err != nil:
	case current.DeletedAt != nil:
		err = sql.ErrNoRows
	case base != nil && current.CurrentRevisionID != *base:
		err = StaleRevision(current.CurrentRevisionID)
	case expectedRevisionID != "" && current.CurrentRevisionID != expectedRevisionID:
		err = ErrRevisionConflict
	case current.CurrentRevisionID != i.CurrentRevisionID:
		err = fmt.Errorf("实例配置已更新，请重试")
	default:
		return current, lease, nil
	}
	lease.Release()
	return i, nil, err
}

var ErrStateChanged = errors.New("生产实例已经重新启动过，请先读取最新状态")

func (s *Service) CommandStatus(ctx context.Context, id string, base *string) (RuntimeStatus, error) {
	if base == nil {
		return s.Status(ctx, id)
	}
	i, lease, err := s.lockInstance(ctx, id, "核对修订", "", base)
	if err != nil {
		return RuntimeStatus{}, err
	}
	defer lease.Release()
	return s.status(ctx, i, false)
}

func (s *Service) Stop(ctx context.Context, id string) error {
	return s.StopIfCurrent(ctx, id, nil, nil)
}

func (s *Service) StopIfCurrent(ctx context.Context, id string, expected, base *string) error {
	i, lease, err := s.lockInstance(ctx, id, "停止", "", base)
	if err != nil {
		return err
	}
	defer lease.Release()
	if expected != nil {
		p, err := s.d.Manager.GetUnitProperties(ctx, i.UnitName)
		if err != nil {
			return err
		}
		if p.InvocationID != *expected {
			return ErrStateChanged
		}
	}
	value, ok := s.launches.Load(id)
	if !ok {
		return s.stopLocked(ctx, i, expected)
	}
	h := value.(*launchHandle)
	h.mu.Lock()
	select {
	case <-h.done:
		h.mu.Unlock()
		return s.stopLocked(ctx, i, expected)
	default:
	}
	h.stopRequested.Store(true)
	h.cancel()
	// 先取消等待中的启动作业，再等提交路径退出，避免两个作业互相替换。
	h.jobMu.Lock()
	// 启动作业提交后会换批次，不能再用取消前核对过的批次。
	p, err := s.stopLaunch(ctx, i, nil)
	h.jobMu.Unlock()
	h.stopConfirmed = err == nil
	if !h.stopConfirmed {
		err = fmt.Errorf("%w；生产实例状态待人工核对", err)
		h.status = RuntimeStatus{UnitProperties: p, State: "failed", Reason: auth.ScrubText(err.Error()), NeedsReview: true}
		h.err = err
	}
	h.mu.Unlock()
	select {
	case <-h.done:
		return err
	case <-ctx.Done():
		return errors.Join(err, ctx.Err())
	case <-time.After(5 * time.Second):
		return errors.Join(err, errors.New("停止加载后等待启动任务退出超时"))
	}
}

func (s *Service) stopLaunch(ctx context.Context, i Instance, expected *string) (systemd.UnitProperties, error) {
	err := s.stopLocked(ctx, i, expected)
	check, cancel := context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
	defer cancel()
	p, pending, checkErr := s.unitState(check, i.UnitName)
	if err != nil || checkErr != nil || pending || !unitStopped(p) {
		return p, errors.Join(errors.New("停止加载未确认"), err, checkErr)
	}
	return p, nil
}

func (s *Service) stopLocked(ctx context.Context, i Instance, expected *string) error {
	p, err := s.d.Manager.GetUnitProperties(ctx, i.UnitName)
	if err != nil {
		return err
	}
	if expected != nil && p.InvocationID != *expected {
		return ErrStateChanged
	}
	_, err = s.requestStop(ctx, i.UnitName, p.InvocationID, time.Duration(s.policyFor(ctx, i.Config).TimeoutStopSec+5)*time.Second)
	if err == nil {
		s.failures.Delete(i.ID)
		s.warnings.Delete(i.ID)
	}
	return err
}

func (s *Service) requestStop(ctx context.Context, unit, invocation string, budget time.Duration) (systemd.UnitProperties, error) {
	recordErr := s.RecordStop(ctx, unit, invocation)
	if recordErr != nil {
		slog.Warn("记录停止原因失败，继续停止生产实例", "错误", auth.ScrubText(recordErr.Error()))
	}
	err := s.d.Manager.StopUnit(ctx, unit, budget)
	if err == nil {
		return systemd.UnitProperties{}, nil
	}
	actual, err := s.recheckJob(ctx, unit, err)
	if recordErr == nil && (errors.Is(err, systemd.ErrJobNotSubmitted) || actual.InvocationID == invocation && unitRunning(actual)) {
		err = errors.Join(err, s.ForgetStop(ctx, unit, invocation))
	}
	return actual, err
}

func (s *Service) unitState(ctx context.Context, name string) (systemd.UnitProperties, bool, error) {
	var jobs []systemd.ActiveJob
	var jobErr error
	if inspector, ok := s.d.Manager.(systemd.JobInspector); ok {
		jobs, jobErr = inspector.ListUnitJobs(ctx, name)
	}
	// 停服作业可能刚从队列消失，此时要读退出后的进程状态。
	p, err := s.d.Manager.GetUnitProperties(ctx, name)
	return p, len(jobs) > 0, errors.Join(jobErr, err)
}

func jobInterrupted(err error) bool {
	return errors.Is(err, context.Canceled) || errors.Is(err, context.DeadlineExceeded) || errors.Is(err, systemd.ErrJobStateUncertain)
}

func unitStopped(p systemd.UnitProperties) bool {
	return p.MainPID == 0 && (p.ActiveState == "inactive" || p.ActiveState == "failed")
}

func unitRunning(p systemd.UnitProperties) bool {
	return p.MainPID != 0 && (p.ActiveState == "active" || p.ActiveState == "reloading" || p.ActiveState == "activating")
}

func (s *Service) recheckJob(ctx context.Context, name string, cause error) (systemd.UnitProperties, error) {
	check, cancel := context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
	defer cancel()
	p, pending, err := s.unitState(check, name)
	if !errors.Is(cause, systemd.ErrJobStateUncertain) && (err != nil || pending || p.ActiveState == "activating" || p.ActiveState == "deactivating") {
		cause = errors.Join(cause, systemd.ErrJobStateUncertain)
	}
	return p, errors.Join(cause, err)
}

func (s *Service) Start(ctx context.Context, id string) (RuntimeStatus, error) {
	return s.StartWithRevision(ctx, id, "")
}

func (s *Service) StartWithRevision(ctx context.Context, id, expectedRevisionID string) (RuntimeStatus, error) {
	return s.start(ctx, id, expectedRevisionID, false)
}

func (s *Service) Restart(ctx context.Context, id string) (RuntimeStatus, error) {
	return s.RestartWithRevision(ctx, id, "")
}

func (s *Service) RestartWithRevision(ctx context.Context, id, expectedRevisionID string) (RuntimeStatus, error) {
	return s.start(ctx, id, expectedRevisionID, true)
}

func (s *Service) start(ctx context.Context, id, expectedRevisionID string, restart bool) (RuntimeStatus, error) {
	i, lease, err := s.lockInstance(ctx, id, "启动", expectedRevisionID, nil)
	if err != nil {
		return RuntimeStatus{}, err
	}
	defer lease.Release()
	if s.hasActiveLaunch(id) {
		return RuntimeStatus{}, launchConflict()
	}
	return s.startLocked(ctx, i, restart)
}

type launchPhase uint8

const (
	launchPreflight launchPhase = iota
	launchSubmitted
	launchFinished
)

type launchHandle struct {
	cancel             context.CancelFunc
	done               chan struct{}
	stopRequested      atomic.Bool
	stopConfirmed      bool
	jobMu              sync.Mutex
	mu                 sync.Mutex
	phase              launchPhase
	beforeInvocationID string
	status             RuntimeStatus
	err                error
}

func (h *launchHandle) stopping() bool {
	return h != nil && h.stopRequested.Load()
}

func (s *Service) hasActiveLaunch(id string) bool {
	_, ok := s.launches.Load(id)
	return ok
}

func (s *Service) HasActiveLaunch(id string) bool { return s.hasActiveLaunch(id) }

func launchConflict() error {
	return &ConflictError{Owner: "实例正在启动加载中，请等待完成或先停止加载"}
}

func (s *Service) StartAsync(ctx context.Context, id string) (RuntimeStatus, error) {
	return s.StartAsyncWithRevision(ctx, id, "")
}

func (s *Service) StartAsyncWithRevision(ctx context.Context, id, expectedRevisionID string) (RuntimeStatus, error) {
	i, lease, err := s.lockInstance(ctx, id, "启动", expectedRevisionID, nil)
	if err != nil {
		return RuntimeStatus{}, err
	}
	return s.launch(ctx, i, lease, false)
}

// 管理 API 在实例锁内完成预检，端口冲突和启动批次变化要直接返回给调用方。
func (s *Service) LaunchChecked(ctx context.Context, id, revision string, restart bool, expected, base *string) (RuntimeStatus, error) {
	i, lease, err := s.lockInstance(ctx, id, "启动", revision, base)
	if err != nil {
		return RuntimeStatus{}, err
	}
	if s.hasActiveLaunch(id) {
		lease.Release()
		return RuntimeStatus{}, launchConflict()
	}
	plan, err := s.preflight(ctx, i)
	if err == nil && expected != nil && plan.before.InvocationID != *expected {
		err = ErrStateChanged
	}
	if err != nil {
		lease.Release()
		return RuntimeStatus{}, err
	}
	plan.checked = true
	return s.submit(ctx, i, lease, false, restart, &plan)
}

func (s *Service) launch(ctx context.Context, i Instance, lease *OpLease, created bool) (RuntimeStatus, error) {
	return s.submit(ctx, i, lease, created, false, nil)
}

// 登记启动任务后立即释放实例锁。加载期间只有 Stop 能取消任务并提交停止作业。
func (s *Service) submit(ctx context.Context, i Instance, lease *OpLease, created, restart bool, checked *startPlan) (RuntimeStatus, error) {
	if s.hasActiveLaunch(i.ID) {
		lease.Release()
		return RuntimeStatus{}, &ConflictError{Owner: "实例正在启动加载中"}
	}
	runCtx, cancel := context.WithCancel(context.WithoutCancel(ctx))
	if created {
		// 快返后调用方仍持有新建配置中的切片。
		i.Config = *i.Config.snapshot()
	}
	h := &launchHandle{cancel: cancel, done: make(chan struct{}), phase: launchPreflight}
	s.launches.Store(i.ID, h)
	s.failures.Delete(i.ID)
	lease.Release()
	timer := time.NewTimer(s.d.LaunchFastFailWindow)
	defer timer.Stop()
	var preflightErr error
	go func() {
		defer cancel()
		var st RuntimeStatus
		var plan startPlan
		var err error
		if checked != nil {
			plan = *checked
		} else {
			plan, err = s.preflight(runCtx, i)
		}
		if err == nil {
			i = plan.instance
			st, err = s.runStart(runCtx, plan, restart, h)
		} else if !h.stopping() {
			st = s.preflightFailure(runCtx, i, err)
			if !created && !st.PortInUse {
				preflightErr = err
			}
		}
		h.mu.Lock()
		defer h.mu.Unlock()
		defer close(h.done)
		defer s.launches.Delete(i.ID)
		if h.stopping() {
			preflightErr = nil
			if h.stopConfirmed {
				st, err = RuntimeStatus{State: "stopped"}, nil
			} else {
				st, err = h.status, h.err
			}
		}
		if st.State == "failed" {
			s.saveFailure(runCtx, i, &st)
		} else if err != nil {
			st.Reason = auth.ScrubText(err.Error())
		}
		h.status, h.err, h.phase = st, err, launchFinished
	}()
	if checked != nil {
		return RuntimeStatus{State: "starting"}, nil
	}
	select {
	case <-h.done:
		return h.status, preflightErr
	case <-ctx.Done():
	case <-timer.C:
	}
	return RuntimeStatus{State: "starting"}, nil
}

type startPlan struct {
	checked       bool
	instance      Instance
	spec          unitgen.UnitSpec
	before        systemd.UnitProperties
	componentsDir string
}

func (s *Service) preflight(ctx context.Context, i Instance) (startPlan, error) {
	if _, err := s.d.Registry.RefreshIfChanged(ctx, i.Config.FrameworkVersionID); err != nil {
		return startPlan{}, err
	}
	i, err := s.Get(ctx, i.ID)
	if err != nil {
		return startPlan{}, err
	}
	if i.NextStartBlockedReason != "" {
		return startPlan{}, errors.New(i.NextStartBlockedReason)
	}
	v, err := s.d.Registry.Get(ctx, i.Config.FrameworkVersionID)
	if err != nil {
		return startPlan{}, err
	}
	if err := ValidateConfig(i.Config, v, s.catalogFor(v.Framework)); err != nil {
		return startPlan{}, err
	}
	spec, err := s.unitSpec(i, v, nil)
	if err != nil {
		return startPlan{}, err
	}
	p, err := s.d.Manager.GetUnitProperties(ctx, i.UnitName)
	if err != nil {
		return startPlan{}, err
	}
	before, err := inspect(filepath.Join(s.d.UnitDir, i.UnitName), i, p, "")
	if err != nil {
		return startPlan{}, err
	}
	cmdErr := compare(spec, p)
	if cmdErr != nil && spec.RuntimeConfigBase == "" {
		return startPlan{}, cmdErr
	}
	plan := startPlan{instance: i, spec: spec, before: p}
	if spec.RuntimeConfigBase != "" {
		// 模型配置可能已重新生成，主进程的 --config 路径却没变。
		pre, err := spec.ExecStartPre()
		if err != nil {
			return startPlan{}, err
		}
		if cmdErr != nil || !bytes.Contains(before, []byte("\nExecStartPre="+pre+"\n")) {
			err = s.d.Store.Write(ctx, func(tx *sql.Tx) error {
				_, err := tx.ExecContext(ctx, `UPDATE instances SET next_start_blocked_reason=?,updated_at=? WHERE id=? AND current_revision_id=?`, framework.StrataModelReason, time.Now().UnixMilli(), i.ID, i.CurrentRevisionID)
				return err
			})
			return startPlan{}, errors.Join(errors.New(framework.StrataModelReason), err)
		}
		plan.componentsDir = v.StrataPaths().ComponentsDir
	}
	var free bool
	switch {
	case s.d.CheckPortFreeForCgroup != nil:
		free, err = s.d.CheckPortFreeForCgroup(i.Config.ListenHost, i.Config.ListenPort, p.ControlGroup)
	case s.d.CheckPortFree != nil:
		free, err = s.d.CheckPortFree(i.Config.ListenHost, i.Config.ListenPort)
	default:
		free = true
	}
	if err != nil {
		return startPlan{}, fmt.Errorf("无法确认直连端口是否空闲：%w", err)
	}
	if !free {
		return startPlan{}, fmt.Errorf("端口 %d：%w", i.Config.ListenPort, ErrPortInUse)
	}
	return plan, nil
}

func (s *Service) preflightFailure(ctx context.Context, i Instance, err error) RuntimeStatus {
	st := RuntimeStatus{State: "failed", Reason: auth.ScrubText(err.Error()), PortInUse: errors.Is(err, ErrPortInUse)}
	// 端口被占时还没有提交启动作业，旧日志不能解释这次失败。
	if !st.PortInUse {
		st.TailLogs = s.tail(ctx, i.UnitName)
	}
	return st
}

func (s *Service) startLocked(ctx context.Context, i Instance, restart bool) (RuntimeStatus, error) {
	plan, err := s.preflight(ctx, i)
	if err != nil {
		return s.preflightFailure(ctx, i, err), err
	}
	return s.runStart(ctx, plan, restart, nil)
}

func (s *Service) oomBaseline(cg string) (uint64, bool) {
	if s.d.ReadCgroupOOMKill == nil {
		return 0, false
	}
	if cg == "" {
		return 0, true
	}
	count, err := s.d.ReadCgroupOOMKill(cg)
	if errors.Is(err, os.ErrNotExist) {
		return 0, true
	}
	return count, err == nil
}

func (s *Service) failedStartProperties(ctx context.Context, plan startPlan, st *RuntimeStatus) {
	if st.InvocationID != "" && st.InvocationID != plan.before.InvocationID {
		return
	}
	check, cancel := context.WithTimeout(context.WithoutCancel(ctx), 2*time.Second)
	defer cancel()
	latest, err := s.d.Manager.GetUnitProperties(check, plan.instance.UnitName)
	// 作业失败后首次看到的运行中进程不一定属于本次启动。
	if err != nil || latest.MainPID != 0 {
		return
	}
	if latest.InvocationID != "" && latest.InvocationID != plan.before.InvocationID {
		st.InvocationID = latest.InvocationID
	}
	st.ControlGroup = cmp.Or(latest.ControlGroup, st.ControlGroup)
}

// 执行失败清理前再查一次作业和主进程，不能按单元名停止另一次启动。
func (s *Service) cleanupStart(ctx context.Context, plan startPlan, started systemd.UnitProperties, healthTimeout bool, h *launchHandle) error {
	ctx = context.WithoutCancel(ctx)
	if healthTimeout {
		// 收集失败日志期间进程可能已就绪。只做一次停服前检查，不延长启动期限。
		check, cancel := context.WithTimeout(ctx, 200*time.Millisecond)
		err := s.probeHealth(check, plan.spec)
		cancel()
		if err == nil {
			return errors.New("健康检查超时后进程已就绪，未自动停止")
		}
	}
	if h != nil {
		h.jobMu.Lock()
		defer h.jobMu.Unlock()
		if h.stopping() {
			return nil
		}
	}
	check, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	current, pending, err := s.unitState(check, plan.instance.UnitName)
	if err != nil || pending {
		return errors.Join(systemd.ErrJobStateUncertain, err)
	}
	if unitStopped(current) {
		return nil
	}
	if current.ActiveState != "active" || current.MainPID != started.MainPID || current.InvocationID != started.InvocationID {
		return errors.New("主进程或启动批次已变化，未自动停止")
	}
	_, err = s.stopLaunch(ctx, plan.instance, &started.InvocationID)
	return err
}

func (s *Service) runStart(ctx context.Context, plan startPlan, restart bool, h *launchHandle) (st RuntimeStatus, err error) {
	i, spec, p := plan.instance, plan.spec, plan.before
	m := s.d.Manager
	var beforeOOM uint64
	var beforeOK, attempted, stopOnFailure, healthTimeout bool
	var inferred error
	defer func() {
		if err == nil || st.State == "running" || h.stopping() {
			return
		}
		if inferred != nil {
			err = errors.Join(err, inferred)
			st.NeedsReview = true
		}
		if attempted && !st.NeedsReview && !errors.Is(err, systemd.ErrJobNotSubmitted) {
			s.failedStartProperties(ctx, plan, &st)
			if cg := cmp.Or(st.ControlGroup, p.ControlGroup); beforeOK && cg != "" {
				if after, readErr := s.d.ReadCgroupOOMKill(cg); readErr == nil && after > beforeOOM {
					st.OOMKillDelta = after - beforeOOM
				}
			}
		}
		var invocation string
		if !st.NeedsReview && st.InvocationID != p.InvocationID {
			invocation = st.InvocationID
		}
		st.TailLogs, st.TailLogsFromInvocation = s.launchLogs(ctx, i.UnitName, invocation)
		if stopOnFailure && !h.stopping() {
			if cleanupErr := s.cleanupStart(ctx, plan, st.UnitProperties, healthTimeout, h); cleanupErr != nil {
				err = errors.Join(err, cleanupErr)
				st.NeedsReview = true
			}
		}
		if st.NeedsReview {
			err = fmt.Errorf("%w；生产实例状态待人工核对", err)
		}
		st.State, st.Reason = "failed", auth.ScrubText(err.Error())
		if h == nil && (st.NeedsReview || st.MainPID != 0 || invocation != "" || st.OOMKillDelta > 0) {
			s.saveFailure(ctx, i, &st)
		}
	}()
	run := m.StartUnit
	opCtx := ctx
	if restart {
		if plan.checked {
			actual, e := m.GetUnitProperties(ctx, i.UnitName)
			if e != nil {
				return st, e
			}
			if actual.InvocationID != p.InvocationID {
				if actual.MainPID != 0 {
					st = RuntimeStatus{UnitProperties: actual, State: "running", StartWarning: ErrStateChanged.Error()}
					s.warnings.Store(i.ID, startWarning{actual.InvocationID, st.StartWarning})
				}
				return st, ErrStateChanged
			}
		}
		if unitStopped(p) {
			run = m.RestartUnit
		} else {
			if err = ctx.Err(); err != nil {
				return st, err
			}
			// 停止作业一经提交便不可靠地撤销；脱离调用方取消并在 systemd 停止时限外预留通知余量，避免断连把实例留在停机状态。
			if h == nil {
				opCtx = context.WithoutCancel(ctx)
			}
			budget := time.Duration(spec.TimeoutStopSec) * time.Second
			if p.TimeoutStopUSec != 0 {
				budget = time.Duration(min(p.TimeoutStopUSec, uint64(maxPolicySeconds)*1_000_000)) * time.Microsecond
			}
			stopBudget := budget + 15*time.Second
			stopCtx, cancel := context.WithTimeout(opCtx, stopBudget)
			var actual systemd.UnitProperties
			actual, err = s.requestStop(stopCtx, i.UnitName, p.InvocationID, stopBudget)
			cancel()
			if err != nil {
				stillOld := actual.MainPID == p.MainPID && actual.InvocationID == p.InvocationID && unitRunning(actual)
				if stillOld {
					st = RuntimeStatus{UnitProperties: actual, State: "running"}
					st.StartWarning = "重启没有成功，仍在运行原来的进程：" + auth.ScrubText(err.Error())
					s.warnings.Store(i.ID, startWarning{actual.InvocationID, st.StartWarning})
					return st, err
				}
				if errors.Is(err, systemd.ErrJobStateUncertain) || !unitStopped(actual) {
					return st, err
				}
				// 旧进程已经退出，继续执行启动作业而不是把生产实例留在停止状态。
				err = nil
			}
		}
	}
	if err = opCtx.Err(); err != nil {
		return st, err
	}
	beforeOOM, beforeOK = s.oomBaseline(p.ControlGroup)
	if h != nil {
		h.mu.Lock()
		h.beforeInvocationID, h.phase = p.InvocationID, launchSubmitted
		h.mu.Unlock()
		h.jobMu.Lock()
		if h.stopping() {
			h.jobMu.Unlock()
			return st, context.Canceled
		}
	}
	if resetter, ok := m.(systemd.FailedUnitResetter); ok {
		_ = resetter.ResetFailedUnit(opCtx, i.UnitName)
	}
	// wait-ready 在主进程启动后才开始计时，给作业收尾留余量，不延长直接健康检查。
	timeout := time.Duration(spec.HealthTimeoutSec) * time.Second
	jobTimeout := timeout + 15*time.Second
	start := time.Now()
	readyCtx, cancel := context.WithDeadline(opCtx, start.Add(timeout))
	defer cancel()
	jobCtx, cancelJob := context.WithDeadline(opCtx, start.Add(jobTimeout))
	attempted = true
	err = run(jobCtx, i.UnitName, jobTimeout)
	healthExpired := time.Since(start) >= timeout
	cancelJob()
	if h != nil {
		h.jobMu.Unlock()
		if h.stopping() {
			return st, context.Canceled
		}
	}
	if errors.Is(err, systemd.ErrJobOutcomeInferred) {
		inferred = err
	} else if err != nil {
		if !h.stopping() && !errors.Is(err, systemd.ErrJobNotSubmitted) && jobInterrupted(err) {
			var actual systemd.UnitProperties
			actual, err = s.recheckJob(ctx, i.UnitName, err)
			_, inspected := m.(systemd.JobInspector)
			uncertain := errors.Is(err, systemd.ErrJobStateUncertain) || errors.Is(err, systemd.ErrDisconnected)
			newProcess := actual.ActiveState == "active" && actual.MainPID != 0 && actual.InvocationID != p.InvocationID && strings.Trim(actual.InvocationID, "0") != ""
			if inspected && !uncertain && newProcess && healthExpired && (p.MainPID == 0 || restart) {
				st.UnitProperties = actual
				stopOnFailure, healthTimeout = true, true
				err = fmt.Errorf("等待启动作业时 /health 就绪超时：%w", err)
			} else {
				st.NeedsReview = !unitStopped(actual) || uncertain
			}
		}
		return st, err
	}
	started, err := m.GetUnitProperties(opCtx, i.UnitName)
	if err != nil {
		st.NeedsReview = true
		return st, err
	}
	st.UnitProperties = started
	if st.ActiveState != "active" || st.MainPID == 0 {
		st.NeedsReview = !unitStopped(started)
		return st, fmt.Errorf("%s 没有运行中的主进程", i.UnitName)
	}
	sameExistingProcess := inferred == nil && st.MainPID == p.MainPID && st.InvocationID == p.InvocationID
	owned := inferred == nil && !sameExistingProcess && st.InvocationID != p.InvocationID && strings.Trim(st.InvocationID, "0") != ""
	if healthExpired && opCtx.Err() == nil {
		// 作业在收尾余量内成功，只做一次直接探测，避免与轮询定时器同时到期竞争。
		probeCtx, cancelProbe := context.WithTimeout(opCtx, 200*time.Millisecond)
		err = s.probeHealth(probeCtx, spec)
		cancelProbe()
		if err != nil {
			err = fmt.Errorf("/health 检查未通过 (%v): %w", err, context.DeadlineExceeded)
		}
	} else {
		err = s.health(readyCtx, spec)
	}
	if err != nil {
		stopOnFailure = owned
		healthTimeout = healthExpired || errors.Is(err, context.DeadlineExceeded)
		st.NeedsReview = !owned
		return st, err
	}
	current, err := m.GetUnitProperties(opCtx, i.UnitName)
	if err != nil {
		st.NeedsReview = true
		return st, err
	}
	if current.ActiveState != "active" || current.MainPID != st.MainPID || current.InvocationID != st.InvocationID {
		st.NeedsReview = true
		return st, fmt.Errorf("健康检查期间主进程已退出或重启")
	}
	err = s.compareCmdline(st.MainPID, spec.BinaryPath, spec.Args)
	if err == nil && spec.RuntimeConfigBase != "" {
		st.StartWarning, err = s.verifyStrataEngine(opCtx, current, plan)
	}
	if err != nil {
		stopOnFailure = owned && !errors.Is(err, ErrCmdlineVerifyUnavailable) && !errors.Is(err, opCtx.Err())
		st.NeedsReview = !stopOnFailure
		return st, err
	}
	if h != nil {
		h.mu.Lock()
		defer h.mu.Unlock()
		if h.stopping() {
			return st, context.Canceled
		}
	}
	st.State = "running"
	s.failures.Delete(i.ID)
	if st.StartWarning != "" {
		slog.Warn(st.StartWarning, "生产实例", i.Label(), "启动批次", st.InvocationID)
		s.warnings.Store(i.ID, startWarning{st.InvocationID, st.StartWarning})
	} else {
		s.warnings.Delete(i.ID)
	}
	writeCtx, writeCancel := context.WithTimeout(opCtx, 10*time.Second)
	defer writeCancel()
	err = s.d.Store.Write(writeCtx, func(tx *sql.Tx) error {
		if _, err := tx.ExecContext(writeCtx, "UPDATE revisions SET start_succeeded=1 WHERE id=?", i.CurrentRevisionID); err != nil {
			return err
		}
		_, err := tx.ExecContext(writeCtx, "UPDATE instances SET last_healthy_revision_id=?,updated_at=? WHERE id=?", i.CurrentRevisionID, time.Now().UnixMilli(), i.ID)
		return err
	})
	if err != nil {
		return st, fmt.Errorf("生产实例已正常运行，但保存健康修订失败: %w", err)
	}
	return st, nil
}

func (s *Service) probeHealth(ctx context.Context, spec unitgen.UnitSpec) error {
	endpoint := url.URL{Scheme: "http", Host: net.JoinHostPort(spec.ProbeHost, strconv.Itoa(spec.ListenPort)), Path: "/health"}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, endpoint.String(), nil)
	if err != nil {
		return err
	}
	resp, err := s.d.HTTPClient.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return fmt.Errorf("HTTP %d", resp.StatusCode)
	}
	if spec.RuntimeConfigBase != "" {
		var health struct {
			Loaded bool `json:"loaded"`
		}
		if json.NewDecoder(resp.Body).Decode(&health) != nil || !health.Loaded {
			return errors.New("Strata 尚未确认模型已加载")
		}
	}
	return nil
}

func (s *Service) health(ctx context.Context, spec unitgen.UnitSpec) error {
	tick := time.NewTicker(200 * time.Millisecond)
	defer tick.Stop()
	for {
		if ctx.Err() != nil {
			return fmt.Errorf("/health 检查未通过: %w", ctx.Err())
		}
		err := s.probeHealth(ctx, spec)
		if err == nil {
			return nil
		}
		select {
		case <-ctx.Done():
			return fmt.Errorf("/health 检查未通过 (%v): %w", err, ctx.Err())
		case <-tick.C:
		}
	}
}

var ErrCmdlineVerifyUnavailable = errors.New("无法获取主进程命令行核对材料")

func (s *Service) CompareRuntimeCmdline(ctx context.Context, i Instance, pid uint32) error {
	v, err := s.d.Registry.Get(ctx, i.Config.FrameworkVersionID)
	if err != nil {
		return fmt.Errorf("%w：%w", ErrCmdlineVerifyUnavailable, err)
	}
	plan, err := s.LaunchPlan(i.Config, v)
	if err != nil {
		return fmt.Errorf("%w：%w", ErrCmdlineVerifyUnavailable, err)
	}
	return s.compareCmdline(pid, plan.BinaryPath, plan.Args)
}

func (s *Service) compareCmdline(pid uint32, binary string, args []string) error {
	actual, err := s.d.ReadCmdline(pid)
	if err != nil {
		return fmt.Errorf("%w：%w", ErrCmdlineVerifyUnavailable, err)
	}
	if len(actual) == 0 || actual[0] == "" {
		return ErrCmdlineVerifyUnavailable
	}
	if err := unitgen.CompareRuntimeCmdline(append([]string{binary}, args...), actual); err != nil {
		return errors.New("/proc cmdline 与生产实例的启动命令不符")
	}
	return nil
}

// 只保留最新的完整行，不能截掉行首的 Bearer 后再脱敏。
type logTail struct {
	data      bytes.Buffer
	truncated bool
}

func (w *logTail) Write(b []byte) (int, error) {
	n, _ := w.data.Write(b)
	if extra := w.data.Len() - (1 << 20); extra > 0 {
		w.data.Next(extra)
		w.truncated = true
	}
	return n, nil
}

// Logs 只查同一个用户服务的同一次启动。停止后 systemd 可能已清空启动批次。
func (s *Service) Logs(ctx context.Context, unit, id string, n int) (string, string, bool, error) {
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	args := []string{"--user", "--no-pager", "--quiet", "_SYSTEMD_USER_UNIT=" + unit}
	if strings.Trim(id, "0") == "" {
		b, err := exec.CommandContext(ctx, "journalctl", append(args, "-n", "1", "-o", "json", "--output-fields=_SYSTEMD_INVOCATION_ID")...).Output()
		if err != nil || len(b) == 0 {
			return "", "", false, err
		}
		var row struct {
			ID string `json:"_SYSTEMD_INVOCATION_ID"`
		}
		if err = json.Unmarshal(b, &row); err != nil || row.ID == "" {
			return "", "", false, err
		}
		id = row.ID
	}
	cmd := exec.CommandContext(ctx, "journalctl", append(args, "_SYSTEMD_INVOCATION_ID="+id, "-n", strconv.Itoa(n+1), "-o", "cat")...)
	var tail logTail
	cmd.Stdout = &tail
	err := cmd.Run()
	if engine := s.engineTail(ctx, unit, id); engine != "" {
		tail.Write([]byte(engine))
		err = nil
	}
	if tail.truncated {
		_, _ = tail.data.ReadString('\n')
	}
	return id, strings.TrimSuffix(tail.data.String(), "\n"), tail.truncated, err
}
