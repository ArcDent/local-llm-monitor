package hostprobe

import (
	"context"
	"fmt"
	"os"
	"os/user"
	"path/filepath"
	"strings"
)

type SystemInfo struct {
	Distro, Kernel                              string
	SystemdUserAvailable, LingerEnabled, IsWSL2 bool
	Warnings                                    []string
}

type SystemEnv struct {
	OSReleasePath, ProcVersionPath, LingerDir, User string
	Runner                                          CommandRunner
}

const wslWarning = "WSL2 暂不支持逐进程显存和 GPU 利用率，这两项数据不可用，完整支持将在后续版本补齐"

func ProbeSystem(ctx context.Context, env SystemEnv) (SystemInfo, error) {
	var info SystemInfo
	if env.OSReleasePath == "" {
		env.OSReleasePath = "/etc/os-release"
	}
	if env.ProcVersionPath == "" {
		env.ProcVersionPath = "/proc/version"
	}
	if env.LingerDir == "" {
		env.LingerDir = "/var/lib/systemd/linger"
	}
	if env.User == "" {
		current, err := user.Current()
		if err != nil {
			return info, err
		}
		env.User = current.Username
	}
	if env.Runner == nil {
		env.Runner = ExecRunner{}
	}
	osRelease, err := os.ReadFile(env.OSReleasePath)
	if err != nil {
		return info, err
	}
	values := make(map[string]string)
	for _, line := range strings.Split(string(osRelease), "\n") {
		key, value, ok := strings.Cut(line, "=")
		if ok {
			values[key] = strings.Trim(value, "\"'")
		}
	}
	info.Distro = values["PRETTY_NAME"]
	if info.Distro == "" {
		info.Distro = values["NAME"]
	}
	version, err := os.ReadFile(env.ProcVersionPath)
	if err != nil {
		return info, err
	}
	fields := strings.Fields(string(version))
	if len(fields) < 3 {
		return info, fmt.Errorf("无法从 /proc/version 读取内核版本")
	}
	info.Kernel = fields[2]
	lower := strings.ToLower(string(version))
	info.IsWSL2 = strings.Contains(lower, "microsoft") || strings.Contains(lower, "wsl")
	_, err = env.Runner.Run(ctx, "systemctl", "--user", "show", "--property=Version", "--value")
	info.SystemdUserAvailable = err == nil
	_, err = os.Stat(filepath.Join(env.LingerDir, env.User))
	if err != nil && !os.IsNotExist(err) {
		return info, err
	}
	info.LingerEnabled = err == nil
	if !info.LingerEnabled {
		value, err := env.Runner.Run(ctx, "loginctl", "show-user", env.User, "--property=Linger", "--value")
		info.LingerEnabled = err == nil && strings.TrimSpace(string(value)) == "yes"
	}
	if !info.SystemdUserAvailable {
		info.Warnings = append(info.Warnings, "systemd 用户实例不可用，无法托管服务，请先启用 systemd 用户实例")
	}
	if !info.LingerEnabled {
		info.Warnings = append(info.Warnings, fmt.Sprintf("linger 未开启，注销后用户服务会停止；运行 loginctl enable-linger %s 开启", env.User))
	}
	if info.IsWSL2 {
		info.Warnings = append(info.Warnings, wslWarning)
	}
	return info, nil
}
