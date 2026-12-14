package systemd

import (
	"context"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
)

func (b *fakeBus) GetAllPropertiesContext(context.Context, string) (map[string]any, error) {
	return b.properties, nil
}

func TestServiceProperties(t *testing.T) {
	const name = "llmmon-test-properties.service"
	b := &fakeBus{properties: map[string]any{
		"Id": name, "ActiveState": "active", "SubState": "running", "ControlGroup": "/user.slice/test",
		"InvocationID": []byte{0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 255},
		"FragmentPath": "/tmp/" + name, "DropInPaths": []string{"/tmp/test.conf"}, "UnitFileState": "enabled",
		"MainPID": uint32(87), "NRestarts": uint32(2), "TimeoutStopUSec": uint64(5000000000),
		"ExecStart": [][]any{{"/bin/one", []string{"one", "a b", "", "$$var"}, false}, {"/bin/two", []string{"two"}, true}},
	}}
	m, err := newManager(b)
	if err != nil {
		t.Fatal(err)
	}
	got, err := m.GetUnitProperties(t.Context(), name)
	want := UnitProperties{Name: name, ActiveState: "active", SubState: "running", ControlGroup: "/user.slice/test",
		InvocationID: "000102030405060708090a0b0c0d0eff", FragmentPath: "/tmp/" + name, DropInPaths: []string{"/tmp/test.conf"}, UnitFileState: "enabled",
		MainPID: 87, NRestarts: 2, TimeoutStopUSec: 5000000000, ExecStart: [][]string{{"one", "a b", "", "$$var"}, {"two"}},
	}
	if err != nil || !reflect.DeepEqual(got, want) {
		t.Fatalf("读回属性: %+v, %v", got, err)
	}
	b.properties["ExecStart"] = [][]any{{"/bin/one", "one a b"}}
	if _, err := m.GetUnitProperties(t.Context(), name); err == nil {
		t.Fatal("接受了非数组的 ExecStart 参数")
	}
}

func TestVerifyUserUnit(t *testing.T) {
	dir := t.TempDir()
	const script = `#!/bin/sh
[ "$#" = 3 ] && [ "$1" = --user ] && [ "$2" = verify ] && [ "$3" = 'llmmon-test-a b.service' ] && exit 0
echo 'invalid unit' >&2
exit 1
`
	if err := os.WriteFile(filepath.Join(dir, "systemd-analyze"), []byte(script), 0700); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", dir)
	m, err := newManager(&fakeBus{})
	if err != nil {
		t.Fatal(err)
	}
	if err := m.VerifyUnit(t.Context(), "llmmon-test-a b.service"); err != nil {
		t.Fatal(err)
	}
	if err := m.VerifyUnit(t.Context(), "llmmon-test-wrong.service"); err == nil || !strings.Contains(err.Error(), "invalid unit") {
		t.Fatalf("校验错误: %v", err)
	}
}
