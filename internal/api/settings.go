package api

import (
	"context"
	"crypto/rand"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"net"
	"net/http"
	"net/netip"
	"strconv"

	"local-llm-monitor/internal/entry"
	"local-llm-monitor/internal/instance"
	"local-llm-monitor/internal/netlisten"
	"local-llm-monitor/internal/store"
)

func (s *Server) machineID(ctx context.Context) (string, error) {
	id, err := s.Store.GetSetting(ctx, "machine_id")
	if errors.Is(err, sql.ErrNoRows) {
		err = s.Store.Write(ctx, func(tx *sql.Tx) error {
			// 第一次并发读取时，排在前面的写事务可能已经生成了编号。
			err := tx.QueryRowContext(ctx, `SELECT value FROM settings WHERE key='machine_id'`).Scan(&id)
			if !errors.Is(err, sql.ErrNoRows) {
				return err
			}
			var b [16]byte
			rand.Read(b[:])
			id = hex.EncodeToString(b[:])
			return store.SetSettingTx(ctx, tx, "machine_id", id)
		})
	}
	return id, err
}

type Config struct {
	Enabled   bool     `json:"enabled"`
	Port      int      `json:"port"`
	Addresses []string `json:"addresses"`
}

func Load(ctx context.Context, db *store.Store) (Config, error) {
	raw, err := db.GetSetting(ctx, "api")
	if errors.Is(err, sql.ErrNoRows) {
		return Config{false, 8766, []string{"127.0.0.1"}}, nil
	}
	var c Config
	if err == nil {
		err = json.Unmarshal([]byte(raw), &c)
	}
	return c, err
}
func (c Config) Listeners() []string {
	var out []string
	if c.Enabled {
		for _, a := range c.Addresses {
			out = append(out, net.JoinHostPort(a, strconv.Itoa(c.Port)))
		}
	}
	return out
}
func (s *Server) save(ctx context.Context, c Config) error {
	if c.Port < 1 || c.Port > 65535 || c.Addresses == nil || c.Enabled && len(c.Addresses) == 0 {
		return badRequest("请填写 1 到 65535 的端口，开启管理 API 时至少选择一个地址")
	}
	seen := map[netip.Addr]bool{}
	for i, a := range c.Addresses {
		ip, err := netip.ParseAddr(a)
		if err != nil || ip.Zone() != "" || ip.Is4In6() || seen[ip] || !(ip.IsLoopback() || netlisten.IsTailscaleIP(ip) || ip.Is4() && ip.IsPrivate()) {
			return badRequest("请选择不重复的本机、Tailscale 或局域网 IPv4 地址")
		}
		seen[ip] = true
		c.Addresses[i] = ip.String()
	}
	if c.Enabled {
		addrs := c.Listeners()
		if s.Entry != nil {
			lease, err := s.Entry.Locker.Acquire(instance.ResourceKeys{ListenAddrs: addrs}, "修改管理 API 监听")
			if err != nil {
				return err
			}
			defer lease.Release()
		}
		web, err := s.WebListeners(ctx)
		if err != nil {
			return err
		}
		f, err := entry.LoadConfig(ctx, s.Store.DB())
		if err != nil {
			return err
		}
		if f.Enabled {
			web = append(web, f.Listen)
		}
		for _, a := range addrs {
			for _, other := range web {
				if netlisten.ListenOverlaps(a, other) {
					return &instance.ConflictError{Owner: "管理 API 和 WebUI 或统一端口的地址冲突，请换一个地址或端口"}
				}
			}
			if err := s.Instances.CheckInstanceListen(ctx, a, ""); err != nil {
				return err
			}
		}
	}
	data, _ := json.Marshal(c)
	return s.Store.SetSetting(ctx, "api", string(data))
}
func (s *Server) settings(r *http.Request) (any, error) {
	ctx := r.Context()
	var in struct {
		Config *Config `json:"config"`
	}
	if r.Method == "PUT" && (decode(r, &in, false) != nil || in.Config == nil) {
		return nil, badBody
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		return nil, store.ErrClosed
	}
	if in.Config != nil {
		if err := s.save(ctx, *in.Config); err != nil {
			return nil, err
		}
	}
	cfg, err := Load(ctx, s.Store)
	if err != nil {
		return nil, err
	}
	choices := candidates()
	if in.Config != nil {
		s.reconcile(cfg, choices)
	}
	listeners := []listener{}
	if cfg.Enabled {
		for _, a := range cfg.Addresses {
			if l := s.listeners[a]; l != nil {
				listeners = append(listeners, *l)
			}
		}
	}
	id, err := s.machineID(ctx)
	if err != nil {
		return nil, err
	}
	keys, err := s.keys(ctx)
	return object{"machine_id": id, "config": cfg, "listeners": listeners, "candidates": choices, "keys": keys}, err
}
func (s *Server) RegisterSettings(handle func(string, func(http.ResponseWriter, *http.Request))) {
	for _, p := range []string{"GET /api/settings/api", "PUT /api/settings/api", "POST /api/settings/api/keys", "PUT /api/settings/api/keys/{id}", "DELETE /api/settings/api/keys/{id}"} {
		handle(p, func(w http.ResponseWriter, r *http.Request) {
			r.Body = http.MaxBytesReader(w, r.Body, 1<<20)
			fn := s.changeKey
			if r.URL.Path == "/api/settings/api" {
				fn = s.settings
			}
			v, err := fn(r)
			reply(w, r, v, err)
		})
	}
}
