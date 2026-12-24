package framework

import (
	"context"
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"errors"
	"fmt"
	"hash"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"

	"golang.org/x/sys/unix"
	"local-llm-monitor/internal/platform"
)

const digestVersion = 3

// SourceFitParamsSHA256 是登记或刷新时核对过的 llama-fit-params 文件摘要。
const SourceFitParamsSHA256 = "fit_params_sha256"

type DigestOptions struct {
	ForceDeep     bool
	BypassCache   bool
	FrameworksDir string
}

type fileIdentity struct {
	dev, ino           uint64
	size, mtime, ctime int64
}

func identity(s *unix.Stat_t) fileIdentity {
	return fileIdentity{uint64(s.Dev), s.Ino, s.Size, s.Mtim.Nano(), s.Ctim.Nano()}
}

type cachedFile struct {
	id     fileIdentity
	digest string
}

// 每个真实路径只保留最近一次成功读取的内容摘要。
var fileDigests sync.Map

func identifyDigestFile(path string) (string, fileIdentity, error) {
	real, err := filepath.EvalSymlinks(path)
	if err != nil {
		return "", fileIdentity{}, err
	}
	var stat unix.Stat_t
	if err := unix.Stat(real, &stat); err != nil {
		return "", fileIdentity{}, err
	}
	if stat.Mode&unix.S_IFMT != unix.S_IFREG {
		return "", fileIdentity{}, fmt.Errorf("不是普通文件：%s", path)
	}
	return real, identity(&stat), nil
}

// FileSHA256 只计算单个文件的内容摘要，不包含框架版本指纹中的路径和运行库。
func FileSHA256(path string) (string, error) {
	real, id, err := identifyDigestFile(path)
	if err != nil {
		return "", err
	}
	return contentDigest(path, real, id, true)
}

func contentDigest(path, real string, id fileIdentity, force bool) (string, error) {
	if !force {
		if hit, ok := fileDigests.Load(real); ok && hit.(cachedFile).id == id {
			return hit.(cachedFile).digest, nil
		}
	}
	f, err := os.Open(real)
	if err != nil {
		return "", err
	}
	defer f.Close()
	var stat unix.Stat_t
	if unix.Fstat(int(f.Fd()), &stat) != nil || identity(&stat) != id {
		return "", errProbeChanged
	}
	h := sha256.New()
	if _, err := io.Copy(h, f); err != nil {
		return "", err
	}
	after, err := filepath.EvalSymlinks(path)
	if err != nil || after != real || unix.Stat(path, &stat) != nil || identity(&stat) != id {
		return "", errProbeChanged
	}
	sum := hex.EncodeToString(h.Sum(nil))
	if !force {
		fileDigests.Store(real, cachedFile{id, sum})
	}
	return sum, nil
}

func ComputeBinaryDigest(binaryPath string) (string, error) {
	digest, _, err := ComputeVersionDigest(FrameworkVersion{BinaryPath: binaryPath}, DigestOptions{ForceDeep: true})
	return digest, err
}

// 只核对旧登记。第 1 版按文件名排序，直接散列同目录 *.so* 和程序的内容。
func legacyBinaryDigest(binaryPath string) (string, error) {
	files, err := filepath.Glob(filepath.Join(filepath.Dir(binaryPath), "*.so*"))
	if err != nil {
		return "", err
	}
	files = append(files, binaryPath)
	slices.Sort(files)
	h := sha256.New()
	for _, path := range slices.Compact(files) {
		f, err := os.Open(path)
		if err != nil {
			return "", err
		}
		info, err := f.Stat()
		if err == nil && !info.IsDir() {
			name := filepath.Base(path)
			binary.Write(h, binary.LittleEndian, uint64(len(name)))
			io.WriteString(h, name)
			binary.Write(h, binary.LittleEndian, uint64(info.Size()))
			_, err = io.Copy(h, f)
		}
		if err = errors.Join(err, f.Close()); err != nil {
			return "", err
		}
	}
	return hex.EncodeToString(h.Sum(nil)), nil
}

func ComputeVersionDigest(v FrameworkVersion, opts DigestOptions) (string, int, error) {
	base, deep, err := versionDigests(v, opts, digestVersion)
	if opts.ForceDeep && deep != "" {
		return deep, digestVersion, err
	}
	return base, digestVersion, err
}

func (r *Registry) versionDigest(ctx context.Context, v FrameworkVersion, force bool) (string, error) {
	paths, _ := platform.ResolvePaths()
	dir, err := (&FrameworkDirManager{Store: r.st, Paths: paths}).Get(ctx)
	if err != nil {
		return "", err
	}
	// 强制刷新读取外部库内容，但持久化的仍是常规启动可复核的指纹。
	base, _, err := versionDigests(v, DigestOptions{ForceDeep: force, FrameworksDir: dir.Dir}, digestVersion)
	return base, err
}

func versionDigests(v FrameworkVersion, opts DigestOptions, format int) (string, string, error) {
	h := sha256.New()
	var deep hash.Hash
	add := func(path string, content bool) error {
		real, id, err := identifyDigestFile(path)
		if err != nil {
			return err
		}
		target, _ := os.Readlink(path)
		fmt.Fprintf(h, "file %q %q %q\n", path, target, real)
		if !content {
			fmt.Fprintln(h, id)
			if !opts.ForceDeep {
				return nil
			}
		}
		sum, err := contentDigest(path, real, id, opts.ForceDeep || opts.BypassCache)
		if err != nil {
			return err
		}
		if content {
			fmt.Fprintln(h, sum)
		} else {
			if deep == nil {
				deep = sha256.New()
			}
			fmt.Fprintln(deep, sum)
		}
		return nil
	}
	if v.InstallKind == InstallKindBundle || v.Framework == FrameworkStrata {
		p := v.StrataPaths()
		for _, dir := range []string{p.ControlDir, p.MainEngineDir()} {
			err := filepath.WalkDir(dir, func(path string, entry fs.DirEntry, err error) error {
				if err != nil {
					return err
				}
				if entry.IsDir() {
					if entry.Name() == "__pycache__" {
						return fs.SkipDir
					}
					return nil
				}
				return add(path, true)
			})
			if err != nil {
				return "", "", fmt.Errorf("请检查 Strata 控制包和主引擎包是否完整：%w", err)
			}
		}
	} else if v.InstallKind == "venv" || v.Framework != "" && v.Framework != FrameworkLlamaCpp {
		if err := digestVenv(v, format, h, add); err != nil {
			return "", "", err
		}
	} else {
		exe, err := filepath.EvalSymlinks(v.BinaryPath)
		if err != nil {
			return "", "", err
		}
		if err := add(v.BinaryPath, true); err != nil {
			return "", "", err
		}
		// 配套工具可单独替换，主程序不变时也要触发刷新。
		if tool, err := SiblingToolPath(v, "llama-fit-params"); err == nil {
			if err := add(tool, true); err != nil {
				return "", "", err
			}
		}
		bin := filepath.Dir(exe)
		managed := opts.FrameworksDir
		if managed != "" {
			managed = realBinaryPath(managed)
		}
		for i, entry := range append([]string{bin}, splitLibraryPaths(v.LibPaths)...) {
			_, dir, err := resolveLibraryPath(entry, exe)
			if err != nil {
				return "", "", err
			}
			if i > 0 && dir == bin {
				continue
			}
			fmt.Fprintf(h, "dir %q\n", dir)
			files, err := os.ReadDir(dir)
			if os.IsNotExist(err) {
				fmt.Fprintln(h, "missing")
				continue
			}
			if err != nil {
				return "", "", err
			}
			content := containsPath(bin, dir) || managed != "" && containsPath(managed, dir) || containsPath(filepath.Join(filepath.Dir(bin), "cudart"), dir)
			for _, file := range files {
				name := file.Name()
				if file.IsDir() || !(strings.HasSuffix(name, ".so") || strings.Contains(name, ".so.")) {
					continue
				}
				path := filepath.Join(dir, name)
				if err := add(path, content); err != nil {
					if os.IsNotExist(err) && file.Type()&os.ModeSymlink != 0 {
						target, _ := os.Readlink(path)
						fmt.Fprintf(h, "broken %q %q\n", path, target)
						continue
					}
					return "", "", err
				}
			}
		}
	}
	base := hex.EncodeToString(h.Sum(nil))
	if deep == nil {
		return base, "", nil
	}
	fmt.Fprint(deep, base)
	return base, hex.EncodeToString(deep.Sum(nil)), nil
}

func digestVenv(v FrameworkVersion, format int, h hash.Hash, add func(string, bool) error) error {
	root := v.InstallRoot
	entry := v.Framework
	if entry == FrameworkKTransformers {
		entry = FrameworkSGLang
	}
	entries := []string{"pyvenv.cfg", "bin/python", "bin/" + entry}
	if v.Framework == FrameworkKTransformers && format >= 3 {
		const module = "lib/python*/site-packages/sglang/launch_server.py"
		paths, err := fs.Glob(os.DirFS(root), module)
		if err != nil {
			return err
		}
		if len(paths) == 0 {
			fmt.Fprintf(h, "missing %q\n", filepath.Join(root, module))
		}
		entries = append(entries, paths...)
	}
	var missingPython error
	for _, file := range entries {
		path := filepath.Join(root, file)
		if err := add(path, file != "bin/python"); err != nil {
			if os.IsNotExist(err) && file == "bin/python" && path != v.BinaryPath {
				missingPython = err
				continue
			}
			if os.IsNotExist(err) && file == "bin/"+entry {
				if missingPython != nil {
					return missingPython
				}
				fmt.Fprintf(h, "missing %q\n", path)
				continue
			}
			return err
		}
	}
	files, err := fs.Glob(os.DirFS(root), "lib/python*/site-packages/*.dist-info/METADATA")
	if err != nil {
		return err
	}
	for _, file := range files {
		name := strings.TrimSuffix(filepath.Base(filepath.Dir(file)), ".dist-info")
		if i := strings.LastIndexByte(name, '-'); i >= 0 {
			name = name[:i]
		}
		name = strings.ToLower(strings.ReplaceAll(name, "_", "-"))
		matches := name == v.Framework
		if v.Framework == FrameworkKTransformers {
			matches = name == "sglang" || name == "sglang-kt" || name == "kt-kernel"
		}
		if matches {
			if err := add(filepath.Join(root, file), true); err != nil {
				return err
			}
		}
	}
	return nil
}
