package llmon.app.ui.parts

import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.core.tween
import androidx.compose.foundation.*
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.interaction.collectIsFocusedAsState
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicText
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.drawWithContent
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.semantics.*
import androidx.compose.ui.state.ToggleableState
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.text.input.VisualTransformation
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import llmon.app.ui.frame.TURN
import llmon.app.ui.frame.speedScale
import llmon.app.ui.theme.*

enum class BtnKind { MAIN, NORMAL, DANGER, CONFIRM_DANGER, CONFIRM_WARN }
enum class Tone { WARN, BAD }

internal val LocalElevated = staticCompositionLocalOf { false }

private fun Colors.fill(kind: BtnKind, enabled: Boolean, normal: Color = ink.copy(alpha = 0f)): Pair<Color, Color> = when {
    !enabled -> well to muted
    kind == BtnKind.MAIN -> ink to onPrimary
    kind == BtnKind.DANGER -> badgeBadBg to badFg
    kind == BtnKind.CONFIRM_DANGER -> bad to onDanger
    kind == BtnKind.CONFIRM_WARN -> srgbLerp(surfaceElevated, warn, .2f) to warnFg
    else -> normal to accent
}

private fun Colors.pressInk(kind: BtnKind) = when (kind) {
    BtnKind.MAIN -> page
    BtnKind.DANGER -> bad
    BtnKind.CONFIRM_WARN -> warn
    else -> ink
}

private val BtnKind.pressAmount get() = when (this) {
    BtnKind.NORMAL -> .06f
    BtnKind.MAIN -> .18f
    else -> .12f
}

@Composable
private fun ButtonIcon(glyph: Glyph?, busy: Boolean, color: Color) {
    val size = if (glyph == null) 14.dp else 16.dp
    if (busy) TryingRing(true, size, color) else if (glyph != null) Icon(glyph, size, color)
}

@Composable
fun Pill(text: String, main: Boolean = false, onClick: () -> Unit, modifier: Modifier = Modifier,
         textModifier: Modifier = Modifier, enabled: Boolean = true, survivesClick: Boolean = false,
         immediate: Boolean = false, glyph: Glyph? = null, targetKey: Any? = Unit,
         danger: Boolean = false, busy: Boolean = false, expanded: Boolean? = null) {
    val c = LocalColors.current
    val press = rememberPressProgress(enabled && !busy, survivesClick, immediate, targetKey = targetKey)
    val kind = if (danger) BtnKind.DANGER else if (main) BtnKind.MAIN else BtnKind.NORMAL
    val (base, color) = c.fill(kind, press.enabled, if (LocalElevated.current) c.badgeAccentBg else c.ink.copy(alpha = 0f))
    // 没有原图标时，转圈和间隔从两边内距各借一半，不把旁边的按钮挤走。
    val inset = if (busy && glyph == null && expanded == null) 4.5.dp else 14.dp
    val button = if (expanded == null) modifier else modifier.semantics { stateDescription = if (expanded) "已展开" else "已收起" }
    Box(button.sizeIn(44.dp, 44.dp).pressFeedback(press, onClick = onClick), contentAlignment = Alignment.Center) {
        Row(textModifier.sizeIn(44.dp, 36.dp)
            .pressFill(press, base, c.pressInk(kind), kind.pressAmount, 99.dp).padding(inset, 4.dp),
            Arrangement.spacedBy(5.dp, Alignment.CenterHorizontally), Alignment.CenterVertically) {
            ButtonIcon(glyph, busy && expanded == null, color)
            BasicText(text, style = lineType(13, 18, 600, color))
            if (expanded != null) {
                if (busy) TryingRing(true, 16.dp, color) else FoldArrow(expanded, color)
            }
        }
    }
}

@Composable
fun Btn(text: String, kind: BtnKind = BtnKind.NORMAL, onClick: () -> Unit, enabled: Boolean = true,
        small: Boolean = false, wide: Boolean = false, modifier: Modifier = Modifier,
        immediate: Boolean = false, asked: Boolean = false, busy: Boolean = false, glyph: Glyph? = null, onPage: Boolean = false) {
    val c = LocalColors.current
    val press = rememberPressProgress(enabled && !busy, survivesClick = false, immediate = immediate)
    val face = if (!asked) kind else if (kind == BtnKind.DANGER) BtnKind.CONFIRM_DANGER else BtnKind.CONFIRM_WARN
    val (base, color) = c.fill(face, press.enabled, if (onPage) srgbLerp(c.page, c.accent, .13f) else c.ink.copy(alpha = 0f))
    val inset = (if (small) 10.dp else 20.dp) - if (busy && glyph == null) 10.dp else 0.dp
    Row((if (wide) modifier.fillMaxWidth() else modifier).sizeIn(48.dp, 48.dp)
        .pressFeedback(press, onClick = onClick)
        .pressFill(press, base, c.pressInk(kind), kind.pressAmount, 99.dp)
        .padding(inset, 5.dp), Arrangement.spacedBy(6.dp, Alignment.CenterHorizontally),
        Alignment.CenterVertically) {
        ButtonIcon(glyph, busy, color)
        BasicText(text, style = lineType(15, 22, 600, color).copy(textAlign = TextAlign.Center))
    }
}

@Composable
fun IconBtn(glyph: Glyph, label: String, onClick: () -> Unit, enabled: Boolean = true,
            modifier: Modifier = Modifier, asked: Boolean = false, filled: Boolean = false, busy: Boolean = false,
            bare: Boolean = filled) {
    val c = LocalColors.current
    val press = rememberPressProgress(enabled && !busy, survivesClick = false)
    val danger = glyph == Glyph.STOP
    val (base, color) = when {
        // bare 的按钮禁用时也没有底，只剩变淡的图标。
        !press.enabled && bare -> Color.Transparent to c.muted
        !press.enabled -> c.well to c.muted
        asked -> c.fill(if (danger) BtnKind.CONFIRM_DANGER else BtnKind.CONFIRM_WARN, true)
        danger -> c.badgeBadBg to c.badFg
        else -> c.ink.copy(alpha = if (filled) .08f else 0f) to c.ink
    }
    Box(modifier.size(44.dp).semantics { contentDescription = label }.pressFeedback(press, onClick = onClick),
        contentAlignment = Alignment.Center) {
        Box(Modifier.size(36.dp).pressFill(press, base, if (danger) c.bad else c.ink, if (danger) .12f else .06f, 99.dp)
            .then(if (asked && !danger && press.enabled) Modifier.border(1.5.dp, c.warn, CircleShape) else Modifier),
            Alignment.Center) { ButtonIcon(glyph, busy, color) }
    }
}

@Composable
fun Choice(text: String, selected: Boolean, onClick: () -> Unit,
           enabled: Boolean = true, check: Boolean = false, tag: String = "") {
    val c = LocalColors.current
    val press = rememberPressProgress(enabled, targetKey = text)
    val q by markProgress(selected, enabled)
    val shape = RoundedCornerShape(12.dp)
    Box(Modifier.tagged(tag).sizeIn(44.dp, 44.dp).semantics {
        if (check) toggleableState = ToggleableState(selected) else this.selected = selected
    }.pressFeedback(press, if (check) Role.Checkbox else Role.RadioButton, onClick), Alignment.Center) {
        Row(Modifier.sizeIn(44.dp, 40.dp).then(ControlFace(shape, fill = {
            if (enabled) c.ink.copy(alpha = .06f * press.value) else c.well
        }, line = { if (enabled) srgbLerp(c.controlLine, c.accent, q) else c.frame }, width = { (1 + q).dp }))
            .padding(if (check) 10.dp else 13.dp, 4.dp, 13.dp, 4.dp),
            Arrangement.spacedBy(5.dp), Alignment.CenterVertically) {
            if (check) CheckboxMark(selected, enabled, Modifier.tagged(tag, ".check"))
            BasicText(text, style = lineType(13, 18, 500, if (enabled) c.ink else c.muted))
        }
    }
}

@Composable
fun Field(label: String, value: String, onChange: (String) -> Unit, error: String = "",
          password: Boolean = false, placeholder: String = "", modifier: Modifier = Modifier,
          labelModifier: Modifier = Modifier) {
    val c = LocalColors.current
    val source = remember { MutableInteractionSource() }
    val focused by source.collectIsFocusedAsState()
    val shape = RoundedCornerShape(12.dp)
    val style = lineType(15, 22, color = if (value.isEmpty()) c.muted else c.ink)
    Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
        BasicText(label, labelModifier, style = lineType(13, 18, color = c.soft))
        BasicTextField(value, onChange, modifier.fillMaxWidth().heightIn(min = 52.dp)
            .semantics { contentDescription = label; if (error.isNotEmpty()) error(error) }
            .drawWithContent {
                drawContent()
                if (focused) drawRoundRect(c.focus, cornerRadius = CornerRadius(12.dp.toPx()), style = Stroke(2.dp.toPx()))
            }.background(c.surface, shape).border(1.dp, if (error.isEmpty()) c.controlLine else c.bad, shape).padding(horizontal = 15.dp),
            singleLine = true, textStyle = style, interactionSource = source, cursorBrush = SolidColor(c.ink),
            keyboardOptions = KeyboardOptions(autoCorrectEnabled = false,
                keyboardType = if (password) KeyboardType.Password else KeyboardType.Uri),
            visualTransformation = if (password) PasswordVisualTransformation() else VisualTransformation.None,
            decorationBox = { inner ->
                Box(contentAlignment = Alignment.CenterStart) {
                    if (value.isEmpty()) BasicText(placeholder, style = style)
                    inner()
                }
            })
        if (error.isNotEmpty()) Row(horizontalArrangement = Arrangement.spacedBy(6.dp), verticalAlignment = Alignment.CenterVertically) {
            Icon(Glyph.CROSS, 12.dp, c.badFg)
            BasicText(error, style = lineType(13, 20, color = c.badFg))
        }
    }
}

@Composable
private fun markProgress(selected: Boolean, enabled: Boolean, turn: Boolean = false): State<Float> {
    val goal = if (selected) 1f else 0f
    if (!enabled || rememberCoroutineScope().speedScale == 0f) return rememberUpdatedState(goal)
    return animateFloatAsState(goal, if (turn) tween(TURN, easing = FLOW) else tween(120, easing = TOUCH))
}

@Composable
fun RadioMark(selected: Boolean, enabled: Boolean = true, modifier: Modifier = Modifier) {
    val c = LocalColors.current
    val t by markProgress(selected, enabled)
    Box(modifier.size(20.dp).then(ControlFace(CircleShape, { if (enabled) Color.Transparent else c.well },
        { if (enabled) srgbLerp(c.controlLine, c.accent, t) else c.frame },
        { if (enabled) (1.5f + .5f * t).dp else 1.dp })), Alignment.Center) {
        Box(Modifier.size(10.dp).graphicsLayer { scaleX = t; scaleY = t; alpha = t }
            .background(if (enabled) c.accent else c.muted, CircleShape))
    }
}

@Composable
fun CheckboxMark(checked: Boolean, enabled: Boolean = true, modifier: Modifier = Modifier) {
    val c = LocalColors.current
    val t by markProgress(checked, enabled)
    Box(modifier.size(18.dp).then(ControlFace(RoundedCornerShape(4.dp),
        { if (enabled) c.accent.copy(alpha = t) else c.well },
        { if (enabled) srgbLerp(c.controlLine, c.accent, t) else c.frame },
        { if (enabled) (1.5f + .5f * t).dp else 1.dp })), Alignment.Center) {
        Box(Modifier.graphicsLayer { alpha = t }) { Icon(Glyph.CHECK, 14.dp, if (enabled) c.onAccent else c.muted) }
    }
}

@Composable
fun SwitchTrack(on: Boolean, enabled: Boolean = true, modifier: Modifier = Modifier) {
    val c = LocalColors.current
    val t by markProgress(on, enabled, turn = true)
    Box(modifier.size(44.dp, 26.dp).then(ControlFace(CircleShape,
        { if (enabled) srgbLerp(c.well, c.accent, t) else c.well },
        { if (enabled) srgbLerp(c.controlLine, c.accent, t) else c.frame }))) {
        Box(Modifier.offset(4.dp, 4.dp).size(18.dp).graphicsLayer { translationX = 18.dp.toPx() * t }
            .then(ControlFace(CircleShape, { if (enabled) srgbLerp(c.controlLine, c.onAccent, t) else c.muted })))
    }
}

@Composable
internal fun FoldArrow(expanded: Boolean, color: Color) {
    val progress by markProgress(expanded, true, turn = true)
    Box(Modifier.graphicsLayer { rotationZ = 180f * progress }) { Icon(Glyph.DOWN, 16.dp, color) }
}

enum class StaticTone { NEUTRAL, ACCENT, GOOD, WARN, BAD }

@Composable
fun StaticBadge(text: String, tone: StaticTone = StaticTone.NEUTRAL, modifier: Modifier = Modifier) {
    val c = LocalColors.current
    val (bg, fg) = when (tone) {
        StaticTone.NEUTRAL -> c.badgeNeutralBg to c.ink
        StaticTone.ACCENT -> c.badgeAccentBg to c.accent
        StaticTone.GOOD -> c.badgeGoodBg to c.goodFg
        StaticTone.WARN -> c.badgeWarnBg to c.warnFg
        StaticTone.BAD -> c.badgeBadBg to c.badFg
    }
    Box(modifier.heightIn(min = 22.dp).background(bg, RoundedCornerShape(4.dp)).padding(7.dp, 2.dp), Alignment.Center) {
        BasicText(text, style = type(12, 600, fg, 1.5f))
    }
}

@Composable
fun Note(tone: Tone? = Tone.WARN, text: String, modifier: Modifier = Modifier,
         actions: (@Composable () -> Unit)? = null) {
    val c = LocalColors.current
    val (mark, tint, color) = when (tone) {
        Tone.WARN -> Triple(c.warn, c.bannerWarnBg, c.warnFg)
        Tone.BAD -> Triple(c.bad, c.bannerBadBg, c.badFg)
        null -> Triple(c.soft, c.surfaceElevated, c.ink)
    }
    val fill = Brush.horizontalGradient(0f to mark, .5f to mark, .5f to tint, 1f to tint,
        endX = with(LocalDensity.current) { 8.dp.toPx() })
    Column(modifier.fillMaxWidth().background(fill, RoundedCornerShape(18.dp)).padding(20.dp, 12.dp, 16.dp, 12.dp)) {
        BasicText(text.wrappable(), style = lineType(14, 22, color = color))
        if (actions != null) FlowRow(Modifier.padding(top = 4.dp), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            actions()
        }
    }
}
