package framework_test

import (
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
	for flag, want := range map[string]string{"--log-file": "file_path", "--models-dir": "dir_path", "--media-path": "dir_path", "--model-url": "download_url", "--mmproj-url": "download_url", "--temp": "float", "--ctx-size": "int", "--fit": "enum", "--metrics": "bool", "--tensor-split": "list", "--alias": "string"} {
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

func TestCatalogRemoteEditingIsAnExplicitWhitelist(t *testing.T) {
	catalog, err := framework.LoadParamCatalog("llama.cpp")
	if err != nil {
		t.Fatal(err)
	}
	for _, flag := range []string{"--ctx-size", "-c", "--n-gpu-layers", "--parallel", "--threads", "--threads-batch", "--batch-size", "--ubatch-size", "--flash-attn", "--cache-type-k", "--cache-type-v", "--n-cpu-moe", "--cpu-moe", "--moe-cache-mib", "--fit", "--fit-target", "--temp", "--top-p", "--top-k", "--min-p", "--repeat-penalty", "--sleep-idle-seconds", "--image-min-tokens", "--image-max-tokens", "--reasoning-format", "--jinja", "--no-jinja", "--metrics", "--slots"} {
		if !catalog.IsRemoteEditable(flag) {
			t.Errorf("%s must be remotely editable", flag)
		}
	}
	for _, flag := range []string{"--log-file", "--lora", "--lora-scaled", "--control-vector-scaled", "--media-path", "--webui-config-file", "--tools", "--mcp-servers-json", "--model-url", "--hf-repo", "-hf", "--mmproj-url", "--models-preset", "--models-dir", "--unknown"} {
		if catalog.IsRemoteEditable(flag) {
			t.Errorf("%s must not be remotely editable", flag)
		}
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
		if def.RemoteEditable && (def.Protected || def.ValueType == "file_path" || def.ValueType == "dir_path" || def.ValueType == "path_list" || def.ValueType == "download_url") {
			t.Errorf("remote whitelist contains restricted %s", def.Canonical)
		}
	}
}

func TestCatalogKeepsB12977ListAndAutomaticValues(t *testing.T) {
	catalog, err := framework.LoadParamCatalog("llama.cpp")
	if err != nil {
		t.Fatal(err)
	}
	for flag, want := range map[string]string{"--fit-target": "list", "--n-gpu-layers": "string", "--media-path": "dir_path", "--lora": "path_list"} {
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
		if !catalog.IsRemoteEditable(flag) {
			t.Errorf("missing safe short spelling %s", flag)
		}
	}
	if !catalog.IsProtected("-mm") {
		t.Fatal("short projector spelling is not protected")
	}
}
