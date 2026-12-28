package llmon.app.ui

import android.graphics.Color as AndroidColor
import androidx.activity.ComponentActivity
import androidx.activity.SystemBarStyle
import androidx.activity.compose.LocalActivity
import androidx.activity.compose.ReportDrawn
import androidx.activity.enableEdgeToEdge
import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.asPaddingValues
import androidx.compose.foundation.layout.navigationBars
import androidx.compose.foundation.layout.statusBars
import androidx.compose.runtime.*
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.repeatOnLifecycle
import java.time.Clock
import llmon.app.ui.frame.Nav
import llmon.app.ui.theme.*

/** 画面最外面一层，正式版和小样共用。软件看得见时才让 source 读数据。 */
@Composable
fun Host(source: Source, nav: Nav, clock: Clock = LocalClock.current, send: (Action) -> Unit = source::send) {
    val state by source.state.collectAsState()
    val dark = lookIsDark(state.prefs.look, isSystemInDarkTheme())
    val activity = LocalActivity.current as? ComponentActivity
    val owner = LocalLifecycleOwner.current

    LaunchedEffect(dark, activity) {
        val style = if (dark) SystemBarStyle.dark(AndroidColor.TRANSPARENT)
        else SystemBarStyle.light(AndroidColor.TRANSPARENT, AndroidColor.TRANSPARENT)
        activity?.enableEdgeToEdge(statusBarStyle = style, navigationBarStyle = style)
    }
    LaunchedEffect(owner, source) {
        owner.lifecycle.repeatOnLifecycle(Lifecycle.State.STARTED) { source.live() }
    }

    val insets = Insets(
        WindowInsets.statusBars.asPaddingValues().calculateTopPadding(),
        WindowInsets.navigationBars.asPaddingValues().calculateBottomPadding(),
    )
    LlmonTheme(dark) {
        CompositionLocalProvider(LocalClock provides clock, LocalInsets provides insets, LocalOps provides source.ops) {
            App(state, nav, send)
            ReportDrawn()
        }
    }
}
