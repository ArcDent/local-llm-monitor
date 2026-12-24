package telemetry

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"

	"local-llm-monitor/internal/framework"
	"local-llm-monitor/internal/hostprobe"
	"local-llm-monitor/internal/instance"
	"local-llm-monitor/internal/systemd"
)

type PortOwnerChecker func(ctx context.Context, host string, port int, controlGroup string) error

type InstanceCollectorDeps struct {
	CgroupRoot       string
	Transport        http.RoundTripper
	CheckPortOwner   PortOwnerChecker
	ResolveFramework func(ctx context.Context, versionID string) (string, error)
}
type InstanceCollector struct {
	d      InstanceCollectorDeps
	states sync.Map // 同一实例串行更新基准，不阻塞其他实例。
}

func NewInstanceCollector(d InstanceCollectorDeps) *InstanceCollector {
	if d.CgroupRoot == "" {
		d.CgroupRoot = "/sys/fs/cgroup"
	}
	if d.Transport == nil {
		d.Transport = &http.Transport{IdleConnTimeout: 30 * time.Second}
	}
	return &InstanceCollector{d: d}
}

type Rate struct {
	Delta float64
	DTMs  int64
}

func (r Rate) PerSecond() float64 { return r.Delta * 1000 / float64(r.DTMs) }

type InstanceSample struct {
	InstanceID                                              string
	TS                                                      int64
	GenerationThroughput, PromptThroughput, GenerationSpeed *Rate
	Processing, Queued, KVRatio                             *float64 // KVRatio 取 0 到 1，llama.cpp 和 Strata 包含空闲槽的提示缓存。
	TTFTDelta, ITLDelta                                     *NativeHistogram
	ttftNoQueue                                             bool
	MemoryBytes, MemoryAnonBytes, VRAMBytes                 *uint64
	KVCacheTokens                                           *int
	CPUPct                                                  *float64 // 一个逻辑核占满为 100%。
	Missing                                                 bool     // 框架指标不可用时，控制组数据仍可用。
	Reason                                                  string
	pids                                                    map[int]bool
}
type counters struct{ predicted, prompt, seconds, processing, queued float64 }
type instanceState struct {
	mu                                           sync.Mutex
	invocation, verifiedAddr, baselineInvocation string
	cpuUS                                        uint64
	cpuTS, ts                                    int64
	cpuValid                                     bool
	prev                                         *counters
	native                                       *nativeCounters
	strata                                       *strataCounters
	effective                                    float64
	kv                                           *float64
}

func (c *InstanceCollector) CollectOnce(ctx context.Context, inst instance.Instance, p systemd.UnitProperties, gpus []hostprobe.GPUInfo, now time.Time) (InstanceSample, error) {
	return c.collectOnce(ctx, inst, p, gpus, now, c.d.ResolveFramework)
}

func (c *InstanceCollector) collectOnce(ctx context.Context, inst instance.Instance, p systemd.UnitProperties, gpus []hostprobe.GPUInfo, now time.Time, resolve func(context.Context, string) (string, error)) (InstanceSample, error) {
	val, _ := c.states.LoadOrStore(inst.ID, &instanceState{})
	st := val.(*instanceState)
	st.mu.Lock()
	defer st.mu.Unlock()
	s := InstanceSample{InstanceID: inst.ID, TS: now.UnixMilli()}
	if st.invocation != p.InvocationID {
		st.invocation = p.InvocationID
		st.verifiedAddr = ""
		st.cpuValid = false
	}
	if p.ControlGroup != "" {
		st.resources(filepath.Join(c.d.CgroupRoot, p.ControlGroup), &s)
		s.VRAMBytes = processVRAM(gpus, s.pids, true)
	}
	kind := framework.FrameworkLlamaCpp
	if versionID := inst.Config.FrameworkVersionID; resolve != nil && versionID != "" {
		var err error
		kind, err = resolve(ctx, versionID)
		if err != nil {
			s.Missing, s.Reason = true, "无法读取生产实例的框架版本"
			return s, ctx.Err()
		}
	}
	if err := c.framework(ctx, kind, inst.Config, p, st, &s); err != nil {
		s.Missing = true
		s.Reason = err.Error()
	}
	return s, ctx.Err()
}
func (c *InstanceCollector) framework(ctx context.Context, kind string, cfg instance.InstanceConfig, p systemd.UnitProperties, st *instanceState, s *InstanceSample) error {
	addr := net.JoinHostPort(instance.ProbeHost(cfg.ListenHost), strconv.Itoa(cfg.ListenPort))
	var key string
	if cfg.APIKeyFile != "" {
		if st.verifiedAddr != addr {
			if p.InvocationID == "" || p.ControlGroup == "" || c.d.CheckPortOwner == nil || c.d.CheckPortOwner(ctx, cfg.ListenHost, cfg.ListenPort, p.ControlGroup) != nil {
				return errors.New("无法确认端口属于该实例的控制组")
			}
			st.verifiedAddr = addr
		}
		data, err := os.ReadFile(cfg.APIKeyFile)
		if err != nil {
			return errors.New("无法读取 API 密钥文件")
		}
		for line := range strings.SplitSeq(strings.ReplaceAll(string(data), "\r", "\n"), "\n") {
			if line = strings.TrimSpace(line); line != "" && !strings.HasPrefix(line, "#") {
				key = line
				break
			}
		}
		if key == "" {
			return errors.New("API 密钥文件没有有效内容")
		}
	}
	get := func(path string) ([]byte, error) {
		req, err := http.NewRequestWithContext(ctx, "GET", "http://"+addr+path, nil)
		if err != nil {
			return nil, errors.New("实例地址无效")
		}
		if key != "" {
			req.Header.Set("Authorization", "Bearer "+key)
		}
		// 不跟随重定向，也不把响应正文或传输错误中的敏感内容写进样本。
		resp, err := c.d.Transport.RoundTrip(req)
		if err != nil {
			return nil, fmt.Errorf("读取 %s 失败", path)
		}
		defer resp.Body.Close()
		switch resp.StatusCode {
		case 401, 403:
			return nil, fmt.Errorf("实例拒绝 API key（HTTP %d）", resp.StatusCode)
		case 200:
		default:
			return nil, fmt.Errorf("%s 返回 HTTP %d", path, resp.StatusCode)
		}
		b, err := io.ReadAll(resp.Body)
		if err != nil {
			return nil, fmt.Errorf("读取 %s 响应失败", path)
		}
		return b, nil
	}
	if kind == framework.FrameworkStrata {
		return st.collectStrata(get, p.InvocationID, s)
	}
	st.strata = nil
	switch kind {
	case framework.FrameworkSGLang, framework.FrameworkKTransformers, framework.FrameworkVLLM:
		body, err := get("/metrics")
		if err != nil {
			return err
		}
		return st.collectNative(body, kind, p.InvocationID, s)
	case framework.FrameworkLlamaCpp:
	default:
		return errors.New("不支持该推理框架的指标采集")
	}
	m, err := readCounters(get)
	if err != nil {
		return err
	}
	prev := st.prev
	restart := prev != nil && (st.baselineInvocation != p.InvocationID || m.predicted < prev.predicted || m.prompt < prev.prompt)
	var active float64
	kv := st.kv
	// 首次看到的空闲实例可能已经休眠，不能仅因监控进程刚启动就唤醒它。
	if !sleepEnabled(cfg.Args) || restart || m.processing > 0 || prev != nil && (m.predicted > prev.predicted || m.prompt > prev.prompt) {
		b, err := get("/slots")
		if err != nil {
			return err
		}
		var slots []struct {
			Capacity   int           `json:"n_ctx"`
			Prompt     int           `json:"n_prompt_tokens"`
			Processing bool          `json:"is_processing"`
			Next       slotNextToken `json:"next_token"`
		}
		if json.Unmarshal(b, &slots) != nil || len(slots) == 0 {
			return errors.New("无法解析 /slots")
		}
		var used, capacity int
		for _, slot := range slots {
			capacity += slot.Capacity
			used += slot.Prompt + slot.Next.Decoded
			if slot.Processing {
				active += float64(slot.Next.Decoded)
			}
		}
		kv = nil
		if capacity > 0 {
			kv = new(min(1.0, max(0.0, float64(used)/float64(capacity))))
		}
	}
	effective := m.predicted + active
	if prev != nil && !restart && effective < st.effective {
		m, err = readCounters(get)
		if err != nil {
			return err
		}
		restart = m.predicted < prev.predicted || m.prompt < prev.prompt
		effective = m.predicted + active
		if !restart {
			effective = max(st.effective, effective)
		}
	}
	if dt := s.TS - st.ts; prev != nil && !restart && dt > 0 {
		s.GenerationThroughput = &Rate{effective - st.effective, dt}
		s.PromptThroughput = &Rate{m.prompt - prev.prompt, dt}
		if ms := int64(math.Round(1000 * (m.seconds - prev.seconds))); ms > 0 && m.predicted > prev.predicted {
			s.GenerationSpeed = &Rate{m.predicted - prev.predicted, ms}
		}
	}
	s.Processing, s.Queued, s.KVRatio = &m.processing, &m.queued, kv
	st.native = nil
	st.prev, st.effective, st.ts, st.kv, st.baselineInvocation = &m, effective, s.TS, kv, p.InvocationID
	return nil
}
func sleepEnabled(args []instance.ArgEntry) bool {
	for _, arg := range args {
		if arg.Flag == "--sleep-idle-seconds" {
			v, _ := strconv.Atoi(arg.Value)
			return v > 0
		}
	}
	return false
}

type slotNextToken struct {
	Decoded int
}

func (n *slotNextToken) UnmarshalJSON(data []byte) error {
	trimmed := bytes.TrimSpace(data)
	if len(trimmed) == 0 || bytes.Equal(trimmed, []byte("null")) {
		n.Decoded = 0
		return nil
	}
	type tokenEntry struct {
		Decoded int `json:"n_decoded"`
	}
	switch trimmed[0] {
	case '{':
		var one tokenEntry
		if err := json.Unmarshal(trimmed, &one); err != nil {
			return err
		}
		n.Decoded = one.Decoded
		return nil
	case '[':
		var list []tokenEntry
		if err := json.Unmarshal(trimmed, &list); err != nil {
			return err
		}
		sum := 0
		for _, entry := range list {
			sum += entry.Decoded
		}
		n.Decoded = sum
		return nil
	default:
		return errors.New("next_token 格式无效")
	}
}
func readCounters(get func(string) ([]byte, error)) (counters, error) {
	var m counters
	b, err := get("/metrics")
	if err != nil {
		return m, err
	}
	fields := map[string]*float64{"llamacpp:tokens_predicted_total": &m.predicted, "llamacpp:prompt_tokens_total": &m.prompt, "llamacpp:tokens_predicted_seconds_total": &m.seconds, "llamacpp:requests_processing": &m.processing, "llamacpp:requests_deferred": &m.queued}
	for line := range strings.SplitSeq(string(b), "\n") {
		f := strings.Fields(line)
		if len(f) < 2 || fields[f[0]] == nil {
			continue
		}
		x, err := strconv.ParseFloat(f[1], 64)
		if err != nil || x < 0 || math.IsInf(x, 0) || math.IsNaN(x) {
			break
		}
		*fields[f[0]] = x
		delete(fields, f[0])
	}
	if len(fields) != 0 {
		return m, errors.New("/metrics 缺少有效的 llama.cpp 指标")
	}
	return m, nil
}
func (st *instanceState) resources(dir string, s *InstanceSample) {
	if b, err := os.ReadFile(filepath.Join(dir, "memory.current")); err == nil {
		if v, err := strconv.ParseUint(strings.TrimSpace(string(b)), 10, 64); err == nil {
			s.MemoryBytes = &v
			s.MemoryAnonBytes = memoryAnonBytes(dir, v)
		}
	}
	if b, err := os.ReadFile(filepath.Join(dir, "cpu.stat")); err == nil {
		for line := range strings.SplitSeq(string(b), "\n") {
			if raw, ok := strings.CutPrefix(line, "usage_usec "); ok {
				us, err := strconv.ParseUint(raw, 10, 64)
				if err != nil {
					break
				}
				if st.cpuValid && s.TS > st.cpuTS && us >= st.cpuUS {
					s.CPUPct = new(float64(us-st.cpuUS) / float64(s.TS-st.cpuTS) / 10)
				}
				st.cpuUS, st.cpuTS, st.cpuValid = us, s.TS, true
				break
			}
		}
	}
	if b, err := os.ReadFile(filepath.Join(dir, "cgroup.procs")); err == nil {
		s.pids = map[int]bool{}
		for _, v := range strings.Fields(string(b)) {
			pid, err := strconv.Atoi(v)
			if err != nil {
				s.pids = nil
				return
			}
			s.pids[pid] = true
		}
	}
}

func memoryAnonBytes(dir string, current uint64) *uint64 {
	b, err := os.ReadFile(filepath.Join(dir, "memory.stat"))
	if err != nil {
		return nil
	}
	var anon *uint64
	var unevictable uint64
	for line := range strings.SplitSeq(string(b), "\n") {
		fields := strings.Fields(line)
		if len(fields) != 2 || fields[0] != "anon" && fields[0] != "unevictable" {
			continue
		}
		n, err := strconv.ParseUint(fields[1], 10, 64)
		if err != nil {
			return nil
		}
		if fields[0] == "anon" {
			anon = &n
		} else {
			unevictable = n
		}
	}
	if anon == nil {
		return nil
	}
	// 锁定的匿名页同时计入两项，直接相加会重复计算。
	return new(min(current, max(*anon, unevictable)))
}

func processVRAM(gpus []hostprobe.GPUInfo, pids map[int]bool, owned bool) *uint64 {
	if len(gpus) == 0 || pids == nil {
		return nil
	}
	var total uint64
	for _, gpu := range gpus {
		for _, p := range gpu.Processes {
			if pids[p.PID] == owned {
				if !p.UsedVRAMValid {
					return nil
				}
				total += p.UsedVRAMBytes
			}
		}
	}
	return &total
}
func OtherProcessVRAM(gpus []hostprobe.GPUInfo, instances []InstanceSample) *uint64 {
	pids := map[int]bool{}
	for _, s := range instances {
		if s.pids == nil {
			return nil
		}
		for pid := range s.pids {
			pids[pid] = true
		}
	}
	return processVRAM(gpus, pids, false)
}
