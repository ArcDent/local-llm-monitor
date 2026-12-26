#!/usr/bin/env bash
set -euo pipefail

die() { printf '版本号不对：%s\n' "$*" >&2; exit 1; }

[[ $# == 1 && $1 =~ ^v([0-9]+)\.0*([0-9]+)\.0*([0-9]+)$ ]] || die 'tag 应写成 v主.次.修订，例如 v0.4.0'
major=${BASH_REMATCH[1]}
minor=${BASH_REMATCH[2]}
patch=${BASH_REMATCH[3]}
(( ${#minor} <= 3 )) || die '次版本必须小于 1000'
(( ${#patch} <= 3 )) || die '修订必须小于 1000'

# 次版本和修订各占三位，直接拼十进制，主版本再大也不会算溢出。
printf '%s\n' "${1#v}"
printf '%s%03d%03d\n' "$major" "$minor" "$patch" | sed 's/^0*//;s/^$/0/'
