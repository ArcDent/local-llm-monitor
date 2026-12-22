package framework

import (
	"syscall"
	"testing"
)

func TestUVLinuxProcessGroup(t *testing.T) {
	attr := uvProcAttr()
	if !attr.Setpgid || attr.Pgid != 0 || attr.Pdeathsig != syscall.SIGKILL {
		t.Fatal(attr)
	}
}
