package instance

import (
	"errors"
	"net"
	"sync"
	"testing"
)

func TestOpLocker(t *testing.T) {
	l := NewOpLocker()
	keys := ResourceKeys{Units: []string{"old.service"}, InstanceIDs: []string{"a", "a"}, ListenAddrs: []string{"[::1]:8200"}}
	held, err := l.Acquire(keys, "切换 A")
	if err != nil {
		t.Fatal(err)
	}
	var wg sync.WaitGroup
	for _, k := range []ResourceKeys{{Units: []string{"old.service"}}, {InstanceIDs: []string{"a"}}, {ListenAddrs: []string{"[0:0:0:0:0:0:0:1]:8200"}}, {ListenAddrs: []string{"[::]:8200"}}} {
		wg.Go(func() {
			k.InstanceIDs = append(k.InstanceIDs, "unrelated")
			_, err := l.Acquire(k, "重启")
			var conflict *ConflictError
			if !errors.As(err, &conflict) || conflict.Owner != "切换 A" || conflict.Key == "" {
				t.Errorf("%+v: %v", k, err)
			}
		})
	}
	wg.Wait()
	independent, err := l.Acquire(ResourceKeys{InstanceIDs: []string{"unrelated"}, ListenAddrs: []string{"127.0.0.1:8300"}}, "B")
	if err != nil {
		t.Fatal(err)
	}
	defer independent.Release()
	held.Release()
	next, err := l.Acquire(keys, "C")
	if err != nil {
		t.Fatal(err)
	}
	defer next.Release()
	held.Release()
	if _, err := l.Acquire(keys, "D"); err == nil {
		t.Error("旧租约释放了新操作的锁")
	}
}

func TestListenAddressFamilies(t *testing.T) {
	for _, pair := range []struct {
		a, b    string
		overlap bool
	}{
		{"0.0.0.0", "::1", false}, {"0.0.0.0", "::ffff:127.0.0.1", true},
		{"0.0.0.0", "localhost", true}, {"::", "0.0.0.0", true}, {"", "::1", true},
	} {
		for _, hosts := range [][2]string{{pair.a, pair.b}, {pair.b, pair.a}} {
			l := NewOpLocker()
			acquire := func(host string) error {
				_, err := l.Acquire(ResourceKeys{ListenAddrs: []string{net.JoinHostPort(host, "8200")}}, "保存")
				return err
			}
			check(t, acquire(hosts[0]))
			if err := acquire(hosts[1]); (err != nil) != pair.overlap {
				t.Errorf("地址锁 %v: %v", hosts, err)
			}
			cfg := config()
			cfg.ListenHost = hosts[0]
			other := cfg
			other.ListenHost, other.Name = hosts[1], "other"
			err := checkConflicts(Instance{ID: "a", Config: cfg}, []Instance{{ID: "b", Config: other}})
			if (err != nil) != pair.overlap {
				t.Errorf("同库检查 %v: %v", hosts, err)
			}
		}
	}
}
