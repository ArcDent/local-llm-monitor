package llmon.app.ui.ops

import androidx.compose.foundation.layout.*
import androidx.compose.foundation.text.BasicText
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Rect
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.launch
import llmon.app.core.*
import llmon.app.net.Reply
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

private data class AdoptConfirm(
    val instanceId: String,
    val name: String,
    val address: String,
    val baseRev: String,
    val modelIds: List<String>,
)

@Composable
fun ForwardPage(state: AppState, send: (Action) -> Unit) {
    val nav = LocalNav.current
    val generation = nav.activation(Page.OpsSub(Sub.Forward))
    val ops = LocalOps.current
    val machine = state.machine
    val c = LocalColors.current
    val scope = rememberCoroutineScope()

    if (machine == null) {
        PageColumn(Page.OpsSub(Sub.Forward)) { BackBar("返回管理", "统一端口") { nav.back() } }
        return
    }

    val full = machine.scope == Scope.FULL
    val connected = machine.isConnected()
    var liveInfo by remember(machine.id) { mutableStateOf(machine.forward) }
    var loading by remember(machine.id) { mutableStateOf(machine.forward == null) }
    var error by remember(machine.id) { mutableStateOf<PageError?>(null) }
    val lock = remember(machine.id) { SubmitLock() }
    val busy = lock.busy
    var readId by remember(machine.id) { mutableLongStateOf(0L) }

    var enabledDraft by remember(machine.id) { mutableStateOf(liveInfo?.enabled == true) }
    var listenDraft by remember(machine.id) { mutableStateOf(liveInfo?.listen.orEmpty()) }
    var enabledEdited by remember(machine.id) { mutableStateOf(false) }
    var listenEdited by remember(machine.id) { mutableStateOf(false) }
    var draftSynced by remember(machine.id) { mutableStateOf(liveInfo != null) }

    val isDirty = full && draftSynced && liveInfo != null && (enabledEdited || listenEdited)
    DisposableEffect(isDirty) {
        nav.dirty = isDirty
        onDispose { nav.dirty = false }
    }

    val adoptCandidates = remember(machine.instances) {
        machine.instances.sortedWith(
            compareBy<Instance> { it.state != RunState.RUNNING }
                .thenBy { it.address.startsWith("127.0.0.1") || it.address.startsWith("localhost") },
        )
    }
    val runningCandidates = remember(adoptCandidates) {
        adoptCandidates.filter { it.state == RunState.RUNNING }
    }
    var adoptInstanceId by remember(machine.id) { mutableStateOf(runningCandidates.firstOrNull()?.id.orEmpty()) }
    var adoptBaseRev by remember(machine.id) { mutableStateOf(runningCandidates.firstOrNull()?.revisionId.orEmpty()) }
    val adoptTarget = runningCandidates.find { it.id == adoptInstanceId }
    var adoptBaseIds by remember(machine.id, adoptInstanceId, adoptBaseRev) { mutableStateOf(adoptTarget?.modelIds) }
    var adoptDraft by remember(machine.id, adoptInstanceId, adoptBaseRev) { mutableStateOf<String?>(null) }
    val adoptIdsText = adoptDraft ?: adoptTarget?.run {
        modelIds.ifEmpty { listOf(serviceName.ifEmpty { name }) }.joinToString(", ")
    }.orEmpty()
    var adoptConfirm by remember(machine.id) { mutableStateOf<AdoptConfirm?>(null) }

    LaunchedEffect(runningCandidates) {
        if (adoptTarget == null) {
            val first = runningCandidates.firstOrNull()
            adoptInstanceId = first?.id.orEmpty()
            adoptBaseRev = first?.revisionId.orEmpty()
        } else if (adoptTarget.modelIds != adoptBaseIds) {
            adoptBaseIds = adoptTarget.modelIds
            if (adoptDraft != null || adoptConfirm != null) {
                adoptConfirm = null
                error = PageError("模型标识刚在别处改过，请核对后再接过地址。", reveal = true)
            }
        }
    }

    LaunchedEffect(machine.instances, adoptConfirm) {
        val confirm = adoptConfirm ?: return@LaunchedEffect
        val live = machine.instances.find { it.id == confirm.instanceId }
        if (live == null || live.state != RunState.RUNNING || live.revisionId != confirm.baseRev) {
            adoptConfirm = null
            error = PageError("目标生产实例状态或配置已变化，请重新选择后再确认。", reveal = true)
        }
    }

    fun syncDraft(f: ForwardInfo, force: Boolean = false) {
        liveInfo = f
        loading = false
        if (force || !enabledEdited) {
            enabledDraft = f.enabled
            enabledEdited = false
        }
        if (force || !listenEdited) {
            listenDraft = f.listen
            listenEdited = false
        }
        draftSynced = true
    }

    LaunchedEffect(machine.id, machine.forward) {
        machine.forward?.let { syncDraft(it) }
    }

    fun reload() {
        if (lock.busy) return
        val read = ++readId
        scope.launch {
            loading = liveInfo == null
            error = null
            try {
                val res = ops.forward(machine.id)
                if (read != readId) return@launch
                when (res) {
                    is Reply.Ok -> syncDraft(res.value)
                    is Reply.Err -> error = PageError(replyErrorMessage(res))
                }
            } finally {
                if (read == readId) loading = false
            }
        }
    }

    // GET /forward 允许 READ / OPERATE / FULL 读取。
    LaunchedEffect(machine.id, full, connected) {
        if (connected) {
            reload()
        } else if (!machine.loading && liveInfo == null) {
            loading = false
            error = PageError("暂时连不上推理机器。")
        }
    }

    var closeRisk by remember(machine.id) { mutableStateOf<String?>(null) }
    val adopting = machine.tasks.any { it.isActive && it.kind == "adopt" }
    val allowed by rememberUpdatedState(connected && full && !adopting && nav.place.sub == Sub.Forward)
    val writable = allowed && !busy
    LaunchedEffect(connected, full, adopting) {
        if (!connected || !full || adopting) {
            closeRisk = null
            adoptConfirm = null
        }
    }
    fun restart() {
        if (!writable) return
        lock.launch(scope) {
            readId++
            error = null
            when (val res = ops.restartForward(machine.id)) {
                is Reply.Ok -> {
                    syncDraft(res.value)
                    send(Action.ShowSnack("已重启统一端口"))
                }
                is Reply.Err -> error = PageError(replyErrorMessage(res), reveal = true)
            }
        }
    }

    val listen = listenDraft.trim()
    val owner by rememberUpdatedState(machine.instances.find { listen != liveInfo?.listen && it.address == listen && listen.isNotEmpty() })
    fun saveSettings(confirmedClose: Boolean = false) {
        if (!writable || owner != null || !enabledEdited && !listenEdited) return
        lock.launch(scope) {
            readId++
            error = null
            if (!confirmedClose && !enabledDraft && liveInfo?.enabled == true) {
                val active = when (val res = ops.forward(machine.id)) {
                    is Reply.Ok -> {
                        syncDraft(res.value)
                        res.value.active
                    }
                    is Reply.Err -> null
                }
                if (!allowed || enabledDraft || owner != null) return@launch
                if (active == null || active > 0) {
                    closeRisk = if (active == null) "当前活跃请求数未知，关闭可能中断正在处理的请求。"
                        else "还有 $active 个活跃请求。关闭会中断正在处理的请求。"
                    return@launch
                }
            }
            val current = liveInfo ?: return@launch
            val trimmedListen = listenDraft.trim()
            val patch = ForwardPatch(
                enabled = enabledDraft.takeIf { enabledEdited && it != current.enabled },
                listen = trimmedListen.takeIf { listenEdited && it != current.listen },
            )
            when (val res = ops.updateForward(machine.id, patch)) {
                is Reply.Ok -> {
                    syncDraft(res.value, force = true)
                    send(Action.ShowSnack("统一端口设置已保存"))
                }
                is Reply.Err -> error = PageError(replyErrorMessage(res), reveal = true)
            }
        }
    }

    var open by remember(machine.id) { mutableStateOf("") }
    fun toggle(section: String) { open = if (open == section) "" else section }

    Box(Modifier.fillMaxSize()) {
        PageColumn(Page.OpsSub(Sub.Forward), onRefresh = ::reload) {
            BackBar("返回管理", "统一端口") { nav.back() }
            Spacer(Modifier.height(8.dp))
            if (!full) Note(null, "现在的管理密钥只能看，改端口和模型标识需要「完全」权限。")
            if (loading) {
                BusyNote("正在读取统一端口状态…")
                return@PageColumn
            }
            ErrorBar(error, onRetry = ::reload)
            val current = liveInfo ?: return@PageColumn
            Group(tag = "group.0") {
                Row(Modifier.fillMaxWidth().padding(16.dp, 8.dp), Arrangement.spacedBy(12.dp), Alignment.CenterVertically) {
                    Column(Modifier.weight(1f)) {
                        val waiting = current.enabled && current.state.equals("waiting", true)
                        val (label, status) = when {
                            !current.enabled -> "未开启" to RunState.STOPPED
                            current.state.equals("error", true) -> "异常" to RunState.FAILED
                            waiting -> "等待监听" to RunState.STARTING
                            current.state.equals("starting", true) -> "启动中" to RunState.STARTING
                            current.state.equals("listening", true) || current.state.equals("running", true) -> "监听中" to RunState.RUNNING
                            current.state.isEmpty() -> "已开启" to RunState.RUNNING
                            else -> current.state to RunState.UNAVAILABLE
                        }
                        Row(Modifier.heightIn(min = 22.dp), Arrangement.spacedBy(5.dp), Alignment.CenterVertically) {
                            StateMark(status)
                            val ink = when {
                                status == RunState.FAILED -> c.badFg
                                waiting -> c.warnFg
                                else -> c.soft
                            }
                            BasicText(label, Modifier.k("entry.state"), style = lineType(13, 22, color = ink))
                        }
                        BasicText(current.listen.ifEmpty { "尚未设置监听地址" }, Modifier.k("entry.addr"),
                            style = type(15, leading = 1.55f).copy(fontFamily = FontFamily.Monospace))
                        if (current.enabled) BasicText(current.active?.let { "$it 个请求正在转发" } ?: "正在转发的请求数未知",
                            Modifier.k("entry.meta"), style = lineType(13, 20, color = c.soft))
                        if (current.reason.isNotEmpty()) BasicText(current.reason, style = lineType(13, 20, color = c.warnFg))
                    }
                    if (full && current.enabled) Pill("重启", enabled = writable, onClick = ::restart,
                        modifier = Modifier.k("entry.act.0"), textModifier = Modifier.k("entry.act.0.text"))
                }
                if (full && draftSynced) {
                    SwitchRow("开启统一端口", enabledDraft, {
                        enabledDraft = !enabledDraft
                        enabledEdited = enabledDraft != liveInfo?.enabled
                    }, tag = "switch.0", enabled = writable)
                    MonoField("监听地址与端口", listenDraft, {
                        listenDraft = it
                        listenEdited = it.trim() != liveInfo?.listen
                    }, placeholder = current.suggestedListen.ifEmpty { "100.64.0.10:8200" }, enabled = writable,
                        modifier = Modifier.padding(top = 14.dp).k("forward.listen.input").padding(16.dp, 14.dp),
                        inputModifier = Modifier.k("field.0"), labelModifier = Modifier.k("field.0.label"))
                }
            }
            owner?.let { Note(Tone.WARN, "这个地址正由 ${it.name} 使用，可以在下面接过它。") }
            if (full && current.suggestedListen.isNotEmpty() && current.suggestedListen != current.listen) {
                BasicText("建议地址：${current.suggestedListen}", Modifier.padding(top = 4.dp), style = lineType(13, 20, color = c.soft))
            }
            if (adopting) Note(text = "正在接过地址，暂时不能修改统一端口。")
            if (!connected) ErrorBar("推理机器离线，暂时不能修改统一端口。")
            if (current.outdated) Note(Tone.WARN, "统一端口程序版本已更新，需要重启使其生效。",
                Modifier.padding(top = 10.dp).k("forward.outdated"), actions = if (!full) null else {
                    { Pill("重启统一端口", main = true, enabled = writable, onClick = ::restart,
                        modifier = Modifier.k("forward.outdated.restart")) }
                })

            SectionHead("模型标识 ${current.models.size}", modifier = Modifier.padding(top = GroupGap), tag = "cap.0")
            if (current.models.isEmpty()) {
                BasicText("当前还没有挂载到统一端口的模型标识。", style = type(13, 450, c.soft))
            } else Group(tag = "group.1") {
                current.models.forEachIndexed { idx, item ->
                    val target = machine.instances.find { it.id == item.instanceId }
                    if (target == null) BasicText(item.modelId, Modifier.padding(16.dp), style = lineType(15, 22))
                    else {
                        var bounds by remember { mutableStateOf<Rect?>(null) }
                        GoRow(item.modelId, { nav.openDetail(target.id, bounds) }, "go.$idx", target.name,
                            modifier = Modifier.trackBounds { bounds = it })
                    }
                }
            }
            if (full && draftSynced) Group(Modifier.padding(top = GroupGap), tag = "group.2") {
                MoreRow("密钥与证书", open == "keys", { toggle("keys") }, tag = "forward.security",
                    subtitle = if (current.tlsCert.isEmpty()) "没有设置证书" else "已设置证书") {
                    Column(Modifier.padding(horizontal = 16.dp)) {
                        val paths = listOf("密钥文件" to current.keyFile, "证书" to current.tlsCert, "私钥文件" to current.tlsKey)
                        paths.forEachIndexed { i, (name, path) ->
                            val line = Modifier.fillMaxWidth().edgeLine(c.line).padding(vertical = 10.dp)
                            @Composable fun values(label: Modifier) {
                                BasicText(name, label.k("facts.key.$i"), style = type(14, 450, c.soft))
                                BasicText(path.ifEmpty { "未设置" }.wrappable(), Modifier.k("facts.value.$i"), style = type())
                            }
                            if (LocalDensity.current.fontScale > 1.15f) Column(line, Arrangement.spacedBy(2.dp)) { values(Modifier) }
                            else Row(line, Arrangement.spacedBy(12.dp)) { values(Modifier.width(96.dp)) }
                        }
                    }
                }
                if (adoptCandidates.isNotEmpty()) MoreRow("接过地址", open == "adopt", { toggle("adopt") },
                    tag = "forward.adopt", subtitle = "改用某个生产实例正在用的地址") {
                    GroupRows {
                        adoptCandidates.forEachIndexed { idx, inst ->
                            val running = inst.state == RunState.RUNNING
                            RadioRow(inst.name, running && inst.id == adoptInstanceId && inst.revisionId == adoptBaseRev, {
                                if (inst.id != adoptInstanceId || inst.revisionId != adoptBaseRev) {
                                    adoptInstanceId = inst.id
                                    adoptBaseRev = inst.revisionId
                                }
                            }, "forward.target.$idx", running && writable, subtitle = inst.address.ifEmpty { "无直连地址" },
                                badge = if (running) null else "需先启动实例" to StaticTone.NEUTRAL)
                        }
                        Column(Modifier.padding(16.dp, 14.dp), Arrangement.spacedBy(12.dp)) {
                            MonoField("模型标识", adoptIdsText, { adoptDraft = it }, placeholder = "chatbot",
                                modifier = Modifier.k("forward.adopt.ids"), inputModifier = Modifier.k("field.1"),
                                labelModifier = Modifier.k("field.1.label"))
                            Btn("接过地址", wide = true, modifier = Modifier.k("forward.adopt.btn"),
                                enabled = writable && adoptTarget?.revisionId == adoptBaseRev && splitModelIds(adoptIdsText).isNotEmpty(),
                                onClick = {
                                    val target = adoptTarget ?: return@Btn
                                    val ids = splitModelIds(adoptIdsText)
                                    if (ids.isEmpty()) return@Btn
                                    adoptConfirm = AdoptConfirm(target.id, target.name, target.address,
                                        adoptBaseRev.ifEmpty { target.revisionId }, ids)
                                })
                        }
                    }
                }
            }
            SaveBar("保存", active = isDirty, enabled = writable && owner == null, busy = busy,
                onDiscard = { syncDraft(current, force = true); error = null }, onSave = { saveSettings() })
        }

        SureSheet(open = closeRisk != null && writable, label = "关闭统一端口", title = "确认关闭统一端口？",
            text = closeRisk.orEmpty(), confirmLabel = "确认关闭",
            onDismiss = { closeRisk = null }, onConfirm = {
                if (closeRisk == null) return@SureSheet
                closeRisk = null
                if (writable && !enabledDraft) saveSettings(confirmedClose = true)
            })
        val confirm = adoptConfirm
        SureSheet(
            open = confirm != null && writable,
            label = "确认接过地址",
            title = "让统一端口接过 ${confirm?.name.orEmpty()} 的地址？",
            text = "统一端口将改用 ${confirm?.address.orEmpty()}，${confirm?.name.orEmpty()} 会换到回环直连地址并重启一次。统一端口将改用该生产实例的密钥设置，所有挂在统一端口上的模型都会共用同一套鉴权，原有统一端口密钥会失效。",
            confirmLabel = "确认接过",
            onDismiss = { adoptConfirm = null },
            onConfirm = {
                val snap = confirm ?: return@SureSheet
                if (!writable || snap != adoptConfirm || adoptTarget?.modelIds != adoptBaseIds) return@SureSheet
                adoptConfirm = null
                lock.launch(scope) {
                    readId++
                    error = null
                    when (val res = ops.adoptForward(
                        machine.id,
                        snap.instanceId,
                        snap.baseRev,
                        snap.modelIds,
                    )) {
                        is Reply.Ok -> {
                            send(Action.ShowSnack("已开始接过地址"))
                            if (generation == nav.pageGeneration) nav.openSub(Sub.Tasks)
                        }
                        is Reply.Err -> error = PageError(replyErrorMessage(res), reveal = true)
                    }
                }
            },
        )
    }
}
