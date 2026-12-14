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
			binary := writeBinary(t, filepath.Join(t.TempDir(), "llama-server"), "if [ \"$1\" = '"+phase+"' ]; then sleep 30; fi\n"+scriptOutput("12977", fixtureHelp(t)))
			started := time.Now()
			_, err := framework.ProbeBinary(context.Background(), binary, nil, 100*time.Millisecond)
			if !errors.Is(err, context.DeadlineExceeded) || !strings.Contains(err.Error(), "超时") {
				t.Fatalf("timeout error = %v", err)
			}
			if time.Since(started) > 2*time.Second {
				t.Fatal("probe waited for sleeping descendant")
			}
		})
	}
}

func TestProbeKeepsPaddedAliasesAndDoesNotInventSupportedSpellings(t *testing.T) {
	help := "-ngl,  --gpu-layers, --n-gpu-layers N     layers\n--no-jinja                              disable templates\n-future,    --future-option N             unknown\n"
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
	for _, flag := range []string{"-ngl", "--gpu-layers", "--n-gpu-layers", "--no-jinja"} {
		if _, ok := result.Capabilities[flag]; !ok {
			t.Errorf("missing spelling %s", flag)
		}
	}
	if _, ok := result.Capabilities["--jinja"]; ok {
		t.Fatal("unadvertised positive spelling became supported")
	}
}
