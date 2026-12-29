package llmon.app.ui.ops

import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.text.BasicText
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.toggleableState
import androidx.compose.ui.state.ToggleableState
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.launch
import llmon.app.core.*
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
    val ops = LocalOps.current
    val machine = state.machine
    val c = LocalColors.current
    val scope = rememberCoroutineScope()

    if (machine == null) {
        PageColumn(Page.OpsSub(Sub.Forward)) { BackBar("返回管理") { nav.back() } }
        return
    }

    val full = machine.scope == Scope.FULL
    val connected = machine.isConnected()
    var liveInfo by remember(machine.id) { mutableStateOf(machine.forward) }
    var loading by remember(machine.id) { mutableStateOf(machine.forward == null) }
    var error by remember(machine.id) { mutableStateOf("") }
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
    var adoptIdsText by remember(machine.id) {
        val first = runningCandidates.firstOrNull()
        mutableStateOf(first?.modelIds?.ifEmpty { listOf(first.serviceName.ifEmpty { first.name }) }?.joinToString(", ").orEmpty())
    }
    var adoptConfirm by remember(machine.id) { mutableStateOf<AdoptConfirm?>(null) }

    LaunchedEffect(runningCandidates) {
        if (runningCandidates.none { it.id == adoptInstanceId }) {
            val first = runningCandidates.firstOrNull()
            adoptInstanceId = first?.id.orEmpty()
            adoptBaseRev = first?.revisionId.orEmpty()
            adoptIdsText = first?.modelIds?.ifEmpty { listOf(first.serviceName.ifEmpty { first.name }) }?.joinToString(", ").orEmpty()
        }
    }

    LaunchedEffect(machine.instances, adoptConfirm) {
        val confirm = adoptConfirm ?: return@LaunchedEffect
        val live = machine.instances.find { it.id == confirm.instanceId }
        if (live == null || live.state != RunState.RUNNING || live.revisionId != confirm.baseRev) {
            adoptConfirm = null
            error = "目标生产实例状态或配置已变化，请重新选择后再确认。"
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
            error = ""
            try {
                val res = ops.forward(machine.id)
                if (read != readId) return@launch
                when (res) {
                    is Reply.Ok -> syncDraft(res.value)
                    is Reply.Err -> error = replyErrorMessage(res)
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
            error = "暂时连不上推理机器。"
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
            error = ""
            when (val res = ops.restartForward(machine.id)) {
                is Reply.Ok -> {
                    syncDraft(res.value)
                    send(Action.ShowSnack("已重启统一端口"))
                }
                is Reply.Err -> error = replyErrorMessage(res)
            }
        }
    }

    val listen = listenDraft.trim()
    val owner by rememberUpdatedState(machine.instances.find { listen != liveInfo?.listen && it.address == listen && listen.isNotEmpty() })
    fun saveSettings(confirmedClose: Boolean = false) {
        if (!writable || owner != null || !enabledEdited && !listenEdited) return
        lock.launch(scope) {
            readId++
            error = ""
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
                is Reply.Err -> error = replyErrorMessage(res)
            }
        }
    }

    val adoptTarget = runningCandidates.find { it.id == adoptInstanceId }

    Box(Modifier.fillMaxSize()) {
        PageColumn(Page.OpsSub(Sub.Forward), onRefresh = ::reload) {
            BackBar("返回管理") { nav.back() }
            BasicText("统一端口", Modifier.k("title"), style = type(26, 550, c.ink, leading = 1.31f))
            BasicText(
                "调用方只需记一个地址，按请求中的模型标识转发给对应生产实例",
                Modifier.padding(top = 4.dp).k("sub"),
                style = type(13, 450, c.soft, 1.54f),
            )

            if (!full) {
                Note(
                    Tone.WARN,
                    "当前密钥为只读视图，修改监听设置或接过地址需要完全权限的管理密钥。",
                    Modifier.padding(top = 12.dp),
                )
            }

            if (loading) {
                BusyNote("正在读取统一端口状态…")
                return@PageColumn
            }
            ErrorBar(error, onRetry = ::reload)

            val current = liveInfo
            if (current != null) {
                Column(
                    Modifier.fillMaxWidth().padding(top = 14.dp)
                        .edgeLine(c.line, top = false, bottom = true)
                        .padding(bottom = 15.dp),
                    verticalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    WrapEndRow(gap = 8.dp, modifier = Modifier.fillMaxWidth()) {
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
                        Row(horizontalArrangement = Arrangement.spacedBy(6.dp), verticalAlignment = Alignment.CenterVertically) {
                            StateMark(status)
                            val ink = when {
                                status == RunState.FAILED -> c.badFg
                                waiting -> c.warnFg
                                else -> c.soft
                            }
                            BasicText(label, Modifier.k("entry.state"), style = type(13, 450, ink, 1.54f))
                        }
                        if (current.enabled && current.active != null) BasicText(
                            "${current.models.size} 个标识 · ${current.active} 个活跃请求", Modifier.k("entry.meta"), style = type(13, 450, c.soft, 1.54f))
                    }
                    FlowRow(horizontalArrangement = Arrangement.spacedBy(10.dp), verticalArrangement = Arrangement.spacedBy(4.dp),
                        itemVerticalAlignment = Alignment.CenterVertically) {
                        BasicText(current.listen.ifEmpty { "尚未设置监听地址" }, Modifier.k("entry.addr"),
                            style = type(12.5f, 450, c.ink).copy(fontFamily = FontFamily.Monospace))
                        if (full) Pill("重启", enabled = writable && current.enabled, onClick = ::restart,
                            modifier = Modifier.k("entry.act.0"), textModifier = Modifier.k("entry.act.0.text"))
                    }
                    if (current.reason.isNotEmpty()) {
                        BasicText(current.reason, style = type(13, 450, c.warnFg))
                    }
                }

                if (adopting) Note(text = "正在接过地址，暂时不能修改统一端口。")
                if (!connected) ErrorBar("推理机器离线，暂时不能修改统一端口。")
                if (current.outdated) {
                    Note(
                        Tone.WARN,
                        "统一端口程序版本已更新，需要重启使其生效。",
                        Modifier.padding(top = 10.dp).k("forward.outdated"),
                        actions = if (full) {
                            {
                                Pill(
                                    if (busy) "正在重启…" else "重启统一端口",
                                    main = true,
                                    enabled = writable,
                                    onClick = ::restart,
                                    modifier = Modifier.k("forward.outdated.restart"),
                                )
                            }
                        } else null,
                    )
                }

                BasicText("模型标识（${current.models.size}）", Modifier.padding(top = 20.dp, bottom = 4.dp).k("cap.0"),
                    style = type(13, 500, c.soft, 1.54f))
                if (current.models.isEmpty()) {
                    BasicText("当前还没有挂载到统一端口的模型标识。", style = type(13, 450, c.soft))
                } else current.models.forEachIndexed { idx, item ->
                    val target = machine.instances.find { it.id == item.instanceId }
                    if (target == null) BasicText(item.modelId, style = type(14, 450, c.ink))
                    else OpsGoRow("go.$idx", item.modelId, right = target.name, topDivider = idx > 0) { nav.openDetail(target.id, it) }
                }

                if (full && draftSynced) {
                    BasicText("端口与安全设置", Modifier.padding(top = 28.dp, bottom = 4.dp).k("cap.1"),
                        style = type(13, 500, c.soft, 1.54f))
                    Row(Modifier.fillMaxWidth().heightIn(min = 52.dp).k("switch.0")
                        .semantics { toggleableState = ToggleableState(enabledDraft) }
                        .rowPress(rememberPressProgress(writable), Role.Switch) {
                            enabledDraft = !enabledDraft
                            enabledEdited = enabledDraft != liveInfo?.enabled
                        }, Arrangement.spacedBy(12.dp), Alignment.CenterVertically) {
                        BasicText("开启统一端口", Modifier.weight(1f).k("switch.0.name"), style = type(14, 450, if (writable) c.ink else c.soft))
                        SwitchTrack(enabledDraft, writable, Modifier.k("switch.0.knob"))
                    }
                    Spacer(Modifier.height(14.dp))
                    MonoField(
                        label = "监听地址与端口",
                        value = listenDraft,
                        onChange = {
                            listenDraft = it
                            listenEdited = it.trim() != liveInfo?.listen
                        },
                        placeholder = current.suggestedListen.ifEmpty { "100.64.0.10:8200" },
                        enabled = writable,
                        modifier = Modifier.k("forward.listen.input"),
                        inputModifier = Modifier.k("field.0"), labelModifier = Modifier.k("field.0.label"),
                    )
                    owner?.let { Note(Tone.WARN, "地址由 ${it.name} 使用，请在下方接过地址。") }
                    if (current.suggestedListen.isNotEmpty() && current.suggestedListen != current.listen) {
                        BasicText(
                            "建议地址：${current.suggestedListen}",
                            Modifier.padding(top = 4.dp),
                            style = type(12, 450, c.soft),
                        )
                    }
                    Spacer(Modifier.height(28.dp))
                    val paths = listOf("密钥文件" to current.keyFile, "证书" to current.tlsCert, "私钥文件" to current.tlsKey)
                    paths.forEachIndexed { i, (name, path) ->
                        val line = Modifier.fillMaxWidth().edgeLine(c.line).padding(top = 11.dp, bottom = 10.dp)
                        @Composable fun values(label: Modifier) {
                            BasicText(name, label.k("facts.key.$i"), style = type(14, 450, c.soft))
                            BasicText(path.ifEmpty { "未设置" }.wrappable(), Modifier.k("facts.value.$i"), style = type(14, 450, c.ink))
                        }
                        if (LocalDensity.current.fontScale > 1.15f) Column(line, Arrangement.spacedBy(2.dp)) { values(Modifier) }
                        else Row(line, Arrangement.spacedBy(12.dp)) { values(Modifier.width(96.dp)) }
                    }
                }

                if (full && adoptCandidates.isNotEmpty()) {
                    BasicText("接过地址", Modifier.padding(top = 20.dp, bottom = 8.dp).k("cap.2"),
                        style = type(13, 500, c.soft, 1.54f))
                    // 保留回环地址和暂时不能选择的实例，候选项多时不挤走下方的模型标识。
                    Row(Modifier.horizontalScroll(rememberScrollState()), Arrangement.spacedBy(8.dp), Alignment.CenterVertically) {
                        adoptCandidates.forEachIndexed { idx, inst ->
                            val running = inst.state == RunState.RUNNING
                            Chip("${inst.name} · ${inst.address.ifEmpty { "无直连地址" }}",
                                selected = running && inst.id == adoptInstanceId && inst.revisionId == adoptBaseRev,
                                enabled = running && writable,
                                modifier = Modifier.k("chip.$idx"),
                                onClick = {
                                    adoptInstanceId = inst.id
                                    adoptBaseRev = inst.revisionId
                                    adoptIdsText = inst.modelIds.ifEmpty { listOf(inst.serviceName.ifEmpty { inst.name }) }.joinToString(", ")
                                },
                            )
                            if (!running) StaticBadge("需先启动实例")
                        }
                    }
                    Spacer(Modifier.height(14.dp))
                    MonoField(
                        label = "模型标识",
                        value = adoptIdsText,
                        onChange = { adoptIdsText = it },
                        placeholder = "chatbot",
                        modifier = Modifier.k("forward.adopt.ids"),
                        inputModifier = Modifier.k("field.1"), labelModifier = Modifier.k("field.1.label"),
                    )
                    Pill(
                        text = "接过地址",
                        enabled = writable && adoptTarget?.revisionId == adoptBaseRev && splitModelIds(adoptIdsText).isNotEmpty(),
                        onClick = {
                            val target = adoptTarget ?: return@Pill
                            val ids = splitModelIds(adoptIdsText)
                            if (ids.isEmpty()) return@Pill
                            adoptConfirm = AdoptConfirm(
                                instanceId = target.id,
                                name = target.name,
                                address = target.address,
                                baseRev = adoptBaseRev.ifEmpty { target.revisionId },
                                modelIds = ids,
                            )
                        },
                        modifier = Modifier.k("forward.adopt.btn"),
                    )
                }
                DockFormSlot(DockForm.ConfigSave, active = isDirty) { compact ->
                    Column(Modifier.fillMaxWidth(), Arrangement.spacedBy(6.dp)) {
                        if (!compact) Row(Modifier.fillMaxWidth().padding(horizontal = 2.dp), Arrangement.spacedBy(8.dp), Alignment.CenterVertically) {
                            BasicText("统一端口有未保存的改动", Modifier.weight(1f), style = type(13, 500, c.soft))
                            Pill("放弃", immediate = true, enabled = !busy, onClick = {
                                syncDraft(current, force = true)
                                error = ""
                            }, modifier = Modifier.k("forward.discard"))
                        }
                        Btn(if (busy) "正在保存" else "保存端口设置", BtnKind.MAIN, { saveSettings() }, small = true,
                            immediate = true, enabled = writable && owner == null, modifier = Modifier.fillMaxWidth().k("forward.save"))
                    }
                }
            }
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
                if (!writable || snap != adoptConfirm) return@SureSheet
                adoptConfirm = null
                lock.launch(scope) {
                    error = ""
                    when (val res = ops.adoptForward(
                        machine.id,
                        snap.instanceId,
                        snap.baseRev,
                        snap.modelIds,
                    )) {
                        is Reply.Ok -> {
                            send(Action.ShowSnack("已开始接过地址"))
                            nav.openSub(Sub.Tasks)
                        }
                        is Reply.Err -> error = replyErrorMessage(res)
                    }
                }
            },
        )
    }
}
