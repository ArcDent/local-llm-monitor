VERSION ?= dev
BINARY ?= local-llm-monitor
LDFLAGS := -s -w -X main.version=$(VERSION)

.PHONY: build build-web build-go test test-go test-web test-integration clean

build-web:
	npm --prefix web run build

build-go:
	CGO_ENABLED=0 go build -ldflags "$(LDFLAGS)" -o $(BINARY) ./cmd/local-llm-monitor

build: build-web build-go

test-go:
	go test -race ./...

test-web:
	npm --prefix web test

test-integration:
	./internal/testutil/linux-integration.sh ./...

test: build-web test-go test-web

clean:
	rm -f $(BINARY)
	rm -rf web/dist
