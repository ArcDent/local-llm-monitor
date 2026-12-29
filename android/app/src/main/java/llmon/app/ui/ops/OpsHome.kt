package llmon.app.ui.ops

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicText
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.geometry.Rect
import androidx.compose.ui.unit.dp
import kotlin.math.roundToInt
import llmon.app.core.Scope
import llmon.app.ui.Action
import llmon.app.ui.AppState
import llmon.app.ui.Sub
import llmon.app.ui.board.LostSection
import llmon.app.ui.board.MachineHead
import llmon.app.ui.board.isOffline
import llmon.app.ui.board.woes
import llmon.app.ui.draw.Pour
import llmon.app.ui.frame.LocalNav
import llmon.app.ui.frame.Page
import llmon.app.ui.frame.PageColumn
import llmon.app.ui.frame.anchor
import llmon.app.ui.k
import llmon.app.ui.parts.*
import llmon.app.ui.theme.*

@Composable
fun OpsHomePage(state: AppState, send: (Action) -> Unit) {
    val nav = LocalNav.current
    val machine = state.machine
    PageColumn(Page.Ops, onRefresh = { send(Action.Retry) }) {
        if (machine == null) return@PageColumn
        val c = LocalColors.current
        val full = machine.scope == Scope.FULL
        val late = machine.isOffline()

        MachineHead(
            machine = machine,
            many = state.machines.size > 1,
            onOpenMachines = { nav.machinesMenu(true) },
        )
        if (machine.loading && machine.woes().isEmpty()) {
            BasicText(
                "正在连接 ${machine.name}",
                Modifier.padding(vertical = 48.dp).k("empty.0"),
                style = type(14, 450, c.soft),
            )
            return@PageColumn
        }
        LostSection(machine, onShowAddrs = { nav.openSub(Sub.MachinePage(machine.id)) }, send = send, showCheckLag = false)

        if (!full) {
            PermGate(
                machineId = machine.id,
                title = "部分管理功能受限",
                desc = "当前密钥可查看统一端口、已登记框架与后台任务；开启生产和修改配置需要完全权限。",
                send = send,
            )
        } else {
            var launchFrom by remember { mutableStateOf<Rect?>(null) }
            var prepareFrom by remember { mutableStateOf<Rect?>(null) }
            Row(
                Modifier.fillMaxWidth().padding(top = 12.dp).anchor(),
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                Btn(
                    "开启生产",
                    BtnKind.MAIN,
                    onClick = { nav.openSub(Sub.Launch, launchFrom) },
                    enabled = !late,
                    modifier = Modifier.weight(1f).trackBounds { launchFrom = it }.k("ops.quick.0"),
                )
                Btn(
                    "准备新模型",
                    BtnKind.NORMAL,
                    onClick = { nav.openStrata(prepareFrom) },
                    enabled = !late,
                    modifier = Modifier.weight(1f).trackBounds { prepareFrom = it }.k("ops.quick.1"),
                )
            }
        }

        val activeTasks = machine.tasks.filter { it.isActive }
        Held(activeTasks.firstOrNull()) { first ->
            Swap(first, key = { it.id }) { task ->
                val press = rememberPressProgress(survivesClick = false, targetKey = task.id)
                var bounds by remember { mutableStateOf<Rect?>(null) }
                val shape = RoundedCornerShape(10.dp)
                Column(Modifier.fillMaxWidth().padding(top = 12.dp, bottom = 14.dp).heightIn(min = 76.dp)
                    .trackBounds { bounds = it }.clip(shape).background(c.surface).border(1.dp, c.frame, shape)
                    .rowPress(press) { nav.openSub(Sub.Tasks, bounds) }.k("task.strip").padding(12.dp)) {
                    Row(Modifier.fillMaxWidth(), Arrangement.spacedBy(6.dp), Alignment.CenterVertically) {
                        Spacer(Modifier.size(3.dp, 18.dp).background(c.accent))
                        val count = if (activeTasks.size > 1) " · ${activeTasks.size} 项" else ""
                        BasicText("后台任务$count", Modifier.weight(1f), style = type(14, 600))
                        Icon(Glyph.RIGHT, color = c.soft)
                    }
                    BasicText(task.title.wrappable(), Modifier.k("task.strip.title"), style = type())
                    if (task.step.isNotEmpty()) BasicText(task.step, Modifier.k("task.strip.step"), style = type(13, 450, c.soft))
                    if (task.totalBytes > 0L) {
                        val ratio = (task.doneBytes.toFloat() / task.totalBytes).coerceIn(0f, 1f)
                        Row(Modifier.fillMaxWidth(), Arrangement.spacedBy(8.dp), Alignment.CenterVertically) {
                            Pour(ratio, false, task.title, Modifier.weight(1f).height(16.dp).k("task.strip.pour"))
                            BasicText("${(ratio * 100).roundToInt()}%", Modifier.k("task.strip.pct"), style = type(13, 500, c.soft))
                        }
                    }
                }
            }
        }

        val forward = machine.forward ?: state.ops.forward
        val forwardRight = when {
            forward == null -> "查看"
            forward.outdated -> "需重启"
            forward.enabled -> forward.listen.ifEmpty { "已开启" }
            else -> "未开启"
        }
        val forwardTone = if (forward?.outdated == true) Tone.WARN else null
        val autoCount = machine.instances.count { it.autostart }
        val failedCount = machine.tasks.count { it.isFailed }
        val tasksRight = when {
            activeTasks.isNotEmpty() -> "${activeTasks.size} 项进行中"
            failedCount > 0 -> "$failedCount 项失败"
            machine.tasks.isNotEmpty() -> "最近 ${machine.tasks.size} 条"
            else -> "暂无"
        }
        val tasksTone = if (activeTasks.isEmpty() && failedCount > 0) Tone.BAD else null

        Column(Modifier.fillMaxWidth().anchor()) {
            if (!full) OpsGoRow(
                id = "row.launch",
                name = "开启生产",
                right = "需完全权限",
                topDivider = false,
                onClick = { nav.openSub(Sub.Launch, it) },
            )
            SectionCap("服务与资源")
            OpsGoRow(
                id = "row.entry",
                name = "统一端口",
                right = forwardRight,
                tone = forwardTone,
                topDivider = false,
                onClick = { nav.openSub(Sub.Forward, it) },
            )
            OpsGoRow(
                id = "row.models",
                name = "模型与目录",
                right = when {
                    !full -> "需完全权限"
                    state.ops.models != null && state.ops.modelDirs != null ->
                        "${state.ops.models.models.size} 个权重 · ${state.ops.modelDirs.dirs.size} 个目录"
                    else -> "权重与 Strata"
                },
                topDivider = true,
                onClick = { nav.openSub(Sub.Models(), it) },
            )
            OpsGoRow(
                id = "row.frameworks",
                name = "框架版本",
                right = if (state.ops.frameworks.isEmpty()) "查看已登记" else "${state.ops.frameworks.size} 个已登记",
                topDivider = true,
                onClick = { nav.openSub(Sub.Frameworks(), it) },
            )
        }

        Column(Modifier.fillMaxWidth().anchor()) {
            SectionCap("运维与任务")
            OpsGoRow(
                id = "row.tasks",
                name = "后台任务",
                right = tasksRight,
                tone = tasksTone,
                topDivider = false,
                onClick = { nav.openSub(Sub.Tasks, it) },
            )
            OpsGoRow(
                id = "row.takeover",
                name = "接管已有服务",
                right = when {
                    !full -> "需完全权限"
                    state.ops.services.isEmpty() -> "查看服务"
                    else -> "发现 ${state.ops.services.count { it.eligible }} 个可接管"
                },
                topDivider = true,
                onClick = { nav.openSub(Sub.Takeover, it) },
            )
            OpsGoRow(
                id = "row.autostart",
                name = "开机自启顺序",
                right = if (full) "$autoCount 个自启" else "需完全权限",
                topDivider = true,
                onClick = { nav.openSub(Sub.Autostart, it) },
            )
        }
    }
}
