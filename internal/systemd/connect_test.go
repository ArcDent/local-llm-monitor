package systemd

import (
	"bufio"
	"context"
	"encoding/binary"
	"errors"
	"io"
	"net"
	"sync"
	"testing"
	"time"

	sd "github.com/coreos/go-systemd/v22/dbus"
	"github.com/godbus/dbus/v5"
)

func serveAuth(t *testing.T, peer net.Conn) {
	t.Helper()
	r := bufio.NewReader(peer)
	for _, reply := range []string{"REJECTED EXTERNAL\r\n", "OK 0123456789abcdef0123456789abcdef\r\n", ""} {
		if _, err := r.ReadString('\n'); err != nil {
			t.Errorf("读取认证失败: %v", err)
			return
		}
		if reply != "" {
			if _, err := io.WriteString(peer, reply); err != nil {
				t.Errorf("写入认证响应失败: %v", err)
				return
			}
		}
	}
}

func TestDialDirectSkipsHelloAndCompletesHandshake(t *testing.T) {
	var (
		mu      sync.Mutex
		peers   []net.Conn
		methods []string
	)
	m, err := connectWithTimeout(t.Context(), 2*time.Second, func(hctx context.Context) (*dbus.Conn, error) {
		return dialDirect(t.Context(), hctx, func(context.Context) (net.Conn, error) {
			client, peer := net.Pipe()
			t.Cleanup(func() { peer.Close(); client.Close() })
			mu.Lock()
			idx := len(peers)
			peers = append(peers, peer)
			mu.Unlock()
			go func() {
				serveAuth(t, peer)
				if idx == 1 {
					for range 4 {
						msg, err := dbus.DecodeMessage(peer)
						if err != nil {
							return
						}
						member, _ := msg.Headers[dbus.FieldMember].Value().(string)
						mu.Lock()
						methods = append(methods, member)
						mu.Unlock()
						reply := dbus.Message{
							Type:    dbus.TypeMethodReply,
							Headers: map[dbus.HeaderField]dbus.Variant{dbus.FieldReplySerial: dbus.MakeVariant(msg.Serial())},
						}
						reply.Headers[dbus.FieldSignature] = dbus.MakeVariant(dbus.SignatureOf(reply.Body...))
						_ = reply.EncodeTo(peer, binary.LittleEndian)
					}
				}
			}()
			return client, nil
		})
	})
	if err != nil {
		t.Fatalf("私有直连握手失败: %v", err)
	}
	defer m.Close()
	mu.Lock()
	defer mu.Unlock()
	for _, method := range methods {
		if method == "Hello" {
			t.Fatalf("私有连接不应发送 Hello，收到调用序列: %v", methods)
		}
	}
	if len(methods) != 4 || methods[3] != "Subscribe" {
		t.Fatalf("预期完成 3 次 AddMatch 与 1 次 Subscribe，实际: %v", methods)
	}
}

func TestConnectTimeoutWhenAuthStalls(t *testing.T) {
	start := time.Now()
	_, err := connectWithTimeout(t.Context(), 120*time.Millisecond, func(hctx context.Context) (*dbus.Conn, error) {
		return dialDirect(t.Context(), hctx, func(context.Context) (net.Conn, error) {
			client, peer := net.Pipe()
			t.Cleanup(func() { peer.Close(); client.Close() })
			// 对端接受连接后不回复认证，模拟 systemd 繁忙阻塞。
			go func() { _, _ = io.Copy(io.Discard, peer) }()
			return client, nil
		})
	})
	if !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("预期超时错误，实际: %v", err)
	}
	if elapsed := time.Since(start); elapsed > 2*time.Second {
		t.Fatalf("认证超时耗时过长: %v", elapsed)
	}
}

func TestConnectTimeoutWhenSubscribeStalls(t *testing.T) {
	var (
		mu    sync.Mutex
		count int
	)
	start := time.Now()
	_, err := connectWithTimeout(t.Context(), 150*time.Millisecond, func(hctx context.Context) (*dbus.Conn, error) {
		return dialDirect(t.Context(), hctx, func(context.Context) (net.Conn, error) {
			client, peer := net.Pipe()
			t.Cleanup(func() { peer.Close(); client.Close() })
			mu.Lock()
			idx := count
			count++
			mu.Unlock()
			go func() {
				serveAuth(t, peer)
				if idx == 1 {
					// 丢弃 AddMatch/Subscribe，不回包。
					_, _ = io.Copy(io.Discard, peer)
				}
			}()
			return client, nil
		})
	})
	if !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("预期订阅握手超时，实际: %v", err)
	}
	if elapsed := time.Since(start); elapsed > 2*time.Second {
		t.Fatalf("订阅超时耗时过长: %v", elapsed)
	}
}

type deadlineBus struct {
	fakeBus
	deadlines []bool
}

func (b *deadlineBus) record(ctx context.Context) {
	_, ok := ctx.Deadline()
	b.deadlines = append(b.deadlines, ok)
}

func (b *deadlineBus) EnableUnitFilesContext(ctx context.Context, _ []string, _, _ bool) (bool, []sd.EnableUnitFileChange, error) {
	b.record(ctx)
	return true, nil, nil
}
func (b *deadlineBus) DisableUnitFilesContext(ctx context.Context, _ []string, _ bool) ([]sd.DisableUnitFileChange, error) {
	b.record(ctx)
	return nil, nil
}
func (b *deadlineBus) ReloadContext(ctx context.Context) error {
	b.record(ctx)
	return nil
}
func (b *deadlineBus) GetAllPropertiesContext(ctx context.Context, _ string) (map[string]any, error) {
	b.record(ctx)
	return map[string]any{}, nil
}

func TestManagerMethodsApplyDefaultDeadline(t *testing.T) {
	b := &deadlineBus{}
	m, err := newManager(b)
	if err != nil {
		t.Fatal(err)
	}
	bg := context.Background()
	if err := m.EnableUnit(bg, "a.service"); err != nil {
		t.Fatal(err)
	}
	if err := m.DisableUnit(bg, "a.service"); err != nil {
		t.Fatal(err)
	}
	if err := m.DaemonReload(bg); err != nil {
		t.Fatal(err)
	}
	if _, err := m.GetUnitProperties(bg, "a.service"); err != nil {
		t.Fatal(err)
	}
	if len(b.deadlines) != 4 {
		t.Fatalf("记录次数不符: %v", b.deadlines)
	}
	for i, has := range b.deadlines {
		if !has {
			t.Fatalf("第 %d 次 D-Bus 调用缺少默认超时", i)
		}
	}
}
