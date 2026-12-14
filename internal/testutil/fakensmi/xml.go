package fakensmi

import "local-llm-monitor/internal/testutil"

func GenerateXML() ([]byte, error) {
	return testutil.LoadFixture("nvidia-smi.xml")
}
