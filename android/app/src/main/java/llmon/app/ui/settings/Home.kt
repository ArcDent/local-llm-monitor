package llmon.app.ui.settings

import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.core.tween
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.foundation.layout.*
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
import androidx.compose.ui.unit.dp
import kotlin.math.hypot
import llmon.app.core.AlertKind
import llmon.app.core.Look
import llmon.app.core.Trouble
import llmon.app.ui.*
import llmon.app.ui.board.routeLabel
import llmon.app.ui.board.woes
import llmon.app.ui.frame.LocalNav
import llmon.app.ui.frame.PAGE
import llmon.app.ui.frame.Page
import llmon.app.ui.frame.PageColumn
import llmon.app.ui.frame.anchor
import llmon.app.ui.frame.mix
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
    val now = LocalClock.current.millis()

    // 这一页会提前搭好藏着，那时不算看过。
    val here = nav.place == Place(Tab.SET)
    LaunchedEffect(here, state.update.step, state.update.seen) {
        if (here && !state.update.seen && state.update.step in setOf(UpdateStep.AVAILABLE, UpdateStep.NOT_ALLOWED, UpdateStep.READY)) {
            send(Action.UpdateSeen)
        }
    }

    PageColumn(Page.Settings) {
        Row(Modifier.fillMaxWidth().heightIn(min = 52.dp), verticalAlignment = Alignment.CenterVertically) {
            BasicText("设置", Modifier.weight(1f).padding(start = 4.dp).k("title"), style = lineType(22, 28, 600))
            LookButton(state.prefs.look) { send(Action.ChangeLook(it)) }
        }
        Column(Modifier.padding(top = GroupGap).anchor()) {
            SectionHead("推理机器", tag = "cap.0", action = {
                Pill("绑定另一台", onClick = { send(Action.StartBinding(BindStep.HOME)) },
                    modifier = Modifier.k("cap.act.0"), textModifier = Modifier.k("cap.act.0.text"))
            })
            Group(tag = "group.0") {
                state.machines.forEachIndexed { i, machine ->
                    val woes = machine.woes()
                    val right = when {
                        machine.trouble == Trouble.DOMAIN -> "域名没登记"
                        machine.trouble == Trouble.AWAY -> "当前网络到不了"
                        woes.isNotEmpty() -> woes.first() + if (woes.size > 1) "，另有 ${woes.size - 1} 项" else ""
                        else -> machine.routeLabel() ?: "${machine.addresses.size} 个地址"
                    }
                    var bounds by remember(machine.id) { mutableStateOf<Rect?>(null) }
                    GoRow(machine.name, { nav.openSub(Sub.MachinePage(machine.id), bounds) },
                        "row.${machine.id}", right, if (woes.isNotEmpty()) Tone.BAD else null,
                        Modifier.trackBounds { bounds = it }, if (state.machines.size > 1 && i == state.current) "正在看" else "")
                }
            }
        }
        Column(Modifier.padding(top = GroupGap).anchor()) {
            SectionHead("通用", tag = "cap.1")
            val off = state.prefs.muted.size
            val slow = state.machines.count { now - it.checkedAt > 45 * 60_000L }
            val (noteRight, noteTone) = when {
                !state.noticesAllowed -> "通知权限没开" to Tone.WARN
                slow > 0 -> (if (state.machines.size > 1) "$slow 台超过 45 分钟没检查" else "超过 45 分钟没检查") to Tone.WARN
                off == AlertKind.entries.size -> "全部关闭" to null
                off > 0 -> "关了 $off 种" to null
                else -> "全部打开" to null
            }
            Group(tag = "group.1") {
                var bounds by remember { mutableStateOf<Rect?>(null) }
                GoRow("通知", { nav.openSub(Sub.NoticePage, bounds) }, "row.notes", noteRight, noteTone,
                    Modifier.trackBounds { bounds = it })
                GoRow("看板指标", nav::openMetrics, "row.dash-metrics", "${state.prefs.metrics.size} 项")
            }
        }
        Column(Modifier.padding(top = GroupGap).anchor()) {
            SectionHead("关于", tag = "cap.2")
            Group(tag = "group.2") { AboutSection(state.appVersion, state.update, state.network, send) }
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
    Box(Modifier.offset(x = 10.dp).size(44.dp).k("look").trackBounds { bounds = it }
        .semantics { contentDescription = "外观：${lookLabel(look)}，点一下换成${lookLabel(next)}" }
        .pressFeedback(press) {
            if (wasDark != nextDark) sweep.start(bounds.center) { onChange(next) } else onChange(next)
        }, Alignment.Center) {
        Box(Modifier.size(36.dp).pressFill(press, c.ink.copy(alpha = 0f), c.ink, radius = 99.dp), Alignment.Center) {
            LookIcon(look, c.ink)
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
