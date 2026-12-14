package unitgen

import (
	"slices"
	"strings"
	"testing"
)

func TestExecAndEnvironmentQuoting(t *testing.T) {
	for _, tc := range []struct{ raw, exec, env string }{
		{"a b", `"a b"`, `"K=a b"`},
		{`a"b`, `"a\"b"`, `"K=a\"b"`},
		{`'`, `"'"`, `"K='"`},
		{`a\b\`, `"a\\b\\"`, `"K=a\\b\\"`},
		{`%h%%`, `"%%h%%%%"`, `"K=%%h%%%%"`},
		{`$HOME${X}$$`, `"$$HOME$${X}$$$$"`, `"K=$HOME${X}$$"`},
		{`;`, `";"`, `"K=;"`},
		{"a\tb", `"a\tb"`, `"K=a\tb"`},
		{"模型路径", `"模型路径"`, `"K=模型路径"`},
		{"", `""`, `"K="`},
	} {
		t.Run(tc.raw, func(t *testing.T) {
			if got, err := QuoteExecArg(tc.raw); err != nil || got != tc.exec {
				t.Errorf("参数: %q, %v，预期 %q", got, err, tc.exec)
			}
			if got, err := FormatEnvironment("K", tc.raw); err != nil || got != tc.env {
				t.Errorf("环境: %q, %v，预期 %q", got, err, tc.env)
			}
		})
	}
	got, err := FormatExecStart("/a b/bin", []string{"-m", `%h/$model`, ""})
	if err != nil || got != `"/a b/bin" "-m" "%%h/$$model" ""` {
		t.Fatalf("命令: %s, %v", got, err)
	}
}

func TestRejectControlsAndInvalidKeys(t *testing.T) {
	for c := 0; c <= 0x7f; c++ {
		if c == '\t' || c >= 0x20 && c != 0x7f {
			continue
		}
		bad := "x" + string(rune(c)) + "y"
		if _, err := QuoteExecArg(bad); err == nil {
			t.Errorf("接受了控制字符 %#x", c)
		}
		if _, err := FormatEnvironment("LD_PATH", bad); err == nil || !strings.Contains(err.Error(), "LD_PATH") {
			t.Errorf("未定位环境变量 %#x: %v", c, err)
		}
		if _, err := FormatExecStart("/bin/test", []string{"ok", bad}); err == nil || !strings.Contains(err.Error(), "argv[2]") {
			t.Errorf("未定位参数 %#x: %v", c, err)
		}
		if _, err := FormatExecStart(bad, nil); err == nil || !strings.Contains(err.Error(), "argv[0]") {
			t.Errorf("未定位程序路径 %#x: %v", c, err)
		}
	}
	for _, key := range []string{"", "9X", "A-B", "A B", "A=B", "换行", "A\n"} {
		if _, err := FormatEnvironment(key, "a"); err == nil {
			t.Errorf("接受了环境变量名 %q", key)
		}
	}
	if _, err := FormatEnvironment("_aB9", ""); err != nil {
		t.Fatal(err)
	}
}

func TestCompareCommandAtEachStage(t *testing.T) {
	raw := []string{"/opt/llama server", `a\b"%h`, "$HOME", "${X}$$", ""}
	bus := []string{"/opt/llama server", `a\b"%h`, "$$HOME", "$${X}$$$$", ""}
	want, err := ExpectedDBusArgv(raw[0], raw[1:])
	if err != nil || !slices.Equal(want, bus) {
		t.Fatalf("预期参数: %q, %v", want, err)
	}
	if _, err := ExpectedDBusArgv("/bin/test", []string{"\r"}); err == nil || !strings.Contains(err.Error(), "argv[1]") {
		t.Fatalf("未拒绝非法参数: %v", err)
	}
	if err := ComparePreStart(want, bus); err != nil {
		t.Fatal(err)
	}
	if err := CompareRuntimeCmdline(raw, slices.Clone(raw)); err != nil {
		t.Fatal(err)
	}
	for _, err := range []error{ComparePreStart(want, raw), CompareRuntimeCmdline(raw, bus)} {
		if err == nil || !strings.Contains(err.Error(), "argv[2]") {
			t.Errorf("未定位字面美元符号差异: %v", err)
		}
	}
	if ComparePreStart(bus, bus[:4]) == nil || CompareRuntimeCmdline(raw[:4], raw) == nil {
		t.Fatal("忽略了空字符串参数")
	}
}
