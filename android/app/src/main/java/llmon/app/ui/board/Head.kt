package llmon.app.ui.board

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicText
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.rememberTextMeasurer
import androidx.compose.ui.unit.dp
import java.time.ZoneId
import llmon.app.core.*
import llmon.app.ui.draw.crossesDay
import llmon.app.ui.draw.snapshotTime
import llmon.app.ui.k
import llmon.app.ui.parts.*
import llmon.app.ui.theme.*

internal fun Machine.isOffline(): Boolean =
    // 没在看板上看过的机器一直算正在连接，要看 trouble 才知道连不上。
    staleSince != null || trouble in setOf(Trouble.AWAY, Trouble.UNREACHABLE, Trouble.KEY, Trouble.DOMAIN, Trouble.OLD) || !loading && route < 0

/** 这一台有什么问题，最要紧的在前。单个地址不通、别的还能用，不算。 */
internal fun Machine.woes(): List<String> = buildList {
    if (trouble == Trouble.OTHER_MACHINE) add("地址连错机器")
    if (trouble == Trouble.KEY) add("管理密钥失效")
    if (trouble == Trouble.OLD) add("版本太旧")
    if (isOffline() && trouble !in setOf(Trouble.KEY, Trouble.OLD)) add("连不上")
}

internal fun Machine.routeLabel() = if (loading) "正在连接" else addresses.getOrNull(route)?.via?.label

internal val Machine.historyEnd get() = sampleTsMs ?: historyTicks.lastOrNull()

internal fun Machine.freshness(zone: ZoneId): String {
    if (!isOffline()) return if (loading) "正在连接" else "刚刚更新"
    val end = historyEnd ?: return "离线 · 没有缓存"
    val cross = cachedRange?.let { crossesDay(end, it, zone) } == true
    val label = if (exactSampleTs) "数据截至" else "历史数据至"
    return "离线 · $label ${snapshotTime(end, zone, cross)}"
}

/** 打开软件就连不上，一次数据都没读到过，这时不能写 0，也不能说没有。 */
internal fun Machine.neverRead(): Boolean = isOffline() && instances.isEmpty() && gpus.isEmpty() && cachedRange == null && historyEnd == null

internal fun Machine.domainHost(): String =
    addresses.firstOrNull { it.via == Via.DOMAIN }?.url
        ?.substringAfter("://")?.substringBefore("/")
        ?.takeIf { it.isNotEmpty() } ?: "这个域名"

internal fun troubleDetail(machine: Machine): Pair<Tone, String>? = when (machine.trouble) {
    Trouble.KEY -> Tone.BAD to "管理密钥不对或已吊销。请在网页新建一把。"
    Trouble.DOMAIN -> Tone.WARN to "这把管理密钥不能通过 ${machine.domainHost()} 使用。请在网页给它添加这个域名。"
    Trouble.OTHER_MACHINE -> Tone.BAD to "这个地址连到的不是绑定的 ${machine.name}，已停止使用这个地址。"
    Trouble.OLD -> Tone.WARN to "请升级 ${machine.name} 上的 local-llm-monitor。手机需要更新的版本。"
    else -> null
}

@Composable
fun MachineHead(
    machine: Machine,
    many: Boolean,
    onOpenMachines: () -> Unit,
) {
    val c = LocalColors.current
    val zone = LocalClock.current.zone
    val late = machine.isOffline()

    val press = rememberPressProgress(many, survivesClick = false, targetKey = machine.id)
    val shape = RoundedCornerShape(8.dp)
    val fresh = machine.freshness(zone)
    val nameStyle = type(17, 600, c.ink, leading = 1.3f)
    val freshStyle = type(13, if (late) 600 else 450, if (late) c.warnFg else c.soft)
    val measure = rememberTextMeasurer()
    val density = LocalDensity.current
    @Composable fun Fresh() {
        Row(Modifier.widthIn(min = 120.dp).k("head.fresh"), Arrangement.spacedBy(6.dp, Alignment.End), Alignment.CenterVertically) {
            if (late) Icon(Glyph.BROKEN, 14.dp, c.warnFg)
            BasicText(fresh, style = freshStyle)
        }
    }
    BoxWithConstraints(Modifier.fillMaxWidth()) {
        // 先按两项的自然宽度分行，机器名称再占满所在行的剩余宽度。
        val below = with(density) {
            val nameWidth = measure.measure(machine.name, nameStyle, softWrap = false).size.width.toDp() + if (many) 44.dp else 0.dp
            val freshWidth = measure.measure(fresh, freshStyle, softWrap = false).size.width.toDp() + if (late) 20.dp else 0.dp
            (nameWidth + 12.dp + maxOf(120.dp, freshWidth)).roundToPx() > constraints.maxWidth
        }
        Column {
            Row(Modifier.fillMaxWidth().heightIn(min = 48.dp), Arrangement.spacedBy(12.dp), Alignment.CenterVertically) {
                Row(Modifier.weight(1f).heightIn(min = 48.dp)
                    .then(if (!many) Modifier else Modifier
                        .semantics { contentDescription = "切换推理机器，当前 ${machine.name}" }
                        .pressFeedback(press, onClick = onOpenMachines)
                        .background(srgbMixOver(c.surface, c.wash, c.wash.alpha * press.value), shape)
                        .border(1.dp, srgbLerp(c.controlLine, c.controlHover, press.value), shape))
                    .k("head.machine").padding(horizontal = if (many) 11.dp else 0.dp),
                    Arrangement.spacedBy(6.dp), Alignment.CenterVertically) {
                    BasicText(machine.name.wrappable(), Modifier.weight(1f).k("head.name"), style = nameStyle)
                    if (many) Icon(Glyph.MENU_DOWN, 16.dp, c.ink)
                }
                if (!below) Fresh()
            }
            if (below) Fresh()
        }
    }
}
