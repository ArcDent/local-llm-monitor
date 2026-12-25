package main

import (
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"time"

	"local-llm-monitor/internal/forward"
	"local-llm-monitor/internal/instance"
	"local-llm-monitor/internal/platform"
	"local-llm-monitor/internal/store"
	"local-llm-monitor/internal/systemd"
	"local-llm-monitor/internal/unitgen"
)

const serviceName = "local-llm-monitor.service"

type toolService struct {
	paths        platform.Paths
	manager      systemd.Manager
	name, binary string
	out          io.Writer
}

func (t toolService) llmonLink() (string, bool) {
	link := filepath.Join(filepath.Dir(t.binary), "llmon")
	target, err := os.Readlink(link)
	if err != nil {
		return link, false
	}
	if !filepath.IsAbs(target) {
		target = filepath.Join(filepath.Dir(link), target)
	}
	return link, target == t.binary
}

func (t toolService) install(ctx context.Context, user string, linger bool) error {
	binary, err := unitgen.QuoteExecArg(t.binary)
	if err != nil {
		return err
	}
	dir := t.paths.SystemdUserDir
	if err = os.MkdirAll(dir, 0700); err != nil {
		return err
	}
	f, err := os.CreateTemp(dir, ".local-llm-monitor-*")
	if err != nil {
		return err
	}
	defer os.Remove(f.Name())
	_, err = fmt.Fprintf(f, `[Unit]
Description=Local LLM Monitor
StartLimitIntervalSec=300
StartLimitBurst=10

[Service]
Type=exec
ExecStart=%s serve
Restart=on-failure
RestartSec=2s

[Install]
WantedBy=default.target
`, binary)
	if closeErr := f.Close(); err != nil || closeErr != nil {
		return errors.Join(err, closeErr)
	}
	if err = os.Rename(f.Name(), filepath.Join(dir, t.name)); err != nil {
		return err
	}
	if err = t.manager.DaemonReload(ctx); err != nil {
		return err
	}
	if err = t.manager.EnableUnit(ctx, t.name); err != nil {
		return err
	}
	if err = t.manager.StartUnit(ctx, t.name, 30*time.Second); err != nil {
		return err
	}
	if link, ours := t.llmonLink(); !ours && link != t.binary {
		if err := os.Symlink(filepath.Base(t.binary), link); os.IsExist(err) {
			fmt.Fprintf(t.out, "%s 已存在，没有覆盖。请用 %s 运行命令。\n", link, t.binary)
		} else if err != nil {
			fmt.Fprintf(t.out, "无法创建 llmon 软链接，请用 %s 运行命令：%v\n", t.binary, err)
		}
	}
	if !linger {
		fmt.Fprintf(t.out, "未开启 linger，退出登录后工具和所有生产实例都会停止。请执行 loginctl enable-linger %s\n", user)
	}
	fmt.Fprintln(t.out, "请运行 local-llm-monitor open 登录")
	return nil
}

func (t toolService) uninstall(ctx context.Context, args []string, in io.Reader) error {
	f := flags("uninstall")
	remove := f.Bool("delete-instances", false, "删除生产实例")
	erase := f.Bool("purge-data", false, "清理配置和数据库")
	if f.Parse(args) != nil || f.NArg() != 0 {
		return usage
	}
	entryPath := filepath.Join(t.paths.SystemdUserDir, forward.UnitName)
	if _, err := os.Stat(entryPath); err == nil {
		p, err := t.manager.GetUnitProperties(ctx, forward.UnitName)
		if err != nil {
			return err
		}
		if p.ActiveState == "active" || p.ActiveState == "activating" || p.UnitFileState == "enabled" {
			fmt.Fprintln(t.out, "卸载会停止统一端口，保留的生产实例仍可通过直连地址访问。")
		}
	} else if !os.IsNotExist(err) {
		return err
	}
	if err := t.manager.StopUnit(ctx, t.name, 30*time.Second); err != nil {
		return err
	}
	lock, err := platform.AcquireLock(t.paths.LockPath)
	if err != nil {
		return err
	}
	defer lock.Release()
	forwardKey := filepath.Join(t.paths.SecretsDir, "forward.key")
	keepKey := false
	if _, statErr := os.Stat(t.paths.DBPath); (*remove || *erase) && !os.IsNotExist(statErr) {
		db, err := store.Open(t.paths.DBPath)
		var instances *instance.Service
		var list []instance.Instance
		if err == nil {
			instances, _, err = services(t.paths, db, t.manager, t.binary)
		}
		if err == nil {
			list, err = instances.List(ctx, false)
		}
		if err != nil {
			if *remove {
				if db != nil {
					err = errors.Join(err, db.Close())
				}
				return err
			}
			keepKey = true
			fmt.Fprintf(t.out, "读不到生产实例，保留 %s，确认没有实例在用再手动删除\n", forwardKey)
			err = nil
		}
		for _, i := range list {
			if *remove {
				fmt.Fprintln(t.out, i.Label(), i.UnitName)
				continue
			}
			path := i.Config.APIKeyFile
			if !filepath.IsAbs(path) {
				path = filepath.Join(i.Config.WorkingDir, path)
			}
			if filepath.Clean(path) == forwardKey {
				keepKey = true
				fmt.Fprintf(t.out, "保留 %s，生产实例 %s 还在用\n", forwardKey, i.Label())
			}
		}
		if *remove && len(list) > 0 {
			fmt.Fprintln(t.out, "确认停止并删除以上生产实例的服务？输入 yes 继续，模型权重会保留。")
			var answer string
			if _, err := fmt.Fscanln(in, &answer); err != nil || answer != "yes" {
				// 先关闭数据库并释放运行锁，否则重新启动的守护进程无法接管。
				if err := errors.Join(db.Close(), lock.Release()); err != nil {
					return err
				}
				return errors.Join(errors.New("已取消卸载"), t.manager.StartUnit(context.WithoutCancel(ctx), t.name, 30*time.Second))
			}
			for _, i := range list {
				if err = instances.Delete(ctx, i.ID); err != nil {
					break
				}
			}
		}
		if db != nil {
			err = errors.Join(err, db.Close())
		}
		if err != nil {
			return err
		}
	}
	if _, err = os.Stat(entryPath); err == nil {
		if err = t.manager.StopUnit(ctx, forward.UnitName, 75*time.Second); err != nil {
			return err
		}
		if err = t.manager.DisableUnit(ctx, forward.UnitName); err != nil {
			return err
		}
		if err = os.Remove(entryPath); err != nil {
			return err
		}
	} else if !os.IsNotExist(err) {
		return err
	}
	if err = t.manager.DisableUnit(ctx, t.name); err != nil {
		return err
	}
	if err = os.Remove(filepath.Join(t.paths.SystemdUserDir, t.name)); err != nil && !os.IsNotExist(err) {
		return err
	}
	if err = t.manager.DaemonReload(ctx); err != nil {
		return err
	}
	if link, ours := t.llmonLink(); ours {
		if err = os.Remove(link); err != nil && !os.IsNotExist(err) {
			return err
		}
	}
	if *erase {
		if err := purge(t.paths); err != nil {
			return err
		}
		if !keepKey {
			if err := os.Remove(forwardKey); err != nil && !os.IsNotExist(err) {
				return err
			}
		}
	}
	return nil
}

func purge(p platform.Paths) error {
	// 目录中可能另存了模型权重，只清理工具自己创建的文件。
	for _, dir := range []string{p.ConfigDir, p.SecretsDir, p.DataDir} {
		if err := platform.EnsurePrivateDir(dir); err != nil {
			return err
		}
	}
	for _, file := range []string{filepath.Join(p.SecretsDir, "local-token.json"), filepath.Join(p.SecretsDir, "remote-token.json"),
		filepath.Join(p.SecretsDir, "api-tls.key"),
		forward.NewPaths(p.DataDir, p.RuntimeDir).Table, p.DBPath, p.DBPath + "-wal", p.DBPath + "-shm"} {
		if err := os.Remove(file); err != nil && !os.IsNotExist(err) {
			return err
		}
	}
	return nil
}
