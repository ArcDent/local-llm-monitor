package systemd

import (
	"bufio"
	"encoding/binary"
	"io"
	"net"
	"strings"
	"testing"
	"time"

	sd "github.com/coreos/go-systemd/v22/dbus"
	"github.com/godbus/dbus/v5"
)

// 让 go-systemd 通过内存管道收发真正的 D-Bus 消息，无需本机用户总线。
func testPeer(t *testing.T) (*dbus.Conn, net.Conn) {
	client, peer := net.Pipe()
	t.Cleanup(func() { peer.Close(); client.Close() })
	peer.SetDeadline(time.Now().Add(5 * time.Second))
	c, err := dbus.NewConn(client)
	if err != nil {
		t.Fatal(err)
	}
	auth := make(chan error, 1)
	go func() { auth <- c.Auth([]dbus.Auth{dbus.AuthExternal("1000")}) }()
	r := bufio.NewReader(peer)
	for _, reply := range []string{"REJECTED EXTERNAL\r\n", "OK 0123456789abcdef0123456789abcdef\r\n", ""} {
		if _, err := r.ReadString('\n'); err != nil {
			t.Fatal(err)
		}
		if reply != "" {
			if _, err := io.WriteString(peer, reply); err != nil {
				t.Fatal(err)
			}
		}
	}
	if err := <-auth; err != nil {
		t.Fatal(err)
	}
	return c, peer
}

func TestJobRemovedMatchesExactPathBeforeMethodReturns(t *testing.T) {
	const name = "llmmon-test-race.service"
	calls, methodPeer := testPeer(t)
	signals, signalPeer := testPeer(t)
	connections := []*dbus.Conn{calls, signals}
	result := make(chan error, 1)
	go func() {
		conn, err := sd.NewConnection(func() (*dbus.Conn, error) {
			c := connections[0]
			connections = connections[1:]
			return c, nil
		})
		if err == nil {
			defer conn.Close()
			var m Manager
			m, err = newManager(conn)
			if err == nil {
				err = m.StartUnit(t.Context(), name, time.Second)
			}
		}
		result <- err
	}()
	read := func(peer net.Conn, method string) *dbus.Message {
		t.Helper()
		msg, err := dbus.DecodeMessage(peer)
		if err != nil {
			t.Fatal(err)
		}
		if msg.Headers[dbus.FieldMember].Value() != method {
			t.Fatalf("应先调用 %s，实际为 %s", method, msg)
		}
		return msg
	}
	send := func(peer net.Conn, msg dbus.Message) {
		t.Helper()
		msg.Headers[dbus.FieldSignature] = dbus.MakeVariant(dbus.SignatureOf(msg.Body...))
		if err := msg.EncodeTo(peer, binary.LittleEndian); err != nil {
			t.Fatal(err)
		}
	}
	for i, method := range []string{"AddMatch", "AddMatch", "AddMatch", "Subscribe"} {
		msg := read(signalPeer, method)
		if i == 0 && !strings.Contains(msg.Body[0].(string), "JobRemoved") {
			t.Fatalf("未订阅 JobRemoved: %v", msg.Body)
		}
		send(signalPeer, dbus.Message{Type: dbus.TypeMethodReply, Headers: map[dbus.HeaderField]dbus.Variant{dbus.FieldReplySerial: dbus.MakeVariant(msg.Serial())}})
	}
	request := read(methodPeer, "StartUnit")
	const path = dbus.ObjectPath("/org/freedesktop/systemd1/job/42")
	for _, s := range []struct {
		path   dbus.ObjectPath
		result string
	}{{path + "0", "failed"}, {path, "done"}} {
		send(signalPeer, dbus.Message{Type: dbus.TypeSignal, Headers: map[dbus.HeaderField]dbus.Variant{
			dbus.FieldPath:      dbus.MakeVariant(dbus.ObjectPath("/org/freedesktop/systemd1")),
			dbus.FieldInterface: dbus.MakeVariant("org.freedesktop.systemd1.Manager"),
			dbus.FieldMember:    dbus.MakeVariant("JobRemoved"),
		}, Body: []any{uint32(42), s.path, name, s.result}})
	}
	send(methodPeer, dbus.Message{Type: dbus.TypeMethodReply, Headers: map[dbus.HeaderField]dbus.Variant{dbus.FieldReplySerial: dbus.MakeVariant(request.Serial())}, Body: []any{path}})
	if err := <-result; err != nil {
		t.Fatal(err)
	}
}
