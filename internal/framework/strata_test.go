package framework

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func writeStrataConfig(t *testing.T, name, body string) string {
	t.Helper()
	path := filepath.Join(t.TempDir(), name)
	if err := os.WriteFile(path, []byte(body), 0600); err != nil {
		t.Fatal(err)
	}
	return path
}

func TestLoadStrataModel(t *testing.T) {
	for _, tc := range []struct{ exe, arch, shape, engine string }{
		{"component:strata-engine", "", "", StrataEngineMain},
		{"component:strata-engine", "qwen35moe", "", StrataEngineQwen35MoE},
		{"component:strata-engine", "hy4-flash", "", StrataEngineHy4GGUF},
		{"component:strata-hy4", "hy4flash", "hy4", StrataEngineHy4},
		{"component:strata-q4-lite", "qwen4exp_q4_lite", "q4_lite", StrataEngineMain},
		{"component:strata-q4-lite/strata", "qwen4exp_q4_lite", "q4_lite", StrataEngineMain},
		{"component:strata-glimmer", "muse-glimmer", "glimmer", StrataEngineGlimmer},
	} {
		body, _ := json.Marshal(map[string]any{"exe": tc.exe, "arch": tc.arch, "model_name": "m", "args": []string{"--native", "/m.gguf"},
			"host": "0.0.0.0", "port": 8080, "api_key": "secret", "tokenizer": "/tok"})
		m, err := LoadStrataModel(writeStrataConfig(t, "strata-m.json", string(body)))
		if err != nil {
			t.Fatalf("%s: %v", tc.exe, err)
		}
		if m.Shape != tc.shape || m.Engine != tc.engine || m.Name != "m" || len(m.Args) != 2 {
			t.Errorf("%s/%s: shape=%q engine=%q name=%q args=%v", tc.exe, tc.arch, m.Shape, m.Engine, m.Name, m.Args)
		}
		for _, key := range strataInstanceKeys {
			if _, ok := m.Config[key]; ok {
				t.Errorf("%s 不应保留 %s", tc.exe, key)
			}
		}
		if string(m.Config["tokenizer"]) != `"/tok"` {
			t.Errorf("其他键应原样保留：%s", m.Config["tokenizer"])
		}
	}
}

func TestStrataContextFlag(t *testing.T) {
	for _, tc := range []struct{ args, want string }{
		{"--max-context 8192", "--max-context"},
		{"--ctx 8192", "--ctx"},
		{"--context 8192", "--context"},
		{"--native /model.gguf", "--max-context"},
		{"--context 4096 --ctx 8192", "--ctx"},
		{"--ctx 4096 --max-context 8192", "--max-context"},
	} {
		m := StrataModel{Args: strings.Fields(tc.args)}
		if got := m.ContextFlag(); got != tc.want {
			t.Errorf("%s 的上下文参数为 %s，预期 %s", tc.args, got, tc.want)
		}
	}
}

func TestStrataContextLength(t *testing.T) {
	for _, tc := range []struct {
		args string
		want int
	}{
		{"--native /model.gguf --ctx 32768", 32768},
		{"--native /model.gguf", 8192},
		{"--context", 8192},
		{"--max-context auto", 8192},
		{"--ctx 0", 8192},
	} {
		m := StrataModel{Args: strings.Fields(tc.args)}
		if got := m.ContextLength(8192); got != tc.want {
			t.Errorf("%s 的上下文长度为 %d，预期 %d", tc.args, got, tc.want)
		}
	}
}

func TestLoadStrataModelRejects(t *testing.T) {
	for _, tc := range []struct{ name, file, body, want string }{
		{"权重文件", "model.gguf", "GGUF", "不能直接使用权重文件"},
		{"未知组件", "a.json", `{"exe":"component:strata-new","args":["--x"]}`, "请重新准备模型"},
		{"停用的程序", "a.json", `{"exe":"component:strata-q4-lite/strata-q4-lite","args":["--x"]}`, "已停用"},
		{"缺参数", "a.json", `{"exe":"component:strata-engine"}`, "请重新准备模型"},
		{"格式错误", "a.json", `[]`, "格式不正确"},
	} {
		if _, err := LoadStrataModel(writeStrataConfig(t, tc.file, tc.body)); err == nil || !strings.Contains(err.Error(), tc.want) {
			t.Errorf("%s: %v", tc.name, err)
		}
	}
}

func TestStrataParamEngines(t *testing.T) {
	if !(ParamDef{}).SupportsEngine(StrataEngineHy4) {
		t.Error("没有标明引擎的参数应对全部引擎有效")
	}
	d := ParamDef{Engines: []string{StrataEngineMain}}
	if !d.SupportsEngine(StrataEngineMain) || d.SupportsEngine(StrataEngineQwen35MoE) {
		t.Error("标明引擎的参数只对这些引擎有效")
	}
	if got := strings.Join(StrataShapes(), ","); got != "dsv41,glimmer,hy4,inkling2,ling32,nemochonk,q4_lite" {
		t.Errorf("StrataShapes() = %s", got)
	}
}
