package main

import (
	"context"
	"errors"
	"fmt"
	"net/url"
	"os"
	"time"
)

func columns(list, headings, fields string) func(record) {
	return func(r record) { grid(r.rows(list), headings, fields) }
}

func printVersion(r record) {
	printFrameworks(record{"frameworks": []any{map[string]any(r)}})
	if _, ok := r["params"]; ok {
		details(r, "程序路径 安装位置", "binary_path install_root")
		grid(r.rows("params"), "参数 类型 可选值 多值 可重复 可编辑 说明", "flag type values multiple repeatable editable description")
	} else {
		details(r, "新增参数 移除参数", "added_flags removed_flags")
	}
}

func frameworksCLI(c *cli) error {
	const path = "/api/v1/frameworks/"
	framework := "?framework=" + url.QueryEscape(c.id)
	switch c.op {
	case "framework refresh":
		return c.request("POST", path+"{id}/refresh", record{"force": false}, printVersion)
	case "framework installed":
		return c.request("GET", path+"installed"+framework, nil, columns("candidates", "框架 框架版本 安装方式 程序路径 安装位置", "framework version install_kind binary_path install_root"))
	case "framework releases":
		return c.request("GET", path+"releases"+framework, nil, columns("releases", "框架版本 推荐 可安装 发布时间 问题", "tag recommended installable published_at unavailable_reason"))
	}
	body := record{"framework": c.id}
	switch c.id {
	case "llama.cpp":
		r, err := c.get(path + "releases" + framework)
		if err != nil {
			return err
		}
		body["tag"] = c.name
		for _, release := range r.rows("releases") {
			if release["tag"] != c.name {
				continue
			}
			for _, a := range release.rows("assets") {
				if a["installable"] == true && (body["asset_id"] == nil || a["recommended"] == true) {
					body["asset_id"] = a["id"]
				}
			}
		}
		if body["asset_id"] == nil {
			return fmt.Errorf("%s 没有可安装的包，请运行 llmon framework releases llama.cpp 查看版本", c.name)
		}
	case "strata":
		body["tag"] = c.name
	default:
		body["version"] = c.name
	}
	return c.track(c.call("POST", path+"downloads", body))
}

func modelsCLI(c *cli) error {
	switch c.op {
	case "model recommend":
		return c.request("POST", "/api/v1/models/recommend", c.patch, func(r record) {
			if reason := r.str("ineligible_reason"); reason != "" {
				fmt.Println(reason)
				return
			}
			tiers := r.rows("tiers")
			for _, t := range tiers {
				t["vram_bytes"], t["memory_bytes"] = t.child("usage")["vram_total_bytes"], t.child("usage")["ram_total_bytes"]
			}
			grid(tiers, "档位 上下文 并发 显存 内存 放得下 问题", "label context_length concurrency vram_bytes memory_bytes fit unavailable_reason")
		})
	case "strata prepare":
		c.patch["mirror"] = "official"
		return c.track(c.call("POST", "/api/v1/strata/prepare", c.patch))
	}
	r, err := c.get("/api/v1/frameworks")
	if err != nil {
		return err
	}
	for _, v := range r.rows("frameworks") {
		if v["framework"] != "strata" || v["state"] != "ready" {
			continue
		}
		if c.op == "strata scan" {
			return c.request("POST", "/api/v1/strata/scan", record{"framework_version_id": v["id"], "path": c.id}, func(r record) {
				grid(r.rows("builds"), "系列 规格 名称 权重齐全 还需下载", "family model title ready download_bytes")
				grid(r.rows("unsupported"), "路径 问题", "path reason")
			})
		}
		return c.request("GET", "/api/v1/strata/models?framework_version_id="+url.QueryEscape(v.str("id")), nil, func(r record) {
			var models []record
			for _, family := range r.rows("families") {
				for _, m := range family.rows("models") {
					m["family"] = family["id"]
					models = append(models, m)
				}
			}
			grid(models, "系列 规格 下载大小 显存 内存", "family id download_bytes vram_bytes ram_bytes")
			grid(r.rows("prepared"), "系列 规格 模型配置", "family model config_path")
		})
	}
	return fmt.Errorf("没有可用的 Strata 框架版本，请运行 llmon framework ls 查看")
}

func previewText(r record) string {
	cfg := r.child("config")
	text := fmt.Sprintf("生产实例 %s，模型权重 %s，直连地址 %s:%s\n", cfg.cell("name"), cfg.cell("model_path"), cfg.cell("listen_host"), cfg.cell("listen_port"))
	for _, d := range r.rows("differences") {
		text += fmt.Sprintf("%s 预期 %s，实际 %s\n", d.cell("flag"), d.cell("expected"), d.cell("actual"))
	}
	return text + "无法切换的原因：" + r.cell("blockers") + "\n忽略的设置：" + r.cell("ignored") + "\n"
}

func operate(c *cli) error {
	const forward = "/api/v1/forward"
	const tasks = "/api/v1/tasks/{id}/"
	var body record
	var path, warning string
	switch c.op {
	case "takeover preview", "takeover switch":
		r, err := c.call("POST", "/api/v1/takeover/preview", record{"unit_name": c.id})
		if err != nil {
			return err
		}
		if c.op == "takeover preview" {
			return c.output(r, func(r record) { fmt.Print(previewText(r)) })
		}
		fmt.Fprint(os.Stderr, previewText(r.record))
		path, body = "/api/v1/takeover/switch", record{"preview_id": r.str("preview_id"), "accept_differences": true}
		warning = "将接受以上差异，停止 " + c.id + " 并启动生产实例，正在处理的请求会中断。"
	case "takeover restore":
		return c.track(c.call("POST", "/api/v1/takeover/restore", record{"task_id": c.id}))
	case "entry adopt":
		r, err := c.get(instancePath)
		if err != nil {
			return err
		}
		ids := c.changedList(r.record, "model_ids")
		if len(ids) == 0 {
			ids = []any{r.str("name")}
		}
		path, body = forward+"/adopt", record{"instance": r.str("id"), "base_revision_id": r.str("current_revision_id"), "model_ids": ids}
		warning = fmt.Sprintf("统一端口将改用 %s，原地址停用。%s 会重启并中断请求。模型标识为 %v，接过后必须带密钥，沿用的密钥能调用统一端口上的全部模型。", r.str("address"), r.label(), ids)
	case "entry enable":
		if c.patch["listen"] == nil {
			r, err := c.get(forward)
			if err != nil {
				return err
			}
			if r.str("listen") == "" {
				if r.str("suggested_listen") == "" {
					return cliError{2, "没有可用的建议地址，请用 --listen 指定地址和端口"}
				}
				c.patch["listen"] = r.str("suggested_listen")
			}
		}
		c.patch["enabled"] = true
		return c.waitEntry("PUT", forward, c.patch)
	case "entry disable":
		return c.request("PUT", forward, record{"enabled": false}, printEntry)
	case "entry restart":
		return c.waitEntry("POST", forward+"/restart", nil)
	case "task cancel":
		return c.request("POST", tasks+"cancel", nil, printTask)
	case "task retry":
		return c.track(c.call("POST", tasks+"retry", nil))
	case "gpu set":
		c.patch["id"] = c.id
		return c.request("PUT", "/api/v1/settings/gpus", c.patch, printGPUs)
	}
	if err := c.confirm(warning); err != nil {
		return err
	}
	return c.track(c.call("POST", path, body))
}

func (c *cli) waitEntry(method, path string, body record) error {
	var cancel context.CancelFunc
	c.ctx, cancel = context.WithTimeout(c.ctx, 2*time.Minute)
	defer cancel()
	r, err := c.call(method, path, body)
	for err == nil && r.str("state") != "listening" && r.str("state") != "error" {
		select {
		case <-c.ctx.Done():
		case <-time.After(time.Second):
			r, err = c.get("/api/v1/forward")
		}
		if c.ctx.Err() != nil {
			break
		}
	}
	if c.ctx.Err() == context.DeadlineExceeded {
		return cliError{5, "等待超时，操作可能还在进行，请用 llmon entry status 查看"}
	}
	if c.ctx.Err() != nil {
		return errors.New("已停止等待，没有取消。继续查看请运行 llmon entry status")
	}
	if err == nil {
		err = c.output(r, printEntry)
	}
	if err == nil && r.str("state") == "error" {
		return errors.New("统一端口启动失败")
	}
	return err
}

func printAlerts(r record) {
	items := append(r.rows("alerts"), r.rows("recent")...)
	for _, row := range items {
		row["started_at"] = row["since"]
	}
	details(r, "检查时间 数据完整", "checked_at complete")
	grid(items, "生产实例 开始时间 结束时间 异常", "instance_name started_at ended_at text")
}

var printGPUs = columns("gpus", "编号 备注 监控显卡", "id note monitored")
