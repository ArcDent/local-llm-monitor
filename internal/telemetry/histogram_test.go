package telemetry

import (
	"math"
	"reflect"
	"testing"
)

func TestNativeHistogramPercentile(t *testing.T) {
	h := NativeHistogram{Bounds: []float64{10, 30}, Counts: []int64{4, 16}}
	for _, tc := range []struct {
		p, want float64
	}{
		{.1, 5}, {.2, 10}, {.5, 17.5}, {.95, 28.75},
	} {
		if v, lower := NativeHistogramPercentile(h, tc.p); v == nil || *v != tc.want || lower {
			t.Fatal(tc, v, lower)
		}
	}
	h.Inf = 3
	if v, lower := NativeHistogramPercentile(h, .95); v == nil || *v != 30 || !lower {
		t.Fatal(v, lower)
	}
	for _, empty := range []NativeHistogram{{}, {Inf: 2}} {
		if v, lower := NativeHistogramPercentile(empty, .5); v != nil || lower {
			t.Fatal(v, lower)
		}
	}
}

func TestMergeNativeHistogram(t *testing.T) {
	a := NativeHistogram{[]float64{10, 30}, []int64{7, 11}, 1}
	b := NativeHistogram{[]float64{5, 15, 30, 50}, []int64{1, 6, 9, 5}, 2}
	want := NativeHistogram{[]float64{5, 10, 15, 30}, []int64{4, 7, 5, 18}, 8}
	for _, got := range []NativeHistogram{MergeNativeHistogram(a, b), MergeNativeHistogram(b, a)} {
		if !reflect.DeepEqual(got, want) || got.total() != a.total()+b.total() {
			t.Fatal(got)
		}
	}
	// 跨越 30 毫秒的有限桶不能给出严格溢出下限。
	cut := MergeNativeHistogram(a, NativeHistogram{[]float64{20, 40}, []int64{10, 7}, 1})
	if !reflect.DeepEqual(cut, NativeHistogram{[]float64{10, 20, 30}, []int64{12, 10, 13}, 2}) {
		t.Fatal(cut)
	}
	if v, lower := NativeHistogramPercentile(cut, .9); v == nil || lower || *v >= 30 {
		t.Fatal(v, lower)
	}
	finite := MergeNativeHistogram(NativeHistogram{[]float64{10}, []int64{2}, 0}, NativeHistogram{[]float64{20}, []int64{10}, 0})
	if v, lower := NativeHistogramPercentile(finite, .95); v == nil || lower || *v <= 10 || *v > 20 || finite.Inf != 0 || finite.total() != 12 {
		t.Fatal(finite, v, lower)
	}
	cloned := MergeNativeHistogram(NativeHistogram{}, a)
	cloned.Counts[0]++
	cloned.Bounds[0]++
	if a.Counts[0] != 7 || a.Bounds[0] != 10 {
		t.Fatal("合并结果改写了原始分布")
	}
	if got := MergeNativeHistogram(a, a); !reflect.DeepEqual(got, NativeHistogram{a.Bounds, []int64{14, 22}, 2}) {
		t.Fatal(got)
	}
}

func TestDecodeHistogramCompatibility(t *testing.T) {
	for _, raw := range []string{"", " null "} {
		h, err := decodeHistogram(raw, TTFTBucketsMs, 0)
		if err != nil || h.Requests != nil || h.Native.total() != 0 {
			t.Fatal(h, err)
		}
	}
	for _, raw := range []string{`[0,1]`, `{"bounds":[1],"counts":[]}`, `{"bounds":[2,1],"counts":[1,1]}`} {
		if _, err := decodeHistogram(raw, TTFTBucketsMs, 0); err == nil {
			t.Fatal(raw)
		}
	}
	h := latencyHistograms{ttft: NativeHistogram{[]float64{2}, []int64{0}, 3}, itl: NativeHistogram{[]float64{5}, []int64{1}, 3}}
	p := h.point("id", 1)
	if !p.TTFTP50LowerBound || !p.TTFTP95LowerBound || !p.ITLP50LowerBound || !p.ITLP95LowerBound || *p.TTFTP50 != 2 || *p.ITLP95 != 5 {
		t.Fatal(p)
	}
}

func checkNativePoint(t *testing.T, p LatencyPoint, p50, p95 float64) {
	t.Helper()
	if p.InstanceID != "i" || p.TTFTNoQueue || p.TTFTP50LowerBound || p.TTFTP95LowerBound || p.ITLP50LowerBound || !p.ITLP95LowerBound ||
		math.Abs(*p.TTFTP50-p50) > 1e-8 || math.Abs(*p.TTFTP95-p95) > 1e-8 || *p.ITLP50 != 20 || *p.ITLP95 != 50 {
		t.Fatalf("首 token 延迟和 token 间隔分位数不符: %+v", p)
	}
}
