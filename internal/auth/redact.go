package auth

import (
	"regexp"
	"strings"
)

const credentialName = `(?:[\w.-]*(?:api[_ -]?key|password|secret|(?:auth|access)[_-]?token|bearer)[\w.-]*|[\w.-]*token|-*hft)`
const proxyKey = `\b(?:https?|all)_proxy=[ \t]*`

// systemd 续行会跳过中间的整行注释，差异文本中的每一行还可能带有增删标记。
const continuation = `\\\r?\n(?:[+-]?[ \t]*[#;][^\n]*\n)*[+-]?[ \t]*`
const doubleBody = `(?:` + continuation + `|\\.|[^"\\\n])*`
const singleBody = `(?:` + continuation + `|\\.|[^'\\\n])*`
const quotedValue = `"` + doubleBody + `"|'` + singleBody + `'|\\"[^"\n]*\\"`

const listItem = quotedValue + `|\[(?:` + quotedValue + `|[^\]\r\n])*\]|\((?:` + quotedValue + `|[^)\r\n])*\)`
const listValue = `(?:\[(?:` + listItem + `|[^\]\r\n])*\]?|\((?:` + listItem + `|[^)\r\n])*\)?)[^\s"',)\]}]*`
const proxyUser = `(?:[ \t]*` + continuation + `|[^\s"])+@`

var (
	sensitiveName   = regexp.MustCompile(`^` + credentialName + `$`)
	urlUser         = regexp.MustCompile(`://[^\s/?#"<>]+@`)
	proxyAssignment = regexp.MustCompile(`(?i)"` + proxyKey + doubleBody + `"|'` + proxyKey + singleBody + `'|` + proxyKey + `(?:` + quotedValue + `|` + proxyUser + `)`)
	proxyPrefix     = regexp.MustCompile(`(?i)^["']?` + proxyKey + `["']?(?:[a-z][a-z0-9+.-]*://)?`)
	nextProxy       = regexp.MustCompile(`(?i)` + continuation + `(` + proxyKey + `)`)
	// 先替换 Bearer 时要保留行尾反斜杠，否则后面无法识别跨行的引号。
	bearer = regexp.MustCompile(`(?i)\bBearer[ \t]+[^\s"']*[^\s"'\\]`)
	// systemd 会把整个环境赋值括在引号里，值本身可能包含空格。
	assignment       = regexp.MustCompile(`(?i)"(` + credentialName + `)=(` + doubleBody + `)"`)
	singleAssignment = regexp.MustCompile(`(?i)'(` + credentialName + `)=(` + singleBody + `)'`)
	credential       = regexp.MustCompile(`(?i)(?:^|[^\w.-])(` + credentialName + `)(?:\\?["'])?(?:[ \t]*[:=][ \t]*|[ \t]+|` + continuation + `)(?:` + continuation + `)*(` + listValue + `|` + quotedValue + `|[^\s"']+)`)
)

// IsSensitiveName 判断参数名或环境变量名是否指向凭证。
func IsSensitiveName(name string) bool {
	name = strings.TrimSpace(name)
	flag := strings.HasPrefix(name, "--")
	name = strings.ReplaceAll(strings.ToLower(strings.TrimLeft(name, "-")), "_", "-")
	if flag {
		switch name {
		case "bucket-time-to-first-token", "tail-role-token", "stream-token", "turn-token", "kt-max-deferred-experts-per-token":
			return false
		}
	}
	return sensitiveName.MatchString(name)
}

func IsSensitiveEnv(key, value string) bool {
	switch strings.ToUpper(key) {
	case "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY":
		return strings.Contains(value, "@")
	}
	return IsSensitiveName(key)
}

func scrubProxy(pair string) string {
	if at := strings.LastIndexByte(pair, '@'); at >= 0 {
		return proxyPrefix.FindString(pair) + "[已隐藏]" + pair[at:]
	}
	return pair
}

// 写入任务日志和返回配置差异时使用相同的脱敏规则。
func ScrubText(s string) string {
	s = proxyAssignment.ReplaceAllStringFunc(s, func(pair string) string {
		// 只有无引号的匹配止于 @，其续行可能另起一项代理赋值。
		if !strings.HasSuffix(pair, "@") || !strings.Contains(pair, "\n") {
			return scrubProxy(pair)
		}
		var b strings.Builder
		start := 0
		for _, match := range nextProxy.FindAllStringSubmatchIndex(pair, -1) {
			b.WriteString(scrubProxy(pair[start:match[0]]))
			b.WriteString(pair[match[0]:match[2]])
			start = match[2]
		}
		b.WriteString(scrubProxy(pair[start:]))
		return b.String()
	})
	s = urlUser.ReplaceAllString(s, "://[已隐藏]@")
	s = bearer.ReplaceAllString(s, "Bearer [已隐藏]")
	for _, pattern := range []*regexp.Regexp{assignment, singleAssignment, credential} {
		var b strings.Builder
		for {
			match := pattern.FindStringSubmatchIndex(s)
			if match == nil {
				break
			}
			if !IsSensitiveName(s[match[2]:match[3]]) {
				// 普通开关后面可能紧跟 --hf-token，不能把它当作开关的值跳过。
				b.WriteString(s[:match[3]])
				s = s[match[3]:]
				continue
			}
			b.WriteString(s[:match[4]])
			b.WriteString("[已隐藏]")
			s = s[match[5]:]
		}
		if b.Len() != 0 {
			b.WriteString(s)
			s = b.String()
		}
	}
	return s
}
