package llmon.app.core

import java.math.BigDecimal
import java.math.RoundingMode
import java.time.Instant
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.util.Locale
import kotlin.math.floor
import kotlin.math.roundToInt
import kotlin.math.roundToLong

/** 数字和时间怎么写。规则照样式稿 app.js 里的同名函数。 */
object Words {
    // %.1f 按十进制写法进位，网页按二进制的实际值进位，1.15 会差 0.1。
    internal fun tenth(v: Double) = BigDecimal(v).setScale(1, RoundingMode.HALF_UP).toPlainString()

    fun code2(name: String): String = name.filter { it.isLetterOrDigit() }.take(2).uppercase(Locale.ROOT).take(2)

    fun tokens(v: Double): String = when {
        v >= 10_000 -> "${tenth(v / 1000)}K"
        v >= 1000 -> "%,d".format(Locale.ROOT, v.roundToLong())
        else -> v.roundToLong().toString()
    }

    fun millis(v: Double): Pair<String, String> =
        if (v >= 1000) tenth(v / 1000) to "s" else v.roundToLong().toString() to "ms"

    fun gib(bytes: Long): String {
        val v = tenth(bytes / 1073741824.0).removeSuffix(".0")
        return "$v GiB"
    }

    fun percent(ratio: Double): String = "${(ratio * 100).roundToInt()}%"

    fun ago(since: Long, now: Long): String {
        val minutes = maxOf(1L, ((now - since) / 60_000.0).roundToLong())
        return when {
            minutes < 60 -> "$minutes 分钟"
            minutes < 1440 -> "${minutes / 60} 小时"
            else -> "${minutes / 1440} 天"
        }
    }

    fun spent(since: Long, now: Long): String {
        val seconds = maxOf(1L, floor((now - since) / 1000.0 + .5).toLong())
        return if (seconds < 60) "$seconds 秒" else "${seconds / 60} 分 ${seconds % 60} 秒"
    }

    private val hm = DateTimeFormatter.ofPattern("H:mm", Locale.ROOT)
    private val hhmm = DateTimeFormatter.ofPattern("HH:mm", Locale.ROOT)

    fun clock(at: Long, zone: ZoneId): String = hhmm.format(Instant.ofEpochMilli(at).atZone(zone))

    /** 已恢复的异常用的写法，小时前面不补零。 */
    fun shortClock(at: Long, zone: ZoneId): String = hm.format(Instant.ofEpochMilli(at).atZone(zone))
}

val RunState.label: String
    get() = when (this) {
        RunState.RUNNING -> "运行中"
        RunState.STARTING -> "启动中"
        RunState.STOPPED -> "已停止"
        RunState.FAILED -> "失败"
        RunState.DISCONNECTED -> "连接断开"
        RunState.UNAVAILABLE -> "不可用"
    }

val Via.label: String
    get() = when (this) {
        Via.LAN -> "经局域网"
        Via.TAILSCALE -> "经 Tailscale"
        Via.DOMAIN -> "经域名"
    }
