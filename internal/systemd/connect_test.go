package systemd

import (
	"bufio"
	"context"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"net"
	"os"
	"runtime"
	"slices"
	"strings"
	"syscall"
	"testing"
	"testing/synctest"
	"time"

	sd "github.com/coreos/go-systemd/v22/dbus"
	"github.com/godbus/dbus/v5"
)

func TestSessionBusAddresses(t *testing.T) {
	t.Setenv("XDG_RUNTIME_DIR", "/run/user/1200")
	for address, want := range map[string][]string{
		"": {"/run/user/1200/bus"},
		"tcp:host=example;unix:path=/a%20b%2Cc,guid=123,unix:abstract=bus%3B1;unix:path=/d+e": {"/a b,c", "@bus;1", "/d+e"},
		"autolaunch:":       nil,
		"unix:path=/bad%xx": nil,
	} {
		t.Setenv("DBUS_SESSION_BUS_ADDRESS", address)
		got, err := sessionBusAddresses()
		if !slices.Equal(got, want) || (err != nil) != (want == nil) {
			t.Errorf("解析 %q 得到 %q, %v", address, got, err)
		}
	}
}

func serveAuth(t *testing.T, peer net.Conn) *bufio.Reader {
	t.Helper()
	r := bufio.NewReader(peer)
	for _, reply := range []string{"REJECTED EXTERNAL\r\n", "OK 0123456789abcdef0123456789abcdef\r\n", ""} {
		if _, err := r.ReadString('\n'); err != nil {
			t.Errorf("读取认证失败: %v", err)
			return r
		}
		if reply != "" {
			if _, err := io.WriteString(peer, reply); err != nil {
				t.Errorf("写入认证响应失败: %v", err)
				return r
			}
		}
	}
	return r
}

func handshakePeer(t *testing.T, peer net.Conn, needsHello bool, stall string, timeout time.Duration) error {
	defer peer.Close()
	peer.SetDeadline(time.Now().Add(timeout))
	if stall == "Auth" {
		n, err := io.Copy(io.Discard, peer)
		if n == 0 {
			return errors.New("未收到认证请求")
		}
		return err
	}
	r := serveAuth(t, peer)
	methods := []string{"Subscribe"}
	if needsHello {
		methods = []string{"Hello", "AddMatch", "Subscribe"}
	}
	for _, method := range methods {
		msg, err := dbus.DecodeMessage(r)
		if err != nil {
			return err
		}
		if msg.Headers[dbus.FieldMember].Value() != method {
			return fmt.Errorf("应先调用 %s，收到 %s", method, msg)
		}
		if method == "AddMatch" && !strings.Contains(msg.Body[0].(string), "JobRemoved") {
			return fmt.Errorf("信号规则不符: %v", msg.Body)
		}
		if stall == method {
			break
		}
		reply := dbus.Message{Type: dbus.TypeMethodReply, Headers: map[dbus.HeaderField]dbus.Variant{dbus.FieldReplySerial: dbus.MakeVariant(msg.Serial())}}
		if method == "Hello" {
			reply.Body = []any{":1.23"}
		}
		if method == "AddMatch" && stall == "reject" {
			reply.Type = dbus.TypeError
			reply.Headers[dbus.FieldErrorName] = dbus.MakeVariant("org.freedesktop.DBus.Error.MatchRuleInvalid")
			reply.Body = []any{"拒绝匹配"}
		}
		reply.Headers[dbus.FieldSignature] = dbus.MakeVariant(dbus.SignatureOf(reply.Body...))
		if err := reply.EncodeTo(peer, binary.LittleEndian); err != nil {
			return err
		}
		if reply.Type == dbus.TypeError {
			break
		}
	}
	if _, err := r.ReadByte(); !errors.Is(err, io.EOF) {
		return fmt.Errorf("预期关闭连接，不应再发消息: %v", err)
	}
	return nil
}

func TestSessionBusHandshake(t *testing.T) {
	// macOS 的 Unix 套接字路径长度有限，测试目录用短路径。
	t.Chdir(t.TempDir())
	listener, err := net.Listen("unix", "bus")
	if runtime.GOOS == "darwin" && errors.Is(err, syscall.EPERM) {
		testSessionHandshake(t, nil)
		return
	}
	if err != nil {
		t.Fatal(err)
	}
	defer listener.Close()
	testSessionHandshake(t, listener)
}

func TestSessionHandshakeOverPipe(t *testing.T) {
	testSessionHandshake(t, nil)
}

func testSessionHandshake(t *testing.T, listener net.Listener) {
	t.Setenv("XDG_RUNTIME_DIR", ".")
	handshakeTimeout := time.Second
	closeTimeout := 5 * time.Second
	maxElapsed := 3 * time.Second
	if listener == nil {
		handshakeTimeout = 100 * time.Millisecond
		closeTimeout = time.Second
	}
	for _, stall := range []string{"Auth", "AddMatch", "reject", "success"} {
		t.Run(stall, func(t *testing.T) {
			t.Setenv("DBUS_SESSION_BUS_ADDRESS", "unix:path=bus-missing;unix:path=bus")
			tries := 1
			if stall == "reject" || stall == "success" {
				t.Setenv("DBUS_SESSION_BUS_ADDRESS", "")
			} else if listener == nil {
				tries = 5
			}
			attempt := func(t *testing.T) {
				closed := make(chan error, 1)
				dial := (&net.Dialer{}).DialContext
				if listener == nil {
					dial = func(ctx context.Context, network, path string) (net.Conn, error) {
						if _, ok := ctx.Deadline(); !ok || network != "unix" {
							t.Fatal("拨号未使用限时 unix 连接")
						}
						if path != "bus" {
							return nil, os.ErrNotExist
						}
						client, peer := net.Pipe()
						go func() { closed <- handshakePeer(t, peer, true, stall, closeTimeout) }()
						return client, nil
					}
				} else {
					go func() {
						peer, err := listener.Accept()
						if err == nil {
							err = handshakePeer(t, peer, true, stall, closeTimeout)
						}
						closed <- err
					}()
				}
				start := time.Now()
				m, err := connectUserManager(t.Context(), handshakeTimeout, dial)
				elapsed := time.Since(start)
				if m != nil {
					m.Close()
				}
				select {
				case e := <-closed:
					if e != nil {
						t.Fatal(e)
					}
				case <-time.After(closeTimeout):
					t.Fatal("套接字没有关闭")
				}
				switch stall {
				case "success":
					if m == nil || err != nil {
						t.Fatal(err)
					}
				case "reject":
					if m != nil || err == nil || !strings.Contains(err.Error(), "拒绝匹配") {
						t.Fatalf("未保留首条匹配错误: %v", err)
					}
				default:
					if listener == nil && elapsed != handshakeTimeout {
						t.Fatalf("握手耗时 %v，期望 %v", elapsed, handshakeTimeout)
					}
					if m != nil || !errors.Is(err, context.DeadlineExceeded) || elapsed > maxElapsed {
						t.Fatalf("未按时返回: %v, %v", elapsed, err)
					}
				}
			}
			if listener == nil {
				for range tries {
					synctest.Test(t, attempt)
				}
				return
			}
			before := runtime.NumGoroutine()
			for range tries {
				attempt(t)
			}
			runtime.GC()
			for end := time.Now().Add(500 * time.Millisecond); runtime.NumGoroutine() > before && time.Now().Before(end); {
				time.Sleep(10 * time.Millisecond)
			}
			after := runtime.NumGoroutine()
			t.Logf("重试 %d 次，协程数 %d / %d", tries, before, after)
			if after > before {
				t.Fatalf("重试后残留 %d 个协程", after-before)
			}
		})
	}
}

func connectTestBus(t *testing.T, subscribeDelay time.Duration) (Manager, error) {
	t.Helper()
	return connectWithTimeout(t.Context(), 2*time.Second, func(hctx context.Context) (handshakeConn, error) {
		return dialDirect(t.Context(), hctx, func(context.Context) (net.Conn, error) {
			client, peer := net.Pipe()
			t.Cleanup(func() { peer.Close(); client.Close() })
			go func() {
				r := serveAuth(t, peer)
				msg, err := dbus.DecodeMessage(r)
				if err != nil || msg.Headers[dbus.FieldMember].Value() != "Subscribe" {
					t.Errorf("私有端点应直接订阅，不发送 Hello 或总线匹配规则: %v, %v", msg, err)
					peer.Close()
					return
				}
				time.Sleep(subscribeDelay)
				reply := dbus.Message{Type: dbus.TypeMethodReply, Headers: map[dbus.HeaderField]dbus.Variant{dbus.FieldReplySerial: dbus.MakeVariant(msg.Serial())}}
				_ = reply.EncodeTo(peer, binary.LittleEndian)
			}()
			return client, nil
		})
	})
}

func TestDialDirectSkipsHelloAndCompletesHandshake(t *testing.T) {
	m, err := connectTestBus(t, 0)
	if err != nil {
		t.Fatal(err)
	}
	m.Close()
}

func TestSubscribeAtHandshakeDeadline(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		for _, delay := range []time.Duration{2*time.Second - 1, 2 * time.Second} {
			m, err := connectTestBus(t, delay)
			if delay == 2*time.Second {
				if m != nil || !errors.Is(err, context.DeadlineExceeded) {
					t.Fatalf("握手已到期却返回 %v, %v", m, err)
				}
				continue
			}
			if err != nil {
				t.Fatal(err)
			}
			time.Sleep(time.Second)
			synctest.Wait()
			if !m.(*manager).conn.(systemBus).Connected() {
				t.Fatal("握手成功后连接被超时监听关闭")
			}
			m.Close()
		}
	})
}

func TestConnectTimeoutWhenPeerStopsReading(t *testing.T) {
	start := time.Now()
	_, err := connectWithTimeout(t.Context(), 150*time.Millisecond, func(hctx context.Context) (handshakeConn, error) {
		return dialDirect(t.Context(), hctx, func(context.Context) (net.Conn, error) {
			// net.Pipe 没有写缓冲，对端读完 BEGIN 就停止，第一次写入必然阻塞。
			client, peer := net.Pipe()
			watchdog := time.AfterFunc(2*time.Second, func() { peer.Close() })
			t.Cleanup(func() { watchdog.Stop(); peer.Close(); client.Close() })
			go serveAuth(t, peer)
			return client, nil
		})
	})
	if elapsed := time.Since(start); !errors.Is(err, context.DeadlineExceeded) || elapsed > time.Second {
		t.Fatalf("握手写入未按时中止: %v, %v", elapsed, err)
	}
}

func TestConnectTimeoutWhenAuthStalls(t *testing.T) {
	start := time.Now()
	_, err := connectWithTimeout(t.Context(), 120*time.Millisecond, func(hctx context.Context) (handshakeConn, error) {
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
	t.Setenv("XDG_RUNTIME_DIR", ".")
	t.Setenv("DBUS_SESSION_BUS_ADDRESS", "")
	for _, tc := range []struct {
		name    string
		elapsed time.Duration
		wantErr error
		limits  []time.Duration
	}{
		{"retry", time.Second, nil, []time.Duration{time.Second, 2 * time.Second}},
		{"fallback", defaultHandshakeTimeout, nil, []time.Duration{time.Second, 2 * time.Second, 4 * time.Second, 3 * time.Second, defaultHandshakeTimeout}},
		{"cancel", 50 * time.Millisecond, context.Canceled, []time.Duration{time.Second}},
	} {
		synctest.Test(t, func(t *testing.T) {
			ctx, cancel := context.WithCancel(t.Context())
			defer cancel()
			if tc.name == "cancel" {
				time.AfterFunc(tc.elapsed, cancel)
			}
			var limits []time.Duration
			start := time.Now()
			m, err := connectUserManager(ctx, defaultHandshakeTimeout, func(hctx context.Context, _, path string) (net.Conn, error) {
				deadline, _ := hctx.Deadline()
				limits = append(limits, time.Until(deadline))
				stall := "Subscribe"
				if path == "bus" || tc.name == "retry" && len(limits) == 2 {
					stall = ""
				}
				client, peer := net.Pipe()
				go func() {
					if err := handshakePeer(t, peer, path == "bus", stall, defaultHandshakeTimeout); err != nil {
						t.Error(err)
					}
				}()
				return client, nil
			})
			if m != nil {
				m.Close()
			}
			elapsed := time.Since(start)
			if elapsed != tc.elapsed || !slices.Equal(limits, tc.limits) || !errors.Is(err, tc.wantErr) || (m == nil) != (tc.wantErr != nil) {
				t.Fatalf("%s: 握手时限 %v，耗时 %v，错误 %v", tc.name, limits, elapsed, err)
			}
		})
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
	if len(b.deadlines) != 5 {
		t.Fatalf("记录次数不符: %v", b.deadlines)
	}
	for i, has := range b.deadlines {
		if !has {
			t.Fatalf("第 %d 次 D-Bus 调用缺少默认超时", i)
		}
	}
}
