package framework

import (
	"regexp"
	"slices"
	"strings"
	"testing"
	"unicode"
)

func TestStrataParams(t *testing.T) {
	catalog, err := LoadParamCatalog(FrameworkStrata)
	if err != nil {
		t.Fatal(err)
	}
	engines := []string{StrataEngineMain, StrataEngineQwen35MoE, StrataEngineGlimmer, StrataEngineHy4, StrataEngineHy4GGUF,
		StrataEngineInkling, StrataEngineLing, StrataEngineNemoChonk, StrataEngineDeepSeek}
	shortFlag := regexp.MustCompile(`^-[A-Za-z]$`)
	seen := map[string]string{}
	common := 0
	for _, d := range catalog.All() {
		if d.Aliases == nil || d.Negated == nil || d.ValueType == "" {
			t.Errorf("%s 缺少别名、反向写法或值类型字段", d.Canonical)
		}
		cli := d.Layer == LayerEngine || d.Layer == LayerServer
		if !cli && d.Layer != LayerConfig && d.Layer != LayerEnv {
			t.Errorf("%s 的参数层无效：%q", d.Canonical, d.Layer)
		}
		if d.Layer == LayerConfig && !d.Protected && d.ValueType == "bool" {
			t.Errorf("可编辑的配置开关 %s 必须提供 true 和 false 两个选项", d.Canonical)
		}
		for _, e := range d.Engines {
			if !slices.Contains(engines, e) {
				t.Errorf("%s 的引擎名无效：%q", d.Canonical, e)
			}
		}
		if strings.IndexFunc(d.Description, func(r rune) bool { return unicode.Is(unicode.Han, r) }) < 0 {
			t.Errorf("%s 缺少中文说明", d.Canonical)
		}
		if d.Common {
			common++
			if d.Protected {
				t.Errorf("受保护的 %s 不能列为常用参数", d.Canonical)
			}
		}
		for _, name := range slices.Concat([]string{d.Canonical}, d.Aliases, d.Negated) {
			if prior, ok := seen[name]; ok {
				t.Errorf("%s 和 %s 重复使用了 %q", prior, d.Canonical, name)
			}
			seen[name] = d.Canonical
			shortServerFlag := d.Layer == LayerServer && shortFlag.MatchString(name)
			if name == "" || cli && !strings.HasPrefix(name, "--") && !shortServerFlag || !cli && strings.HasPrefix(name, "-") {
				t.Errorf("%s 层的写法无效：%q", d.Layer, name)
			}
			// 单卡编号可以填写，只检查无论取值如何都被拒绝的写法。
			if unsupportedStrataOption(name, "0") && (!d.Protected || !strings.HasSuffix(d.Description, "本工具暂不支持")) {
				t.Errorf("%s 必须受保护，并在说明末尾注明本工具暂不支持", name)
			}
		}
	}
	if common < 10 || common > 20 {
		t.Errorf("常用参数有 %d 条，应为 10 到 20 条", common)
	}
	fixed := strings.Fields(`--api-key --no-api-key api_key api_keys telemetry_read_key STRATA_API_KEY STRATA_TELEMETRY_KEY
		--host --port --engine --config host port exe cwd log --native --model --pack --ple-gguf --tokenizer`)
	for _, name := range []string{"api-key", "args", "user_args", "env"} {
		if _, ok := seen[name]; ok {
			fixed = append(fixed, name)
		}
	}
	for _, e := range strataEnvironment(StrataPaths{}, "") {
		fixed = append(fixed, e.Key)
	}
	for _, name := range fixed {
		if !catalog.IsProtected(name) {
			t.Errorf("%s 必须收录并受保护", name)
		}
	}
}
