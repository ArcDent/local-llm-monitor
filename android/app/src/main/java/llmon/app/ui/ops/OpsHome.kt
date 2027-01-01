package llmon.app.ui.ops

import androidx.compose.foundation.layout.*
import androidx.compose.foundation.text.BasicText
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Rect
import androidx.compose.ui.layout.layout
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.launch
import llmon.app.core.Scope
import llmon.app.net.Reply
import llmon.app.ui.Action
import llmon.app.ui.AppState
import llmon.app.ui.LocalOps
import llmon.app.ui.Sub
import llmon.app.ui.bind.scanStep
import llmon.app.ui.board.LostSection
import llmon.app.ui.board.MachineHead
import llmon.app.ui.board.TaskLine
import llmon.app.ui.board.isOffline
import llmon.app.ui.board.woes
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
        val ops = LocalOps.current
        var frameworkCount by remember(machine.id) { mutableStateOf<Int?>(null) }
        var modelCount by remember(machine.id, full) { mutableStateOf<Int?>(null) }
        var eligibleCount by remember(machine.id, full) { mutableStateOf<Int?>(null) }
        // 框架和服务首次读取前也是空列表，不能直接当作零个。
        val activePage = nav.activation(Page.Ops)
        LaunchedEffect(machine.id, activePage, machine.isConnected(), machine.scope) {
            if (activePage == null || !machine.isConnected()) return@LaunchedEffect
            if (state.ops.frameworks.isEmpty()) launch {
                val result = ops.frameworks(machine.id)
                if (result is Reply.Ok) frameworkCount = result.value.size
            }
            if (full && state.ops.models == null) launch {
                val result = ops.models(machine.id)
                if (result is Reply.Ok) modelCount = result.value.models.size
            }
            if (full && state.ops.services.isEmpty()) launch {
                val result = ops.takeoverServices(machine.id)
                if (result is Reply.Ok) eligibleCount = result.value.count { it.eligible }
            }
        }
        MachineHead(machine, state.machines.size > 1) { nav.machinesMenu(true) }
        if (machine.loading && machine.woes().isEmpty()) {
            BasicText("正在连接 ${machine.name}", Modifier.padding(vertical = 48.dp).k("empty.0"), style = type(14, 450, c.soft))
            return@PageColumn
        }
        LostSection(machine, onShowAddrs = { nav.openSub(Sub.MachinePage(machine.id)) }, send = send, showCheckLag = false)
        if (full) {
            var launch by remember { mutableStateOf<Rect?>(null) }
            var prepare by remember { mutableStateOf<Rect?>(null) }
            FlowRow(Modifier.fillMaxWidth().padding(top = 8.dp).anchor("quick"),
                maxItemsInEachRow = if (LocalDensity.current.fontScale > 1.15f) 1 else 2,
                horizontalArrangement = Arrangement.spacedBy(10.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
                Btn("开启生产", BtnKind.MAIN, { nav.openSub(Sub.Launch, launch) }, enabled = !late, glyph = Glyph.PLUS,
                    small = true, modifier = Modifier.weight(1f).trackBounds { launch = it }.k("ops.quick.0"))
                Btn("准备新模型", onClick = { nav.openStrata(prepare) }, enabled = !late, onPage = true,
                    small = true, modifier = Modifier.weight(1f).trackBounds { prepare = it }.k("ops.quick.1"))
            }
        } else {
            val context = LocalContext.current
            Note(null, "现在的管理密钥是「${scopeName(machine.scope)}」，开启生产、改端口和管理模型需要「完全」权限。",
                Modifier.padding(top = 12.dp).anchor("quick").k("note.0")) {
                Pill("更换管理密钥", onClick = { send(Action.StartBinding(scanStep(context), rekey = machine.id)) },
                    modifier = Modifier.layout { child, limits ->
                        val pill = child.measure(limits)
                        layout(pill.width, pill.height - 6.dp.roundToPx()) { pill.place(0, 0) }
                    }.k("note.0.act.0"), textModifier = Modifier.k("note.0.act.0.text"))
            }
        }

        @Composable fun Link(id: String, label: String, sub: Sub, status: String, tone: Tone? = null) {
            var bounds by remember { mutableStateOf<Rect?>(null) }
            GoRow(label, { nav.openSub(sub, bounds) }, "row.$id", status, tone, Modifier.trackBounds { bounds = it })
        }
        val active = machine.tasks.filter { it.isActive }
        val failed = machine.tasks.any { it.isFailed }
        Group(Modifier.padding(top = 12.dp), tag = "group.0") {
            if (active.isEmpty()) {
                val status = when {
                    failed -> "有任务失败"
                    machine.tasks.isEmpty() -> "没有记录"
                    else -> "最近 ${machine.tasks.size} 条"
                }
                Link("tasks", "后台任务", Sub.Tasks, status, if (failed) Tone.BAD else null)
            } else Swap(active, key = { it.first().id }, immediate = late) { tasks ->
                TaskLine(tasks) { nav.openSub(Sub.Tasks, it) }
            }
        }
        val forward = machine.forward ?: state.ops.forward
        val entry = when {
            forward == null -> "未读取"
            !forward.enabled -> "未开启"
            forward.state == "waiting" -> "等待监听"
            forward.state == "error" -> "异常"
            forward.state == "starting" -> "启动中"
            forward.listen.isBlank() -> "已开启"
            else -> "监听中 · :${forward.listen.substringAfterLast(':')}"
        }
        Column(Modifier.padding(top = GroupGap).anchor("core")) {
            SectionHead("服务与资源", tag = "cap.0")
            Group(tag = "group.1") {
                Link("entry", "统一端口", Sub.Forward, entry, when {
                    forward?.state == "error" -> Tone.BAD
                    forward?.outdated == true || forward?.state == "waiting" -> Tone.WARN
                    else -> null
                })
                Link("models", "模型与目录", Sub.Models(), if (!full) "需完全权限" else
                    (state.ops.models?.models?.size ?: modelCount)?.let { "$it 个权重" } ?: "未读取")
                val total = state.ops.frameworks.takeIf { it.isNotEmpty() }?.size ?: frameworkCount
                Link("frameworks", "框架版本", Sub.Frameworks(), total?.let { "$it 个已登记" } ?: "未读取")
            }
        }
        Column(Modifier.padding(top = GroupGap).anchor("sys")) {
            SectionHead("生产实例", tag = "cap.1")
            Group(tag = "group.2") {
                val eligible = state.ops.services.takeIf { it.isNotEmpty() }?.count { it.eligible } ?: eligibleCount
                Link("takeover", "接管已有服务", Sub.Takeover, when {
                    !full -> "需完全权限"
                    eligible == null -> "未读取"
                    eligible == 0 -> "没有发现"
                    else -> "发现 $eligible 个可接管"
                })
                Link("autostart", "开机自启顺序", Sub.Autostart,
                    if (full) "${machine.instances.count { it.autostart }} 个自启" else "需完全权限")
            }
        }
    }
}
