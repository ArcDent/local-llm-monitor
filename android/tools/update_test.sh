#!/usr/bin/env bash
# 在模拟器上真的从旧版更新到新版一次，再确认换了签名的版本装不上。
# 用法：bash tools/update_test.sh <模拟器序列号>，比如 emulator-5584。
# 只会动模拟器上的 llmon.app.dev，签名文件是临时做的，用完就删。
set -euo pipefail
cd "$(dirname "$0")/.."
exec python3 tools/update/run.py "${1:?请写模拟器序列号，比如 emulator-5584}"
