package llmon.app.ui.frame

import androidx.compose.animation.core.CubicBezierEasing
import androidx.compose.foundation.*
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicText
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.*
import androidx.compose.ui.geometry.*
import androidx.compose.ui.graphics.*
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.layout.onSizeChanged
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.semantics.*
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.Density
import androidx.compose.ui.unit.LayoutDirection
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.toSize
import kotlin.math.abs
import llmon.app.core.*
import llmon.app.ui.*
import llmon.app.ui.parts.*
import llmon.app.ui.theme.*

internal fun dockBox(size: Size, a: Size, b: Size, ra: Float, rb: Float, q: Float): RoundRect {
    val w = mix(a.width, b.width, q)
    val h = mix(a.height, b.height, q)
    return RoundRect(Rect((size.width - w) / 2, size.height - h, (size.width + w) / 2, size.height), CornerRadius(mix(ra, rb, q)))
}

private class DockShape(val rect: RoundRect) : Shape {
    override fun createOutline(size: Size, layoutDirection: LayoutDirection, density: Density) = Outline.Rounded(rect)
}

private enum class Mode { TABS, READ, CONFIRM, CHECKING, DOING, RUNNING, STARTING, BLOCKED, OFF, RETRY }
private data class Bar(val mode: Mode, val instance: Instance?, val ask: Ask?, val doing: Op?)
private fun AppState.bar(page: Page): Bar {
    val item = machine?.instances?.find { it.id == (page as? Page.Detail)?.instanceId }
    val confirm = ask?.takeIf { it.instanceId == item?.id }
    val op = item?.let { doing[it.id] }
    val mode = when {
        item == null -> Mode.TABS
        machine?.scope == Scope.READ -> Mode.READ
        confirm != null -> Mode.CONFIRM
        item.id in checking -> Mode.CHECKING
        op != null -> Mode.DOING
        item.needsReview -> Mode.RETRY
        item.state == RunState.RUNNING -> Mode.RUNNING
        item.state == RunState.STARTING -> Mode.STARTING
        item.blocked.isNotEmpty() -> Mode.BLOCKED
        item.state == RunState.FAILED || item.state == RunState.STOPPED -> Mode.OFF
        else -> Mode.RETRY
    }
    return Bar(mode, item, confirm, op)
}

// 外壳按缓动后的进度变形，内容在原时间的前四成退完，后六成显出。
private val unflow = CubicBezierEasing(.16f, .32f, 1f, .24f)

@Composable
internal fun Dock(state: AppState, nav: Nav, send: (Action) -> Unit, move: Turn?, binding: Boolean) {
    val density = LocalDensity.current
    val c = LocalColors.current
    val page = nav.place.page()
    val hidden = WindowInsets.ime.getBottom(density) > 0 || binding && move?.top != Page.Bind ||
        nav.place.sub != null && move == null
    val height = (48 + 16 * density.fontScale).dp
    val current = state.bar(page)
    var base by remember { mutableStateOf(current) }
    var other by remember { mutableStateOf<Bar?>(null) }
    val local = remember { Progress() }
    val instant = rememberCoroutineScope().speedScale == 0f || current.instance?.state == RunState.FAILED && current.mode == Mode.OFF
    LaunchedEffect(current.mode, move, instant) {
        when {
            move != null || instant -> { base = current; other = null; local.set(0f) }
            current.mode != base.mode -> {
                if (other == null) local.set(0f)
                other = current
                local.go(this, 1f) { base = current; other = null }
            }
            other != null -> local.go(this, 0f) { other = null }
        }
    }
    val lower = when {
        move != null -> state.bar(move.bottom)
        instant || base.mode == current.mode -> current
        else -> base
    }
    val upper = when {
        move != null -> state.bar(move.top).takeIf { it.mode != lower.mode }
        instant -> null
        else -> other
    }
    val bars = listOfNotNull(lower, upper)
    val progress = move?.q ?: local
    val sink = move?.takeIf { it.top is Page.MachinePage || it.top == Page.NoticePage || it.top == Page.Bind }
    fun away() = if (move?.bottom == Page.Bind) 1 - move.q.now else sink?.q?.now ?: 0f
    val locked = nav.dragging || (move != null && !move.tabs) || upper != null || nav.discard || nav.place.machinesMenu
    val sizes = remember(bars.size) { Array(bars.size) { Size.Zero } }
    // 场景基准的大字号与默认字号共用 32dp 的圆角。
    fun radius(bar: Bar) = if (bar.mode == Mode.CONFIRM) 12.dp else 32.dp
    val shape = RoundedCornerShape(radius(lower))
    fun bounds(size: Size) = with(density) {
        dockBox(size, sizes[0], sizes[1], radius(lower).toPx(), radius(bars.last()).toPx(), progress.now)
    }
    val border = remember { Path() }
    Box(Modifier.fillMaxSize().padding(bottom = LocalInsets.current.bottom + 12.dp), Alignment.BottomCenter) {
        if (!hidden) {
            val shell = if (upper == null) Modifier.shadow(10.dp, shape).background(c.surfaceElevated, shape)
                .border(1.dp, c.frame, shape) else Modifier.graphicsLayer {
                this.shape = DockShape(bounds(size))
                shadowElevation = 10.dp.toPx()
                clip = true
            }.background(c.surfaceElevated).drawWithContent {
                drawContent()
                border.rewind()
                border.addRoundRect(bounds(size))
                drawPath(border, c.frame, style = Stroke(2.dp.toPx()))
            }
            Box(Modifier.padding(horizontal = 20.dp).graphicsLayer { translationY = away() * (if (move?.bottom == Page.Bind) 100 else 130).dp.toPx() }.k("dock")
                .then(shell).then(if (locked) Modifier.locked() else Modifier), Alignment.BottomCenter) {
                bars.forEachIndexed { index, bar -> key(bar.mode) {
                    val body = Modifier.onSizeChanged { sizes[index] = it.toSize() }.graphicsLayer {
                        if (upper != null) {
                            val back = move?.closing == true
                            val t = unflow.transform(if (back) 1 - progress.now else progress.now)
                            alpha = if ((index == 0) != back) out(t) else into(t)
                        } else alpha = 1f
                    }
                    if (bar.mode == Mode.CONFIRM) Confirm(bar, send, body)
                    else Box(body.width(288.dp).heightIn(min = height).padding(8.dp), Alignment.Center) {
                        if (bar.mode == Mode.TABS) Tabs(state, nav, height - 16.dp)
                        else Actions(bar, send, Modifier.heightIn(min = height - 16.dp))
                    }
                } }
            }
        }
        state.snack?.let { snack -> SnackBar(snack, send, Modifier.graphicsLayer {
            val h = if (upper == null) sizes[0].height else mix(sizes[0].height, sizes[1].height, progress.now)
            translationY = if (hidden) 0f else -(h + 8.dp.toPx()) * (1 - away())
        }) }
    }
}

@Composable
private fun Confirm(bar: Bar, send: (Action) -> Unit, modifier: Modifier) {
    val ask = bar.ask!!
    val yes = "确认${ask.op.label}"
    Column(modifier.fillMaxWidth().semantics {
        liveRegion = LiveRegionMode.Assertive; contentDescription = yes
    }.padding(16.dp), Arrangement.spacedBy(12.dp)) {
        BasicText(ask.text(bar.instance!!.name).wrappable(), Modifier.k("dock.text"), style = type(leading = 1.55f))
        Row(Modifier.fillMaxWidth(), Arrangement.spacedBy(8.dp)) {
            Btn("取消", onClick = { send(Action.CancelAsk) }, modifier = Modifier.weight(1f).k("dock.act.0"))
            Btn(yes, BtnKind.MAIN, { send(Action.Confirm(ask)) }, modifier = Modifier.weight(1f).k("dock.act.1"))
        }
    }
}

@Composable
private fun Actions(bar: Bar, send: (Action) -> Unit, modifier: Modifier) {
    val item = bar.instance!!
    val c = LocalColors.current
    Row(modifier.fillMaxWidth().height(IntrinsicSize.Min), Arrangement.spacedBy(8.dp), Alignment.CenterVertically) {
        @Composable fun button(op: Op, index: Int = 0) {
            val blocked = item.blocked.isNotEmpty() && (op == Op.START || op == Op.RESTART)
            Btn(op.label, if (op == Op.START) BtnKind.MAIN else BtnKind.NORMAL, { send(Action.Request(item.id, op)) },
                !blocked, modifier = (if (bar.mode == Mode.BLOCKED) Modifier.width(134.dp) else Modifier.weight(1f)).fillMaxHeight()
                    .k("dock.act.$index").semantics { contentDescription = "${op.label} ${item.name}" })
        }
        when (bar.mode) {
            Mode.RUNNING -> { button(Op.RESTART); button(Op.STOP, 1) }
            Mode.STARTING -> button(Op.ABORT)
            Mode.OFF -> button(Op.START)
            Mode.BLOCKED -> {
                button(Op.START)
                BasicText("要先在网页处理", Modifier.weight(1f).padding(14.dp, 4.dp, 4.dp, 4.dp).k("dock.text"), style = type(13, 450, c.soft, 1.4f))
            }
            Mode.RETRY -> {
                BasicText(item.reason.ifEmpty { item.state.label }.wrappable(), Modifier.weight(1f).padding(14.dp, 4.dp, 4.dp, 4.dp).k("dock.text"), style = type(13, leading = 1.4f))
                Btn("重新读取", onClick = { send(Action.Reread(item.id)) }, modifier = Modifier.fillMaxHeight().k("dock.act.0"))
            }
            else -> BasicText(when (bar.mode) {
                Mode.READ -> "这把密钥只能查看"
                Mode.CHECKING -> "正在核对状态"
                else -> bar.doing!!.doing
            }, Modifier.fillMaxWidth().k("dock.text")
                .semantics { liveRegion = LiveRegionMode.Polite }, style = type(13, leading = 1.4f).copy(textAlign = TextAlign.Center))
        }
    }
}

@Composable
private fun Tabs(state: AppState, nav: Nav, height: Dp) {
    val c = LocalColors.current
    val alerts = state.machine?.alerts.orEmpty().filter { a -> a.kind != AlertKind.HOT ||
        (state.machine?.gpus?.find { it.index == a.gpuIndex }?.temperature ?: 0.0) >= state.prefs.hotAt }
    val todo = alerts.filter { it.kind != AlertKind.HOT }
    val fresh = alerts.isEmpty() && !state.update.seen && state.update.step in listOf(UpdateStep.AVAILABLE, UpdateStep.NOT_ALLOWED, UpdateStep.READY)
    val current = nav.place.tab
    Row(Modifier.fillMaxWidth().height(height)) {
        for (tab in Tab.entries) {
            val name = when (tab) { Tab.DASH -> "看板"; Tab.GPU -> "显卡"; Tab.SET -> "设置" }
            val note = when (tab) {
                Tab.DASH -> if (todo.isNotEmpty()) "，${Words.tokens(todo.size.toDouble())} 件事要处理" else ""
                Tab.GPU -> if (alerts.size > todo.size) "，显卡过热" else ""
                Tab.SET -> if (fresh) "，手机软件有新版本" else ""
            }
            val active = current == tab
            val color = if (active) c.ink else c.soft
            Box(Modifier.weight(1f).fillMaxHeight().k("tab.${tab.name.lowercase()}")
                .semantics { selected = active; contentDescription = name + note }
                .clickable(null, null, role = Role.Tab) { nav.show(tab) }, Alignment.Center) {
                Column(Modifier.padding(bottom = 5.dp), Arrangement.spacedBy(2.dp), Alignment.CenterHorizontally) {
                    if (tab == Tab.DASH) Brand() else Icon(if (tab == Tab.GPU) Glyph.GPU else Glyph.SETTINGS, 20.dp, color)
                    BasicText(name, style = type(13, if (active) 600 else 500, color, 1.38f))
                }
                if (note.isNotEmpty()) {
                    val spot = if (tab == Tab.GPU || todo.all { it.kind == AlertKind.QUEUE }) c.warn else c.bad
                    Box(Modifier.offset(10.dp, (3 - 21 * LocalDensity.current.fontScale).dp).drawBehind { drawCircle(c.surfaceElevated, 5.dp.toPx()) }
                        .k("tab.${tab.name.lowercase()}.spot").size(6.dp).background(spot, CircleShape))
                }
            }
        }
    }
    val move = nav.turn?.takeIf { it.tabs }
    Box(Modifier.height(height).fillMaxWidth(), Alignment.BottomCenter) {
        Spacer(Modifier.offset(y = 2.dp).graphicsLayer {
            val step = 272.dp.toPx() / 3
            val a = ((move?.bottom?.tab() ?: current).ordinal - 1) * step
            val b = ((move?.top?.tab() ?: current).ordinal - 1) * step
            val q = move?.q?.now ?: 1f
            translationX = mix(a, b, q)
            scaleX = 1 + 4 * minOf(8.dp.toPx(), abs(b - a) / 2) * q * (1 - q) / size.width
        }.k("dock.line").size(32.dp, 3.dp).background(c.accent, RoundedCornerShape(2.dp)))
    }
}
