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
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.async
import kotlinx.coroutines.delay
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

@Composable
fun TakeoverPage(state: AppState, send: (Action) -> Unit) {
    val nav = LocalNav.current
    val ops = LocalOps.current
    val machine = state.machine
    val c = LocalColors.current

    if (machine == null) {
        PageColumn(Page.OpsSub(Sub.Takeover)) { BackBar("返回管理") { nav.back() } }
        return
    }

    if (machine.scope != Scope.FULL) {
        PageColumn(Page.OpsSub(Sub.Takeover)) {
            BackBar("返回管理") { nav.back() }
            BasicText("接管已有服务", Modifier.k("title"), style = type(26, 550, c.ink, leading = 1.31f))
            PermGate(machine.id, "接管已有服务", "扫描外部推理服务并执行切换需要完全权限。", send)
        }
        return
    }
    val scope = rememberCoroutineScope()

    var services by remember(machine.id) { mutableStateOf<List<TakeoverService>>(emptyList()) }
    var tasks by remember(machine.id) { mutableStateOf(machine.tasks) }
    var loading by remember(machine.id) { mutableStateOf(true) }
    var error by remember(machine.id) { mutableStateOf("") }

    var previewUnit by remember(machine.id) { mutableStateOf<String?>(null) }
    var preview by remember(machine.id) { mutableStateOf<TakeoverPreview?>(null) }
    var previewLoading by remember(machine.id) { mutableStateOf(false) }
    var acceptDiffs by remember(machine.id) { mutableStateOf(false) }
    var busy by remember(machine.id) { mutableStateOf(false) }

    var askSwitch by remember(machine.id) { mutableStateOf(false) }
    var askRestoreTask by remember(machine.id) { mutableStateOf<BgTask?>(null) }

    fun loadAll() {
        scope.launch {
            loading = true
            try {
                error = ""
                val svcDeferred = async { ops.takeoverServices(machine.id) }
                val taskDeferred = async { ops.tasks(machine.id) }
                when (val r = svcDeferred.await()) {
                    is Reply.Ok -> services = r.value
                    is Reply.Err -> error = replyErrorMessage(r)
                }
                when (val r = taskDeferred.await()) {
                    is Reply.Ok -> tasks = r.value
                    is Reply.Err -> Unit
                }
            } finally {
                loading = false
            }
        }
    }

    val connected = machine.isConnected()

    val clock = LocalClock.current
    var expired by remember(preview?.previewId) { mutableStateOf(false) }
    LaunchedEffect(preview) {
        val until = preview?.expiresAt ?: return@LaunchedEffect
        if (until > 0) {
            delay((until - clock.millis()).coerceAtLeast(0))
            expired = true
            askSwitch = false
        }
    }
    fun generate(unit: String) {
        previewUnit = unit
        preview = null
        acceptDiffs = false
        previewLoading = true
        error = ""
        scope.launch {
            try {
                when (val r = ops.previewTakeover(machine.id, unit)) {
                    is Reply.Ok -> preview = r.value
                    is Reply.Err -> {
                        error = replyErrorMessage(r)
                        previewUnit = null
                    }
                }
            } finally {
                previewLoading = false
            }
        }
    }

    LaunchedEffect(machine.id, connected) {
        if (!connected) {
            askSwitch = false
            askRestoreTask = null
        }
        if (connected) {
            loadAll()
        } else if (!machine.loading && services.isEmpty()) {
            loading = false
            error = "暂时连不上推理机器。"
        }
    }

    val restorableTasks = tasks.filter {
        it.kind == "takeover" && it.state.lowercase() in setOf("done", "completed")
    }

    Box(Modifier.fillMaxSize()) {
        PageColumn(Page.OpsSub(Sub.Takeover), onRefresh = ::loadAll) {
            BackBar("返回管理") { nav.back() }
            BasicText("接管已有服务", Modifier.k("title"), style = type(26, 550, c.ink, leading = 1.31f))
            BasicText(
                "把推理机器上已经在运行的外部推理服务转为受管生产实例，保持原地址与密钥不变",
                Modifier.padding(top = 4.dp),
                style = type(13, 450, c.soft),
            )

            if (loading) {
                BusyNote("正在扫描可接管服务…")
                return@PageColumn
            }
            ErrorBar(error, onRetry = ::loadAll)

            SectionCap(
                "发现的服务（${services.size}）",
                action = {
                    Pill("重新扫描", enabled = !loading, onClick = ::loadAll, modifier = Modifier.k("takeover.scan"))
                },
            )
            if (services.isEmpty()) {
                BasicText("没有发现可接管的外部推理服务。", style = type(13, 450, c.soft))
            } else {
                services.forEachIndexed { idx, sv ->
                    val expanded = previewUnit == sv.unitName
                    Column(
                        Modifier.fillMaxWidth()
                            .let { if (idx > 0) it.edgeLine(c.line, top = true) else it }
                            .padding(vertical = 12.dp)
                            .k("takeover.svc.$idx"),
                        verticalArrangement = Arrangement.spacedBy(6.dp),
                    ) {
                        Row(
                            Modifier.fillMaxWidth(),
                            Arrangement.SpaceBetween,
                            Alignment.CenterVertically,
                        ) {
                            BasicText(
                                sv.unitName.wrappable(),
                                Modifier.weight(1f),
                                style = type(14, 600, c.ink).copy(fontFamily = FontFamily.Monospace),
                            )
                            StaticBadge(
                                if (sv.eligible) "可接管" else "暂不支持",
                                if (sv.eligible) StaticTone.GOOD else StaticTone.NEUTRAL,
                            )
                        }
                        val meta = listOfNotNull(
                            sv.listen.takeIf { it.isNotEmpty() },
                            sv.models.joinToString("、").takeIf { it.isNotEmpty() },
                        ).joinToString(" · ")
                        if (meta.isNotEmpty()) {
                            BasicText(meta.wrappable(), style = type(13, 450, c.soft))
                        }
                        if (!sv.eligible && sv.problem.isNotEmpty()) {
                            BasicText(sv.problem, style = type(13, 450, c.soft))
                        }
                        if (sv.eligible) {
                            ExpandRow("查看方案", expanded, enabled = !previewLoading && connected,
                                modifier = Modifier.k("takeover.preview.$idx"), onClick = {
                                    if (expanded) previewUnit = null else generate(sv.unitName)
                                })
                        }

                        Fold(expanded, immediate = expired || preview?.blockers?.isNotEmpty() == true) {
                            if (previewLoading) {
                                BusyNote("正在生成接管方案…")
                            } else {
                                val pv = preview
                                if (pv != null) {
                                    Column(
                                        Modifier.fillMaxWidth()
                                            .clip(RoundedCornerShape(10.dp))
                                            .background(c.surface)
                                            .border(1.dp, c.line, RoundedCornerShape(10.dp))
                                            .padding(12.dp),
                                        verticalArrangement = Arrangement.spacedBy(8.dp),
                                    ) {
                                        BasicText("配置摘要", style = type(14, 600, c.ink))
                                        BasicText(
                                            "服务名：${pv.config.name}\n直连地址：${pv.config.listenHost}:${pv.config.listenPort}\n模型：${pv.config.modelPath}",
                                            style = type(12, 450, c.soft, leading = 1.55f).copy(fontFamily = FontFamily.Monospace),
                                        )

                                        if (pv.blockers.isNotEmpty()) {
                                            Note(
                                                Tone.BAD,
                                                "存在阻塞项，暂时不能切换：\n" + pv.blockers.joinToString("\n"),
                                            )
                                        }

                                        if (pv.differences.isNotEmpty()) {
                                            BasicText("参数差异（${pv.differences.size}）", style = type(13, 600, c.ink))
                                            pv.differences.forEach { d ->
                                                Column(
                                                    Modifier.fillMaxWidth().edgeLine(c.line, top = true).padding(top = 6.dp),
                                                    verticalArrangement = Arrangement.spacedBy(2.dp),
                                                ) {
                                                    BasicText(
                                                        d.flag + if (d.source.isNotEmpty()) "（${d.source}）" else "",
                                                        style = type(12, 600, c.ink).copy(fontFamily = FontFamily.Monospace),
                                                    )
                                                    BasicText("现在：${d.actual}", style = type(12, 450, c.soft))
                                                    BasicText("接管后：${d.expected}", style = type(12, 450, c.ink))
                                                }
                                            }
                                        }

                                        if (pv.ignored.isNotEmpty()) {
                                            BasicText("忽略项", style = type(13, 600, c.soft))
                                            BasicText(pv.ignored.joinToString("、"), style = type(12, 450, c.soft))
                                        }

                                        if (expired) {
                                            ErrorBar("接管方案已过期。")
                                            Pill("重新生成方案", enabled = connected, onClick = { generate(sv.unitName) })
                                        } else {
                                            if (pv.differences.isNotEmpty()) CheckRow(
                                                enabled = connected && !busy && pv.blockers.isEmpty(),
                                                label = "确认接受上述差异",
                                                checked = acceptDiffs,
                                                onToggle = { acceptDiffs = !acceptDiffs },
                                                modifier = Modifier.k("takeover.accept"),
                                            )
                                            Btn(
                                                text = if (busy) "正在切换…" else "确认切换",
                                                kind = BtnKind.MAIN,
                                                wide = true,
                                                enabled = connected && !busy && pv.blockers.isEmpty() && (acceptDiffs || pv.differences.isEmpty()),
                                                onClick = { askSwitch = true },
                                                modifier = Modifier.k("takeover.switch"),
                                            )
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
            }

            if (restorableTasks.isNotEmpty()) {
                SectionCap("近期接管记录（可恢复原服务）")
                restorableTasks.forEachIndexed { idx, task ->
                    Row(
                        Modifier.fillMaxWidth()
                            .let { if (idx > 0) it.edgeLine(c.line, top = true) else it }
                            .padding(vertical = 10.dp),
                        Arrangement.spacedBy(10.dp),
                        Alignment.CenterVertically,
                    ) {
                        Column(Modifier.weight(1f)) {
                            BasicText(task.title.wrappable(), style = type(14, 600, c.ink))
                            BasicText(
                                task.error.ifEmpty { task.step.ifEmpty { task.state } },
                                style = type(13, 450, if (task.isFailed) c.badFg else c.soft),
                            )
                        }
                        Pill(
                            "恢复原服务",
                            enabled = connected && !busy,
                            onClick = { askRestoreTask = task },
                            modifier = Modifier.k("takeover.restore.$idx"),
                        )
                    }
                }
            }
        }

        SureSheet(
            open = connected && askSwitch && preview != null && !expired,
            label = "确认接管切换",
            title = "确认切换到受管生产实例？",
            text = "工具会停掉旧服务、启动新生产实例并做健康与冒烟检查；如新实例无法启动，会自动停掉它并拉回原服务。旧服务文件保留不删。",
            confirmLabel = "确认切换",
            onDismiss = { askSwitch = false },
            onConfirm = {
                val pv = preview ?: return@SureSheet
                if (busy || !askSwitch) return@SureSheet
                askSwitch = false
                if (pv.expiresAt > 0 && pv.expiresAt <= clock.millis()) {
                    expired = true
                    return@SureSheet
                }
                busy = true
                scope.launch {
                    try {
                        error = ""
                        when (val r = ops.switchTakeover(machine.id, pv.previewId, acceptDiffs)) {
                            is Reply.Ok -> {
                                send(Action.ShowSnack("已开始接管切换"))
                                nav.openSub(Sub.Tasks)
                            }
                            is Reply.Err -> error = replyErrorMessage(r)
                        }
                    } finally {
                        busy = false
                    }
                }
            },
        )

        val restoreTarget = askRestoreTask
        SureSheet(
            open = connected && restoreTarget != null,
            label = "确认恢复原服务",
            title = "恢复原服务 ${restoreTarget?.title.orEmpty()}？",
            text = "将停掉接管后的生产实例并恢复原来的服务运行。",
            confirmLabel = "确认恢复",
            onDismiss = { askRestoreTask = null },
            onConfirm = {
                val task = restoreTarget ?: return@SureSheet
                if (busy || task != askRestoreTask) return@SureSheet
                askRestoreTask = null
                busy = true
                scope.launch {
                    try {
                        error = ""
                        when (val r = ops.restoreTakeover(machine.id, task.id)) {
                            is Reply.Ok -> {
                                send(Action.ShowSnack("已开始恢复原服务"))
                                nav.openSub(Sub.Tasks)
                            }
                            is Reply.Err -> error = replyErrorMessage(r)
                        }
                    } finally {
                        busy = false
                    }
                }
            },
        )
    }
}
