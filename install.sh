#!/bin/sh
# 安装或升级 local-llm-monitor。重复执行就是升级，生产实例不受影响。
# 仓库和版本由发布流程写入，所以只从同一个版本下载。
set -eu

name=local-llm-monitor
service=$name.service
version='@VERSION@'
base="https://github.com/@REPO@/releases/download/$version"

say() { printf '%s\n' "$*"; }
die() { printf '安装失败：%s\n' "$*" >&2; exit 1; }

# 控制命令只连正在运行的服务，所以这里查到的是运行中的版本，不是磁盘上的。
running() { timeout 5 "$1" status 2>/dev/null | grep -qF "\"version\":\"$version\""; }

# 确认服务真的停了。反复崩溃的服务在等待自动重启时不算 active，也要停，否则备份到一半它又会启动。
halt() {
	systemctl --user stop "$service" || true
	case $(systemctl --user show -p ActiveState --value "$service") in
	inactive | failed) ;;
	*) return 1 ;;
	esac
}

# 首次安装就移除程序。升级则换回旧程序和旧数据库，备份没做完说明还没替换过，直接启动旧版。
restore() {
	if [ "$upgrade" = 0 ]; then
		systemctl --user disable --now "$service" || true
		rm -f "$bin"
		return
	fi
	if [ "$backed" = 1 ]; then
		# 新版还在写数据库时不能换文件。
		halt || return 1
		mv -f "$work/old" "$bin" || return 1
		if [ -f "$work/monitor.db" ]; then
			rm -f "$data/monitor.db" "$data/monitor.db-wal" "$data/monitor.db-shm" || return 1
			mv -f "$work"/monitor.db* "$data/" || return 1
		fi
	fi
	systemctl --user reset-failed "$service" || true
	systemctl --user start "$service"
}

# 从停服务开始，任何出错和中断都先还原再退出。连接断开时提示可能写不出去，不能因此停下。
finish() {
	code=$?
	trap - EXIT
	trap '' INT TERM HUP PIPE
	if [ "$changing" = 1 ]; then
		say '安装没有完成，正在还原。' >&2 || true
		if ! restore; then
			say "还原没有完成，备份在 $work，请不要删除。先运行 systemctl --user stop $service，再把里面的 old 放回 $bin，把 monitor.db 开头的文件放回 $data，然后启动服务。" >&2 || true
			exit 1
		fi
		say "已还原。原因可查看：journalctl --user -u $service -n 50" >&2 || true
	fi
	[ -z "$work" ] || rm -rf "$work"
	exit "$code"
}

main() {
	work='' changing=0 upgrade=0 backed=0
	[ "$(uname -s)" = Linux ] || die '只支持 Linux 和开启了 systemd 的 WSL2'
	case $(uname -m) in
	x86_64) arch=amd64 ;;
	aarch64 | arm64) arch=arm64 ;;
	*) die "不支持的处理器架构 $(uname -m)" ;;
	esac
	[ -z "${SUDO_USER:-}" ] || die '请用运行推理服务的普通用户执行，不要加 sudo'
	for tool in curl sha256sum systemctl timeout; do
		command -v "$tool" >/dev/null || die "缺少命令 $tool"
	done
	systemctl --user show-environment >/dev/null 2>&1 || die '连不上当前用户的 systemd，请直接用这个用户登录后再执行，不要用 su 切换'

	# 生产实例的服务文件里写着程序的路径，已经装过就原地替换。
	bin=$(systemctl --user show -p ExecStart "$service" | sed -n 's/^ExecStart={ path=\(.*\) ; argv\[\]=.*/\1/p')
	bin=${bin:-$HOME/.local/bin/$name}
	dir=${bin%/*}
	if running "$bin"; then
		say "已经是最新版本 $version，程序在 $bin"
		return
	fi

	mkdir -p "$dir"
	trap finish EXIT
	trap 'exit 130' INT TERM HUP PIPE
	# 临时目录和程序放在同一处，才能用改名一步替换。
	work=$(mktemp -d "$dir/.$name.XXXXXX") || die "不能写入 $dir"
	say "正在下载 $version（linux/$arch）"
	for file in "$name-linux-$arch" SHA256SUMS; do
		curl -fsSL --proto '=https' --retry 3 -o "$work/$file" "$base/$file" || die "下载 $file 没有成功"
	done
	(cd "$work" && grep " $name-linux-$arch\$" SHA256SUMS | sha256sum -c - >/dev/null) || die '下载内容和官方校验值不一致'
	chmod 755 "$work/$name-linux-$arch"
	"$work/$name-linux-$arch" --version >/dev/null || die '下载的程序在这台机器上运行不了'

	data=''
	[ ! -f "$bin" ] || upgrade=1
	if [ "$upgrade" = 1 ]; then
		# 数据目录由服务的环境决定，当前终端里的设置可能不一样。
		data=$(systemctl --user show-environment | sed -n 's/^XDG_DATA_HOME=//p')
		case "$data" in
		'' | /*) ;;
		*) die '认不出服务的数据目录，没法备份数据库' ;;
		esac
	fi
	data=${data:-$HOME/.local/share}/$name
	changing=1
	if [ "$upgrade" = 1 ]; then
		say '正在停止工具服务并备份，生产实例继续运行'
		halt || die '工具服务停不下来'
		cp -p "$bin" "$work/old"
		for file in "$data/monitor.db" "$data/monitor.db-wal" "$data/monitor.db-shm"; do
			[ ! -f "$file" ] || cp -p "$file" "$work/"
		done
		backed=1
	fi
	mv -f "$work/$name-linux-$arch" "$bin"
	# 之前反复启动失败时，systemd 会在一段时间内拒绝再启动，先清掉失败记录。
	systemctl --user reset-failed "$service" 2>/dev/null || true
	"$bin" install

	tries=0
	until running "$bin"; do
		tries=$((tries + 1))
		[ "$tries" -lt 60 ] || die '等了 60 秒，新版本仍没有响应'
		sleep 1
	done
	changing=0
	say "已装好 $version，程序在 $bin"
	case ":$PATH:" in
	*":$dir:"*) ;;
	*) say "$dir 不在 PATH 里，请用完整路径运行 $bin open 登录" ;;
	esac
}

# 放在最后一行，脚本没下载完整时什么也不会执行。
main
