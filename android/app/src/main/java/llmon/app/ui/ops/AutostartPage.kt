package llmon.app.ui.ops

import androidx.compose.foundation.layout.*
import androidx.compose.foundation.text.BasicText
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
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
import llmon.app.net.conflict
import llmon.app.ui.Action
import llmon.app.ui.AppState
import llmon.app.ui.LocalOps
import llmon.app.ui.Sub
import llmon.app.ui.frame.LocalNav
import llmon.app.ui.frame.Page
import llmon.app.ui.frame.PageColumn
import llmon.app.ui.frame.SaveBar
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
        PageColumn(Page.OpsSub(Sub.Autostart)) { BackBar("返回管理", "开机自启顺序") { nav.back() } }
        return
    }

    if (machine.scope != Scope.FULL) {
        PageColumn(Page.OpsSub(Sub.Autostart)) {
            BackBar("返回管理", "开机自启顺序") { nav.back() }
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
    var reloading by remember(machine.id) { mutableStateOf(false) }
    var error by remember(machine.id) { mutableStateOf<PageError?>(null) }

    // 未编辑时跟随最新实例列表同步，绝不因名称或修订号轮询误标脏。
    val isDirty = edited && draft.orderKey() != origin.orderKey()
    // 实例和实时读数都读到后 liveSeq 才会变，列表内容相同也算重新加载成功。
    LaunchedEffect(baseline, machine.liveSeq) {
        if (reloading || !edited && baseline != syncedBaseline) {
            if (reloading) {
                reloading = false
                edited = false
                conflict = false
                error = null
            }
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
        BackBar("返回管理", "开机自启顺序") { nav.back() }
        Spacer(Modifier.height(8.dp))
        if (!machine.isConnected()) ErrorBar("推理机器离线，暂时不能保存顺序。")
        ErrorBar(error)
        if (conflict) Pill("重新加载", enabled = !saving, onClick = {
            reloading = true
            send(Action.Retry)
        })

        if (draft.isEmpty()) {
            BasicText("当前推理机器还没有生产实例。", Modifier.padding(vertical = 24.dp), style = type(14, 450, c.soft))
        } else {
            Group(tag = "group.0") {
                Rows(draft, key = { it.id }) { idx, row ->
                    val rank = draft.take(idx).count { it.autostart } + 1
                    val tag = "auto.${row.id}"
                    Box(Modifier.fillMaxWidth()) {
                        if (idx > 0) Spacer(Modifier.fillMaxWidth().padding(horizontal = 16.dp).height(1.dp).edgeLine(c.line))
                        Row(
                            Modifier.fillMaxWidth().heightIn(min = 68.dp).k(tag).padding(16.dp, 8.dp),
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            Column(Modifier.weight(1f).padding(end = 8.dp)) {
                                BasicText(row.name.wrappable(), Modifier.k("$tag.name"), style = lineType(15, 22, 500))
                                BasicText(if (row.autostart) "开机第 $rank 个" else "手动启动", Modifier.k("$tag.desc"),
                                    style = lineType(13, 20, color = c.soft))
                            }
                            @Composable fun arrow(up: Boolean, possible: Boolean) {
                                val glyph = if (up) Glyph.ARROW_UP else Glyph.ARROW_DOWN
                                val label = if (up) "上移 ${row.name}" else "下移 ${row.name}"
                                val target = Modifier.k(if (up) "$tag.up" else "$tag.down")
                                IconBtn(glyph, label, { move(row.id, if (up) -1 else 1) },
                                    enabled = possible && !saving, modifier = target, filled = true)
                            }
                            arrow(true, idx > 0)
                            arrow(false, idx < draft.lastIndex)
                            val press = rememberPressProgress(!saving, targetKey = row.id)
                            Box(
                                Modifier.padding(start = 8.dp).size(52.dp, 44.dp)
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
                                SwitchTrack(row.autostart, !saving, Modifier.k("$tag.toggle.knob"))
                            }
                        }
                    }
                }
            }
        }

        SaveBar("保存顺序", active = isDirty, enabled = machine.isConnected() && !conflict, busy = saving,
            onDiscard = {
                if (baseline != syncedBaseline) {
                    origin = baseline
                    syncedBaseline = baseline
                }
                draft = origin
                reloading = false
                edited = false
                conflict = false
                error = null
            }, onSave = {
                if (!edited || conflict) return@SaveBar
                lock.launch(scope) {
                    error = null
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
                            send(Action.ShowSnack("开机自启顺序已保存，下次开机生效"))
                        }
                        is Reply.Err -> {
                            conflict = r.conflict()?.code == "revision_conflict"
                            error = PageError(replyErrorMessage(r), reveal = true)
                        }
                    }
                }
            })
    }
}
