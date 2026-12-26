# arcLLMon 手机软件

`local-llm-monitor` 的安卓端。下面的命令都在 `android/` 目录里运行。

需要 JDK 21，以及安卓命令行工具里的 `platforms;android-37.0` 和 `build-tools;36.0.0`。

## 三种构建

| 构建 | 桌面名字 | 包名 | 用来做什么 |
| --- | --- | --- | --- |
| `release` | arcLLMon | `llmon.app` | 发布的正式版，要签名才能装 |
| `debug` | arcLLMon 开发 | `llmon.app.dev` | 连真实的推理机器，开发时用 |
| `sample` | arcLLMon 测试 | `llmon.app.debug` | 带假数据的小样，不联网 |

三种能同时装在一部手机上。

## 打小样

小样带假数据，优化和正式版一样，桌面上叫「arcLLMon 测试」，能和正式版装在同一部手机上。

```bash
./gradlew :app:assembleSample
```

安装包在 `app/build/outputs/apk/sample/app-sample.apk`。

## 装到手机上

1. 手机的「设置」里打开「开发者选项」，再打开「USB 调试」。
2. 用数据线连上电脑，手机弹出授权时点允许。
3. 运行 `adb devices`，能看到一行设备号，右边写着 `device`。
4. 安装：

```bash
adb install -r app/build/outputs/apk/sample/app-sample.apk
```

长按桌面图标，点「换场景」，能切换各种假数据，比如启动失败、连不上、20 个实例。

## 量性能

手机亮屏、解锁，插着线运行，把 `<设备号>` 换成 `adb devices` 里那一串：

```bash
python3 tools/measure.py --serial <设备号>
```

大约 45 秒，期间软件会自己反复打开和换页，不要碰手机。最后列出冷启动、内存、处理器占用、换页超时的比例和最长停顿，以及有没有达标。刚装好时手机还没优化完，先跑一遍热身，看第二遍的结果。

模拟器上量出来的换页超时不能算数，它从空闲醒来的第一帧总会慢。

## 跑测试

```bash
./gradlew :app:testDebugUnitTest
```

只跑一组时在后面加 `--tests 'llmon.app.live.*'`。

下面三个脚本要多花几分钟，改到对应的部分才需要跑：

| 命令 | 检查什么 | 还需要 |
| --- | --- | --- |
| `bash tools/e2e.sh emulator-5554` | 对着这个仓库真正的服务端，走一遍绑定、启停、改配置后被拒绝、吊销密钥 | Docker、Go、一个开着的模拟器 |
| `bash tools/update_test.sh emulator-5554` | 从旧版在软件里更新到新版，换了签名的版本装不上 | 一个开着的模拟器 |
| `bash tools/release_test.sh` | 版本号、签名、`SHA256SUMS` 和 `install.sh` | 无 |

动过联网的代码一定要跑 `e2e.sh`。单元测试不检查「主线程不能联网」，手机上违反这一条会直接闪退。

`emulator-5554` 换成 `adb devices` 里的那一个，要英文系统。两个脚本只动模拟器上的 `llmon.app.dev`，结束后会卸载它。

## 改画面

画面先改 `../prototype/mobile/` 里的样式稿，再改代码。测试会把两边逐个控件核对位置、文字、换行和颜色，所以改完样式稿要重新导出：

```bash
node ../prototype/mobile/tests/export_baseline.mjs
```

加 `--check` 只检查样式稿改过之后有没有重新导出，流水线跑的就是这一条。字的宽度跟着系统自带的中文字体走，换一台电脑导出，个别数字会差 1 个点以内。

## 签名文件

安卓只允许用同一个签名覆盖安装。**签名文件或密码丢了，已经装了的人就再也更新不了，只能卸载重装、重新绑定。** 所以只生成一次，并且马上备份。

### 生成

```bash
umask 077
mkdir ~/arcllmon-key && cd ~/arcllmon-key
openssl rand -base64 24 | tr -d '\n' > password
keytool -genkeypair -keystore arcllmon.p12 -storetype PKCS12 -storepass:file password \
  -alias arcllmon -dname "CN=arcLLMon" -keyalg RSA -keysize 4096 -validity 36500
```

### 登记证书

流水线签名后会核对证书，和仓库里登记的不同就不发布。把摘要写进 `signing-cert.sha256`，这个文件可以公开，要提交：

```bash
keytool -list -v -keystore arcllmon.p12 -storepass:file password \
  | sed -n 's/^.*SHA256: //p' | tr -d ':' | tr 'A-F' 'a-f' > <仓库>/android/signing-cert.sha256
```

### 备份

1. 把 `password` 里的内容存进密码管理器。
2. 把 `arcllmon.p12` 复制两份，放在两个不同的地方，比如一个 U 盘和一个网盘。文件本身是用密码加密的，别把密码和它放在一起。
3. 对每一份备份确认能打开，能看到 `arcllmon` 就是好的：

```bash
keytool -list -keystore <备份的位置>/arcllmon.p12 -storepass:file password
```

### 填进 GitHub

在仓库的 **Settings → Secrets and variables → Actions** 里新建四个：

| 名字 | 填什么 |
| --- | --- |
| `ANDROID_KEYSTORE_BASE64` | 运行 `base64 -i arcllmon.p12 \| pbcopy` 后粘贴 |
| `ANDROID_KEYSTORE_PASSWORD` | 运行 `pbcopy < password` 后粘贴 |
| `ANDROID_KEY_ALIAS` | `arcllmon` |
| `ANDROID_KEY_PASSWORD` | 和 `ANDROID_KEYSTORE_PASSWORD` 一样 |

都填好、也备份好之后，删掉 `~/arcllmon-key`。

## 发版

安装包和服务端用同一个 tag、同一个版本号，在同一个 Release 里。推送 `v0.4.0` 这样的 tag 后，流水线会测试、构建、签名、核对证书，任何一步失败整个 Release 都不会发布。

装过新版的手机装不回旧版。发出去的版本有问题时，修好后发一个更高的版本号。
