package llmon.app.ui.ops

import androidx.compose.foundation.layout.*
import androidx.compose.foundation.text.BasicText
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.role
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.toggleableState
import androidx.compose.ui.state.ToggleableState
import androidx.compose.ui.unit.dp
import llmon.app.core.AutostartItem
import llmon.app.core.Scope
import llmon.app.net.Reply
import llmon.app.ui.Action
import llmon.app.ui.AppState
import llmon.app.ui.LocalOps
import llmon.app.ui.Sub
import llmon.app.ui.frame.DockForm
import llmon.app.ui.frame.DockFormSlot
import llmon.app.ui.frame.LocalNav
import llmon.app.ui.frame.Page
import llmon.app.ui.frame.PageColumn
import llmon.app.ui.frame.SubmitLock
import llmon.app.ui.k
import llmon.app.ui.parts.*
import llmon.app.ui.theme.*

private data class AutoDraftRow(
    val id: String,
    val name: String,
    val revisionId: String,
    val autostart: Boolean,
)

private fun List<AutoDraftRow>.orderKey(): List<Pair<String, Boolean>> =
    map { it.id to it.autostart }

@Composable
fun AutostartPage(state: AppState, send: (Action) -> Unit) {
    val nav = LocalNav.current
    val ops = LocalOps.current
    val machine = state.machine
    val c = LocalColors.current

    if (machine == null) {
        PageColumn(Page.OpsSub(Sub.Autostart)) { BackBar("返回管理") { nav.back() } }
        return
    }

    if (machine.scope != Scope.FULL) {
        PageColumn(Page.OpsSub(Sub.Autostart)) {
            BackBar("返回管理") { nav.back() }
            BasicText("开机自启顺序", Modifier.k("title"), style = type(26, 550, c.ink, leading = 1.31f))
            PermGate(machine.id, "开机自启顺序", "调整生产实例开机自启开关与启动顺位需要完全权限。", send)
        }
        return
    }
    val scope = rememberCoroutineScope()

    val baseline = remember(machine.id, machine.instances) {
        machine.instances.map { AutoDraftRow(it.id, it.name, it.revisionId, it.autostart) }
    }
    var origin by remember(machine.id) { mutableStateOf(baseline) }
    var draft by remember(machine.id) { mutableStateOf(baseline) }
    var syncedBaseline by remember(machine.id) { mutableStateOf(baseline) }
    var edited by remember(machine.id) { mutableStateOf(false) }
    val lock = remember(machine.id) { SubmitLock() }
    val saving = lock.busy
    var conflict by remember(machine.id) { mutableStateOf(false) }
    var error by remember(machine.id) { mutableStateOf("") }

    // 未编辑时跟随最新实例列表同步，绝不因名称或修订号轮询误标脏。
    val isDirty = edited && draft.orderKey() != origin.orderKey()
    LaunchedEffect(baseline) {
        if (!edited && baseline != syncedBaseline) {
            draft = baseline
            origin = baseline
            syncedBaseline = baseline
        }
    }
    DisposableEffect(isDirty) {
        nav.dirty = isDirty
        onDispose { nav.dirty = false }
    }

    fun move(id: String, delta: Int) {
        val idx = draft.indexOfFirst { it.id == id }
        if (idx < 0 || lock.busy) return
        val to = idx + delta
        if (to !in draft.indices) return
        val next = draft.toMutableList()
        val item = next.removeAt(idx)
        next.add(to, item)
        draft = next
        edited = next.orderKey() != origin.orderKey()
    }

    PageColumn(Page.OpsSub(Sub.Autostart)) {
        BackBar("返回管理") { nav.back() }
        BasicText("开机自启顺序", Modifier.k("title"), style = type(26, 550, c.ink, leading = 1.31f))
        BasicText(
            "可以先调整位置。开机时按列表顺序启动已开启的生产实例",
            Modifier.padding(top = 4.dp, bottom = 14.dp),
            style = type(13, 450, c.soft),
        )

        if (!machine.isConnected()) ErrorBar("推理机器离线，暂时不能保存顺序。")
        ErrorBar(error)
        if (conflict) Pill("重新加载", enabled = !saving, onClick = {
            conflict = false
            error = ""
            edited = false
            origin = baseline
            draft = baseline
            syncedBaseline = baseline
            send(Action.Retry)
        })

        if (draft.isEmpty()) {
            BasicText("当前推理机器还没有生产实例。", Modifier.padding(vertical = 24.dp), style = type(14, 450, c.soft))
        } else {
            key(machine.id) {
                Rows(draft, key = { it.id }) { idx, row ->
                    val rank = draft.take(idx).count { it.autostart } + 1
                    val split = if (LocalDensity.current.fontScale > 1.15f) "\n" else " · "
                    Row(
                        Modifier.fillMaxWidth().heightIn(min = 68.dp)
                            .let { if (idx > 0) it.edgeLine(c.line, top = true) else it }
                            .padding(vertical = 8.dp)
                            .k("auto.${row.id}"),
                        Arrangement.spacedBy(6.dp),
                        Alignment.CenterVertically,
                    ) {
                        Column(Modifier.weight(1f)) {
                            BasicText(row.name.wrappable(), style = type(14, 600, c.ink))
                            BasicText(
                                if (row.autostart) "开机第 $rank 个" else "手动启动${split}开启后排第 $rank",
                                style = type(13, 450, c.soft),
                            )
                        }
                        IconBtn(
                            glyph = Glyph.ARROW_UP,
                            label = "上移 ${row.name}",
                            enabled = idx > 0 && !saving,
                            onClick = { move(row.id, -1) },
                            modifier = Modifier.k("auto.${row.id}.up"),
                        )
                        IconBtn(
                            glyph = Glyph.ARROW_DOWN,
                            label = "下移 ${row.name}",
                            enabled = idx < draft.lastIndex && !saving,
                            onClick = { move(row.id, 1) },
                            modifier = Modifier.k("auto.${row.id}.down"),
                        )
                        val press = rememberPressProgress(!saving, targetKey = row.id)
                        Box(
                            Modifier.padding(start = 2.dp).size(48.dp, 44.dp)
                                .semantics {
                                    contentDescription = "${row.name} 开机自启"
                                    toggleableState = if (row.autostart) ToggleableState.On else ToggleableState.Off
                                    role = Role.Switch
                                }
                                .rowPress(press, Role.Switch) {
                                    val next = draft.map { if (it.id == row.id) it.copy(autostart = !it.autostart) else it }
                                    draft = next
                                    edited = next.orderKey() != origin.orderKey()
                                }
                                .k("auto.${row.id}.toggle"),
                            contentAlignment = Alignment.CenterEnd,
                        ) {
                            SwitchTrack(row.autostart, !saving)
                        }
                    }
                }
            }
        }

        DockFormSlot(DockForm.ConfigSave, active = isDirty) { compact ->
            Column(Modifier.fillMaxWidth(), Arrangement.spacedBy(6.dp)) {
                if (!compact) Row(Modifier.fillMaxWidth().padding(horizontal = 2.dp), Arrangement.spacedBy(8.dp), Alignment.CenterVertically) {
                    BasicText("开机自启顺序有未保存的改动", Modifier.weight(1f), style = type(13, 500, c.soft))
                    Pill("放弃", immediate = true, enabled = !saving, onClick = {
                        if (baseline != syncedBaseline) {
                            origin = baseline
                            syncedBaseline = baseline
                        }
                        draft = origin
                        edited = false
                        conflict = false
                        error = ""
                    }, modifier = Modifier.k("auto.discard"))
                }
                Btn(
                    text = if (saving) "正在保存" else "保存顺序",
                    kind = BtnKind.MAIN, small = true, immediate = true,
                    enabled = !saving && machine.isConnected() && !conflict,
                    onClick = {
                        if (!edited || conflict) return@Btn
                        lock.launch(scope) {
                            error = ""
                            val items = draft.mapIndexed { idx, row ->
                                AutostartItem(
                                    instance = row.id,
                                    baseRevisionId = row.revisionId,
                                    autostart = row.autostart,
                                    startOrder = (idx + 1) * 10,
                                )
                            }
                            when (val r = ops.setAutostartOrder(machine.id, items)) {
                                is Reply.Ok -> {
                                    val returnedById = r.value.associateBy { it.id }
                                    val nextRows = if (returnedById.isNotEmpty()) {
                                        draft.map { row ->
                                            val item = returnedById[row.id]
                                            if (item != null) {
                                                AutoDraftRow(
                                                    id = item.id,
                                                    name = item.displayName.ifBlank { item.name }.ifEmpty { row.name },
                                                    revisionId = item.currentRevisionId.ifEmpty { row.revisionId },
                                                    autostart = item.autostart,
                                                )
                                            } else row
                                        }
                                    } else draft
                                    draft = nextRows
                                    origin = nextRows
                                    syncedBaseline = baseline
                                    edited = false
                                    nav.dirty = false
                                    send(Action.ShowSnack("开机自启顺序已保存"))
                                }
                                is Reply.Err -> {
                                    conflict = (r.failure as? llmon.app.core.Failure.Http)?.status == 409
                                    error = replyErrorMessage(r)
                                }
                            }
                        }
                    },
                    modifier = Modifier.fillMaxWidth().k("auto.save"),
                )
            }
        }
    }
}
