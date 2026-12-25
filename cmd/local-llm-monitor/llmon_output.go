package main

import (
	"fmt"
	"strings"
	"time"
	"unicode"
)

func (r record) str(k string) string   { v, _ := r[k].(string); return v }
func (r record) child(k string) record { v, _ := r[k].(map[string]any); return v }
func (r record) rows(k string) []record {
	items, _ := r[k].([]any)
	rows := make([]record, 0, len(items))
	for _, v := range items {
		rows = append(rows, v.(map[string]any))
	}
	return rows
}

var labels = map[string]map[string]string{
	"state": {"starting": "加载中", "running": "运行中", "stopped": "已停止", "failed": "启动失败", "disconnected": "连接断开", "unavailable": "状态读取失败",
		"ready": "可用", "loading": "加载中", "off": "已关闭", "listening": "监听中", "waiting": "等待中", "error": "出错"},
	"scope": {"read": "只读", "operate": "看和启停", "full": "完全"},
	"kind":  {"local": "本机", "tailscale": "Tailscale", "lan": "局域网", "instance": "生产实例", "host": "本机", "gpu": "显卡", "download": "下载", "prepare": "准备模型", "takeover": "接管", "restore": "恢复", "adopt": "接过地址"},
	"task":  {"queued": "排队中", "running": "运行中", "rolling_back": "正在回滚", "done": "已完成", "failed": "失败", "cancelled": "已取消", "rolled_back": "已回滚", "interrupted": "已中断"},
}

func (r record) cell(k string) string {
	switch v := r[k].(type) {
	case string:
		if s := labels[k][v]; s != "" {
			return s
		}
		if v != "" {
			return v
		}
	case []any:
		var list []string
		for _, s := range v {
			list = append(list, fmt.Sprint(s))
		}
		if len(list) > 0 {
			return strings.Join(list, ", ")
		}
	case float64:
		switch {
		case k == "ts" || strings.HasSuffix(k, "_at"):
			if v > 0 {
				return time.UnixMilli(int64(v)).Local().Format(time.DateTime)
			}
		case strings.HasSuffix(k, "_bytes"):
			return fmt.Sprintf("%.2f GiB", v/(1<<30))
		case strings.HasSuffix(k, "_ratio") || strings.HasSuffix(k, "utilization"):
			return fmt.Sprintf("%.1f%%", v*100)
		default:
			return strings.TrimSuffix(strings.TrimRight(fmt.Sprintf("%.2f", v), "0"), ".")
		}
	case bool:
		if v {
			return "是"
		}
		return "否"
	}
	return "-"
}

func width(s string) int {
	n := 0
	for _, r := range s {
		n++
		if unicode.Is(unicode.Han, r) || r >= 0x3000 && r <= 0x303f || r >= 0xff01 && r <= 0xff60 {
			n++
		}
	}
	return n
}

func table(rows [][]string) {
	widths := make([]int, len(rows[0]))
	for _, row := range rows {
		for j, v := range row {
			widths[j] = max(widths[j], width(v))
		}
	}
	for _, row := range rows {
		for j, v := range row[:len(row)-1] {
			fmt.Print(v, strings.Repeat(" ", widths[j]+2-width(v)))
		}
		fmt.Println(row[len(row)-1])
	}
}

func grid(items []record, headings, fields string) {
	rows := [][]string{strings.Fields(headings)}
	keys := strings.Fields(fields)
	for _, item := range items {
		var row []string
		for _, key := range keys {
			row = append(row, item.cell(key))
		}
		rows = append(rows, row)
	}
	table(rows)
}

func details(r record, headings, fields string) {
	var rows [][]string
	keys := strings.Fields(fields)
	for j, title := range strings.Fields(headings) {
		rows = append(rows, []string{title, r.cell(keys[j])})
	}
	table(rows)
}

func printInfo(r record) {
	table([][]string{{"本机", r.cell("hostname")}, {"程序版本", r.cell("version")}, {"管理 API 版本", r.cell("api_version")}})
}
func printHost(r record) {
	details(r, "处理器 线程数 内存", "cpu_model cpu_threads memory_bytes")
	grid(r.rows("gpus"), "显卡 名称 驱动 已用显存 总显存", "index name driver_version used_vram_bytes total_vram_bytes")
}
func printLatest(r record) {
	mem := r.child("memory")
	table([][]string{{"采样时间", r.cell("ts")}, {"处理器使用率", r.cell("cpu_utilization")}, {"已用内存", mem.cell("used_bytes")}, {"总内存", mem.cell("total_bytes")}})
	grid(r.rows("gpus"), "显卡 名称 已用显存 总显存 使用率 功耗(W) 温度(℃)", "index name used_vram_bytes total_vram_bytes utilization power_watts temperature_c")
	grid(r.rows("instances"), "生产实例 生成吞吐 提示处理吞吐 处理中 排队 首token延迟(ms) token间隔(ms) KV缓存占用 显存 内存 处理器核数", "name generation_tps prompt_tps requests_processing requests_queued ttft_ms itl_ms kv_cache_ratio vram_bytes memory_bytes cpu_cores")
}
func printRange(r record) {
	rows := [][]string{{"类型", "编号", "指标", "采样时间", "值"}}
	for _, series := range r.rows("series") {
		metric := series.str("metric")
		points, _ := series["points"].([]any)
		for _, p := range points {
			pair := p.([]any)
			v := record{"ts": pair[0], metric: pair[1]}
			rows = append(rows, []string{series.cell("kind"), series.cell("id"), metric, v.cell("ts"), v.cell(metric)})
		}
	}
	table(rows)
}
func printBreakdown(r record) {
	grid(r.rows("instances"), "生产实例 内存 显存", "name memory_bytes vram_bytes")
	details(r, "其他程序内存 其他程序显存 空闲内存 空闲显存", "other_memory_bytes other_vram_bytes free_memory_bytes free_vram_bytes")
}
func printFrameworks(r record) {
	items := r.rows("frameworks")
	for _, v := range items {
		if v["state"] == "failed" {
			v["state"] = "探测失败"
		}
	}
	grid(items, "编号 框架 框架版本 安装方式 状态 问题", "id framework version install_kind state problem")
}
func printEntry(r record) {
	details(r, "已开启 状态 原因 统一端口 正在转发的请求数", "enabled state reason listen active")
	grid(r.rows("models"), "模型标识 生产实例 编号 状态", "model_id instance_name instance_id state")
}
func taskState(r record) string { return labels["task"][r.str("state")] }
func printTasks(r record) {
	items := r.rows("tasks")
	for _, item := range items {
		item["task"] = item["state"]
	}
	grid(items, "任务编号 任务 状态 进度 已完成 总大小", "id title task step done_bytes total_bytes")
}
func printTask(r record) {
	r["task"] = r["state"]
	details(r, "任务编号 类型 任务 状态 进度 已完成 总大小 创建时间 结束时间 错误", "id kind title task step done_bytes total_bytes created_at finished_at error")
}
func printSettings(r record) {
	cfg := r.child("config")
	table([][]string{{"管理 API 已开启", cfg.cell("enabled")}, {"端口", cfg.cell("port")}, {"地址", cfg.cell("addresses")}})
	grid(r.rows("listeners"), "监听地址 状态 原因", "address state reason")
	grid(r.rows("candidates"), "可选地址 类型 网卡", "address kind device")
}
func printKeys(r record) {
	grid(r.rows("keys"), "编号 名字 权限 域名 创建时间 最近使用 来源", "id name scope domains created_at last_used_at last_used_from")
}
