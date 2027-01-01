package llmon.app.ui.detail

import androidx.compose.foundation.layout.*
import androidx.compose.foundation.text.BasicText
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.onFocusChanged
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.unit.dp
import java.time.Instant
import java.time.LocalDate
import kotlinx.coroutines.async
import kotlinx.coroutines.launch
import llmon.app.core.*
import llmon.app.net.Reply
import llmon.app.net.conflict
import llmon.app.ui.Action
import llmon.app.ui.LocalOps
import llmon.app.ui.SavedRevisionChanged
import llmon.app.ui.frame.LocalNav
import llmon.app.ui.frame.SaveBar
import llmon.app.ui.frame.SubmitLock
import llmon.app.ui.k
import llmon.app.ui.ops.*
import llmon.app.ui.parts.*
import llmon.app.ui.parts.RadioRow
import llmon.app.ui.parts.SwitchRow
import llmon.app.ui.theme.*

internal data class ManualEditPrompt(
    val diff: String,
    val onOverwrite: () -> Unit,
)

internal data class ConfirmSheetPrompt(
    val label: String,
    val title: String,
    val text: String,
    val confirmLabel: String,
    val danger: Boolean = false,
    val onConfirm: () -> Unit,
)

private data class DraftArgRow(
    val key: Long,
    val entry: ArgEntry,
    val unlocked: Boolean = false,
    val valuesDraft: List<String>? = entry.values,
    val valuesEdited: Boolean = false,
) {
    val isHidden: Boolean
        get() = (entry.value == "[已隐藏]" || entry.values?.contains("[已隐藏]") == true) && !unlocked

    fun toArgEntry(): ArgEntry = when {
        isHidden -> entry
        valuesDraft != null -> if (!valuesEdited) entry else entry.copy(
            value = "",
            values = valuesDraft.map { it.trim() }.filter { it.isNotEmpty() },
        )
        else -> entry
    }
}

@Composable
internal fun DetailConfigSection(
    machine: Machine,
    inst: Instance,
    reloadTick: Int = 0,
    active: Boolean,
    pageGeneration: Long?,
    onDirty: (Boolean) -> Unit,
    overviewMounted: Boolean,
    errorState: MutableState<String>,
    onSavedRestart: () -> Unit,
    send: (Action) -> Unit,
    onShowManualEdit: (ManualEditPrompt) -> Unit,
    onShowConfirm: (ConfirmSheetPrompt) -> Unit,
) {
    val nav = LocalNav.current
    val ops = LocalOps.current
    val c = LocalColors.current

    // 非 FULL 权限绝不调用任何 full 权限接口。
    if (machine.scope != Scope.FULL) {
        PermGate(
            machineId = machine.id,
            title = "配置与修订",
            desc = "修改直连端口、启动参数、回退修订与删除生产实例需要完全权限。",
            send = send,
        )
        return
    }
    val scope = rememberCoroutineScope()

    var doc by remember(machine.id, inst.id) { mutableStateOf<InstanceConfigDoc?>(null) }
    var draft by remember(machine.id, inst.id) { mutableStateOf<InstanceConfig?>(null) }
    var argRows by remember(machine.id, inst.id) { mutableStateOf<List<DraftArgRow>>(emptyList()) }
    var nextArgKey by remember(machine.id, inst.id) { mutableLongStateOf(1L) }
    var portText by remember(machine.id, inst.id) { mutableStateOf("") }
    var command by remember(machine.id, inst.id) { mutableStateOf("") }
    var revisions by remember(machine.id, inst.id) { mutableStateOf<List<InstanceRevision>>(emptyList()) }
    var frameworks by remember(machine.id, inst.id) { mutableStateOf<List<FrameworkVersion>>(emptyList()) }
    var models by remember(machine.id, inst.id) { mutableStateOf<List<ModelWeight>>(emptyList()) }

    var loading by remember(machine.id, inst.id) { mutableStateOf(true) }
    var error by errorState
    var actionFailure by remember(machine.id, inst.id) { mutableIntStateOf(0) }
    fun showFailure(message: String) {
        error = message
        // 同一帧清空再写回相同文案时，也要重新滚到说明。
        actionFailure++
    }
    val lock = remember(machine.id, inst.id) { SubmitLock() }
    val saving = lock.busy
    var requestId by remember { mutableLongStateOf(0L) }
    var editGeneration by remember { mutableLongStateOf(0L) }
    val current by rememberUpdatedState(active && nav.place.detail == inst.id && machine.isConnected())
    fun live() = current && nav.pageGeneration == pageGeneration

    var estimate by remember(machine.id, inst.id) { mutableStateOf<EstimateResult?>(null) }
    var estimating by remember(machine.id, inst.id) { mutableStateOf(false) }
    var previewOpen by remember(machine.id, inst.id) { mutableStateOf(false) }
    var previewCmd by remember(machine.id, inst.id) { mutableStateOf("") }
    var previewing by remember(machine.id, inst.id) { mutableStateOf(false) }

    var addingArg by remember(machine.id, inst.id) { mutableStateOf(false) }
    var newFlag by remember(machine.id, inst.id) { mutableStateOf("") }
    var newFlagVal by remember(machine.id, inst.id) { mutableStateOf("") }
    var maskedValue by remember(machine.id, inst.id, addingArg) { mutableStateOf(false) }
    var lastAutoReloadRev by remember(machine.id, inst.id) { mutableStateOf("") }
    val latestInst by rememberUpdatedState(inst)

    val connected = machine.isConnected()

    fun toRows(args: List<ArgEntry>): List<DraftArgRow> =
        args.map { DraftArgRow(key = nextArgKey++, entry = it) }

    fun invalidateDerived() {
        estimate = null
        previewCmd = ""
        previewOpen = false
    }

    fun updateDraft(next: InstanceConfig) {
        if (lock.busy) return
        nav.cancelPortLocate()
        editGeneration++
        draft = next
        invalidateDerived()
    }

    fun updateArgRows(next: List<DraftArgRow>) {
        if (lock.busy) return
        nav.cancelPortLocate()
        editGeneration++
        argRows = next
        invalidateDerived()
    }

    fun buildWorkingConfig(base: InstanceConfig): InstanceConfig {
        val parsedPort = portText.trim().toIntOrNull()?.takeIf { it in 1..65535 } ?: base.listenPort
        return base.copy(
            listenPort = parsedPort,
            args = argRows.map { it.toArgEntry() },
        )
    }

    fun loadAll(clearError: Boolean = true) {
        if (!live()) return
        val request = ++requestId
        val edit = editGeneration
        val intent = nav.portLocateIntent
        fun fresh() = request == requestId && live()
        scope.launch {
            loading = true
            if (clearError) error = ""
            val cfgDef = async { ops.instanceConfig(machine.id, inst.id) }
            val cmdDef = async { ops.instanceCommand(machine.id, inst.id) }
            val revDef = async { ops.instanceRevisions(machine.id, inst.id) }
            val fwDef = async { ops.frameworks(machine.id) }
            val modDef = async { ops.models(machine.id) }

            val config = try { cfgDef.await() } finally {
                if (fresh()) loading = false
            }
            if (!fresh()) return@launch
            if (edit == editGeneration) when (val r = config) {
                is Reply.Ok -> {
                    doc = r.value
                    draft = r.value.config
                    argRows = toRows(r.value.config.args)
                    portText = if (r.value.config.listenPort > 0) r.value.config.listenPort.toString() else ""
                    invalidateDerived()
                }
                is Reply.Err -> {
                    if (intent != null) nav.cancelPortLocate(intent)
                    actionFailure = 0
                    error = replyErrorMessage(r)
                }
            }
            val cmd = cmdDef.await()
            if (!fresh()) return@launch
            if (edit == editGeneration) when (val r = cmd) {
                is Reply.Ok -> {
                    command = r.value
                    if (previewCmd.isEmpty()) previewCmd = r.value
                }
                is Reply.Err -> Unit
            }
            when (val r = revDef.await()) {
                is Reply.Ok -> if (fresh()) revisions = r.value
                is Reply.Err -> Unit
            }
            when (val r = fwDef.await()) {
                is Reply.Ok -> if (fresh()) frameworks = r.value
                is Reply.Err -> Unit
            }
            when (val r = modDef.await()) {
                is Reply.Ok -> if (fresh()) models = r.value.models.filterNot(::isCompanionWeight)
                is Reply.Err -> Unit
            }
        }
    }

    val origPortText = doc?.config?.listenPort?.takeIf { it > 0 }?.toString().orEmpty()
    val resolvedArgs = remember(argRows) { argRows.map { it.toArgEntry() } }
    val multiEditedDirty = remember(argRows) {
        argRows.any { it.valuesEdited && it.valuesDraft != it.entry.values }
    }
    val isDirty = doc != null && draft != null && (
        draft!!.copy(listenPort = doc!!.config.listenPort, args = resolvedArgs) != doc!!.config ||
            portText.trim() != origPortText ||
            multiEditedDirty
    )
    LaunchedEffect(machine.id, inst.id, connected, active, reloadTick) {
        if (connected && active && !isDirty && !saving) loadAll()
        else if (!connected) {
            requestId++
            loading = false
            if (!machine.loading && draft == null) error = "暂时连不上推理机器。"
        }
    }
    if (active) DisposableEffect(isDirty) {
        onDirty(isDirty)
        onDispose { onDirty(false) }
    }

    LaunchedEffect(machine.id, inst.id, inst.revisionId, isDirty, connected, nav.sheetOpen) {
        if (active && connected && !saving && !isDirty && !nav.sheetOpen && doc != null &&
            inst.revisionId.isNotEmpty() &&
            doc!!.baseRevisionId != inst.revisionId &&
            lastAutoReloadRev != inst.revisionId
        ) {
            lastAutoReloadRev = inst.revisionId
            loadAll(clearError = false)
        }
    }

    fun saveConfig(andRestart: Boolean, overwriteManualEdit: Boolean = false) {
        val currentDoc = doc ?: return
        val currentDraft = draft ?: return
        val parsedPort = portText.trim().toIntOrNull()
        if (parsedPort == null || parsedPort !in 1..65535) {
            showFailure("监听端口需在 1 到 65535 之间。")
            return
        }
        val cfgToSave = currentDraft.copy(
            listenPort = parsedPort,
            args = argRows.map { it.toArgEntry() },
        )
        if (!live()) return
        lock.launch(scope) {
            val request = ++requestId
            val edit = editGeneration
            error = ""
            val r = ops.patchInstanceConfig(
                machineId = machine.id,
                id = inst.id,
                doc = InstanceConfigDoc(currentDoc.baseRevisionId, cfgToSave),
                summary = "修改配置",
                overwriteManualEdit = overwriteManualEdit,
            )
            if (!live()) return@launch
            when (r) {
                is Reply.Ok -> {
                    val nextRev = r.value.currentRevisionId.ifEmpty { currentDoc.baseRevisionId }
                    val cfgDef = async { ops.instanceConfig(machine.id, inst.id) }
                    val cmdDef = async { ops.instanceCommand(machine.id, inst.id) }
                    val revDef = async { ops.instanceRevisions(machine.id, inst.id) }

                    val updated = cfgDef.await()
                    if (!live() || requestId != request || editGeneration != edit) {
                        return@launch
                    }
                    when (val cfgRes = updated) {
                        is Reply.Ok -> {
                            doc = cfgRes.value
                            draft = cfgRes.value.config
                            argRows = toRows(cfgRes.value.config.args)
                            portText = if (cfgRes.value.config.listenPort > 0) cfgRes.value.config.listenPort.toString() else ""
                        }
                        is Reply.Err -> {
                            val sanitizedArgs = argRows.map { row ->
                                if (row.unlocked || isSensitiveArgName(row.entry.flag)) {
                                    row.entry.copy(value = "[已隐藏]", values = null)
                                } else {
                                    row.toArgEntry()
                                }
                            }
                            val fallbackCfg = cfgToSave.copy(args = sanitizedArgs)
                            doc = InstanceConfigDoc(nextRev, fallbackCfg, currentDoc.lastHealthyRevisionId)
                            draft = fallbackCfg
                            argRows = toRows(fallbackCfg.args)
                            portText = parsedPort.toString()
                        }
                    }
                    when (val cmdRes = cmdDef.await()) {
                        is Reply.Ok -> command = cmdRes.value
                        is Reply.Err -> Unit
                    }
                    when (val revRes = revDef.await()) {
                        is Reply.Ok -> revisions = revRes.value
                        is Reply.Err -> Unit
                    }
                    if (!live() || requestId != request || editGeneration != edit) {
                        return@launch
                    }
                    invalidateDerived()
                    if (andRestart) {
                        if (updated is Reply.Ok && updated.value.baseRevisionId != nextRev) {
                            send(SavedRevisionChanged(inst.id))
                            return@launch
                        }
                        val running = latestInst.state == RunState.RUNNING
                        if (running) onSavedRestart()
                        send(Action.ShowSnack("配置已保存"))
                        send(Action.Request(inst.id, if (running) Op.RESTART else Op.START, revisionId = nextRev))
                    } else {
                        send(Action.ShowSnack("配置已保存，重启后生效"))
                    }
                }
                is Reply.Err -> {
                    val conflict = r.conflict()
                    if (conflict?.code == "manual_edit") {
                        onShowManualEdit(
                            ManualEditPrompt(
                                diff = conflict.diff,
                                onOverwrite = { saveConfig(andRestart, overwriteManualEdit = true) },
                            ),
                        )
                    } else {
                        showFailure(replyErrorMessage(r))
                    }
                }
            }
        }
    }

    fun rollbackTo(
        baseRev: String,
        revisionId: String,
        lastHealthy: Boolean = false,
        overwriteManualEdit: Boolean = false,
    ) {
        if (!live()) return
        lock.launch(scope) {
            error = ""
            val r = ops.rollbackInstance(
                machineId = machine.id,
                id = inst.id,
                baseRevisionId = baseRev,
                revisionId = revisionId,
                lastHealthy = lastHealthy,
                overwriteManualEdit = overwriteManualEdit,
            )
            if (!live()) return@launch
            when (r) {
                is Reply.Ok -> {
                    send(Action.ShowSnack("已回退到所选修订"))
                    loadAll()
                }
                is Reply.Err -> {
                    val conflict = r.conflict()
                    if (conflict?.code == "manual_edit") {
                        onShowManualEdit(
                            ManualEditPrompt(
                                diff = conflict.diff,
                                onOverwrite = {
                                    rollbackTo(
                                        baseRev = baseRev,
                                        revisionId = revisionId,
                                        lastHealthy = lastHealthy,
                                        overwriteManualEdit = true,
                                    )
                                },
                            ),
                        )
                    } else {
                        showFailure(replyErrorMessage(r))
                    }
                }
            }
        }
    }

    fun confirmRollback(
        frozenBaseRev: String,
        frozenInstRev: String,
        revisionId: String,
        lastHealthy: Boolean = false,
    ) {
        val curDocRev = doc?.baseRevisionId.orEmpty()
        val curInstRev = latestInst.revisionId
        val docChanged = curDocRev.isNotEmpty() && frozenBaseRev.isNotEmpty() && curDocRev != frozenBaseRev
        val instChanged = curInstRev.isNotEmpty() &&
            (frozenInstRev.isEmpty() || curInstRev != frozenInstRev) &&
            (frozenBaseRev.isEmpty() || curInstRev != frozenBaseRev)
        if (docChanged || instChanged) {
            showFailure("生产实例配置已更新，请核对后再回退")
            return
        }
        rollbackTo(baseRev = frozenBaseRev, revisionId = revisionId, lastHealthy = lastHealthy)
    }

    if (loading && draft == null) {
        BusyNote("正在读取配置与修订…")
        return
    }
    key(actionFailure) {
        ErrorBar(error, onRetry = if (draft == null) ({ loadAll() }) else null, reveal = actionFailure != 0)
    }

    val cur = draft
    if (cur == null) return

    val intent = nav.portLocateIntent?.takeIf {
        it.machineId == machine.id && it.instanceId == inst.id && it.pageGeneration == pageGeneration && it.segment == "cfg"
    }
    val portFocus = remember { FocusRequester() }
    val editable = active && connected && !saving
    val large = LocalDensity.current.fontScale > 1.15f
    var choice by remember(machine.id, inst.id) { mutableStateOf<String?>(null) }
    fun toggle(name: String) { choice = if (choice == name) null else name }
    val fw = frameworks.find { it.id == cur.frameworkVersionId }
    Column(Modifier.fillMaxWidth().padding(top = GroupGap).k("cfg.root")) {
        SectionHead("直连地址", tag = "cap.0")
        Group(tag = "group.0") {
            val ports: @Composable (Modifier, Modifier) -> Unit = { first, second ->
                MonoField(
                    label = "监听地址",
                    value = cur.listenHost,
                    onChange = { updateDraft(cur.copy(listenHost = it)) },
                    placeholder = "127.0.0.1",
                    enabled = !saving,
                    modifier = first.k("cfg.host"),
                    labelModifier = Modifier.k("cfg.host.label"),
                    inputModifier = Modifier.k("cfg.host.input"),
                )
                MonoField(
                    label = "监听端口",
                    value = portText,
                    onChange = { text ->
                        if (lock.busy) return@MonoField
                        nav.cancelPortLocate()
                        editGeneration++
                        portText = text
                        invalidateDerived()
                    },
                    placeholder = "18020",
                    numeric = true,
                    modifier = second.k("cfg.port"),
                    labelModifier = Modifier.k("cfg.port.label"),
                    enabled = !saving,
                    focusRequester = portFocus,
                    inputModifier = Modifier.k("cfg.port.input").onFocusChanged {
                        if (it.isFocused && intent != null) nav.consumePortLocate(intent)
                    }.editFocus(portFocus, editable && intent != null && !loading && !overviewMounted, intent) {
                        live() && nav.portLocateIntent == intent && !lock.busy
                    },
                )
            }
            if (large) Column(Modifier.padding(16.dp, 14.dp), Arrangement.spacedBy(10.dp)) {
                ports(Modifier.fillMaxWidth(), Modifier.fillMaxWidth())
            } else Row(Modifier.padding(16.dp, 14.dp), Arrangement.spacedBy(10.dp)) {
                ports(Modifier.weight(1f), Modifier.width(112.dp))
            }
        }
        Spacer(Modifier.height(GroupGap))
        Group(tag = "group.1") {
            MoreRow("框架版本", choice == "fw", { toggle("fw") },
                fw?.let { "${it.framework} ${it.version}" } ?: inst.framework.ifEmpty { "不可用" }, "cfg.fw") {
                GroupRows {
                    if (frameworks.isEmpty()) BasicText("暂无框架版本", Modifier.padding(16.dp), style = type(color = c.soft))
                    frameworks.forEach { version ->
                        RadioRow("${version.framework} ${version.version}".trim(), cur.frameworkVersionId == version.id,
                            { updateDraft(cur.copy(frameworkVersionId = version.id)) }, enabled = !saving)
                    }
                }
            }
            MoreRow("模型权重", choice == "model", { toggle("model") },
                cur.modelPath.substringAfterLast('/').ifEmpty { "不可用" }, "cfg.model_path") {
                GroupRows {
                    models.forEach { weight ->
                        RadioRow(weight.name, cur.modelPath == weight.path, { updateDraft(cur.copy(modelPath = weight.path)) },
                            enabled = !saving, subtitle = "${weight.format} · ${Words.gib(weight.sizeBytes)}")
                    }
                    MonoField("模型路径", cur.modelPath, { updateDraft(cur.copy(modelPath = it)) },
                        placeholder = "/srv/models/model.gguf", enabled = !saving,
                        modifier = Modifier.padding(16.dp, 14.dp).k("cfg.model_path.edit"))
                }
            }
            SwitchRow("开机自启", cur.autostart, { updateDraft(cur.copy(autostart = !cur.autostart)) },
                "cfg.autostart", enabled = !saving)
        }
        SectionHead("启动参数", tag = "cap.1", modifier = Modifier.padding(top = GroupGap), action = {
            Pill("添加参数", expanded = addingArg, enabled = !saving, modifier = Modifier.k("cfg.arg.add"),
                onClick = { addingArg = !addingArg; newFlag = ""; newFlagVal = "" })
        })
        Group(tag = "group.2") {
            Fold(open = addingArg) {
                Column(Modifier.fillMaxWidth().padding(16.dp, 14.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    MonoField("参数名", newFlag, { newFlag = it }, placeholder = "--ctx-size", enabled = !saving, modifier = Modifier.k("cfg.arg.new_flag"))
                    val newValSecret = maskedValue || isSensitiveArgName(newFlag)
                    // Compose BasicTextField 动态切 visualTransformation 不更新 isPassword 语义，切敏感状态时重建输入框。
                    key(newValSecret) {
                        MonoField(
                            "参数值（开关可留空）",
                            newFlagVal,
                            { newFlagVal = it; maskedValue = newValSecret && it.isNotEmpty() },
                            placeholder = "32768",
                            secret = newValSecret,
                            enabled = !saving,
                            modifier = Modifier.k("cfg.arg.new_val"),
                        )
                    }
                    Row(Modifier.fillMaxWidth(), Arrangement.End) {
                        Pill(
                            "加入列表",
                            main = true,
                            enabled = !saving && newFlag.isNotBlank(),
                            onClick = {
                                updateArgRows(argRows + DraftArgRow(key = nextArgKey++, entry = ArgEntry(newFlag.trim(), newFlagVal.trim())))
                                addingArg = false
                                newFlag = ""
                                newFlagVal = ""
                            },
                            modifier = Modifier.k("cfg.arg.confirm"),
                        )
                    }
                }
            }

            if (argRows.isEmpty()) BasicText("当前没有额外启动参数。", Modifier.padding(16.dp), style = type(13, 450, c.soft))
            Rows(argRows, key = { it.key }) { idx, row ->
                val tag = "cfg.arg.$idx"
                val secret = row.unlocked || isSensitiveArgName(row.entry.flag)
                fun replace(next: DraftArgRow) = updateArgRows(argRows.map { if (it.key == row.key) next else it })
                fun values(next: List<String>) = replace(row.copy(valuesDraft = next, valuesEdited = next != row.entry.values))
                val multi = row.valuesDraft.takeUnless { row.isHidden }
                val stacked = large || multi != null || row.isHidden
                val flagStyle = type(12.5f, leading = 1.55f).copy(fontFamily = FontFamily.Monospace)
                Column(Modifier.fillMaxWidth().k(tag).drawBehind {
                    val edge = PageEdge.toPx()
                    if (idx > 0) drawRect(c.line, Offset(edge, 0f), Size(size.width - 2 * edge, 1.dp.toPx()))
                }.padding(16.dp, 8.dp, if (stacked) 16.dp else 8.dp, 8.dp), Arrangement.spacedBy(8.dp)) {
                    if (stacked && multi == null) BasicText(row.entry.flag, Modifier.k("$tag.flag"), style = flagStyle)
                    Row(Modifier.fillMaxWidth(), Arrangement.spacedBy(8.dp), Alignment.CenterVertically) {
                        if (!stacked) BasicText(row.entry.flag, Modifier.widthIn(96.dp, 140.dp).k("$tag.flag"), style = flagStyle)
                        when {
                            multi != null -> BasicText(row.entry.flag, Modifier.weight(1f).k("$tag.flag"), style = flagStyle)
                            row.isHidden -> Row(Modifier.weight(1f), Arrangement.spacedBy(8.dp), Alignment.CenterVertically) {
                                StaticBadge("值已隐藏")
                                Pill("改写", onClick = {
                                    replace(row.copy(entry = row.entry.copy(value = "", values = null), unlocked = true,
                                        valuesDraft = null, valuesEdited = false))
                                }, enabled = !saving, modifier = Modifier.k("$tag.rewrite"))
                            }
                            else -> MonoField("", row.entry.value, { replace(row.copy(entry = row.entry.copy(value = it))) },
                                placeholder = "开关", secret = secret, enabled = !saving,
                                modifier = Modifier.weight(1f), inputModifier = Modifier.height(44.dp).k("$tag.input"))
                        }
                        IconBtn(Glyph.CROSS, "删除 ${row.entry.flag}", { updateArgRows(argRows.filterNot { it.key == row.key }) },
                            enabled = !saving, bare = true, modifier = Modifier.k("$tag.del"))
                    }
                    if (multi != null) {
                        multi.forEachIndexed { i, value ->
                            Row(Modifier.fillMaxWidth().padding(start = 12.dp), Arrangement.spacedBy(8.dp), Alignment.CenterVertically) {
                                MonoField("", value, { next -> values(multi.mapIndexed { j, old -> if (i == j) next else old }) },
                                    placeholder = "值 ${i + 1}", secret = secret, enabled = !saving,
                                    modifier = Modifier.weight(1f).k("$tag.val.$i"))
                                IconBtn(Glyph.CROSS, "删除 ${row.entry.flag} 第 ${i + 1} 项",
                                    { values(multi.filterIndexed { j, _ -> j != i }) }, enabled = !saving, bare = true,
                                    modifier = Modifier.k("$tag.val.$i.del"))
                            }
                        }
                        Pill("+ 值", onClick = { values(multi + "") }, enabled = !saving, modifier = Modifier.k("$tag.add_val"))
                    }
                }
            }
            Row(Modifier.fillMaxWidth().padding(16.dp, 8.dp), Arrangement.spacedBy(12.dp), Alignment.CenterVertically) {
                BasicText("显存占用", Modifier.weight(1f).k("cfg.estimate.label"), style = lineType(15, 22))
                Pill(if (estimating) "估算中…" else "估算", enabled = connected && !estimating,
                    onClick = {
                        val reqCfg = buildWorkingConfig(cur)
                        val edit = editGeneration
                        estimating = true
                        scope.launch {
                            error = ""
                            val result = try { ops.estimateModel(machine.id, reqCfg) } finally { estimating = false }
                            if (edit != editGeneration || !live()) return@launch
                            when (val r = result) {
                                is Reply.Ok -> estimate = r.value
                                is Reply.Err -> showFailure(replyErrorMessage(r))
                            }
                        }
                    },
                    modifier = Modifier.k("cfg.estimate"),
                )
            }
            Held(estimate) { est ->
                Column(Modifier.fillMaxWidth().padding(16.dp, 12.dp).k("cfg.est.box"), Arrangement.spacedBy(6.dp)) {
                    Row(Modifier.fillMaxWidth(), Arrangement.SpaceBetween, Alignment.CenterVertically) {
                        BasicText("预计显存 ${Words.gib(est.usage.vramTotalBytes)} · 内存 ${Words.gib(est.usage.ramTotalBytes)}",
                            Modifier.weight(1f), style = lineType(13, 20, 500))
                        StaticBadge(if (est.fit) "放得下" else "显存不足", if (est.fit) StaticTone.GOOD else StaticTone.BAD)
                    }
                    est.eviction?.let { BasicText(it.summary, style = lineType(12, 16, color = c.warnFg)) }
                    est.warnings.forEach { BasicText(it, style = lineType(12, 16, color = c.warnFg)) }
                }
            }
            val shownCommand = previewCmd.ifEmpty { command }
            MoreRow(if (previewing) "生成中…" else "启动命令", previewOpen, {
                if (previewOpen || !connected) {
                    previewOpen = !previewOpen
                } else if (!previewing) {
                    val reqCfg = buildWorkingConfig(cur)
                    val edit = editGeneration
                    previewing = true
                    scope.launch {
                        error = ""
                        val result = try { ops.previewInstance(machine.id, reqCfg) } finally { previewing = false }
                        if (edit != editGeneration || !live()) return@launch
                        when (val r = result) {
                            is Reply.Ok -> {
                                previewCmd = r.value
                                previewOpen = true
                            }
                            is Reply.Err -> showFailure(replyErrorMessage(r))
                        }
                    }
                }
            }, tag = "cfg.preview", enabled = previewOpen || connected || shownCommand.isNotBlank()) {
                Box(Modifier.padding(16.dp, 14.dp)) { CmdPreviewBox(shownCommand, Modifier.k("cfg.cmd")) }
            }
        }

        val currentRevId = doc?.baseRevisionId?.ifEmpty { inst.revisionId } ?: inst.revisionId
        val lastHealthyRevId = doc?.lastHealthyRevisionId?.ifEmpty {
            revisions.firstOrNull { it.startedOk }?.id.orEmpty()
        } ?: revisions.firstOrNull { it.startedOk }?.id.orEmpty()
        val hasLastHealthy = lastHealthyRevId.isNotEmpty() && lastHealthyRevId != currentRevId
        SectionHead(
            "修订历史", tag = "cap.2", modifier = Modifier.padding(top = GroupGap),
            action = if (hasLastHealthy) {
                {
                    Pill(
                        "回退到最近成功",
                        enabled = editable,
                        onClick = {
                            val frozenBaseRev = currentRevId
                            val frozenInstRev = latestInst.revisionId
                            onShowConfirm(
                                ConfirmSheetPrompt(
                                    label = "回退到最近成功修订",
                                    title = "回退到最近一次成功启动的修订？",
                                    text = "将恢复该修订的配置并立即重启生产实例，正在处理的请求会被中断。",
                                    confirmLabel = "确认回退",
                                    onConfirm = {
                                        confirmRollback(
                                            frozenBaseRev = frozenBaseRev,
                                            frozenInstRev = frozenInstRev,
                                            revisionId = "",
                                            lastHealthy = true,
                                        )
                                    },
                                ),
                            )
                        },
                        modifier = Modifier.k("cfg.rollback_healthy"),
                    )
                }
            } else null,
        )
        val clock = LocalClock.current
        Group(tag = "group.3") {
            if (revisions.isEmpty()) BasicText("暂无修订记录。", Modifier.padding(16.dp), style = type(13, 450, c.soft))
            for (rev in revisions) {
                val tag = "cfg.rev.${rev.number}"
                val isCurrent = rev.id == currentRevId
                Row(Modifier.fillMaxWidth().k(tag).padding(16.dp, 8.dp), Arrangement.spacedBy(12.dp), Alignment.CenterVertically) {
                    Column(Modifier.weight(1f)) {
                        FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp), itemVerticalAlignment = Alignment.CenterVertically) {
                            BasicText("#${rev.number}", Modifier.k("$tag.number"), style = lineType(15, 22, 600))
                            if (isCurrent) StaticBadge("当前", modifier = Modifier.k("$tag.badge.0"))
                            if (rev.startedOk) StaticBadge("启动成功过", StaticTone.GOOD, Modifier.k("$tag.badge.${if (isCurrent) 1 else 0}"))
                        }
                        val date = Instant.ofEpochMilli(rev.createdAt).atZone(clock.zone).toLocalDate()
                        val today = LocalDate.now(clock)
                        val time = when {
                            rev.createdAt <= 0 -> ""
                            date == today -> "今天 ${Words.clock(rev.createdAt, clock.zone)}"
                            date == today.minusDays(1) -> "昨天 ${Words.clock(rev.createdAt, clock.zone)}"
                            else -> "${date.monthValue} 月 ${date.dayOfMonth} 日"
                        }
                        val desc = listOf(time, rev.summary).filter(String::isNotEmpty).joinToString(" · ")
                        if (desc.isNotEmpty()) BasicText(desc.wrappable(), Modifier.k("$tag.desc"), style = lineType(13, 20, color = c.soft))
                    }
                    if (!isCurrent) {
                        Pill(
                            "回退",
                            enabled = editable,
                            onClick = {
                                val frozenBaseRev = currentRevId
                                val frozenInstRev = latestInst.revisionId
                                onShowConfirm(
                                    ConfirmSheetPrompt(
                                        label = "回退修订",
                                        title = "回退到修订 #${rev.number}？",
                                        text = "回退后会按修订 #${rev.number} 的配置保存，重启生产实例后生效。",
                                        confirmLabel = "确认回退",
                                        onConfirm = {
                                            confirmRollback(
                                                frozenBaseRev = frozenBaseRev,
                                                frozenInstRev = frozenInstRev,
                                                revisionId = rev.id,
                                            )
                                        },
                                    ),
                                )
                            },
                            modifier = Modifier.k("$tag.rollback"),
                        )
                    }
                }
            }
        }

        Spacer(Modifier.height(GroupGap))
        Btn(
            text = "删除生产实例",
            kind = BtnKind.DANGER,
            wide = true,
            enabled = editable,
            onClick = {
                val svcName = inst.serviceName.ifEmpty { inst.name }
                onShowConfirm(
                    ConfirmSheetPrompt(
                        label = "删除生产实例",
                        title = "删除生产实例 $svcName？",
                        text = "此操作不可恢复，将移除服务配置与历史修订，模型权重文件会保留。",
                        confirmLabel = "确认删除",
                        danger = true,
                        onConfirm = {
                            if (live()) lock.launch(scope) {
                                error = ""
                                val r = ops.deleteInstance(machine.id, inst.id, currentRevId)
                                if (!live()) return@launch
                                when (r) {
                                    is Reply.Ok -> {
                                        send(Action.ShowSnack("已删除生产实例 $svcName"))
                                        nav.leaveDeletedDetail()
                                    }
                                    is Reply.Err -> showFailure(replyErrorMessage(r))
                                }
                            }
                        },
                    ),
                )
            },
            modifier = Modifier.k("cfg.delete"),
        )
        SaveBar(
            if (inst.state == RunState.RUNNING) "保存并重启" else "保存并启动",
            onDiscard = {
                if (lock.busy) return@SaveBar
                val orig = doc?.config ?: return@SaveBar
                editGeneration++
                draft = orig
                argRows = toRows(orig.args)
                portText = if (orig.listenPort > 0) orig.listenPort.toString() else ""
                invalidateDerived()
                error = ""
            },
            onSave = { saveConfig(andRestart = true) },
            onSaveOnly = { saveConfig(andRestart = false) },
            enabled = editable, busy = saving, active = active && isDirty,
        )
    }
}
