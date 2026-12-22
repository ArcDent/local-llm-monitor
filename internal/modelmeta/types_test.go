package modelmeta

import (
	"slices"
	"testing"
)

func TestRoutedExpertWholeExpsByLayer(t *testing.T) {
	l := newLedger(FormatGGUF)
	add := func(name string, size uint64) {
		t.Helper()
		if err := l.add(name, "F16", size); err != nil {
			t.Fatal(err)
		}
	}
	add("blk.0.ffn_down.0.weight", 2)
	add("blk.1.ffn_gate_exps.weight", 2)
	add("blk.1.ffn_up_exps.weight", 2)
	add("blk.2.ffn_gate_up_exps.weight", 2)
	if got := l.RoutedExpertWholeExpsByLayer; !slices.Equal(got, []bool{false, true, true}) {
		t.Fatal(got)
	}
	l.expertTensors = maxRoutedExpertTensors
	add("blk.1.ffn_down_exps.weight", 2)
	add("blk.2.experts.0.weight", 2)
	add("blk.2.ffn_down_exps.weight", 2)
	add("blk.4.ffn_gate_up_exps.weight", 2)
	add("blk.3.ffn_down.0.weight", 0)
	add("blk.3.ffn_up_exps.weight", 2)
	want := []bool{false, true, false, false, true}
	if !l.RoutedExpertTensorsTruncated || !slices.Equal(l.RoutedExpertWholeExpsByLayer, want) {
		t.Fatal("张量明细截断后的布局不正确", l.RoutedExpertWholeExpsByLayer)
	}
	cloned := l.Clone()
	if !slices.Equal(cloned.RoutedExpertWholeExpsByLayer, want) {
		t.Fatal(cloned.RoutedExpertWholeExpsByLayer)
	}
	cloned.RoutedExpertWholeExpsByLayer[1] = false
	if !l.RoutedExpertWholeExpsByLayer[1] {
		t.Fatal("副本改写了原始布局标记")
	}
}
