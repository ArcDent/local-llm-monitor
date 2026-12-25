package systemd

import (
	"context"
	"encoding/binary"
	"errors"
	"net"
	"strings"
	"testing"
	"testing/synctest"
	"time"

	sd "github.com/coreos/go-systemd/v22/dbus"
	"github.com/godbus/dbus/v5"
)

func TestJobRemovedMatchesExactPathBeforeMethodReturns(t *testing.T) {
	synctest.Test(t, testSystemBus)
}

func signalPeer(t *testing.T, session bool) (Manager, func(string) *dbus.Message, func(dbus.Message), func(*dbus.Message, ...any)) {
	client, peer := net.Pipe()
	t.Cleanup(func() { peer.Close() })
	peer.SetDeadline(time.Now().Add(5 * time.Second))
	ctx := t.Context()
	ready := make(chan Manager, 1)
	go func() {
		defer close(ready)
		m, err := connectWithTimeout(ctx, time.Second, func(c context.Context) (handshakeConn, error) {
			conn, err := dialDirect(ctx, c, func(context.Context) (net.Conn, error) { return client, nil })
			conn.needsHello = session
			return conn, err
		})
		if err != nil {
			t.Error(err)
			return
		}
		ready <- m
	}()
	r := serveAuth(t, peer)
	read := func(method string) *dbus.Message {
		t.Helper()
		msg, err := dbus.DecodeMessage(r)
		if err != nil {
			t.Fatal(err)
		}
		if msg.Headers[dbus.FieldMember].Value() != method {
			t.Fatalf("应先调用 %s，实际为 %s", method, msg)
		}
		return msg
	}
	send := func(msg dbus.Message) {
		t.Helper()
		msg.Headers[dbus.FieldSignature] = dbus.MakeVariant(dbus.SignatureOf(msg.Body...))
		if err := msg.EncodeTo(peer, binary.LittleEndian); err != nil {
			t.Fatal(err)
		}
	}
	reply := func(msg *dbus.Message, body ...any) {
		send(dbus.Message{Type: dbus.TypeMethodReply, Headers: map[dbus.HeaderField]dbus.Variant{dbus.FieldReplySerial: dbus.MakeVariant(msg.Serial())}, Body: body})
	}
	if session {
		reply(read("Hello"), ":1.55")
		reply(read("AddMatch"))
	}
	reply(read("Subscribe"))
	m := <-ready
	if m == nil {
		t.FailNow()
	}
	t.Cleanup(func() { m.Close() })
	return m, read, send, reply
}

func testSystemBus(t *testing.T) {
	const name = "llmmon-test-race.service"
	const path = dbus.ObjectPath("/org/freedesktop/systemd1/job/42")
	m, read, send, reply := signalPeer(t, false)
	ctx := t.Context()
	result := make(chan error, 1)
	go func() {
		for _, call := range []func() error{
			func() error { return m.EnableUnit(ctx, name) },
			func() error { return m.DisableUnit(ctx, name) },
			func() error { return m.DaemonReload(ctx) },
			func() error { return m.(FailedUnitResetter).ResetFailedUnit(ctx, name) },
			func() error { return m.StartUnit(ctx, name, time.Second) },
			func() error { return m.RestartUnit(ctx, name, time.Second) },
		} {
			if err := call(); err != nil {
				result <- err
				return
			}
		}
		result <- m.StopUnit(ctx, name, 1500*time.Millisecond)
	}()
	reply(read("EnableUnitFiles"), true, []sd.EnableUnitFileChange{{Type: "symlink"}})
	reply(read("Reload"))
	reply(read("DisableUnitFiles"), []sd.DisableUnitFileChange{{Type: "unlink"}})
	reply(read("Reload"))
	reset := read("ResetFailedUnit")
	if len(reset.Body) != 1 || reset.Body[0] != name {
		t.Fatal(reset)
	}
	reply(reset)
	for _, method := range []string{"StartUnit", "RestartUnit"} {
		request := read(method)
		for _, s := range []struct {
			path   dbus.ObjectPath
			result string
		}{{path + "0", "failed"}, {path, "done"}} {
			send(dbus.Message{Type: dbus.TypeSignal, Headers: map[dbus.HeaderField]dbus.Variant{
				dbus.FieldPath:      dbus.MakeVariant(dbus.ObjectPath("/org/freedesktop/systemd1")),
				dbus.FieldInterface: dbus.MakeVariant("org.freedesktop.systemd1.Manager"),
				dbus.FieldMember:    dbus.MakeVariant("JobRemoved"),
			}, Body: []any{uint32(42), s.path, name, s.result}})
		}
		reply(request, path)
	}
	reply(read("StopUnit"), path)
	poll := read("GetAll")
	if poll.Body[0] != "org.freedesktop.systemd1.Unit" {
		t.Fatal(poll)
	}
	reply(poll, map[string]dbus.Variant{"ActiveState": dbus.MakeVariant("active")})
	reply(read("ListJobs"), []sd.JobStatus{{Id: 42, Unit: name, JobType: "stop", Status: "waiting", JobPath: path, UnitPath: "/unit"}})
	cancel := read("CancelJob")
	if cancel.Body[0] != uint32(42) {
		t.Fatal(cancel.Body)
	}
	reply(cancel)
	props := read("GetAll")
	if props.Body[0] != "" || props.Headers[dbus.FieldPath].Value() != dbus.ObjectPath("/org/freedesktop/systemd1/unit/llmmon_2dtest_2drace_2eservice") {
		t.Fatal(props)
	}
	reply(props, map[string]dbus.Variant{"ActiveState": dbus.MakeVariant("active"), "MainPID": dbus.MakeVariant(uint32(23)), "InvocationID": dbus.MakeVariant([]byte{1})})
	if err := <-result; !errors.Is(err, context.DeadlineExceeded) || errors.Is(err, ErrJobStateUncertain) {
		t.Fatalf("停止作业超时后应能确认原进程仍在运行: %v", err)
	}
}

func TestStopSignals(t *testing.T) {
	for _, session := range []bool{false, true} {
		t.Run(map[bool]string{false: "private", true: "session"}[session], func(t *testing.T) { testStopSignals(t, session) })
	}
}

func testStopSignals(t *testing.T, session bool) {
	const name = "llm-demo.service"
	const path = dbus.ObjectPath(managerPath + "/job/1342")
	const unitPath = dbus.ObjectPath(managerPath + "/unit/llm_2ddemo_2eservice")
	m, read, send, reply := signalPeer(t, session)
	var got string
	ready := make(chan struct{})
	go func() {
		m.(*manager).WatchStops("llm-", func(unit, inv, reason string) {
			if unit != name || inv != "e969" {
				t.Error(unit, inv)
			}
			got = reason
		})
		close(ready)
	}()
	if session {
		for _, member := range []string{"JobNew", "PropertiesChanged"} {
			req := read("AddMatch")
			if !strings.Contains(req.Body[0].(string), member) {
				t.Fatal(req)
			}
			reply(req)
		}
	}
	<-ready
	signal := func(p dbus.ObjectPath, iface, member string, body ...any) {
		send(dbus.Message{Type: dbus.TypeSignal, Headers: map[dbus.HeaderField]dbus.Variant{
			dbus.FieldPath: dbus.MakeVariant(p), dbus.FieldInterface: dbus.MakeVariant(iface), dbus.FieldMember: dbus.MakeVariant(member),
		}, Body: body})
	}
	changed := func(iface string, v map[string]dbus.Variant) {
		signal(unitPath, "org.freedesktop.DBus.Properties", "PropertiesChanged", systemdName+"."+iface, v, []string{})
	}
	unit := func(state string, job uint32) map[string]dbus.Variant {
		v := map[string]dbus.Variant{"ActiveState": dbus.MakeVariant(state), "InvocationID": dbus.MakeVariant([]byte{0xe9, 0x69})}
		p := dbus.ObjectPath("/")
		if job != 0 {
			p = path
		}
		v["Job"] = dbus.MakeVariant(struct {
			ID   uint32
			Path dbus.ObjectPath
		}{job, p})
		return v
	}
	service := func(code, status int32) {
		changed("Service", map[string]dbus.Variant{"MainPID": dbus.MakeVariant(uint32(0)), "ExecMainCode": dbus.MakeVariant(code), "ExecMainStatus": dbus.MakeVariant(status)})
	}
	get := func(active bool, want string) {
		t.Helper()
		v := unit("active", 0)
		v["MainPID"] = dbus.MakeVariant(uint32(42))
		if !active {
			signal(managerPath, managerInterface, "UnitRemoved", name, unitPath)
			v = unit("inactive", 0)
			v["InvocationID"], v["MainPID"] = dbus.MakeVariant([]byte{}), dbus.MakeVariant(uint32(0))
			v["ExecMainCode"], v["ExecMainStatus"] = dbus.MakeVariant(int32(0)), dbus.MakeVariant(int32(0))
		}
		done := make(chan UnitProperties, 1)
		go func() {
			p, err := m.GetUnitProperties(t.Context(), name)
			if err != nil {
				t.Error(err)
			}
			done <- p
		}()
		reply(read("GetAll"), v)
		if p := <-done; got != want || !active && p.InvocationID != "" {
			t.Fatalf("停止记录 %q，预期 %q，属性 %+v", got, want, p)
		}
	}
	get(false, "")
	get(true, "unknown")
	service(1, 0)
	changed("Unit", unit("inactive", 0))
	get(false, "exited")
	changed("Unit", unit("active", 0))
	service(2, 15)
	changed("Unit", unit("inactive", 0))
	get(false, "unknown")
	for _, tc := range []struct {
		kind         string
		code, status int32
		want         string
	}{
		{"stop", 2, 15, "requested"},
		{"gone", 2, 15, "requested"},
		{"gone", 1, 0, "requested"},
		{"reload", 2, 15, "unknown"},
	} {
		get(true, "unknown")
		changed("Unit", unit("active", 1342))
		signal(managerPath, managerInterface, "JobNew", uint32(1342), path, name)
		req := read("Get")
		if req.Headers[dbus.FieldPath].Value() != path || req.Body[1] != "JobType" {
			t.Fatal(req)
		}
		if tc.kind != "gone" {
			reply(req, dbus.MakeVariant(tc.kind))
		} else {
			send(dbus.Message{Type: dbus.TypeError, Headers: map[dbus.HeaderField]dbus.Variant{dbus.FieldReplySerial: dbus.MakeVariant(req.Serial()), dbus.FieldErrorName: dbus.MakeVariant("org.freedesktop.DBus.Error.UnknownObject")}})
		}
		changed("Unit", unit("deactivating", 1342))
		service(tc.code, tc.status)
		changed("Unit", unit("inactive", 1342))
		signal(managerPath, managerInterface, "JobRemoved", uint32(1342), path, name, "done")
		service(tc.code, tc.status)
		changed("Unit", unit("inactive", 0))
		get(false, tc.want)
	}
	get(true, "unknown")
	changed("Unit", unit("active", 1342))
	service(1, 0)
	changed("Unit", unit("inactive", 0))
	get(false, "unknown") // 丢了作业信号，但仍然看到了作业编号。
	if session {
		return
	}
	get(true, "unknown")
	service(1, 0)
	manager := m.(*manager)
	manager.conn.Close()
	next, readNext, sendNext, replyNext := signalPeer(t, false)
	read, send, reply = readNext, sendNext, replyNext
	manager.parent = t.Context()
	manager.open = func(context.Context) (Manager, error) { return next, nil }
	get(false, "unknown")
	changed("Unit", unit("inactive", 0))
	get(false, "unknown") // 新连接不能沿用旧连接未配对的退出码。
	get(true, "unknown")
	service(1, 0)
	changed("Unit", unit("inactive", 0))
	signal(managerPath, managerInterface, "UnitRemoved", name, unitPath)
	m.Close()
	if got != "exited" {
		t.Fatalf("重连后退出，网页服务关闭前没再查状态，记录为 %q", got)
	}
}
