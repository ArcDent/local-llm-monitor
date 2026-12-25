// Package api 实现管理 API 及其本机和网页设置接口。
package api

import (
	"bytes"
	"context"
	"crypto/tls"
	"database/sql"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"os"
	"path"
	"strings"
	"sync"
	"time"

	"local-llm-monitor/internal/auth"
	"local-llm-monitor/internal/entry"
	"local-llm-monitor/internal/framework"
	"local-llm-monitor/internal/hostprobe"
	"local-llm-monitor/internal/instance"
	"local-llm-monitor/internal/modelmeta"
	"local-llm-monitor/internal/recommend"
	"local-llm-monitor/internal/store"
	"local-llm-monitor/internal/strata"
	"local-llm-monitor/internal/systemd"
	"local-llm-monitor/internal/takeover"
	"local-llm-monitor/internal/telemetry"
	"modernc.org/sqlite"
)

type object = map[string]any
type Deps struct {
	Actions
	Version        string
	Store          *store.Store
	WebListeners   func(context.Context) ([]string, error)
	Snapshot       func() hostprobe.HostSnapshot
	LiveGPU        *telemetry.LiveGPUStore
	Broker         *telemetry.EventBroker
	Registry       *framework.Registry
	FrameworksDir  *framework.FrameworkDirManager
	Discoverer     *framework.Discoverer
	ModelDirs      *modelmeta.DirManager
	Recommend      *recommend.Service
	RecommendInput func(context.Context, ModelRequest) (recommend.RecommendInput, error)
	Host           *hostprobe.Prober
	Diagnose       func(context.Context, instance.Instance, instance.RuntimeStatus) recommend.OOMDiagnosis
	Downloader     *framework.Downloader
	Strata         *strata.Manager
	Switcher       *takeover.Switcher
}

type Server struct {
	Deps
	checks    alertChecks
	mu        sync.Mutex
	listeners map[string]*listener
	tlsOnce   sync.Once
	tlsConfig *tls.Config
	closed    bool
	drains    sync.WaitGroup
	failures  struct {
		sync.Mutex
		tokens float64
		last   time.Time
	}
}

func New(d Deps) *Server { return &Server{Deps: d, listeners: map[string]*listener{}} }

type operation struct {
	Method, Path, Scope, Description string
	handle                           func(*Server, *http.Request, *key) (any, error)
}

var Operations = []operation{
	{"GET", "/info", "read", "查看版本和管理密钥权限", (*Server).info},
	{"GET", "/alerts", "read", "查看生产实例异常", (*Server).alerts},
	{"GET", "/instances", "read", "列出生产实例", (*Server).list},
	{"GET", "/instances/{id}", "read", "查看生产实例和失败原因", (*Server).one},
	{"GET", "/instances/{id}/logs", "read", "读取生产实例日志", (*Server).one},
	{"POST", "/instances/{id}/start", "operate", "启动生产实例", (*Server).one},
	{"POST", "/instances/{id}/stop", "operate", "停止生产实例", (*Server).one},
	{"POST", "/instances/{id}/restart", "operate", "重启生产实例", (*Server).one},
	{"GET", "/instances/{id}/config", "full", "读取生产实例配置", (*Server).config},
	{"GET", "/instances/{id}/command", "full", "查看启动命令", (*Server).config},
	{"GET", "/instances/{id}/revisions", "full", "查看生产实例的修订", (*Server).config},
	{"POST", "/instances", "full", "新建生产实例并启动", (*Server).config},
	{"POST", "/instances/preview", "full", "预览启动命令", (*Server).config},
	{"PATCH", "/instances/{id}/config", "full", "保存生产实例配置", (*Server).config},
	{"PUT", "/instances/{id}/display-name", "full", "修改显示名称", (*Server).config},
	{"PUT", "/instances/{id}/model-ids", "full", "设置模型标识", (*Server).config},
	{"POST", "/instances/{id}/rollback", "full", "回滚生产实例配置", (*Server).config},
	{"POST", "/instances/{id}/change-port", "full", "更换直连端口", (*Server).config},
	{"DELETE", "/instances/{id}", "full", "删除生产实例", (*Server).config},
	{"PUT", "/instances/autostart-order", "full", "修改开机自启顺序", (*Server).config},
	{"GET", "/host", "read", "查看本机硬件", (*Server).host},
	{"GET", "/metrics/latest", "read", "查看最近一次采样", (*Server).latest},
	{"GET", "/metrics/range", "read", "查看一段时间内的指标", (*Server).metricsRange},
	{"GET", "/metrics/breakdown", "read", "查看内存和显存占用", (*Server).breakdown},
	{"GET", "/frameworks", "read", "列出框架版本", (*Server).frameworks},
	{"GET", "/forward", "read", "查看统一端口和模型标识", (*Server).forward},
	{"GET", "/tasks", "read", "列出任务", (*Server).tasks},
	{"GET", "/tasks/{id}", "read", "查看任务进度", (*Server).tasks},
	{"POST", "/frameworks", "full", "登记框架版本", (*Server).framework},
	{"GET", "/frameworks/{id}", "full", "查看框架版本和参数目录", (*Server).framework},
	{"POST", "/frameworks/{id}/refresh", "full", "刷新框架版本", (*Server).framework},
	{"DELETE", "/frameworks/{id}", "full", "取消登记框架版本", (*Server).framework},
	{"GET", "/frameworks/installed", "full", "查找未登记的框架版本", (*Server).framework},
	{"GET", "/frameworks/releases", "full", "查看官方版本列表", (*Server).framework},
	{"GET", "/frameworks/dir", "full", "查看框架目录", (*Server).framework},
	{"PUT", "/frameworks/dir", "full", "修改框架目录", (*Server).framework},
	{"POST", "/frameworks/downloads", "full", "下载框架版本", (*Server).framework},
	{"GET", "/models/dirs", "full", "查看模型目录", (*Server).models},
	{"PUT", "/models/dirs", "full", "修改模型目录", (*Server).models},
	{"GET", "/models", "full", "扫描模型权重", (*Server).models},
	{"POST", "/models/recommend", "full", "获取推荐配置", (*Server).models},
	{"POST", "/models/estimate", "full", "估算配置占用", (*Server).models},
	{"GET", "/strata/models", "full", "查看可准备的模型", (*Server).strata},
	{"POST", "/strata/scan", "full", "扫描可用的模型权重", (*Server).strata},
	{"POST", "/strata/prepare", "full", "准备模型", (*Server).strata},
	{"GET", "/takeover/services", "full", "查找可接管的服务", (*Server).takeover},
	{"POST", "/takeover/preview", "full", "预览接管", (*Server).takeover},
	{"POST", "/takeover/switch", "full", "切换到生产实例", (*Server).takeover},
	{"POST", "/takeover/restore", "full", "恢复原服务", (*Server).takeover},
	{"PUT", "/forward", "full", "修改统一端口", (*Server).changeForward},
	{"POST", "/forward/restart", "full", "重启统一端口", (*Server).changeForward},
	{"POST", "/forward/adopt", "full", "接过地址", (*Server).changeForward},
	{"POST", "/host/reprobe", "full", "重新探测本机硬件", (*Server).preferences},
	{"GET", "/settings/gpus", "full", "查看显卡设置", (*Server).preferences},
	{"PUT", "/settings/gpus", "full", "修改显卡设置", (*Server).preferences},
	{"GET", "/settings/dashboard-charts", "full", "查看隐藏的看板图表", (*Server).preferences},
	{"PUT", "/settings/dashboard-charts", "full", "修改隐藏的看板图表", (*Server).preferences},
	{"POST", "/tasks/{id}/cancel", "full", "取消任务", (*Server).tasks},
	{"POST", "/tasks/{id}/retry", "full", "重试准备模型", (*Server).tasks},
}

// WebOnly 逐条说明没有单独提供管理 API 的网页操作。
var WebOnly = map[string]string{
	"POST /api/auth/login":                   "管理 API 用管理密钥，不建立网页会话",
	"GET /api/auth/me":                       "网页会话和跨站令牌只供网页使用",
	"POST /api/auth/logout":                  "管理 API 没有网页会话可退出",
	"POST /api/auth/csrf":                    "一次性跨站令牌只保护网页请求",
	"POST /api/auth/sse-ticket":              "事件票据只用于网页实时更新",
	"GET /api/events":                        "网页事件流依赖事件票据，管理 API 轮询指标和任务",
	"POST /api/settings/tokens/local/reset":  "管理密钥不能重置本机访问令牌",
	"POST /api/settings/tokens/remote/reset": "管理密钥不能重置远程访问令牌",
	"GET /api/settings/remote":               "网页远程访问设置不向管理密钥开放",
	"POST /api/settings/remote":              "管理密钥不能修改网页远程访问",
	"GET /api/settings/api":                  "管理密钥不能查看管理 API 设置和其他密钥",
	"PUT /api/settings/api":                  "管理密钥不能修改管理 API 监听",
	"POST /api/settings/api/keys":            "管理密钥不能创建其他密钥",
	"PUT /api/settings/api/keys/{id}":        "管理密钥不能修改权限和域名",
	"DELETE /api/settings/api/keys/{id}":     "管理密钥不能吊销密钥",
	"GET /api/frameworks/providers":          "只供网页绘制框架图标",
	"GET /api/frameworks/downloads":          "下载列表已并入 /tasks",
	"GET /api/strata/jobs":                   "准备模型列表已并入 /tasks",
}

func (s *Server) info(r *http.Request, k *key) (any, error) {
	id, err := s.machineID(r.Context())
	if err != nil {
		return nil, err
	}
	name, err := os.Hostname()
	var identity any
	if k != nil {
		identity = object{"id": k.ID, "name": k.Name, "scope": k.Scope}
	}
	return object{"version": s.Version, "api_version": "v1", "hostname": name, "machine_id": id, "key": identity}, err
}

func send(w http.ResponseWriter, status int, v any) {
	http.NewResponseController(w).SetWriteDeadline(time.Now().Add(30 * time.Second))
	w.Header().Set("Cache-Control", "no-store")
	if status == http.StatusNoContent {
		w.WriteHeader(status)
		return
	}
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	enc := json.NewEncoder(w)
	enc.SetEscapeHTML(false)
	_ = enc.Encode(v)
}
func fail(w http.ResponseWriter, status int, code, msg string) {
	send(w, status, object{"error": msg, "code": code})
}

type badRequest string

func (b badRequest) Error() string { return string(b) }

const ErrBadBody = badBody
const badBody = badRequest("请求字段或格式不正确，请检查请求体")

func reply(w http.ResponseWriter, r *http.Request, v any, err error) {
	var bad badRequest
	var ambiguous AmbiguousMask
	var cfg *configConflict
	var stale instance.StaleRevision
	var conflict *instance.ConflictError
	var changed *ResourceChangedError
	var edit *instance.ManualEditError
	var launch launchCheckError
	var dbErr *sqlite.Error
	switch {
	case err == nil && r.Method == "DELETE" && v == nil:
		send(w, http.StatusNoContent, nil)
	case err == nil:
		if _, ok := v.(accepted); ok {
			send(w, 202, v)
		} else {
			send(w, 200, v)
		}
	case errors.Is(err, revisionRequired):
		msg := err.Error()
		if r.Pattern == "PUT /api/v1/models/dirs" {
			msg = "请先读取 /models/dirs，把 revision 填进 base_revision"
		}
		fail(w, 428, "revision_required", msg)
	case errors.As(err, &cfg):
		send(w, 409, cfg)
	case errors.As(err, &stale):
		send(w, 409, configConflict{"revision_conflict", revisionMessage, object{"current_revision_id": stale}})
	case errors.As(err, &ambiguous):
		fail(w, 400, "bad_request", ambiguous.Error())
	case errors.As(err, &bad):
		fail(w, 400, "bad_request", safeText(bad.Error()))
	case errors.Is(err, sql.ErrNoRows):
		msg := "找不到这个生产实例，请核对服务名或编号"
		switch r.Pattern {
		case "GET /api/v1/frameworks/{id}", "DELETE /api/v1/frameworks/{id}", "POST /api/v1/frameworks/{id}/refresh", "GET /api/v1/strata/models", "POST /api/v1/strata/scan", "POST /api/v1/strata/prepare", "POST /api/v1/models/recommend", "POST /api/v1/models/estimate":
			msg = "找不到这个框架版本，请重新读取框架版本列表"
		case "GET /api/v1/tasks/{id}", "POST /api/v1/tasks/{id}/cancel", "POST /api/v1/tasks/{id}/retry", "POST /api/v1/takeover/restore":
			msg = "找不到这个任务，请核对任务编号"
		case "PUT /api/settings/api/keys/{id}", "DELETE /api/settings/api/keys/{id}":
			msg = "找不到这把管理密钥，可能已经吊销"
		}
		fail(w, 404, "not_found", msg)
	case errors.Is(err, instance.ErrStateChanged):
		fail(w, 409, "state_changed", instance.ErrStateChanged.Error())
	case errors.Is(err, entry.ErrBusy):
		fail(w, 409, "busy", entry.ErrBusy.Error())
	case errors.Is(err, instance.ErrPortInUse):
		fail(w, 409, "port_in_use", instance.ErrPortInUse.Error())
	case errors.As(err, &changed):
		fail(w, 409, "resource_changed", auth.ScrubText(err.Error()))
	case errors.As(err, &edit):
		fail(w, 409, "conflict", "生产实例的服务文件已经改动，请在网页核对配置后再启动")
	case errors.As(err, &conflict), errors.Is(err, instance.ErrRevisionConflict), errors.Is(err, instance.ErrFrameworkChanged):
		fail(w, 409, "conflict", auth.ScrubText(err.Error()))
	case errors.Is(err, systemd.ErrDisconnected):
		fail(w, 503, "unavailable", "systemd 连接断开，正在重连，请稍后再试")
	case errors.As(err, &launch) && !errors.As(err, &dbErr) &&
		!errors.Is(err, store.ErrClosed) && !errors.Is(err, sql.ErrConnDone) &&
		!errors.Is(err, context.Canceled) && !errors.Is(err, context.DeadlineExceeded):
		fail(w, 409, "conflict", auth.ScrubText(err.Error()))
	default:
		slog.Warn("管理 API 操作失败", "接口", r.Pattern, "错误", auth.ScrubText(err.Error()))
		fail(w, 503, "unavailable", "管理 API 暂时无法完成操作，请检查本机服务状态后重试")
	}
}

func readBody(w http.ResponseWriter, r *http.Request, limit int64) bool {
	if r.Body == http.NoBody {
		return true
	}
	data, err := io.ReadAll(http.MaxBytesReader(w, r.Body, limit))
	if err != nil {
		reply(w, r, nil, badBody)
		return false
	}
	http.NewResponseController(w).SetReadDeadline(time.Time{})
	r.Body = io.NopCloser(bytes.NewReader(data))
	return true
}

func decode(r *http.Request, v any, optional bool) error {
	d := json.NewDecoder(r.Body)
	d.DisallowUnknownFields()
	err := d.Decode(v)
	if optional && err == io.EOF {
		return nil
	}
	if err != nil || d.Decode(new(any)) != io.EOF {
		return badBody
	}
	return nil
}

// 空地址只用于已核对同用户的控制套接字。
func (s *Server) handler(address string) http.Handler {
	mux := http.NewServeMux()
	for _, op := range Operations {
		mux.HandleFunc(op.Method+" /api/v1"+op.Path, func(w http.ResponseWriter, r *http.Request) {
			var k *key
			if address != "" {
				k = s.authorize(w, r, address, op.Scope)
				if k == nil {
					return
				}
				s.recordUse(r, k)
				if !readBody(w, r, 1<<20) {
					return
				}
				if r.Method != "GET" {
					k = s.authorize(w, r, address, op.Scope)
					if k == nil {
						return
					}
				}
			}
			if r.Method == "GET" && (r.ContentLength > 0 || len(r.TransferEncoding) > 0) {
				reply(w, r, nil, badBody)
				return
			}
			v, err := op.handle(s, r, k)
			if errors.Is(err, framework.ErrReleaseSource) {
				fail(w, 503, "unavailable", safeText(err.Error()))
				return
			}
			if err != nil && op.Scope == "full" {
				err = fullError(op.Path, err)
			}
			if err == nil && k != nil && r.Method != "GET" && !strings.HasPrefix(op.Path, "/instances") {
				switch op.Path {
				case "/models/recommend", "/models/estimate", "/strata/scan":
				default:
					slog.Info("管理 API 操作", "密钥编号", k.ID, "密钥名称", k.Name, "操作", r.Pattern)
				}
			}
			reply(w, r, v, err)
		})
	}
	if address == "" {
		s.RegisterSettings(mux.HandleFunc)
	} else {
		mux.HandleFunc("POST /api/v1/verify", func(w http.ResponseWriter, r *http.Request) { s.verify(w, r, address) })
	}
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		ctrl := http.NewResponseController(w)
		ctrl.SetWriteDeadline(time.Time{})
		// 提前拒绝时仍要限制 net/http 丢弃剩余请求体的时间。
		if r.Body != http.NoBody {
			ctrl.SetReadDeadline(time.Now().Add(15 * time.Second))
		}
		if _, p := mux.Handler(r); p == "" || path.Clean(r.URL.Path) != r.URL.Path || r.Method == "HEAD" || p == "POST /api/v1/verify" && r.TLS == nil {
			fail(w, 404, "not_found", "接口不存在")
			return
		}
		if address == "" && !readBody(w, r, 1<<20) {
			return
		}
		mux.ServeHTTP(w, r)
	})
}
func (s *Server) Control() http.Handler { return s.handler("") }
