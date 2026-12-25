package strata

import (
	"bufio"
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"

	"local-llm-monitor/internal/auth"
	"local-llm-monitor/internal/framework"
	"local-llm-monitor/internal/hostprobe"
)

func weight(path string) bool {
	switch strings.ToLower(filepath.Ext(path)) {
	case ".gguf", ".strata", ".safetensors":
		return true
	case ".bin":
		return filepath.Base(filepath.Dir(path)) == "pack"
	}
	return false
}

var digestMark = regexp.MustCompile(`^sha256 [[:xdigit:]]{64}\s*$`)

func weights(ctx context.Context, dir string, before map[string]fs.FileInfo) (map[string]fs.FileInfo, error) {
	root, err := os.OpenRoot(dir)
	if err != nil {
		return nil, err
	}
	defer root.Close()
	found := map[string]fs.FileInfo{}
	verified := func(name string) bool {
		mark, err := root.ReadFile(name + ".done")
		return err == nil && digestMark.Match(mark)
	}
	var failed error
	err = fs.WalkDir(root.FS(), ".", func(name string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if ctx.Err() != nil {
			return ctx.Err()
		}
		// 控制包在这些位置生成运行用的权重，下载的原始分片才有官方摘要。
		if d.IsDir() && (name == "mtp" || name == "packs" || strings.HasPrefix(name, "models/") && (d.Name() == "prepared" || d.Name() == "main")) {
			return fs.SkipDir
		}
		// 只核对普通文件，不跟随模型目录里的符号链接。
		if !d.Type().IsRegular() || !weight(name) {
			return nil
		}
		if generated, _ := filepath.Match("models/*/trunk40*.gguf", name); generated {
			return nil
		}
		st, err := d.Info()
		if err != nil {
			return err
		}
		if before == nil {
			found[name] = st
			return nil
		}
		if prev := before[name]; prev != nil && os.SameFile(prev, st) && prev.Size() == st.Size() && prev.ModTime() == st.ModTime() {
			return nil
		}
		if verified(name) {
			return nil
		}
		// 官方脚本复用分片时给硬链接只写时间，摘要标记仍在原路径旁。
		for path, old := range before {
			if os.SameFile(old, st) && old.Size() == st.Size() && old.ModTime() == st.ModTime() && verified(path) {
				if current, err := root.Stat(path); err == nil && os.SameFile(current, st) {
					return nil
				}
			}
		}
		found[name] = st
		if failed == nil {
			failed = fmt.Errorf("%s 没有官方摘要，未通过核对，请检查下载来源后重试", name)
		}
		return nil
	})
	if err != nil {
		return found, err
	}
	return found, failed
}

func preparationGPU(cards []hostprobe.GPUInfo) int {
	var best hostprobe.GPUInfo
	for i, card := range cards {
		if i == 0 || card.FreeVRAMBytes > best.FreeVRAMBytes {
			best = card
		}
	}
	return best.Index
}

func (m *Manager) prepare(ctx context.Context, v framework.FrameworkVersion, t *task, j *Job, update func()) error {
	r := t.request
	if err := m.checkPaths(ctx, r.TargetDir, r.SourceDir); err != nil {
		return err
	}
	before, err := weights(ctx, r.TargetDir, nil)
	if err != nil {
		return err
	}
	// 脚本先写临时目录，核对通过后再一次替换旧配置。
	install, err := filepath.EvalSymlinks(m.Dirs.Install())
	if err != nil {
		return err
	}
	stage, err := os.MkdirTemp(install, ".prepare-")
	if err != nil {
		return err
	}
	defer os.RemoveAll(stage)
	host, err := m.Host.ProbeAll(ctx)
	if err != nil {
		host = m.Host.Snapshot()
	}
	args := []string{v.StrataPaths().SetupScript, "--output", "jsonl", "--yes", "--no-start", "--setup", "--no-browser",
		"--family", r.Family, "--model", r.Model, "--data-dir", r.TargetDir,
		"--gpu", strconv.Itoa(preparationGPU(host.GPUs))}
	if r.Context != 0 {
		args = append(args, "--context", strconv.Itoa(r.Context))
	}
	if r.Vision {
		args = append(args, "--vision", "yes")
	} else {
		args = append(args, "--vision", "no")
	}
	if r.SourceDir != "" {
		args = append(args, "--gguf-dir", r.SourceDir)
	}
	if r.Label != "" {
		args = append(args, "--custom-label", r.Label)
	}
	endpoint := "https://huggingface.co"
	if r.Mirror == "hf-mirror" {
		endpoint = "https://hf-mirror.com"
	}
	cmd := m.script(v, "setup", args)
	cmd.Env = append(cmd.Env, "HF_ENDPOINT="+endpoint, "STRATA_INSTALL_DIR="+stage)
	path, err := events(ctx, cmd, j, update)
	if err != nil {
		return err
	}
	name := filepath.Base(path)
	if ok, _ := filepath.Match("strata-*.json", name); !ok || filepath.Dir(path) != stage {
		return errors.New("准备任务没有返回有效的模型配置，请重试")
	}
	model, err := framework.LoadStrataModel(path)
	if err != nil {
		return err
	}
	if err := model.CheckStrataOptions(); err != nil {
		return err
	}
	// 上次核对失败的下载不能在重试时算作用户自备的权重。
	if r.SourceDir == "" {
		for _, arg := range model.Args {
			if rel, e := filepath.Rel(r.TargetDir, arg); e == nil {
				delete(before, rel)
			}
		}
	}
	for _, path := range t.unverified {
		delete(before, path)
	}
	if failed, err := weights(ctx, r.TargetDir, before); err != nil {
		for path := range failed {
			if !slices.Contains(t.unverified, path) {
				t.unverified = append(t.unverified, path)
			}
		}
		return err
	}
	t.unverified = nil
	dest := filepath.Join(m.Dirs.Install(), name)
	old, oldErr := framework.LoadStrataModel(dest)
	if r.Label != "" || string(model.Config["custom"]) == "true" {
		if oldErr != nil && !errors.Is(oldErr, os.ErrNotExist) {
			return oldErr
		}
		if oldErr == nil {
			var source, previous string
			if json.Unmarshal(model.Config["custom_source"], &source) != nil || source == "" ||
				json.Unmarshal(old.Config["custom_source"], &previous) != nil || source != previous {
				return errors.New("同名的模型配置已经存在，请换一个自定义名称")
			}
		}
	}
	if err = ctx.Err(); err != nil {
		return err
	}
	if err = os.Rename(path, dest); err != nil {
		return err
	}
	j.ConfigPath = dest
	// 生成启动配置时会覆盖这两个路径，比较时忽略它们。
	for _, key := range []string{"log", "cwd"} {
		delete(old.Config, key)
		delete(model.Config, key)
	}
	if oldErr == nil && !reflect.DeepEqual(old.Config, model.Config) {
		err = m.Store.Write(ctx, func(tx *sql.Tx) error {
			_, err := tx.ExecContext(ctx, `UPDATE instances SET
 next_start_blocked_reason=COALESCE(NULLIF(next_start_blocked_reason,'')||'；','')||?1,updated_at=?2
 WHERE model_path=?3 AND deleted_at IS NULL
 AND framework_version_id IN (SELECT id FROM framework_versions WHERE framework=?4)
 AND instr('；'||COALESCE(next_start_blocked_reason,'')||'；','；'||?1||'；')=0`,
				framework.StrataModelReason, time.Now().UnixMilli(), dest, framework.FrameworkStrata)
			return err
		})
		if err != nil {
			j.Warnings = append(j.Warnings, "没能标记用到这个模型的生产实例，启动前请重新保存它们的配置")
		}
	}
	return nil
}

func events(ctx context.Context, cmd *exec.Cmd, j *Job, update func()) (string, error) {
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	reader, writer := io.Pipe()
	cmd.Stdout = writer
	done := make(chan error, 1)
	go func() { done <- framework.RunProcessGroup(ctx, cmd); writer.Close() }()
	scanner := bufio.NewScanner(reader)
	scanner.Buffer(nil, 128<<10)
	var config string
	for scanner.Scan() {
		var e struct {
			Event, Title, Message, Hint, Label, Kind string
			N                                        int
			Done                                     int64  `json:"done_bytes"`
			Total                                    int64  `json:"total_bytes"`
			ExitCode                                 int    `json:"exit_code"`
			RunConfig                                string `json:"run_config"`
		}
		if json.Unmarshal(scanner.Bytes(), &e) != nil {
			continue
		}
		switch e.Event {
		case "step":
			j.Step, j.StepTitle = e.N, auth.ScrubText(e.Title)
			j.Label, j.DoneBytes, j.TotalBytes = "", 0, 0
		case "warning":
			j.Warnings = append(j.Warnings, auth.ScrubText(e.Message))
		case "progress":
			j.Label, j.DoneBytes, j.TotalBytes = auth.ScrubText(e.Label), e.Done, e.Total
		case "error":
			j.Error, j.Hint = explain(e.Kind, e.Message, e.Hint)
		case "done":
			if e.ExitCode == 0 {
				config = e.RunConfig
			}
		default:
			continue
		}
		update()
	}
	if scanner.Err() != nil {
		cancel()
	}
	reader.Close()
	err := <-done
	if scanner.Err() != nil {
		return "", errors.New("准备模型时控制包返回的单行进度超过 128 KiB，请检查框架版本")
	}
	var exit *exec.ExitError
	if ctx.Err() != nil && (err == nil || errors.As(err, &exit)) {
		return "", ctx.Err()
	}
	if j.Error != "" {
		return "", errors.New(j.Error)
	}
	if err != nil {
		return "", fmt.Errorf("Strata 准备模型失败，请检查框架版本后重试：%w", err)
	}
	if config == "" {
		return "", errors.New("准备任务未确认完成，请检查模型目录后重试")
	}
	return config, nil
}

func explain(kind, message, hint string) (string, string) {
	text := strings.ToLower(kind + " " + message + " " + hint)
	has := func(words ...string) bool {
		for _, s := range words {
			if strings.Contains(text, s) {
				return true
			}
		}
		return false
	}
	reason, next := "准备模型失败", "请按提示检查后重试"
	switch {
	case has("offline", "could not connect", "connection", "network", "timed out", "name resolution", "unreachable"):
		reason, next = "本机连不上模型仓库", "请检查网络或更换下载来源后重试，已下载的分片会保留"
		hint = ""
		for _, host := range []string{"huggingface.co", "hf-mirror.com"} {
			if has(host) {
				reason = "本机连不上 " + host
				break
			}
		}
	case has("no_space", "disk space", "no space left", "free disk", "not enough disk"):
		reason, next = "模型目录所在的磁盘空间不足", "请腾出磁盘空间或换一个模型目录"
	case has("out of memory", " ram", "vram", "not enough memory", "insufficient memory"):
		reason, next = "本机内存或显存不足", "请释放内存或显存，或选择更小的规格"
	case has("gpu", "cuda", "nvidia", "driver", "compute capability"):
		reason, next = "Strata 没有找到支持的显卡", "请检查显卡型号和驱动版本"
	}
	return reason + "。" + auth.ScrubText(message), strings.TrimSpace(next + "。" + auth.ScrubText(hint))
}
