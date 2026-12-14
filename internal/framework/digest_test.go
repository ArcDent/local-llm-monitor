package framework_test

import (
	"os"
	"path/filepath"
	"testing"

	"local-llm-monitor/internal/framework"
)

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
