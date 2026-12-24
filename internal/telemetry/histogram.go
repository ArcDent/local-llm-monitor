package telemetry

import (
	"encoding/json"
	"errors"
	"slices"
	"strings"
)

// NativeHistogram 保留框架上报的毫秒上界，Counts 是各区间内的非累计计数。
type NativeHistogram struct {
	Bounds []float64 `json:"bounds"`
	Counts []int64   `json:"counts"`
	Inf    int64     `json:"inf"`
}

func (h NativeHistogram) total() int64 {
	n := h.Inf
	for _, c := range h.Counts {
		n += c
	}
	return n
}

// NativeHistogramPercentile 在有限桶内线性插值，溢出时只返回下限。
func NativeHistogramPercentile(h NativeHistogram, p float64) (val *float64, lowerBound bool) {
	total := h.total()
	if total <= 0 || len(h.Bounds) != len(h.Counts) {
		return nil, false
	}
	rank := p * float64(total)
	var prev int64
	var low float64
	for i, high := range h.Bounds {
		c := h.Counts[i]
		if c > 0 && float64(prev+c) >= rank {
			ratio := min(1, max(0, (rank-float64(prev))/float64(c)))
			return new(low + (high-low)*ratio), false
		}
		prev += c
		low = high
	}
	if h.Inf > 0 && len(h.Bounds) > 0 {
		return &low, true
	}
	return nil, false
}

func (h NativeHistogram) clone() NativeHistogram {
	return NativeHistogram{Bounds: slices.Clone(h.Bounds), Counts: slices.Clone(h.Counts), Inf: h.Inf}
}

func MergeNativeHistogram(a, b NativeHistogram) NativeHistogram {
	if len(a.Bounds) == 0 && a.Inf == 0 {
		return b.clone()
	}
	if len(b.Bounds) == 0 && b.Inf == 0 {
		return a.clone()
	}
	if slices.Equal(a.Bounds, b.Bounds) {
		out := a.clone()
		for i, n := range b.Counts {
			out.Counts[i] += n
		}
		out.Inf += b.Inf
		return out
	}
	if len(a.Bounds) == 0 || len(b.Bounds) == 0 {
		return NativeHistogram{Inf: a.total() + b.total()}
	}
	bounds := slices.Concat(a.Bounds, b.Bounds)
	slices.Sort(bounds)
	// 只有真实溢出才限制合并上界，否则保留全部有限桶。
	capBound := bounds[len(bounds)-1]
	for _, src := range []NativeHistogram{a, b} {
		if src.Inf > 0 {
			capBound = min(capBound, src.Bounds[len(src.Bounds)-1])
		}
	}
	last, _ := slices.BinarySearch(bounds, capBound)
	bounds = slices.Compact(bounds[:last+1])
	out := NativeHistogram{Bounds: bounds, Counts: make([]int64, len(bounds)), Inf: a.Inf + b.Inf}
	for _, src := range []NativeHistogram{a, b} {
		j := 0
		var low float64
		for i, high := range src.Bounds {
			n := src.Counts[i]
			if high > capBound {
				if low >= capBound {
					out.Inf += n
				} else {
					// 跨界桶无法证明所有读数都溢出，保守归入最后一个有限桶。
					out.Counts[len(bounds)-1] += n
				}
				low = high
				continue
			}
			// 两份上界的并集包含 high，整数分配后的余数都归入原区间的末桶。
			left, remaining := low, n
			for bounds[j] < high {
				part := int64(float64(n) * (bounds[j] - left) / (high - low))
				out.Counts[j] += part
				remaining -= part
				left = bounds[j]
				j++
			}
			out.Counts[j] += remaining
			j++
			low = high
		}
	}
	return out
}

// 逐请求摘要使用固定的 24 个桶。缺少延迟值的请求也计入 RequestCount。
type latencyBuckets struct {
	Kind         string          `json:"kind"`
	Native       NativeHistogram `json:"native,omitzero"`
	Requests     []int64         `json:"requests,omitempty"`
	RequestCount int64           `json:"request_count"`
}

func decodeHistogram(raw string, bounds []float64, count int64) (latencyBuckets, error) {
	var row struct {
		latencyBuckets
		NativeHistogram // 旧版原生直方图直接存放在顶层。
	}
	raw = strings.TrimSpace(raw)
	if raw == "" || raw == "null" {
		return latencyBuckets{}, nil
	}
	if raw[0] == '[' {
		if err := json.Unmarshal([]byte(raw), &row.Requests); err != nil {
			return latencyBuckets{}, err
		}
		row.RequestCount = count
	} else {
		if err := json.Unmarshal([]byte(raw), &row); err != nil {
			return latencyBuckets{}, err
		}
		if row.Kind == "" {
			row.Native = row.NativeHistogram
		}
	}
	if err := row.Native.validate(); err != nil {
		return latencyBuckets{}, err
	}
	if row.Requests != nil || row.RequestCount > 0 {
		requests := NativeHistogram{Bounds: bounds, Counts: row.Requests}
		if err := requests.validate(); err != nil {
			return latencyBuckets{}, err
		}
	}
	return row.latencyBuckets, nil
}

func (h NativeHistogram) validate() error {
	if len(h.Bounds) != len(h.Counts) {
		return errors.New("延迟直方图桶数量不匹配")
	}
	if h.Inf < 0 {
		return errors.New("延迟直方图溢出桶计数无效")
	}
	for i, bound := range h.Bounds {
		if bound < 0 || i > 0 && bound <= h.Bounds[i-1] || h.Counts[i] < 0 {
			return errors.New("延迟直方图上界或桶计数无效")
		}
	}
	return nil
}

type latencyHistograms struct {
	ttft, itl     NativeHistogram
	nativeCount   int64
	nativeNoQueue bool
	requests      distribution
}

// 同一分钟切换框架时，短窗口会去掉逐请求摘要，仍需区分原生桶是否含排队。
const combinedNativeNoQueue = "combined_native_no_queue"

func decodeLatency(a, b string, noQueue bool, count int64) (latencyHistograms, error) {
	ttft, err := decodeHistogram(a, TTFTBucketsMs, count)
	if err != nil {
		return latencyHistograms{}, err
	}
	itl, err := decodeHistogram(b, ITLBucketsMs, count)
	if err != nil {
		return latencyHistograms{}, err
	}
	requests := distribution{ttft: ttft.Requests, itl: itl.Requests, noQueue: noQueue, count: max(ttft.RequestCount, itl.RequestCount)}
	nativeNoQueue := noQueue && (requests.count == 0 || ttft.Kind == combinedNativeNoQueue)
	return latencyHistograms{ttft: ttft.Native, itl: itl.Native, nativeCount: count - requests.count, requests: requests, nativeNoQueue: nativeNoQueue}, nil
}

func (h *latencyHistograms) add(row latencyHistograms) {
	h.ttft = MergeNativeHistogram(h.ttft, row.ttft)
	h.itl = MergeNativeHistogram(h.itl, row.itl)
	h.nativeCount += row.nativeCount
	h.nativeNoQueue = h.nativeNoQueue || row.nativeNoQueue
	addCounts := func(dst, src []int64) []int64 {
		if dst == nil {
			return src
		}
		for i, n := range src {
			dst[i] += n
		}
		return dst
	}
	h.requests.ttft = addCounts(h.requests.ttft, row.requests.ttft)
	h.requests.itl = addCounts(h.requests.itl, row.requests.itl)
	h.requests.noQueue = h.requests.noQueue || row.requests.noQueue
	h.requests.count += row.requests.count
}

// 先合并同来源的桶，再对每项指标插值，避免空桶改变另一来源的分位数。
func latencyPercentiles(native NativeHistogram, bounds []float64, counts []int64) (p50, p95 *float64, lower50, lower95 bool) {
	if native.total() == 0 {
		return HistogramPercentile(bounds, counts, .5), HistogramPercentile(bounds, counts, .95), false, false
	}
	requests := NativeHistogram{Bounds: bounds, Counts: counts}
	if requests.total() > 0 {
		native = MergeNativeHistogram(native, requests)
	}
	p50, lower50 = NativeHistogramPercentile(native, .5)
	p95, lower95 = NativeHistogramPercentile(native, .95)
	return
}

func (h latencyHistograms) point(id string, ts int64) LatencyPoint {
	p := LatencyPoint{InstanceID: id, TS: ts, TTFTNoQueue: h.nativeNoQueue || h.requests.noQueue}
	p.TTFTP50, p.TTFTP95, p.TTFTP50LowerBound, p.TTFTP95LowerBound = latencyPercentiles(h.ttft, TTFTBucketsMs, h.requests.ttft)
	p.ITLP50, p.ITLP95, p.ITLP50LowerBound, p.ITLP95LowerBound = latencyPercentiles(h.itl, ITLBucketsMs, h.requests.itl)
	return p
}
