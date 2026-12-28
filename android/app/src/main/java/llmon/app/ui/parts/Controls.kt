package llmon.app.ui.parts

import androidx.compose.animation.core.CubicBezierEasing
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.core.tween
import androidx.compose.foundation.*
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.interaction.collectIsFocusedAsState
import androidx.compose.foundation.interaction.collectIsPressedAsState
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
import androidx.compose.ui.graphics.lerp
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.semantics.*
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.text.input.VisualTransformation
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import llmon.app.ui.theme.*

internal val flow = CubicBezierEasing(.32f, .16f, .24f, 1f)
private val LocalPillColor = compositionLocalOf { Color.Unspecified }

enum class BtnKind { MAIN, NORMAL, DANGER }
enum class Tone { WARN, BAD }

internal fun Modifier.tap(source: MutableInteractionSource, enabled: Boolean, onClick: () -> Unit) =
    clickable(source, indication = null, enabled = enabled, role = Role.Button, onClick = onClick)

@Composable
fun Pill(text: String, main: Boolean = false, onClick: () -> Unit, modifier: Modifier = Modifier,
         textModifier: Modifier = Modifier, enabled: Boolean = true) {
    val c = LocalColors.current
    val source = remember { MutableInteractionSource() }
    val pressed by source.collectIsPressedAsState()
    val fill = main && enabled
    val color = if (!enabled) c.soft else if (main) c.onPrimary else LocalPillColor.current.takeUnless { it == Color.Unspecified } ?: c.ink
    Box(modifier.sizeIn(44.dp, 44.dp).tap(source, enabled, onClick), contentAlignment = Alignment.Center) {
        val shape = RoundedCornerShape(99.dp)
        Box(textModifier.heightIn(min = 34.dp).alpha(if (fill && pressed) .88f else 1f)
            .background(if (fill) c.ink else if (pressed && enabled) c.wash else Color.Transparent, shape)
            .border(1.dp, if (!enabled) c.frame else if (main) c.ink else c.controlLine, shape).padding(14.dp, 6.dp),
            contentAlignment = Alignment.Center) {
            BasicText(text, style = type(13, 600, color, 1.35f))
        }
    }
}

@Composable
fun Btn(text: String, kind: BtnKind = BtnKind.NORMAL, onClick: () -> Unit, enabled: Boolean = true,
        small: Boolean = false, wide: Boolean = false, modifier: Modifier = Modifier) {
    val c = LocalColors.current
    val source = remember { MutableInteractionSource() }
    val pressed by source.collectIsPressedAsState()
    val main = enabled && kind == BtnKind.MAIN
    val danger = enabled && kind == BtnKind.DANGER
    val color = when { !enabled -> c.soft; main -> c.onPrimary; danger -> c.badFg; else -> c.ink }
    val line = when { !enabled -> c.frame; main -> c.ink; danger -> c.badFg; else -> c.controlLine }
    val shape = RoundedCornerShape(if (wide) 6.dp else 99.dp)
    Box((if (wide) modifier.fillMaxWidth() else modifier).sizeIn(44.dp, if (small) 44.dp else 48.dp)
        .tap(source, enabled, onClick).alpha(if (main && pressed) .88f else 1f)
        .background(if (main) c.ink else if (pressed && enabled) c.wash else Color.Transparent, shape)
        .border(1.dp, line, shape).padding(if (small) 17.dp else 21.dp, 7.dp),
        contentAlignment = Alignment.Center) {
        BasicText(text, style = type(14, 600, color).copy(textAlign = TextAlign.Center))
    }
}

@Composable
fun IconBtn(glyph: Glyph, label: String, onClick: () -> Unit, enabled: Boolean = true,
            size: Dp = 16.dp, modifier: Modifier = Modifier) {
    val c = LocalColors.current
    val source = remember { MutableInteractionSource() }
    val pressed by source.collectIsPressedAsState()
    Box(modifier.size(44.dp).semantics { contentDescription = label }.tap(source, enabled, onClick)
        .alpha(if (enabled) 1f else .4f).background(if (pressed) c.wash else Color.Transparent, CircleShape),
        contentAlignment = Alignment.Center) {
        Icon(glyph, size, if (pressed || glyph == Glyph.LEFT) c.ink else c.soft)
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
    val style = type(15)
    Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
        BasicText(label, labelModifier, style = type(13.5f, 500))
        BasicTextField(value, onChange, modifier.fillMaxWidth().heightIn(min = 48.dp)
            .semantics { contentDescription = label; if (error.isNotEmpty()) error(error) }
            .drawBehind {
                if (focused) drawRoundRect(c.focus, Offset(-3.dp.toPx(), -3.dp.toPx()),
                    Size(size.width + 6.dp.toPx(), size.height + 6.dp.toPx()),
                    CornerRadius(9.dp.toPx()), style = Stroke(2.dp.toPx()))
            }.background(c.surface, shape).border(1.dp, c.controlLine, shape).padding(horizontal = 13.dp),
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
fun Toggle(on: Boolean, modifier: Modifier = Modifier) {
    val c = LocalColors.current
    val t by animateFloatAsState(if (on) 1f else 0f, tween(260, easing = flow))
    val shape = RoundedCornerShape(99.dp)
    Box(modifier.size(38.dp, 22.dp)
        .background(lerp(c.well, c.accent, t), shape)
        .border(1.dp, lerp(c.controlLine, c.accent, t), shape)) {
        Box(Modifier.offset((3 + 16 * t).dp, 3.dp).size(16.dp)
            .background(lerp(c.ink, c.onAccent, t), CircleShape))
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
            CompositionLocalProvider(LocalPillColor provides color, content = actions)
        }
    }
}
