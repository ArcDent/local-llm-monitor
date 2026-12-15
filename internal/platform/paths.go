package platform

import (
	"fmt"
	"os"
	"path/filepath"
)

type Paths struct {
	ConfigDir, SecretsDir, DataDir, FrameworksDir, DBPath, RuntimeDir, LockPath, ControlSocketPath, SystemdUserDir string
}

func ResolvePaths() (Paths, error) {
	home, err := os.UserHomeDir()
	if err != nil {
		return Paths{}, err
	}
	return ResolvePathsWithEnv(os.Getenv, home)
}

func ResolvePathsWithEnv(getenv func(string) string, homeDir string) (Paths, error) {
	config := getenv("XDG_CONFIG_HOME")
	if !filepath.IsAbs(config) {
		config = filepath.Join(homeDir, ".config")
	}
	data := getenv("XDG_DATA_HOME")
	if !filepath.IsAbs(data) {
		data = filepath.Join(homeDir, ".local", "share")
	}
	runtime := getenv("XDG_RUNTIME_DIR")
	if !filepath.IsAbs(runtime) {
		return Paths{}, fmt.Errorf("XDG_RUNTIME_DIR 必须设置为当前用户的绝对运行目录")
	}
	p := Paths{
		ConfigDir:      filepath.Join(config, "local-llm-monitor"),
		DataDir:        filepath.Join(data, "local-llm-monitor"),
		RuntimeDir:     filepath.Join(runtime, "local-llm-monitor"),
		SystemdUserDir: filepath.Join(config, "systemd", "user"),
	}
	p.SecretsDir = filepath.Join(p.ConfigDir, "secrets")
	p.FrameworksDir = filepath.Join(p.DataDir, "frameworks")
	p.DBPath = filepath.Join(p.DataDir, "monitor.db")
	p.LockPath = filepath.Join(p.RuntimeDir, "serve.lock")
	p.ControlSocketPath = filepath.Join(p.RuntimeDir, "ctl.sock")
	return p, nil
}
