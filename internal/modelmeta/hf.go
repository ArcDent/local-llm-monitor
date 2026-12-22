package modelmeta

import (
	"bytes"
	"context"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"maps"
	"math"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"unicode/utf8"
)

const (
	hfIndex       = "model.safetensors.index.json"
	hfConfig      = "config.json"
	maxSafeHeader = 128 << 20
)

func readJSON(root *os.Root, name string, limit int64, target any) error {
	info, err := root.Stat(name)
	if err != nil {
		return err
	}
	if !info.Mode().IsRegular() || info.Size() > limit {
		return fmt.Errorf("%s 不是普通文件或长度超限", name)
	}
	f, err := root.Open(name)
	if err != nil {
		return err
	}
	defer f.Close()
	b, err := io.ReadAll(io.LimitReader(f, limit+1))
	if err != nil {
		return err
	}
	if int64(len(b)) > limit {
		return fmt.Errorf("%s 长度超限", name)
	}
	if err := json.Unmarshal(b, target); err != nil {
		return fmt.Errorf("%s: %w", name, err)
	}
	return nil
}

func indexedShards(root *os.Root, index string) ([]string, map[string]string, error) {
	var data struct {
		WeightMap map[string]string `json:"weight_map"`
	}
	if err := readJSON(root, index, 64<<20, &data); err != nil {
		return nil, nil, err
	}
	names := map[string]bool{}
	for _, name := range data.WeightMap {
		if !fs.ValidPath(name) || !filepath.IsLocal(name) || !strings.HasSuffix(name, ".safetensors") {
			return nil, nil, fmt.Errorf("%s 中的分片路径无效: %q", index, name)
		}
		names[name] = true
	}
	if len(names) == 0 {
		return nil, nil, fmt.Errorf("%s 缺少分片映射 weight_map", index)
	}
	return slices.Sorted(maps.Keys(names)), data.WeightMap, nil
}

var hfSplitName = regexp.MustCompile(`^(.*)-([0-9]{5})(-of-([0-9]{5})\.safetensors)$`)

// 无索引时也要把编号声明的缺片交给扫描和解析，不能只统计已找到的分片。
func unindexedShards(names []string, limit int) ([]string, error) {
	seen := make(map[string]bool)
	var files []string
	for _, name := range names {
		match := hfSplitName.FindStringSubmatch(name)
		if match == nil {
			files = append(files, name)
			continue
		}
		i, _ := strconv.Atoi(match[2])
		n, _ := strconv.Atoi(match[4])
		if i < 1 || i > n {
			return nil, fmt.Errorf("Hugging Face 分片编号或数量无效: %s", name)
		}
		group := match[1] + match[3]
		if seen[group] {
			continue
		}
		seen[group] = true
		if n > limit-len(files) {
			return nil, errShardLimit
		}
		for j := 1; j <= n; j++ {
			files = append(files, fmt.Sprintf("%s-%05d%s", match[1], j, match[3]))
		}
	}
	return files, nil
}

func (l *ledger) configureHF(root *os.Root) error {
	var c config
	if err := readJSON(root, hfConfig, 8<<20, &c); err != nil {
		return err
	}
	for _, key := range []string{"text_config", "llm_config"} {
		if text, ok := c[key].(map[string]any); ok {
			if text["model_type"] == nil && text["architectures"] != nil {
				delete(c, "model_type")
			}
			maps.Copy(c, text)
			break
		}
	}
	q, _ := c["quantization_config"].(map[string]any)
	method := strings.ToUpper(config(q).str("quant_method"))
	l.QuantScheme = strings.ToLower(method)
	for _, key := range []string{"fmt", "activation_scheme"} {
		if value := config(q).str(key); value != "" {
			if l.QuantScheme != "" {
				l.QuantScheme += ";"
			}
			l.QuantScheme += key + "=" + strings.ToLower(value)
		}
	}
	if block, ok := q["weight_block_size"].([]any); ok {
		for _, dim := range block {
			v, ok := dim.(float64)
			if !ok || number(v) == 0 {
				l.QuantBlockSize = nil
				l.warn("量化配置中的权重块尺寸无效")
				break
			}
			l.QuantBlockSize = append(l.QuantBlockSize, int(v))
		}
	}
	if bits := config(q).num("bits"); method == "GPTQ" && bits > 0 {
		method = fmt.Sprintf("GPTQ_INT%d", bits)
	}
	if method == "" {
		method = dtypeName(c.str("torch_dtype", "dtype"))
	}
	l.Quantization = method
	l.configure(c)
	return nil
}

func dtypeName(dtype string) string {
	switch strings.ToUpper(dtype) {
	case "BFLOAT16":
		return "BF16"
	case "FLOAT16", "F16":
		return "FP16"
	case "FLOAT32", "F32":
		return "FP32"
	case "FLOAT8_E4M3FN", "FLOAT8_E5M2", "F8_E4M3", "F8_E4M3FN", "F8_E5M2":
		return "FP8"
	default:
		return strings.ToUpper(dtype)
	}
}

var safeBits = map[string]uint64{
	"F4": 4, "F6_E2M3": 6, "F6_E3M2": 6,
	"BOOL": 8, "U8": 8, "I8": 8, "F8_E5M2": 8, "F8_E4M3": 8, "F8_E8M0": 8,
	"F8_E4M3FN": 8, "F8_E4M3FNUZ": 8, "F8_E5M2FNUZ": 8,
	"F16": 16, "BF16": 16, "I16": 16, "U16": 16,
	"F32": 32, "I32": 32, "U32": 32,
	"F64": 64, "I64": 64, "U64": 64, "C64": 64,
}

// 在读取下一个元素之前检查上限，不按文件头里的数组长度分配内存。
func readUintArray(dec *json.Decoder, dst []uint64) (int, error) {
	if open, err := dec.Token(); err != nil || open != json.Delim('[') {
		return 0, fmt.Errorf("需要非负整数数组")
	}
	n := 0
	for dec.More() {
		if n == len(dst) {
			return 0, fmt.Errorf("数组长度超过 %d", len(dst))
		}
		token, err := dec.Token()
		if err != nil {
			return 0, err
		}
		num, _ := token.(json.Number)
		dst[n], err = strconv.ParseUint(string(num), 10, 64)
		if err != nil {
			return 0, fmt.Errorf("数组元素不是有效的非负整数")
		}
		n++
	}
	if close, err := dec.Token(); err != nil || close != json.Delim(']') {
		return 0, fmt.Errorf("数组不完整")
	}
	return n, nil
}

func (l *ledger) readSafeTensor(dec *json.Decoder, name string, dataSize uint64) (tensorRange, error) {
	if open, err := dec.Token(); err != nil || open != json.Delim('{') {
		return tensorRange{}, fmt.Errorf("张量描述无效")
	}
	var dtype string
	var shape [16]uint64
	var offsets [2]uint64
	dims, count := -1, 0
	for dec.More() {
		field, err := dec.Token()
		if err != nil {
			return tensorRange{}, err
		}
		switch field {
		case "dtype":
			err = dec.Decode(&dtype)
		case "shape":
			dims, err = readUintArray(dec, shape[:])
		case "data_offsets":
			count, err = readUintArray(dec, offsets[:])
		default:
			var skip json.RawMessage
			err = dec.Decode(&skip)
		}
		if err != nil {
			return tensorRange{}, fmt.Errorf("%s: %w", field, err)
		}
	}
	if close, err := dec.Token(); err != nil || close != json.Delim('}') {
		return tensorRange{}, fmt.Errorf("张量描述不完整")
	}
	start, end := offsets[0], offsets[1]
	if count != 2 || end < start || end > dataSize {
		return tensorRange{}, fmt.Errorf("data_offsets 无效或越界")
	}
	if dims < 0 || dtype == "" {
		return tensorRange{}, fmt.Errorf("缺少 shape 或 dtype")
	}
	if bits, known := safeBits[dtype]; known {
		for _, d := range shape[:dims] {
			if d == 0 {
				continue
			}
			if bits > math.MaxUint64/d {
				return tensorRange{}, fmt.Errorf("shape 与 dtype 计算出的大小溢出")
			}
			bits *= d
		}
		if slices.Contains(shape[:dims], 0) {
			bits = 0
		}
		if bits%8 != 0 || bits/8 != end-start {
			return tensorRange{}, fmt.Errorf("shape 与 dtype 计算出的大小和 data_offsets 不符")
		}
	} else {
		l.warn(fmt.Sprintf("未知 safetensors 数据类型 %q，按 data_offsets 统计字节", dtype))
	}
	return tensorRange{start, end}, l.add(name, dtypeName(dtype), end-start)
}

func (l *ledger) readSafeTensors(ctx context.Context, f *os.File, size int64, shard *loadedShard) error {
	var headerLen uint64
	if err := binary.Read(f, binary.LittleEndian, &headerLen); err != nil {
		return err
	}
	if headerLen == 0 || headerLen > maxSafeHeader || headerLen > uint64(size-8) {
		return fmt.Errorf("safetensors 头长度无效: %d", headerLen)
	}
	header := make([]byte, headerLen)
	if _, err := io.ReadFull(f, header); err != nil {
		return err
	}
	if !utf8.Valid(header) {
		return fmt.Errorf("safetensors 头不是 UTF-8")
	}
	dataSize := uint64(size-8) - headerLen
	// 按键解码，避免 JSON 对象中的重名张量被 map 静默覆盖。
	dec := json.NewDecoder(bytes.NewReader(header))
	dec.UseNumber()
	var ranges []tensorRange
	if open, err := dec.Token(); err != nil || open != json.Delim('{') {
		return fmt.Errorf("无效的 safetensors 头")
	}
	for dec.More() {
		if err := ctx.Err(); err != nil {
			return err
		}
		key, err := dec.Token()
		if err != nil {
			return err
		}
		name := key.(string)
		if name == "__metadata__" {
			var skip json.RawMessage
			if err := dec.Decode(&skip); err != nil {
				return err
			}
			continue
		}
		r, err := l.readSafeTensor(dec, name, dataSize)
		if err != nil {
			return fmt.Errorf("张量 %q: %w", name, err)
		}
		ranges = append(ranges, r)
		shard.names = append(shard.names, name)
	}
	if close, err := dec.Token(); err != nil || close != json.Delim('}') {
		return fmt.Errorf("safetensors 头不完整")
	}
	if _, err := dec.Token(); !errors.Is(err, io.EOF) {
		return fmt.Errorf("safetensors 头包含多余数据")
	}
	return checkRanges(ranges, dataSize, true)
}
