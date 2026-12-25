package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"os/signal"
	"os/user"
	"path/filepath"
	"strconv"
	"syscall"
	"time"

	"local-llm-monitor/internal/ctl"
	"local-llm-monitor/internal/hostprobe"
	"local-llm-monitor/internal/platform"
	"local-llm-monitor/internal/systemd"
)

var version = "dev"

var localPort = 8765

var usage = errors.New("请指定 serve、forward、install、uninstall、open、local reset-token、framework add|list|remove、remote enable|disable|reset-token|status、status 或 wait-ready")

func main() { os.Exit(run(os.Args[1:])) }
func run(args []string) int {
	if len(args) == 1 && (args[0] == "--version" || args[0] == "-v" || args[0] == "version") {
		fmt.Printf("local-llm-monitor %s\n", version)
		return 0
	}
	ctx, cancel := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer cancel()
	if err := command(ctx, args); err != nil {
		fmt.Fprintln(os.Stderr, err)
		if e, ok := err.(cliError); ok {
			return e.code
		}
		if errors.Is(err, usage) {
			return 2
		}
		return 1
	}
	return 0
}

func command(ctx context.Context, args []string) error {
	if len(args) == 0 {
		if filepath.Base(os.Args[0]) == "llmon" {
			commonCommands()
			return nil
		}
		return usage
	}
	if handled, err := dispatch(ctx, args); handled {
		return err
	}
	op, args := args[0], args[1:]
	if op == "wait-ready" {
		return waitReady(ctx, args, &http.Transport{DisableKeepAlives: true})
	}
	if op == "install" || op == "uninstall" {
		m, err := systemd.NewManager(ctx)
		if err != nil {
			return errors.New("第一版只支持带 systemd 的 Linux 和开启了 systemd 的 WSL2")
		}
		defer m.Close()
		p, err := platform.ResolvePaths()
		if err != nil {
			return err
		}
		exe, err := os.Executable()
		if err != nil {
			return err
		}
		tool := toolService{paths: p, manager: m, name: serviceName, binary: exe, out: os.Stdout}
		if op == "uninstall" {
			return tool.uninstall(ctx, args, os.Stdin)
		}
		if len(args) != 0 {
			return usage
		}
		u, err := user.Current()
		if err != nil {
			return err
		}
		sys, err := hostprobe.ProbeSystem(ctx, hostprobe.SystemEnv{User: u.Username})
		if err != nil {
			return err
		}
		if !sys.SystemdUserAvailable {
			return errors.New("第一版只支持带 systemd 的 Linux 和开启了 systemd 的 WSL2")
		}
		return tool.install(ctx, u.Username, sys.LingerEnabled)
	}
	p, err := platform.ResolvePaths()
	if err != nil {
		return err
	}
	if op == "forward" {
		if len(args) != 0 {
			return usage
		}
		return runForward(ctx, p)
	}
	if op == "serve" {
		if len(args) != 0 {
			return usage
		}
		return serve(ctx, p, localPort)
	}
	if op == "framework" || op == "local" || op == "remote" {
		if len(args) == 0 {
			return usage
		}
		op, args = op+"-"+args[0], args[1:]
	} else if op != "open" && op != "status" {
		return usage
	}
	var in ctl.Request
	f := flags(op)
	switch op {
	case "framework-add":
		f.Func("lib-path", "运行库目录", func(s string) error {
			path, err := filepath.Abs(s)
			in.LibPaths = append(in.LibPaths, path)
			return err
		})
		if f.Parse(args) != nil || f.NArg() != 1 {
			return errors.New("请运行 framework add [--lib-path 运行库目录] 程序路径")
		}
		in.Binary, err = filepath.Abs(f.Arg(0))
		if err != nil {
			return err
		}
	case "framework-remove":
		if len(args) != 1 {
			return usage
		}
		in.ID = args[0]
	case "remote-enable":
		cfg := &in.Remote
		f.StringVar(&cfg.Listen, "listen", "", "IP:端口")
		f.StringVar(&cfg.TLSCert, "tls-cert", "", "证书路径")
		f.StringVar(&cfg.TLSKey, "tls-key", "", "私钥路径")
		f.Func("allowed-host", "允许的主机名", func(h string) error { cfg.AllowedHosts = append(cfg.AllowedHosts, h); return nil })
		if f.Parse(args) != nil || f.NArg() != 0 || cfg.Listen == "" {
			return errors.New("请运行 remote enable --listen IP:端口 [--allowed-host 主机名] [--tls-cert 证书 --tls-key 私钥]")
		}
		for _, file := range []*string{&cfg.TLSCert, &cfg.TLSKey} {
			if *file != "" {
				*file, err = filepath.Abs(*file)
				if err != nil {
					return err
				}
			}
		}
	case "open", "status", "local-reset-token", "framework-list", "remote-disable", "remote-reset-token", "remote-status":
		if len(args) != 0 {
			return usage
		}
	default:
		return usage
	}
	return (ctl.Client{Path: p.ControlSocketPath}).Call(ctx, op, in, os.Stdout)
}

func flags(name string) *flag.FlagSet {
	f := flag.NewFlagSet(name, flag.ContinueOnError)
	f.SetOutput(io.Discard)
	return f
}

func waitReady(parent context.Context, args []string, tr http.RoundTripper) error {
	f := flags("wait-ready")
	host := f.String("host", "", "探测地址")
	port := f.Int("port", 0, "端口")
	pid := f.Int("main-pid", 0, "主进程号")
	seconds := f.Int("timeout", 180, "超时秒数")
	if f.Parse(args) != nil || *host == "" || *port <= 0 || *pid <= 0 || *seconds <= 0 || f.NArg() != 0 {
		return usage
	}
	url := "http://" + net.JoinHostPort(*host, strconv.Itoa(*port)) + "/health"
	ctx, cancel := context.WithTimeout(parent, time.Duration(*seconds)*time.Second)
	defer cancel()
	tick := time.NewTicker(200 * time.Millisecond)
	defer tick.Stop()
	for {
		if err := ctx.Err(); err != nil {
			return err
		}
		if syscall.Kill(*pid, 0) != nil {
			return errors.New("生产实例主进程已退出")
		}
		probe, stop := context.WithTimeout(ctx, 10*time.Second)
		req, err := http.NewRequestWithContext(probe, "GET", url, nil)
		if err != nil {
			stop()
			return usage
		}
		res, err := tr.RoundTrip(req)
		if err == nil {
			res.Body.Close()
		}
		stop()
		if err == nil && res.StatusCode == 200 && syscall.Kill(*pid, 0) == nil {
			return nil
		}
		select {
		case <-ctx.Done():
			return errors.New("等待生产实例就绪超时")
		case <-tick.C:
		}
	}
}
