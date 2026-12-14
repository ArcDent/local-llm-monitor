package main

import (
	"log"
	"net"
	"net/http"
	"os"
	"strconv"
	"time"

	"local-llm-monitor/internal/testutil"
	"local-llm-monitor/internal/testutil/fakellama"
)

func duration(name string) time.Duration {
	value := os.Getenv(name)
	if value == "" {
		return 0
	}
	parsed, err := time.ParseDuration(value)
	if err != nil {
		log.Fatal(err)
	}
	return parsed
}

func main() {
	if len(os.Args) == 2 {
		switch os.Args[1] {
		case "--version":
			os.Stdout.WriteString("llama.cpp b12977 (fake)\n")
			return
		case "--help":
			data, err := testutil.LoadFixture("llama-b12977-help.txt")
			if err != nil {
				log.Fatal(err)
			}
			os.Stdout.Write(data)
			return
		}
	}
	addr := os.Getenv("FAKE_LLAMA_ADDR")
	if addr == "" {
		addr = "127.0.0.1:8200"
	}
	_, portText, err := net.SplitHostPort(addr)
	if err != nil {
		log.Fatal(err)
	}
	port, err := strconv.Atoi(portText)
	if err != nil {
		log.Fatal(err)
	}
	server := fakellama.NewServer(fakellama.Config{
		APIKey: os.Getenv("FAKE_LLAMA_API_KEY"), MMProj: os.Getenv("FAKE_LLAMA_MMPROJ"),
		LoadDelay: duration("FAKE_LLAMA_LOAD_DELAY"), FailHealth: os.Getenv("FAKE_LLAMA_FAIL_HEALTH") == "1",
		NextTokenArray: os.Getenv("FAKE_LLAMA_NEXT_TOKEN_ARRAY") == "1",
		SleepIdle:      duration("FAKE_LLAMA_SLEEP_IDLE"), Port: port, Args: os.Args, LogWriter: os.Stdout,
	})
	log.Fatal(http.ListenAndServe(addr, server))
}
