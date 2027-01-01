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
import llmon.app.ui.frame.SubmitBar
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

private val InstalledFramework.location get() = framework to binaryPath.ifEmpty { installRoot }

@Composable
fun FrameworksPage(initialSegment: String, state: AppState, send: (Action) -> Unit) {
    val nav = LocalNav.current
    val generation = nav.activation(Page.OpsSub(Sub.Frameworks(initialSegment)))
    val ops = LocalOps.current
    val machine = state.machine
    val c = LocalColors.current
    val scope = rememberCoroutineScope()

    if (machine == null) {
        PageColumn(Page.OpsSub(Sub.Frameworks(initialSegment))) { BackBar("返回管理", "框架版本") { nav.back() } }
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
    var regError by remember(machine.id) { mutableStateOf<PageError?>(null) }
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
    val registering = remember(machine.id) { mutableStateSetOf<Pair<String, String>>() }
    var scanResult by remember(machine.id) { mutableStateOf<FrameworkScan?>(null) }
    var scanLoading by remember(machine.id) { mutableStateOf(false) }
    var installError by remember(machine.id) { mutableStateOf<PageError?>(null) }
    var pickFw by remember(machine.id) { mutableStateOf("llama.cpp") }
    var releases by remember(machine.id) { mutableStateOf<FrameworkReleases?>(null) }
    var releasesLoading by remember(machine.id) { mutableStateOf(false) }
    var releasesTick by remember(machine.id) { mutableIntStateOf(0) }
    var forceRefreshReleases by remember(machine.id) { mutableStateOf(false) }
    var selectedIndex by remember(machine.id) { mutableStateOf<String?>(null) }
    val selectedAssets = remember(machine.id) { mutableStateMapOf<String, Long>() }
    var selectedTag by remember(machine.id) { mutableStateOf("") }
    val install = remember(machine.id) { SubmitLock() }

    fun loadRegistered() {
        scope.launch {
            regLoading = true
            try {
                regError = null
                val fwDeferred = async { ops.frameworks(machine.id) }
                // frameworkDir 是 full 权限接口，非 FULL 绝不调用。
                val dirDeferred = if (full) async { ops.frameworkDir(machine.id) } else null
                when (val r = fwDeferred.await()) {
                    is Reply.Ok -> frameworks = r.value
                    is Reply.Err -> regError = PageError(replyErrorMessage(r))
                }
                if (dirDeferred != null) {
                    when (val r = dirDeferred.await()) {
                        is Reply.Ok -> fwDir = r.value
                        is Reply.Err -> if (regError == null) regError = PageError(replyErrorMessage(r))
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
                regError = PageError("暂时连不上推理机器。")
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
            selectedTag = ""
        }
        if (!connected) {
            releasesLoading = false
            if (!machine.loading && releases == null) installError = PageError("暂时连不上推理机器。")
            return@LaunchedEffect
        }
        releasesLoading = true
        installError = null
        try {
            when (val r = ops.frameworkReleases(machine.id, targetFw, doRefresh)) {
                is Reply.Ok -> {
                    if (pickFw == targetFw) {
                        releases = r.value
                        selectedIndex = r.value.indexPresets.firstOrNull()?.id
                    }
                }
                is Reply.Err -> {
                    if (pickFw == targetFw) installError = PageError(replyErrorMessage(r))
                }
            }
        } finally {
            if (pickFw == targetFw) releasesLoading = false
        }
    }

    val relDoc = releases?.takeIf { it.framework == pickFw }
    val list = relDoc?.releases.orEmpty()
    fun FrameworkRelease.asset() = assets.find { it.id == selectedAssets[tag] && it.installable }
        ?: assets.firstOrNull { it.recommended && it.installable } ?: assets.firstOrNull { it.installable }
    fun FrameworkRelease.available() = installable && (assets.isEmpty() || asset() != null)
    val picked = list.find { it.tag == selectedTag && it.available() }
        ?: list.firstOrNull { it.recommended && it.available() } ?: list.firstOrNull { it.available() }
    val asset = picked?.asset()
    val title = frameworkChoices.first { it.first == pickFw }.second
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
            BackBar("返回管理", "框架版本") { nav.back() }
            if (full) UnderlineTabs(listOf("已登记", "发现与安装"), if (seg == "reg") 0 else 1, { next ->
                nav.protect { editingDir = false; seg = if (next == 0) "reg" else "install" }
            }, modifier = Modifier.padding(top = 4.dp))
            else if (seg == "reg") Note(null, "现在的管理密钥只能看，安装和重新探测需要「完全」权限。",
                Modifier.padding(top = 8.dp))
            if (!connected) ErrorBar("推理机器离线，暂时不能修改框架版本。")
            Swap(seg, immediate = !full || !connected || installError != null || regError != null,
                direction = if (seg == "reg") -1 else 1) { shownSegment ->
                Column(Modifier.fillMaxWidth().padding(top = GroupGap)) {
                    if (shownSegment == "reg") {
                        if (regLoading && frameworks.isEmpty()) {
                            BusyNote("正在读取已登记框架…")
                            return@Column
                        }
                        ErrorBar(regError, onRetry = ::loadRegistered)

                        val byVersion = frameworks.associate { fw ->
                            fw.id to machine.instances.filter { instance ->
                                val id = state.ops.configs[instance.id]?.config?.frameworkVersionId
                                if (id != null) id == fw.id else instance.framework.equals("${fw.framework} ${fw.version}", true)
                            }
                        }
                        @Composable fun Unregister(fw: FrameworkVersion, idx: Int) {
                            Pill("取消登记", danger = true, enabled = connected && busyId == null,
                                onClick = { confirmDelete = fw }, modifier = Modifier.k("fw.del.$idx"))
                        }
                        if (frameworks.isEmpty()) BasicText("还没有已登记的框架版本。", style = type(13, 450, c.soft))
                        else Group(tag = "group.0") {
                            frameworks.forEachIndexed { idx, fw -> key(fw.id) {
                                val tag = "fw.reg.$idx"
                                val users = byVersion.getValue(fw.id)
                                val meta = when {
                                    users.isNotEmpty() -> users.joinToString("、") { it.name } + " 在用"
                                    machine.instances.any { it.id !in state.ops.configs && it.framework.equals(fw.framework, true) } -> "使用情况未知"
                                    else -> "没有实例在用"
                                }
                                Column(Modifier.fillMaxWidth().k(tag).padding(start = 16.dp, end = 16.dp,
                                    top = 12.dp, bottom = if (full) 6.dp else 12.dp)) {
                                    ItemHead(tag, "${fw.framework} ${fw.version}".trim(), meta) {
                                        val tone = when (fw.state.lowercase()) {
                                            "ready", "ok" -> StaticTone.GOOD
                                            "error", "failed", "missing" -> StaticTone.BAD
                                            else -> StaticTone.NEUTRAL
                                        }
                                        val status = if (fw.state.equals("ready", true)) "就绪" else fw.state.ifEmpty { "已登记" }
                                        StaticBadge(status, tone, Modifier.k("$tag.badge"))
                                    }
                                    if (fw.problem.isNotEmpty()) BasicText(fw.problem, style = lineType(13, 20, color = c.badFg))
                                    if (full) FlowRow(Modifier.padding(top = 2.dp), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                                        Pill(
                                            "重新探测", busy = busyId == fw.id, enabled = connected && busyId == null,
                                            onClick = {
                                                if (busyId != null) return@Pill
                                                busyId = fw.id
                                                scope.launch {
                                                    try {
                                                        regError = null
                                                        when (val r = ops.refreshFramework(machine.id, fw.id)) {
                                                            is Reply.Ok -> {
                                                                frameworks = frameworks.map { if (it.id == fw.id) r.value else it }
                                                                send(Action.ShowSnack("已完成 ${fw.framework} ${fw.version} 探测"))
                                                            }
                                                            is Reply.Err -> regError = PageError(replyErrorMessage(r), reveal = true)
                                                        }
                                                    } finally {
                                                        busyId = null
                                                    }
                                                }
                                            },
                                            modifier = Modifier.k("fw.refresh.$idx"),
                                        )
                                        if (users.isEmpty()) Unregister(fw, idx)
                                    }
                                }
                            } }
                        }
                        if (full && fwDir != null) {
                            val dirDoc = fwDir!!
                            SectionHead("框架目录", modifier = Modifier.padding(top = GroupGap), tag = "cap.0")
                            Group(tag = "group.1") {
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
                                            topDivider = false, modifier = Modifier.padding(horizontal = 16.dp),
                                        )
                                    } else {
                                        val press = rememberPressProgress(connected, survivesClick = false)
                                        Row(Modifier.fillMaxWidth().heightIn(min = 56.dp).k("fw.dir.edit").rowPress(press) {
                                            dirDraft = dirDoc.dir
                                            dirErr = ""
                                            dirGeneration++
                                            editingDir = true
                                        }.padding(16.dp, 8.dp), Arrangement.spacedBy(12.dp), Alignment.CenterVertically) {
                                            BasicText(dirDoc.dir.ifEmpty { dirDoc.defaultDir }, Modifier.weight(1f).k("fw.dir.value"),
                                                style = type(12.5f, 500, leading = 1.55f).copy(fontFamily = FontFamily.Monospace))
                                            Icon(Glyph.EDIT, 16.dp, c.soft)
                                        }
                                    }
                                }
                            }
                        }
                        val paths = frameworks.withIndex().filter { (_, fw) ->
                            fw.installKind.isNotBlank() || fw.binaryPath.isNotBlank() || fw.installRoot.isNotBlank() ||
                                full && byVersion.getValue(fw.id).isNotEmpty()
                        }
                        if (paths.isNotEmpty()) Group(Modifier.padding(top = GroupGap)) {
                            var open by remember { mutableStateOf(false) }
                            MoreRow("安装方式与路径", open, { open = !open }) {
                                GroupRows {
                                    paths.forEach { (idx, fw) ->
                                        Column(Modifier.padding(16.dp, 8.dp)) {
                                            BasicText("${fw.framework} ${fw.version} ${fw.installKind}", style = lineType(15, 22))
                                            val path = fw.binaryPath.ifEmpty { fw.installRoot }
                                            if (path.isNotBlank()) BasicText(path.wrappable(),
                                                style = type(12.5f, 450, c.soft).copy(fontFamily = FontFamily.Monospace))
                                            if (full && byVersion.getValue(fw.id).isNotEmpty()) Unregister(fw, idx)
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
                        SectionHead("推理框架", tag = "cap.0")
                        FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                            frameworkChoices.forEach { (apiKey, label) ->
                                Choice(label, pickFw == apiKey, {
                                    if (pickFw != apiKey) {
                                        pickFw = apiKey
                                        releases = null
                                        selectedIndex = null
                                        selectedAssets.clear()
                                        selectedTag = ""
                                        installError = null
                                        forceRefreshReleases = false
                                    }
                                }, tag = "fw.pick.$apiKey")
                            }
                        }
                        SectionHead("版本", modifier = Modifier.padding(top = GroupGap), tag = "cap.1", action = {
                            Pill("刷新", enabled = !releasesLoading && connected, onClick = {
                                forceRefreshReleases = true
                                releasesTick++
                            }, modifier = Modifier.k("cap.act.1"), textModifier = Modifier.k("cap.act.1.text"))
                        })
                        if (releasesLoading) BusyNote("正在读取可安装版本…")
                        else if (relDoc != null) {
                            if (list.isEmpty()) BasicText("暂无可安装版本。", style = type(13, 450, c.soft))
                            else Group(tag = "group.0") {
                                list.forEachIndexed { idx, rel ->
                                    val selected = picked == rel
                                    val file = rel.asset() ?: rel.assets.firstOrNull()
                                    val detail = listOfNotNull(
                                        "推荐".takeIf { rel.recommended && file?.recommendReason?.startsWith("推荐") != true },
                                        "预览版".takeIf { rel.prerelease },
                                        file?.recommendReason?.ifBlank { file.backend.ifBlank { file.name } },
                                        file?.sizeLabel(), rel.unavailableReason.takeIf { it.isNotEmpty() },
                                        file?.unavailableReason?.takeIf { it.isNotEmpty() },
                                    ).joinToString(" · ")
                                    RadioRow(rel.tag, selected, { selectedTag = rel.tag }, "fw.rel.$idx", rel.available(), subtitle = detail)
                                    if (rel.assets.size > 1) Fold(selected) {
                                        GroupRows {
                                            rel.assets.forEach { candidate ->
                                                RadioRow(candidate.backend.ifEmpty { candidate.name }, file == candidate,
                                                    { selectedAssets[rel.tag] = candidate.id }, enabled = candidate.installable,
                                                    subtitle = listOfNotNull(candidate.sizeLabel(), "推荐".takeIf { candidate.recommended },
                                                        candidate.unavailableReason.takeIf { it.isNotEmpty() }).joinToString(" · "))
                                            }
                                        }
                                    }
                                }
                            }
                        }
                        SectionHead(
                            "本地已有的版本", modifier = Modifier.padding(top = GroupGap), tag = "cap.2",
                            action = {
                                Pill(
                                    "扫描", busy = scanLoading,
                                    enabled = !scanLoading && connected,
                                    onClick = {
                                        scope.launch {
                                            scanLoading = true
                                            try {
                                                installError = null
                                                when (val r = ops.installedFrameworks(machine.id)) {
                                                    is Reply.Ok -> scanResult = r.value
                                                    is Reply.Err -> installError = PageError(replyErrorMessage(r), reveal = true)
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
                            } else Group {
                                if (scanned.truncated) Note(Tone.WARN, "扫描到的框架版本较多，列表已截断。")
                                scanned.candidates.forEachIndexed { idx, cand ->
                                    val location = cand.location
                                    Row(
                                        Modifier.fillMaxWidth()
                                            .padding(16.dp, 10.dp),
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
                                            "登记", enabled = connected, busy = location in registering, targetKey = location,
                                            main = true,
                                            onClick = {
                                                if (!registering.add(location)) return@Pill
                                                scope.launch {
                                                    try {
                                                        installError = null
                                                        when (val r = ops.registerFramework(machine.id, cand)) {
                                                            is Reply.Ok -> {
                                                                frameworks = frameworks.filterNot { it.id == r.value.id } + r.value
                                                                scanResult = scanResult?.let { latest ->
                                                                    latest.copy(candidates = latest.candidates.filterNot { it.location == location })
                                                                }
                                                                send(Action.ShowSnack("已登记 ${r.value.framework} ${r.value.version}"))
                                                            }
                                                            is Reply.Err -> installError = PageError(replyErrorMessage(r), reveal = true)
                                                        }
                                                    } finally {
                                                        registering.remove(location)
                                                    }
                                                }
                                            },
                                            modifier = Modifier.k("fw.register.$idx"),
                                        )
                                    }
                                }
                            }
                        }

                        if (relDoc != null && relDoc.indexPresets.isNotEmpty()) {
                            SectionHead("下载来源", modifier = Modifier.padding(top = GroupGap))
                            FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                                relDoc.indexPresets.forEach { preset ->
                                    Choice(preset.name, selectedIndex == preset.id, { selectedIndex = preset.id })
                                }
                            }
                        }
                    }
                }
            }
            if (seg == "install" && full) {
                val name = picked?.name?.takeIf { it.startsWith(title, true) } ?: "$title ${picked?.tag.orEmpty()}".trim()
                SubmitBar(name, if (picked == null) "没有可用的版本" else asset?.sizeLabel() ?: "下载大小未知",
                    "下载并安装", enabled = connected && !releasesLoading && picked != null, busy = install.busy, onSubmit = {
                        if (picked == null || relDoc == null || relDoc.framework != pickFw) return@SubmitBar
                        install.launch(scope) {
                            installError = null
                            when (val r = ops.downloadFramework(machine.id, relDoc.framework, picked.tag, asset?.id, selectedIndex)) {
                                is Reply.Ok -> {
                                    send(Action.ShowSnack("已开始下载安装 ${relDoc.framework} ${picked.tag}"))
                                    if (generation == nav.pageGeneration) nav.openSub(Sub.Tasks)
                                }
                                is Reply.Err -> installError = PageError(replyErrorMessage(r), reveal = true)
                            }
                        }
                    })
            }
        }

        val target = confirmDelete
        SureSheet(
            open = target != null && connected && full,
            label = "取消登记框架版本",
            title = "取消登记 ${target?.framework.orEmpty()} ${target?.version.orEmpty()}？",
            text = "取消登记后，开启生产将不能再选择这个框架版本。安装的文件会保留，之后可以重新登记。",
            confirmLabel = "取消登记",
            onDismiss = { confirmDelete = null },
            onConfirm = {
                val fw = confirmDelete ?: return@SureSheet
                if (busyId != null) return@SureSheet
                confirmDelete = null
                busyId = fw.id
                scope.launch {
                    try {
                        regError = null
                        when (val r = ops.deleteFramework(machine.id, fw.id)) {
                            is Reply.Ok -> {
                                frameworks = frameworks.filterNot { it.id == fw.id }
                                send(Action.ShowSnack("已取消登记 ${fw.framework} ${fw.version}"))
                            }
                            is Reply.Err -> regError = PageError(replyErrorMessage(r), reveal = true)
                        }
                    } finally {
                        busyId = null
                    }
                }
            },
        )
    }
}

private fun FrameworkRelease.Asset.sizeLabel(): String? {
    val bytes = totalSize.takeIf { it > 0 } ?: size
    return when {
        bytes <= 0 -> null
        bytes < 1073741824L -> "${bytes / 1048576L} MiB"
        else -> Words.gib(bytes)
    }
}
