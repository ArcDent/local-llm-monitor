package netlisten

import (
	"net"
	"net/netip"
	"testing"
)

func TestNetlistenAllowPeer(t *testing.T) {
	for _, tc := range []struct {
		ip, dev string
		ok      bool
	}{{"100.65.1.1", "tailscale0", true}, {"100.65.1.1", "eth0", false}, {"100.65.1.1", "tailscale1", false}, {"192.168.0.1", "tailscale0", false}, {"fd7a:115c:a1e0::1", "tailscale0", true}} {
		if allowPeer(&net.TCPAddr{IP: net.ParseIP(tc.ip)}, "tailscale0", func(netip.Addr) (string, error) { return tc.dev, nil }) != tc.ok {
			t.Fatal(tc)
		}
	}
}

func TestListenOverlaps(t *testing.T) {
	for _, tc := range []struct {
		a, b string
		want bool
	}{
		{"0.0.0.0:80", "127.0.0.1:80", true}, {"0.0.0.0:80", "[::1]:80", false},
		{"0.0.0.0:80", "[fd7a::1]:80", false}, {"0.0.0.0:80", "0.0.0.0:80", true},
		{"[::]:80", "[::]:80", true}, {"[::]:80", "[fd7a::1]:80", true},
		{"[::]:80", "[::1]:81", false}, {"[::]:80", "0.0.0.0:81", false},
		{"[::]:80", "[::1]:80", true}, {"[::]:80", "127.0.0.1:80", true}, {"[::]:80", "0.0.0.0:80", true},
		{":80", "[::1]:80", true}, {":80", "127.0.0.1:80", true}, {"[::]:81", ":80", false},
		{"[0:0:0:0:0:0:0:1]:80", "[::1]:80", true}, {"[::1]:80", "[::2]:80", false},
		{"127.0.0.1:80", "127.0.0.1:80", true}, {"127.0.0.1:80", "127.0.0.2:80", false},
		{"127.0.0.1:80", "[::1]:80", false}, {"0.0.0.0:80", "127.0.0.1:81", false},
	} {
		if ListenOverlaps(tc.a, tc.b) != tc.want || ListenOverlaps(tc.b, tc.a) != tc.want {
			t.Error(tc)
		}
	}
}
