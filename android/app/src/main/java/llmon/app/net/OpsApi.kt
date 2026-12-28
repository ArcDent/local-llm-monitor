package llmon.app.net

import kotlinx.serialization.ExperimentalSerializationApi
import kotlinx.serialization.json.*
import llmon.app.core.*

@OptIn(ExperimentalSerializationApi::class)
private val json = Json {
    namingStrategy = JsonNamingStrategy.SnakeCase
    ignoreUnknownKeys = true
    explicitNulls = false
    // 保存时 false、空列表和空字符串也能覆盖旧值。
    encodeDefaults = true
}

private inline fun <reified T> decode(text: String): T = json.decodeFromString(text)
private inline fun <reified T> field(text: String, key: String): T =
    json.decodeFromJsonElement(json.parseToJsonElement(text).jsonObject.getValue(key))
private inline fun <reified T> body(value: T) = json.encodeToJsonElement(value).jsonObject

fun Reply.Err.conflict(): ApiConflict? {
    val http = failure as? Failure.Http ?: return null
    if (http.status != 409) return null
    fun text(key: String) = (details?.get(key) as? JsonPrimitive)?.contentOrNull.orEmpty()
    val taken = (details?.get("taken") as? JsonArray).orEmpty().mapNotNull {
        val row = it as? JsonObject ?: return@mapNotNull null
        TakenModelId(row["model_id"]?.jsonPrimitive?.content.orEmpty(), row["instance_id"]?.jsonPrimitive?.content.orEmpty(),
            row["instance_name"]?.jsonPrimitive?.content.orEmpty())
    }
    return ApiConflict(http.code, error, text("diff"), taken, text("current_revision_id"),
        text("previous_free_vram_bytes").toLongOrNull(), text("current_free_vram_bytes").toLongOrNull(), text("reason"))
}

suspend fun MachineApi.instanceConfig(id: String) = get(item(id).addPathSegment("config")) { decode<InstanceConfigDoc>(it) }
suspend fun MachineApi.instanceCommand(id: String) = get(item(id).addPathSegment("command")) { field<String>(it, "command") }
suspend fun MachineApi.instanceRevisions(id: String) = get(item(id).addPathSegment("revisions")) {
    field<List<InstanceRevision>>(it, "revisions")
}

private fun EnvPair.isSensitive() = when (key.uppercase()) {
    "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY" -> '@' in value
    else -> isSensitiveArgName(key)
}

private val ArgEntry.hidden get() = value == "[已隐藏]" || values?.contains("[已隐藏]") == true

// 预览和估算不需要凭证，连刚填写的实际值也不发送。
private fun InstanceConfig.withoutHidden() = copy(
    args = args.filterNot { it.hidden || isSensitiveArgName(it.flag) },
    env = env.filterNot { it.value == "[已隐藏]" || it.isSensitive() },
)

suspend fun MachineApi.previewInstance(config: InstanceConfig) = post(path("instances/preview"), buildJsonObject {
    put("config", body(config.withoutHidden()))
}) { field<String>(it, "command") }

suspend fun MachineApi.createInstance(config: InstanceConfig, modelIds: List<String> = listOf(config.name),
                                      summary: String = "", ignoreResourceWarning: Boolean = false): Reply<Wire.Item> {
    if (config.args.any { it.hidden } || config.env.any { it.value == "[已隐藏]" })
        return Reply.Err(Failure.Http(400, "bad_request"), "请填写隐藏项的实际值或移除该项。")
    return post(path("instances"), buildJsonObject {
        put("config", body(config))
        put("model_ids", json.encodeToJsonElement(modelIds))
        put("summary", summary)
        put("ignore_resource_warning", ignoreResourceWarning)
    }, Wire::instance)
}

suspend fun MachineApi.patchInstanceConfig(id: String, doc: InstanceConfigDoc, summary: String = "",
                                           overwriteManualEdit: Boolean = false) = patch(item(id).addPathSegment("config"), buildJsonObject {
    put("base_revision_id", doc.baseRevisionId)
    put("config", body(doc.config))
    put("summary", summary)
    put("overwrite_manual_edit", overwriteManualEdit)
}, Wire::instance)

suspend fun MachineApi.setDisplayName(id: String, displayName: String) = put(item(id).addPathSegment("display-name"),
    buildJsonObject { put("display_name", displayName) }, Wire::instance)

suspend fun MachineApi.setModelIds(id: String, modelIds: List<String>, baseModelIds: List<String>,
                                   move: Map<String, String> = emptyMap()) = put(item(id).addPathSegment("model-ids"), buildJsonObject {
    put("model_ids", json.encodeToJsonElement(modelIds))
    put("base_model_ids", json.encodeToJsonElement(baseModelIds))
    put("move", json.encodeToJsonElement(move))
}) { field<List<String>>(it, "model_ids") }

suspend fun MachineApi.rollbackInstance(id: String, baseRevisionId: String, revisionId: String = "", lastHealthy: Boolean = false,
                                        overwriteManualEdit: Boolean = false) = post(item(id).addPathSegment("rollback"), buildJsonObject {
    put("base_revision_id", baseRevisionId)
    if (lastHealthy) put("last_healthy", true) else put("revision_id", revisionId)
    put("overwrite_manual_edit", overwriteManualEdit)
}, Wire::instance)

suspend fun MachineApi.changePort(id: String, start: Boolean = false) = post(item(id).addPathSegment("change-port"),
    buildJsonObject { put("start", start) }, Wire::instance)
suspend fun MachineApi.deleteInstance(id: String, baseRevisionId: String) =
    delete(item(id).addQueryParameter("base_revision_id", baseRevisionId))
suspend fun MachineApi.setAutostartOrder(items: List<AutostartItem>) = put(path("instances/autostart-order"),
    buildJsonObject { put("items", json.encodeToJsonElement(items)) }, Wire::instances)

suspend fun MachineApi.forward() = get(path("forward")) { decode<ForwardInfo>(it) }
suspend fun MachineApi.updateForward(patch: ForwardPatch) = put(path("forward"), body(patch)) { decode<ForwardInfo>(it) }
suspend fun MachineApi.restartForward() = post(path("forward/restart")) { decode<ForwardInfo>(it) }
suspend fun MachineApi.adoptForward(instance: String, baseRevisionId: String, modelIds: List<String>) =
    post(path("forward/adopt"), buildJsonObject {
        put("instance", instance)
        put("base_revision_id", baseRevisionId)
        put("model_ids", json.encodeToJsonElement(modelIds))
    }) { decode<BgTask>(it) }

suspend fun MachineApi.modelDirs() = get(path("models/dirs")) { decode<ModelDirsDoc>(it) }
suspend fun MachineApi.setModelDirs(dirs: List<ModelDir>, baseRevision: String) = put(path("models/dirs"), buildJsonObject {
    put("dirs", json.encodeToJsonElement(dirs))
    put("base_revision", baseRevision)
}) { decode<ModelDirsDoc>(it) }
suspend fun MachineApi.models() = get(path("models")) { decode<ModelScan>(it) }

private fun InstanceConfig.modelRequest(estimate: Boolean) = buildJsonObject {
    put("framework_version_id", frameworkVersionId)
    put("model_path", modelPath)
    put("companion_paths", json.encodeToJsonElement(companionPaths))
    put("working_dir", workingDir)
    if (estimate) {
        put("args", json.encodeToJsonElement(args))
        put("env", json.encodeToJsonElement(env))
    }
}
suspend fun MachineApi.recommendModel(config: InstanceConfig) = post(path("models/recommend"), config.modelRequest(false)) {
    decode<RecommendResult>(it)
}
suspend fun MachineApi.estimateModel(config: InstanceConfig) = post(path("models/estimate"), config.withoutHidden().modelRequest(true)) {
    decode<EstimateResult>(it)
}
suspend fun MachineApi.strataModels(frameworkVersionId: String) =
    get(path("strata/models").addQueryParameter("framework_version_id", frameworkVersionId)) { decode<StrataCatalog>(it) }
suspend fun MachineApi.scanStrata(frameworkVersionId: String, path: String) = post(path("strata/scan"), buildJsonObject {
    put("framework_version_id", frameworkVersionId)
    put("path", path)
}) { decode<StrataScan>(it) }
suspend fun MachineApi.prepareStrata(request: StrataPreparation) = post(path("strata/prepare"), body(request)) { decode<BgTask>(it) }

suspend fun MachineApi.frameworks() = get(path("frameworks")) { field<List<FrameworkVersion>>(it, "frameworks") }
private fun MachineApi.frameworkPath(id: String) = path("frameworks").addPathSegment(id)
suspend fun MachineApi.frameworkDetail(id: String) = get(frameworkPath(id)) { decode<FrameworkVersion>(it) }
suspend fun MachineApi.registerFramework(candidate: InstalledFramework) = post(path("frameworks"), buildJsonObject {
    put("framework", candidate.framework)
    put("binary_path", candidate.binaryPath)
    put("install_root", candidate.installRoot)
    put("lib_paths", json.encodeToJsonElement(candidate.libPaths))
}) { decode<FrameworkVersion>(it) }
suspend fun MachineApi.refreshFramework(id: String, force: Boolean = false) = post(frameworkPath(id).addPathSegment("refresh"),
    buildJsonObject { put("force", force) }) { decode<FrameworkVersion>(it) }
suspend fun MachineApi.deleteFramework(id: String) = delete(frameworkPath(id))
suspend fun MachineApi.installedFrameworks(framework: String = "") = get(path("frameworks/installed").apply {
    if (framework.isNotEmpty()) addQueryParameter("framework", framework)
}) { decode<FrameworkScan>(it) }
suspend fun MachineApi.frameworkReleases(framework: String, refresh: Boolean = false) = get(path("frameworks/releases")
    .addQueryParameter("framework", framework).addQueryParameter("refresh", refresh.toString())) { decode<FrameworkReleases>(it) }
suspend fun MachineApi.frameworkDir() = get(path("frameworks/dir")) { decode<FrameworkDirDoc>(it) }
suspend fun MachineApi.setFrameworkDir(dir: String) = put(path("frameworks/dir"), buildJsonObject { put("dir", dir) }) {
    decode<FrameworkDirDoc>(it)
}
suspend fun MachineApi.downloadFramework(framework: String, tag: String, assetId: Long? = null, indexPreset: String? = null) =
    post(path("frameworks/downloads"), buildJsonObject {
        put("framework", framework)
        put("tag", tag)
        if (assetId != null) put("asset_id", assetId)
        if (indexPreset != null) put("index_preset", indexPreset)
    }) { decode<BgTask>(it) }

suspend fun MachineApi.takeoverServices() = get(path("takeover/services")) { field<List<TakeoverService>>(it, "services") }
suspend fun MachineApi.previewTakeover(unitName: String) = post(path("takeover/preview"), buildJsonObject { put("unit_name", unitName) }) {
    decode<TakeoverPreview>(it)
}
suspend fun MachineApi.switchTakeover(previewId: String, acceptDifferences: Boolean, healthTimeoutSec: Int = 0) =
    post(path("takeover/switch"), buildJsonObject {
        put("preview_id", previewId)
        put("accept_differences", acceptDifferences)
        put("health_timeout_sec", healthTimeoutSec)
    }) { decode<BgTask>(it) }
suspend fun MachineApi.restoreTakeover(taskId: String) = post(path("takeover/restore"), buildJsonObject { put("task_id", taskId) }) {
    decode<BgTask>(it)
}

suspend fun MachineApi.tasks() = get(path("tasks")) { field<List<BgTask>>(it, "tasks") }
private fun MachineApi.taskPath(id: String) = path("tasks").addPathSegment(id)
suspend fun MachineApi.task(id: String) = get(taskPath(id)) { decode<BgTask>(it) }
suspend fun MachineApi.cancelTask(id: String) = post(taskPath(id).addPathSegment("cancel")) { decode<BgTask>(it) }
suspend fun MachineApi.retryTask(id: String) = post(taskPath(id).addPathSegment("retry")) { decode<BgTask>(it) }

suspend fun MachineApi.host() = get(path("host")) { decode<HostInfo>(it) }
suspend fun MachineApi.reprobeHost() = post(path("host/reprobe")) { decode<HostInfo>(it) }
suspend fun MachineApi.gpuSettings() = get(path("settings/gpus")) { field<List<GpuPref>>(it, "gpus") }
suspend fun MachineApi.updateGpuSetting(id: String, monitored: Boolean? = null, note: String? = null, processFilter: String? = null) =
    put(path("settings/gpus"), buildJsonObject {
        put("id", id)
        if (monitored != null) put("monitored", monitored)
        if (note != null) put("note", note)
        if (processFilter != null) put("process_filter", processFilter)
    }) { field<List<GpuPref>>(it, "gpus") }
