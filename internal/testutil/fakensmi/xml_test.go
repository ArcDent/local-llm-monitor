package fakensmi_test

import (
	"bytes"
	"testing"

	"local-llm-monitor/internal/testutil"
	"local-llm-monitor/internal/testutil/fakensmi"
)

func TestGenerateXMLUsesSanitizedSample(t *testing.T) {
	want, err := testutil.LoadFixture("nvidia-smi.xml")
	if err != nil {
		t.Fatal(err)
	}
	got, err := fakensmi.GenerateXML()
	if err != nil || !bytes.Equal(got, want) {
		t.Fatalf("XML differs from fixture: %v", err)
	}
}
