package systemd

import (
	"cmp"
	"context"
	"encoding/hex"
	"net/url"
	"strings"
	"time"

	"github.com/godbus/dbus/v5"
)

type StopWatcher interface {
	WatchStops(prefix string, record func(unit, invocation, reason string))
}

// 每次重连都重新观察，断线期间结束的启动批次不能判成自己退出。
type jobBus struct {
	systemBus
	inspect chan func()
	done    chan struct{}
	record  func(string, string, string)
	prefix  string
	runs    map[string]observedRun
}

type observedRun struct {
	clean            bool
	jobTypeUnknown   bool
	invocation, stop string
	job              uint32
	seq              dbus.Sequence
}

func (m *manager) WatchStops(prefix string, record func(unit, invocation, reason string)) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.onStop, m.unitPrefix = record, prefix
	m.watchStops()
}

func (m *manager) watchStops() {
	b, ok := m.conn.(systemBus)
	if !ok {
		return
	}
	if b.Names()[0] != "" { // 私有连接直接接收信号，用户会话总线还要登记匹配规则。
		ctx, cancel := context.WithTimeout(b.Context(), time.Second)
		defer cancel()
		if b.AddMatchSignalContext(ctx, dbus.WithMatchSender(systemdName), dbus.WithMatchInterface(managerInterface), dbus.WithMatchMember("JobNew")) != nil ||
			b.AddMatchSignalContext(ctx, dbus.WithMatchSender(systemdName), dbus.WithMatchPathNamespace(managerPath+"/unit"), dbus.WithMatchInterface("org.freedesktop.DBus.Properties"), dbus.WithMatchMember("PropertiesChanged")) != nil {
			return
		}
	}
	w := &jobBus{systemBus: b, record: m.onStop, prefix: m.unitPrefix, inspect: make(chan func()), done: make(chan struct{}), runs: map[string]observedRun{}}
	m.conn = w
	signals := make(chan *dbus.Signal, 256)
	b.Signal(signals)
	go func() {
		defer close(w.done)
		for {
			var read func()
			select {
			case sig, ok := <-signals:
				if !ok {
					return
				}
				w.signal(sig)
				continue
			case read = <-w.inspect:
			case <-b.Context().Done():
			}
			// 返回 GetAll 或退出前，先处理已经收到的信号。
			for range len(signals) {
				w.signal(<-signals)
			}
			if read == nil {
				return
			}
			read()
		}
	}()
}

func (w *jobBus) Close() {
	w.systemBus.Close()
	<-w.done // 先写完已经收到的停止信号，再关闭数据库或启用新连接。
}

func (w *jobBus) signal(sig *dbus.Signal) {
	if sig.Name == "org.freedesktop.DBus.Properties.PropertiesChanged" && len(sig.Body) == 3 {
		// systemd 在对象路径里把特殊字节写成 _xx。
		name, _ := url.PathUnescape(strings.ReplaceAll(strings.TrimPrefix(string(sig.Path), managerPath+"/unit/"), "_", "%"))
		v, _ := sig.Body[1].(map[string]dbus.Variant)
		switch sig.Body[0] {
		case systemdName + ".Service":
			run, ok := w.runs[name]
			if ok && sig.Sequence > run.seq && v["MainPID"].Value() == uint32(0) {
				run.clean = v["ExecMainCode"].Value() == int32(1) && v["ExecMainStatus"].Value() == int32(0)
				run.seq = sig.Sequence
				w.runs[name] = run
			}
		case systemdName + ".Unit":
			w.unit(name, v["InvocationID"].Value(), v["ActiveState"].Value(), v["Job"].Value(), sig.Sequence)
		}
		return
	}
	if sig.Name != managerInterface+".JobNew" && sig.Name != managerInterface+".JobRemoved" || len(sig.Body) < 3 {
		return
	}
	name, _ := sig.Body[2].(string)
	run := w.runs[name]
	id, _ := sig.Body[0].(uint32)
	path, _ := sig.Body[1].(dbus.ObjectPath)
	if run.invocation == "" || sig.Sequence <= run.seq {
		return
	}
	run.seq = sig.Sequence
	run.jobTypeUnknown = false
	if sig.Name == managerInterface+".JobNew" {
		// JobRemoved 到达时作业对象已经消失，所以收到 JobNew 就按路径查类型。
		ctx, cancel := context.WithTimeout(w.Context(), time.Second)
		defer cancel()
		var kind dbus.Variant
		get := w.Object(systemdName, path).CallWithContext(ctx, "org.freedesktop.DBus.Properties.Get", 0, systemdName+".Job", "JobType")
		if get.Store(&kind) != nil {
			run.jobTypeUnknown = true
			run.stop = "unknown"
		} else if kind.Value() == "stop" || kind.Value() == "restart" || kind.Value() == "try-restart" {
			run.stop = "requested"
		}
	} else if run.job != id {
		run.stop = "unknown"
	}
	run.job = id
	w.runs[name] = run
}

// 服务卸掉后 GetAll 只剩空值。用同一连接上的运行批次关联先后到达的 Service 和 Unit 信号。
func (w *jobBus) unit(name string, id, state, job any, seq dbus.Sequence) {
	if !strings.HasPrefix(name, w.prefix) {
		return
	}
	b, _ := id.([]byte)
	inv := hex.EncodeToString(b)
	j, _ := job.([]any)
	run := w.runs[name]
	if seq <= run.seq || strings.Trim(inv, "0") == "" || len(j) != 2 {
		return
	}
	if state == "active" && run.invocation != inv {
		run = observedRun{invocation: inv}
		w.record(name, inv, "unknown")
	}
	if run.invocation != inv {
		return
	}
	run.seq = seq
	switch {
	case j[0] != uint32(0):
		if j[0] != run.job {
			run.stop = "unknown"
		} else if run.jobTypeUnknown && state == "deactivating" {
			// 短作业可能已消失，只有停止或重启作业会让运行中的服务进入 deactivating。
			run.stop = "requested"
		}
	case state == "active":
		run = observedRun{invocation: inv, seq: seq}
	case state == "inactive":
		if run.stop == "" && run.clean {
			run.stop = "exited"
		}
		w.record(name, inv, cmp.Or(run.stop, "unknown"))
		run = observedRun{seq: seq}
	}
	w.runs[name] = run
}

func (w *jobBus) GetAllPropertiesContext(ctx context.Context, name string) (map[string]any, error) {
	call := w.readProperties(ctx, name, "")
	var values map[string]any
	if err := call.Store(&values); err != nil {
		return nil, err
	}
	done := make(chan struct{})
	select {
	case w.inspect <- func() {
		if values["ActiveState"] == "active" {
			w.unit(name, values["InvocationID"], "active", values["Job"], call.ResponseSequence)
		}
		close(done)
	}:
		<-done
		return values, nil
	case <-w.Context().Done():
		return nil, dbus.ErrClosed
	case <-ctx.Done():
		return nil, ctx.Err()
	}
}
