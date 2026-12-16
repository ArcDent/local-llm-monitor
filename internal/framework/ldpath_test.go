package framework_test

import (
	"os"
	"path/filepath"
	"slices"
	"testing"

	"local-llm-monitor/internal/framework"
)

func TestResolveRuntimePath(t *testing.T) {
	root, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	version := root + "/versions/b12977"
	if err := os.MkdirAll(version+"/bin", 0755); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink("versions/b12977/bin", root+"/current"); err != nil {
		t.Fatal(err)
	}
	exe := version + "/bin/llama-server"
	for entry, want := range map[string]string{
		"$ORIGIN/../lib": version + "/lib", "${ORIGIN}/../lib": version + "/lib",
		root + "/current/../cudart": version + "/cudart", "current/../lib": version + "/lib", "": root,
	} {
		if got, ok := framework.ResolveRuntimePath(entry, exe, root); !ok || got != want {
			t.Errorf("%q: %q, %v; want %q", entry, got, ok, want)
		}
	}
	for _, entry := range []string{"$ORIGIN", "${ORIGIN}", "relative", ""} {
		if got, ok := framework.ResolveRuntimePath(entry, "", ""); ok || got != "" {
			t.Errorf("%q: %q, %v", entry, got, ok)
		}
	}
	got, ok := framework.ParseLDLibraryPathForExe("$ORIGIN/../lib::current/../lib", exe, root)
	if !ok || !slices.Equal(got, []string{version + "/lib", root, version + "/lib"}) {
		t.Fatal(got, ok)
	}
	if got, ok := framework.ParseLDLibraryPath("current/../lib", root); !ok || !slices.Equal(got, []string{version + "/lib"}) {
		t.Fatal(got, ok)
	}
}

func TestReadProcEnviron(t *testing.T) {
	proc := t.TempDir()
	if err := os.Mkdir(proc+"/42", 0700); err != nil {
		t.Fatal(err)
	}
	for _, extra := range []string{"", "LD_LIBRARY_PATH=second\x00"} {
		if err := os.WriteFile(proc+"/42/environ", []byte("X=a=b\x00LD_LIBRARY_PATH=\x00"+extra), 0600); err != nil {
			t.Fatal(err)
		}
		env, err := framework.ReadProcEnviron(proc, 42)
		first, ok := env.Values["LD_LIBRARY_PATH"]
		if err != nil || !ok || first != "" || env.DuplicateLDLibraryPath != (extra != "") || env.Values["X"] != "a=b" {
			t.Fatal("进程环境解析错误", err)
		}
	}
}
