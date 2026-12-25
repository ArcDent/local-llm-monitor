#!/bin/sh
# 安装或升级 local-llm-monitor。重复执行就是升级，生产实例不受影响。
# 仓库和版本由发布流程写入，所以只从同一个版本下载。
set -eu

name=local-llm-monitor
service=$name.service
version='@VERSION@'
target="\"version\":\"$version\""
base="https://github.com/@REPO@/releases/download/$version"

say() { printf '%s\n' "$*"; }
die() { printf '安装失败：%s\n' "$*" >&2; exit 1; }

link_llmon() {
	if [ -e "$dir/llmon" ] || [ -L "$dir/llmon" ]; then
		[ "$(readlink "$dir/llmon" 2>/dev/null || :)" = "${bin##*/}" ] || say "$dir/llmon 已存在，没有覆盖。请用 $bin 运行命令。" >&2
	else
		ln -s "${bin##*/}" "$dir/llmon" || say "无法创建 llmon 软链接，请用 $bin 运行命令。" >&2
	fi
}

# 控制命令只连正在运行的服务，所以这里查到的是运行中的版本，不是磁盘上的。
running() { timeout 5 "$bin" status 2>/dev/null | grep -qF "$1"; }

wait_up() {
	tries=0
	until running "$1"; do
		[ "$((tries += 1))" -lt 60 ] || return 1
		sleep 1
	done
}

# 清理中断后，剩下的文件不能再当作完整备份。
discard() { sync "$dir" && rm -f "$1/ready" && sync "$1" && rm -rf "$1"; }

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
		if [ "$had_forward" = 0 ] && [ -f "$forward_unit" ]; then
			systemctl --user disable --now "$name-forward.service" || return 1
			rm -f "$forward_unit" || return 1
			systemctl --user daemon-reload || return 1
		fi
		if [ "$had_link" = 0 ] && [ "$(readlink "$dir/llmon" 2>/dev/null || :)" = "${bin##*/}" ]; then
			rm -f "$dir/llmon" || return 1
		fi
		rm -f "$bin" || return 1
		# 在退出处理里不写返回值，会沿用失败前的状态，被当成没还原成功。
		return 0
	fi
	if [ "$backed" = 1 ]; then
		# 新版还在写数据库时不能换文件。
		halt || return 1
		if [ "$recovering" = 1 ] && [ ! -f "$work/broken" ] && [ -f "$data/monitor.db" ]; then
			part=$data/before-restore.part
			rm -rf "$part" && mkdir -m 700 "$part" || return 1
			for file in "$data/monitor.db" "$data/monitor.db-wal" "$data/monitor.db-shm"; do
				[ ! -f "$file" ] || cp -p "$file" "$part/" || return 1
			done
			sync "$part"/* "$part" || return 1
			saved=$data/before-restore.$(date +%Y%m%d-%H%M%S) || return 1
			mv -T "$part" "$saved" && sync "$data" || return 1
			say "还原前的数据库已另存到 $saved，确认用不到后可以删除" || return 1
		fi
		# 只在更换数据库期间保留 broken，避免试启动时把空数据库误判为正常。
		touch "$work/broken" && sync "$work/broken" "$work" || return 1
		if [ "$recovering" = 1 ] || [ -f "$work/monitor.db" ]; then
			rm -f "$data/monitor.db" "$data/monitor.db-wal" "$data/monitor.db-shm" || return 1
		fi
		if [ -f "$work/monitor.db" ]; then
			cp -p "$work"/monitor.db* "$data/" || return 1
			sync "$data"/monitor.db* "$data" || return 1
		fi
		rm -f "$work/broken" && sync "$work" || return 1
		# 生产实例可能还在运行同一个程序，不能直接覆盖。
		cp -pf "$work/old" "$work/restore" && mv -f "$work/restore" "$bin" || return 1
		sync "$bin" "$dir" || return 1
	fi
	systemctl --user reset-failed "$service" || true
	systemctl --user start "$service"
}

recover() {
	for prev in "$dir/.$name."??????; do
		[ -f "$prev/ready" ] || continue
		if [ ! -f "$prev/broken" ]; then
			say '上次升级没有完成，正在确认当前程序能不能用'
			systemctl --user reset-failed "$service" 2>/dev/null || true
			systemctl --user start "$service" || true
			if wait_up '"version":"'; then
				say '当前程序能正常运行，不需要还原'
				discard "$prev"
				continue
			fi
		fi
		say '当前程序不能用，正在还原升级前的程序和数据库'
		work=$prev backed=1 recovering=1 changing=1
		restore || exit 1
		work='' backed=0 recovering=0 changing=0
		discard "$prev"
	done
}

# 从停服务开始，任何出错和中断都先还原再退出。连接断开时提示可能写不出去，不能因此停下。
finish() {
	code=$?
	trap - EXIT
	trap '' INT TERM HUP PIPE
	if [ "$changing" = 1 ]; then
		[ "$recovering" = 1 ] || say '安装没有完成，正在还原。' >&2 || true
		if [ "$recovering" = 1 ] || ! restore; then
			say "还原没有完成，备份在 $work，请不要删除。重新执行安装命令会接着还原。要手工处理，先运行 systemctl --user stop $service，再把里面的 old 放回 $bin，把 monitor.db 开头的文件放回 $data，启动服务后删掉 $work。" >&2 || true
			exit 1
		fi
		say "已还原。原因可查看：journalctl --user -u $service -n 50" >&2 || true
	fi
	[ -z "$work" ] || discard "$work"
	exit "$code"
}

main() {
	work='' data='' changing=0 upgrade=0 backed=0 recovering=0
	[ "$(uname -s)" = Linux ] || die '只支持 Linux 和开启了 systemd 的 WSL2'
	case $(uname -m) in
	x86_64) arch=amd64 ;;
	aarch64 | arm64) arch=arm64 ;;
	*) die "不支持的处理器架构 $(uname -m)" ;;
	esac
	[ -z "${SUDO_USER:-}" ] || die '请用运行推理服务的普通用户执行，不要加 sudo'
	for tool in curl sha256sum systemctl timeout sync; do
		command -v "$tool" >/dev/null || die "缺少命令 $tool"
	done
	service_env=$(systemctl --user show-environment 2>/dev/null) || die '连不上当前用户的 systemd，请直接用这个用户登录后再执行，不要用 su 切换'

	# 生产实例的服务文件里写着程序的路径，已经装过就原地替换。
	bin=$(systemctl --user show -p ExecStart "$service" | sed -n 's/^ExecStart={ path=\(.*\) ; argv\[\]=.*/\1/p')
	bin=${bin:-$HOME/.local/bin/$name}
	dir=${bin%/*}
	had_link=0
	if [ -e "$dir/llmon" ] || [ -L "$dir/llmon" ]; then had_link=1; fi
	config=$(printf '%s\n' "$service_env" | sed -n 's/^XDG_CONFIG_HOME=//p')
	case "$config" in /*) ;; *) config=$HOME/.config ;; esac
	forward_unit=$config/systemd/user/$name-forward.service
	had_forward=0
	if [ -e "$forward_unit" ] || [ -L "$forward_unit" ]; then had_forward=1; fi
	trap finish EXIT
	trap 'exit 130' INT TERM HUP PIPE
	if [ -f "$bin" ]; then
		upgrade=1
		# 数据目录由服务的环境决定，当前终端里的设置可能不一样。
		data=$(printf '%s\n' "$service_env" | sed -n 's/^XDG_DATA_HOME=//p')
		case "$data" in
		[!/]*) die '认不出服务的数据目录，没法备份数据库' ;;
		esac
	fi
	data=${data:-$HOME/.local/share}/$name
	if [ "$upgrade" = 1 ]; then recover; fi
	if running "$target"; then
		link_llmon
		say "已经是最新版本 $version，程序在 $bin"
		return
	fi

	mkdir -p "$dir"
	# 临时目录和程序放在同一处，才能用改名一步替换。
	work=$(mktemp -d "$dir/.$name.XXXXXX") || die "不能写入 $dir"
	say "正在下载 $version（linux/$arch）"
	for file in "$name-linux-$arch" SHA256SUMS; do
		curl -fsSL --proto '=https' --retry 3 -o "$work/$file" "$base/$file" || die "下载 $file 没有成功"
	done
	(cd "$work" && grep " $name-linux-$arch\$" SHA256SUMS | sha256sum -c - >/dev/null) || die '下载内容和官方校验值不一致'
	chmod 755 "$work/$name-linux-$arch"
	"$work/$name-linux-$arch" --version >/dev/null || die '下载的程序在这台机器上运行不了'

	changing=1
	if [ "$upgrade" = 1 ]; then
		say '正在停止工具服务并备份，生产实例继续运行'
		halt || die '工具服务停不下来'
		cp -p "$bin" "$work/old"
		for file in "$data/monitor.db" "$data/monitor.db-wal" "$data/monitor.db-shm"; do
			[ ! -f "$file" ] || cp -p "$file" "$work/"
		done
		sync "$work"/* "$work" "$dir"
		touch "$work/ready"
		sync "$work/ready" "$work"
		backed=1
	fi
	mv -f "$work/$name-linux-$arch" "$bin"
	# 之前反复启动失败时，systemd 会在一段时间内拒绝再启动，先清掉失败记录。
	systemctl --user reset-failed "$service" 2>/dev/null || true
	"$bin" install
	wait_up "$target" || die '等了 60 秒，新版本仍没有响应'
	changing=0
	# install 通常已建好链接，已有同名文件时也已经提示过。
	if [ ! -e "$dir/llmon" ] && [ ! -L "$dir/llmon" ]; then link_llmon; fi
	say "已装好 $version，程序在 $bin"
	case ":$PATH:" in
	*":$dir:"*) ;;
	*) say "$dir 不在 PATH 里，请用完整路径运行 $bin open 登录" ;;
	esac
}

# 放在最后一行，脚本没下载完整时什么也不会执行。
main
