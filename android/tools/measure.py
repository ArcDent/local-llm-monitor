#!/usr/bin/env python3
"""用 adb 实测手机端性能：冷启动、内存、看板处理器占用、200 次连续换页流畅度。"""

import argparse
import re
import statistics
import subprocess
import sys
import time

ACTIVITY = "llmon.app.MainActivity"
SWITCH_TOTAL = 200
BATCH_SIZE = 20


def run_adb(serial, *args, timeout=60, check=True):
    cmd = ["adb", "-s", serial, *args]
    res = subprocess.run(cmd, capture_output=True, text=True, timeout=timeout)
    if check and res.returncode != 0:
        msg = (res.stderr or res.stdout).strip()
        raise RuntimeError(f"命令失败: {' '.join(cmd)}\n{msg}")
    return res.stdout


def shell(serial, cmd, timeout=60, check=False):
    return run_adb(serial, "shell", cmd, timeout=timeout, check=check)


def check_ready(serial, package):
    state = run_adb(serial, "get-state", check=False).strip()
    if state != "device":
        sys.exit(f"连不上设备 {serial}（当前状态：{state or '未发现'}）。请确认 USB 调试已打开。")
    if not shell(serial, f"pm path {package}").strip():
        sys.exit(f"设备上没有安装 {package}。请先用 adb install 安装小样。")


def get_pid(serial, package):
    out = shell(serial, f"pidof -s {package}").strip()
    if out.isdigit():
        return out
    for line in shell(serial, "ps -A -o PID,NAME").splitlines():
        parts = line.split()
        if len(parts) >= 2 and parts[-1] == package and parts[0].isdigit():
            return parts[0]
    return ""


def measure_cold_start(serial, package, runs=5):
    component = f"{package}/{ACTIVITY}"
    shell(serial, f"am start -S -W -n {component}")
    time.sleep(1.0)
    shell(serial, f"am force-stop {package}")
    run_adb(serial, "logcat", "-c", check=False)

    totals = []
    for _ in range(runs):
        out = shell(serial, f"am start -S -W -n {component}")
        m = re.search(r"TotalTime:\s*(\d+)", out)
        if m:
            totals.append(int(m.group(1)))
        time.sleep(0.5)

    log = run_adb(serial, "logcat", "-d", check=False)
    pat = re.compile(rf"Fully drawn {re.escape(package)}/{re.escape(ACTIVITY)}: \+(?:(\d+)s)?(\d+)ms")
    drawn = [int(ms) + 1000 * int(sec or 0) for sec, ms in pat.findall(log)]
    samples = drawn[-runs:] if len(drawn) >= runs else totals
    if not samples:
        raise RuntimeError("没有读到冷启动耗时")
    return round(statistics.median(samples), 1), ("Fully drawn" if len(drawn) >= runs else "TotalTime")


def measure_memory_mb(serial, package):
    out = shell(serial, f"dumpsys meminfo {package}")
    m = re.search(r"TOTAL PSS:\s+(\d+)", out) or re.search(r"TOTAL\s+(\d+)", out)
    if not m:
        raise RuntimeError("没有读到内存占用（TOTAL PSS）")
    return round(int(m.group(1)) / 1024.0, 1)


def read_proc_ticks(serial, pid):
    out = shell(serial, f"cat /proc/{pid}/stat 2>/dev/null")
    tail = out.rsplit(")", 1)
    if len(tail) != 2:
        return None
    fields = tail[1].split()
    if len(fields) < 13:
        return None
    return int(fields[11]) + int(fields[12])


def measure_idle_cpu(serial, package, seconds=10):
    pid = get_pid(serial, package)
    if not pid:
        raise RuntimeError(f"找不到 {package} 的进程")
    t0 = read_proc_ticks(serial, pid)
    if t0 is not None:
        clk = int(shell(serial, "getconf CLK_TCK").strip() or "100")
        start = time.monotonic()
        time.sleep(seconds)
        t1 = read_proc_ticks(serial, pid)
        elapsed = time.monotonic() - start
        if t1 is not None and elapsed > 0:
            return round(((t1 - t0) / clk) / elapsed * 100.0, 2)

    samples = max(3, seconds // 2 + 1)
    out = shell(serial, f"top -b -d 2 -n {samples} -p {pid} -o PID,%CPU", timeout=seconds + 20)
    vals = []
    for line in out.splitlines():
        parts = line.split()
        if len(parts) >= 2 and parts[0] == pid:
            try:
                vals.append(float(parts[1]))
            except ValueError:
                pass
    if len(vals) > 1:
        vals = vals[1:]
    if not vals:
        raise RuntimeError("没有读到处理器占用")
    return round(sum(vals) / len(vals), 2)


def tab_points(serial):
    size_out = shell(serial, "wm size")
    sizes = re.findall(r"(\d+)x(\d+)", size_out)
    w, h = map(int, sizes[-1]) if sizes else (1080, 2400)
    dens_out = shell(serial, "wm density")
    dens = re.findall(r":\s*(\d+)", dens_out)
    scale = (int(dens[-1]) if dens else 420) / 160.0

    nav_h = int(24 * scale)
    win = shell(serial, "dumpsys window displays")
    m = re.search(r"ITYPE_NAVIGATION_BAR.*?frame=\[\d+,(\d+)\]\[\d+,(\d+)\]", win)
    if m:
        nav_h = max(0, int(m.group(2)) - int(m.group(1)))

    y = int(h - nav_h - 44 * scale)
    step = int(91 * scale)
    cx = w // 2
    return [(cx - step, y), (cx, y), (cx + step, y)]


def parse_gfxinfo(text):
    total_m = re.search(r"Total frames rendered:\s*(\d+)", text)
    janky_m = re.search(r"Janky frames:\s*(\d+)", text)
    total = int(total_m.group(1)) if total_m else 0
    janky = int(janky_m.group(1)) if janky_m else 0

    # 逐帧明细只留最后 120 帧，会漏掉大部分，所以从整段的分布里取最慢的一帧。
    hist = re.search(r"^HISTOGRAM:(.*)$", text, re.M)
    slow = [int(ms) for ms, n in re.findall(r"(\d+)ms=(\d+)", hist.group(1) if hist else "") if int(n) > 0]
    if not slow:
        raise RuntimeError("没有读到每帧耗时的分布")
    max_ms = max(slow)
    return total, janky, max_ms


def measure_switches(serial, package):
    pts = tab_points(serial)
    # 20 次换页：看板 <-> 显卡 <-> 设置循环，最后回到看板。
    order = [1, 2, 1, 0] * (BATCH_SIZE // 4)
    lines = ["type= user", "count= 1", "speed= 1.0", "start data >>"]
    for idx in order:
        x, y = pts[idx]
        lines.append(f"Tap({x},{y},10)")
        lines.append("UserWait(90)")
    script_path = "/data/local/tmp/llmon_flip.mks"
    script_body = "\n".join(lines) + "\n"
    shell(serial, f"cat <<'EOF' > {script_path}\n{script_body}EOF")

    total_frames = 0
    janky_frames = 0
    max_pause = 0.0
    batches = SWITCH_TOTAL // BATCH_SIZE
    try:
        for _ in range(batches):
            shell(serial, f"dumpsys gfxinfo {package} reset")
            res = run_adb(serial, "shell", f"monkey -f {script_path} 1", check=False)
            if res != "" and "Events injected" not in res:
                # 少数机型禁了 monkey，退回单次 shell 里的 input tap。
                taps = "; ".join(f"input tap {pts[i][0]} {pts[i][1]}" for i in order)
                shell(serial, taps)
            time.sleep(0.25)
            out = shell(serial, f"dumpsys gfxinfo {package}")
            t, j, mx = parse_gfxinfo(out)
            total_frames += t
            janky_frames += j
            if mx > max_pause:
                max_pause = mx
    finally:
        shell(serial, f"rm -f {script_path}")

    jank_pct = round((janky_frames / total_frames) * 100.0, 2) if total_frames > 0 else 0.0
    return total_frames, janky_frames, jank_pct, round(max_pause, 1)


def main():
    parser = argparse.ArgumentParser(description="测量 arcLLMon 手机软件的性能指标")
    parser.add_argument("--serial", required=True, help="adb 设备序列号（adb devices 里那一串）")
    parser.add_argument("--package", default="llmon.app.debug", help="要测的包名，默认 llmon.app.debug")
    args = parser.parse_args()

    t_start = time.monotonic()
    check_ready(args.serial, args.package)

    start_ms, start_src = measure_cold_start(args.serial, args.package)
    time.sleep(2.0)
    mem_mb = measure_memory_mb(args.serial, args.package)
    cpu_pct = measure_idle_cpu(args.serial, args.package, seconds=10)
    total_f, janky_f, jank_pct, max_ms = measure_switches(args.serial, args.package)
    elapsed = round(time.monotonic() - t_start, 1)

    rows = [
        (f"冷启动（{start_src}）", f"{start_ms} ms", "<= 600 ms", start_ms <= 600.0),
        ("内存（TOTAL PSS）", f"{mem_mb} MB", "<= 100 MB", mem_mb <= 100.0),
        ("停在看板处理器占用", f"{cpu_pct}%", "<= 2%", cpu_pct <= 2.0),
        (f"连续换页 {SWITCH_TOTAL} 次超时帧", f"{jank_pct}%（{janky_f}/{total_f}）", "<= 1%", jank_pct <= 1.0),
        (f"连续换页 {SWITCH_TOTAL} 次最长停顿", f"{max_ms} ms", "<= 32 ms", max_ms <= 32.0),
    ]

    print(f"\n设备：{args.serial}  包名：{args.package}  用时：{elapsed}s\n")
    print(f"{'项目':<26} {'实际值':<22} {'要求值':<12} 结果")
    print("-" * 68)
    all_ok = True
    for name, actual, limit, ok in rows:
        all_ok = all_ok and ok
        print(f"{name:<24} {actual:<20} {limit:<12} {'通过' if ok else '未达标'}")
    sys.exit(0 if all_ok else 1)


if __name__ == "__main__":
    main()
