#!/usr/bin/env bash
set +x
set -euo pipefail
unset ANDROID_KEYSTORE_BASE64 ANDROID_KEYSTORE_PASSWORD ANDROID_KEY_ALIAS ANDROID_KEY_PASSWORD

die() { printf '发版检查失败：%s\n' "$*" >&2; exit 1; }

cd "$(dirname "$0")/.."
umask 077
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
trap 'exit 130' HUP INT TERM PIPE

version=$(bash tools/version.sh v0.4.0)
[[ $version == $'0.4.0\n4000' ]] || die 'v0.4.0 的版本号不对'
[[ $(bash tools/version.sh v1.2.3) == $'1.2.3\n1002003' ]] || die 'v1.2.3 的版本号不对'
for tag in v1.1000.0 v1.2.1000 v1.2 v1.2.3-rc1; do
	if bash tools/version.sh "$tag" > /dev/null 2> "$work/error" || [[ ! -s $work/error ]]; then die "$tag 应当报错"; fi
done
{ read -r version_name; read -r code; } <<< "$version"
./gradlew --no-watch-fs --offline --no-daemon :app:assembleRelease -PversionName="$version_name" -PversionCode="$code"
unsigned=$PWD/app/build/outputs/apk/release/app-release-unsigned.apk

# 脚本按自身位置找证书摘要，复制一份就不会改到仓库里的文件。
mkdir "$work/tools"
cp tools/sign.sh "$work/tools/"
cp ../install.sh "$work/"
cd "$work"
name=local-llm-monitor
apk=$name-android.apk
export ANDROID_KEY_ALIAS=test ANDROID_KEYSTORE_PASSWORD ANDROID_KEY_PASSWORD ANDROID_KEYSTORE_BASE64
ANDROID_KEYSTORE_PASSWORD=$(openssl rand -hex 16)
ANDROID_KEY_PASSWORD=$(openssl rand -hex 16)
# JKS 能给签名文件和里面的密钥设不同的密码。
keytool -genkeypair -nowarn -storetype JKS -keystore test.jks -alias test -dname CN=test -keyalg RSA \
	-storepass:env ANDROID_KEYSTORE_PASSWORD -keypass:env ANDROID_KEY_PASSWORD -validity 1
ANDROID_KEYSTORE_BASE64=$(base64 < test.jks)

sign() {
	local log status=0
	log=$(bash tools/sign.sh "$unsigned" "$apk" 2>&1) || status=$?
	[[ $log != *"$ANDROID_KEYSTORE_PASSWORD"* && $log != *"$ANDROID_KEY_PASSWORD"* ]] || die '签名输出里有密码'
	if [[ $# == 0 ]]; then
		[[ $status == 0 ]] || die "$log"
	else
		[[ $status != 0 && $log == *"$1"* && ! -e $apk ]] || die "应当报错且不留下安装包：$1"
	fi
}
printf '# 还没有生成签名文件\n' > signing-cert.sha256
sign '请先在 signing-cert.sha256'
printf '%064d\n' 0 > signing-cert.sha256
sign '不一致'
keytool -exportcert -nowarn -keystore test.jks -alias test -storepass:env ANDROID_KEYSTORE_PASSWORD |
	shasum -a 256 | awk '{print $1}' > signing-cert.sha256
ANDROID_KEYSTORE_PASSWORD=$ANDROID_KEY_PASSWORD sign '请核对签名文件'
ANDROID_KEY_PASSWORD=$ANDROID_KEYSTORE_PASSWORD sign '请核对签名文件'
sign
apksigner verify "$apk"
aapt2 dump badging "$apk" | grep -F "package: name='llmon.app' versionCode='$code' versionName='$version_name'"

for arch in amd64 arm64; do printf '%s\n' "$arch" > "$name-linux-$arch"; done
shasum -a 256 "$name-linux-amd64" "$name-linux-arm64" install.sh > SHA256SUMS
shasum -a 256 local-llm-monitor-android.apk >> SHA256SUMS
# 部分 macOS 只有 shasum。
if ! command -v sha256sum >/dev/null; then sha256sum() { shasum -a 256 "$@"; }; fi
for arch in amd64 arm64; do
	grep " $name-linux-$arch\$" SHA256SUMS | sha256sum -c - >/dev/null
done
sha256sum -c SHA256SUMS
