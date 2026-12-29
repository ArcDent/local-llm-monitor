package llmon.app.ui.theme

import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.asPaddingValues
import androidx.compose.foundation.layout.systemBars
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.Immutable
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.unit.Dp
import java.time.Clock

@Immutable
class Colors private constructor(dark: Boolean) {
    val page = if (dark) Color(0xFF1B1632) else Color(0xFFF2F4F8)
    val surface = if (dark) Color(0xFF231E3E) else Color(0xFFFAFBFE)
    val well = if (dark) Color(0xFF141028) else Color(0xFFE9EDF5)
    val surfaceElevated = if (dark) Color(0xFF252042) else Color(0xFFFFFFFF)
    val wash = if (dark) Color(0x0EEDF0F8) else Color(0x0B151B2B)
    val selectedBg = if (dark) Color(0x1FA79CFF) else Color(0x133D4CD6)
    val ink = if (dark) Color(0xFFEDF0F8) else Color(0xFF151B2B)
    val soft = if (dark) Color(0xFF9BA6C2) else Color(0xFF4E5A75)
    val muted = if (dark) Color(0xFF8994B2) else Color(0xFF5C6882)
    val line = if (dark) Color(0xFF31304B) else Color(0xFFD5DCE8)
    val frame = if (dark) Color(0xFF474363) else Color(0xFFBDC8DB)
    val controlLine = if (dark) Color(0xFF7C7D9F) else Color(0xFF727E98)
    val controlHover = if (dark) Color(0xFF9BA6C2) else Color(0xFF4E5A75)
    val focus = if (dark) Color(0xFFA79CFF) else Color(0xFF3D4CD6)
    val accent = if (dark) Color(0xFFA79CFF) else Color(0xFF3D4CD6)
    val onPrimary = if (dark) Color(0xFF1B1632) else Color(0xFFF2F4F8)
    val onDanger = if (dark) Color(0xFF1B1632) else Color(0xFFFFFFFF)
    val onAccent = if (dark) Color(0xFF151129) else Color(0xFFFFFFFF)
    val good = if (dark) Color(0xFF5BD6A3) else Color(0xFF0F7650)
    val goodFg = if (dark) Color(0xFF5BD6A3) else Color(0xFF0F6D4B)
    val warn = if (dark) Color(0xFFF5BE58) else Color(0xFF9A5800)
    val warnFg = if (dark) Color(0xFFF5BE58) else Color(0xFF8C5000)
    val bad = if (dark) Color(0xFFFF7B89) else Color(0xFFC41E3A)
    val badFg = if (dark) Color(0xFFFF7B89) else Color(0xFFB51A35)
    val badgeNeutralBg = if (dark) Color(0xFF2B2648) else Color(0xFFE7ECF4)
    val badgeAccentBg = if (dark) Color(0xFF2C274C) else Color(0xFFEDEFFB)
    val badgeGoodBg = if (dark) Color(0xFF272B45) else Color(0xFFEAF2F2)
    val badgeWarnBg = if (dark) Color(0xFF322940) else Color(0xFFF3F0EC)
    val badgeBadBg = if (dark) Color(0xFF322543) else Color(0xFFF6ECF0)
    val bannerNeutralBg = well
    val bannerAccentBg = if (dark) Color(0xFF221D3C) else Color(0xFFE9ECF6)
    val bannerGoodBg = if (dark) Color(0xFF1E2038) else Color(0xFFE7F0F0)
    val bannerBadBg = if (dark) Color(0xFF261B36) else Color(0xFFEFEAF0)
    val bannerWarnBg = if (dark) Color(0xFF261E34) else Color(0xFFEEECEB)
    val backdrop = if (dark) Color(0xA8080612) else Color(0x61111727)
    val turn = if (dark) Color(0xFFEDF0F8) else Color(0xFF151B2B)
    val lanes = if (dark) listOf(
        Color(0xFF00B4FF), Color(0xFFF59B64), Color(0xFF41B9A5), Color(0xFFC3AA37),
        Color(0xFFC8BEFF), Color(0xFFFAA0D2), Color(0xFF5FD7F5), Color(0xFFBED232),
        Color(0xFFDC78E1), Color(0xFF7391E1), Color(0xFF69D282), Color(0xFFB4916E),
    ) else listOf(
        Color(0xFF006ECD), Color(0xFF8C3700), Color(0xFF005F5A), Color(0xFF6E6941),
        Color(0xFF7D50D2), Color(0xFF7D325F), Color(0xFF007891), Color(0xFF3C5F00),
        Color(0xFF9B37A0), Color(0xFF2D4696), Color(0xFF008205), Color(0xFF5A4628),
    )

    companion object {
        val light = Colors(false)
        val dark = Colors(true)
    }
}

fun Colors.named(token: String): Color = when (token) {
    "page" -> page
    "surface" -> surface
    "well" -> well
    "surface-elevated" -> surfaceElevated
    "wash" -> wash
    "selected-bg" -> selectedBg
    "ink" -> ink
    "soft" -> soft
    "muted" -> muted
    "line" -> line
    "frame" -> frame
    "control-line" -> controlLine
    "control-hover" -> controlHover
    "focus" -> focus
    "accent" -> accent
    "on-primary" -> onPrimary
    "on-danger" -> onDanger
    "on-accent" -> onAccent
    "good" -> good
    "good-fg" -> goodFg
    "warn" -> warn
    "warn-fg" -> warnFg
    "bad" -> bad
    "bad-fg" -> badFg
    "badge-neutral-bg" -> badgeNeutralBg
    "badge-accent-bg" -> badgeAccentBg
    "badge-good-bg" -> badgeGoodBg
    "badge-warn-bg" -> badgeWarnBg
    "badge-bad-bg" -> badgeBadBg
    "banner-neutral-bg" -> bannerNeutralBg
    "banner-accent-bg" -> bannerAccentBg
    "banner-good-bg" -> bannerGoodBg
    "banner-bad-bg" -> bannerBadBg
    "banner-warn-bg" -> bannerWarnBg
    "backdrop" -> backdrop
    "turn" -> turn
    else -> lanes[token.removePrefix("c").toInt() - 1]
}

data class Insets(val top: Dp, val bottom: Dp)

val LocalColors = staticCompositionLocalOf { Colors.light }
val LocalInsets = staticCompositionLocalOf<Insets> { error("LlmonTheme") }
val LocalClock = staticCompositionLocalOf { Clock.systemDefaultZone() }

@Composable
fun LlmonTheme(dark: Boolean, content: @Composable () -> Unit) {
    val bars = WindowInsets.systemBars.asPaddingValues()
    CompositionLocalProvider(
        LocalColors provides if (dark) Colors.dark else Colors.light,
        LocalInsets provides Insets(bars.calculateTopPadding(), bars.calculateBottomPadding()),
        content = content,
    )
}

/** 两端都是 sRGB；直接插值编码通道，不经过其他色彩空间。 */
fun srgbLerp(a: Color, b: Color, t: Float): Color {
    val p = t.coerceIn(0f, 1f)
    fun channel(x: Float, y: Float) = x * (1f - p) + y * p
    return Color(channel(a.red, b.red), channel(a.green, b.green), channel(a.blue, b.blue), channel(a.alpha, b.alpha))
}

/** alpha 是最终覆盖率，如 srgbMixOver(c.surface, c.wash, c.wash.alpha)。 */
fun srgbMixOver(base: Color, overlay: Color, alpha: Float): Color =
    srgbLerp(base, overlay.copy(alpha = 1f), alpha)
