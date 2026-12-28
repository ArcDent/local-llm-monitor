package llmon.app.ui.board

import androidx.compose.animation.animateColorAsState
import androidx.compose.animation.core.snap
import androidx.compose.animation.core.tween
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicText
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Rect
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import llmon.app.core.Instance
import llmon.app.core.Words
import llmon.app.ui.frame.speedScale
import llmon.app.ui.k
import llmon.app.ui.parts.*
import llmon.app.ui.theme.*

private fun Instance.isIdle(): Boolean =
    generation == 0.0 && prompt == 0.0 && processing == 0 && queued == 0

private fun Instance.genBadge(): String = when {
    isIdle() -> "空闲"
    generation == null -> "—"
    else -> "${Words.tokens(generation)}/s"
}

@Composable
internal fun ModelRail(
    running: List<Instance>,
    focusModelId: String?,
    height: Dp,
    late: Boolean,
    onToggleFocus: (String) -> Unit,
    onOpenPackMenu: (Rect) -> Unit,
    modifier: Modifier = Modifier,
) {
    if (running.isEmpty()) return
    val c = LocalColors.current
    val still = rememberCoroutineScope().speedScale == 0f
    val colorSpec = if (still) snap<Color>() else tween<Color>(180, easing = flow)

    if (running.size <= 3) {
        val minTotal = (running.size * 44 + (running.size - 1) * 6).dp
        val railHeight = maxOf(height, minTotal)
        Column(
            modifier.height(railHeight),
            verticalArrangement = Arrangement.spacedBy(6.dp, Alignment.CenterVertically),
        ) {
            running.forEachIndexed { index, inst ->
                val laneColor = c.lanes[(inst.color - 1).mod(c.lanes.size)]
                val active = focusModelId == inst.id
                val dim = focusModelId != null && !active
                val bg by animateColorAsState(
                    when {
                        late -> c.well
                        dim -> c.surface
                        else -> laneColor
                    },
                    colorSpec,
                )
                val stroke by animateColorAsState(if (late || dim) c.line else Color.Transparent, colorSpec)
                val titleColor by animateColorAsState(
                    when {
                        late -> c.soft
                        dim -> c.ink
                        else -> c.onAccent
                    },
                    colorSpec,
                )
                val subColor by animateColorAsState(if (late || dim) c.soft else c.onAccent, colorSpec)
                val shape = RoundedCornerShape(8.dp)
                val genText = inst.genBadge()
                val source = remember { MutableInteractionSource() }
                val blockMod = if (running.size == 3) {
                    Modifier.fillMaxWidth().weight(1f).heightIn(min = 44.dp)
                } else {
                    Modifier.fillMaxWidth().height(if (running.size == 1) 64.dp else 60.dp)
                }
                Box(
                    blockMod
                        .drawBehind {
                            if (active && !late) {
                                val pad = 3.dp.toPx()
                                drawRoundRect(
                                    color = laneColor,
                                    topLeft = Offset(-pad, -pad),
                                    size = Size(size.width + pad * 2, size.height + pad * 2),
                                    cornerRadius = CornerRadius(11.dp.toPx()),
                                    style = Stroke(2.dp.toPx()),
                                )
                            }
                        }
                        .clip(shape)
                        .background(bg, shape)
                        .drawBehind {
                            if (dim || late) {
                                drawRect(laneColor, Offset.Zero, Size(3.dp.toPx(), size.height))
                            }
                        }
                        .border(1.dp, stroke, shape)
                        .semantics {
                            selected = active
                            contentDescription = "${inst.name}，$genText，点按聚焦"
                        }
                        .clickable(source, null, role = Role.Button) { onToggleFocus(inst.id) }
                        .k("model.$index")
                        .padding(start = if (dim || late) 10.dp else 8.dp, end = 8.dp, top = 4.dp, bottom = 4.dp),
                    contentAlignment = Alignment.CenterStart,
                ) {
                    Column(verticalArrangement = Arrangement.spacedBy(2.dp)) {
                        BasicText(
                            inst.name,
                            Modifier.k("model.$index.name"),
                            style = type(12, 600, titleColor, leading = 1.2f),
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                        BasicText(
                            genText,
                            Modifier.k("model.$index.gen"),
                            style = type(11.5f, 450, subColor, leading = 1.2f),
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                    }
                }
            }
        }
    } else {
        val shape = RoundedCornerShape(10.dp)
        val source = remember { MutableInteractionSource() }
        var packBounds by remember { mutableStateOf(Rect.Zero) }
        val showCount = if (running.size > 6) 5 else running.size
        val shown = running.take(showCount)
        val extra = running.size - showCount
        val tiles: List<Pair<Instance?, String>> = buildList {
            for (inst in shown) add(inst to Words.code2(inst.name).ifEmpty { inst.name.take(2) })
            if (extra > 0) add(null to "+$extra")
        }
        val rows = tiles.chunked(2)

        Column(
            modifier.height(height.coerceAtLeast(108.dp))
                .trackBounds { packBounds = it }
                .clip(shape)
                .background(c.surface, shape)
                .border(1.dp, c.line, shape)
                .semantics { contentDescription = "正在运行的 ${running.size} 个模型，点按筛选" }
                .clickable(source, null, role = Role.Button) { onOpenPackMenu(packBounds) }
                .k("model.pack")
                .padding(5.dp),
            verticalArrangement = Arrangement.spacedBy(4.dp),
        ) {
            Column(Modifier.weight(1f).fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                rows.forEachIndexed { rIdx, pair ->
                    Row(Modifier.weight(1f).fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(4.dp)) {
                        pair.forEachIndexed { cIdx, (inst, code) ->
                            val tileIndex = rIdx * 2 + cIdx
                            val tileShape = RoundedCornerShape(5.dp)
                            if (inst == null) {
                                Box(
                                    Modifier.weight(1f).fillMaxHeight()
                                        .background(c.well, tileShape)
                                        .k("model.pack.tile.$tileIndex"),
                                    contentAlignment = Alignment.Center,
                                ) {
                                    BasicText(code, style = type(10.5f, 600, c.ink, leading = 1f), maxLines = 1, softWrap = false)
                                }
                            } else {
                                val laneColor = c.lanes[(inst.color - 1).mod(c.lanes.size)]
                                val active = focusModelId == inst.id
                                val dim = focusModelId != null && !active
                                val tileBg = if (late || dim) c.well else laneColor
                                val tileInk = if (late || dim) c.soft else c.onAccent
                                Box(
                                    Modifier.weight(1f).fillMaxHeight()
                                        .clip(tileShape)
                                        .background(tileBg, tileShape)
                                        .drawBehind {
                                            if (late || dim) {
                                                drawRect(laneColor, Offset.Zero, Size(2.5.dp.toPx(), size.height))
                                            }
                                        }
                                        .then(if (active && !late) Modifier.border(1.5.dp, c.page, tileShape) else Modifier)
                                        .k("model.pack.tile.$tileIndex"),
                                    contentAlignment = Alignment.Center,
                                ) {
                                    BasicText(code, style = type(10.5f, 600, tileInk, leading = 1f), maxLines = 1, softWrap = false)
                                }
                            }
                        }
                        if (pair.size == 1) Spacer(Modifier.weight(1f))
                    }
                }
            }
            BasicText(
                "${running.size} 个运行中",
                Modifier.fillMaxWidth().k("model.pack.count"),
                style = type(11, 500, c.soft, leading = 1.2f).copy(textAlign = TextAlign.Center),
                maxLines = 1,
                softWrap = false,
            )
        }
    }
}

@Composable
internal fun RunningModelsMenu(
    open: Boolean,
    running: List<Instance>,
    focusModelId: String?,
    anchorBottomPx: Float,
    onDismiss: () -> Unit,
    onSelectFocus: (String?) -> Unit,
    onOpenDetail: (String) -> Unit,
) {
    val c = LocalColors.current
    val insets = LocalInsets.current
    val density = LocalDensity.current.density
    val screenHeight = LocalConfiguration.current.screenHeightDp
    val minTop = insets.top.value + 54f
    val maxTop = (screenHeight - 380f).coerceAtLeast(minTop)
    val topDp = (anchorBottomPx / density + 6f).coerceIn(minTop, maxTop)

    AnimatedPopMenu(
        open = open,
        onDismiss = onDismiss,
        machines = true,
        modifier = Modifier.padding(top = topDp.dp).k("menu"),
    ) {
        if (focusModelId != null) {
            MenuItem(
                onClick = { onSelectFocus(null) },
                modifier = Modifier.k("menu.all"),
            ) {
                Column(Modifier.weight(1f)) {
                    BasicText("显示全部模型", style = type(15, 600, c.ink))
                    BasicText("取消单模型聚焦", style = type(13, 450, c.soft, leading = 1.45f))
                }
            }
        }
        running.forEachIndexed { index, inst ->
            val laneColor = c.lanes[(inst.color - 1).mod(c.lanes.size)]
            val active = focusModelId == inst.id
            val summary = if (inst.isIdle()) {
                val vram = inst.vramBytes?.let { " · 显存 ${Words.gib(it)}" }.orEmpty()
                "空闲$vram"
            } else {
                val gen = inst.generation?.let { "${Words.tokens(it)} tok/s" } ?: "不可用"
                val vram = inst.vramBytes?.let { " · 显存 ${Words.gib(it)}" }.orEmpty()
                "$gen$vram"
            }
            Row(
                Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.spacedBy(4.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                MenuItem(
                    onClick = { onSelectFocus(if (active) null else inst.id) },
                    modifier = Modifier.weight(1f).k("menu.$index"),
                    selected = active,
                ) {
                    Box(Modifier.size(14.dp).background(laneColor, RoundedCornerShape(4.dp)))
                    Column(Modifier.weight(1f)) {
                        BasicText(inst.name.wrappable(), Modifier.k("menu.$index.name"), style = type(15, 600, c.ink))
                        BasicText(summary, Modifier.k("menu.$index.text"), style = type(13, 450, c.soft, leading = 1.45f))
                    }
                    if (active) Icon(Glyph.CHECK, 16.dp, c.ink)
                }
                IconBtn(
                    glyph = Glyph.RIGHT,
                    label = "打开 ${inst.name} 详情",
                    onClick = { onOpenDetail(inst.id) },
                    size = 16.dp,
                    modifier = Modifier.k("menu.$index.open"),
                )
            }
        }
    }
}
