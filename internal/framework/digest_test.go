package framework_test

import (
	"os"
	"path/filepath"
	"testing"

	"local-llm-monitor/internal/framework"
)

func TestFileSHA256(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "llama-fit-params")
	if err := os.WriteFile(path, []byte("abc"), 0700); err != nil {
		t.Fatal(err)
	}
	got, err := framework.FileSHA256(path)
	if err != nil || got != "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad" {
		t.Fatal(got, err)
	}
	for _, invalid := range []string{dir, path + ".missing"} {
		if _, err := framework.FileSHA256(invalid); err == nil {
			t.Errorf("不应计算 %s 的摘要", invalid)
		}
	}
}

func TestDigestTracksBinaryAndSiblingSharedLibraries(t *testing.T) {
	dir := t.TempDir()
	binary := writeBinary(t, filepath.Join(dir, "llama-server"), scriptOutput("12977", fixtureHelp(t)))
	put := func(name, content string) {
		t.Helper()
		if err := os.WriteFile(filepath.Join(dir, name), []byte(content), 0600); err != nil {
			t.Fatal(err)
		}
	}
	digest := func() string {
		t.Helper()
		value, err := framework.ComputeBinaryDigest(binary)
		if err != nil {
			t.Fatal(err)
		}
		if len(value) != 64 {
			t.Fatalf("not a sha256 digest: %q", value)
		}
		return value
	}
	first := digest()
	put("README.txt", "not a library")
	put("other-binary", "not the executable")
	if got := digest(); got != first {
		t.Fatal("unrelated file changed digest")
	}
	put("libz.so.1", "z")
	put("liba.so", "a")
	libraries := digest()
	if libraries == first {
		t.Fatal("libraries not hashed")
	}
	if err := os.Remove(filepath.Join(dir, "libz.so.1")); err != nil {
		t.Fatal(err)
	}
	put("libz.so.1", "z")
	if digest() != libraries {
		t.Fatal("digest depends on directory enumeration order")
	}
	put("liba.so", "new")
	changed := digest()
	if changed == libraries {
		t.Fatal("library replacement not detected")
	}
	if err := os.Remove(filepath.Join(dir, "liba.so")); err != nil {
		t.Fatal(err)
	}
	if digest() == changed {
		t.Fatal("library removal not detected")
	}
	writeBinary(t, binary, scriptOutput("12978", fixtureHelp(t)))
	if digest() == first {
		t.Fatal("binary replacement not detected")
	}
	if _, err := framework.ComputeBinaryDigest(filepath.Join(dir, "missing")); err == nil {
		t.Fatal("missing binary accepted")
	}
}

func TestVersionDigestTiers(t *testing.T) {
	root := t.TempDir()
	for _, dir := range []string{"bin", "cudart", "other"} {
		if err := os.Mkdir(filepath.Join(root, dir), 0700); err != nil {
			t.Fatal(err)
		}
	}
	bin := writeBinary(t, root+"/bin/llama-server", scriptOutput("12977", "--offline"))
	external := t.TempDir()
	lib := external + "/libcuda.so.1"
	if err := os.WriteFile(lib, []byte("external"), 0600); err != nil {
		t.Fatal(err)
	}
	v := framework.FrameworkVersion{BinaryPath: bin, LibPaths: []string{"$ORIGIN/../cudart", external, root + "/other"}}
	digest := func(force bool) string {
		got, version, err := framework.ComputeVersionDigest(v, framework.DigestOptions{ForceDeep: force})
		if err != nil || version != 2 || len(got) != 64 {
			t.Fatal(got, version, err)
		}
		return got
	}
	first := digest(false)
	if digest(true) == first || digest(false) != first {
		t.Fatal("深查污染常规指纹")
	}
	if err := os.Chmod(lib, 0700); err != nil {
		t.Fatal(err)
	}
	if digest(false) == first {
		t.Fatal("未检测到外部库身份变化")
	}
	before := digest(false)
	v.LibPaths[1], v.LibPaths[2] = v.LibPaths[2], v.LibPaths[1]
	if digest(false) == before {
		t.Fatal("搜索顺序未纳入指纹")
	}
	r, _ := openRegistry(t)
	registered, err := r.Register(t.Context(), bin, v.LibPaths)
	if err != nil {
		t.Fatal(err)
	}
	cudart := root + "/cudart/libcudart.so.12"
	for _, data := range []string{"one", "two", ""} {
		if data == "" {
			err = os.Remove(cudart)
		} else {
			err = os.WriteFile(cudart, []byte(data), 0600)
		}
		if err != nil {
			t.Fatal(err)
		}
		diff, err := r.RefreshIfChanged(t.Context(), registered.ID)
		if err != nil || !diff.Changed || diff.Version.BinaryDigest != digest(false) {
			t.Fatal(diff, err)
		}
	}
	if _, err := r.Refresh(t.Context(), registered.ID, true); err != nil {
		t.Fatal(err)
	}
	if diff, err := r.RefreshIfChanged(t.Context(), registered.ID); err != nil || diff.Changed {
		t.Fatal(diff, err)
	}
}

func TestVenvDigestTracksTargetMetadata(t *testing.T) {
	python := writeBinary(t, t.TempDir()+"/python", "exit 1")
	root := testVenv(t, python, map[string]string{"vllm": "1", "vllm-addon": "1"})
	entry := writeBinary(t, root+"/bin/vllm", "echo help")
	v := framework.FrameworkVersion{Framework: "vllm", InstallKind: "venv", InstallRoot: root, BinaryPath: entry}
	digest := func() string {
		d, _, err := framework.ComputeVersionDigest(v, framework.DigestOptions{})
		if err != nil {
			t.Fatal(err)
		}
		return d
	}
	for _, path := range []string{python, entry, root + "/pyvenv.cfg", root + "/lib/python3.12/site-packages/vllm-1.dist-info/METADATA"} {
		old := digest()
		if err := os.WriteFile(path, []byte("changed"), 0700); err != nil {
			t.Fatal(err)
		}
		if digest() == old {
			t.Fatal(path)
		}
	}
	old := digest()
	if err := os.WriteFile(root+"/lib/python3.12/site-packages/vllm_addon-1.dist-info/METADATA", []byte("other"), 0600); err != nil {
		t.Fatal(err)
	}
	if digest() != old {
		t.Fatal("无关包不应触发重新探测")
	}
}

func TestDigestSkipsRepeatedBinaryDirectory(t *testing.T) {
	root := t.TempDir()
	v := framework.FrameworkVersion{BinaryPath: writeBinary(t, root+"/llama-server", "echo help"), LibPaths: []string{t.TempDir()}}
	if err := os.WriteFile(v.LibPaths[0]+"/libext.so", []byte("external"), 0600); err != nil {
		t.Fatal(err)
	}
	want, _, err := framework.ComputeVersionDigest(v, framework.DigestOptions{})
	if err != nil {
		t.Fatal(err)
	}
	v.LibPaths = append(v.LibPaths, "$ORIGIN", root)
	got, _, err := framework.ComputeVersionDigest(v, framework.DigestOptions{BypassCache: true})
	if err != nil || got != want {
		t.Fatal("绕过缓存和重复程序目录不应改变常规指纹", got, want, err)
	}
}
