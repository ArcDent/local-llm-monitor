package llmon.app.ui.ops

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
import androidx.compose.ui.geometry.Rect
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp
import kotlin.math.roundToInt
import llmon.app.core.Scope
import llmon.app.ui.Action
import llmon.app.ui.AppState
import llmon.app.ui.Sub
import llmon.app.ui.board.LostSection
import llmon.app.ui.board.MachineHead
import llmon.app.ui.board.isOffline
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
        var addrsOpen by remember(machine.id) { mutableStateOf(false) }
        val full = machine.scope == Scope.FULL
        val late = machine.isOffline()

        MachineHead(
            machine = machine,
            many = state.machines.size > 1,
            addrsOpen = addrsOpen,
            onToggleAddrs = { addrsOpen = !addrsOpen },
            onOpenMachines = { nav.machinesMenu(true) },
        )
        if (machine.loading) {
            BasicText(
                "正在连接 ${machine.name}",
                Modifier.padding(vertical = 48.dp).k("empty.0"),
                style = type(14, 450, c.soft),
            )
            return@PageColumn
        }
        LostSection(machine, onShowAddrs = { addrsOpen = true }, send = send, showCheckLag = false)

        if (!full) {
            PermGate(
                machineId = machine.id,
                title = "部分管理功能受限",
                desc = "当前密钥可查看统一端口、已登记框架与后台任务；开启生产和修改配置需要完全权限。",
                send = send,
            )
        } else {
            Row(
                Modifier.fillMaxWidth().padding(top = 12.dp).anchor(),
                horizontalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                Btn(
                    "开启生产",
                    BtnKind.MAIN,
                    onClick = { nav.openSub(Sub.Launch) },
                    enabled = !late,
                    modifier = Modifier.weight(1f).k("ops.quick.0"),
                )
                Btn(
                    "统一端口",
                    BtnKind.NORMAL,
                    onClick = { nav.openSub(Sub.Forward) },
                    modifier = Modifier.weight(1f).k("ops.quick.1"),
                )
            }
        }

        val activeTasks = machine.tasks.filter { it.isActive }
        if (activeTasks.isNotEmpty()) {
            val task = activeTasks.first()
            val ratio = if (task.totalBytes > 0L) (task.doneBytes.toFloat() / task.totalBytes).coerceIn(0f, 1f) else 0.5f
            val pct = if (task.totalBytes > 0L) "${(ratio * 100).roundToInt()}%" else ""
            val source = remember { MutableInteractionSource() }
            var stripBounds by remember { mutableStateOf<Rect?>(null) }
            Column(
                Modifier.fillMaxWidth().padding(top = 14.dp)
                    .trackBounds { stripBounds = it }
                    .clip(RoundedCornerShape(10.dp))
                    .background(c.surface)
                    .border(1.dp, c.line, RoundedCornerShape(10.dp))
                    .semantics { contentDescription = "进行中的后台任务：${task.title}" }
                    .clickable(source, null, role = Role.Button) { nav.openSub(Sub.Tasks, stripBounds) }
                    .padding(12.dp)
                    .k("task.strip"),
                verticalArrangement = Arrangement.spacedBy(4.dp),
            ) {
                Row(Modifier.fillMaxWidth(), Arrangement.SpaceBetween, Alignment.CenterVertically) {
                    BasicText(task.title.wrappable(), Modifier.weight(1f).k("task.strip.title"), style = type(14, 600, c.ink))
                    if (task.step.isNotEmpty()) {
                        BasicText(task.step, Modifier.k("task.strip.step"), style = type(12, 450, c.soft))
                    }
                }
                Row(Modifier.fillMaxWidth(), Arrangement.spacedBy(10.dp), Alignment.CenterVertically) {
                    Pour(
                        progress = ratio,
                        calm = task.totalBytes <= 0L,
                        label = task.title,
                        modifier = Modifier.weight(1f).k("task.strip.pour"),
                    )
                    if (pct.isNotEmpty()) {
                        BasicText(pct, Modifier.k("task.strip.pct"), style = type(13, 500, c.soft))
                    }
                }
            }
        }

        val forward = machine.forward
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
            SectionCap("服务与资源")
            OpsGoRow(
                id = "row.launch",
                name = "开启生产",
                right = if (full) "安排新实例" else "需完全权限",
                topDivider = false,
                onClick = { nav.openSub(Sub.Launch, it) },
            )
            OpsGoRow(
                id = "row.entry",
                name = "统一端口",
                right = forwardRight,
                tone = forwardTone,
                topDivider = true,
                onClick = { nav.openSub(Sub.Forward, it) },
            )
            OpsGoRow(
                id = "row.models",
                name = "模型与目录",
                right = if (full) "权重与 Strata" else "需完全权限",
                topDivider = true,
                onClick = { nav.openSub(Sub.Models(), it) },
            )
            OpsGoRow(
                id = "row.frameworks",
                name = "框架版本",
                right = "查看与安装",
                topDivider = true,
                onClick = { nav.openSub(Sub.Frameworks(), it) },
            )
        }

        Column(Modifier.fillMaxWidth().anchor()) {
            SectionCap("运维与任务")
            OpsGoRow(
                id = "row.takeover",
                name = "接管已有服务",
                right = if (full) "扫描转换" else "需完全权限",
                topDivider = false,
                onClick = { nav.openSub(Sub.Takeover, it) },
            )
            OpsGoRow(
                id = "row.autostart",
                name = "开机自启顺序",
                right = if (full) "$autoCount 个自启" else "需完全权限",
                topDivider = true,
                onClick = { nav.openSub(Sub.Autostart, it) },
            )
            OpsGoRow(
                id = "row.tasks",
                name = "后台任务",
                right = tasksRight,
                tone = tasksTone,
                topDivider = true,
                onClick = { nav.openSub(Sub.Tasks, it) },
            )
        }
    }
}
