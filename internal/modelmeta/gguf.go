package modelmeta

import (
	"bufio"
	"context"
	"encoding/binary"
	"fmt"
	"io"
	"math"
	"os"
	"strings"
)

// GGML 类型编号与 general.file_type 是两套编号，不能混用。
var ggmlTypes = map[uint32]struct {
	name         string
	block, bytes uint64
}{
	0: {"F32", 1, 4}, 1: {"F16", 1, 2}, 2: {"Q4_0", 32, 18}, 3: {"Q4_1", 32, 20},
	6: {"Q5_0", 32, 22}, 7: {"Q5_1", 32, 24}, 8: {"Q8_0", 32, 34}, 9: {"Q8_1", 32, 36},
	10: {"Q2_K", 256, 84}, 11: {"Q3_K", 256, 110}, 12: {"Q4_K", 256, 144}, 13: {"Q5_K", 256, 176}, 14: {"Q6_K", 256, 210}, 15: {"Q8_K", 256, 292},
	16: {"IQ2_XXS", 256, 66}, 17: {"IQ2_XS", 256, 74}, 18: {"IQ3_XXS", 256, 98}, 19: {"IQ1_S", 256, 50}, 20: {"IQ4_NL", 32, 18}, 21: {"IQ3_S", 256, 110}, 22: {"IQ2_S", 256, 82}, 23: {"IQ4_XS", 256, 136},
	24: {"I8", 1, 1}, 25: {"I16", 1, 2}, 26: {"I32", 1, 4}, 27: {"I64", 1, 8}, 28: {"F64", 1, 8}, 29: {"IQ1_M", 256, 56}, 30: {"BF16", 1, 2},
	34: {"TQ1_0", 256, 54}, 35: {"TQ2_0", 256, 66}, 39: {"MXFP4", 32, 17}, 40: {"NVFP4", 64, 36}, 41: {"Q1_0", 128, 18}, 42: {"Q2_0", 64, 18}, 43: {"F8_E4M3", 1, 1}, 143: {"PTQ1_0", 128, 28},
}

var ggufQuant = map[int]string{
	0: "F32", 1: "F16", 2: "Q4_0", 3: "Q4_1", 7: "Q8_0", 8: "Q5_0", 9: "Q5_1", 10: "Q2_K", 11: "Q3_K_S", 12: "Q3_K_M", 13: "Q3_K_L", 14: "Q4_K_S", 15: "Q4_K_M", 16: "Q5_K_S", 17: "Q5_K_M", 18: "Q6_K",
	19: "IQ2_XXS", 20: "IQ2_XS", 21: "Q2_K_S", 22: "IQ3_XS", 23: "IQ3_XXS", 24: "IQ1_S", 25: "IQ4_NL", 26: "IQ3_S", 27: "IQ3_M", 28: "IQ2_S", 29: "IQ2_M", 30: "IQ4_XS", 31: "IQ1_M", 32: "BF16", 36: "TQ1_0", 37: "TQ2_0", 38: "MXFP4", 39: "NVFP4", 40: "Q1_0", 41: "Q2_0", 42: "F8_E4M3", 143: "PTQ1_0",
}

const maxGGUFHeader = 512 << 20

// 首次读取失败后停止移动游标，调用方在每个变长字段或记录结束时检查错误。
type ggufReader struct {
	*bufio.Reader
	ctx              context.Context
	err              error
	buf              [8]byte
	retainedElements uint64
}

func (r *ggufReader) uint(width int) uint64 {
	if r.err != nil {
		return 0
	}
	if _, r.err = io.ReadFull(r.Reader, r.buf[:width]); r.err != nil {
		return 0
	}
	switch width {
	case 1:
		return uint64(r.buf[0])
	case 2:
		return uint64(binary.LittleEndian.Uint16(r.buf[:]))
	case 4:
		return uint64(binary.LittleEndian.Uint32(r.buf[:]))
	default:
		return binary.LittleEndian.Uint64(r.buf[:])
	}
}

func (r *ggufReader) str(limit uint64) string {
	n := r.uint(8)
	if n > maxGGUFHeader || (limit > 0 && n > limit) {
		r.err = fmt.Errorf("GGUF 字符串长度超限: %d", n)
	}
	if r.err != nil {
		return ""
	}
	if limit == 0 {
		_, r.err = r.Discard(int(n))
		return ""
	}
	b := make([]byte, n)
	_, r.err = io.ReadFull(r.Reader, b)
	return string(b)
}

var scalarWidth = [...]int{1, 1, 2, 2, 4, 4, 4, 1, 0, 0, 8, 8, 8}

func (r *ggufReader) value(t uint64, keep bool, depth int) any {
	if r.err != nil {
		return nil
	}
	if t >= uint64(len(scalarWidth)) || depth > 8 {
		r.err = fmt.Errorf("GGUF 元数据类型或嵌套深度无效: %d", t)
		return nil
	}
	switch t {
	case 8:
		if !keep {
			return r.str(0)
		}
		return r.str(4096)
	case 9:
		elem, n := r.uint(4), r.uint(8)
		if elem >= uint64(len(scalarWidth)) || n > 1<<24 {
			r.err = fmt.Errorf("GGUF 数组类型或长度无效: %d, %d", elem, n)
			return nil
		}
		// 词表等大数组只推进游标，不创建整份切片。变长元素必须逐个跳过。
		keep = keep && n <= maxLayers && depth == 0 && elem != 9
		if keep {
			r.retainedElements += n
			if r.retainedElements > 8*maxLayers {
				r.err = fmt.Errorf("GGUF 层配置数组总长度超限")
				return nil
			}
		}
		if w := scalarWidth[elem]; !keep && w != 0 && r.err == nil {
			_, r.err = r.Discard(int(n) * w)
			return nil
		}
		var values []any
		for i := uint64(0); i < n && r.err == nil; i++ {
			if i%4096 == 0 {
				r.err = r.ctx.Err()
			}
			v := r.value(elem, keep, depth+1)
			if keep {
				values = append(values, v)
			}
		}
		return values
	}
	v := r.uint(scalarWidth[t])
	switch t {
	case 1:
		return float64(int8(v))
	case 3:
		return float64(int16(v))
	case 5:
		return float64(int32(v))
	case 6:
		return float64(math.Float32frombits(uint32(v)))
	case 7:
		return v != 0
	case 11:
		return float64(int64(v))
	case 12:
		return math.Float64frombits(v)
	default:
		return float64(v)
	}
}

func (r *ggufReader) metadata() (config, uint64, error) {
	if r.uint(4) != 0x46554747 {
		return nil, 0, fmt.Errorf("无效的 GGUF 魔数")
	}
	if version := r.uint(4); version != 2 && version != 3 {
		return nil, 0, fmt.Errorf("不支持的 GGUF 版本 %d", version)
	}
	tensors, keys := r.uint(8), r.uint(8)
	if tensors > 1<<21 || keys > 1<<16 {
		return nil, 0, fmt.Errorf("GGUF 张量或元数据数量超限")
	}
	c := config{}
	for range keys {
		key, t := r.str(1024), r.uint(4)
		keep := !strings.HasPrefix(key, "tokenizer.") && (t != 8 || key == "general.architecture")
		if t == 9 {
			_, field, _ := strings.Cut(key, ".")
			switch field {
			case "sliding_window_pattern", "attention.sliding_window_pattern", "attention.recurrent_layers", "attention.head_count_kv", "attention.head_count", "layer_types":
				keep = true
			default:
				keep = false
			}
		}
		v := r.value(t, keep, 0)
		if r.err != nil {
			return nil, 0, r.err
		}
		if keep {
			c[key] = v
		}
	}
	return c, tensors, r.err
}

func (l *ledger) readGGUF(ctx context.Context, f *os.File, size int64) (config, error) {
	limited := &io.LimitedReader{R: f, N: maxGGUFHeader}
	r := ggufReader{Reader: bufio.NewReaderSize(limited, 32<<10), ctx: ctx}
	c, n, err := r.metadata()
	if err != nil {
		return nil, err
	}
	alignment := uint64(32)
	if c["general.alignment"] != nil {
		alignment = uint64(c.num("general.alignment"))
		if alignment == 0 || alignment&(alignment-1) != 0 {
			return nil, fmt.Errorf("无效的 GGUF 数据对齐值 %d", alignment)
		}
	}
	var ranges []tensorRange
	for range n {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		name, dims := r.str(4096), r.uint(4)
		if dims < 1 || dims > 4 {
			return nil, fmt.Errorf("张量 %q 的维数无效", name)
		}
		elements := uint64(1)
		var dim0 uint64
		for i := range dims {
			d := r.uint(8)
			if i == 0 {
				dim0 = d
			}
			if d == 0 || d > math.MaxUint64/elements {
				return nil, fmt.Errorf("张量 %q 的元素数量无效", name)
			}
			elements *= d
		}
		t, offset := uint32(r.uint(4)), r.uint(8)
		if r.err != nil {
			return nil, r.err
		}
		if offset%alignment != 0 {
			return nil, fmt.Errorf("张量 %q 的偏移 %d 未按 %d 字节对齐", name, offset, alignment)
		}
		typ, known := ggmlTypes[t]
		var bytes uint64
		if known {
			if dim0%typ.block != 0 {
				return nil, fmt.Errorf("张量 %q 的首维 %d 不是 %s 块大小 %d 的整数倍", name, dim0, typ.name, typ.block)
			}
			blocks := elements / typ.block
			if blocks > math.MaxUint64/typ.bytes {
				return nil, fmt.Errorf("张量 %q 大小溢出", name)
			}
			bytes = blocks * typ.bytes
		} else {
			l.warn(fmt.Sprintf("未知 ggml_type %d，未计入该类型的张量字节", t))
		}
		if offset > uint64(size) || bytes > uint64(size)-offset {
			return nil, fmt.Errorf("张量 %q 数据越界", name)
		}
		ranges = append(ranges, tensorRange{offset, offset + bytes})
		if err := l.add(name, typ.name, bytes); err != nil {
			return nil, err
		}
	}
	if n == 0 {
		return c, nil
	}
	pos := uint64(maxGGUFHeader - limited.N - int64(r.Buffered()))
	start := (pos + alignment - 1) &^ (alignment - 1)
	if start > uint64(size) {
		return nil, fmt.Errorf("GGUF 张量数据越界")
	}
	return c, checkRanges(ranges, uint64(size)-start, false)
}

func (l *ledger) configureGGUF(c config) {
	if v, ok := c["general.file_type"].(float64); ok {
		l.Quantization = ggufQuant[int(v)]
	}
	prefix := c.str("general.architecture") + "."
	fields := config{"general.architecture": c["general.architecture"]}
	for key, v := range c {
		if strings.HasPrefix(key, prefix) {
			fields[strings.TrimPrefix(key, prefix)] = v
		}
	}
	l.configure(fields)
}
