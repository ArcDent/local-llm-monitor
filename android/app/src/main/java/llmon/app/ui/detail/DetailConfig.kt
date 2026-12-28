package llmon.app.ui.detail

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
import kotlinx.coroutines.launch
import llmon.app.core.*
import llmon.app.net.Reply
import llmon.app.net.conflict
import llmon.app.ui.Action
import llmon.app.ui.LocalOps
import llmon.app.ui.frame.LocalNav
import llmon.app.ui.k
import llmon.app.ui.ops.*
import llmon.app.ui.parts.*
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
    send: (Action) -> Unit,
    onAskChangePort: (Boolean) -> Unit,
    onAskAdopt: (String) -> Unit,
    onShowManualEdit: (ManualEditPrompt) -> Unit,
    onShowConfirm: (ConfirmSheetPrompt) -> Unit,
) {
    val nav = LocalNav.current
    val ops = LocalOps.current
    val c = LocalColors.current
    val scope = rememberCoroutineScope()

    // 非 FULL 权限绝不调用任何 full 权限接口。
    if (machine.scope != Scope.FULL) {
        PermGate(
            machineId = machine.id,
            title = "配置与修订",
            desc = "修改直连端口、启动参数、回滚修订与删除生产实例需要完全权限。",
            send = send,
        )
        return
    }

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
    var error by remember(machine.id, inst.id) { mutableStateOf("") }
    var saving by remember(machine.id, inst.id) { mutableStateOf(false) }

    var estimate by remember(machine.id, inst.id) { mutableStateOf<EstimateResult?>(null) }
    var estimating by remember(machine.id, inst.id) { mutableStateOf(false) }
    var previewOpen by remember(machine.id, inst.id) { mutableStateOf(false) }
    var previewCmd by remember(machine.id, inst.id) { mutableStateOf("") }
    var previewing by remember(machine.id, inst.id) { mutableStateOf(false) }

    var addingArg by remember(machine.id, inst.id) { mutableStateOf(false) }
    var newFlag by remember(machine.id, inst.id) { mutableStateOf("") }
    var newFlagVal by remember(machine.id, inst.id) { mutableStateOf("") }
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
        draft = next
        invalidateDerived()
    }

    fun updateArgRows(next: List<DraftArgRow>) {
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
        scope.launch {
            loading = true
            if (clearError) error = ""
            val cfgDef = async { ops.instanceConfig(machine.id, inst.id) }
            val cmdDef = async { ops.instanceCommand(machine.id, inst.id) }
            val revDef = async { ops.instanceRevisions(machine.id, inst.id) }
            val fwDef = async { ops.frameworks(machine.id) }
            val modDef = async { ops.models(machine.id) }

            when (val r = cfgDef.await()) {
                is Reply.Ok -> {
                    doc = r.value
                    draft = r.value.config
                    argRows = toRows(r.value.config.args)
                    portText = if (r.value.config.listenPort > 0) r.value.config.listenPort.toString() else ""
                    invalidateDerived()
                }
                is Reply.Err -> error = replyErrorMessage(r)
            }
            when (val r = cmdDef.await()) {
                is Reply.Ok -> {
                    command = r.value
                    if (previewCmd.isEmpty()) previewCmd = r.value
                }
                is Reply.Err -> Unit
            }
            when (val r = revDef.await()) {
                is Reply.Ok -> revisions = r.value
                is Reply.Err -> Unit
            }
            when (val r = fwDef.await()) {
                is Reply.Ok -> frameworks = r.value
                is Reply.Err -> Unit
            }
            when (val r = modDef.await()) {
                is Reply.Ok -> models = r.value.models.filterNot(::isCompanionWeight)
                is Reply.Err -> Unit
            }
            loading = false
        }
    }

    LaunchedEffect(machine.id, inst.id, connected, reloadTick) {
        if (connected) {
            loadAll()
        } else if (!machine.loading && draft == null) {
            loading = false
            error = "暂时连不上推理机器。"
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
    DisposableEffect(isDirty) {
        nav.dirty = isDirty
        onDispose { nav.dirty = false }
    }

    LaunchedEffect(machine.id, inst.id, inst.revisionId, isDirty, connected, nav.sheetOpen) {
        if (connected && !isDirty && !nav.sheetOpen && doc != null &&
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
            error = "监听端口需在 1 到 65535 之间。"
            return
        }
        val cfgToSave = currentDraft.copy(
            listenPort = parsedPort,
            args = argRows.map { it.toArgEntry() },
        )
        scope.launch {
            saving = true
            error = ""
            when (val r = ops.patchInstanceConfig(
                machineId = machine.id,
                id = inst.id,
                doc = InstanceConfigDoc(currentDoc.baseRevisionId, cfgToSave),
                summary = "修改配置",
                overwriteManualEdit = overwriteManualEdit,
            )) {
                is Reply.Ok -> {
                    val nextRev = r.value.currentRevisionId.ifEmpty { currentDoc.baseRevisionId }
                    val cfgDef = async { ops.instanceConfig(machine.id, inst.id) }
                    val cmdDef = async { ops.instanceCommand(machine.id, inst.id) }
                    val revDef = async { ops.instanceRevisions(machine.id, inst.id) }

                    when (val cfgRes = cfgDef.await()) {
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
                    invalidateDerived()
                    nav.dirty = false
                    if (andRestart) {
                        send(Action.ShowSnack("配置已保存"))
                        send(Action.Request(inst.id, if (inst.state == RunState.RUNNING) Op.RESTART else Op.START))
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
                        error = replyErrorMessage(r)
                    }
                }
            }
            saving = false
        }
    }

    fun rollbackTo(
        baseRev: String,
        revisionId: String,
        lastHealthy: Boolean = false,
        overwriteManualEdit: Boolean = false,
    ) {
        scope.launch {
            saving = true
            error = ""
            when (val r = ops.rollbackInstance(
                machineId = machine.id,
                id = inst.id,
                baseRevisionId = baseRev,
                revisionId = revisionId,
                lastHealthy = lastHealthy,
                overwriteManualEdit = overwriteManualEdit,
            )) {
                is Reply.Ok -> {
                    nav.dirty = false
                    send(Action.ShowSnack("已回滚到所选修订"))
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
                        error = replyErrorMessage(r)
                    }
                }
            }
            saving = false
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
            error = "生产实例配置已更新，请核对后再回滚"
            return
        }
        rollbackTo(baseRev = frozenBaseRev, revisionId = revisionId, lastHealthy = lastHealthy)
    }

    if (loading && draft == null) {
        BusyNote("正在读取配置与修订…")
        return
    }
    ErrorBar(error, onRetry = if (draft == null) ({ loadAll() }) else null)

    val cur = draft
    if (cur == null) return

    Column(Modifier.fillMaxWidth().k("cfg.root")) {
        SectionCap("监听地址与端口")
        Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
            MonoField(
                label = "监听地址",
                value = cur.listenHost,
                onChange = { updateDraft(cur.copy(listenHost = it)) },
                placeholder = "127.0.0.1",
                modifier = Modifier.k("cfg.host"),
            )
            MonoField(
                label = "监听端口",
                value = portText,
                onChange = { text ->
                    portText = text
                    invalidateDerived()
                },
                placeholder = "18020",
                numeric = true,
                modifier = Modifier.k("cfg.port"),
            )
        }
        FlowRow(
            Modifier.padding(top = 8.dp),
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            Pill(
                "换回环空闲端口",
                main = inst.portInUse,
                onClick = { onAskChangePort(inst.state == RunState.RUNNING || inst.state == RunState.FAILED) },
                modifier = Modifier.k("cfg.change_port"),
            )
            Pill(
                "让统一端口接过",
                onClick = { onAskAdopt(doc?.baseRevisionId?.ifEmpty { inst.revisionId } ?: inst.revisionId) },
                modifier = Modifier.k("cfg.adopt"),
            )
        }

        SectionCap("基础配置")
        if (frameworks.isNotEmpty()) {
            BasicText("框架版本", style = type(13, 500, c.soft))
            FlowRow(Modifier.padding(top = 4.dp, bottom = 10.dp), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                frameworks.forEach { fw ->
                    Chip(
                        label = "${fw.framework} ${fw.version}".trim(),
                        selected = cur.frameworkVersionId == fw.id,
                        onClick = { updateDraft(cur.copy(frameworkVersionId = fw.id)) },
                    )
                }
            }
        }
        if (models.isNotEmpty()) {
            BasicText("已扫描模型权重", style = type(13, 500, c.soft))
            FlowRow(Modifier.padding(top = 4.dp, bottom = 10.dp), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                models.forEach { w ->
                    Chip(
                        label = w.name,
                        selected = cur.modelPath == w.path,
                        onClick = { updateDraft(cur.copy(modelPath = w.path)) },
                    )
                }
            }
        }
        MonoField(
            label = "模型路径",
            value = cur.modelPath,
            onChange = { updateDraft(cur.copy(modelPath = it)) },
            placeholder = "/srv/models/model.gguf",
            modifier = Modifier.k("cfg.model_path"),
        )
        Spacer(Modifier.height(6.dp))
        SwitchRow(
            label = "开机自启",
            checked = cur.autostart,
            onToggle = { updateDraft(cur.copy(autostart = !cur.autostart)) },
            modifier = Modifier.k("cfg.autostart"),
        )

        SectionCap(
            "启动参数（${argRows.size}）",
            action = {
                Pill(
                    if (addingArg) "取消" else "添加参数",
                    onClick = { addingArg = !addingArg; newFlag = ""; newFlagVal = "" },
                    modifier = Modifier.k("cfg.arg.add"),
                )
            },
        )
        Fold(open = addingArg) {
            Column(Modifier.fillMaxWidth().padding(bottom = 10.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                MonoField("参数名", newFlag, { newFlag = it }, placeholder = "--ctx-size", modifier = Modifier.k("cfg.arg.new_flag"))
                val newValSecret = isSensitiveArgName(newFlag)
                // Compose BasicTextField 动态切 visualTransformation 不更新 isPassword 语义，切敏感状态时重建节点。
                key(newValSecret) {
                    MonoField(
                        "参数值（开关可留空）",
                        newFlagVal,
                        { newFlagVal = it },
                        placeholder = "32768",
                        secret = newValSecret,
                        modifier = Modifier.k("cfg.arg.new_val"),
                    )
                }
                Row(Modifier.fillMaxWidth(), Arrangement.End) {
                    Pill(
                        "加入参数",
                        main = true,
                        enabled = newFlag.isNotBlank(),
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

        if (argRows.isEmpty()) {
            BasicText("当前没有额外启动参数。", style = type(13, 450, c.soft))
        } else {
            Column(Modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                argRows.forEachIndexed { idx, row ->
                    key(row.key) {
                        val isSecret = row.unlocked || isSensitiveArgName(row.entry.flag)
                        if (!row.isHidden && row.valuesDraft != null) {
                            Column(
                                Modifier.fillMaxWidth().k("cfg.arg.$idx"),
                                verticalArrangement = Arrangement.spacedBy(6.dp),
                            ) {
                                Row(
                                    Modifier.fillMaxWidth(),
                                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                                    verticalAlignment = Alignment.CenterVertically,
                                ) {
                                    BasicText(
                                        row.entry.flag.wrappable(),
                                        Modifier.weight(1f),
                                        style = type(12, 500, c.ink).copy(fontFamily = FontFamily.Monospace),
                                    )
                                    IconBtn(
                                        glyph = Glyph.CROSS,
                                        label = "删除 ${row.entry.flag}",
                                        onClick = {
                                            updateArgRows(argRows.filterNot { it.key == row.key })
                                        },
                                        modifier = Modifier.k("cfg.arg.$idx.del"),
                                    )
                                }
                                row.valuesDraft.forEachIndexed { valIdx, itemVal ->
                                    Row(
                                        Modifier.fillMaxWidth().padding(start = 12.dp),
                                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                                        verticalAlignment = Alignment.CenterVertically,
                                    ) {
                                        MonoField(
                                            label = "",
                                            value = itemVal,
                                            onChange = { nextVal ->
                                                updateArgRows(
                                                    argRows.map { item ->
                                                        if (item.key != row.key) item
                                                        else {
                                                            val nextVals = item.valuesDraft.orEmpty().mapIndexed { i, old ->
                                                                if (i == valIdx) nextVal else old
                                                            }
                                                            item.copy(
                                                                valuesDraft = nextVals,
                                                                valuesEdited = nextVals != item.entry.values,
                                                            )
                                                        }
                                                    },
                                                )
                                            },
                                            placeholder = "值 ${valIdx + 1}",
                                            secret = isSecret,
                                            modifier = Modifier.weight(1f).k("cfg.arg.$idx.val.$valIdx"),
                                        )
                                        IconBtn(
                                            glyph = Glyph.CROSS,
                                            label = "删除 ${row.entry.flag} 第 ${valIdx + 1} 项",
                                            onClick = {
                                                updateArgRows(
                                                    argRows.map { item ->
                                                        if (item.key != row.key) item
                                                        else {
                                                            val nextVals = item.valuesDraft.orEmpty().filterIndexed { i, _ -> i != valIdx }
                                                            item.copy(
                                                                valuesDraft = nextVals,
                                                                valuesEdited = nextVals != item.entry.values,
                                                            )
                                                        }
                                                    },
                                                )
                                            },
                                            modifier = Modifier.k("cfg.arg.$idx.val.$valIdx.del"),
                                        )
                                    }
                                }
                                Row(
                                    Modifier.fillMaxWidth().padding(start = 12.dp),
                                    horizontalArrangement = Arrangement.Start,
                                ) {
                                    Pill(
                                        "+ 值",
                                        onClick = {
                                            updateArgRows(
                                                argRows.map { item ->
                                                    if (item.key != row.key) item
                                                    else {
                                                        val nextVals = item.valuesDraft.orEmpty() + ""
                                                        item.copy(
                                                            valuesDraft = nextVals,
                                                            valuesEdited = nextVals != item.entry.values,
                                                        )
                                                    }
                                                },
                                            )
                                        },
                                        modifier = Modifier.k("cfg.arg.$idx.add_val"),
                                    )
                                }
                            }
                        } else {
                            Row(
                                Modifier.fillMaxWidth().k("cfg.arg.$idx"),
                                horizontalArrangement = Arrangement.spacedBy(8.dp),
                                verticalAlignment = Alignment.CenterVertically,
                            ) {
                                BasicText(
                                    row.entry.flag,
                                    Modifier.widthIn(min = 84.dp, max = 140.dp),
                                    style = type(12, 500, c.ink).copy(fontFamily = FontFamily.Monospace),
                                )
                                if (row.isHidden) {
                                    Row(
                                        Modifier.weight(1f),
                                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                                        verticalAlignment = Alignment.CenterVertically,
                                    ) {
                                        Badge("已隐藏", BadgeTone.NEUTRAL)
                                        Pill(
                                            "改写",
                                            onClick = {
                                                updateArgRows(
                                                    argRows.map { item ->
                                                        if (item.key == row.key) {
                                                            item.copy(
                                                                entry = item.entry.copy(value = "", values = null),
                                                                unlocked = true,
                                                                valuesDraft = null,
                                                                valuesEdited = false,
                                                            )
                                                        } else item
                                                    },
                                                )
                                            },
                                            modifier = Modifier.k("cfg.arg.$idx.rewrite"),
                                        )
                                    }
                                } else {
                                    MonoField(
                                        label = "",
                                        value = row.entry.value,
                                        onChange = { nextVal ->
                                            updateArgRows(
                                                argRows.map { item ->
                                                    if (item.key != row.key) item
                                                    else item.copy(entry = item.entry.copy(value = nextVal))
                                                },
                                            )
                                        },
                                        placeholder = "开关",
                                        secret = isSecret,
                                        modifier = Modifier.weight(1f).k("cfg.arg.$idx.input"),
                                    )
                                }
                                IconBtn(
                                    glyph = Glyph.CROSS,
                                    label = "删除 ${row.entry.flag}",
                                    onClick = {
                                        updateArgRows(argRows.filterNot { it.key == row.key })
                                    },
                                    modifier = Modifier.k("cfg.arg.$idx.del"),
                                )
                            }
                        }
                    }
                }
            }
        }

        SectionCap("显存估算与启动命令")
        FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            Pill(
                if (estimating) "估算中…" else "估算占用",
                enabled = !estimating,
                onClick = {
                    val reqCfg = buildWorkingConfig(cur)
                    scope.launch {
                        estimating = true
                        error = ""
                        when (val r = ops.estimateModel(machine.id, reqCfg)) {
                            is Reply.Ok -> estimate = r.value
                            is Reply.Err -> error = replyErrorMessage(r)
                        }
                        estimating = false
                    }
                },
                modifier = Modifier.k("cfg.estimate"),
            )
            Pill(
                if (previewing) "生成中…" else if (previewOpen) "收起启动命令" else "预览启动命令",
                enabled = !previewing,
                onClick = {
                    if (previewOpen) {
                        previewOpen = false
                    } else {
                        val reqCfg = buildWorkingConfig(cur)
                        scope.launch {
                            previewing = true
                            error = ""
                            when (val r = ops.previewInstance(machine.id, reqCfg)) {
                                is Reply.Ok -> {
                                    previewCmd = r.value
                                    previewOpen = true
                                }
                                is Reply.Err -> error = replyErrorMessage(r)
                            }
                            previewing = false
                        }
                    }
                },
                modifier = Modifier.k("cfg.preview"),
            )
        }

        val est = estimate
        if (est != null) {
            Column(
                Modifier.fillMaxWidth().padding(top = 8.dp)
                    .clip(RoundedCornerShape(8.dp))
                    .background(c.surface)
                    .border(1.dp, c.line, RoundedCornerShape(8.dp))
                    .padding(12.dp)
                    .k("cfg.est.box"),
                verticalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                Row(Modifier.fillMaxWidth(), Arrangement.SpaceBetween, Alignment.CenterVertically) {
                    BasicText(
                        "预计显存 ${Words.gib(est.usage.vramTotalBytes)} · 内存 ${Words.gib(est.usage.ramTotalBytes)}",
                        Modifier.weight(1f),
                        style = type(13, 500, c.ink),
                    )
                    Badge(
                        if (est.fit) "放得下" else "显存不足",
                        if (est.fit) BadgeTone.GOOD else BadgeTone.BAD,
                    )
                }
                est.eviction?.let { ev ->
                    BasicText(ev.summary, style = type(12, 450, c.warnFg))
                }
                est.warnings.forEach { w ->
                    BasicText(w, style = type(12, 450, c.warnFg))
                }
            }
        }

        Fold(open = previewOpen) {
            Column(Modifier.padding(top = 8.dp)) {
                CmdPreviewBox(previewCmd.ifEmpty { command }, Modifier.k("cfg.cmd"))
            }
        }

        if (isDirty) {
            Column(
                Modifier.fillMaxWidth().padding(top = 18.dp)
                    .clip(RoundedCornerShape(12.dp))
                    .background(c.surfaceElevated)
                    .border(1.dp, c.frame, RoundedCornerShape(12.dp))
                    .padding(12.dp)
                    .k("cfg.savebar"),
                verticalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                Row(
                    Modifier.fillMaxWidth(),
                    Arrangement.SpaceBetween,
                    Alignment.CenterVertically,
                ) {
                    BasicText("配置有未保存的改动", style = type(13, 500, c.soft))
                    Pill(
                        "放弃",
                        enabled = !saving,
                        onClick = {
                            val orig = doc?.config ?: return@Pill
                            draft = orig
                            argRows = toRows(orig.args)
                            portText = if (orig.listenPort > 0) orig.listenPort.toString() else ""
                            invalidateDerived()
                            error = ""
                        },
                        modifier = Modifier.k("cfg.discard"),
                    )
                }
                Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    Btn(
                        text = if (saving) "保存中…" else "仅保存",
                        kind = BtnKind.NORMAL,
                        small = true,
                        enabled = !saving,
                        onClick = { saveConfig(andRestart = false) },
                        modifier = Modifier.weight(1f).k("cfg.save_only"),
                    )
                    Btn(
                        text = if (inst.state == RunState.RUNNING) "保存并重启" else "保存并启动",
                        kind = BtnKind.MAIN,
                        small = true,
                        enabled = !saving,
                        onClick = { saveConfig(andRestart = true) },
                        modifier = Modifier.weight(1f).k("cfg.save_restart"),
                    )
                }
            }
        }

        val currentRevId = doc?.baseRevisionId?.ifEmpty { inst.revisionId } ?: inst.revisionId
        val lastHealthyRevId = doc?.lastHealthyRevisionId?.ifEmpty {
            revisions.firstOrNull { it.startedOk }?.id.orEmpty()
        } ?: revisions.firstOrNull { it.startedOk }?.id.orEmpty()
        val hasLastHealthy = lastHealthyRevId.isNotEmpty() && lastHealthyRevId != currentRevId
        SectionCap(
            "修订历史（${revisions.size}）",
            action = if (hasLastHealthy) {
                {
                    Pill(
                        "回滚到最近成功",
                        enabled = !saving,
                        onClick = {
                            val frozenBaseRev = currentRevId
                            val frozenInstRev = latestInst.revisionId
                            onShowConfirm(
                                ConfirmSheetPrompt(
                                    label = "回滚到最近成功修订",
                                    title = "回滚到最近一次成功启动的修订？",
                                    text = "将恢复该修订的配置并立即重启生产实例，正在处理的请求会被中断。",
                                    confirmLabel = "确认回滚",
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
        if (revisions.isEmpty()) {
            BasicText("暂无修订记录。", style = type(13, 450, c.soft))
        } else {
            revisions.forEachIndexed { idx, rev ->
                val isCurrent = rev.id == currentRevId
                Row(
                    Modifier.fillMaxWidth()
                        .let { if (idx > 0) it.edgeLine(c.line, top = true) else it }
                        .padding(vertical = 10.dp)
                        .k("cfg.rev.${rev.number}"),
                    Arrangement.spacedBy(10.dp),
                    Alignment.CenterVertically,
                ) {
                    Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(3.dp)) {
                        FlowRow(
                            horizontalArrangement = Arrangement.spacedBy(6.dp),
                            itemVerticalAlignment = Alignment.CenterVertically,
                        ) {
                            BasicText("#${rev.number}", style = type(14, 600, c.ink))
                            if (isCurrent) Badge("当前", BadgeTone.ACCENT)
                            if (rev.startedOk) Badge("曾成功启动", BadgeTone.GOOD)
                        }
                        if (rev.summary.isNotEmpty()) {
                            BasicText(rev.summary.wrappable(), style = type(13, 450, c.soft))
                        }
                    }
                    if (!isCurrent) {
                        Pill(
                            "回滚到此修订",
                            enabled = !saving,
                            onClick = {
                                val frozenBaseRev = currentRevId
                                val frozenInstRev = latestInst.revisionId
                                onShowConfirm(
                                    ConfirmSheetPrompt(
                                        label = "回滚修订",
                                        title = "回滚到修订 #${rev.number}？",
                                        text = "回滚后会按修订 #${rev.number} 的配置保存，重启生产实例后生效。",
                                        confirmLabel = "确认回滚",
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
                            modifier = Modifier.k("cfg.rev.${rev.number}.rollback"),
                        )
                    }
                }
            }
        }

        Spacer(Modifier.height(24.dp))
        Btn(
            text = "删除生产实例",
            kind = BtnKind.DANGER,
            wide = true,
            enabled = !saving,
            onClick = {
                val svcName = inst.serviceName.ifEmpty { inst.name }
                onShowConfirm(
                    ConfirmSheetPrompt(
                        label = "删除生产实例",
                        title = "删除生产实例 $svcName？",
                        text = "此操作不可恢复，将移除服务配置与历史修订，模型权重文件会保留。",
                        confirmLabel = "确认删除",
                        onConfirm = {
                            scope.launch {
                                saving = true
                                error = ""
                                when (val r = ops.deleteInstance(machine.id, inst.id, currentRevId)) {
                                    is Reply.Ok -> {
                                        nav.dirty = false
                                        send(Action.ShowSnack("已删除生产实例 $svcName"))
                                        nav.back()
                                    }
                                    is Reply.Err -> error = replyErrorMessage(r)
                                }
                                saving = false
                            }
                        },
                    ),
                )
            },
            modifier = Modifier.k("cfg.delete"),
        )
        Spacer(Modifier.height(32.dp))
    }
}
