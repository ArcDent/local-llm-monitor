package systemd

import (
	"context"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net"
	"os/exec"
	"strings"
	"sync"
	"syscall"
	"time"

	sd "github.com/coreos/go-systemd/v22/dbus"
	"github.com/godbus/dbus/v5"
)

type UnitProperties struct {
	Name, ActiveState, SubState, ControlGroup, InvocationID, FragmentPath, UnitFileState string
	MainPID, NRestarts                                                                   uint32
	StartedAt                                                                            int64 `json:"-"`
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

type FailedUnitResetter interface {
	ResetFailedUnit(ctx context.Context, name string) error
}

type bus interface {
	Subscribe() error
	ResetFailedUnitContext(context.Context, string) error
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

var ErrDisconnected = errors.New("systemd 连接已断开")

type manager struct {
	onStop     func(string, string, string)
	unitPrefix string
	mu         sync.Mutex
	conn       bus
	connGen    uint64
	parent     context.Context
	open       func(context.Context) (Manager, error) // 握手包含 Subscribe，受握手时限约束。
	now        func() time.Time
	retryAt    time.Time
	retryDelay func(time.Duration) time.Duration
	backoff    time.Duration
	connecting chan struct{}
}

func newManager(conn bus) (Manager, error) {
	if err := conn.Subscribe(); err != nil {
		conn.Close()
		return nil, fmt.Errorf("订阅 systemd 作业: %w", err)
	}
	return &manager{conn: conn, connGen: 1, now: time.Now, retryDelay: func(previous time.Duration) time.Duration {
		return min(max(time.Second, 2*previous), 30*time.Second)
	}}, nil
}

func connected(b bus) bool {
	c, ok := b.(interface{ Connected() bool })
	return b != nil && (!ok || c.Connected())
}

func disconnected(b bus, err error) bool {
	var transport *net.OpError
	return !connected(b) || errors.Is(err, dbus.ErrClosed) || errors.Is(err, net.ErrClosed) ||
		errors.Is(err, io.EOF) || errors.Is(err, io.ErrUnexpectedEOF) || errors.Is(err, io.ErrClosedPipe) ||
		errors.Is(err, syscall.EPIPE) || errors.Is(err, syscall.ECONNRESET) || errors.Is(err, syscall.ENOTCONN) || errors.As(err, &transport)
}

func (m *manager) dropLocked(gen uint64) {
	if m.connGen == gen && m.conn != nil && gen != 0 {
		slog.Warn("systemd 连接断开，正在重连")
		m.conn.Close()
		m.conn = nil
	}
}

func (m *manager) connection(ctx context.Context) (bus, uint64, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	for {
		if m.connGen == 0 {
			return nil, 0, fmt.Errorf("%w：管理器已关闭", ErrDisconnected)
		}
		if connected(m.conn) {
			return m.conn, m.connGen, nil
		}
		m.dropLocked(m.connGen)
		if m.open == nil || m.parent.Err() != nil || m.now().Before(m.retryAt) {
			return nil, 0, fmt.Errorf("%w：等待重连", ErrDisconnected)
		}
		if m.connecting == nil {
			m.connecting = make(chan struct{})
			go m.reconnect()
		}
		done := m.connecting
		m.mu.Unlock()
		select {
		case <-ctx.Done():
		case <-done:
		}
		m.mu.Lock()
		if ctx.Err() != nil {
			return nil, 0, fmt.Errorf("%w：%w", ErrDisconnected, ctx.Err())
		}
		if m.conn == nil {
			return nil, 0, fmt.Errorf("%w：重连失败", ErrDisconnected)
		}

	}
}

func (m *manager) reconnect() {
	next, err := m.open(m.parent)
	m.mu.Lock()
	defer m.mu.Unlock()
	close(m.connecting)
	m.connecting = nil
	if m.connGen == 0 || m.parent.Err() != nil {
		if next != nil {
			next.Close()
		}
		return
	}
	if err != nil {
		m.backoff = m.retryDelay(m.backoff)
		m.retryAt = m.now().Add(m.backoff)
		return
	}
	m.conn = next.(*manager).conn
	if m.onStop != nil {
		m.watchStops()
	}
	m.connGen++
	m.backoff = 0
	m.retryAt = time.Time{}
	slog.Info("systemd 连接已恢复")
}

func (m *manager) call(ctx context.Context, fn func(bus) error) error {
	for attempt := 0; ; attempt++ {
		b, gen, err := m.connection(ctx)
		if err != nil {
			return err
		}
		err = fn(b)
		if err == nil || !disconnected(b, err) {
			return err
		}
		m.mu.Lock()
		m.dropLocked(gen)
		m.mu.Unlock()
		if attempt == 1 {
			return fmt.Errorf("%w：%w", ErrDisconnected, err)
		}
	}
}

func (m *manager) Close() error {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.connGen != 0 && m.conn != nil {
		m.conn.Close()
	}
	m.connGen = 0
	return nil
}

func (m *manager) ResetFailedUnit(ctx context.Context, name string) error {
	ctx, cancel := withDefaultTimeout(ctx, defaultCallTimeout)
	defer cancel()
	return m.call(ctx, func(b bus) error { return b.ResetFailedUnitContext(ctx, name) })
}

func (m *manager) EnableUnit(ctx context.Context, name string) error {
	enable, cancel := withDefaultTimeout(ctx, defaultCallTimeout)
	defer cancel()
	if err := m.call(enable, func(b bus) error {
		_, _, err := b.EnableUnitFilesContext(enable, []string{name}, false, false)
		return err
	}); err != nil {
		return err
	}
	return m.DaemonReload(ctx)
}

func (m *manager) DisableUnit(ctx context.Context, name string) error {
	ctx, cancel := withDefaultTimeout(ctx, defaultCallTimeout)
	defer cancel()
	return m.call(ctx, func(b bus) error { _, err := b.DisableUnitFilesContext(ctx, []string{name}, false); return err })
}

func (m *manager) DaemonReload(ctx context.Context) error {
	ctx, cancel := withDefaultTimeout(ctx, defaultReloadTimeout)
	defer cancel()
	return m.call(ctx, func(b bus) error { return b.ReloadContext(ctx) })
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
	var values map[string]any
	err := m.call(ctx, func(b bus) error { var e error; values, e = b.GetAllPropertiesContext(ctx, name); return e })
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
	started, _ := values["ExecMainStartTimestamp"].(uint64)
	p.StartedAt = int64(started / 1000)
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
