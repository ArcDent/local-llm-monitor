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
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.semantics.*
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.text.input.VisualTransformation
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import llmon.app.ui.frame.speedScale
import llmon.app.ui.theme.*

enum class BtnKind { MAIN, NORMAL, DANGER, CONFIRM_DANGER, CONFIRM_WARN, QUIET }
enum class Tone { WARN, BAD }

internal fun Modifier.tap(source: MutableInteractionSource, enabled: Boolean, onClick: () -> Unit) =
    clickable(source, indication = null, enabled = enabled, role = Role.Button, onClick = onClick)

@Composable
private fun Modifier.buttonBox(kind: BtnKind, enabled: Boolean, p: Float, radius: Dp): Modifier {
    val c = LocalColors.current
    val shape = RoundedCornerShape(radius)
    if (!enabled) return background(c.well, shape).border(1.dp, c.frame, shape)
    if (kind == BtnKind.CONFIRM_DANGER || kind == BtnKind.CONFIRM_WARN) {
        val warn = kind == BtnKind.CONFIRM_WARN
        val tint = if (warn) c.warn else c.bad
        val fg = if (warn) c.warnFg else c.badFg
        val amount = if (warn) .11f else .10f
        val edge = srgbLerp(c.surfaceElevated, fg, .42f)
        return background(srgbLerp(c.surfaceElevated, tint, amount * (1 + p)), shape)
            .border(1.dp, srgbLerp(edge, fg, p), shape)
    }
    if (kind == BtnKind.QUIET) {
        return background(srgbMixOver(c.badgeNeutralBg, c.wash, c.wash.alpha * p), shape)
            .border(1.dp, srgbLerp(c.line, c.controlHover, p), shape)
    }
    if (kind == BtnKind.MAIN) {
        return background(c.ink, shape).drawBehind {
            if (p > 0f) {
                val inset = 3.dp.toPx()
                val corner = minOf(radius.toPx(), size.minDimension / 2) - inset
                drawRoundRect(c.onPrimary, Offset(inset, inset), Size(size.width - 2 * inset, size.height - 2 * inset),
                    CornerRadius(corner), alpha = p, style = Stroke(2.dp.toPx()))
            }
        }
    }
    val wash = srgbMixOver(c.surface, c.wash, c.wash.alpha)
    val line = if (kind == BtnKind.DANGER) c.badFg else srgbLerp(c.controlLine, c.controlHover, p)
    return background(srgbLerp(c.surface, wash, p), shape).border(1.dp, line, shape)
}

@Composable
fun Pill(text: String, main: Boolean = false, onClick: () -> Unit, modifier: Modifier = Modifier,
         textModifier: Modifier = Modifier, enabled: Boolean = true, survivesClick: Boolean = false,
         immediate: Boolean = false, glyph: Glyph? = null, targetKey: Any? = Unit) {
    val c = LocalColors.current
    val press = rememberPressProgress(enabled, survivesClick, immediate, targetKey = targetKey)
    val color = if (!enabled) c.soft else if (main) c.onPrimary else c.ink
    Box(modifier.sizeIn(44.dp, 44.dp).pressFeedback(press, onClick = onClick), contentAlignment = Alignment.Center) {
        Row(textModifier.heightIn(min = 34.dp)
            .buttonBox(if (main) BtnKind.MAIN else BtnKind.NORMAL, enabled, press.value, 99.dp).padding(13.dp, 4.dp),
            Arrangement.spacedBy(6.dp, Alignment.CenterHorizontally), Alignment.CenterVertically) {
            if (glyph != null) Icon(glyph, 16.dp, color)
            BasicText(text, style = type(13, 600, color, 18f / 13))
        }
    }
}

@Composable
fun Btn(text: String, kind: BtnKind = BtnKind.NORMAL, onClick: () -> Unit, enabled: Boolean = true,
        small: Boolean = false, wide: Boolean = false, modifier: Modifier = Modifier,
        survivesClick: Boolean = false, immediate: Boolean = false, capsule: Boolean = false, targetKey: Any? = Unit) {
    val c = LocalColors.current
    val press = rememberPressProgress(enabled, survivesClick, immediate, targetKey = targetKey)
    val color = if (!enabled) c.soft else when (kind) {
        BtnKind.MAIN -> c.onPrimary
        BtnKind.DANGER, BtnKind.CONFIRM_DANGER -> c.badFg
        BtnKind.CONFIRM_WARN -> c.warnFg
        BtnKind.NORMAL, BtnKind.QUIET -> c.ink
    }
    Box((if (wide) modifier.fillMaxWidth() else modifier).sizeIn(48.dp, 48.dp)
        .pressFeedback(press, onClick = onClick)
        .buttonBox(kind, enabled, press.value, if (capsule) 99.dp else 8.dp)
        .padding(if (small) 10.dp else 18.dp, 7.dp), contentAlignment = Alignment.Center) {
        BasicText(text, style = type(14, 600, color).copy(textAlign = TextAlign.Center))
    }
}

@Composable
fun IconBtn(glyph: Glyph, label: String, onClick: () -> Unit, enabled: Boolean = true,
            size: Dp = 16.dp, modifier: Modifier = Modifier, survivesClick: Boolean = false,
            immediate: Boolean = false, danger: Boolean = glyph == Glyph.STOP) {
    val c = LocalColors.current
    val press = rememberPressProgress(enabled, survivesClick, immediate)
    Box(modifier.size(44.dp).semantics { contentDescription = label }.pressFeedback(press, onClick = onClick),
        contentAlignment = Alignment.Center) {
        Box(Modifier.size(36.dp).buttonBox(BtnKind.NORMAL, enabled, press.value, 8.dp), Alignment.Center) {
            Icon(glyph, size, if (!enabled) c.soft else if (danger) c.badFg else c.ink)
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
    val shape = RoundedCornerShape(6.dp)
    val style = type(15, leading = 22f / 15)
    Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
        BasicText(label, labelModifier, style = type(13.5f, 500))
        BasicTextField(value, onChange, modifier.fillMaxWidth().heightIn(min = 48.dp)
            .semantics { contentDescription = label; if (error.isNotEmpty()) error(error) }
            .drawBehind {
                if (focused) drawRoundRect(c.focus, Offset(-3.dp.toPx(), -3.dp.toPx()),
                    Size(size.width + 6.dp.toPx(), size.height + 6.dp.toPx()),
                    CornerRadius(9.dp.toPx()), style = Stroke(2.dp.toPx()))
            }.background(c.surface, shape).border(1.dp, if (error.isEmpty()) c.controlLine else c.bad, shape).padding(horizontal = 13.dp),
            singleLine = true, textStyle = style, interactionSource = source, cursorBrush = SolidColor(c.ink),
            keyboardOptions = KeyboardOptions(autoCorrectEnabled = false,
                keyboardType = if (password) KeyboardType.Password else KeyboardType.Uri),
            visualTransformation = if (password) PasswordVisualTransformation() else VisualTransformation.None,
            decorationBox = { inner ->
                Box(contentAlignment = Alignment.CenterStart) {
                    if (value.isEmpty()) BasicText(placeholder, style = style.copy(color = c.muted))
                    inner()
                }
            })
        if (error.isNotEmpty()) Row(horizontalArrangement = Arrangement.spacedBy(6.dp), verticalAlignment = Alignment.CenterVertically) {
            Icon(Glyph.CROSS, 12.dp, c.badFg)
            BasicText(error, style = type(13.5f, color = c.badFg))
        }
    }
}

@Composable
private fun markProgress(selected: Boolean, enabled: Boolean): Float {
    val goal = if (selected) 1f else 0f
    if (!enabled || rememberCoroutineScope().speedScale == 0f) return goal
    return animateFloatAsState(goal, tween(120, easing = TOUCH)).value
}

@Composable
fun RadioMark(selected: Boolean, enabled: Boolean = true) {
    val c = LocalColors.current
    val t = markProgress(selected, enabled)
    Box(Modifier.size(18.dp).background(if (enabled) Color.Transparent else c.well, CircleShape)
        .border(if (enabled) (1.5f + .5f * t).dp else 1.dp,
            if (enabled) srgbLerp(c.controlLine, c.accent, t) else c.frame, CircleShape), Alignment.Center) {
        Box(Modifier.size(8.dp).alpha(t).background(if (enabled) c.accent else c.soft, CircleShape))
    }
}

@Composable
fun CheckboxMark(checked: Boolean, enabled: Boolean = true) {
    val c = LocalColors.current
    val t = markProgress(checked, enabled)
    val shape = RoundedCornerShape(4.dp)
    Box(Modifier.size(18.dp).background(if (enabled) c.accent.copy(alpha = t) else c.well, shape)
        .border(if (enabled) 1.5.dp else 1.dp, if (enabled) srgbLerp(c.controlLine, c.accent, t) else c.frame, shape),
        Alignment.Center) {
        Box(Modifier.alpha(t)) { Icon(Glyph.CHECK, color = if (enabled) c.onAccent else c.soft) }
    }
}

@Composable
fun SwitchTrack(on: Boolean, enabled: Boolean = true, modifier: Modifier = Modifier, immediate: Boolean = false) {
    val c = LocalColors.current
    val goal = if (on) 1f else 0f
    val t = if (!enabled || immediate || rememberCoroutineScope().speedScale == 0f) goal else animateFloatAsState(goal, tween(260, easing = FLOW)).value
    Box(modifier.size(38.dp, 22.dp)
        .background(if (enabled) srgbLerp(c.well, c.accent, t) else c.well, CircleShape)
        .border(1.dp, if (enabled) srgbLerp(c.controlLine, c.accent, t) else c.frame, CircleShape)) {
        Box(Modifier.offset((3 + 16 * t).dp, 3.dp).size(16.dp)
            .background(if (enabled) srgbLerp(c.ink, c.onAccent, t) else c.soft, CircleShape))
    }
}

@Composable
fun Toggle(on: Boolean, modifier: Modifier = Modifier) = SwitchTrack(on, modifier = modifier)

enum class StaticTone { NEUTRAL, ACCENT, GOOD, WARN, BAD }

@Composable
fun StaticBadge(text: String, tone: StaticTone = StaticTone.NEUTRAL) {
    val c = LocalColors.current
    val (bg, fg) = when (tone) {
        StaticTone.NEUTRAL -> c.badgeNeutralBg to c.ink
        StaticTone.ACCENT -> c.badgeAccentBg to c.accent
        StaticTone.GOOD -> c.badgeGoodBg to c.goodFg
        StaticTone.WARN -> c.badgeWarnBg to c.warnFg
        StaticTone.BAD -> c.badgeBadBg to c.badFg
    }
    Box(Modifier.heightIn(min = 22.dp).background(bg, RoundedCornerShape(4.dp)).padding(7.dp, 2.dp), Alignment.Center) {
        BasicText(text, style = type(12, 600, fg, 1.5f))
    }
}

@Composable
fun Note(tone: Tone = Tone.WARN, text: String, modifier: Modifier = Modifier,
         actions: (@Composable () -> Unit)? = null) {
    val c = LocalColors.current
    val color = if (tone == Tone.BAD) c.badFg else c.ink
    Column(modifier.fillMaxWidth().drawBehind {
        drawRoundRect(if (tone == Tone.BAD) c.bad else c.warn, Offset(0f, 14.dp.toPx()),
            Size(3.dp.toPx(), size.height - 30.dp.toPx()), CornerRadius(2.dp.toPx()))
    }.padding(start = 15.dp, top = 12.dp, bottom = 14.dp)) {
        BasicText(text.wrappable(), style = type(color = color))
        if (actions != null) FlowRow(Modifier.padding(top = 4.dp), horizontalArrangement = Arrangement.spacedBy(12.dp)) {
            actions()
        }
    }
}
