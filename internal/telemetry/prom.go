package telemetry

import (
	"maps"
	"math"
	"slices"
	"strconv"
	"strings"
)

type promSample struct {
	labels    map[string]string
	seriesKey string
	value     float64
}

type promMetrics map[string][]promSample

func seriesKey(labels map[string]string) string {
	var key strings.Builder
	for _, name := range slices.Sorted(maps.Keys(labels)) {
		if name != "le" {
			key.WriteString(name)
			key.WriteByte('=')
			key.WriteString(strconv.Quote(labels[name]))
			key.WriteByte(',')
		}
	}
	return key.String()
}

// 只保留指定框架的非负读数。采样时间由调度器统一提供。
func parseProm(body []byte, prefix string) promMetrics {
	metrics := promMetrics{}
	for line := range strings.SplitSeq(string(body), "\n") {
		line = strings.TrimSpace(line)
		if line == "" || line[0] == '#' {
			continue
		}
		if prefix != "" {
			var ok bool
			line, ok = strings.CutPrefix(line, prefix)
			if !ok || len(line) == 0 || line[0] != ':' && line[0] != '_' {
				continue
			}
			line = line[1:]
		}
		i := strings.IndexAny(line, "{ \t")
		if i <= 0 {
			continue
		}
		name, rest := line[:i], line[i:]
		var labels map[string]string
		if rest[0] == '{' {
			labels, rest = promLabels(rest[1:])
			if labels == nil {
				continue
			}
		}
		fields := strings.Fields(rest)
		if len(fields) == 0 {
			continue
		}
		v, err := strconv.ParseFloat(fields[0], 64)
		if err != nil || v < 0 || math.IsNaN(v) || math.IsInf(v, 0) {
			continue
		}
		metrics[name] = append(metrics[name], promSample{labels, seriesKey(labels), v})
	}
	return metrics
}

func promLabels(s string) (map[string]string, string) {
	labels := map[string]string{}
	for {
		s = strings.TrimSpace(s)
		if rest, ok := strings.CutPrefix(s, "}"); ok {
			return labels, rest
		}
		key, rest, ok := strings.Cut(s, "=")
		key, rest = strings.TrimSpace(key), strings.TrimSpace(rest)
		if !ok || key == "" || !strings.HasPrefix(rest, `"`) {
			return nil, ""
		}
		// 标签值里可以有逗号、右花括号和转义引号。
		quoted, err := strconv.QuotedPrefix(rest)
		if err != nil {
			return nil, ""
		}
		labels[key], _ = strconv.Unquote(quoted)
		s = strings.TrimSpace(rest[len(quoted):])
		if strings.HasPrefix(s, ",") {
			s = s[1:]
		} else if !strings.HasPrefix(s, "}") {
			return nil, ""
		}
	}
}

func (m promMetrics) sum(name string) *float64 {
	var total float64
	for _, sample := range m[name] {
		total += sample.value
	}
	if len(m[name]) == 0 || math.IsInf(total, 0) {
		return nil
	}
	return &total
}

func (m promMetrics) avg(name string) *float64 {
	total := m.sum(name)
	if total == nil {
		return nil
	}
	return new(*total / float64(len(m[name])))
}

type metricKey struct{ name, series string }
type counterSeries map[metricKey]float64
type histogramSeries map[metricKey]*promHistogram

func (m promMetrics) counters(name, mode string) counterSeries {
	values := counterSeries{}
	for _, sample := range m[name] {
		if mode == "" || sample.labels["mode"] == mode {
			values[metricKey{name, sample.seriesKey}] = sample.value
		}
	}
	return values
}

// Prometheus 的桶计数同时沿时间和上界累加，先保留原值以检测重置。
type promHistogram struct {
	bounds     []float64
	cumulative []int64
	count      int64
	sum        *float64
}

func (m promMetrics) histograms(name string) histogramSeries {
	buckets := map[string][]promSample{}
	for _, sample := range m[name+"_bucket"] {
		buckets[sample.seriesKey] = append(buckets[sample.seriesKey], sample)
	}
	sums := map[string]*float64{}
	for _, sample := range m[name+"_sum"] {
		sums[sample.seriesKey] = &sample.value
	}
	result := histogramSeries{}
	for _, sample := range m[name+"_count"] {
		key := sample.seriesKey
		if h := parseHistogram(sample.value, sums[key], buckets[key]); h != nil {
			result[metricKey{name, key}] = h
		}
	}
	return result
}

func parseHistogram(count float64, sum *float64, samples []promSample) *promHistogram {
	if count >= math.MaxInt64 || count != math.Trunc(count) {
		return nil
	}
	h := &promHistogram{count: int64(count), sum: sum}
	buckets := map[float64]int64{}
	for _, sample := range samples {
		le, err := strconv.ParseFloat(sample.labels["le"], 64)
		if err != nil || math.IsNaN(le) || le < 0 || sample.value > count || sample.value != math.Trunc(sample.value) {
			return nil
		}
		if !math.IsInf(le, 1) {
			le *= 1000
			if math.IsInf(le, 1) {
				return nil
			}
			if _, seen := buckets[le]; !seen {
				h.bounds = append(h.bounds, le)
			}
		}
		buckets[le] += int64(sample.value)
	}
	if n, ok := buckets[math.Inf(1)]; ok && n != h.count {
		return nil
	}
	if len(buckets) == 0 {
		return h
	}
	slices.Sort(h.bounds)
	h.cumulative = make([]int64, len(h.bounds))
	var prev int64
	for i, bound := range h.bounds {
		n := buckets[bound]
		if n < prev || n > h.count {
			return nil
		}
		h.cumulative[i] = n
		prev = n
	}
	return h
}

func (h *promHistogram) delta(prev *promHistogram) (delta *NativeHistogram, reset bool) {
	if h == nil || prev == nil {
		return nil, h != prev
	}
	if !slices.Equal(h.bounds, prev.bounds) || h.count < prev.count || h.sum != nil && prev.sum != nil && *h.sum < *prev.sum {
		return nil, true
	}
	// 只有总数和耗时仍可算生成速度，但不能推断这些样本都溢出了。
	if h.cumulative == nil || prev.cumulative == nil {
		return nil, false
	}
	d := NativeHistogram{Counts: make([]int64, len(h.bounds))}
	var lower int64
	for i, n := range h.cumulative {
		increment := n - prev.cumulative[i]
		if increment < lower {
			return nil, true
		}
		d.Counts[i] = increment - lower
		lower = increment
	}
	d.Inf = h.count - prev.count - lower
	if d.Inf < 0 {
		return nil, true
	}
	if h.count == prev.count {
		return nil, false
	}
	d.Bounds = slices.Clone(h.bounds)
	return &d, false
}
