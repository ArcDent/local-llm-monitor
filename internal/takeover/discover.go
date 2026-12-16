package takeover

import (
	"cmp"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"time"

	"local-llm-monitor/internal/framework"
	"local-llm-monitor/internal/instance"
	"local-llm-monitor/internal/store"
	"local-llm-monitor/internal/systemd"
)

type DiscoveredService struct {
	PID                          int
	Mode, UnitName               string
	TakeoverEligible             bool
	IneligibleReason, ListenHost string
	ListenPort                   int
	Models                       []string
	BinaryPath                   string
	LibPaths                     []string
	WorkingDir, APIKeyFile       string
}

type DiscoverDeps struct {
	ProcRoot, CgroupRoot string
	Manager              systemd.Manager
	Store                *store.Store
	Transport            http.RoundTripper
}

type Discoverer struct{ d DiscoverDeps }

func NewDiscoverer(d DiscoverDeps) *Discoverer { return &Discoverer{d} }
func (d DiscoverDeps) proc() string            { return cmp.Or(d.ProcRoot, "/proc") }
func (d DiscoverDeps) groups() string          { return cmp.Or(d.CgroupRoot, "/sys/fs/cgroup") }

var catalog, _ = framework.LoadParamCatalog("llama.cpp")

type args = []instance.ArgEntry

func parseArgs(argv []string) args {
	var out args
	for i := 0; i < len(argv); i++ {
		flag, value, eq := strings.Cut(argv[i], "=")
		if !strings.HasPrefix(flag, "-") {
			continue
		}
		if !eq && i+1 < len(argv) {
			next := argv[i+1]
			_, numErr := strconv.ParseFloat(next, 64)
			if flag == "--api-key" || !strings.HasPrefix(next, "-") || numErr == nil {
				i++
				value = next
			}
		}
		if def, ok := catalog.Lookup(flag); ok && def.Arity > 1 {
			values := []string{value}
			for len(values) < def.Arity && i+1 < len(argv) {
				if _, err := strconv.Atoi(argv[i+1]); err != nil {
					break
				}
				i++
				values = append(values, argv[i])
			}
			out = append(out, instance.ArgEntry{Flag: flag, Values: values})
			continue
		}
		out = append(out, instance.ArgEntry{Flag: flag, Value: value})
	}
	return out
}

func canonicalFlag(flag string) string {
	if def, ok := catalog.Lookup(flag); ok {
		if slices.Contains(def.Negated, flag) {
			return def.Negated[len(def.Negated)-1]
		}
		return def.Canonical
	}
	return flag
}

func argument(a args, flag string) instance.ArgEntry {
	for i := len(a) - 1; i >= 0; i-- {
		if canonicalFlag(a[i].Flag) == flag {
			return a[i]
		}
	}
	return instance.ArgEntry{Flag: flag}
}

func value(a args, flag string) string { return argument(a, flag).Value }

func absolute(dir, path string) string {
	if path == "" || filepath.IsAbs(path) {
		return path
	}
	return filepath.Join(dir, path)
}

type process struct {
	DiscoveredService
	parent                          int
	group, preset, modelsDir, umask string
	env                             map[string]string
	duplicateLDLibraryPath          bool
	argv                            args
}

func readProcess(root string, pid int) (process, bool) {
	dir := filepath.Join(root, strconv.Itoa(pid))
	exe, err := os.Readlink(dir + "/exe")
	if err != nil || filepath.Base(exe) != "llama-server" {
		return process{}, false
	}
	status, err := os.ReadFile(dir + "/status")
	if err != nil {
		return process{}, false
	}
	fields := func(key string) string {
		for line := range strings.SplitSeq(string(status), "\n") {
			if f := strings.Fields(line); len(f) > 1 && f[0] == key {
				return f[1]
			}
		}
		return ""
	}
	if fields("Uid:") != strconv.Itoa(os.Getuid()) {
		return process{}, false
	}
	var p process
	p.PID = pid
	p.umask = fields("Umask:")
	p.BinaryPath = exe
	p.parent, _ = strconv.Atoi(fields("PPid:"))
	p.WorkingDir, _ = os.Readlink(dir + "/cwd")
	cg, _ := os.ReadFile(dir + "/cgroup")
	for line := range strings.SplitSeq(string(cg), "\n") {
		if group, ok := strings.CutPrefix(line, "0::"); ok {
			p.group = group
			p.UnitName = filepath.Base(group)
		}
	}
	cmd, err := os.ReadFile(dir + "/cmdline")
	if err != nil || len(cmd) == 0 {
		return process{}, false
	}
	p.argv = parseArgs(strings.Split(strings.TrimRight(string(cmd), "\x00"), "\x00")[1:])
	env, err := framework.ReadProcEnviron(root, pid)
	if err != nil || p.WorkingDir == "" {
		p.IneligibleReason = "无法读取进程环境或工作目录"
	}
	p.env = env.Values
	p.duplicateLDLibraryPath = env.DuplicateLDLibraryPath
	get := func(k, e string) string { return cmp.Or(value(p.argv, k), p.env[e]) }
	p.ListenHost = cmp.Or(get("--host", "LLAMA_ARG_HOST"), "127.0.0.1")
	p.ListenPort, _ = strconv.Atoi(cmp.Or(get("--port", "LLAMA_ARG_PORT"), "8080"))
	p.APIKeyFile = absolute(p.WorkingDir, get("--api-key-file", "LLAMA_ARG_API_KEY_FILE"))
	raw := p.env["LD_LIBRARY_PATH"]
	if strings.Contains(raw, "$") {
		p.LibPaths, _ = framework.ParseLDLibraryPathForExe(raw, exe, p.WorkingDir)
	} else {
		p.LibPaths, _ = framework.ParseLDLibraryPath(raw, p.WorkingDir)
	}
	p.preset = absolute(p.WorkingDir, get("--models-preset", "LLAMA_MODELS_PRESET"))
	p.modelsDir = get("--models-dir", "LLAMA_MODELS_DIR")
	model := get("--model", "LLAMA_ARG_MODEL")
	repo := get("--hf-repo", "LLAMA_ARG_HF_REPO")
	url := get("--model-url", "LLAMA_ARG_MODEL_URL")
	p.Mode = "router"
	if p.preset == "" && p.modelsDir == "" && cmp.Or(model, repo, url) != "" {
		p.Mode = "direct"
		p.Models = []string{cmp.Or(get("--alias", "LLAMA_ARG_ALIAS"), model, repo, url)}
	}
	return p, true
}

func processes(root string) ([]process, error) {
	dirs, err := os.ReadDir(root)
	if err != nil {
		return nil, err
	}
	var list []process
	for _, dir := range dirs {
		if pid, e := strconv.Atoi(dir.Name()); e == nil {
			if p, ok := readProcess(root, pid); ok {
				list = append(list, p)
			}
		}
	}
	return list, nil
}

func (p process) independent(u systemd.UnitProperties) bool {
	return strings.HasSuffix(p.UnitName, ".service") && p.group == u.ControlGroup && int(u.MainPID) == p.PID &&
		u.FragmentPath != "" && u.UnitFileState != "transient" && !strings.Contains(u.FragmentPath, "/systemd/transient/") &&
		(u.Name == "" || u.Name == p.UnitName)
}

func (s *Discoverer) Scan(ctx context.Context) ([]DiscoveredService, error) {
	return s.scan(ctx, "")
}

func (s *Discoverer) scan(ctx context.Context, only string) ([]DiscoveredService, error) {
	d := s.d
	managed := map[string]bool{}
	if d.Store != nil {
		rows, err := d.Store.DB().QueryContext(ctx, "SELECT unit_name FROM instances WHERE unit_name IS NOT NULL AND deleted_at IS NULL")
		if err != nil {
			return nil, err
		}
		defer rows.Close()
		for rows.Next() {
			var name string
			if err := rows.Scan(&name); err != nil {
				return nil, err
			}
			managed[name] = true
		}
		if err := rows.Err(); err != nil {
			return nil, err
		}
	}
	list, err := processes(d.proc())
	if err != nil {
		return nil, err
	}
	routers := map[int]bool{}
	for _, p := range list {
		routers[p.PID] = p.Mode == "router"
	}
	var out []DiscoveredService
	for _, p := range list {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		if only != "" && p.UnitName != only || routers[p.parent] || strings.HasPrefix(p.UnitName, "llm-") || managed[p.UnitName] {
			continue
		}
		var props systemd.UnitProperties
		if strings.HasSuffix(p.UnitName, ".service") {
			props, _ = d.Manager.GetUnitProperties(ctx, p.UnitName)
		}
		if !p.independent(props) {
			p.IneligibleReason = "非独立持久用户服务，无法保证安全回退"
		}
		if p.Mode == "router" {
			models, e := d.models(ctx, p)
			for _, m := range models {
				p.Models = append(p.Models, m.ID)
			}
			data, _ := os.ReadFile(p.preset)
			ini, parseErr := ParseModelsINI(data)
			var name string
			var locked bool
			for id, section := range ini.Models {
				name = id
				locked = value(merge(ini.Global, section, p.argv), "--model") != ""
			}
			if p.modelsDir != "" || parseErr != nil || !locked || len(ini.Models) != 1 || len(models) > 1 {
				p.IneligibleReason = "多模型路由或动态缓存路由需要转发入口，将在后续版本支持"
			} else if e != nil || len(models) != 1 || models[0].ID != name {
				p.IneligibleReason = "路由模型与预设无法核对"
			}
		}
		p.TakeoverEligible = p.IneligibleReason == ""
		out = append(out, p.DiscoveredService)
	}
	return out, nil
}

type model struct {
	ID     string
	Status struct{ Args []string }
}

// 直接请求本机监听地址，不走环境代理，也不跟随重定向。
var localTransport = &http.Transport{DisableKeepAlives: true}

func (d DiscoverDeps) request(ctx context.Context, host string, port int, path, key string, body io.Reader) (*http.Response, error) {
	host = instance.ProbeHost(host)
	ip, err := netip.ParseAddr(host)
	if err != nil {
		return nil, errors.New("监听地址不是 IP")
	}
	if ip.IsUnspecified() {
		host = "127.0.0.1"
		if ip.Is6() {
			host = "::1"
		}
	}
	method := "GET"
	if body != nil {
		method = "POST"
	}
	endpoint := url.URL{Scheme: "http", Host: net.JoinHostPort(host, strconv.Itoa(port)), Path: path}
	req, err := http.NewRequestWithContext(ctx, method, endpoint.String(), body)
	if err != nil {
		return nil, err
	}
	if key != "" {
		req.Header.Set("Authorization", "Bearer "+key)
	}
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	tr := d.Transport
	if tr == nil {
		tr = localTransport
	}
	return tr.RoundTrip(req)
}

func (d DiscoverDeps) models(ctx context.Context, p process) ([]model, error) {
	ctx, cancel := context.WithTimeout(ctx, 3*time.Second)
	defer cancel()
	r, err := d.request(ctx, p.ListenHost, p.ListenPort, "/models", "", nil)
	if err != nil {
		return nil, err
	}
	if (r.StatusCode == 401 || r.StatusCode == 403) && p.APIKeyFile != "" {
		r.Body.Close()
		u, e := d.Manager.GetUnitProperties(ctx, p.UnitName)
		if e != nil || !p.independent(u) {
			return nil, errors.New("无法确认路由归属")
		}
		if e = VerifyPortOwnedByCgroup(d.proc(), d.groups(), p.ListenHost, p.ListenPort, u.ControlGroup); e != nil {
			return nil, e
		}
		key, e := readKey(p.APIKeyFile)
		if e != nil {
			return nil, e
		}
		r, err = d.request(ctx, p.ListenHost, p.ListenPort, "/models", key, nil)
		if err != nil {
			return nil, err
		}
	}
	defer r.Body.Close()
	if r.StatusCode != 200 {
		return nil, errors.New("无法查询路由模型")
	}
	var list struct{ Data []model }
	err = json.NewDecoder(io.LimitReader(r.Body, 1<<20)).Decode(&list)
	return list.Data, err
}
