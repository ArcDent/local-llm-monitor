package llmon.app.ui.parts

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicText
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawWithContent
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.layout.Layout
import androidx.compose.ui.layout.layout
import androidx.compose.ui.semantics.*
import androidx.compose.ui.state.ToggleableState
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.unit.constrainHeight
import androidx.compose.ui.unit.dp
import llmon.app.ui.k
import llmon.app.ui.theme.*

val PageEdge = 16.dp
val GroupGap = 20.dp
internal fun Modifier.tagged(tag: String, suffix: String = "") = if (tag.isEmpty()) this else k(tag + suffix)

@Composable
fun Group(modifier: Modifier = Modifier, color: Color = LocalColors.current.surfaceElevated, tag: String = "",
          content: @Composable () -> Unit) {
    val shape = RoundedCornerShape(18.dp)
    CompositionLocalProvider(LocalElevated provides true) {
        GroupRows(modifier.tagged(tag).clip(shape).background(color, shape), content = content)
    }
}

/** 分隔线不占高度。用本帧实测高度跳过折到零的行，不依赖上一帧的位置回调。 */
@Composable
fun GroupRows(modifier: Modifier = Modifier, content: @Composable () -> Unit) {
    val line = LocalColors.current.line
    var dividers by remember { mutableStateOf(emptyList<Int>()) }
    Layout(content, modifier.fillMaxWidth().drawWithContent {
        drawContent()
        val inset = 16.dp.toPx()
        for (y in dividers) drawRect(line, Offset(inset, y.toFloat()), Size(size.width - inset * 2, 1.dp.toPx()))
    }) { items, limits ->
        val rows = items.map { it.measure(limits.copy(minHeight = 0)) }
        var height = 0
        dividers = buildList {
            for (row in rows) if (row.height > 0) {
                if (height > 0) add(height)
                height += row.height
            }
        }
        layout(limits.maxWidth, limits.constrainHeight(height)) {
            var y = 0
            for (row in rows) { row.place(0, y); y += row.height }
        }
    }
}

@Composable
fun SectionHead(title: String, action: (@Composable () -> Unit)? = null, modifier: Modifier = Modifier, tag: String = "") {
    Row(modifier.fillMaxWidth().heightIn(min = if (action == null) 32.dp else 44.dp)
        .padding(start = 4.dp, bottom = if (action == null) 4.dp else 0.dp),
        Arrangement.spacedBy(8.dp), Alignment.CenterVertically) {
        BasicText(title, Modifier.weight(1f).tagged(tag), style = lineType(13, 20, 500, LocalColors.current.soft))
        action?.invoke()
    }
}

@Composable
fun TitleHead(title: String, count: Int? = null, action: (@Composable () -> Unit)? = null,
              modifier: Modifier = Modifier, tag: String = "") {
    Row(modifier.fillMaxWidth().heightIn(min = 48.dp).padding(start = 4.dp),
        Arrangement.spacedBy(8.dp), Alignment.CenterVertically) {
        Row(Modifier.weight(1f), Arrangement.spacedBy(6.dp)) {
            BasicText(title, Modifier.alignByBaseline().tagged(tag, ".title"), style = lineType(17, 24, 600))
            if (count != null) BasicText("$count", Modifier.alignByBaseline().tagged(tag, ".count"),
                style = lineType(15, 24, color = LocalColors.current.soft))
        }
        action?.invoke()
    }
}

@Composable
private fun LinkRow(name: String, onClick: () -> Unit, tag: String, right: String, tone: Tone?,
                    modifier: Modifier, subtitle: String, open: Boolean?, enabled: Boolean = true) {
    val c = LocalColors.current
    val press = rememberPressProgress(enabled, survivesClick = open != null, targetKey = name)
    Row(modifier.fillMaxWidth().heightIn(min = 56.dp).tagged(tag)
        .pressFeedback(press, onClick = onClick).pressFill(press, if (enabled) c.ink.copy(alpha = 0f) else c.well, c.ink)
        .padding(16.dp, 8.dp), Arrangement.spacedBy(12.dp), Alignment.CenterVertically) {
        Column(Modifier.weight(1f)) {
            BasicText(name.wrappable(), Modifier.tagged(tag, ".name"), style = lineType(15, 22, 500, if (enabled) c.ink else c.muted))
            if (subtitle.isNotEmpty()) BasicText(subtitle, Modifier.tagged(tag, ".tag"), style = lineType(13, 20, color = c.soft))
        }
        if (right.isNotEmpty()) {
            val color = when (tone) { Tone.WARN -> c.warnFg; Tone.BAD -> c.badFg; else -> c.soft }
            BasicText(right.wrappable(), Modifier.layout { item, constraints ->
                val child = item.measure(constraints.copy(maxWidth = (constraints.maxWidth * .6f).toInt()))
                layout(child.width, child.height) { child.place(0, 0) }
            }.tagged(tag, ".right"), style = lineType(13, 18, color = color).copy(textAlign = TextAlign.End))
        }
        if (open == null) Icon(Glyph.RIGHT, 16.dp, c.soft) else FoldArrow(open, if (enabled) c.soft else c.muted)
    }
}

@Composable
fun GoRow(name: String, onClick: () -> Unit, tag: String = "", right: String = "", tone: Tone? = null,
          modifier: Modifier = Modifier, subtitle: String = "") =
    LinkRow(name, onClick, tag, right, tone, modifier, subtitle, null)

@Composable
fun MoreRow(name: String, open: Boolean, onToggle: () -> Unit, right: String = "", tag: String = "",
            modifier: Modifier = Modifier, subtitle: String = "", enabled: Boolean = true, content: @Composable () -> Unit) {
    LinkRow(name, onToggle, tag, right, null, modifier, subtitle, open, enabled)
    Fold(open, Modifier.fillMaxWidth(), content = content)
}

@Composable
private fun PickRow(name: String, on: Boolean, action: () -> Unit, role: Role, tag: String, enabled: Boolean,
                    modifier: Modifier, subtitle: String, badge: Pair<String, StaticTone>? = null) {
    val c = LocalColors.current
    val press = rememberPressProgress(enabled, targetKey = name)
    val check = role == Role.Checkbox
    Row(modifier.fillMaxWidth().heightIn(min = if (role == Role.Switch) 52.dp else 48.dp).tagged(tag)
        .semantics { if (role == Role.RadioButton) selected = on else toggleableState = ToggleableState(on) }
        .pressFeedback(press, role, action).pressFill(press, if (enabled) c.ink.copy(alpha = 0f) else c.well, c.ink)
        .then(if (check) Modifier else Modifier.padding(16.dp, 8.dp)),
        Arrangement.spacedBy(if (check) 10.dp else 12.dp), Alignment.CenterVertically) {
        if (check) CheckboxMark(on, enabled, Modifier.tagged(tag, ".check"))
        if (role == Role.RadioButton) RadioMark(on, enabled, Modifier.tagged(tag, ".dot"))
        Column(Modifier.weight(1f)) {
            val color = if (enabled) c.ink else c.muted
            BasicText(name, if (check) Modifier else Modifier.tagged(tag, ".name"), style = lineType(if (check) 14 else 15, 22, color = color))
            if (subtitle.isNotEmpty()) BasicText(subtitle, Modifier.tagged(tag, if (role == Role.RadioButton) ".desc.0" else ".tag"),
                style = lineType(13, 20, color = if (enabled) c.soft else c.muted))
        }
        if (role == Role.Switch) SwitchTrack(on, enabled, Modifier.tagged(tag, ".knob"))
        if (badge != null) StaticBadge(badge.first, badge.second, Modifier.tagged(tag, ".badge"))
    }
}

@Composable
fun SwitchRow(name: String, checked: Boolean, onToggle: () -> Unit, tag: String = "", enabled: Boolean = true,
              subtitle: String = "") =
    PickRow(name, checked, onToggle, Role.Switch, tag, enabled, Modifier, subtitle)

@Composable
fun CheckRow(name: String, on: Boolean, onToggle: () -> Unit, tag: String = "", enabled: Boolean = true,
             modifier: Modifier = Modifier) =
    PickRow(name, on, onToggle, Role.Checkbox, tag, enabled, modifier, "")

@Composable
fun RadioRow(name: String, selected: Boolean, onClick: () -> Unit, tag: String = "", enabled: Boolean = true,
             modifier: Modifier = Modifier, subtitle: String = "", badge: Pair<String, StaticTone>? = null) =
    PickRow(name, selected, onClick, Role.RadioButton, tag, enabled, modifier, subtitle, badge)

@Composable
fun NumCell(label: String, value: String?, unit: String = "", why: String = "", tag: String = "",
            color: Color = LocalColors.current.ink) {
    val c = LocalColors.current
    val small = lineType(12, 16, color = c.soft)
    Column(Modifier.padding(16.dp, 12.dp)) {
        BasicText(label, Modifier.tagged(tag, ".label"), style = lineType(13, 20, color = c.soft))
        if (value == null) BasicText("不可用", Modifier.tagged(tag), style = lineType(15, 24, 480, c.soft))
        else BasicText(buildAnnotatedString {
            append(value)
            if (unit.isNotEmpty()) withStyle(SpanStyle(c.soft, small.fontSize, FontWeight(450))) { append(" $unit") }
        }, Modifier.tagged(tag), style = lineType(20, 24, 480, color), softWrap = false)
        if (why.isNotEmpty()) BasicText(why, Modifier.padding(top = 2.dp).tagged(tag, ".why"), style = small)
    }
}

@Composable
fun CellGrid(columns: Int = 2, modifier: Modifier = Modifier, tag: String = "", content: @Composable () -> Unit) {
    val c = LocalColors.current
    val shape = RoundedCornerShape(18.dp)
    var heights by remember { mutableStateOf(emptyList<Int>()) }
    Layout(content, modifier.fillMaxWidth().tagged(tag).clip(shape).background(c.surfaceElevated, shape).drawWithContent {
        drawContent()
        val w = size.width / columns
        val inset = 14.dp.toPx()
        val stroke = 1.dp.toPx()
        for (i in 1 until columns) drawRect(c.line, Offset(w * i - stroke / 2, inset), Size(stroke, size.height - inset * 2))
        var y = 0f
        for (h in heights) {
            if (y > 0) for (i in 0 until columns) drawRect(c.line, Offset(w * i + inset, y), Size(w - inset * 2, stroke))
            y += h
        }
    }) { items, limits ->
        val width = limits.maxWidth / columns
        val rows = items.map { it.measure(limits.copy(minWidth = width, maxWidth = width, minHeight = 0)) }.chunked(columns)
        heights = rows.map { row -> row.maxOf { it.height } }
        layout(limits.maxWidth, limits.constrainHeight(heights.sum())) {
            var y = 0
            rows.forEachIndexed { i, row ->
                row.forEachIndexed { j, cell -> cell.place(j * width, y) }
                y += heights[i]
            }
        }
    }
}
