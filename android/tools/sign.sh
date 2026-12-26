#!/usr/bin/env bash
set +x
set -euo pipefail

die() { printf '签名失败：%s\n' "$*" >&2; exit 1; }

cert=$(dirname "$0")/../signing-cert.sha256
if [[ ! -s $cert ]] || ! expected=$(tr 'A-F' 'a-f' < "$cert") || [[ ! $expected =~ ^[0-9a-f]{64}$ ]]; then
	die '请先在 signing-cert.sha256 填入签名证书的 SHA-256 摘要，写成 64 位十六进制数'
fi
[[ -n ${ANDROID_KEYSTORE_BASE64:-} && -n ${ANDROID_KEY_ALIAS:-} &&
	-n ${ANDROID_KEYSTORE_PASSWORD:-} && -n ${ANDROID_KEY_PASSWORD:-} ]] || die '请填齐签名文件、别名和两个密码'

umask 077
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
trap 'exit 130' HUP INT TERM PIPE
zipalign -P 16 4 "$1" "$work/aligned.apk" || die '安装包没有对齐'
printf '%s' "$ANDROID_KEYSTORE_BASE64" | base64 -d > "$work/keystore" || die '签名文件不是有效的 Base64'

# 密码只从环境变量读，签名工具的报错里也可能带有别名。
apksigner sign --ks "$work/keystore" --ks-key-alias "$ANDROID_KEY_ALIAS" \
	--ks-pass env:ANDROID_KEYSTORE_PASSWORD --key-pass env:ANDROID_KEY_PASSWORD \
	--out "$work/signed.apk" "$work/aligned.apk" >/dev/null 2>&1 || die '请核对签名文件、别名和密码'

# 核对前不把安装包移出临时目录，失败时连同签名文件一起删掉。
actual=$(apksigner verify --print-certs "$work/signed.apk" |
	sed -n 's/^.*Signer.* certificate SHA-256 digest: //p' | sort -u) || die '安装包的签名没有通过验证'
[[ $actual == "$expected" ]] || die '签名证书和 signing-cert.sha256 不一致，用户无法覆盖安装'
mv "$work/signed.apk" "$2"
