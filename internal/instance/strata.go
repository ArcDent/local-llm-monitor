package instance

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strings"

	"local-llm-monitor/internal/framework"
	"local-llm-monitor/internal/systemd"
)

// 与控制包相同，按 -- 开头的参数分组，保留最后一组，连同开关本身一起比。
func engineOptions(args []string, catalog *framework.ParamCatalog) map[string][]string {
	options := map[string][]string{}
	for i := 0; i < len(args); {
		name := args[i]
		end := i + 1
		for end < len(args) && !strings.HasPrefix(args[end], "--") {
			end++
		}
		if d, ok := catalog.Lookup(name); ok {
			name = d.Canonical
		}
		options[name] = args[i:end]
		i = end
	}
	return options
}

func (s *Service) compareStrataEngine(p systemd.UnitProperties, plan startPlan) error {
	procs, err := s.d.ReadCgroupProcesses(p.ControlGroup)
	if err != nil {
		return fmt.Errorf("无法读取 Strata 控制组，请检查生产实例的进程：%w", err)
	}
	var cfg struct {
		Exe      string   `json:"exe"`
		Args     []string `json:"args"`
		UserArgs []string `json:"user_args"`
	}
	if err := json.Unmarshal([]byte(plan.spec.RuntimeConfigBase), &cfg); err != nil {
		return fmt.Errorf("无法核对 Strata 模型配置，请重新保存配置：%w", err)
	}
	catalog := s.catalogFor(framework.FrameworkStrata)
	want := engineOptions(cfg.UserArgs, catalog)
	// 控制包会按显卡和可用显存改写默认参数，只固定模型权重和用户指定的引擎参数。
	hasWeights := false
	for flag, group := range engineOptions(cfg.Args, catalog) {
		switch flag {
		case "--native", "--model", "--pack":
			hasWeights = hasWeights || len(group) > 1
			want[flag] = group
		case "--ple-gguf", "--engram", "--vision-shard", "--mmproj":
			want[flag] = group
		}
	}
	if !hasWeights {
		return fmt.Errorf("Strata 模型配置里没有可核对的权重路径，请重新准备模型")
	}
	component, _, _ := strings.Cut(cfg.Exe, "/")
	for _, proc := range procs {
		rel, err := filepath.Rel(plan.componentsDir, proc.Exe)
		base := filepath.Base(proc.Exe)
		if proc.PID == p.MainPID || err != nil || !filepath.IsLocal(rel) || base != "strata" && "component:"+base != component {
			continue
		}
		got := engineOptions(proc.Cmdline, catalog)
		for name, values := range want {
			if !slices.Equal(values, got[name]) {
				return fmt.Errorf("Strata 引擎参数 %s 与生产实例配置不符，请核对模型配置和启动参数", name)
			}
		}
		return nil
	}
	return fmt.Errorf("没有在生产实例的控制组中找到 Strata 引擎进程，请检查引擎日志")
}

func (s *Service) engineTail(ctx context.Context, unit, invocation string) string {
	name, ok := strings.CutPrefix(unit, s.d.UnitPrefix)
	name, service := strings.CutSuffix(name, ".service")
	if s.d.StrataDirs.Base == "" || !ok || !service || !instanceName.MatchString(name) {
		return ""
	}
	launch := framework.StrataLaunch{StateDir: s.d.StrataDirs.Instance(name)}
	f, err := os.Open(launch.LogPath())
	if err != nil {
		return ""
	}
	defer f.Close()
	st, err := f.Stat()
	if err != nil || st.Size() == 0 {
		return ""
	}
	var data []byte
	for size := int64(8192); ; size *= 2 {
		data = make([]byte, min(st.Size(), size))
		if _, err := f.ReadAt(data, st.Size()-int64(len(data))); err != nil {
			return ""
		}
		if size >= st.Size() || bytes.Count(data, []byte{'\n'}) > 60 {
			break
		}
	}
	// 每次启动都会清空同一文件，不能把下一次的显存不足算到旧启动批次。
	if s.d.Manager != nil {
		p, err := s.d.Manager.GetUnitProperties(ctx, unit)
		if invocation != "" && (err != nil || p.InvocationID != invocation) {
			return ""
		}
		// 同一个服务名改用其他推理框架后，不能再拼上旧的引擎日志。
		if len(p.ExecStart) > 0 && (len(p.ExecStart[0]) < 4 || p.ExecStart[0][2] != "--engine" || p.ExecStart[0][3] != "strata") {
			return ""
		}
	}
	lines := strings.Split(strings.TrimSuffix(string(data), "\n"), "\n")
	return "\n[Strata 引擎日志 engine.log]\n" + strings.Join(lines[max(0, len(lines)-60):], "\n")
}
