package systemd

import (
	"context"
	"path"
	"strconv"

	sd "github.com/coreos/go-systemd/v22/dbus"
	"github.com/godbus/dbus/v5"
)

const (
	systemdName      = "org.freedesktop.systemd1"
	managerInterface = systemdName + ".Manager"
	managerPath      = "/org/freedesktop/systemd1"
)

// go-systemd 的 NewConnection 会忽略首条 AddMatch 失败，改用已确认匹配的连接。
type systemBus struct{ *dbus.Conn }

func (b systemBus) call(ctx context.Context, method string, args ...any) *dbus.Call {
	return b.Object(systemdName, managerPath).CallWithContext(ctx, managerInterface+"."+method, 0, args...)
}

func (b systemBus) Close()                                  { b.Conn.Close() }
func (b systemBus) Subscribe() error                        { return b.call(b.Context(), "Subscribe").Store() }
func (b systemBus) ReloadContext(ctx context.Context) error { return b.call(ctx, "Reload").Store() }
func (b systemBus) CancelJobContext(ctx context.Context, id uint32) error {
	return b.call(ctx, "CancelJob", id).Store()
}

func (b systemBus) ListJobsContext(ctx context.Context) ([]sd.JobStatus, error) {
	var jobs []sd.JobStatus
	err := b.call(ctx, "ListJobs").Store(&jobs)
	return jobs, err
}

func (b systemBus) EnableUnitFilesContext(ctx context.Context, files []string, runtime, force bool) (bool, []sd.EnableUnitFileChange, error) {
	var enabled bool
	var changes []sd.EnableUnitFileChange
	err := b.call(ctx, "EnableUnitFiles", files, runtime, force).Store(&enabled, &changes)
	return enabled, changes, err
}

func (b systemBus) DisableUnitFilesContext(ctx context.Context, files []string, runtime bool) ([]sd.DisableUnitFileChange, error) {
	var changes []sd.DisableUnitFileChange
	err := b.call(ctx, "DisableUnitFiles", files, runtime).Store(&changes)
	return changes, err
}

func (b systemBus) GetUnitPropertiesContext(ctx context.Context, name string) (map[string]any, error) {
	return b.properties(ctx, name, systemdName+".Unit")
}

func (b systemBus) GetAllPropertiesContext(ctx context.Context, name string) (map[string]any, error) {
	return b.properties(ctx, name, "")
}

func (b systemBus) properties(ctx context.Context, name, iface string) (map[string]any, error) {
	var values map[string]any
	err := b.readProperties(ctx, name, iface).Store(&values)
	return values, err
}

func (b systemBus) readProperties(ctx context.Context, name, iface string) *dbus.Call {
	obj := b.Object(systemdName, dbus.ObjectPath(managerPath+"/unit/"+sd.PathBusEscape(name)))
	return obj.CallWithContext(ctx, "org.freedesktop.DBus.Properties.GetAll", 0, iface)
}

func (b systemBus) ResetFailedUnitContext(ctx context.Context, name string) error {
	return b.call(ctx, "ResetFailedUnit", name).Store()
}

func (b systemBus) StartUnitContext(ctx context.Context, name, mode string, done chan<- string) (int, error) {
	return b.submit(ctx, "StartUnit", name, mode, done)
}
func (b systemBus) StopUnitContext(ctx context.Context, name, mode string, done chan<- string) (int, error) {
	return b.submit(ctx, "StopUnit", name, mode, done)
}
func (b systemBus) RestartUnitContext(ctx context.Context, name, mode string, done chan<- string) (int, error) {
	return b.submit(ctx, "RestartUnit", name, mode, done)
}

func (b systemBus) submit(ctx context.Context, method, name, mode string, done chan<- string) (int, error) {
	// JobRemoved 可以早于提交应答到达，先接收信号，拿到完整路径后再匹配。
	signals := make(chan *dbus.Signal, 16)
	b.Signal(signals)
	var job dbus.ObjectPath
	if err := b.call(ctx, method, name, mode).Store(&job); err != nil {
		b.RemoveSignal(signals)
		return 0, err
	}
	go func() {
		defer b.RemoveSignal(signals)
		for {
			select {
			case <-ctx.Done():
				return
			case sig, ok := <-signals:
				if !ok {
					return
				}
				if sig.Name == managerInterface+".JobRemoved" && len(sig.Body) == 4 && sig.Body[1] == job {
					result, _ := sig.Body[3].(string)
					done <- result
					return
				}
			}
		}
	}()
	id, err := strconv.ParseUint(path.Base(string(job)), 10, 32)
	if err != nil {
		// 仍可按完整路径等信号，但不能用解析失败的编号撤销作业。
		return 0, nil
	}
	return int(id), nil
}
