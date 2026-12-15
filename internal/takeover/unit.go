package takeover

import (
	"fmt"
	"maps"
	"os"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"

	"local-llm-monitor/internal/unitgen"
)

var envWords = regexp.MustCompile(`(?:[^\s"'\\]|\\.|"(?:[^"\\]|\\.)*"|'[^']*')+`)

func staticUnitText(text string) (string, bool) {
	var b strings.Builder
	for i := 0; i < len(text); i++ {
		b.WriteByte(text[i])
		if text[i] != '%' || i+1 == len(text) {
			continue
		}
		next := text[i+1]
		if next == '%' {
			i++
		} else if 'a' <= next && next <= 'z' || 'A' <= next && next <= 'Z' || '0' <= next && next <= '9' {
			return text, false
		}
	}
	return b.String(), true
}

func (v *TakeoverPreview) auditUnit(p process, paths []string) (policyChanged bool) {
	fields := map[string][]string{}
	env := map[string]bool{}
	for _, path := range paths {
		if unitgen.IsVendorGlobalDropIn(path) {
			continue
		}
		data, err := os.ReadFile(path)
		if err != nil {
			v.Blockers = append(v.Blockers, "无法读取服务文件: "+path)
			continue
		}
		for line := range strings.SplitSeq(strings.ReplaceAll(string(data), "\\\n", " "), "\n") {
			line = strings.TrimSpace(line)
			if line == "" || strings.ContainsAny(line[:1], ";#[") {
				continue
			}
			key, val, ok := strings.Cut(line, "=")
			if !ok {
				v.Blockers = append(v.Blockers, "无法解析服务指令")
				continue
			}
			key = strings.TrimSpace(key)
			val = strings.TrimSpace(val)
			if key == "Environment" {
				if val == "" {
					clear(env)
				}
				for _, word := range envWords.FindAllString(val, -1) {
					name, value, ok := strings.Cut(strings.TrimLeft(word, `"'`), "=")
					if !ok {
						v.Blockers = append(v.Blockers, "Environment")
						continue
					}
					env[name] = strings.Trim(value, `"'`) != ""
				}
				continue
			}
			if val == "" {
				delete(fields, key)
			} else if key == "After" || key == "WantedBy" {
				fields[key] = append(fields[key], strings.Fields(val)...)
			} else if key == "Documentation" {
				fields[key] = append(fields[key], val)
			} else {
				fields[key] = []string{val}
			}
		}
	}
	// 已清空的开关不影响原服务，也不应传给禁止这类变量的实例配置校验。
	for _, rule := range unsupportedArgs {
		if !env[rule.env] && p.env[rule.env] == "" {
			delete(env, rule.env)
		}
	}
	for _, k := range slices.Sorted(maps.Keys(env)) {
		switch k {
		case "LD_LIBRARY_PATH", "LLAMA_MODELS_PRESET", "LLAMA_MODELS_DIR", "LLAMA_ARG_MODEL", "LLAMA_ARG_HOST", "LLAMA_ARG_PORT", "LLAMA_ARG_ALIAS", "LLAMA_ARG_API_KEY_FILE":
			continue
		}
		if strings.Contains(k, "API_KEY") || strings.Contains(k, "TOKEN") || strings.Contains(k, "PASSWORD") {
			v.Blockers = append(v.Blockers, "无法迁移敏感环境变量 "+k)
			continue
		}
		if val, ok := p.env[k]; ok {
			v.Config.Env = append(v.Config.Env, unitgen.EnvPair{Key: k, Value: val})
		} else {
			v.Blockers = append(v.Blockers, "缺少运行环境变量 "+k)
		}
	}
	v.checkUnsupportedEnv(p, env)
	policy := &v.Config.RestartPolicy
	for _, item := range []struct{ key, note string }{
		{"Restart", "原服务未设置 Restart，默认 Restart=no，托管后使用 Restart=on-failure"},
		{"StartLimitIntervalSec", "原服务沿用系统限制，托管后使用 StartLimitIntervalSec=300"},
		{"StartLimitBurst", "原服务沿用系统限制，托管后使用 StartLimitBurst=10"},
	} {
		if len(fields[item.key]) == 0 {
			policyChanged = true
			v.IgnoredDirectives = append(v.IgnoredDirectives, item.note)
		}
	}
	for _, key := range slices.Sorted(maps.Keys(fields)) {
		values := fields[key]
		val := values[0]
		valid := true
		switch key {
		case "WorkingDirectory", "ExecStart":
		case "Type":
			valid = val == "simple" || val == "exec"
		case "Description", "Documentation":
			for i, text := range values {
				literal, ok := staticUnitText(text)
				if !ok {
					v.Blockers = append(v.Blockers, key+" 含无法静态还原的 systemd 说明符，字面百分号请写成 %%")
				}
				values[i] = literal
			}
			if key == "Description" {
				v.Config.Description = values[0]
			} else {
				v.Config.Documentation = values
			}
		case "TimeoutStopFailureMode":
			switch val {
			case "terminate":
			case "abort", "kill":
				policyChanged = true
				v.IgnoredDirectives = append(v.IgnoredDirectives, fmt.Sprintf("原服务设置了 TimeoutStopFailureMode=%s，托管后沿用默认 terminate", val))
			default:
				valid = false
			}
		case "After":
			valid = !slices.ContainsFunc(values, func(word string) bool { return word != "network-online.target" })
		case "WantedBy":
			valid = !slices.ContainsFunc(values, func(word string) bool { return word != "default.target" })
		case "Restart":
			valid = val == "on-failure"
		case "UMask":
			policy.UMask = val
		case "RestartSec", "StartLimitIntervalSec", "TimeoutStopSec", "StartLimitBurst":
			n, err := strconv.Atoi(val)
			if err != nil && key != "StartLimitBurst" {
				d, e := time.ParseDuration(strings.ReplaceAll(val, "min", "m"))
				valid = e == nil && d%time.Second == 0
				n = int(d / time.Second)
			}
			valid = valid && n > 0
			switch key {
			case "RestartSec":
				policy.RestartSec = n
			case "StartLimitIntervalSec":
				policy.StartLimitIntervalSec = n
			case "StartLimitBurst":
				policy.StartLimitBurst = n
			case "TimeoutStopSec":
				policy.TimeoutStopSec = n
			}
		default:
			valid = false
		}
		if !valid {
			v.Blockers = append(v.Blockers, "托管模板不支持 "+key)
		}
	}
	return policyChanged
}
