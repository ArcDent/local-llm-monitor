package auth

import (
	"regexp"
	"strings"
)

const credentialName = `(?:[\w.-]*(?:api[_ -]?key|password|secret|(?:auth|access)[_-]?token|bearer)[\w.-]*|[\w.-]*token|-*hft)`
const quotedValue = `"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|\\"[^"\n]*\\"`
const listItem = quotedValue + `|\[(?:` + quotedValue + `|[^\]\r\n])*\]|\((?:` + quotedValue + `|[^)\r\n])*\)`
const listValue = `(?:\[(?:` + listItem + `|[^\]\r\n])*\]?|\((?:` + listItem + `|[^)\r\n])*\)?)[^\s"',)\]}]*`

var (
	sensitiveName = regexp.MustCompile(`^` + credentialName + `$`)
	urlUser       = regexp.MustCompile(`://[^\s/?#"<>]+@`)
	bearer        = regexp.MustCompile(`(?i)\bBearer[ \t]+[^\s"']+`)
	// systemd 会把整个环境赋值括在引号里，值本身可能包含空格。
	assignment = regexp.MustCompile(`(?i)"(` + credentialName + `)=((?:\\.|[^"\\\n])*)"`)
	credential = regexp.MustCompile(`(?i)(?:^|[^\w.-])(` + credentialName + `)(?:\\?["'])?(?:[ \t]*[:=][ \t]*|[ \t]+)(` + listValue + `|` + quotedValue + `|[^\s"']+)`)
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

// 写入任务日志和返回配置差异时使用相同的脱敏规则。
func ScrubText(s string) string {
	s = urlUser.ReplaceAllString(s, "://[已隐藏]@")
	s = bearer.ReplaceAllString(s, "Bearer [已隐藏]")
	for _, pattern := range []*regexp.Regexp{assignment, credential} {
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
