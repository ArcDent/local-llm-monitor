#!/usr/bin/env bash
set -euo pipefail
export LC_ALL=C
shopt -s nocaseglob nocasematch
cd "$(dirname "$0")/.."

die() { echo "$1" >&2; exit 1; }
heading() { printf '\n----------------------------------------------------------------\n%s\n\n' "$1"; }

licenses() {
    local file found=
    heading "$1"
    for file in "$2"/{LICENSE*,COPYING*,NOTICE*}; do
        [[ -f $file && -s $file ]] || continue
        # NOTICE 只补充署名，不能代替许可证。
        [[ ${file##*/} == NOTICE* ]] || found=yes
        printf '%s\n\n' "${file##*/}"
        cat "$file"
        printf '\n'
    done
    [[ $found ]] || die "$1 缺少许可证文件"
}

cat <<'INTRO'
This file contains the licenses and notices for third-party components distributed with local-llm-monitor.
local-llm-monitor itself is licensed under the GNU General Public License version 3 (GPL-3.0).

=== Server ===
INTRO
goroot=$(go env GOROOT)
# Homebrew 把 Go 的 LICENSE 放在 libexec 上一级。
if [[ $goroot == */libexec && ! -f $goroot/LICENSE ]]; then goroot=${goroot%/libexec}; fi
licenses "Go standard library $(go env GOVERSION)" "$goroot"
for arch in amd64 arm64; do
    CGO_ENABLED=0 GOOS=linux GOARCH=$arch go list -deps -f \
        '{{with .Module}}{{if not .Main}}{{.Path}} {{.Version}} {{.Dir}}{{end}}{{end}}' ./cmd/local-llm-monitor || exit 1
done | sort -u | while read -r name version dir; do licenses "$name $version" "$dir"; done

printf '\n=== Web ===\n'
# npm 还会列出项目本身和本地残留的无关包。
npm --prefix web ls --all --omit=dev --parseable --long | sed '1d;/:EXTRANEOUS/d' | sort -u |
while IFS=: read -r dir pkg _; do
    licenses "${pkg%@*} ${pkg##*@}" "$dir"
done
heading 'Hanken Grotesk 3.013 (Web and Android)'
font=web/src/assets/hanken-grotesk.LICENSE.txt
[[ -s $font ]] || die 'Hanken Grotesk 缺少许可证文件'
cat "$font"

printf '\n=== Android ===\n\n'
cat android/third-party.txt
awk '{for (i=2; i<=NF; i++) print $i, $1}' android/third-party.txt | sort -u -k1,1 |
while read -r license library; do
    heading "$license"
    [[ -s android/licenses/$license.txt ]] || die "$library 缺少 $license 许可证全文"
    cat "android/licenses/$license.txt"
done
for notice in android/licenses/NOTICE*; do
    heading "${notice##*/}"
    cat "$notice"
    printf '\n'
done
