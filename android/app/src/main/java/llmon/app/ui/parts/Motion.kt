package llmon.app.ui.parts

import androidx.compose.animation.core.LinearEasing
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.runtime.*
import androidx.compose.runtime.snapshots.Snapshot
import androidx.compose.ui.Modifier
import androidx.compose.ui.composed
import androidx.compose.ui.draw.clipToBounds
import androidx.compose.ui.draw.drawWithContent
import androidx.compose.ui.graphics.CompositingStrategy
import androidx.compose.ui.graphics.drawscope.clipRect
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.layout.Layout
import androidx.compose.ui.layout.layout
import androidx.compose.ui.layout.positionInParent
import androidx.compose.ui.unit.dp
import kotlin.math.roundToInt
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.delay
import llmon.app.ui.frame.Progress
import llmon.app.ui.frame.TURN
import llmon.app.ui.frame.into
import llmon.app.ui.frame.locked
import llmon.app.ui.frame.mix
import llmon.app.ui.frame.out
import llmon.app.ui.frame.speedScale

/** 出现的方式。离开一律 260ms 收起。 */
enum class Arrive {
    /** 高度慢慢展开，内容跟着显出来。 */
    FOLD,
    /** 当帧到位，故障和断线用。 */
    NOW,
}

/** 只占 [room] 那么高。左右不裁，流线图和图标会画到边外。 */
private fun Modifier.room(room: Progress): Modifier = layout { measurable, limits ->
    val child = measurable.measure(limits.copy(minHeight = 0))
    layout(child.width, (child.height * room.now).roundToInt()) { child.place(0, 0) }
}.drawWithContent {
    val tall = size.height * room.now
    if (room.now >= 1f) drawContent()
    else clipRect(-size.width, 0f, size.width * 2, tall) { this@drawWithContent.drawContent() }
}.graphicsLayer {
    alpha = ((room.now - .25f) / .75f).coerceIn(0f, 1f)
    compositingStrategy = CompositingStrategy.ModulateAlpha
}

/** 实测终点改变时从上次排出的像素高度接续，不重新乘以新内容的全高。 */
private class Height(initiallyClosed: Boolean = false) {
    private var target = if (initiallyClosed) 0 else -1
    private var from = 0
    private var shown = 0
    private val progress = Progress(1f)
    val moving get() = progress.now < 1f

    fun measure(scope: CoroutineScope, goal: Int, snap: Boolean, ms: Int = TURN, done: () -> Unit = {}): Int {
        if (target < 0 || snap || scope.speedScale == 0f) {
            progress.set(1f)
        } else if (target != goal) {
            from = shown
            progress.set(0f)
            progress.go(scope, 1f, ms, done = done)
        }
        target = goal
        shown = mix(from.toFloat(), goal.toFloat(), progress.now).roundToInt()
        return shown
    }
}

@Composable
fun Fold(open: Boolean, modifier: Modifier = Modifier, arrive: Arrive = Arrive.FOLD,
         immediate: Boolean = false, ms: Int = TURN, content: @Composable () -> Unit) {
    val scope = rememberCoroutineScope()
    val height = remember { Height(!open) }
    val urgent = open && (immediate || arrive == Arrive.NOW)
    val still = scope.speedScale == 0f
    var mounted by remember { mutableStateOf(open) }
    if (!open && (!mounted || still)) {
        if (mounted) SideEffect { mounted = false; height.measure(scope, 0, true) }
        return
    }
    val fade = remember { Progress(if (mounted) 1f else 0f) }
    LaunchedEffect(open, urgent, still, ms) {
        if (open) mounted = true
        if (urgent || still) fade.set(if (open) 1f else 0f)
        else fade.go(this, if (open) 1f else 0f, ms)
    }
    Box(modifier
        .drawWithContent {
            if (urgent || !height.moving) drawContent()
            else clipRect(-size.width, 0f, size.width * 2, size.height) { this@drawWithContent.drawContent() }
        }.layout { measurable, limits ->
            val child = measurable.measure(limits.copy(minHeight = 0))
            val h = height.measure(scope, if (open) child.height else 0, urgent || still, ms) {
                if (!open) mounted = false
            }
            layout(child.width, h) { child.place(0, 0) }
        }.graphicsLayer {
            val p = if (urgent || still) 1f else fade.now
            alpha = ((p - .25f) / .75f).coerceIn(0f, 1f)
            if (ms == 180) { scaleX = .94f + .06f * p; scaleY = scaleX }
            compositingStrategy = CompositingStrategy.ModulateAlpha
        }.then(if (open) Modifier else Modifier.locked())) { content() }
}

@Composable
fun <T : Any> Held(value: T?, modifier: Modifier = Modifier, arrive: Arrive = Arrive.FOLD,
                   immediate: Boolean = false, content: @Composable (T) -> Unit) {
    val last = remember { mutableListOf<T>() }
    if (value != null) { last.clear(); last += value }
    val shown = value ?: last.firstOrNull()
    Fold(value != null, modifier, arrive, immediate) { if (shown != null) content(shown) }
}

private val LocalFresh = compositionLocalOf<Progress?> { null }

fun Modifier.freshIn(): Modifier = composed {
    val fade = LocalFresh.current
    if (fade == null) this else graphicsLayer { alpha = into(fade.now) }
}

@Composable
fun Tall(key: Any?, immediate: Boolean = false, modifier: Modifier = Modifier, content: @Composable () -> Unit) {
    val scope = rememberCoroutineScope()
    val still = scope.speedScale == 0f
    val height = remember { Height() }
    val first = remember { booleanArrayOf(true) }
    val fade = remember(key) { Progress(if (first[0] || immediate || still) 1f else 0f) }
    SideEffect { first[0] = false }
    LaunchedEffect(fade, immediate, still) {
        if (immediate || still) fade.set(1f) else fade.go(this, 1f, TURN, LinearEasing)
    }
    Box(modifier.clipToBounds().layout { child, limits ->
        val next = child.measure(limits.copy(minHeight = 0))
        layout(next.width, height.measure(scope, next.height, still)) { next.place(0, 0) }
    }) {
        CompositionLocalProvider(LocalFresh provides if (immediate || still) null else fade, content = content)
    }
}

@Composable
fun Late(content: @Composable () -> Unit) {
    val still = rememberCoroutineScope().speedScale == 0f
    val q = remember { Progress() }
    LaunchedEffect(still) {
        if (still) q.set(1f) else {
            delay((120 * speedScale).toLong())
            q.go(this, 1f, 170)
        }
    }
    Box(Modifier.graphicsLayer { alpha = if (still) 1f else q.now }) { content() }
}

private class SwapItem<T>(val id: Any?, val value: T)

/** 只用新内容测终点；在 104ms 交接透明度，旧内容从换入第一帧就不接手势。 */
@Composable
fun <T> Swap(state: T, modifier: Modifier = Modifier, key: (T) -> Any? = { it },
             immediate: Boolean = false, direction: Int = 0, content: @Composable (T) -> Unit) {
    val scope = rememberCoroutineScope()
    val height = remember { Height() }
    val snap = immediate || scope.speedScale == 0f
    val id = key(state)
    val shift = remember(id) { (16 * direction).dp }
    val last = remember { arrayOf(SwapItem(id, state)) }
    val old = remember(id) { mutableStateOf(last[0].takeIf { it.id != id }) }
    val q = remember(id) { Progress(if (snap || old.value == null) 1f else 0f) }
    SideEffect { last[0] = SwapItem(id, state) }
    LaunchedEffect(q, snap) {
        if (snap) q.set(1f) else q.go(this, 1f, TURN, LinearEasing)
    }
    val outgoing by remember(q) { derivedStateOf { q.now < .4f } }
    val prior = old.value
    if (prior != null && (snap || !outgoing)) SideEffect { old.value = null }
    Layout(modifier = modifier.then(if (snap) Modifier else Modifier.clipToBounds()), content = {
        if (!snap && prior != null && outgoing) androidx.compose.runtime.key(prior.id) {
            Box(Modifier.locked().graphicsLayer {
                alpha = out(q.now)
                translationX = shift.toPx() * FLOW.transform(1f - alpha)
            }) { content(prior.value) }
        }
        androidx.compose.runtime.key(id) {
            val incoming = if (!snap && prior != null && outgoing) Modifier.locked() else Modifier
            Box(incoming.graphicsLayer {
                alpha = if (snap) 1f else into(q.now)
                translationX = -shift.toPx() * (1f - FLOW.transform(alpha))
            }) { content(state) }
        }
    }) { children, limits ->
        val items = children.map { it.measure(limits.copy(minHeight = 0)) }
        val next = items.last()
        val h = height.measure(scope, next.height, snap)
        layout(next.width, h) { items.forEach { it.place(0, 0) } }
    }
}

private class RowSlot<T>(val key: Any, item: T, index: Int, first: Boolean) {
    var item by mutableStateOf(item)
    var index by mutableIntStateOf(index)
    var live by mutableStateOf(true)
    val room = Progress(if (first) 1f else 0f)
    val slide = Progress()
    var y = 0
    var from = 0
}

/** 列表行的进出和换序。删掉的行留在原处收起，换了顺序就从原来的位置滑过去。换一台机器时在外面套 key。 */
@Composable
fun <T : Any> Rows(
    items: List<T>,
    key: (T) -> Any,
    modifier: Modifier = Modifier,
    row: @Composable (index: Int, item: T) -> Unit,
) {
    val scope = rememberCoroutineScope()
    val slots = remember { mutableStateListOf<RowSlot<T>>().apply { items.forEachIndexed { i, it -> add(RowSlot(key(it), it, i, true)) } } }
    Snapshot.withoutReadObservation {
        val old = slots.toList()
        val keep = old.associateBy { it.key }
        val keys = items.map(key)
        val next = items.mapIndexedTo(mutableListOf()) { i, item ->
            keep[keys[i]]?.also { it.item = item; it.index = i; it.live = true }
                ?: RowSlot(keys[i], item, i, scope.speedScale == 0f)
        }
        // 从后往前插，删掉的行才会排在它原来的下一行前面。
        for (i in old.indices.reversed()) if (old[i].key !in keys) {
            old[i].live = false
            val at = old.getOrNull(i + 1)?.let(next::indexOf) ?: next.size
            next.add(at, old[i])
        }
        if (next != old) {
            if (next.filter { it in old } != old) for (s in old) {
                s.from = s.y + ((s.from - s.y) * s.slide.now).roundToInt()
                s.slide.set(1f)
                s.slide.go(scope, 0f)
            }
            slots.clear()
            slots.addAll(next)
        }
    }
    Column(modifier.fillMaxWidth()) {
        for (s in slots) key(s.key) {
            LaunchedEffect(s.live) { s.room.go(this, if (s.live) 1f else 0f) { if (!s.live) slots.remove(s) } }
            Box(
                Modifier.fillMaxWidth()
                    .layout { measurable, limits ->
                        val child = measurable.measure(limits)
                        layout(child.width, child.height) {
                            s.y = coordinates?.positionInParent()?.y?.roundToInt() ?: s.y
                            child.place(0, ((s.from - s.y) * s.slide.now).roundToInt())
                        }
                    }
                    .room(s.room)
                    .then(if (s.live) Modifier else Modifier.locked()),
            ) { row(s.index, s.item) }
        }
    }
}
