package main

import (
	"context"

	"local-llm-monitor/internal/forward"
	"local-llm-monitor/internal/platform"
	"local-llm-monitor/internal/systemd"
)

func runForward(ctx context.Context, p platform.Paths) error {
	// 握手期间响应退出信号，排空请求期间仍要查询生产实例状态。
	conn, cancel := context.WithCancel(context.WithoutCancel(ctx))
	defer cancel()
	stop := context.AfterFunc(ctx, cancel)
	m, err := systemd.NewManager(conn)
	stop()
	if err != nil {
		return err
	}
	defer m.Close()
	return forward.Run(ctx, forward.Options{Paths: forward.NewPaths(p.DataDir, p.RuntimeDir), Version: version, Units: m})
}
