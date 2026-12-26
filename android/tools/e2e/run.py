"""服务端跑在容器里，手机软件跑在模拟器上，每一步都核对手机画面，再从服务端查一次结果。"""
import json
import pathlib
import re
import subprocess
import sys
import tempfile
import time
from concurrent.futures import ThreadPoolExecutor

android = pathlib.Path(__file__).resolve().parents[2]
repo = android.parent
sys.path.insert(0, str(android / "tools"))
from device import Device  # noqa: E402

NAME, APP, PORT = "llmon-e2e", "llmon.app.dev", 18766
# 模拟器里 10.0.2.2 就是这台电脑，容器里也用这个地址监听，手机填的地址和服务端听的才是同一个。
HOST = "10.0.2.2"
MACHINE = "e2e-box"


def run(*args, **kw):
    done = subprocess.run([str(a) for a in args], capture_output=True, text=True, **kw)
    if done.returncode:
        raise RuntimeError(f"{' '.join(str(a) for a in args[:6])} 没有成功：\n{(done.stdout + done.stderr)[-2000:]}")
    return done.stdout


def box(command, **kw):
    return run("docker", "exec", "-i", NAME, "sh", "-c", command, **kw)


def llmon(*args, **kw):
    env = ["-e", "XDG_RUNTIME_DIR=/run/user/1000", "-e", "HOME=/home/u", "-e", "PATH=/home/u/.local/bin:/usr/bin"]
    return run("docker", "exec", "-i", "-u", "u", *env, NAME, *args, **kw)


def chatbot():
    return json.loads(llmon("llmon", "show", "chatbot", "--json"))


def until(check, seconds, what):
    end = time.monotonic() + seconds
    while time.monotonic() < end:
        got = check()
        if got:
            return got
        time.sleep(0.3)
    raise AssertionError(f"等了 {seconds} 秒，{what}")


def build(out):
    def go(name, source):
        env = {"CGO_ENABLED": "0", "GOOS": "linux", "GOARCH": run("docker", "version", "-f", "{{.Server.Arch}}").strip()}
        run("env", *(f"{k}={v}" for k, v in env.items()), "go", "build", "-ldflags", "-X main.version=v0.4.0",
            "-o", out / name, source, cwd=repo)

    fake = "./internal/testutil/cmd/fake-"
    with ThreadPoolExecutor() as pool:
        jobs = [
            pool.submit(go, "local-llm-monitor", "./cmd/local-llm-monitor"),
            pool.submit(go, "llama-server", fake + "llama-server"),
            pool.submit(go, "nvidia-smi", fake + "nvidia-smi"),
            pool.submit(run, "docker", "build", "-q", "-t", NAME, android / "tools/e2e"),
            pool.submit(run, "./gradlew", "--no-daemon", "-q", ":app:assembleDebug", cwd=android),
        ]
        for job in jobs:
            job.result()


def serve(out):
    run("docker", "run", "-d", "--name", NAME, "--hostname", MACHINE, "--privileged", "--tmpfs", "/run", "--tmpfs", "/tmp",
        "-p", f"127.0.0.1:{PORT}:{PORT + 1}", "-v", f"{out}:/bin-in:ro", NAME)
    ready = f"docker exec {NAME} systemctl is-active user@1000.service"
    until(lambda: subprocess.run(ready.split(), capture_output=True).returncode == 0, 30, "容器里的用户服务没有起来")
    box(f"""set -e
        install -D -o u /bin-in/local-llm-monitor /home/u/.local/bin/local-llm-monitor && chown -R u /home/u/.local
        install -D /bin-in/llama-server /opt/llama/llama-server && install /bin-in/nvidia-smi /usr/local/bin/
        mkdir -p /srv/models && head -c 4096 /dev/urandom > /srv/models/a.gguf
        # 管理 API 只在有硬件的网卡上监听，容器的虚拟网卡要补上这个标记。
        mkdir -p /run/nic/device && mount --bind /run/nic /sys/devices/virtual/net/eth0
        ip addr add {HOST}/24 dev eth0
        systemd-run -q --unit=e2e-door socat TCP-LISTEN:{PORT + 1},fork,reuseaddr TCP:{HOST}:{PORT}
        systemd-run -q --unit=e2e-pcap tcpdump -i any -U -w /root/all.pcap port {PORT} or port {PORT + 1}""")
    llmon("local-llm-monitor", "install")
    llmon("llmon", "framework", "add", "/opt/llama/llama-server")
    framework = json.loads(llmon("llmon", "framework", "ls", "--json"))["frameworks"][0]["id"]
    config = {
        "name": "chatbot", "framework_version_id": framework, "model_path": "/srv/models/a.gguf", "listen_port": 18000,
        "env": [{"key": "FAKE_LLAMA_ADDR", "value": "127.0.0.1:18000"}, {"key": "FAKE_LLAMA_LOAD_DELAY", "value": "3s"}],
    }
    llmon("llmon", "instance", "create", "--file", "-", "--ignore-resource-warning", input=json.dumps(config))
    llmon("llmon", "api", "enable", "--address", HOST, "--port", str(PORT))
    until(lambda: "监听中" in llmon("llmon", "api", "status"), 10, "管理 API 没有开始监听")
    key = re.search(r"llmon_[\w-]+", llmon("llmon", "api", "key", "create", "--name", "手机", "--scope", "operate"))[0]
    return key


def walk(phone, key):
    def step(name):
        print(f"{time.monotonic() - start:5.0f} 秒  {name}", flush=True)

    start = time.monotonic()
    step("手填绑定")
    phone.sh(f"pm uninstall {APP} >/dev/null 2>&1; true")
    phone.adb("install", str(android / "app/build/outputs/apk/debug/app-debug.apk"))
    phone.sh("logcat -c")
    phone.sh(f"am start -W -n {APP}/llmon.app.MainActivity")
    phone.tap("手动填写")
    # 写错的 IPv6 地址，安卓会拿去查域名，软件曾经因此闪退。
    phone.type("管理 API 地址", "http://[fd7a:115c]:8766")
    phone.tap("连接")
    phone.wait("要写成 http://地址:端口")
    phone.clear("http://[fd7a:115c]:8766")
    phone.type("管理 API 地址", f"http://{HOST}:{PORT}")
    phone.type("管理密钥", key)
    phone.tap("连接")
    phone.wait("已连接")
    phone.wait(MACHINE)
    phone.wait("看和启停")
    phone.tap("绑定")

    step("开启通知，两个系统窗口各允许一次")
    phone.wait(f"已绑定 {MACHINE}")
    phone.tap("开启通知")
    phone.wait("send you notifications")
    phone.tap("Allow")
    phone.wait("run in background")
    phone.tap("Allow")
    phone.wait("总生成吞吐")
    assert "granted=true" in phone.sh(f"dumpsys package {APP} | grep POST_NOTIFICATIONS: | tail -1"), "通知权限没有给到"
    assert APP in phone.sh("dumpsys deviceidle whitelist"), "没有允许后台运行"

    step("看板和详情")
    phone.wait("chatbot，运行中")
    phone.tap("chatbot，运行中")
    phone.wait("127.0.0.1:18000")
    phone.wait("llama.cpp b12977")

    step("停止")
    phone.tap("停止 chatbot")
    phone.wait("确认停止")
    assert chatbot()["state"] == "running", "还没点确认，实例就停了"
    phone.tap("确认停止")
    phone.wait("启动 chatbot")
    assert chatbot()["state"] == "stopped", chatbot()["state"]

    step("启动")
    phone.tap("启动 chatbot")
    until(lambda: chatbot()["state"] == "running", 20, "实例没有启动")
    phone.wait("重启 chatbot")

    step("重启")
    before = chatbot()["invocation_id"]
    phone.tap("重启 chatbot")
    phone.wait("确认重启")
    assert chatbot()["invocation_id"] == before, "还没点确认，实例就重启了"
    phone.tap("确认重启")
    until(lambda: chatbot()["state"] == "running" and chatbot()["invocation_id"] != before, 30, "实例没有重启")
    phone.wait("重启 chatbot")

    step("确认框开着时，另一个客户端改了配置")
    before = chatbot()
    phone.tap("重启 chatbot")
    phone.wait("确认重启")
    llmon("llmon", "instance", "set", "chatbot", "--arg", "--ctx-size=32768")
    assert chatbot()["current_revision_id"] != before["current_revision_id"], "配置没有改成"
    phone.tap("确认重启")
    phone.wait("chatbot 的状态变了，刚才的确认已取消。请重新查看。")
    assert chatbot()["invocation_id"] == before["invocation_id"], "手机的重启应当被拒绝，实例却重启了"

    step("吊销密钥")
    llmon("llmon", "api", "key", "revoke", "手机", "--yes")
    # 停在详情页也要看得出来，回到看板同样。
    phone.wait("管理密钥不对或已吊销", 30)
    phone.wait("数据停在")
    phone.tap("返回看板")
    phone.wait("更换管理密钥")

    step("抓包和日志里没有密钥")
    secret = key.split("_", 2)[2]
    box("systemctl stop e2e-pcap")
    size = int(box("stat -c %s /root/all.pcap"))
    assert size > 10_000, f"抓包只有 {size} 字节，没有抓到手机的流量"
    leaked = subprocess.run(["docker", "exec", "-i", NAME, "grep", "-c", "-a", "-F", "-f", "-", "/root/all.pcap"],
                            input=secret, capture_output=True, text=True)
    assert leaked.returncode == 1, "抓包里搜到了管理密钥"
    # adbd 会把输入密钥的那条命令写进系统日志，所以只看软件自己写的。
    uid = re.search(r"uid:(\d+)", phone.sh(f"pm list packages -U {APP}"))[1]
    log = phone.sh(f"logcat -d --uid={uid}")
    assert log.count("\n") > 20, "没有读到软件的日志"
    assert secret not in log, "软件的日志里有管理密钥"
    assert "FATAL EXCEPTION" not in log, "软件闪退过"
    step(f"全部通过，抓包 {size // 1024} KiB")


def main():
    phone = Device(sys.argv[1])
    subprocess.run(["docker", "rm", "-f", NAME], capture_output=True)
    with tempfile.TemporaryDirectory(prefix=NAME) as out:
        out = pathlib.Path(out).resolve()
        try:
            print("编译服务端、手机软件和容器镜像", flush=True)
            build(out)
            key = serve(out)
            try:
                walk(phone, key)
            except AssertionError:
                print(f"服务端这时：{json.dumps({k: chatbot()[k] for k in ('state', 'invocation_id', 'current_revision_id')})}")
                raise
        finally:
            subprocess.run(["docker", "rm", "-f", NAME], capture_output=True)
            subprocess.run([*phone.base, "uninstall", APP], capture_output=True)


if __name__ == "__main__":
    try:
        main()
    except (AssertionError, RuntimeError) as error:
        sys.exit(f"没有通过：{error}")
