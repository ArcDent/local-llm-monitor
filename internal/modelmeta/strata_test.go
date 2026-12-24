package modelmeta

import (
	"fmt"
	"path/filepath"
	"slices"
	"testing"
)

func TestStrataMetadata(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "strata-test.json")
	a, b := filepath.Join(dir, "m-00001-of-00002.gguf"), filepath.Join(dir, "m-00002-of-00002.gguf")
	vision := filepath.Join(dir, "vision.strata")
	writeFile(t, a, []byte("first"))
	writeFile(t, b, []byte("second"))
	writeFile(t, vision, []byte("vision"))
	writeFile(t, path, fmt.Appendf(nil, `{"exe":"component:strata-engine","args":["--native",%q,"--ple-gguf",%q],"model_name":"test","arch":"qwen35moe","vision":{"mmproj":%q}}`, a, b, vision))
	m := mustParse(t, path)
	if m.Format != FormatStrata || m.ModelPath != path || m.Name != "test" || m.Architecture != "qwen35moe" || m.TensorCount != 0 || m.TotalWeightBytes != 17 || !slices.Equal(m.ShardFiles, []string{a, b, vision}) {
		t.Fatal(m)
	}
	scan, err := ScanDirs(t.Context(), []string{dir})
	if err != nil || len(scan.Models) != 1 || scan.Models[0].Path != a {
		t.Fatal(scan, err)
	}
	writeFile(t, path, []byte(`{"exe":"other","args":["--native"]}`))
	parseError(t, path, "不是可识别的 Strata 模型配置")
}
