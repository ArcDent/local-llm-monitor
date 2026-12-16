package httpapi

import (
	"context"
	"database/sql"
	"errors"
	"net"
	"net/http"
	"net/netip"
	"sync/atomic"
	"syscall"
	"testing"
	"testing/synctest"
	"time"
)

func TestRemoteRollbackWaitingForAddress(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		a := testAPI(t)
		defer a.Close()
		d := &a.listeners
		const old = "100.64.0.10:9010"
		if err := a.Store.SetSetting(t.Context(), "remote", `{"enabled":true,"listen":"`+old+`"}`); err != nil {
			t.Fatal(err)
		}
		var checks atomic.Int32
		d.lookup = func(netip.Addr) (string, error) {
			checks.Add(1)
			return "", syscall.EADDRNOTAVAIL
		}
		var local, candidate pipeListener
		d.bind = func(addr, _ string) (net.Listener, error) {
			ctx, cancel := context.WithCancel(t.Context())
			l := pipeListener{idleListener{nil, ctx, cancel}, make(chan net.Conn)}
			if addr == localAddr {
				local = l
			} else {
				candidate = l
			}
			return l, nil
		}
		if err := a.Start(t.Context(), 8765); err != nil || d.Status() != "waiting_for_address" {
			t.Fatal(err, d.Status())
		}
		stale := d.timer
		ctx, cancel := context.WithCancel(t.Context())
		defer cancel()
		// 占住 SQLite 写队列，让试绑和写入失败之间的状态可观察。
		go a.Store.Write(t.Context(), func(*sql.Tx) error { <-ctx.Done(); return nil })
		synctest.Wait()
		done := make(chan error, 1)
		go func() {
			_, err := a.ConfigureRemote(ctx, RemoteConfig{Enabled: true, Listen: "127.0.0.1:9011"})
			done <- err
		}()
		synctest.Wait()
		if candidate.ctx == nil || candidate.ctx.Err() != nil || d.Status() != "waiting_for_address" || a.RemoteStatus()["config"].(RemoteConfig).Listen != old {
			t.Error("配置写入前应仅试绑新地址，仍显示旧地址的等待状态")
		}
		checkLocal := func() {
			t.Helper()
			c := http.Client{Timeout: time.Second, Transport: &http.Transport{DialContext: local.dial, DisableKeepAlives: true}}
			resp, err := c.Get("http://" + localAddr + "/api/host")
			if err != nil {
				t.Fatal(err)
			}
			resp.Body.Close()
			if resp.StatusCode != http.StatusUnauthorized {
				t.Fatal(resp.Status)
			}
		}
		checkLocal()
		cancel()
		if err := <-done; !errors.Is(err, context.Canceled) {
			t.Fatal(err)
		}
		if candidate.ctx.Err() == nil {
			t.Error("回滚后新监听仍未关闭")
		} else if conn, err := candidate.dial(t.Context(), "tcp", "127.0.0.1:9011"); err == nil {
			conn.Close()
			t.Error("回滚后新地址仍能连接")
		}
		checkLocal()
		state := a.RemoteStatus()
		if state["config"].(RemoteConfig).Listen != old || state["status"] != "waiting_for_address" || d.timer == nil || d.timer == stale || stale.Stop() {
			t.Fatal("未恢复旧地址和唯一重试定时器", state)
		}
		// 模拟已到期但晚于回滚执行的旧回调。
		stale.Reset(0)
		synctest.Wait()
		if checks.Load() != 1 {
			t.Fatal("过期回调仍在重试", checks.Load())
		}
		time.Sleep(d.retry)
		synctest.Wait()
		if checks.Load() != 2 || d.Status() != "waiting_for_address" {
			t.Fatal("旧地址未按期重试一次", checks.Load(), d.Status())
		}
	})
}
