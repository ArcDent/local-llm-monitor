package llmon.app.ui.ops

import androidx.compose.foundation.layout.*
import androidx.compose.foundation.text.BasicText
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.launch
import llmon.app.core.BgTask
import llmon.app.core.Scope
import llmon.app.core.Words
import llmon.app.net.Reply
import llmon.app.ui.Action
import llmon.app.ui.AppState
import llmon.app.ui.LocalOps
import llmon.app.ui.Sub
import llmon.app.ui.draw.Pour
import llmon.app.ui.frame.LocalNav
import llmon.app.ui.frame.Page
import llmon.app.ui.frame.PageColumn
import llmon.app.ui.k
import llmon.app.ui.parts.*
import llmon.app.ui.theme.*

private fun taskKindLabel(kind: String): String = when (kind) {
    "download" -> "框架安装"
    "prepare" -> "模型准备"
    "adopt" -> "接过地址"
    "takeover" -> "服务接管"
    "restore" -> "恢复服务"
    else -> kind.ifEmpty { "后台任务" }
}

private fun taskStateBadge(state: String): Pair<String, StaticTone> = when (state.lowercase()) {
    "queued" -> "排队中" to StaticTone.ACCENT
    "running" -> "进行中" to StaticTone.ACCENT
    "rolling_back" -> "正在回退" to StaticTone.WARN
    "rolled_back" -> "已回退" to StaticTone.NEUTRAL
    "done", "completed", "succeeded" -> "已完成" to StaticTone.GOOD
    "failed" -> "失败" to StaticTone.BAD
    "cancelled", "canceled" -> "已取消" to StaticTone.NEUTRAL
    "interrupted" -> "已中断" to StaticTone.WARN
    else -> state.ifEmpty { "未知" } to StaticTone.NEUTRAL
}

private fun BgTask.canCancel() = isActive && state in setOf("queued", "running") && kind in setOf("download", "prepare")
private fun BgTask.canRetry() = !isActive && kind == "prepare" &&
    state.lowercase() in setOf("failed", "cancelled", "canceled", "interrupted")

@Composable
fun TasksPage(state: AppState, send: (Action) -> Unit) {
    val nav = LocalNav.current
    val ops = LocalOps.current
    val machine = state.machine
    val c = LocalColors.current
    val scope = rememberCoroutineScope()

    if (machine == null) {
        PageColumn(Page.OpsSub(Sub.Tasks)) { BackBar("返回管理", "后台任务") { nav.back() } }
        return
    }

    val full = machine.scope == Scope.FULL
    val connected = machine.isConnected()
    var loadedTasks by remember(machine.id) { mutableStateOf<List<BgTask>?>(null) }
    var loadedAtById by remember(machine.id) { mutableStateOf<Map<String, BgTask>>(emptyMap()) }
    var overrides by remember(machine.id) { mutableStateOf<Map<String, Pair<BgTask, BgTask?>>>(emptyMap()) }
    var loading by remember(machine.id) { mutableStateOf(machine.tasks.isEmpty()) }
    var error by remember(machine.id) { mutableStateOf("") }
    var busyId by remember(machine.id) { mutableStateOf<String?>(null) }

    fun reload() {
        scope.launch {
            loading = loadedTasks == null && machine.tasks.isEmpty()
            try {
                error = ""
                when (val r = ops.tasks(machine.id)) {
                    is Reply.Ok -> {
                        loadedTasks = r.value
                        loadedAtById = machine.tasks.associateBy { it.id }
                        overrides = emptyMap()
                    }
                    is Reply.Err -> error = replyErrorMessage(r)
                }
            } finally {
                loading = false
            }
        }
    }

    // GET /tasks 允许 READ / OPERATE / FULL 读取。
    LaunchedEffect(machine.id, connected) {
        if (connected) {
            reload()
        } else if (!machine.loading && loadedTasks == null && machine.tasks.isEmpty()) {
            loading = false
            error = "暂时连不上推理机器。"
        }
    }

    LaunchedEffect(machine.tasks) {
        if (overrides.isNotEmpty()) {
            val liveById = machine.tasks.associateBy { it.id }
            val kept = overrides.filter { (id, ov) -> liveById[id] == ov.second }
            if (kept.size != overrides.size) overrides = kept
        }
    }

    val tasks = remember(loadedTasks, loadedAtById, machine.tasks, overrides) {
        val liveById = machine.tasks.associateBy { it.id }
        val loadedById = loadedTasks.orEmpty().associateBy { it.id }
        fun pick(id: String): BgTask? {
            val live = liveById[id]
            val loaded = loadedById[id]
            val ov = overrides[id]
            if (ov != null && live == ov.second) return ov.first
            if (live != null && (loaded == null || live != loadedAtById[id])) return live
            if (live == null && id in loadedAtById) return null
            return loaded ?: live
        }
        val ids = LinkedHashSet<String>()
        for (id in overrides.keys) {
            if (id !in loadedById && id !in liveById) ids += id
        }
        if (loadedTasks == null) {
            machine.tasks.forEach { ids += it.id }
        } else {
            machine.tasks.forEach { if (it.id !in loadedById) ids += it.id }
            loadedTasks!!.forEach { ids += it.id }
        }
        ids.mapNotNull(::pick)
    }
    val latestTasks by rememberUpdatedState(tasks)
    val writable by rememberUpdatedState(full && connected)
    val active = tasks.filter { it.isActive }
    val past = tasks.filterNot { it.isActive }

    fun submit(task: BgTask, cancel: Boolean) {
        if (!writable || busyId != null) return
        val current = latestTasks.find { it.id == task.id } ?: return
        if (cancel && !current.canCancel() || !cancel && !current.canRetry()) return
        busyId = task.id
        scope.launch {
            try {
                error = ""
                val r = if (cancel) ops.cancelTask(machine.id, task.id) else ops.retryTask(machine.id, task.id)
                when (r) {
                    is Reply.Ok -> {
                        val liveSnap = machine.tasks.find { it.id == r.value.id }
                        overrides = overrides + (r.value.id to (r.value to liveSnap))
                        send(Action.ShowSnack(if (cancel) "已取消 ${task.title}" else "已重试 ${task.title}"))
                    }
                    is Reply.Err -> error = replyErrorMessage(r)
                }
            } finally {
                busyId = null
            }
        }
    }

    PageColumn(Page.OpsSub(Sub.Tasks), onRefresh = ::reload) {
        BackBar("返回管理", "后台任务", right = {
            Pill("刷新", enabled = !loading, onClick = ::reload, modifier = Modifier.padding(end = 10.dp).k("tasks.refresh"))
        }) { nav.back() }
        Spacer(Modifier.height(8.dp))
        if (loading) {
            BusyNote("正在读取后台任务…")
            return@PageColumn
        }
        if (!connected && error.isEmpty()) ErrorBar("推理机器离线，暂时不能取消或重试任务。")
        ErrorBar(error, onRetry = ::reload)

        if (tasks.isEmpty()) {
            BasicText(
                "最近没有后台任务。",
                Modifier.padding(vertical = 40.dp).k("empty.0"),
                style = type(14, 450, c.soft),
            )
            return@PageColumn
        }

        listOf(active, past).filter { it.isNotEmpty() }.forEachIndexed { index, items ->
            if (index > 0) Spacer(Modifier.height(GroupGap))
            SectionHead(if (items.first().isActive) "进行中" else "最近记录", tag = "cap.$index")
            Group(tag = "group.$index") {
                items.forEach { task -> key(task.id) {
                    val tag = "task.${task.id}"
                    val (label, tone) = taskStateBadge(task.state)
                    val retry = full && task.canRetry()
                    val cancel = full && task.canCancel()
                    val busy = busyId == task.id
                    val ratio = if (task.isActive && task.totalBytes > 0) {
                        (task.doneBytes.toDouble() / task.totalBytes).coerceIn(0.0, 1.0)
                    } else null
                    val meta = if (!task.isActive) task.error.ifEmpty { task.step } else listOfNotNull(
                        task.step.ifBlank { label },
                        if (ratio == null) null else formatBytesProgress(task.doneBytes, task.totalBytes),
                    ).joinToString(" · ")
                    Column(Modifier.fillMaxWidth().k(tag).semantics {
                        stateDescription = "${taskKindLabel(task.kind)}，$label" + (ratio?.let { "，${Words.percent(it)}" } ?: "")
                    }.padding(start = 16.dp, end = 16.dp, top = 12.dp, bottom = if (retry) 6.dp else 12.dp)) {
                        ItemHead(tag, task.title, meta, task.isFailed) {
                            if (cancel) Pill("取消", danger = true, busy = busy, enabled = connected && busyId == null,
                                targetKey = task.id, onClick = { submit(task, true) }, modifier = Modifier.k("$tag.cancel"))
                            else StaticBadge(label, tone, Modifier.k("$tag.badge"))
                        }
                        if (ratio != null) Pour(
                            progress = ratio.toFloat(),
                            calm = !connected, label = task.title, modifier = Modifier.fillMaxWidth().height(32.dp).k("$tag.pour"),
                        )
                        if (retry) Pill("重试", busy = busy, enabled = connected && busyId == null,
                            targetKey = task.id, onClick = { submit(task, false) }, modifier = Modifier.padding(top = 2.dp).k("$tag.retry"))
                    }
                } }
            }
        }
    }
}
