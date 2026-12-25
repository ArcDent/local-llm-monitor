// Package strata 通过已登记的 Strata 控制包查询规格、估算占用和准备模型。
package strata

import (
	"bytes"
	"cmp"
	"context"
	_ "embed"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"time"

	"local-llm-monitor/internal/auth"
	"local-llm-monitor/internal/framework"
	"local-llm-monitor/internal/hostprobe"
	"local-llm-monitor/internal/modelmeta"
)

//go:embed bridge.py
var bridge string

func (m *Manager) version(ctx context.Context, id string) (framework.FrameworkVersion, error) {
	v, err := m.Registry.Get(ctx, id)
	if err == nil && (v.Framework != framework.FrameworkStrata || v.ProbeStatus != "ready" || !filepath.IsAbs(v.InstallRoot)) {
		err = errors.New("请选择已就绪的 Strata 框架版本")
	}
	return v, err
}

func (m *Manager) python(v framework.FrameworkVersion, args ...string) *exec.Cmd {
	p := v.StrataPaths()
	cmd := exec.Command(p.Python, args...)
	cmd.Dir = p.ControlDir
	cmd.Env = []string{"PATH=/usr/local/bin:/usr/bin:/bin", "HOME=" + m.Dirs.Home(), "PYTHONDONTWRITEBYTECODE=1",
		"STRATA_COMPONENTS_DIR=" + p.ComponentsDir, "STRATA_CONTROL_INSTALL=1", "STRATA_NO_PRESET=1", "STRATA_NO_HANDOVER=1",
		"STRATA_SOURCE=huggingface", "STRATA_UPDATE_FEED=" + os.DevNull}
	return cmd
}

func (m *Manager) script(v framework.FrameworkVersion, action string, args any) *exec.Cmd {
	data, _ := json.Marshal(args)
	cmd := m.python(v, "-I", "-", action, string(data))
	cmd.Stdin = strings.NewReader(bridge)
	return cmd
}

func (m *Manager) readJSON(ctx context.Context, cmd *exec.Cmd, result any) error {
	cmd.Env = append(cmd.Env, "STRATA_INSTALL_DIR="+m.Dirs.Install(), "STRATA_NO_ACQUIRE=1")
	var out bytes.Buffer
	cmd.Stdout = &out
	if err := framework.RunProcessGroup(ctx, cmd); err != nil {
		return fmt.Errorf("无法运行 Strata 控制包，请刷新框架版本：%w", err)
	}
	var status struct{ Error string }
	if json.Unmarshal(out.Bytes(), &status) != nil || json.Unmarshal(out.Bytes(), result) != nil {
		return errors.New("Strata 控制包返回的清单格式不正确，请刷新框架版本")
	}
	if status.Error != "" {
		return fmt.Errorf("Strata 无法读取模型规格：%s", auth.ScrubText(status.Error))
	}
	return nil
}

func hardware(s hostprobe.HostSnapshot) map[string]any {
	cards := []map[string]any{}
	for _, g := range s.GPUs {
		cards = append(cards, map[string]any{
			"name": g.Name, "index": g.Index, "vendor": strings.ToLower(g.Vendor),
			"vram_gb": float64(g.TotalVRAMBytes) / (1 << 30), "usable": g.TotalVRAMBytes > 0,
			"cc": g.ComputeCap, "arch": strings.ReplaceAll(g.ComputeCap, ".", ""), "driver": g.DriverVersion,
		})
	}
	return map[string]any{"gpus": cards, "os": "Linux", "ram_gb": float64(s.Memory.TotalBytes) / (1 << 30)}
}

func tag(path string) string {
	return strings.TrimSuffix(strings.TrimPrefix(filepath.Base(path), "strata-"), ".json")
}

func (m *Manager) Fit(ctx context.Context, in framework.StrataFitRequest) (framework.StrataFitResult, error) {
	s := m.Host.Snapshot()
	gpu := hostprobe.GPUInfo{Name: in.GPUName, Vendor: "NVIDIA"}
	for _, card := range s.GPUs {
		if card.Name == in.GPUName {
			gpu = card
			break
		}
	}
	gpu.TotalVRAMBytes = in.FreeVRAMBytes
	s.GPUs = []hostprobe.GPUInfo{gpu}
	s.Memory.TotalBytes = in.FreeRAMBytes
	model := in.Model
	cfg := map[string]any{"name": model.Name, "tag": tag(model.ConfigPath)}
	for _, k := range []string{"custom", "base_family", "base_model", "custom_bytes"} {
		cfg[k] = model.Config[k]
	}
	var result framework.StrataFitResult
	err := m.readJSON(ctx, m.script(in.Version, "fit", map[string]any{"hardware": hardware(s), "config": cfg}), &result)
	return result, err
}

type spec struct {
	Family, Model, Title, Shape, Tag string
	OnlineReason                     string `json:"online_reason"`
	Archs                            []string
	Size                             int64
}

type Family struct {
	ID             string          `json:"id"`
	Title          string          `json:"title"`
	By             string          `json:"by"`
	About          string          `json:"about"`
	License        string          `json:"license"`
	Shape          string          `json:"engine_shape"`
	Ready          bool            `json:"engine_ready"`
	EngineBytes    int64           `json:"engine_bytes"`
	Contexts       []int           `json:"contexts"`
	DefaultContext int             `json:"default_context"`
	Models         json.RawMessage `json:"models"`
}

type catalog struct {
	Families []Family
	Specs    []spec
	Problems []string
}

func (m *Manager) catalog(ctx context.Context, v framework.FrameworkVersion) (catalog, error) {
	var c catalog
	err := m.readJSON(ctx, m.script(v, "models", map[string]any{"hardware": hardware(m.Host.Snapshot())}), &c)
	if err == nil && len(c.Specs) == 0 && len(c.Problems) > 0 {
		err = fmt.Errorf("Strata 无法读取模型清单：%s", auth.ScrubText(c.Problems[0]))
	}
	return c, err
}

type Prepared struct {
	ConfigPath   string `json:"config_path"`
	Name         string `json:"name"`
	Family       string `json:"family"`
	Model        string `json:"model"`
	Title        string `json:"title"`
	Custom       bool   `json:"custom"`
	Engine       string `json:"engine"`
	ContextFlag  string `json:"context_flag"`
	Shape        string `json:"shape"`
	EngineReady  bool   `json:"engine_ready"`
	FilesMissing bool   `json:"files_missing"`
	PreparedAt   int64  `json:"prepared_at"`
}

type Models struct {
	Families []Family   `json:"families"`
	Prepared []Prepared `json:"prepared"`
}

func (m *Manager) Models(ctx context.Context, id string) (Models, error) {
	ctx, cancel := context.WithTimeout(ctx, 35*time.Second)
	defer cancel()
	v, err := m.version(ctx, id)
	if err != nil {
		return Models{}, err
	}
	c, err := m.catalog(ctx, v)
	if err != nil {
		return Models{}, err
	}
	out := Models{Families: c.Families, Prepared: []Prepared{}}
	entries, err := os.ReadDir(m.Dirs.Install())
	if err != nil {
		return out, err
	}
	for _, entry := range entries {
		if ok, _ := filepath.Match("strata-*.json", entry.Name()); !ok || !entry.Type().IsRegular() {
			continue
		}
		_, model, err := modelmeta.ParseStrata(ctx, filepath.Join(m.Dirs.Install(), entry.Name()))
		st, statErr := entry.Info()
		if model.Engine == "" || statErr != nil {
			continue
		}
		p := Prepared{ConfigPath: model.ConfigPath, Name: model.Name, Title: model.Name, Engine: model.Engine, Shape: model.Shape,
			ContextFlag: model.ContextFlag(), PreparedAt: st.ModTime().UnixMilli(), FilesMissing: err != nil}
		if i := slices.Index(model.Args, "--pack"); i >= 0 && i+1 < len(model.Args) {
			pack, err := os.Stat(model.Args[i+1])
			p.FilesMissing = p.FilesMissing || err != nil || !pack.IsDir()
		}
		if string(model.Config["custom"]) == "true" {
			p.Custom = true
			json.Unmarshal(model.Config["base_family"], &p.Family)
			json.Unmarshal(model.Config["base_model"], &p.Model)
			json.Unmarshal(model.Config["display_name"], &p.Title)
		} else {
			for _, s := range c.Specs {
				if s.Tag == tag(entry.Name()) {
					p.Family, p.Model, p.Title = s.Family, s.Model, s.Title
					break
				}
			}
		}
		p.Title = cmp.Or(p.Title, p.Name)
		out.Prepared = append(out.Prepared, p)
	}
	var shapes []string
	for _, f := range out.Families {
		if f.Shape != "" {
			shapes = append(shapes, f.Shape)
		}
	}
	for _, p := range out.Prepared {
		if p.Shape != "" && !slices.Contains(shapes, p.Shape) {
			shapes = append(shapes, p.Shape)
		}
	}
	ready, assets, _ := m.Engines.StrataEnginePackages(ctx, v, shapes)
	for i := range out.Families {
		f := &out.Families[i]
		f.EngineBytes, f.Ready = assets[f.Shape].Size, ready[f.Shape]
	}
	for i := range out.Prepared {
		out.Prepared[i].EngineReady = ready[out.Prepared[i].Shape]
	}
	return out, nil
}
