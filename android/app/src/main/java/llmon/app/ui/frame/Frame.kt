package llmon.app.ui.frame

import androidx.activity.compose.PredictiveBackHandler
import androidx.compose.animation.core.tween
import androidx.compose.foundation.*
import androidx.compose.foundation.interaction.DragInteraction
import androidx.compose.foundation.gestures.awaitEachGesture
import androidx.compose.foundation.gestures.awaitFirstDown
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.text.BasicText
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.composed
import androidx.compose.ui.draw.*
import androidx.compose.ui.geometry.*
import androidx.compose.ui.graphics.*
import androidx.compose.ui.graphics.drawscope.clipPath
import androidx.compose.ui.graphics.drawscope.drawIntoCanvas
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.input.nestedscroll.*
import androidx.compose.ui.input.pointer.*
import androidx.compose.ui.layout.Layout
import androidx.compose.ui.layout.layout
import androidx.compose.ui.layout.onGloballyPositioned
import androidx.compose.ui.layout.positionInRoot
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.semantics.*
import androidx.compose.ui.unit.Velocity
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.toSize
import kotlin.math.abs
import kotlinx.coroutines.*
import llmon.app.core.Network
import llmon.app.core.Scope
import llmon.app.core.Trouble
import llmon.app.ui.*
import llmon.app.ui.board.isOffline
import llmon.app.ui.parts.*
import llmon.app.ui.theme.*

sealed interface Page {
    data object Dash : Page
    data object Ops : Page
    data class OpsSub(val sub: Sub) : Page
    data object Gpus : Page
    data object Settings : Page
    data class Detail(val instanceId: String, val initialTab: String = "over") : Page
    data class MachinePage(val machineId: String) : Page
    data object NoticePage : Page
    data object Bind : Page
}

internal fun Page.tab() = when (this) {
    Page.Dash -> Tab.DASH
    Page.Ops -> Tab.OPS
    Page.Gpus -> Tab.GPU
    Page.Settings -> Tab.SET
    else -> null
}

internal fun Place.page() = when {
    sub is Sub.MachinePage -> Page.MachinePage(sub.machineId)
    sub is Sub.NoticePage -> Page.NoticePage
    sub != null -> Page.OpsSub(sub)
    detail != null -> Page.Detail(detail, detailTab)
    tab == Tab.OPS -> Page.Ops
    tab == Tab.GPU -> Page.Gpus
    tab == Tab.SET -> Page.Settings
    else -> Page.Dash
}

internal val Tab.dockX get() = (ordinal - 1.5f) * 74f

internal class Turn(val bottom: Page, val top: Page, val closing: Boolean, val from: Rect?, var under: Turn? = null) {
    val q = Progress(if (closing) 1f else 0f)
    val tabs = bottom.tab() != null && top.tab() != null
    val forward = !tabs || top.tab()!! > bottom.tab()!!
    private val startX: Float = under?.lineX ?: bottom.tab()?.dockX ?: 0f
    private val endX = top.tab()?.dockX ?: 0f
    private val startExtra: Float = under?.extra ?: 0f
    val lineX: Float get() = mix(startX, endX, q.now)
    val extra: Float get() = (startExtra + 4 * minOf(8f, abs(endX - startX) / 2) * q.now) * (1 - q.now)
    fun value(page: Page) = if (page == top) 1f else 0f
    fun covers(a: Page, b: Page) = (a == bottom && b == top) || (a == top && b == bottom)
}

@Stable
class Nav(start: Place = Place()) {
    var place by mutableStateOf(start)
        private set
    var dirty by mutableStateOf(false)
    var sheetOpen by mutableStateOf(false)
    var openMetricPicker by mutableStateOf(false)
    internal var revealPicker by mutableStateOf(false)
    internal val popups = PopupStack()
    var pageGeneration by mutableLongStateOf(0L)
        private set
    var portLocateIntent by mutableStateOf<PortLocateIntent?>(null)
        private set
    private var locateSequence = 0L
    private data class ReturnTo(val place: Place, val origin: Rect?, val scroll: Int)
    private val history = mutableListOf<ReturnTo>()
    val returnPlace get() = parent
    private val panels = mutableStateMapOf<Page, List<BackPanel>>()
    private val closers = mutableMapOf<Pair<Page, BackPanel>, () -> Unit>()
    val panelStack get() = panels[current].orEmpty()
    private var discardAction: (() -> Unit)? = null
    private var stayAction: (() -> Unit)? = null
    private var discardGen: Long = -1L
    private var discardWasEditor: Boolean = false
    private var closeEditor by mutableStateOf<(() -> Unit)?>(null)
    internal var discard by mutableStateOf(false)
    internal var turn by mutableStateOf<Turn?>(null)
        private set
    internal var touch: Rect? = null
    internal val scrolls = mutableStateMapOf<Page, ScrollState>()
    private var origin: Rect? = null
    private var bindOrigin: Rect? = null
    private var scope: CoroutineScope? = null
    private var state by mutableStateOf<AppState?>(null)
    private var dock: DockController? = null
    internal val enteringBind get() = state != null && state?.binding == null
    private var bindingSince: String? = null
    internal var lastBinding: Binding? = null
        private set
    /** 绑定刚结束、机器没换：先留着绑定画面，再从它收回去。换了机器的由 PictureFrame 揭开看板。 */
    internal fun leavingBind(next: AppState) = turn == null && state?.binding != null && next.binding == null &&
        next.machine != null && next.machine?.id == bindingSince
    private var send: (Action) -> Unit = {}
    private val current get() = if (state?.binding != null) Page.Bind else place.page()

    // 预测返回只挂载预览，真正切页后才给目标页本次激活的代次。
    internal fun activation(page: Page): Long? = pageGeneration.takeIf { current == page }

    private val parent get() = history.lastOrNull()?.place ?: when {
        place.sub != null -> place.copy(sub = null)
        place.detail != null -> place.copy(detail = null, detailTab = "over")
        else -> Place()
    }
    private val target get() = if (current == Page.Bind) place.page() else parent.page()
    private val question get() = state?.let { shown ->
        shown.ask ?: dock?.handoff?.takeIf { current == Page.Dash && it.second in shown.checking }
    }
    private val guarded get() = discard || question != null || place.machinesMenu || dirty || closeEditor != null ||
        sheetOpen || popups.covered || panelStack.isNotEmpty()

    fun setPanel(panel: BackPanel, open: Boolean, page: Page = current, onClose: () -> Unit = {}) {
        val stack = panels[page].orEmpty() - panel
        if (open) {
            panels[page] = stack + panel
            closers[page to panel] = onClose
        } else {
            panels[page] = stack
            closers.remove(page to panel)
        }
    }

    fun setEditor(onClose: (() -> Unit)?) {
        closeEditor = onClose
        if (onClose == null && discard && discardWasEditor) resolveDiscard(false)
    }
    val editing get() = closeEditor != null

    fun protect(onStay: () -> Unit = {}, proceed: () -> Unit) {
        if (!dirty) { proceed(); return }
        discardAction = proceed
        stayAction = onStay
        discardGen = pageGeneration
        discardWasEditor = closeEditor != null
        discard = true
    }

    internal fun resolveDiscard(drop: Boolean) {
        val valid = discardGen == pageGeneration
        val action = if (drop) discardAction else stayAction
        discardAction = null
        stayAction = null
        discardWasEditor = false
        discard = false
        if (drop) {
            if (!valid) return
            dirty = false
            val close = closeEditor
            closeEditor = null
            close?.invoke()
        }
        action?.invoke()
    }

    internal suspend fun canLeave(): Boolean {
        if (!dirty) return true
        val decision = CompletableDeferred<Boolean>()
        protect(onStay = { decision.complete(false) }) { decision.complete(true) }
        return try { decision.await() } finally { if (!decision.isCompleted) resolveDiscard(false) }
    }

    fun locatePort(machineId: String, instanceId: String): PortLocateIntent? {
        if (place.detail != instanceId || state?.machine?.let { it.id != machineId || it.scope != Scope.FULL } == true) return null
        return PortLocateIntent(machineId, instanceId, pageGeneration, ++locateSequence).also { portLocateIntent = it }
    }

    fun cancelPortLocate(intent: PortLocateIntent? = null) {
        if (intent == null || portLocateIntent == intent) portLocateIntent = null
    }
    fun consumePortLocate(intent: PortLocateIntent): Boolean {
        if (portLocateIntent != intent || pageGeneration != intent.pageGeneration) return false
        cancelPortLocate()
        return true
    }

    private fun leavingPage() {
        if (current.tab() == null) {
            val old = current
            panels.remove(old)
            closers.keys.removeAll { it.first == old }
        }
        pageGeneration++
        if (current == Page.Dash) revealPicker = false
        cancelPortLocate()
        closeEditor = null
    }

    internal fun backTarget(): Any? {
        if (popups.covered || sheetOpen) return null
        val action = when {
            discard -> discardAction
            place.machinesMenu -> "machines"
            question != null -> question
            dirty || closeEditor != null -> closeEditor ?: "draft"
            panelStack.isNotEmpty() -> closers[current to panelStack.last()]
            current == Page.Bind && state?.machines.isNullOrEmpty() -> null
            current != Page.Dash -> target
            else -> null
        } ?: return null
        return listOf(pageGeneration, current, state?.machine?.id, state?.binding?.step, panelStack.lastOrNull(), dirty, action)
    }
    private var dragStart = 0f
    internal var dragging by mutableStateOf(false)
        private set

    internal fun attach(owner: CoroutineScope, next: AppState, dock: DockController? = null, dispatch: (Action) -> Unit) {
        scope = owner
        this.dock = dock
        send = dispatch
        val last = state
        val leaving = leavingBind(next)
        state = next
        val machine = next.machine
        val ask = next.ask
        if (ask != null && (machine == null || machine.isOffline() || machine.scope == Scope.READ ||
                next.network == Network.NONE || machine.instances.none { it.id == ask.instanceId } ||
                last != null && last.machine?.id != machine.id ||
                current != Page.Dash && (current as? Page.Detail)?.instanceId != ask.instanceId)) send(Action.CancelAsk)
        if (next.binding != null) {
            if (last?.binding == null) bindingSince = next.machine?.id
            lastBinding = next.binding
        }
        portLocateIntent?.let { intent ->
            if (machine == null || machine.scope != Scope.FULL || machine.instances.none { it.id == intent.instanceId } ||
                machine.staleSince != null || machine.trouble != Trouble.NONE || next.network == Network.NONE || next.binding != null) cancelPortLocate()
        }
        if (last == null) return
        if (last.machine?.id != next.machine?.id) {
            scrolls.clear()
            history.clear()
            panels.clear()
            closers.clear()
            leavingPage()
            if (discard) resolveDiscard(false)
            dirty = false
            sheetOpen = false
            discard = false
            stop()
        }
        if (last.binding == null && next.binding != null && next.machines.isNotEmpty()) {
            bindOrigin = touch
            prepare(place.page(), Page.Bind, false)
            settle(Page.Bind)
        } else if (leaving) {
            prepare(Page.Bind, place.page(), true)
            settle(place.page())
        } else if (last.binding != null && next.binding == null) {
            stop()
            if (last.machine?.id != next.machine?.id) place = Place()
        }
    }

    internal fun detach() { if (discard) resolveDiscard(false); stop(); scope = null; send = {}; state = null; dock = null }
    private fun stop() { turn?.q?.set(0f); turn = null; dragging = false }
    private fun prepare(a: Page, b: Page, closing: Boolean) {
        if (turn?.covers(a, b) == true) return
        val under = turn?.takeIf { it.tabs && a.tab() != null && b.tab() != null }
        if (under == null) stop() else {
            // 保留上一条揭开边线的位置，第四次点按时不再往下叠。
            under.q.set(under.q.now)
            under.under = null
        }
        val top = if (closing) a else b
        turn = Turn(if (closing) b else a, top, closing, if (top == Page.Bind) bindOrigin else origin, under)
    }

    private fun settle(to: Page, done: () -> Unit = { turn = null }) {
        dragging = false
        val move = turn
        val owner = scope
        if (move == null || owner == null) { done(); return }
        move.q.go(owner, move.value(to), PAGE) {
            if (to == move.bottom && move.under != null) {
                turn = move.under
                settle(to, done)
            } else done()
        }
    }

    private fun go(next: Place, from: Rect? = null, replace: Boolean = false) {
        val a = place.page(); val b = next.page()
        if (a == b || dragging) return
        if (question != null) cancelQuestion()
        if (b.tab() != null) history.clear()
        else if (!replace) history.add(ReturnTo(place.copy(machinesMenu = false), origin, scrolls[a]?.value ?: 0))
        leavingPage()
        place = next
        origin = from
        prepare(a, b, false)
        settle(b)
    }

    fun show(tab: Tab) {
        if (place == Place(tab) && turn == null) {
            val scroll = scrolls[place.page()] ?: return
            scope?.launch {
                if (speedScale == 0f) scroll.scrollTo(0) else scroll.animateScrollTo(0, tween(TURN, easing = flow))
            }
        } else protect {
            if (tab == Tab.DASH && openMetricPicker) revealPicker = true
            go(Place(tab))
        }
    }

    fun openDetail(instanceId: String, from: Rect? = null, initialTab: String = "over",
                   replace: Boolean = place.sub == Sub.Launch) {
        val next = Place(place.tab, instanceId, initialTab)
        if (replace) { dirty = false; go(next, from, true) } else protect { go(next, from) }
    }

    fun openSub(sub: Sub, from: Rect? = null) = protect { go(Place(place.tab, sub = sub), from) }
    fun openStrata(from: Rect? = null) = openSub(Sub.Models("strata"), from)
    fun chooseMetrics() = protect { openMetricPicker = true; revealPicker = true; go(Place(Tab.DASH)) }
    fun machinesMenu(open: Boolean) { place = place.copy(machinesMenu = open) }

    internal fun drag(p: Float) {
        if (guarded || scope?.speedScale == 0f || current == target) return
        if (!dragging) {
            prepare(current, target, current.tab() == null)
            dragStart = turn!!.q.now
            dragging = true
        }
        val move = turn!!
        move.q.set(mix(dragStart, move.value(target), p))
    }
    internal fun cancelDrag() { if (dragging) settle(current) }

    private fun cancelQuestion() {
        dock?.handoff = null
        send(Action.CancelAsk)
    }

    fun back() {
        if (guarded) cancelDrag()
        when {
            discard -> resolveDiscard(false)
            place.machinesMenu -> machinesMenu(false)
            question != null -> cancelQuestion()
            closeEditor != null -> protect { val close = closeEditor; closeEditor = null; close?.invoke() }
            dirty -> protect { leave() }
            panelStack.isNotEmpty() -> {
                val panel = panelStack.last()
                val close = closers[current to panel]
                setPanel(panel, false)
                close?.invoke()
            }
            else -> leave()
        }
    }

    internal fun leaveDeletedDetail() {
        if (discard) resolveDiscard(false)
        dirty = false
        leave()
    }

    private fun leave() {
        when {
            current == Page.Bind -> {
                if (state?.machines.isNullOrEmpty()) return
                prepare(Page.Bind, target, true)
                // 等绑定状态真的清掉再结束换页，不然会闪一帧绑定画面。
                settle(target) { send(Action.LeaveBinding) }
            }
            current != Page.Dash -> {
                prepare(current, target, current.tab() == null)
                val next = parent
                val saved = history.removeLastOrNull()
                leavingPage()
                origin = saved?.origin
                if (saved != null) scrolls.getOrPut(next.page()) { ScrollState(saved.scroll) }
                place = next
                settle(current)
            }
        }
    }
}

val LocalNav = staticCompositionLocalOf<Nav> { error("Frame") }
private val LocalBlocks = staticCompositionLocalOf<MutableMap<Any, Rect>> { error("Frame") }

fun Modifier.anchor(): Modifier = composed {
    val blocks = LocalBlocks.current
    val id = remember { Any() }
    DisposableEffect(blocks) { onDispose { blocks.remove(id) } }
    onGloballyPositioned { blocks[id] = Rect(it.positionInRoot(), it.size.toSize()) }
}

private fun Rect.dp(d: Float) = Rect(left / d, top / d, right / d, bottom / d)
private fun Turn.profile(blocks: Collection<Rect>, h: Float, d: Float): List<Rect> {
    val rows = blocks.map { it.dp(d) }.sortedBy { it.top }
    if (top == Page.Settings) return listOf(Rect.Zero) + rows.filter { it.top > 0 && it.top < h }
    val seen = rows.filter { it.bottom > 40 && it.top < h - 40 }.map { it.copy(top = maxOf(0f, it.top), bottom = minOf(h, it.bottom)) }
    if (top == Page.Gpus || top == Page.Ops) return seen
    val middle = Rect(Offset(0f, h / 2), Size.Zero)
    if (top == Page.Dash) return listOf(when {
        rows.firstOrNull()?.bottom?.let { it > 40 } == true -> seen.firstOrNull() ?: middle
        seen.isNotEmpty() -> seen.first().copy(bottom = seen.last().bottom)
        else -> middle
    })
    val source = from?.dp(d) ?: middle
    return listOf(if (top is Page.Detail) source.copy(top = maxOf(source.top, 40f), bottom = minOf(h, source.bottom)) else source)
}

@Composable
private fun Layer(at: Page, move: Turn?, state: AppState, shown: Boolean, page: @Composable (Page) -> Unit) {
    val blocks = remember { mutableMapOf<Any, Rect>() }
    // 藏着的时候一直用最后一次的内容，数据变了也不重新算。
    val drawn = remember { arrayOf(page) }
    if (shown) drawn[0] = page
    val focus = LocalFocusManager.current
    LaunchedEffect(shown) { if (!shown) focus.clearFocus() }
    val c = LocalColors.current
    val edge = (at as? Page.Detail)?.let { detail ->
        state.machine?.instances?.find { it.id == detail.instanceId }?.let { c.lanes[it.color - 1] } ?: c.accent
    }
    val clip = if (move?.top != at) Modifier else Modifier.drawWithCache {
        val kind = when (at) {
            Page.Dash -> WipeKind.DASH
            Page.Ops -> WipeKind.OPS
            Page.Gpus -> WipeKind.GPU
            Page.Settings -> WipeKind.SETTINGS
            is Page.Detail -> WipeKind.DETAIL
            is Page.OpsSub, is Page.MachinePage -> WipeKind.MACHINE
            Page.NoticePage -> WipeKind.NOTICES
            Page.Bind -> WipeKind.BIND
        }
        val dp = size / density
        val anchors = move.profile(blocks.values, dp.height, density)
        val matrix = Matrix().apply { scale(density, density) }
        val eraser = WipeEraser()
        val layer = Paint()
        onDrawWithContent {
            val q = move.q.now
            // 第一帧还没露出来，不用画。搭页面和画页面分在两帧里，更容易赶上。
            if (q == 0f) return@onDrawWithContent
            if (kind == WipeKind.DETAIL || kind == WipeKind.BIND) {
                val path = outline(kind, q, dp, anchors, move.forward).apply { transform(matrix) }
                clipPath(path) { this@onDrawWithContent.drawContent() }
            } else drawIntoCanvas {
                it.saveLayer(size.toRect(), layer)
                drawContent()
                eraser.erase(it.nativeCanvas, kind, q, dp, density, anchors, move.forward)
                it.restore()
            }
            if (edge != null) detailEdges(anchors.first().center.y, q, dp.height) {
                val y = it * density
                drawLine(edge, Offset(0f, y), Offset(size.width, y), density, alpha = minOf(1f, minOf(q, 1 - q) / .12f))
            }
        }
    }
    CompositionLocalProvider(LocalBlocks provides blocks) {
        Layout({
            Box(Modifier.then(if (shown) Modifier else Modifier.clearAndSetSemantics { })
                .fillMaxSize().then(clip).graphicsLayer().background(c.page)) { drawn[0](at) }
        }) { children, limits ->
            val placed = children.single().measure(limits)
            layout(placed.width, placed.height) { if (shown) placed.place(0, 0) }
        }
    }
}

internal fun Modifier.locked() = clearAndSetSemantics { }.pointerInput(Unit) {
    awaitPointerEventScope { while (true) awaitPointerEvent(PointerEventPass.Initial).changes.forEach { it.consume() } }
}

@Composable
fun Frame(state: AppState, nav: Nav, send: (Action) -> Unit, page: @Composable (Page) -> Unit) {
    val dark = lookIsDark(state.prefs.look, LocalColors.current === Colors.dark)
    val dock = remember(nav, state.machine?.id) { DockController() }
    CompositionLocalProvider(LocalNav provides nav, LocalDockController provides dock,
        LocalPopups provides nav.popups, LocalColors provides if (dark) Colors.dark else Colors.light) {
        PictureFrame(state) { shown, home -> Pages(shown, nav, send, home, page) }
    }
}

@Composable
private fun Pages(state: AppState, nav: Nav, send: (Action) -> Unit, home: Turn?, page: @Composable (Page) -> Unit) {
    val scope = rememberCoroutineScope()
    DisposableEffect(nav) { onDispose { nav.detach() } }
    val dock = LocalDockController.current
    SideEffect { nav.attach(scope, state, dock, send) }
    // 绑定画面打开和收回的第一帧，换页还没开始，先画原来那一页。
    val opening = state.binding != null && state.machines.isNotEmpty() && nav.enteringBind && scope.speedScale > 0f
    val leaving = scope.speedScale > 0f && nav.leavingBind(state)
    val current = if (leaving || (state.binding != null && !opening)) Page.Bind else nav.place.page()
    val ime = WindowInsets.ime
    val density = LocalDensity.current
    fun target() = if (ime.getBottom(density) == 0 && !opening && !leaving) nav.backTarget() else null
    PredictiveBackHandler(enabled = target() != null) { events ->
        val start = target()
        var valid = start != null
        try {
            events.collect {
                if (target() != start) valid = false
                if (valid) nav.drag(it.progress) else nav.cancelDrag()
            }
            if (valid && start == target()) nav.back() else nav.cancelDrag()
        } catch (e: CancellationException) {
            nav.cancelDrag()
            throw e
        }
    }
    val move = home ?: nav.turn
    // 从零搭一页要两三帧。停下来以后把四个标签页都搭好留着，换页的第一帧才赶得上。
    val kept = remember(state.machine?.id) { mutableStateListOf<Page>() }
    val idle = move == null && state.binding == null && state.machine?.loading == false
    LaunchedEffect(kept, idle) {
        if (idle) for (tab in listOf(Page.Dash, Page.Ops, Page.Gpus, Page.Settings)) if (tab !in kept) {
            delay(300)
            kept.add(tab)
        }
    }
    Box(Modifier.fillMaxSize().pointerInput(nav) {
        awaitEachGesture { nav.touch = Rect(awaitFirstDown(false, PointerEventPass.Initial).position, Size.Zero) }
    }) {
        val lock = move != null || nav.discard
        Box(Modifier.fillMaxSize().then(if (lock) Modifier.locked() else Modifier)) {
            val under = move?.under
            val pages = when {
                home != null -> listOf(Page.Dash)
                move == null -> listOf(current)
                under != null -> listOf(under.bottom, under.top, move.top)
                else -> listOf(move.bottom, move.top)
            }
            for (at in kept.filter { it !in pages } + pages) key(state.machine?.id.takeIf { at != Page.Bind }, at) {
                Layer(at, if (at == under?.top) under else move, state, at in pages, page)
            }
        }
        Dock(state, nav, send, move, current == Page.Bind)
        Discard(nav)
    }
}

@Composable
private fun Discard(nav: Nav) {
    SureSheet(
        open = nav.discard,
        label = "放弃改动",
        title = "放弃没保存的改动？",
        confirmLabel = "放弃改动",
        cancelLabel = "继续编辑",
        onDismiss = { nav.resolveDiscard(false) },
        onConfirm = { nav.resolveDiscard(true) },
    )
}

@Composable
fun PageColumn(page: Page, onRefresh: (() -> Unit)? = null, content: @Composable ColumnScope.() -> Unit) {
    val insets = LocalInsets.current
    val nav = LocalNav.current
    val dock = LocalDockController.current
    val scroll = nav.scrolls.getOrPut(page) { ScrollState(0) }
    val scope = rememberCoroutineScope()
    if (page is Page.Detail) LaunchedEffect(scroll, page) {
        scroll.interactionSource.interactions.collect { event ->
            if (event is DragInteraction.Start && nav.place.detail == page.instanceId) nav.cancelPortLocate()
        }
    }
    val pull = remember { Progress() }
    val haptic = LocalHapticFeedback.current
    val refresh by rememberUpdatedState(onRefresh)
    var ready by remember { mutableStateOf(false) }
    val enabled = onRefresh != null && page != Page.Bind && !nav.place.machinesMenu && !nav.popups.covered && nav.turn == null
    val density = LocalDensity.current.density
    val gesture = if (!enabled) Modifier else Modifier.nestedScroll(remember(scroll, density, haptic) {
        object : NestedScrollConnection {
            private var buzzed = false
            private var pulling = false

            private fun drag(y: Float): Offset {
                val d = (pull.now * 90 + y / density / 2).coerceIn(0f, 90f)
                pulling = d > 0f
                pull.set(d / 90)
                if (d > 56 && !buzzed) { haptic.performHapticFeedback(HapticFeedbackType.TextHandleMove); buzzed = true }
                ready = d > 56 || (ready && d >= 50)
                return Offset(0f, y)
            }

            override fun onPreScroll(available: Offset, source: NestedScrollSource): Offset {
                if (source != NestedScrollSource.UserInput || available.y >= 0 || !pulling) return Offset.Zero
                return drag(maxOf(available.y, -pull.now * 180 * density))
            }

            // 日志框和整页都滚到顶后，只用手指还没被它们消耗的距离。
            override fun onPostScroll(consumed: Offset, available: Offset, source: NestedScrollSource): Offset {
                if (source != NestedScrollSource.UserInput || available.y <= 0 || scroll.value != 0) return Offset.Zero
                return drag(available.y)
            }

            override suspend fun onPreFling(available: Velocity): Velocity {
                buzzed = false
                if (!pulling) return Velocity.Zero
                pulling = false
                if (ready) refresh?.invoke()
                pull.go(scope, 0f) { ready = false }
                return Velocity(0f, available.y)
            }
        }
    })
    Box(Modifier.fillMaxSize().then(gesture)) {
        Column(Modifier.fillMaxSize().graphicsLayer { translationY = pull.now * 90 * density }.verticalScroll(scroll)
            .layout { measurable, limits ->
                val child = measurable.measure(limits)
                val bottom = maxOf(insets.bottom.roundToPx(), dock.obstruction) + 12.dp.roundToPx()
                layout(child.width, child.height + bottom) { child.place(0, 0) }
            }.padding(start = 20.dp, end = 20.dp, top = insets.top), content = content)
        if (enabled) {
            val soft = LocalColors.current.soft
            Column(Modifier.align(Alignment.TopCenter).padding(top = insets.top)
                .graphicsLayer { alpha = minOf(1f, pull.now * 90 / 40) }, horizontalAlignment = Alignment.CenterHorizontally) {
                Canvas(Modifier.size(60.dp, 14.dp)) {
                    val w = 26.dp.toPx() * minOf(1f, pull.now * 90 / 56)
                    drawLine(soft, center - Offset(w, 0f), center + Offset(w, 0f), 1.5.dp.toPx(), StrokeCap.Round)
                }
                BasicText(if (ready) "松手刷新" else "下拉刷新", style = type(13, color = soft))
            }
        }
    }
}

/** 放在选择器第一组实际可操作的行上，使用未裁切的终点，而不是 Fold 当前露出的高度。 */
fun Modifier.metricPickerTarget(): Modifier = composed {
    val nav = LocalNav.current
    val dock = LocalDockController.current
    val scope = rememberCoroutineScope()
    val insets = LocalInsets.current
    val density = LocalDensity.current
    onGloballyPositioned { coords ->
        if (!nav.revealPicker || nav.place.tab != Tab.DASH || coords.size.height == 0) return@onGloballyPositioned
        val scroll = nav.scrolls[Page.Dash] ?: return@onGloballyPositioned
        val top = coords.positionInRoot().y
        val min = with(density) { insets.top.toPx() }
        val max = scroll.viewportSize - dock.obstruction - with(density) { 12.dp.toPx() }
        if (max <= min) return@onGloballyPositioned
        nav.revealPicker = false
        val by = if (top < min) top - min else maxOf(0f, top + coords.size.height - max)
        val target = (scroll.value + by).toInt()
        if (target != scroll.value && !scroll.isScrollInProgress) scope.launch {
            if (speedScale == 0f) scroll.scrollTo(target) else scroll.animateScrollTo(target, tween(TURN, easing = FLOW))
        }
    }
}
