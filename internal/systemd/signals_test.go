package systemd

import (
	"context"
	"encoding/binary"
	"errors"
	"net"
	"testing"
	"testing/synctest"
	"time"

	sd "github.com/coreos/go-systemd/v22/dbus"
	"github.com/godbus/dbus/v5"
)

func TestJobRemovedMatchesExactPathBeforeMethodReturns(t *testing.T) {
	synctest.Test(t, testSystemBus)
}

func testSystemBus(t *testing.T) {
	const name = "llmmon-test-race.service"
	const path = dbus.ObjectPath("/org/freedesktop/systemd1/job/42")
	client, peer := net.Pipe()
	defer peer.Close()
	peer.SetDeadline(time.Now().Add(5 * time.Second))
	ctx := t.Context()
	result := make(chan error, 1)
	go func() {
		m, err := connectWithTimeout(ctx, time.Second, func(hctx context.Context) (handshakeConn, error) {
			return dialDirect(ctx, hctx, func(context.Context) (net.Conn, error) { return client, nil })
		})
		if err != nil {
			result <- err
			return
		}
		defer m.Close()
		for _, call := range []func() error{
			func() error { return m.EnableUnit(ctx, name) },
			func() error { return m.DisableUnit(ctx, name) },
			func() error { return m.DaemonReload(ctx) },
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
	reply(read("Subscribe"))
	reply(read("EnableUnitFiles"), true, []sd.EnableUnitFileChange{{Type: "symlink"}})
	reply(read("DisableUnitFiles"), []sd.DisableUnitFileChange{{Type: "unlink"}})
	reply(read("Reload"))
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
