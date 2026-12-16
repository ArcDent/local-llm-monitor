package unitgen

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"
)

type ManualEditReport struct {
	BodyMismatch, RecordMismatch bool
	DropInPaths                  []string
	Diff                         string
}

func (r ManualEditReport) HasEdits() bool {
	return r.BodyMismatch || r.RecordMismatch || len(r.DropInPaths) > 0
}

var headerPattern = regexp.MustCompile(`^(?:` + marker + `|# local-llm-monitor-managed) instance=(\S+) revision=([0-9]+) sha256=([0-9a-f]{64})$`)

// RewriteManagedAfter 只替换托管的前驱行，不重新生成启动命令。
func RewriteManagedAfter(existing []byte, newRev int, after []string) (content string, fullSHA256 string, bodySHA256 string, err error) {
	header, body, ok := strings.Cut(string(existing), "\n")
	fields := headerPattern.FindStringSubmatch(header)
	if !ok || fields == nil || fields[3] != digest(body) {
		return "", "", "", errors.New("托管单元头部或正文摘要不符")
	}
	if newRev < 1 {
		return "", "", "", errors.New("单元修订号必须为正数")
	}
	lines := strings.Split(body, "\n")
	inUnit, index := false, -1
	for i, line := range lines {
		if strings.HasPrefix(line, "[") {
			inUnit = line == "[Unit]"
		}
		if inUnit && strings.HasPrefix(line, "After=") {
			if index != -1 {
				return "", "", "", errors.New("托管单元有多行 After=")
			}
			index = i
		}
	}
	if index < 0 {
		return "", "", "", errors.New("托管单元缺少 After=")
	}
	value := strings.Join(append([]string{"network-online.target"}, after...), " ")
	if err := checkText(value); err != nil {
		return "", "", "", fmt.Errorf("After: %w", err)
	}
	if strings.HasSuffix(value, `\`) {
		return "", "", "", errors.New("After 不能以续行符结尾")
	}
	lines[index] = "After=" + literalPercent(value)
	body = strings.Join(lines, "\n")
	bodySHA256 = digest(body)
	prefix, _, _ := strings.Cut(header, " revision=")
	content = fmt.Sprintf("%s revision=%d sha256=%s\n%s", prefix, newRev, bodySHA256, body)
	return content, digest(content), bodySHA256, nil
}

func InitialUnitID(data []byte) string {
	header, body, ok := strings.Cut(string(data), "\n")
	match := headerPattern.FindStringSubmatch(header)
	if !ok || !strings.HasPrefix(header, marker) || match == nil || match[2] != "1" || match[3] != digest(body) {
		return ""
	}
	return match[1]
}

func InspectManualEdits(unitPath string, lastRev int, lastFullSHA string, dropInPaths []string) (ManualEditReport, error) {
	var report ManualEditReport
	var diff strings.Builder
	data, err := os.ReadFile(unitPath)
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return report, err
	}
	if err == nil {
		content := string(data)
		header, body, hasBody := strings.Cut(content, "\n")
		fields := headerPattern.FindStringSubmatch(header)
		var rev, recordedBody string
		if fields != nil {
			rev, recordedBody = fields[2], fields[3]
		}
		bodySHA, fullSHA := digest(body), digest(content)
		report.BodyMismatch = !hasBody || recordedBody != bodySHA
		report.RecordMismatch = rev != strconv.Itoa(lastRev) || fullSHA != lastFullSHA
		if report.HasEdits() {
			fmt.Fprintf(&diff, "--- %s (写入记录)\n+++ %s (当前主文件)\n", unitPath, unitPath)
			if report.RecordMismatch {
				fmt.Fprintf(&diff, "-revision=%d sha256=%s\n+revision=%s sha256=%s\n", lastRev, lastFullSHA, rev, fullSHA)
			}
			if report.BodyMismatch {
				fmt.Fprintf(&diff, "-首行正文 sha256=%s\n+实际正文 sha256=%s\n", recordedBody, bodySHA)
			}
			fmt.Fprintf(&diff, "当前主文件内容:\n%s\n", content)
		}
	} else if lastRev != 0 || lastFullSHA != "" {
		report.RecordMismatch = true
		fmt.Fprintf(&diff, "--- %s\n-revision=%d sha256=%s\n+主文件缺失\n", unitPath, lastRev, lastFullSHA)
	}

	var paths []string
	for _, p := range dropInPaths {
		if !IsVendorGlobalDropIn(p) {
			paths = append(paths, p)
		}
	}
	dir := unitPath + ".d"
	entries, err := os.ReadDir(dir)
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return ManualEditReport{}, err
	}
	for _, entry := range entries {
		if !entry.IsDir() && strings.HasSuffix(entry.Name(), ".conf") {
			paths = append(paths, filepath.Join(dir, entry.Name()))
		}
	}
	slices.Sort(paths)
	report.DropInPaths = slices.Compact(paths)
	for _, path := range report.DropInPaths {
		data, err := os.ReadFile(path)
		if err != nil && !errors.Is(err, os.ErrNotExist) {
			return ManualEditReport{}, err
		}
		fmt.Fprintf(&diff, "--- /dev/null\n+++ %s (drop-in)\n", path)
		if err != nil {
			diff.WriteString("+磁盘文件缺失，需核对 systemd 的生效配置\n")
		}
		writeLines(&diff, "+", strings.SplitAfter(string(data), "\n"))
	}
	report.Diff = diff.String()
	return report, nil
}

// DiffUnit 由保存方传入当前文件和待写入内容。数据库只保存摘要，无法从摘要还原上一版正文。
func DiffUnit(current, proposed string) string {
	if current == proposed {
		return ""
	}
	a, b := strings.SplitAfter(current, "\n"), strings.SplitAfter(proposed, "\n")
	var diff strings.Builder
	diff.WriteString("--- 当前主文件\n+++ 待写入主文件\n")
	line := 1
	// 修订号和摘要每次保存都会变，单独对比首行，不把中间未变的配置标成删改。
	if strings.HasPrefix(a[0], marker) && strings.HasPrefix(b[0], marker) && a[0] != b[0] {
		writeLines(&diff, "-", a[:1])
		writeLines(&diff, "+", b[:1])
		a, b = a[1:], b[1:]
		line++
	}
	for len(a) > 0 && len(b) > 0 && a[0] == b[0] {
		a, b = a[1:], b[1:]
		line++
	}
	for len(a) > 0 && len(b) > 0 && a[len(a)-1] == b[len(b)-1] {
		a, b = a[:len(a)-1], b[:len(b)-1]
	}
	if len(a)+len(b) > 0 {
		fmt.Fprintf(&diff, "@@ 第 %d 行 @@\n", line)
		writeLines(&diff, "-", a)
		writeLines(&diff, "+", b)
	}
	return diff.String()
}

// IsVendorGlobalDropIn 判断路径是否属于发行版在 /usr/lib 或 /lib 下全局施加给全部 service 的默认覆盖文件。
func IsVendorGlobalDropIn(path string) bool {
	cleaned := filepath.Clean(path)
	dir := filepath.Dir(cleaned)
	if filepath.Base(dir) != "service.d" {
		return false
	}
	return strings.HasPrefix(cleaned, "/usr/lib/systemd/") || strings.HasPrefix(cleaned, "/lib/systemd/")
}

func writeLines(b *strings.Builder, prefix string, lines []string) {
	for _, s := range lines {
		if s == "" {
			continue
		}
		b.WriteString(prefix)
		b.WriteString(s)
		if !strings.HasSuffix(s, "\n") {
			b.WriteString("\n\\ 文件末尾无换行\n")
		}
	}
}
