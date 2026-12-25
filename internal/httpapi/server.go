package httpapi

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"io"
	"io/fs"
	"log/slog"
	"mime"
	"net"
	"net/http"
	"net/netip"
	"path"
	"strconv"
	"strings"
	"sync"

	"local-llm-monitor/internal/api"
	"local-llm-monitor/internal/auth"
	"local-llm-monitor/internal/entry"
	"local-llm-monitor/internal/framework"
	"local-llm-monitor/internal/hostprobe"
	"local-llm-monitor/internal/instance"
	"local-llm-monitor/internal/modelmeta"
	"local-llm-monitor/internal/netlisten"
	"local-llm-monitor/internal/recommend"
	"local-llm-monitor/internal/store"
	"local-llm-monitor/internal/strata"
	"local-llm-monitor/internal/takeover"
	"local-llm-monitor/internal/telemetry"
	"local-llm-monitor/web"
)

type Deps struct {
	Version           string
	Auth              *auth.Manager
	Store             *store.Store
	Broker            *telemetry.EventBroker
	LiveGPU           *telemetry.LiveGPUStore
	Host              *hostprobe.Prober
	ProbeMemory       func() (hostprobe.MemoryInfo, error)
	Registry          *framework.Registry
	ModelDirs         *modelmeta.DirManager
	ModelParser       *modelmeta.Parser
	Recommend         *recommend.Service
	ReadCgroupOOMKill func(controlGroup string) (uint64, error)
	FrameworksDir     *framework.FrameworkDirManager
	Downloader        *framework.Downloader
	Strata            *strata.Manager
	Discoverer        *framework.Discoverer
	Instances         *instance.Service
	Entry             *entry.Manager
	Switcher          *takeover.Switcher
}
type Server struct {
	Management *api.Server
	port       int
	Deps
	listeners       DualListener
	mu              sync.Mutex
	launchCheckMu   sync.Mutex // 同时保护显存和系统内存预留，不跨模型估算或启动持有。
	pendingLaunches []*pendingLaunch
	remote          RemoteConfig // 与监听状态一起由 listeners.mu 保护。
}
type object = map[string]any

func NewServer(d Deps) *Server {
	if d.ProbeMemory == nil {
		d.ProbeMemory = func() (hostprobe.MemoryInfo, error) { return hostprobe.ProbeMemory("/proc/meminfo") }
	}
	if d.Store != nil {
		if d.ModelDirs == nil {
			d.ModelDirs = &modelmeta.DirManager{Store: d.Store}
		}
		if d.ModelParser == nil {
			d.ModelParser = &modelmeta.Parser{}
		}
		if d.Recommend == nil {
			d.Recommend = &recommend.Service{Store: d.Store, Parser: d.ModelParser}
		}
	}
	if dirs := d.FrameworksDir; dirs != nil && d.Recommend != nil && d.Recommend.FrameworksDir == nil {
		d.Recommend.FrameworksDir = func(ctx context.Context) (string, error) {
			info, err := dirs.Get(ctx)
			return info.Dir, err
		}
	}
	a := &Server{Deps: d, port: 8765}
	a.Management = a.management()
	return a
}

func (a *Server) management() *api.Server {
	return api.New(api.Deps{Version: a.Version, Actions: a.actions(), Store: a.Store, Registry: a.Registry, Downloader: a.Downloader, Strata: a.Strata, Switcher: a.Switcher,
		Host: a.Host, FrameworksDir: a.FrameworksDir, Discoverer: a.Discoverer, ModelDirs: a.ModelDirs, Recommend: a.Recommend, RecommendInput: a.modelInput,
		Broker: a.Broker, LiveGPU: a.LiveGPU, Snapshot: a.hostSnapshot, Diagnose: a.diagnoseInstanceOOM,
		WebListeners: func(ctx context.Context) ([]string, error) { return webListeners(ctx, a.Store, a.port) }})
}

func loadRemote(ctx context.Context, db *store.Store) (RemoteConfig, error) {
	var remote RemoteConfig
	data, err := db.GetSetting(ctx, "remote")
	if errors.Is(err, sql.ErrNoRows) {
		return remote, nil
	}
	if data != "" {
		err = json.Unmarshal([]byte(data), &remote)
	}
	return remote, err
}

func webListeners(ctx context.Context, db *store.Store, port int) ([]string, error) {
	remote, err := loadRemote(ctx, db)
	if err != nil {
		return nil, err
	}
	web := []string{"127.0.0.1:" + strconv.Itoa(port)}
	if remote.Enabled {
		web = append(web, remote.Listen)
	}
	return web, nil
}
func ReservedListeners(ctx context.Context, db *store.Store, port int) ([]string, string, error) {
	web, err := webListeners(ctx, db, port)
	if err != nil {
		return nil, "", err
	}
	c, err := api.Load(ctx, db)
	if err != nil {
		return nil, "", err
	}
	web = append(web, c.Listeners()...)
	cfg, err := entry.LoadConfig(ctx, db.DB())
	if !cfg.Enabled {
		return web, "", err
	}
	return web, cfg.Listen, err
}

func (a *Server) Start(ctx context.Context, port int) error {
	a.mu.Lock()
	defer a.mu.Unlock()
	a.port = port
	remote, err := loadRemote(ctx, a.Store)
	if err != nil {
		return err
	}
	if a.Entry != nil {
		if err := a.Entry.ReconcileOnStart(ctx); err != nil {
			slog.Warn("WebUI 启动时核对转发入口失败", "错误", safeReason(err.Error()))
		}
	}
	a.listeners.mu.Lock()
	a.remote = remote
	a.listeners.mu.Unlock()
	cfg := RemoteConfig{Listen: "127.0.0.1:" + strconv.Itoa(port)}
	if err = a.listeners.Start(port, a.Handler(auth.Local, cfg)); err != nil {
		return err
	}
	// 远程配置失效时仍能从本机进入设置页修复。
	if remote.Enabled {
		if _, err = a.Auth.EnableRemoteToken(ctx); err != nil {
			a.listeners.Close()
			return err
		}
		_ = a.listeners.SetRemote(remote, a.Handler(auth.Remote, remote))
	}
	return nil
}

func (a *Server) Close() {
	a.mu.Lock()
	defer a.mu.Unlock()
	a.listeners.Close()
}

func (a *Server) RemoteStatus() object {
	a.listeners.mu.Lock()
	defer a.listeners.mu.Unlock()
	return object{"config": a.remote, "status": a.listeners.statusLocked()}
}

func (a *Server) ConfigureRemote(ctx context.Context, cfg RemoteConfig) (string, error) {
	a.mu.Lock()
	defer a.mu.Unlock()
	if cfg.Enabled {
		if a.Entry != nil {
			lease, err := a.Entry.Locker.Acquire(instance.ResourceKeys{ListenAddrs: []string{cfg.Listen}}, "修改网页远程访问监听")
			if err != nil {
				return "", err
			}
			defer lease.Release()
		}
		management, err := api.Load(ctx, a.Store)
		if err != nil {
			return "", err
		}
		for _, addr := range management.Listeners() {
			if netlisten.ListenOverlaps(cfg.Listen, addr) {
				return "", &instance.ConflictError{Owner: "和管理 API 的监听地址冲突，请换一个地址或端口"}
			}
		}
	}
	d := &a.listeners
	h := a.Handler(auth.Remote, cfg)
	d.mu.Lock()
	pending, err := d.prepareRemote(cfg)
	var token string
	if err == nil {
		d.mu.Unlock()
		if cfg.Enabled {
			token, err = a.Auth.EnableRemoteToken(ctx)
		}
		if err == nil {
			data, _ := json.Marshal(cfg)
			err = a.Store.SetSetting(ctx, "remote", string(data))
		}
		d.mu.Lock()
	}
	old, err := d.finishRemote(pending, cfg, h, err)
	if err == nil {
		a.remote = cfg
	} else {
		token = ""
	}
	d.mu.Unlock()
	d.drain(old)
	return token, err
}

func write(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}

func fail(w http.ResponseWriter, status int, code, msg string) {
	write(w, status, object{"error": msg, "code": code})
}

func unauthorized(w http.ResponseWriter) { fail(w, 401, "unauthorized", "请先登录") }
func decode(r *http.Request, v any) error {
	d := json.NewDecoder(r.Body)
	d.DisallowUnknownFields()
	if d.Decode(v) != nil || d.Decode(new(any)) != io.EOF {
		return errBody
	}
	return nil
}

var errBody = errors.New("请求字段或格式不正确")

const csp = "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'"

func hosts(scope string, cfg RemoteConfig) (map[string]bool, string) {
	scheme, standard := "http", "80"
	if scope == auth.Remote && cfg.TLSCert != "" {
		scheme, standard = "https", "443"
	}
	set := map[string]bool{}
	ap, err := netip.ParseAddrPort(cfg.Listen)
	if err != nil {
		return set, scheme
	}
	port := strconv.Itoa(int(ap.Port()))
	names := []string{"127.0.0.1", "localhost"}
	if scope == auth.Remote {
		names = append([]string{ap.Addr().String()}, cfg.AllowedHosts...)
	}
	for _, name := range names {
		if n, p, e := net.SplitHostPort(name); e == nil {
			if p != port {
				continue
			}
			name = n
		}
		addr := net.JoinHostPort(strings.ToLower(name), port)
		set[addr] = true
		if standard == port {
			set[strings.TrimSuffix(addr, ":"+port)] = true
		}
	}
	return set, scheme
}

func (a *Server) Handler(scope string, cfg RemoteConfig) http.Handler {
	allowed, scheme := hosts(scope, cfg)
	mux := http.NewServeMux()
	a.routes(mux.HandleFunc)
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		h := w.Header()
		h.Set("Content-Security-Policy", csp)
		h.Set("X-Frame-Options", "DENY")
		h.Set("X-Content-Type-Options", "nosniff")
		h.Set("Cache-Control", "no-store")
		h.Set("Referrer-Policy", "no-referrer")
		host := strings.ToLower(r.Host)
		if !allowed[host] {
			fail(w, 403, "host", "不允许的访问地址")
			return
		}
		changing := r.Method != "GET" && r.Method != "HEAD"
		p := r.URL.Path
		if !changing && p != "/api" && !strings.HasPrefix(p, "/api/") {
			static(w, p)
			return
		}
		if r.Method == "GET" && p == "/api/events" {
			a.events(w, r, scope)
			return
		}
		login := r.Method == "POST" && p == "/api/auth/login"
		token, ok := strings.CutPrefix(r.Header.Get("Authorization"), "Bearer ")
		if !login && (!ok || token == "" || len(r.Header.Values("Authorization")) != 1) {
			unauthorized(w)
			return
		}
		if changing {
			origin, ok := strings.CutPrefix(r.Header.Get("Origin"), scheme+"://")
			standard := ":80"
			if scheme == "https" {
				standard = ":443"
			}
			if !ok || len(r.Header.Values("Origin")) != 1 || !allowed[origin] || strings.TrimSuffix(origin, standard) != strings.TrimSuffix(host, standard) {
				fail(w, 403, "origin", "请求来源不匹配")
				return
			}
		}
		r.Body = http.MaxBytesReader(w, r.Body, 1<<20)
		if login {
			a.login(w, r, scope)
			return
		}
		s, err := a.Auth.ValidateSession(r.Context(), scope, token)
		if err != nil {
			unauthorized(w)
			return
		}
		if changing && !(r.Method == "POST" && p == "/api/auth/sse-ticket") {
			if len(r.Header.Values("X-CSRF-Token")) != 1 || !a.Auth.ConsumeCSRF(s.ID, r.Header.Get("X-CSRF-Token")) {
				fail(w, 403, "csrf", "跨站令牌无效或已使用")
				return
			}
			next := a.Auth.IssueCSRF(s.ID)
			h.Set("X-Next-CSRF-Token", next)
			if r.Method == "POST" && p == "/api/auth/csrf" {
				write(w, 200, object{"csrf_token": next})
				return
			}
		}
		if _, pattern := mux.Handler(r); pattern == "" || path.Clean(p) != p {
			fail(w, 404, "not_found", "接口不存在")
			return
		}
		mux.ServeHTTP(w, r.WithContext(context.WithValue(r.Context(), sessionKey{}, s)))
	})
}

type sessionKey struct{}

func static(w http.ResponseWriter, p string) {
	name := strings.TrimPrefix(p, "/")
	data, err := fs.ReadFile(web.DistFS, name)
	if err != nil {
		name = "index.html"
		data, err = fs.ReadFile(web.DistFS, name)
	}
	if err != nil {
		fail(w, 404, "not_found", "页面未构建")
		return
	}
	w.Header().Set("Content-Type", mime.TypeByExtension(path.Ext(name)))
	w.Write(data)
}

func (a *Server) login(w http.ResponseWriter, r *http.Request, scope string) {
	var input struct{ Token, Code string }
	if decode(r, &input) != nil || (input.Token == "") == (input.Code == "") {
		fail(w, 400, "bad_request", errBody.Error())
		return
	}
	var s auth.Session
	var token string
	var err error
	if input.Code != "" {
		if scope != auth.Local {
			unauthorized(w)
			return
		}
		s, token, err = a.Auth.ExchangeLoginCode(input.Code)
	} else {
		s, token, err = a.Auth.LoginWithToken(r.Context(), scope, input.Token)
	}
	if err != nil {
		unauthorized(w)
		return
	}
	write(w, 200, object{"session_token": token, "scope": s.Scope, "expires_at": s.ExpiresAt, "csrf_token": a.Auth.IssueCSRF(s.ID)})
}
