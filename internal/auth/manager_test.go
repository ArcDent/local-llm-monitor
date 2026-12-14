package auth

import (
	"bytes"
	"context"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"local-llm-monitor/internal/platform"
	"local-llm-monitor/internal/store"
)

func fixture(t *testing.T) (platform.Paths, *store.Store) {
	t.Helper()
	root := t.TempDir()
	p, err := platform.ResolvePathsWithEnv(func(string) string { return root }, root)
	check(t, err)
	db, err := store.Open(p.DBPath)
	check(t, err)
	t.Cleanup(func() { db.Close() })
	return p, db
}

func check(t *testing.T, err error) {
	t.Helper()
	if err != nil {
		t.Fatal(err)
	}
}

func TestTokenFiles(t *testing.T) {
	ctx := context.Background()
	p, db := fixture(t)
	m, err := NewManager(ctx, p, db, nil)
	check(t, err)
	for _, scope := range []string{Local, Remote} {
		token, err := m.ResetToken(ctx, scope)
		check(t, err)
		path := filepath.Join(p.SecretsDir, scope+"-token.json")
		check(t, platform.VerifyPrivateFile(path))
		data, err := os.ReadFile(path)
		check(t, err)
		if len(token) < 43 || bytes.Contains(data, []byte(token)) || !bytes.Contains(data, []byte(`"token_gen"`)) {
			t.Fatal("密钥文件未按约定保存")
		}
		if _, _, err = m.LoginWithToken(ctx, scope, "bad"); err == nil {
			t.Fatal("接受错误令牌")
		}
		for _, f := range []string{p.ConfigDir, p.SecretsDir, path} {
			mode, hint := os.FileMode(0700), "chmod 700"
			if f == path {
				mode, hint = 0600, "chmod 600"
			}
			check(t, os.Chmod(f, mode|0044))
			_, _, err = m.LoginWithToken(ctx, scope, token)
			if err == nil || !strings.Contains(err.Error(), hint) {
				t.Fatal(f, err)
			}
			check(t, os.Chmod(f, mode))
		}
		_, _, err = m.LoginWithToken(ctx, scope, token)
		check(t, err)
	}
}

func TestGenerationAndExpiry(t *testing.T) {
	ctx := context.Background()
	p, db := fixture(t)
	var gen int64
	m, err := NewManager(ctx, p, db, func(scope string, g int64) {
		if scope == Remote {
			gen = g
		}
	})
	check(t, err)
	token, err := m.EnableRemoteToken(ctx)
	check(t, err)
	s, b, err := m.LoginWithToken(ctx, Remote, token)
	check(t, err)
	if _, err = m.ValidateSession(ctx, Local, b); err == nil {
		t.Fatal("跨监听会话")
	}
	csrf := m.IssueCSRF(s.ID)
	ticket, _, err := m.IssueSSETicket(s)
	check(t, err)
	_, err = m.ResetToken(ctx, Remote)
	check(t, err)
	if m.ConsumeCSRF(s.ID, csrf) {
		t.Fatal("重置后仍能消费旧会话的跨站令牌")
	}
	if gen != s.TokenGen+1 {
		t.Fatal(gen)
	}
	if _, err = m.ValidateSession(ctx, Remote, b); err == nil {
		t.Fatal("旧会话仍生效")
	}
	if _, err = m.ConsumeSSETicket(ticket); err == nil {
		t.Fatal("旧票据仍生效")
	}
	if _, _, err = m.LoginWithToken(ctx, Remote, token); err == nil {
		t.Fatal("旧令牌仍生效")
	}
	code := m.IssueLoginCode()
	_, b, err = m.ExchangeLoginCode(code)
	check(t, err)
	other, err := NewManager(ctx, p, db, nil)
	check(t, err)
	_, err = other.ValidateSession(ctx, Local, b)
	check(t, err)
	// 模拟代次文件完成替换、旧库还未清理时重启。
	stale, err := os.ReadFile(filepath.Join(p.SecretsDir, "local-token.json"))
	check(t, err)
	_, err = m.ResetToken(ctx, Local)
	check(t, err)
	_, b, err = m.ExchangeLoginCode(m.IssueLoginCode())
	check(t, err)
	check(t, platform.WritePrivateFileAtomic(filepath.Join(p.SecretsDir, "local-token.json"), stale))
	other, err = NewManager(ctx, p, db, nil)
	check(t, err)
	if _, err = other.ValidateSession(ctx, Local, b); err == nil {
		t.Fatal("重启后接受了与文件代次不符的会话")
	}
	now := time.Now()
	other.now = func() time.Time { return now }
	_, b, err = other.ExchangeLoginCode(other.IssueLoginCode())
	check(t, err)
	_, idle, err := other.ExchangeLoginCode(other.IssueLoginCode())
	check(t, err)
	for i := 0; i < 13; i++ {
		now = now.Add(12 * time.Hour)
		if i == 1 {
			if _, err = other.ValidateSession(ctx, Local, idle); err == nil {
				t.Fatal("空闲 24 小时仍可登录")
			}
		}
		_, err = other.ValidateSession(ctx, Local, b)
		check(t, err)
	}
	now = now.Add(12 * time.Hour)
	for _, key := range []string{idle, b} {
		if _, err = other.ValidateSession(ctx, Local, key); err == nil {
			t.Fatal("过期会话")
		}
	}
}

func TestSingleUse(t *testing.T) {
	p, db := fixture(t)
	m, err := NewManager(context.Background(), p, db, nil)
	check(t, err)
	now := time.Now()
	m.now = func() time.Time { return now }
	code := m.IssueLoginCode()
	s, _, err := m.ExchangeLoginCode(code)
	check(t, err)
	if _, _, err = m.ExchangeLoginCode(code); err == nil {
		t.Fatal("重复兑换")
	}
	short := m.IssueLoginCode()
	ticket, _, err := m.IssueSSETicket(s)
	check(t, err)
	expired, _, err := m.IssueSSETicket(s)
	check(t, err)
	csrf := m.IssueCSRF(s.ID)
	if m.ConsumeCSRF("other", csrf) {
		t.Fatal("跨会话消费")
	}
	for _, use := range []func() bool{func() bool { return m.ConsumeCSRF(s.ID, csrf) }, func() bool { got, e := m.ConsumeSSETicket(ticket); return e == nil && got == s }} {
		var successes atomic.Int32
		var wg sync.WaitGroup
		for range 16 {
			wg.Go(func() {
				if use() {
					successes.Add(1)
				}
			})
		}
		wg.Wait()
		if successes.Load() != 1 {
			t.Fatal(successes.Load())
		}
	}
	old := m.IssueCSRF(s.ID)
	for range 16 {
		m.IssueCSRF(s.ID)
	}
	if m.ConsumeCSRF(s.ID, old) {
		t.Fatal("令牌池未限长")
	}
	now = now.Add(30 * time.Second)
	if _, err = m.ConsumeSSETicket(expired); err == nil {
		t.Fatal("过期票据")
	}
	now = now.Add(30 * time.Second)
	if _, _, err = m.ExchangeLoginCode(short); err == nil {
		t.Fatal("过期登录码")
	}
}
