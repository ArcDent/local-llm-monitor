package takeover

import (
	"encoding/binary"
	"encoding/hex"
	"errors"
	"fmt"
	"net/netip"
	"os"
	"path/filepath"
	"strconv"
	"strings"
)

func addrsOverlap(target, existing netip.Addr) bool {
	target, existing = target.Unmap(), existing.Unmap()
	if target.Is4() != existing.Is4() {
		// /proc/net/tcp6 不提供 IPV6_V6ONLY，按双栈通配监听处理 ::。
		return target == netip.IPv6Unspecified() || existing == netip.IPv6Unspecified()
	}
	return target == existing || target.IsUnspecified() || existing.IsUnspecified()
}

func listeners(root, host string, port int) (map[string]bool, error) {
	if host == "localhost" {
		host = "127.0.0.1"
	}
	ip, err := netip.ParseAddr(host)
	if err != nil {
		return nil, err
	}
	sockets := map[string]bool{}
	for _, table := range []string{"tcp", "tcp6"} {
		target := ip
		if table == "tcp6" {
			// tcp6 不记录网卡，同地址的所有监听都可能占用目标端口。
			target = ip.WithZone("")
		}
		data, err := os.ReadFile(filepath.Join(root, "net", table))
		if table == "tcp6" && os.IsNotExist(err) {
			continue
		}
		if err != nil {
			return nil, err
		}
		for line := range strings.SplitSeq(string(data), "\n") {
			fields := strings.Fields(line)
			if len(fields) == 0 || fields[0] == "sl" {
				continue
			}
			if len(fields) < 10 {
				return nil, errors.New("监听表字段不完整")
			}
			if fields[3] != "0A" {
				continue
			}
			address, p, _ := strings.Cut(fields[1], ":")
			n, err := strconv.ParseUint(p, 16, 16)
			if err != nil {
				return nil, err
			}
			if int(n) != port {
				continue
			}
			raw, err := hex.DecodeString(address)
			if err != nil || len(raw) != 4 && len(raw) != 16 {
				return nil, errors.New("监听地址无效")
			}
			// /proc 按主机字节序输出每个 32 位字，包括 IPv6 的四个字。
			for i := 0; i < len(raw); i += 4 {
				binary.BigEndian.PutUint32(raw[i:], binary.NativeEndian.Uint32(raw[i:]))
			}
			addr, _ := netip.AddrFromSlice(raw)
			if addrsOverlap(target, addr) {
				sockets["socket:["+fields[9]+"]"] = true
			}
		}
	}
	return sockets, nil
}

func CheckPortFree(procRoot, host string, port int) (bool, error) {
	s, err := listeners(procRoot, host, port)
	return err == nil && len(s) == 0, err
}

// 修改监听地址时，只忽略能确认完全由当前生产实例持有的套接字。
func CheckPortFreeExcludingCgroup(procRoot, cgroupRoot, host string, port int, excludeCgroup string) (bool, error) {
	sockets, err := listeners(procRoot, host, port)
	if err != nil || len(sockets) == 0 {
		return err == nil, err
	}
	if excludeCgroup == "" || excludeCgroup == "/" {
		return false, nil
	}
	return verifySocketOwners(procRoot, cgroupRoot, excludeCgroup, sockets) == nil, nil
}

func VerifyPortOwnedByCgroup(procRoot, cgroupRoot, host string, port int, controlGroup string) error {
	if controlGroup == "" || controlGroup == "/" {
		return errors.New("目标控制组为空")
	}
	sockets, err := listeners(procRoot, host, port)
	if err != nil {
		return err
	}
	if len(sockets) == 0 {
		return errors.New("目标端口未监听")
	}
	if len(sockets) > 1 {
		return errors.New("目标端口匹配多个监听套接字，无法唯一确认归属")
	}
	return verifySocketOwners(procRoot, cgroupRoot, controlGroup, sockets)
}

func verifySocketOwners(procRoot, cgroupRoot, controlGroup string, sockets map[string]bool) error {
	data, err := os.ReadFile(filepath.Join(cgroupRoot, controlGroup, "cgroup.procs"))
	if err != nil {
		return err
	}
	members := map[string]bool{}
	for _, pid := range strings.Fields(string(data)) {
		members[pid] = true
	}
	dirs, err := os.ReadDir(procRoot)
	if err != nil {
		return err
	}
	for _, dir := range dirs {
		pid := dir.Name()
		if _, e := strconv.Atoi(pid); e != nil {
			continue
		}
		base := filepath.Join(procRoot, pid, "fd")
		fds, _ := os.ReadDir(base)
		for _, fd := range fds {
			target, _ := os.Readlink(filepath.Join(base, fd.Name()))
			if _, ok := sockets[target]; ok {
				if !members[pid] {
					return fmt.Errorf("监听进程 %s 不属于控制组 %s", pid, controlGroup)
				}
				sockets[target] = false
			}
		}
	}
	for _, unknown := range sockets {
		if unknown {
			return errors.New("无法确认全部监听套接字归属目标控制组")
		}
	}
	return nil
}

func readKey(path string) (string, error) {
	b, err := os.ReadFile(path)
	if err == nil {
		for line := range strings.SplitSeq(string(b), "\n") {
			if key := strings.TrimSpace(line); key != "" {
				return key, nil
			}
		}
	}
	return "", errors.New("无法读取 API key 文件")
}
