package framework_test

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"

	"local-llm-monitor/internal/framework"
	"local-llm-monitor/internal/testutil"
)

func writeBinary(t *testing.T, path, body string) string {
	t.Helper()
	if err := os.WriteFile(path, []byte("#!/bin/sh\n"+body+"\n"), 0700); err != nil {
		t.Fatal(err)
	}
	return path
}

func fixtureHelp(t *testing.T) string {
	t.Helper()
	data, err := testutil.LoadFixture("llama-b12977-help.txt")
	if err != nil {
		t.Fatal(err)
	}
	return string(data)
}

func scriptOutput(version, help string) string {
	return "case \"$1\" in\n--version) echo 'version: " + version + " (test-build)' >&2 ;;\n--help) cat <<'HELP'\n" + help + "\nHELP\n;;\n*) exit 2 ;;\nesac"
}

func TestProbeExtractsVersionAndSupportedSpellings(t *testing.T) {
	t.Setenv("LD_LIBRARY_PATH", "/existing/lib")
	body := "[ \"$LD_LIBRARY_PATH\" = '/cuda/lib:/llama/lib:/existing/lib' ] || exit 3\n" + scriptOutput("12977", fixtureHelp(t)+"\n--new-flag, -new VALUE     new option\n-t N                     threads\n--no-jinja               disable templates\nprose mentions --not-a-flag\n")
	binary := writeBinary(t, filepath.Join(t.TempDir(), "llama-server"), body)
	result, err := framework.ProbeBinary(context.Background(), binary, []string{"/cuda/lib", "/llama/lib"}, 0)
	if err != nil {
		t.Fatal(err)
	}
	if result.Version != "b12977" {
		t.Fatalf("version = %q", result.Version)
	}
	got := map[string]framework.ParamDef{}
	for _, def := range result.Capabilities {
		got[def.Canonical] = def
	}
	for _, flag := range []string{"--fit", "--fit-target", "--n-cpu-moe", "--moe-cache-mib", "--override-tensor", "--threads", "--jinja"} {
		if _, ok := got[flag]; !ok {
			t.Errorf("missing capability %s", flag)
		}
	}
	if !reflect.DeepEqual(got["--override-tensor"].Aliases, []string{"-ot"}) || !reflect.DeepEqual(got["--jinja"].Negated, []string{"--no-jinja"}) {
		t.Fatalf("lost spellings: %+v", got)
	}
	if _, ok := got["--top-p"]; ok {
		t.Fatal("catalog-only parameter became a capability")
	}
	var unknown []string
	for _, flag := range result.UnknownFlags {
		unknown = append(unknown, flag.Flag)
		if flag.RemoteEditable || flag.Description == "" {
			t.Errorf("unknown flag not marked safely: %+v", flag)
		}
	}
	if !reflect.DeepEqual(unknown, []string{"--new-flag", "-new"}) {
		t.Fatalf("unknown flags = %v", unknown)
	}
}

func TestProbeReportsLibraryErrorsAndTimeouts(t *testing.T) {
	for _, phase := range []string{"--version", "--help"} {
		t.Run(phase+" library failure", func(t *testing.T) {
			binary := writeBinary(t, filepath.Join(t.TempDir(), "llama-server"), "if [ \"$1\" = '"+phase+"' ]; then echo 'libcuda.so: cannot open shared object file' >&2; exit 127; fi\n"+scriptOutput("12977", fixtureHelp(t)))
			_, err := framework.ProbeBinary(context.Background(), binary, nil, time.Second)
			if err == nil || !strings.Contains(err.Error(), "libcuda.so") || !strings.Contains(err.Error(), "运行库路径") {
				t.Fatalf("missing actionable error: %v", err)
			}
		})
		t.Run(phase+" timeout", func(t *testing.T) {
			binary := writeBinary(t, filepath.Join(t.TempDir(), "llama-server"), `if [ "$1" = "`+phase+`" ]; then
  sleep 30 &
  : > "$0.started"
  wait
fi
`+scriptOutput("12977", fixtureHelp(t)))
			ctx := newManualDeadline()
			done := make(chan error, 1)
			go func() {
				_, err := framework.ProbeBinary(ctx, binary, nil, 10*time.Second)
				done <- err
			}()
			waitForProbe(t, binary+".started")
			started := time.Now()
			ctx.expire()
			err := <-done
			if !errors.Is(err, context.DeadlineExceeded) || !strings.Contains(err.Error(), "超时") {
				t.Fatalf("timeout error = %v", err)
			}
			if time.Since(started) > 2*time.Second {
				t.Fatal("probe waited for sleeping descendant")
			}
		})
	}
}

func TestProbeBinaryHonorsTimeout(t *testing.T) {
	for _, phase := range []string{"--version", "--help"} {
		t.Run(phase, func(t *testing.T) {
			t.Parallel()
			body := `if [ "$1" = "` + phase + `" ]; then exec sleep 30; fi` + "\n" + scriptOutput("12977", fixtureHelp(t))
			binary := writeBinary(t, filepath.Join(t.TempDir(), "llama-server"), body)
			start := time.Now()
			_, err := framework.ProbeBinary(context.Background(), binary, nil, time.Second)
			if elapsed := time.Since(start); !errors.Is(err, context.DeadlineExceeded) || elapsed >= 10*time.Second {
				t.Fatalf("探测应在 10 秒内返回超时错误，实际耗时 %v，错误 %v", elapsed, err)
			}
		})
	}
}

func TestProbeReportsTimeoutBeforeStart(t *testing.T) {
	binary := writeBinary(t, filepath.Join(t.TempDir(), "llama-server"), scriptOutput("12977", fixtureHelp(t)))
	_, err := framework.ProbeBinary(context.Background(), binary, nil, time.Nanosecond)
	if !errors.Is(err, context.DeadlineExceeded) || !strings.Contains(err.Error(), "超时") {
		t.Fatalf("程序启动前就到时，也应说明超时: %v", err)
	}
}

func TestProbeKeepsPaddedAliasesAndDoesNotInventSupportedSpellings(t *testing.T) {
	help := "-ngl,  --gpu-layers, --n-gpu-layers N     layers\n--no-jinja                              disable templates\n--fim-qwen-1.5b-default                 preset\n-future,    --future-option N             unknown\n"
	binary := writeBinary(t, filepath.Join(t.TempDir(), "llama-server"), scriptOutput("12977", help))
	result, err := framework.ProbeBinary(context.Background(), binary, nil, 0)
	if err != nil {
		t.Fatal(err)
	}
	var unknown []string
	for _, flag := range result.UnknownFlags {
		unknown = append(unknown, flag.Flag)
	}
	if !reflect.DeepEqual(unknown, []string{"--future-option", "-future"}) {
		t.Fatalf("padded aliases lost: %v", unknown)
	}
	for _, flag := range []string{"-ngl", "--gpu-layers", "--n-gpu-layers", "--no-jinja", "--fim-qwen-1.5b-default"} {
		if _, ok := result.Capabilities[flag]; !ok {
			t.Errorf("missing spelling %s", flag)
		}
	}
	if _, ok := result.Capabilities["--jinja"]; ok {
		t.Fatal("unadvertised positive spelling became supported")
	}
}

func TestProbeExtractsIndentedMultilineUnknownDescriptions(t *testing.T) {
	help := `----- common params -----
  -future,  --future-option [ARG]      first   line:
                                      second line mentioning --not-advertised
                                      - auto: select automatically
  --future-wrapped VERY_LONG_ARGUMENT_NAME
                                      wrapped description
                                      more detail

                                      detached text must not leak
                                      --detached-reference is not advertised
  --empty
  common params:
                                      section text must not leak
  --future-last N                      final option
  ----- server params -----
                                      another section must not leak
`
	binary := writeBinary(t, filepath.Join(t.TempDir(), "llama-server"), scriptOutput("12977", help))
	result, err := framework.ProbeBinary(t.Context(), binary, nil, 0)
	if err != nil {
		t.Fatal(err)
	}
	want := map[string]string{
		"-future":          "first line: second line mentioning --not-advertised - auto: select automatically",
		"--future-option":  "first line: second line mentioning --not-advertised - auto: select automatically",
		"--future-wrapped": "wrapped description more detail",
		"--empty":          "来自程序帮助的未收录参数",
		"--future-last":    "final option",
	}
	got := map[string]string{}
	for _, flag := range result.UnknownFlags {
		got[flag.Flag] = flag.Description
	}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("多行帮助提取错误: %+v", got)
	}
}

func TestProbeLimitsUnknownDescriptionByRunes(t *testing.T) {
	binary := writeBinary(t, filepath.Join(t.TempDir(), "llama-server"), scriptOutput("12977", "--future N    "+strings.Repeat("说明", 200)))
	result, err := framework.ProbeBinary(t.Context(), binary, nil, 0)
	if err != nil {
		t.Fatal(err)
	}
	if len(result.UnknownFlags) != 1 || len([]rune(result.UnknownFlags[0].Description)) > 280 || !strings.HasPrefix(result.UnknownFlags[0].Description, "说明") {
		t.Fatalf("未知参数说明未按字符截断: %+v", result.UnknownFlags)
	}
}

func TestProbeSkipsRemovedHelpBlocks(t *testing.T) {
	help := `--draft, --draft-max N     REMOVED: use --spec-draft-n-max
--draft-min N              this flag has been removed
--spec-ngram-size-n N
                           deprecated and removed
--old-unknown              (Removed) use a different option
--old-alias                [REMOVED] use --other instead
--obsolete                 this argument was
                           removed in b12977
--old-option               option removed
--cleanup N                the cache is removed on exit
--expire N                 number of entries
                           removed from the cache
--purge N
                           removed from the cache when idle
--future N                 entries will be removed on exit
--log-colors               enable log colors`
	path := writeBinary(t, filepath.Join(t.TempDir(), "llama-server"), scriptOutput("12977", help))
	got, err := framework.ProbeBinary(t.Context(), path, nil, 0)
	var kept []string
	for _, f := range got.UnknownFlags {
		kept = append(kept, f.Flag)
	}
	if err != nil || len(got.Capabilities) != 1 || got.Capabilities["--log-colors"].ValueType != "bool" || !reflect.DeepEqual(kept, []string{"--cleanup", "--expire", "--future", "--purge"}) {
		t.Fatal(got, err)
	}
	writeBinary(t, path, scriptOutput("12977", "--log-colors [on|off|auto]    log colors"))
	got, err = framework.ProbeBinary(t.Context(), path, nil, 0)
	if err != nil || got.Capabilities["--log-colors"].ValueType != "enum" {
		t.Fatal(got, err)
	}
}

func TestProbeMergesEnumChoices(t *testing.T) {
	help := `--reasoning-format {FORMAT}  format
--split-mode {block,shard}  split
--fit {off,other,on}  fit`
	bin := writeBinary(t, filepath.Join(t.TempDir(), "llama-server"), scriptOutput("12977", help))
	result, err := framework.ProbeBinary(t.Context(), bin, nil, 0)
	if err != nil {
		t.Fatal(err)
	}
	for flag, want := range map[string][]string{
		"--reasoning-format": {"auto", "none", "deepseek", "deepseek-legacy"},
		"--split-mode":       {"block", "shard"},
		"--fit":              {"on", "off"},
	} {
		if got := result.Capabilities[flag].EnumValues; !reflect.DeepEqual(got, want) {
			t.Errorf("%s 的取值为 %v，期望 %v", flag, got, want)
		}
	}
}

func TestProbeAliasPlaceholderAndChoices(t *testing.T) {
	for _, tc := range []struct {
		hint, valueType string
		values          []string
	}{
		{"{NAME}", "string", nil},
		{"{a,b}", "enum", []string{"a", "b"}},
	} {
		bin := writeBinary(t, filepath.Join(t.TempDir(), "llama-server"), scriptOutput("12977", "--alias "+tc.hint+"  model name"))
		result, err := framework.ProbeBinary(t.Context(), bin, nil, 0)
		if err != nil {
			t.Fatal(err)
		}
		def := result.Capabilities["--alias"]
		if def.ValueType != tc.valueType || !reflect.DeepEqual(def.EnumValues, tc.values) {
			t.Errorf("--alias %s 被解析为 %s %v", tc.hint, def.ValueType, def.EnumValues)
		}
	}
}

func TestProbeBuildNumber(t *testing.T) {
	for _, tc := range []struct{ output, want string }{
		{"CUDA version: 12.8\nversion: 1.1.1 (build 12977, commit abcdef0)", "b12977"},
		{"version: 12977\nllama.cpp b12977", "b12977"},
		{"version: 1.1.1", ""},
		{"version: 1.1.1 (build 12977, commit abcdef0)\nllama.cpp b13302", ""},
		{"version: 12977\nversion: 13302", ""},
	} {
		bin := writeBinary(t, filepath.Join(t.TempDir(), "llama-server"), "echo '"+tc.output+"'")
		got, err := framework.ProbeBinary(t.Context(), bin, nil, 0)
		if got.Version != tc.want || (err != nil) != (tc.want == "") {
			t.Errorf("%q: version=%q err=%v", tc.output, got.Version, err)
		}
	}
}
