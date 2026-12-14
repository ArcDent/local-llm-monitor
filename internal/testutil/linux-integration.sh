#!/usr/bin/env bash
set -euo pipefail

if [[ "$(uname -s)" != Linux ]]; then
  echo '此脚本需要 Linux；只运行调用方明确指定的集成测试包。' >&2
  exit 1
fi
if [[ $# == 0 ]]; then
  echo '用法: internal/testutil/linux-integration.sh ./internal/<package>/...' >&2
  exit 2
fi
cd "$(dirname "$0")/../.."
export GOPROXY=off GOSUMDB=off
export GOCACHE="${GOCACHE:-/tmp/go-build-cache}"
bin="$(mktemp -d)"
trap 'rm -rf "$bin"' EXIT
CGO_ENABLED=0 go build -o "$bin/fake-llama-server" ./internal/testutil/cmd/fake-llama-server
CGO_ENABLED=0 go build -o "$bin/fake-nvidia-smi" ./internal/testutil/cmd/fake-nvidia-smi
export PATH="$bin:$PATH"
go test -tags linux_integration -p 1 "$@"
