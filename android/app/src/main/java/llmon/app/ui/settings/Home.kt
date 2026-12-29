package llmon.app.ui.settings

import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.core.tween
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicText
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Rect
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.PathOperation
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.drawscope.rotate
import androidx.compose.ui.graphics.drawscope.scale
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import kotlin.math.hypot
import llmon.app.core.AlertKind
import llmon.app.core.Look
import llmon.app.core.MetricId
import llmon.app.ui.*
import llmon.app.ui.board.routeLabel
import llmon.app.ui.board.woes
import llmon.app.ui.frame.LocalNav
import llmon.app.ui.frame.PAGE
import llmon.app.ui.frame.Page
import llmon.app.ui.frame.PageColumn
import llmon.app.ui.frame.anchor
import llmon.app.ui.frame.mix
import llmon.app.ui.ops.rowPress
import llmon.app.ui.parts.*
import llmon.app.ui.theme.*

private fun lookLabel(look: Look): String = when (look) {
    Look.SYSTEM -> "跟随系统"
    Look.LIGHT -> "浅色"
    Look.DARK -> "深色"
}

@Composable
fun SettingsPage(state: AppState, send: (Action) -> Unit) {
    val nav = LocalNav.current
    val c = LocalColors.current
    val now = LocalClock.current.millis()

    // 这一页会提前搭好藏着，那时不算看过。
    val here = nav.place == Place(Tab.SET)
    LaunchedEffect(here, state.update.step, state.update.seen) {
        if (here && !state.update.seen && state.update.step in setOf(UpdateStep.AVAILABLE, UpdateStep.NOT_ALLOWED, UpdateStep.READY)) {
            send(Action.UpdateSeen)
        }
    }

    PageColumn(Page.Settings) {
        Row(
            Modifier.fillMaxWidth().padding(top = 14.dp).heightIn(min = 48.dp),
            Arrangement.SpaceBetween,
            Alignment.CenterVertically,
        ) {
            BasicText("设置", Modifier.k("title"), style = type(26, 550, c.ink, leading = 1.31f))
            LookButton(state.prefs.look) { send(Action.ChangeLook(it)) }
        }

        Column(Modifier.fillMaxWidth().padding(top = 20.dp).anchor()) {
            Row(
                Modifier.fillMaxWidth(),
                Arrangement.SpaceBetween,
                Alignment.CenterVertically,
            ) {
                BasicText("推理机器", Modifier.k("cap.0"), style = type(13, 500, c.soft, leading = 1.54f))
                Pill(
                    "绑定另一台",
                    onClick = { send(Action.StartBinding(BindStep.HOME)) },
                    modifier = Modifier.k("cap.act"),
                    textModifier = Modifier.k("cap.act.text"),
                )
            }
            state.machines.forEachIndexed { i, machine ->
                val woes = machine.woes()
                val right = if (woes.isNotEmpty()) {
                    woes.first() + if (woes.size > 1) "，另有 ${woes.size - 1} 项" else ""
                } else machine.routeLabel() ?: "${machine.addresses.size} 个地址"
                val tag = if (state.machines.size > 1 && i == state.current) "看板正在看" else null
                SettingsGoRow(
                    id = "row.${machine.id}",
                    name = machine.name,
                    tag = tag,
                    right = right,
                    tone = if (woes.isNotEmpty()) Tone.BAD else null,
                    topDivider = i > 0,
                    onClick = { rect -> nav.openSub(Sub.MachinePage(machine.id), rect) },
                )
            }
        }

        Column(Modifier.fillMaxWidth().padding(top = 28.dp).anchor()) {
            BasicText("通用", Modifier.padding(bottom = 4.dp).k("cap.1"), style = type(13, 500, c.soft, leading = 1.54f))
            val off = state.prefs.muted.size
            val slow = state.machines.count { now - it.checkedAt > 45 * 60_000L }
            val (noteRight, noteTone) = when {
                !state.noticesAllowed -> "通知权限没开" to Tone.WARN
                slow > 0 -> (if (state.machines.size > 1) "$slow 台超过 45 分钟没检查" else "超过 45 分钟没检查") to Tone.WARN
                off == AlertKind.entries.size -> "全部关闭" to null
                off > 0 -> "关了 $off 种" to null
                else -> "" to null
            }
            SettingsGoRow(
                id = "row.notes",
                name = "通知",
                right = noteRight,
                tone = noteTone,
                topDivider = false,
                onClick = { rect -> nav.openSub(Sub.NoticePage, rect) },
            )
            SettingsGoRow(
                id = "row.dash-metrics",
                name = "选择看板指标",
                right = "已选 ${state.prefs.metrics.size} / ${MetricId.entries.size} 项",
                topDivider = true,
                onClick = {
                    nav.chooseMetrics()
                },
            )
        }

        Column(Modifier.fillMaxWidth().padding(top = 28.dp).anchor()) {
            BasicText("关于", Modifier.padding(bottom = 4.dp).k("cap.2"), style = type(13, 500, c.soft, leading = 1.54f))
            AboutSection(state.appVersion, state.update, state.network, send)
        }
    }
}

@Composable
private fun SettingsGoRow(
    id: String,
    name: String,
    tag: String? = null,
    right: String = "",
    tone: Tone? = null,
    topDivider: Boolean,
    onClick: (Rect?) -> Unit,
) {
    val c = LocalColors.current
    var bounds by remember { mutableStateOf<Rect?>(null) }
    val rightColor = when (tone) {
        Tone.BAD -> c.badFg
        Tone.WARN -> c.warnFg
        null -> c.soft
    }
    Box(
        Modifier.fillMaxWidth().heightIn(min = 56.dp)
            .trackBounds { bounds = it }
            .let { if (topDivider) it.edgeLine(c.line, top = true) else it }
            .semantics {
                contentDescription = listOfNotNull(name, tag, right.takeIf { it.isNotEmpty() }).joinToString("，")
            }
            .rowPress(rememberPressProgress(survivesClick = false, targetKey = id)) { onClick(bounds) }
            .k(id),
    ) {
        WrapEndRow(
            gap = 12.dp,
            modifier = Modifier.fillMaxWidth().heightIn(min = 56.dp).padding(end = 26.dp),
        ) {
            Column(Modifier.padding(vertical = 8.dp)) {
                BasicText(name.wrappable(), Modifier.k("$id.name"), style = type(15, 600, c.ink))
                if (tag != null) BasicText(tag, Modifier.k("$id.tag"), style = type(13, 450, c.soft, leading = 1.5f))
            }
            if (right.isNotEmpty()) {
                Row(
                    Modifier.padding(vertical = 4.dp).k("$id.right"),
                    Arrangement.spacedBy(6.dp),
                    Alignment.CenterVertically,
                ) {
                    if (tone != null) Icon(Glyph.ALERT, 14.dp, rightColor)
                    BasicText(right, style = type(13, 450, rightColor))
                }
            }
        }
        Box(Modifier.align(Alignment.CenterEnd).padding(end = 2.dp)) {
            Icon(Glyph.RIGHT, 16.dp, c.soft)
        }
    }
}

@Composable
private fun LookButton(look: Look, onChange: (Look) -> Unit) {
    val c = LocalColors.current
    val sweep = LocalSweep.current
    val sysDark = isSystemInDarkTheme()
    val same = if (sysDark) Look.DARK else Look.LIGHT
    val other = if (sysDark) Look.LIGHT else Look.DARK
    val next = when (look) {
        Look.SYSTEM -> other
        other -> same
        else -> Look.SYSTEM
    }
    val wasDark = if (look == Look.SYSTEM) sysDark else look == Look.DARK
    val nextDark = if (next == Look.SYSTEM) sysDark else next == Look.DARK
    var bounds by remember { mutableStateOf(Rect.Zero) }
    val press = rememberPressProgress(survivesClick = wasDark == nextDark)
    val shape = RoundedCornerShape(8.dp)
    Box(Modifier.size(44.dp).k("look").trackBounds { bounds = it }
        .semantics { contentDescription = "外观：${lookLabel(look)}，点一下换成${lookLabel(next)}" }
        .pressFeedback(press) {
            if (wasDark != nextDark) sweep.start(bounds.center) { onChange(next) } else onChange(next)
        }, Alignment.Center) {
        Box(Modifier.size(36.dp)
            .background(srgbMixOver(c.surface, c.wash, c.wash.alpha * press.value), shape)
            .border(1.dp, srgbLerp(c.controlLine, c.controlHover, press.value), shape), Alignment.Center) {
            LookIcon(look, c.ink)
        }
    }
}

@Composable
internal fun IconPill(
    text: String, tag: String, width: Dp, modifier: Modifier = Modifier, enabled: Boolean = true,
    onClick: () -> Unit, icon: @Composable (Color) -> Unit,
) {
    val c = LocalColors.current
    val press = rememberPressProgress(enabled, survivesClick = false)
    val bg = srgbMixOver(c.surface, c.wash, c.wash.alpha * press.value)
    val fg = if (enabled) c.ink else c.soft
    Box(modifier.width(width).heightIn(min = 44.dp).k(tag).pressFeedback(press, onClick = onClick), Alignment.Center) {
        Row(Modifier.fillMaxWidth().heightIn(min = 34.dp).background(if (enabled) bg else c.well, CircleShape)
            .border(1.dp, if (enabled) srgbLerp(c.controlLine, c.controlHover, press.value) else c.frame, CircleShape)
            .padding(4.dp), Arrangement.spacedBy(5.dp, Alignment.CenterHorizontally), Alignment.CenterVertically) {
            Box(Modifier.size(16.dp).k("$tag.icon")) { icon(fg) }
            BasicText(text, Modifier.k("$tag.text"), style = type(13, 600, fg, 18f / 13))
        }
    }
}

@Composable
private fun LookIcon(look: Look, color: Color) {
    val spec = tween<Float>(PAGE, easing = flow)
    val coreScale by animateFloatAsState(if (look == Look.LIGHT) 0.52f else 1f, spec)
    val bite by animateFloatAsState(if (look == Look.DARK) 1f else 0f, spec)
    val halfScale by animateFloatAsState(if (look == Look.SYSTEM) 1f else 0f, spec)
    val raysAngle by animateFloatAsState(
        when (look) {
            Look.LIGHT -> 0f
            Look.DARK -> 45f
            Look.SYSTEM -> -45f
        },
        spec,
    )
    val raysShow by animateFloatAsState(if (look == Look.LIGHT) 1f else 0f, spec)
    val disc = remember { Path() }
    val cut = remember { Path() }
    val out = remember { Path() }

    Canvas(Modifier.size(20.dp).k("look.icon")) {
        scale(this.size.width / 20f, pivot = Offset.Zero) {
            val coreR = 7f * coreScale
            val biteX = mix(15f, 4.6f, bite)
            val biteY = mix(-12f, -3.6f, bite)
            val hasBite = hypot(biteX, biteY) < coreR + 6.4f
            val hasHalf = halfScale > 0.001f

            if (!hasBite && !hasHalf) {
                drawCircle(color, coreR, Offset(10f, 10f))
            } else {
                disc.rewind()
                disc.addOval(Rect(10f - coreR, 10f - coreR, 10f + coreR, 10f + coreR))
                var cur = disc
                if (hasBite) {
                    cut.rewind()
                    cut.addOval(Rect(10f + biteX - 6.4f, 10f + biteY - 6.4f, 10f + biteX + 6.4f, 10f + biteY + 6.4f))
                    out.rewind()
                    out.op(cur, cut, PathOperation.Difference)
                    cur = out
                }
                if (hasHalf) {
                    val hr = 5.4f * halfScale
                    cut.rewind()
                    cut.moveTo(10f, 10f - hr)
                    cut.arcTo(Rect(10f - hr, 10f - hr, 10f + hr, 10f + hr), -90f, -180f, false)
                    cut.close()
                    // 避免 op 的源和目标指向同一份 Path。
                    val src = if (cur === out) {
                        disc.rewind()
                        disc.addPath(out)
                        disc
                    } else cur
                    out.rewind()
                    out.op(src, cut, PathOperation.Difference)
                    cur = out
                }
                drawPath(cur, color)
            }

            if (raysShow > 0.001f) {
                val raysScale = mix(0.55f, 1f, raysShow)
                val rayColor = color.copy(alpha = color.alpha * raysShow)
                scale(raysScale, pivot = Offset(10f, 10f)) {
                    for (i in 0 until 8) {
                        rotate(raysAngle + i * 45f, Offset(10f, 10f)) {
                            drawLine(rayColor, Offset(10f, 1.9f), Offset(10f, 3.6f), 1.6f, StrokeCap.Round)
                        }
                    }
                }
            }
        }
    }
}
