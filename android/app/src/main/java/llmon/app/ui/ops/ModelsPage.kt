package llmon.app.ui.ops

import androidx.compose.foundation.layout.*
import androidx.compose.foundation.text.BasicText
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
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

@Composable
fun ModelsPage(initialSegment: String, state: AppState, send: (Action) -> Unit) {
    val nav = LocalNav.current
    val generation = nav.activation(Page.OpsSub(Sub.Models(initialSegment)))
    val ops = LocalOps.current
    val machine = state.machine
    val c = LocalColors.current

    if (machine == null) {
        PageColumn(Page.OpsSub(Sub.Models(initialSegment))) { BackBar("返回管理", "模型与目录") { nav.back() } }
        return
    }

    if (machine.scope != Scope.FULL) {
        PageColumn(Page.OpsSub(Sub.Models(initialSegment))) {
            BackBar("返回管理", "模型与目录") { nav.back() }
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
    var weightsError by remember(machine.id) { mutableStateOf<PageError?>(null) }
    var addingDir by remember(machine.id) { mutableStateOf(false) }
    var newDirText by remember(machine.id) { mutableStateOf("") }
    val dirLock = remember(machine.id) { SubmitLock() }
    var removeDir by remember(machine.id) { mutableStateOf<ModelDir?>(null) }

    // Strata 准备状态
    var strataFrameworks by remember(machine.id) { mutableStateOf<List<FrameworkVersion>>(emptyList()) }
    var strataFwId by remember(machine.id) { mutableStateOf("") }
    var strataCatalog by remember(machine.id) { mutableStateOf<StrataCatalog?>(null) }
    var strataLoading by remember(machine.id) { mutableStateOf(false) }
    var strataError by remember(machine.id) { mutableStateOf<PageError?>(null) }
    var strataTick by remember(machine.id) { mutableIntStateOf(0) }
    var selectedFamilyId by remember(machine.id) { mutableStateOf("") }
    var selectedSpecId by remember(machine.id) { mutableStateOf("") }
    var selectedContext by remember(machine.id) { mutableIntStateOf(0) }
    var selectedTargetDir by remember(machine.id) { mutableStateOf("") }
    var mirror by remember(machine.id) { mutableStateOf("official") }
    var vision by remember(machine.id) { mutableStateOf(false) }
    val prep = remember(machine.id) { SubmitLock() }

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
                weightsError = null
                val dirsDeferred = async { ops.modelDirs(machine.id) }
                val scanDeferred = async { ops.models(machine.id) }
                when (val r = dirsDeferred.await()) {
                    is Reply.Ok -> syncModelDirs(r.value)
                    is Reply.Err -> weightsError = PageError(replyErrorMessage(r))
                }
                when (val r = scanDeferred.await()) {
                    is Reply.Ok -> scan = r.value
                    is Reply.Err -> if (weightsError == null) weightsError = PageError(replyErrorMessage(r))
                }
            } finally {
                weightsLoading = false
            }
        }
    }

    fun saveDirs(doc: ModelDirsDoc, dirs: List<ModelDir>, adding: Boolean) {
        dirLock.launch(scope) {
            weightsError = null
            when (val r = ops.setModelDirs(machine.id, dirs, doc.revision)) {
                is Reply.Ok -> {
                    syncModelDirs(r.value)
                    if (adding) {
                        addingDir = false
                        newDirText = ""
                    }
                    send(Action.ShowSnack(if (adding) "已添加模型目录" else "已移除模型目录"))
                    loadWeights()
                }
                is Reply.Err -> weightsError = PageError(replyErrorMessage(r), reveal = true)
            }
        }
    }

    fun loadStrataFrameworks() {
        scope.launch {
            strataLoading = true
            try {
                strataError = null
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
                    is Reply.Err -> strataError = PageError(replyErrorMessage(r))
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
                weightsError = PageError("暂时连不上推理机器。")
            } else if (seg == "strata" && strataFrameworks.isEmpty()) {
                strataLoading = false
                strataError = PageError("暂时连不上推理机器。")
            }
        }
    }

    LaunchedEffect(machine.id, seg, strataFwId, connected, strataTick) {
        if (seg != "strata" || strataFwId.isEmpty() || !connected) return@LaunchedEffect
        val targetFwId = strataFwId
        strataLoading = true
        strataError = null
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
                    if (strataFwId == targetFwId) strataError = PageError(replyErrorMessage(r))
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
    val family = strataCatalog?.families?.find { it.id == selectedFamilyId }
    val spec = family?.models?.find { it.id == selectedSpecId }
    PageColumn(
        Page.OpsSub(Sub.Models(initialSegment)),
        onRefresh = {
            if (seg == "weights") loadWeights()
            else if (strataFwId.isNotEmpty()) strataTick++
            else loadStrataFrameworks()
        },
    ) {
        BackBar("返回管理", "模型与目录") { nav.back() }
        UnderlineTabs(listOf("模型权重", "准备 Strata 模型"), if (seg == "weights") 0 else 1, { next ->
            nav.protect { addingDir = false; seg = if (next == 0) "weights" else "strata" }
        }, modifier = Modifier.padding(top = 4.dp))
        if (!connected) ErrorBar("推理机器离线，暂时不能修改目录或准备模型。")
        Swap(seg, immediate = !connected || weightsError != null || strataError != null,
            direction = if (seg == "weights") -1 else 1) { shownSegment ->
            Column(Modifier.fillMaxWidth().padding(top = GroupGap)) {
                if (shownSegment == "weights") {
                    if (weightsLoading && dirsDoc == null && scan == null) {
                        BusyNote("正在读取模型目录与权重…")
                        return@Column
                    }
                    ErrorBar(weightsError, onRetry = ::loadWeights)
                    val dirs = dirsDoc?.dirs.orEmpty()
                    SectionHead("模型目录 ${dirs.size}", tag = "cap.0", action = {
                        Pill("添加目录", expanded = addingDir, modifier = Modifier.k("models.dir.add"), onClick = {
                            nav.protect { addingDir = !addingDir; newDirText = "" }
                        })
                    })
                    Group(tag = "group.0") {
                        Fold(open = addingDir) {
                            Column(Modifier.fillMaxWidth().padding(16.dp, 14.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                                MonoField(
                                    label = "模型目录路径",
                                    value = newDirText,
                                    onChange = { newDirText = it },
                                    placeholder = "/srv/models",
                                    modifier = Modifier.k("models.dir.input"),
                                )
                                Row(Modifier.fillMaxWidth(), Arrangement.End) {
                                    Pill(
                                        "保存", busy = dirLock.busy,
                                        main = true,
                                        enabled = connected && !dirLock.busy && newDirText.isNotBlank(),
                                        onClick = {
                                            val path = newDirText.trim()
                                            val doc = dirsDoc ?: ModelDirsDoc(emptyList(), "")
                                            if (doc.dirs.any { it.path == path }) {
                                                weightsError = PageError("已经有这个模型目录了。", reveal = true)
                                                return@Pill
                                            }
                                            saveDirs(doc, doc.dirs + ModelDir(path), adding = true)
                                        },
                                        modifier = Modifier.k("models.dir.save"),
                                    )
                                }
                            }
                        }
                        if (dirs.isEmpty()) BasicText("尚未登记模型目录。", Modifier.padding(16.dp), style = type(13, 450, c.soft))
                        dirs.forEachIndexed { idx, dir -> key(dir.path) {
                            Row(Modifier.fillMaxWidth().k("models.dir.$idx").padding(16.dp, 8.dp),
                                Arrangement.spacedBy(12.dp), Alignment.CenterVertically) {
                                BasicText(dir.path.wrappable(), Modifier.weight(1f).k("models.dir.$idx.name"),
                                    style = type(12.5f, leading = 1.55f).copy(fontFamily = FontFamily.Monospace))
                                Pill("移除", danger = true, enabled = connected && !dirLock.busy,
                                    onClick = { removeDir = dir },
                                    modifier = Modifier.k("models.dir.del.$idx"))
                            }
                        } }
                    }

                    var query by remember { mutableStateOf("") }
                    val weights = scan?.models.orEmpty()
                    val shown = weights.filter { it.name.contains(query, ignoreCase = true) }
                    SectionHead("扫描到的权重 ${shown.size}", action = {
                        Pill("重新扫描", enabled = !weightsLoading, onClick = ::loadWeights, modifier = Modifier.k("models.refresh"))
                    }, modifier = Modifier.padding(top = GroupGap), tag = "cap.1")
                    if (scan?.truncated == true) Note(Tone.WARN, "模型目录文件较多，列表已截断。")
                    scan?.warnings?.forEach { Note(Tone.WARN, it) }
                    WeightSearch(query, "查找权重") { query = it }
                    Spacer(Modifier.height(10.dp))
                    if (shown.isEmpty()) BasicText(if (weights.isEmpty()) "当前目录下没有扫描到模型权重。" else "没有符合的权重",
                        style = type(13, 450, c.soft))
                    else Group(tag = "group.1") {
                        Rows(shown, key = { it.path }) { idx, w ->
                            val tag = "models.weight.$idx"
                            val role = w.role.ifEmpty { if (isCompanionWeight(w)) "配套权重" else "主权重" }
                            Box {
                                if (idx > 0) Spacer(Modifier.fillMaxWidth().padding(horizontal = 16.dp).height(1.dp).edgeLine(c.line))
                                Column(Modifier.fillMaxWidth().k(tag).padding(16.dp, 8.dp)) {
                                    BasicText(w.name.wrappable(), Modifier.k("$tag.name"), style = lineType(15, 22))
                                    BasicText("${w.format} · $role · ${Words.gib(w.sizeBytes)}", Modifier.k("$tag.desc"),
                                        style = lineType(13, 20, color = c.soft))
                                }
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

                    SectionHead("Strata 框架版本", tag = "cap.0")
                    FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        strataFrameworks.forEach { fw ->
                            Choice(fw.version, fw.id == strataFwId, {
                                if (strataFwId != fw.id) {
                                    strataFwId = fw.id
                                    strataCatalog = null
                                    strataError = null
                                }
                            }, tag = "strata.fw.${fw.id}")
                        }
                    }
                    val catalog = strataCatalog
                    if (strataLoading && catalog == null) BusyNote("正在读取可准备模型清单…")
                    if (family != null && catalog != null) {
                        SectionHead("模型系列", modifier = Modifier.padding(top = GroupGap), tag = "cap.1")
                        FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                            catalog.families.forEach { fam ->
                                Choice(fam.title, family.id == fam.id, {
                                    if (family.id != fam.id) {
                                        selectedFamilyId = fam.id
                                        val firstSpec = fam.models.firstOrNull { it.recommended && it.online } ?: fam.models.firstOrNull { it.online }
                                        selectedSpecId = firstSpec?.id.orEmpty()
                                        selectedContext = fam.defaultContext
                                        vision = false
                                    }
                                }, tag = "strata.family.${fam.id}")
                            }
                        }
                        val hint = if (family.engineReady) family.about.ifBlank { "引擎已就绪" }
                            else listOf(family.about, "需下载独立引擎包 ${Words.gib(family.engineBytes)}").filter { it.isNotBlank() }.joinToString(" · ")
                        BasicText(hint, Modifier.padding(start = 4.dp, top = 6.dp).k("strata.hint"), style = lineType(13, 20, color = c.soft))
                        SectionHead("规格", modifier = Modifier.padding(top = GroupGap), tag = "cap.2")
                        Group(tag = "group.0") {
                            family.models.forEach { item ->
                                val tag = "strata.spec.${item.id}"
                                val badge = item.badge()
                                val color = if (item.online) c.soft else c.muted
                                OptionBody(tag, item.id, badge, item.id == selectedSpecId, item.online, {
                                    if (selectedSpecId != item.id) { selectedSpecId = item.id; vision = false }
                                }) {
                                    if (item.vramBytes != null && item.ramBytes != null) {
                                        BasicText("显存 ${estimateSize(item.vramBytes)} · 内存 ${estimateSize(item.ramBytes)}", Modifier.k("$tag.desc.0"),
                                            style = lineType(13, 20, color = color))
                                    }
                                    val note = if (item.recommended && !item.about.startsWith("推荐"))
                                        listOf("推荐", item.about).filter { it.isNotEmpty() }.joinToString(" · ") else item.about
                                    if (note.isNotEmpty()) BasicText(note, Modifier.k("$tag.desc.1"), style = lineType(13, 20, color = color))
                                    if (!item.online) BasicText(item.onlineReason.ifEmpty { "此规格暂时无法下载。" },
                                        style = lineType(13, 20, color = c.warnFg))
                                }
                            }
                        }
                        if (spec != null) {
                            if (family.contexts.isNotEmpty()) {
                                SectionHead("上下文长度", modifier = Modifier.padding(top = GroupGap), tag = "cap.3")
                                FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                                    family.contexts.forEach { n ->
                                        Choice(if (n >= 1024) "${n / 1024}K" else "$n", selectedContext == n,
                                            { selectedContext = n }, tag = "strata.context.$n")
                                    }
                                }
                            }
                            SectionHead("下载来源", modifier = Modifier.padding(top = GroupGap), tag = "cap.4")
                            FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                                Choice("官方源", mirror == "official", { mirror = "official" }, tag = "strata.mirror.official")
                                Choice("HF 镜像", mirror == "hf-mirror", { mirror = "hf-mirror" }, tag = "strata.mirror.hf-mirror")
                            }
                            SectionHead("保存到", modifier = Modifier.padding(top = GroupGap), tag = "cap.5")
                            val dirs = dirsDoc?.dirs.orEmpty()
                            if (dirs.isEmpty()) MonoField("", selectedTargetDir, { selectedTargetDir = it }, placeholder = "/srv/models")
                            else Group(tag = "group.1") {
                                dirs.forEachIndexed { idx, dir ->
                                    val tag = "strata.dir.$idx"
                                    val on = dir.path == selectedTargetDir
                                    val press = rememberPressProgress(targetKey = dir.path)
                                    Row(Modifier.fillMaxWidth().heightIn(min = 52.dp).k(tag).semantics { selected = on }
                                        .rowPress(press, Role.RadioButton) { selectedTargetDir = dir.path }.padding(16.dp, 8.dp),
                                        Arrangement.spacedBy(12.dp), Alignment.CenterVertically) {
                                        RadioMark(on, modifier = Modifier.k("$tag.dot"))
                                        BasicText("${dir.path.trimEnd('/')}/strata", Modifier.k("$tag.name"),
                                            style = type(12.5f, leading = 1.55f).copy(fontFamily = FontFamily.Monospace))
                                    }
                                }
                            }
                            if (spec.vision) Group(Modifier.padding(top = GroupGap), tag = "group.2") {
                                SwitchRow("视觉能力", vision, { vision = !vision }, "strata.vision")
                            }
                        }
                    }
                    if (catalog != null) {
                        SectionHead("已准备的模型配置 ${catalog.prepared.size}", modifier = Modifier.padding(top = GroupGap))
                        if (catalog.prepared.isEmpty()) {
                            BasicText("还没有已准备好的 Strata 模型配置。", style = type(13, 450, c.soft))
                        } else Group {
                            catalog.prepared.forEach { sm ->
                                Column(
                                    Modifier.fillMaxWidth()
                                        .padding(16.dp, 10.dp),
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

                    }
                }
            }
        }
        if (seg == "strata" && spec != null) {
            val subtitle = spec.id + (spec.vramBytes?.let { " · 显存 ${estimateSize(it)}" } ?: "")
            SubmitBar(spec.sizeLabel(), subtitle, "开始准备", busy = prep.busy,
                enabled = connected && !strataLoading && spec.online && selectedTargetDir.isNotBlank(), onSubmit = {
                    val req = StrataPreparation(strataFwId, family.id, spec.id, selectedTargetDir.trim(), mirror,
                        context = selectedContext, vision = spec.vision && vision)
                    prep.launch(scope) {
                        strataError = null
                        when (val r = ops.prepareStrata(machine.id, req)) {
                            is Reply.Ok -> {
                                send(Action.ShowSnack("已开始准备 ${spec.id}"))
                                if (generation == nav.pageGeneration) nav.openSub(Sub.Tasks)
                            }
                            is Reply.Err -> strataError = PageError(replyErrorMessage(r), reveal = true)
                        }
                    }
                })
        }
    }
    SureSheet(open = removeDir != null && connected, label = "移除模型目录", title = "移除这个模型目录？",
        text = "以后不再扫描 ${removeDir?.path.orEmpty()}，里面的文件不会删除。", confirmLabel = "移除",
        onDismiss = { removeDir = null }, onConfirm = {
            val dir = removeDir ?: return@SureSheet
            removeDir = null
            val doc = dirsDoc ?: return@SureSheet
            saveDirs(doc, doc.dirs - dir, adding = false)
        })
}

private fun estimateSize(bytes: Long) = "${Words.tenth(bytes / 1073741824.0)} GiB"

private fun StrataSpec.sizeLabel() = if (downloadBytes > 0) "下载 ${Words.gib(downloadBytes)}" else "下载大小未知"

private fun StrataSpec.badge() = when (verdict.lowercase()) {
    "fits", "ok", "good" -> "放得下" to StaticTone.GOOD
    "slower", "tight", "warn" -> "较慢" to StaticTone.WARN
    "no", "too_large", "bad" -> "放不下" to StaticTone.BAD
    "" -> if (recommended) "推荐" to StaticTone.ACCENT else null
    else -> verdict to StaticTone.NEUTRAL
}
