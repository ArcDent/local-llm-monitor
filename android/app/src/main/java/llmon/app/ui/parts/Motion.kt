package llmon.app.ui.parts

import androidx.compose.animation.AnimatedContent
import androidx.compose.animation.SizeTransform
import androidx.compose.animation.core.LinearEasing
import androidx.compose.animation.core.snap
import androidx.compose.animation.core.tween
import androidx.compose.animation.core.updateTransition
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.togetherWith
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.runtime.*
import androidx.compose.runtime.snapshots.Snapshot
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.drawWithContent
import androidx.compose.ui.graphics.CompositingStrategy
import androidx.compose.ui.graphics.drawscope.clipRect
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.layout.layout
import androidx.compose.ui.layout.positionInParent
import androidx.compose.ui.zIndex
import kotlin.math.roundToInt
import llmon.app.ui.frame.Progress
import llmon.app.ui.frame.TURN
import llmon.app.ui.frame.locked
import llmon.app.ui.frame.speedScale
import llmon.app.ui.theme.LocalColors

/** 出现的方式。离开一律 260ms 收起。 */
enum class Arrive {
    /** 高度慢慢展开，内容跟着显出来。 */
    FOLD,
    /** 内容当帧整个盖在上面，只有下面的东西慢慢让位。 */
    COVER,
    /** 当帧到位，故障和断线用。 */
    NOW,
}

/** 只占 [room] 那么高。左右不裁，流线图和图标会画到边外。 */
@Composable
private fun Modifier.room(room: Progress, cover: Boolean): Modifier {
    val moving by remember(room) { derivedStateOf { room.now < 1f } }
    return this
        .zIndex(if (cover && moving) 1f else 0f)
        .layout { measurable, limits ->
            val child = measurable.measure(limits.copy(minHeight = 0))
            layout(child.width, (child.height * room.now).roundToInt()) { child.place(0, 0) }
        }
        .then(
            if (cover) Modifier.background(LocalColors.current.page)
            else Modifier
                .drawWithContent {
                    val tall = size.height * room.now
                    if (room.now >= 1f) drawContent()
                    else clipRect(-size.width, 0f, size.width * 2, tall) { this@drawWithContent.drawContent() }
                }
                .graphicsLayer {
                    alpha = ((room.now - .25f) / .75f).coerceIn(0f, 1f)
                    compositingStrategy = CompositingStrategy.ModulateAlpha
                },
        )
}

/** 展开和收起，半途反向从眼前的高度接着走。首次出现在画面里时直接到位。 */
@Composable
fun Fold(open: Boolean, modifier: Modifier = Modifier, arrive: Arrive = Arrive.FOLD, content: @Composable () -> Unit) {
    val scope = rememberCoroutineScope()
    val room = remember { Progress(if (open) 1f else 0f) }
    var cover by remember { mutableStateOf(false) }
    val was = remember { booleanArrayOf(open) }
    if (open != was[0]) {
        was[0] = open
        cover = open && arrive == Arrive.COVER
        // 当帧就要到位，不能等画完再通知。
        Snapshot.withoutReadObservation { if (open && arrive == Arrive.NOW) room.set(1f) }
    }
    LaunchedEffect(open) { room.go(scope, if (open) 1f else 0f) }
    val there by remember { derivedStateOf { room.now > 0f } }
    if (open || there) Box(modifier.room(room, cover).then(if (open) Modifier else Modifier.locked())) { content() }
}

/** 有值就展开，没值时带着最后一份内容收起。 */
@Composable
fun <T : Any> Held(value: T?, modifier: Modifier = Modifier, arrive: Arrive = Arrive.FOLD, content: @Composable (T) -> Unit) {
    val last = remember { mutableListOf<T>() }
    if (value != null) { last.clear(); last += value }
    val shown = value ?: last.firstOrNull()
    Fold(value != null, modifier, arrive) { if (shown != null) content(shown) }
}

/** 旧内容前 104ms 淡完，新内容后 156ms 显出，高度 260ms 走到位。[key] 不变时内容当帧更新。 */
@Composable
fun <T> Swap(state: T, modifier: Modifier = Modifier, key: (T) -> Any? = { it }, content: @Composable (T) -> Unit) {
    val turn = updateTransition(state, "swap")
    turn.AnimatedContent(
        modifier = modifier,
        transitionSpec = {
            (fadeIn(tween(156, 104, LinearEasing)) togetherWith fadeOut(tween(104, easing = LinearEasing)))
                .using(SizeTransform(clip = true) { _, _ ->
                    // 同一份内容自己变高，比如冒出错误提示，当帧到位。
                    if (key(turn.currentState) == key(turn.targetState)) snap() else tween(TURN, easing = flow)
                })
        },
        contentKey = key,
    ) { content(it) }
}

private class RowSlot<T>(val key: Any, item: T, index: Int, val arrive: Arrive, first: Boolean) {
    var item by mutableStateOf(item)
    var index by mutableIntStateOf(index)
    var live by mutableStateOf(true)
    val room = Progress(if (first || arrive == Arrive.NOW) 1f else 0f)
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
    arrive: (T) -> Arrive = { Arrive.FOLD },
    row: @Composable (index: Int, item: T) -> Unit,
) {
    val scope = rememberCoroutineScope()
    val slots = remember { mutableStateListOf<RowSlot<T>>().apply { items.forEachIndexed { i, it -> add(RowSlot(key(it), it, i, arrive(it), true)) } } }
    Snapshot.withoutReadObservation {
        val old = slots.toList()
        val keep = old.associateBy { it.key }
        val keys = items.map(key)
        val next = items.mapIndexedTo(mutableListOf()) { i, item ->
            keep[keys[i]]?.also { it.item = item; it.index = i; it.live = true }
                ?: RowSlot(keys[i], item, i, arrive(item), scope.speedScale == 0f)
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
                    .room(s.room, s.arrive == Arrive.COVER && s.live)
                    .then(if (s.live) Modifier else Modifier.locked()),
            ) { row(s.index, s.item) }
        }
    }
}
