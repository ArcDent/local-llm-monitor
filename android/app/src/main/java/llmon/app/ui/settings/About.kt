package llmon.app.ui.settings

import androidx.compose.foundation.layout.*
import androidx.compose.foundation.text.BasicText
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.layout.Layout
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import llmon.app.core.Network
import llmon.app.ui.*
import llmon.app.ui.draw.Pour
import llmon.app.ui.parts.*
import llmon.app.ui.theme.*

private val UpdateStep.progress get() = this == UpdateStep.LOADING || this == UpdateStep.VERIFYING || this == UpdateStep.INSTALLING

private val UpdateStep.problem get() = when (this) {
    UpdateStep.OFFLINE -> "没有网络，请联网后重试"
    UpdateStep.SOURCE_DOWN -> "暂时连不上更新源"
    UpdateStep.CUT -> "下载中断"
    UpdateStep.NO_SPACE -> "剩余空间不足"
    UpdateStep.BAD_SUM -> "安装包校验失败，请检查网络后再重新下载"
    UpdateStep.BAD_SIGNATURE -> "安装包签名不符，已停止安装"
    else -> null
}

@Composable
internal fun AboutSection(appVersion: String, update: Update, network: Network, send: (Action) -> Unit) {
    val c = LocalColors.current
    val checking = update.step == UpdateStep.CHECKING
    val previous = remember { arrayOf<Update?>(null) }
    if (!checking) SideEffect { previous[0] = update }
    val shown = if (checking) previous[0] else update
    val more = shown?.takeUnless { it.step == UpdateStep.IDLE || it.step == UpdateStep.LATEST }
    val error = more?.step?.problem != null
    Column(Modifier.fillMaxWidth().padding(16.dp, 12.dp)) {
        Row(Modifier.fillMaxWidth().k("about"), Arrangement.spacedBy(12.dp), Alignment.CenterVertically) {
            Column(Modifier.weight(1f)) {
                BasicText("local-llm-monitor", Modifier.k("about.name"), style = type(15, 500, c.ink, 22f / 15))
                BasicText(appVersion, Modifier.k("about.version"), style = lineType(13, 20, color = c.soft))
            }
            val press = rememberPressProgress(!checking && !update.step.progress, survivesClick = false)
            val color = if (press.enabled) c.accent else c.muted
            Box(Modifier.heightIn(min = 44.dp).k("up").pressFeedback(press) { send(Action.CheckUpdate) }, Alignment.Center) {
                Row(Modifier.heightIn(min = 36.dp)
                    .pressFill(press, if (press.enabled) c.badgeAccentBg else c.well, c.ink, radius = 99.dp)
                    .padding(horizontal = 14.dp), Arrangement.spacedBy(5.dp), Alignment.CenterVertically) {
                    Box(Modifier.size(16.dp).k("up.icon")) { Icon(Glyph.RESTART, 16.dp, color) }
                    BasicText(if (checking) "正在检查" else "检查更新", Modifier.k("up.text"), style = lineType(13, 18, 600, color))
                }
            }
        }
        if (shown?.step == UpdateStep.LATEST) BasicText("已是最新版本", Modifier.k("up.right"), style = type(color = c.goodFg))
        Held(more, immediate = error) { result ->
            Swap(result, key = { if (it.step.progress) UpdateStep.LOADING else it.step }, immediate = error) { row ->
                UpdateRow(row, network, checking || more == null, send)
            }
        }
    }
}

@Composable
private fun UpdateRow(update: Update, network: Network, locked: Boolean, send: (Action) -> Unit) {
    val c = LocalColors.current
    val step = update.step
    val problem = step.problem
    val large = LocalDensity.current.fontScale > 1.15f
    val mib = maxOf(1L, (update.totalBytes + 524_288L) / 1_048_576L)
    // 先量版本和整组动作。放不下时整组另起一行，不挤窄进度图。
    Layout(modifier = Modifier.fillMaxWidth().padding(top = 6.dp), content = {
        if (problem != null) {
            BasicText(problem, Modifier.k("up.say").semantics { liveRegion = LiveRegionMode.Assertive }, style = type(color = c.badFg))
        } else {
            val suffix = when (step) {
                UpdateStep.PAUSED -> "已暂停"
                UpdateStep.NOT_ALLOWED -> "需允许安装"
                else -> ""
            }
            BasicText(listOf(update.version, suffix).filter(String::isNotBlank).joinToString(" · "),
                Modifier.k("up.version"), style = lineType(15, 22, 500))
        }
        if (step.progress) {
            val calm = step != UpdateStep.LOADING
            val ratio = if (update.totalBytes > 0) (update.gotBytes.toFloat() / update.totalBytes).coerceIn(0f, 1f) else 0f
            val status = when (step) {
                UpdateStep.VERIFYING -> "核对中"
                UpdateStep.INSTALLING -> "安装中"
                else -> if (update.totalBytes > 0) "${(ratio * 100).toInt()}%" else "下载中"
            }
            Row(Modifier.fillMaxWidth(), Arrangement.spacedBy(7.dp), Alignment.CenterVertically) {
                Pour(if (calm) 1f else ratio, calm, "下载进度", Modifier.weight(1f).height(32.dp).k("up.pour"))
                // 大字的状态文字可以用两侧留白，进度图和取消按钮不换位置。
                Box(Modifier.width(54.dp), contentAlignment = Alignment.Center) {
                    BasicText(status, Modifier.requiredWidth(if (large) 71.dp else 54.dp).k("up.pct"),
                        style = lineType(13, 20, color = c.soft).copy(textAlign = TextAlign.Center))
                }
                Box(Modifier.size(44.dp).k("up.cancel.slot")) {
                    if (!calm) IconBtn(Glyph.CROSS, "取消下载", { send(Action.CancelDownload) },
                        enabled = !locked, modifier = Modifier.k("up.drop"))
                }
            }
        } else {
            val (label, action) = when (step) {
                UpdateStep.AVAILABLE -> (if (network == Network.CELLULAR) "用 $mib MiB 流量下载" else "下载") to Action.Download
                UpdateStep.NOT_ALLOWED -> "去授权" to Action.OpenSystemSettings(SystemPage.INSTALL)
                UpdateStep.PAUSED -> "继续" to Action.Download
                UpdateStep.READY -> "安装" to Action.Install
                else -> "重试" to Action.CheckUpdate
            }
            Pill(label, main = true, onClick = { send(action) }, enabled = !locked,
                modifier = Modifier.k("up.act"), textModifier = Modifier.k("up.act.text"))
        }
    }) { children, limits ->
        val loose = limits.copy(minWidth = 0)
        val text = children[0].measure(loose)
        val room = limits.maxWidth - text.width - 12.dp.roundToPx()
        val minProgress = 208.dp.roundToPx()
        val wrapProgress = step.progress && room < minProgress
        val actions = children[1].measure(if (step.progress && !wrapProgress) loose.copy(maxWidth = room) else loose)
        val wrap = wrapProgress || room < actions.width
        val gap = 4.dp.roundToPx()
        val height = if (wrap) text.height + gap + actions.height else maxOf(text.height, actions.height)
        layout(limits.maxWidth, height) {
            text.place(0, if (wrap) 0 else (height - text.height) / 2)
            actions.place(limits.maxWidth - actions.width, if (wrap) text.height + gap else (height - actions.height) / 2)
        }
    }
}
