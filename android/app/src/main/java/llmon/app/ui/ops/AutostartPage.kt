package llmon.app.ui.ops

import androidx.compose.foundation.clickable
import androidx.compose.foundation.interaction.MutableInteractionSource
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
import kotlinx.coroutines.launch
import llmon.app.core.AutostartItem
import llmon.app.core.Scope
import llmon.app.net.Reply
import llmon.app.ui.Action
import llmon.app.ui.AppState
import llmon.app.ui.LocalOps
import llmon.app.ui.Sub
import llmon.app.ui.frame.LocalNav
import llmon.app.ui.frame.Page
import llmon.app.ui.frame.PageColumn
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
    val scope = rememberCoroutineScope()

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

    val baseline = remember(machine.id, machine.instances) {
        machine.instances.map { AutoDraftRow(it.id, it.name, it.revisionId, it.autostart) }
    }
    var origin by remember(machine.id) { mutableStateOf(baseline) }
    var draft by remember(machine.id) { mutableStateOf(baseline) }
    var syncedBaseline by remember(machine.id) { mutableStateOf(baseline) }
    var edited by remember(machine.id) { mutableStateOf(false) }
    var saving by remember(machine.id) { mutableStateOf(false) }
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

    fun move(idx: Int, delta: Int) {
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
            "排在前面的生产实例先加载就绪，再依次启动下一个",
            Modifier.padding(top = 4.dp, bottom = 14.dp),
            style = type(13, 450, c.soft),
        )

        ErrorBar(error)

        if (draft.isEmpty()) {
            BasicText("当前推理机器还没有生产实例。", Modifier.padding(vertical = 24.dp), style = type(14, 450, c.soft))
        } else {
            key(machine.id) {
                Rows(draft, key = { it.id }) { idx, row ->
                    val rank = draft.take(idx + 1).count { it.autostart }
                    Row(
                        Modifier.fillMaxWidth().heightIn(min = 58.dp)
                            .let { if (idx > 0) it.edgeLine(c.line, top = true) else it }
                            .padding(vertical = 8.dp)
                            .k("auto.${row.id}"),
                        Arrangement.spacedBy(6.dp),
                        Alignment.CenterVertically,
                    ) {
                        Column(Modifier.weight(1f)) {
                            BasicText(row.name.wrappable(), style = type(14, 600, c.ink))
                            BasicText(
                                if (row.autostart) "顺位 #$rank" else "手动启动",
                                style = type(13, 450, c.soft),
                            )
                        }
                        IconBtn(
                            glyph = Glyph.UP,
                            label = "上移 ${row.name}",
                            enabled = idx > 0 && !saving,
                            onClick = { move(idx, -1) },
                            modifier = Modifier.k("auto.${row.id}.up"),
                        )
                        IconBtn(
                            glyph = Glyph.DOWN_ARROW,
                            label = "下移 ${row.name}",
                            enabled = idx < draft.lastIndex && !saving,
                            onClick = { move(idx, 1) },
                            modifier = Modifier.k("auto.${row.id}.down"),
                        )
                        val toggleSource = remember(row.id) { MutableInteractionSource() }
                        Box(
                            Modifier.sizeIn(minWidth = 48.dp, minHeight = 44.dp)
                                .semantics {
                                    contentDescription = "${row.name} 开机自启"
                                    toggleableState = if (row.autostart) ToggleableState.On else ToggleableState.Off
                                    role = Role.Switch
                                }
                                .clickable(toggleSource, null, enabled = !saving, role = Role.Switch) {
                                    val next = draft.map { if (it.id == row.id) it.copy(autostart = !it.autostart) else it }
                                    draft = next
                                    edited = next.orderKey() != origin.orderKey()
                                }
                                .k("auto.${row.id}.toggle"),
                            contentAlignment = Alignment.CenterEnd,
                        ) {
                            Toggle(row.autostart)
                        }
                    }
                }
            }
        }

        if (isDirty) {
            Row(
                Modifier.fillMaxWidth().padding(top = 18.dp).edgeLine(c.line, top = true).padding(top = 14.dp),
                Arrangement.spacedBy(10.dp),
            ) {
                Btn(
                    text = "放弃",
                    kind = BtnKind.NORMAL,
                    enabled = !saving,
                    onClick = {
                        if (baseline != syncedBaseline) {
                            draft = baseline
                            origin = baseline
                            syncedBaseline = baseline
                        } else {
                            draft = origin
                        }
                        edited = false
                        error = ""
                    },
                    modifier = Modifier.weight(1f).k("auto.discard"),
                )
                Btn(
                    text = if (saving) "正在保存…" else "保存顺序",
                    kind = BtnKind.MAIN,
                    enabled = !saving,
                    onClick = {
                        scope.launch {
                            saving = true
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
                                    edited = false
                                    nav.dirty = false
                                    send(Action.ShowSnack("开机自启顺序已保存"))
                                }
                                is Reply.Err -> error = replyErrorMessage(r)
                            }
                            saving = false
                        }
                    },
                    modifier = Modifier.weight(1f).k("auto.save"),
                )
            }
        }
    }
}
