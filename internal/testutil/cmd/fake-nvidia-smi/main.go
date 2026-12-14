package main

import (
	"log"
	"os"
	"time"

	"local-llm-monitor/internal/testutil/fakensmi"
)

func main() {
	if delay := os.Getenv("FAKE_NVIDIA_SMI_DELAY"); delay != "" {
		duration, err := time.ParseDuration(delay)
		if err != nil {
			log.Fatal(err)
		}
		time.Sleep(duration)
	}
	data, err := fakensmi.GenerateXML()
	if err != nil {
		log.Fatal(err)
	}
	if _, err := os.Stdout.Write(data); err != nil {
		log.Fatal(err)
	}
}
