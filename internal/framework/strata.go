package framework

import (
	"cmp"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
)

// Strata 的安装形态是 bundle：控制包和各引擎包放在同一个框架版本目录里。
const (
	FrameworkStrata   = "strata"
	InstallKindBundle = "bundle"
)

// Layer 说明参数由谁读取，决定它写到启动计划的哪个位置。
const (
	LayerEngine = "engine" // 模型配置的 user_args，由引擎程序读取。
	LayerServer = "server" // ExecStart，由 serve/server.py 读取。
	LayerConfig = "config" // 模型配置 JSON 的顶层键，由 serve/server.py 读取。
	LayerEnv    = "env"    // 单元的 Environment。
)

// 引擎参数的写法随引擎程序不同，ParamDef.Engines 用这些名字标明参数对哪些引擎有效。
const (
	StrataEngineMain      = "strata"
	StrataEngineQwen35MoE = "q36" // 主引擎程序遇到 qwen35moe 架构时改用另一套参数。
	StrataEngineGlimmer   = "glimmer"
	StrataEngineHy4       = "hy4"
	StrataEngineHy4GGUF   = "hy4_gguf" // Hy4 GGUF 用主引擎程序 strata，Hy4 的 .strata 规格用独立程序 strata-hy4。
	StrataEngineInkling   = "inkling2"
	StrataEngineLing      = "ling32"
	StrataEngineNemoChonk = "nemochonk"
	StrataEngineDeepSeek  = "dsv41"
)

type strataComponent struct{ Shape, Engine string }

// 键是模型配置 exe 字段引用的组件名。Shape 为空表示主引擎包，其余是独立引擎包的目录名。
var strataComponents = map[string]strataComponent{
	"strata-engine":    {"", StrataEngineMain},
	"strata-q4-lite":   {"q4_lite", StrataEngineMain},
	"strata-glimmer":   {"glimmer", StrataEngineGlimmer},
	"strata-hy4":       {"hy4", StrataEngineHy4},
	"strata-inkling":   {"inkling2", StrataEngineInkling},
	"strata-ling32":    {"ling32", StrataEngineLing},
	"strata-nemochonk": {"nemochonk", StrataEngineNemoChonk},
	"strata-dsv41":     {"dsv41", StrataEngineDeepSeek},
}

// StrataShapes 返回全部独立引擎包的目录名，按名称排序。
func StrataShapes() []string {
	var shapes []string
	for _, c := range strataComponents {
		if c.Shape != "" {
			shapes = append(shapes, c.Shape)
		}
	}
	slices.Sort(shapes)
	return shapes
}

// StrataPaths 是一个框架版本在磁盘上的固定位置，都是绝对路径。
type StrataPaths struct {
	Root          string // 框架版本目录。
	ControlDir    string // 控制包，含 setup.py、serve/ 和自带的 Python。
	Python        string
	ServerScript  string
	SetupScript   string
	ComponentsDir string // STRATA_COMPONENTS_DIR。主引擎包在 engine/<包名>/，独立引擎包在 shapes/<shape>/engine/<包名>/。
}

func NewStrataPaths(root string) StrataPaths {
	control := filepath.Join(root, "control")
	return StrataPaths{
		Root: root, ControlDir: control, Python: filepath.Join(control, "python", "bin", "python3"),
		ServerScript: filepath.Join(control, "serve", "server.py"), SetupScript: filepath.Join(control, "setup.py"),
		ComponentsDir: filepath.Join(root, "components"),
	}
}

func (v FrameworkVersion) StrataPaths() StrataPaths { return NewStrataPaths(v.InstallRoot) }

// ShapeEngineDir 返回独立引擎包所在的目录，其下每个子目录是一个包。
func (p StrataPaths) ShapeEngineDir(shape string) string {
	return filepath.Join(p.ComponentsDir, "shapes", shape, "engine")
}

func (p StrataPaths) MainEngineDir() string { return filepath.Join(p.ComponentsDir, "engine") }

// StrataModel 是官方安装脚本为一个模型生成的模型配置。生产实例的 ModelPath 就是这个 JSON 文件。
type StrataModel struct {
	ConfigPath string
	Name       string // model_name。
	Arch       string
	Backend    string
	Shape      string // 需要的独立引擎包，空串表示主引擎包。
	Engine     string // 参数写法，取值见 StrataEngine*。
	Args       []string
	Config     map[string]json.RawMessage // 完整配置，已去掉监听地址和密钥。
}

// ContextFlag 沿用准备模型时写入的上下文参数名，让服务脚本能覆盖原值。
func (m StrataModel) ContextFlag() string {
	for _, flag := range []string{"--max-context", "--ctx", "--context"} {
		if slices.Contains(m.Args, flag) {
			return flag
		}
	}
	return "--max-context"
}

// ContextLength 读取准备模型时写入的上下文长度。
func (m StrataModel) ContextLength(fallback int) int {
	if i := slices.Index(m.Args, m.ContextFlag()); i >= 0 && i+1 < len(m.Args) {
		if n, err := strconv.Atoi(m.Args[i+1]); err == nil && n > 0 {
			return n
		}
	}
	return fallback
}

const maxStrataConfigBytes = 4 << 20

// 监听地址和密钥只由生产实例的专用字段决定，不沿用模型配置里的值。
var strataInstanceKeys = []string{"host", "port", "api_key", "api_keys", "api-key", "telemetry_read_key"}

// LoadStrataModel 只读取模型配置，不检查权重和引擎包是否还在。
func LoadStrataModel(path string) (StrataModel, error) {
	m := StrataModel{ConfigPath: path}
	f, err := os.Open(path)
	if err != nil {
		return m, fmt.Errorf("无法读取 Strata 模型配置：%w", err)
	}
	defer f.Close()
	st, err := f.Stat()
	if err != nil {
		return m, fmt.Errorf("无法读取 Strata 模型配置：%w", err)
	}
	if !st.Mode().IsRegular() || !strings.EqualFold(filepath.Ext(path), ".json") {
		return m, errors.New("Strata 需要选择已准备好的模型配置，不能直接使用权重文件")
	}
	data, err := io.ReadAll(io.LimitReader(f, maxStrataConfigBytes+1))
	if err != nil {
		return m, fmt.Errorf("无法读取 Strata 模型配置：%w", err)
	}
	if len(data) > maxStrataConfigBytes {
		return m, errors.New("Strata 模型配置超过 4 MiB")
	}
	var known struct {
		Exe       string   `json:"exe"`
		Args      []string `json:"args"`
		ModelName string   `json:"model_name"`
		Arch      string   `json:"arch"`
		Backend   string   `json:"backend"`
	}
	if err := errors.Join(json.Unmarshal(data, &m.Config), json.Unmarshal(data, &known)); err != nil {
		return m, fmt.Errorf("Strata 模型配置格式不正确：%w", err)
	}
	reference, ok := strings.CutPrefix(known.Exe, "component:")
	name, program, _ := strings.Cut(reference, "/")
	component, found := strataComponents[cmp.Or(name, "strata-engine")]
	if !ok || !found || len(known.Args) == 0 {
		return m, errors.New("不是可识别的 Strata 模型配置，请重新准备模型")
	}
	if program != "" && program != "strata" {
		return m, fmt.Errorf("模型配置使用的引擎程序 %s 已停用，请重新准备模型", program)
	}
	m.Name, m.Arch, m.Backend, m.Args = known.ModelName, known.Arch, known.Backend, known.Args
	m.Shape, m.Engine = component.Shape, component.Engine
	if m.Shape == "" {
		switch m.Arch {
		case "qwen35moe":
			m.Engine = StrataEngineQwen35MoE
		case "hy4-flash":
			m.Engine = StrataEngineHy4GGUF
		}
	}
	for _, key := range strataInstanceKeys {
		delete(m.Config, key)
	}
	return m, nil
}

// SupportsEngine 判断参数对这个模型用的引擎是否有效。没有标明引擎的参数对全部模型有效。
func (d ParamDef) SupportsEngine(engine string) bool {
	return len(d.Engines) == 0 || slices.Contains(d.Engines, engine)
}

// StrataLaunch 只在推理框架是 Strata 时填写。
type StrataLaunch struct {
	Model    StrataModel
	HomeDir  string // 全部 Strata 实例共用，保留驱动的编译缓存。
	StateDir string // 每个实例单独一份，引擎日志写在 StateDir/engine.log。
}

func (s StrataLaunch) LogPath() string { return filepath.Join(s.StateDir, "engine.log") }

// StrataFitRequest 描述一次「放不放得下」的查询，结论来自框架版本自带的官方估算。
type StrataFitRequest struct {
	Version       FrameworkVersion
	Model         StrataModel
	GPUName       string
	FreeVRAMBytes uint64
	FreeRAMBytes  uint64
}

type StrataFitResult struct {
	Known           bool   `json:"known"` // 官方清单里找不到这个模型时为 false。
	Family          string `json:"family"`
	Model           string `json:"model"`
	Verdict         string `json:"verdict"` // fits、slower 或 no。
	VRAMBytes       uint64 `json:"vram_bytes"`
	RAMBytes        uint64 `json:"ram_bytes"`
	DiskReadBytes   uint64 `json:"disk_read_bytes"` // 内存放不下、运行时要从硬盘读的部分。
	KVBytesPerToken uint64 `json:"kv_bytes_per_token"`
	Contexts        []int  `json:"contexts"`
	DefaultContext  int    `json:"default_context"`
}

// StrataDirs 是工具数据目录下 Strata 专用目录的固定布局，Base 为 <数据目录>/strata。
type StrataDirs struct{ Base string }

func (d StrataDirs) Home() string    { return filepath.Join(d.Base, "home") }
func (d StrataDirs) Install() string { return filepath.Join(d.Base, "install") } // STRATA_INSTALL_DIR，模型配置 strata-*.json 写在这里。
func (d StrataDirs) Instance(serviceName string) string {
	return filepath.Join(d.Base, "instances", serviceName)
}

// RunProcessGroup 在独立进程组里运行命令，取消或退出后确认整组进程都已结束。
func RunProcessGroup(ctx context.Context, cmd *exec.Cmd) error { return runProcessGroup(ctx, cmd) }
