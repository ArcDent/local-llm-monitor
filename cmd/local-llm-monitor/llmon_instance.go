package main

import (
	"context"
	"errors"
	"fmt"
	"os"
	"slices"
	"strings"
	"time"
)

func (r record) label() string {
	name, display := r.str("name"), r.str("display_name")
	if display != "" && display != name {
		return display + "（" + name + "）"
	}
	return name
}

func (c *cli) metrics() (map[string]record, error) {
	r, err := c.get("/api/v1/metrics/latest")
	if err == errCanceled {
		return nil, err
	}
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		return nil, nil
	}
	result := map[string]record{}
	for _, item := range r.rows("instances") {
		result[item.str("id")] = item
	}
	return result, nil
}

func listInstances(c *cli) error {
	r, err := c.get("/api/v1/instances")
	if err != nil {
		return err
	}
	if c.json {
		return r.writeJSON()
	}
	items := r.rows("instances")
	if len(items) > 0 {
		metrics, err := c.metrics()
		if err != nil {
			return err
		}
		for _, i := range items {
			i["label"] = i.label()
			i["vram_bytes"] = metrics[i.str("id")]["vram_bytes"]
		}
	}
	grid(items, "名称 状态 框架 直连地址 模型标识 显存", "label state framework address model_ids vram_bytes")
	return nil
}

func (r record) failure() string {
	f := r.child("failure")
	text := r.str("reason")
	if summary := f.str("summary"); summary != "" && summary != text {
		text = strings.TrimSpace(text + " " + summary)
	}
	if tail := strings.TrimRight(f.str("log_tail"), "\n"); tail != "" {
		lines := strings.Split(tail, "\n")
		text += "\n日志末尾\n" + strings.Join(lines[max(0, len(lines)-20):], "\n")
	}
	return text
}

func printInstance(r record) {
	r["label"] = r.label()
	headings := "名称 编号 状态 框架 框架版本 模型权重 直连地址 需要密钥 模型标识 开机自启 配置修订 修订编号 等待重启生效 启动批次 启动时间 重启次数 需要核对 反复崩溃 端口被占 启动提示 下次启动限制"
	fields := "label id state framework framework_version model address requires_key model_ids autostart revision current_revision_id revision_pending invocation_id started_at restarts needs_review crash_loop port_in_use start_warning next_start_blocked_reason"
	if text := r.failure(); text != "" {
		r["diagnosis"] = text
		headings += " 原因"
		fields += " diagnosis"
	}
	details(r, headings, fields)
}

func (c *cli) confirmInstance(r record, action string) error {
	if c.yes {
		return nil
	}
	verb := map[string]string{"stop": "停止", "restart": "重启"}[action]
	metrics, err := c.metrics()
	if err != nil {
		return err
	}
	m := metrics[r.str("id")]
	if n, ok := m["requests_processing"].(float64); ok && n > 0 {
		return c.confirm(fmt.Sprintf("%s 正在处理 %.0f 个请求，%s会中断它们。", r.label(), n, verb))
	}
	return c.confirm(fmt.Sprintf("%s生产实例 %s 会中断发给它的请求。", verb, r.label()))
}

func changeInstance(c *cli) error {
	action := strings.TrimPrefix(c.op, "instance ")
	body := record{}
	var before record
	if action != "start" {
		r, err := c.get(instancePath)
		if err != nil {
			return err
		}
		if err = c.confirmInstance(r.record, action); err != nil {
			return err
		}
		body["invocation_id"] = r.str("invocation_id")
		before = r.record
	}
	wait := action != "stop" && !c.noWait
	r, err := c.postInstance(instancePath+"/"+action, body, before, wait)
	if err != nil {
		return err
	}
	if !wait {
		if action != "stop" && r.str("state") == "failed" {
			return fmt.Errorf("%s 启动失败\n%s", c.id, r.failure())
		}
		fmt.Println(c.id, r.cell("state"))
	}
	return nil
}

func (c *cli) postInstance(path string, body, before record, wait bool) (response, error) {
	if wait || c.timeout > 0 {
		if c.timeout == 0 {
			c.timeout = 20 * time.Minute
		}
		var cancel context.CancelFunc
		c.ctx, cancel = context.WithTimeout(c.ctx, c.timeout)
		defer cancel()
	}
	r, err := c.call("POST", path, body)
	if err == nil && wait {
		err = c.waitInstance(&r, before)
	}
	if c.ctx.Err() == context.DeadlineExceeded {
		return r, cliError{5, "等待超时，操作可能还在进行，请用 llmon show " + c.id + " 查看"}
	}
	return r, err
}

func (c *cli) waitInstance(r *response, before record) error {
	var err error
	start := time.Now()
	tick := time.NewTicker(time.Second)
	defer tick.Stop()
	tty := terminal(os.Stderr)
	if tty {
		defer fmt.Fprintln(os.Stderr)
	}
	previous := ""
	for {
		state := r.cell("state")
		// 接受重启请求后，旧进程可能还在提供服务。
		sameBatch := r.str("invocation_id") == before.str("invocation_id")
		old := before["state"] == "running" && (r.str("invocation_id") == "" || sameBatch)
		if old && r.str("state") == "running" {
			if warning := r.str("start_warning"); sameBatch && warning != "" && warning != before.str("start_warning") {
				return errors.New(warning)
			}
			state = "重启中"
		}
		if tty {
			fmt.Fprintf(os.Stderr, "\r%s %s，已等 %d 秒      ", c.id, state, int(time.Since(start).Seconds()))
		} else if state != previous {
			fmt.Fprintln(os.Stderr, c.id, state)
		}
		previous = state
		switch {
		case r.str("state") == "running" && !old:
			return nil
		case r.str("state") == "stopped":
			return fmt.Errorf("%s 已停止，没有启动完成", c.id)
		case r.str("state") == "failed":
			if _, ok := r.record["failure"]; !ok {
				*r, err = c.get(instancePath)
				if err != nil {
					return err
				}
			}
			return errors.New(r.failure())
		}
		select {
		case <-c.ctx.Done():
		case <-tick.C:
			*r, err = c.get(instancePath)
		}
		if c.ctx.Err() != nil {
			return fmt.Errorf("已停止等待，没有取消。继续查看请运行 llmon show %s", c.id)
		}
		if err != nil {
			return err
		}
	}
}

func logs(c *cli) error {
	var previous []any
	var batch string
	for {
		r, err := c.get(fmt.Sprintf("%s/logs?lines=%d&invocation=current", instancePath, c.lines))
		if c.follow && err == errCanceled {
			return nil
		}
		if err != nil {
			return err
		}
		lines, _ := r.record["lines"].([]any)
		if batch != r.str("invocation_id") {
			previous = nil
		}
		// 日志接口每次返回末尾的一段，跨启动批次时不能沿用上次的位置。
		overlap := min(len(previous), len(lines))
		for overlap > 0 && !slices.Equal(previous[len(previous)-overlap:], lines[:overlap]) {
			overlap--
		}
		if c.json {
			if previous == nil || overlap < len(lines) {
				if err := r.writeJSON(); err != nil {
					return err
				}
			}
		} else {
			for _, line := range lines[overlap:] {
				fmt.Println(line)
			}
		}
		if !c.follow {
			return nil
		}
		batch, previous = r.str("invocation_id"), lines
		select {
		case <-c.ctx.Done():
			return nil
		case <-time.After(time.Second):
		}
	}
}
