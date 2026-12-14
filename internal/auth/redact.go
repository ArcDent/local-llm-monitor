package auth

import "regexp"

const credentialName = `(?:[\w.-]*(?:api[_ -]?key|password|secret|auth[_-]token|access[_-]token|bearer)[\w.-]*|[\w.-]*token|-hft)`

var (
	bearer = regexp.MustCompile(`(?i)\bBearer[ \t]+[^\s"']+`)
	// systemd 会把整个环境赋值括在引号里，值本身可能包含空格。
	assignment = regexp.MustCompile(`(?i)("` + credentialName + `=)(?:\\.|[^"\\\n])*"`)
	credential = regexp.MustCompile(`(?i)(` + credentialName + `["']?(?:[ \t]*[:=][ \t]*|[ \t]+))("(?:\\.|[^"\\\n])*"|'[^'\n]*'|[^\s"']+)`)
)

// 写入任务日志和返回配置差异时使用相同的脱敏规则。
func ScrubText(s string) string {
	s = bearer.ReplaceAllString(s, "Bearer [已隐藏]")
	s = assignment.ReplaceAllString(s, `${1}[已隐藏]"`)
	return credential.ReplaceAllString(s, "${1}[已隐藏]")
}
