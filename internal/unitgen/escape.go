package unitgen

import (
	"fmt"
	"regexp"
	"strings"
)

var (
	envKey      = regexp.MustCompile(`^[A-Za-z_][A-Za-z0-9_]*$`)
	unitEscapes = strings.NewReplacer(`\`, `\\`, `"`, `\"`, `%`, `%%`, "\t", `\t`)
)

func checkText(s string) error {
	for i := 0; i < len(s); i++ {
		if c := s[i]; c < 0x20 && c != '\t' || c == 0x7f {
			return fmt.Errorf("第 %d 字节含控制字符 0x%02x", i+1, c)
		}
	}
	return nil
}

func quoteValue(s string) string { return `"` + unitEscapes.Replace(s) + `"` }

func execWord(arg string) (string, error) {
	if err := checkText(arg); err != nil {
		return "", fmt.Errorf("ExecStart 参数: %w", err)
	}
	return strings.ReplaceAll(arg, "$", "$$"), nil
}

func QuoteExecArg(arg string) (string, error) {
	word, err := execWord(arg)
	if err != nil {
		return "", err
	}
	return quoteValue(word), nil
}

// FormatExecStart 返回 ExecStart= 右侧的值。
func FormatExecStart(binary string, args []string) (string, error) {
	argv, err := ExpectedDBusArgv(binary, args)
	if err != nil {
		return "", err
	}
	for i := range argv {
		argv[i] = quoteValue(argv[i])
	}
	return strings.Join(argv, " "), nil
}

// FormatEnvironment 返回 Environment= 右侧的赋值。systemd 不在这里展开美元符号。
func FormatEnvironment(key, value string) (string, error) {
	if !envKey.MatchString(key) {
		return "", fmt.Errorf("Environment 变量名 %q 不合法", key)
	}
	if err := checkText(value); err != nil {
		return "", fmt.Errorf("Environment %s: %w", key, err)
	}
	return quoteValue(key + "=" + value), nil
}

// ExpectedDBusArgv 对应 systemd 解析引号和说明符后、执行时展开环境变量前的参数。
func ExpectedDBusArgv(binary string, args []string) ([]string, error) {
	argv := append([]string{binary}, args...)
	for i, s := range argv {
		word, err := execWord(s)
		if err != nil {
			return nil, fmt.Errorf("argv[%d]: %w", i, err)
		}
		argv[i] = word
	}
	return argv, nil
}

func ComparePreStart(expectedDBus, actualDBus []string) error {
	return compareArgv("D-Bus ExecStart", expectedDBus, actualDBus)
}

func CompareRuntimeCmdline(expectedRaw, actualCmdline []string) error {
	return compareArgv("/proc cmdline", expectedRaw, actualCmdline)
}

func compareArgv(stage string, want, got []string) error {
	if len(want) != len(got) {
		return fmt.Errorf("%s 参数数量不符，预期 %d，实际 %d", stage, len(want), len(got))
	}
	for i, v := range want {
		if v != got[i] {
			return fmt.Errorf("%s argv[%d] 不符，预期 %q，实际 %q", stage, i, v, got[i])
		}
	}
	return nil
}
