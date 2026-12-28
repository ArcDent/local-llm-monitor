package llmon.app.ui.ops

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.text.BasicText
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.semantics.Role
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
    var info by remember(machine.id) { mutableStateOf(machine.forward) }
    var loading by remember(machine.id) { mutableStateOf(machine.forward == null) }
    var error by remember(machine.id) { mutableStateOf("") }
    var busy by remember(machine.id) { mutableStateOf(false) }

    var enabledDraft by remember(machine.id) { mutableStateOf(info?.enabled == true) }
    var listenDraft by remember(machine.id) { mutableStateOf(info?.listen.orEmpty()) }
    var enabledEdited by remember(machine.id) { mutableStateOf(false) }
    var listenEdited by remember(machine.id) { mutableStateOf(false) }
    var draftSynced by remember(machine.id) { mutableStateOf(info != null) }

    val isDirty = full && draftSynced && info != null && (enabledEdited || listenEdited)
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
        info = f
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

    fun reload() {
        scope.launch {
            loading = info == null
            error = ""
            when (val res = ops.forward(machine.id)) {
                is Reply.Ok -> syncDraft(res.value, force = false)
                is Reply.Err -> error = replyErrorMessage(res)
            }
            loading = false
        }
    }

    // GET /forward 允许 READ / OPERATE / FULL 读取。
    LaunchedEffect(machine.id, full, connected) {
        if (connected) {
            reload()
        } else if (!machine.loading && info == null) {
            loading = false
            error = "暂时连不上推理机器。"
        }
    }

    val adoptTarget = runningCandidates.find { it.id == adoptInstanceId }

    Box(Modifier.fillMaxSize()) {
        PageColumn(Page.OpsSub(Sub.Forward), onRefresh = ::reload) {
            BackBar("返回管理") { nav.back() }
            BasicText("统一端口", Modifier.k("title"), style = type(26, 550, c.ink, leading = 1.31f))
            BasicText(
                "调用方只需记一个地址，按请求中的模型标识把请求转给对应生产实例",
                Modifier.padding(top = 4.dp),
                style = type(13, 450, c.soft),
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

            val current = info
            if (current != null) {
                Column(
                    Modifier.fillMaxWidth().padding(top = 16.dp)
                        .edgeLine(c.line, top = false, bottom = true)
                        .padding(bottom = 14.dp),
                    verticalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    Row(
                        Modifier.fillMaxWidth(),
                        Arrangement.SpaceBetween,
                        Alignment.CenterVertically,
                    ) {
                        val (statusLabel, statusTone) = when {
                            !current.enabled -> "未开启" to BadgeTone.NEUTRAL
                            current.state.equals("listening", ignoreCase = true) ||
                                current.state.equals("running", ignoreCase = true) -> "监听中" to BadgeTone.GOOD
                            current.state.equals("starting", ignoreCase = true) -> "启动中" to BadgeTone.WARN
                            current.state.equals("error", ignoreCase = true) -> "异常" to BadgeTone.BAD
                            current.state.isNotEmpty() -> current.state to BadgeTone.NEUTRAL
                            else -> "已开启" to BadgeTone.GOOD
                        }
                        Badge(
                            statusLabel,
                            statusTone,
                            Modifier.k("forward.state"),
                        )
                        val activeText = current.active?.let { "$it 个活跃连接" }.orEmpty()
                        if (activeText.isNotEmpty()) {
                            BasicText(activeText, Modifier.k("forward.active"), style = type(13, 450, c.soft))
                        }
                    }
                    BasicText(
                        current.listen.ifEmpty { "尚未设置监听地址" },
                        Modifier.k("forward.listen"),
                        style = type(15, 600, c.ink).copy(fontFamily = FontFamily.Monospace),
                    )
                    if (current.reason.isNotEmpty()) {
                        BasicText(current.reason, style = type(13, 450, c.warnFg))
                    }
                }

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
                                    enabled = !busy,
                                    onClick = {
                                        scope.launch {
                                            busy = true
                                            error = ""
                                            when (val res = ops.restartForward(machine.id)) {
                                                is Reply.Ok -> {
                                                    syncDraft(res.value)
                                                    send(Action.ShowSnack("已重启统一端口"))
                                                }
                                                is Reply.Err -> error = replyErrorMessage(res)
                                            }
                                            busy = false
                                        }
                                    },
                                    modifier = Modifier.k("forward.outdated.restart"),
                                )
                            }
                        } else null,
                    )
                }

                if (full && draftSynced) {
                    SectionCap("端口与安全设置")
                    SwitchRow(
                        label = "启用统一端口",
                        checked = enabledDraft,
                        enabled = !busy,
                        onToggle = {
                            val next = !enabledDraft
                            enabledDraft = next
                            enabledEdited = next != info?.enabled
                        },
                        modifier = Modifier.k("forward.enable"),
                    )
                    Spacer(Modifier.height(10.dp))
                    MonoField(
                        label = "监听地址",
                        value = listenDraft,
                        onChange = {
                            listenDraft = it
                            listenEdited = it.trim() != info?.listen
                        },
                        placeholder = current.suggestedListen.ifEmpty { "100.64.0.10:8200" },
                        enabled = !busy,
                        modifier = Modifier.k("forward.listen.input"),
                    )
                    if (current.suggestedListen.isNotEmpty()) {
                        BasicText(
                            "建议地址：${current.suggestedListen}",
                            Modifier.padding(top = 4.dp),
                            style = type(12, 450, c.soft),
                        )
                    }
                    val readonlyPaths = listOf(
                        "密钥文件" to current.keyFile,
                        "TLS 证书" to current.tlsCert,
                        "TLS 私钥" to current.tlsKey,
                    ).filter { it.second.isNotEmpty() }
                    if (readonlyPaths.isNotEmpty()) {
                        Column(
                            Modifier.fillMaxWidth().padding(top = 12.dp),
                            verticalArrangement = Arrangement.spacedBy(6.dp),
                        ) {
                            readonlyPaths.forEach { (kLabel, vPath) ->
                                Column {
                                    BasicText(kLabel, style = type(12, 500, c.soft))
                                    BasicText(
                                        vPath,
                                        style = type(12, 450, c.ink).copy(fontFamily = FontFamily.Monospace),
                                    )
                                }
                            }
                        }
                    }
                    Row(
                        Modifier.fillMaxWidth().padding(top = 14.dp),
                        horizontalArrangement = Arrangement.spacedBy(10.dp),
                    ) {
                        Btn(
                            text = if (busy) "正在保存…" else "保存设置",
                            kind = BtnKind.MAIN,
                            enabled = !busy,
                            onClick = {
                                scope.launch {
                                    busy = true
                                    error = ""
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
                                    busy = false
                                }
                            },
                            modifier = Modifier.weight(1f).k("forward.save"),
                        )
                        Btn(
                            text = "重启统一端口",
                            kind = BtnKind.NORMAL,
                            enabled = !busy && current.enabled,
                            onClick = {
                                scope.launch {
                                    busy = true
                                    error = ""
                                    when (val res = ops.restartForward(machine.id)) {
                                        is Reply.Ok -> {
                                            syncDraft(res.value)
                                            send(Action.ShowSnack("已重启统一端口"))
                                        }
                                        is Reply.Err -> error = replyErrorMessage(res)
                                    }
                                    busy = false
                                }
                            },
                            modifier = Modifier.weight(1f).k("forward.restart"),
                        )
                    }
                }

                SectionCap("模型标识清单（${current.models.size}）")
                if (current.models.isEmpty()) {
                    BasicText("当前还没有挂载到统一端口的模型标识。", style = type(13, 450, c.soft))
                } else {
                    current.models.forEachIndexed { idx, item ->
                        val source = remember(item.modelId) { MutableInteractionSource() }
                        Row(
                            Modifier.fillMaxWidth().heightIn(min = 52.dp)
                                .let { if (idx > 0) it.edgeLine(c.line, top = true) else it }
                                .clickable(source, null, role = Role.Button) { nav.openDetail(item.instanceId) }
                                .padding(vertical = 10.dp)
                                .k("forward.model.$idx"),
                            horizontalArrangement = Arrangement.spacedBy(10.dp),
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            Column(Modifier.weight(1f)) {
                                BasicText(
                                    item.modelId,
                                    style = type(14, 600, c.ink).copy(fontFamily = FontFamily.Monospace),
                                )
                                BasicText(
                                    "${item.instanceName.ifEmpty { item.instanceId }} · ${item.state}",
                                    style = type(13, 450, c.soft),
                                )
                            }
                            Icon(Glyph.RIGHT, 16.dp, c.soft)
                        }
                    }
                }

                if (full && adoptCandidates.isNotEmpty()) {
                    SectionCap("接过地址")
                    BasicText(
                        "让统一端口接过某个生产实例正在使用的地址，该实例会自动换到回环直连地址。",
                        Modifier.padding(bottom = 8.dp),
                        style = type(13, 450, c.soft),
                    )
                    adoptCandidates.forEachIndexed { idx, inst ->
                        val isRunning = inst.state == RunState.RUNNING
                        RadioRow(
                            title = inst.name,
                            subtitle = inst.address.ifEmpty { "无直连地址" },
                            badge = if (!isRunning) "需先启动实例" to BadgeTone.NEUTRAL else null,
                            selected = isRunning && inst.id == adoptInstanceId,
                            enabled = isRunning,
                            topDivider = idx > 0,
                            modifier = Modifier.k("forward.adopt.cand.$idx"),
                            onClick = {
                                adoptInstanceId = inst.id
                                adoptBaseRev = inst.revisionId
                                adoptIdsText = inst.modelIds.ifEmpty { listOf(inst.serviceName.ifEmpty { inst.name }) }.joinToString(", ")
                            },
                        )
                    }
                    Spacer(Modifier.height(10.dp))
                    MonoField(
                        label = "接过后使用的模型标识（多个用逗号隔开）",
                        value = adoptIdsText,
                        onChange = { adoptIdsText = it },
                        placeholder = "chatbot",
                        modifier = Modifier.k("forward.adopt.ids"),
                    )
                    Spacer(Modifier.height(12.dp))
                    Btn(
                        text = "让统一端口接过",
                        kind = BtnKind.NORMAL,
                        wide = true,
                        enabled = !busy && adoptTarget != null && splitModelIds(adoptIdsText).isNotEmpty(),
                        onClick = {
                            val target = adoptTarget ?: return@Btn
                            val ids = splitModelIds(adoptIdsText)
                            if (ids.isEmpty()) return@Btn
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
            }
        }

        val confirm = adoptConfirm
        SureSheet(
            open = confirm != null,
            label = "确认接过地址",
            title = "让统一端口接过 ${confirm?.name.orEmpty()} 的地址？",
            text = "统一端口将改用 ${confirm?.address.orEmpty()}，${confirm?.name.orEmpty()} 会换到回环直连地址并重启一次。统一端口将改用该生产实例的密钥设置，所有挂在统一端口上的模型都会共用同一套鉴权，原有统一端口密钥会失效。",
            confirmLabel = "确认接过",
            onDismiss = { adoptConfirm = null },
            onConfirm = {
                val snap = confirm ?: return@SureSheet
                adoptConfirm = null
                scope.launch {
                    busy = true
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
                    busy = false
                }
            },
        )
    }
}
