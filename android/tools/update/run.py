"""用一台照 GitHub 的样子应答的小服务器，在模拟器上走一遍软件内更新。"""
import base64
import hashlib
import json
import pathlib
import re
import subprocess
import sys
import tempfile
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

android = pathlib.Path(__file__).resolve().parents[2]
sys.path.insert(0, str(android / "tools"))
from device import Device  # noqa: E402

APP, APK = "llmon.app.dev", "local-llm-monitor-android.apk"
TOOLS = sorted(pathlib.Path("/opt/homebrew/share/android-commandlinetools/build-tools").iterdir())[-1]
SETTING = "llmon_test_releases"


def run(*args):
    done = subprocess.run([str(a) for a in args], capture_output=True, text=True, cwd=android)
    if done.returncode:
        raise RuntimeError(f"{args[0]} 没有成功：\n{(done.stdout + done.stderr)[-2000:]}")
    return done.stdout


def package(tag, store, out):
    name, code = run("bash", "tools/version.sh", tag).split()
    run("./gradlew", "--no-daemon", "-q", ":app:assembleDebug", f"-PversionName={name}", f"-PversionCode={code}")
    apk = out / f"{tag}.apk"
    run(TOOLS / "apksigner", "sign", "--ks", store, "--ks-pass", "pass:only-for-test", "--out", apk,
        "app/build/outputs/apk/debug/app-debug.apk")
    return apk


class Site(ThreadingHTTPServer):
    """tag 是当前最新的版本。cut 为真时，下一次下载发到一半就断开。"""
    tag, files, cut = "", {}, False

    def __init__(self):
        super().__init__(("127.0.0.1", 0), Answer)
        self.asked = []


class Answer(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, *_):
        pass

    def do_HEAD(self):
        self.answer(False)

    def do_GET(self):
        self.answer(True)

    def answer(self, body):
        site = self.server
        site.asked.append((self.command, self.path, self.headers.get("Range")))
        if self.path == "/releases/latest":
            self.send_response(302)
            self.send_header("Location", f"http://{self.headers['Host']}/releases/tag/{site.tag}")
            self.send_header("Content-Length", "0")
            return self.end_headers()
        data = site.files[site.tag].read_bytes()
        if self.path == f"/releases/download/{site.tag}/SHA256SUMS":
            data = f"{hashlib.sha256(data).hexdigest()}  {APK}\n".encode()
        elif self.path != f"/releases/download/{site.tag}/{APK}":
            return self.send_error(404)
        etag, total, start = f'"{hashlib.sha256(data).hexdigest()[:16]}"', len(data), 0
        wanted = re.fullmatch(r"bytes=(\d+)-", self.headers.get("Range") or "")
        if wanted and self.headers.get("If-Range") == etag:
            start = int(wanted[1])
        self.send_response(206 if start else 200)
        if start:
            self.send_header("Content-Range", f"bytes {start}-{total - 1}/{total}")
        self.send_header("ETag", etag)
        self.send_header("Content-Length", str(total - start))
        self.end_headers()
        if not body:
            return None
        cut, site.cut = site.cut and self.path.endswith(APK), False
        self.wfile.write(data[start:start + (total - start) // 2] if cut else data[start:])
        if cut:
            self.close_connection = True
        return None


def walk(phone, site):
    start = time.monotonic()

    def step(name):
        print(f"{time.monotonic() - start:5.0f} 秒  {name}", flush=True)

    def saved():
        return json.loads(phone.sh(f"run-as {APP} cat no_backup/llmon.json"))

    def open_app():
        phone.sh(f"am start -W -n {APP}/llmon.app.MainActivity")

    step("装旧版，放进一台绑好的推理机器")
    phone.sh(f"pm uninstall {APP} >/dev/null 2>&1; settings put global {SETTING} http://10.0.2.2:{site.server_port}")
    phone.adb("install", str(site.files["v0.4.0"]))
    machine = {
        "id": "test", "name": "test-box", "scope": "OPERATE", "version": "v0.4.0", "keyId": "testkey0",
        "addresses": [{"url": "https://llm.example.com", "connected": True}], "ciphertext": CIPHER, "checkedAt": int(time.time() * 1000),
    }
    seed = base64.b64encode(json.dumps({"machines": [machine], "current": "test"}).encode()).decode()
    phone.sh(f"echo {seed} | run-as {APP} sh -c 'mkdir -p no_backup && base64 -d > no_backup/llmon.json'")
    open_app()
    phone.tap("设置")

    step("改一项设置")
    phone.tap("通知")
    phone.tap("排队，已开启")
    phone.wait("排队，已关闭")
    phone.tap("返回设置")
    before = saved()
    assert before["prefs"]["muted"] == ["QUEUE"], before["prefs"]

    step("检查更新，先去允许安装")
    phone.tap("检查更新")
    phone.wait("v0.4.1")
    site.cut = True
    phone.tap("下载安装")
    phone.wait("要先允许安装应用")
    phone.tap("去授权")
    phone.tap("Allow from this source")
    phone.sh("input keyevent BACK")

    step("下载中途断开，从断点接着下")
    phone.wait("下载中断", 40)
    got = int(phone.sh(f"run-as {APP} stat -c %s no_backup/{APK}"))
    assert got > 0, "断开后没有留下已经下好的部分"
    phone.tap("继续下载")

    step("核对、安装，重新打开后只提示一次")
    # 系统可能直接装好并重新打开软件，也可能先弹窗确认。
    end = time.monotonic() + 60
    while True:
        now = [n[0] for n in phone.screen()]
        if "已更新到 v0.4.1" in now:
            break
        if "Update" in now:
            phone.tap("Update")
        elif "versionName=0.4.1" in phone.sh(f"dumpsys package {APP} | grep versionName"):
            open_app()
        assert time.monotonic() < end, f"没有更新到 0.4.1，画面上是：{' | '.join(now)}"
    whole = site.files["v0.4.1"].stat().st_size
    downloads = [r for m, p, r in site.asked if m == "GET" and p.endswith(APK)]
    assert downloads == [None, f"bytes={got}-"], f"一共 {whole} 字节，下载请求是 {downloads}"

    step("数据还在")
    after = saved()
    for part in ("machines", "current", "prefs"):
        assert after[part] == before[part], f"更新后 {part} 变了"
    phone.sh(f"am force-stop {APP}")
    open_app()
    phone.tap("设置")
    assert not [n for n in phone.screen() if "已更新到" in n[0]], "第二次打开又提示了一次"
    phone.wait("v0.4.1")

    step("换了签名的版本装不上")
    site.tag = "v0.4.2"
    phone.tap("检查更新")
    phone.wait("v0.4.2")
    phone.tap("下载安装")
    phone.wait("签名不一致", 40)
    assert "versionName=0.4.1" in phone.sh(f"dumpsys package {APP} | grep versionName"), "换了签名的版本被装上了"
    step("手机上的步骤全部通过")


def main():
    phone, site = Device(sys.argv[1]), Site()
    with tempfile.TemporaryDirectory(prefix="llmon-update") as out:
        out = pathlib.Path(out)
        for name in ("own", "other"):
            run("keytool", "-genkeypair", "-keystore", out / name, "-storepass", "only-for-test", "-alias", name,
                "-dname", "CN=test", "-keyalg", "RSA", "-validity", "2")
        print("打三个包", flush=True)
        site.files = {t: package(t, out / k, out) for t, k in (("v0.4.0", "own"), ("v0.4.1", "own"), ("v0.4.2", "other"))}
        site.tag = "v0.4.1"
        threading.Thread(target=site.serve_forever, daemon=True).start()
        try:
            walk(phone, site)
        finally:
            phone.sh(f"settings delete global {SETTING}; pm uninstall {APP} >/dev/null 2>&1; true")
        run("./gradlew", "--no-daemon", "-q", ":app:assembleRelease")
        (out / "release").mkdir()
        run("unzip", "-q", "app/build/outputs/apk/release/app-release-unsigned.apk", "-d", out / "release")
        code = b"".join(p.read_bytes() for p in (out / "release").glob("*.dex"))
        assert b"github.com/ArcDent/local-llm-monitor/releases" in code, "正式版里找不到发布页的地址"
        assert SETTING.encode() not in code, "正式版里有换下载地址的入口"
        print("正式版里没有换下载地址的入口")


CIPHER = {"value": "A" * 88}  # 解不开的密文，软件会说要更换管理密钥，设置页照常能用

if __name__ == "__main__":
    try:
        main()
    except (AssertionError, RuntimeError, subprocess.CalledProcessError) as error:
        sys.exit(f"没有通过：{error}")
