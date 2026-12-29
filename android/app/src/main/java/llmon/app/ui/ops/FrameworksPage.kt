package llmon.app.ui.ops

import androidx.compose.foundation.layout.*
import androidx.compose.foundation.text.BasicText
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.async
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
import llmon.app.ui.frame.SubmitLock
import llmon.app.ui.k
import llmon.app.ui.parts.*
import llmon.app.ui.theme.*

private val frameworkChoices = listOf(
    "llama.cpp" to "llama.cpp",
    "vllm" to "vLLM",
    "sglang" to "SGLang",
    "ktransformers" to "KTransformers",
    "strata" to "Strata",
)

@Composable
fun FrameworksPage(initialSegment: String, state: AppState, send: (Action) -> Unit) {
    val nav = LocalNav.current
    val ops = LocalOps.current
    val machine = state.machine
    val c = LocalColors.current
    val scope = rememberCoroutineScope()

    if (machine == null) {
        PageColumn(Page.OpsSub(Sub.Frameworks(initialSegment))) { BackBar("返回管理") { nav.back() } }
        return
    }

    val full = machine.scope == Scope.FULL
    val connected = machine.isConnected()
    var seg by remember(machine.id, initialSegment) {
        mutableStateOf(if (initialSegment == "install") "install" else "reg")
    }

    // 已登记状态
    var frameworks by remember(machine.id) { mutableStateOf<List<FrameworkVersion>>(emptyList()) }
    var fwDir by remember(machine.id) { mutableStateOf<FrameworkDirDoc?>(null) }
    var regLoading by remember(machine.id) { mutableStateOf(false) }
    var regError by remember(machine.id) { mutableStateOf("") }
    var busyId by remember(machine.id) { mutableStateOf<String?>(null) }
    var editingDir by remember(machine.id) { mutableStateOf(false) }
    var dirDraft by remember(machine.id) { mutableStateOf("") }
    val dirLock = remember { SubmitLock() }
    var dirGeneration by remember(machine.id) { mutableLongStateOf(0L) }
    val dirDirty = editingDir && full && dirDraft != fwDir?.dir
    DisposableEffect(editingDir, dirDirty, full) {
        if (editingDir && full) {
            nav.setEditor { editingDir = false }
            nav.dirty = dirDirty
        }
        onDispose { nav.setEditor(null); nav.dirty = false }
    }
    var dirErr by remember(machine.id) { mutableStateOf("") }
    var confirmDelete by remember(machine.id) { mutableStateOf<FrameworkVersion?>(null) }

    // 发现与安装状态（仅 FULL 加载）
    var scanResult by remember(machine.id) { mutableStateOf<FrameworkScan?>(null) }
    var scanLoading by remember(machine.id) { mutableStateOf(false) }
    var installError by remember(machine.id) { mutableStateOf("") }
    var pickFw by remember(machine.id) { mutableStateOf("llama.cpp") }
    var releases by remember(machine.id) { mutableStateOf<FrameworkReleases?>(null) }
    var releasesLoading by remember(machine.id) { mutableStateOf(false) }
    var releasesTick by remember(machine.id) { mutableIntStateOf(0) }
    var forceRefreshReleases by remember(machine.id) { mutableStateOf(false) }
    var selectedIndex by remember(machine.id) { mutableStateOf<String?>(null) }
    val selectedAssets = remember(machine.id) { mutableStateMapOf<String, Long>() }
    var installingTag by remember(machine.id) { mutableStateOf<String?>(null) }

    fun loadRegistered() {
        scope.launch {
            regLoading = true
            try {
                regError = ""
                val fwDeferred = async { ops.frameworks(machine.id) }
                // frameworkDir 是 full 权限接口，非 FULL 绝不调用。
                val dirDeferred = if (full) async { ops.frameworkDir(machine.id) } else null
                when (val r = fwDeferred.await()) {
                    is Reply.Ok -> frameworks = r.value
                    is Reply.Err -> regError = replyErrorMessage(r)
                }
                if (dirDeferred != null) {
                    when (val r = dirDeferred.await()) {
                        is Reply.Ok -> fwDir = r.value
                        is Reply.Err -> if (regError.isEmpty()) regError = replyErrorMessage(r)
                    }
                }
            } finally {
                regLoading = false
            }
        }
    }

    LaunchedEffect(machine.id, seg, full, connected) {
        if (seg == "reg") {
            if (connected) {
                loadRegistered()
            } else if (!machine.loading && frameworks.isEmpty()) {
                regLoading = false
                regError = "暂时连不上推理机器。"
            }
        }
    }

    LaunchedEffect(machine.id, seg, pickFw, full, connected, releasesTick) {
        if (seg != "install" || !full) return@LaunchedEffect
        val targetFw = pickFw
        val doRefresh = forceRefreshReleases
        forceRefreshReleases = false
        if (!doRefresh && releases?.framework != targetFw) {
            releases = null
            selectedIndex = null
            selectedAssets.clear()
        }
        if (!connected) {
            releasesLoading = false
            if (!machine.loading && releases == null) installError = "暂时连不上推理机器。"
            return@LaunchedEffect
        }
        releasesLoading = true
        installError = ""
        try {
            when (val r = ops.frameworkReleases(machine.id, targetFw, doRefresh)) {
                is Reply.Ok -> {
                    if (pickFw == targetFw) {
                        releases = r.value
                        selectedIndex = r.value.indexPresets.firstOrNull()?.id
                    }
                }
                is Reply.Err -> {
                    if (pickFw == targetFw) installError = replyErrorMessage(r)
                }
            }
        } finally {
            if (pickFw == targetFw) releasesLoading = false
        }
    }

    Box(Modifier.fillMaxSize()) {
        PageColumn(
            Page.OpsSub(Sub.Frameworks(initialSegment)),
            onRefresh = {
                if (seg == "reg") loadRegistered()
                else if (full) {
                    forceRefreshReleases = true
                    releasesTick++
                }
            },
        ) {
            BackBar("返回管理") { nav.back() }
            BasicText("框架版本", Modifier.k("title"), style = type(26, 550, c.ink, leading = 1.31f))
            Spacer(Modifier.height(10.dp))
            SegBar(
                items = listOf("reg" to "已登记", "install" to "发现与安装"),
                active = seg,
                onSelect = { nav.protect { editingDir = false; seg = it } },
            )

            if (!connected) ErrorBar("推理机器离线，暂时不能修改框架版本。")
            Swap(seg, immediate = !full || !connected || installError.isNotEmpty() || regError.isNotEmpty()) { shownSegment ->
                Column(Modifier.fillMaxWidth()) {
                    if (shownSegment == "reg") {
                        if (!full) {
                            Note(
                                Tone.WARN,
                                "当前密钥仅可查看已登记框架版本；刷新探测、修改框架目录与在线安装需要完全权限。",
                                Modifier.padding(top = 12.dp),
                            )
                        }
                        if (regLoading && frameworks.isEmpty()) {
                            BusyNote("正在读取已登记框架…")
                            return@Column
                        }
                        ErrorBar(regError, onRetry = ::loadRegistered)

                        if (full && fwDir != null) {
                            val dirDoc = fwDir!!
                            SectionCap(
                                "框架目录",
                                action = {
                                    if (!editingDir) {
                                        IconBtn(Glyph.EDIT, "修改框架目录", enabled = connected, onClick = {
                                            dirDraft = dirDoc.dir
                                            dirErr = ""
                                            dirGeneration++
                                            editingDir = true
                                        }, modifier = Modifier.k("fw.dir.edit"))
                                    }
                                },
                            )
                            Swap(editingDir, immediate = dirErr.isNotEmpty()) { editing ->
                                if (editing) {
                                    val requester = remember { FocusRequester() }
                                    InlineEdit(
                                        busy = dirLock.busy,
                                        focusRequester = requester,
                                        inputModifier = Modifier.editFocus(requester, editingDir),
                                        value = dirDraft,
                                        label = "框架目录",
                                        error = dirErr,
                                        onChange = { dirDraft = it; dirErr = "" },
                                        onCancel = { editingDir = false },
                                        onSave = {
                                            val next = dirDraft.trim()
                                            if (next.isEmpty()) {
                                                dirErr = "请填写框架目录路径"
                                                return@InlineEdit
                                            }
                                            if (!connected || !editingDir) return@InlineEdit
                                            val edit = dirGeneration
                                            dirLock.launch(scope) {
                                                val r = ops.setFrameworkDir(machine.id, next)
                                                if (r is Reply.Ok) fwDir = r.value
                                                if (!editingDir || edit != dirGeneration) return@launch
                                                when (r) {
                                                    is Reply.Ok -> {
                                                        editingDir = false
                                                        send(Action.ShowSnack("框架目录已保存"))
                                                    }
                                                    is Reply.Err -> dirErr = replyErrorMessage(r)
                                                }
                                            }
                                        },
                                        topDivider = false,
                                    )
                                } else {
                                    BasicText(
                                        dirDoc.dir.ifEmpty { dirDoc.defaultDir },
                                        Modifier.k("fw.dir.value"),
                                        style = type(13, 450, c.soft).copy(fontFamily = FontFamily.Monospace),
                                    )
                                }
                            }
                        }

                        SectionCap("已登记框架（${frameworks.size}）")
                        if (frameworks.isEmpty()) {
                            BasicText("还没有已登记的框架版本。", style = type(13, 450, c.soft))
                        } else {
                            frameworks.forEachIndexed { idx, fw ->
                                val isBusy = busyId == fw.id
                                Column(
                                    Modifier.fillMaxWidth()
                                        .let { if (idx > 0) it.edgeLine(c.line, top = true) else it }
                                        .padding(vertical = 12.dp)
                                        .k("fw.reg.$idx"),
                                    verticalArrangement = Arrangement.spacedBy(4.dp),
                                ) {
                                    Row(
                                        Modifier.fillMaxWidth(),
                                        Arrangement.SpaceBetween,
                                        Alignment.CenterVertically,
                                    ) {
                                        BasicText("${fw.framework} ${fw.version}".trim().wrappable(), Modifier.weight(1f), style = type(15, 600, c.ink))
                                        val badgeTone = when (fw.state.lowercase()) {
                                            "ready", "ok" -> StaticTone.GOOD
                                            "error", "failed", "missing" -> StaticTone.BAD
                                            else -> StaticTone.NEUTRAL
                                        }
                                        val badgeLabel = if (fw.state.equals("ready", ignoreCase = true)) "就绪" else fw.state.ifEmpty { "已登记" }
                                        StaticBadge(badgeLabel, badgeTone)
                                    }
                                    if (fw.installKind.isNotEmpty()) {
                                        BasicText("安装方式：${fw.installKind}", style = type(12, 450, c.soft))
                                    }
                                    val path = fw.binaryPath.ifEmpty { fw.installRoot }
                                    if (path.isNotEmpty()) {
                                        BasicText(
                                            path.wrappable(),
                                            style = type(12, 400, c.soft).copy(fontFamily = FontFamily.Monospace),
                                        )
                                    }
                                    if (fw.problem.isNotEmpty()) {
                                        BasicText(fw.problem, style = type(13, 450, c.badFg))
                                    }
                                    if (full) {
                                        FlowRow(
                                            Modifier.padding(top = 4.dp),
                                            horizontalArrangement = Arrangement.spacedBy(8.dp),
                                        ) {
                                            Pill(
                                                if (isBusy) "探测中…" else "刷新探测",
                                                enabled = connected && busyId == null,
                                                onClick = {
                                                    scope.launch {
                                                        busyId = fw.id
                                                        try {
                                                            regError = ""
                                                            when (val r = ops.refreshFramework(machine.id, fw.id)) {
                                                                is Reply.Ok -> {
                                                                    frameworks = frameworks.map { if (it.id == fw.id) r.value else it }
                                                                    send(Action.ShowSnack("已完成 ${fw.framework} ${fw.version} 探测"))
                                                                }
                                                                is Reply.Err -> regError = replyErrorMessage(r)
                                                            }
                                                        } finally {
                                                            busyId = null
                                                        }
                                                    }
                                                },
                                                modifier = Modifier.k("fw.refresh.$idx"),
                                            )
                                            Pill(
                                                "取消登记",
                                                enabled = connected && busyId == null,
                                                onClick = { confirmDelete = fw },
                                                modifier = Modifier.k("fw.del.$idx"),
                                            )
                                        }
                                    }
                                }
                            }
                        }
                    } else {
                        if (!full) {
                            PermGate(machine.id, "发现与安装", "扫描推理机器上的框架或在线下载安装需要完全权限。", send)
                            return@Column
                        }

                        ErrorBar(installError)

                        SectionCap(
                            "扫描未登记框架",
                            action = {
                                Pill(
                                    if (scanLoading) "扫描中…" else "扫描推理机器上的框架",
                                    enabled = !scanLoading,
                                    onClick = {
                                        scope.launch {
                                            scanLoading = true
                                            try {
                                                installError = ""
                                                when (val r = ops.installedFrameworks(machine.id)) {
                                                    is Reply.Ok -> scanResult = r.value
                                                    is Reply.Err -> installError = replyErrorMessage(r)
                                                }
                                            } finally {
                                                scanLoading = false
                                            }
                                        }
                                    },
                                    modifier = Modifier.k("fw.scan"),
                                )
                            },
                        )
                        val scanned = scanResult
                        if (scanned != null) {
                            if (scanned.candidates.isEmpty()) {
                                BasicText("未发现新的未登记框架。", style = type(13, 450, c.soft))
                            } else {
                                scanned.candidates.forEachIndexed { idx, cand ->
                                    Row(
                                        Modifier.fillMaxWidth()
                                            .let { if (idx > 0) it.edgeLine(c.line, top = true) else it }
                                            .padding(vertical = 10.dp),
                                        Arrangement.spacedBy(10.dp),
                                        Alignment.CenterVertically,
                                    ) {
                                        Column(Modifier.weight(1f)) {
                                            BasicText("${cand.framework} ${cand.version}".trim(), style = type(14, 600, c.ink))
                                            BasicText(
                                                cand.binaryPath.ifEmpty { cand.installRoot }.wrappable(),
                                                style = type(12, 400, c.soft).copy(fontFamily = FontFamily.Monospace),
                                            )
                                        }
                                        Pill(
                                            "登记",
                                            main = true,
                                            onClick = {
                                                scope.launch {
                                                    installError = ""
                                                    when (val r = ops.registerFramework(machine.id, cand)) {
                                                        is Reply.Ok -> {
                                                            frameworks = frameworks.filterNot { it.id == r.value.id } + r.value
                                                            scanResult = scanned.copy(candidates = scanned.candidates.filterIndexed { i, _ -> i != idx })
                                                            send(Action.ShowSnack("已登记 ${r.value.framework} ${r.value.version}"))
                                                        }
                                                        is Reply.Err -> installError = replyErrorMessage(r)
                                                    }
                                                }
                                            },
                                            modifier = Modifier.k("fw.register.$idx"),
                                        )
                                    }
                                }
                            }
                        }

                        SectionCap(
                            "在线安装",
                            action = {
                                Pill(
                                    "刷新列表",
                                    enabled = !releasesLoading,
                                    onClick = {
                                        forceRefreshReleases = true
                                        releasesTick++
                                    },
                                )
                            },
                        )
                        FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                            frameworkChoices.forEach { (apiKey, label) ->
                                Chip(
                                    label = label,
                                    selected = pickFw == apiKey,
                                    onClick = {
                                        if (pickFw != apiKey) {
                                            pickFw = apiKey
                                            releases = null
                                            selectedIndex = null
                                            selectedAssets.clear()
                                            installError = ""
                                            forceRefreshReleases = false
                                        }
                                    },
                                    modifier = Modifier.k("fw.pick.$apiKey"),
                                )
                            }
                        }

                        val relDoc = releases?.takeIf { it.framework == pickFw }
                        if (relDoc != null && relDoc.indexPresets.isNotEmpty()) {
                            Spacer(Modifier.height(10.dp))
                            BasicText("包来源", style = type(13, 500, c.soft))
                            FlowRow(Modifier.padding(top = 4.dp), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                                relDoc.indexPresets.forEach { preset ->
                                    Chip(preset.name, selectedIndex == preset.id, { selectedIndex = preset.id })
                                }
                            }
                        }

                        Spacer(Modifier.height(8.dp))
                        if (releasesLoading) {
                            BusyNote("正在读取可安装版本…")
                        } else if (relDoc != null) {
                            if (relDoc.releases.isEmpty()) {
                                BasicText("暂无可安装版本。", style = type(13, 450, c.soft))
                            } else {
                                relDoc.releases.forEachIndexed { idx, rel ->
                                    val pickedAssetId = selectedAssets[rel.tag]
                                        ?: rel.assets.firstOrNull { it.recommended && it.installable }?.id
                                        ?: rel.assets.firstOrNull { it.installable }?.id
                                    val pickedAsset = rel.assets.find { it.id == pickedAssetId }
                                    Column(
                                        Modifier.fillMaxWidth()
                                            .let { if (idx > 0) it.edgeLine(c.line, top = true) else it }
                                            .padding(vertical = 12.dp)
                                            .k("fw.rel.$idx"),
                                        verticalArrangement = Arrangement.spacedBy(6.dp),
                                    ) {
                                        Row(
                                            Modifier.fillMaxWidth(),
                                            Arrangement.SpaceBetween,
                                            Alignment.CenterVertically,
                                        ) {
                                            FlowRow(
                                                Modifier.weight(1f),
                                                horizontalArrangement = Arrangement.spacedBy(6.dp),
                                                itemVerticalAlignment = Alignment.CenterVertically,
                                            ) {
                                                BasicText(rel.name.ifEmpty { rel.tag }, style = type(14, 600, c.ink))
                                                if (rel.recommended) StaticBadge("推荐", StaticTone.ACCENT)
                                                if (rel.prerelease) StaticBadge("预览版", StaticTone.NEUTRAL)
                                            }
                                            Pill(
                                                if (installingTag == rel.tag) "提交中…" else "下载并安装",
                                                main = rel.recommended,
                                                enabled = connected && rel.installable && installingTag == null && (rel.assets.isEmpty() || pickedAsset != null),
                                                onClick = {
                                                    val activeDoc = releases?.takeIf { it.framework == pickFw } ?: return@Pill
                                                    scope.launch {
                                                        installingTag = rel.tag
                                                        try {
                                                            installError = ""
                                                            when (val r = ops.downloadFramework(
                                                                machineId = machine.id,
                                                                framework = activeDoc.framework,
                                                                tag = rel.tag,
                                                                assetId = pickedAsset?.id,
                                                                indexPreset = selectedIndex,
                                                            )) {
                                                                is Reply.Ok -> {
                                                                    send(Action.ShowSnack("已开始下载安装 ${activeDoc.framework} ${rel.tag}"))
                                                                    nav.openSub(Sub.Tasks)
                                                                }
                                                                is Reply.Err -> installError = replyErrorMessage(r)
                                                            }
                                                        } finally {
                                                            installingTag = null
                                                        }
                                                    }
                                                },
                                                modifier = Modifier.k("fw.install.$idx"),
                                            )
                                        }
                                        if (!rel.installable && rel.unavailableReason.isNotEmpty()) {
                                            BasicText(rel.unavailableReason, style = type(12, 450, c.warnFg))
                                        }
                                        if (rel.assets.isNotEmpty()) {
                                            FlowRow(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                                                rel.assets.forEach { asset ->
                                                    val label = buildString {
                                                        append(asset.backend.ifEmpty { asset.name })
                                                        if (asset.size > 0L) append(" · ${Words.gib(asset.size)}")
                                                        if (asset.recommended) append("（推荐）")
                                                    }
                                                    Chip(
                                                        label = label,
                                                        selected = asset.id == pickedAssetId,
                                                        enabled = asset.installable,
                                                        onClick = { selectedAssets[rel.tag] = asset.id },
                                                    )
                                                }
                                            }
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }

        val target = confirmDelete
        SureSheet(
            open = target != null && connected && full,
            label = "取消登记框架版本",
            title = "取消登记 ${target?.framework.orEmpty()} ${target?.version.orEmpty()}？",
            text = "取消登记后，开启生产将不能再选择这个框架版本。",
            confirmLabel = "取消登记",
            onDismiss = { confirmDelete = null },
            onConfirm = {
                val fw = target ?: return@SureSheet
                confirmDelete = null
                scope.launch {
                    busyId = fw.id
                    try {
                        regError = ""
                        when (val r = ops.deleteFramework(machine.id, fw.id)) {
                            is Reply.Ok -> {
                                frameworks = frameworks.filterNot { it.id == fw.id }
                                send(Action.ShowSnack("已取消登记 ${fw.framework} ${fw.version}"))
                            }
                            is Reply.Err -> regError = replyErrorMessage(r)
                        }
                    } finally {
                        busyId = null
                    }
                }
            },
        )
    }
}
