package systemd

import (
	"context"
	"encoding/hex"
	"fmt"
	"os/exec"
	"strings"
	"sync/atomic"
	"time"

	sd "github.com/coreos/go-systemd/v22/dbus"
)

type UnitProperties struct {
	Name, ActiveState, SubState, ControlGroup, InvocationID, FragmentPath, UnitFileState string
	MainPID, NRestarts                                                                   uint32
	TimeoutStopUSec                                                                      uint64
	DropInPaths                                                                          []string
	ExecStart                                                                            [][]string
}

type Manager interface {
	StartUnit(ctx context.Context, name string, timeout time.Duration) error
	StopUnit(ctx context.Context, name string, timeout time.Duration) error
	RestartUnit(ctx context.Context, name string, timeout time.Duration) error
	EnableUnit(ctx context.Context, name string) error
	DisableUnit(ctx context.Context, name string) error
	DaemonReload(ctx context.Context) error
	GetUnitProperties(ctx context.Context, name string) (UnitProperties, error)
	VerifyUnit(ctx context.Context, unitPath string) error
	Close() error
}

type ActiveJob struct {
	ID    uint32
	Unit  string
	Type  string
	State string
}

type JobInspector interface {
	ListUnitJobs(ctx context.Context, name string) ([]ActiveJob, error)
}

type bus interface {
	Subscribe() error
	StartUnitContext(context.Context, string, string, chan<- string) (int, error)
	StopUnitContext(context.Context, string, string, chan<- string) (int, error)
	RestartUnitContext(context.Context, string, string, chan<- string) (int, error)
	ListJobsContext(context.Context) ([]sd.JobStatus, error)
	CancelJobContext(context.Context, uint32) error
	GetUnitPropertiesContext(context.Context, string) (map[string]any, error)
	GetAllPropertiesContext(context.Context, string) (map[string]any, error)
	EnableUnitFilesContext(context.Context, []string, bool, bool) (bool, []sd.EnableUnitFileChange, error)
	DisableUnitFilesContext(context.Context, []string, bool) ([]sd.DisableUnitFileChange, error)
	ReloadContext(context.Context) error
	Close()
}

type manager struct {
	connGen uint64
	conn    bus
}

var nextConnGen atomic.Uint64

func newManager(conn bus) (Manager, error) {
	// 先让管理器开始发送信号，再开放作业调用。
	if err := conn.Subscribe(); err != nil {
		conn.Close()
		return nil, fmt.Errorf("订阅 systemd 作业: %w", err)
	}
	return &manager{conn: conn, connGen: nextConnGen.Add(1)}, nil
}

func (m *manager) Close() error {
	atomic.StoreUint64(&m.connGen, 0)
	m.conn.Close()
	return nil
}

func (m *manager) EnableUnit(ctx context.Context, name string) error {
	ctx, cancel := withDefaultTimeout(ctx, defaultCallTimeout)
	defer cancel()
	_, _, err := m.conn.EnableUnitFilesContext(ctx, []string{name}, false, false)
	return err
}

func (m *manager) DisableUnit(ctx context.Context, name string) error {
	ctx, cancel := withDefaultTimeout(ctx, defaultCallTimeout)
	defer cancel()
	_, err := m.conn.DisableUnitFilesContext(ctx, []string{name}, false)
	return err
}

func (m *manager) DaemonReload(ctx context.Context) error {
	ctx, cancel := withDefaultTimeout(ctx, defaultReloadTimeout)
	defer cancel()
	return m.conn.ReloadContext(ctx)
}

func (m *manager) VerifyUnit(ctx context.Context, unitPath string) error {
	ctx, cancel := withDefaultTimeout(ctx, defaultCallTimeout)
	defer cancel()
	out, err := exec.CommandContext(ctx, "systemd-analyze", "--user", "verify", unitPath).CombinedOutput()
	if err != nil {
		return fmt.Errorf("校验 %s: %w: %s", unitPath, err, strings.TrimSpace(string(out)))
	}
	return nil
}

func (m *manager) GetUnitProperties(ctx context.Context, name string) (UnitProperties, error) {
	ctx, cancel := withDefaultTimeout(ctx, defaultCallTimeout)
	defer cancel()
	values, err := m.conn.GetAllPropertiesContext(ctx, name)
	if err != nil {
		return UnitProperties{}, err
	}
	var p UnitProperties
	p.Name, _ = values["Id"].(string)
	p.ActiveState, _ = values["ActiveState"].(string)
	p.SubState, _ = values["SubState"].(string)
	p.ControlGroup, _ = values["ControlGroup"].(string)
	id, _ := values["InvocationID"].([]byte)
	p.InvocationID = hex.EncodeToString(id)
	p.FragmentPath, _ = values["FragmentPath"].(string)
	p.UnitFileState, _ = values["UnitFileState"].(string)
	p.MainPID, _ = values["MainPID"].(uint32)
	p.NRestarts, _ = values["NRestarts"].(uint32)
	p.TimeoutStopUSec, _ = values["TimeoutStopUSec"].(uint64)
	p.DropInPaths, _ = values["DropInPaths"].([]string)
	commands, ok := values["ExecStart"].([][]any)
	if !ok && values["ExecStart"] != nil {
		return UnitProperties{}, fmt.Errorf("%s: ExecStart 不是命令数组", name)
	}
	for i, command := range commands {
		// ExecStart 元组第二项才是完整 argv，第一项是可执行文件路径。
		if len(command) < 2 {
			return UnitProperties{}, fmt.Errorf("%s: ExecStart[%d] 缺少参数", name, i)
		}
		argv, ok := command[1].([]string)
		if !ok {
			return UnitProperties{}, fmt.Errorf("%s: ExecStart[%d] 参数不是字符串数组", name, i)
		}
		p.ExecStart = append(p.ExecStart, argv)
	}
	return p, nil
}
