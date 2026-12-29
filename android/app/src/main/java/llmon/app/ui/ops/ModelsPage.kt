package llmon.app.ui.ops

import androidx.compose.foundation.layout.*
import androidx.compose.foundation.text.BasicText
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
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
import llmon.app.ui.k
import llmon.app.ui.parts.*
import llmon.app.ui.theme.*

@Composable
fun ModelsPage(initialSegment: String, state: AppState, send: (Action) -> Unit) {
    val nav = LocalNav.current
    val ops = LocalOps.current
    val machine = state.machine
    val c = LocalColors.current

    if (machine == null) {
        PageColumn(Page.OpsSub(Sub.Models(initialSegment))) { BackBar("返回管理") { nav.back() } }
        return
    }

    if (machine.scope != Scope.FULL) {
        PageColumn(Page.OpsSub(Sub.Models(initialSegment))) {
            BackBar("返回管理") { nav.back() }
            BasicText("模型与目录", Modifier.k("title"), style = type(26, 550, c.ink, leading = 1.31f))
            PermGate(machine.id, "模型与目录", "管理模型目录、扫描权重和准备 Strata 模型需要完全权限。", send)
        }
        return
    }
    val scope = rememberCoroutineScope()

    var seg by remember(machine.id, initialSegment) {
        mutableStateOf(if (initialSegment == "strata") "strata" else "weights")
    }

    // 权重与目录状态
    var dirsDoc by remember(machine.id) { mutableStateOf<ModelDirsDoc?>(null) }
    var scan by remember(machine.id) { mutableStateOf<ModelScan?>(null) }
    var weightsLoading by remember(machine.id) { mutableStateOf(false) }
    var weightsError by remember(machine.id) { mutableStateOf("") }
    var addingDir by remember(machine.id) { mutableStateOf(false) }
    var newDirText by remember(machine.id) { mutableStateOf("") }
    var dirBusy by remember(machine.id) { mutableStateOf(false) }

    // Strata 准备状态
    var strataFrameworks by remember(machine.id) { mutableStateOf<List<FrameworkVersion>>(emptyList()) }
    var strataFwId by remember(machine.id) { mutableStateOf("") }
    var strataCatalog by remember(machine.id) { mutableStateOf<StrataCatalog?>(null) }
    var strataLoading by remember(machine.id) { mutableStateOf(false) }
    var strataError by remember(machine.id) { mutableStateOf("") }
    var strataTick by remember(machine.id) { mutableIntStateOf(0) }
    var selectedFamilyId by remember(machine.id) { mutableStateOf("") }
    var selectedSpecId by remember(machine.id) { mutableStateOf("") }
    var selectedContext by remember(machine.id) { mutableIntStateOf(0) }
    var selectedTargetDir by remember(machine.id) { mutableStateOf("") }
    var mirror by remember(machine.id) { mutableStateOf("official") }
    var vision by remember(machine.id) { mutableStateOf(false) }
    var preparing by remember(machine.id) { mutableStateOf(false) }

    val connected = machine.isConnected()

    fun syncModelDirs(doc: ModelDirsDoc) {
        dirsDoc = doc
        val paths = doc.dirs.map { it.path }
        if (selectedTargetDir.isEmpty() || selectedTargetDir !in paths) {
            selectedTargetDir = paths.firstOrNull().orEmpty()
        }
    }

    fun loadWeights() {
        scope.launch {
            weightsLoading = true
            try {
                weightsError = ""
                val dirsDeferred = async { ops.modelDirs(machine.id) }
                val scanDeferred = async { ops.models(machine.id) }
                when (val r = dirsDeferred.await()) {
                    is Reply.Ok -> syncModelDirs(r.value)
                    is Reply.Err -> weightsError = replyErrorMessage(r)
                }
                when (val r = scanDeferred.await()) {
                    is Reply.Ok -> scan = r.value
                    is Reply.Err -> if (weightsError.isEmpty()) weightsError = replyErrorMessage(r)
                }
            } finally {
                weightsLoading = false
            }
        }
    }

    fun loadStrataFrameworks() {
        scope.launch {
            strataLoading = true
            try {
                strataError = ""
                val fwDeferred = async { ops.frameworks(machine.id) }
                val dirsDeferred = async { ops.modelDirs(machine.id) }
                when (val r = dirsDeferred.await()) {
                    is Reply.Ok -> syncModelDirs(r.value)
                    is Reply.Err -> Unit
                }
                when (val r = fwDeferred.await()) {
                    is Reply.Ok -> {
                        val list = r.value.filter { it.framework.equals("strata", ignoreCase = true) }
                        strataFrameworks = list
                        if (strataFwId.isEmpty() || list.none { it.id == strataFwId }) {
                            strataFwId = list.firstOrNull()?.id.orEmpty()
                            strataCatalog = null
                        }
                    }
                    is Reply.Err -> strataError = replyErrorMessage(r)
                }
            } finally {
                strataLoading = false
            }
        }
    }

    LaunchedEffect(machine.id, seg, connected) {
        if (connected) {
            if (seg == "weights") loadWeights() else loadStrataFrameworks()
        } else if (!machine.loading) {
            if (seg == "weights" && dirsDoc == null && scan == null) {
                weightsLoading = false
                weightsError = "暂时连不上推理机器。"
            } else if (seg == "strata" && strataFrameworks.isEmpty()) {
                strataLoading = false
                strataError = "暂时连不上推理机器。"
            }
        }
    }

    LaunchedEffect(machine.id, seg, strataFwId, connected, strataTick) {
        if (seg != "strata" || strataFwId.isEmpty() || !connected) return@LaunchedEffect
        val targetFwId = strataFwId
        strataLoading = true
        strataError = ""
        try {
            when (val r = ops.strataModels(machine.id, targetFwId)) {
                is Reply.Ok -> {
                    if (strataFwId == targetFwId) {
                        strataCatalog = r.value
                        val fam = r.value.families.firstOrNull { it.id == selectedFamilyId } ?: r.value.families.firstOrNull()
                        if (fam != null) {
                            val famChanged = selectedFamilyId != fam.id
                            selectedFamilyId = fam.id
                            val spec = fam.models.firstOrNull { it.id == selectedSpecId }
                                ?: fam.models.firstOrNull { it.recommended && it.online }
                                ?: fam.models.firstOrNull { it.online }
                            selectedSpecId = spec?.id.orEmpty()
                            if (famChanged || selectedContext == 0 || selectedContext !in fam.contexts) {
                                selectedContext = fam.defaultContext
                            }
                            if (famChanged || spec?.vision != true) vision = false
                        }
                    }
                }
                is Reply.Err -> {
                    if (strataFwId == targetFwId) strataError = replyErrorMessage(r)
                }
            }
        } finally {
            if (strataFwId == targetFwId) strataLoading = false
        }
    }

    DisposableEffect(addingDir, newDirText.isNotBlank()) {
        if (addingDir) {
            nav.setEditor { addingDir = false; newDirText = "" }
            nav.dirty = newDirText.isNotBlank()
        }
        onDispose { nav.setEditor(null); nav.dirty = false }
    }
    PageColumn(
        Page.OpsSub(Sub.Models(initialSegment)),
        onRefresh = {
            if (seg == "weights") loadWeights()
            else if (strataFwId.isNotEmpty()) strataTick++
            else loadStrataFrameworks()
        },
    ) {
        BackBar("返回管理") { nav.back() }
        BasicText("模型与目录", Modifier.k("title"), style = type(26, 550, c.ink, leading = 1.31f))
        Spacer(Modifier.height(10.dp))
        SegBar(
            items = listOf("weights" to "模型权重", "strata" to "Strata 准备"),
            active = seg,
            onSelect = { nav.protect { addingDir = false; seg = it } },
        )

        if (!connected) ErrorBar("推理机器离线，暂时不能修改目录或准备模型。")
        Swap(seg, immediate = !connected || weightsError.isNotEmpty() || strataError.isNotEmpty()) { shownSegment ->
            Column(Modifier.fillMaxWidth()) {
                if (shownSegment == "weights") {
                    if (weightsLoading && dirsDoc == null && scan == null) {
                        BusyNote("正在读取模型目录与权重…")
                        return@Column
                    }
                    ErrorBar(weightsError, onRetry = ::loadWeights)

                    val dirs = dirsDoc?.dirs.orEmpty()
                    SectionCap("模型目录（${dirs.size}）")
                    ExpandRow("添加目录", addingDir, {
                        addingDir = !addingDir
                        newDirText = ""
                    }, Modifier.k("models.dir.add"))
                    Fold(open = addingDir) {
                        Column(Modifier.fillMaxWidth().padding(bottom = 12.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                            MonoField(
                                label = "模型目录路径",
                                value = newDirText,
                                onChange = { newDirText = it },
                                placeholder = "/srv/models",
                                modifier = Modifier.k("models.dir.input"),
                            )
                            Row(Modifier.fillMaxWidth(), Arrangement.End) {
                                Pill(
                                    if (dirBusy) "保存中…" else "保存目录",
                                    main = true,
                                    enabled = connected && !dirBusy && newDirText.isNotBlank(),
                                    onClick = {
                                        val path = newDirText.trim()
                                        val doc = dirsDoc ?: ModelDirsDoc(emptyList(), "")
                                        if (doc.dirs.any { it.path == path }) {
                                            weightsError = "已经有这个模型目录了。"
                                            return@Pill
                                        }
                                        scope.launch {
                                            dirBusy = true
                                            try {
                                                weightsError = ""
                                                when (val r = ops.setModelDirs(machine.id, doc.dirs + ModelDir(path), doc.revision)) {
                                                    is Reply.Ok -> {
                                                        syncModelDirs(r.value)
                                                        addingDir = false
                                                        newDirText = ""
                                                        send(Action.ShowSnack("已添加模型目录"))
                                                        loadWeights()
                                                    }
                                                    is Reply.Err -> weightsError = replyErrorMessage(r)
                                                }
                                            } finally {
                                                dirBusy = false
                                            }
                                        }
                                    },
                                    modifier = Modifier.k("models.dir.save"),
                                )
                            }
                        }
                    }
                    if (dirs.isEmpty()) {
                        BasicText("尚未登记模型目录。", style = type(13, 450, c.soft))
                    } else {
                        Rows(dirs, key = { it.path }) { idx, dir ->
                            Row(
                                Modifier.fillMaxWidth().heightIn(min = 52.dp)
                                    .let { if (idx > 0) it.edgeLine(c.line, top = true) else it }
                                    .padding(vertical = 8.dp),
                                Arrangement.spacedBy(8.dp),
                                Alignment.CenterVertically,
                            ) {
                                BasicText(
                                    dir.path.wrappable(),
                                    Modifier.weight(1f),
                                    style = type(13, 450, c.ink).copy(fontFamily = FontFamily.Monospace),
                                )
                                Pill(
                                    "移除目录",
                                    enabled = connected && !dirBusy,
                                    onClick = {
                                        val doc = dirsDoc ?: return@Pill
                                        scope.launch {
                                            dirBusy = true
                                            try {
                                                weightsError = ""
                                                when (val r = ops.setModelDirs(machine.id, doc.dirs.filterNot { it.path == dir.path }, doc.revision)) {
                                                    is Reply.Ok -> {
                                                        syncModelDirs(r.value)
                                                        send(Action.ShowSnack("已移除模型目录"))
                                                        loadWeights()
                                                    }
                                                    is Reply.Err -> weightsError = replyErrorMessage(r)
                                                }
                                            } finally {
                                                dirBusy = false
                                            }
                                        }
                                    },
                                    modifier = Modifier.k("models.dir.del.$idx"),
                                )
                            }
                        }
                    }

                    val weights = scan?.models.orEmpty()
                    SectionCap(
                        "已扫描模型权重（${weights.size}）",
                        action = {
                            Pill("刷新", enabled = !weightsLoading, onClick = ::loadWeights, modifier = Modifier.k("models.refresh"))
                        },
                    )
                    if (scan?.truncated == true) {
                        Note(Tone.WARN, "模型目录文件较多，列表已截断。")
                    }
                    scan?.warnings?.forEach { warn ->
                        BasicText(warn, Modifier.padding(bottom = 6.dp), style = type(12, 450, c.warnFg))
                    }
                    if (weights.isEmpty()) {
                        BasicText("当前目录下没有扫描到模型权重。", style = type(13, 450, c.soft))
                    } else {
                        var query by remember { mutableStateOf("") }
                        Fold(weights.size > 12) {
                            MonoField("", query, { query = it }, placeholder = "搜索权重文件名", mono = false)
                        }
                        val shown = weights.filter { weights.size <= 12 || it.name.contains(query, ignoreCase = true) }
                        if (shown.isEmpty()) BasicText("未找到匹配的模型权重。", style = type(13, 450, c.soft))
                        Rows(shown, key = { it.path }) { idx, w ->
                            val companion = isCompanionWeight(w)
                            Column(
                                Modifier.fillMaxWidth()
                                    .let { if (idx > 0) it.edgeLine(c.line, top = true) else it }
                                    .padding(vertical = 10.dp)
                                    .k("models.weight.$idx"),
                                verticalArrangement = Arrangement.spacedBy(4.dp),
                            ) {
                                Row(
                                    Modifier.fillMaxWidth(),
                                    Arrangement.SpaceBetween,
                                    Alignment.CenterVertically,
                                ) {
                                    BasicText(w.name.wrappable(), Modifier.weight(1f), style = type(14, 600, c.ink))
                                    StaticBadge(
                                        w.role.ifEmpty { if (companion) "配套权重" else "主权重" },
                                        if (companion) StaticTone.WARN else StaticTone.NEUTRAL,
                                    )
                                }
                                BasicText(
                                    "${w.format} · ${Words.gib(w.sizeBytes)}",
                                    style = type(13, 450, c.soft),
                                )
                            }
                        }
                    }
                } else {
                    if (strataLoading && strataCatalog == null && strataFrameworks.isEmpty()) {
                        BusyNote("正在读取 Strata 信息…")
                        return@Column
                    }
                    ErrorBar(strataError, onRetry = {
                        if (strataFwId.isNotEmpty()) strataTick++ else loadStrataFrameworks()
                    })

                    if (strataFrameworks.isEmpty()) {
                        Note(
                            Tone.WARN,
                            "推理机器尚未登记 Strata 框架版本，请先安装或登记 Strata。",
                            Modifier.padding(top = 12.dp),
                            actions = {
                                Pill(
                                    "去安装 Strata",
                                    main = true,
                                    onClick = { nav.openSub(Sub.Frameworks("install")) },
                                    modifier = Modifier.k("strata.install_fw"),
                                )
                            },
                        )
                        return@Column
                    }

                    SectionCap("Strata 框架版本")
                    FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        strataFrameworks.forEach { fw ->
                            Chip(
                                label = "${fw.framework} ${fw.version}".trim(),
                                selected = fw.id == strataFwId,
                                onClick = {
                                    if (strataFwId != fw.id) {
                                        strataFwId = fw.id
                                        strataCatalog = null
                                        strataError = ""
                                    }
                                },
                                modifier = Modifier.k("strata.fw.${fw.id}"),
                            )
                        }
                    }

                    val catalog = strataCatalog
                    if (strataLoading && catalog == null) {
                        BusyNote("正在读取可准备模型清单…")
                        return@Column
                    }
                    if (catalog != null) {
                        SectionCap("已准备的模型配置（${catalog.prepared.size}）")
                        if (catalog.prepared.isEmpty()) {
                            BasicText("还没有已准备好的 Strata 模型配置。", style = type(13, 450, c.soft))
                        } else {
                            catalog.prepared.forEachIndexed { idx, sm ->
                                Column(
                                    Modifier.fillMaxWidth()
                                        .let { if (idx > 0) it.edgeLine(c.line, top = true) else it }
                                        .padding(vertical = 10.dp),
                                    verticalArrangement = Arrangement.spacedBy(3.dp),
                                ) {
                                    Row(Modifier.fillMaxWidth(), Arrangement.SpaceBetween, Alignment.CenterVertically) {
                                        BasicText(sm.title.ifEmpty { sm.name }.wrappable(), Modifier.weight(1f), style = type(14, 600, c.ink))
                                        if (sm.filesMissing) StaticBadge("文件缺失", StaticTone.BAD)
                                        else if (!sm.engineReady) StaticBadge("缺少引擎", StaticTone.WARN)
                                        else StaticBadge("已就绪", StaticTone.GOOD)
                                    }
                                    BasicText(
                                        sm.configPath.wrappable(),
                                        style = type(12, 400, c.soft).copy(fontFamily = FontFamily.Monospace),
                                    )
                                }
                            }
                        }

                        if (catalog.families.isNotEmpty()) {
                            SectionCap("官方可准备模型")
                            FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                                catalog.families.forEach { fam ->
                                    Chip(
                                        label = fam.title,
                                        selected = fam.id == selectedFamilyId,
                                        onClick = {
                                            selectedFamilyId = fam.id
                                            val firstSpec = fam.models.firstOrNull { it.recommended && it.online } ?: fam.models.firstOrNull { it.online }
                                            selectedSpecId = firstSpec?.id.orEmpty()
                                            selectedContext = fam.defaultContext
                                            vision = false
                                        },
                                    )
                                }
                            }
                            val activeFamily = catalog.families.find { it.id == selectedFamilyId } ?: catalog.families.first()
                            Spacer(Modifier.height(8.dp))
                            activeFamily.models.forEachIndexed { idx, spec ->
                                val verdictBadge = when (spec.verdict.lowercase()) {
                                    "fits", "ok", "good" -> "放得下" to StaticTone.GOOD
                                    "slower", "tight", "warn" -> "较慢" to StaticTone.WARN
                                    "no", "too_large", "bad" -> "放不下" to StaticTone.BAD
                                    "" -> if (spec.recommended) "推荐" to StaticTone.ACCENT else null
                                    else -> spec.verdict to StaticTone.NEUTRAL
                                }
                                val sub = buildString {
                                    if (spec.downloadBytes > 0L) append("下载 ${Words.gib(spec.downloadBytes)}")
                                    if (spec.recommended) {
                                        if (isNotEmpty()) append(" · ")
                                        append("推荐")
                                    }
                                    if (spec.about.isNotEmpty()) {
                                        if (isNotEmpty()) append(" · ")
                                        append(spec.about)
                                    }
                                    if (!spec.online) {
                                        if (isNotEmpty()) append("\n")
                                        append(spec.onlineReason.ifEmpty { "此规格暂时无法下载。" })
                                    }
                                }
                                RadioRow(
                                    title = spec.id,
                                    subtitle = sub,
                                    badge = verdictBadge,
                                    selected = spec.id == selectedSpecId,
                                    enabled = spec.online,
                                    topDivider = idx > 0,
                                    modifier = Modifier.k("strata.spec.${spec.id}"),
                                    onClick = { selectedSpecId = spec.id; vision = false },
                                )
                            }

                            val activeSpec = activeFamily.models.find { it.id == selectedSpecId }
                            if (activeSpec != null) {
                                if (activeFamily.contexts.isNotEmpty()) {
                                    SectionCap("上下文长度")
                                    FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                                        activeFamily.contexts.forEach { ctxLen ->
                                            val lbl = if (ctxLen >= 1024) "${ctxLen / 1024}K" else "$ctxLen"
                                            Chip(lbl, selectedContext == ctxLen, { selectedContext = ctxLen })
                                        }
                                    }
                                }

                                SectionCap("目标模型目录")
                                val modelDirPaths = dirsDoc?.dirs?.map { it.path }.orEmpty()
                                if (modelDirPaths.isNotEmpty()) {
                                    FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                                        modelDirPaths.forEach { path ->
                                            Chip(path, selectedTargetDir == path, { selectedTargetDir = path })
                                        }
                                    }
                                } else {
                                    MonoField(
                                        label = "",
                                        value = selectedTargetDir,
                                        onChange = { selectedTargetDir = it },
                                        placeholder = "/srv/models",
                                    )
                                }

                                SectionCap("下载来源")
                                FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                                    Chip(
                                        label = "官方源",
                                        selected = mirror == "official",
                                        onClick = { mirror = "official" },
                                        modifier = Modifier.k("strata.mirror.official"),
                                    )
                                    Chip(
                                        label = "国内镜像",
                                        selected = mirror == "hf-mirror",
                                        onClick = { mirror = "hf-mirror" },
                                        modifier = Modifier.k("strata.mirror.hf-mirror"),
                                    )
                                }

                                if (activeSpec.vision) {
                                    Spacer(Modifier.height(6.dp))
                                    SwitchRow(
                                        label = "包含视觉能力",
                                        checked = vision,
                                        onToggle = { vision = !vision },
                                    )
                                }

                                Spacer(Modifier.height(16.dp))
                                Btn(
                                    text = if (preparing) "正在提交…" else "开始准备",
                                    kind = BtnKind.MAIN,
                                    wide = true,
                                    enabled = connected && !preparing && activeSpec.online && selectedTargetDir.isNotBlank(),
                                    onClick = {
                                        scope.launch {
                                            preparing = true
                                            try {
                                                strataError = ""
                                                val req = StrataPreparation(
                                                    frameworkVersionId = strataFwId,
                                                    family = activeFamily.id,
                                                    model = activeSpec.id,
                                                    targetDir = selectedTargetDir.trim(),
                                                    mirror = mirror,
                                                    context = selectedContext,
                                                    vision = activeSpec.vision && vision,
                                                )
                                                when (val r = ops.prepareStrata(machine.id, req)) {
                                                    is Reply.Ok -> {
                                                        send(Action.ShowSnack("已开始准备 ${activeSpec.id}"))
                                                        nav.openSub(Sub.Tasks)
                                                    }
                                                    is Reply.Err -> strataError = replyErrorMessage(r)
                                                }
                                            } finally {
                                                preparing = false
                                            }
                                        }
                                    },
                                    modifier = Modifier.k("strata.prepare"),
                                )
                            }
                        }
                    }
                }
            }
        }
    }
}
