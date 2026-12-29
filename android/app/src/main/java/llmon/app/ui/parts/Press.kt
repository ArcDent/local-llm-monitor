package llmon.app.ui.parts

import androidx.compose.animation.core.CubicBezierEasing
import androidx.compose.foundation.clickable
import androidx.compose.foundation.gestures.awaitEachGesture
import androidx.compose.foundation.gestures.awaitFirstDown
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.interaction.PressInteraction
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.drawWithContent
import androidx.compose.ui.input.pointer.*
import androidx.compose.ui.platform.LocalWindowInfo
import androidx.compose.ui.semantics.Role
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.launch
import llmon.app.ui.frame.Progress
import llmon.app.ui.frame.speedScale

val FLOW = CubicBezierEasing(.32f, .16f, .24f, 1f)
val TOUCH = CubicBezierEasing(.22f, 1f, .36f, 1f)
val EXIT = CubicBezierEasing(.4f, 0f, 1f, 1f)
internal val flow = FLOW

@Stable
class PressProgress internal constructor(
    val source: MutableInteractionSource, val enabled: Boolean, internal val immediate: Boolean,
    private val scope: CoroutineScope,
) : State<Float> {
    private val p = Progress()
    override val value get() = if (enabled) p.now else 0f
    private var active: PressInteraction.Press? = null
    private var down = false
    private var drawn = false
    private var supplement = false
    private var serial = 0L
    private var release: Job? = null
    private var cancelled = false
    internal val blocked get() = cancelled && touching
    internal var touching = false

    internal fun begin() {
        serial++
        p.set(p.now)
        cancelled = false
        active = null
        down = true
        drawn = false
        supplement = false
        release?.cancel()
        if (immediate) p.go(scope, 1f, 60, TOUCH)
    }

    internal fun cancel() {
        cancelled = true
        down = false
        active = null
        release?.cancel()
        supplement = false
        p.go(scope, 0f, 60, TOUCH)
    }

    internal fun interaction(event: PressInteraction, survives: Boolean) {
        when (event) {
            is PressInteraction.Press -> {
                if (blocked) return
                if (!down) begin()
                active = event
                if (!immediate) p.go(scope, 1f, 60, TOUCH)
            }
            is PressInteraction.Cancel -> if (event.press === active) cancel()
            is PressInteraction.Release -> if (event.press === active) {
                down = false
                active = null
                when {
                    !survives || scope.speedScale == 0f -> p.set(0f)
                    drawn -> p.go(scope, 0f, 120, EXIT)
                    else -> supplement = true
                }
            }
        }
    }

    // 只认画过的帧。计时器走到阈值，不能说明屏幕已经画过它。
    internal fun didDraw(progress: Float) {
        if (progress < .8f) return
        drawn = true
        if (supplement) {
            supplement = false
            val gesture = serial
            release = scope.launch {
                withFrameNanos { }
                if (serial == gesture) p.go(scope, 0f, 120, EXIT)
            }
        }
    }

    internal fun loseFocus() {
        if (down || supplement) cancel()
    }

    internal fun clear() {
        release?.cancel()
        active = null
        down = false
        supplement = false
        p.set(0f)
    }
}

@Composable
fun rememberPressProgress(
    enabled: Boolean = true, survivesClick: Boolean = true, immediate: Boolean = false,
    targetKey: Any? = Unit, source: MutableInteractionSource = remember(targetKey, enabled) { MutableInteractionSource() },
): PressProgress {
    val scope = rememberCoroutineScope()
    val press = remember(source, targetKey, enabled, immediate) { PressProgress(source, enabled, immediate, scope) }
    val survives by rememberUpdatedState(survivesClick)
    if (enabled) {
        val window = LocalWindowInfo.current
        LaunchedEffect(press, window) {
            snapshotFlow { window.isWindowFocused }.collect { if (!it) press.loseFocus() }
        }
        DisposableEffect(press) { onDispose { press.clear() } }
        LaunchedEffect(press) {
            source.interactions.collect { if (it is PressInteraction) press.interaction(it, survives) }
        }
    }
    return press
}

/** 只观察触摸；可滚动区的等待交给 clickable，不再等第二次。 */
fun Modifier.pressFeedback(press: PressProgress): Modifier {
    if (!press.enabled) return this
    return pointerInput(press) {
        awaitEachGesture {
            val first = awaitFirstDown(false, PointerEventPass.Initial)
            press.touching = true
            press.begin()
            try {
                while (true) {
                    val event = awaitPointerEvent(PointerEventPass.Initial)
                    val finger = event.changes.firstOrNull { it.id == first.id } ?: break
                    if (!press.blocked && (event.changes.size > 1 || finger.isOutOfBounds(size, extendedTouchPadding))) {
                        press.cancel()
                    }
                    if (!finger.pressed && press.blocked) finger.consume()
                    awaitPointerEvent(PointerEventPass.Final)
                    if (!finger.pressed) break
                    if (!press.blocked && finger.isConsumed) press.cancel()
                }
            } finally {
                press.touching = false
            }
        }
    }.drawWithContent {
        val p = press.value
        drawContent()
        press.didDraw(p)
    }
}

fun Modifier.pressFeedback(press: PressProgress, role: Role = Role.Button, onClick: () -> Unit): Modifier =
    pressFeedback(press).clickable(press.source, null, press.enabled, role = role) {
        if (!press.blocked) onClick()
    }
