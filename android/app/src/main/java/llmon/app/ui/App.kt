package llmon.app.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.text.BasicText
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.SideEffect
import androidx.compose.runtime.remember
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import llmon.app.core.Words
import llmon.app.ui.bind.Bind
import llmon.app.ui.board.BoardPage
import llmon.app.ui.board.MetricSheet
import llmon.app.ui.board.freshness
import llmon.app.ui.board.woes
import llmon.app.ui.detail.DetailPage
import llmon.app.ui.frame.Frame
import llmon.app.ui.frame.Nav
import llmon.app.ui.frame.Page
import llmon.app.ui.gpu.GpuPage
import llmon.app.ui.ops.*
import llmon.app.ui.parts.AnimatedPopMenu
import llmon.app.ui.parts.MenuItem
import llmon.app.ui.parts.LocalPopups
import llmon.app.ui.settings.MachinePage
import llmon.app.ui.settings.NoticePage
import llmon.app.ui.settings.SettingsPage
import llmon.app.ui.theme.*

@Composable
fun App(state: AppState, nav: Nav, send: (Action) -> Unit) {
    val c = LocalColors.current
    val owner = LocalOps.current as? NavigationOwner
    DisposableEffect(nav, owner) {
        owner?.visibleNav = nav
        onDispose { if (owner?.visibleNav === nav) owner.visibleNav = null }
    }
    // 解绑会先删数据，当前机器变化还会重置换页。等推理机器页退完才把这次变化交给 Frame。
    val last = remember(nav) { arrayOf(state) }
    val leaving = nav.turn?.top as? Page.MachinePage
    val shown = if (leaving != null && state.machines.none { it.id == leaving.machineId }) last[0] else state
    SideEffect { last[0] = shown }
    Box(Modifier.fillMaxSize().background(c.page)) {
        Frame(shown, nav, send) { page ->
            when (page) {
                Page.Dash -> BoardPage(state, send)
                Page.Ops -> OpsHomePage(state, send)
                is Page.OpsSub -> when (val sub = page.sub) {
                    Sub.Launch -> LaunchPage(state, send)
                    Sub.Forward -> ForwardPage(state, send)
                    is Sub.Models -> ModelsPage(sub.initialSegment, state, send)
                    is Sub.Frameworks -> FrameworksPage(sub.initialSegment, state, send)
                    Sub.Takeover -> TakeoverPage(state, send)
                    Sub.Autostart -> AutostartPage(state, send)
                    Sub.Tasks -> TasksPage(state, send)
                    is Sub.MachinePage, Sub.NoticePage -> Unit
                }
                Page.Gpus -> GpuPage(state, send)
                Page.Settings -> SettingsPage(state, send)
                is Page.Detail -> DetailPage(page.instanceId, state, send)
                is Page.MachinePage -> {
                    val target = shown.machines.find { it.id == page.machineId }
                    if (target != null) MachinePage(target, send)
                }
                Page.NoticePage -> NoticePage(state.prefs, state.noticesAllowed, send)
                Page.Bind -> (state.binding ?: nav.lastBinding)?.let { Bind(it, state, send) }
            }
        }
        CompositionLocalProvider(LocalPopups provides nav.popups) {
            MachinesMenu(nav.place.machinesMenu && state.machines.size > 1, state, nav, send)
            MetricSheet(nav.metricsOpen, state.prefs.metrics, nav::closeMetrics, send)
        }
    }
}

@Composable
private fun MachinesMenu(open: Boolean, state: AppState, nav: Nav, send: (Action) -> Unit) {
    val c = LocalColors.current
    val insets = LocalInsets.current
    val clock = LocalClock.current
    val now = clock.millis()
    AnimatedPopMenu(
        open = open,
        onDismiss = { nav.machinesMenu(false) },
        machines = true,
        modifier = Modifier.padding(top = insets.top + 54.dp).k("menu"),
    ) {
        state.machines.forEachIndexed { i, machine ->
            val current = i == state.current
            MenuItem(
                onClick = {
                    nav.machinesMenu(false)
                    if (!current) nav.protect { send(Action.ShowMachine(i)) }
                },
                modifier = Modifier.k("menu.$i"),
                selected = current,
            ) {
                Column(Modifier.weight(1f)) {
                    BasicText(machine.name.wrappable(), Modifier.k("menu.$i.name"), style = lineType(15, 22, 500, c.ink))
                    BasicText(
                        if (current) machine.freshness(clock.zone) else "${Words.ago(machine.checkedAt, now)}前检查",
                        Modifier.k("menu.$i.text"),
                        style = lineType(13, 20, color = c.soft),
                    )
                }
                val woe = machine.woes().firstOrNull()
                if (woe != null) {
                    BasicText(woe, Modifier.k("menu.$i.right"), style = type(14, 450, c.badFg))
                } else if (machine.alerts.isNotEmpty()) {
                    BasicText("${machine.alerts.size} 项异常", Modifier.k("menu.$i.right"), style = type(14, 450, c.badFg))
                } else if (!current) {
                    BasicText("正常", Modifier.k("menu.$i.right"), style = type(14, 450, c.soft))
                }
                if (current) Icon(Glyph.CHECK, 16.dp, c.accent)
            }
        }
    }
}
