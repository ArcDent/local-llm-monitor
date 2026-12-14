package instance

import (
	"errors"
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
