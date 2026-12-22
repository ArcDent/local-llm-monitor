package auth

import (
	"regexp"
	"strings"
)

const credentialName = `(?:[\w.-]*(?:api[_ -]?key|password|secret|(?:auth|access)[_-]?token|bearer)[\w.-]*|[\w.-]*token|-*hft)`

var (
	sensitiveName = regexp.MustCompile(`^` + credentialName + `$`)
	bearer        = regexp.MustCompile(`(?i)\bBearer[ \t]+[^\s"']+`)
	// systemd 会把整个环境赋值括在引号里，值本身可能包含空格。
	assignment = regexp.MustCompile(`(?i)("` + credentialName + `=)(?:\\.|[^"\\\n])*"`)
	credential = regexp.MustCompile(`(?i)((?:^|[^\w.-])` + credentialName + `["']?(?:[ \t]*[:=][ \t]*|[ \t]+))("(?:\\.|[^"\\\n])*"|'[^'\n]*'|[^\s"']+)`)
)

// IsSensitiveName 判断参数名或环境变量名是否指向凭证。
func IsSensitiveName(name string) bool {
	name = strings.TrimLeft(strings.TrimSpace(name), "-")
	name = strings.ReplaceAll(strings.ToLower(name), "_", "-")
	return sensitiveName.MatchString(name)
}

// 写入任务日志和返回配置差异时使用相同的脱敏规则。
func ScrubText(s string) string {
	s = bearer.ReplaceAllString(s, "Bearer [已隐藏]")
	s = assignment.ReplaceAllString(s, `${1}[已隐藏]"`)
	return credential.ReplaceAllString(s, "${1}[已隐藏]")
}
