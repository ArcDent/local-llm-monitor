package llmon.app.ui.theme

import androidx.compose.runtime.Composable
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.text.PlatformTextStyle
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.Font
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontVariation
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.LineHeightStyle
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.em
import llmon.app.R

private val registeredWeights = listOf(240, 340, 360, 400, 450, 480, 500, 550, 600)

private val hanken = FontFamily(registeredWeights.map {
    Font(R.font.hanken, FontWeight(it), variationSettings = FontVariation.Settings(FontVariation.weight(it)))
})

@Composable
fun type(size: Number = 14, weight: Int = 450, color: Color = LocalColors.current.ink,
         leading: Float = 1.571f): TextStyle = with(LocalDensity.current) {
    // 先线性放大，再反算 sp，避免系统把大字和小字放大不同的倍数。
    val height = size.toFloat() * fontScale
    val snapped = registeredWeights.minBy { kotlin.math.abs(it - weight) }
    TextStyle(
        color = color, fontFamily = hanken, fontWeight = FontWeight(snapped),
        fontSize = height.dp.toSp(), lineHeight = leading.em,
        fontFeatureSettings = "tnum", platformStyle = PlatformTextStyle(includeFontPadding = false),
        // 系统中文字体的默认行框比标题高，首尾按同一个行高排，避免把下一行挤下去。
        lineHeightStyle = LineHeightStyle(
            LineHeightStyle.Alignment.Center,
            if (leading <= 1.4f) LineHeightStyle.Trim.Both else LineHeightStyle.Trim.None,
            LineHeightStyle.Mode.Tight,
        ),
    )
}

private val breaks = Regex("(?<=[A-Za-z0-9])-|-(?![0-9])")

/**
 * 安卓不在连字符后面换行，网页会。补一个看不见的断点，长名字就不会从单词中间断开。
 * 「机-2026」这种前面不是英文数字、后面是数字的，网页当成负号，不断开。
 */
fun String.wrappable(): String = replace(breaks, "-\u200B")

/** 样式稿的行高按放大后的整 dp 向上取整，窄行高沿用中文字体的首尾裁切。 */
@Composable
fun lineType(size: Int, line: Int, weight: Int = 450, color: Color = LocalColors.current.ink): TextStyle =
    with(LocalDensity.current) {
        type(size, weight, color, line.toFloat() / size).copy(lineHeight = (kotlin.math.ceil(line * fontScale) / (size * fontScale)).em)
    }
