package llmon.app.ui.settings

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.interaction.collectIsPressedAsState
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.text.BasicText
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import llmon.app.core.Network
import llmon.app.ui.*
import llmon.app.ui.draw.Pour
import llmon.app.ui.parts.*
import llmon.app.ui.theme.*

@Composable
internal fun AboutSection(appVersion: String, update: Update, network: Network, send: (Action) -> Unit) {
    val c = LocalColors.current
    Column(Modifier.fillMaxWidth()) {
        Row(
            Modifier.fillMaxWidth().heightIn(min = 56.dp).k("about"),
            Arrangement.SpaceBetween,
            Alignment.CenterVertically,
        ) {
            BasicText("local-llm-monitor", Modifier.k("about.name"), style = type(15, 600, c.ink))
            BasicText(appVersion, Modifier.k("about.version"), style = type(14, 450, c.soft))
        }
        Box(Modifier.fillMaxWidth().height(1.dp).background(c.line))
        UpdateRow(update, network, send)
    }
}

@Composable
private fun UpdateRow(update: Update, network: Network, send: (Action) -> Unit) {
    val c = LocalColors.current
    val fs = LocalDensity.current.fontScale
    val step = update.step
    val lock = step == UpdateStep.CHECKING
    val rawMore = step !in setOf(UpdateStep.IDLE, UpdateStep.CHECKING, UpdateStep.LATEST)
    // 出错或已有第二排时再点检查，检查期间先留着第二排，等结果回来再换。
    val kept = remember { arrayOf<Update?>(null) }
    if (rawMore) {
        kept[0] = update
    } else if (!lock) {
        kept[0] = null
    }
    val view = if (lock && kept[0] != null) kept[0]!! else update
    val hasMore = rawMore || (lock && kept[0] != null)
    val busy = step in setOf(UpdateStep.CHECKING, UpdateStep.LOADING, UpdateStep.VERIFYING, UpdateStep.INSTALLING)
    val errorStep = step in setOf(
        UpdateStep.OFFLINE, UpdateStep.SOURCE_DOWN, UpdateStep.CUT,
        UpdateStep.NO_SPACE, UpdateStep.BAD_SUM, UpdateStep.BAD_SIGNATURE,
    )
    val lastShown = remember { arrayOf(view) }
    if (hasMore) lastShown[0] = view
    val shown = if (hasMore) view else lastShown[0]
    val shownStep = shown.step
    val wide = shownStep in setOf(UpdateStep.LOADING, UpdateStep.VERIFYING, UpdateStep.INSTALLING)

    val source = remember { MutableInteractionSource() }
    val pressed by source.collectIsPressedAsState()

    Column(Modifier.fillMaxWidth()) {
        Row(
            Modifier.fillMaxWidth().heightIn(min = 56.dp)
                .background(if (pressed && !busy) c.wash else Color.Transparent)
                .semantics { contentDescription = "检查更新" }
                .clickable(source, null, enabled = !busy, role = Role.Button) { send(Action.CheckUpdate) }
                .k("up"),
            Arrangement.spacedBy(12.dp),
            Alignment.CenterVertically,
        ) {
            BasicText("检查更新", Modifier.weight(1f).k("up.name"), style = type(15, 600, c.ink))
            when {
                step == UpdateStep.CHECKING -> BasicText("正在检查", Modifier.k("up.right"), style = type(13, 450, c.soft))
                step == UpdateStep.LATEST -> Row(
                    Modifier.k("up.right"),
                    Arrangement.spacedBy(6.dp),
                    Alignment.CenterVertically,
                ) {
                    Icon(Glyph.CHECK, 14.dp, c.goodFg)
                    BasicText("已是最新", style = type(13, 450, c.goodFg))
                }
                hasMore && !busy -> Box(Modifier.k("up.right")) { Icon(Glyph.RESTART, 16.dp, c.soft) }
            }
        }

        Fold(open = hasMore, arrive = if (errorStep) Arrive.NOW else Arrive.FOLD) {
            val mib = maxOf(1L, (shown.totalBytes + 524_288L) / 1_048_576L)
            val ratio = if (shown.totalBytes > 0L) (shown.gotBytes.toFloat() / shown.totalBytes.toFloat()).coerceIn(0f, 1f) else 0f
            val pct = (ratio * 100f).toInt()

            @Composable
            fun ver() {
                BasicText(shown.version, Modifier.k("up.version"), style = type(14, 600, c.ink))
            }

            @Composable
            fun say(tone: Tone?, text: String) {
                val color = when (tone) {
                    Tone.BAD -> c.badFg
                    Tone.WARN -> c.warnFg
                    null -> c.ink
                }
                Row(
                    Modifier.k("up.say"),
                    Arrangement.spacedBy(6.dp),
                    Alignment.CenterVertically,
                ) {
                    if (tone != null) Icon(if (tone == Tone.BAD) Glyph.CROSS else Glyph.ALERT, 14.dp, color)
                    BasicText(text, style = type(14, 450, color))
                }
            }

            @Composable
            fun act(label: String, main: Boolean = false, onClick: () -> Unit) {
                Pill(label, main = main, onClick = onClick, modifier = Modifier.k("up.act"), textModifier = Modifier.k("up.act.text"), enabled = !lock)
            }

            if (wide) {
                Row(
                    Modifier.fillMaxWidth().heightIn(min = 48.dp).padding(bottom = 10.dp),
                    Arrangement.spacedBy(12.dp),
                    Alignment.CenterVertically,
                ) {
                    ver()
                    Row(
                        Modifier.weight(1f),
                        Arrangement.spacedBy(4.dp),
                        Alignment.CenterVertically,
                    ) {
                        val calm = shownStep != UpdateStep.LOADING
                        val status = when (shownStep) {
                            UpdateStep.VERIFYING -> "正在核对"
                            UpdateStep.INSTALLING -> "正在安装"
                            else -> "$pct%"
                        }
                        Row(
                            Modifier.weight(1f),
                            Arrangement.spacedBy(10.dp),
                            Alignment.CenterVertically,
                        ) {
                            Pour(
                                progress = if (calm) 1f else ratio,
                                calm = calm,
                                label = if (calm) status else "下载进度",
                                modifier = Modifier.weight(1f).k("up.pour"),
                            )
                            BasicText(
                                status,
                                Modifier.widthIn(min = (54f * fs).dp).k("up.pct"),
                                style = type(13, 450, c.soft).copy(textAlign = TextAlign.End),
                                maxLines = 1,
                                softWrap = false,
                            )
                        }
                        if (shownStep == UpdateStep.LOADING) {
                            IconBtn(Glyph.CROSS, "取消下载", { send(Action.CancelDownload) }, size = 16.dp, modifier = Modifier.k("up.drop"))
                        } else {
                            // 核对和安装时占住取消按钮的空位，流线宽度保持不动。
                            Spacer(Modifier.size(44.dp))
                        }
                    }
                }
            } else {
                WrapEndRow(gap = 12.dp, modifier = Modifier.fillMaxWidth().heightIn(min = 48.dp).padding(bottom = 10.dp)) {
                    when (shownStep) {
                        UpdateStep.AVAILABLE -> ver()
                        UpdateStep.NOT_ALLOWED -> say(null, "要先允许安装应用")
                        UpdateStep.PAUSED -> say(null, "换成流量了，已暂停")
                        UpdateStep.READY -> ver()
                        UpdateStep.OFFLINE -> say(Tone.WARN, "手机没有联网")
                        UpdateStep.SOURCE_DOWN -> say(Tone.WARN, "连不上 GitHub")
                        UpdateStep.CUT -> say(Tone.WARN, "下载中断")
                        UpdateStep.NO_SPACE -> say(Tone.WARN, "手机空间不够")
                        UpdateStep.BAD_SUM -> say(Tone.BAD, "安装包核对不过，已删除")
                        UpdateStep.BAD_SIGNATURE -> say(Tone.BAD, "签名不一致")
                        else -> Spacer(Modifier.width(0.dp))
                    }
                    Row(
                        horizontalArrangement = Arrangement.spacedBy(4.dp),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        when (shownStep) {
                            UpdateStep.AVAILABLE -> act(
                                if (network == Network.CELLULAR) "用 $mib MiB 流量下载" else "下载安装",
                                main = true,
                            ) { send(Action.Download) }
                            UpdateStep.NOT_ALLOWED -> act("去授权", main = true) { send(Action.OpenSystemSettings(SystemPage.INSTALL)) }
                            UpdateStep.PAUSED -> {
                                act("继续", main = true) { send(Action.Download) }
                                IconBtn(Glyph.CROSS, "取消下载", { send(Action.CancelDownload) }, enabled = !lock, size = 16.dp, modifier = Modifier.k("up.drop"))
                            }
                            UpdateStep.READY -> act("安装", main = true) { send(Action.Install) }
                            UpdateStep.OFFLINE, UpdateStep.SOURCE_DOWN -> act("重试") { send(Action.CheckUpdate) }
                            UpdateStep.CUT -> act("继续下载") { send(Action.Download) }
                            UpdateStep.NO_SPACE -> act("重试") { send(Action.Download) }
                            UpdateStep.BAD_SUM -> act("重新下载") { send(Action.Download) }
                            UpdateStep.BAD_SIGNATURE -> act("去下载页") { send(Action.OpenReleasePage) }
                            else -> Unit
                        }
                    }
                }
            }
        }
    }
}
