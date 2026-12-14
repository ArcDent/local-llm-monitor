package testutil_test

import (
	"bytes"
	"encoding/json"
	"encoding/xml"
	"strings"
	"testing"

	"local-llm-monitor/internal/testutil"
)

func TestLoadSanitizedFixtures(t *testing.T) {
	cases := map[string][]string{
		"cpuinfo":               {"i9-13900H", "cpu cores\t: 14", "siblings\t: 20", "avx2"},
		"meminfo":               {"65011712 kB", "40894464 kB", "MemAvailable:"},
		"nvidia-smi.xml":        {"RTX 4080 Laptop", "12288 MiB", "8.9", "615.78", "<type>C</type>", "<type>G</type>", "<type>C+G</type>"},
		"llama-b12977-help.txt": {"b12977", "--fit", "--fit-target", "--n-cpu-moe", "--moe-cache-mib", "-ot", "--lora", "--override-kv", "--tools", "--mcp-servers-json", "--models-preset"},
		"models.ini":            {"[*]", "[chatbot]", "/opt/fixtures/", "mmproj"},
		"journal.jsonl":         {"[8200]", "launch_slot_", "print_timing", "release", "_SYSTEMD_INVOCATION_ID", "__CURSOR"},
		"sys/devices/system/cpu/cpu0/topology/thread_siblings_list": {"0,1"},
		"sys/devices/system/cpu/cpu19/topology/core_id":             {"13"},
		"sys/devices/system/node/node0/cpulist":                     {"0-19"},
	}
	for name, markers := range cases {
		data, err := testutil.LoadFixture(name)
		if err != nil {
			t.Fatalf("%s: %v", name, err)
		}
		for _, marker := range markers {
			if !bytes.Contains(data, []byte(marker)) {
				t.Errorf("%s missing %q", name, marker)
			}
		}
	}
	cpu, _ := testutil.LoadFixture("cpuinfo")
	if count := strings.Count(string(cpu), "processor\t:"); count != 20 {
		t.Fatalf("CPU threads = %d", count)
	}
	gpu, _ := testutil.LoadFixture("nvidia-smi.xml")
	var document anyXML
	if err := xml.Unmarshal(gpu, &document); err != nil {
		t.Fatal(err)
	}
	logs, _ := testutil.LoadFixture("journal.jsonl")
	for _, line := range bytes.Split(bytes.TrimSpace(logs), []byte("\n")) {
		var row map[string]any
		if err := json.Unmarshal(line, &row); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := testutil.LoadFixture("../go.mod"); err == nil {
		t.Fatal("fixture loader escaped embedded data")
	}
}

type anyXML struct{ XMLName xml.Name }
