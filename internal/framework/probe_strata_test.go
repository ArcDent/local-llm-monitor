package framework

import (
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
)

func TestStrataHelpColumns(t *testing.T) {
	help := `  --top-k N --top-p F --temperature F
  --batch N / --slots N  --serve (opt-in): up to N requests
                       --example is not an option`
	if flags := strataEngineFlags(help, StrataEngineMain); !slices.Equal(flags, []string{"--top-k", "--top-p", "--temperature", "--batch", "--slots"}) {
		t.Fatal(flags)
	}
}

func TestStrataQwen36IncompleteProbe(t *testing.T) {
	d, _ := strataTestDownloader(t, "")
	j := installTestStrata(t, d)
	if j.State != "completed" {
		t.Fatal(j)
	}
	root := canonicalTemp(t)
	if err := os.CopyFS(root, os.DirFS(j.TargetDir)); err != nil {
		t.Fatal(err)
	}
	broken := strings.Replace(strataTestMain, "missing qwen35moe.block_count", "bad value", 1)
	if err := os.WriteFile(filepath.Join(root, "components/engine/main/strata"), []byte(broken), 0700); err != nil {
		t.Fatal(err)
	}
	v, err := d.Registry.RegisterVersion(t.Context(), RegisterRequest{Framework: FrameworkStrata, InstallRoot: root})
	if err != nil || v.ProbeStatus != "ready" || v.Version != "0.1.93" {
		t.Fatal(v, err)
	}
	if !slices.Equal(v.Capabilities["--shared"].Engines, []string{"q36", "glimmer"}) || !slices.Equal(v.Capabilities["--max-context"].Engines, []string{"strata"}) || len(v.Capabilities["--expert-cache"].Engines) != 0 {
		t.Fatal("核对提前退出时应保留目录里的引擎", v.Capabilities)
	}
}
