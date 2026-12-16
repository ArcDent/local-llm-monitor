package takeover

import (
	"context"
	"crypto/rand"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"net"
	"os/exec"
	"strconv"
	"strings"
	"time"

	"local-llm-monitor/internal/auth"
	"local-llm-monitor/internal/instance"
	"local-llm-monitor/internal/systemd"
)

func (s *Switcher) StartSwitch(ctx context.Context, req ConfirmRequest) (SwitchJob, error) {
	if req.HealthTimeoutSec < 0 || req.HealthTimeoutSec > int(maxPhaseTimeout/time.Second) {
		return SwitchJob{}, errors.New("健康检查超时应为 1 到 86400 秒，填 0 使用默认值")
	}
	p, err := s.proposal(ctx, req.ProposalID)
	if err != nil {
		return SwitchJob{}, err
	}
	c := p.Preview.Config
	if c.FrameworkVersionID != "" {
		v, err := s.Registry.Get(ctx, c.FrameworkVersionID)
		if err != nil {
			return SwitchJob{}, err
		}
		if err := v.CheckInstanceSupport(); err != nil {
			return SwitchJob{}, err
		}
	}
	i, err := s.Instances.GetByName(ctx, c.Name)
	if errors.Is(err, sql.ErrNoRows) {
		i = instance.Instance{ID: rand.Text(), UnitName: s.UnitPrefix + c.Name + ".service"}
	} else if err != nil {
		return SwitchJob{}, err
	} else if i.Config.OriginalUnitName != c.OriginalUnitName || i.Config.Autostart {
		return SwitchJob{}, errors.New("托管实例名称冲突")
	}
	i.Config = c
	return s.begin(ctx, i, req, "switch")
}

func (s *Switcher) StartRestore(ctx context.Context, id string) (SwitchJob, error) {
	i, err := s.Instances.Get(ctx, id)
	if err != nil {
		return SwitchJob{}, err
	}
	if i.DeletedAt != nil || i.Config.OriginalUnitName == "" || i.Config.Source != "takeover" {
		return SwitchJob{}, errors.New("实例没有可恢复的原服务")
	}
	return s.begin(ctx, i, ConfirmRequest{}, "restore")
}

func (o *operation) lock() error {
	keys := instance.ResourceKeys{
		Units: []string{o.SourceUnit, o.TargetUnit}, InstanceIDs: []string{o.i.ID, "@autostart"},
		ListenAddrs: []string{net.JoinHostPort(o.ListenHost, strconv.Itoa(o.ListenPort))},
	}
	if o.Direction == "restore" {
		c := o.i.Config
		keys.ListenAddrs = append(keys.ListenAddrs, net.JoinHostPort(c.ListenHost, strconv.Itoa(c.ListenPort)))
	}
	var err error
	o.lease, err = o.Locker.Acquire(keys, o.ID)
	return err
}

func (s *Switcher) begin(ctx context.Context, i instance.Instance, req ConfirmRequest, direction string) (SwitchJob, error) {
	c := i.Config
	j := SwitchJob{
		ID: rand.Text(), ProposalID: req.ProposalID, Direction: direction,
		SourceUnit: c.OriginalUnitName, TargetUnit: i.UnitName, ListenHost: c.ListenHost, ListenPort: c.ListenPort,
	}
	if direction == "restore" {
		j.SourceUnit, j.TargetUnit = j.TargetUnit, j.SourceUnit
		j.InstanceID = i.ID
	}
	o := operation{Switcher: s, SwitchJob: j, i: i}
	if direction == "restore" {
		if err := o.loadOriginal(ctx); err != nil {
			return SwitchJob{}, err
		}
	}
	if err := o.lock(); err != nil {
		return SwitchJob{}, err
	}
	defer o.lease.Release()
	if i.LastUnitRev != 0 {
		current, err := s.Instances.Get(ctx, i.ID)
		if err != nil || current.DeletedAt != nil || current.CurrentRevisionID != i.CurrentRevisionID {
			return SwitchJob{}, errors.New("实例已变更")
		}
	}
	if direction == "restore" {
		for _, config := range []instance.InstanceConfig{o.original, i.Config} {
			if _, err := CheckPortFree(o.proc(), config.ListenHost, config.ListenPort); err != nil {
				return SwitchJob{}, err
			}
		}
	}
	if err := o.insert(ctx); err != nil {
		return SwitchJob{}, err
	}
	if direction == "switch" {
		if err := o.prepare(ctx, req); err != nil {
			o.ErrorMessage = "切换准备失败，未停止来源服务"
			err = errors.Join(err, o.finish(ctx, "failed"))
			return o.SwitchJob, err
		}
	}
	err := o.run(ctx, false)
	return o.SwitchJob, err
}

func (o *operation) prepare(ctx context.Context, req ConfirmRequest) error {
	v, err := o.VerifyAndCommitProposal(ctx, req)
	if err != nil {
		return err
	}
	o.i.Config = v.Config
	list, err := o.Instances.List(ctx, false)
	if err != nil {
		return err
	}
	var after []string
	for _, other := range list {
		if other.Config.Autostart {
			after = []string{other.UnitName}
			o.i.Config.StartOrder = other.Config.StartOrder + 1
		}
	}
	if err = o.step(ctx, "render"); err != nil {
		return err
	}
	return o.Instances.RenderAndVerifyUnit(ctx, o.i, after, func(next instance.Instance) error {
		// 重载会同时应用原服务的改动，必须在提交修订之前复核。
		_, digest, err := o.source(ctx, o.SourceUnit)
		if err != nil || digest != v.SourceDigest {
			return errors.New("服务重载后原定义已变化，请重新预览")
		}
		p, err := o.Manager.GetUnitProperties(ctx, o.SourceUnit)
		if err != nil {
			return err
		}
		if err := o.checkSourcePort(o.ListenHost, o.ListenPort, p.ControlGroup); err != nil {
			return err
		}
		o.i = next
		return o.record(ctx)
	})
}

const (
	pendingRefreshPrefix = "pending_autostart_refresh:"
	maxPhaseTimeout      = 24 * time.Hour
	portWaitTimeout      = 30 * time.Second
	checkTimeout         = 15 * time.Second
	smokeTimeout         = 60 * time.Second
)

func timeoutBudget(stages ...time.Duration) time.Duration {
	var total time.Duration
	for _, stage := range stages {
		if stage > math.MaxInt64-total {
			return math.MaxInt64
		}
		total += stage
	}
	return total
}

func stopBudget(micros uint64) time.Duration {
	stop := time.Duration(min(micros, uint64(maxPhaseTimeout/time.Microsecond))) * time.Microsecond
	return min(maxPhaseTimeout, max(75*time.Second, timeoutBudget(stop, 15*time.Second)))
}

var errSourcePort = errors.New("来源服务端口归属未确认，未停止来源服务")

func (o *operation) move(ctx context.Context, rollback bool) error {
	from, to, prefix := o.SourceUnit, o.TargetUnit, ""
	if rollback {
		from, to, prefix = to, from, "rollback_"
	}
	prep, done := context.WithTimeout(ctx, checkTimeout)
	defer done()
	if err := o.step(prep, prefix+"stop"); err != nil {
		return err
	}
	p, err := o.Manager.GetUnitProperties(prep, from)
	if err != nil {
		return err
	}
	if !rollback && p.ControlGroup != "" {
		c := o.config(from)
		if err := VerifyPortOwnedByCgroup(o.proc(), o.groups(), c.ListenHost, c.ListenPort, p.ControlGroup); err != nil {
			return fmt.Errorf("%w: %w", errSourcePort, err)
		}
	}
	stopTimeout := stopBudget(p.TimeoutStopUSec)
	if rollback {
		// 回退还要核对原服务归属和命令行，并分别给鉴权、文本冒烟留足时间。
		total := timeoutBudget(stopTimeout, portWaitTimeout, o.timeout(), 2*checkTimeout, 2*smokeTimeout)
		var cancel context.CancelFunc
		ctx, cancel = context.WithTimeout(ctx, total)
		defer cancel()
	}
	if err = o.Manager.StopUnit(ctx, from, stopTimeout); err != nil {
		return err
	}
	if rollback && o.owns(ctx, to) {
		return o.probe(ctx, to, true)
	}
	if err = o.step(ctx, prefix+"wait_port"); err != nil {
		return err
	}
	wait, cancel := context.WithTimeout(ctx, portWaitTimeout)
	defer cancel()
	c := o.config(to)
	if err = poll(wait, func() (bool, error) { return CheckPortFree(o.proc(), c.ListenHost, c.ListenPort) }); err != nil {
		return err
	}
	if err = o.step(ctx, prefix+"start"); err != nil {
		return err
	}
	// StartUnit 会等待 ExecStartPost 的 wait-ready，后续健康检查只用剩余时间。
	ready, cancel := context.WithTimeout(ctx, o.timeout())
	defer cancel()
	if err = o.Manager.StartUnit(ready, to, timeoutBudget(o.timeout(), 30*time.Second)); err != nil {
		return err
	}
	return o.probeUntil(ctx, ready, to, rollback)
}

func (o *operation) autostart(ctx context.Context, rollback bool) error {
	from, to, prefix := o.SourceUnit, o.TargetUnit, ""
	if rollback {
		from, to, prefix = to, from, "rollback_"
	}
	if err := o.step(ctx, prefix+"enable"); err != nil {
		return err
	}
	enable := true
	if rollback {
		enable = o.SourceWasEnabled
	} else if o.Direction == "restore" {
		enable = o.originalEnabled && o.SourceWasEnabled
	}
	target, err := o.Manager.GetUnitProperties(ctx, to)
	if err != nil {
		return err
	}
	if enable && target.UnitFileState != "static" && !strings.HasPrefix(target.UnitFileState, "enabled") {
		if err := o.Manager.EnableUnit(ctx, to); err != nil {
			return err
		}
		if err := o.Manager.DaemonReload(ctx); err != nil {
			return err
		}
		target, err = o.Manager.GetUnitProperties(ctx, to)
		if err != nil {
			return err
		}
		if !strings.HasPrefix(target.UnitFileState, "enabled") {
			return errors.New("目标自启未确认")
		}
	}
	if !o.owns(ctx, to) {
		return errors.New("目标端口归属未确认")
	}
	if err := o.step(ctx, prefix+"disable"); err != nil {
		return err
	}
	source, err := o.Manager.GetUnitProperties(ctx, from)
	if err != nil {
		return err
	}
	if strings.HasPrefix(source.UnitFileState, "enabled") {
		if err := o.Manager.DisableUnit(ctx, from); err != nil {
			return err
		}
		if err := o.Manager.DaemonReload(ctx); err != nil {
			return err
		}
		source, err = o.Manager.GetUnitProperties(ctx, from)
		if err != nil {
			return err
		}
		if strings.HasPrefix(source.UnitFileState, "enabled") {
			return errors.New("来源自启未关闭")
		}
	}
	return nil
}

func (o *operation) run(ctx context.Context, recovering bool) error {
	var err error
	if !recovering {
		err = o.move(ctx, false)
	} else {
		err = errors.New("目标服务未就绪")
		if o.owns(ctx, o.TargetUnit) {
			err = o.probe(ctx, o.TargetUnit, false)
		}
		if err != nil && o.owns(ctx, o.SourceUnit) && o.probe(ctx, o.SourceUnit, true) == nil {
			return o.finish(ctx, "external_restored")
		}
	}
	if err == nil {
		err = o.autostart(ctx, false)
	}
	if err != nil {
		switch {
		case errors.Is(err, systemd.ErrJobStateUncertain):
			o.ErrorMessage = "systemd 作业状态待核对，未自动回退，请核对来源和目标服务状态。失败步骤: " + o.Step
		case errors.Is(err, errSourcePort):
			o.ErrorMessage = errSourcePort.Error()
		default:
			return o.rollback(context.WithoutCancel(ctx))
		}
		return errors.Join(err, o.finish(ctx, "failed"))
	}
	if o.Direction == "restore" {
		chainCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 30*time.Second)
		defer cancel()
		if err = o.step(chainCtx, "refresh_chain"); err == nil {
			err = o.refreshChain(chainCtx)
		}
		if err != nil {
			return o.finishAfterWriteFailure(ctx, "completed", err)
		}
		return o.finish(ctx, "completed")
	}
	if err := o.finish(ctx, "completed"); err != nil {
		return err
	}
	return o.refreshAfterFinish(ctx)
}

func (o *operation) refreshChain(ctx context.Context) error {
	if err := o.saveAutostart(ctx, "completed"); err != nil {
		return err
	}
	o.refreshSuccessors(ctx)
	return nil
}

func (o *operation) refreshSuccessors(ctx context.Context) bool {
	ctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 30*time.Second)
	defer cancel()
	key := pendingRefreshPrefix + o.ID
	_, err := o.Store.GetSetting(ctx, key)
	if errors.Is(err, sql.ErrNoRows) {
		return true
	}
	if err == nil {
		err = o.Instances.RefreshAutostartChainLocked(ctx, o.InstanceID)
	}
	if err == nil {
		err = o.Store.Write(ctx, func(tx *sql.Tx) error {
			_, err := tx.ExecContext(ctx, "DELETE FROM settings WHERE key=?", key)
			return err
		})
	}
	if err == nil {
		return true
	}
	const warning = "请在本机核对并刷新自启顺序: "
	prior, _, _ := strings.Cut(o.ErrorMessage, warning)
	if prior != "" && !strings.HasSuffix(prior, "；") {
		prior += "；"
	}
	o.ErrorMessage = prior + warning + auth.ScrubText(err.Error())
	return false
}

// 先让终态事务补写自启，再持锁刷新后继，不能按过期的顺序改服务定义。
func (o *operation) finishAfterWriteFailure(ctx context.Context, state string, cause error) error {
	if err := o.finish(ctx, state); err != nil {
		return errors.Join(cause, err)
	}
	return o.refreshAfterFinish(ctx)
}

func (o *operation) refreshAfterFinish(ctx context.Context) error {
	if o.refreshSuccessors(ctx) {
		return nil
	}
	ctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
	defer cancel()
	return o.step(ctx, o.Step)
}

func (o *operation) rollback(ctx context.Context) error {
	o.ErrorMessage = "切换失败步骤: " + o.Step
	o.TailLogs = journal(ctx, o.TargetUnit)
	err := o.move(ctx, true)
	if err == nil {
		auto, cancel := context.WithTimeout(ctx, time.Minute)
		defer cancel()
		err = o.autostart(auto, true)
	}
	state := "rolled_back"
	if err != nil {
		state = "rollback_failed"
		o.TailLogs += "\n" + journal(ctx, o.SourceUnit)
		o.ErrorMessage += "；来源服务未确认恢复，失败步骤: " + o.Step
		for _, unit := range []string{o.SourceUnit, o.TargetUnit} {
			p, e := o.Manager.GetUnitProperties(ctx, unit)
			status := "未知"
			if e == nil {
				status = fmt.Sprintf("%s/%s pid=%d %s", p.ActiveState, p.SubState, p.MainPID, p.UnitFileState)
			}
			o.ErrorMessage += "；" + unit + " " + status
		}
		o.ErrorMessage += fmt.Sprintf("\nsystemctl --user disable --now '%s'\nsystemctl --user enable --now '%s'", o.TargetUnit, o.SourceUnit)
	} else if o.Direction == "restore" && o.i.Config.Autostart != o.SourceWasEnabled {
		chainCtx, cancel := context.WithTimeout(ctx, 30*time.Second)
		defer cancel()
		if err := o.saveAutostart(chainCtx, state); err != nil {
			finishErr := o.finishAfterWriteFailure(ctx, state, err)
			return errors.Join(errors.New(o.ErrorMessage), finishErr)
		}
		o.refreshSuccessors(chainCtx)
	}
	return errors.Join(errors.New(o.ErrorMessage), o.finish(ctx, state))
}

func journal(ctx context.Context, unit string) string {
	ctx, cancel := context.WithTimeout(ctx, 3*time.Second)
	defer cancel()
	b, err := exec.CommandContext(ctx, "journalctl", "--user", "-u", unit, "-n", "10", "--no-pager", "-o", "json", "--output-fields=_PID,PRIORITY,MESSAGE").Output()
	if err != nil {
		return unit + " 日志不可用"
	}
	lines := []string{unit}
	for line := range strings.SplitSeq(string(b), "\n") {
		var entry map[string]string
		if json.Unmarshal([]byte(line), &entry) == nil {
			lines = append(lines, fmt.Sprintf("%s pid=%s priority=%s %s", entry["__REALTIME_TIMESTAMP"], entry["_PID"], entry["PRIORITY"], auth.ScrubText(entry["MESSAGE"])))
		}
	}
	return strings.Join(lines, "\n")
}

func (s *Switcher) RecoverPendingJobs(ctx context.Context) ([]SwitchJob, error) {
	pending, err := s.jobs(ctx, " WHERE finished_at IS NULL")
	if err != nil {
		return nil, err
	}
	var result []SwitchJob
	for _, j := range pending {
		o := operation{Switcher: s, SwitchJob: j}
		e := o.recover(ctx)
		result = append(result, o.SwitchJob)
		if e != nil && o.FinishedAt == nil {
			err = errors.Join(err, e)
		}
	}
	// 终态可能先于后继服务定义落盘。这里只补做刷新，不再启停服务。
	marked, e := s.jobs(ctx, ` WHERE id IN (SELECT substr(key, instr(key, ':')+1) FROM settings WHERE key GLOB '`+pendingRefreshPrefix+`*')`)
	if e != nil {
		return result, errors.Join(err, e)
	}
	for _, j := range marked {
		lease, e := s.Locker.Acquire(instance.ResourceKeys{InstanceIDs: []string{j.InstanceID, "@autostart"}}, j.ID)
		if e != nil {
			err = errors.Join(err, e)
			continue
		}
		o := operation{Switcher: s, SwitchJob: j}
		e = o.refreshAfterFinish(ctx)
		lease.Release()
		err = errors.Join(err, e)
	}
	return result, err
}

func (o *operation) recover(ctx context.Context) error {
	if o.InstanceID != "" {
		var err error
		o.i, err = o.Instances.Get(ctx, o.InstanceID)
		if errors.Is(err, sql.ErrNoRows) {
			o.i.ID = o.InstanceID
		} else if err != nil {
			return err
		} else if o.Direction == "restore" && o.i.DeletedAt == nil {
			if err = o.loadOriginal(ctx); err != nil {
				return err
			}
		}
	}
	if err := o.lock(); err != nil {
		return err
	}
	defer o.lease.Release()
	live, err := o.GetJob(ctx, o.ID)
	if err != nil || live.FinishedAt != nil {
		return err
	}
	if o.InstanceID == "" {
		// 新修订未落库，切换任务还没有停止来源服务。
		var data string
		var v TakeoverPreview
		if err = o.Store.DB().QueryRowContext(ctx, "SELECT snapshot_json FROM takeover_proposals WHERE id=?", o.ProposalID).Scan(&data); err != nil {
			return err
		}
		if err = json.Unmarshal([]byte(data), &v); err != nil {
			return err
		}
		o.i.Config = v.Config
		if o.Step == "render" {
			if e := o.Instances.CleanupUnrecordedUnit(ctx, o.TargetUnit, v.Config, v.BinaryPath); e != nil {
				o.ErrorMessage = "请检查未提交的托管服务文件: " + e.Error()
			}
		}
		if o.owns(ctx, o.SourceUnit) && o.probe(ctx, o.SourceUnit, true) == nil {
			return o.finish(ctx, "external_restored")
		}
		o.ErrorMessage += "准备中断，未确认来源服务可用"
		return o.finish(ctx, "failed")
	}
	current, err := o.Instances.Get(ctx, o.InstanceID)
	if errors.Is(err, sql.ErrNoRows) || err == nil && current.DeletedAt != nil {
		o.ErrorMessage = "关联生产实例已删除，无法继续恢复切换任务"
		return o.finish(ctx, "failed")
	}
	if err != nil {
		return err
	}
	if current.CurrentRevisionID != o.i.CurrentRevisionID {
		return errors.New("实例已变更")
	}
	o.i = current
	return o.run(ctx, true)
}
