#!/usr/bin/env bash
# 对着这个仓库真正的服务端，在模拟器上走一遍绑定和启停。
# 用法：bash tools/e2e.sh <模拟器序列号>，比如 emulator-5582。需要 Docker 和 Go。
# 只会动名字叫 llmon-e2e 的容器和镜像，以及模拟器上的 llmon.app.dev。
set -euo pipefail
cd "$(dirname "$0")/.."
exec python3 tools/e2e/run.py "${1:?请写模拟器序列号，比如 emulator-5582}"
