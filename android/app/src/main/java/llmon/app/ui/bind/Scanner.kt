package llmon.app.ui.bind

import android.Manifest
import android.content.Context
import android.content.pm.PackageManager
import android.graphics.Bitmap
import android.graphics.Matrix
import android.util.Size
import androidx.camera.compose.CameraXViewfinder
import androidx.camera.core.CameraSelector
import androidx.camera.core.ImageAnalysis
import androidx.camera.core.ImageProxy
import androidx.camera.core.Preview
import androidx.camera.core.SurfaceRequest
import androidx.camera.core.resolutionselector.ResolutionSelector
import androidx.camera.core.resolutionselector.ResolutionStrategy
import androidx.camera.lifecycle.ProcessCameraProvider
import androidx.camera.lifecycle.awaitInstance
import androidx.compose.foundation.Image
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Rect
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.layout.onSizeChanged
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.unit.IntSize
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.repeatOnLifecycle
import com.google.zxing.*
import com.google.zxing.common.HybridBinarizer
import com.google.zxing.qrcode.QRCodeReader
import java.util.concurrent.Executors
import kotlinx.coroutines.*
import llmon.app.core.BindCode
import llmon.app.ui.BindStep
import llmon.app.ui.frame.speedScale

internal fun hasCameraPermission(context: Context): Boolean =
    context.checkSelfPermission(Manifest.permission.CAMERA) == PackageManager.PERMISSION_GRANTED

/** 有相机权限就直接扫码，没有就先说明用途。 */
internal fun scanStep(context: Context) = if (hasCameraPermission(context)) BindStep.SCAN else BindStep.PERMISSION

internal data class QrHit(val text: String, val bounds: Rect?)

internal sealed interface ScanOutcome {
    data class Valid(val text: String, val bounds: Rect?) : ScanOutcome
    data class Invalid(val text: String) : ScanOutcome
    data object Ignore : ScanOutcome
}

internal class ScanGate {
    @Volatile var locked: Boolean = false
        private set
    private var lastInvalid: String? = null

    @Synchronized
    fun accept(hit: QrHit): ScanOutcome {
        if (locked) return ScanOutcome.Ignore
        if (BindCode.parse(hit.text) is BindCode.Ok) {
            locked = true
            return ScanOutcome.Valid(hit.text, hit.bounds)
        }
        if (hit.text == lastInvalid) return ScanOutcome.Ignore
        lastInvalid = hit.text
        return ScanOutcome.Invalid(hit.text)
    }

    @Synchronized
    fun reset() { locked = false; lastInvalid = null }
}

internal class QrDecoder {
    private val reader = QRCodeReader()
    private val hints = mapOf(DecodeHintType.CHARACTER_SET to "UTF-8")
    private var scratch = ByteArray(0)

    fun decode(proxy: ImageProxy): QrHit? {
        val w = proxy.width
        val h = proxy.height
        val plane = proxy.planes.firstOrNull() ?: return null
        val stride = plane.rowStride
        val buffer = plane.buffer
        val needed = w * h
        if (scratch.size < needed) scratch = ByteArray(needed)
        buffer.rewind()
        if (stride == w) buffer.get(scratch, 0, needed) else {
            val remaining = buffer.remaining()
            for (row in 0 until h) {
                val pos = row * stride
                if (pos >= remaining) break
                buffer.position(pos)
                buffer.get(scratch, row * w, minOf(w, remaining - pos))
            }
        }
        return decodeLuma(scratch, w, h, proxy.imageInfo.rotationDegrees)
    }

    fun decodeLuma(data: ByteArray, width: Int, height: Int, rotationDegrees: Int = 0): QrHit? {
        val source = PlanarYUVLuminanceSource(data, width, height, 0, 0, width, height, false)
        val result = try {
            reader.decode(BinaryBitmap(HybridBinarizer(source)), hints)
        } catch (_: ReaderException) {
            return null
        } finally {
            reader.reset()
        }
        return QrHit(result.text, qrBounds(result.resultPoints, width, height, rotationDegrees))
    }
}

private fun qrBounds(points: Array<ResultPoint>?, width: Int, height: Int, rotationDegrees: Int): Rect? {
    if (points.isNullOrEmpty() || width <= 0 || height <= 0) return null
    val xs = points.map { it.x }
    val ys = points.map { it.y }
    val minX = xs.min(); val maxX = xs.max()
    val minY = ys.min(); val maxY = ys.max()
    // ZXing 返回三个定位角中心，向外扩一段才能包住整个二维码边缘。
    val padX = maxOf((maxX - minX) * 0.25f, width * 0.04f)
    val padY = maxOf((maxY - minY) * 0.25f, height * 0.04f)
    val l = ((minX - padX) / width).coerceIn(0f, 1f)
    val t = ((minY - padY) / height).coerceIn(0f, 1f)
    val r = ((maxX + padX) / width).coerceIn(0f, 1f)
    val b = ((maxY + padY) / height).coerceIn(0f, 1f)
    return when (((rotationDegrees % 360) + 360) % 360) {
        90 -> Rect(1f - b, l, 1f - t, r)
        180 -> Rect(1f - r, 1f - b, 1f - l, 1f - t)
        270 -> Rect(t, 1f - r, b, 1f - l)
        else -> Rect(l, t, r, b)
    }
}

internal fun mapCropBounds(normalized: Rect?, imageWidth: Int, imageHeight: Int, viewWidth: Float, viewHeight: Float): Rect {
    if (normalized == null || imageWidth <= 0 || imageHeight <= 0 || viewWidth <= 0f || viewHeight <= 0f) {
        return Rect(0.17f, 0.17f, 0.83f, 0.83f)
    }
    val iw = imageWidth.toFloat(); val ih = imageHeight.toFloat()
    val scale = maxOf(viewWidth / iw, viewHeight / ih)
    val ox = (viewWidth - iw * scale) / 2f; val oy = (viewHeight - ih * scale) / 2f
    return Rect(
        ((normalized.left * iw * scale + ox) / viewWidth).coerceIn(0f, 1f),
        ((normalized.top * ih * scale + oy) / viewHeight).coerceIn(0f, 1f),
        ((normalized.right * iw * scale + ox) / viewWidth).coerceIn(0f, 1f),
        ((normalized.bottom * ih * scale + oy) / viewHeight).coerceIn(0f, 1f),
    )
}

private fun rotateBitmap(bitmap: Bitmap, degrees: Int): Bitmap =
    if (degrees % 360 == 0) bitmap
    else Bitmap.createBitmap(bitmap, 0, 0, bitmap.width, bitmap.height, Matrix().apply { postRotate(degrees.toFloat()) }, true)

@Composable
internal fun Scanner(
    active: Boolean,
    /** 扫到的码不能用、还留在这一页时的原因，没有就是空的。 */
    rejected: String,
    resetToken: Int,
    onScanned: (String) -> Unit,
    onCameraError: (Boolean) -> Unit,
    modifier: Modifier = Modifier,
    entering: Boolean = false,
) {
    val context = LocalContext.current
    val lifecycleOwner = LocalLifecycleOwner.current
    val haptic = LocalHapticFeedback.current
    val scope = rememberCoroutineScope()
    val gate = remember(resetToken, active) { ScanGate() }
    val currentOnScanned by rememberUpdatedState(onScanned)
    val currentOnCameraError by rememberUpdatedState(onCameraError)
    val currentActive by rememberUpdatedState(active)
    val hasPermission = hasCameraPermission(context)

    var surfaceRequest by remember { mutableStateOf<SurfaceRequest?>(null) }
    var frozen by remember { mutableStateOf<ImageBitmap?>(null) }
    var hitBounds by remember { mutableStateOf<Rect?>(null) }
    var pendingCode by remember { mutableStateOf<String?>(null) }
    var done by remember { mutableStateOf(false) }
    var viewSize by remember { mutableStateOf(IntSize.Zero) }

    LaunchedEffect(gate) {
        frozen = null
        hitBounds = null
        pendingCode = null
        done = false
    }
    // 照片里的二维码带着管理密钥，不能一直留在屏幕上。
    LaunchedEffect(rejected) { if (rejected.isNotEmpty()) { frozen = null; hitBounds = null } }

    // 退场时先停识别，预览随旧画面一起释放。扫到有效码仍立即停相机。
    LaunchedEffect(hasPermission, done, lifecycleOwner, gate) {
        if (!hasPermission || !active || done) {
            surfaceRequest = null
            return@LaunchedEffect
        }
        lifecycleOwner.lifecycle.repeatOnLifecycle(Lifecycle.State.STARTED) {
            val session = coroutineContext.job
            val executor = Executors.newSingleThreadExecutor()
            val decoder = QrDecoder()
            var provider: ProcessCameraProvider? = null
            try {
                provider = ProcessCameraProvider.awaitInstance(context)
                currentOnCameraError(false)
                val preview = Preview.Builder().build().apply { setSurfaceProvider { if (session.isActive) surfaceRequest = it } }
                val analysis = ImageAnalysis.Builder()
                    .setBackpressureStrategy(ImageAnalysis.STRATEGY_KEEP_ONLY_LATEST)
                    // 默认 640×480，带五个地址的码离远一点就认不出。
                    .setResolutionSelector(ResolutionSelector.Builder().setResolutionStrategy(ResolutionStrategy(
                        Size(1280, 960), ResolutionStrategy.FALLBACK_RULE_CLOSEST_HIGHER_THEN_LOWER)).build())
                    .build()
                analysis.setAnalyzer(executor) { proxy ->
                    try {
                        if (!session.isActive || !currentActive) return@setAnalyzer
                        val hit = decoder.decode(proxy) ?: return@setAnalyzer
                        when (val outcome = gate.accept(hit)) {
                            is ScanOutcome.Valid -> {
                                val rot = proxy.imageInfo.rotationDegrees
                                val uw = if (rot % 180 == 0) proxy.width else proxy.height
                                val uh = if (rot % 180 == 0) proxy.height else proxy.width
                                val snap = runCatching { rotateBitmap(proxy.toBitmap(), rot).asImageBitmap() }.getOrNull()
                                scope.launch(Dispatchers.Main.immediate) {
                                    if (!session.isActive || !currentActive) return@launch
                                    frozen = snap
                                    hitBounds = mapCropBounds(outcome.bounds, uw, uh, viewSize.width.toFloat(), viewSize.height.toFloat())
                                    pendingCode = outcome.text
                                    done = true
                                }
                            }
                            is ScanOutcome.Invalid -> scope.launch(Dispatchers.Main.immediate) {
                                if (session.isActive && currentActive) currentOnScanned(outcome.text)
                            }
                            ScanOutcome.Ignore -> Unit
                        }
                    } finally {
                        proxy.close()
                    }
                }
                provider.unbindAll()
                provider.bindToLifecycle(lifecycleOwner, CameraSelector.DEFAULT_BACK_CAMERA, preview, analysis)
                awaitCancellation()
            } catch (e: CancellationException) {
                throw e
            } catch (_: Exception) {
                currentOnCameraError(true)
            } finally {
                surfaceRequest = null
                provider?.unbindAll()
                executor.shutdownNow()
            }
        }
    }

    LaunchedEffect(pendingCode, active, gate) {
        val code = pendingCode ?: return@LaunchedEffect
        if (!active || !gate.locked) return@LaunchedEffect
        haptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
        if (speedScale > 0f) {
            val start = withFrameNanos { it }
            while (speedScale > 0f) {
                if (withFrameNanos { it } - start >= 340_000_000L) break
            }
        }
        if (!currentActive || !gate.locked) return@LaunchedEffect
        pendingCode = null
        currentOnScanned(code)
    }

    Finder(hitBounds, modifier.onSizeChanged { viewSize = it }, entering) {
        val snap = frozen
        val req = surfaceRequest
        if (snap != null) Image(snap, null, Modifier.fillMaxSize(), contentScale = ContentScale.Crop)
        else if (req != null) CameraXViewfinder(req, Modifier.fillMaxSize(), contentScale = ContentScale.Crop)
    }
}
