package takeover

import (
	"fmt"
	"net/http"
	"net/netip"
	"os"
	"testing"

	"local-llm-monitor/internal/testutil/fakellama"
)

func row(addr string, ino int) string {
	return fmt.Sprintf(" 0: %s:2008 00000000:0000 0A 0:0 00:0 00000000 1000 0 %d\n", addr, ino)
}

func listener(t *testing.T, d DiscoverDeps, group string, pid int) {
	write(t, d.ProcRoot+"/net/tcp", row("0100007F", 123))
	write(t, d.ProcRoot+"/net/tcp6", "")
	write(t, d.CgroupRoot+group+"/cgroup.procs", fmt.Sprint(pid))
	dir := fmt.Sprintf("%s/%d/fd", d.ProcRoot, pid)
	check(t, os.MkdirAll(dir, 0700))
	if e := os.Symlink("socket:[123]", dir+"/5"); e != nil && !os.IsExist(e) {
		t.Fatal(e)
	}
}

func TestPorts(t *testing.T) {
	d := fixture(t)
	root := d.ProcRoot
	listener(t, d, "/u", 11)
	verify := func() error { return VerifyPortOwnedByCgroup(root, d.CgroupRoot, "127.0.0.1", 8200, "/u") }
	check(t, verify())
	write(t, d.CgroupRoot+"/u/cgroup.procs", "12")
	if verify() == nil {
		t.Fatal("陌生进程")
	}
	write(t, d.CgroupRoot+"/u/cgroup.procs", "11")
	write(t, root+"/net/tcp6", row("00000000000000000000000000000000", 124))
	if verify() == nil {
		t.Fatal("遗漏另一通配监听者")
	}
	for _, tt := range []struct {
		v4, v6, host string
		free         bool
	}{
		{"00000000", "", "127.0.0.1", false},
		{"0200007F", "", "127.0.0.1", true},
		{"", "00000000000000000000000000000000", "127.0.0.1", false},
		{"", "00000000000000000000000001000000", "::1", false},
		{"", "00000000000000000000000001000000", "0.0.0.0", true},
		{"00000000", "", "::1", true},
		{"", "0000000000000000FFFF00000100007F", "127.0.0.1", false},
	} {
		for f, addr := range map[string]string{"tcp": tt.v4, "tcp6": tt.v6} {
			s := ""
			if addr != "" {
				s = row(addr, 123)
			}
			write(t, root+"/net/"+f, s)
		}
		free, e := CheckPortFree(root, tt.host, 8200)
		check(t, e)
		if free != tt.free {
			t.Fatal(tt)
		}
	}
}

func TestAddressOverlap(t *testing.T) {
	for _, tc := range []struct {
		a, b string
		want bool
	}{
		{"0.0.0.0", "0.0.0.0", true},
		{"0.0.0.0", "127.0.0.1", true},
		{"0.0.0.0", "192.0.2.1", true},
		{"0.0.0.0", "::ffff:192.0.2.1", true},
		{"0.0.0.0", "::1", false},
		{"0.0.0.0", "fe80::1", false},
		{"127.0.0.1", "127.0.0.1", true},
		{"127.0.0.1", "192.0.2.1", false},
		{"127.0.0.1", "::ffff:127.0.0.1", true},
		{"127.0.0.1", "::ffff:192.0.2.1", false},
		{"127.0.0.1", "::1", false},
		{"::", "::", true},
		{"::", "::1", true},
		{"::", "0.0.0.0", true},
		{"::", "127.0.0.1", true},
		{"::1", "::1", true},
		{"::1", "fe80::1", false},
	} {
		a, b := netip.MustParseAddr(tc.a), netip.MustParseAddr(tc.b)
		if addrsOverlap(a, b) != tc.want || addrsOverlap(b, a) != tc.want {
			t.Errorf("%s 与 %s 重叠应为 %t", a, b, tc.want)
		}
	}
}

func TestCheckPortFreeExcludingCgroup(t *testing.T) {
	d := fixture(t)
	listener(t, d, "/mine", 11)
	free := func(host, group string, want bool) {
		t.Helper()
		got, err := CheckPortFreeExcludingCgroup(d.ProcRoot, d.CgroupRoot, host, 8200, group)
		if err != nil || got != want {
			t.Fatalf("%s 排除 %q 后可用=%v，期望 %v: %v", host, group, got, want, err)
		}
	}
	free("0.0.0.0", "/mine", true)
	free("0.0.0.0", "", false)
	free("0.0.0.0", "/missing", false)
	free("127.0.0.2", "", true)
	write(t, d.ProcRoot+"/net/tcp", row("00000000", 123))
	free("127.0.0.1", "/mine", true)
	write(t, d.ProcRoot+"/net/tcp", row("0100007F", 123)+row("0200007F", 124))
	free("0.0.0.0", "/mine", false)
	check(t, os.Symlink("socket:[124]", d.ProcRoot+"/11/fd/6"))
	free("0.0.0.0", "/mine", true)
	check(t, os.MkdirAll(d.ProcRoot+"/12/fd", 0700))
	check(t, os.Symlink("socket:[123]", d.ProcRoot+"/12/fd/5"))
	free("0.0.0.0", "/mine", false)
}

func TestLinkLocalPortOwnership(t *testing.T) {
	const host, addr = "fe80::1%eth0", "000080FE000000000000000001000000"
	d := fixture(t)
	root := d.ProcRoot
	listener(t, d, "/u", 11)
	write(t, root+"/net/tcp6", row(addr, 123))
	verify := func() error { return VerifyPortOwnedByCgroup(root, d.CgroupRoot, host, 8200, "/u") }
	free, err := CheckPortFree(root, host, 8200)
	check(t, err)
	if free {
		t.Error("带网卡后缀的地址漏掉了 tcp6 监听")
	}
	check(t, verify())
	check(t, os.Symlink("socket:[124]", root+"/11/fd/6"))
	write(t, root+"/net/tcp6", row(addr, 123)+row(addr, 124))
	if verify() == nil {
		t.Fatal("无法区分两个监听套接字的网卡")
	}
	write(t, root+"/net/tcp6", row(addr, 123))
	check(t, os.MkdirAll(root+"/12/fd", 0700))
	check(t, os.Symlink("socket:[123]", root+"/12/fd/5"))
	if verify() == nil {
		t.Fatal("控制组外的进程也持有同一套接字")
	}
	check(t, os.Remove(root+"/12/fd/5"))
	check(t, os.Remove(root+"/11/fd/5"))
	if verify() == nil {
		t.Fatal("没有进程持有匹配的套接字")
	}
}

func TestLinkLocalRouterRetainsZone(t *testing.T) {
	const host = "fe80::1%eth0"
	d := direct(t, "--host", host, "--models-preset", "preset")
	write(t, d.ProcRoot+"/net/tcp6", row("000080FE000000000000000001000000", 123))
	write(t, d.ProcRoot+"/preset", "[demo]\nmodel=m\n")
	h := serve(fakellama.NewServer(fakellama.Config{Model: "demo", Args: []string{"-m", "m"}}))
	d.Transport = transport(func(r *http.Request) (*http.Response, error) {
		if r.URL.Hostname() != host || r.URL.String() != "http://[fe80::1%25eth0]:8200"+r.URL.Path {
			t.Fatal(r.URL)
		}
		return h(r)
	})
	ctx := t.Context()
	p, err := NewSwitcher(d).CreateProposal(ctx, oldUnit)
	check(t, err)
	c := p.Preview.Config
	if c.ListenHost != host || len(p.Preview.Blockers) != 0 {
		t.Fatal(c.ListenHost, p.Preview.Blockers)
	}
	r, err := d.request(ctx, c.ListenHost, c.ListenPort, "/health", "", nil)
	check(t, err)
	r.Body.Close()
}

func TestRouterAuthOnlyAfterOwnership(t *testing.T) {
	d := fixture(t)
	proc(t, d, 10, 1, "old.service", []string{"--models-preset", "ini", "--port", "8200", "--api-key-file", "key"}, nil)
	write(t, d.ProcRoot+"/ini", "[chatbot]\nmodel=m\n")
	write(t, d.ProcRoot+"/key", "test-only")
	sent := 0
	h := serve(fakellama.NewServer(fakellama.Config{Model: "chatbot", APIKey: "test-only"}))
	d.Transport = transport(func(r *http.Request) (*http.Response, error) {
		if r.Header.Get("Authorization") != "" {
			sent++
		}
		return h(r)
	})
	scan := func() bool {
		list, e := NewDiscoverer(d).Scan(t.Context())
		check(t, e)
		return list[0].TakeoverEligible
	}
	if scan() || sent != 0 {
		t.Fatal("归属未知时发送鉴权信息")
	}
	listener(t, d, "/user.slice/old.service", 10)
	if !scan() || sent != 1 {
		t.Fatal("未核对鉴权路由")
	}
}

func TestLocalhostWithoutTCP6(t *testing.T) {
	d := fixture(t)
	listener(t, d, "/u", 11)
	check(t, os.Remove(d.ProcRoot+"/net/tcp6"))
	check(t, VerifyPortOwnedByCgroup(d.ProcRoot, d.CgroupRoot, "localhost", 8200, "/u"))
	d.Transport = transport(func(r *http.Request) (*http.Response, error) {
		if r.URL.Hostname() != "127.0.0.1" {
			t.Fatal(r.URL)
		}
		return &http.Response{StatusCode: 200, Body: http.NoBody}, nil
	})
	r, e := d.request(t.Context(), "localhost", 8200, "/health", "", nil)
	check(t, e)
	r.Body.Close()
}
