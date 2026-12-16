package instance

import (
	"bytes"
	"context"
	"crypto/rand"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"local-llm-monitor/internal/framework"
	"local-llm-monitor/internal/systemd"
	"local-llm-monitor/internal/unitgen"
)

func (p RestartPolicy) defaults() RestartPolicy {
	if p.RestartSec == 0 {
		p.RestartSec = 2
	}
	if p.StartLimitIntervalSec == 0 {
		p.StartLimitIntervalSec = 300
	}
	if p.StartLimitBurst == 0 {
		p.StartLimitBurst = 10
	}
	// 停止和撤销删除会直接使用旧修订，不经过保存时的秒数校验。
	if p.TimeoutStopSec <= 0 || p.TimeoutStopSec > maxPolicySeconds {
		p.TimeoutStopSec = 60
	}
	if p.HealthTimeoutSec <= 0 || p.HealthTimeoutSec > maxPolicySeconds {
		p.HealthTimeoutSec = 180
	}
	if p.UMask == "" {
		p.UMask = "0077"
	}
	return p
}

func ProbeHost(host string) string {
	switch host {
	case "0.0.0.0", "localhost":
		return "127.0.0.1"
	case "::":
		return "::1"
	}
	return host
}

func (s *Service) CommandArgs(c InstanceConfig, v framework.FrameworkVersion) ([]string, error) {
	if err := v.CheckInstanceSupport(); err != nil {
		return nil, err
	}
	return s.commandArgs(c, v), nil
}

func (s *Service) commandArgs(c InstanceConfig, v framework.FrameworkVersion) []string {
	args := []string{"--model", c.ModelPath, "--host", c.ListenHost, "--port", strconv.Itoa(c.ListenPort)}
	if c.APIKeyFile != "" {
		args = append(args, "--api-key-file", c.APIKeyFile)
	}
	for _, path := range c.CompanionPaths {
		args = append(args, "--mmproj", path)
	}
	for _, a := range c.Args {
		args = append(args, a.Flag)
		def, ok := paramDefinition(v, s.d.Catalog, a.Flag)
		if ok && def.Arity > 1 {
			args = append(args, a.Values...)
		} else if ok && def.ValueType != "bool" || !ok && a.Value != "" {
			args = append(args, a.Value)
		}
	}
	return args
}

func (s *Service) unitSpec(i Instance, v framework.FrameworkVersion, after []string) unitgen.UnitSpec {
	c := i.Config
	p := c.RestartPolicy.defaults()
	args := s.commandArgs(c, v)
	env := c.Env
	if len(v.LibPaths) > 0 {
		env = append([]unitgen.EnvPair{{Key: "LD_LIBRARY_PATH", Value: strings.Join(v.LibPaths, ":")}}, env...)
	}
	return unitgen.UnitSpec{
		InstanceID: i.ID, InstanceName: c.Name, Description: managedDescription(c), Documentation: c.Documentation, Revision: i.LastUnitRev + 1,
		BinaryPath: v.BinaryPath, Args: args, Env: env, WorkingDir: c.WorkingDir,
		AfterUnits: after, ToolBinaryPath: s.d.ToolBinaryPath, ProbeHost: ProbeHost(c.ListenHost), ListenPort: c.ListenPort,
		RestartSec: p.RestartSec, StartLimitBurst: p.StartLimitBurst, StartLimitIntervalSec: p.StartLimitIntervalSec,
		TimeoutStopSec: p.TimeoutStopSec, HealthTimeoutSec: p.HealthTimeoutSec, UMask: p.UMask,
	}
}

const managedDescriptionTag = " (managed by local-llm-monitor)"

func managedDescription(c InstanceConfig) string {
	desc := strings.TrimSpace(c.Description)
	if c.Source != "takeover" {
		return desc
	}
	if desc == "" {
		desc = c.Name
	}
	if strings.HasSuffix(desc, managedDescriptionTag) {
		return desc
	}
	return desc + managedDescriptionTag
}

func compare(spec unitgen.UnitSpec, p systemd.UnitProperties) error {
	if len(p.ExecStart) != 1 {
		return fmt.Errorf("%s 应只有一条 ExecStart", spec.InstanceName)
	}
	expected, err := unitgen.ExpectedDBusArgv(spec.BinaryPath, spec.Args)
	if err != nil {
		return err
	}
	return unitgen.ComparePreStart(expected, p.ExecStart[0])
}

type ManualEditError struct {
	Report unitgen.ManualEditReport
	Diff   string
}

func (e *ManualEditError) Error() string {
	return "服务定义或覆盖文件已被手工修改，请核对差异后确认覆盖"
}

type unitChange struct {
	previousState                        string
	validatedAt                          *int64
	wasRunning                           bool
	wasEnabled, toggle, toggled, removed bool
	next                                 Instance
	spec                                 *unitgen.UnitSpec
	path, content, summary               string
	before                               []byte
	overrides                            []string
	backups                              map[string]string
}

func inspect(path string, i Instance, p systemd.UnitProperties, content string) ([]byte, error) {
	report, err := unitgen.InspectManualEdits(path, i.LastUnitRev, i.LastUnitSHA256, p.DropInPaths)
	if err != nil {
		return nil, err
	}
	before, err := os.ReadFile(path)
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return nil, err
	}
	if report.HasEdits() {
		return before, &ManualEditError{report, unitgen.DiffUnit(string(before), content)}
	}
	return before, nil
}

func (s *Service) prepare(ctx context.Context, i Instance, v framework.FrameworkVersion, after []string, force bool) (*unitChange, error) {
	spec := s.unitSpec(i, v, after)
	ch := &unitChange{next: i, path: filepath.Join(s.d.UnitDir, i.UnitName), spec: &spec}
	var err error
	ch.content, ch.next.LastUnitSHA256, _, err = unitgen.RenderInstanceUnit(spec)
	if err != nil {
		return nil, err
	}
	ch.next.LastUnitRev = spec.Revision
	var props systemd.UnitProperties
	if i.LastUnitRev > 0 {
		props, err = s.d.Manager.GetUnitProperties(ctx, i.UnitName)
		if err != nil {
			if _, statErr := os.Stat(ch.path); !os.IsNotExist(statErr) {
				return nil, err
			}
		}
	}
	ch.previousState = props.UnitFileState
	ch.wasEnabled = strings.HasPrefix(props.UnitFileState, "enabled")
	ch.before, err = inspect(ch.path, i, props, ch.content)
	var edits *ManualEditError
	if force && errors.As(err, &edits) {
		for _, path := range edits.Report.DropInPaths {
			if filepath.Dir(path) != ch.path+".d" {
				return nil, fmt.Errorf("请先处理实例目录外的覆盖文件 %s: %w", path, err)
			}
			ch.overrides = append(ch.overrides, path)
		}
		err = nil
	}
	return ch, err
}

func (s *Service) prepareAfter(ctx context.Context, i Instance, after []string) (*unitChange, error) {
	p, err := s.d.Manager.GetUnitProperties(ctx, i.UnitName)
	if err != nil {
		return nil, err
	}
	ch := &unitChange{
		next: i, path: filepath.Join(s.d.UnitDir, i.UnitName),
		previousState: p.UnitFileState, wasEnabled: strings.HasPrefix(p.UnitFileState, "enabled"),
	}
	ch.before, err = inspect(ch.path, i, p, "")
	if err != nil {
		return nil, err
	}
	ch.next.LastUnitRev++
	ch.content, ch.next.LastUnitSHA256, _, err = unitgen.RewriteManagedAfter(ch.before, ch.next.LastUnitRev, after)
	return ch, err
}

// 调用方持有资源锁。提交失败时 publish 会回滚磁盘上的服务定义。
func (s *Service) RenderAndVerifyUnit(ctx context.Context, i Instance, after []string, commit func(Instance) error) error {
	if i.UnitName != s.d.UnitPrefix+i.Config.Name+".service" {
		return fmt.Errorf("托管服务名与实例不符")
	}
	v, err := s.d.Registry.Get(ctx, i.Config.FrameworkVersionID)
	if err != nil {
		return err
	}
	if err := ValidateConfig(i.Config, v, s.d.Catalog); err != nil {
		return err
	}
	ch, err := s.prepare(ctx, i, v, after, false)
	if err != nil {
		return err
	}
	return s.publish(ctx, []*unitChange{ch}, func() error { return commit(ch.next) })
}

// 中断时尚未记录实例 ID。只删除首版、正文未变且启动命令与接管快照一致的孤儿文件。
func (s *Service) CleanupUnrecordedUnit(ctx context.Context, unit string, cfg InstanceConfig, binary string) error {
	if !instanceName.MatchString(cfg.Name) || unit != s.d.UnitPrefix+cfg.Name+".service" {
		return errors.New("托管服务名与实例不符")
	}
	path := filepath.Join(s.d.UnitDir, unit)
	info, err := os.Lstat(path)
	if os.IsNotExist(err) {
		return nil
	}
	if err != nil {
		return err
	}
	if !info.Mode().IsRegular() {
		return errors.New("目标不是普通服务文件")
	}
	data, err := os.ReadFile(path)
	if err != nil {
		return err
	}
	id := unitgen.InitialUnitID(data)
	spec := s.unitSpec(Instance{Config: cfg}, framework.FrameworkVersion{BinaryPath: binary}, nil)
	command, err := unitgen.FormatExecStart(binary, spec.Args)
	if id == "" || err != nil || !bytes.Contains(data, []byte("\nExecStart="+command+"\n")) {
		return errors.New("目标服务文件与接管快照不符")
	}
	var known bool
	if err := s.d.Store.DB().QueryRowContext(ctx, `SELECT EXISTS(SELECT 1 FROM instances WHERE id=? OR (unit_name=? AND deleted_at IS NULL))`, id, unit).Scan(&known); err != nil || known {
		return err
	}
	if p, err := s.d.Manager.GetUnitProperties(ctx, unit); err == nil && (p.MainPID != 0 || p.ActiveState == "active" || p.ActiveState == "activating" || strings.HasPrefix(p.UnitFileState, "enabled")) {
		return errors.New("目标服务已在使用")
	}
	ch := unitChange{path: path}
	if err := ch.unchanged(data); err != nil {
		return err
	}
	if err := os.Remove(path); err != nil {
		return err
	}
	return s.d.Manager.DaemonReload(ctx)
}

// 批量校验期间用户仍可能改文件，写入和撤销前都要核对一次。
func (ch *unitChange) unchanged(want []byte) error {
	current, err := os.ReadFile(ch.path)
	if err != nil && !os.IsNotExist(err) {
		return err
	}
	if (current == nil) != (want == nil) || !bytes.Equal(current, want) {
		return &ManualEditError{unitgen.ManualEditReport{RecordMismatch: true}, unitgen.DiffUnit(string(current), ch.content)}
	}
	return nil
}

func writeUnit(path string, data []byte) error {
	tmp, err := os.CreateTemp(filepath.Dir(path), ".llm-*")
	if err != nil {
		return err
	}
	defer os.Remove(tmp.Name())
	if _, err := tmp.Write(data); err != nil {
		tmp.Close()
		return err
	}
	if err := tmp.Close(); err != nil {
		return err
	}
	return os.Rename(tmp.Name(), path)
}

func sameBody(ch *unitChange) bool {
	_, a, _ := strings.Cut(string(ch.before), "\n")
	_, b, _ := strings.Cut(ch.content, "\n")
	return a == b
}

func (s *Service) checkDelete(ctx context.Context, name string) (systemd.UnitProperties, error) {
	p, pending, err := s.unitState(ctx, name)
	switch p.ActiveState {
	case "activating":
		return p, &ConflictError{Owner: "实例正在启动加载中，请等待启动完成后再删除"}
	case "deactivating":
		return p, &ConflictError{Owner: "实例正在停止中，请等待停止完成后再删除"}
	}
	if pending {
		return p, &ConflictError{Owner: "实例存在进行中的 systemd 作业，请等待完成后再删除"}
	}
	return p, err
}

func (s *Service) planDelete(ctx context.Context, i Instance) (*unitChange, error) {
	p, err := s.checkDelete(ctx, i.UnitName)
	if err != nil {
		return nil, err
	}
	path := filepath.Join(s.d.UnitDir, i.UnitName)
	before, err := inspect(path, i, p, "")
	if err != nil {
		return nil, err
	}
	return &unitChange{path: path, next: i, before: before}, nil
}

func (s *Service) setEnabled(ctx context.Context, name string, enable bool) error {
	if enable {
		return s.d.Manager.EnableUnit(ctx, name)
	}
	return s.d.Manager.DisableUnit(ctx, name)
}

func (s *Service) undo(ctx context.Context, touched []*unitChange) (err error) {
	for _, ch := range touched {
		if ch.next.DeletedAt != nil && !ch.removed {
			continue
		}
		var expected []byte
		if ch.next.DeletedAt == nil {
			expected = []byte(ch.content)
		}
		if changed := ch.unchanged(expected); changed != nil {
			err = errors.Join(err, changed)
		} else if ch.before == nil {
			if e := os.Remove(ch.path); !os.IsNotExist(e) {
				err = errors.Join(err, e)
			}
		} else {
			err = errors.Join(err, writeUnit(ch.path, ch.before))
		}
		for path, bak := range ch.backups {
			if _, e := os.Lstat(path); os.IsNotExist(e) {
				err = errors.Join(err, os.Rename(bak, path))
			} else {
				err = errors.Join(err, fmt.Errorf("覆盖文件已变动，原内容保留在 %s", bak))
			}
		}
	}
	cleanup, cancel := context.WithTimeout(context.WithoutCancel(ctx), 10*time.Second)
	defer cancel()
	err = errors.Join(err, s.d.Manager.DaemonReload(cleanup))
	for _, ch := range touched {
		if ch.toggled {
			err = errors.Join(err, s.setEnabled(cleanup, ch.next.UnitName, ch.wasEnabled))
		}
	}
	err = errors.Join(err, s.d.Manager.DaemonReload(cleanup))
	for _, ch := range touched {
		if !ch.wasRunning || ch.next.DeletedAt == nil {
			continue
		}
		if e := s.restoreDeleted(context.WithoutCancel(ctx), ch); e != nil {
			err = errors.Join(err, fmt.Errorf("原生产实例 %s 自动恢复失败，请手动检查运行状态：%w", ch.next.Config.Name, e))
		}
	}
	return err
}

func (s *Service) restoreDeleted(ctx context.Context, ch *unitChange) error {
	check, cancel := context.WithTimeout(ctx, 3*time.Second)
	defer cancel()
	name := ch.next.UnitName
	until := time.Now().Add(time.Second)
	for {
		p, pending, err := s.unitState(check, name)
		if err != nil {
			return errors.Join(systemd.ErrJobStateUncertain, err)
		}
		if !pending && p.MainPID != 0 && (p.ActiveState == "active" || p.ActiveState == "reloading") {
			return nil
		}
		if !pending && unitStopped(p) {
			break
		}
		if time.Now().After(until) {
			return systemd.ErrJobStateUncertain
		}
		time.Sleep(100 * time.Millisecond)
	}
	if err := ch.unchanged(ch.before); err != nil {
		return err
	}
	policy := ch.next.Config.RestartPolicy.defaults()
	timeout := time.Duration(policy.HealthTimeoutSec) * time.Second
	restore, stop := context.WithTimeout(ctx, timeout)
	defer stop()
	return s.d.Manager.StartUnit(restore, name, timeout)
}

func (s *Service) publish(ctx context.Context, changes []*unitChange, commit func() error) (err error) {
	if err := os.MkdirAll(s.d.UnitDir, 0700); err != nil {
		return err
	}
	m := s.d.Manager
	var touched []*unitChange
	defer func() {
		if err == nil {
			return
		}
		if len(touched) > 0 {
			err = errors.Join(err, s.undo(ctx, touched))
		}
	}()
	for _, ch := range changes {
		if ch.next.DeletedAt != nil {
			p, err := s.checkDelete(ctx, ch.next.UnitName)
			if err != nil {
				return err
			}
			ch.wasEnabled = strings.HasPrefix(p.UnitFileState, "enabled")
			ch.wasRunning = p.MainPID != 0 && (p.ActiveState == "active" || p.ActiveState == "reloading")
			// 停止作业可能已被 systemd 接受，即使请求随后被取消。
			touched = append(touched, ch)
			if err := s.stopLocked(ctx, ch.next); err != nil {
				return err
			}
			ch.toggled = ch.wasEnabled
			if err := m.DisableUnit(ctx, ch.next.UnitName); err != nil {
				return err
			}
			if err := ch.unchanged(ch.before); err != nil {
				return err
			}
			if err := os.Remove(ch.path); err != nil {
				return err
			}
			ch.removed = true
			continue
		}
		if err := ch.unchanged(ch.before); err != nil {
			return err
		}
		if err := writeUnit(ch.path, []byte(ch.content)); err != nil {
			return err
		}
		touched = append(touched, ch)
		ch.backups = map[string]string{}
		for _, path := range ch.overrides {
			bak := path + ".disabled-" + rand.Text()
			if err := os.Rename(path, bak); err != nil {
				return err
			}
			ch.backups[path] = bak
		}
		if err := m.VerifyUnit(ctx, ch.path); err != nil {
			return err
		}
	}
	if err := m.DaemonReload(ctx); err != nil {
		return err
	}
	for _, ch := range changes {
		if ch.next.DeletedAt != nil {
			continue
		}
		p, err := m.GetUnitProperties(ctx, ch.next.UnitName)
		if err != nil {
			return err
		}
		if _, err := inspect(ch.path, ch.next, p, ch.content); err != nil {
			return err
		}
		if ch.spec != nil {
			if err := compare(*ch.spec, p); err != nil {
				return err
			}
		}
	}
	reload := false
	for _, ch := range changes {
		if ch.toggle {
			if err := s.setEnabled(ctx, ch.next.UnitName, ch.next.Config.Autostart); err != nil {
				return err
			}
			ch.toggled = true
			reload = true
		}
	}
	if reload {
		if err := m.DaemonReload(ctx); err != nil {
			return err
		}
	}
	if commit != nil {
		return commit()
	}
	return nil
}
