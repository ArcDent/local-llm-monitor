package framework_test

import (
	"encoding/hex"
	"reflect"
	"slices"
	"testing"

	"local-llm-monitor/internal/framework"
)

func TestCatalogClassifiesLlamaParameters(t *testing.T) {
	catalog, err := framework.LoadParamCatalog("llama.cpp")
	if err != nil {
		t.Fatal(err)
	}
	for _, flag := range []string{"--fit", "--fit-target", "--n-cpu-moe", "--moe-cache-mib"} {
		def, ok := catalog.Lookup(flag)
		if !ok || def.Canonical != flag || def.Description == "" {
			t.Fatalf("missing definition for %s: %+v", flag, def)
		}
	}
	for _, flag := range []string{"--host", "--port", "--api-key", "--api-key-file", "--model", "-m", "--mmproj"} {
		if !catalog.IsProtected(flag) || catalog.IsRemoteEditable(flag) {
			t.Errorf("protected parameter %s classified incorrectly", flag)
		}
	}
	for _, flag := range []string{"-ot", "--override-tensor", "--lora", "--lora-scaled", "--override-kv", "--control-vector-scaled"} {
		if !catalog.IsRepeatable(flag) {
			t.Errorf("%s must be repeatable", flag)
		}
	}
	if catalog.IsRepeatable("--ctx-size") || catalog.IsRepeatable("--unknown") || catalog.IsProtected("--unknown") {
		t.Fatal("unexpected default classification")
	}
	for flag, want := range map[string]string{"--log-file": "file_path", "--models-dir": "dir_path", "--media-path": "dir_path", "--model-url": "download_url", "--mmproj-url": "download_url", "--temp": "float", "--ctx-size": "int", "--fit": "enum", "--metrics": "bool", "--tensor-split": "string", "--alias": "string"} {
		def, ok := catalog.Lookup(flag)
		if !ok || def.ValueType != want {
			t.Errorf("%s: %+v, want type %s", flag, def, want)
		}
	}
	def, ok := catalog.Lookup("--no-jinja")
	if !ok || def.Canonical != "--jinja" {
		t.Fatalf("negated lookup: %+v, %v", def, ok)
	}
	def, ok = catalog.Lookup("-c")
	if !ok || def.Canonical != "--ctx-size" {
		t.Fatalf("alias lookup: %+v, %v", def, ok)
	}
	if len(catalog.All()) == 0 {
		t.Fatal("empty catalog")
	}
	if _, err := framework.LoadParamCatalog("unsupported"); err == nil {
		t.Fatal("unsupported framework accepted")
	}
}

func TestCatalogSpellingsAndDescriptions(t *testing.T) {
	for _, a := range framework.Adapters() {
		t.Run(a.ID, func(t *testing.T) { checkCatalogSpellingsAndDescriptions(t, a.ID) })
	}
}

func checkCatalogSpellingsAndDescriptions(t *testing.T, id string) {
	catalog, err := framework.LoadParamCatalog(id)
	if err != nil {
		t.Fatal(err)
	}
	seen := map[string]bool{}
	for _, def := range catalog.All() {
		flags := append([]string{def.Canonical}, def.Aliases...)
		for _, flag := range append(flags, def.Negated...) {
			if seen[flag] {
				t.Errorf("duplicate spelling %s", flag)
			}
			seen[flag] = true
		}
		if def.Description == "" {
			t.Errorf("missing description for %s", def.Canonical)
		}
		switch def.ValueType {
		case "bool", "int", "float", "enum", "string", "file_path", "dir_path", "path_list", "download_url", "list":
		default:
			t.Errorf("unsupported type %s for %s", def.ValueType, def.Canonical)
		}
		if def.ValueType == "enum" && len(def.EnumValues) == 0 {
			t.Errorf("missing enum values for %s", def.Canonical)
		}
	}
}

func TestRecommendationParameters(t *testing.T) {
	for id, flags := range map[string][]struct {
		flag, kind string
		common     bool
		min        *float64
	}{
		"vllm": {
			{"--max-num-seqs", "int", true, new(1.0)},
			{"--cpu-offload-gb", "float", false, new(0.0)},
			{"--enforce-eager", "bool", false, nil},
			{"--enable-prefix-caching", "bool", false, nil},
		},
		"sglang": {
			{"--max-total-tokens", "int", true, new(1.0)},
			{"--max-running-requests", "int", true, new(1.0)},
			{"--disable-cuda-graph", "bool", false, nil},
			{"--enable-paged-experts", "bool", false, nil},
			{"--paged-experts-host-memory-gb", "float", false, new(0.0)},
			{"--paged-experts-num-resident", "string", false, nil},
			{"--paged-experts-enable-disk", "bool", false, nil},
			{"--attention-backend", "string", false, nil},
		},
		"ktransformers": {
			{"--max-total-tokens", "int", true, new(1.0)},
			{"--max-running-requests", "int", true, new(1.0)},
			{"--disable-cuda-graph", "bool", false, nil},
			{"--kt-gpu-prefill-token-threshold", "int", false, new(0.0)},
		},
	} {
		catalog, err := framework.LoadParamCatalog(id)
		if err != nil {
			t.Fatal(err)
		}
		for _, want := range flags {
			d, ok := catalog.Lookup(want.flag)
			if !ok || d.Canonical != want.flag || d.ValueType != want.kind || d.Common != want.common || d.Protected || !reflect.DeepEqual(d.Min, want.min) {
				t.Errorf("%s %s: %+v", id, want.flag, d)
			}
		}
		if id == "vllm" {
			const negated = "--no-enable-prefix-caching"
			if d, ok := catalog.Lookup(negated); !ok || d.Canonical != "--enable-prefix-caching" || !slices.Contains(d.Negated, negated) {
				t.Errorf("%s: %+v", negated, d)
			}
		}
	}
}

func TestCatalogMemoryFractions(t *testing.T) {
	for _, tc := range []struct{ id, flag, description string }{
		{"vllm", "--gpu-memory-utilization", "每张显卡物理总显存中可供推理使用的比例（含模型权重、KV 缓存与运行开销）"},
		{"sglang", "--mem-fraction-static", "按加载前可用显存计算的静态显存池比例（用于模型权重与 KV 缓存）"},
		{"ktransformers", "--mem-fraction-static", "按加载前可用显存计算的静态显存池比例（用于模型权重与 KV 缓存）"},
	} {
		catalog, err := framework.LoadParamCatalog(tc.id)
		if err != nil {
			t.Fatal(err)
		}
		d, ok := catalog.Lookup(tc.flag)
		if !ok || d.Description != tc.description || d.Min == nil || *d.Min != 0.05 || d.Max == nil || *d.Max != 1 {
			t.Errorf("%s %s: %+v", tc.id, tc.flag, d)
		}
	}
}

func TestCatalogKeepsB12977ListAndAutomaticValues(t *testing.T) {
	catalog, err := framework.LoadParamCatalog("llama.cpp")
	if err != nil {
		t.Fatal(err)
	}
	for flag, want := range map[string]string{"--fit-target": "string", "--n-gpu-layers": "string", "--media-path": "dir_path", "--lora": "path_list"} {
		def, ok := catalog.Lookup(flag)
		if !ok || def.ValueType != want {
			t.Errorf("%s must accept %s values: %+v", flag, want, def)
		}
	}
	parallel, _ := catalog.Lookup("--parallel")
	if parallel.Min != nil && *parallel.Min > -1 {
		t.Fatal("automatic parallel value -1 rejected")
	}
	for _, flag := range []string{"-cmoe", "-fit", "-fitt"} {
		if _, ok := catalog.Lookup(flag); !ok {
			t.Errorf("missing short spelling %s", flag)
		}
	}
	if !catalog.IsProtected("-mm") {
		t.Fatal("short projector spelling is not protected")
	}
}

func TestCatalogCommonParametersAndDigest(t *testing.T) {
	catalog, err := framework.LoadParamCatalog("llama.cpp")
	if err != nil {
		t.Fatal(err)
	}
	want := map[string]bool{}
	for _, flag := range []string{
		"--ctx-size", "--n-gpu-layers", "--parallel", "--batch-size", "--ubatch-size",
		"--flash-attn", "--cache-type-k", "--cache-type-v", "--threads", "--threads-batch",
		"--n-cpu-moe", "--cpu-moe", "--moe-cache-mib", "--fit", "--fit-target", "--temp",
		"--top-p", "--top-k", "--min-p", "--repeat-penalty", "--reasoning-format", "--jinja",
	} {
		want[flag] = true
	}
	for _, def := range catalog.All() {
		if def.Common != want[def.Canonical] {
			t.Errorf("%s 的常用标记不符", def.Canonical)
		}
		delete(want, def.Canonical)
	}
	if len(want) != 0 || len(catalog.All()) < 250 {
		t.Fatalf("目录未覆盖常用和进阶参数: %v, %d", want, len(catalog.All()))
	}
	digest := framework.CatalogDigest()
	if decoded, err := hex.DecodeString(digest); err != nil || len(decoded) != 32 || digest != framework.CatalogDigest() {
		t.Fatalf("目录指纹不是稳定的 SHA-256: %q, %v", digest, err)
	}
}

func TestFourFrameworkCatalogs(t *testing.T) {
	digests := map[string]bool{}
	for id, flags := range map[string][]string{
		"llama.cpp":     {"--frequency-penalty", "--chat-template-file", "--reasoning", "--presence-penalty", "--predict", "--offline", "--service-sock", "--chat-input-special", "--no-chat-input-special"},
		"sglang":        {"--model-path", "--tp", "--mem-fraction-static", "--context-length"},
		"ktransformers": {"--kt-method", "--kt-weight-path", "--kt-cpuinfer", "--kt-threadpool-count"},
		"vllm":          {"--tensor-parallel-size", "--max-model-len", "--kv-cache-dtype"},
	} {
		c, err := framework.LoadParamCatalog(id)
		if err != nil {
			t.Fatal(err)
		}
		for _, flag := range flags {
			if d, ok := c.Lookup(flag); !ok || d.Description == "" {
				t.Errorf("%s: %s", id, flag)
			}
		}
		for _, flag := range []string{"--model", "--host", "--port", "--api-key"} {
			if !c.IsProtected(flag) {
				t.Errorf("%s: %s 未保护", id, flag)
			}
		}
		digests[framework.CatalogDigestFor(id)] = true
	}
	if len(digests) != 4 || !digests[framework.CatalogDigest()] {
		t.Fatal(digests)
	}
	c, _ := framework.LoadParamCatalog("llama.cpp")
	d, _ := c.Lookup("--control-vector-layer-range")
	if d.Arity != 2 || !d.Ordered || d.ValueType != "int" {
		t.Fatal(d)
	}
	bin := writeBinary(t, t.TempDir()+"/llama-server", scriptOutput("13302", "-n, --predict N    limit\n--chat-input-special, --no-chat-input-special   parse"))
	p, err := framework.ProbeBinary(t.Context(), bin, nil, 0)
	if err != nil || p.KnownCount != 2 || len(p.Capabilities) != 4 {
		t.Fatal(p, err)
	}
}
