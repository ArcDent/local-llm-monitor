package httpapi

import (
	"context"
	"crypto/tls"
	"errors"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"net/netip"
	"strconv"
	"sync"
	"syscall"
	"time"

	"local-llm-monitor/internal/netlisten"
)

type RemoteConfig struct {
	Enabled      bool     `json:"enabled"`
	Listen       string   `json:"listen"`
	AllowedHosts []string `json:"allowed_hosts"`
	TLSCert      string   `json:"tls_cert"`
	TLSKey       string   `json:"tls_key"`
}

type InterfaceLookup = netlisten.InterfaceLookup

var needTLS = netlisten.NeedTLS

func IsTailscaleInterface(name string, ip netip.Addr) bool {
	return netlisten.IsTailscaleInterface(name, ip)
}

func ValidateRemoteListen(cfg RemoteConfig, ifaces InterfaceLookup) error {
	_, _, err := netlisten.Boundary(cfg.Listen, cfg.TLSCert, cfg.TLSKey, ifaces)
	return err
}

type DualListener struct {
	mu            sync.Mutex
	local, remote *http.Server
	remoteLn      net.Listener
	remoteDev     string
	remoteIndex   int
	remoteCfg     RemoteConfig
	remoteGen     uint64
	remoteHandler http.Handler
	draining      map[*http.Server]bool
	timer         *time.Timer
	status        string
	retry         time.Duration
	lookup        InterfaceLookup
	index         func(string) int
	bind          func(string, string) (net.Listener, error)
}

func (d *DualListener) Status() string {
	d.mu.Lock()
	defer d.mu.Unlock()
	return d.statusLocked()
}

func (d *DualListener) statusLocked() string {
	if d.status == "" {
		return "disabled"
	}
	return d.status
}

func serve(l net.Listener, h http.Handler) *http.Server {
	s := &http.Server{ReadHeaderTimeout: 5 * time.Second, ReadTimeout: 15 * time.Second, IdleTimeout: time.Minute, ErrorLog: log.New(io.Discard, "", 0)}
	streams, stop := context.WithCancel(context.Background())
	s.RegisterOnShutdown(stop)
	s.Handler = http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		// 切换监听时只通知旧实时推送退出，普通请求仍可写完响应。
		if r.URL.Path == "/api/events" {
			ctx, cancel := context.WithCancel(r.Context())
			defer cancel()
			stopWatching := context.AfterFunc(streams, cancel)
			defer stopWatching()
			r = r.WithContext(ctx)
		}
		h.ServeHTTP(w, r)
	})
	go s.Serve(l)
	return s
}

func (d *DualListener) Start(port int, h http.Handler) error {
	d.mu.Lock()
	defer d.mu.Unlock()
	if d.bind == nil {
		d.bind = netlisten.BindTCP
	}
	if d.index == nil {
		d.index = netlisten.InterfaceIndex
	}
	if d.retry == 0 {
		d.retry = time.Second
	}
	l, err := d.bind("127.0.0.1:"+strconv.Itoa(port), "")
	if err != nil {
		return err
	}
	d.local = serve(l, h)
	return nil
}

func (d *DualListener) stopRetry() {
	d.remoteGen++
	if d.timer != nil {
		d.timer.Stop()
		d.timer = nil
	}
}

func (d *DualListener) Close() {
	d.mu.Lock()
	defer d.mu.Unlock()
	d.stopRetry()
	if d.remote != nil {
		d.remoteLn.Close()
		d.remote.Close()
	}
	d.remote, d.remoteLn, d.remoteHandler = nil, nil, nil
	for srv := range d.draining {
		srv.Close()
	}
	if d.local != nil {
		d.local.Close()
		d.local = nil
	}
	d.status = "disabled"
}

func (d *DualListener) SetRemote(cfg RemoteConfig, h http.Handler) error {
	d.mu.Lock()
	pending, err := d.prepareRemote(cfg)
	if err != nil && d.local != nil && d.remote == nil && d.timer == nil {
		d.status = "error"
	}
	old, err := d.finishRemote(pending, cfg, h, err)
	d.mu.Unlock()
	d.drain(old)
	return err
}

func (d *DualListener) drain(old *http.Server) {
	if old == nil {
		return
	}
	old.SetKeepAlivesEnabled(false)
	go func() {
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		if old.Shutdown(ctx) != nil {
			old.Close()
		}
		d.mu.Lock()
		delete(d.draining, old)
		d.mu.Unlock()
	}()
}

type remoteChange struct {
	ln     net.Listener
	paused bool
	dev    string
	index  int
}

// 调用方持有 mu。写库期间保留旧配置、处理器和状态，不在试绑端口上启动 HTTP。
func (d *DualListener) prepareRemote(cfg RemoteConfig) (remoteChange, error) {
	var p remoteChange
	if d.local == nil {
		return p, net.ErrClosed
	}
	if cfg.Enabled {
		dev, tc, err := netlisten.Boundary(cfg.Listen, cfg.TLSCert, cfg.TLSKey, d.lookup)
		if dev != "" {
			p.dev, p.index = dev, d.index(dev)
			if p.index == 0 {
				err = syscall.ENODEV
			}
		}
		if err == nil {
			addr := netip.MustParseAddrPort(cfg.Listen).String()
			p.paused = d.remote != nil && netlisten.ListenOverlaps(d.remoteCfg.Listen, addr)
			if p.paused {
				d.remoteLn.Close()
			}
			p.ln, err = d.bind(addr, dev)
			if err == nil && dev != "" && d.index(dev) != p.index {
				p.ln.Close()
				p.ln, err = nil, syscall.ENODEV
			}
			if err == nil && tc != nil {
				p.ln = tls.NewListener(p.ln, tc)
			}
		}
		unavailable := errors.Is(err, syscall.EADDRNOTAVAIL) || errors.Is(err, syscall.ENODEV)
		if err != nil && (d.remote != nil || !unavailable) {
			return p, err
		}
	}
	d.stopRetry()
	return p, nil
}

// 调用方持有 mu，返回的旧服务在解锁后才执行 Shutdown。
func (d *DualListener) finishRemote(p remoteChange, cfg RemoteConfig, h http.Handler, err error) (*http.Server, error) {
	old := d.remote
	if err == nil {
		if old != nil && !p.paused {
			d.remoteLn.Close()
		}
		d.remoteCfg, d.remoteHandler = cfg, h
		d.publishRemote(p, d.retry)
	} else {
		if p.ln != nil {
			p.ln.Close()
		}
		if p.paused {
			d.stopRetry()
			d.remote, d.remoteLn = nil, nil
			if restoreErr := d.restartRemote(d.retry); restoreErr != nil {
				err = errors.Join(err, fmt.Errorf("恢复原远程监听 %s 失败: %w", d.remoteCfg.Listen, restoreErr))
			}
		} else if d.status == "waiting_for_address" && d.timer == nil {
			d.publishRemote(remoteChange{}, d.retry)
		} else if d.remote != nil && d.timer == nil {
			d.watchDevice()
		}
	}
	if old == nil || old == d.remote {
		return nil, err
	}
	d.trackDrain(old)
	return old, err
}

func (d *DualListener) trackDrain(old *http.Server) {
	if d.draining == nil {
		d.draining = make(map[*http.Server]bool)
	}
	d.draining[old] = true
}

func (d *DualListener) watchDevice() {
	if d.remoteDev == "" {
		return
	}
	gen := d.remoteGen
	d.timer = time.AfterFunc(2*time.Second, func() {
		d.mu.Lock()
		if gen != d.remoteGen {
			d.mu.Unlock()
			return
		}
		if d.index(d.remoteDev) == d.remoteIndex {
			d.timer.Reset(2 * time.Second)
			d.mu.Unlock()
			return
		}
		old := d.remote
		d.trackDrain(old)
		d.remoteLn.Close()
		d.remote, d.remoteLn, d.timer = nil, nil, nil
		d.restartRemote(d.retry)
		d.mu.Unlock()
		d.drain(old)
	})
}

func (d *DualListener) restartRemote(delay time.Duration) error {
	p, err := d.prepareRemote(d.remoteCfg)
	if err != nil {
		d.publishRemote(remoteChange{}, delay)
		d.status = "error"
		return err
	}
	d.publishRemote(p, delay)
	return nil
}

func (d *DualListener) publishRemote(p remoteChange, delay time.Duration) {
	d.remote, d.remoteLn = nil, p.ln
	d.remoteDev, d.remoteIndex = p.dev, p.index
	switch {
	case !d.remoteCfg.Enabled:
		d.remoteHandler = nil
		d.status = "disabled"
	case p.ln != nil:
		d.remote = serve(p.ln, d.remoteHandler)
		d.status = "listening"
		d.watchDevice()
	default:
		d.status = "waiting_for_address"
		gen := d.remoteGen
		d.timer = time.AfterFunc(delay, func() {
			d.mu.Lock()
			defer d.mu.Unlock()
			if gen != d.remoteGen {
				return
			}
			d.timer = nil
			d.restartRemote(min(delay*2, time.Minute))
		})
	}
}
