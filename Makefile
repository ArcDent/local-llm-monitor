VERSION ?= dev
BINARY ?= local-llm-monitor
REPO ?= ArcDent/local-llm-monitor
LDFLAGS := -s -w -X main.version=$(VERSION)

.PHONY: build build-web build-go dist test test-go test-web test-integration clean

build-web:
	npm --prefix web run build

build-go:
	CGO_ENABLED=0 go build -ldflags "$(LDFLAGS)" -o $(BINARY) ./cmd/local-llm-monitor

build: build-web build-go

# 发布用的 5 个附件。install.sh 写入仓库和版本后，只从同一个 tag 下载。
dist: build-web
	rm -rf dist && mkdir dist
	for arch in amd64 arm64; do \
		CGO_ENABLED=0 GOOS=linux GOARCH=$$arch go build -trimpath -ldflags "$(LDFLAGS)" -o dist/$(BINARY)-linux-$$arch ./cmd/local-llm-monitor || exit 1; \
	done
	sed -e 's|@REPO@|$(REPO)|' -e 's|@VERSION@|$(VERSION)|' install.sh > dist/install.sh
	bash scripts/third-party-licenses.sh > dist/THIRD_PARTY_LICENSES.txt
	cd dist && shasum -a 256 $(BINARY)-linux-amd64 $(BINARY)-linux-arm64 install.sh THIRD_PARTY_LICENSES.txt > SHA256SUMS

test-go:
	go test -race ./...

test-web:
	npm --prefix web test

test-integration:
	./internal/testutil/linux-integration.sh ./...

test: build-web test-go test-web

clean:
	rm -f $(BINARY)
	rm -rf web/dist dist
