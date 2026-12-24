package framework

import (
	"bufio"
	"context"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"time"
)

const (
	FrameworkLlamaCpp      = "llama.cpp"
	FrameworkSGLang        = "sglang"
	FrameworkKTransformers = "ktransformers"
	FrameworkVLLM          = "vllm"
)

type Adapter struct {
	ID, Name, InstallKind string
}

var adapters = []Adapter{
	{FrameworkLlamaCpp, "llama.cpp", "binary"},
	{FrameworkSGLang, "SGLang", "venv"},
	{FrameworkKTransformers, "KTransformers", "venv"},
	{FrameworkVLLM, "vLLM", "venv"},
	{FrameworkStrata, "Strata", InstallKindBundle},
}

func Adapters() []Adapter { return slices.Clone(adapters) }

func LookupAdapter(framework string) (Adapter, bool) {
	for _, a := range adapters {
		if a.ID == framework {
			return a, true
		}
	}
	return Adapter{}, false
}

func (v FrameworkVersion) CheckInstanceSupport() error {
	if _, ok := LookupAdapter(v.Framework); !ok {
		return fmt.Errorf("不支持的推理框架 %q", v.Framework)
	}
	return nil
}

type DefaultPolicy struct {
	RestartSec            int
	StartLimitBurst       int
	StartLimitIntervalSec int
	TimeoutStopSec        int
	HealthTimeoutSec      int
	UMask                 string
}

func ComputeStartLimitInterval(burst, healthTimeoutSec, timeoutStopSec, restartSec int) int {
	return burst * (healthTimeoutSec + timeoutStopSec + restartSec + 60)
}

func DefaultRestartPolicy(framework string) DefaultPolicy {
	p := DefaultPolicy{RestartSec: 15, StartLimitBurst: 3, TimeoutStopSec: 60, HealthTimeoutSec: 180, UMask: "0077"}
	switch framework {
	case FrameworkSGLang, FrameworkVLLM:
		p.HealthTimeoutSec = 600
	case FrameworkKTransformers, FrameworkStrata:
		p.HealthTimeoutSec = 1200
	}
	p.StartLimitIntervalSec = ComputeStartLimitInterval(p.StartLimitBurst, p.HealthTimeoutSec, p.TimeoutStopSec, p.RestartSec)
	return p
}

type ProviderInfo struct {
	ID                string `json:"id"`
	Name              string `json:"name"`
	InstallKind       string `json:"install_kind"`
	SupportsInstances bool   `json:"supports_instances"`
	UVAvailable       bool   `json:"uv_available"`
	UVPath            string `json:"uv_path"`
	PythonAvailable   bool   `json:"python_available"`
	PythonVersion     string `json:"python_version"`
	UnavailableReason string `json:"unavailable_reason"`
}

func DetectProviders(ctx context.Context) []ProviderInfo {
	uv, err := exec.LookPath("uv")
	var missing []string
	if err != nil || !filepath.IsAbs(uv) {
		uv = ""
		missing = append(missing, "uv")
	}
	_, version := detectPython(ctx, "")
	if version == "" {
		missing = append(missing, "Python 3.11 或 3.12")
	}
	providers := make([]ProviderInfo, 0, len(adapters))
	for _, a := range adapters {
		p := ProviderInfo{ID: a.ID, Name: a.Name, InstallKind: a.InstallKind, SupportsInstances: true,
			UVAvailable: uv != "", UVPath: uv, PythonAvailable: version != "", PythonVersion: version}
		if a.InstallKind == "venv" && len(missing) > 0 {
			p.UnavailableReason = "本机未检测到" + strings.Join(missing, "、") + "，暂不能在线安装"
		}
		if a.ID == FrameworkStrata && (runtime.GOOS != "linux" || runtime.GOARCH != "amd64") {
			p.UnavailableReason = strataPlatformReason
		}
		providers = append(providers, p)
	}
	return providers
}

func detectPython(ctx context.Context, override string) (string, string) {
	ctx, cancel := context.WithTimeout(ctx, 2*time.Second)
	defer cancel()
	names := []string{"python3", "python3.12", "python3.11"}
	if override != "" {
		names = []string{override}
	}
	for _, name := range names {
		path, err := exec.LookPath(name)
		if err != nil || !filepath.IsAbs(path) {
			continue
		}
		out, err := exec.CommandContext(ctx, path, "-I", "-S", "--version").Output()
		version := strings.TrimPrefix(strings.TrimSpace(string(out)), "Python ")
		if err == nil && (strings.HasPrefix(version, "3.11.") || strings.HasPrefix(version, "3.12.")) {
			return path, version
		}
	}
	return "", ""
}

func readMetadata(path string) (string, string, error) {
	f, err := os.Open(path)
	if err != nil {
		return "", "", err
	}
	defer f.Close()
	var name, version string
	s := bufio.NewScanner(f)
	for s.Scan() && s.Text() != "" {
		key, value, _ := strings.Cut(s.Text(), ":")
		switch key {
		case "Name":
			name = strings.ReplaceAll(strings.ToLower(strings.TrimSpace(value)), "_", "-")
		case "Version":
			version = strings.TrimSpace(value)
		}
		if name != "" && version != "" {
			break
		}
	}
	return name, version, s.Err()
}
