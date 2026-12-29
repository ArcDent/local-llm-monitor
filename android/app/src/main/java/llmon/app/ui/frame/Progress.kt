package llmon.app.ui.frame

import androidx.compose.animation.core.Easing
import androidx.compose.runtime.*
import androidx.compose.ui.MotionDurationScale
import kotlin.math.abs
import kotlin.math.roundToInt
import kotlinx.coroutines.*
import llmon.app.ui.parts.flow

internal const val TURN = 260
internal const val PAGE = 380
internal val CoroutineScope.speedScale get() = coroutineContext[MotionDurationScale]?.scaleFactor ?: 1f
internal fun mix(a: Float, b: Float, t: Float) = a + (b - a) * t
internal fun out(t: Float) = (1 - t / .4f).coerceIn(0f, 1f)
internal fun into(t: Float) = ((t - .4f) / .6f).coerceIn(0f, 1f)

internal class Progress(initial: Float = 0f) {
    var now by mutableFloatStateOf(initial)
        private set
    private var job: Job? = null

    fun set(value: Float) {
        job?.cancel()
        now = value
    }

    fun go(scope: CoroutineScope, to: Float, ms: Int = TURN, ease: Easing = flow, done: () -> Unit = {}) {
        job?.cancel()
        val start = now
        val left = abs(to - start)
        if (left < .001f || scope.speedScale == 0f) {
            now = to
            done()
            return
        }
        val duration = when {
            ms <= 60 -> minOf(ms, maxOf(8, (ms * left).roundToInt())).toFloat()
            left > .98f -> ms.toFloat()
            else -> maxOf(120f, ms * left)
        }
        job = scope.launch(start = CoroutineStart.UNDISPATCHED) {
            var last = withFrameNanos { it }
            var elapsed = 0f
            while (elapsed < duration && speedScale > 0f) {
                val time = withFrameNanos { it }
                elapsed += (time - last) / 1e6f / speedScale
                last = time
                now = mix(start, to, ease.transform(minOf(1f, elapsed / duration)))
            }
            now = to
            done()
        }
    }
}
