package llmon.app.live

import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import llmon.app.core.*
import llmon.app.net.*

private const val needFull = "需要完全权限的管理密钥才能执行这项操作。"

/** 与 LiveSource 一样在界面协程调用。每次传画面上的机器编号，切换后不把旧表单发给另一台。 */
class OpsController internal constructor(private val app: LiveSource) {
    private class Cache {
        val state = MutableStateFlow(OpsSnapshot())
        var pending = 0
        var forwardGeneration = 0L
    }
    private val machines = mutableMapOf<String, Cache>()
    private fun cache(id: String) = machines.getOrPut(id) { Cache() }
    fun state(machineId: String): StateFlow<OpsSnapshot> = cache(machineId).state

    internal fun clear(id: String, remove: Boolean = false) {
        machines[id]?.state?.value = OpsSnapshot()
        if (remove) machines.remove(id)
    }

    private suspend fun <T> request(
        machineId: String, full: Boolean = true, reread: Boolean = false, silent: Boolean = false,
        save: OpsSnapshot.(T) -> OpsSnapshot = { this }, send: suspend (MachineApi) -> Reply<T>,
    ): Reply<T> {
        val reader = app.readers[machineId] ?: return Reply.Err(Failure.Offline)
        val cache = cache(machineId)
        val state = cache.state
        fun rejected(err: Reply.Err): Reply.Err {
            if (!silent) state.value = state.value.copy(error = err.error.ifEmpty { "暂时无法读取推理机器的回应。" }, conflict = err.conflict())
            return err
        }
        val key = reader.credential
        val client = if (app.saved.current == machineId) reader.awaitApi() else null
        if (app.readers[machineId] !== reader || reader.credential != key || app.saved.current != machineId)
            return Reply.Err(Failure.Offline)
        val scope = reader.machine.scope
        if (full && scope != Scope.FULL) return rejected(Reply.Err(Failure.Http(403, "forbidden"), needFull))
        if (client == null) return rejected(Reply.Err(Failure.Offline))
        if (!silent) {
            cache.pending++
            state.value = state.value.copy(loading = true, error = "", conflict = null)
        }
        try {
            val result = send(client)
            if (reader.credential != key || app.readers[machineId] !== reader || reader.machine.scope != scope)
                return Reply.Err(Failure.Offline)
            if (result is Reply.Err) {
                rejected(result)
                if (scope == Scope.FULL && result.failure == Failure.Http(403, "forbidden")) reader.refreshScope(client)
                return result
            }
            val before = state.value
            val after = before.save((result as Reply.Ok).value)
            state.value = after
            val gpuChanged = before.gpuSettings != after.gpuSettings
            if (before.forward != after.forward || before.tasks != after.tasks || gpuChanged)
                reader.opsChanged(gpuChanged)
            if (reread && client === reader.api) reader.reread(client)
            return result
        } finally {
            if (!silent) state.value = state.value.copy(loading = --cache.pending > 0)
        }
    }

    suspend fun instanceConfig(machineId: String, id: String) = request(machineId,
        save = { copy(configs = configs + (id to it)) }) { it.instanceConfig(id) }
    suspend fun instanceCommand(machineId: String, id: String) = request(machineId,
        save = { copy(commands = commands + (id to it)) }) { it.instanceCommand(id) }
    suspend fun instanceLogs(machineId: String, id: String, lines: Int = 200): Reply<List<String>> =
        request(machineId, full = false) {
            when (val result = it.logs(id, lines)) {
                is Reply.Ok -> Reply.Ok(result.value.lines)
                is Reply.Err -> result
            }
        }
    suspend fun instanceRevisions(machineId: String, id: String) = request(machineId,
        save = { copy(revisions = revisions + (id to it)) }) { it.instanceRevisions(id) }
    suspend fun previewInstance(machineId: String, config: InstanceConfig) = request(machineId) { it.previewInstance(config) }
    suspend fun createInstance(machineId: String, config: InstanceConfig, modelIds: List<String> = listOf(config.name),
                               summary: String = "", ignoreResourceWarning: Boolean = false) = request(machineId, reread = true) {
        it.createInstance(config, modelIds, summary, ignoreResourceWarning)
    }

    private fun OpsSnapshot.invalidate(id: String) = copy(configs = configs - id, commands = commands - id, revisions = revisions - id)
    suspend fun patchInstanceConfig(machineId: String, id: String, doc: InstanceConfigDoc, summary: String = "",
                                    overwriteManualEdit: Boolean = false) = request(machineId, reread = true, save = { invalidate(id) }) {
        it.patchInstanceConfig(id, doc, summary, overwriteManualEdit)
    }
    suspend fun setDisplayName(machineId: String, id: String, displayName: String) =
        request(machineId, reread = true) { it.setDisplayName(id, displayName) }
    suspend fun setModelIds(machineId: String, id: String, modelIds: List<String>, baseModelIds: List<String>,
                            move: Map<String, String> = emptyMap()): Reply<List<String>> {
        val result = request(machineId, reread = true) { it.setModelIds(id, modelIds, baseModelIds, move) }
        if (result is Reply.Ok) readForward(machineId, true)
        return result
    }
    suspend fun rollbackInstance(machineId: String, id: String, baseRevisionId: String, revisionId: String = "",
                                 lastHealthy: Boolean = false, overwriteManualEdit: Boolean = false) =
        request(machineId, reread = true, save = { invalidate(id) }) {
            it.rollbackInstance(id, baseRevisionId, revisionId, lastHealthy, overwriteManualEdit)
        }
    suspend fun changePort(machineId: String, id: String, start: Boolean = false) =
        request(machineId, reread = true, save = { invalidate(id) }) { it.changePort(id, start) }
    suspend fun deleteInstance(machineId: String, id: String, baseRevisionId: String) =
        request(machineId, reread = true, save = { invalidate(id) }) { it.deleteInstance(id, baseRevisionId) }
    suspend fun setAutostartOrder(machineId: String, items: List<AutostartItem>) = request(machineId, reread = true,
        save = { copy(configs = emptyMap(), revisions = emptyMap()) }) { it.setAutostartOrder(items) }

    internal suspend fun readForward(machineId: String, silent: Boolean): Reply<ForwardInfo> {
        val cache = cache(machineId)
        val generation = cache.forwardGeneration
        return request(machineId, full = false, silent = silent, save = { copy(forward = it) }) {
            val result = it.forward()
            if (generation != cache.forwardGeneration) throw CancellationException("统一端口已开始修改")
            result
        }
    }
    suspend fun forward(machineId: String) = readForward(machineId, false)
    // 写入回应只给状态，只有 GET 才带完全权限可见的三个路径。
    private suspend fun changeForward(machineId: String, send: suspend (MachineApi) -> Reply<ForwardInfo>): Reply<ForwardInfo> {
        cache(machineId).forwardGeneration++
        val result = request(machineId, send = send)
        if (result is Reply.Ok) {
            val current = readForward(machineId, silent = true)
            if (current is Reply.Ok) return current
        }
        return result
    }
    suspend fun updateForward(machineId: String, patch: ForwardPatch) = changeForward(machineId) { it.updateForward(patch) }
    suspend fun restartForward(machineId: String) = changeForward(machineId) { it.restartForward() }
    suspend fun adoptForward(machineId: String, instance: String, baseRevisionId: String, modelIds: List<String>): Reply<BgTask> {
        cache(machineId).forwardGeneration++
        return taskRequest(machineId) { it.adoptForward(instance, baseRevisionId, modelIds) }
    }

    suspend fun modelDirs(machineId: String) = request(machineId, save = { copy(modelDirs = it) }) { it.modelDirs() }
    suspend fun setModelDirs(machineId: String, dirs: List<ModelDir>, baseRevision: String) =
        request(machineId, save = { copy(modelDirs = it, models = null) }) { it.setModelDirs(dirs, baseRevision) }
    suspend fun models(machineId: String) = request(machineId, save = { copy(models = it) }) { it.models() }
    suspend fun recommendModel(machineId: String, config: InstanceConfig) = request(machineId) { it.recommendModel(config) }
    suspend fun estimateModel(machineId: String, config: InstanceConfig) = request(machineId) { it.estimateModel(config) }
    suspend fun strataModels(machineId: String, frameworkVersionId: String) = request(machineId,
        save = { copy(strata = it) }) { it.strataModels(frameworkVersionId) }
    suspend fun scanStrata(machineId: String, frameworkVersionId: String, path: String) =
        request(machineId) { it.scanStrata(frameworkVersionId, path) }
    suspend fun prepareStrata(machineId: String, request: StrataPreparation) = taskRequest(machineId) { it.prepareStrata(request) }

    suspend fun frameworks(machineId: String) = request(machineId, full = false, save = { copy(frameworks = it) }) { it.frameworks() }
    suspend fun frameworkDetail(machineId: String, id: String) = request(machineId,
        save = { copy(frameworkDetail = it) }) { it.frameworkDetail(id) }
    private fun OpsSnapshot.register(version: FrameworkVersion) = copy(
        frameworks = frameworks.filterNot { it.id == version.id } + version, installed = null,
        frameworkDetail = frameworkDetail?.takeUnless { it.id == version.id })
    suspend fun registerFramework(machineId: String, candidate: InstalledFramework) =
        request(machineId, save = { register(it) }) { it.registerFramework(candidate) }
    suspend fun refreshFramework(machineId: String, id: String, force: Boolean = false) =
        request(machineId, reread = true, save = { register(it) }) { it.refreshFramework(id, force) }
    suspend fun deleteFramework(machineId: String, id: String) = request(machineId,
        save = { copy(frameworks = frameworks.filterNot { it.id == id }, frameworkDetail = null, installed = null) }) { it.deleteFramework(id) }
    suspend fun installedFrameworks(machineId: String, framework: String = "") = request(machineId,
        save = { copy(installed = it) }) { it.installedFrameworks(framework) }
    suspend fun frameworkReleases(machineId: String, framework: String, refresh: Boolean = false) = request(machineId,
        save = { copy(releases = it) }) { it.frameworkReleases(framework, refresh) }
    suspend fun frameworkDir(machineId: String) = request(machineId, save = { copy(frameworkDir = it) }) { it.frameworkDir() }
    suspend fun setFrameworkDir(machineId: String, dir: String) = request(machineId,
        save = { copy(frameworkDir = it, installed = null) }) { it.setFrameworkDir(dir) }
    suspend fun downloadFramework(machineId: String, framework: String, tag: String, assetId: Long? = null, indexPreset: String? = null) =
        taskRequest(machineId) { it.downloadFramework(framework, tag, assetId, indexPreset) }

    suspend fun takeoverServices(machineId: String) = request(machineId, save = { copy(services = it) }) { it.takeoverServices() }
    suspend fun previewTakeover(machineId: String, unitName: String) = request(machineId,
        save = { copy(takeover = it) }) { it.previewTakeover(unitName) }
    suspend fun switchTakeover(machineId: String, previewId: String, acceptDifferences: Boolean, healthTimeoutSec: Int = 0) =
        taskRequest(machineId) { it.switchTakeover(previewId, acceptDifferences, healthTimeoutSec) }
    suspend fun restoreTakeover(machineId: String, taskId: String) = taskRequest(machineId) { it.restoreTakeover(taskId) }

    internal suspend fun readTasks(machineId: String, silent: Boolean) = request(machineId, full = false, silent = silent,
        save = { copy(tasks = it) }) { it.tasks() }
    suspend fun tasks(machineId: String) = readTasks(machineId, false)
    private suspend fun taskRequest(machineId: String, full: Boolean = true, send: suspend (MachineApi) -> Reply<BgTask>) =
        request(machineId, full = full, save = { task -> copy(tasks = listOf(task) + tasks.filterNot { it.id == task.id }) }, send = send)
    suspend fun task(machineId: String, id: String) = taskRequest(machineId, full = false) { it.task(id) }
    suspend fun cancelTask(machineId: String, id: String) = taskRequest(machineId) { it.cancelTask(id) }
    suspend fun retryTask(machineId: String, id: String) = taskRequest(machineId) { it.retryTask(id) }

    suspend fun host(machineId: String) = request(machineId, full = false, save = { copy(host = it) }) { it.host() }
    suspend fun reprobeHost(machineId: String) = request(machineId, reread = true, save = { copy(host = it) }) { it.reprobeHost() }
    suspend fun gpuSettings(machineId: String) = request(machineId, save = { copy(gpuSettings = it) }) { it.gpuSettings() }
    suspend fun updateGpuSetting(machineId: String, id: String, monitored: Boolean? = null, note: String? = null,
                                 processFilter: String? = null) = request(machineId, reread = true, save = { copy(gpuSettings = it) }) {
        it.updateGpuSetting(id, monitored, note, processFilter)
    }
}
