package llmon.app.ui.frame

import androidx.compose.animation.animateContentSize
import androidx.compose.animation.core.CubicBezierEasing
import androidx.compose.animation.core.LinearEasing
import androidx.compose.ui.graphics.layer.drawLayer
import androidx.compose.ui.layout.layout
import androidx.compose.ui.zIndex
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import androidx.lifecycle.compose.LocalLifecycleOwner
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.isActive
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlin.math.roundToInt
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.core.tween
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
import llmon.app.core.*
import llmon.app.ui.*
import llmon.app.ui.board.isOffline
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

enum class DockForm { Tabs, DetailOps, ConfigSave, LaunchSubmit }
enum class DockLevel { Full, Compact, Inline }

/** 在表单中 remember，同一份锁跨越键盘收放和提交组换位。 */
@Stable
class SubmitLock {
    var busy by mutableStateOf(false)
        private set
    fun tryAcquire(): Boolean {
        if (busy) return false
        busy = true
        return true
    }
    fun release() { busy = false }

    fun launch(scope: CoroutineScope, block: suspend CoroutineScope.() -> Unit) {
        if (!scope.isActive || !tryAcquire()) return
        // 取锁后立即进入 finally 的保护范围，取消也不会遗留忙碌状态。
        scope.launch(start = CoroutineStart.UNDISPATCHED) {
            try { block() } finally { release() }
        }
    }
}

internal class FormSlot(val form: DockForm, val body: State<@Composable (Boolean) -> Unit>) {
    var full by mutableIntStateOf(0)
    var compact by mutableIntStateOf(0)
}

internal fun dockLevel(visible: Int, full: Int, compact: Int, gap: Int, minimum: Int): DockLevel = when {
    visible - compact - gap < minimum -> DockLevel.Inline
    visible - full - gap < minimum -> DockLevel.Compact
    else -> DockLevel.Full
}

@Stable
class DockController {
    // 交接要先核对新实例。核对期间旧卡只供显示，不插入一段四格导航。
    internal var handoff by mutableStateOf<Pair<Ask, String>?>(null)
    internal var slot by mutableStateOf<FormSlot?>(null)
    internal var obstruction by mutableIntStateOf(0)
    var level by mutableStateOf(DockLevel.Full)
        private set
    private var restore: Job? = null
    private var lastSize: List<Int>? = null

    internal fun register(next: FormSlot?) {
        restore?.cancel()
        lastSize = null
        level = DockLevel.Full
        slot = next
    }

    internal fun predict(scope: CoroutineScope, visible: Int, full: Int, compact: Int, gap: Int, minimum: Int) {
        val size = listOf(visible, full, compact, gap, minimum)
        if (size == lastSize) return
        lastSize = size
        val next = dockLevel(visible, full, compact, gap, minimum)
        restore?.cancel()
        if (next >= level) level = next
        else restore = scope.launch { delay(80); level = next }
    }
}

val LocalDockController = staticCompositionLocalOf<DockController> { error("Frame") }

/** 换位时旧位置只画上一帧，原来的提交按钮和未抬手的点击一起卸载。 */
@Composable
private fun FormPosition(here: Boolean, enabled: Boolean = true, content: @Composable () -> Unit) {
    if (!enabled) { content(); return }
    val layer = rememberGraphicsLayer()
    val still = rememberCoroutineScope().speedScale == 0f
    val previous = remember { booleanArrayOf(here) }
    val q = remember(here) { Progress(if (still || previous[0] == here) 1f else 0f) }
    SideEffect { previous[0] = here }
    LaunchedEffect(q, still) { if (still) q.set(1f) else q.go(this, 1f, TURN, LinearEasing) }
    val leaving by remember(q) { derivedStateOf { q.now < .4f } }
    if (here) {
        Box((if (!still && leaving) Modifier.locked() else Modifier).graphicsLayer { alpha = if (still) 1f else into(q.now) }.drawWithContent {
            layer.record { this@drawWithContent.drawContent() }
            drawLayer(layer)
        }) { content() }
    } else if (leaving && !still) {
        Spacer(Modifier.layout { child, _ ->
            val size = layer.size
            val space = child.measure(androidx.compose.ui.unit.Constraints.fixed(size.width, size.height))
            layout(size.width, size.height) { space.place(0, 0) }
        }.graphicsLayer { alpha = out(q.now) }.drawBehind { drawLayer(layer) })
    }
}

/** 在表单末尾调用一次。提交组读取表单自己的草稿与 SubmitLock，不在槽内另存一份。 */
@Composable
fun DockFormSlot(form: DockForm, active: Boolean = true, content: @Composable (compact: Boolean) -> Unit) {
    val controller = LocalDockController.current
    val body = rememberUpdatedState(content)
    val slot = remember(form) { FormSlot(form, body) }
    DisposableEffect(controller, slot, active) {
        if (active) controller.register(slot)
        onDispose { if (controller.slot === slot) controller.register(null) }
    }
    if (active && controller.slot === slot) {
        FormPosition(controller.level == DockLevel.Inline) {
            Box(Modifier.fillMaxWidth().padding(top = 12.dp)) { content(true) }
        }
    }
}

private enum class Mode { TABS, CONFIG, LAUNCH, READ, CONFIRM, CHECKING, DOING, RUNNING, STARTING, BLOCKED, OFF, RETRY }
private val Page.savesDraft get() = this == Page.OpsSub(Sub.Forward) || this == Page.OpsSub(Sub.Autostart)
private data class Bar(val mode: Mode, val instance: Instance?, val ask: Ask?, val doing: Op?, val slot: FormSlot?, val contentKey: String)

private fun AppState.bar(page: Page, slot: FormSlot?, shown: Ask? = ask): Bar {
    val id = if (page == Page.Dash) shown?.instanceId else (page as? Page.Detail)?.instanceId
    val source = machine
    val item = source?.instances?.find { it.id == id }
    val confirm = shown?.takeIf { it.instanceId == item?.id && !source.isOffline() &&
        source.scope != Scope.READ && network != Network.NONE }
    val op = item?.let { doing[it.id] }
    val mode = when {
        slot?.form == DockForm.ConfigSave && (page.savesDraft || page is Page.Detail && item != null) -> Mode.CONFIG
        slot?.form == DockForm.LaunchSubmit && page == Page.OpsSub(Sub.Launch) -> Mode.LAUNCH
        confirm != null -> Mode.CONFIRM
        item == null || page == Page.Dash -> Mode.TABS
        source.scope == Scope.READ -> Mode.READ
        item.id in checking -> Mode.CHECKING
        op != null -> Mode.DOING
        item.needsReview -> Mode.RETRY
        item.state == RunState.RUNNING -> Mode.RUNNING
        item.state == RunState.STARTING -> Mode.STARTING
        item.blocked.isNotEmpty() -> Mode.BLOCKED
        item.state == RunState.FAILED || item.state == RunState.STOPPED -> Mode.OFF
        else -> Mode.RETRY
    }
    val key = when (mode) {
        Mode.CONFIRM -> "sure:${confirm?.instanceId}:${confirm?.op}"
        Mode.CONFIG -> "cfg:$page"
        else -> mode.name
    }
    return Bar(mode, item, confirm, op, slot.takeIf { mode == Mode.CONFIG || mode == Mode.LAUNCH }, key)
}

// 外壳按缓动后的进度变形，内容在原时间的前四成退完，后六成显出。
private val unflow = CubicBezierEasing(.16f, .32f, 1f, .24f)
internal val dockUnlock = FLOW.transform(.4f)

private class DockStart(val box: RoundRect, val bar: Bar, val alpha: Float) {
    val q = Progress()
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
internal fun Dock(state: AppState, nav: Nav, send: (Action) -> Unit, move: Turn?, binding: Boolean) {
    val density = LocalDensity.current
    val c = LocalColors.current
    val scope = rememberCoroutineScope()
    val still = scope.speedScale == 0f
    val controller = LocalDockController.current
    val slot = controller.slot
    val insets = LocalInsets.current
    val ime = WindowInsets.ime
    val imeTarget = WindowInsets.imeAnimationTarget
    val keyboard = ime.getBottom(density) > 0
    val at = nav.place.page()
    val handoff = controller.handoff?.takeIf { (from, target) ->
        at == Page.Dash && (state.ask === from || state.ask?.instanceId != target)
    }
    // 连点时交接目标先变，核对列表随后才更新。只在收到新状态时判定交接结束。
    LaunchedEffect(controller, at, state.ask, state.checking) {
        val target = controller.handoff?.second ?: return@LaunchedEffect
        if (at != Page.Dash || target !in state.checking && (state.ask == null || state.ask.instanceId == target)) {
            controller.handoff = null
        }
    }
    val targetBar = state.bar(at, slot, handoff?.first ?: state.ask)
    // 管理子页没有常驻胶囊。退场时保留刚才那份表单，直到整个外壳移出视口。
    val draft = at.savesDraft && targetBar.mode == Mode.CONFIG
    val lift = remember(at) { Progress() }
    var lastDraft by remember(at, controller) { mutableStateOf<Pair<Bar, DockLevel>?>(null) }
    val activeLevel = controller.level
    if (draft) SideEffect { lastDraft = if (activeLevel == DockLevel.Inline) null else targetBar to activeLevel }
    LaunchedEffect(at, draft, move, still) {
        if (still || move != null) {
            lift.set(if (draft) 1f else 0f)
            if (!draft) lastDraft = null
        } else lift.go(this, if (draft) 1f else 0f) { if (!draft) lastDraft = null }
    }
    val exiting = !draft && lastDraft != null && !still && move == null
    val current = if (exiting) lastDraft!!.first else targetBar
    val level = if (exiting) lastDraft!!.second else activeLevel
    fun Bar.present(page: Page) = mode != Mode.TABS || page.tab() != null
    val bottomBar = move?.bottom?.let { page -> state.bar(page, slot).takeIf { it.present(page) } }
    val topBar = move?.top?.let { page -> state.bar(page, slot).takeIf { it.present(page) } }
    val form = current.slot != null
    val inline = form && level == DockLevel.Inline
    val detailDirty = nav.place.detail != null && (nav.dirty || nav.editing)
    val overlay = !form && (keyboard || detailDirty || nav.sheetOpen)
    val overlaySink by animateFloatAsState(if (overlay) 1f else 0f, tween(TURN, easing = flow))
    val sunk by remember { derivedStateOf { overlaySink == 1f } }
    val absent = if (move == null) binding || !current.present(at) else bottomBar == null && topBar == null
    val hidden = absent || overlay && (still || sunk)
    val height = if (density.fontScale > 1.15f) 69.dp else 64.dp
    val previous = remember { arrayOf(current) }
    val instant = still || at.savesDraft || current.instance?.state == RunState.FAILED && current.mode == Mode.OFF ||
        current.mode == Mode.READ || !previous[0].present(at)
    SideEffect { previous[0] = current }
    var start by remember { mutableStateOf<DockStart?>(null) }
    val local = start.takeIf { move == null && !instant }
    val end = if (instant || previous[0].contentKey == current.contentKey) current else previous[0]
    val lower = bottomBar ?: topBar ?: local?.bar?.takeIf { it.contentKey != end.contentKey } ?: end
    val upper = (if (move != null) topBar else end)?.takeIf { it.contentKey != lower.contentKey }
    val bars = listOfNotNull(lower, upper)
    val progress = move?.q?.takeIf { upper != null } ?: local?.q
    fun away() = when {
        move == null -> if (!still && at.savesDraft) 1f - lift.now else 0f
        bottomBar == null -> 1f - move.q.now
        topBar == null -> move.q.now
        else -> 0f
    }
    val rising by remember(lift) { derivedStateOf { lift.now < 1f } }
    val transparent by remember(progress) { derivedStateOf { progress != null && progress.now < dockUnlock } }
    val locked = handoff != null || overlay || nav.popups.covered || nav.sheetOpen || nav.dragging || (move != null && !move.tabs) ||
        nav.discard || nav.place.machinesMenu || exiting || (draft && !still && rising) || end.contentKey != current.contentKey
    val sizes = remember(controller) { mutableStateMapOf<String, Size>() }
    fun radius(bar: Bar) = when {
        bar.slot != null || bar.mode == Mode.CONFIRM -> 18.dp
        else -> height / 2
    }
    val shape = RoundedCornerShape(radius(lower))
    fun bounds(size: Size) = with(density) {
        val box = local?.box
        val a = if (box == null) sizes[lower.contentKey] ?: Size.Zero else Size(box.width, box.height)
        val b = sizes[bars.last().contentKey] ?: a
        dockBox(size, a, b, box?.topLeftCornerRadius?.x ?: radius(lower).toPx(), radius(bars.last()).toPx(), progress?.now ?: 1f)
    }
    fun Density.shift(): Float {
        val travel = when {
            move == null && at.savesDraft -> bounds(Size.Zero).height + insets.bottom.toPx() + 12.dp.toPx()
            move?.bottom == Page.Bind -> 100.dp.toPx()
            else -> 130.dp.toPx()
        }
        return maxOf(away() * travel, if (still) 0f else overlaySink * 100.dp.toPx())
    }
    fun opacity(bar: Bar): Float {
        val q = progress?.now ?: return 1f
        val back = move?.closing == true
        val t = unflow.transform(if (back) 1 - q else q)
        if (upper == null) return if (local != null && local.alpha > 0f) mix(local.alpha, 1f, t) else into(t)
        val outgoing = if (back) upper else lower
        return if (bar === outgoing) (local?.alpha ?: 1f) * out(t) else into(t)
    }
    LaunchedEffect(current.contentKey, move, instant) {
        if (move == null && end.contentKey != current.contentKey) {
            // 两段淡出淡入不重叠，打断时至多只有一份内容可见。
            val visible = bars.maxBy { opacity(it) }
            val next = DockStart(bounds(Size.Zero), visible, opacity(visible))
            start = next
            next.q.go(this, 1f) { start = null }
        } else start = null
    }
    val border = remember { Path() }
    val covered = nav.popups.covered || nav.place.machinesMenu || nav.discard
    var available by remember { mutableIntStateOf(0) }
    Box(Modifier.fillMaxSize().zIndex(if (covered) -1f else 0f).layout { child, limits ->
        val keyboardPx = ime.getBottom(this)
        val bottom = insets.bottom.roundToPx()
        val top = insets.top.roundToPx()
        val gap = 12.dp.roundToPx()
        if (slot != null) {
            val target = imeTarget.getBottom(this)
            val launch = slot.form == DockForm.LaunchSubmit
            val full = maxOf(slot.full, (if (launch) 72 else 114).dp.roundToPx())
            val compact = maxOf(slot.compact, (if (launch) 48 else 60).dp.roundToPx())
            controller.predict(scope, limits.maxHeight - top - maxOf(bottom, target), full, compact,
                if (target > 0) 0 else gap, (if (fontScale > 1.15f) 124 else 112).dp.roundToPx())
        }
        val pad = if (form && keyboardPx > 0) keyboardPx else bottom + gap
        val h = (limits.maxHeight - pad).coerceAtLeast(0)
        val body = child.measure(limits.copy(minHeight = h, maxHeight = h))
        val edge = if (hidden || inline) bottom else (pad + bounds(Size.Zero).height - shift()).roundToInt()
        val block = maxOf(keyboardPx, bottom, edge)
        controller.obstruction = block
        available = limits.maxHeight - top - block
        layout(limits.maxWidth, limits.maxHeight) { body.place(0, 0) }
    }, Alignment.BottomCenter) {
        if (!hidden) FormPosition(!inline, enabled = form) {
            val shell = if (progress == null) Modifier.shadow(10.dp, shape).background(c.surfaceElevated, shape)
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
            // 原内容已经淡完时，新内容可能比眼前的外壳小，仍要留足裁切空间。
            val space = local?.box?.let {
                with(density) { Modifier.sizeIn(minWidth = it.width.toDp(), minHeight = it.height.toDp()) }
            } ?: Modifier
            Box(Modifier.padding(horizontal = 20.dp).then(space).graphicsLayer {
                translationY = shift()
            }.k("dock")
                .then(shell).then(if (locked) Modifier.locked() else Modifier), Alignment.BottomCenter) {
                bars.forEach { bar -> key(bar.contentKey) {
                    val inert = bar.contentKey != current.contentKey || transparent
                    val body = Modifier.onSizeChanged { sizes[bar.contentKey] = it.toSize() }
                        .graphicsLayer { alpha = opacity(bar) }.then(if (inert) Modifier.locked() else Modifier)
                    if (bar.slot != null) {
                        val compact = level != DockLevel.Full
                        val launch = bar.mode == Mode.LAUNCH
                        val min = if (compact) (if (launch) 48 else 60) else (if (launch) 72 else 114)
                        Box(body.fillMaxWidth().animateContentSize(tween(TURN, easing = FLOW))
                            .onSizeChanged { if (compact) bar.slot.compact = it.height else bar.slot.full = it.height }
                            .heightIn(min = min.dp).padding(horizontal = 12.dp)
                            .then(when {
                                launch -> Modifier
                                compact -> Modifier.padding(1.dp).padding(vertical = 5.dp)
                                else -> Modifier.padding(1.dp).padding(top = 10.dp, bottom = 12.dp)
                            }), Alignment.Center) {
                            key(compact, exiting) { bar.slot.body.value(compact) }
                        }
                    } else if (bar.mode == Mode.CONFIRM) Confirm(bar, send, body, !locked && !inert)
                    else Box(body.width(312.dp).heightIn(min = height).padding(8.dp), Alignment.Center) {
                        if (bar.mode == Mode.TABS) Tabs(state, nav, height - 16.dp)
                        else Actions(bar, send, Modifier.heightIn(min = height - 16.dp))
                    }
                } }
            }
        }
        var snackHeight by remember { mutableIntStateOf(0) }
        val lifecycle = LocalLifecycleOwner.current.lifecycle
        var foreground by remember(lifecycle) { mutableStateOf(lifecycle.currentState.isAtLeast(Lifecycle.State.RESUMED)) }
        DisposableEffect(lifecycle) {
            val observer = LifecycleEventObserver { _, _ -> foreground = lifecycle.currentState.isAtLeast(Lifecycle.State.RESUMED) }
            lifecycle.addObserver(observer)
            onDispose { lifecycle.removeObserver(observer) }
        }
        val paused = !foreground || covered || nav.sheetOpen || keyboard || binding || move != null ||
            available < snackHeight + with(density) { 8.dp.roundToPx() }
        val snack = state.snack
        val rise = remember { Progress() }
        var last by remember { mutableStateOf<Snack?>(null) }
        if (snack != null) SideEffect { last = snack }
        LaunchedEffect(snack != null, still) {
            rise.go(this, if (snack != null) 1f else 0f) { if (snack == null) last = null }
        }
        val ready by remember { derivedStateOf { rise.now >= 1f } }
        val pause = paused || (!still && !ready)
        LaunchedEffect(snack?.id, pause, snack?.paused, snackHeight) {
            if (snack != null && snackHeight > 0 && pause != snack.paused) send(Action.PauseSnack(pause, snack.id))
        }
        (snack ?: last.takeUnless { still })?.let {
            SnackBar(it, send, Modifier.onSizeChanged { size -> snackHeight = size.height }.graphicsLayer {
                val down = maxOf(away(), if (still) 0f else overlaySink)
                val lift = if (hidden || inline) 0f else (bounds(size).height + 8.dp.toPx()) * (1 - down)
                val p = if (still) 1f else rise.now
                translationY = (1 - p) * 14.dp.toPx() - lift
                alpha = if (paused) 0f else ((p - .25f) / .75f).coerceIn(0f, 1f)
            }.then(if (paused) Modifier.clearAndSetSemantics { } else Modifier), open = snack != null && !pause, managed = true)
        }
    }
}

@Composable
private fun Confirm(bar: Bar, send: (Action) -> Unit, modifier: Modifier, interactive: Boolean) {
    val ask = bar.ask!!
    val item = bar.instance!!
    val c = LocalColors.current
    val yes = "确认${ask.op.label}"
    val (bg, ink, icon) = when (ask.op) {
        Op.RESTART -> Triple(c.badgeWarnBg, c.warnFg, Glyph.RESTART)
        Op.START -> Triple(c.badgeAccentBg, c.accent, Glyph.PLAY)
        else -> Triple(c.badgeBadBg, c.badFg, Glyph.STOP)
    }
    val kind = when (ask.op) {
        Op.START -> BtnKind.MAIN
        Op.RESTART -> BtnKind.CONFIRM_WARN
        else -> BtnKind.CONFIRM_DANGER
    }
    val shape = RoundedCornerShape(8.dp)
    val unlocked by rememberUpdatedState(interactive)
    val submitted = remember(ask) { SubmitLock() }
    Column(modifier.fillMaxWidth().padding(1.dp).semantics {
        liveRegion = LiveRegionMode.Assertive; contentDescription = "$yes ${item.name}"
    }.padding(start = 12.dp, end = 12.dp, top = 14.dp, bottom = 12.dp)) {
        Row(Modifier.fillMaxWidth().weight(1f, fill = false).verticalScroll(rememberScrollState()).padding(horizontal = 2.dp),
            Arrangement.spacedBy(10.dp), Alignment.Top) {
            Box(Modifier.padding(top = 1.dp).size(32.dp).background(bg, shape)
                .border(1.dp, srgbLerp(bg, ink, .18f), shape), Alignment.Center) { Icon(icon, 16.dp, ink) }
            Column(Modifier.weight(1f), Arrangement.spacedBy(2.dp)) {
                BasicText("${ask.op.label} ${item.name}".wrappable(), Modifier.k("dock.title"), style = type(15, 600, c.ink, 22f / 15f))
                BasicText(ask.impact().wrappable(), Modifier.k("dock.text"), style = type(13, 450, c.soft, 1.48f))
            }
        }
        Row(Modifier.fillMaxWidth().padding(top = 12.dp), Arrangement.spacedBy(8.dp)) {
            Btn("取消", BtnKind.QUIET, { if (unlocked && !submitted.busy) send(Action.CancelAsk) }, small = true,
                immediate = true, modifier = Modifier.weight(1f).k("dock.act.0"))
            Btn(yes, kind, { if (unlocked && submitted.tryAcquire()) send(Action.Confirm(ask)) }, enabled = !submitted.busy,
                small = true, immediate = true, modifier = Modifier.weight(1.35f).k("dock.act.1"))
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
                !blocked, capsule = true, immediate = true, modifier = (if (bar.mode == Mode.BLOCKED) Modifier.width(134.dp) else Modifier.weight(1f)).fillMaxHeight()
                    .k("dock.act.$index").semantics { contentDescription = "${op.label} ${item.name}" })
        }
        when (bar.mode) {
            Mode.RUNNING -> { button(Op.RESTART); button(Op.STOP, 1) }
            Mode.STARTING -> button(Op.ABORT)
            Mode.OFF -> button(Op.START)
            Mode.BLOCKED -> {
                button(Op.START)
                BasicText("请先处理配置", Modifier.weight(1f).padding(14.dp, 4.dp, 4.dp, 4.dp).k("dock.text"), style = type(13, 450, c.soft, 1.4f))
            }
            Mode.RETRY -> {
                BasicText(item.reason.ifEmpty { item.state.label }.wrappable(), Modifier.weight(1f).padding(14.dp, 4.dp, 4.dp, 4.dp).k("dock.text"), style = type(13, leading = 1.4f))
                Btn("重新读取", onClick = { send(Action.Reread(item.id)) }, capsule = true, immediate = true, modifier = Modifier.fillMaxHeight().k("dock.act.0"))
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
    val tasks = state.machine?.tasks.orEmpty()
    val taskFailed = tasks.any { it.isFailed }
    val taskActive = tasks.any { it.isActive }
    val fresh = alerts.isEmpty() && !state.update.seen && state.update.step in listOf(UpdateStep.AVAILABLE, UpdateStep.NOT_ALLOWED, UpdateStep.READY)
    val current = nav.place.tab
    Row(Modifier.fillMaxWidth().height(height)) {
        for (tab in Tab.entries) {
            val name = when (tab) { Tab.DASH -> "看板"; Tab.OPS -> "管理"; Tab.GPU -> "显卡"; Tab.SET -> "设置" }
            val note = when (tab) {
                Tab.DASH -> if (todo.isNotEmpty()) "，${Words.tokens(todo.size.toDouble())} 件事要处理" else ""
                Tab.OPS -> when {
                    taskFailed -> "，有任务失败"
                    taskActive -> "，有任务进行中"
                    else -> ""
                }
                Tab.GPU -> if (alerts.size > todo.size) "，显卡过热" else ""
                Tab.SET -> if (fresh) "，手机软件有新版本" else ""
            }
            val active = current == tab
            val color = if (active) c.ink else c.soft
            val press = rememberPressProgress(survivesClick = false, immediate = true)
            Box(Modifier.weight(1f).fillMaxHeight().k("tab.${tab.name.lowercase()}")
                .semantics { selected = active; contentDescription = name + note }
                .pressFeedback(press, Role.Tab) { nav.show(tab) }
                .background(c.wash.copy(alpha = c.wash.alpha * press.value), CircleShape), Alignment.Center) {
                Column(Modifier.padding(bottom = 5.dp), Arrangement.spacedBy(2.dp), Alignment.CenterHorizontally) {
                    Box(Modifier.size(20.dp), contentAlignment = Alignment.Center) {
                        when (tab) {
                            Tab.DASH -> Brand()
                            Tab.OPS -> Icon(Glyph.OPS, 20.dp, color)
                            Tab.GPU -> Icon(Glyph.GPU, 20.dp, color)
                            Tab.SET -> Icon(Glyph.SETTINGS, 20.dp, color)
                        }
                        if (note.isNotEmpty()) {
                            val spot = when (tab) {
                                Tab.OPS -> if (taskFailed) c.bad else c.accent
                                Tab.GPU -> c.warn
                                Tab.DASH -> if (todo.all { it.kind == AlertKind.QUEUE }) c.warn else c.bad
                                Tab.SET -> c.bad
                            }
                            Box(Modifier.align(Alignment.TopEnd).offset(x = 4.dp, y = (-2).dp)
                                .drawBehind { drawCircle(c.surfaceElevated, 5.dp.toPx()) }
                                .k("tab.${tab.name.lowercase()}.spot").size(6.dp).background(spot, CircleShape))
                        }
                    }
                    BasicText(name, style = type(12.5f, if (active) 600 else 500, color, 1.35f))
                }
            }
        }
    }
    val move = nav.turn?.takeIf { it.tabs }
    Box(Modifier.height(height).fillMaxWidth(), Alignment.BottomCenter) {
        Spacer(Modifier.offset(y = 2.dp).graphicsLayer {
            translationX = (move?.lineX ?: current.dockX).dp.toPx()
            scaleX = 1 + (move?.extra ?: 0f).dp.toPx() / size.width
        }.k("dock.line").size(32.dp, 3.dp).background(c.accent, RoundedCornerShape(2.dp)))
    }
}
