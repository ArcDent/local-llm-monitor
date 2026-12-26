package llmon.app.ui.board

import androidx.compose.foundation.clickable
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.text.BasicText
import androidx.compose.runtime.Composable
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.style.TextDecoration
import androidx.compose.ui.unit.dp
import java.time.ZoneId
import llmon.app.core.Machine
import llmon.app.core.Trouble
import llmon.app.core.Via
import llmon.app.core.Words
import llmon.app.core.label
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

/** 读数有多新。连不上又从来没读到过时没有时间可写。 */
internal fun Machine.freshness(zone: ZoneId): String {
    val staleAt = staleSince ?: checkedAt.takeIf { it > 0L }
    return when {
        isOffline() -> if (staleAt != null) "数据停在 ${Words.clock(staleAt, zone)}" else "连不上"
        loading -> "正在连接"
        else -> "刚刚更新"
    }
}

/** 打开软件就连不上，一次数据都没读到过，这时不能写 0，也不能说没有。 */
internal fun Machine.neverRead(): Boolean = isOffline() && instances.isEmpty() && gpus.isEmpty()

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
    addrsOpen: Boolean,
    onToggleAddrs: () -> Unit,
    onOpenMachines: () -> Unit,
) {
    val c = LocalColors.current
    val zone = LocalClock.current.zone
    val late = machine.isOffline()

    // 多台机器时在样式稿里 mh 为 display:contents，不套 96dp 的最小高度。
    Column(if (many) Modifier.fillMaxWidth() else Modifier.fillMaxWidth().heightIn(min = 96.dp)) {
        Row(
            Modifier.fillMaxWidth().heightIn(min = 48.dp),
            Arrangement.spacedBy(12.dp),
            Alignment.CenterVertically,
        ) {
            val source = remember { MutableInteractionSource() }
            Row(
                Modifier.weight(1f).heightIn(min = 48.dp)
                    .semantics { contentDescription = if (many) "切换推理机器，当前 ${machine.name}" else machine.name }
                    .let { if (many) it.clickable(source, null, role = Role.Button, onClick = onOpenMachines) else it }
                    .k("head.machine"),
                Arrangement.spacedBy(6.dp),
                Alignment.CenterVertically,
            ) {
                BasicText(
                    machine.name.wrappable(),
                    Modifier.weight(1f, fill = false).k("head.name"),
                    style = type(17, 600, c.ink, leading = 1.3f),
                )
                if (many) Icon(Glyph.DOWN, 16.dp, c.ink)
            }
            Row(
                Modifier.k("head.fresh"),
                Arrangement.spacedBy(6.dp),
                Alignment.CenterVertically,
            ) {
                if (late) Icon(Glyph.BROKEN, 14.dp, c.warnFg)
                val fresh = machine.freshness(zone)
                BasicText(
                    fresh,
                    style = type(13, if (late) 600 else 450, if (late) c.warnFg else c.soft),
                    maxLines = 1,
                    softWrap = false,
                )
            }
        }
        val routeText = when {
            late -> when (machine.trouble) {
                Trouble.KEY -> "管理密钥无效"
                Trouble.DOMAIN -> "域名没登记"
                Trouble.OLD -> "版本太旧"
                Trouble.AWAY -> "当前网络到不了"
                else -> "所有地址都连不上"
            }
            machine.loading -> "正在试 ${machine.addresses.size} 个地址"
            else -> machine.addresses.getOrNull(machine.route)?.via?.label.orEmpty()
        }
        val routeSource = remember { MutableInteractionSource() }
        Box(
            Modifier.marginTop((-8).dp).heightIn(min = 44.dp)
                .semantics {
                    contentDescription = "连接方式：$routeText"
                    stateDescription = if (addrsOpen) "已展开" else "已收起"
                }
                .clickable(routeSource, null, role = Role.Button, onClick = onToggleAddrs)
                .k("head.route"),
            contentAlignment = Alignment.CenterStart,
        ) {
            BasicText(
                routeText,
                style = type(13, 450, c.soft).copy(textDecoration = TextDecoration.Underline),
                maxLines = 1,
                softWrap = false,
            )
        }
        Fold(open = addrsOpen) {
            Column(Modifier.fillMaxWidth().padding(bottom = 12.dp).edgeLine(c.line, top = false, bottom = true)) {
                machine.addresses.forEachIndexed { i, addr ->
                    AddrRow(addr, using = !late && i == machine.route, index = i, topDivider = true)
                }
            }
        }
    }
}
