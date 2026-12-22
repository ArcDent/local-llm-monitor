package instance

import (
	"fmt"
	"net"
	"net/netip"
	"slices"
	"strings"
	"sync"
)

type ResourceKeys struct {
	Units, InstanceIDs, ListenAddrs []string
}

type ConflictError struct{ Key, Owner string }

func (e *ConflictError) Error() string {
	if e.Key == "" {
		return e.Owner
	}
	return fmt.Sprintf("%s 正由任务 %s 使用", e.Key, e.Owner)
}

type OpLocker struct {
	mu   sync.Mutex
	held map[string]*OpLease
}

type OpLease struct {
	locker *OpLocker
	owner  string
	keys   []string
}

func NewOpLocker() *OpLocker { return &OpLocker{held: map[string]*OpLease{}} }

func listenKey(addr string) string {
	host, port, err := net.SplitHostPort(strings.TrimSpace(addr))
	if err != nil {
		return "listen:" + addr
	}
	return "listen:" + port + ":" + listenHostKey(host)
}

func listenHostKey(host string) string {
	host = strings.ToLower(host)
	if host == "localhost" {
		host = "127.0.0.1"
	}
	if ip, err := netip.ParseAddr(host); err == nil {
		host = ip.Unmap().String()
	}
	if host == "" || host == "::" {
		host = "*"
	}
	return host
}

// 两个地址都已由 listenHostKey 规范化。只有 IPv6 通配按双栈处理。
func listenHostsOverlap(a, b string) bool {
	if a == b || a == "*" || b == "*" {
		return true
	}
	if b == "0.0.0.0" {
		a, b = b, a
	}
	ip, _ := netip.ParseAddr(b)
	return a == "0.0.0.0" && ip.Is4()
}

func (l *OpLocker) Acquire(keys ResourceKeys, owner string) (*OpLease, error) {
	var all []string
	for _, u := range keys.Units {
		if u != "" {
			all = append(all, "unit:"+strings.TrimSuffix(u, ".service")+".service")
		}
	}
	for _, id := range keys.InstanceIDs {
		if id != "" {
			all = append(all, "instance:"+id)
		}
	}
	for _, addr := range keys.ListenAddrs {
		all = append(all, listenKey(addr))
	}
	slices.Sort(all)
	lease := &OpLease{l, owner, slices.Compact(all)}
	l.mu.Lock()
	defer l.mu.Unlock()
	for _, key := range lease.keys {
		if held := l.held[key]; held != nil {
			return nil, &ConflictError{key, held.owner}
		}
		if strings.HasPrefix(key, "listen:") {
			_, portHost, _ := strings.Cut(key, ":")
			port, host, _ := strings.Cut(portHost, ":")
			prefix := "listen:" + port + ":"
			for other, held := range l.held {
				if otherHost, ok := strings.CutPrefix(other, prefix); ok && listenHostsOverlap(host, otherHost) {
					return nil, &ConflictError{other, held.owner}
				}
			}
		}
	}
	for _, key := range lease.keys {
		l.held[key] = lease
	}
	return lease, nil
}

func (lease *OpLease) Release() {
	l := lease.locker
	l.mu.Lock()
	defer l.mu.Unlock()
	for _, key := range lease.keys {
		if l.held[key] == lease {
			delete(l.held, key)
		}
	}
}
