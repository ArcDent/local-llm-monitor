package auth

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"database/sql"
	"encoding/base64"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"sync"
	"time"

	"local-llm-monitor/internal/platform"
	"local-llm-monitor/internal/store"
)

const (
	Local  = "local"
	Remote = "remote"
)

var ErrInvalid = errors.New("凭证无效或已过期")

type secret struct {
	Salt string `json:"salt"`
	Hash string `json:"token_hash"`
	Gen  int64  `json:"token_gen"`
}
type Session struct {
	ID        string `json:"-"`
	Scope     string `json:"scope"`
	TokenGen  int64  `json:"-"`
	ExpiresAt int64  `json:"expires_at"`
}
type grant struct {
	session Session
	until   int64
}
type Manager struct {
	mu             sync.Mutex
	paths          platform.Paths
	db             *store.Store
	now            func() time.Time
	gen            map[string]int64
	onRevoke       func(string, int64)
	codes, tickets map[string]grant
	csrf           map[string][]grantToken
}
type grantToken struct {
	value string
	until int64
}

func random() string {
	var b [32]byte
	rand.Read(b[:])
	return base64.RawURLEncoding.EncodeToString(b[:])
}

func hash(s string) string {
	h := sha256.Sum256([]byte(s))
	return base64.RawURLEncoding.EncodeToString(h[:])
}

func NewManager(ctx context.Context, p platform.Paths, db *store.Store, revoke func(string, int64)) (*Manager, error) {
	m := &Manager{paths: p, db: db, now: time.Now, gen: map[string]int64{}, onRevoke: revoke, codes: map[string]grant{}, tickets: map[string]grant{}, csrf: map[string][]grantToken{}}
	for _, scope := range []string{Local, Remote} {
		k, err := m.read(scope)
		if err != nil && !errors.Is(err, os.ErrNotExist) {
			return nil, err
		}
		m.gen[scope] = k.Gen
		if err = m.prune(ctx, scope); err != nil {
			return nil, err
		}
	}
	_, err := m.InitLocalToken(ctx)
	return m, err
}

func (m *Manager) path(scope string) string {
	return filepath.Join(m.paths.SecretsDir, scope+"-token.json")
}

func (m *Manager) read(scope string) (secret, error) {
	var k secret
	if scope != Local && scope != Remote {
		return k, ErrInvalid
	}
	for _, dir := range []string{m.paths.ConfigDir, m.paths.SecretsDir} {
		if err := platform.EnsurePrivateDir(dir); err != nil {
			return k, err
		}
	}
	path := m.path(scope)
	if err := platform.VerifyPrivateFile(path); err != nil {
		return k, err
	}
	b, err := os.ReadFile(path)
	if err != nil {
		return k, err
	}
	if json.Unmarshal(b, &k) != nil || k.Gen < 1 || len(k.Salt) != 43 || len(k.Hash) != 43 {
		return secret{}, errors.New("访问令牌文件无效")
	}
	return k, nil
}

func (m *Manager) prune(ctx context.Context, scope string) error {
	return m.db.Write(ctx, func(tx *sql.Tx) error {
		rows, err := tx.QueryContext(ctx, "DELETE FROM sessions WHERE scope=? AND (token_gen IS NOT ? OR ?=0) RETURNING id", scope, m.gen[scope], m.gen[scope])
		if err != nil {
			return err
		}
		defer rows.Close()
		for rows.Next() {
			var id string
			if err := rows.Scan(&id); err != nil {
				return err
			}
			delete(m.csrf, id)
		}
		return rows.Err()
	})
}

func (m *Manager) InitLocalToken(ctx context.Context) (string, error) {
	return m.publish(ctx, Local, false)
}

func (m *Manager) EnableRemoteToken(ctx context.Context) (string, error) {
	return m.publish(ctx, Remote, false)
}

func (m *Manager) ResetToken(ctx context.Context, scope string) (string, error) {
	return m.publish(ctx, scope, true)
}

func (m *Manager) publish(ctx context.Context, scope string, reset bool) (string, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	k, err := m.read(scope)
	if err != nil && (!errors.Is(err, os.ErrNotExist) || m.gen[scope] != 0) {
		return "", err
	}
	if k.Gen != m.gen[scope] {
		return "", ErrInvalid
	}
	if !reset && k.Gen > 0 {
		return "", nil
	}
	if err := ctx.Err(); err != nil {
		return "", err
	}
	token := random()
	k.Gen++
	k.Salt = random()
	k.Hash = hash(k.Salt + token)
	b, _ := json.Marshal(k)
	if err := platform.WritePrivateFileAtomic(m.path(scope), b); err != nil {
		return "", err
	}
	// rename 后即使请求取消或数据库清理失败，旧会话也必须立即失效。
	m.gen[scope] = k.Gen
	if scope == Local {
		clear(m.codes)
	}
	for key, g := range m.tickets {
		if g.session.Scope == scope {
			delete(m.tickets, key)
		}
	}
	err = m.prune(context.WithoutCancel(ctx), scope)
	if m.onRevoke != nil {
		m.onRevoke(scope, k.Gen)
	}
	return token, err
}

func (m *Manager) LoginWithToken(ctx context.Context, scope, token string) (Session, string, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	k, err := m.read(scope)
	if err != nil {
		return Session{}, "", err
	}
	if k.Gen != m.gen[scope] || subtle.ConstantTimeCompare([]byte(k.Hash), []byte(hash(k.Salt+token))) != 1 {
		return Session{}, "", ErrInvalid
	}
	return m.login(ctx, scope)
}

func (m *Manager) login(ctx context.Context, scope string) (Session, string, error) {
	now := m.now()
	s := Session{random(), scope, m.gen[scope], now.Add(7 * 24 * time.Hour).UnixMilli()}
	token := random()
	err := m.db.Write(ctx, func(tx *sql.Tx) error {
		_, err := tx.ExecContext(ctx, `INSERT INTO sessions(id,token_hash,scope,token_gen,created_at,last_seen_at,expires_at) VALUES(?,?,?,?,?,?,?)`, s.ID, hash(token), scope, s.TokenGen, now.UnixMilli(), now.UnixMilli(), s.ExpiresAt)
		return err
	})
	return s, token, err
}

func (m *Manager) ValidateSession(ctx context.Context, scope, token string) (Session, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	var s Session
	now := m.now()
	err := m.db.Write(ctx, func(tx *sql.Tx) error {
		return tx.QueryRowContext(ctx, `UPDATE sessions SET last_seen_at=? WHERE token_hash=? AND scope=? AND token_gen=? AND expires_at>? AND last_seen_at>? RETURNING id,scope,token_gen,expires_at`, now.UnixMilli(), hash(token), scope, m.gen[scope], now.UnixMilli(), now.Add(-24*time.Hour).UnixMilli()).Scan(&s.ID, &s.Scope, &s.TokenGen, &s.ExpiresAt)
	})
	if errors.Is(err, sql.ErrNoRows) {
		err = ErrInvalid
	}
	return s, err
}

func (m *Manager) Logout(ctx context.Context, s Session) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	delete(m.csrf, s.ID)
	return m.db.Write(ctx, func(tx *sql.Tx) error {
		_, err := tx.ExecContext(ctx, "DELETE FROM sessions WHERE id=?", s.ID)
		return err
	})
}

func (m *Manager) Active(ctx context.Context, s Session) bool {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.active(ctx, s)
}

func (m *Manager) active(ctx context.Context, s Session) bool {
	var n int
	now := m.now()
	return s.TokenGen == m.gen[s.Scope] && m.db.DB().QueryRowContext(ctx, `SELECT 1 FROM sessions WHERE id=? AND scope=? AND token_gen=? AND last_seen_at>? AND expires_at>?`, s.ID, s.Scope, s.TokenGen, now.Add(-24*time.Hour).UnixMilli(), now.UnixMilli()).Scan(&n) == nil
}

func (m *Manager) issue(pool map[string]grant, s Session, d time.Duration) (string, int64) {
	now := m.now()
	for k, g := range pool {
		if now.UnixMilli() >= g.until {
			delete(pool, k)
		}
	}
	key, until := random(), now.Add(d).UnixMilli()
	pool[key] = grant{s, until}
	return key, until
}

func (m *Manager) IssueLoginCode() string {
	m.mu.Lock()
	defer m.mu.Unlock()
	key, _ := m.issue(m.codes, Session{Scope: Local, TokenGen: m.gen[Local]}, time.Minute)
	return key
}

func (m *Manager) ExchangeLoginCode(code string) (Session, string, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	g, ok := m.codes[code]
	delete(m.codes, code)
	if !ok || g.until <= m.now().UnixMilli() || g.session.TokenGen != m.gen[Local] {
		return Session{}, "", ErrInvalid
	}
	return m.login(context.Background(), Local)
}

func (m *Manager) IssueSSETicket(s Session) (string, int64, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if !m.active(context.Background(), s) {
		return "", 0, ErrInvalid
	}
	key, until := m.issue(m.tickets, s, 30*time.Second)
	return key, until, nil
}

func (m *Manager) ConsumeSSETicket(key string) (Session, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	g, ok := m.tickets[key]
	delete(m.tickets, key)
	if !ok || g.until <= m.now().UnixMilli() || !m.active(context.Background(), g.session) {
		return Session{}, ErrInvalid
	}
	return g.session, nil
}

func (m *Manager) IssueCSRF(id string) string {
	m.mu.Lock()
	defer m.mu.Unlock()
	now := m.now()
	for k, p := range m.csrf {
		if len(p) == 0 || p[len(p)-1].until <= now.UnixMilli() {
			delete(m.csrf, k)
		}
	}
	key := random()
	p := append(m.csrf[id], grantToken{key, now.Add(24 * time.Hour).UnixMilli()})
	m.csrf[id] = p[max(0, len(p)-16):]
	return key
}

func (m *Manager) ConsumeCSRF(id, key string) bool {
	m.mu.Lock()
	defer m.mu.Unlock()
	p := m.csrf[id]
	for i, g := range p {
		if g.value == key {
			m.csrf[id] = append(p[:i], p[i+1:]...)
			return g.until > m.now().UnixMilli()
		}
	}
	return false
}
