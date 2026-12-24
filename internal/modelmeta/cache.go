package modelmeta

import (
	"context"
	"crypto/sha256"
	"errors"
	"fmt"
	"io/fs"
	"math"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"sync"
)

// Parser 的零值可直接使用。互斥锁仅保护缓存，不覆盖文件读取。
type Parser struct {
	mu      sync.Mutex
	cache   map[string]ModelMetadata
	pending map[string]*parseCall
}

type parseCall struct {
	done chan struct{}
	m    ModelMetadata
	err  error
}

var defaultParser Parser

func Parse(ctx context.Context, modelPath string, companionPaths []string, opts ParseOptions) (ModelMetadata, error) {
	return defaultParser.Parse(ctx, modelPath, companionPaths, opts)
}

func (p *Parser) load(ctx context.Context, key string, read func() (ModelMetadata, error)) (ModelMetadata, error) {
	for {
		p.mu.Lock()
		if cached, ok := p.cache[key]; ok {
			p.mu.Unlock()
			return cached.clone(), nil
		}
		if call := p.pending[key]; call != nil {
			p.mu.Unlock()
			select {
			case <-ctx.Done():
				return ModelMetadata{}, ctx.Err()
			case <-call.done:
				if err := ctx.Err(); err != nil {
					return ModelMetadata{}, err
				}
				// 发起读取的请求取消后，仍在等待的请求重新选一个读取者。
				if errors.Is(call.err, context.Canceled) || errors.Is(call.err, context.DeadlineExceeded) {
					continue
				}
				return call.m.clone(), call.err
			}
		}
		if p.pending == nil {
			p.pending = make(map[string]*parseCall)
		}
		call := &parseCall{done: make(chan struct{})}
		p.pending[key] = call
		p.mu.Unlock()

		call.m, call.err = read()

		p.mu.Lock()
		if call.err == nil {
			if p.cache == nil {
				p.cache = make(map[string]ModelMetadata)
			}
			if len(p.cache) >= 128 {
				for old := range p.cache {
					delete(p.cache, old)
					break
				}
			}
			p.cache[key] = call.m
		}
		delete(p.pending, key)
		close(call.done)
		p.mu.Unlock()
		return call.m.clone(), call.err
	}
}

func (p *Parser) Parse(ctx context.Context, modelPath string, companions []string, opts ParseOptions) (ModelMetadata, error) {
	if strings.EqualFold(filepath.Ext(modelPath), ".json") {
		if info, err := os.Stat(modelPath); err == nil && info.Mode().IsRegular() {
			m, _, err := ParseStrata(ctx, modelPath)
			return m, err
		}
	}
	var sources []*source
	for i, path := range append([]string{modelPath}, companions...) {
		if err := ctx.Err(); err != nil {
			return ModelMetadata{}, err
		}
		if i != 0 && sources[0].matches(path, opts) {
			continue
		}
		s, err := openSource(path, i != 0, opts)
		if err != nil {
			return ModelMetadata{}, fmt.Errorf("%s: %w", path, err)
		}
		defer s.root.Close()
		sources = append(sources, s)
	}
	for {
		key, err := fingerprint(ctx, sources, opts)
		if err != nil {
			return ModelMetadata{}, err
		}
		m, err := p.load(ctx, key, func() (ModelMetadata, error) {
			m, err := readSources(ctx, sources, opts)
			if err != nil {
				return ModelMetadata{}, err
			}
			// 读取期间分片被替换时，不把前后两个版本的结果写入同一缓存项。
			m.Fingerprint, err = fingerprint(ctx, sources, opts)
			if err != nil {
				return ModelMetadata{}, err
			}
			if m.Fingerprint != key {
				return ModelMetadata{}, fmt.Errorf("解析期间模型权重发生变化，请重试")
			}
			return m, nil
		})
		if errors.Is(err, errExpandedSplit) {
			continue
		}
		if err != nil {
			return ModelMetadata{}, err
		}
		m.ModelPath, m.CompanionPaths = modelPath, slices.Clone(companions)
		return m, nil
	}
}

func canonicalPath(path string) string {
	if real, err := filepath.EvalSymlinks(path); err == nil {
		return real
	}
	return filepath.Clean(path)
}

type loadedShard struct {
	info  os.FileInfo
	count int
	names []string
}

// 同一分片既可能通过目录和文件重复指定，也可能有多个硬链接。
type shardSet struct {
	paths  map[string]*loadedShard
	bySize map[int64][]*loadedShard
}

func (set *shardSet) shard(path string, info os.FileInfo) (*loadedShard, bool) {
	path = canonicalPath(path)
	if prev := set.paths[path]; prev != nil {
		return prev, true
	}
	for _, prev := range set.bySize[info.Size()] {
		if os.SameFile(prev.info, info) {
			return prev, true
		}
	}
	shard := &loadedShard{info: info}
	set.paths[path] = shard
	set.bySize[info.Size()] = append(set.bySize[info.Size()], shard)
	return shard, false
}

func readSources(ctx context.Context, sources []*source, opts ParseOptions) (ModelMetadata, error) {
	loaded := shardSet{paths: make(map[string]*loadedShard), bySize: make(map[int64][]*loadedShard)}
	main, err := sources[0].readGroup(ctx, 0, &loaded)
	if err != nil {
		return ModelMetadata{}, err
	}
	m := main.ModelMetadata
	// 配置声明的末尾几层可能没有路由专家，仍要与每层字节数对齐。
	if n := len(m.RoutedExpertBytesByLayer) - len(m.RoutedExpertTensorsByLayer); n > 0 {
		m.RoutedExpertTensorsByLayer = append(m.RoutedExpertTensorsByLayer, make([][]TensorEntry, n)...)
	}
	if !sources[0].hf && len(m.ShardFiles) > 1 && splitName.MatchString(filepath.Base(m.ShardFiles[0])) {
		m.PrimaryShardPath = canonicalPath(m.ShardFiles[0])
	}
	if sources[0].hf {
		loaded.shard(sources[0].dir, sources[0].info)
	}
	for _, s := range sources[1:] {
		if s.hf {
			if _, reused := loaded.shard(s.dir, s.info); reused {
				continue
			}
		}
		for i, group := range s.groups {
			part, err := s.readGroup(ctx, i, &loaded)
			if err != nil {
				return ModelMetadata{}, err
			}
			if part.TensorCount == 0 {
				continue
			}
			for _, w := range part.Warnings {
				m.warn(w)
			}
			experts := opts.KTransformersMode && part.RoutedExpertBytes > 0
			bytes := part.TotalWeightBytes
			if experts {
				bytes = part.RoutedExpertBytes
			}
			if bytes > math.MaxUint64-m.CompanionBytes {
				return ModelMetadata{}, fmt.Errorf("配套权重总大小溢出")
			}
			m.CompanionBytes += bytes
			if experts {
				m.CompanionExpertBytes += bytes
				m.IsMoE = true
			} else {
				m.CompanionNonExpertBytes += bytes
			}
			m.HasVision = m.HasVision || part.HasVision || strings.Contains(strings.ToLower(group[0]), "mmproj")
		}
	}
	m.TotalWeightBytes = m.NonExpertBytes + m.VisionBytes
	for _, size := range []uint64{m.CompanionNonExpertBytes, m.EffectiveRoutedExpertBytes(opts.KTransformersMode)} {
		if size > math.MaxUint64-m.TotalWeightBytes {
			return ModelMetadata{}, fmt.Errorf("模型权重总大小溢出")
		}
		m.TotalWeightBytes += size
	}
	return *m, nil
}

type source struct {
	root      *os.Root
	dir       string
	info      os.FileInfo
	main, hf  bool
	weightMap map[string]string
	groups    [][]string
}

// 复用主权重目录时连索引也不用再读。单独指定已加载的分片也不算配套权重。
func (s *source) matches(path string, opts ParseOptions) bool {
	info, err := os.Stat(path)
	if err != nil {
		return false
	}
	if info.IsDir() {
		return opts.KTransformersMode && os.SameFile(s.info, info)
	}
	for _, name := range s.groups[0] {
		if shard, err := s.root.Stat(name); err == nil && os.SameFile(shard, info) {
			return true
		}
	}
	return false
}

func openSource(path string, companion bool, opts ParseOptions) (*source, error) {
	info, err := os.Stat(path)
	if err != nil {
		return nil, err
	}
	dir := filepath.Clean(path)
	if !info.IsDir() {
		dir = filepath.Dir(path)
	}
	root, err := os.OpenRoot(dir)
	if err != nil {
		return nil, err
	}
	s := &source{root: root, dir: dir, info: info, main: !companion, hf: info.IsDir() && !companion}
	if err = s.discover(filepath.Base(path), info.IsDir(), opts); err != nil {
		root.Close()
		return nil, err
	}
	return s, nil
}

func (s *source) discover(base string, directory bool, opts ParseOptions) error {
	if directory {
		if !s.main && !opts.KTransformersMode {
			return fmt.Errorf("配套权重必须是 GGUF 文件")
		}
		if _, err := s.root.Stat(hfIndex); err == nil {
			files, weightMap, err := indexedShards(s.root, hfIndex)
			s.hf, s.weightMap = true, weightMap
			s.groups = [][]string{files}
			return err
		} else if !errors.Is(err, os.ErrNotExist) {
			return err
		}
	}
	if !directory {
		if !isGGUF(base) {
			return fmt.Errorf("需要 GGUF 文件或 Hugging Face 目录")
		}
		if !splitName.MatchString(base) && !splitSuffix.MatchString(base) {
			s.groups = [][]string{{base}}
			return nil
		}
	}
	entries, err := fs.ReadDir(s.root.FS(), ".")
	if err != nil {
		return err
	}
	var names, safe []string
	var hasConfig bool
	for _, e := range entries {
		if e.IsDir() {
			continue
		}
		if directory && e.Name() == hfConfig {
			hasConfig = true
		} else if directory && strings.HasSuffix(e.Name(), ".safetensors") {
			safe = append(safe, e.Name())
		} else if isGGUF(e.Name()) {
			names = append(names, e.Name())
		}
	}
	if s.hf || len(safe) > 0 || hasConfig && len(names) == 0 {
		if len(safe) == 0 {
			return fmt.Errorf("目录中没有 .safetensors 分片")
		}
		files, err := unindexedShards(safe, maxSplitCount)
		s.hf = true
		s.groups = [][]string{files}
		return err
	}
	if len(names) == 0 {
		return fmt.Errorf("目录中没有 GGUF 配套权重")
	}
	byName := caseNames(names)
	if !directory {
		names = []string{base}
	}
	seen := map[string]bool{}
	for _, name := range names {
		if seen[name] {
			continue
		}
		group, err := ggufGroup(name, byName, maxSplitCount)
		if err != nil {
			return err
		}
		for _, file := range group {
			if byName[strings.ToLower(file)] == "" {
				return fmt.Errorf("缺少 GGUF 分片 %s", file)
			}
			seen[file] = true
		}
		s.groups = append(s.groups, group)
	}
	return nil
}

func isGGUF(name string) bool { return strings.EqualFold(filepath.Ext(name), ".gguf") }

const maxSplitCount = 99999 // GGUF 分片名称使用五位编号。

var (
	splitName        = regexp.MustCompile(`(?i)^(.*)-([0-9]{5})(-of-([0-9]{5})\.gguf)$`)
	splitSuffix      = regexp.MustCompile(`(?i)-of-[0-9]{5}\.gguf$`)
	errExpandedSplit = errors.New("需将元数据声明的分片纳入指纹")
	errShardLimit    = errors.New("分片总数超出扫描上限")
)

func caseNames(names []string) map[string]string {
	byName := make(map[string]string, len(names))
	for _, name := range names {
		byName[strings.ToLower(name)] = name
	}
	return byName
}

func ggufGroup(name string, byName map[string]string, limit int) ([]string, error) {
	match := splitName.FindStringSubmatch(name)
	if match == nil {
		if suffix := splitSuffix.FindString(name); suffix != "" {
			return nil, fmt.Errorf("%s 缺少分片编号，应从 %s-00001%s 开始", name, strings.TrimSuffix(name, suffix), suffix)
		}
		return []string{name}, nil
	}
	i, _ := strconv.Atoi(match[2])
	n, _ := strconv.Atoi(match[4])
	if i < 1 || i > n {
		return nil, fmt.Errorf("GGUF 分片编号或数量无效: %s", name)
	}
	if n > limit {
		return nil, errShardLimit
	}
	files := make([]string, n)
	for j := range files {
		file := fmt.Sprintf("%s-%05d%s", match[1], j+1, match[3])
		if real := byName[strings.ToLower(file)]; real != "" {
			file = real
		}
		files[j] = file
	}
	return files, nil
}

func fingerprint(ctx context.Context, sources []*source, opts ParseOptions) (string, error) {
	h := sha256.New()
	fmt.Fprintf(h, "kt=%t\n", opts.KTransformersMode)
	for _, s := range sources {
		var names []string
		if s.hf && s.main {
			names = append(names, hfConfig)
		}
		if s.weightMap != nil {
			names = append(names, hfIndex)
		}
		for _, group := range s.groups {
			names = append(names, group...)
		}
		var missing []string
		for _, name := range names {
			if err := ctx.Err(); err != nil {
				return "", err
			}
			info, err := s.root.Stat(name)
			if errors.Is(err, os.ErrNotExist) {
				if !s.hf {
					return "", fmt.Errorf("缺少 GGUF 分片 %s", filepath.Join(s.dir, name))
				}
				missing = append(missing, name)
				continue
			}
			if err != nil {
				return "", err
			}
			if !info.Mode().IsRegular() {
				return "", fmt.Errorf("%s 不是普通文件", name)
			}
			fmt.Fprintf(h, "%q %d %d\n", filepath.Join(s.dir, name), info.Size(), info.ModTime().UnixNano())
		}
		if len(missing) > 0 {
			return "", fmt.Errorf("%s 缺少模型配置或分片: %s", s.dir, strings.Join(missing, ", "))
		}
		fmt.Fprintln(h)
	}
	return fmt.Sprintf("%x", h.Sum(nil)), nil
}

func (s *source) readGroup(ctx context.Context, index int, loaded *shardSet) (*ledger, error) {
	group := s.groups[index]
	format := FormatGGUF
	if s.hf {
		format = FormatHF
	}
	l := newLedger(format)
	c := config{}
	var declaredTotal float64
	var count int
	for i, name := range group {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		f, err := s.root.Open(name)
		if err != nil {
			return nil, err
		}
		info, err := f.Stat()
		if err != nil {
			f.Close()
			return nil, err
		}
		path := filepath.Join(s.dir, name)
		shard, reused := loaded.shard(path, info)
		var fields config
		if !reused {
			before := l.TensorCount
			if s.hf {
				err = l.readSafeTensors(ctx, f, info.Size(), shard)
			} else {
				fields, err = l.readGGUF(ctx, f, info.Size())
			}
			shard.count = l.TensorCount - before
		}
		f.Close()
		if err != nil {
			return nil, fmt.Errorf("%s: %w", path, err)
		}
		if s.main && reused {
			return nil, fmt.Errorf("主权重包含重复分片 %s", name)
		}
		count += shard.count
		if s.weightMap != nil {
			for _, tensor := range shard.names {
				if s.weightMap[tensor] != name {
					return nil, fmt.Errorf("分片 %s 中的张量 %q 与索引 weight_map 不符", name, tensor)
				}
				if reused {
					l.seen[tensor] = true
				}
			}
		}
		if reused {
			continue
		}
		if total, _ := fields["split.tensors.count"].(float64); total > 0 {
			if declaredTotal > 0 && declaredTotal != total {
				return nil, fmt.Errorf("分片 %s 的 split.tensors.count 与其他分片不符", name)
			}
			declaredTotal = total
		}
		if n := fields.num("split.count"); n > 0 && n != len(group) {
			// 单片被改名后，仍按 split.no 保留它在分片组中的位置。
			pos := fields.num("split.no")
			if len(group) == 1 && !splitName.MatchString(name) && pos < n && n <= maxSplitCount {
				ext := filepath.Ext(name)
				first := fmt.Sprintf("%s-00001-of-%05d%s", strings.TrimSuffix(name, ext), n, ext)
				expanded, err := ggufGroup(first, nil, maxSplitCount)
				if err != nil {
					return nil, err
				}
				expanded[pos] = name
				s.groups[index] = expanded
				return nil, errExpandedSplit
			}
			return nil, fmt.Errorf("%s 声明 split.count=%d，与文件名的分片数 %d 不符", name, n, len(group))
		}
		if fields["split.no"] != nil && fields.num("split.no") != i {
			return nil, fmt.Errorf("%s 的 split.no 与分片编号不符", name)
		}
		for k, v := range fields {
			if _, ok := c[k]; !ok {
				c[k] = v
			}
		}
		l.ShardFiles = append(l.ShardFiles, path)
	}
	for tensor, name := range s.weightMap {
		if !l.seen[tensor] {
			return nil, fmt.Errorf("分片 %s 缺少索引 weight_map 声明的张量 %q", name, tensor)
		}
	}
	if declaredTotal > 0 && float64(count) != declaredTotal {
		return nil, fmt.Errorf("split.tensors.count 声明 %g 个张量，分片中实际有 %d 个", declaredTotal, count)
	}
	if count == 0 {
		return nil, fmt.Errorf("%s 没有张量", group[0])
	}
	if s.main && s.hf {
		if err := l.configureHF(s.root); err != nil {
			return nil, err
		}
	} else if s.main {
		l.configureGGUF(c)
	}
	return l, nil
}
