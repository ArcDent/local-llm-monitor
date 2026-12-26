"""在模拟器上按文字找控件、点、等。e2e.sh 和 update_test.sh 共用。"""
import html
import re
import subprocess
import time

ADB = "/opt/homebrew/share/android-commandlinetools/platform-tools/adb"


class Device:
    def __init__(self, serial, adb=ADB):
        self.base = [adb, "-s", serial]

    def adb(self, *args, timeout=60):
        return subprocess.run([*self.base, *args], capture_output=True, text=True, timeout=timeout, check=True).stdout

    def sh(self, command, timeout=60):
        return self.adb("shell", command, timeout=timeout)

    def screen(self):
        """当前画面上的控件：(文字, 左, 上, 右, 下)。输入框的文字是里面填的内容。"""
        self.sh("uiautomator dump /sdcard/screen.xml >/dev/null 2>&1; true")
        found = []
        for node in re.findall(r"<node [^>]*>", self.sh("cat /sdcard/screen.xml")):
            value = {k: html.unescape(v) for k, v in re.findall(r'([\w-]+)="([^"]*)"', node)}
            text = (value.get("content-desc") or value.get("text", "")).replace("\u200b", "")
            box = tuple(map(int, re.findall(r"\d+", value["bounds"])))
            if text or value.get("class") == "android.widget.EditText":
                found.append((text, *box))
        return found

    def wait(self, text, seconds=20):
        """等到画面上出现含有这段文字的控件，整段相同的优先，同名时取最下面那个。"""
        end = time.monotonic() + seconds
        while True:
            now = self.screen()
            same = [n for n in now if n[0] == text] or [n for n in now if text in n[0]]
            if same:
                return max(same, key=lambda n: n[2])
            if time.monotonic() > end:
                raise AssertionError(f"等了 {seconds} 秒没有出现「{text}」，画面上是：{' | '.join(n[0] for n in now)[:600]}")

    def tap(self, text, seconds=20):
        _, left, top, right, bottom = self.wait(text, seconds)
        self.sh(f"input tap {(left + right) // 2} {(top + bottom) // 2}")

    def type(self, label, value):
        """填标着 label 的空输入框，value 只能有 ASCII。填完等画面上出现同样的内容，密码框只能数点。"""
        self.tap(label)
        self.adb("shell", "input", "text", "'" + value.replace("'", "'\\''") + "'")
        end = time.monotonic() + 5
        while not {value, "•" * len(value)} & {n[0] for n in self.screen()}:
            if time.monotonic() > end:
                raise AssertionError(f"「{label}」没有填完整")

    def clear(self, value):
        """清掉内容是 value 的输入框。"""
        self.tap(value)
        self.sh("input keyevent KEYCODE_MOVE_END")
        self.sh("input keyevent " + " ".join(["KEYCODE_DEL"] * len(value)))
